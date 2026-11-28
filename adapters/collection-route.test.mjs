import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { JobStore } from '../cli/lib/job-store.js';
import { runBatch } from '../cli/lib/batch-worker.js';
import { createCollectionRoutes, collectReports, batchReport } from './collection-route.mjs';
import { ScheduleState, readSchedule, schedulePath } from './schedule-state.mjs';
import { reportingClient, parseConfigArgument } from './longrun.mjs';

function fixture(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'knowledge-schedule-'));
    const config = { dataDir: root, jobsDbPath: path.join(root, 'jobs.db'), worker: { leaseMs: 30000, mode: 'scheduled' },
        schedule: { enabled: true, notify: false, intervalMinutes: 30, timeZone: 'Asia/Shanghai', batchLimit: 100 } };
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    return { root, config };
}
async function finishBatch(config) {
    const store = await new JobStore(config.jobsDbPath).connect();
    try { await store.enqueue({ url: 'https://example.com/article?token=private', noSummary: true }); }
    finally { await store.close(); }
    return runBatch({ config, collect: async () => ({ record_id: 'article-id', title: 'Saved article', summaryStatus: 'skipped' }) });
}
const reference = batchId => ({ producer: 'js-knowledge-collector', taskId: 'knowledge-collection', runId: batchId, kind: 'batch-report' });

test('video waiting survives report snapshots without becoming failure or successful collection', () => {
    const result = batchReport({ id: 'batch-video', status: 'completed', stats: { waiting: 1, succeeded: 1 },
        items: [{ snapshot: { id: 'video-job', status: 'retry_wait', stage: 'waiting_video',
            videoTask: { taskId: 'archive-task', status: 'running' }, input: { url: 'https://example.com/video' } } }] });
    const report = JSON.parse(result.summary);
    assert.equal(report.items[0].stage, 'waiting_video');
    assert.equal(report.items[0].videoStatus, 'running');
    assert.equal(report.items[0].errorCode, null);
    assert.equal(report.items[0].recordId, null);
    assert.equal(report.stats.waiting, 1);
});

test('saved transcript completion overrides an older queued video checkpoint in a report', () => {
    const result = batchReport({ id: 'completed-video', status: 'completed', stats: { succeeded: 1 },
        items: [{ snapshot: { id: 'job', status: 'succeeded', stage: 'completed',
            videoTask: { taskId: 'archive-task', status: 'queued' },
            result: { record_id: 'saved', videoArchive: { taskId: 'archive-task', transcriptSource: 'whisper' }, flomoStatus: 'sent' } } }] });
    const item = JSON.parse(result.summary).items[0];
    assert.equal(item.videoStatus, 'succeeded');
    assert.equal(item.recordId, 'saved');
    assert.equal(item.flomoStatus, 'sent');
});

test('status is observation-only; cadence skips missed intervals and persists pause across reopen', t => {
    const { config } = fixture(t);
    assert.equal(readSchedule(config).updatedAt, null);
    assert.equal(fs.existsSync(schedulePath(config)), false);
    let state = new ScheduleState(config);
    const first = state.reserve({ now: 1000, open: true, leaseMs: 100 });
    assert.ok(first.token);
    assert.equal(state.reserve({ now: 1010, open: true }).action, 'busy');
    assert.equal(state.heartbeat(first.token, 100, 1040), true);
    state.settle(first.token, { now: 1050, batchId: 'one' });
    assert.equal(state.reserve({ now: 1060, open: true }).action, 'not_due');
    const late = state.reserve({ now: 12 * 3600000, open: true, leaseMs: 100 });
    state.settle(late.token, { now: 12 * 3600000 + 10 });
    assert.equal(state.reserve({ now: 12 * 3600000 + 11, open: true }).action, 'not_due');
    assert.ok(state.current().nextDueAt <= 12 * 3600000 + 30 * 60000);
    state.control('paused'); state.close();
    state = new ScheduleState(config);
    assert.equal(state.reserve({ now: Date.now(), open: true }).action, 'disabled');
    state.close();
});

test('expired scheduler ownership is recovered and fenced from stale settlement', t => {
    const { config } = fixture(t), one = new ScheduleState(config), two = new ScheduleState(config);
    try {
        const first = one.reserve({ now: 1000, open: true, leaseMs: 10 });
        const next = two.reserve({ now: 1011, open: true, leaseMs: 100 });
        assert.equal(next.action, 'recovering');
        assert.equal(one.heartbeat(first.token, 100, 1012), false);
        assert.throws(() => one.settle(first.token, { now: 1012 }), { code: 'SCHEDULE_LEASE_LOST' });
        two.settle(next.token, { now: 1012 });
    } finally { one.close(); two.close(); }
});

test('overlapping business ticks execute one finite batch, and empty schedules produce no ticket', async t => {
    const { root, config } = fixture(t);
    let enter, release, runs = 0, submissions = 0;
    const entered = new Promise(resolve => { enter = resolve; });
    const wait = new Promise(resolve => { release = resolve; });
    const routes = createCollectionRoutes({ config, runBatch: async () => {
        runs++; enter(); await wait; return { silent: true, batch: null };
    }, client: { submit: () => { submissions++; } } });
    const first = routes.tick({ root, open: true });
    await entered;
    assert.equal((await routes.tick({ root, open: true })).action, 'busy');
    release();
    assert.equal((await first).action, 'empty');
    assert.equal((await routes.tick({ root, open: true })).action, 'not_due');
    assert.equal(runs, 1); assert.equal(submissions, 0);
});

test('restart discovers committed summaries; ambiguous submission never resends and exact identity recovers', async t => {
    const { root, config } = fixture(t), result = await finishBatch(config);
    let sends = 0, matches = [];
    config.schedule.notify = true;
    const client = {
        assertNotificationReady: async () => {},
        submit: async (_text, options) => {
            sends++; assert.deepEqual(options.hostReference, reference(result.batch.id));
            assert.equal(options.operatorNotifications, true); assert.equal(options.managedJobs, false);
            throw new Error('connection lost after host commit');
        },
        findByReference: async ref => { assert.deepEqual(ref, reference(result.batch.id)); return matches; },
    };
    await collectReports({ root, config, client });
    let state = new ScheduleState(config);
    assert.equal(state.report(result.batch.id).status, 'uncertain');
    assert.ok(!state.report(result.batch.id).summary.includes('private'));
    state.close();
    await collectReports({ root, config, client });
    assert.equal(sends, 1);
    matches = [{ id: 'original-ticket' }];
    await collectReports({ root, config, client });
    client.snapshot = async () => ({ status: 'completed', hostReference: reference(result.batch.id),
        domainId: 'd', assignmentId: 'a', hostReferenceDomainId: 'd', hostReferenceAssignmentId: 'a' });
    const collected = await collectReports({ root, config, client });
    assert.equal(collected.reports[0].status, 'ticket_completed');
    assert.equal(collected.reports[0].delivery, 'check-superagent-notifications');
    await collectReports({ root, config, client });
    state = new ScheduleState(config);
    assert.equal(state.reports().length, 1); assert.equal(state.report(result.batch.id).ticket_id, 'original-ticket');
    state.close(); assert.equal(sends, 1);
});

test('a changed reporting operation is never accepted as the original successful report', async t => {
    const { root, config } = fixture(t), { batch } = await finishBatch(config);
    const state = new ScheduleState(config);
    state.rememberReport({ batchId: batch.id, ...batchReport(batch) });
    state.transitionReport(batch.id, 'pending', 'submitted', { ticketId: 'ticket' }); state.close();
    await collectReports({ root, config, client: { snapshot: async () => ({ status: 'completed', hostReference: reference(batch.id),
        domainId: 'new-domain', assignmentId: 'new-assignment', hostReferenceDomainId: 'old', hostReferenceAssignmentId: 'old' }) } });
    assert.equal(readSchedule(config).reports[0].status, 'ticket_changed');
});

test('notification readiness uses public native operator config and never starts a channel', async () => {
    let stops = 0, closes = 0;
    const runtime = { getConfigV2: () => ({ feishu: { operator: { openId: 'operator' } } }),
        coordinatorStatus: () => ({ settings: { assessor: { driver: 'mock' }, workflowMode: 'continuous' } }),
        hostFactsCapabilities: () => ({ version: 1 }), stop: async () => { stops++; }, close: () => { closes++; },
        list: () => [{ id: 'one' }, { id: 'other' }], getDetailed: id => ({ ticket: { id }, hostReference: reference(id) }) };
    const client = reportingClient({ client: {}, open: () => runtime, root: '/project' });
    await client.assertNotificationReady();
    assert.deepEqual((await client.findByReference(reference('one'))).map(row => row.id), ['one']);
    runtime.coordinatorStatus = () => ({ settings: { workflowMode: 'candidates' } });
    await assert.rejects(client.assertNotificationReady(), /continuous coordinator/);
    assert.equal(stops, 3); assert.equal(closes, 3);
});

test('managed wrapper requires one real absolute configuration', t => {
    const { root } = fixture(t), configFile = path.join(root, 'config.json');
    fs.writeFileSync(configFile, '{}');
    assert.deepEqual(parseConfigArgument(['--config', configFile, 'service', 'status']), { configPath: fs.realpathSync(configFile), args: ['service', 'status'] });
    assert.throws(() => parseConfigArgument(['--config', 'relative.json', 'tick']), /absolute/);
    assert.throws(() => parseConfigArgument(['--config', configFile, '--config', configFile, 'tick']), /exactly one/);
});
