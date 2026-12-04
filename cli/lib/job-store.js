/** Durable, host-independent collection queue. All times are Unix milliseconds. */
import sqlite3 from 'sqlite3';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

function invalid(message) {
    return Object.assign(new Error(message), { code: 'INVALID_INPUT', retryable: false });
}

export function normalizeJobInput(input, options = {}) {
    if (typeof input === 'string') input = /^https?:\/\//i.test(input) ? { url: input } : { path: input };
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid('Provide exactly one URL or file path.');
    const normalized = { ...input };
    if (normalized.video !== undefined && typeof normalized.video !== 'boolean') throw invalid('video must be boolean.');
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
// Collection success can contain visual evidence without a trusted transcript.
// Preserve the archive outcome independently of the knowledge collection outcome.
function completedVideoTask(video) {
    if (typeof video?.taskId !== 'string' || !video.taskId || typeof video.videoId !== 'string' || !video.videoId) return null;
    const archived = video.transcriptStatus === 'unavailable'
        && (video.archiveStatus === 'archived' || video.status === 'archived');
    return { taskId: video.taskId, status: archived ? 'archived' : 'succeeded', videoId: video.videoId,
        ...(archived ? { archiveStatus: 'archived', transcriptStatus: 'unavailable', transcriptSource: null }
            : video.transcriptSource ? { transcriptSource: video.transcriptSource } : {}),
        ...Object.fromEntries(['archiveStatus', 'transcriptStatus', 'transcriptError', 'visualStatus', 'contentSources']
            .filter(key => video[key] !== undefined).map(key => [key, video[key]])), message: null };
}
// Persist the preparation outcome with its collected result, fencing task identity.
function completedVideoUpdate(result) {
    const video = result?.videoArchive;
    const task = completedVideoTask(video);
    if (!task) return { sql: '', values: [] };
    return {
        sql: `,video_task_json=CASE WHEN video_task_json IS NULL OR (json_extract(video_task_json,'$.taskId')=?
            AND (json_extract(video_task_json,'$.videoId') IS NULL OR json_extract(video_task_json,'$.videoId')=?))
            THEN json_patch(COALESCE(video_task_json,'{}'),?) ELSE video_task_json END`,
        values: [video.taskId, video.videoId, JSON.stringify(task)],
    };
}
function failedVideoUpdate(videoTask) {
    if (videoTask === undefined) return { sql: '', values: [] };
    if (!videoTask || typeof videoTask !== 'object' || Array.isArray(videoTask)
        || typeof videoTask.taskId !== 'string' || !videoTask.taskId.trim()
        || typeof videoTask.videoId !== 'string' || !videoTask.videoId.trim()
        || videoTask.status !== 'archived' || videoTask.archiveStatus !== 'archived'
        || videoTask.transcriptStatus !== 'unavailable' || !['complete', 'failed'].includes(videoTask.visualStatus)) {
        throw invalid('Failed video metadata must identify an archived video with unavailable transcript and completed or failed visual processing.');
    }
    if (JSON.stringify(videoTask).length > 16000) throw invalid('Video task metadata exceeds 16000 characters.');
    return completedVideoUpdate({ videoArchive: videoTask });
}
function decode(row) {
    if (!row) return null;
    const result = parse(row.result);
    let videoTask = parse(row.video_task_json);
    const video = result?.videoArchive;
    // Older completed jobs retained the initial queued reference. Present the
    // stronger saved-result evidence without rewriting rows or frozen batches.
    const completed = completedVideoTask(video);
    if (completed && (!videoTask || (videoTask.taskId === video.taskId && (!videoTask.videoId || videoTask.videoId === video.videoId)))) {
        videoTask = { ...videoTask, ...completed };
        for (const key of Object.keys(videoTask)) if (videoTask[key] === null) delete videoTask[key];
    }
    return {
        id: row.id, target: row.target, input: parse(row.input), status: row.status,
        stage: row.stage, attempts: row.attempts, maxAttempts: row.max_attempts,
        createdAt: row.created_at, updatedAt: row.updated_at, availableAt: row.available_at,
        leaseUntil: row.lease_until, workerId: row.owner,
        result, error: parse(row.error), flomoStatus: row.flomo_status,
        priority: row.priority === 1, videoTask,
    };
}

function stable(value) {
    if (Array.isArray(value)) return value.map(stable);
    return value && typeof value === 'object'
        ? Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])])) : value;
}
function batchView(row) {
    return row ? { id: row.id, status: row.status, workerId: row.owner, leaseUntil: row.lease_until,
        createdAt: row.created_at, updatedAt: row.updated_at, completedAt: row.completed_at,
        stats: parse(row.stats) } : null;
}
function batchLeaseLost() {
    return Object.assign(new Error('Batch lease is no longer owned by this worker.'), { code: 'BATCH_LEASE_LOST', retryable: true });
}
function jobError(code, message) {
    return Object.assign(new Error(message), { code, retryable: false });
}
const jobStatuses = new Set(['pending', 'running', 'retry_wait', 'succeeded', 'failed', 'needs_review', 'cancelled']);
const booleanJobOptions = new Set(['priority', 'autoTags', 'noSummary', 'forceSummary', 'downloadMedia', 'useBrowser', 'flomo', 'video']);
function validateJobPatch(patch) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch) || !Object.keys(patch).length) throw invalid('Provide at least one editable job option.');
    for (const [key, value] of Object.entries(patch)) {
        if (booleanJobOptions.has(key)) {
            if (typeof value !== 'boolean') throw invalid(`${key} must be boolean.`);
        } else if (key === 'tags') {
            if (!Array.isArray(value) || value.length > 100 || value.some(tag => typeof tag !== 'string' || tag.length > 200)) throw invalid('tags must contain at most 100 strings of at most 200 characters.');
        } else if (key === 'note') {
            if (typeof value !== 'string' || value.length > 16000) throw invalid('note must be a string of at most 16000 characters.');
        } else if (key === 'maxAttempts') {
            if (!Number.isInteger(value) || value < 1 || value > 10) throw invalid('maxAttempts must be between 1 and 10.');
        } else throw invalid(`Job option ${key} cannot be edited.`);
    }
}
function reviewReason(reason, required = false) {
    if (reason === undefined && !required) return null;
    if (typeof reason !== 'string' || !reason.trim() || reason.length > 2000) throw invalid('reason must contain 1 to 2000 characters.');
    return reason.trim();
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
                flomo_status TEXT NOT NULL, priority INTEGER NOT NULL DEFAULT 0, video_task_json TEXT
            )`);
            await this._transaction(async () => {
                const columns = await this._all('PRAGMA table_info(collection_jobs)');
                if (!columns.some(column => column.name === 'video_task_json')) {
                    await this._run('ALTER TABLE collection_jobs ADD COLUMN video_task_json TEXT');
                }
            });
            await this._run(`CREATE UNIQUE INDEX IF NOT EXISTS collection_jobs_active_target
                ON collection_jobs(dedup_key) WHERE status IN ('pending', 'running', 'retry_wait')`);
            await this._run('CREATE INDEX IF NOT EXISTS collection_jobs_ready ON collection_jobs(status, available_at, priority)');
            await this._run(`CREATE TABLE IF NOT EXISTS collection_workers (
                id TEXT PRIMARY KEY, pid INTEGER NOT NULL, hostname TEXT NOT NULL,
                last_seen_at INTEGER NOT NULL, lease_until INTEGER NOT NULL
            )`);
            await this._run(`CREATE TABLE IF NOT EXISTS collection_requests (
                id TEXT PRIMARY KEY, digest TEXT NOT NULL, source TEXT, created_at INTEGER NOT NULL
            )`);
            await this._run(`CREATE TABLE IF NOT EXISTS collection_request_items (
                request_id TEXT NOT NULL, ordinal INTEGER NOT NULL, job_id TEXT NOT NULL,
                input TEXT NOT NULL, deduplicated INTEGER NOT NULL,
                PRIMARY KEY(request_id, ordinal)
            )`);
            await this._run(`CREATE TABLE IF NOT EXISTS collection_batches (
                id TEXT PRIMARY KEY, status TEXT NOT NULL, owner TEXT, lease_until INTEGER,
                created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, completed_at INTEGER, stats TEXT
            )`);
            await this._run("CREATE UNIQUE INDEX IF NOT EXISTS collection_batches_one_active ON collection_batches(status) WHERE status='active'");
            await this._run(`CREATE TABLE IF NOT EXISTS collection_batch_items (
                batch_id TEXT NOT NULL, job_id TEXT NOT NULL, ordinal INTEGER NOT NULL,
                state TEXT NOT NULL DEFAULT 'pending', snapshot TEXT,
                PRIMARY KEY(batch_id, job_id)
            )`);
            await this._run('CREATE INDEX IF NOT EXISTS collection_batch_items_job ON collection_batch_items(job_id)');
            await this._run(`CREATE TABLE IF NOT EXISTS collection_job_events (
                id TEXT PRIMARY KEY, job_id TEXT NOT NULL, action TEXT NOT NULL, reason TEXT,
                created_at INTEGER NOT NULL, before_snapshot TEXT NOT NULL, after_snapshot TEXT NOT NULL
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
        return this._exclusive(() => this._transaction(() => this._enqueue(normalized, options)));
    }

    async _enqueue(normalized, options = {}) {
        const now = Date.now();
        const id = randomUUID();
        const dedupKey = normalized.input.force ? `${normalized.target}#force:${id}` : normalized.target;
        const held = await this._get("SELECT * FROM collection_jobs WHERE target=? AND status='needs_review' ORDER BY created_at,id LIMIT 1", [normalized.target]);
        if (held) return { job: decode(held), deduplicated: true };
        const existing = await this._get(`SELECT * FROM collection_jobs WHERE dedup_key = ? AND status IN ('pending','running','retry_wait')`, [dedupKey]);
        if (existing) return { job: decode(existing), deduplicated: true };
        await this._run(`INSERT INTO collection_jobs
            (id,target,dedup_key,input,status,stage,max_attempts,created_at,updated_at,available_at,flomo_status,priority)
            VALUES (?,?,?,?,'pending','queued',?,?,?,?,?,?)`,
        [id, normalized.target, dedupKey, JSON.stringify(normalized.input), normalized.maxAttempts,
            now, now, now, normalized.input.flomo ? 'pending' : 'skipped', options.priority || normalized.input.priority ? 1 : 0]);
        return { job: decode(await this._get('SELECT * FROM collection_jobs WHERE id = ?', [id])), deduplicated: false };
    }

    enqueueMany(inputs, { requestId = randomUUID(), source = null, maxAttempts } = {}) {
        if (!Array.isArray(inputs) || inputs.length < 1 || inputs.length > 1000) throw invalid('Supply between 1 and 1000 collection targets.');
        if (typeof requestId !== 'string' || !requestId.trim() || requestId.length > 512) throw invalid('requestId must contain 1 to 512 characters.');
        const normalized = inputs.map(input => normalizeJobInput(input, { maxAttempts: input?.maxAttempts ?? maxAttempts }));
        const sourceJson = JSON.stringify(stable(source));
        if (sourceJson.length > 16000) throw invalid('Request source metadata exceeds 16000 characters.');
        const digest = createHash('sha256').update(JSON.stringify(stable({ normalized, source }))).digest('hex');
        return this._exclusive(() => this._transaction(async () => {
            const existing = await this._get('SELECT * FROM collection_requests WHERE id=?', [requestId]);
            if (existing && existing.digest !== digest) throw Object.assign(invalid('requestId was already used for different inputs or source.'), { code: 'REQUEST_CONFLICT' });
            if (!existing) {
                await this._run('INSERT INTO collection_requests(id,digest,source,created_at) VALUES(?,?,?,?)', [requestId, digest, sourceJson, Date.now()]);
                const seen = new Map();
                for (const [ordinal, item] of normalized.entries()) {
                    const result = seen.has(item.target) ? { job: seen.get(item.target), deduplicated: true } : await this._enqueue(item);
                    seen.set(item.target, result.job);
                    await this._run('INSERT INTO collection_request_items(request_id,ordinal,job_id,input,deduplicated) VALUES(?,?,?,?,?)',
                        [requestId, ordinal, result.job.id, JSON.stringify(item.input), result.deduplicated ? 1 : 0]);
                }
            }
            const rows = await this._all(`SELECT i.deduplicated AS request_deduplicated,j.* FROM collection_request_items i
                JOIN collection_jobs j ON j.id=i.job_id WHERE i.request_id=? ORDER BY i.ordinal`, [requestId]);
            const jobs = rows.map(row => ({ job: decode(row), deduplicated: row.request_deduplicated === 1 }));
            return { requestId, replayed: Boolean(existing), jobs,
                enqueued: existing ? 0 : jobs.filter(item => !item.deduplicated).length,
                deduplicated: jobs.filter(item => item.deduplicated).length };
        }));
    }

    get(id) { return this._exclusive(async () => decode(await this._get('SELECT * FROM collection_jobs WHERE id = ?', [id]))); }

    list({ limit = 20 } = {}) {
        if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw invalid('limit must be between 1 and 100.');
        return this._exclusive(async () => (await this._all('SELECT * FROM collection_jobs ORDER BY created_at DESC, id DESC LIMIT ?', [limit])).map(decode));
    }

    listJobs({ status, page = 1, perPage = 20 } = {}) {
        if (status !== undefined && !jobStatuses.has(status)) throw invalid('Unsupported job status.');
        if (!Number.isInteger(page) || page < 1 || page > 1000000) throw invalid('page must be between 1 and 1000000.');
        if (!Number.isInteger(perPage) || perPage < 1 || perPage > 100) throw invalid('perPage must be between 1 and 100.');
        return this._exclusive(() => this._transaction(async () => {
            const where = status === undefined ? '' : ' WHERE status=?';
            const params = status === undefined ? [] : [status];
            const { total } = await this._get(`SELECT COUNT(*) AS total FROM collection_jobs${where}`, params);
            const rows = await this._all(`SELECT * FROM collection_jobs${where} ORDER BY created_at DESC,id DESC LIMIT ? OFFSET ?`, [...params, perPage, (page - 1) * perPage]);
            return { data: rows.map(decode), total, page, perPage };
        }));
    }

    async _editableJob(id, held = false) {
        const row = await this._get('SELECT * FROM collection_jobs WHERE id=?', [id]);
        if (!row) throw jobError('JOB_NOT_FOUND', 'Collection job does not exist.');
        if (await this._get(`SELECT b.id FROM collection_batch_items i JOIN collection_batches b ON b.id=i.batch_id
            WHERE i.job_id=? AND b.status='active' LIMIT 1`, [id])) throw jobError('JOB_FROZEN', 'This job belongs to an active batch and cannot be changed until that batch settles.');
        if (held ? row.status !== 'needs_review' : !['pending', 'retry_wait'].includes(row.status)) {
            throw jobError(held ? 'JOB_NOT_HELD' : 'JOB_NOT_EDITABLE', held ? 'Only a needs_review job can be reviewed.' : 'Only pending or retry_wait jobs can be changed.');
        }
        return row;
    }

    async _recordJobEvent(before, action, reason = null) {
        const after = decode(await this._get('SELECT * FROM collection_jobs WHERE id=?', [before.id]));
        await this._run('INSERT INTO collection_job_events(id,job_id,action,reason,created_at,before_snapshot,after_snapshot) VALUES(?,?,?,?,?,?,?)',
            [randomUUID(), before.id, action, reason, Date.now(), JSON.stringify(decode(before)), JSON.stringify(after)]);
        return after;
    }

    updatePendingJob(id, patch) {
        validateJobPatch(patch);
        return this._exclusive(() => this._transaction(async () => {
            const row = await this._editableJob(id);
            const input = parse(row.input);
            if (row.result && Object.keys(patch).some(key => ['noSummary', 'forceSummary', 'downloadMedia', 'useBrowser', 'video'].includes(key) && JSON.stringify(input[key]) !== JSON.stringify(patch[key]))) {
                throw jobError('JOB_CHECKPOINTED', 'Collection has already saved a result; its collection options cannot be changed.');
            }
            if (row.video_task_json && patch.video !== undefined && patch.video !== input.video) {
                throw jobError('JOB_CHECKPOINTED', 'A video task has already been submitted; its source routing cannot be changed.');
            }
            const maxAttempts = patch.maxAttempts ?? row.max_attempts;
            if (maxAttempts <= row.attempts) throw invalid('maxAttempts must exceed the attempts already made.');
            const { maxAttempts: ignored, ...inputPatch } = patch;
            const nextInput = { ...input, ...inputPatch };
            await this._run('UPDATE collection_jobs SET input=?,priority=?,max_attempts=?,flomo_status=?,updated_at=? WHERE id=?',
                [JSON.stringify(nextInput), patch.priority === undefined ? row.priority : Number(patch.priority), maxAttempts,
                    patch.flomo === undefined ? row.flomo_status : patch.flomo ? 'pending' : 'skipped', Date.now(), id]);
            return this._recordJobEvent(row, 'update');
        }));
    }

    cancelPendingJob(id, { reason } = {}) {
        const why = reviewReason(reason);
        return this._exclusive(() => this._transaction(async () => {
            const row = await this._editableJob(id);
            await this._run("UPDATE collection_jobs SET status='cancelled',stage='cancelled',owner=NULL,lease_until=NULL,updated_at=?,error=? WHERE id=?",
                [Date.now(), JSON.stringify({ code: 'JOB_CANCELLED', message: why || 'Cancelled before processing.', retryable: false }), id]);
            return this._recordJobEvent(row, 'cancel', why);
        }));
    }

    reviewHeldJob(id, { action, reason, flomo = false } = {}) {
        const why = reviewReason(reason, true);
        if (!['retry', 'cancel'].includes(action)) throw invalid('Review action must be retry or cancel.');
        if (typeof flomo !== 'boolean') throw invalid('flomo must be boolean.');
        if (action === 'cancel' && flomo) throw invalid('Cancelling a job cannot authorize Flomo delivery.');
        return this._exclusive(() => this._transaction(async () => {
            const row = await this._editableJob(id, true);
            if (action === 'retry') {
                const duplicate = await this._get("SELECT status FROM collection_jobs WHERE target=? AND id!=? AND status IN ('pending','running','retry_wait','needs_review') LIMIT 1", [row.target, id]);
                if (duplicate) throw jobError(duplicate.status === 'needs_review' ? 'JOB_TARGET_HELD' : 'JOB_TARGET_ACTIVE', 'Another unresolved job exists for this target; resolve it before retrying this job.');
                const input = { ...parse(row.input), flomo };
                await this._run("UPDATE collection_jobs SET input=?,status='pending',stage=?,max_attempts=?,flomo_status=?,error=NULL,owner=NULL,lease_until=NULL,updated_at=?,available_at=? WHERE id=?",
                    [JSON.stringify(input), row.result ? 'collected' : 'queued', Math.max(row.max_attempts, row.attempts + 1), flomo ? 'pending' : 'skipped', Date.now(), Date.now(), id]);
            } else {
                await this._run("UPDATE collection_jobs SET status='cancelled',stage='cancelled',owner=NULL,lease_until=NULL,updated_at=?,error=? WHERE id=?",
                    [Date.now(), JSON.stringify({ code: 'JOB_CANCELLED', message: why, retryable: false }), id]);
            }
            return this._recordJobEvent(row, `review_${action}`, why);
        }));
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
            // A batch owns its entire frozen membership until settlement. Do not
            // let an accidentally started continuous consumer steal its retries.
            if (await this._get("SELECT id FROM collection_batches WHERE status='active'")) return null;
            await this._recoverExpired(now);
            const job = await this._get(`SELECT * FROM collection_jobs WHERE status IN ('pending','retry_wait')
                AND available_at <= ? ORDER BY priority DESC,available_at,created_at,id LIMIT 1`, [now]);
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
        const video = completedVideoUpdate(result);
        return this._ownedUpdate(id, workerId, "result=?,stage='collected'" + video.sql, [JSON.stringify(result), ...video.values]);
    }

    /** Expected external processing is durable waiting, not a failed collection attempt. */
    deferVideo(id, workerId, videoTask, { delayMs = 60000 } = {}) {
        if (!videoTask || typeof videoTask !== 'object' || Array.isArray(videoTask)
            || typeof videoTask.taskId !== 'string' || !videoTask.taskId.trim()) throw invalid('A video task ID is required.');
        const payload = JSON.stringify(videoTask);
        if (payload.length > 16000) throw invalid('Video task metadata exceeds 16000 characters.');
        if (!Number.isInteger(delayMs) || delayMs < 0 || delayMs > 86400000) throw invalid('Video poll delay must be between 0 and 86400000 milliseconds.');
        return this._exclusive(() => this._transaction(async () => {
            const now = Date.now();
            const updated = await this._run(`UPDATE collection_jobs SET status='retry_wait',stage='waiting_video',
                video_task_json=?,attempts=MAX(0,attempts-1),error=NULL,owner=NULL,lease_until=NULL,updated_at=?,available_at=?
                WHERE id=? AND owner=? AND status='running' AND lease_until>? AND result IS NULL AND flomo_status!='sending'`,
                [payload, now, now + delayMs, id, workerId, now]);
            return updated.changes === 1;
        }));
    }

    markFlomoSending(id, workerId) {
        return this._ownedUpdate(id, workerId, "flomo_status='sending',stage='sending_flomo'", []);
    }

    succeed(id, workerId, result, flomoStatus = 'skipped') {
        const video = completedVideoUpdate(result);
        return this._ownedUpdate(id, workerId, "status='succeeded',stage='completed',result=?,error=NULL,flomo_status=?,owner=NULL,lease_until=NULL" + video.sql,
            [JSON.stringify(result), flomoStatus, ...video.values]);
    }

    fail(id, workerId, error, { retryBaseMs = 2000, videoTask } = {}) {
        const video = failedVideoUpdate(videoTask);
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
                updated_at=?,available_at=?${video.sql} WHERE id=?`, [retry ? 'retry_wait' : 'failed', retry ? 'waiting_retry' : 'failed', JSON.stringify(error),
                now, now + (retry ? Math.min(retryBaseMs * 2 ** (job.attempts - 1), 3600000) : 0), ...video.values, id]);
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

    async _batch(id) {
        const batch = batchView(await this._get('SELECT * FROM collection_batches WHERE id=?', [id]));
        if (!batch) return null;
        const items = await this._all('SELECT * FROM collection_batch_items WHERE batch_id=? ORDER BY ordinal', [id]);
        batch.items = [];
        for (const item of items) batch.items.push({ jobId: item.job_id, state: item.state,
            job: parse(item.snapshot) ?? decode(await this._get('SELECT * FROM collection_jobs WHERE id=?', [item.job_id])) });
        return batch;
    }

    getBatch(id) { return this._exclusive(() => this._batch(id)); }

    listBatches({ limit = 20, offset = 0, status } = {}) {
        if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw invalid('limit must be between 1 and 100.');
        if (!Number.isInteger(offset) || offset < 0 || offset > 100000000) throw invalid('offset must be between 0 and 100000000.');
        if (status !== undefined && !['active', 'completed'].includes(status)) throw invalid('Batch status must be active or completed.');
        return this._exclusive(async () => (await this._all(`SELECT * FROM collection_batches${status === undefined ? '' : ' WHERE status=?'} ORDER BY created_at DESC,rowid DESC LIMIT ? OFFSET ?`,
            [...(status === undefined ? [] : [status]), limit, offset])).map(batchView));
    }

    async _ownedBatch(id, workerId, now = Date.now()) {
        const batch = await this._get("SELECT * FROM collection_batches WHERE id=? AND status='active' AND owner=? AND lease_until>?", [id, workerId, now]);
        if (!batch) throw batchLeaseLost();
        return batch;
    }

    async _snapshotSettledItems(batchId) {
        const rows = await this._all(`SELECT j.* FROM collection_batch_items i JOIN collection_jobs j ON i.job_id=j.id
            WHERE i.batch_id=? AND i.state='running' AND j.status!='running'`, [batchId]);
        for (const row of rows) await this._run("UPDATE collection_batch_items SET state='completed',snapshot=? WHERE batch_id=? AND job_id=? AND state='running'",
            [JSON.stringify(decode(row)), batchId, row.id]);
    }

    /** Freeze a finite eligible set. An expired run resumes the same membership. */
    beginBatch({ workerId, leaseMs = 30000, limit = 100, now = Date.now() }) {
        if (!Number.isInteger(limit) || limit < 1 || limit > 10000) throw invalid('Batch limit must be between 1 and 10000.');
        return this._exclusive(() => this._transaction(async () => {
            let batch = await this._get("SELECT * FROM collection_batches WHERE status='active'");
            if (batch) {
                if (batch.owner && batch.lease_until > now) return { busy: true, batch: await this._batch(batch.id) };
                const live = await this._get(`SELECT j.id FROM collection_batch_items i JOIN collection_jobs j ON i.job_id=j.id
                    WHERE i.batch_id=? AND j.status='running' AND j.lease_until>? LIMIT 1`, [batch.id, now]);
                if (live) return { busy: true, batch: await this._batch(batch.id) };
                await this._recoverExpired(now);
                // A crashed attempt is accounted for in this round, never retried
                // twice inside the same batch. Its checkpoint remains for next round.
                await this._snapshotSettledItems(batch.id);
                await this._run('UPDATE collection_batches SET owner=?,lease_until=?,updated_at=? WHERE id=?', [workerId, now + leaseMs, now, batch.id]);
                return { busy: false, resumed: true, batch: await this._batch(batch.id) };
            }
            if (await this._get("SELECT id FROM collection_jobs WHERE status='running' AND lease_until>? LIMIT 1", [now])) {
                return { busy: true, reason: 'collection_already_running', batch: null };
            }
            await this._recoverExpired(now);
            const rows = await this._all(`SELECT id FROM collection_jobs WHERE status IN ('pending','retry_wait')
                AND available_at<=? ORDER BY priority DESC,available_at,created_at,id LIMIT ?`, [now, limit]);
            if (!rows.length) return { busy: false, batch: null };
            const id = randomUUID();
            await this._run("INSERT INTO collection_batches(id,status,owner,lease_until,created_at,updated_at) VALUES(?,'active',?,?,?,?)",
                [id, workerId, now + leaseMs, now, now]);
            for (const [ordinal, row] of rows.entries()) await this._run('INSERT INTO collection_batch_items(batch_id,job_id,ordinal) VALUES(?,?,?)', [id, row.id, ordinal]);
            return { busy: false, resumed: false, batch: await this._batch(id) };
        }));
    }

    claimBatchJob({ batchId, workerId, leaseMs = 30000, now = Date.now() }) {
        return this._exclusive(() => this._transaction(async () => {
            await this._ownedBatch(batchId, workerId, now);
            const job = await this._get(`SELECT j.* FROM collection_batch_items i JOIN collection_jobs j ON i.job_id=j.id
                WHERE i.batch_id=? AND i.state='pending' AND j.status IN ('pending','retry_wait') ORDER BY i.ordinal LIMIT 1`, [batchId]);
            if (!job) return null;
            await this._run("UPDATE collection_batch_items SET state='running' WHERE batch_id=? AND job_id=?", [batchId, job.id]);
            await this._run("UPDATE collection_jobs SET status='running',stage=?,attempts=attempts+1,owner=?,lease_until=?,updated_at=? WHERE id=?",
                [job.result ? 'collected' : 'collecting', workerId, now + leaseMs, now, job.id]);
            return decode(await this._get('SELECT * FROM collection_jobs WHERE id=?', [job.id]));
        }));
    }

    heartbeatBatch(batchId, workerId, leaseMs = 30000, now = Date.now()) {
        return this._exclusive(() => this._transaction(async () => {
            await this._ownedBatch(batchId, workerId, now);
            await this._run('UPDATE collection_batches SET lease_until=?,updated_at=? WHERE id=?', [now + leaseMs, now, batchId]);
            await this._run(`UPDATE collection_jobs SET lease_until=?,updated_at=? WHERE owner=? AND status='running' AND lease_until>?
                AND id IN (SELECT job_id FROM collection_batch_items WHERE batch_id=? AND state='running')`, [now + leaseMs, now, workerId, now, batchId]);
            return true;
        }));
    }

    completeBatchJob(batchId, workerId) {
        return this._exclusive(() => this._transaction(async () => {
            await this._ownedBatch(batchId, workerId);
            await this._snapshotSettledItems(batchId);
        }));
    }

    finishBatch(batchId, workerId, { release = false } = {}) {
        return this._exclusive(() => this._transaction(async () => {
            await this._ownedBatch(batchId, workerId);
            await this._snapshotSettledItems(batchId);
            const rows = await this._all('SELECT state,snapshot FROM collection_batch_items WHERE batch_id=?', [batchId]);
            if (rows.some(row => row.state !== 'completed')) {
                if (release) await this._run('UPDATE collection_batches SET owner=NULL,lease_until=0,updated_at=? WHERE id=?', [Date.now(), batchId]);
                return this._batch(batchId);
            }
            const stats = { total: rows.length, succeeded: 0, skipped: 0, retrying: 0, waiting: 0, failed: 0, uncertain: 0 };
            for (const row of rows) {
                const job = parse(row.snapshot);
                if (job.status === 'succeeded') { stats.succeeded++; if (job.result?.existed) stats.skipped++; }
                else if (job.status === 'retry_wait' && job.stage === 'waiting_video') stats.waiting++;
                else if (['pending', 'retry_wait'].includes(job.status)) stats.retrying++;
                else stats.failed++;
                if (job.flomoStatus === 'uncertain') stats.uncertain++;
            }
            const now = Date.now();
            await this._run("UPDATE collection_batches SET status='completed',owner=NULL,lease_until=NULL,updated_at=?,completed_at=?,stats=? WHERE id=?",
                [now, now, JSON.stringify(stats), batchId]);
            return this._batch(batchId);
        }));
    }

    queueStatus() {
        return this._exclusive(async () => {
            const rows = await this._all('SELECT status,COUNT(*) AS count FROM collection_jobs GROUP BY status');
            const counts = { pending: 0, running: 0, retry_wait: 0, succeeded: 0, failed: 0, needs_review: 0, cancelled: 0 };
            for (const row of rows) counts[row.status] = row.count;
            const active = await this._get("SELECT * FROM collection_batches WHERE status='active'");
            const latest = await this._get('SELECT * FROM collection_batches ORDER BY created_at DESC,rowid DESC LIMIT 1');
            const waiting = await this._get("SELECT COUNT(*) AS count FROM collection_jobs WHERE status='retry_wait' AND stage='waiting_video'");
            return { counts, waitingVideo: waiting.count, activeBatch: batchView(active), latestBatch: batchView(latest) };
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
