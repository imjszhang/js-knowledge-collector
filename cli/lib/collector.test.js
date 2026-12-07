import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { collect } from './collector.js';
import Database from './database.js';
import { resolveScrapePaths } from './scraper.js';
import { resolveFilePath } from './file-path.js';

const exec = promisify(execFile);
async function setup(t) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'collector portability '));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const file = path.join(dir, '中文 # article.md');
    await fs.writeFile(file, '---\ntitle: 初始标题\n---\n这是一段足够长的正文，用于验证本地收集、摘要生成和持久化数据。');
    return { dir, file, options: { dbPath: path.join(dir, 'data.db'), workDir: path.join(dir, 'cache'), remote: { enabled: false } } };
}
async function row(options, id) {
    const db = new Database(options.dbPath); await db.connect();
    try { return await db.getRecord(id); } finally { await db.close(); }
}
async function server(t, handler) {
    const instance = http.createServer(handler);
    await new Promise((resolve) => instance.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise((resolve) => { instance.closeAllConnections(); instance.close(resolve); }));
    return `http://127.0.0.1:${instance.address().port}`;
}

test('local collection persists outside repo, skips summary and refreshes changed files without duplicate records', async (t) => {
    const { file, options } = await setup(t);
    assert.equal(resolveFilePath(pathToFileURL(file).href), file);
    const first = await collect(pathToFileURL(file).href, { ...options, noSummary: true });
    assert.equal(first.summaryStatus, 'skipped');
    assert.equal(first.cacheHit, false);
    assert.equal(first.existed, false);
    assert.ok(first.scrapeOutputPath.startsWith(options.workDir + path.sep));
    assert.match((await row(options, first.record_id)).content, /足够长/);
    const again = await collect(file, { ...options, noSummary: true });
    assert.equal(again.record_id, first.record_id);
    assert.equal(again.cacheHit, true);
    assert.equal(again.existed, true);
    await fs.writeFile(file, '---\ntitle: 更新标题\n---\n已更新的正文包含新的内容，需要替换已入库的记录，不能产生重复文章。');
    const updated = await collect(file, { ...options, force: true, noSummary: true });
    assert.equal(updated.record_id, first.record_id);
    assert.equal(updated.updated, true);
    assert.equal((await row(options, first.record_id)).title, '更新标题');
});

test('summary configuration is per request; reuse, forceSummary, failure preservation and Flomo dedupe', async (t) => {
    const { file, options } = await setup(t);
    let llmCalls = 0;
    let flomoCalls = 0;
    const authorizations = [];
    const models = [];
    const base = await server(t, async (req, res) => {
        let body = ''; for await (const part of req) body += part;
        res.setHeader('content-type', 'application/json');
        if (req.url === '/flomo') { flomoCalls++; res.end(JSON.stringify({ code: 0 })); return; }
        llmCalls++;
        authorizations.push(req.headers.authorization);
        models.push(JSON.parse(body).model);
        res.end(JSON.stringify({ choices: [{ message: { content: `摘要版本 ${llmCalls}` } }] }));
    });
    const llm = { baseURL: `${base}/v1`, apiKey: 'fixture-one', model: 'fixture-model-one', proxy: '' };
    const first = await collect(file, { ...options, llm, flomo: true, flomoApiUrl: `${base}/flomo` });
    assert.equal(first.summaryStatus, 'complete'); assert.equal(first.sentToFlomo, true);
    assert.equal(llmCalls, 3); assert.equal(flomoCalls, 1);
    assert.ok(first.summaryDir.startsWith(options.workDir + path.sep));
    const again = await collect(file, { ...options, llm, flomo: true, flomoApiUrl: `${base}/flomo` });
    assert.equal(again.summaryStatus, 'complete'); assert.equal(llmCalls, 3); assert.equal(flomoCalls, 1);
    assert.ok(again.warnings.some((w) => w.code === 'FLOMO_DUPLICATE_SKIPPED'));
    const forced = await collect(file, { ...options, forceSummary: true, llm: { ...llm, apiKey: 'fixture-two', model: 'fixture-model-two' } });
    assert.equal(forced.cacheHit, true); assert.equal(forced.updated, true); assert.equal(llmCalls, 6);
    assert.deepEqual(authorizations, Array(3).fill('Bearer fixture-one').concat(Array(3).fill('Bearer fixture-two')));
    assert.deepEqual(models, Array(3).fill('fixture-model-one').concat(Array(3).fill('fixture-model-two')));
    assert.equal((await row(options, first.record_id)).summary, '摘要版本 4');
    const failed = await collect(file, { ...options, forceSummary: true, llm: { baseURL: '', apiKey: '' } });
    assert.equal(failed.summaryStatus, 'failed'); assert.equal(failed.hasSummary, true);
    assert.ok(failed.warnings.some((w) => w.code === 'LLM_NOT_CONFIGURED'));
    assert.equal((await row(options, first.record_id)).summary, '摘要版本 4');
});

test('missing LLM still saves a new document and reports summary failure', async (t) => {
    const { file, options } = await setup(t);
    const result = await collect(file, { ...options, llm: { baseURL: '', apiKey: '' } });
    assert.equal(result.status, 'success'); assert.equal(result.summaryStatus, 'failed');
    assert.equal(result.hasSummary, false); assert.match(result.summaryError, /LLM/);
    assert.ok((await row(options, result.record_id)).content);
});

test('plain HTTP mode and cached reads work with a missing optional browser module', async (t) => {
    const { dir, options } = await setup(t);
    let requests = 0;
    const base = await server(t, (_req, res) => {
        requests++; res.setHeader('content-type', 'text/html');
        res.end('<html><head><title>HTTP fixture</title></head><body><article><p>Long enough fixture article content for extraction and collection without an installed browser SDK.</p></article></body></html>');
    });
    const browser = { modulePath: path.join(dir, 'absent-sdk.cjs'), useBrowser: false };
    const first = await collect(`${base}/article`, { ...options, browser, noSummary: true });
    assert.equal(first.title, 'HTTP fixture'); assert.equal(requests, 1);
    const second = await collect(`${base}/article`, { ...options, browser, noSummary: true });
    assert.equal(second.cacheHit, true); assert.equal(requests, 1);
    await assert.rejects(() => collect(`${base}/needs-browser`, { ...options, noSummary: true, browser: { ...browser, useBrowser: true } }), { code: 'BROWSER_UNAVAILABLE' });
});

test('collector import and file parsing need no browser SDK and do not write stdout from another cwd', async (t) => {
    const { dir, file, options } = await setup(t);
    const moduleUrl = new URL('./collector.js', import.meta.url).href;
    const code = `import { collect } from ${JSON.stringify(moduleUrl)}; const result = await collect(${JSON.stringify(file)}, ${JSON.stringify({ ...options, noSummary: true })}); if (!result.record_id) process.exit(1);`;
    const result = await exec(process.execPath, ['--input-type=module', '-e', code], {
        cwd: dir, env: { ...process.env, JS_EYES_MODULE_PATH: path.join(dir, 'missing.cjs') },
    });
    assert.equal(result.stdout, '');
});

test('video cache paths retain historical IDs with injected cache root', () => {
    const dir = path.join(os.tmpdir(), 'video cache');
    assert.equal(resolveScrapePaths('https://www.youtube.com/watch?v=dQw4w9WgXcQ', dir).postDir, path.join(dir, 'scrape', 'youtube', 'dQw4w9WgXcQ'));
    assert.equal(resolveScrapePaths('https://youtu.be/dQw4w9WgXcQ', dir).postDir, path.join(dir, 'scrape', 'youtube', 'dQw4w9WgXcQ'));
    assert.equal(resolveScrapePaths('https://www.bilibili.com/video/BV1234567890', dir).postDir, path.join(dir, 'scrape', 'bilibili', 'BV1234567890'));
});

test('TXT, HTML and PDF parsers use the injected cache root', async (t) => {
    const { dir, options } = await setup(t);
    for (const [name, body, expected] of [
        ['plain.txt', 'A plain text fixture document.', /plain text fixture/],
        ['page.html', '<html><head><title>HTML title</title></head><body><article>Local HTML fixture document.</article></body></html>', /Local HTML fixture/],
    ]) {
        const file = path.join(dir, name); await fs.writeFile(file, body);
        const result = await collect(file, { ...options, noSummary: true });
        assert.match((await row(options, result.record_id)).content, expected);
        assert.ok(result.scrapeOutputPath.startsWith(options.workDir + path.sep));
    }
    const text = 'BT /F1 12 Tf 30 100 Td (PDF fixture document.) Tj ET';
    const objects = [
        '<< /Type /Catalog /Pages 2 0 R >>',
        '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
        '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
        `<< /Length ${Buffer.byteLength(text)} >>\nstream\n${text}\nendstream`,
        '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    ];
    let pdf = '%PDF-1.4\n'; const offsets = [0];
    for (let i = 0; i < objects.length; i++) { offsets.push(Buffer.byteLength(pdf)); pdf += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`; }
    const xref = Buffer.byteLength(pdf);
    pdf += `xref\n0 ${offsets.length}\n0000000000 65535 f \n`;
    pdf += offsets.slice(1).map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('');
    pdf += `trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
    const file = path.join(dir, 'fixture.pdf'); await fs.writeFile(file, pdf);
    const result = await collect(file, { ...options, noSummary: true });
    assert.match((await row(options, result.record_id)).content, /PDF fixture document/);
    assert.ok(result.scrapeOutputPath.startsWith(options.workDir + path.sep));
});


// Minimal DOCX package containing a single paragraph, no personal document data.
test('DOCX parsing persists text under the injected cache root', async (t) => {
    const { dir, options } = await setup(t);
    const file = path.join(dir, 'fixture.docx');
    await fs.writeFile(file, Buffer.from('UEsDBBQAAAAIAFiOLV2sbhJangAAANwAAAATAAAAW0NvbnRlbnRfVHlwZXNdLnhtbF2PsQ7CMBBDf6XKitqrGBhQ24UdGPiBU3JtI5pLlBwF/p4EpA6Mlu1nubu9A6Xq5RZOvZpFwhEg6ZkcpsYH4uyMPjqULOMEAfUdJ4J92x5AexZiqaUw1NBdVorRGqquGOWMjnoFTx8NGK8fLiebTFPV6Vcry73CEBarUaxnWNn8bdZ+HK2mrV9oIXpNKVme3NJsjkPLu4KHoYPvqeEDUEsDBBQAAAAIAFiOLV1hey9DiQAAAPIAAAALAAAAX3JlbHMvLnJlbHONzzsOAiEQBuCrEA6ws1pYGKCy2dZ4AQLDIy6PDBj19lJYrMbCcuaffH9GnHHVPZbcQqyNPdKam+Sh93oEaCZg0m0qFfNIXKGk+xjJQ9Xmqj3Cfp4PQFuDK7E12WIlp8XuOLs8K/5jF+eiwVMxt4S5/6j4uhiyJo9d8nshC/a9ngbLQQn4eFG9AFBLAwQUAAAACABYji1dmg19QX8AAACoAAAAEQAAAHdvcmQvZG9jdW1lbnQueG1sRc4xDsMgDAXQq6AcII46dECUpd27diVAEqQYI0NEevuGVFWXZ1lfX7aq0pHd0McidlxjlvXWLaUkCZDt4tHknpKPRzYRoynHyjNUYpeYrM85xBlXuAzDFdCE2GlV5Uju3WZqcKPox/P+ElPYy8Ze/G72ClrW5NN0+u3D/zf9AVBLAQIUAxQAAAAIAFiOLV2sbhJangAAANwAAAATAAAAAAAAAAAAAACAAQAAAABbQ29udGVudF9UeXBlc10ueG1sUEsBAhQDFAAAAAgAWI4tXWF7L0OJAAAA8gAAAAsAAAAAAAAAAAAAAIABzwAAAF9yZWxzLy5yZWxzUEsBAhQDFAAAAAgAWI4tXZoNfUF/AAAAqAAAABEAAAAAAAAAAAAAAIABgQEAAHdvcmQvZG9jdW1lbnQueG1sUEsFBgAAAAADAAMAuQAAAC8CAAAAAA==', 'base64'));
    const result = await collect(file, { ...options, noSummary: true });
    assert.match((await row(options, result.record_id)).content, /DOCX fixture document/);
    assert.ok(result.scrapeOutputPath.startsWith(options.workDir + path.sep));
});

test('remote authentication and invalid writes fail without retries', async (t) => {
    const { file, options } = await setup(t);
    const base = await server(t, (req, res) => {
        res.setHeader('content-type', 'application/json');
        if (req.headers.authorization === 'Bearer invalid') { res.writeHead(401); res.end(JSON.stringify({ message: 'unauthorized' })); return; }
        if (req.method === 'POST') { res.writeHead(400); res.end(JSON.stringify({ message: 'invalid schema' })); return; }
        res.end(JSON.stringify({ status: 'success', data: [] }));
    });
    await assert.rejects(() => collect(file, { ...options, noSummary: true, remote: { enabled: true, baseUrl: base, token: 'invalid', proxy: '' } }), { code: 'AUTH_FAILED', retryable: false });
    await assert.rejects(() => collect(file, { ...options, noSummary: true, remote: { enabled: true, baseUrl: base, token: 'valid', proxy: '' } }), { code: 'STORE_INVALID_REQUEST', retryable: false });
});

test('LLM provider credential echoes are absent from returned results and stderr', async (t) => {
    const { dir, file, options } = await setup(t);
    const sentinel = 'SYNTHETIC_PROVIDER_SECRET_SENTINEL';
    const base = await server(t, (_req, res) => {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: `Incorrect API key provided: ${sentinel}`, type: 'authentication_error', code: 'invalid_api_key' } }));
    });
    const moduleUrl = new URL('./collector.js', import.meta.url).href;
    const input = { ...options, llm: { baseURL: `${base}/v1`, apiKey: sentinel, proxy: '' } };
    const code = `import { collect } from ${JSON.stringify(moduleUrl)}; const result = await collect(${JSON.stringify(file)}, ${JSON.stringify(input)}); process.stdout.write(JSON.stringify(result));`;
    const result = await exec(process.execPath, ['--input-type=module', '-e', code], { cwd: dir });
    assert.ok(!result.stdout.includes(sentinel)); assert.ok(!result.stderr.includes(sentinel));
    const data = JSON.parse(result.stdout);
    assert.equal(data.summaryStatus, 'failed'); assert.ok(data.record_id);
    assert.match(data.summaryError, /REDACTED/);
});

test('browser scrape timeouts and failures classify as SCRAPE_TIMEOUT and SCRAPE_FAILED instead of STORE_UNAVAILABLE', async (t) => {
    const { dir, options } = await setup(t);
    const sdkPath = path.join(dir, 'fake-browser-sdk.cjs');
    await fs.writeFile(sdkPath, `
        class BrowserAutomation {
            async getCookiesByDomain() { return { status: 'success', cookies: [] }; }
            async getTabs() { return { tabs: [] }; }
            async openUrl(url) {
                if (url.includes('/slow')) throw new Error('等待标签页加载超时');
                throw new Error('scrape failed');
            }
            disconnect() {}
        }
        module.exports = { BrowserAutomation };
    `);
    await assert.rejects(
        () => collect('https://example.com/slow', { ...options, noSummary: true, browser: { modulePath: sdkPath, useBrowser: true } }),
        (err) => err.code === 'SCRAPE_TIMEOUT' && err.retryable === true,
    );
    await assert.rejects(
        () => collect('https://example.com/broken', { ...options, noSummary: true, browser: { modulePath: sdkPath, useBrowser: true } }),
        (err) => err.code === 'SCRAPE_FAILED' && err.retryable === true,
    );
});
