/** Isolated acceptance against explicitly bound candidate/released components.
 * Run with npm run test:routing in a consumer checkout, never against production state.
 * This file deliberately fails on an old SDK instead of silently skipping coverage.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { importComponent, inspectComponents } from '../.agents/skills/js-superagent-skill/scripts/components.mjs';
import { JobStore } from '../cli/lib/job-store.js';
import { readSchedule } from './schedule-state.mjs';
import { REQUEST_FILE, RECEIPT_FILE } from './intake.mjs';
import { intakeJobLimits } from './managed-jobs-settings.mjs';

const consumer = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const route = (input, kind = 'accept') => ({ kind,
    triggerId: kind === 'defer' ? null : input.intent.triggerIds[0], ticketId: null,
    title: kind === 'accept' ? 'Save the original requested links' : null,
    reason: 'Synthetic routing decision for the original request only.', read: null });

test('explicit routing reaches the trusted queue command once per message and never opens a collection batch', { timeout: 30000 }, async t => {
    const installed = inspectComponents(consumer);
    assert.ok(installed.components['js-superagent'], 'Bind the exact SDK candidate before acceptance');
    const sdk = await importComponent(consumer, 'js-superagent');
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'collector-explicit-acceptance-')));
    const root = path.join(base, 'project'); fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, 'README.md'), 'Synthetic isolated collection consumer.\n');
    const previous = {};
    for (const [key, value] of Object.entries({ JS_SUPERAGENT_HOME: path.join(base, 'state'),
        JS_SUPERAGENT_MACHINE_DIRECTORY: path.join(base, 'machine'),
        COLLECTOR_ACCEPTANCE_FEISHU_SECRET: 'synthetic-acceptance-secret' })) {
        previous[key] = process.env[key]; process.env[key] = value;
    }
    let runtime;
    t.after(async () => {
        if (runtime) { await runtime.stop(); runtime.close(); }
        for (const [key, value] of Object.entries(previous)) {
            if (value === undefined) delete process.env[key]; else process.env[key] = value;
        }
        fs.rmSync(base, { recursive: true, force: true });
    });
    const config = { dataDir: path.join(base, 'data'), jobsDbPath: path.join(base, 'jobs.db'),
        worker: { mode: 'scheduled', leaseMs: 30000 }, flomo: { defaultEnabled: true },
        schedule: { enabled: true, intervalMinutes: 30, batchLimit: 100, notify: false } };
    const configPath = path.join(base, 'collector.json'); fs.writeFileSync(configPath, JSON.stringify(config));
    const requests = new Map([
        ['Save https://example.com/first', { requestId: 'first', items: [{ url: 'https://example.com/first' }] }],
        ['Save https://example.com/second', { requestId: 'second', items: [{ url: 'https://example.com/second', flomo: false }] }],
    ]);
    const receipts = [], workerInputs = [], workEvents = [], sent = [], calls = { route: 0, assess: 0 };
    const messageAPI = {
        list: async () => ({ code: 0, data: { items: [], has_more: false } }),
        get: async request => ({ code: 0, data: { items: [{ message_id: request.path.message_id, chat_id: 'oc_synthetic' }] } }),
        reply: async request => { sent.push(request); return { code: 0, data: { message_id: `om_synthetic_${sent.length}`, chat_id: 'oc_synthetic' } }; },
        create: async request => { sent.push(request); return { code: 0, data: { message_id: `om_synthetic_${sent.length}`, chat_id: 'oc_synthetic' } }; },
    };
    const feishuSDK = { Client: class { constructor() { this.im = { message: messageAPI }; } },
        EventDispatcher: class { register() { return this; } }, WSClient: class { async start() {} close() {} } };
    const registry = sdk.createHarnessRegistry({ adapters: [{ id: 'collector-contract', version: '1',
        roles: ['worker', 'coordinator'], validate: value => value,
        createAssessor: () => ({ explicitRoutingVersion: 1, workEventContextVersion: 1,
            async routeExplicit(input) { calls.route++; return route(input); },
            async assess() { calls.assess++; assert.fail('Explicit intake must not require another candidate assessment'); },
            async handleEvent(input) {
                assert.equal(input.event.kind, 'result');
                assert.deepEqual(input.contextContract, { kind: 'work-event', version: 1 });
                assert.deepEqual(input.context.tickets.map(ticket => ticket.id), [input.event.ticketId]);
                assert.deepEqual(input.context.recentEvents, []);
                assert.equal(input.context.operatorNotification.required, true);
                workEvents.push(input.event);
                return { summary: 'The original links were queued for the scheduled batch.',
                    actions: [{ kind: 'notify', ticketId: input.event.ticketId, text: input.event.text }] };
            },
        }),
        createDriver: () => ({ reportVersion: 2, async run(input) {
            workerInputs.push(input.ticket.text);
            if (input.ticket.text === 'Report the saved synthetic batch only') {
                assert.equal(input.jobs, undefined, 'Report tickets must not inherit the queue command');
                return { version: 2, state: 'ready', summary: 'Saved synthetic report.' };
            }
            const request = requests.get(input.ticket.text);
            assert.ok(request, 'The worker must receive the unchanged original message');
            assert.ok(input.jobs, 'Normal accepted work retains the configured managed command');
            fs.writeFileSync(path.join(input.projectRoot, REQUEST_FILE), JSON.stringify(request));
            const job = input.jobs.launch({ profileId: 'knowledge-intake' });
            assert.equal((await input.jobs.wait(job.id)).status, 'completed');
            const receipt = JSON.parse(fs.readFileSync(path.join(input.projectRoot, RECEIPT_FILE), 'utf8'));
            assert.equal(receipt.ok, true); assert.equal(receipt.data.enqueued, 1);
            receipts.push(receipt);
            return { version: 2, state: 'ready', summary: `Queued ${receipt.data.enqueued}; waiting for the next scheduled batch.` };
        } }),
    }] });
    runtime = sdk.createProjectAgent({ projectRoot: root, workspace: 'copy', harnessRegistry: registry, feishuSDK }).init();
    runtime.configure({ feishu: { appId: 'cli_synthetic', appSecretEnv: 'COLLECTOR_ACCEPTANCE_FEISHU_SECRET',
        botOpenId: 'ou_synthetic_bot', tenantKey: 'synthetic-tenant',
        chats: [{ chatId: 'oc_synthetic_group', type: 'group', mode: 'mentions' }], operator: { openId: 'ou_synthetic_operator' } } });
    runtime.configureExecutor({ driver: 'collector-contract', timeoutMs: 30000 }, { expectedRevision: 0 });
    runtime.configureJobs({ paths: [REQUEST_FILE, RECEIPT_FILE], limits: intakeJobLimits(), profiles: {
        'knowledge-intake': { id: 'knowledge-intake', kind: 'command', version: '1', command: process.execPath,
            args: [path.join(consumer, 'adapters/intake.mjs'), '--config', configPath],
            environment: 'host', allowHostExecution: true, timeoutMs: 10000 },
    } }, { expectedRevision: 0 });
    await runtime.prepareExecution(); // Explicit fixture setup establishes observer identity; observation never repairs it.
    const observer = sdk.openProjectObserver({ projectRoot: root });
    try {
        const settings = observer.readJobsSettings().settings;
        assert.equal(Object.hasOwn(settings.limits, 'maxDurationMs'), false);
        assert.equal(settings.limits.backgroundTimeoutMs, 1800000);
        assert.equal(settings.limits.maxPreviewTtlMs, 1800000);
    } finally { observer.close(); }
    runtime.configureCoordinator({ assessor: { driver: 'collector-contract' }, workflowMode: 'continuous', routingMode: 'explicit' }, { expectedRevision: 0 });
    const initialSchedule = readSchedule(config);
    for (const [index, text] of [...requests.keys()].entries()) runtime.coordinate({ id: `synthetic-message-${index}`, text });
    for (let turn = 0; turn < 8 && receipts.length < 2; turn++) await runtime.runNext();
    assert.equal(receipts.length, 2, JSON.stringify(runtime.list().map(ticket => ({ id: ticket.id, status: ticket.status, reports: ticket.reports }))));
    for (let turn = 0; turn < 8 && workEvents.length < 2; turn++) await runtime.runNext();
    assert.equal(workEvents.length, 2, JSON.stringify(runtime.coordinationStatus().events));
    assert.equal(new Set(workEvents.map(event => event.ticketId)).size, 2);
    for (const input of workEvents) {
        const event = runtime.coordinationStatus().events.find(event => event.id === input.id);
        assert.equal(event.status, 'completed', JSON.stringify(event));
        assert.deepEqual(event.contextContract, { kind: 'work-event', version: 1 });
        assert.equal(event.attempts, 1);
        assert.equal(event.receipts.filter(receipt => receipt.kind === 'notify').length, 1);
    }
    await runtime.flushNotifications();
    const notices = runtime.notifications().filter(message => message.channel.source === 'feishu');
    assert.equal(notices.length, 2);
    assert.ok(notices.every(message => message.status === 'sent'));
    assert.equal(sent.length, 2, 'Each completed work event reaches the synthetic channel once');
    assert.equal(calls.route, 2); assert.equal(calls.assess, 0);
    assert.equal(runtime.list().length, 2);
    const ids = receipts.flatMap(receipt => receipt.data.jobs.map(row => row.job.id));
    assert.equal(new Set(ids).size, 2);
    assert.deepEqual(receipts.map(receipt => receipt.data.jobs[0].job.input.flomo), [true, false]);
    for (const [index, text] of [...requests.keys()].entries()) runtime.coordinate({ id: `synthetic-message-${index}`, text });
    await runtime.runNext(); assert.equal(runtime.list().length, 2); assert.equal(receipts.length, 2);
    assert.equal(calls.route, 2, 'Replayed original messages cannot create another work item');
    await runtime.flushNotifications();
    assert.equal(workEvents.length, 2, 'Replayed messages cannot repeat result coordination');
    assert.equal(sent.length, 2, 'Replayed messages cannot duplicate result notifications');
    const store = await new JobStore(config.jobsDbPath).connect();
    try {
        assert.equal((await store.queueStatus()).counts.pending, 2);
        assert.equal((await store.list({ limit: 100 })).length, 2);
    } finally { await store.close(); }
    assert.equal(fs.existsSync(path.join(config.dataDir, 'data.db')), false, 'Intake must not collect articles');
    assert.deepEqual(readSchedule(config), initialSchedule, 'Intake must not change the collection schedule');
    assert.equal(initialSchedule.intervalMinutes, 30);

    const reference = { producer: 'js-knowledge-collector', taskId: 'knowledge-collection', runId: 'synthetic-batch', kind: 'batch-report' };
    const report = runtime.submit({ text: 'Report the saved synthetic batch only', managedJobs: false, operatorNotifications: false, hostReference: reference });
    await runtime.runNext();
    assert.equal(runtime.get(report.id).status, 'completed');
    assert.deepEqual(runtime.getDetailed(report.id).hostReference, reference);
    assert.equal(receipts.length, 2);
    assert.deepEqual(readSchedule(config), initialSchedule);
    assert.equal(workerInputs.filter(text => requests.has(text)).length, 2);
    assert.equal(workEvents.length, 2, 'A report with operator notifications disabled does not acquire a coordination obligation');
});
