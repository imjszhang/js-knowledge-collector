import { randomUUID } from 'node:crypto';
import os from 'node:os';
import { JobStore } from './job-store.js';
import { processClaimedJob } from './job-worker.js';
import { createRedactor, redactError } from './redact.js';

/** Process exactly one frozen batch, then exit. Scheduling belongs to the host. */
export async function runBatch({ config, signal, collect, sendFlomo, limit = config?.schedule?.batchLimit ?? 100 } = {}) {
    if (!config?.jobsDbPath) throw new Error('Batch worker requires config.jobsDbPath.');
    if (signal?.aborted) return { silent: true, busy: false, aborted: true, batch: null, processed: 0 };
    const worker = { leaseMs: 30000, retryBaseMs: 2000, ...config.worker };
    if (!Number.isInteger(worker.leaseMs) || worker.leaseMs < 1) throw new Error('worker.leaseMs must be positive.');
    const sanitize = createRedactor(config);
    const workerId = `batch:${os.hostname()}:${process.pid}:${randomUUID()}`;
    const store = await new JobStore(config.jobsDbPath).connect();
    const report = { silent: true, busy: false, batch: null, processed: 0, succeeded: 0, failed: 0, retrying: 0, waiting: 0, leaseLost: 0 };
    let batchId, owns = false, timer, service, heartbeatError;
    let heartbeatTail = Promise.resolve();
    const getService = async () => {
        if (!service) {
            const { createKnowledgeService } = await import('./knowledge-service.js');
            service = createKnowledgeService(config);
        }
        return service;
    };
    const leaseLost = () => Object.assign(new Error('Batch ownership was lost; retained work must be recovered by its owner.'), { code: 'BATCH_LEASE_LOST', retryable: true });
    const ensureOwnership = async operation => {
        const updated = await operation;
        if (heartbeatError) throw heartbeatError;
        if (!updated) throw leaseLost();
    };
    try {
        const acquired = await store.beginBatch({ workerId, leaseMs: worker.leaseMs, limit });
        report.busy = acquired.busy;
        report.batch = acquired.batch;
        if (acquired.reason) report.reason = acquired.reason;
        if (acquired.busy || !acquired.batch) return sanitize(report);
        batchId = acquired.batch.id;
        owns = true;
        report.resumed = acquired.resumed;
        const identity = { id: workerId, hostname: os.hostname(), leaseMs: worker.leaseMs };
        await store.registerWorker(identity);
        timer = setInterval(() => {
            heartbeatTail = heartbeatTail.then(async () => {
                if (!owns) return;
                await store.heartbeatBatch(batchId, workerId, worker.leaseMs);
                await store.registerWorker(identity);
            }).catch(error => { heartbeatError = error; });
        }, Math.max(1, Math.floor(worker.leaseMs / 3)));
        while (!signal?.aborted) {
            if (heartbeatError) throw heartbeatError;
            const job = await store.claimBatchJob({ batchId, workerId, leaseMs: worker.leaseMs });
            if (!job) break;
            report.processed++;
            const status = await processClaimedJob({ store, job, workerId, collect, sendFlomo, getService,
                sanitize, ensureOwnership, retryBaseMs: worker.retryBaseMs, videoPollMs: 0 });
            if (!status) { report.leaseLost++; throw leaseLost(); }
            if (status === 'succeeded') report.succeeded++;
            else if (status === 'waiting_video') report.waiting++;
            else if (status === 'retry_wait') report.retrying++;
            else report.failed++;
            if (heartbeatError) throw heartbeatError;
            await store.completeBatchJob(batchId, workerId);
        }
        clearInterval(timer);
        await heartbeatTail;
        if (heartbeatError) throw heartbeatError;
        report.batch = await store.finishBatch(batchId, workerId, { release: true });
        owns = false;
        report.silent = report.batch.status !== 'completed';
        if (signal?.aborted) report.aborted = true;
        return sanitize(report);
    } catch (error) {
        throw redactError(error, config);
    } finally {
        clearInterval(timer);
        await heartbeatTail;
        if (owns) await store.finishBatch(batchId, workerId, { release: true }).catch(() => {});
        try { await store.unregisterWorker(workerId); } finally { await store.close(); }
        if (typeof service?.close === 'function') await service.close();
    }
}

export default runBatch;
