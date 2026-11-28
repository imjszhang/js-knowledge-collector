import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { JobStore } from './job-store.js';
import { runBatch } from './batch-worker.js';
import { runWorker } from './job-worker.js';

async function fixture(t) {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'knowledge-batches-'));
    const config = { jobsDbPath: path.join(directory, 'jobs.db'),
        worker: { mode: 'scheduled', leaseMs: 300, retryBaseMs: 1 }, schedule: { batchLimit: 100 } };
    const stores = [];
    const open = async () => { const store = await new JobStore(config.jobsDbPath).connect(); stores.push(store); return store; };
    const store = await open();
    t.after(async () => { for (const item of stores) await item.close(); await fs.rm(directory, { recursive: true, force: true }); });
    return { directory, config, store, open };
}

test('bulk intake is atomic, preserves sources, and replays the original jobs after completion', async t => {
    const { store, config, open } = await fixture(t);
    const inputs = [{ url: 'https://EXAMPLE.com/a#fragment', tags: ['AI'], note: 'read later', autoTags: false, priority: true }];
    const first = await store.enqueueMany(inputs, { requestId: 'message-1', source: { chatId: 'chat-one', messageId: '1' } });
    const other = await open();
    const second = await other.enqueueMany([{ url: 'https://example.com/a', note: 'another person' }], { requestId: 'message-2', source: { chatId: 'chat-two' } });
    assert.equal(second.jobs[0].job.id, first.jobs[0].job.id);
    assert.equal(second.deduplicated, 1);
    assert.equal(first.jobs[0].job.priority, true);
    assert.deepEqual(first.jobs[0].job.input.tags, ['AI']);
    const rows = await store._all('SELECT input FROM collection_request_items ORDER BY request_id');
    assert.equal(JSON.parse(rows[1].input).note, 'another person');
    await runBatch({ config, collect: async () => ({ record_id: 'saved' }) });
    const replay = await store.enqueueMany(inputs, { source: { messageId: '1', chatId: 'chat-one' }, requestId: 'message-1' });
    assert.equal(replay.replayed, true);
    assert.equal(replay.enqueued, 0);
    assert.equal(replay.jobs[0].job.status, 'succeeded');
    assert.equal((await store.list({ limit: 100 })).length, 1);
    await assert.rejects(store.enqueueMany([{ url: 'https://example.com/changed' }], { requestId: 'message-1' }), { code: 'REQUEST_CONFLICT' });
    assert.throws(() => store.enqueueMany([{ url: 'https://example.com/valid' }, { url: 'ftp://invalid' }], { requestId: 'bad' }), { code: 'INVALID_INPUT' });
    assert.equal((await store.list({ limit: 100 })).length, 1);
});

test('a finite batch freezes membership, does one attempt per item, and retains its original summary', async t => {
    const { store, config } = await fixture(t);
    await store.enqueueMany([{ url: 'https://example.com/fail', priority: true }, { url: 'https://example.com/ok' }]);
    let late;
    const first = await runBatch({ config, collect: async input => {
        if (input.url.endsWith('/fail')) {
            late = await store.enqueue({ url: 'https://example.com/late' });
            assert.equal(await store.claim({ workerId: 'continuous', leaseMs: 100 }), null);
            throw Object.assign(new Error('retry next batch'), { retryable: true, code: 'NETWORK' });
        }
        return { record_id: 'saved' };
    } });
    assert.equal(first.processed, 2);
    assert.equal(first.batch.stats.retrying, 1);
    assert.equal(first.batch.stats.succeeded, 1);
    assert.equal((await store.get(late.job.id)).status, 'pending');
    const before = JSON.stringify(first.batch);
    await delay(5);
    const second = await runBatch({ config, collect: async () => ({ record_id: 'saved-next-round' }) });
    assert.equal(second.processed, 2);
    assert.notEqual(second.batch.id, first.batch.id);
    assert.equal(JSON.stringify(await store.getBatch(first.batch.id)), before);
    assert.equal((await runBatch({ config })).silent, true);
});

test('concurrent bulk intake deduplicates across sources and within forced requests', async t => {
    const { store, open } = await fixture(t);
    const other = await open();
    const [one, two] = await Promise.all([
        store.enqueueMany([{ url: 'https://example.com/shared' }], { requestId: 'one' }),
        other.enqueueMany([{ url: 'https://example.com/shared' }], { requestId: 'two' }),
    ]);
    assert.equal(one.jobs[0].job.id, two.jobs[0].job.id);
    const forced = await store.enqueueMany([
        { url: 'https://example.com/shared', force: true },
        { url: 'https://example.com/shared#section', force: true },
    ], { requestId: 'forced' });
    assert.equal(forced.enqueued, 1);
    assert.equal(forced.deduplicated, 1);
    assert.notEqual(forced.jobs[0].job.id, one.jobs[0].job.id);
    assert.equal(forced.jobs[0].job.id, forced.jobs[1].job.id);
});

test('overlapping ticks share one batch while intake remains available', async t => {
    const { store, config } = await fixture(t);
    await store.enqueue({ url: 'https://example.com/first' });
    let enter, release;
    const started = new Promise(resolve => { enter = resolve; });
    const waiting = new Promise(resolve => { release = resolve; });
    const first = runBatch({ config, collect: async () => { enter(); await waiting; return { record_id: 'first' }; } });
    await started;
    const second = await runBatch({ config, collect: async () => { throw new Error('must not execute'); } });
    assert.equal(second.busy, true);
    assert.equal(second.silent, true);
    const intake = await store.enqueueMany([{ url: 'https://example.com/new' }], { requestId: 'during-collection' });
    assert.equal(intake.enqueued, 1);
    await delay(400); // live batch heartbeat must keep the frozen job exclusively owned
    assert.equal((await runBatch({ config })).busy, true);
    release();
    const result = await first;
    assert.equal(result.processed, 1);
    assert.equal((await store.queueStatus()).counts.pending, 1);
});

test('aborting drains the current item and resumes the same frozen batch', async t => {
    const { store, config } = await fixture(t);
    await store.enqueueMany([{ url: 'https://example.com/a' }, { url: 'https://example.com/b' }]);
    const controller = new AbortController();
    const first = await runBatch({ config, signal: controller.signal, collect: async () => {
        controller.abort(); return { record_id: 'first' };
    } });
    assert.equal(first.processed, 1);
    assert.equal(first.batch.status, 'active');
    assert.equal(first.silent, true);
    await store.enqueue({ url: 'https://example.com/next-round' });
    const resumed = await runBatch({ config, collect: async () => ({ record_id: 'second' }) });
    assert.equal(resumed.resumed, true);
    assert.equal(resumed.batch.id, first.batch.id);
    assert.equal(resumed.processed, 1);
    assert.equal(resumed.batch.stats.succeeded, 2);
    assert.equal((await store.queueStatus()).counts.pending, 1);
});

test('crashed attempts are deferred to next round and checkpointed collection is not repeated', async t => {
    const { store, config } = await fixture(t);
    await store.enqueueMany([{ url: 'https://example.com/crashed', priority: true, flomo: true }, { url: 'https://example.com/unstarted' }]);
    const begun = await store.beginBatch({ workerId: 'old', leaseMs: 30 });
    const job = await store.claimBatchJob({ batchId: begun.batch.id, workerId: 'old', leaseMs: 30 });
    await store.checkpoint(job.id, 'old', { record_id: 'checkpoint', existed: false });
    await delay(45);
    const resumed = await runBatch({ config, collect: async input => {
        assert.ok(input.url.endsWith('/unstarted')); return { record_id: 'other' };
    } });
    assert.equal(resumed.batch.id, begun.batch.id);
    assert.equal(resumed.batch.stats.retrying, 1);
    assert.equal(await store.succeed(job.id, 'old', { record_id: 'stale' }), false);
    let sends = 0;
    const next = await runBatch({ config,
        collect: async () => { throw new Error('must use persisted collection checkpoint'); },
        sendFlomo: async ({ id }) => { assert.equal(id, 'checkpoint'); sends++; return { sentToFlomo: true }; },
    });
    assert.equal(next.batch.stats.succeeded, 1);
    assert.equal(sends, 1);
});

test('a batch crash after Flomo send intent settles uncertain without resending', async t => {
    const { store, config } = await fixture(t);
    await store.enqueue({ url: 'https://example.com/flomo', flomo: true });
    const begun = await store.beginBatch({ workerId: 'old', leaseMs: 30 });
    const job = await store.claimBatchJob({ batchId: begun.batch.id, workerId: 'old', leaseMs: 30 });
    await store.checkpoint(job.id, 'old', { record_id: 'stored' });
    await store.markFlomoSending(job.id, 'old');
    await delay(45);
    const resumed = await runBatch({ config,
        collect: async () => { throw new Error('must not collect'); },
        sendFlomo: async () => { throw new Error('must not send'); },
    });
    assert.equal(resumed.processed, 0);
    assert.equal(resumed.batch.stats.uncertain, 1);
    assert.equal(resumed.batch.stats.succeeded, 1);
    assert.equal((await runBatch({ config })).batch, null);
});

test('expired batch owners cannot renew, claim, settle, or overwrite a recovered batch', async t => {
    const { store, open } = await fixture(t);
    const other = await open();
    await store.enqueueMany([{ url: 'https://example.com/old', priority: true }, { url: 'https://example.com/remaining' }]);
    const old = await store.beginBatch({ workerId: 'old', leaseMs: 25 });
    const interrupted = await store.claimBatchJob({ batchId: old.batch.id, workerId: 'old', leaseMs: 25 });
    await delay(40);
    const resumed = await other.beginBatch({ workerId: 'new', leaseMs: 30000 });
    assert.equal(resumed.resumed, true);
    assert.equal(resumed.batch.id, old.batch.id);
    assert.equal(resumed.batch.items[0].state, 'completed');
    for (const attempt of [
        () => store.heartbeatBatch(old.batch.id, 'old'),
        () => store.claimBatchJob({ batchId: old.batch.id, workerId: 'old' }),
        () => store.completeBatchJob(old.batch.id, 'old'),
        () => store.finishBatch(old.batch.id, 'old', { release: true }),
    ]) await assert.rejects(attempt(), { code: 'BATCH_LEASE_LOST' });
    assert.equal(await store.checkpoint(interrupted.id, 'old', { record_id: 'stale' }), false);
    assert.equal(await store.markFlomoSending(interrupted.id, 'old'), false);
    assert.equal(await store.succeed(interrupted.id, 'old', { record_id: 'stale' }), false);
    assert.equal(await store.fail(interrupted.id, 'old', { retryable: true }), false);
    assert.equal(await store.claim({ workerId: 'continuous' }), null);
    const remaining = await other.claimBatchJob({ batchId: old.batch.id, workerId: 'new' });
    assert.notEqual(remaining.id, interrupted.id);
    await other.succeed(remaining.id, 'new', { record_id: 'new-owner' });
    const settled = await other.finishBatch(old.batch.id, 'new');
    assert.equal(settled.stats.retrying, 1);
    assert.equal(settled.stats.succeeded, 1);
    assert.equal((await store.listBatches({ status: 'completed', limit: 1 }))[0].id, settled.id);
    assert.deepEqual(await store.listBatches({ status: 'completed', limit: 1, offset: 1 }), []);
    assert.deepEqual(await store.listBatches({ status: 'active' }), []);
});

test('a released batch waits for a live job lease and empty recovery settles saved success', async t => {
    const { store } = await fixture(t);
    await store.enqueue({ url: 'https://example.com/live-job' });
    const begun = await store.beginBatch({ workerId: 'old', leaseMs: 30000 });
    const job = await store.claimBatchJob({ batchId: begun.batch.id, workerId: 'old', leaseMs: 30000 });
    await store.finishBatch(begun.batch.id, 'old', { release: true });
    assert.equal((await store.beginBatch({ workerId: 'waiting' })).busy, true);
    // The old collector may still finish its already-authorized attempt. A new
    // owner waits until that attempt has settled before recovering the batch.
    await store.succeed(job.id, 'old', { record_id: 'stored-before-exit' });
    const recovered = await store.beginBatch({ workerId: 'new' });
    assert.equal(recovered.resumed, true);
    assert.equal(await store.claimBatchJob({ batchId: begun.batch.id, workerId: 'new' }), null);
    const settled = await store.finishBatch(begun.batch.id, 'new');
    assert.equal(settled.stats.succeeded, 1);
    assert.equal(settled.items[0].job.result.record_id, 'stored-before-exit');
});

test('reviewed interrupted jobs collect without Flomo unless delivery was explicitly authorized', async t => {
    const { store, config } = await fixture(t);
    const one = await store.enqueue({ url: 'https://example.com/review-default', flomo: true });
    const two = await store.enqueue({ url: 'https://example.com/review-explicit', flomo: true });
    await store._run("UPDATE collection_jobs SET status='needs_review',flomo_status='uncertain'");
    await store.reviewHeldJob(one.job.id, { action: 'retry', reason: 'Resume collection only' });
    await store.reviewHeldJob(two.job.id, { action: 'retry', reason: 'Flomo checked; delivery authorized', flomo: true });
    const sent = [];
    const report = await runBatch({ config, collect: async input => ({ record_id: input.url }),
        sendFlomo: async ({ id }) => { sent.push(id); return { sentToFlomo: true }; } });
    assert.equal(report.batch.stats.succeeded, 2);
    assert.deepEqual(sent, ['https://example.com/review-explicit']);
});

test('scheduled configuration refuses continuous consumption and held legacy jobs stay held', async t => {
    const { config, store } = await fixture(t);
    const first = await store.enqueue({ url: 'https://example.com/review' });
    await store._run("UPDATE collection_jobs SET status='needs_review',stage='legacy_review' WHERE id=?", [first.job.id]);
    const again = await store.enqueue({ url: 'https://example.com/review', force: true });
    assert.equal(again.job.id, first.job.id);
    assert.equal(again.job.status, 'needs_review');
    assert.equal((await store.queueStatus()).counts.needs_review, 1);
    assert.equal((await runBatch({ config })).silent, true);
    await assert.rejects(runWorker({ config, once: true }), { code: 'WORKER_MODE_SCHEDULED' });
});

test('finite batch collects local files through the real shared service', async t => {
    const { directory, config, store } = await fixture(t);
    // Cold imports may block longer than the short leases used by race tests.
    config.worker.leaseMs = 30000;
    Object.assign(config, { dataDir: directory, dbPath: path.join(directory, 'articles.db'), workDir: path.join(directory, 'work'),
        exportDir: path.join(directory, 'exports'), remote: { enabled: false }, llm: {} });
    const article = path.join(directory, '批次资料.md');
    await fs.writeFile(article, '# Scheduled collection\n\nA real document handled in a finite batch.');
    await store.enqueueMany([{ path: article, noSummary: true }], { requestId: 'local-proof' });
    const result = await runBatch({ config });
    const saved = result.batch.items[0].job.result;
    assert.ok(saved.record_id);
    assert.equal(result.batch.status, 'completed');
    const { createKnowledgeService } = await import('./knowledge-service.js');
    const read = await createKnowledgeService(config).get({ id: saved.record_id });
    assert.match(read.content, /real document handled/);
});

test('videos span batches without blocking webpages, spending retries, or sending Flomo early', async t => {
    const { config, store, open } = await fixture(t);
    config.worker.leaseMs = 30000;
    const { job } = await store.enqueue({ url: 'https://example.com/video', video: true, flomo: true, priority: true }, { maxAttempts: 1 });
    await store.enqueue({ url: 'https://example.com/article', flomo: false });
    let ready = false;
    let videoCalls = 0;
    let sends = 0;
    const collect = async input => {
        if (!input.video) return { record_id: 'article' };
        videoCalls++;
        if (videoCalls > 1) assert.equal(input.videoTask.taskId, 'archive-task');
        if (!ready) throw Object.assign(new Error('Still transcribing'), {
            code: 'VIDEO_PENDING', videoTask: { taskId: 'archive-task', status: 'running' },
        });
        return { record_id: 'video-transcript' };
    };
    const sendFlomo = async ({ id }) => { assert.equal(id, 'video-transcript'); sends++; return { sentToFlomo: true }; };
    const first = await runBatch({ config, collect, sendFlomo });
    assert.equal(first.processed, 2);
    assert.equal(first.waiting, 1);
    assert.equal(first.succeeded, 1);
    assert.equal(first.batch.status, 'completed');
    assert.equal(first.batch.stats.waiting, 1);
    assert.equal(first.batch.stats.retrying, 0);
    assert.equal(first.batch.stats.failed, 0);
    assert.equal(sends, 0);
    const frozen = JSON.stringify(first.batch);
    await store.close();
    const reopened = await open();
    assert.equal((await reopened.get(job.id)).videoTask.taskId, 'archive-task');
    for (let poll = 0; poll < 4; poll++) {
        const result = await runBatch({ config, collect, sendFlomo });
        assert.equal(result.waiting, 1);
        const pending = await reopened.get(job.id);
        assert.equal(pending.attempts, 0);
        assert.equal(pending.error, null);
        assert.equal(pending.result, null);
        assert.equal(pending.stage, 'waiting_video');
    }
    assert.equal((await reopened.queueStatus()).waitingVideo, 1);
    assert.equal(sends, 0);
    ready = true;
    const done = await runBatch({ config, collect, sendFlomo });
    assert.equal(done.succeeded, 1);
    assert.equal(sends, 1);
    assert.equal((await reopened.get(job.id)).attempts, 1);
    assert.equal((await reopened.get(job.id)).flomoStatus, 'sent');
    assert.equal((await runBatch({ config, collect, sendFlomo })).processed, 0);
    assert.equal(sends, 1);
    assert.equal(JSON.stringify(await reopened.getBatch(first.batch.id)), frozen);
});

test('cancelled video waiting job is never imported or delivered by a later batch', async t => {
    const { config, store } = await fixture(t);
    const { job } = await store.enqueue({ url: 'https://example.com/cancel-video', video: true, flomo: true });
    await runBatch({ config, collect: async () => { throw Object.assign(new Error('Queued'), {
        code: 'VIDEO_PENDING', videoTask: { taskId: 'archive-cancel', status: 'queued' },
    }); } });
    await store.cancelPendingJob(job.id, { reason: 'User cancelled collection' });
    const report = await runBatch({ config,
        collect: async () => { throw new Error('Cancelled item must not be imported'); },
        sendFlomo: async () => { throw new Error('Cancelled item must not be delivered'); },
    });
    assert.equal(report.processed, 0);
    assert.equal((await store.get(job.id)).status, 'cancelled');
});

test('bounded batches rotate waiting videos so newer webpages are not starved', async t => {
    const { config, store } = await fixture(t);
    config.schedule.batchLimit = 1;
    const video = await store.enqueue({ url: 'https://example.com/old-waiting-video', video: true });
    const collect = async input => {
        if (input.video) throw Object.assign(new Error('Waiting'), {
            code: 'VIDEO_PENDING', videoTask: { taskId: 'slow-video', status: 'running' },
        });
        return { record_id: 'new-page' };
    };
    await runBatch({ config, collect });
    await delay(5);
    const page = await store.enqueue({ url: 'https://example.com/newer-page' });
    await delay(5);
    // The old video can be checked once more; it then moves behind the queued page.
    await runBatch({ config, collect });
    await runBatch({ config, collect });
    assert.equal((await store.get(page.job.id)).status, 'succeeded');
    assert.equal((await store.get(video.job.id)).stage, 'waiting_video');
});
