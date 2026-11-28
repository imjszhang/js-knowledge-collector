import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { sendToFlomo } from './flomo.js';
import { createKnowledgeService } from './knowledge-service.js';
import Database from './database.js';
import { JobStore } from './job-store.js';
import { runWorker } from './job-worker.js';

async function endpoint(t, handler) {
    const server = http.createServer(handler);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
    return `http://127.0.0.1:${server.address().port}`;
}

test('Flomo requires business acknowledgment rather than HTTP success alone', async t => {
    const url = await endpoint(t, async (req, res) => {
        for await (const _chunk of req) { /* Drain the request. */ }
        if (req.url === '/invalid') res.end('not json');
        else if (req.url === '/rejected') res.end(JSON.stringify({ code: -1, message: '拒绝' }));
        else if (req.url === '/missing') res.end(JSON.stringify({ success: true }));
        else { res.statusCode = 503; res.end('private provider diagnostics'); }
    });
    await assert.rejects(sendToFlomo('fixture', { apiUrl: `${url}/invalid` }), { code: 'FLOMO_RESPONSE_UNCERTAIN' });
    await assert.rejects(sendToFlomo('fixture', { apiUrl: `${url}/missing` }), { code: 'FLOMO_RESPONSE_UNCERTAIN' });
    await assert.rejects(sendToFlomo('fixture', { apiUrl: `${url}/rejected` }), { code: 'FLOMO_REJECTED' });
    await assert.rejects(sendToFlomo('fixture', { apiUrl: `${url}/unavailable` }), error => {
        assert.equal(error.code, 'FLOMO_HTTP_ERROR');
        assert.equal(error.message.includes('private provider diagnostics'), false);
        return true;
    });
});

test('real service delivery persists a bounded receipt through the existing worker checkpoint', async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'flomo-receipt-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const dbPath = path.join(dir, 'articles.db');
    const db = new Database(dbPath);
    await db.connect();
    await db.addRecord({ id: 'article', title: 'receipt', summary: 'fixture summary' });
    await db.close();
    let sends = 0;
    const url = await endpoint(t, async (req, res) => {
        for await (const _chunk of req) { /* Drain the request. */ }
        sends++;
        res.end(JSON.stringify({ code: 0, message: '已记录', data: { memo_id: 'memo-fixture', content: 'private text', access_token: 'private-token' } }));
    });
    const config = { dbPath, jobsDbPath: path.join(dir, 'jobs.db'), remote: { enabled: false }, flomo: { apiUrl: url }, worker: { leaseMs: 30000 } };
    const service = createKnowledgeService(config);
    const store = await new JobStore(config.jobsDbPath).connect();
    t.after(() => store.close());
    const { job } = await store.enqueue({ url: 'https://example.com/receipt', flomo: true });
    await runWorker({ config, once: true, collect: async () => ({ record_id: 'article' }), sendFlomo: input => service.sendFlomo(input) });
    const saved = await store.get(job.id);
    assert.equal(saved.flomoStatus, 'sent');
    assert.equal(saved.result.flomoReceipt.code, 0);
    assert.equal(saved.result.flomoReceipt.httpStatus, 200);
    assert.equal(saved.result.flomoReceipt.message, '已记录');
    assert.equal(saved.result.flomoReceipt.memoId, 'memo-fixture');
    assert.ok(Date.parse(saved.result.flomoReceipt.receivedAt));
    assert.equal(JSON.stringify(saved.result).includes('private-token'), false);
    assert.equal(JSON.stringify(saved.result).includes('private text'), false);
    await runWorker({ config, once: true });
    assert.equal(sends, 1);
});
