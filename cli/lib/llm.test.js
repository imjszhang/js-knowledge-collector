import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { chat, chatMessages } from './llm.js';

test('text and multimodal calls preserve explicit reasoning effort, including none', async t => {
    const requests = [];
    const server = http.createServer(async (req, res) => {
        let body = ''; for await (const chunk of req) body += chunk;
        requests.push(JSON.parse(body));
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] }));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    const options = { baseURL: `http://127.0.0.1:${server.address().port}/v1`, apiKey: 'test-key', model: 'deepseek-flash', proxy: '' };
    await chat('system', 'question', { ...options, reasoningEffort: 'low' });
    const content = [{ type: 'text', text: 'Read image' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,dGVzdA==' } }];
    await chatMessages([{ role: 'user', content }], { ...options, reasoningEffort: 'none' });
    await chat('system', 'question', options);
    assert.equal(requests[0].reasoning_effort, 'low');
    assert.equal(requests[1].reasoning_effort, 'none');
    assert.deepEqual(requests[1].messages[0].content, content);
    assert.equal(Object.hasOwn(requests[2], 'reasoning_effort'), false);
});

test('text and visual callers reject truncated output instead of saving a partial result', async t => {
    const server = http.createServer((req, res) => {
        req.resume();
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ choices: [{ message: { content: 'incomplete' }, finish_reason: 'length' }] }));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    const options = { baseURL: `http://127.0.0.1:${server.address().port}/v1`, apiKey: 'test-key', model: 'deepseek-flash', proxy: '' };
    await assert.rejects(() => chat('system', 'question', options), { code: 'LLM_OUTPUT_TRUNCATED', retryable: false });
    await assert.rejects(() => chatMessages([{ role: 'user', content: 'question' }], options), { code: 'LLM_OUTPUT_TRUNCATED', retryable: false });
});
