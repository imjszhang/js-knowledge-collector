import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCollectionRoutes } from './collection-route.mjs';
import { reportingClient, assertReconciliationCapabilities } from './longrun.mjs';
import { ScheduleState, readSchedule } from './schedule-state.mjs';

const project = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const skill = path.join(project, '.agents/skills/js-superagent-skill/scripts/components.mjs');
const resolver = fs.existsSync(skill) ? await import(skill) : null;
const installed = resolver?.inspectComponents(project).components ?? {};
const nativeSkip = !installed['js-superagent'] || !installed['js-longrun']
    ? 'Install and bind the optional Superagent/longrun components to validate the native contract' : false;
test('installed native tickProject and watcher dispatch the business route without a second poller',
    { skip: nativeSkip }, async t => {
        const { importComponent } = await import(skill);
        const projectAPI = await importComponent(project, 'js-longrun/project');
        assertReconciliationCapabilities(projectAPI);
        const { tickProject, startProjectWatcher } = projectAPI;
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'knowledge-native-route-'));
        t.after(() => fs.rmSync(root, { recursive: true, force: true }));
        const config = { dataDir: root, jobsDbPath: path.join(root, 'jobs.db'), worker: { leaseMs: 30000 },
            schedule: { enabled: true, intervalMinutes: 30, batchLimit: 100 } };
        let count = 0;
        const client = { watchChanges: () => () => {}, observe: () => ({ status: 'completed' }) };
        const routes = createCollectionRoutes({ config, client, runBatch: async () => { count++; return { silent: true, batch: null }; } });
        const result = await tickProject({ root, client, routes, open: true });
        assert.equal(result[0].taskId, 'knowledge-collection');
        assert.equal(result[0].action, 'empty');
        const watcher = startProjectWatcher({ root, client, routes, watchDirectory: () => () => {} });
        try { await watcher.ready; } finally { await watcher.close(); }
        assert.equal(count, 1, 'native watcher must not start another batch');
    });

test('installed serviceClient preserves report identity and publishes native host facts without execution',
    { skip: nativeSkip }, async t => {
        const { importComponent } = await import(skill);
        const [sdk, adapter, context] = await Promise.all([
            importComponent(project, 'js-superagent'), importComponent(project, 'js-longrun/superagent'),
            importComponent(project, 'js-longrun/context'),
        ]);
        const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'knowledge-native-reference-'));
        const root = path.join(temp, 'project'); fs.mkdirSync(root);
        const previous = process.env.JS_SUPERAGENT_HOME;
        const previousMachine = process.env.JS_SUPERAGENT_MACHINE_DIRECTORY;
        process.env.JS_SUPERAGENT_HOME = path.join(temp, 'runtime');
        process.env.JS_SUPERAGENT_MACHINE_DIRECTORY = path.join(temp, 'machine');
        t.after(() => {
            if (previous === undefined) delete process.env.JS_SUPERAGENT_HOME;
            else process.env.JS_SUPERAGENT_HOME = previous;
            if (previousMachine === undefined) delete process.env.JS_SUPERAGENT_MACHINE_DIRECTORY;
            else process.env.JS_SUPERAGENT_MACHINE_DIRECTORY = previousMachine;
            fs.rmSync(temp, { recursive: true, force: true });
        });
        const open = projectRoot => sdk.createProjectAgent({ projectRoot }).init();
        const setup = open(root);
        try { await setup.prepareExecution(); }
        finally { await setup.stop(); setup.close(); }
        const client = reportingClient({ client: adapter.serviceClient({ projectRoot: root, open,
            openObserver: projectRoot => sdk.openProjectObserver({ projectRoot }) }) });
        const hostReference = { producer: 'js-knowledge-collector', taskId: 'knowledge-collection', runId: 'batch', kind: 'batch-report' };
        const id = await client.submit('Offline identity test; do not execute.', { hostReference, operatorNotifications: false, managedJobs: false });
        const view = await client.snapshot(id);
        assert.deepEqual(view.hostReference, hostReference);
        assert.ok(view.hostReferenceDomainId); assert.ok(view.hostReferenceAssignmentId);
        assert.deepEqual((await client.findByReference(hostReference)).map(row => row.id), [id]);
        const fact = context.makeTaskFact({ taskId: 'knowledge-collection', type: 'knowledge-batch@1',
            state: { control: 'disabled', status: 'scheduled', running: null, round: 0, updatedAt: new Date().toISOString() } });
        assert.equal((await client.publishHostFacts(fact)).status, 'stored');
        assert.equal((await client.listHostFacts({ scope: 'project', producer: 'js-longrun' })).length, 1);
        const runtime = open(root);
        try { assert.equal(runtime.get(id).status, 'queued'); runtime.cancel(id); }
        finally { await runtime.stop(); runtime.close(); }
    });

test('native periodic reconciliation settles later reports with every file event suppressed and never opens a batch',
    { skip: nativeSkip }, async t => {
        const { importComponent } = await import(skill);
        const api = await importComponent(project, 'js-longrun/project');
        assertReconciliationCapabilities(api);
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'knowledge-native-reconciliation-'));
        t.after(() => fs.rmSync(root, { recursive: true, force: true }));
        const config = { dataDir: root, jobsDbPath: path.join(root, 'jobs.db'), worker: { leaseMs: 30000 },
            schedule: { enabled: true, intervalMinutes: 30, batchLimit: 100, notify: false } };
        const state = new ScheduleState(config);
        for (const [index, id] of ['first', 'later'].entries()) {
            state.rememberReport({ batchId: id, digest: id, summary: '{}', now: index + 1 });
            state.transitionReport(id, 'pending', 'submitted', { ticketId: id });
        }
        state.close();
        const status = new Map([['first', 'running'], ['later', 'running']]);
        const client = { watchChanges: () => () => {}, snapshot: id => ({ status: status.get(id),
            hostReference: { producer: 'js-knowledge-collector', taskId: 'knowledge-collection', runId: id, kind: 'batch-report' },
            domainId: 'domain', assignmentId: 'assignment', hostReferenceDomainId: 'domain', hostReferenceAssignmentId: 'assignment' }) };
        let runs = 0;
        const routes = createCollectionRoutes({ config, client, runBatch: () => { runs++; assert.fail('watcher cannot run a batch'); } });
        const watcher = api.startProjectWatcher({ root, client, routes, watchDirectory: () => () => {},
            reconcileIntervalMs: 20, debounceMs: 1 });
        const until = async predicate => {
            const deadline = Date.now() + 1500;
            while (!predicate()) {
                if (Date.now() >= deadline) assert.fail('periodic report reconciliation did not advance');
                await new Promise(resolve => setTimeout(resolve, 5));
            }
        };
        try {
            await watcher.ready;
            status.set('later', 'completed');
            await until(() => readSchedule(config).reports[1].status === 'ticket_completed');
            assert.equal(readSchedule(config).reports[0].status, 'submitted');
            status.set('first', 'failed');
            await until(() => readSchedule(config).reports[0].status === 'ticket_failed');
            assert.equal(runs, 0);
            assert.equal(readSchedule(config).intervalMinutes, 30);
            assert.equal(readSchedule(config).nextDueAt, null);
        } finally { await watcher.close(); }
    });
