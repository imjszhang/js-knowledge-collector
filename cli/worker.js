#!/usr/bin/env node
import { pathToFileURL } from 'node:url';
import { realpathSync } from 'node:fs';
import { format } from 'node:util';
import { runWorker } from './lib/job-worker.js';

export async function main(argv = process.argv.slice(2)) {
    console.log = console.info = (...args) => process.stderr.write(`${format(...args)}\n`);
    const overrides = {};
    let once = false;
    for (let i = 0; i < argv.length; i++) {
        const option = argv[i];
        if (option === '--once') { once = true; continue; }
        if (option === '--help' || option === '-h') {
            process.stdout.write('Usage: knowledge-worker [--once] [--config FILE] [--data-dir DIR] [--jobs-db FILE]\nSIGINT/SIGTERM drains the current job before stopping. --once claims at most one ready job.\n');
            return;
        }
        const names = { '--config': 'configPath', '--data-dir': 'dataDir', '--jobs-db': 'jobsDbPath' };
        if (!names[option] || !argv[i + 1] || argv[i + 1].startsWith('--')) throw new Error(`Unknown or incomplete option: ${option}`);
        overrides[names[option]] = argv[++i];
    }
    const { resolveRuntimeConfig } = await import('./lib/runtime-config.js');
    const config = await resolveRuntimeConfig(overrides);
    const controller = new AbortController();
    const stop = () => controller.abort();
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    try {
        const result = await runWorker({ config, once, signal: controller.signal });
        process.stdout.write(`${JSON.stringify(result)}\n`);
    } finally {
        process.removeListener('SIGINT', stop);
        process.removeListener('SIGTERM', stop);
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
    main().catch((error) => {
        process.stderr.write(`${JSON.stringify({ error: { code: error.code || 'WORKER_FAILED', message: error.message } })}\n`);
        process.exitCode = 1;
    });
}
