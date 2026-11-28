#!/usr/bin/env node
/** Fixed trusted command profile: one workspace request in, one durable receipt out. */
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { resolveRuntimeConfig } from '../cli/lib/runtime-config.js';
import { createOperationExecutor } from '../mcp/tools.js';

export const REQUEST_FILE = 'knowledge.request.json';
export const RECEIPT_FILE = 'knowledge.receipt.json';
const failure = message => Object.assign(new Error(message), { code: 'INVALID_INPUT' });

export async function runIntake({ config, cwd = process.cwd(), execute } = {}) {
    const directory = fs.realpathSync(cwd);
    const requestPath = path.join(directory, REQUEST_FILE);
    const stat = fs.lstatSync(requestPath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 256 * 1024) throw failure('Request must be a regular JSON file no larger than 256 KiB');
    const fd = fs.openSync(requestPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    let request;
    try { request = JSON.parse(fs.readFileSync(fd, 'utf8')); }
    finally { fs.closeSync(fd); }
    if (!request || typeof request !== 'object' || Array.isArray(request)
        || Object.keys(request).some(key => !['items', 'requestId', 'source', 'maxAttempts'].includes(key))
        || typeof request.requestId !== 'string' || !request.requestId.trim() || request.requestId.length > 128
        || !Array.isArray(request.items) || !request.items.length || request.items.length > 100) throw failure('Supply requestId and 1–100 URL items');
    for (const item of request.items) {
        if (!item || typeof item !== 'object' || item.path !== undefined || typeof item.url !== 'string') throw failure('Feishu intake accepts URL items only');
        let url;
        try { url = new URL(item.url); } catch { throw failure('Invalid URL'); }
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw failure('Use HTTP(S) URLs without embedded credentials');
    }
    // The ticket workspace is stable across native retries. Two workspaces cannot
    // overwrite each other's receipt by choosing the same model-supplied request ID.
    const requestId = `sa:${createHash('sha256').update(directory).digest('hex').slice(0,24)}:${request.requestId}`;
    const items = request.items.map(item => item.flomo === undefined && config?.flomo?.defaultEnabled === true
        ? { ...item, flomo: true } : item);
    const envelope = await (execute ?? createOperationExecutor(config))('enqueue_many', { ...request, items, requestId });
    const destination = path.join(directory, RECEIPT_FILE);
    const temp = path.join(directory, `.${RECEIPT_FILE}.${randomUUID()}.tmp`);
    fs.writeFileSync(temp, `${JSON.stringify(envelope)}\n`, { flag: 'wx', mode: 0o600 });
    try { fs.renameSync(temp, destination); }
    finally { if (fs.existsSync(temp)) fs.unlinkSync(temp); }
    return envelope;
}

export async function main(argv = process.argv.slice(2)) {
    if (argv.length !== 2 || argv[0] !== '--config' || !path.isAbsolute(argv[1])) throw failure('Usage: node intake.mjs --config /absolute/config.json');
    // The managed command profile selects configuration, never Worker-provided env.
    const result = await runIntake({ config: resolveRuntimeConfig({ configPath: argv[1] }, {}) });
    process.stdout.write(`${JSON.stringify(result)}\n`);
    if (!result.ok) process.exitCode = 1;
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    main().catch(error => { process.stderr.write(`${JSON.stringify({ code: error.code ?? 'INTAKE_FAILED', message: error.message })}\n`); process.exitCode = 1; });
}
