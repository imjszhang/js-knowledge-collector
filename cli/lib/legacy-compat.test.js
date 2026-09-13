import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import Database from './database.js';
import registerOpenClaw from '../../openclaw-plugin/index.mjs';

const exec = promisify(execFile);
const prefix = '/plugins/js-knowledge';

async function fixture(t, { plugin = true } = {}) {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'knowledge legacy compatibility '));
    t.after(() => fs.rm(directory, { recursive: true, force: true }));
    const dbPath = path.join(directory, 'existing.db');
    const db = new Database(dbPath);
    await db.connect();
    let saved;
    try {
        saved = await db.addRecord({ title: 'Legacy compatibility needle', summary: 'Existing summary',
            content: 'Legacy article full content remains available.', source_url: 'https://example.com/legacy-article' });
    } finally { await db.close(); }
    if (!plugin) return { directory, dbPath, id: saved.record_id };

    // Exercise registration without loading personal .env data or starting the
    // registered daemon/cron callbacks. Host configuration is entirely temporary.
    t.mock.method(dotenv, 'config', () => ({ parsed: {} }));
    const remoteEnabled = process.env.REMOTE_DB_ENABLED;
    process.env.REMOTE_DB_ENABLED = 'false';
    t.after(() => {
        if (remoteEnabled === undefined) delete process.env.REMOTE_DB_ENABLED;
        else process.env.REMOTE_DB_ENABLED = remoteEnabled;
    });
    const tools = new Map(); const routes = new Map(); const services = []; const cliRegistrations = [];
    registerOpenClaw({
        pluginConfig: { dbPath, workspace: directory, apiToken: 'legacy-fixture-token',
            remoteDbEnabled: false, memorySyncEnabled: false, defaultFlomo: false, autoStartServer: false },
        registerTool(tool) { tools.set(tool.name, tool); },
        registerHttpRoute(route) { routes.set(route.path, route); },
        registerService(service) { services.push(service); },
        registerCli(callback) { cliRegistrations.push(callback); },
    });
    return { directory, dbPath, id: saved.record_id, tools, routes, services, cliRegistrations };
}

function resultText(result) {
    return result.content.filter(part => part.type === 'text').map(part => part.text).join('\n');
}

async function request(route, { method = 'GET', url, body, token } = {}) {
    const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
    req.method = method; req.url = url; req.headers = { host: 'legacy-fixture.local', ...(token ? { authorization: `Bearer ${token}` } : {}) };
    const response = { statusCode: null, headers: {}, body: '' };
    const res = {
        writeHead(statusCode, headers) { response.statusCode = statusCode; response.headers = headers; },
        end(body = '') { response.body += body.toString(); },
    };
    await route.handler(req, res);
    return { ...response, json: response.body ? JSON.parse(response.body) : null };
}

test('OpenClaw tools keep querying the existing store and enqueue into their JSONL queue', async (t) => {
    const { directory, tools, services, cliRegistrations, id } = await fixture(t);
    assert.deepEqual(services.map(service => service.id), ['knowledge-collector-server', 'knowledge-memory-sync']);
    assert.equal(cliRegistrations.length, 1);
    assert.equal(tools.size, 7);

    const search = JSON.parse(resultText(await tools.get('knowledge_search').execute('search-call', { keyword: 'needle' })));
    assert.equal(search.totalItems, 1);
    assert.equal(search.data[0].id, id);
    const article = JSON.parse(resultText(await tools.get('knowledge_get').execute('get-call', { id })));
    assert.equal(article.content, 'Legacy article full content remains available.');
    assert.match(resultText(await tools.get('knowledge_stats').execute('stats-call', {})), /文章总数: 1/);

    const target = 'https://example.com/new-openclaw-queue-entry';
    const queued = resultText(await tools.get('knowledge_collect').execute('collect-call', { url: target, noSummary: true, flomo: false }));
    assert.match(queued, /已加入收集队列/);
    const inbox = path.join(directory, '.openclaw', 'link-collector', 'inbox.jsonl');
    const entries = (await fs.readFile(inbox, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    assert.equal(entries.length, 1);
    assert.equal(entries[0].url, target);
    assert.equal(entries[0].status, 'pending');
    assert.equal(entries[0].noSummary, true);
    assert.equal(entries[0].flomo, false);
    const again = resultText(await tools.get('knowledge_collect').execute('duplicate-call', { url: target }));
    assert.match(again, /已在队列中/);
    assert.equal((await fs.readFile(inbox, 'utf8')).trim().split('\n').length, 1);
    const files = await fs.readdir(directory, { recursive: true });
    assert.equal(files.some(name => path.basename(name) === 'jobs.db'), false);
});

test('OpenClaw GET routes still work and PATCH requires a token before updating', async (t) => {
    const { routes, id } = await fixture(t);
    const list = await request(routes.get(`${prefix}/api/v1/articles.json`), { url: `${prefix}/api/v1/articles.json?keyword=needle` });
    assert.equal(list.statusCode, 200);
    assert.equal(list.json.data[0].id, id);
    const detailRoute = routes.get(`${prefix}/api/v1/articles`);
    const url = `${prefix}/api/v1/articles/${id}.json`;
    const rejected = await request(detailRoute, { method: 'PATCH', url, body: { title: 'Unauthorized overwrite' } });
    assert.equal(rejected.statusCode, 401);
    assert.equal((await request(detailRoute, { url })).json.data.title, 'Legacy compatibility needle');
    const updated = await request(detailRoute, { method: 'PATCH', url, token: 'legacy-fixture-token',
        body: { title: 'Updated through OpenClaw', summary: 'Updated summary' } });
    assert.equal(updated.statusCode, 200);
    const after = await request(detailRoute, { url });
    assert.equal(after.statusCode, 200);
    assert.equal(after.json.data.title, 'Updated through OpenClaw');
    assert.equal(after.json.data.summary, 'Updated summary');
    assert.equal(after.json.data.content, 'Legacy article full content remains available.');
    const preflight = await request(detailRoute, { method: 'OPTIONS', url });
    assert.match(preflight.headers['Access-Control-Allow-Methods'], /PATCH/);
});

test('legacy CLI list, search and get retain JSON responses from another cwd', async (t) => {
    const { directory, dbPath, id } = await fixture(t, { plugin: false });
    const entry = fileURLToPath(new URL('../cli.js', import.meta.url));
    const invoke = async (...args) => {
        const result = await exec(process.execPath, [entry, ...args], {
            cwd: directory,
            env: { PATH: process.env.PATH, DB_PATH: dbPath, REMOTE_DB_ENABLED: 'false' },
        });
        return JSON.parse(result.stdout);
    };
    const listed = await invoke('list');
    assert.equal(listed.totalItems, 1);
    assert.equal(listed.data[0].id, id);
    const searched = await invoke('search', 'needle');
    assert.equal(searched.totalItems, 1);
    assert.equal(searched.data[0].id, id);
    const article = await invoke('get', id);
    assert.equal(article.status, 'success');
    assert.equal(article.data.id, id);
    assert.equal(article.data.content, 'Legacy article full content remains available.');
});
