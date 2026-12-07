/** Bounded JSON CLI bridge. Media work belongs to archive's persistent worker. */
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const execute = promisify(execFile);
const VIDEO_EXT = /\.(?:mp4|webm|mkv|mov|m4v|avi|m3u8|mpd)$/i;
const LOCAL_EXT = /\.(?:mp4|webm|mkv|mov)$/i;
function failure(code, message, retryable = false) { return Object.assign(new Error(message), { code, retryable }); }
function hostMatches(host, domain) { return host === domain || host.endsWith(`.${domain}`); }

const XHS_NOTE_PATH = /^\/(?:explore|discovery\/item)\/[^/]+/;
const SHORT_URL_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

async function fetchSingleRedirect(input, { fetchImpl = globalThis.fetch, timeoutMs = 10000 } = {}) {
    if (typeof fetchImpl !== 'function') return null;
    const res = await fetchImpl(input, {
        method: 'GET',
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
        headers: { 'user-agent': SHORT_URL_UA },
    });
    await res.body?.cancel?.().catch(() => {});
    const location = res.headers?.get?.('location');
    if (!location) return null;
    let resolved;
    try { resolved = new URL(location, input); } catch { return null; }
    if (!['http:', 'https:'].includes(resolved.protocol)) return null;
    return resolved;
}

function extractDouyinVideoId(input) {
    if (typeof input !== 'string') return null;
    let url; try { url = new URL(input); } catch { return null; }
    if (!['http:', 'https:'].includes(url.protocol)) return null;
    const host = url.hostname.toLowerCase();
    if (hostMatches(host, 'douyin.com')) {
        const match = url.pathname.match(/^\/(?:share\/)?video\/(\d+)(?:\/|$)/);
        if (match) return match[1];
        const modalId = url.searchParams.get('modal_id');
        if (modalId && /^\d+$/.test(modalId)) return modalId;
    }
    if (hostMatches(host, 'iesdouyin.com')) {
        const match = url.pathname.match(/^\/share\/video\/(\d+)(?:\/|$)/);
        if (match) return match[1];
    }
    return null;
}

export function canonicalizeDouyinVideoUrl(input) {
    const id = extractDouyinVideoId(input);
    return id ? `https://www.douyin.com/video/${id}` : input;
}

export function isDouyinShortUrl(input) {
    if (typeof input !== 'string') return false;
    let url; try { url = new URL(input); } catch { return false; }
    if (!['http:', 'https:'].includes(url.protocol)) return false;
    return url.hostname.toLowerCase() === 'v.douyin.com' && url.pathname !== '/';
}

export async function resolveDouyinShortUrl(input, options) {
    if (!isDouyinShortUrl(input)) return input;
    const resolved = await fetchSingleRedirect(input, options);
    const id = resolved ? extractDouyinVideoId(resolved.href) : null;
    return id ? `https://www.douyin.com/video/${id}` : input;
}

export function isXhsShortUrl(input) {
    if (typeof input !== 'string') return false;
    let url; try { url = new URL(input); } catch { return false; }
    if (!['http:', 'https:'].includes(url.protocol)) return false;
    return hostMatches(url.hostname.toLowerCase(), 'xhslink.cn') && url.pathname !== '/';
}

export async function resolveXhsShortUrl(input, options) {
    if (!isXhsShortUrl(input)) return input;
    const resolved = await fetchSingleRedirect(input, options);
    if (!resolved) return input;
    if (!hostMatches(resolved.hostname.toLowerCase(), 'xiaohongshu.com')) return input;
    if (!XHS_NOTE_PATH.test(resolved.pathname)) return input;
    return resolved.href;
}

/** Automatic routing is deliberately limited to video URLs; arbitrary web pages stay articles. */
export function isVideoInput(input, { video = false, videoTask, data } = {}) {
    if (videoTask?.taskId || video === true) return true;
    if (typeof input !== 'string') return false;
    if (path.isAbsolute(input)) return LOCAL_EXT.test(input);
    let url; try { url = new URL(input); } catch { return false; }
    if (url.protocol === 'file:') return LOCAL_EXT.test(fileURLToPath(url));
    if (!['http:', 'https:'].includes(url.protocol)) return false;
    const host = url.hostname.toLowerCase();
    if (VIDEO_EXT.test(url.pathname)) return true;
    if (host === 'youtu.be') return /^\/[A-Za-z0-9_-]{11}(?:\/|$)/.test(url.pathname);
    if (hostMatches(host, 'youtube.com')) return (url.pathname === '/watch' && !!url.searchParams.get('v')) || /^\/(?:shorts|embed|live|v)\/[^/]+/.test(url.pathname);
    if ((hostMatches(host, 'bilibili.com') && /^\/video\//.test(url.pathname)) || host === 'b23.tv') return true;
    if ((host === 'weixin.qq.com' && /^\/sph\//.test(url.pathname)) || hostMatches(host, 'channels.weixin.qq.com')) return true;
    if (hostMatches(host, 'x.com') || hostMatches(host, 'twitter.com')) {
        return /\/status\/\d+\/video(?:\/|$)/.test(url.pathname)
            || (/\/status\/\d+/.test(url.pathname) && Array.isArray(data?.video_urls) && data.video_urls.length > 0);
    }
    if (hostMatches(host, 'xiaohongshu.com') && XHS_NOTE_PATH.test(url.pathname)) {
        return url.searchParams.get('type') === 'video'
            || (Array.isArray(data?.video_urls) && data.video_urls.length > 0);
    }
    // These hosts expose single-video links through yt-dlp's platform extractors.
    return (hostMatches(host, 'vimeo.com') && /\/(?:video\/)?\d+(?:\/|$)/.test(url.pathname))
        || (hostMatches(host, 'dailymotion.com') && /^\/video\//.test(url.pathname)) || (host === 'dai.ly' && url.pathname !== '/')
        || (hostMatches(host, 'tiktok.com') && /\/video\/\d+/.test(url.pathname)) || (['vm.tiktok.com', 'vt.tiktok.com'].includes(host) && url.pathname !== '/')
        || !!extractDouyinVideoId(url.href) || (host === 'v.douyin.com' && url.pathname !== '/')
        || (hostMatches(host, 'kuaishou.com') && /^\/short-video\//.test(url.pathname)) || (host === 'v.kuaishou.com' && url.pathname !== '/');
}

export async function prepareVideo(input, config, { videoTask, executeFile = execute } = {}) {
    if (!config?.enabled || !config.repoPath) throw failure('VIDEO_ARCHIVE_DISABLED', '视频归档未启用；请配置 videoArchive.enabled 和 repoPath。');
    const cli = path.join(config.repoPath, 'cli', 'yt.js');
    const source = input.startsWith('file:') ? fileURLToPath(input) : input;
    const args = [cli, ...(videoTask?.taskId ? ['prepare-status', videoTask.taskId] : ['prepare', source]), '--json'];
    if (config.configPath) args.push('--config', config.configPath);
    if (config.dataDir) args.push('--data-dir', config.dataDir);
    if (!videoTask?.taskId) args.push('--language', config.language || 'auto');
    let output;
    try {
        output = await executeFile(config.nodePath || process.execPath, args, {
            cwd: config.repoPath, timeout: config.timeoutMs ?? 15000, maxBuffer: 32 * 1024 * 1024,
            windowsHide: true, encoding: 'utf8',
        });
    } catch (error) {
        // Archive emits a JSON error envelope on nonzero exit. Never return raw stderr,
        // which may contain provider configuration or unrelated subprocess diagnostics.
        if (error.killed || error.code === 'ETIMEDOUT') throw failure('VIDEO_ARCHIVE_TIMEOUT', '视频任务接口响应超时；后台任务可能已提交，下次批次将幂等重试。', true);
        if (error.stdout) output = { stdout: error.stdout };
        else throw failure('VIDEO_ARCHIVE_UNAVAILABLE', '无法运行视频归档接口；请检查 videoArchive.repoPath、nodePath 及安装依赖。', true);
    }
    let envelope; try { envelope = JSON.parse(output.stdout); } catch { throw failure('VIDEO_ARCHIVE_PROTOCOL', '视频归档接口未返回有效 JSON。'); }
    if (envelope.ok !== true) {
        const error = envelope.error || {};
        throw failure(error.code || 'VIDEO_ARCHIVE_FAILED', error.message || '视频归档接口执行失败。', error.retryable === true);
    }
    const task = envelope.data;
    if (!task || typeof task.taskId !== 'string' || !['queued', 'running', 'waiting', 'succeeded', 'archived', 'failed'].includes(task.status)) {
        throw failure('VIDEO_ARCHIVE_PROTOCOL', '视频归档接口返回了无效任务状态。');
    }
    if (task.status === 'failed') {
        const error = task.error || {};
        throw failure(error.code || 'VIDEO_PREPARATION_FAILED', error.message || '视频下载或转写失败；请查看归档任务。', false);
    }
    if (task.status === 'archived') {
        const result = task.result;
        if (!result || typeof result.videoId !== 'string' || result.archiveStatus !== 'archived'
            || result.transcriptStatus !== 'unavailable' || result.text !== '' || !Array.isArray(result.segments) || result.segments.length
            || !['TRANSCRIPT_NO_SPEECH', 'TRANSCRIPT_EMPTY', 'TRANSCRIPT_LOW_CONFIDENCE'].includes(result.transcriptError?.code)
            || typeof result.assetDir !== 'string' || !path.isAbsolute(result.assetDir)) {
            throw failure('VIDEO_ARCHIVE_PROTOCOL', '无可信转写的归档结果缺少有效来源与资产信息。');
        }
        return { ...result, taskId: task.taskId };
    }
    if (task.status !== 'succeeded') {
        throw Object.assign(failure('VIDEO_PENDING', task.status === 'waiting' ? '视频任务正在等待下载连接或重试，后续批次继续检查。' : '视频正在下载或转写，后续批次继续检查。', true), {
            videoTask: { taskId: task.taskId, status: task.status, ...(task.videoId ? { videoId: task.videoId } : {}), ...(task.error?.message ? { message: task.error.message } : {}) },
        });
    }
    const result = task.result;
    if (!result || typeof result.videoId !== 'string' || typeof result.text !== 'string' || !result.text.trim()) {
        throw failure('VIDEO_TRANSCRIPT_EMPTY', '视频任务没有可用字幕或语音转写，未将描述信息冒充视频正文入库。');
    }
    return { ...result, taskId: task.taskId };
}
