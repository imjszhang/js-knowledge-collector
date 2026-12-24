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
    for (const key of ['remote', 'llm', 'vision', 'browser', 'flomo', 'worker', 'schedule', 'videoArchive']) {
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
    const worker = { mode: 'continuous', pollMs: 1000, leaseMs: 30000, maxAttempts: 3, retryBaseMs: 2000, ...file.worker, ...clean(overrides.worker) };
    if (!['continuous', 'scheduled'].includes(worker.mode)) throw configError('worker.mode must be continuous or scheduled');
    for (const [key, value] of Object.entries(worker)) {
        if (key === 'mode') continue;
        if (!Number.isInteger(value) || value < 1) throw configError(`worker.${key} must be a positive integer`);
    }
    if (worker.maxAttempts > 10) throw configError('worker.maxAttempts must be at most 10');
    const schedule = { enabled: false, notify: false, intervalMinutes: 30, timeZone: 'Asia/Shanghai', batchLimit: 100, ...file.schedule, ...clean(overrides.schedule) };
    if (typeof schedule.enabled !== 'boolean') throw configError('schedule.enabled must be boolean');
    if (typeof schedule.notify !== 'boolean') throw configError('schedule.notify must be boolean');
    if (!Number.isInteger(schedule.intervalMinutes) || schedule.intervalMinutes < 1 || schedule.intervalMinutes > 10080) throw configError('schedule.intervalMinutes must be between 1 and 10080');
    if (!Number.isInteger(schedule.batchLimit) || schedule.batchLimit < 1 || schedule.batchLimit > 10000) throw configError('schedule.batchLimit must be between 1 and 10000');
    if (typeof schedule.timeZone !== 'string' || !schedule.timeZone) throw configError('schedule.timeZone must be an IANA timezone');
    try { new Intl.DateTimeFormat('en', { timeZone: schedule.timeZone }).format(); }
    catch { throw configError('schedule.timeZone must be an IANA timezone'); }
    if (schedule.enabled && worker.mode !== 'scheduled') throw configError('schedule.enabled requires worker.mode=scheduled');
    const flomo = { defaultEnabled: false, ...file.flomo, ...clean({ apiUrl: env.FLOMO_API_URL ?? env.FLOMO_WEBHOOK_URL }), ...clean(overrides.flomo) };
    if (typeof flomo.defaultEnabled !== 'boolean') throw configError('flomo.defaultEnabled must be boolean');
    const videoArchive = { enabled: false, timeoutMs: 15000, language: 'auto', ...file.videoArchive, ...clean(overrides.videoArchive) };
    if (typeof videoArchive.enabled !== 'boolean') throw configError('videoArchive.enabled must be boolean');
    if (!Number.isInteger(videoArchive.timeoutMs) || videoArchive.timeoutMs < 100 || videoArchive.timeoutMs > 120000) throw configError('videoArchive.timeoutMs must be between 100 and 120000');
    for (const key of ['repoPath', 'dataDir', 'nodePath', 'configPath']) {
        if (videoArchive[key] !== undefined) videoArchive[key] = absolute(videoArchive[key], overrides.videoArchive?.[key] !== undefined ? process.cwd() : base);
    }
    if (typeof videoArchive.language !== 'string' || !/^(?:auto|[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*)$/.test(videoArchive.language)) throw configError('videoArchive.language must be auto or a language code');
    if (videoArchive.enabled && !videoArchive.repoPath) throw configError('videoArchive.enabled requires videoArchive.repoPath');
    const llm = {
        ...file.llm,
        ...clean({
            provider: env.LLM_PROVIDER,
            executable: env.LLM_CODEX_EXECUTABLE,
            codexHome: env.LLM_CODEX_HOME,
            baseURL: env.LLM_API_BASE_URL,
            apiKey: env.LLM_API_KEY,
            model: env.LLM_API_MODEL,
            reasoningEffort: env.LLM_REASONING_EFFORT,
            proxy: env.LLM_HTTP_PROXY ?? env.LLM_PROXY,
        }),
        ...clean(overrides.llm),
    };
    const visionDefaultModel = llm.provider === 'codex' ? (llm.model || 'gpt-6.2-sol') : 'deepseek-flash';
    const vision = { ...llm, model: visionDefaultModel, reasoningEffort: 'low', ...file.vision, ...clean(overrides.vision) };
    for (const [name, options] of [['llm', llm], ['vision', vision]]) {
        if (options.provider !== undefined && !['openai', 'codex'].includes(options.provider)) {
            throw configError(`${name}.provider must be openai or codex`);
        }
        if (options.executable !== undefined) {
            if (typeof options.executable !== 'string' || !options.executable.trim()) {
                throw configError(`${name}.executable must be a nonempty string`);
            }
            if (options.executable.startsWith('~/')) {
                options.executable = path.join(os.homedir(), options.executable.slice(2));
            }
        }
        if (options.codexHome !== undefined) {
            options.codexHome = absolute(options.codexHome, base);
        }
        if (options.reasoningEffort !== undefined && !['none', 'low', 'medium', 'high', 'xhigh', 'max'].includes(options.reasoningEffort)) throw configError(`${name}.reasoningEffort is invalid`);
    }
    return {
        configPath, dataDir,
        dbPath: resolvePath('dbPath', 'DB_PATH', path.join(dataDir, 'data.db')),
        workDir: resolvePath('workDir', 'KNOWLEDGE_WORK_DIR', path.join(dataDir, 'work')),
        exportDir: resolvePath('exportDir', 'KNOWLEDGE_EXPORT_DIR', path.join(dataDir, 'exports')),
        jobsDbPath: resolvePath('jobsDbPath', 'KNOWLEDGE_JOBS_DB_PATH', path.join(dataDir, 'jobs.db')),
        remote, worker, schedule, videoArchive,
        llm, vision,
        flomo,
        browser: { ...file.browser, ...clean({ serverUrl: env.JS_EYES_WS_URL, modulePath: env.JS_EYES_MODULE_PATH }), ...clean(overrides.browser) },
    };
}
