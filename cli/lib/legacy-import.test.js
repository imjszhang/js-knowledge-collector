import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sqlite3 from 'sqlite3';
import { JobStore } from './job-store.js';
import { importLegacyQueue } from './legacy-import.js';
import { runBatch } from './batch-worker.js';

const entry = (url, extra = {}) => ({ url, added_at: '2026-03-06T10:00:00+08:00', status: 'pending', retries: 0,
    tags: ['AI'], auto_tags: false, note: '保留备注', priority: false, flomo: null, noSummary: true, ...extra });
const lines = rows => rows.map(row => JSON.stringify(row)).join('\n') + (rows.length ? '\n' : '');

async function fixture(t) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'legacy-queue-import-'));
    const queueDir = path.join(dir, 'legacy');
    const config = { dataDir: path.join(dir, 'destination'), jobsDbPath: path.join(dir, 'destination/jobs.db') };
    await fs.mkdir(path.join(queueDir, 'archive'), { recursive: true });
    await fs.writeFile(path.join(queueDir, 'inbox.jsonl'), '');
    const stores = [];
    t.after(async () => {
        for (const store of stores) await store.close();
        await fs.rm(dir, { recursive: true, force: true });
    });
    return { dir, queueDir, config,
        write: (name, rows) => fs.writeFile(path.join(queueDir, name), lines(rows)),
        open: async () => { const store = await new JobStore(config.jobsDbPath).connect(); stores.push(store); return store; } };
}

async function successfulJob(f, legacy, { input: overrides = {}, flomoStatus = 'sent', createdOffset = 1,
    article = true, sourceUrl = legacy.url } = {}) {
    const store = await f.open();
    const input = { url: legacy.url, tags: legacy.tags, note: legacy.note, autoTags: legacy.auto_tags,
        noSummary: legacy.noSummary, force: false, forceSummary: false, downloadMedia: false,
        flomo: legacy.flomo, ...overrides };
    const { job } = await store.enqueue(input);
    const result = { ok: true, record_id: `record-${job.id}`, existed: false };
    await store._run("UPDATE collection_jobs SET status='succeeded',stage='completed',result=?,flomo_status=?,created_at=?,updated_at=? WHERE id=?",
        [JSON.stringify(result), flomoStatus, Date.parse(legacy.added_at) + createdOffset, Date.parse(legacy.added_at) + 100, job.id]);
    const before = await store.get(job.id);
    await store.close();
    f.config.dbPath = path.join(f.config.dataDir, 'articles.db');
    const db = await new Promise((resolve, reject) => {
        const connection = new sqlite3.Database(f.config.dbPath, error => error ? reject(error) : resolve(connection));
    });
    const run = (sql, args = []) => new Promise((resolve, reject) => db.run(sql, args, error => error ? reject(error) : resolve()));
    try {
        await run('CREATE TABLE IF NOT EXISTS jszhang_collected_articles(id TEXT PRIMARY KEY,source_url TEXT)');
        if (article) await run('INSERT INTO jszhang_collected_articles(id,source_url) VALUES(?,?)', [result.record_id, sourceUrl]);
    } finally { await new Promise((resolve, reject) => db.close(error => error ? reject(error) : resolve())); }
    return before;
}

test('legacy preview is read-only, preserves metadata and exposes unresolved inherited Flomo', async t => {
    const f = await fixture(t);
    await f.write('inbox.jsonl', [entry('https://example.com/one', { retries: 1, priority: true, last_error: 'timeout' })]);
    const before = await fs.readFile(path.join(f.queueDir, 'inbox.jsonl'));
    const result = await importLegacyQueue(f);
    assert.equal(result.applied, false);
    assert.equal(result.counts.pending, 1);
    assert.equal(result.counts.unresolvedFlomo, 1);
    assert.equal(result.items[0].input.note, '保留备注');
    assert.deepEqual(result.items[0].input.tags, ['AI']);
    assert.equal(result.items[0].attempts, 1);
    assert.equal(result.items[0].priority, true);
    assert.equal(await fs.stat(f.config.dataDir).catch(() => null), null);
    assert.deepEqual(await fs.readFile(path.join(f.queueDir, 'inbox.jsonl')), before);
    await assert.rejects(importLegacyQueue({ ...f, apply: true }), { code: 'LEGACY_CONFIG_REQUIRED' });
    assert.equal(await fs.stat(f.config.dataDir).catch(() => null), null);
});

test('import freezes a private snapshot, folds retry copies, holds interrupted rows and preserves terminal history', async t => {
    const f = await fixture(t);
    await fs.writeFile(path.join(f.queueDir, 'config.json'), JSON.stringify({ defaultFlomo: false }));
    const retry = entry('https://example.com/retry', { retries: 1, priority: true, last_error: 'old error' });
    const interrupted = entry('https://example.com/interrupted', { flomo: true });
    await f.write('inbox.jsonl', [retry, interrupted, entry('https://example.com/new')]);
    await f.write('batch-active.jsonl', [entry(retry.url, { status: 'failed', retries: 1 }), { ...interrupted, status: 'processing' },
        entry('https://example.com/terminal', { status: 'permanently_failed', retries: 3, last_error: 'never works' })]);
    await f.write('archive/batch-old.jsonl', [entry(retry.url, { status: 'failed', retries: 1 }), entry('https://example.com/history', { status: 'done' }), entry('https://example.com/archive-pending')]);
    const preview = await importLegacyQueue(f);
    const result = await importLegacyQueue({ ...f, apply: true, expectedDigest: preview.sourceDigest });
    assert.equal(result.applied, true);
    assert.equal(result.inserted, 4);
    assert.equal(result.counts.pending, 2);
    assert.equal(result.counts.needsReview, 1);
    assert.equal(result.counts.failed, 1);
    assert.equal(result.counts.history, 2);
    const store = await f.open();
    const jobs = await store.list({ limit: 100 });
    assert.equal(jobs.length, 4);
    const retryJob = jobs.find(job => job.target === retry.url);
    assert.equal(retryJob.attempts, 1);
    assert.equal(retryJob.maxAttempts, 3);
    assert.equal(retryJob.createdAt, Date.parse(retry.added_at));
    assert.deepEqual(retryJob.input.tags, ['AI']);
    assert.equal(retryJob.input.note, retry.note);
    assert.equal(retryJob.input.flomo, false);
    assert.equal(retryJob.error.message, 'old error');
    const held = jobs.find(job => job.target === interrupted.url);
    assert.equal(held.status, 'needs_review');
    assert.equal(held.flomoStatus, 'uncertain');
    assert.equal(jobs.find(job => job.target.endsWith('/terminal')).status, 'failed');
    const sources = await store._get('SELECT COUNT(*) AS count FROM legacy_queue_records');
    assert.equal(sources.count, 9);
    const snap = await fs.readFile(path.join(result.snapshotPath, 'inbox.jsonl'));
    assert.deepEqual(snap, await fs.readFile(path.join(f.queueDir, 'inbox.jsonl')));
    assert.equal((await fs.stat(path.join(result.snapshotPath, 'inbox.jsonl'))).mode & 0o077, 0);
    // Replaying an import after a destination job is complete does not enqueue it again.
    await store._run("UPDATE collection_jobs SET status='succeeded' WHERE id=?", [retryJob.id]);
    await store.close();
    const replay = await importLegacyQueue({ ...f, apply: true });
    assert.equal(replay.replayed, true);
    assert.equal((await (await f.open()).list({ limit: 100 })).length, 4);
});

test('legacy effective Flomo follows explicit entry, then queue config, then supplied old default', async t => {
    const f = await fixture(t);
    await fs.writeFile(path.join(f.queueDir, 'config.json'), JSON.stringify({ defaultFlomo: false }));
    await f.write('inbox.jsonl', [entry('https://example.com/explicit', { flomo: true }), entry('https://example.com/inherit')]);
    const preview = await importLegacyQueue({ ...f, defaultFlomo: true });
    assert.equal(preview.items.find(item => item.target.endsWith('/explicit')).input.flomo, true);
    assert.equal(preview.items.find(item => item.target.endsWith('/inherit')).input.flomo, false);
    await fs.unlink(path.join(f.queueDir, 'config.json'));
    const fallback = await importLegacyQueue({ ...f, defaultFlomo: true });
    assert.ok(fallback.items.every(item => item.input.flomo));
});

test('changed preview or already imported source cannot silently create a second generation', async t => {
    const f = await fixture(t);
    await f.write('inbox.jsonl', [entry('https://example.com/a', { flomo: false })]);
    const preview = await importLegacyQueue(f);
    await f.write('inbox.jsonl', [entry('https://example.com/b', { flomo: false })]);
    await assert.rejects(importLegacyQueue({ ...f, apply: true, expectedDigest: preview.sourceDigest }), { code: 'LEGACY_SOURCE_CHANGED' });
    assert.equal(await fs.stat(f.config.dataDir).catch(() => null), null);
    await importLegacyQueue({ ...f, apply: true });
    await f.write('inbox.jsonl', [entry('https://example.com/c', { flomo: false })]);
    await assert.rejects(importLegacyQueue({ ...f, apply: true }), { code: 'LEGACY_IMPORT_CONFLICT' });
    assert.equal((await (await f.open()).list()).length, 1);
});

test('a change during apply rolls back all imported jobs and the ledger', async t => {
    const f = await fixture(t);
    await f.write('inbox.jsonl', [entry('https://example.com/a', { flomo: false })]);
    class ChangingStore extends JobStore {
        async connect() {
            await super.connect();
            await f.write('inbox.jsonl', [entry('https://example.com/changed', { flomo: false })]);
            return this;
        }
    }
    await assert.rejects(importLegacyQueue({ ...f, apply: true }, { Store: ChangingStore }), { code: 'LEGACY_SOURCE_CHANGED' });
    const store = await f.open();
    assert.equal((await store.list()).length, 0);
    assert.equal(await store._get("SELECT name FROM sqlite_master WHERE name='legacy_queue_imports'"), undefined);
});

test('active destination worker prevents applying a migration', async t => {
    const f = await fixture(t);
    await f.write('inbox.jsonl', [entry('https://example.com/a', { flomo: false })]);
    const store = await f.open();
    await store.registerWorker({ id: 'running', hostname: 'test', leaseMs: 60000 });
    await store.close();
    await assert.rejects(importLegacyQueue({ ...f, apply: true }), { code: 'LEGACY_DESTINATION_BUSY' });
    assert.equal((await (await f.open()).list()).length, 0);
});

test('malformed rows and symlinked sources are rejected without silent loss', async t => {
    const f = await fixture(t);
    await fs.writeFile(path.join(f.queueDir, 'inbox.jsonl'), `${lines([entry('https://example.com/a')])}not-json\n`);
    await assert.rejects(importLegacyQueue(f), { code: 'LEGACY_INVALID_SOURCE' });
    assert.equal(await fs.stat(f.config.dataDir).catch(() => null), null);
    await fs.unlink(path.join(f.queueDir, 'inbox.jsonl'));
    await fs.writeFile(path.join(f.dir, 'outside'), lines([entry('https://example.com/a')]));
    await fs.symlink(path.join(f.dir, 'outside'), path.join(f.queueDir, 'inbox.jsonl'));
    await assert.rejects(importLegacyQueue(f));
});

test('matching later success reconciles to history only after record and delivery verification', async t => {
    const f = await fixture(t);
    const source = entry('https://example.com/already-completed', { status: 'processing', flomo: true });
    await f.write('inbox.jsonl', [source]);
    const completed = await successfulJob(f, source);
    const beforeFiles = await fs.readdir(f.config.dataDir);
    const preview = await importLegacyQueue(f);
    assert.deepEqual(preview.reconciliation, { completed: 1, needsReview: 0 });
    assert.equal(preview.counts.history, 1);
    assert.equal(preview.counts.pending, 0);
    assert.equal(preview.items[0].reconciliation.completedJobId, completed.id);
    assert.deepEqual(await fs.readdir(f.config.dataDir), beforeFiles);
    const result = await importLegacyQueue({ ...f, apply: true });
    assert.equal(result.inserted, 0);
    assert.equal(result.linked, 1);
    const store = await f.open();
    assert.deepEqual(await store.get(completed.id), completed);
    assert.equal((await store._get('SELECT job_id FROM legacy_queue_records')).job_id, completed.id);
    assert.equal((await store._get('SELECT completed_job_id FROM legacy_queue_reconciliations')).completed_job_id, completed.id);
});

test('saved collection with differing legacy requirements creates held checkpoint without modifying success', async t => {
    const f = await fixture(t);
    const source = entry('https://example.com/delivery-not-confirmed', { flomo: true });
    await f.write('inbox.jsonl', [source]);
    const completed = await successfulJob(f, source, { input: { tags: ['different'], flomo: false }, flomoStatus: 'skipped' });
    const preview = await importLegacyQueue(f);
    assert.deepEqual(preview.reconciliation, { completed: 0, needsReview: 1 });
    assert.equal(preview.counts.pending, 0);
    assert.equal(preview.counts.needsReview, 1);
    assert.deepEqual(preview.items[0].reconciliation.differences, ['tags', 'flomo_skipped']);
    const result = await importLegacyQueue({ ...f, apply: true });
    assert.equal(result.inserted, 1);
    const store = await f.open();
    const held = (await store.list()).find(job => job.status === 'needs_review');
    assert.ok(held);
    assert.equal(held.result.record_id, completed.result.record_id);
    assert.equal(held.input.legacy.reconciliation.completedJobId, completed.id);
    assert.equal(held.flomoStatus, 'uncertain');
    assert.deepEqual(await store.get(completed.id), completed);
    assert.equal((await store._get('SELECT job_id FROM legacy_queue_reconciliations')).job_id, held.id);
    // An explicit review uses the saved checkpoint and defaults to no delivery.
    await store.reviewHeldJob(held.id, { action: 'retry', reason: 'Verified existing article; resolve without sending.' });
    let collections = 0, deliveries = 0;
    await runBatch({ config: f.config, collect: async () => { collections++; throw new Error('must use checkpoint'); },
        sendFlomo: async () => { deliveries++; throw new Error('must not deliver'); } });
    assert.equal(collections, 0);
    assert.equal(deliveries, 0);
    assert.equal((await store.get(held.id)).status, 'succeeded');
    assert.deepEqual(await store.get(completed.id), completed);
    const replay = await importLegacyQueue({ ...f, apply: true });
    assert.equal(replay.replayed, true);
    assert.equal((await store.list()).length, 2);
});

test('URL-only success, old success and missing or wrong saved records cannot prove fulfillment', async t => {
    const f = await fixture(t);
    const old = entry('https://example.com/old', { flomo: false });
    const missing = entry('https://example.com/missing', { flomo: false });
    const wrong = entry('https://example.com/wrong', { flomo: false });
    await f.write('inbox.jsonl', [old, missing, wrong]);
    await successfulJob(f, old, { createdOffset: -100 });
    await successfulJob(f, missing, { article: false });
    await successfulJob(f, wrong, { sourceUrl: 'https://example.com/another-target' });
    const preview = await importLegacyQueue(f);
    assert.deepEqual(preview.reconciliation, { completed: 0, needsReview: 0 });
    assert.equal(preview.counts.pending, 3);
    assert.ok(preview.items.every(item => !item.reconciliation));
});

test('preview refuses uncheckpointed WAL instead of creating sidecars or using stale evidence', async t => {
    const f = await fixture(t);
    await f.write('inbox.jsonl', [entry('https://example.com/live-destination', { flomo: false })]);
    const store = await f.open();
    await store.enqueue({ url: 'https://example.com/another' });
    assert.ok((await fs.stat(`${f.config.jobsDbPath}-wal`)).size > 0);
    const before = await fs.readdir(f.config.dataDir);
    const wal = await fs.readFile(`${f.config.jobsDbPath}-wal`);
    await assert.rejects(importLegacyQueue(f), { code: 'LEGACY_DESTINATION_BUSY' });
    assert.deepEqual(await fs.readdir(f.config.dataDir), before);
    assert.deepEqual(await fs.readFile(`${f.config.jobsDbPath}-wal`), wal);
});

test('apply rechecks completion evidence inside its transaction', async t => {
    const f = await fixture(t);
    const source = entry('https://example.com/changing-evidence', { flomo: true });
    await f.write('inbox.jsonl', [source]);
    const completed = await successfulJob(f, source);
    assert.equal((await importLegacyQueue(f)).reconciliation.completed, 1);
    class ChangingEvidenceStore extends JobStore {
        async connect() {
            await super.connect();
            await this._run("UPDATE collection_jobs SET flomo_status='uncertain' WHERE id=?", [completed.id]);
            return this;
        }
    }
    const result = await importLegacyQueue({ ...f, apply: true }, { Store: ChangingEvidenceStore });
    assert.deepEqual(result.reconciliation, { completed: 0, needsReview: 1 });
    assert.equal(result.counts.pending, 0);
    assert.equal(result.inserted, 1);
    const store = await f.open();
    assert.equal((await store.get(completed.id)).status, 'succeeded');
    assert.equal((await store.list()).filter(job => job.status === 'needs_review').length, 1);
});
