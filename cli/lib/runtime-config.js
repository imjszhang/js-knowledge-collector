/** Host-independent configuration. No dotenv or OpenClaw discovery in Codex mode. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const clean = (object = {}) => Object.fromEntries(Object.entries(object).filter(([, v]) => v !== undefined));
const flag = (v) => v === undefined ? undefined : /^(1|true|yes)$/i.test(String(v));
function configError(message) {
    return Object.assign(new Error(message), { code: 'CONFIG_INVALID', retryable: false });
}
function absolute(value, base) {
    if (typeof value !== 'string' || !value.trim()) throw configError('Data paths must be nonempty strings');
    return path.resolve(base, value.startsWith('~/') ? path.join(os.homedir(), value.slice(2)) : value);
}
export function resolveRuntimeConfig(overrides = {}, env = process.env) {
    const defaultDir = path.join(os.homedir(), '.js-knowledge-collector');
    const configPath = absolute(overrides.configPath || env.KNOWLEDGE_CONFIG || path.join(defaultDir, 'config.json'), process.cwd());
    let file = {};
    if (fs.existsSync(configPath)) {
        try { file = JSON.parse(fs.readFileSync(configPath, 'utf8')); }
        catch { throw configError(`Cannot parse configuration: ${configPath}`); }
        if (!file || Array.isArray(file) || typeof file !== 'object') throw configError('Configuration must be an object');
    } else if (overrides.configPath || env.KNOWLEDGE_CONFIG) throw configError(`Configuration does not exist: ${configPath}`);
    for (const key of ['remote', 'llm', 'browser', 'flomo', 'worker']) {
        for (const value of [file[key], overrides[key]]) {
            if (value !== undefined && (!value || Array.isArray(value) || typeof value !== 'object')) throw configError(`${key} must be an object`);
        }
    }
    const base = path.dirname(configPath);
    const dataDir = absolute(overrides.dataDir ?? env.KNOWLEDGE_DATA_DIR ?? file.dataDir ?? defaultDir, overrides.dataDir !== undefined || env.KNOWLEDGE_DATA_DIR !== undefined ? process.cwd() : base);
    const resolvePath = (key, variable, fallback) => {
        if (overrides[key] !== undefined) return absolute(overrides[key], process.cwd());
        if (env[variable] !== undefined) return absolute(env[variable], process.cwd());
        return absolute(file[key] ?? fallback, base);
    };
    const remote = { enabled: false, ...file.remote, ...clean({
        enabled: flag(env.REMOTE_DB_ENABLED), baseUrl: env.REMOTE_DB_BASE_URL, token: env.REMOTE_DB_TOKEN,
        apiPrefix: env.REMOTE_DB_API_PREFIX, proxy: env.REMOTE_DB_HTTP_PROXY ?? env.REMOTE_DB_PROXY,
    }), ...clean(overrides.remote) };
    if (typeof remote.enabled !== 'boolean') throw configError('remote.enabled must be boolean');
    if (remote.baseUrl) {
        let url; try { url = new URL(remote.baseUrl); } catch { throw configError('remote.baseUrl must be an HTTP(S) URL'); }
        if (!['http:', 'https:'].includes(url.protocol)) throw configError('remote.baseUrl must be an HTTP(S) URL');
    }
    if (remote.enabled && !remote.baseUrl) throw configError('remote.enabled requires remote.baseUrl');
    const worker = { pollMs: 1000, leaseMs: 30000, maxAttempts: 3, retryBaseMs: 2000, ...file.worker, ...clean(overrides.worker) };
    for (const [key, value] of Object.entries(worker)) {
        if (!Number.isInteger(value) || value < 1) throw configError(`worker.${key} must be a positive integer`);
    }
    if (worker.maxAttempts > 10) throw configError('worker.maxAttempts must be at most 10');
    return {
        configPath, dataDir,
        dbPath: resolvePath('dbPath', 'DB_PATH', path.join(dataDir, 'data.db')),
        workDir: resolvePath('workDir', 'KNOWLEDGE_WORK_DIR', path.join(dataDir, 'work')),
        exportDir: resolvePath('exportDir', 'KNOWLEDGE_EXPORT_DIR', path.join(dataDir, 'exports')),
        jobsDbPath: resolvePath('jobsDbPath', 'KNOWLEDGE_JOBS_DB_PATH', path.join(dataDir, 'jobs.db')),
        remote, worker,
        llm: { ...file.llm, ...clean({ baseURL: env.LLM_API_BASE_URL, apiKey: env.LLM_API_KEY, model: env.LLM_API_MODEL, proxy: env.LLM_HTTP_PROXY ?? env.LLM_PROXY }), ...clean(overrides.llm) },
        flomo: { ...file.flomo, ...clean({ apiUrl: env.FLOMO_API_URL ?? env.FLOMO_WEBHOOK_URL }), ...clean(overrides.flomo) },
        browser: { ...file.browser, ...clean({ serverUrl: env.JS_EYES_WS_URL, modulePath: env.JS_EYES_MODULE_PATH }), ...clean(overrides.browser) },
    };
}
