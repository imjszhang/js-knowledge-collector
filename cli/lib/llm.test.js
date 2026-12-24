import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chat, chatMessages, isLlmConfigured } from './llm.js';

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

async function createFakeCodex(t) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kc-fake-codex-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const recordPath = path.join(dir, 'invocations.jsonl');
    const scriptPath = path.join(dir, 'codex');
    const script = `#!${process.execPath}
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const recordPath = process.env.FAKE_CODEX_RECORD;
const mode = process.env.FAKE_CODEX_MODE || 'ok';
let stdin = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) stdin += chunk;

let outPath = null;
let workDir = null;
const images = [];
for (let i = 0; i < args.length; i++) {
    if (args[i] === '-o') outPath = args[++i];
    else if (args[i] === '-C') workDir = args[++i];
    else if (args[i] === '-i') {
        const img = args[++i];
        images.push({ path: img, bytes: fs.readFileSync(img).toString('base64') });
    }
}

fs.appendFileSync(recordPath, JSON.stringify({
    args,
    stdin,
    workDir,
    images,
    env: {
        HTTP_PROXY: process.env.HTTP_PROXY ?? null,
        HTTPS_PROXY: process.env.HTTPS_PROXY ?? null,
        CODEX_HOME: process.env.CODEX_HOME ?? null,
    },
}) + '\\n');

if (mode === 'sleep') {
    await new Promise(resolve => setTimeout(resolve, 5000));
    process.exit(0);
}
if (mode === 'fail-auth') {
    process.stderr.write('401 Unauthorized: Not logged in\\n');
    process.exit(1);
}
if (mode === 'fail-rate') {
    process.stderr.write('429 Too Many Requests: rate limit\\n');
    process.exit(1);
}
if (outPath) {
    fs.writeFileSync(outPath, '  codex-reply\\n', 'utf8');
}
`;
    await fs.writeFile(scriptPath, script, { mode: 0o755 });
    await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ type: 'module' }));
    return { scriptPath, recordPath, dir };
}

test('codex provider executes read-only CLI, propagates proxy, attaches images and cleans temp dirs', async t => {
    const fake = await createFakeCodex(t);
    const prevRecord = process.env.FAKE_CODEX_RECORD;
    const prevMode = process.env.FAKE_CODEX_MODE;
    const prevProxy = process.env.HTTP_PROXY;
    t.after(() => {
        if (prevRecord === undefined) delete process.env.FAKE_CODEX_RECORD; else process.env.FAKE_CODEX_RECORD = prevRecord;
        if (prevMode === undefined) delete process.env.FAKE_CODEX_MODE; else process.env.FAKE_CODEX_MODE = prevMode;
        if (prevProxy === undefined) delete process.env.HTTP_PROXY; else process.env.HTTP_PROXY = prevProxy;
    });

    process.env.FAKE_CODEX_RECORD = fake.recordPath;
    process.env.FAKE_CODEX_MODE = 'ok';
    process.env.HTTP_PROXY = 'http://ambient:9999';

    assert.equal(isLlmConfigured({ provider: 'codex', executable: fake.scriptPath }), true);
    assert.equal(isLlmConfigured({ provider: 'codex', executable: path.join(fake.dir, 'missing') }), false);

    const textReply = await chat('sys prompt', 'user question', {
        provider: 'codex',
        executable: fake.scriptPath,
        model: 'gpt-6.2-sol',
        reasoningEffort: 'low',
        proxy: 'http://127.0.0.1:8081',
        codexHome: fake.dir,
    });
    assert.equal(textReply, 'codex-reply');

    const imgReply = await chatMessages([
        { role: 'system', content: 'vision sys' },
        { role: 'user', content: [
            { type: 'text', text: 'frame 0' },
            { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,/9j/4AAQ' } },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw==' } },
        ] },
    ], {
        provider: 'codex',
        executable: fake.scriptPath,
        model: 'gpt-6.2-sol',
        reasoningEffort: 'low',
        proxy: '',
    });
    assert.equal(imgReply, 'codex-reply');

    const records = (await fs.readFile(fake.recordPath, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    assert.equal(records.length, 2);

    const first = records[0];
    assert.ok(first.args.includes('--ephemeral'));
    assert.ok(first.args.includes('--skip-git-repo-check'));
    assert.ok(first.args.includes('--sandbox'));
    assert.ok(first.args.includes('read-only'));
    assert.ok(first.args.includes('--ignore-user-config'));
    assert.ok(first.args.includes('--ignore-rules'));
    assert.ok(first.args.includes('-m'));
    assert.ok(first.args.includes('gpt-6.2-sol'));
    assert.ok(first.args.includes('model_reasoning_effort="low"'));
    assert.equal(first.args.at(-1), '-');
    assert.match(first.stdin, /sys prompt/);
    assert.match(first.stdin, /user question/);
    assert.equal(first.env.HTTP_PROXY, 'http://127.0.0.1:8081');
    assert.equal(first.env.HTTPS_PROXY, 'http://127.0.0.1:8081');
    assert.equal(first.env.CODEX_HOME, fake.dir);
    assert.equal(await fs.stat(first.workDir).catch(() => null), null);

    const second = records[1];
    assert.equal(second.images.length, 2);
    assert.equal(second.images[0].bytes, '/9j/4AAQ');
    assert.equal(second.images[1].bytes, 'iVBORw==');
    assert.match(second.stdin, /\[Attached image 1: image-0\.jpg\]/);
    assert.match(second.stdin, /\[Attached image 2: image-1\.png\]/);
    assert.equal(second.env.HTTP_PROXY, null);
    assert.equal(second.env.HTTPS_PROXY, null);
    assert.equal(await fs.stat(second.workDir).catch(() => null), null);
});

test('codex provider classifies missing executable, exit failure and timeout', async t => {
    const fake = await createFakeCodex(t);
    const prevRecord = process.env.FAKE_CODEX_RECORD;
    const prevMode = process.env.FAKE_CODEX_MODE;
    t.after(() => {
        if (prevRecord === undefined) delete process.env.FAKE_CODEX_RECORD; else process.env.FAKE_CODEX_RECORD = prevRecord;
        if (prevMode === undefined) delete process.env.FAKE_CODEX_MODE; else process.env.FAKE_CODEX_MODE = prevMode;
    });
    process.env.FAKE_CODEX_RECORD = fake.recordPath;

    await assert.rejects(
        () => chat('sys', 'user', { provider: 'codex', executable: path.join(fake.dir, 'nonexistent-codex') }),
        { code: 'LLM_NOT_CONFIGURED', retryable: false },
    );

    process.env.FAKE_CODEX_MODE = 'fail-auth';
    await assert.rejects(
        () => chat('sys', 'user', { provider: 'codex', executable: fake.scriptPath }),
        err => err.code === 'LLM_CODEX_FAILED' && err.retryable === false && /Not logged in/i.test(err.message),
    );

    process.env.FAKE_CODEX_MODE = 'fail-rate';
    await assert.rejects(
        () => chat('sys', 'user', { provider: 'codex', executable: fake.scriptPath }),
        err => err.code === 'LLM_CODEX_FAILED' && err.retryable === true && /429/.test(err.message),
    );

    process.env.FAKE_CODEX_MODE = 'sleep';
    await assert.rejects(
        () => chat('sys', 'user', { provider: 'codex', executable: fake.scriptPath, timeoutMs: 150 }),
        { code: 'ETIMEDOUT', retryable: true },
    );
});
