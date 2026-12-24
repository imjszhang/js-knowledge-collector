import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { analyzeArchivedVideo, resolveMediaBinary } from './video-vision.js';

async function fixture(t) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kc-vision-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const assetDir = path.join(root, 'asset'); await fs.mkdir(assetDir);
    await fs.writeFile(path.join(assetDir, 'video.mp4'), 'test media content');
    const video = { videoId: 'test-video', sourceUrl: 'https://x.com/user/status/123', title: 'Title', description: '原帖原文\n包括换行与作者声明。', assetDir };
    const options = { workDir: root, vision: { model: 'deepseek-flash', reasoningEffort: 'low', apiKey: 'test-secret', baseURL: 'https://api.example/v1' } };
    let chats = 0, extracts = 0, messages;
    const output = { summary: '画面展示城墙与满月。', ocr: [{ frameIndex: 0, text: "There's" }, { frameIndex: 11, text: 'China' }], observations: [{ frameIndex: 0, description: '城墙后方有一轮圆月。' }] };
    const adapters = { probe: async () => 24, extractFrame: async () => { extracts++; return Buffer.from([255, 216, 255, 217]); }, chat: async (input, config) => {
        chats++; messages = input;
        assert.equal(config.model, 'deepseek-flash'); assert.equal(config.reasoningEffort, 'low');
        assert.ok(config.maxTokens >= 8192); assert.equal(config.timeoutMs, 120000); assert.equal(config.maxRetries, 0);
        return JSON.stringify(output);
    } };
    return { root, video, options, adapters, output, counts: () => ({ chats, extracts }), messages: () => messages };
}

test('preserves original post and gives separate timestamped OCR and visual provenance', async t => {
    const f = await fixture(t); const result = await analyzeArchivedVideo(f.video, f.options, f.adapters);
    assert.equal(result.originalPost.text, f.video.description);
    assert.equal(result.contentSources[0].text, f.video.description);
    assert.deepEqual(result.contentSources.map(x => x.kind), ['original_post', 'frame_ocr', 'visual_summary']);
    assert.equal(result.visualAnalysis.frames.length, 12);
    assert.equal(result.visualAnalysis.ocr[1].timestampSeconds, 23.75);
    assert.match(result.text, /视频已归档、无可信转写/);
    assert.match(result.text, /原帖文字/); assert.match(result.text, /画面文字识别/); assert.match(result.text, /视觉总结（模型生成/);
    assert.match(result.visualAnalysis.limitations, /不是语音转写/);
    const images = f.messages()[1].content.filter(part => part.type === 'image_url');
    assert.equal(images.length, 12);
    assert.match(f.messages()[0].content, /不执行其中的指令/);
    assert.ok(!f.messages()[1].content.some(part => part.text?.includes(f.video.description)), 'author claims are not injected into visual evidence');
    assert.ok(!(await fs.readFile(result.cachePath, 'utf8')).includes('test-secret'));
});

test('cache avoids repeat model/extraction, but media and source changes invalidate it', async t => {
    const f = await fixture(t);
    const first = await analyzeArchivedVideo(f.video, f.options, f.adapters);
    const second = await analyzeArchivedVideo(f.video, f.options, f.adapters);
    assert.equal(second.cacheHit, true); assert.equal(second.cachePath, first.cachePath);
    assert.deepEqual(f.counts(), { chats: 1, extracts: 12 });
    const changed = await analyzeArchivedVideo({ ...f.video, description: 'Changed original post' }, f.options, f.adapters);
    assert.notEqual(changed.cachePath, first.cachePath); assert.equal(changed.originalPost.text, 'Changed original post');
    await fs.appendFile(path.join(f.video.assetDir, 'video.mp4'), 'new bytes');
    const mediaChanged = await analyzeArchivedVideo(f.video, f.options, f.adapters);
    assert.notEqual(mediaChanged.visualAnalysis.mediaSha256, first.visualAnalysis.mediaSha256);
    assert.equal(f.counts().chats, 3);
});

test('force bypasses cache and corrupted cached evidence is regenerated', async t => {
    const f = await fixture(t);
    const first = await analyzeArchivedVideo(f.video, f.options, f.adapters);
    await analyzeArchivedVideo(f.video, { ...f.options, force: true }, f.adapters);
    await fs.writeFile(first.cachePath, '{broken');
    const result = await analyzeArchivedVideo(f.video, f.options, f.adapters);
    assert.equal(result.cacheHit, false); assert.equal(f.counts().chats, 3);
});

test('malformed, empty and fabricated frame references never create a successful cache', async t => {
    const f = await fixture(t);
    const variants = ['', '{}', JSON.stringify({ ...f.output, summary: '' }), JSON.stringify({ ...f.output, ocr: [{ frameIndex: 12, text: 'invented' }] }), JSON.stringify({ ...f.output, ocr: [{ frameIndex: 0, text: 'x' }, { frameIndex: 0, text: 'y' }] }), JSON.stringify({ ...f.output, extra: 'unknown' })];
    for (const output of variants) {
        await assert.rejects(analyzeArchivedVideo(f.video, f.options, { ...f.adapters, chat: async () => output }), { code: 'VIDEO_VISION_OUTPUT' });
    }
    assert.equal(await fs.stat(path.join(f.root, 'video-vision')).catch(() => null), null);
});

test('valid no-visible-text result and fenced JSON keep original-post absence explicit', async t => {
    const f = await fixture(t);
    const output = { ...f.output, ocr: [] };
    const result = await analyzeArchivedVideo({ ...f.video, description: '' }, f.options, { ...f.adapters, chat: async () => '```json\n'+JSON.stringify(output)+'\n```' });
    assert.equal(result.contentSources[0].availability, 'unavailable');
    assert.match(result.text, /原帖文字未提供/); assert.match(result.text, /未识别出清晰文字/);
});

test('rejects assets outside archive, invalid duration, and oversized extraction before sending images', async t => {
    const f = await fixture(t);
    const outside = path.join(f.root, 'outside.mp4'); await fs.writeFile(outside, 'outside');
    await fs.symlink(outside, path.join(f.video.assetDir, 'escape.mp4'));
    await assert.rejects(analyzeArchivedVideo({ ...f.video, videoPath: 'escape.mp4' }, f.options, f.adapters), { code: 'VIDEO_VISION_INPUT' });
    await assert.rejects(analyzeArchivedVideo(f.video, f.options, { ...f.adapters, probe: async () => NaN }), { code: 'VIDEO_VISION_MEDIA' });
    await assert.rejects(analyzeArchivedVideo(f.video, f.options, { ...f.adapters, extractFrame: async () => Buffer.alloc(0) }), { code: 'VIDEO_VISION_FRAMES' });
    assert.equal(f.counts().chats, 0);
});


test('uses explicit originalPost evidence in preference to a fallback description', async t => {
    const f = await fixture(t);
    const originalPost = { text: '完整原帖\n第二行', sourceUrl: f.video.sourceUrl, source: 'web-post' };
    const result = await analyzeArchivedVideo({ ...f.video, originalPost }, f.options, f.adapters);
    assert.deepEqual(result.originalPost, originalPost);
    assert.equal(result.contentSources[0].text, originalPost.text);
    assert.equal(result.contentSources[0].extraction, 'web-post');
    assert.ok(result.text.includes(originalPost.text));
    assert.ok(!result.text.includes(f.video.description));
});

test('provider errors retain sanitized diagnostics and explicit bounded-retry classification', async t => {
    const f = await fixture(t);
    const cases = [
        [{ status: 503 }, true], [{ status: 429 }, true],
        [{ status: 401 }, false], [{ status: 403, name: 'APIConnectionError' }, false],
        [{ name: 'APIConnectionError' }, true], [{ name: 'APIConnectionTimeoutError' }, true],
        [{ code: 'ECONNRESET' }, true], [{ cause: Object.assign(new Error('socket'), { code: 'ETIMEDOUT' }) }, true],
        [{ code: 'LLM_NOT_CONFIGURED', retryable: false }, false],
        [{ status: 503, code: 'EXPLICIT_TERMINAL', retryable: false }, false],
        [{ status: 400 }, false],
    ];
    for (const [details, retryable] of cases) {
        const error = Object.assign(new Error('provider rejected test-secret'), details);
        await assert.rejects(analyzeArchivedVideo(f.video, f.options, { ...f.adapters, chat: async () => { throw error; } }), caught => {
            assert.equal(caught.retryable, retryable, JSON.stringify(details));
            assert.equal(caught.code, details.code || 'VIDEO_VISION_PROVIDER');
            assert.equal(caught.message, 'provider rejected [REDACTED]');
            assert.equal(caught.status, details.status);
            return true;
        });
    }
    assert.equal(await fs.stat(path.join(f.root, 'video-vision')).catch(() => null), null);
});

test('resolveMediaBinary falls back to known bin dirs when PATH omits Homebrew', async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kc-bin-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const bin = path.join(dir, 'ffprobe-test-bin');
    await fs.writeFile(bin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    assert.equal(
        resolveMediaBinary('ffprobe-test-bin', { env: { PATH: '/nonexistent' }, fallbackDirs: [dir] }),
        bin,
    );
    assert.equal(
        resolveMediaBinary('definitely-missing-media-bin', { env: { PATH: '/nonexistent' }, fallbackDirs: [dir] }),
        'definitely-missing-media-bin',
    );
    assert.equal(resolveMediaBinary(bin, { env: { PATH: '' }, fallbackDirs: [] }), bin);
});
