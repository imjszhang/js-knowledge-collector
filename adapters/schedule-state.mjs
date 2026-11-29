/** Business cadence and report receipts; collection jobs remain in JobStore. */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';

export function schedulePath(config) { return path.join(config.dataDir, 'collection-schedule.db'); }
const ACTIVE_REPORTS = "status IN ('pending','submitting','uncertain','submitted')";
export class ScheduleState {
    constructor(config, { readOnly = false } = {}) {
        this.config = config;
        const file = schedulePath(config);
        this.db = null;
        if (readOnly && !fs.existsSync(file)) return;
        if (!readOnly) fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
        this.db = new DatabaseSync(file, { readOnly });
        this.db.exec('PRAGMA busy_timeout=5000');
        if (!readOnly) this.db.exec(`PRAGMA journal_mode=WAL;
            CREATE TABLE IF NOT EXISTS collection_schedule (
                id INTEGER PRIMARY KEY CHECK(id=1), control TEXT NOT NULL, next_due_at INTEGER,
                updated_at INTEGER NOT NULL, token TEXT, lease_until INTEGER, last_batch_id TEXT,
                last_error TEXT, last_checked_at INTEGER, round INTEGER NOT NULL DEFAULT 0
            );
            CREATE TABLE IF NOT EXISTS collection_report_receipts (
                batch_id TEXT PRIMARY KEY, digest TEXT NOT NULL, summary TEXT NOT NULL,
                status TEXT NOT NULL, ticket_id TEXT, error TEXT, created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS collection_reports_active ON collection_report_receipts(created_at,batch_id)
                WHERE status IN ('pending','submitting','uncertain','submitted');
            CREATE INDEX IF NOT EXISTS collection_reports_updated ON collection_report_receipts(updated_at DESC);`);
    }
    close() { this.db?.close(); this.db = null; }
    current() {
        const row = this.db?.prepare('SELECT * FROM collection_schedule WHERE id=1').get();
        return row ? { control: row.control, nextDueAt: row.next_due_at, updatedAt: row.updated_at,
            token: row.token, leaseUntil: row.lease_until, lastBatchId: row.last_batch_id,
            lastError: row.last_error, lastCheckedAt: row.last_checked_at, round: row.round } : {
            control: this.config.schedule?.enabled ? 'enabled' : 'disabled', nextDueAt: null,
            updatedAt: null, token: null, leaseUntil: null, lastBatchId: null, lastError: null,
            lastCheckedAt: null, round: 0,
        };
    }
    transaction(fn) {
        this.db.exec('BEGIN IMMEDIATE');
        try { const result = fn(); this.db.exec('COMMIT'); return result; }
        catch(error) { this.db.exec('ROLLBACK'); throw error; }
    }
    initialize(now) {
        this.db.prepare('INSERT OR IGNORE INTO collection_schedule(id,control,next_due_at,updated_at) VALUES(1,?,?,?)')
            .run(this.config.schedule?.enabled ? 'enabled' : 'disabled', now, now);
    }
    control(value, now = Date.now()) {
        if (!['enabled', 'paused', 'disabled'].includes(value)) throw new Error('Invalid schedule control');
        return this.transaction(() => {
            this.initialize(now);
            this.db.prepare('UPDATE collection_schedule SET control=?,updated_at=? WHERE id=1').run(value, now);
            return this.current();
        });
    }
    reserve({ now = Date.now(), open = false, leaseMs = 30000 } = {}) {
        return this.transaction(() => {
            this.initialize(now);
            const state = this.current();
            this.db.prepare('UPDATE collection_schedule SET last_checked_at=? WHERE id=1').run(now);
            if (!open || !this.config.schedule?.enabled || state.control !== 'enabled') return { action: 'disabled' };
            if (state.token && state.leaseUntil > now) return { action: 'busy' };
            if (!state.token && state.nextDueAt > now) return { action: 'not_due', nextDueAt: state.nextDueAt };
            const token = randomUUID();
            this.db.prepare('UPDATE collection_schedule SET token=?,lease_until=?,updated_at=?,last_error=NULL WHERE id=1').run(token, now + leaseMs, now);
            return { action: state.token ? 'recovering' : 'opening', token, dueAt: state.nextDueAt ?? now };
        });
    }
    heartbeat(token, leaseMs, now = Date.now()) {
        return this.db.prepare('UPDATE collection_schedule SET lease_until=? WHERE id=1 AND token=? AND lease_until>?')
            .run(now + leaseMs, token, now).changes === 1;
    }
    settle(token, { batchId = null, error = null, retry = false, now = Date.now() } = {}) {
        return this.transaction(() => {
            const state = this.current();
            if (state.token !== token || state.leaseUntil <= now) throw Object.assign(new Error('Schedule lease lost'), { code: 'SCHEDULE_LEASE_LOST' });
            const step = this.config.schedule.intervalMinutes * 60000;
            const due = state.nextDueAt ?? now;
            // Skip missed intervals, never open many historical batches after sleep.
            const next = retry ? Math.min(due, now) : due + (Math.floor(Math.max(0, now - due) / step) + 1) * step;
            this.db.prepare(`UPDATE collection_schedule SET token=NULL,lease_until=NULL,next_due_at=?,updated_at=?,
                last_batch_id=COALESCE(?,last_batch_id),last_error=?,round=round+? WHERE id=1`)
                .run(next, now, batchId, error, batchId ? 1 : 0);
            return this.current();
        });
    }
    reports() { return this.db?.prepare('SELECT * FROM collection_report_receipts ORDER BY created_at,batch_id').all() ?? []; }
    /** Keyset pages include only unfinished reports; completed history never enters the watcher's hot path. */
    activeReports({ after = null, limit = 51 } = {}) {
        if (!Number.isInteger(limit) || limit < 1 || limit > 1001) throw new Error('Invalid report page limit');
        return this.db?.prepare(`SELECT * FROM collection_report_receipts WHERE ${ACTIVE_REPORTS}
            ${after ? 'AND (created_at > ? OR (created_at = ? AND batch_id > ?))' : ''}
            ORDER BY created_at,batch_id LIMIT ?`)
            .all(...(after ? [after.createdAt, after.createdAt, after.batchId] : []), limit) ?? [];
    }
    /** Small indexed projection for task facts; status/CLI history keeps the separate reports() API. */
    reportOverview() {
        return {
            activeReport: this.db?.prepare(`SELECT batch_id,ticket_id FROM collection_report_receipts
                WHERE ${ACTIVE_REPORTS} AND status='submitted' ORDER BY created_at,batch_id LIMIT 1`).get() ?? null,
            reportUpdatedAt: this.db?.prepare('SELECT updated_at FROM collection_report_receipts ORDER BY updated_at DESC LIMIT 1').get()?.updated_at ?? null,
        };
    }
    report(id) { return this.db?.prepare('SELECT * FROM collection_report_receipts WHERE batch_id=?').get(id) ?? null; }
    rememberReport({ batchId, digest, summary, now = Date.now() }) {
        const old = this.report(batchId);
        if (old && old.digest !== digest) throw new Error('Completed batch report changed');
        this.db.prepare(`INSERT OR IGNORE INTO collection_report_receipts(batch_id,digest,summary,status,created_at,updated_at)
            VALUES(?,?,?,'pending',?,?)`).run(batchId, digest, summary, now, now);
        return this.report(batchId);
    }
    transitionReport(id, previous, status, { ticketId = null, error = null, now = Date.now() } = {}) {
        return this.db.prepare('UPDATE collection_report_receipts SET status=?,ticket_id=COALESCE(?,ticket_id),error=?,updated_at=? WHERE batch_id=? AND status=?')
            .run(status, ticketId, error, now, id, previous).changes === 1;
    }
}

export function readScheduleOverview(config) {
    const state = new ScheduleState(config, { readOnly: true });
    try { return { ...state.current(), ...state.reportOverview() }; }
    finally { state.close(); }
}

export function readSchedule(config) {
    const state = new ScheduleState(config, { readOnly: true });
    try { return { ...state.current(), reports: state.reports().map(({ summary, ...row }) => row),
        enabled: !!config.schedule?.enabled, intervalMinutes: config.schedule?.intervalMinutes ?? 30,
        timeZone: config.schedule?.timeZone ?? 'Asia/Shanghai', notificationEnabled: !!config.schedule?.notify }; }
    finally { state.close(); }
}
