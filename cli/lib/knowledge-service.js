import path from 'node:path';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { openDatabase } from './db-config.js';
import { resolveRuntimeConfig } from './runtime-config.js';
import { exportArticles } from './exporter.js';
import { createRedactor, redactError } from './redact.js';
import { isLlmConfigured } from './llm.js';

export class KnowledgeError extends Error {
    constructor(code, message, retryable = false, options) {
        super(message, options); this.code = code; this.retryable = retryable;
    }
}
export function normalizeKnowledgeError(error, fallback = 'INTERNAL_ERROR') {
    if (error instanceof KnowledgeError || (error.code && typeof error.retryable === 'boolean')) return error;
    const message = error.message || String(error);
    if (/ENOENT|不存在|not found/i.test(message)) return new KnowledgeError('NOT_FOUND', message);
    if (/鉴权|\b401\b|\b403\b/i.test(message)) return new KnowledgeError('AUTH_FAILED', message);
    if (/ECONN|超时|timeout|fetch failed|连接失败/i.test(message)) return new KnowledgeError(fallback, message, true);
    return new KnowledgeError(fallback, message);
}
function integer(value, fallback, max) {
    if (value === undefined) return fallback;
    if (!Number.isInteger(value) || value < 1 || value > max) throw new KnowledgeError('INVALID_INPUT', `Expected an integer between 1 and ${max}`);
    return value;
}
export function createKnowledgeService(config = resolveRuntimeConfig()) {
    const sanitize = createRedactor(config);
    const withDb = async (fn) => {
        let db;
        try { db = await openDatabase(config); return await fn(db); }
        catch (e) { throw normalizeKnowledgeError(redactError(e, config), 'STORE_UNAVAILABLE'); }
        finally { if (db) await db.close(); }
    };
    const list = async (query = {}) => {
        if (query.source && !['wechat','xiaohongshu','zhihu_answer','zhihu_zhuanlan','zhihu','jike','x_com','reddit','bilibili','youtube','wxchannels','douyin','github','other'].includes(query.source)) throw new KnowledgeError('INVALID_INPUT', 'Unknown platform filter');
        const result = await withDb(db => db.getArticles({ ...query, full: false, page: integer(query.page, 1, 1000000), perPage: integer(query.perPage, 20, 100) }));
        return { ...result, data: result.data.map(({ id, title, summary, source_url, created }) => ({ id, title, summary: (summary || '').slice(0, 1200), source_url, created })) };
    };
    const service = {
        async collect(input) {
            if (!input || (!!input.url === !!input.path)) throw new KnowledgeError('INVALID_INPUT', 'Provide exactly one url or absolute file path');
            if (input.url) {
                let url; try { url = new URL(input.url); } catch { throw new KnowledgeError('INVALID_INPUT', 'Invalid URL'); }
                if (!['http:', 'https:'].includes(url.protocol)) throw new KnowledgeError('INVALID_INPUT', 'Only http and https URLs are supported');
            } else if (!path.isAbsolute(input.path)) throw new KnowledgeError('INVALID_INPUT', 'File path must be absolute');
            try {
                const { collect } = await import('./collector.js');
                return await collect(input.url || input.path, {
                    ...input, dbPath: config.dbPath, remote: config.remote, workDir: config.workDir,
                    llm: config.llm, vision: config.vision, flomoApiUrl: config.flomo?.apiUrl, browser: config.browser, videoArchive: config.videoArchive,
                });
            } catch (e) { throw normalizeKnowledgeError(redactError(e, config), 'COLLECT_FAILED'); }
        },
        list,
        async search(query = {}) {
            if (!query.keyword?.trim() && !query.sourceUrl?.trim()) throw new KnowledgeError('INVALID_INPUT', 'keyword or sourceUrl is required');
            return list(query);
        },
        async get({ id, contentOffset = 0, contentLimit = 12000 }) {
            if (!id) throw new KnowledgeError('INVALID_INPUT', 'Article id is required');
            if (!Number.isInteger(contentOffset) || contentOffset < 0) throw new KnowledgeError('INVALID_INPUT', 'contentOffset must be nonnegative');
            if (!Number.isInteger(contentLimit) || contentLimit < 0 || contentLimit > 100000) throw new KnowledgeError('INVALID_INPUT', 'contentLimit must be between 0 and 100000');
            const article = await withDb(db => db.getRecord(id));
            if (!article) throw new KnowledgeError('NOT_FOUND', `Article not found: ${id}`);
            const content = article.content || '';
            const end = Math.min(content.length, contentOffset + contentLimit);
            return { ...article, content: content.slice(contentOffset, end), contentOffset, contentLimit, contentLength: content.length,
                contentTruncated: end < content.length, nextContentOffset: contentLimit > 0 && end < content.length ? end : null };
        },
        async stats() { return { ...await withDb(db => db.getStats()), mode: config.remote?.enabled ? 'remote' : 'local' }; },
        async delete({ id }) {
            if (!id) throw new KnowledgeError('INVALID_INPUT', 'Article id is required');
            return withDb(db => db.deleteRecord(id));
        },
        async export(options = {}) {
            if (!['md', 'json', 'prism'].includes(options.format || 'md')) throw new KnowledgeError('INVALID_INPUT', 'Unknown export format');
            if (options.ids && (!Array.isArray(options.ids) || !options.ids.length)) throw new KnowledgeError('INVALID_INPUT', 'ids must be a nonempty array');
            try { return await exportArticles({ ...options, format: options.format || 'md', dbPath: config.dbPath, remote: config.remote, outputDir: path.resolve(options.outputDir || config.exportDir) }); }
            catch (e) { throw normalizeKnowledgeError(redactError(e, config), 'EXPORT_FAILED'); }
        },
        async sendFlomo({ id }) {
            const article = await withDb(db => db.getRecord(id));
            if (!article) throw new KnowledgeError('NOT_FOUND', `Article not found: ${id}`);
            const body = article.digest || article.summary;
            if (!body) throw new KnowledgeError('SUMMARY_MISSING', 'Article has no summary to send');
            if (!config.flomo?.apiUrl) throw new KnowledgeError('CONFIG_INVALID', 'Flomo API URL is not configured');
            const { sendToFlomo } = await import('./flomo.js');
            const delivery = await sendToFlomo(`#概要\n\n${body}`, { apiUrl: config.flomo.apiUrl });
            return sanitize({ sentToFlomo: true, flomoReceipt: delivery.receipt });
        },
        async doctor() {
            let store;
            try { store = { available: true, ...await service.stats() }; }
            catch (e) { store = { available: false, code: e.code, message: e.message }; }
            let browserInstalled = false;
            try { createRequire(import.meta.url).resolve(config.browser?.modulePath || process.env.JS_EYES_MODULE_PATH || '@js-eyes/client-sdk'); browserInstalled = true; } catch {}
            let worker = { running: false };
            let queue = null;
            if (fs.existsSync(config.jobsDbPath)) {
                const { JobStore } = await import('./job-store.js'); const jobs = new JobStore(config.jobsDbPath);
                try { await jobs.connect(); worker = await jobs.workerStatus(); queue = await jobs.queueStatus(); } finally { await jobs.close(); }
            }
            return sanitize({ store, paths: { dataDir: config.dataDir, dbPath: config.dbPath, workDir: config.workDir, exportDir: config.exportDir, jobsDbPath: config.jobsDbPath },
                llm: { configured: isLlmConfigured(config.llm), provider: config.llm?.provider || 'openai', model: config.llm?.model || null },
                videoArchive: { enabled: !!config.videoArchive?.enabled, repoPath: config.videoArchive?.repoPath || null, workerHealth: 'not_checked' },
                browser: { installed: browserInstalled, connection: 'not_checked' }, flomo: { configured: !!config.flomo?.apiUrl }, worker,
                queue, processing: { mode: config.worker?.mode || 'continuous', schedule: config.schedule,
                    idleWorkerExpected: config.worker?.mode === 'scheduled', schedulerHealth: 'not_checked' } });
        },
    };
    return service;
}
