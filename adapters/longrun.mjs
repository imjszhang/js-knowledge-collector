#!/usr/bin/env node
/** Project-owned entrypoint retained by the native js-longrun service manager. */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveRuntimeConfig } from '../cli/lib/runtime-config.js';
import { runBatch } from '../cli/lib/batch-worker.js';
import { createCollectionRoutes, TASK_ID, TASK_TYPE } from './collection-route.mjs';
import { ScheduleState, readSchedule } from './schedule-state.mjs';

const entrypoint = fileURLToPath(import.meta.url);
const projectRoot = path.resolve(path.dirname(entrypoint), '..');
const print = value => process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
const HELP = `Knowledge collection — js-longrun business adapter
Usage: node adapters/longrun.mjs --config /absolute/config.json <command>
  list | status knowledge-collection
  enable | disable | pause | resume knowledge-collection
  tick [knowledge-collection | --all] | collect knowledge-collection | watch [--all]
  service install|start|stop|restart|status|health|logs|uninstall
Tick opens a finite due batch only with LONGRUN_OPEN_ROUNDS=1 and schedule.enabled=true.
Watch only reconciles reports. Pause stops future batches; in-flight work finishes.
After sleep, one due batch runs; missed intervals are skipped, never replayed in a burst.
Service install saves this wrapper, absolute config and bound Node; default check is 1800 seconds.
Native service flags are supported; --open-rounds true explicitly allows scheduled execution.
Status and service status/health/logs never initialize Superagent or run a batch.
`;

export function parseConfigArgument(argv) {
    const args = [...argv], index = args.indexOf('--config');
    if (index < 0 || !path.isAbsolute(args[index + 1] ?? '')) throw new Error('--config requires an absolute existing JSON file');
    const configPath = fs.realpathSync(args[index + 1]);
    args.splice(index, 2);
    if (args.some(arg => arg.startsWith('--config'))) throw new Error('Use exactly one --config argument');
    return { configPath, args };
}

/** Reporting reads use the component's public observer session, never a second runtime. */
export function reportingClient({ client }) {
    return Object.assign(client, {
        assertNotificationReady: async () => {
            if (!client.readNotificationConfiguration) throw new Error('Report notifications require the public observer capability');
            const { feishu, coordinator } = await client.readNotificationConfiguration();
            if (!feishu?.operatorConfigured || !feishu.enabled || !coordinator?.assessorConfigured || coordinator.workflowMode !== 'continuous') {
                throw new Error('Batch notifications require the project Feishu operator and a continuous coordinator');
            }
            if ((await client.hostFactsCapabilities?.())?.version !== 1) throw new Error('Batch reports require host-reference support');
        },
        findByReference: async reference => {
            if (!client.findTicketsByHostReferences) throw new Error('Report recovery requires the public observer capability');
            const [result] = await client.findTicketsByHostReferences([reference]);
            if (!result || Object.keys(reference).some(key => result.reference?.[key] !== reference[key]) || !Array.isArray(result.matches)) {
                throw new Error('Invalid reference lookup result');
            }
            return result.matches;
        },
    });
}

export function assertReconciliationCapabilities(project) {
    const capability = project.projectWatcherCapabilities?.();
    if (!(capability?.reconciliationVersion === 1 && capability?.partialResultsVersion === 1)) {
        throw Object.assign(new Error('The bound js-longrun does not support report reconciliation; upgrade through js-superagent-skill'),
            { code: 'REPORT_RECONCILIATION_UNSUPPORTED' });
    }
}

export async function main(argv = process.argv.slice(2)) {
    if (!argv.length || argv.length === 1 && ['--help', '-h', 'help'].includes(argv[0])) { process.stdout.write(HELP); return; }
    const { configPath, args } = parseConfigArgument(argv);
    const { importComponent, inspectComponents, assertManagedBindingHome } = await import('../.agents/skills/js-superagent-skill/scripts/components.mjs');
    const getConfig = () => resolveRuntimeConfig({ configPath }, {});
    getConfig(); // Validate the explicit configuration even for service installation.
    const cli = await importComponent(projectRoot, 'js-longrun/cli');
    const parsed = cli.parseArguments(args, projectRoot);
    if (fs.realpathSync(parsed.root) !== fs.realpathSync(projectRoot)) throw new Error('This wrapper belongs to its own repository project');
    const root = fs.realpathSync(projectRoot);
    if (parsed.command === 'list') { print([{ id: TASK_ID, type: TASK_TYPE, ...readSchedule(getConfig()) }]); return; }
    if (parsed.command !== 'service' && parsed.taskId && parsed.taskId !== TASK_ID) throw new Error(`Unknown business task: ${parsed.taskId}`);
    if (parsed.command === 'status') { print({ taskId: TASK_ID, ...readSchedule(getConfig()) }); return; }
    const { withLongrunLock } = await importComponent(root, 'js-longrun/lock');
    if (['enable', 'resume', 'disable', 'pause'].includes(parsed.command)) {
        const value = { enable: 'enabled', resume: 'enabled', disable: 'disabled', pause: 'paused' }[parsed.command];
        const result = await withLongrunLock(root, () => {
            const state = new ScheduleState(getConfig());
            try { return state.control(value); } finally { state.close(); }
        });
        print({ taskId: TASK_ID, ...result, configEnabled: !!getConfig().schedule.enabled });
        return;
    }
    if (parsed.command === 'service') {
        if (parsed.taskId === 'install') {
            assertManagedBindingHome();
            const binding = inspectComponents(root);
            if (!binding.bound) throw new Error('Bind the project components through js-superagent-skill before service install');
            const required = { entrypoint: fs.realpathSync(entrypoint), 'entry-args': JSON.stringify(['--config', configPath, '--project', root]), node: binding.nodeExecutable };
            for (const [key, expected] of Object.entries(required)) {
                const supplied = parsed.flags.get(key);
                if (supplied && (key === 'entry-args' ? JSON.stringify(JSON.parse(supplied)) !== expected : fs.realpathSync(supplied) !== expected)) {
                    throw new Error(`Service --${key} must preserve the bound project wrapper and config`);
                }
                parsed.flags.set(key, expected);
            }
        }
        await cli.handleGenericCommand({ ...parsed, serviceOptions: { intervalSeconds: 1800 } });
        return;
    }
    if (!['tick', 'watch', 'collect'].includes(parsed.command)) throw new Error(`Unsupported business command: ${parsed.command}`);
    const [sdk, adapter, context, project] = await Promise.all([
        importComponent(root, 'js-superagent'), importComponent(root, 'js-longrun/superagent'), importComponent(root, 'js-longrun/context'),
        importComponent(root, 'js-longrun/project'),
    ]);
    if (parsed.command === 'watch') assertReconciliationCapabilities(project);
    const open = projectRoot => sdk.createProjectAgent({ projectRoot }).init();
    const openObserver = projectRoot => sdk.openProjectObserver({ projectRoot });
    const makeClient = options => reportingClient({ client: adapter.serviceClient({ ...options, open, openObserver }) });
    const makeObserver = options => reportingClient({ client: adapter.watchServiceClient({ ...options, open, openObserver }) });
    const client = makeClient({ projectRoot: root });
    const controller = new AbortController();
    const abort = () => controller.abort();
    if (parsed.command === 'tick') { process.once('SIGTERM', abort); process.once('SIGINT', abort); }
    try {
        const routes = createCollectionRoutes({ getConfig, runBatch, client, withLock: withLongrunLock,
            makeTaskFact: context.makeTaskFact, signal: controller.signal });
        if (parsed.command === 'collect') { print(await routes.collect({ root, client })); return; }
        await cli.handleGenericCommand({ ...parsed, taskId: undefined, explicitTask: false, routes,
            dependencies: { serviceClient: makeClient, watchServiceClient: makeObserver } });
    } finally {
        if (parsed.command === 'tick') { process.removeListener('SIGTERM', abort); process.removeListener('SIGINT', abort); }
    }
}
if (process.argv[1] && path.resolve(process.argv[1]) === entrypoint) {
    main().catch(error => { process.stderr.write(`${JSON.stringify({ code: error.code ?? 'LONGRUN_FAILED', message: error.message })}\n`); process.exitCode = 1; });
}
