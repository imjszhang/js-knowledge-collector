import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { summarize } from './summarizer.js';

test('all summary stages retain original-post, OCR and visual sources and request deepseek-flash low', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'knowledge-summary-sources-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const requests = [];
    const replies = ['概要结果', '摘要结果', '推荐结果'];
    const server = http.createServer(async (req, res) => {
        let body = ''; for await (const chunk of req) body += chunk;
        requests.push({ method: req.method, url: req.url, ...JSON.parse(body) });
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ choices: [{ message: { content: replies[requests.length - 1] }, finish_reason: 'stop' }] }));
    });
    t.after(() => new Promise(resolve => server.close(resolve)));
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
    });
    const content = [
        '视频状态：视频已归档、无可信转写。',
        '## 原帖文字（来源：原帖，作者陈述）\n原帖独有陈述：这段演示声称可以离线工作。',
        '## 画面文字识别（来源：抽样帧 OCR，可能有误）\n[00:00.00，帧 0]\n画面独有文字：OFFLINE MODE',
        '## 视觉总结（模型生成：deepseek-flash）\n视觉独有观察：屏幕中央显示蓝色状态面板。',
    ].join('\n\n');
    const scrapeOutputPath = path.join(root, 'scrape.json');
    await fs.writeFile(scrapeOutputPath, JSON.stringify({ data: {
        title: '来源标注回归视频', source_url: 'https://example.com/source-video', content,
        content_sources: [{ kind: 'original_post' }, { kind: 'frame_ocr' }, { kind: 'visual_summary' }],
        // Deliberately coexist with old subtitle data: provenance-aware content must win.
        subtitles: { zh: '旧字幕独有文字：这不是该视频可信的语音转写。' },
    } }));
    const result = await summarize(scrapeOutputPath, { workDir: root, llm: {
        baseURL: `http://127.0.0.1:${server.address().port}/v1`, apiKey: 'local-test-key',
        model: 'deepseek-flash', reasoningEffort: 'low', proxy: '',
    } });
    assert.equal(requests.length, 3);
    for (const [index, request] of requests.entries()) {
        assert.equal(request.method, 'POST');
        assert.equal(request.url, '/v1/chat/completions');
        assert.equal(request.model, 'deepseek-flash');
        assert.equal(request.reasoning_effort, 'low');
        assert.match(request.messages[0].content, /保留各自来源与不确定性/);
        assert.match(request.messages[0].content, /不将画面文字或视觉推断写成语音转写/);
        assert.ok(request.messages[1].content.includes(content), `stage ${index + 1} must receive all labeled source content`);
        assert.match(request.messages[1].content, /原文链接: https:\/\/example.com\/source-video/);
        assert.doesNotMatch(request.messages[1].content, /旧字幕独有文字/);
    }
    for (const [index, key] of ['summary', 'digest', 'recommendation'].entries()) {
        assert.equal(result[key], replies[index]);
        assert.equal(await fs.readFile(path.join(result.summaryDir, `${key}.txt`), 'utf8'), replies[index]);
    }
});
