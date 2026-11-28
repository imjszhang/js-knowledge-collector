#!/usr/bin/env node
/** JSON CLI for skills and integrations. Existing human CLI stays unchanged. */
import path from 'node:path';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { format } from 'node:util';
import { resolveRuntimeConfig } from './lib/runtime-config.js';
import { createOperationExecutor, errorEnvelope, operationSchemas } from '../mcp/tools.js';

const HELP = `Usage: knowledge <command> [arguments] [--config FILE]

Commands: collect, search, list, get, stats, export, delete, doctor,
          enqueue, enqueue-many, job-status, queue-status, queue-list,
          queue-update, queue-cancel, queue-review, batch-status, batch-list

Supply a JSON object with --json '{...}', or use kebab-case flags:
  knowledge collect /absolute/article.md --no-summary
  knowledge collect https://example.com/article --no-summary --use-browser false
  knowledge search "topic" --page 1 --per-page 20
  knowledge get ARTICLE_ID --content-offset 0 --content-limit 20000
  knowledge export --ids ID1,ID2 --format md --output-dir /absolute/export
  knowledge enqueue --json '{"url":"https://example.com","noSummary":true}'
  knowledge enqueue https://example.com/video --video
  knowledge job-status JOB_ID

Global configuration: --config FILE, --data-dir DIR, --db-path FILE, --remote URL
Output: one JSON object {ok:true,data} or {ok:false,error}; failures exit 1.
--json is an input object, not an output-mode switch. Do not combine it with
operation flags or positional arguments. See mcp/README.md for the contract.
`;

const inputError = message => Object.assign(new Error(message), { code: 'INVALID_INPUT' });
const booleans = new Set(['noSummary', 'force', 'forceSummary', 'downloadMedia', 'useBrowser', 'flomo', 'priority', 'autoTags', 'video']);
const numbers = new Set(['page', 'perPage', 'contentOffset', 'contentLimit', 'maxAttempts', 'limit']);
const configKeys = { config: 'configPath', dataDir: 'dataDir', dbPath: 'dbPath', remote: 'remote' };

export function parseKnowledgeArgs(argv) {
    let operation;
    let jsonInput;
    const input = {};
    const config = {};
    const positionals = [];
    for (let index = 0; index < argv.length; index += 1) {
        const token = argv[index];
        if (token === '--help' || token === '-h') return { help: true };
        if (!token.startsWith('--')) {
            if (!operation) operation = token.replaceAll('-', '_');
            else positionals.push(token);
            continue;
        }
        const match = /^--([^=]+)(?:=(.*))?$/.exec(token);
        const key = match[1].replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
        let value = match[2];
        if (booleans.has(key)) {
            if (value === undefined && ['true', 'false'].includes(argv[index + 1])) value = argv[++index];
            if (value !== undefined && !['true', 'false'].includes(value)) throw inputError(`--${match[1]} expects true or false`);
            input[key] = value === undefined || value === 'true';
            continue;
        }
        if (value === undefined) {
            if (argv[index + 1] === undefined || argv[index + 1].startsWith('--')) throw inputError(`--${match[1]} requires a value`);
            value = argv[++index];
        }
        if (key === 'json') {
            if (jsonInput !== undefined) throw inputError('Supply --json only once');
            try { jsonInput = JSON.parse(value); } catch { throw inputError('--json must be valid JSON'); }
            if (!jsonInput || Array.isArray(jsonInput) || typeof jsonInput !== 'object') throw inputError('--json must be an object');
        } else if (configKeys[key]) {
            config[configKeys[key]] = key === 'remote' ? { enabled: true, baseUrl: value } : value;
        } else if (numbers.has(key)) {
            input[key] = Number(value);
        } else if (key === 'ids') {
            input.ids = value.split(',').map(item => item.trim());
        } else {
            input[key] = value;
        }
    }
    if (!operation || !Object.hasOwn(operationSchemas, operation)) throw inputError(`Unknown or missing command: ${operation || '(none)'}. Run knowledge --help.`);
    if (jsonInput !== undefined && (Object.keys(input).length || positionals.length)) throw inputError('Do not combine --json with operation flags or positional arguments');
    if (positionals.length) {
        if (positionals.length > 1) throw inputError('Only one positional argument is supported; quote a multi-word search');
        let key;
        if (operation === 'collect' || operation === 'enqueue') key = /^https?:\/\//i.test(positionals[0]) ? 'url' : 'path';
        else if (operation === 'search') key = 'keyword';
        else if (['get', 'delete', 'job_status', 'batch_status', 'queue_cancel', 'queue_review'].includes(operation)) key = 'id';
        else throw inputError(`${operation} does not accept a positional argument`);
        if (key in input) throw inputError(`${key} was supplied twice`);
        input[key] = positionals[0];
    }
    return { operation, input: jsonInput ?? input, config };
}

export async function main(argv = process.argv.slice(2)) {
    console.log = (...args) => process.stderr.write(`${format(...args)}\n`);
    console.info = console.log;
    let result;
    try {
        const parsed = parseKnowledgeArgs(argv);
        if (parsed.help) {
            process.stdout.write(HELP);
            return;
        }
        parsed.input = operationSchemas[parsed.operation].parse(parsed.input);
        if (parsed.input.path) parsed.input.path = path.resolve(parsed.input.path);
        if (parsed.input.items) parsed.input.items = parsed.input.items.map(item => item.path ? { ...item, path: path.resolve(item.path) } : item);
        const execute = createOperationExecutor(resolveRuntimeConfig(parsed.config));
        result = await execute(parsed.operation, parsed.input);
    } catch (error) {
        result = errorEnvelope(error);
    }
    process.stdout.write(`${JSON.stringify(result)}\n`);
    if (!result.ok) process.exitCode = 1;
}

let invokedDirectly = false;
try { invokedDirectly = !!process.argv[1] && realpathSync(path.resolve(process.argv[1])) === fileURLToPath(import.meta.url); } catch { /* Imported by an stdin/eval entrypoint. */ }
if (invokedDirectly) {
    await main();
}
