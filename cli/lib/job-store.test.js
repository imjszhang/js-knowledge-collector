import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { JobStore } from './job-store.js';

async function fixture(t) {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'knowledge-jobs-'));
    const stores = [];
    t.after(async () => {
        for (const store of stores) await store.close();
        await fs.rm(directory, { recursive: true, force: true });
    });
    const open = async () => {
        const store = await new JobStore(path.join(directory, 'jobs.db')).connect();
        stores.push(store);
        return store;
    };
    return { directory, open, store: await open() };
}

test('canonical targets deduplicate active jobs; forced jobs are distinct', async (t) => {
    const { store, directory } = await fixture(t);
    const first = await store.enqueue({ url: 'https://EXAMPLE.com:443/a#section', noSummary: true });
    const duplicate = await store.enqueue({ url: 'https://example.com/a' });
    assert.equal(duplicate.deduplicated, true);
    assert.equal(duplicate.job.id, first.job.id);
    assert.equal(duplicate.job.input.noSummary, true);
    const forced = await store.enqueue({ url: 'https://example.com/a', force: true });
    const forcedAgain = await store.enqueue({ url: 'https://example.com/a', force: true });
    assert.notEqual(forced.job.id, forcedAgain.job.id);
    const local = await store.enqueue({ path: './sub/../article.md' }, { cwd: directory });
    assert.equal(local.job.input.path, path.join(directory, 'article.md'));
    assert.equal((await store.enqueue({ path: path.join(directory, 'article.md') })).deduplicated, true);
    assert.throws(() => store.enqueue({ url: 'ftp://example.com/file' }), { code: 'INVALID_INPUT' });
    assert.throws(() => store.enqueue({ url: 'https://example.com', path: '/tmp/file' }), { code: 'INVALID_INPUT' });
    assert.throws(() => store.enqueue({ url: 'https://example.com' }, { maxAttempts: 0 }), { code: 'INVALID_INPUT' });
});

test('two independent SQLite connections atomically claim each job at most once', async (t) => {
    const { store, open } = await fixture(t);
    const second = await open();
    for (let index = 0; index < 20; index++) await store.enqueue({ url: `https://example.com/${index}` });
    const claimed = await Promise.all(Array.from({ length: 30 }, (_, index) =>
        (index % 2 ? store : second).claim({ workerId: `worker-${index % 2}`, leaseMs: 30000 })));
    const jobs = claimed.filter(Boolean);
    assert.equal(jobs.length, 20);
    assert.equal(new Set(jobs.map(job => job.id)).size, 20);
    assert.ok(jobs.every(job => job.attempts === 1 && job.status === 'running'));
});

test('concurrent enqueue on separate connections still deduplicates', async (t) => {
    const { store, open } = await fixture(t);
    const second = await open();
    const outcomes = await Promise.all([store.enqueue({ url: 'https://example.com' }), second.enqueue({ url: 'https://example.com/' })]);
    assert.equal(outcomes[0].job.id, outcomes[1].job.id);
    assert.equal(outcomes.filter(result => result.deduplicated).length, 1);
});

test('restart recovers expired leases, fences stale owners, and bounds crash attempts', async (t) => {
    const { store, open } = await fixture(t);
    const { job } = await store.enqueue({ url: 'https://example.com/crash' }, { maxAttempts: 2 });
    const now = Date.now();
    await store.claim({ workerId: 'old', leaseMs: 100, now });
    await store.close();
    const reopened = await open();
    const recovered = await reopened.claim({ workerId: 'new', leaseMs: 100, now: now + 101 });
    assert.equal(recovered.id, job.id);
    assert.equal(recovered.attempts, 2);
    assert.equal(await reopened.succeed(job.id, 'old', { record_id: 'stale' }), false);
    assert.equal(await reopened.heartbeat(job.id, 'old', 100), false);
    assert.equal(await reopened.claim({ workerId: 'third', leaseMs: 100, now: now + 202 }), null);
    const final = await reopened.get(job.id);
    assert.equal(final.status, 'failed');
    assert.equal(final.error.code, 'JOB_ATTEMPTS_EXHAUSTED');
    assert.equal(final.attempts, 2);
});

test('retryable failures wait with backoff and stop at the attempt limit', async (t) => {
    const { store } = await fixture(t);
    const { job } = await store.enqueue({ url: 'https://example.com/retry' }, { maxAttempts: 2 });
    await store.claim({ workerId: 'worker', leaseMs: 30000 });
    assert.equal(await store.fail(job.id, 'worker', { code: 'NETWORK', message: 'offline', retryable: true }, { retryBaseMs: 100 }), 'retry_wait');
    assert.equal(await store.claim({ workerId: 'worker', leaseMs: 30000 }), null);
    const waiting = await store.get(job.id);
    await store.claim({ workerId: 'worker', leaseMs: 30000, now: waiting.availableAt });
    assert.equal(await store.fail(job.id, 'worker', { code: 'NETWORK', message: 'offline', retryable: true }), 'failed');
    assert.equal((await store.get(job.id)).attempts, 2);
});

test('nonretryable errors fail immediately and finished jobs can be submitted again', async (t) => {
    const { store } = await fixture(t);
    const { job } = await store.enqueue({ url: 'https://example.com/bad' });
    await store.claim({ workerId: 'worker', leaseMs: 30000 });
    assert.equal(await store.fail(job.id, 'worker', { code: 'INVALID_INPUT', message: 'bad', retryable: false }), 'failed');
    assert.notEqual((await store.enqueue({ url: 'https://example.com/bad' })).job.id, job.id);
});

test('failure metadata validates archive state and cannot replace a different video identity', async t => {
    const { store } = await fixture(t);
    const videoTask = { taskId: 'archived-task', videoId: 'archived-video', status: 'archived',
        archiveStatus: 'archived', transcriptStatus: 'unavailable', visualStatus: 'failed' };
    for (const [index, existing] of [{ taskId: 'other-task' }, { taskId: videoTask.taskId, videoId: 'other-video' }].entries()) {
        const { job } = await store.enqueue({ url: `https://example.com/video-identity-${index}` });
        await store.claim({ workerId: 'worker', leaseMs: 30000 });
        await store.deferVideo(job.id, 'worker', { ...existing, status: 'queued' }, { delayMs: 0 });
        await store.claim({ workerId: 'worker', leaseMs: 30000 });
        for (const invalidTask of [{ ...videoTask, taskId: '' }, { ...videoTask, videoId: '' },
            { ...videoTask, status: 'succeeded' }, { ...videoTask, transcriptStatus: 'complete' }]) {
            assert.throws(() => store.fail(job.id, 'worker', { code: 'VISION_FAILED' }, { videoTask: invalidTask }), { code: 'INVALID_INPUT' });
            assert.equal((await store.get(job.id)).status, 'running');
        }
        assert.equal(await store.fail(job.id, 'worker', { code: 'VISION_FAILED' }, { videoTask }), 'failed');
        assert.deepEqual((await store.get(job.id)).videoTask, { ...existing, status: 'queued' });
    }
});

test('a database failure after visual success preserves completed evidence through bounded retries', async t => {
    const { store, open } = await fixture(t);
    const { job } = await store.enqueue({ url: 'https://example.com/video-database-failure' }, { maxAttempts: 2 });
    const videoTask = { taskId: 'complete-visual-task', videoId: 'archived-video', status: 'archived',
        archiveStatus: 'archived', transcriptStatus: 'unavailable', visualStatus: 'complete' };
    const error = { code: 'STORE_WRITE_FAILED', message: 'Database unavailable', retryable: true };
    await store.claim({ workerId: 'first', leaseMs: 30000 });
    assert.equal(await store.fail(job.id, 'first', error, { retryBaseMs: 100, videoTask }), 'retry_wait');
    const reopened = await open();
    const waiting = await reopened.get(job.id);
    assert.equal(waiting.result, null);
    assert.equal(waiting.attempts, 1);
    assert.deepEqual(waiting.videoTask, videoTask);
    assert.deepEqual(JSON.parse((await store._get('SELECT video_task_json FROM collection_jobs WHERE id=?', [job.id])).video_task_json), videoTask);
    const claimed = await reopened.claim({ workerId: 'second', leaseMs: 30000, now: waiting.availableAt });
    assert.deepEqual(claimed.videoTask, videoTask);
    assert.equal(await reopened.fail(job.id, 'second', error), 'failed');
    const failed = await reopened.get(job.id);
    assert.equal(failed.attempts, 2);
    assert.deepEqual(failed.videoTask, videoTask);
    assert.equal(await reopened.claim({ workerId: 'third', leaseMs: 30000, now: waiting.availableAt + 1000 }), null);
});

test('heartbeat extends ownership and stopped workers are absent', async (t) => {
    const { store } = await fixture(t);
    assert.equal((await store.workerStatus()).running, false);
    await store.registerWorker({ id: 'worker', hostname: 'test', leaseMs: 30000 });
    const { job } = await store.enqueue({ path: '/tmp/example.md' });
    await store.claim({ workerId: 'worker', leaseMs: 30000 });
    const before = (await store.get(job.id)).leaseUntil;
    assert.equal(await store.heartbeat(job.id, 'worker', 60000), true);
    assert.ok((await store.get(job.id)).leaseUntil > before);
    const active = await store.workerStatus();
    assert.equal(active.running, true);
    assert.equal(active.runningJobs, 1);
    await store.unregisterWorker('worker');
    assert.equal((await store.workerStatus()).running, false);
});

test('collected result survives recovery and an uncertain Flomo send is never reclaimed', async (t) => {
    const { store } = await fixture(t);
    const { job } = await store.enqueue({ url: 'https://example.com/flomo', flomo: true });
    await store.claim({ workerId: 'worker', leaseMs: 30000 });
    await store.checkpoint(job.id, 'worker', { record_id: 'saved-article', warnings: [] });
    const renewed = await store.claim({ workerId: 'other', leaseMs: 30000, now: Date.now() + 31000 });
    assert.equal(renewed.stage, 'collected');
    assert.equal(renewed.result.record_id, 'saved-article');
    await store.markFlomoSending(job.id, 'other');
    assert.equal(await store.claim({ workerId: 'third', leaseMs: 30000, now: Date.now() + 62000 }), null);
    const finished = await store.get(job.id);
    assert.equal(finished.status, 'succeeded');
    assert.equal(finished.result.flomoStatus, 'uncertain');
    assert.equal(finished.result.warnings[0].code, 'FLOMO_SEND_UNCERTAIN');
});

test('even a retryable persistence error after Flomo intent cannot trigger another send', async (t) => {
    const { store } = await fixture(t);
    const { job } = await store.enqueue({ url: 'https://example.com/sent-before-db-error', flomo: true });
    await store.claim({ workerId: 'worker', leaseMs: 30000 });
    await store.checkpoint(job.id, 'worker', { record_id: 'saved' });
    await store.markFlomoSending(job.id, 'worker');
    const status = await store.fail(job.id, 'worker', { code: 'STORE_UNAVAILABLE', message: 'lost success acknowledgement', retryable: true });
    assert.equal(status, 'succeeded');
    assert.equal((await store.get(job.id)).result.flomoStatus, 'uncertain');
    assert.equal(await store.claim({ workerId: 'another', leaseMs: 30000 }), null);
});

test('filtered queue pagination includes held and cancelled work without losing totals', async t => {
    const { store } = await fixture(t);
    for (let i = 0; i < 5; i++) await store.enqueue({ url: `https://example.com/list/${i}` });
    const all = await store.listJobs({ perPage: 100 });
    await store._run("UPDATE collection_jobs SET status='needs_review' WHERE id=?", [all.data[0].id]);
    await store.cancelPendingJob(all.data[1].id, { reason: 'No longer needed' });
    const first = await store.listJobs({ status: 'pending', perPage: 2 });
    const second = await store.listJobs({ status: 'pending', perPage: 2, page: 2 });
    assert.equal(first.total, 3);
    assert.equal(first.data.length, 2);
    assert.equal(second.data.length, 1);
    assert.equal(new Set([...first.data, ...second.data].map(job => job.id)).size, 3);
    assert.equal((await store.listJobs({ status: 'needs_review' })).data[0].id, all.data[0].id);
    assert.equal((await store.listJobs({ status: 'cancelled' })).total, 1);
    assert.equal((await store.queueStatus()).counts.cancelled, 1);
    assert.throws(() => store.listJobs({ status: 'unknown' }), { code: 'INVALID_INPUT' });
    assert.throws(() => store.listJobs({ page: 0 }), { code: 'INVALID_INPUT' });
});

test('pending edits preserve identity, affect priority, and audit old metadata', async t => {
    const { store } = await fixture(t);
    await store.enqueue({ url: 'https://example.com/normal' });
    const { job } = await store.enqueue({ url: 'https://example.com/edit', tags: ['before'], note: 'old' });
    const edited = await store.updatePendingJob(job.id, { tags: ['after'], note: '', priority: true, autoTags: false, flomo: true, maxAttempts: 4 });
    assert.equal(edited.target, job.target);
    assert.equal(edited.priority, true);
    assert.deepEqual(edited.input.tags, ['after']);
    assert.equal(edited.input.note, '');
    assert.equal(edited.input.autoTags, false);
    assert.equal(edited.maxAttempts, 4);
    assert.equal(edited.flomoStatus, 'pending');
    const event = await store._get('SELECT * FROM collection_job_events WHERE job_id=?', [job.id]);
    assert.deepEqual(JSON.parse(event.before_snapshot).input.tags, ['before']);
    assert.equal(JSON.parse(event.after_snapshot).priority, true);
    assert.throws(() => store.updatePendingJob(job.id, { url: 'https://different.com' }), { code: 'INVALID_INPUT' });
    assert.throws(() => store.updatePendingJob(job.id, { tags: [23] }), { code: 'INVALID_INPUT' });
    assert.equal((await store.claim({ workerId: 'w' })).id, job.id);
    await assert.rejects(store.updatePendingJob(job.id, { note: 'too late' }), { code: 'JOB_NOT_EDITABLE' });
    await assert.rejects(store.cancelPendingJob(job.id), { code: 'JOB_NOT_EDITABLE' });
    await assert.rejects(store.cancelPendingJob('missing'), { code: 'JOB_NOT_FOUND' });
});

test('waiting retries permit metadata edits and cancellation while preserving collection checkpoints', async t => {
    const { store } = await fixture(t);
    const { job } = await store.enqueue({ url: 'https://example.com/checkpoint-edit', noSummary: true });
    await store.claim({ workerId: 'worker' });
    await store.checkpoint(job.id, 'worker', { record_id: 'saved' });
    await store.fail(job.id, 'worker', { code: 'RETRY', retryable: true });
    const edited = await store.updatePendingJob(job.id, { note: 'after collection', tags: ['saved'], flomo: false });
    assert.equal(edited.result.record_id, 'saved');
    assert.equal(edited.status, 'retry_wait');
    await assert.rejects(store.updatePendingJob(job.id, { noSummary: false }), { code: 'JOB_CHECKPOINTED' });
    await assert.rejects(store.updatePendingJob(job.id, { maxAttempts: 1 }), { code: 'INVALID_INPUT' });
    assert.equal((await store.cancelPendingJob(job.id)).status, 'cancelled');
    assert.equal((await store.get(job.id)).result.record_id, 'saved');
    const fresh = await store.enqueue({ url: job.target });
    assert.notEqual(fresh.job.id, job.id);
});

test('batch freezing and queue mutations serialize safely across independent connections', async t => {
    const { store, open } = await fixture(t);
    const other = await open();
    const { job } = await store.enqueue({ url: 'https://example.com/frozen' });
    const begun = await store.beginBatch({ workerId: 'batch' });
    await assert.rejects(other.updatePendingJob(job.id, { note: 'changed' }), { code: 'JOB_FROZEN' });
    await assert.rejects(other.cancelPendingJob(job.id), { code: 'JOB_FROZEN' });
    await store.finishBatch(begun.batch.id, 'batch', { release: true });
    await assert.rejects(other.cancelPendingJob(job.id), { code: 'JOB_FROZEN' });
    const recovered = await store.beginBatch({ workerId: 'new' });
    const claimed = await store.claimBatchJob({ batchId: recovered.batch.id, workerId: 'new' });
    await store.succeed(claimed.id, 'new', { record_id: 'done' });
    await store.finishBatch(recovered.batch.id, 'new');
    const next = await store.enqueue({ url: 'https://example.com/race-cancel' });
    const [freeze, cancel] = await Promise.allSettled([
        store.beginBatch({ workerId: 'race' }), other.cancelPendingJob(next.job.id),
    ]);
    assert.equal(freeze.status, 'fulfilled');
    if (cancel.status === 'fulfilled') {
        assert.equal(freeze.value.batch, null);
        assert.equal((await store.get(next.job.id)).status, 'cancelled');
    } else {
        assert.equal(cancel.reason.code, 'JOB_FROZEN');
        assert.equal(freeze.value.batch.items[0].jobId, next.job.id);
        assert.equal((await store.get(next.job.id)).status, 'pending');
    }
});

test('held work requires an audited review and defaults to disabling Flomo without resetting attempts', async t => {
    const { store } = await fixture(t);
    const { job } = await store.enqueue({ url: 'https://example.com/held', flomo: true });
    await store._run("UPDATE collection_jobs SET status='needs_review',stage='legacy_review',attempts=3,flomo_status='uncertain' WHERE id=?", [job.id]);
    await assert.rejects(store.updatePendingJob(job.id, { flomo: false }), { code: 'JOB_NOT_EDITABLE' });
    assert.throws(() => store.reviewHeldJob(job.id, { action: 'retry' }), { code: 'INVALID_INPUT' });
    const released = await store.reviewHeldJob(job.id, { action: 'retry', reason: 'Checked the legacy job and Flomo' });
    assert.equal(released.status, 'pending');
    assert.equal(released.input.flomo, false);
    assert.equal(released.flomoStatus, 'skipped');
    assert.equal(released.attempts, 3);
    assert.equal(released.maxAttempts, 4);
    const audit = await store._get('SELECT * FROM collection_job_events WHERE job_id=?', [job.id]);
    assert.equal(audit.action, 'review_retry');
    assert.equal(JSON.parse(audit.before_snapshot).flomoStatus, 'uncertain');
    assert.equal(audit.reason, 'Checked the legacy job and Flomo');
    await assert.rejects(store.reviewHeldJob(job.id, { action: 'retry', reason: 'again' }), { code: 'JOB_NOT_HELD' });
    const other = await store.enqueue({ url: 'https://example.com/held-cancel' });
    await store._run("UPDATE collection_jobs SET status='needs_review' WHERE id=?", [other.job.id]);
    const cancelled = await store.reviewHeldJob(other.job.id, { action: 'cancel', reason: 'Already collected by the old worker' });
    assert.equal(cancelled.status, 'cancelled');
    assert.equal((await store.queueStatus()).counts.needs_review, 0);
});

test('review retry refuses another unresolved target and explicit Flomo authorization is retained', async t => {
    const { store } = await fixture(t);
    const held = await store.enqueue({ url: 'https://example.com/duplicate-held', force: true });
    const active = await store.enqueue({ url: held.job.target });
    await store._run("UPDATE collection_jobs SET status='needs_review',flomo_status='uncertain' WHERE id=?", [held.job.id]);
    await assert.rejects(store.reviewHeldJob(held.job.id, { action: 'retry', reason: 'reviewed', flomo: true }), { code: 'JOB_TARGET_ACTIVE' });
    assert.equal((await store.get(held.job.id)).status, 'needs_review');
    await store.cancelPendingJob(active.job.id);
    const reviewed = await store.reviewHeldJob(held.job.id, { action: 'retry', reason: 'Flomo absence confirmed; send now', flomo: true });
    assert.equal(reviewed.input.flomo, true);
    assert.equal(reviewed.flomoStatus, 'pending');
});

test('video deferral fences stale owners and keeps its reference across lease recovery', async t => {
    const { store } = await fixture(t);
    const { job } = await store.enqueue({ url: 'https://example.com/video-recovery', video: true });
    await store.claim({ workerId: 'owner', leaseMs: 30000 });
    const task = { taskId: 'persistent-video', status: 'running' };
    assert.equal(await store.deferVideo(job.id, 'other', task, { delayMs: 0 }), false);
    assert.equal(await store.deferVideo(job.id, 'owner', task, { delayMs: 0 }), true);
    assert.equal(await store.deferVideo(job.id, 'owner', task, { delayMs: 0 }), false);
    assert.equal((await store.get(job.id)).attempts, 0);
    await assert.rejects(store.updatePendingJob(job.id, { video: false }), { code: 'JOB_CHECKPOINTED' });
    const now = Date.now();
    await store.claim({ workerId: 'crashed', leaseMs: 100, now });
    const recovered = await store.claim({ workerId: 'resumed', leaseMs: 30000, now: now + 101 });
    assert.equal(recovered.videoTask.taskId, task.taskId);
    assert.equal(await store.deferVideo(job.id, 'crashed', task, { delayMs: 0 }), false);
    assert.equal(await store.deferVideo(job.id, 'resumed', task, { delayMs: 0 }), true);
    assert.equal((await store.get(job.id)).attempts, 1); // Only the crashed attempt counts.
    await store.claim({ workerId: 'finished', leaseMs: 30000 });
    await store.checkpoint(job.id, 'finished', { record_id: 'saved' });
    assert.equal(await store.deferVideo(job.id, 'finished', task), false);
    await store.markFlomoSending(job.id, 'finished');
    assert.equal(await store.deferVideo(job.id, 'finished', task), false);
});

test('opening an older queue adds video task storage without changing existing jobs', async t => {
    const { store, open } = await fixture(t);
    const { job } = await store.enqueue({ url: 'https://example.com/pre-upgrade' });
    await store._run('ALTER TABLE collection_jobs DROP COLUMN video_task_json');
    await store.close();
    const [one, two] = await Promise.all([open(), open()]);
    const restored = await one.get(job.id);
    assert.equal(restored.status, 'pending');
    assert.equal(restored.videoTask, null);
    assert.equal((await two.get(job.id)).target, job.target);
});

test('explicit video routing is typed, editable before submission, and keeps active URL deduplication', async t => {
    const { store } = await fixture(t);
    assert.throws(() => store.enqueue({ url: 'https://example.com/video', video: 'true' }), { code: 'INVALID_INPUT' });
    const first = await store.enqueue({ url: 'https://example.com/ambiguous' });
    const duplicate = await store.enqueue({ url: 'https://example.com/ambiguous', video: true });
    assert.equal(duplicate.job.id, first.job.id);
    assert.equal(duplicate.deduplicated, true);
    assert.equal(duplicate.job.input.video, undefined); // Deduplication never silently rewrites original intent.
    const updated = await store.updatePendingJob(first.job.id, { video: true });
    assert.equal(updated.input.video, true);
});

test('video completion is checkpointed atomically and leaves earlier waiting batch snapshots intact', async t => {
    const { store, open } = await fixture(t);
    const { job } = await store.enqueue({ url: 'https://example.com/video-completed', flomo: true });
    const first = await store.beginBatch({ workerId: 'first' });
    await store.claimBatchJob({ batchId: first.batch.id, workerId: 'first' });
    await store.deferVideo(job.id, 'first', { taskId: 'archive-task', status: 'queued', message: 'Waiting for connection' }, { delayMs: 0 });
    await store.finishBatch(first.batch.id, 'first');
    const second = await store.beginBatch({ workerId: 'second' });
    await store.claimBatchJob({ batchId: second.batch.id, workerId: 'second' });
    const result = { record_id: 'saved-video', videoArchive: { taskId: 'archive-task', videoId: 'wx123', transcriptSource: 'whisper' } };
    assert.equal(await store.checkpoint(job.id, 'stale', result), false);
    assert.equal((await store.get(job.id)).videoTask.status, 'queued');
    assert.equal(await store.checkpoint(job.id, 'second', result), true);
    const reopened = await open();
    const saved = await reopened.get(job.id);
    assert.equal(saved.stage, 'collected');
    assert.equal(saved.result.record_id, 'saved-video');
    assert.deepEqual(saved.videoTask, { taskId: 'archive-task', status: 'succeeded', videoId: 'wx123', transcriptSource: 'whisper' });
    await store.succeed(job.id, 'second', { ...result, flomoStatus: 'sent' }, 'sent');
    await store.finishBatch(second.batch.id, 'second');
    assert.equal((await store.getBatch(second.batch.id)).items[0].job.videoTask.status, 'succeeded');
    assert.equal((await store.getBatch(first.batch.id)).items[0].job.videoTask.status, 'queued');
    assert.equal((await store.getBatch(first.batch.id)).items[0].job.stage, 'waiting_video');
    // Old persisted references are corrected in the live view only; prior batch
    // evidence and the original database row remain available for diagnosis.
    await store._run('UPDATE collection_jobs SET video_task_json=? WHERE id=?', [JSON.stringify({ taskId: 'archive-task', status: 'queued' }), job.id]);
    assert.equal((await reopened.get(job.id)).videoTask.status, 'succeeded');
    assert.equal(JSON.parse((await store._get('SELECT video_task_json FROM collection_jobs WHERE id=?', [job.id])).video_task_json).status, 'queued');
    assert.equal((await store.getBatch(first.batch.id)).items[0].job.videoTask.status, 'queued');
});

test('completion restores video status for resumed checkpoints without replacing a different archive task', async t => {
    const { store } = await fixture(t);
    const { job } = await store.enqueue({ url: 'https://example.com/video-resumed' });
    await store.claim({ workerId: 'worker' });
    await store.deferVideo(job.id, 'worker', { taskId: 'original', status: 'running' }, { delayMs: 0 });
    await store.claim({ workerId: 'resumed' });
    const mismatch = { record_id: 'record', videoArchive: { taskId: 'different', videoId: 'video' } };
    await store.checkpoint(job.id, 'resumed', mismatch);
    assert.deepEqual((await store.get(job.id)).videoTask, { taskId: 'original', status: 'running' });
    await store.succeed(job.id, 'resumed', { ...mismatch, videoArchive: { taskId: 'original', videoId: 'video' } });
    assert.deepEqual((await store.get(job.id)).videoTask, { taskId: 'original', status: 'succeeded', videoId: 'video' });
    const immediate = await store.enqueue({ url: 'https://example.com/already-prepared' });
    await store.claim({ workerId: 'cached' });
    await store.checkpoint(immediate.job.id, 'cached', mismatch);
    assert.deepEqual((await store.get(immediate.job.id)).videoTask, { taskId: 'different', status: 'succeeded', videoId: 'video' });
});

test('archived visual collection preserves missing-transcript status through checkpoints, reopen and batch history', async t => {
    const { store, open } = await fixture(t);
    const { job } = await store.enqueue({ url: 'https://example.com/visual-video' });
    const first = await store.beginBatch({ workerId: 'first' });
    await store.claimBatchJob({ batchId: first.batch.id, workerId: 'first' });
    await store.deferVideo(job.id, 'first', { taskId: 'visual-task', status: 'queued', message: 'Downloading' }, { delayMs: 0 });
    await store.finishBatch(first.batch.id, 'first');
    const second = await store.beginBatch({ workerId: 'second' });
    await store.claimBatchJob({ batchId: second.batch.id, workerId: 'second' });
    const videoArchive = { taskId: 'visual-task', videoId: 'visual-id', archiveStatus: 'archived',
        transcriptStatus: 'unavailable', transcriptError: { code: 'TRANSCRIPT_LOW_CONFIDENCE', message: 'Rejected' },
        visualStatus: 'complete', contentSources: ['original_post', 'ocr', 'visual_summary'] };
    const result = { record_id: 'visual-record', videoArchive };
    assert.equal(await store.checkpoint(job.id, 'second', result), true);
    const expected = { ...videoArchive, status: 'archived' };
    const reopened = await open();
    assert.deepEqual((await reopened.get(job.id)).videoTask, expected);
    const raw = await store._get('SELECT video_task_json FROM collection_jobs WHERE id=?', [job.id]);
    assert.deepEqual(JSON.parse(raw.video_task_json), expected);
    await store.succeed(job.id, 'second', result, 'skipped');
    await store.finishBatch(second.batch.id, 'second');
    assert.equal((await store.get(job.id)).status, 'succeeded');
    assert.equal((await store.get(job.id)).videoTask.status, 'archived');
    assert.equal((await store.getBatch(second.batch.id)).items[0].job.videoTask.status, 'archived');
    assert.equal((await store.getBatch(first.batch.id)).items[0].job.videoTask.status, 'queued');
    // Read-time repair of an older stale reference does not mislabel this as a transcript.
    await store._run('UPDATE collection_jobs SET video_task_json=? WHERE id=?', [JSON.stringify({ taskId: 'visual-task', status: 'succeeded', transcriptSource: 'whisper' }), job.id]);
    assert.deepEqual((await reopened.get(job.id)).videoTask, expected);
    assert.equal((await store.getBatch(first.batch.id)).items[0].job.videoTask.status, 'queued');
});

test('downloaded archive with an available trusted transcript remains succeeded', async t => {
    const { store, open } = await fixture(t);
    const { job } = await store.enqueue({ url: 'https://example.com/trusted-archived-video' });
    await store.claim({ workerId: 'worker', leaseMs: 30000 });
    await store.deferVideo(job.id, 'worker', { taskId: 'trusted-task', status: 'queued' }, { delayMs: 0 });
    await store.claim({ workerId: 'worker', leaseMs: 30000 });
    const videoArchive = { taskId: 'trusted-task', videoId: 'trusted-video', archiveStatus: 'archived',
        transcriptStatus: 'available', transcriptSource: 'whisper' };
    await store.checkpoint(job.id, 'worker', { record_id: 'trusted-record', videoArchive });
    const expected = { ...videoArchive, status: 'succeeded' };
    assert.deepEqual((await store.get(job.id)).videoTask, expected);
    assert.deepEqual(JSON.parse((await store._get('SELECT video_task_json FROM collection_jobs WHERE id=?', [job.id])).video_task_json), expected);
    const reopened = await open();
    assert.deepEqual((await reopened.get(job.id)).videoTask, expected);
    await store.succeed(job.id, 'worker', { record_id: 'trusted-record', videoArchive });
    assert.deepEqual((await reopened.get(job.id)).videoTask, expected);
});
