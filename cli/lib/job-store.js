/** Durable, host-independent collection queue. All times are Unix milliseconds. */
import sqlite3 from 'sqlite3';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

function invalid(message) {
    return Object.assign(new Error(message), { code: 'INVALID_INPUT', retryable: false });
}

export function normalizeJobInput(input, options = {}) {
    if (typeof input === 'string') input = /^https?:\/\//i.test(input) ? { url: input } : { path: input };
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid('Provide exactly one URL or file path.');
    const normalized = { ...input };
    if (!!normalized.url === !!normalized.path) throw invalid('Provide exactly one URL or file path.');
    let target;
    if (normalized.url) {
        let url;
        try { url = new URL(normalized.url); } catch { throw invalid('Invalid URL.'); }
        if (!['http:', 'https:'].includes(url.protocol)) throw invalid('Only HTTP and HTTPS URLs are supported.');
        // Fragment identifiers do not select a different fetched resource. Preserve query ordering.
        url.hash = '';
        target = normalized.url = url.href;
    } else {
        if (typeof normalized.path !== 'string' || !normalized.path.trim()) throw invalid('Invalid file path.');
        const filePath = normalized.path.startsWith('file:') ? fileURLToPath(normalized.path) : normalized.path;
        target = normalized.path = path.resolve(options.cwd || process.cwd(), filePath);
    }
    const maxAttempts = options.maxAttempts ?? 3;
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 10) throw invalid('maxAttempts must be an integer between 1 and 10.');
    return { input: normalized, target, maxAttempts };
}

const parse = (value) => value === null || value === undefined ? null : JSON.parse(value);
function uncertainFlomoResult(value) {
    const result = value || {};
    return { ...result, flomoStatus: 'uncertain', warnings: [...(result.warnings || []), {
        code: 'FLOMO_SEND_UNCERTAIN',
        message: 'Worker could not confirm Flomo delivery. Delivery may have succeeded; automatic resend is disabled.',
    }] };
}
function decode(row) {
    if (!row) return null;
    return {
        id: row.id, target: row.target, input: parse(row.input), status: row.status,
        stage: row.stage, attempts: row.attempts, maxAttempts: row.max_attempts,
        createdAt: row.created_at, updatedAt: row.updated_at, availableAt: row.available_at,
        leaseUntil: row.lease_until, workerId: row.owner,
        result: parse(row.result), error: parse(row.error), flomoStatus: row.flomo_status,
    };
}

export class JobStore {
    constructor(jobsDbPath) {
        if (!jobsDbPath || typeof jobsDbPath !== 'string') throw invalid('jobsDbPath is required.');
        this.path = jobsDbPath;
        this.db = null;
        this.serial = Promise.resolve();
    }

    async connect() {
        if (this.db) return this;
        if (this.path !== ':memory:') await fs.mkdir(path.dirname(this.path), { recursive: true });
        await new Promise((resolve, reject) => {
            this.db = new sqlite3.Database(this.path, (error) => error ? reject(error) : resolve());
        });
        this.db.configure('busyTimeout', 5000);
        try {
            await this._run('PRAGMA journal_mode = WAL');
            await this._run(`CREATE TABLE IF NOT EXISTS collection_jobs (
                id TEXT PRIMARY KEY, target TEXT NOT NULL, dedup_key TEXT NOT NULL,
                input TEXT NOT NULL, status TEXT NOT NULL, stage TEXT NOT NULL,
                attempts INTEGER NOT NULL DEFAULT 0, max_attempts INTEGER NOT NULL,
                created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, available_at INTEGER NOT NULL,
                owner TEXT, lease_until INTEGER, result TEXT, error TEXT,
                flomo_status TEXT NOT NULL, priority INTEGER NOT NULL DEFAULT 0
            )`);
            await this._run(`CREATE UNIQUE INDEX IF NOT EXISTS collection_jobs_active_target
                ON collection_jobs(dedup_key) WHERE status IN ('pending', 'running', 'retry_wait')`);
            await this._run('CREATE INDEX IF NOT EXISTS collection_jobs_ready ON collection_jobs(status, available_at, priority)');
            await this._run(`CREATE TABLE IF NOT EXISTS collection_workers (
                id TEXT PRIMARY KEY, pid INTEGER NOT NULL, hostname TEXT NOT NULL,
                last_seen_at INTEGER NOT NULL, lease_until INTEGER NOT NULL
            )`);
        } catch (error) {
            await this.close();
            throw error;
        }
        return this;
    }

    _exclusive(fn) {
        const next = this.serial.then(fn);
        this.serial = next.catch(() => {});
        return next;
    }

    _run(sql, params = []) {
        return new Promise((resolve, reject) => this.db.run(sql, params, function (error) {
            error ? reject(error) : resolve({ changes: this.changes, lastID: this.lastID });
        }));
    }

    _get(sql, params = []) {
        return new Promise((resolve, reject) => this.db.get(sql, params, (error, row) => error ? reject(error) : resolve(row)));
    }

    _all(sql, params = []) {
        return new Promise((resolve, reject) => this.db.all(sql, params, (error, rows) => error ? reject(error) : resolve(rows)));
    }

    async _transaction(fn) {
        await this._run('BEGIN IMMEDIATE');
        try {
            const result = await fn();
            await this._run('COMMIT');
            return result;
        } catch (error) {
            await this._run('ROLLBACK');
            throw error;
        }
    }

    close() {
        return this._exclusive(() => new Promise((resolve, reject) => {
            if (!this.db) return resolve();
            this.db.close((error) => {
                if (error) return reject(error);
                this.db = null;
                resolve();
            });
        }));
    }

    enqueue(input, options = {}) {
        const normalized = normalizeJobInput(input, options);
        return this._exclusive(() => this._transaction(async () => {
            const now = Date.now();
            const id = randomUUID();
            const dedupKey = normalized.input.force ? `${normalized.target}#force:${id}` : normalized.target;
            const existing = await this._get(`SELECT * FROM collection_jobs WHERE dedup_key = ? AND status IN ('pending','running','retry_wait')`, [dedupKey]);
            if (existing) return { job: decode(existing), deduplicated: true };
            await this._run(`INSERT INTO collection_jobs
                (id,target,dedup_key,input,status,stage,max_attempts,created_at,updated_at,available_at,flomo_status,priority)
                VALUES (?,?,?,?,'pending','queued',?,?,?,?,?,?)`,
            [id, normalized.target, dedupKey, JSON.stringify(normalized.input), normalized.maxAttempts,
                now, now, now, normalized.input.flomo ? 'pending' : 'skipped', options.priority ? 1 : 0]);
            return { job: decode(await this._get('SELECT * FROM collection_jobs WHERE id = ?', [id])), deduplicated: false };
        }));
    }

    get(id) { return this._exclusive(async () => decode(await this._get('SELECT * FROM collection_jobs WHERE id = ?', [id]))); }

    list({ limit = 20 } = {}) {
        if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw invalid('limit must be between 1 and 100.');
        return this._exclusive(async () => (await this._all('SELECT * FROM collection_jobs ORDER BY created_at DESC, id DESC LIMIT ?', [limit])).map(decode));
    }

    async _recoverExpired(now) {
        const expired = await this._all("SELECT * FROM collection_jobs WHERE status = 'running' AND lease_until <= ?", [now]);
        for (const job of expired) {
            if (job.flomo_status === 'sending') {
                const result = uncertainFlomoResult(parse(job.result));
                await this._run(`UPDATE collection_jobs SET status='succeeded',stage='completed',flomo_status='uncertain',
                    result=?,error=NULL,owner=NULL,lease_until=NULL,updated_at=? WHERE id=?`, [JSON.stringify(result), now, job.id]);
            } else {
                const terminal = job.attempts >= job.max_attempts;
                const error = { code: terminal ? 'JOB_ATTEMPTS_EXHAUSTED' : 'WORKER_LEASE_EXPIRED', message: 'Worker lease expired before completion.', retryable: !terminal };
                await this._run(`UPDATE collection_jobs SET status=?,stage=?,error=?,owner=NULL,lease_until=NULL,updated_at=?,available_at=? WHERE id=?`,
                    [terminal ? 'failed' : 'pending', terminal ? 'failed' : (job.result ? 'collected' : 'queued'), JSON.stringify(error), now, now, job.id]);
            }
        }
    }

    claim({ workerId, leaseMs = 30000, now = Date.now() }) {
        return this._exclusive(() => this._transaction(async () => {
            await this._recoverExpired(now);
            const job = await this._get(`SELECT * FROM collection_jobs WHERE status IN ('pending','retry_wait')
                AND available_at <= ? ORDER BY priority DESC,created_at,id LIMIT 1`, [now]);
            if (!job) return null;
            await this._run(`UPDATE collection_jobs SET status='running',stage=?,attempts=attempts+1,
                owner=?,lease_until=?,updated_at=? WHERE id=?`, [job.result ? 'collected' : 'collecting', workerId, now + leaseMs, now, job.id]);
            return decode(await this._get('SELECT * FROM collection_jobs WHERE id=?', [job.id]));
        }));
    }

    heartbeat(id, workerId, leaseMs, now = Date.now()) {
        return this._exclusive(async () => (await this._run(`UPDATE collection_jobs SET lease_until=?,updated_at=?
            WHERE id=? AND owner=? AND status='running' AND lease_until>?`, [now + leaseMs, now, id, workerId, now])).changes === 1);
    }

    checkpoint(id, workerId, result) {
        return this._ownedUpdate(id, workerId, "result=?,stage='collected'", [JSON.stringify(result)]);
    }

    markFlomoSending(id, workerId) {
        return this._ownedUpdate(id, workerId, "flomo_status='sending',stage='sending_flomo'", []);
    }

    succeed(id, workerId, result, flomoStatus = 'skipped') {
        return this._ownedUpdate(id, workerId, "status='succeeded',stage='completed',result=?,error=NULL,flomo_status=?,owner=NULL,lease_until=NULL", [JSON.stringify(result), flomoStatus]);
    }

    fail(id, workerId, error, { retryBaseMs = 2000 } = {}) {
        return this._exclusive(() => this._transaction(async () => {
            const now = Date.now();
            const job = await this._get("SELECT * FROM collection_jobs WHERE id=? AND owner=? AND status='running' AND lease_until>?", [id, workerId, now]);
            if (!job) return false;
            // Never turn an uncertain external delivery into a retry, even if a
            // subsequent persistence/heartbeat error happens to be retryable.
            if (job.flomo_status === 'sending') {
                await this._run(`UPDATE collection_jobs SET status='succeeded',stage='completed',flomo_status='uncertain',
                    result=?,error=NULL,owner=NULL,lease_until=NULL,updated_at=? WHERE id=?`,
                [JSON.stringify(uncertainFlomoResult(parse(job.result))), now, id]);
                return 'succeeded';
            }
            const retry = error.retryable === true && job.attempts < job.max_attempts;
            await this._run(`UPDATE collection_jobs SET status=?,stage=?,error=?,owner=NULL,lease_until=NULL,
                updated_at=?,available_at=? WHERE id=?`, [retry ? 'retry_wait' : 'failed', retry ? 'waiting_retry' : 'failed', JSON.stringify(error),
                now, now + (retry ? Math.min(retryBaseMs * 2 ** (job.attempts - 1), 3600000) : 0), id]);
            return retry ? 'retry_wait' : 'failed';
        }));
    }

    _ownedUpdate(id, workerId, assignments, values) {
        return this._exclusive(async () => {
            const now = Date.now();
            return (await this._run(`UPDATE collection_jobs SET ${assignments},updated_at=? WHERE id=? AND owner=?
                AND status='running' AND lease_until>?`, [...values, now, id, workerId, now])).changes === 1;
        });
    }

    registerWorker({ id, pid = process.pid, hostname, leaseMs = 30000 }) {
        return this._exclusive(() => {
            const now = Date.now();
            return this._run(`INSERT INTO collection_workers(id,pid,hostname,last_seen_at,lease_until) VALUES(?,?,?,?,?)
                ON CONFLICT(id) DO UPDATE SET last_seen_at=excluded.last_seen_at,lease_until=excluded.lease_until`, [id, pid, hostname, now, now + leaseMs]);
        });
    }

    unregisterWorker(id) { return this._exclusive(() => this._run('DELETE FROM collection_workers WHERE id=?', [id])); }

    workerStatus() {
        return this._exclusive(async () => {
            const now = Date.now();
            const workers = (await this._all('SELECT * FROM collection_workers WHERE lease_until>? ORDER BY id', [now])).map((row) => ({
                id: row.id, pid: row.pid, hostname: row.hostname, lastSeenAt: row.last_seen_at, leaseUntil: row.lease_until,
            }));
            const counts = await this._get(`SELECT
                SUM(CASE WHEN status IN ('pending','retry_wait') OR (status='running' AND lease_until<=?) THEN 1 ELSE 0 END) AS pending,
                SUM(CASE WHEN status='running' AND lease_until>? THEN 1 ELSE 0 END) AS running FROM collection_jobs`, [now, now]);
            return { running: workers.length > 0, workers, pending: counts.pending || 0, runningJobs: counts.running || 0 };
        });
    }
}

export default JobStore;
