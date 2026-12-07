/**
 * Host-independent collection pipeline: scrape/parse → summarize → store → Flomo.
 * Legacy environment defaults remain available; callers can inject every runtime
 * path and service configuration without changing process.env.
 */
import path from 'node:path';
import { createHash } from 'node:crypto';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { canonicalizeDouyinVideoUrl, isDouyinShortUrl, isVideoInput, isXhsShortUrl, prepareVideo, resolveDouyinShortUrl, resolveXhsShortUrl } from './video-archive.js';
import { analyzeArchivedVideo } from './video-vision.js';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { scrape, detectRuleName, resolveScrapePaths, downloadMediaForData, needsMediaDownload } from './scraper.js';
import { summarize } from './summarizer.js';
import { sendFileToFlomo } from './flomo.js';
import { openDatabase } from './db-config.js';
import { isLocalPath, resolveFilePath, detectFileType, getCachePath } from './file-path.js';
import { parseFile } from './parsers/index.js';
import { redact, redactError } from './redact.js';

const log = (msg) => process.stderr.write(msg + '\n');
const warning = (code, message) => ({ code, message });

function storeError(cause, fallback) {
    if (cause.code && typeof cause.retryable === 'boolean') return cause;
    const message = cause.message || String(cause);
    let code = fallback;
    let retryable = false;
    if (/鉴权|HTTP\s*(401|403)|\(401\)|unauthorized|forbidden/i.test(message)) code = 'AUTH_FAILED';
    else if (/SQLITE_READONLY|EACCES|EPERM|permission denied/i.test(message)) code = 'STORE_PERMISSION_DENIED';
    else if (/HTTP\s*(400|422)|错误\s*\((400|422)\)|SQLITE_CONSTRAINT|invalid|schema|NOT NULL|no such (table|column)/i.test(message)) code = 'STORE_INVALID_REQUEST';
    else if (/ECONN|ETIMEDOUT|超时|timeout|fetch failed|连接失败|SQLITE_BUSY|SQLITE_LOCKED|错误\s*\((429|5\d\d)\)/i.test(message)) retryable = true;
    return Object.assign(new Error(message, { cause }), { code, retryable });
}

function scrapeError(cause) {
    if (cause.code && typeof cause.retryable === 'boolean') return cause;
    const message = cause.message || String(cause);
    if (cause.name === 'PolicyBlockError' || cause.name === 'ServerPolicyError') {
        return Object.assign(new Error(message, { cause }), { code: 'SCRAPE_BLOCKED', retryable: false });
    }
    if (/ETIMEDOUT|超时|timeout/i.test(message)) {
        return Object.assign(new Error(message, { cause }), { code: 'SCRAPE_TIMEOUT', retryable: true });
    }
    return Object.assign(new Error(message, { cause }), { code: 'SCRAPE_FAILED', retryable: true });
}

function shouldUseBrowser(url) {
    return !['github', 'bilibili', 'youtube'].includes(detectRuleName(url));
}

function assembleData(scrapeResult, summaryResult, url, scrapeOutputPath) {
    const data = scrapeResult.data;
    let coverUrl = data.cover_url || data.image_urls?.[0] || '';
    const localPhoto = data.media_files?.find((f) => f.ok && f.type === 'photo' && f.localPath);
    if (localPhoto) coverUrl = path.join(path.dirname(scrapeOutputPath), localPhoto.localPath);
    return {
        title: data.title || '',
        summary: summaryResult?.summary || '',
        digest: summaryResult?.digest || '',
        content: data.content || data.description || '',
        cover_url: coverUrl,
        source_url: data.source_url || url,
        recommend: summaryResult?.recommendation || '',
    };
}

async function finishCollection(url, scrapeResult, scrapeOutputPath, cacheHit, options) {
    if (String(scrapeResult?.error) !== '0' || !scrapeResult.data) {
        throw Object.assign(new Error(scrapeResult?.detail || scrapeResult?.data?.message || '抓取或文件解析失败'), {
            code: 'SCRAPE_FAILED', retryable: true,
        });
    }
    const warnings = [];
    const sourceUrl = scrapeResult.data.source_url || url;
    let db;
    try {
        db = await openDatabase({ dbPath: options.dbPath, remote: options.remote });
    } catch (cause) {
        throw redactError(storeError(cause, 'STORE_UNAVAILABLE'), options);
    }

    let summaryResult = null;
    let summaryStatus = options.noSummary ? 'skipped' : 'failed';
    let summaryError = null;
    let existed = false;
    let updated = false;
    let assembled;
    let persisted;
    try {
        const found = await db.findBySourceUrl(sourceUrl);
        const existing = found ? await db.getRecord(found.id) : null;
        if (!options.noSummary) {
            if (existing?.summary && cacheHit && !options.force && !options.forceSummary) {
                summaryResult = {
                    summary: existing.summary, digest: existing.digest || '',
                    recommendation: existing.recommend || '', summaryDir: null,
                };
                summaryStatus = 'complete';
            } else {
                log('AI 总结 ...');
                try {
                    summaryResult = await summarize(scrapeOutputPath, { workDir: options.workDir, llm: options.llm });
                    summaryStatus = 'complete';
                } catch (err) {
                    err = redactError(err, options);
                    summaryError = err.message;
                    warnings.push(warning(err.code || 'SUMMARY_FAILED', err.message));
                    log(`AI 总结失败: ${err.message}，继续保存正文`);
                }
            }
        }

        assembled = assembleData(scrapeResult, summaryResult, url, scrapeOutputPath);
        try {
            persisted = await db.addRecord(assembled);
            existed = !!persisted.existed;
            if (existed && (options.force || options.forceSummary || !cacheHit || (summaryResult && !existing?.summary))) {
                const patch = { ...assembled };
                // A failed or skipped summary must not erase an already saved one.
                if (!summaryResult) {
                    delete patch.summary;
                    delete patch.digest;
                    delete patch.recommend;
                    if (existing?.summary && !cacheHit) warnings.push(warning('SUMMARY_PRESERVED', '正文已更新；原摘要已保留，可能需要重新总结。'));
                }
                await db.updateRecord(persisted.record_id, patch);
                updated = true;
            }
            if (existed && !summaryResult && existing?.summary) assembled.summary = existing.summary;
        } catch (cause) {
            throw storeError(cause, 'STORE_WRITE_FAILED');
        }
    } catch (cause) {
        throw redactError(storeError(cause, 'STORE_UNAVAILABLE'), options);
    } finally {
        await db.close();
    }

    let sentToFlomo = false;
    let flomoError = null;
    // Duplicate collection (including a retry after a crash) never sends twice.
    if (options.flomo && existed) {
        warnings.push(warning('FLOMO_DUPLICATE_SKIPPED', '文章已存在，未重复推送到 Flomo。'));
    } else if (options.flomo && summaryResult?.summaryDir) {
        try {
            await sendFileToFlomo(path.join(summaryResult.summaryDir, 'digest.txt'), {
                prepend: '#概要\n\n', apiUrl: options.flomoApiUrl,
            });
            sentToFlomo = true;
        } catch (err) {
            err = redactError(err, options);
            flomoError = err.message;
            warnings.push(warning('FLOMO_FAILED', err.message));
        }
    } else if (options.flomo) {
        warnings.push(warning('FLOMO_SKIPPED', '没有生成摘要，未推送到 Flomo。'));
    }

    log(`${existed ? (updated ? '已更新' : '已存在') : '已保存'}: ${persisted.record_id}`);
    return {
        status: 'success', url, title: assembled.title, record_id: persisted.record_id,
        scrapeOutputPath, summaryDir: summaryResult?.summaryDir || null,
        hasSummary: !!assembled.summary, summaryStatus, summaryError,
        ...(scrapeResult.data.video_archive ? { videoArchive: scrapeResult.data.video_archive } : {}),
        cacheHit, existed, updated, warnings: redact(warnings, options), sentToFlomo, flomoError,
    };
}

/** Import trusted transcripts or explicitly sourced visual evidence into the article pipeline. */
async function collectArchivedVideo(input, options) {
    const video = await prepareVideo(input, options.videoArchive, { videoTask: options.videoTask });
    // Platform metadata retains the author's original language. Browser extraction
    // may be auto-translated, so only use it when the archive has no source text.
    let post = video.originalPost?.text ? video.originalPost
        : video.description ? { text: video.description, sourceUrl: video.sourceUrl || input, source: 'platform-description' }
            : options.originalPost;
    if (!post && /^https?:/i.test(input)) {
        try {
            const cached = JSON.parse(await fs.readFile(resolveScrapePaths(input, options.workDir).outputPath, 'utf8'));
            if (cached.data?.source_url === input) post = { text: cached.data.content || cached.data.description || '', sourceUrl: input, source: 'web-post' };
        } catch { /* No initial web extraction for explicit video input. */ }
    }
    if (post?.text) video.originalPost = post;
    let visual;
    if (video.archiveStatus === 'archived' && video.transcriptStatus === 'unavailable') {
        try {
            visual = await analyzeArchivedVideo(video, { vision: options.vision, workDir: options.workDir, force: options.force });
        } catch (error) {
            // Keep archive facts visible even when visual analysis cannot complete.
            error.code ||= 'VIDEO_VISION_FAILED';
            if (typeof error.retryable !== 'boolean') error.retryable = false;
            error.videoTask = { taskId: video.taskId, videoId: video.videoId, status: 'archived', archiveStatus: 'archived', transcriptStatus: 'unavailable', visualStatus: 'failed', ...(video.transcriptError ? { transcriptError: video.transcriptError } : {}) };
            throw error;
        }
    }
    const archivedSource = video.sourceUrl || input;
    const sourceUrl = isLocalPath(archivedSource) ? pathToFileURL(resolveFilePath(archivedSource)).href : archivedSource;
    const key = createHash('sha256').update(`${video.videoId}\n${sourceUrl}`).digest('hex');
    const root = options.workDir || fileURLToPath(new URL('../../work_dir/', import.meta.url));
    const outputPath = path.join(root, 'scrape', 'video-archive', key, 'data.json');
    const reference = {
        taskId: video.taskId, videoId: video.videoId, platform: video.platform,
        sourceUrl, transcriptSource: video.transcriptSource, lang: video.lang,
        archiveStatus: video.archiveStatus || 'succeeded',
        transcriptStatus: video.transcriptStatus || 'available',
        ...(video.transcriptError ? { transcriptError: video.transcriptError } : {}),
        ...(visual ? { visualStatus: 'complete', contentSources: visual.contentSources } : {}),
        ...(video.assetDir ? { assetDir: video.assetDir } : {}),
    };
    // Existing stores have a fixed article schema. Preserve durable provenance in
    // the article body as well as structured scrape JSON and queue result.
    const provenance = [
        '\n\n---', `视频归档 ID: ${video.videoId}`, `原始来源: ${sourceUrl}`,
        `文本来源: ${visual ? '原帖文字 / 画面 OCR / 模型视觉总结（非语音转写）' : video.transcriptSource || 'transcript'}${video.lang ? ` (${video.lang})` : ''}`,
        ...(visual ? ['视频状态: 视频已归档、无可信转写'] : []),
        ...(video.assetDir ? [`归档资产: ${pathToFileURL(video.assetDir).href}`] : []),
    ].join('\n');
    const postText = video.originalPost?.text || video.description || '';
    const content = visual?.text || `${postText ? `## 原帖文字（来源：原始平台，作者陈述）\n${postText}\n\n` : ''}## 字幕／语音转写\n${video.text.trim()}`;
    const scrapeResult = { error: 0, data: {
        title: video.title || video.videoId, source_url: sourceUrl,
        description: postText, content: content + provenance,
        original_post: video.originalPost || { text: postText, sourceUrl, source: 'platform-description' },
        content_sources: visual?.contentSources || [{ type: 'original-post', sourceUrl }, { type: 'transcript', source: video.transcriptSource }],
        ...(visual ? { visual_analysis: visual.visualAnalysis } : { subtitles: { [video.lang || 'und']: video.text.trim() } }),
        video_archive: reference, transcript_segments: video.segments || [],
    } };
    try {
        let cacheHit = false;
        try {
            const previous = JSON.parse(await fs.readFile(outputPath, 'utf8'));
            cacheHit = !options.force && previous.data?.content === scrapeResult.data.content && previous.data?.title === scrapeResult.data.title;
        } catch { /* First collection, or invalid old cache. */ }
        await fs.mkdir(path.dirname(outputPath), { recursive: true });
        const temp = `${outputPath}.${process.pid}.${Date.now()}.tmp`;
        await fs.writeFile(temp, JSON.stringify(scrapeResult, null, 2));
        await fs.rename(temp, outputPath);
        return await finishCollection(sourceUrl, scrapeResult, outputPath, cacheHit, options);
    } catch (error) {
        if (visual) {
            error.code ||= 'VIDEO_COLLECTION_FAILED';
            if (typeof error.retryable !== 'boolean') error.retryable = false;
            error.videoTask = { taskId: video.taskId, videoId: video.videoId, status: 'archived', archiveStatus: 'archived', transcriptStatus: 'unavailable', visualStatus: 'complete', ...(video.transcriptError ? { transcriptError: video.transcriptError } : {}) };
        }
        throw error;
    }
}

/** Collect one HTTP(S) URL. workDir is the cache root, browser.useBrowser overrides legacy auto-detection. */
export async function collectUrl(url, options = {}) {
    let targetUrl = url;
    if (!options.videoTask?.taskId) {
        if (isXhsShortUrl(targetUrl)) {
            try {
                targetUrl = await resolveXhsShortUrl(targetUrl, { fetchImpl: options.fetch });
            } catch (cause) {
                if (options.video === true) throw redactError(scrapeError(cause), options);
                log(`小红书短链展开失败，继续使用原链接: ${cause.message || cause}`);
            }
        }
        if (isDouyinShortUrl(targetUrl)) {
            try {
                targetUrl = await resolveDouyinShortUrl(targetUrl, { fetchImpl: options.fetch });
            } catch (cause) {
                if (options.videoArchive?.enabled || options.video === true) throw redactError(scrapeError(cause), options);
                log(`抖音短链展开失败，继续使用原链接: ${cause.message || cause}`);
            }
        }
        targetUrl = canonicalizeDouyinVideoUrl(targetUrl);
    }
    if ((options.videoArchive?.enabled || options.video || options.videoTask) && isVideoInput(targetUrl, options)) return collectArchivedVideo(targetUrl, options);
    const parsed = new URL(targetUrl);
    if (!['http:', 'https:'].includes(parsed.protocol)) {
        throw Object.assign(new Error('网页收集仅支持 HTTP(S) URL'), { code: 'INVALID_INPUT', retryable: false });
    }
    const paths = resolveScrapePaths(targetUrl, options.workDir);
    let scrapeOutputPath = paths.outputPath;
    let cacheHit = !options.force && existsSync(scrapeOutputPath);
    let scrapeResult;
    if (cacheHit) {
        try {
            scrapeResult = JSON.parse(await fs.readFile(scrapeOutputPath, 'utf-8'));
            if (String(scrapeResult?.error) !== '0' || !scrapeResult.data) cacheHit = false;
        } catch { cacheHit = false; }
    }
    if (!cacheHit) {
        const useBrowser = options.useBrowser ?? options.browser?.useBrowser ?? shouldUseBrowser(targetUrl);
        try {
            const scraped = await scrape(targetUrl, {
                useBrowser,
                useBrowserCookies: options.useBrowserCookies ?? options.browser?.useBrowserCookies ?? useBrowser,
                browserServer: options.browserServer ?? options.browser?.serverUrl,
                browser: options.browser,
                downloadMedia: options.downloadMedia,
                workDir: options.workDir,
            });
            scrapeOutputPath = scraped.outputPath;
            scrapeResult = scraped.result;
        } catch (cause) {
            throw redactError(scrapeError(cause), options);
        }
    } else if (options.downloadMedia && needsMediaDownload(paths.postDir, scrapeResult.data)) {
        await downloadMediaForData(paths.postDir, scrapeResult.data);
        await fs.writeFile(scrapeOutputPath, JSON.stringify(scrapeResult, null, 2), 'utf-8');
    }
    // X status URLs and Xiaohongshu notes can be non-video. Route only after video evidence is observed.
    if (options.videoArchive?.enabled && isVideoInput(targetUrl, { ...options, data: scrapeResult?.data })) return collectArchivedVideo(targetUrl, { ...options, originalPost: { text: scrapeResult.data.content || scrapeResult.data.description || '', sourceUrl: targetUrl, source: 'web-post' } });
    return finishCollection(targetUrl, scrapeResult, scrapeOutputPath, cacheHit, options);
}

/** Collect one supported local file. Changed mtime selects a new parse cache. */
export async function collectFile(filePath, options = {}) {
    if ((options.videoArchive?.enabled || options.video || options.videoTask) && isVideoInput(filePath, options)) return collectArchivedVideo(filePath, options);
    const absPath = resolveFilePath(filePath);
    const fileType = detectFileType(absPath);
    const cachePath = getCachePath(absPath, options.workDir);
    let cacheHit = !options.force && existsSync(cachePath);
    let scrapeResult;
    if (cacheHit) {
        try {
            scrapeResult = JSON.parse(await fs.readFile(cachePath, 'utf-8'));
            if (String(scrapeResult?.error) !== '0' || !scrapeResult.data) cacheHit = false;
        } catch { cacheHit = false; }
    }
    if (!cacheHit) {
        scrapeResult = await parseFile(absPath, fileType, { workDir: options.workDir });
        await fs.mkdir(path.dirname(cachePath), { recursive: true });
        await fs.writeFile(cachePath, JSON.stringify(scrapeResult, null, 2), 'utf-8');
    }
    return finishCollection(`file://${absPath}`, scrapeResult, cachePath, cacheHit, options);
}

export async function collect(input, options = {}) {
    if (isLocalPath(input)) return collectFile(input, options);
    return collectUrl(input, options);
}
