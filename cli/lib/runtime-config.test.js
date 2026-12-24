import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveRuntimeConfig } from './runtime-config.js';

test('configuration precedence, stable paths, false remote override and secret isolation', t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-config '));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const configPath = path.join(dir, 'config.json');
    fs.writeFileSync(configPath, JSON.stringify({ dataDir: 'storage', dbPath: 'existing.db', llm: { model: 'file' }, remote: { enabled: true, baseUrl: 'https://example.com' } }));
    const result = resolveRuntimeConfig({ configPath, remote: { enabled: false }, llm: { model: 'override' } }, { LLM_API_MODEL: 'env', DB_PATH: path.join(dir, 'env.db') });
    assert.equal(result.dataDir, path.join(dir, 'storage'));
    assert.equal(result.dbPath, path.join(dir, 'env.db'));
    assert.equal(result.llm.model, 'override');
    assert.equal(result.remote.enabled, false);
    assert.equal(result.llm.apiKey, undefined);
    assert.equal(result.jobsDbPath, path.join(dir, 'storage/jobs.db'));
});

test('explicit missing or invalid configuration fails instead of changing database', t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-config-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const configPath = path.join(dir, 'bad.json');
    assert.throws(() => resolveRuntimeConfig({ configPath }, {}), { code: 'CONFIG_INVALID' });
    fs.writeFileSync(configPath, '{');
    assert.throws(() => resolveRuntimeConfig({ configPath }, {}), { code: 'CONFIG_INVALID' });
    fs.writeFileSync(configPath, JSON.stringify({ remote: { enabled: true } }));
    assert.throws(() => resolveRuntimeConfig({ configPath }, {}), { code: 'CONFIG_INVALID' });
});

test('legacy proxy and browser environment variables override file configuration', t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-precedence-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const configPath = path.join(dir, 'config.json');
    fs.writeFileSync(configPath, JSON.stringify({ llm: { proxy: 'http://file:1' }, remote: { proxy: 'http://file:2' }, browser: { modulePath: '/file-sdk', serverUrl: 'ws://file:3' } }));
    const config = resolveRuntimeConfig({ configPath, dataDir: './runtime-test' }, {
        LLM_HTTP_PROXY: 'http://env:1', REMOTE_DB_HTTP_PROXY: 'http://env:2', JS_EYES_MODULE_PATH: '/env-sdk', JS_EYES_WS_URL: 'ws://env:3',
    });
    assert.equal(config.dataDir, path.resolve('runtime-test'));
    assert.equal(config.llm.proxy, 'http://env:1');
    assert.equal(config.remote.proxy, 'http://env:2');
    assert.equal(config.browser.modulePath, '/env-sdk');
    assert.equal(config.browser.serverUrl, 'ws://env:3');
    assert.throws(() => resolveRuntimeConfig({ configPath, worker: { maxAttempts: 11 } }, {}), { code: 'CONFIG_INVALID' });
    assert.throws(() => resolveRuntimeConfig({ configPath, remote: { enabled: 'false' } }, {}), { code: 'CONFIG_INVALID' });
    assert.throws(() => resolveRuntimeConfig({ configPath, remote: { baseUrl: 'file:///tmp/db' } }, {}), { code: 'CONFIG_INVALID' });
    assert.throws(() => resolveRuntimeConfig({ configPath, browser: 'wrong' }, {}), { code: 'CONFIG_INVALID' });
});

test('scheduled collection validates cadence and rejects continuous consumption configuration', t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-schedule-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const configPath = path.join(dir, 'config.json');
    fs.writeFileSync(configPath, JSON.stringify({ worker: { mode: 'scheduled' }, schedule: { enabled: true, intervalMinutes: 30 } }));
    const config = resolveRuntimeConfig({ configPath }, {});
    assert.equal(config.worker.mode, 'scheduled');
    assert.equal(config.schedule.intervalMinutes, 30);
    assert.throws(() => resolveRuntimeConfig({ configPath, schedule: { intervalMinutes: 0 } }, {}), { code: 'CONFIG_INVALID' });
    assert.throws(() => resolveRuntimeConfig({ configPath, schedule: { timeZone: 'invalid-zone' } }, {}), { code: 'CONFIG_INVALID' });
    assert.throws(() => resolveRuntimeConfig({ configPath, worker: { mode: 'continuous' } }, {}), { code: 'CONFIG_INVALID' });
});

test('video archive configuration resolves paths and validates without altering 30 minute cadence', t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-video-config-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const configPath = path.join(dir, 'config.json');
    fs.writeFileSync(configPath, JSON.stringify({ videoArchive: { enabled: true, repoPath: '../archive', dataDir: 'videos', configPath: 'archive.json' }, worker: { mode: 'scheduled' }, schedule: { enabled: true } }));
    const config = resolveRuntimeConfig({ configPath }, {});
    assert.equal(config.videoArchive.repoPath, path.resolve(dir, '../archive'));
    assert.equal(config.videoArchive.dataDir, path.join(dir, 'videos'));
    assert.equal(config.videoArchive.timeoutMs, 15000);
    assert.equal(config.videoArchive.language, 'auto');
    assert.equal(config.videoArchive.configPath, path.join(dir, 'archive.json'));
    assert.throws(() => resolveRuntimeConfig({ configPath, videoArchive: { language: 'invalid language' } }, {}), { code: 'CONFIG_INVALID' });
    assert.equal(config.schedule.intervalMinutes, 30);
    assert.throws(() => resolveRuntimeConfig({ configPath, videoArchive: { repoPath: '' } }, {}), { code: 'CONFIG_INVALID' });
    assert.throws(() => resolveRuntimeConfig({ configPath, videoArchive: { enabled: 'yes' } }, {}), { code: 'CONFIG_INVALID' });
    assert.throws(() => resolveRuntimeConfig({ configPath, videoArchive: { timeoutMs: 0 } }, {}), { code: 'CONFIG_INVALID' });
});

test('vision inherits the gateway but has independent model and reasoning settings', t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-vision-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const configPath = path.join(dir, 'config.json');
    fs.writeFileSync(configPath, JSON.stringify({ llm: { baseURL: 'https://gateway.example/v1', apiKey: 'test-key', model: 'text-model' }, vision: { model: 'deepseek-flash', reasoningEffort: 'low' } }));
    const c = resolveRuntimeConfig({ configPath }, {});
    assert.equal(c.vision.baseURL, c.llm.baseURL);
    assert.equal(c.vision.apiKey, c.llm.apiKey);
    assert.equal(c.vision.model, 'deepseek-flash');
    assert.equal(c.vision.reasoningEffort, 'low');
    assert.equal(c.llm.model, 'text-model');
    assert.equal(c.llm.reasoningEffort, undefined);
    assert.throws(() => resolveRuntimeConfig({ configPath, vision: { reasoningEffort: 'invalid' } }, {}), { code: 'CONFIG_INVALID' });
});

test('codex provider configuration validates options and inherits settings to vision', t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-codex-config-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const configPath = path.join(dir, 'config.json');
    fs.writeFileSync(configPath, JSON.stringify({
        llm: {
            provider: 'codex',
            executable: '/opt/homebrew/bin/codex',
            model: 'gpt-6.2-sol',
            reasoningEffort: 'low',
            proxy: 'http://127.0.0.1:8081',
        },
    }));
    const c = resolveRuntimeConfig({ configPath }, {});
    assert.equal(c.llm.provider, 'codex');
    assert.equal(c.llm.executable, '/opt/homebrew/bin/codex');
    assert.equal(c.llm.model, 'gpt-6.2-sol');
    assert.equal(c.llm.proxy, 'http://127.0.0.1:8081');
    assert.equal(c.vision.provider, 'codex');
    assert.equal(c.vision.executable, '/opt/homebrew/bin/codex');
    assert.equal(c.vision.model, 'gpt-6.2-sol');
    assert.equal(c.vision.proxy, 'http://127.0.0.1:8081');
    assert.equal(c.vision.reasoningEffort, 'low');
    assert.throws(() => resolveRuntimeConfig({ configPath, llm: { provider: 'unknown' } }, {}), { code: 'CONFIG_INVALID' });
    assert.throws(() => resolveRuntimeConfig({ configPath, vision: { executable: '' } }, {}), { code: 'CONFIG_INVALID' });
});
