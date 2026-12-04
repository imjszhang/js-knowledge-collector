import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { JobStore } from '../cli/lib/job-store.js';
import { runBatch } from '../cli/lib/batch-worker.js';
import { createCollectionRoutes, collectReports, batchReport } from './collection-route.mjs';
import { ScheduleState, readSchedule, readScheduleOverview, schedulePath } from './schedule-state.mjs';
import { reportingClient, parseConfigArgument, assertReconciliationCapabilities } from './longrun.mjs';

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

test('archived video with an available transcript reports successful preparation', () => {
    const result = batchReport({ id: 'trusted-video', status: 'completed', stats: { succeeded: 1 },
        items: [{ snapshot: { id: 'job', status: 'succeeded', stage: 'completed',
            videoTask: { taskId: 'archive-task', status: 'queued' },
            result: { record_id: 'saved', videoArchive: { taskId: 'archive-task', archiveStatus: 'archived',
                transcriptStatus: 'available', transcriptSource: 'whisper' } } } }] });
    const item = JSON.parse(result.summary).items[0];
    assert.equal(item.videoStatus, 'succeeded');
    assert.equal(item.videoStatusLabel, undefined);
    assert.equal(item.recordId, 'saved');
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
    let reads = 0;
    const source = { readNotificationConfiguration: () => { reads++; return { feishu: { operatorConfigured: true, enabled: true },
        coordinator: { assessorConfigured: true, workflowMode: 'continuous' } }; },
        hostFactsCapabilities: () => ({ version: 1 }),
        findTicketsByHostReferences: refs => refs.map(ref => ({ reference: ref, matches: [{ id: ref.runId }] })) };
    const client = reportingClient({ client: source });
    await client.assertNotificationReady();
    assert.deepEqual((await client.findByReference(reference('one'))).map(row => row.id), ['one']);
    source.readNotificationConfiguration = () => ({ feishu: { operatorConfigured: true, enabled: true }, coordinator: { workflowMode: 'candidates' } });
    await assert.rejects(client.assertNotificationReady(), /continuous coordinator/);
    assert.equal(reads, 1);
});

function seedReports(config, reports) {
    const state = new ScheduleState(config);
    try {
        for (const [index, item] of reports.entries()) {
            const row = typeof item === 'string' ? { id: item, status: 'submitted' } : item;
            state.rememberReport({ batchId: row.id, digest: `digest-${row.id}`, summary: '{}', now: index + 1 });
            if (row.status !== 'pending') state.transitionReport(row.id, 'pending', row.status,
                { ticketId: row.status === 'submitted' ? `ticket-${row.id}` : null, now: index + 1 });
        }
    } finally { state.close(); }
}
const reportView = (id, status = 'completed') => ({ status, hostReference: reference(id),
    domainId: 'domain', assignmentId: 'assignment', hostReferenceDomainId: 'domain', hostReferenceAssignmentId: 'assignment' });

test('fast reconciliation reads only active reports and makes progress across an unchanged first ticket', async t => {
    const { root, config } = fixture(t);
    seedReports(config, [{ id: 'old', status: 'ticket_completed' }, 'first', 'second', 'third', 'fourth']);
    const scan = {}, seen = [];
    const client = { snapshot: id => { seen.push(id); return reportView(id.slice(7), id === 'ticket-first' ? 'running' : 'completed'); } };
    const options = { root, config, client, scan, discover: false, maxReports: 2,
        Store: class { constructor() { assert.fail('fast reconciliation must not open completed batch history'); } } };
    const first = await collectReports(options);
    assert.equal(first.complete, false); assert.deepEqual(first.diagnostics, []);
    const second = await collectReports(options);
    assert.equal(second.complete, true);
    assert.deepEqual(seen, ['ticket-first', 'ticket-second', 'ticket-third', 'ticket-fourth']);
    assert.deepEqual(readSchedule(config).reports.map(row => row.status),
        ['ticket_completed', 'submitted', 'ticket_completed', 'ticket_completed', 'ticket_completed']);
    await collectReports(options);
    assert.equal(seen.at(-1), 'ticket-first');
});

test('one unreadable report does not block later reports and failures remain partial until a complete clean sweep', async t => {
    const { root, config } = fixture(t); seedReports(config, ['broken', 'later', 'last']);
    let failing = true;
    const scan = {}, client = { snapshot: id => {
        if (id === 'ticket-broken' && failing) throw new Error('temporary read failure');
        return reportView(id.slice(7));
    } };
    const options = { root, config, client, scan, discover: false, maxReports: 2 };
    const first = await collectReports(options);
    assert.equal(first.complete, false); assert.equal(first.action, 'collected');
    assert.equal(first.diagnostics[0].code, 'REPORT_RECONCILIATION_FAILED');
    const tail = await collectReports(options);
    assert.equal(tail.complete, false); assert.equal(tail.diagnostics[0].code, 'REPORT_RECONCILIATION_FAILED');
    assert.deepEqual(readSchedule(config).reports.map(row => row.status), ['submitted', 'ticket_completed', 'ticket_completed']);
    failing = false;
    const recovered = await collectReports(options);
    assert.equal(recovered.complete, true); assert.deepEqual(recovered.diagnostics, []);
});

test('all report terminal states reconcile independently of generic single-ticket failure rules', async t => {
    const { root, config } = fixture(t);
    const statuses = ['failed', 'interrupted', 'blocked', 'cancelled', 'completed']; seedReports(config, statuses);
    const result = await collectReports({ root, config, discover: false,
        client: { snapshot: id => reportView(id.slice(7), id.slice(7)) } });
    assert.equal(result.complete, true);
    assert.deepEqual(readSchedule(config).reports.map(row => row.status),
        ['ticket_failed', 'ticket_failed', 'ticket_failed', 'ticket_failed', 'ticket_completed']);
});

test('ambiguous submissions use one batched reference lookup and a unique match settles in the same pass', async t => {
    const { root, config } = fixture(t);
    seedReports(config, [{ id: 'unique', status: 'uncertain' }, { id: 'zero', status: 'uncertain' }, { id: 'many', status: 'submitting' }]);
    let lookups = 0;
    const result = await collectReports({ root, config, discover: false, client: {
        findTicketsByHostReferences: refs => { lookups++; return refs.map(ref => ({ reference: ref,
            matches: ref.runId === 'unique' ? [{ id: 'ticket-unique' }] : ref.runId === 'many' ? [{ id: 'a' }, { id: 'b' }] : [] })); },
        snapshot: id => reportView(id.slice(7)), submit: () => assert.fail('uncertain outcomes must never be submitted again'),
    } });
    assert.equal(lookups, 1); assert.equal(result.complete, true);
    assert.deepEqual(result.reports.map(row => row.status), ['submitted', 'ticket_completed', 'uncertain']);
    assert.deepEqual(readSchedule(config).reports.map(row => row.status), ['ticket_completed', 'uncertain', 'uncertain']);
});

test('a changed binding records the change while incomplete identity remains retryable', async t => {
    const { root, config } = fixture(t); seedReports(config, ['changed', 'missing']);
    const result = await collectReports({ root, config, discover: false, client: { snapshot: id =>
        id === 'ticket-changed' ? { ...reportView('changed'), assignmentId: 'new' } : { status: 'completed', hostReference: reference('missing') } } });
    assert.equal(result.action, 'collected');
    assert.deepEqual(result.reports.map(row => row.status), ['ticket_changed']);
    assert.equal(result.complete, false);
    assert.deepEqual(readSchedule(config).reports.map(row => row.status), ['ticket_changed', 'submitted']);
});

test('cooperative time budget yields between whole receipt operations and retains a fair cursor', async t => {
    const { root, config } = fixture(t); seedReports(config, ['one', 'two', 'three']);
    let clock = 0;
    const scan = {}, options = { root, config, scan, discover: false, budgetMs: 10,
        monotonicNow: () => clock, client: { snapshot: id => { clock += 11; return reportView(id.slice(7)); } } };
    assert.equal((await collectReports(options)).complete, false);
    assert.equal(scan.after.batchId, 'one');
    assert.equal((await collectReports(options)).complete, false);
    assert.equal(scan.after.batchId, 'two');
    assert.equal((await collectReports(options)).complete, true);
    assert.equal(scan.after, null);
});

test('route startup discovers once through the supplied observer and fast passes leave cadence and completed history alone', async t => {
    const { root, config } = fixture(t); fs.writeFileSync(config.jobsDbPath, 'fixture');
    let historyReads = 0, snapshots = 0;
    class History {
        async connect() { return this; }
        async listBatches() { historyReads++; return []; }
        async close() {}
    }
    seedReports(config, ['one']);
    const client = { snapshot: () => { snapshots++; return reportView('one'); } };
    const routes = createCollectionRoutes({ config, Store: History, client: { snapshot: () => assert.fail('startup must use observer') },
        runBatch: () => assert.fail('reconciliation never runs a batch') });
    assert.equal(routes.onStart, undefined);
    const before = readSchedule(config);
    assert.equal((await routes.reconcile({ root, client, reasons: ['startup'] })).complete, true);
    for (let i = 0; i < 3; i++) await routes.reconcile({ root, client, reasons: ['periodic'] });
    assert.equal(historyReads, 1); assert.equal(snapshots, 1);
    const after = readSchedule(config);
    for (const key of ['nextDueAt', 'round', 'token', 'lastCheckedAt']) assert.equal(after[key], before[key]);
    const history = ScheduleState.prototype.reports;
    ScheduleState.prototype.reports = () => assert.fail('hot overview must not read all reports');
    try { assert.equal(routes.load().status, 'scheduled'); assert.equal(readScheduleOverview(config).activeReport, null); }
    finally { ScheduleState.prototype.reports = history; }
});

test('pause and disabled controls preserve report settlement; notify=false blocks only new submission', async t => {
    const { root, config } = fixture(t); seedReports(config, [{ id: 'pending', status: 'pending' }, 'existing']);
    const state = new ScheduleState(config); state.control('paused'); state.close(); config.schedule.enabled = false;
    const options = { root, config, discover: false, client: { snapshot: () => reportView('existing'),
        assertNotificationReady: () => {}, submit: () => { assert.equal(config.schedule.notify, true); return 'new-ticket'; } } };
    await collectReports(options);
    assert.deepEqual(readSchedule(config).reports.map(row => row.status), ['pending', 'ticket_completed']);
    config.schedule.notify = true;
    await collectReports(options);
    assert.deepEqual(readSchedule(config).reports.map(row => row.status), ['submitted', 'ticket_completed']);
});

test('failed notification preflight leaves intent pending and does not block an existing report', async t => {
    const { root, config } = fixture(t); seedReports(config, [{ id: 'pending', status: 'pending' }, 'existing']);
    config.schedule.notify = true;
    const result = await collectReports({ root, config, discover: false, client: {
        assertNotificationReady: () => { throw new Error('operator not configured'); },
        submit: () => assert.fail('preflight must precede durable intent'), snapshot: () => reportView('existing'),
    } });
    assert.equal(result.complete, false);
    assert.deepEqual(readSchedule(config).reports.map(row => row.status), ['pending', 'ticket_completed']);
});

test('unsupported longrun cannot silently ignore the reconciliation hook', () => {
    assert.throws(() => assertReconciliationCapabilities({}), { code: 'REPORT_RECONCILIATION_UNSUPPORTED' });
    assert.throws(() => assertReconciliationCapabilities({ projectWatcherCapabilities: () => ({ reconciliationVersion: 1 }) }),
        { code: 'REPORT_RECONCILIATION_UNSUPPORTED' });
    assert.throws(() => assertReconciliationCapabilities({ projectWatcherCapabilities: () => ({ reconciliationVersion: 2, partialResultsVersion: 1 }) }),
        { code: 'REPORT_RECONCILIATION_UNSUPPORTED' });
    assert.doesNotThrow(() => assertReconciliationCapabilities({ projectWatcherCapabilities: () => ({ reconciliationVersion: 1, partialResultsVersion: 1 }) }));
});

test('fatal observer failures propagate from batch lookup and stop later receipt reads', async t => {
    const { root, config } = fixture(t); seedReports(config, [{ id: 'recover', status: 'uncertain' }, 'later']);
    const fatal = Object.assign(new Error('Reopen the original state'), { code: 'WATCH_REOPEN_REQUIRED' });
    await assert.rejects(collectReports({ root, config, discover: false, client: {
        findTicketsByHostReferences: () => { throw fatal; }, snapshot: () => assert.fail('invalid observer must not be reused'),
    } }), error => error === fatal);
    assert.deepEqual(readSchedule(config).reports.map(row => row.status), ['uncertain', 'submitted']);
});

test('fatal failure during submission preserves uncertain intent before closing the observer', async t => {
    const { root, config } = fixture(t); seedReports(config, [{ id: 'pending', status: 'pending' }, 'later']);
    config.schedule.notify = true;
    const fatal = Object.assign(new Error('Observer closed'), { code: 'OBSERVER_CLOSED' });
    await assert.rejects(collectReports({ root, config, discover: false, client: {
        assertNotificationReady: () => {}, submit: () => { throw fatal; }, snapshot: () => assert.fail('invalid observer must not be reused'),
    } }), error => error === fatal);
    assert.deepEqual(readSchedule(config).reports.map(row => row.status), ['uncertain', 'submitted']);
});

test('managed wrapper requires one real absolute configuration', t => {
    const { root } = fixture(t), configFile = path.join(root, 'config.json');
    fs.writeFileSync(configFile, '{}');
    assert.deepEqual(parseConfigArgument(['--config', configFile, 'service', 'status']), { configPath: fs.realpathSync(configFile), args: ['service', 'status'] });
    assert.throws(() => parseConfigArgument(['--config', 'relative.json', 'tick']), /absolute/);
    assert.throws(() => parseConfigArgument(['--config', configFile, '--config', configFile, 'tick']), /exactly one/);
});

test('visual completion reports archived without a trusted transcript and retains content provenance', () => {
    const report = batchReport({ id: 'visual-batch', status: 'completed', stats: { succeeded: 1 }, items: [{
        snapshot: { id: 'visual-job', status: 'succeeded', stage: 'completed',
            videoTask: { taskId: 'visual-task', status: 'queued' },
            result: { record_id: 'visual-record', summaryStatus: 'complete', videoArchive: {
                taskId: 'visual-task', archiveStatus: 'archived', transcriptStatus: 'unavailable',
                transcriptError: { code: 'TRANSCRIPT_LOW_CONFIDENCE' }, visualStatus: 'complete',
                contentSources: ['original_post', 'ocr', 'visual_summary'],
            } } },
    }] });
    const item = JSON.parse(report.summary).items[0];
    assert.equal(item.status, 'succeeded');
    assert.equal(item.videoStatus, 'archived');
    assert.equal(item.videoStatusLabel, '视频已归档、无可信转写');
    assert.equal(item.transcriptStatus, 'unavailable');
    assert.equal(item.transcriptErrorCode, 'TRANSCRIPT_LOW_CONFIDENCE');
    assert.equal(item.visualStatus, 'complete');
    assert.deepEqual(item.contentSources, ['original_post', 'ocr', 'visual_summary']);
    assert.equal(item.recordId, 'visual-record');
    assert.equal(item.summaryStatus, 'complete');
});

test('visual failure reports the saved archive state without an article result', () => {
    const report = batchReport({ id: 'visual-failed-batch', status: 'completed', stats: { failed: 1 }, items: [{
        snapshot: { id: 'visual-failed-job', status: 'failed', stage: 'failed',
            error: { code: 'VIDEO_VISUAL_FAILED' }, result: null,
            videoTask: { taskId: 'visual-task', videoId: 'visual-id', status: 'archived', archiveStatus: 'archived',
                transcriptStatus: 'unavailable', visualStatus: 'failed' } },
    }] });
    const item = JSON.parse(report.summary).items[0];
    assert.equal(item.status, 'failed');
    assert.equal(item.videoStatus, 'archived');
    assert.equal(item.videoStatusLabel, '视频已归档、无可信转写');
    assert.equal(item.transcriptStatus, 'unavailable');
    assert.equal(item.visualStatus, 'failed');
    assert.equal(item.errorCode, 'VIDEO_VISUAL_FAILED');
    assert.equal(item.recordId, null);
});
