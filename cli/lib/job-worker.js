import { randomUUID } from 'node:crypto';
import os from 'node:os';
import { JobStore } from './job-store.js';
import { createRedactor, redactError } from './redact.js';

function errorInfo(error) {
    return { code: error?.code || 'COLLECTION_FAILED', message: error?.message || String(error), retryable: error?.retryable === true };
}

function leaseLost() {
    return Object.assign(new Error('Job lease was lost; this worker may no longer publish results or send external notifications.'), { code: 'JOB_LEASE_LOST', retryable: true });
}

function pause(ms, signal) {
    return new Promise((resolve) => {
        const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve(); };
        const timer = setTimeout(done, ms);
        signal?.addEventListener('abort', done, { once: true });
        if (signal?.aborted) done();
    });
}

/** Shared one-attempt execution for continuous and finite-batch consumers. */
export async function processClaimedJob({ store, job, workerId, collect, sendFlomo, getService, sanitize,
    ensureOwnership, retryBaseMs = 2000, videoPollMs = 60000 }) {
    try {
        let result = job.result;
        if (!result) {
            const collector = collect || ((input) => getService().then(instance => instance.collect(input)));
            result = sanitize(await collector({ ...job.input, ...(job.videoTask ? { videoTask: job.videoTask } : {}), flomo: false }));
            if (!result || result.ok === false) {
                throw Object.assign(new Error(result?.error?.message || 'Collection returned no successful result.'), result?.error || {});
            }
            await ensureOwnership(store.checkpoint(job.id, workerId, result));
        }
        let flomoStatus = job.input.flomo ? 'pending' : 'skipped';
        if (job.input.flomo && result.existed) {
            flomoStatus = 'skipped';
            result = { ...result, warnings: [...(result.warnings || []), {
                code: 'FLOMO_DUPLICATE_SKIPPED', message: 'Article already exists; duplicate Flomo delivery was skipped.',
            }] };
        } else if (job.input.flomo) {
            await ensureOwnership(store.markFlomoSending(job.id, workerId));
            try {
                const sender = sendFlomo || (input => getService().then(instance => instance.sendFlomo(input)));
                const delivery = await sender({ id: result.record_id || result.id });
                result = { ...result, ...delivery };
                flomoStatus = 'sent';
            } catch (error) {
                const definiteFailure = ['NOT_FOUND', 'SUMMARY_MISSING', 'CONFIG_INVALID'].includes(error?.code);
                flomoStatus = definiteFailure ? 'failed' : 'uncertain';
                result = { ...result, warnings: [...(result.warnings || []), {
                    code: definiteFailure ? 'FLOMO_SEND_FAILED' : 'FLOMO_SEND_UNCERTAIN',
                    message: definiteFailure ? String(error.message) : `${error?.message || error} Automatic resend is disabled; check Flomo before sending again.`,
                }] };
            }
        }
        result = sanitize({ ...result, flomoStatus });
        await ensureOwnership(store.succeed(job.id, workerId, result, flomoStatus));
        return 'succeeded';
    } catch (error) {
        if (error?.code === 'VIDEO_PENDING' && error.videoTask?.taskId) {
            await ensureOwnership(store.deferVideo(job.id, workerId, sanitize(error.videoTask), { delayMs: videoPollMs }));
            return 'waiting_video';
        }
        return store.fail(job.id, workerId, sanitize(errorInfo(error)), { retryBaseMs,
            ...(error?.videoTask ? { videoTask: sanitize(error.videoTask) } : {}) });
    }
}

/**
 * One collection at a time per worker. Abort drains the active job, then exits.
 * `once` claims at most one ready job; retry_wait remains durable for a later run.
 * The injected functions are also useful to run deterministic offline integration tests.
 */
export async function runWorker({ config, once = false, signal, collect, sendFlomo } = {}) {
    if (!config?.jobsDbPath) throw new Error('Worker requires config.jobsDbPath.');
    if (config.worker?.mode === 'scheduled') throw Object.assign(new Error('Scheduled mode requires process-batch; a continuous worker would bypass the configured cadence.'), { code: 'WORKER_MODE_SCHEDULED' });
    const sanitize = createRedactor(config);
    const worker = { pollMs: 1000, leaseMs: 30000, maxAttempts: 3, retryBaseMs: 2000, ...config.worker };
    for (const name of ['pollMs', 'leaseMs', 'retryBaseMs']) {
        if (!Number.isFinite(worker[name]) || worker[name] < 1) throw new Error(`worker.${name} must be positive.`);
    }
    const store = await new JobStore(config.jobsDbPath).connect();
    const workerId = `${os.hostname()}:${process.pid}:${randomUUID()}`;
    const identity = { id: workerId, hostname: os.hostname(), leaseMs: worker.leaseMs };
    const report = { workerId, processed: 0, succeeded: 0, failed: 0, retrying: 0, waiting: 0, leaseLost: 0 };
    let active = null;
    let heartbeatError = null;
    let heartbeatTail = Promise.resolve();
    let service;
    let timer;

    const getService = async () => {
        if (!service) {
            const { createKnowledgeService } = await import('./knowledge-service.js');
            service = await createKnowledgeService(config);
        }
        return service;
    };
    const ensureOwnership = async (operation) => {
        if (heartbeatError) throw heartbeatError;
        if (!await operation) throw leaseLost();
    };

    try {
        await store.registerWorker(identity);
        timer = setInterval(() => {
            heartbeatTail = heartbeatTail.then(async () => {
                await store.registerWorker(identity);
                const job = active;
                if (job && !await store.heartbeat(job.id, workerId, worker.leaseMs)) {
                    const current = await store.get(job.id);
                    // A queued pulse can run just after this worker completed its job.
                    if (active === job && !['succeeded', 'failed', 'retry_wait'].includes(current?.status)) throw leaseLost();
                }
            }).catch((error) => { heartbeatError = error; });
        }, Math.max(1, Math.floor(worker.leaseMs / 3)));

        while (!signal?.aborted) {
            if (heartbeatError) throw heartbeatError;
            const job = await store.claim({ workerId, leaseMs: worker.leaseMs });
            if (!job) {
                if (once) break;
                await pause(worker.pollMs, signal);
                continue;
            }
            active = job;
            report.processed++;
            try {
                const status = await processClaimedJob({ store, job, workerId, collect, sendFlomo, getService,
                    sanitize, ensureOwnership, retryBaseMs: worker.retryBaseMs });
                if (status === 'waiting_video') report.waiting++;
                else if (status === 'retry_wait') report.retrying++;
                else if (status === 'failed') report.failed++;
                else if (status === 'succeeded') report.succeeded++;
                else report.leaseLost++;
            } finally {
                active = null;
            }
            if (once) break;
        }
        return report;
    } catch (error) {
        throw redactError(error, config);
    } finally {
        clearInterval(timer);
        await heartbeatTail;
        try { await store.unregisterWorker(workerId); } finally { await store.close(); }
        if (typeof service?.close === 'function') await service.close();
    }
}

export default runWorker;
