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
