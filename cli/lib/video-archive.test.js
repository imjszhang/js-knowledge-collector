import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { canonicalizeDouyinVideoUrl, isDouyinShortUrl, isVideoInput, isXhsShortUrl, prepareVideo, resolveDouyinShortUrl, resolveXhsShortUrl } from './video-archive.js';
import { collect } from './collector.js';
import { createKnowledgeService } from './knowledge-service.js';
import Database from './database.js';
import { resolveScrapePaths } from './scraper.js';

const task = { taskId: 'task-1', status: 'succeeded', result: {
    videoId: 'fixture-video', platform: 'youtube', sourceUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    title: '字幕测试', text: '这是完整的视频转写内容，必须保存正文而不能只保存视频介绍。',
    segments: [{ start: 0, end: 12, text: '这是完整的视频转写内容，必须保存正文而不能只保存视频介绍。' }],
    transcriptSource: 'subs', lang: 'zh', assetDir: '/tmp/archive/video-fixture',
    archiveStatus: 'archived', transcriptStatus: 'available',
} };
const archivedTask = { taskId: 'archived-1', status: 'archived', result: {
    ...task.result, text: '', segments: [], transcriptSource: null,
    transcriptStatus: 'unavailable',
    transcriptError: { code: 'TRANSCRIPT_NO_SPEECH', message: '没有可信语音转写' },
    videoPath: 'video.mp4',
    originalPost: { text: '归档保存的原帖文字', sourceUrl: task.result.sourceUrl, source: 'platform-description' },
} };
const execute = promisify(execFile);

test('video routing distinguishes single videos, feeds, X posts and explicit generic inputs', () => {
    for (const source of [
        'https://www.youtube.com/watch?v=dQw4w9WgXcQ', 'https://youtu.be/dQw4w9WgXcQ',
        'https://www.youtube.com/shorts/dQw4w9WgXcQ', 'https://www.youtube.com/live/dQw4w9WgXcQ',
        'https://www.bilibili.com/video/BV1234567890?p=2', 'https://b23.tv/abcdef',
        'https://weixin.qq.com/sph/example', 'https://x.com/example/status/123/video/1',
        'https://media.example/clip.mp4?signature=x', '/tmp/example.mp4', 'file:///tmp/example.mov',
        'https://www.douyin.com/video/123456789', 'https://v.douyin.com/a123/', 'https://www.tiktok.com/@user/video/123',
        'https://www.douyin.com/share/video/7123456789', 'https://m.douyin.com/share/video/7123456789/',
        'https://www.iesdouyin.com/share/video/7123456789/?region=CN',
        'https://www.douyin.com/jingxuan?modal_id=7123456789',
        'https://www.douyin.com/user/MS4wLjABAAAA?modal_id=7123456789',
        'https://www.xiaohongshu.com/discovery/item/6b0d4de5000000002b019c40?type=video&xsec_token=tok',
        'https://www.xiaohongshu.com/explore/6b0d4de5000000002b019c40?type=video',
    ]) assert.equal(isVideoInput(source), true, source);
    for (const source of [
        'https://x.com/example/status/123', 'https://www.youtube.com/@user', 'https://www.douyin.com/user/123',
        'https://www.douyin.com/discover', 'https://www.douyin.com/jingxuan?modal_id=abc',
        'https://www.iesdouyin.com/share/user/123',
        'https://www.bilibili.com/read/cv123', 'https://example.com/article', 'https://notyoutube.com/watch?v=id',
        '/tmp/article.txt', 'https://mp.weixin.qq.com/s/article',
        'https://www.xiaohongshu.com/explore/6b0d4de5000000002b019c40',
        'https://www.xiaohongshu.com/discovery/item/6b0d4de5000000002b019c40?type=normal',
        'https://www.xiaohongshu.com/user/profile/123',
        'https://xhslink.cn/o/6WhdEM8KwKL',
    ]) assert.equal(isVideoInput(source), false, source);
    assert.equal(isVideoInput('https://example.com/watch', { video: true }), true);
    assert.equal(isVideoInput('https://x.com/example/status/123', { data: { video_urls: ['https://video.example/a.mp4'] } }), true);
    assert.equal(isVideoInput('https://x.com/example/status/123', { data: { video_urls: [] } }), false);
    assert.equal(isVideoInput('https://www.xiaohongshu.com/explore/6b0d4de5000000002b019c40', { data: { video_urls: ['https://video.example/a.mp4'] } }), true);
});

test('xhslink short URLs resolve single-hop Xiaohongshu redirects while rejecting login and third-party targets', async () => {
    assert.equal(isXhsShortUrl('https://xhslink.cn/o/6WhdEM8KwKL'), true);
    assert.equal(isXhsShortUrl('https://xhslink.cn/'), false);
    assert.equal(isXhsShortUrl('https://www.xiaohongshu.com/explore/123'), false);

    const expanded = 'https://www.xiaohongshu.com/discovery/item/6b0d4de5000000002b019c40?type=video&xsec_token=tok';
    let seenInit = null;
    const okResult = await resolveXhsShortUrl('https://xhslink.cn/o/6WhdEM8KwKL', {
        fetchImpl: async (_url, init) => {
            seenInit = init;
            return { headers: new Headers({ location: expanded }), body: { cancel: async () => {} } };
        },
    });
    assert.equal(okResult, expanded);
    assert.equal(seenInit.redirect, 'manual');

    for (const badTarget of [
        'https://www.xiaohongshu.com/login?redirectPath=abc',
        'https://evil.example/discovery/item/6b0d4de5000000002b019c40?type=video',
    ]) {
        const res = await resolveXhsShortUrl('https://xhslink.cn/o/6WhdEM8KwKL', {
            fetchImpl: async () => ({ headers: new Headers({ location: badTarget }), body: { cancel: async () => {} } }),
        });
        assert.equal(res, 'https://xhslink.cn/o/6WhdEM8KwKL');
    }
});

test('douyin canonicalization and v.douyin.com short URL resolution normalize video URLs and reject non-video targets', async () => {
    assert.equal(canonicalizeDouyinVideoUrl('https://www.douyin.com/jingxuan?modal_id=7123456789'), 'https://www.douyin.com/video/7123456789');
    assert.equal(canonicalizeDouyinVideoUrl('https://www.iesdouyin.com/share/video/7123456789/?region=CN'), 'https://www.douyin.com/video/7123456789');
    assert.equal(canonicalizeDouyinVideoUrl('https://www.douyin.com/user/123'), 'https://www.douyin.com/user/123');
    assert.equal(isDouyinShortUrl('https://v.douyin.com/iRNBho6u/'), true);
    assert.equal(isDouyinShortUrl('https://v.douyin.com/'), false);
    assert.equal(isDouyinShortUrl('https://www.douyin.com/video/7123456789'), false);

    const okResult = await resolveDouyinShortUrl('https://v.douyin.com/iRNBho6u/', {
        fetchImpl: async () => ({
            headers: new Headers({ location: 'https://www.iesdouyin.com/share/video/7123456789/?region=CN' }),
            body: { cancel: async () => {} },
        }),
    });
    assert.equal(okResult, 'https://www.douyin.com/video/7123456789');

    for (const badTarget of [
        'https://www.douyin.com/user/MS4wLjABAAAA',
        'https://evil.example/video/7123456789',
    ]) {
        const res = await resolveDouyinShortUrl('https://v.douyin.com/iRNBho6u/', {
            fetchImpl: async () => ({ headers: new Headers({ location: badTarget }), body: { cancel: async () => {} } }),
        });
        assert.equal(res, 'https://v.douyin.com/iRNBho6u/');
    }
});

test('bridge submits literal argv and preserves task identity for later polling', async () => {
    const calls = [];
    const config = { enabled: true, repoPath: '/tmp/archive repo', dataDir: '/tmp/archive data', configPath: '/tmp/archive config.json' };
    const input = 'https://example.com/video?value=$(echo_bad)&q=`id`';
    const executeFile = async (node, args, options) => {
        calls.push({ node, args, options });
        return { stdout: JSON.stringify({ ok: true, data: { taskId: 'pending-1', status: 'waiting', error: { message: 'Open WeChat' } } }) };
    };
    await assert.rejects(() => prepareVideo(input, config, { executeFile }), (error) => {
        assert.equal(error.code, 'VIDEO_PENDING');
        assert.equal(error.videoTask.taskId, 'pending-1');
        assert.equal(error.videoTask.status, 'waiting');
        return true;
    });
    await assert.rejects(() => prepareVideo(input, config, { executeFile, videoTask: { taskId: 'pending-1' } }), { code: 'VIDEO_PENDING' });
    assert.deepEqual(calls[0].args, ['/tmp/archive repo/cli/yt.js', 'prepare', input, '--json', '--config', '/tmp/archive config.json', '--data-dir', '/tmp/archive data', '--language', 'auto']);
    assert.equal(calls[1].args[1], 'prepare-status');
    assert.equal(calls[1].args[2], 'pending-1');
    assert.equal(calls[0].options.timeout, 15000);
    assert.equal(calls[0].options.shell, undefined);
});

test('bridge refuses empty transcripts and reports bounded, non-secret failures', async () => {
    const config = { enabled: true, repoPath: '/tmp/archive' };
    const response = data => async () => ({ stdout: JSON.stringify({ ok: true, data }) });
    await assert.rejects(() => prepareVideo('https://example.com/video', config, { executeFile: response({ ...task, result: { ...task.result, text: '' } }) }), { code: 'VIDEO_TRANSCRIPT_EMPTY' });
    await assert.rejects(() => prepareVideo('https://example.com/video', config, { executeFile: async () => { throw Object.assign(new Error('secret'), { killed: true, stderr: 'secret' }); } }), error => error.code === 'VIDEO_ARCHIVE_TIMEOUT' && !error.message.includes('secret'));
    await assert.rejects(() => prepareVideo('https://example.com/video', config, { executeFile: response({ taskId: 't', status: 'mystery' }) }), { code: 'VIDEO_ARCHIVE_PROTOCOL' });
    await assert.rejects(() => prepareVideo('https://example.com/video', config, { executeFile: async () => { throw { stdout: JSON.stringify({ ok: false, error: { code: 'WHISPER_FAILED', message: 'Transcription failed' } }) }; } }), { code: 'WHISPER_FAILED', retryable: false });
});

test('bridge accepts archived media only for semantic transcript failures without fabricated transcript content', async () => {
    const config = { enabled: true, repoPath: '/tmp/archive' };
    const response = data => async () => ({ stdout: JSON.stringify({ ok: true, data }) });
    for (const code of ['TRANSCRIPT_NO_SPEECH', 'TRANSCRIPT_EMPTY', 'TRANSCRIPT_LOW_CONFIDENCE']) {
        const result = { ...archivedTask.result, transcriptError: { code, message: '无可信转写' } };
        const prepared = await prepareVideo(task.result.sourceUrl, config, { executeFile: response({ ...archivedTask, result }) });
        assert.deepEqual(prepared, { ...result, taskId: archivedTask.taskId });
        assert.equal(prepared.text, '');
        assert.deepEqual(prepared.segments, []);
    }
    for (const [name, patch] of [
        ['archive not complete', { archiveStatus: 'pending' }],
        ['transcript marked available', { transcriptStatus: 'available' }],
        ['description substituted as transcript', { text: '把视频介绍冒充语音转写' }],
        ['whitespace transcript', { text: ' ' }],
        ['fabricated transcript segments', { segments: [{ start: 0, end: 1, text: '猜测的旁白' }] }],
        ['missing segments', { segments: undefined }],
        ['download failure', { transcriptError: { code: 'YTDLP_FAILED' } }],
        ['provider failure', { transcriptError: { code: 'WHISPER_FAILED' } }],
        ['missing failure classification', { transcriptError: undefined }],
        ['relative asset path', { assetDir: 'relative/video' }],
        ['missing video identity', { videoId: undefined }],
    ]) {
        await assert.rejects(() => prepareVideo(task.result.sourceUrl, config, {
            executeFile: response({ ...archivedTask, result: { ...archivedTask.result, ...patch } }),
        }), { code: 'VIDEO_ARCHIVE_PROTOCOL' }, name);
    }
    await assert.rejects(() => prepareVideo(task.result.sourceUrl, config, {
        executeFile: response({ ...archivedTask, status: 'almost-archived' }),
    }), { code: 'VIDEO_ARCHIVE_PROTOCOL' });
    await assert.rejects(() => prepareVideo(task.result.sourceUrl, config, {
        executeFile: response({ ...archivedTask, status: 'failed', error: { code: 'YTDLP_FAILED', message: 'download failed' } }),
    }), { code: 'YTDLP_FAILED' });
});

async function fixture(t) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'video bridge '));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const repoPath = path.join(dir, 'archive');
    await fs.mkdir(path.join(repoPath, 'cli'), { recursive: true });
    await fs.writeFile(path.join(repoPath, 'cli', 'yt.js'), `const fs=require('fs');const path=require('path');fs.appendFileSync(path.join(__dirname,'../calls.jsonl'),JSON.stringify(process.argv.slice(2))+'\\n');process.stdout.write(fs.readFileSync(path.join(__dirname,'../response.json'),'utf8'));`);
    const response = async data => fs.writeFile(path.join(repoPath, 'response.json'), JSON.stringify({ ok: true, data }));
    const options = { dbPath: path.join(dir, 'articles.db'), workDir: path.join(dir, 'cache'), remote: { enabled: false }, noSummary: true, videoArchive: { enabled: true, repoPath } };
    return { dir, repoPath, response, options };
}

test('video pending crosses service boundary; completed transcript enters existing store and dedupes', async t => {
    const { repoPath, response, options } = await fixture(t);
    const service = createKnowledgeService(options);
    await response({ taskId: 'task-1', status: 'queued' });
    await assert.rejects(() => service.collect({ url: task.result.sourceUrl, noSummary: true }), error => error.code === 'VIDEO_PENDING' && error.videoTask.taskId === 'task-1');
    await response(task);
    const first = await service.collect({ url: task.result.sourceUrl, noSummary: true, videoTask: { taskId: 'task-1' } });
    assert.equal(first.videoArchive.videoId, 'fixture-video');
    assert.equal(first.videoArchive.archiveStatus, 'archived');
    assert.equal(first.videoArchive.transcriptStatus, 'available');
    assert.equal(first.videoArchive.visualStatus, undefined);
    assert.equal(first.existed, false);
    const second = await collect(task.result.sourceUrl, options);
    assert.equal(second.record_id, first.record_id);
    assert.equal(second.existed, true);
    assert.equal(second.cacheHit, true);
    const db = new Database(options.dbPath); await db.connect();
    try {
        const article = await db.getRecord(first.record_id);
        assert.match(article.content, /完整的视频转写内容/);
        assert.match(article.content, /视频归档 ID: fixture-video/);
        assert.equal(article.source_url, task.result.sourceUrl);
    } finally { await db.close(); }
    const scraped = JSON.parse(await fs.readFile(first.scrapeOutputPath, 'utf8'));
    assert.deepEqual(scraped.data.transcript_segments, task.result.segments);
    assert.equal(scraped.data.subtitles.zh, task.result.text);
    const calls = (await fs.readFile(path.join(repoPath, 'calls.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
    assert.deepEqual(calls.map(args => args[0]), ['prepare', 'prepare-status', 'prepare']);
});

test('local videos and explicitly selected generic links use the same archive pipeline', async t => {
    const { response, options } = await fixture(t);
    for (const input of ['/tmp/fixture.mp4', 'https://example.com/watch']) {
        const sourceUrl = input.startsWith('/') ? `file://${input}` : input;
        await response({ ...task, result: { ...task.result, sourceUrl: input } });
        const result = await collect(input, { ...options, video: true });
        assert.ok(result.record_id);
        assert.equal(result.videoArchive.sourceUrl, sourceUrl);
    }
});

test('cached X text remains an article while observed X video routes to archive', async t => {
    const { repoPath, response, options } = await fixture(t);
    const url = 'https://x.com/example/status/123';
    const cache = resolveScrapePaths(url, options.workDir);
    await fs.mkdir(cache.postDir, { recursive: true });
    const data = { title: 'text post', source_url: url, content: 'This is a text-only post whose article collection must keep working.' };
    await fs.writeFile(cache.outputPath, JSON.stringify({ error: 0, data }));
    const article = await collect(url, options);
    assert.equal(article.title, 'text post');
    await assert.rejects(() => fs.access(path.join(repoPath, 'calls.jsonl')), { code: 'ENOENT' });
    await fs.writeFile(cache.outputPath, JSON.stringify({ error: 0, data: { ...data, video_urls: ['https://video.example/a.mp4'] } }));
    await response({ taskId: 'x-video', status: 'running' });
    await assert.rejects(() => collect(url, options), { code: 'VIDEO_PENDING' });
});

test('archived video uses real sampled frames, stores sourced visual content and reuses its analysis cache', { timeout: 30000 }, async t => {
    const { dir, response, options } = await fixture(t);
    const assetDir = path.join(dir, 'assets with spaces');
    const mediaPath = path.join(assetDir, 'video.mp4');
    await fs.mkdir(assetDir);
    await execute('ffmpeg', ['-v', 'error', '-nostdin', '-f', 'lavfi', '-i', 'color=c=blue:s=160x90:r=4:d=0.5',
        '-c:v', 'mpeg4', '-q:v', '5', '-an', mediaPath], { timeout: 10000 });
    const requests = [];
    const output = {
        summary: '抽样画面以蓝色背景为主。',
        ocr: [{ frameIndex: 0, text: '模拟模型识别的画面文字' }],
        observations: [{ frameIndex: 0, description: '画面呈现蓝色背景。' }],
    };
    const server = http.createServer(async (req, res) => {
        let body = ''; for await (const chunk of req) body += chunk;
        requests.push({ method: req.method, url: req.url, body: JSON.parse(body) });
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify(output) } }] }));
    });
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
    const vision = { model: 'deepseek-flash', reasoningEffort: 'low', apiKey: 'fixture-vision-key',
        baseURL: `http://127.0.0.1:${server.address().port}/v1`, proxy: '', timeoutMs: 5000 };
    const url = 'https://x.com/example/status/234';
    const postText = '原帖作者的说法：这支视频是我的新作品。\n原帖第二行仍须保留。';
    const webText = 'This video is my new work. This cached page contains an automatic translation.';
    const cached = resolveScrapePaths(url, options.workDir);
    await fs.mkdir(cached.postDir, { recursive: true });
    await fs.writeFile(cached.outputPath, JSON.stringify({ error: 0, data: {
        source_url: url, title: '原帖标题', content: webText, video_urls: ['https://video.example/fixture.mp4'],
    } }));
    await response({ ...archivedTask, result: {
        ...archivedTask.result, sourceUrl: url, assetDir, mediaPath, durationSec: 0.5,
        description: '普通归档描述不应覆盖明确保存的原帖',
        originalPost: { text: postText, sourceUrl: url, source: 'platform-description' },
    } });
    const service = createKnowledgeService({ ...options, vision });
    const first = await service.collect({ url, noSummary: true });
    assert.equal(first.status, 'success');
    assert.equal(first.existed, false);
    assert.equal(first.cacheHit, false);
    assert.equal(first.summaryStatus, 'skipped');
    assert.equal(first.videoArchive.taskId, archivedTask.taskId);
    assert.equal(first.videoArchive.archiveStatus, 'archived');
    assert.equal(first.videoArchive.transcriptStatus, 'unavailable');
    assert.equal(first.videoArchive.visualStatus, 'complete');
    assert.equal(first.videoArchive.transcriptError.code, 'TRANSCRIPT_NO_SPEECH');
    assert.equal(requests.length, 1);
    const request = requests[0];
    assert.equal(request.method, 'POST');
    assert.equal(request.url, '/v1/chat/completions');
    assert.equal(request.body.model, 'deepseek-flash');
    assert.equal(request.body.reasoning_effort, 'low');
    assert.ok(request.body.max_tokens >= 8192);
    const parts = request.body.messages.find(message => message.role === 'user').content;
    const images = parts.filter(part => part.type === 'image_url');
    assert.equal(images.length, 1);
    assert.match(images[0].image_url.url, /^data:image\/jpeg;base64,/);
    const jpeg = Buffer.from(images[0].image_url.url.split(',')[1], 'base64');
    assert.deepEqual([...jpeg.subarray(0, 3)], [0xff, 0xd8, 0xff]);
    assert.ok(parts.some(part => part.type === 'text' && /frameIndex=0, timestampSeconds=0/.test(part.text)));
    assert.equal(JSON.stringify(request.body).includes('原帖作者的说法'), false);

    const article = await service.get({ id: first.record_id, contentLimit: 100000 });
    assert.equal(article.source_url, url);
    assert.ok(article.content.includes(postText));
    assert.ok(article.content.includes(output.ocr[0].text));
    assert.ok(article.content.includes(output.summary));
    assert.match(article.content, /视频已归档、无可信转写/);
    assert.match(article.content, /画面文字识别（来源：抽样帧 OCR/);
    assert.match(article.content, /视觉总结（模型生成：deepseek-flash）/);
    assert.match(article.content, /不是语音转写/);
    assert.equal(article.content.includes(webText), false);
    assert.equal(article.content.includes('普通归档描述不应覆盖'), false);
    const scrapeData = JSON.parse(await fs.readFile(first.scrapeOutputPath, 'utf8')).data;
    assert.equal(Object.hasOwn(scrapeData, 'subtitles'), false);
    assert.deepEqual(scrapeData.transcript_segments, []);
    assert.deepEqual(scrapeData.original_post, { text: postText, sourceUrl: url, source: 'platform-description' });
    assert.deepEqual(scrapeData.content_sources.map(source => source.kind), ['original_post', 'frame_ocr', 'visual_summary']);
    assert.equal(scrapeData.content_sources[0].text, postText);
    assert.equal(scrapeData.content_sources[0].extraction, 'platform-description');
    assert.equal(scrapeData.content_sources[1].rows[0].timestampSeconds, 0);
    assert.equal(scrapeData.content_sources[2].model, 'deepseek-flash');
    assert.deepEqual(scrapeData.visual_analysis.frames, [{ frameIndex: 0, timestampSeconds: 0 }]);
    assert.equal(scrapeData.visual_analysis.status, 'succeeded');
    assert.equal(scrapeData.visual_analysis.summary, output.summary);
    assert.deepEqual(first.videoArchive.contentSources, scrapeData.content_sources);

    // Polling takes a different routing path; it must retain the archived original
    // and reuse the identical visual evidence without another model request.
    const second = await service.collect({ url, noSummary: true, videoTask: { taskId: archivedTask.taskId } });
    assert.equal(second.record_id, first.record_id);
    assert.equal(second.existed, true);
    assert.equal(second.cacheHit, true);
    assert.equal(second.updated, false);
    assert.equal(requests.length, 1);
    assert.deepEqual(JSON.parse(await fs.readFile(second.scrapeOutputPath, 'utf8')).data, scrapeData);

    // A store failure occurs after visual analysis. Preserve that completed stage
    // through the service boundary so a retry can reuse evidence already obtained.
    const invalidDbPath = path.join(dir, 'directory-instead-of-database');
    await fs.mkdir(invalidDbPath);
    const unavailableStore = createKnowledgeService({ ...options, dbPath: invalidDbPath, vision });
    await assert.rejects(() => unavailableStore.collect({ url, noSummary: true, videoTask: { taskId: archivedTask.taskId } }), error => {
        assert.ok(typeof error.code === 'string' && error.code.length > 0);
        assert.equal(typeof error.retryable, 'boolean');
        assert.deepEqual(error.videoTask, {
            taskId: archivedTask.taskId, videoId: archivedTask.result.videoId,
            status: 'archived', archiveStatus: 'archived', transcriptStatus: 'unavailable', visualStatus: 'complete',
            transcriptError: archivedTask.result.transcriptError,
        });
        return true;
    });
    assert.deepEqual(await fs.readdir(invalidDbPath), []);
    assert.equal(requests.length, 1);
    assert.deepEqual(JSON.parse(await fs.readFile(first.scrapeOutputPath, 'utf8')).data, scrapeData);

    // Archive metadata has priority over potentially translated web extraction.
    // Only when both archived original fields are empty may the web post be used.
    for (const [index, description, expectedText, source] of [
        [235, '从归档描述恢复的中文原文', '从归档描述恢复的中文原文', 'platform-description'],
        [236, '', webText, 'web-post'],
    ]) {
        const fallbackUrl = `https://x.com/example/status/${index}`;
        const fallbackCache = resolveScrapePaths(fallbackUrl, options.workDir);
        await fs.mkdir(fallbackCache.postDir, { recursive: true });
        await fs.writeFile(fallbackCache.outputPath, JSON.stringify({ error: 0, data: {
            source_url: fallbackUrl, title: '原帖回退测试', content: webText, video_urls: ['https://video.example/fixture.mp4'],
        } }));
        await response({ ...archivedTask, result: {
            ...archivedTask.result, sourceUrl: fallbackUrl, assetDir, mediaPath, durationSec: 0.5,
            description, originalPost: { text: '', sourceUrl: fallbackUrl, source: 'platform-description' },
        } });
        const fallback = await service.collect({ url: fallbackUrl, noSummary: true });
        const fallbackData = JSON.parse(await fs.readFile(fallback.scrapeOutputPath, 'utf8')).data;
        assert.deepEqual(fallbackData.original_post, { text: expectedText, sourceUrl: fallbackUrl, source });
        assert.equal(fallbackData.content_sources[0].text, expectedText);
        assert.equal(fallbackData.content_sources[0].extraction, source);
        const saved = await service.get({ id: fallback.record_id, contentLimit: 100000 });
        assert.ok(saved.content.includes(expectedText));
        if (description) assert.equal(saved.content.includes(webText), false);
        const polled = await service.collect({ url: fallbackUrl, noSummary: true, videoTask: { taskId: archivedTask.taskId } });
        assert.equal(polled.record_id, fallback.record_id);
        assert.equal(polled.cacheHit, true);
        assert.equal(requests.length, index - 233);
    }
});

function assertArchivedVisualFailure(error) {
    assert.ok(typeof error.code === 'string' && error.code.length > 0);
    assert.equal(typeof error.retryable, 'boolean');
    assert.deepEqual(error.videoTask, {
        taskId: archivedTask.taskId, videoId: archivedTask.result.videoId,
        status: 'archived', archiveStatus: 'archived', transcriptStatus: 'unavailable', visualStatus: 'failed',
        transcriptError: archivedTask.result.transcriptError,
    });
}

test('missing archived media preserves archive facts across service errors without storing an article', async t => {
    const { dir, response, options } = await fixture(t);
    const assetDir = path.join(dir, 'assets');
    await fs.mkdir(assetDir);
    await response({ ...archivedTask, result: {
        ...archivedTask.result, assetDir, mediaPath: path.join(assetDir, 'missing.mp4'),
    } });
    const service = createKnowledgeService(options);
    await assert.rejects(() => service.collect({ url: task.result.sourceUrl, noSummary: true }), error => {
        assertArchivedVisualFailure(error);
        assert.equal(error.retryable, false);
        return true;
    });
    await assert.rejects(() => fs.access(options.dbPath), { code: 'ENOENT' });
    await assert.rejects(() => fs.access(path.join(options.workDir, 'scrape', 'video-archive')), { code: 'ENOENT' });
});

test('remote visual service failures remain retryable and retain archive facts without false collection success', { timeout: 30000 }, async t => {
    const { dir, response, options } = await fixture(t);
    const assetDir = path.join(dir, 'assets');
    const mediaPath = path.join(assetDir, 'video.mp4');
    await fs.mkdir(assetDir);
    await execute('ffmpeg', ['-v', 'error', '-nostdin', '-f', 'lavfi', '-i', 'color=c=blue:s=160x90:r=4:d=0.5',
        '-c:v', 'mpeg4', '-q:v', '5', '-an', mediaPath], { timeout: 10000 });
    let calls = 0;
    const server = http.createServer(async (req, res) => {
        for await (const _ of req) { /* Read the complete request before responding. */ }
        calls++;
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Fixture visual gateway is temporarily unavailable' } }));
    });
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
    await response({ ...archivedTask, result: { ...archivedTask.result, assetDir, mediaPath } });
    const service = createKnowledgeService({ ...options, vision: {
        model: 'deepseek-flash', reasoningEffort: 'low', apiKey: 'fixture-vision-key',
        baseURL: `http://127.0.0.1:${server.address().port}/v1`, proxy: '', timeoutMs: 5000, maxRetries: 0,
    } });
    await assert.rejects(() => service.collect({ url: task.result.sourceUrl, noSummary: true }), error => {
        assertArchivedVisualFailure(error);
        assert.equal(error.code, 'VIDEO_VISION_PROVIDER');
        assert.equal(error.retryable, true);
        return true;
    });
    assert.equal(calls, 1);
    await assert.rejects(() => fs.access(options.dbPath), { code: 'ENOENT' });
    await assert.rejects(() => fs.access(path.join(options.workDir, 'scrape', 'video-archive')), { code: 'ENOENT' });
    await assert.rejects(() => fs.access(path.join(options.workDir, 'video-vision')), { code: 'ENOENT' });
});

test('collect expands xhslink short URLs to Xiaohongshu video URLs before invoking archive and fails cleanly on timeout', async t => {
    const { repoPath, response, options } = await fixture(t);
    const expanded = 'https://www.xiaohongshu.com/discovery/item/6b0d4de5000000002b019c40?type=video&xsec_token=tok';
    await response({ ...task, result: { ...task.result, platform: 'generic', sourceUrl: expanded } });
    const result = await collect('https://xhslink.cn/o/6WhdEM8KwKL', {
        ...options,
        fetch: async () => ({ headers: new Headers({ location: expanded }), body: { cancel: async () => {} } }),
    });
    assert.ok(result.record_id);
    assert.equal(result.videoArchive.sourceUrl, expanded);
    const calls = (await fs.readFile(path.join(repoPath, 'calls.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
    assert.equal(calls[0][0], 'prepare');
    assert.equal(calls[0][1], expanded);

    await assert.rejects(
        () => collect('https://xhslink.cn/o/fail', {
            ...options,
            video: true,
            fetch: async () => { throw new Error('The operation was aborted due to timeout'); },
        }),
        (err) => err.code === 'SCRAPE_TIMEOUT' && err.retryable === true,
    );
});

test('collect expands v.douyin.com and normalizes modal_id Douyin links before invoking archive', async t => {
    const { repoPath, response, options } = await fixture(t);
    const canonical = 'https://www.douyin.com/video/7123456789';
    await response({ ...task, result: { ...task.result, platform: 'generic', sourceUrl: canonical } });

    const fromShort = await collect('https://v.douyin.com/iRNBho6u/', {
        ...options,
        fetch: async () => ({
            headers: new Headers({ location: 'https://www.iesdouyin.com/share/video/7123456789/?region=CN' }),
            body: { cancel: async () => {} },
        }),
    });
    assert.ok(fromShort.record_id);
    assert.equal(fromShort.videoArchive.sourceUrl, canonical);

    const fromModal = await collect('https://www.douyin.com/jingxuan?modal_id=7123456789', options);
    assert.equal(fromModal.record_id, fromShort.record_id);

    const calls = (await fs.readFile(path.join(repoPath, 'calls.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
    assert.equal(calls[0][1], canonical);
    assert.equal(calls[1][1], canonical);

    await assert.rejects(
        () => collect('https://v.douyin.com/timeout/', {
            ...options,
            fetch: async () => { throw new Error('The operation was aborted due to timeout'); },
        }),
        (err) => err.code === 'SCRAPE_TIMEOUT' && err.retryable === true,
    );
});
