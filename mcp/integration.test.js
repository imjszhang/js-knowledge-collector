import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import http from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import Database from '../cli/lib/database.js';
import { startServer } from '../cli/lib/server.js';

const execFileAsync = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const serverPath = path.join(root, 'mcp', 'server.js');
const cliPath = path.join(root, 'cli', 'knowledge.js');
const childEnv = () => Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(KNOWLEDGE_|REMOTE_DB_|LLM_|FLOMO_|DB_PATH$)/.test(key)));

test('scheduled bulk intake stays queued, supports editing, and freezes completed results through CLI and MCP', async t => {
    const f = await fixture(t);
    const conf = JSON.parse(await fs.readFile(f.configPath, 'utf8'));
    await fs.writeFile(f.configPath, JSON.stringify({ ...conf, worker: { mode: 'scheduled' }, schedule: { enabled: false } }));
    const { client } = await connect(t, f);
    const request = { requestId: 'message-1', items: [{ path: f.articlePath, noSummary: true, tags: ['test'], note: 'preserve' }] };
    const submitted = await call(client, 'knowledge_enqueue_many', request);
    const jobId = submitted.jobs[0].job.id;
    assert.equal(submitted.jobs[0].job.status, 'pending');
    assert.equal(submitted.mode, 'scheduled');
    assert.equal((await call(client, 'knowledge_queue_status')).counts.pending, 1);
    assert.equal((await call(client, 'knowledge_list')).totalItems, 0);
    await call(client, 'knowledge_queue_update', { id: jobId, changes: { note: 'reviewed', priority: true } });
    const queued = await call(client, 'knowledge_queue_list', { status: 'pending' });
    assert.equal(queued.data[0].input.note, 'reviewed');
    const batchProcess = await execFileAsync(process.execPath, [path.join(root, 'cli/batch.js'), '--config', f.configPath], { cwd: f.directory, env: childEnv() });
    const batch = JSON.parse(batchProcess.stdout).data.batch;
    assert.equal(batch.status, 'completed');
    assert.equal(batch.stats.succeeded, 1);
    const replay = await call(client, 'knowledge_enqueue_many', request);
    assert.equal(replay.replayed, true);
    assert.equal(replay.jobs[0].job.id, jobId);
    assert.equal((await call(client, 'knowledge_batch_status', { id: batch.id })).batch.items[0].job.input.note, 'reviewed');
    assert.equal((await call(client, 'knowledge_queue_status')).counts.pending, 0);
    assert.equal((await call(client, 'knowledge_list')).totalItems, 1);
    await assert.rejects(execFileAsync(process.execPath, [path.join(root, 'cli/worker.js'), '--config', f.configPath, '--once'], { env: childEnv() }), /Scheduled mode/);
    for (const items of [{}, [null], [{ path: 123 }]]) {
        await assert.rejects(execFileAsync(process.execPath, [cliPath, 'enqueue-many', '--json', JSON.stringify({ items, requestId: 'invalid' }), '--config', f.configPath], { env: childEnv() }), error => {
            assert.equal(JSON.parse(error.stdout).error.code, 'INVALID_INPUT');
            return true;
        });
    }
});

async function fixture(t) {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'knowledge MCP 中文 '));
    t.after(() => fs.rm(directory, { recursive: true, force: true }));
    const configPath = path.join(directory, 'config.json');
    await fs.writeFile(configPath, JSON.stringify({ dataDir: path.join(directory, 'data'), remote: { enabled: false } }));
    const articlePath = path.join(directory, '测试文章.md');
    await fs.writeFile(articlePath, '---\ntitle: MCP integration knowledge\n---\n\nThis fixture explains persistent knowledge collection.\nSecond paragraph.\n');
    return { directory, configPath, articlePath };
}

async function connect(t, fixture) {
    const transport = new StdioClientTransport({
        command: process.execPath,
        args: [serverPath, '--config', fixture.configPath],
        cwd: fixture.directory,
        stderr: 'pipe',
        env: childEnv(),
    });
    const client = new Client({ name: 'knowledge-integration-test', version: '1.0.0' });
    let stderr = '';
    transport.stderr?.on('data', chunk => { stderr += chunk.toString(); });
    await client.connect(transport);
    t.after(() => client.close());
    return { client, stderr: () => stderr };
}

async function call(client, name, args = {}) {
    const result = await client.callTool({ name, arguments: args });
    assert.equal(result.isError, undefined, result.content?.[0]?.text);
    assert.equal(result.structuredContent?.ok, true, JSON.stringify(result));
    assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
    return result.structuredContent.data;
}

test('stdio SDK client discovers tools and completes the knowledge lifecycle from arbitrary cwd', { timeout: 30000 }, async t => {
    const f = await fixture(t);
    const { client, stderr } = await connect(t, f);
    const { tools } = await client.listTools();
    const names = tools.map(tool => tool.name).sort();
    assert.deepEqual(names, [
        'knowledge_batch_list', 'knowledge_batch_status',
        'knowledge_collect', 'knowledge_delete', 'knowledge_doctor', 'knowledge_enqueue', 'knowledge_export',
        'knowledge_enqueue_many', 'knowledge_get', 'knowledge_job_status', 'knowledge_list', 'knowledge_queue_status', 'knowledge_search', 'knowledge_stats',
        'knowledge_queue_list', 'knowledge_queue_update', 'knowledge_queue_cancel', 'knowledge_queue_review',
    ].sort());
    assert.equal(tools.find(tool => tool.name === 'knowledge_delete').annotations.destructiveHint, true);
    assert.equal(tools.find(tool => tool.name === 'knowledge_search').annotations.readOnlyHint, true);
    assert.equal(tools.find(tool => tool.name === 'knowledge_collect').annotations.openWorldHint, true);
    assert.equal(tools.find(tool => tool.name === 'knowledge_export').annotations.readOnlyHint, false);
    const invalid = await client.callTool({ name: 'knowledge_collect', arguments: { path: f.articlePath, noSummary: true, unexpected: true } });
    assert.equal(invalid.isError, true);
    assert.equal((await call(client, 'knowledge_list')).totalItems, 0);

    const collected = await call(client, 'knowledge_collect', { path: f.articlePath, noSummary: true });
    const articleId = collected.articleId || collected.id || collected.record_id;
    assert.ok(articleId, JSON.stringify(collected));
    const duplicate = await call(client, 'knowledge_collect', { path: f.articlePath, noSummary: true });
    assert.equal(duplicate.articleId || duplicate.id || duplicate.record_id, articleId);
    assert.equal((await call(client, 'knowledge_list')).totalItems, 1);

    const found = await call(client, 'knowledge_search', { keyword: 'MCP integration' });
    assert.equal(found.totalItems, 1);
    assert.equal(found.data[0].id, articleId);
    assert.equal(found.data[0].content, undefined);
    const first = await call(client, 'knowledge_get', { id: articleId, contentLimit: 12 });
    assert.equal(first.content.length, 12);
    assert.equal(first.contentTruncated, true);
    assert.equal(first.nextContentOffset, 12);
    const rest = await call(client, 'knowledge_get', { id: articleId, contentOffset: first.nextContentOffset });
    assert.equal(rest.contentTruncated, false);
    assert.match(first.content + rest.content, /persistent knowledge/);

    const outputDir = path.join(f.directory, '导出 files');
    const exported = await call(client, 'knowledge_export', { ids: [articleId], format: 'md', outputDir });
    assert.ok(exported, 'export returns an explicit result');
    const markdown = (await fs.readdir(outputDir, { recursive: true })).filter(file => file.endsWith('.md'));
    assert.ok(markdown.length > 0, JSON.stringify(exported));
    assert.match(await fs.readFile(path.join(outputDir, markdown[0]), 'utf8'), /persistent knowledge/);
    await call(client, 'knowledge_stats');
    await call(client, 'knowledge_doctor');
    await call(client, 'knowledge_delete', { id: articleId });
    assert.equal((await call(client, 'knowledge_list')).totalItems, 0);
    const missing = await client.callTool({ name: 'knowledge_get', arguments: { id: articleId } });
    assert.equal(missing.isError, true);
    assert.equal(missing.structuredContent.error.code, 'NOT_FOUND');
    assert.match(stderr(), /收集文件|保存到数据库|已保存/);
});

test('enqueue exposes a persisted pending job and absence of a worker without claiming completion', { timeout: 30000 }, async t => {
    const f = await fixture(t);
    const { client } = await connect(t, f);
    const queued = await call(client, 'knowledge_enqueue', { path: f.articlePath, noSummary: true, maxAttempts: 2 });
    assert.ok(queued.job.id);
    assert.equal(queued.job.status, 'pending');
    assert.equal(queued.worker.running, false);
    assert.match(queued.message, /no worker/);
    const duplicate = await call(client, 'knowledge_enqueue', { path: f.articlePath, noSummary: true, maxAttempts: 2 });
    assert.equal(duplicate.job.id, queued.job.id);
    assert.equal(duplicate.deduplicated, true);
    const status = await call(client, 'knowledge_job_status', { id: queued.job.id });
    assert.equal(status.job.status, 'pending');
    assert.equal(status.job.maxAttempts, 2);
    assert.equal((await call(client, 'knowledge_list')).totalItems, 0);
    const missing = await client.callTool({ name: 'knowledge_job_status', arguments: { id: 'missing-job' } });
    assert.equal(missing.structuredContent.error.code, 'NOT_FOUND');
    await execFileAsync(process.execPath, [path.join(root, 'cli/worker.js'), '--once', '--config', f.configPath], { cwd: f.directory, env: childEnv() });
    const finished = await call(client, 'knowledge_job_status', { id: queued.job.id });
    assert.equal(finished.job.status, 'succeeded');
    assert.ok(finished.job.result.record_id);
    assert.equal(finished.worker.running, false);
    assert.equal((await call(client, 'knowledge_list')).totalItems, 1);
});

test('machine CLI outputs exactly one JSON object and reports invalid arguments through exit status', { timeout: 30000 }, async t => {
    const f = await fixture(t);
    const run = args => execFileAsync(process.execPath, [cliPath, ...args, '--config', f.configPath], {
        cwd: f.directory, env: childEnv(),
    });
    const collected = await run(['collect', f.articlePath, '--no-summary']);
    assert.equal(collected.stdout.trim().split('\n').length, 1);
    assert.equal(JSON.parse(collected.stdout).ok, true);
    const found = await run(['search', '--json', '{"keyword":"MCP integration","perPage":1}']);
    assert.equal(JSON.parse(found.stdout).data.totalItems, 1);
    await assert.rejects(run(['list', '--per-page', '101']), error => {
        assert.equal(error.code, 1);
        const envelope = JSON.parse(error.stdout);
        assert.equal(envelope.ok, false);
        assert.equal(envelope.error.code, 'INVALID_INPUT');
        return true;
    });
});

test('MCP collects a real HTTP page without browser or LLM and reports saved source', { timeout: 30000 }, async t => {
    const f = await fixture(t);
    const httpServer = http.createServer((_request, response) => {
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        response.end('<html><head><title>HTTP MCP fixture</title></head><body><article><h1>HTTP MCP fixture</h1><p>Web collection through the complete MCP protocol stores this article body.</p></article></body></html>');
    });
    await new Promise(resolve => httpServer.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => httpServer.close(resolve)));
    const url = `http://127.0.0.1:${httpServer.address().port}/article`;
    const { client } = await connect(t, f);
    const collected = await call(client, 'knowledge_collect', { url, noSummary: true, useBrowser: false });
    assert.ok(collected.record_id);
    const found = await call(client, 'knowledge_search', { sourceUrl: url });
    assert.equal(found.totalItems, 1);
    const article = await call(client, 'knowledge_get', { id: collected.record_id });
    assert.match(article.content, /complete MCP protocol/);
});

test('MCP uses the existing authenticated HTTP knowledge API for collect, search, export and deletion', { timeout: 30000 }, async t => {
    const f = await fixture(t);
    const dbPath = path.join(f.directory, 'remote-service.db');
    const seed = new Database(dbPath);
    await seed.connect();
    await seed.close();
    const listeners = { SIGINT: process.listeners('SIGINT'), SIGTERM: process.listeners('SIGTERM') };
    const server = await startServer({ dbPath, host: '127.0.0.1', port: 0, apiToken: 'integration-token', remote: { enabled: false } });
    t.after(async () => {
        await new Promise(resolve => server.close(resolve));
        for (const signal of ['SIGINT', 'SIGTERM']) {
            for (const listener of process.listeners(signal)) if (!listeners[signal].includes(listener)) process.removeListener(signal, listener);
        }
    });
    await fs.writeFile(f.configPath, JSON.stringify({ dataDir: path.join(f.directory, 'client-data'), remote: {
        enabled: true, baseUrl: `http://127.0.0.1:${server.address().port}`, token: 'integration-token', proxy: '',
    } }));
    const { client } = await connect(t, f);
    const listedTools = await client.listTools();
    assert.equal(listedTools.tools.find(tool => tool.name === 'knowledge_search').annotations.openWorldHint, true);
    const collected = await call(client, 'knowledge_collect', { path: f.articlePath, noSummary: true });
    const found = await call(client, 'knowledge_search', { keyword: 'MCP integration' });
    assert.equal(found.totalItems, 1);
    assert.equal(found.data[0].id, collected.record_id);
    assert.equal((await call(client, 'knowledge_stats')).mode, 'remote');
    const exported = await call(client, 'knowledge_export', { ids: [collected.record_id], format: 'json' });
    const file = exported.outputPath || exported.outputPaths?.[0];
    assert.ok(path.isAbsolute(file));
    assert.match(await fs.readFile(file, 'utf8'), /persistent knowledge/);
    await call(client, 'knowledge_delete', { id: collected.record_id });
    assert.equal((await call(client, 'knowledge_list')).totalItems, 0);
    assert.equal(await fs.stat(path.join(f.directory, 'client-data/data.db')).catch(() => null), null, 'Remote operations never silently create a local knowledge database');
});
