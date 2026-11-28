#!/usr/bin/env node
/** Offline legacy migration. Preview by default; never starts collection. */
import path from 'node:path';
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { resolveRuntimeConfig } from './lib/runtime-config.js';
import { importLegacyQueue } from './lib/legacy-import.js';
import { createRedactor } from './lib/redact.js';
import { errorEnvelope } from '../mcp/tools.js';

export async function main(argv = process.argv.slice(2)) {
    const options = { apply: false }; let configPath;
    const names = { '--queue-dir': 'queueDir', '--expected-digest': 'expectedDigest', '--snapshot-dir': 'snapshotDir' };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--help') { process.stdout.write('Usage: node cli/migrate-queue.js --queue-dir DIR --config FILE [--default-flomo true|false] [--apply --expected-digest DIGEST]\nPreview is read-only. Stop old queue writers before apply. Original files are retained.\n'); return; }
        if (arg === '--apply') { options.apply = true; continue; }
        if (![...Object.keys(names), '--config', '--default-flomo'].includes(arg) || !argv[i + 1] || argv[i + 1].startsWith('--')) throw new Error(`Invalid argument: ${arg}`);
        const value = argv[++i];
        if (arg === '--config') configPath = path.resolve(value);
        else if (arg === '--default-flomo') {
            if (!['true', 'false'].includes(value)) throw new Error('default-flomo must be true or false');
            options.defaultFlomo = value === 'true';
        } else options[names[arg]] = ['queueDir', 'snapshotDir'].includes(names[arg]) ? path.resolve(value) : value;
    }
    if (!options.queueDir) throw new Error('--queue-dir is required');
    if (options.apply && !options.expectedDigest) throw new Error('--apply requires --expected-digest from the inspected preview');
    const config = resolveRuntimeConfig(configPath ? { configPath } : {});
    const result = await importLegacyQueue({ ...options, config });
    process.stdout.write(`${JSON.stringify({ ok: true, data: createRedactor(config)(result) })}\n`);
}
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
    main().catch(error => { process.stdout.write(`${JSON.stringify(errorEnvelope(error))}\n`); process.exitCode = 1; });
}
