#!/usr/bin/env node
/** Explicit deployment maintenance. Does not enqueue, collect, retry, or send a message. */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { importComponent } from '../.agents/skills/js-superagent-skill/scripts/components.mjs';
import { prepareManagedJobsMigration, applyManagedJobsMigration } from './managed-jobs-settings.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const usage = 'Usage: node adapters/migrate-managed-jobs.mjs [--apply --expected-revision N]\nDefault: read-only public observer preview. Apply only while affected services and executions are stopped, after a consistent backup. Requires the phased-budget SDK; never retries old work.';

export async function migrate({ sdk, projectRoot = root, apply = false, expectedRevision } = {}) {
    if (!sdk || typeof sdk.openProjectObserver !== 'function') throw new Error('The bound SDK must support public read-only job settings observation');
    if (apply && (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0)) throw new Error('--apply requires --expected-revision from the preview');
    const observer = sdk.openProjectObserver({ projectRoot });
    let prepared;
    try {
        if (typeof observer.readJobsSettings !== 'function') throw new Error('Upgrade the bound SDK to support readJobsSettings before migrating');
        prepared = prepareManagedJobsMigration(observer.readJobsSettings());
    } finally { observer.close(); }
    if (!apply) return { status: prepared.changed ? 'would-migrate' : 'unchanged', revision: prepared.revision, changes: prepared.changes };
    if (prepared.revision !== expectedRevision) throw new Error('Managed jobs revision conflict');
    if (!prepared.changed) return { status: 'unchanged', revision: prepared.revision, changes: [] };
    const agent = sdk.createProjectAgent({ projectRoot }).init();
    try { return applyManagedJobsMigration(agent, { expectedRevision }); }
    finally { try { await agent.stop(); } finally { agent.close(); } }
}

export function parseMigrationArgs(args) {
    const parsed = { apply: false };
    for (let i = 0; i < args.length; i++) {
        if (args[i] === '--apply' && !parsed.apply) parsed.apply = true;
        else if (args[i] === '--expected-revision' && parsed.expectedRevision === undefined && /^(0|[1-9]\d*)$/.test(args[i + 1] ?? '')) {
            parsed.expectedRevision = Number(args[++i]);
            if (!Number.isSafeInteger(parsed.expectedRevision)) throw new Error(usage);
        } else throw new Error(usage);
    }
    if (parsed.apply !== (parsed.expectedRevision !== undefined)) throw new Error(usage);
    return parsed;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    try {
        if (process.argv.slice(2).length === 1 && process.argv[2] === '--help') console.log(usage);
        else {
            const args = parseMigrationArgs(process.argv.slice(2));
            console.log(JSON.stringify(await migrate({ ...args, sdk: await importComponent(root, 'js-superagent') }), null, 2));
        }
    } catch (error) { console.error(error.message); process.exitCode = 1; }
}
