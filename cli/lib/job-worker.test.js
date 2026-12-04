import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { JobStore } from './job-store.js';
import { runWorker } from './job-worker.js';

async function fixture(t) {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'knowledge-worker-'));
    const config = { jobsDbPath: path.join(directory, 'jobs.db'), worker: { leaseMs: 300, pollMs: 10, retryBaseMs: 10 } };
    const store = await new JobStore(config.jobsDbPath).connect();
    t.after(async () => { await store.close(); await fs.rm(directory, { recursive: true, force: true }); });
    return { config, store };
}

test('idle worker once exits without loading the collection service', async (t) => {
    const { config, store } = await fixture(t);
    assert.equal((await runWorker({ config, once: true })).processed, 0);
    assert.equal((await store.workerStatus()).running, false);
});

test('default worker actually collects a local file into the configured knowledge database', async (t) => {
    const { config, store } = await fixture(t);
    // This integration test cold-loads the real collector and its dependencies.
    // Use the production lease; the slow-collector test below exercises renewal
    // with a deliberately short lease and an injected asynchronous collector.
    config.worker.leaseMs = 30000;
    const directory = path.dirname(config.jobsDbPath);
    Object.assign(config, { dataDir: directory, dbPath: path.join(directory, 'knowledge.db'),
        workDir: path.join(directory, 'work'), exportDir: path.join(directory, 'exports'), remote: { enabled: false }, llm: {} });
    const filePath = path.join(directory, '本地文章.md');
    await fs.writeFile(filePath, '# Worker integration\n\nA durable background collection.\n');
    const { job } = await store.enqueue({ path: filePath, noSummary: true });
    const report = await runWorker({ config, once: true });
    assert.equal(report.succeeded, 1);
    const completed = await store.get(job.id);
    assert.ok(completed.result.record_id);
    const { createKnowledgeService } = await import('./knowledge-service.js');
    const article = await createKnowledgeService(config).get({ id: completed.result.record_id });
    assert.match(article.content, /durable background collection/);
});

test('worker keeps a slow collection leased and exposes live worker status', async (t) => {
    const { config, store } = await fixture(t);
    // Allow parallel test processes to cold-load without expiring the lease
    // before the first heartbeat; still wait through more than two leases.
    config.worker.leaseMs = 1500;
    const { job } = await store.enqueue({ path: '/tmp/test.md', noSummary: true });
    const report = await runWorker({ config, once: true, collect: async (input) => {
        assert.equal(input.noSummary, true);
        assert.equal(input.flomo, false);
        assert.equal((await store.workerStatus()).running, true);
        await delay(3200);
        assert.equal(await store.claim({ workerId: 'intruder', leaseMs: 300 }), null);
        return { record_id: 'article', warnings: [] };
    } });
    assert.equal(report.succeeded, 1);
    assert.equal((await store.get(job.id)).result.record_id, 'article');
    assert.equal((await store.workerStatus()).running, false);
});

test('worker records only explicitly retryable errors as retry_wait', async (t) => {
    const { config, store } = await fixture(t);
    const { job } = await store.enqueue({ url: 'https://example.com/failure' });
    let report = await runWorker({ config, once: true, collect: async () => {
        throw Object.assign(new Error('temporarily unavailable'), { code: 'STORE_UNAVAILABLE', retryable: true });
    } });
    assert.equal(report.retrying, 1);
    assert.equal((await store.get(job.id)).status, 'retry_wait');
    await delay(20);
    report = await runWorker({ config, once: true, collect: async () => { throw new Error('not explicitly retryable'); } });
    assert.equal(report.failed, 1);
    assert.equal((await store.get(job.id)).status, 'failed');
});

test('abort drains the active job and does not claim another', async (t) => {
    const { config, store } = await fixture(t);
    await store.enqueue({ url: 'https://example.com/one' });
    await store.enqueue({ url: 'https://example.com/two' });
    const controller = new AbortController();
    const report = await runWorker({ config, signal: controller.signal, collect: async () => {
        controller.abort();
        await delay(10);
        return { record_id: 'saved' };
    } });
    assert.equal(report.succeeded, 1);
    assert.equal((await store.workerStatus()).pending, 1);
});

test('Flomo sends only after a durable collection checkpoint', async (t) => {
    const { config, store } = await fixture(t);
    const { job } = await store.enqueue({ url: 'https://example.com/flomo', flomo: true });
    const report = await runWorker({ config, once: true,
        collect: async (input) => { assert.equal(input.flomo, false); return { record_id: 'saved', warnings: [] }; },
        sendFlomo: async ({ id }) => {
            assert.equal(id, 'saved');
            const checkpoint = await store.get(job.id);
            assert.equal(checkpoint.result.record_id, 'saved');
            assert.equal(checkpoint.flomoStatus, 'sending');
            return { sentToFlomo: true };
        },
    });
    assert.equal(report.succeeded, 1);
    const finished = await store.get(job.id);
    assert.equal(finished.result.sentToFlomo, true);
    assert.equal(finished.flomoStatus, 'sent');
});

test('ambiguous external send failure succeeds with warning and is not retried', async (t) => {
    const { config, store } = await fixture(t);
    const { job } = await store.enqueue({ url: 'https://example.com/flomo-timeout', flomo: true });
    let sends = 0;
    const options = { config, once: true, collect: async () => ({ record_id: 'saved' }),
        sendFlomo: async () => { sends++; throw new Error('connection reset after sending'); } };
    await runWorker(options);
    assert.equal((await store.get(job.id)).result.flomoStatus, 'uncertain');
    assert.equal((await runWorker(options)).processed, 0);
    assert.equal(sends, 1);
});

test('new jobs for existing articles skip Flomo even when forced', async (t) => {
    const { config, store } = await fixture(t);
    let sends = 0;
    for (const force of [false, true]) {
        const { job } = await store.enqueue({ url: 'https://example.com/already-stored', flomo: true, force });
        await runWorker({ config, once: true,
            collect: async () => ({ record_id: 'existing', existed: true }),
            sendFlomo: async () => { sends++; return { sentToFlomo: true }; },
        });
        const finished = await store.get(job.id);
        assert.equal(finished.flomoStatus, 'skipped');
        assert.equal(finished.status, 'succeeded');
        assert.equal(finished.result.warnings[0].code, 'FLOMO_DUPLICATE_SKIPPED');
    }
    assert.equal(sends, 0);
});

test('worker sanitizes credentials in persisted errors, checkpoints and Flomo warnings', async (t) => {
    const { config, store } = await fixture(t);
    const secret = 'credential-that-must-not-be-persisted';
    const webhook = 'https://private.example/flomo-hook-credential';
    Object.assign(config, { llm: { apiKey: secret }, flomo: { apiUrl: webhook } });
    const failed = await store.enqueue({ url: 'https://example.com/error-redaction' });
    await runWorker({ config, once: true, collect: async () => { throw new Error(`Provider rejected ${secret} at ${webhook}`); } });
    const finished = await store.enqueue({ url: 'https://example.com/result-redaction', flomo: true });
    await runWorker({ config, once: true,
        collect: async () => ({ record_id: 'saved', providerResponse: { api_key: secret }, warnings: [{ code: 'PROVIDER_DETAIL', message: webhook }] }),
        sendFlomo: async () => { throw new Error(`Transport failed with ${secret} at ${webhook}`); },
    });
    for (const id of [failed.job.id, finished.job.id]) {
        const persisted = JSON.stringify(await store.get(id));
        assert.equal(persisted.includes(secret), false);
        assert.equal(persisted.includes(webhook), false);
        assert.match(persisted, /REDACTED/);
    }
});

test('resumed checkpoint of a newly created article sends once without collecting again', async (t) => {
    const { config, store } = await fixture(t);
    const { job } = await store.enqueue({ url: 'https://example.com/new-before-crash', flomo: true });
    await store.claim({ workerId: 'crashed-worker', leaseMs: 40 });
    await store.checkpoint(job.id, 'crashed-worker', { record_id: 'new-article', existed: false });
    await delay(50);
    let sends = 0;
    const options = { config, once: true,
        collect: async () => { throw new Error('Checkpoint must avoid collecting again.'); },
        sendFlomo: async ({ id }) => { assert.equal(id, 'new-article'); sends++; return { sentToFlomo: true }; },
    };
    await runWorker(options);
    assert.equal((await store.get(job.id)).flomoStatus, 'sent');
    await runWorker(options);
    assert.equal(sends, 1);
});

test('a killed process after starting Flomo never sends again on restart', async (t) => {
    const { config, store } = await fixture(t);
    config.worker.leaseMs = 100;
    const { job } = await store.enqueue({ url: 'https://example.com/crash-during-send', flomo: true });
    const script = `import { runWorker } from ${JSON.stringify(new URL('./job-worker.js', import.meta.url).href)};
        await runWorker({ config: ${JSON.stringify(config)}, once: true,
            collect: async () => ({ record_id: 'saved-before-crash' }), sendFlomo: async () => process.exit(23) });`;
    const exitCode = await new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: 'pipe' });
        child.once('error', reject);
        child.once('exit', resolve);
    });
    assert.equal(exitCode, 23);
    assert.equal((await store.get(job.id)).flomoStatus, 'sending');
    await delay(140);
    let sends = 0;
    await runWorker({ config, once: true, collect: async () => { throw new Error('must not recollect'); }, sendFlomo: async () => { sends++; } });
    const recovered = await store.get(job.id);
    assert.equal(recovered.status, 'succeeded');
    assert.equal(recovered.result.record_id, 'saved-before-crash');
    assert.equal(recovered.result.flomoStatus, 'uncertain');
    assert.equal(sends, 0);
});

test('worker executable from another cwd collects, summarizes, sends Flomo, and unregisters', async (t) => {
    const { config, store } = await fixture(t);
    const directory = path.dirname(config.jobsDbPath);
    let llmCalls = 0;
    let flomoCalls = 0;
    let workerObserved = false;
    let sendCheckpointObserved = false;
    const server = http.createServer(async (req, res) => {
        let body = '';
        for await (const chunk of req) body += chunk;
        const status = await store.workerStatus();
        workerObserved ||= status.running && status.runningJobs === 1;
        res.setHeader('content-type', 'application/json');
        if (req.url === '/flomo') {
            flomoCalls++;
            const job = (await store.list({ limit: 1 }))[0];
            sendCheckpointObserved = job.stage === 'sending_flomo' && !!job.result.record_id;
            res.end(JSON.stringify({ code: 0 }));
        } else {
            llmCalls++;
            res.end(JSON.stringify({ choices: [{ message: { content: `Offline worker summary ${llmCalls}` } }] }));
        }
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
    const base = `http://127.0.0.1:${server.address().port}`;
    const configPath = path.join(directory, 'worker config.json');
    const dbPath = path.join(directory, 'knowledge.db');
    await fs.writeFile(configPath, JSON.stringify({ dataDir: directory, dbPath, jobsDbPath: config.jobsDbPath,
        worker: { ...config.worker, leaseMs: 30000 }, remote: { enabled: false },
        llm: { baseURL: `${base}/v1`, apiKey: 'fixture', model: 'fixture', proxy: '' }, flomo: { apiUrl: `${base}/flomo` },
    }));
    const articlePath = path.join(directory, '真实后台收集.md');
    await fs.writeFile(articlePath, '# End-to-end worker\n\nThis local article is long enough to exercise all three summary passes and durable Flomo delivery.');
    const { job } = await store.enqueue({ path: articlePath, flomo: true });
    const env = { ...process.env, DB_PATH: dbPath, REMOTE_DB_ENABLED: 'false',
        LLM_API_BASE_URL: `${base}/v1`, LLM_API_KEY: 'fixture', LLM_API_MODEL: 'fixture', LLM_PROXY: '',
        FLOMO_API_URL: `${base}/flomo`, JS_EYES_MODULE_PATH: path.join(directory, 'absent-browser.cjs') };
    const outcome = await new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [fileURLToPath(new URL('../worker.js', import.meta.url)), '--once', '--config', configPath, '--jobs-db', config.jobsDbPath], {
            cwd: directory, env, stdio: 'pipe',
        });
        let stdout = ''; let stderr = '';
        child.stdout.on('data', chunk => { stdout += chunk; });
        child.stderr.on('data', chunk => { stderr += chunk; });
        child.once('error', reject);
        child.once('exit', code => resolve({ code, stdout, stderr }));
    });
    assert.equal(outcome.code, 0, outcome.stderr);
    assert.equal(JSON.parse(outcome.stdout).succeeded, 1, outcome.stdout);
    assert.equal(llmCalls, 3);
    assert.equal(flomoCalls, 1);
    assert.equal(workerObserved, true);
    assert.equal(sendCheckpointObserved, true);
    const finished = await store.get(job.id);
    assert.equal(finished.status, 'succeeded');
    assert.equal(finished.result.summaryStatus, 'complete');
    assert.equal(finished.flomoStatus, 'sent');
    assert.equal((await store.workerStatus()).running, false);
});

test('continuous video polling has a durable delay and preserves a sanitized task reference', async t => {
    const { config, store } = await fixture(t);
    config.worker.leaseMs = 30000;
    config.llm = { apiKey: 'private-provider-key' };
    const { job } = await store.enqueue({ url: 'https://example.com/video-poll', video: true, flomo: true });
    const start = Date.now();
    const report = await runWorker({ config, once: true, collect: async () => {
        throw Object.assign(new Error('Waiting'), { code: 'VIDEO_PENDING', videoTask: {
            taskId: 'poll-task', status: 'waiting', detail: 'private-provider-key',
        } });
    }, sendFlomo: async () => { throw new Error('Must not send before transcript'); } });
    assert.equal(report.waiting, 1);
    assert.equal(report.failed, 0);
    assert.equal(report.retrying, 0);
    const waiting = await store.get(job.id);
    assert.equal(waiting.attempts, 0);
    assert.ok(waiting.availableAt >= start + 60000);
    assert.equal(waiting.videoTask.detail, '[REDACTED]');
    assert.equal(waiting.error, null);
    assert.equal((await runWorker({ config, once: true })).processed, 0);
});

test('visual failures retain the archived video across bounded retries before any article exists', async t => {
    const { config, store } = await fixture(t);
    config.worker.leaseMs = 30000;
    config.llm = { apiKey: 'private-vision-key' };
    const { job } = await store.enqueue({ url: 'https://example.com/video-visual-failure', video: true, flomo: true }, { maxAttempts: 2 });
    const videoTask = { taskId: 'archived-task', videoId: 'archived-video', status: 'archived',
        archiveStatus: 'archived', transcriptStatus: 'unavailable', visualStatus: 'failed',
        transcriptError: { code: 'TRANSCRIPT_LOW_CONFIDENCE', message: 'private-vision-key' } };
    const report = await runWorker({ config, once: true, collect: async () => {
        throw Object.assign(new Error('Visual provider unavailable'), { code: 'VIDEO_VISUAL_FAILED', retryable: true, videoTask });
    }, sendFlomo: async () => { assert.fail('No article was stored'); } });
    assert.equal(report.retrying, 1);
    const waiting = await store.get(job.id);
    const expectedTask = { ...videoTask, transcriptError: { ...videoTask.transcriptError, message: '[REDACTED]' } };
    assert.deepEqual(waiting.videoTask, expectedTask);
    assert.equal(waiting.result, null);
    assert.equal(waiting.attempts, 1);
    assert.deepEqual(JSON.parse((await store._get('SELECT video_task_json FROM collection_jobs WHERE id=?', [job.id])).video_task_json), expectedTask);
    await delay(Math.max(0, waiting.availableAt - Date.now()) + 5);
    const retried = await runWorker({ config, once: true, collect: async input => {
        assert.deepEqual(input.videoTask, expectedTask);
        // Even a later error without archive metadata retains the saved reference.
        throw Object.assign(new Error('Still unavailable'), { code: 'VIDEO_VISUAL_FAILED', retryable: true });
    } });
    assert.equal(retried.failed, 1);
    const failed = await store.get(job.id);
    assert.equal(failed.status, 'failed');
    assert.equal(failed.attempts, 2);
    assert.equal(failed.result, null);
    assert.deepEqual(failed.videoTask, expectedTask);
    assert.equal((await runWorker({ config, once: true })).processed, 0);
});
