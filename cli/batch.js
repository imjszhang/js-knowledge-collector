#!/usr/bin/env node
/** Explicit finite batch invocation. Scheduled production calls use adapters/longrun.mjs. */
import { pathToFileURL } from 'node:url';
import { realpathSync } from 'node:fs';
import { format } from 'node:util';
import { resolveRuntimeConfig } from './lib/runtime-config.js';
import { runBatch } from './lib/batch-worker.js';
import { errorEnvelope } from '../mcp/tools.js';

export async function main(argv = process.argv.slice(2)) {
    const overrides = {}; let limit;
    for (let i = 0; i < argv.length; i++) {
        if (argv[i] === '--help') {
            process.stdout.write('Usage: node cli/batch.js --config FILE [--limit N]\nProcesses one frozen batch, then exits. New arrivals and retries wait for another batch.\n');
            return;
        }
        if (!['--config', '--limit'].includes(argv[i]) || !argv[i + 1] || argv[i + 1].startsWith('--')) throw new Error('Expected --config FILE or --limit N');
        const key = argv[i++];
        if (key === '--config') overrides.configPath = argv[i]; else limit = Number(argv[i]);
    }
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 10000)) throw new Error('limit must be 1..10000');
    console.log = console.info = (...args) => process.stderr.write(`${format(...args)}\n`);
    const config = resolveRuntimeConfig(overrides);
    const controller = new AbortController(); const stop = () => controller.abort();
    process.once('SIGINT', stop); process.once('SIGTERM', stop);
    try {
        const result = await runBatch({ config, signal: controller.signal, limit: limit ?? config.schedule.batchLimit });
        process.stdout.write(`${JSON.stringify({ ok: true, data: result })}\n`);
    } finally { process.removeListener('SIGINT', stop); process.removeListener('SIGTERM', stop); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
    main().catch(error => { process.stdout.write(`${JSON.stringify(errorEnvelope(error))}\n`); process.exitCode = 1; });
}
