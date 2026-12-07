import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createKnowledgeService, normalizeKnowledgeError } from './knowledge-service.js';
import { resolveRuntimeConfig } from './runtime-config.js';
import Database from './database.js';
import HttpRemoteDatabase from './http-database.js';
import { startServer } from './server.js';

test('service retrieval bounds and selected exports work through real remote API', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-service '));
    const dbPath = path.join(dir, 'articles.db'); const db = new Database(dbPath);
    await db.connect();
    await db.addRecord({ id: 'a', title: '中文笔记', content: '0123456789', summary: 'hello', source_url: 'https://example.com/a' });
    await db.addRecord({ id: 'b', title: 'Second' });
    await db.close();
    const server = await startServer({ port: 0, host: '127.0.0.1', dbPath, apiToken: 'test-token' });
    t.after(async () => { await new Promise(resolve => server.close(resolve)); fs.rmSync(dir, { recursive: true, force: true }); });
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const config = resolveRuntimeConfig({ dataDir: dir, remote: { enabled: true, baseUrl, token: 'test-token' } }, {});
    const service = createKnowledgeService(config);
    const article = await service.get({ id: 'a', contentOffset: 3, contentLimit: 4 });
    assert.equal(article.content, '3456'); assert.equal(article.nextContentOffset, 7);
    assert.equal((await service.get({ id: 'a', contentLimit: 0 })).content, '');
    assert.equal((await service.get({ id: 'a', contentLimit: 0 })).nextContentOffset, null);
    await assert.rejects(service.list({ source: 'unknown' }), { code: 'INVALID_INPUT' });
    assert.deepEqual((await service.list({ source: 'douyin' })).data, []);
    assert.equal((await service.search({ keyword: '中文' })).data[0].id, 'a');
    assert.equal('content' in (await service.list()).data[0], false);
    const exported = await service.export({ ids: ['a'], format: 'json' });
    assert.deepEqual(JSON.parse(fs.readFileSync(exported.outputPath)).map(x => x.id), ['a']);
    await assert.rejects(service.export({ ids: ['missing'], format: 'md' }), { code: 'NOT_FOUND' });
    const denied = await fetch(`${baseUrl}/api/v1/articles/a.json`, { method: 'PATCH', body: JSON.stringify({ title: 'bad' }) });
    assert.equal(denied.status, 401);
    const remote = new HttpRemoteDatabase(config.remote);
    await remote.updateRecord('a', { title: 'Updated' });
    assert.equal((await service.get({ id: 'a' })).title, 'Updated');
    assert.equal((await service.stats()).total, 2);
    await service.delete({ id: 'a' });
    await assert.rejects(service.get({ id: 'a' }), { code: 'NOT_FOUND' });
});

test('doctor checks configured optional SDK and hides remote error credentials', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-doctor-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const config = resolveRuntimeConfig({ dataDir: dir, browser: { modulePath: path.join(dir, 'missing-sdk.js') }, remote: { enabled: true, baseUrl: 'http://fixture.invalid', token: 'sentinel-private-token', fetch: async () => { throw new Error('sentinel-private-token'); } } }, {});
    const result = await createKnowledgeService(config).doctor();
    assert.equal(result.browser.installed, false);
    assert.equal(result.store.available, false);
    assert.equal(JSON.stringify(result).includes('sentinel-private-token'), false);
});

test('normalizeKnowledgeError preserves fallback code for untagged timeout and connection errors', () => {
    const scrapeTimeout = normalizeKnowledgeError(new Error('等待标签页加载超时'), 'COLLECT_FAILED');
    assert.equal(scrapeTimeout.code, 'COLLECT_FAILED');
    assert.equal(scrapeTimeout.retryable, true);

    const exportFailure = normalizeKnowledgeError(new Error('fetch failed'), 'EXPORT_FAILED');
    assert.equal(exportFailure.code, 'EXPORT_FAILED');
    assert.equal(exportFailure.retryable, true);

    const storeTimeout = normalizeKnowledgeError(new Error('connect ECONNREFUSED'), 'STORE_UNAVAILABLE');
    assert.equal(storeTimeout.code, 'STORE_UNAVAILABLE');
    assert.equal(storeTimeout.retryable, true);
});
