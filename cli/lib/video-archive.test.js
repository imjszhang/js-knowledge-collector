import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { isVideoInput, prepareVideo } from './video-archive.js';
import { collect } from './collector.js';
import { createKnowledgeService } from './knowledge-service.js';
import Database from './database.js';
import { resolveScrapePaths } from './scraper.js';

const task = { taskId: 'task-1', status: 'succeeded', result: {
    videoId: 'fixture-video', platform: 'youtube', sourceUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    title: '字幕测试', text: '这是完整的视频转写内容，必须保存正文而不能只保存视频介绍。',
    segments: [{ start: 0, end: 12, text: '这是完整的视频转写内容，必须保存正文而不能只保存视频介绍。' }],
    transcriptSource: 'subs', lang: 'zh', assetDir: '/tmp/archive/video-fixture',
} };

test('video routing distinguishes single videos, feeds, X posts and explicit generic inputs', () => {
    for (const source of [
        'https://www.youtube.com/watch?v=dQw4w9WgXcQ', 'https://youtu.be/dQw4w9WgXcQ',
        'https://www.youtube.com/shorts/dQw4w9WgXcQ', 'https://www.youtube.com/live/dQw4w9WgXcQ',
        'https://www.bilibili.com/video/BV1234567890?p=2', 'https://b23.tv/abcdef',
        'https://weixin.qq.com/sph/example', 'https://x.com/example/status/123/video/1',
        'https://media.example/clip.mp4?signature=x', '/tmp/example.mp4', 'file:///tmp/example.mov',
        'https://www.douyin.com/video/123456789', 'https://v.douyin.com/a123/', 'https://www.tiktok.com/@user/video/123',
    ]) assert.equal(isVideoInput(source), true, source);
    for (const source of [
        'https://x.com/example/status/123', 'https://www.youtube.com/@user', 'https://www.douyin.com/user/123',
        'https://www.bilibili.com/read/cv123', 'https://example.com/article', 'https://notyoutube.com/watch?v=id',
        '/tmp/article.txt', 'https://mp.weixin.qq.com/s/article',
    ]) assert.equal(isVideoInput(source), false, source);
    assert.equal(isVideoInput('https://example.com/watch', { video: true }), true);
    assert.equal(isVideoInput('https://x.com/example/status/123', { data: { video_urls: ['https://video.example/a.mp4'] } }), true);
    assert.equal(isVideoInput('https://x.com/example/status/123', { data: { video_urls: [] } }), false);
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
