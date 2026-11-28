import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { buildPlugin } from './plugin.js';

const execFileAsync = promisify(execFile);
const isolatedEnv = () => Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(KNOWLEDGE_|REMOTE_DB_|LLM_|FLOMO_|DB_PATH$|JS_EYES_MODULE_PATH$)/.test(key)));

test('build refuses an unrelated existing directory and preserves its contents', async t => {
    const outputDir = await fs.mkdtemp(path.join(os.tmpdir(), 'knowledge-build-guard-'));
    t.after(() => fs.rm(outputDir, { recursive: true, force: true }));
    const existing = path.join(outputDir, 'js-knowledge-collector');
    await fs.mkdir(existing);
    await fs.writeFile(path.join(existing, 'user-notes.txt'), 'Keep this');
    await assert.rejects(buildPlugin({ outputDir }), /Refusing to replace/);
    assert.equal(await fs.readFile(path.join(existing, 'user-notes.txt'), 'utf8'), 'Keep this');
});

test('portable plugin installs independently and serves MCP through its launcher outside the repository', { timeout: 150000 }, async t => {
    const outputDir = await fs.mkdtemp(path.join(os.tmpdir(), 'knowledge portable 中文 '));
    t.after(() => fs.rm(outputDir, { recursive: true, force: true }));
    const plugin = await buildPlugin({ outputDir });
    const artifactFiles = await fs.readdir(plugin, { recursive: true });
    for (const file of artifactFiles) {
        assert.equal(/(^|[/\\])(?:\.env(?:\.|$)|data|work_dir|node_modules|\.git)(?:[/\\]|$)/.test(file), false, `Unexpected packaged path: ${file}`);
        assert.equal(file.endsWith('.test.js'), false, `Packaged test: ${file}`);
        assert.equal(/\.(?:db|sqlite|sqlite3|pem|key)$/.test(file), false, `Packaged private state: ${file}`);
    }
    const manifest = JSON.parse(await fs.readFile(path.join(plugin, '.codex-plugin/plugin.json'), 'utf8'));
    assert.equal(manifest.name, 'js-knowledge-collector');
    const mcpConfig = JSON.parse(await fs.readFile(path.join(plugin, '.mcp.json'), 'utf8'));
    assert.equal(mcpConfig.mcpServers.knowledge.command, 'node');
    assert.deepEqual(mcpConfig.mcpServers.knowledge.args, ['./scripts/launch.mjs', 'mcp']);
    const runtime = path.join(plugin, 'runtime');
    const packageJson = JSON.parse(await fs.readFile(path.join(runtime, 'package.json'), 'utf8'));
    assert.equal(packageJson.version, manifest.version);
    assert.deepEqual(packageJson.bin, { knowledge: 'cli/knowledge.js', 'knowledge-mcp': 'mcp/server.js', 'knowledge-worker': 'cli/worker.js' });
    for (const spec of Object.values({ ...packageJson.dependencies, ...packageJson.optionalDependencies })) {
        assert.equal(spec.startsWith('file:'), false, `Nonportable dependency: ${spec}`);
    }
    const launcher = path.join(plugin, 'scripts/launch.mjs');
    const cwd = path.join(outputDir, 'unrelated working directory');
    await fs.mkdir(cwd);
    const dataDir = path.join(outputDir, 'persistent user data');
    const configPath = path.join(cwd, 'config.json');
    await fs.writeFile(configPath, JSON.stringify({ dataDir, remote: { enabled: false } }));
    const env = { ...isolatedEnv(), JS_EYES_MODULE_PATH: path.join(outputDir, 'intentionally-missing-browser-sdk.mjs') };
    await assert.rejects(execFileAsync(process.execPath, [launcher, 'cli', 'stats', '--config', configPath], { cwd, env }), error => {
        assert.match(error.stderr, /Dependencies missing/);
        return true;
    });
    const setup = await execFileAsync(process.execPath, [launcher, 'setup'], { cwd, env, timeout: 120000, maxBuffer: 4 * 1024 * 1024 });
    assert.ok(setup.stdout || setup.stderr);
    const sdkRealPath = await fs.realpath(path.join(runtime, 'node_modules/@modelcontextprotocol/sdk'));
    const runtimeRealPath = await fs.realpath(runtime);
    assert.ok(sdkRealPath.startsWith(`${runtimeRealPath}${path.sep}`), 'Dependencies resolve inside the portable bundle');
    const articlePath = path.join(cwd, 'portable-note.md');
    await fs.writeFile(articlePath, '---\ntitle: Portable plugin proof\n---\n\nThis text comes from a local file without browser dependencies.\n');

    async function openClient() {
        const client = new Client({ name: 'portable-plugin-test', version: '1.0.0' });
        const transport = new StdioClientTransport({ command: process.execPath, args: [launcher, 'mcp', '--config', configPath], cwd, env, stderr: 'pipe' });
        let stderr = '';
        transport.stderr?.on('data', chunk => { stderr += chunk.toString(); });
        await client.connect(transport);
        t.after(() => client.close());
        return { client, stderr: () => stderr };
    }
    const { client } = await openClient();
    const list = await client.listTools();
    assert.equal(list.tools.length, 18);
    assert.equal(packageJson.scripts.longrun, undefined);
    assert.ok(list.tools.some(tool => tool.name === 'knowledge_enqueue_many'));
    assert.ok(list.tools.some(tool => tool.name === 'knowledge_queue_review'));
    const initial = await client.callTool({ name: 'knowledge_stats', arguments: {} });
    assert.equal(initial.structuredContent.ok, true);
    const collected = await client.callTool({ name: 'knowledge_collect', arguments: { path: articlePath, noSummary: true } });
    assert.equal(collected.isError, undefined, JSON.stringify(collected));
    assert.equal(collected.structuredContent.ok, true);
    assert.ok(collected.structuredContent.data.record_id);
    const doctor = await client.callTool({ name: 'knowledge_doctor', arguments: {} });
    assert.equal(doctor.structuredContent.data.browser.installed, false);
    assert.equal(doctor.structuredContent.data.paths.dataDir, dataDir);
    const savedId = collected.structuredContent.data.record_id;
    await client.close();

    // Replace the whole plugin as an upgrade would, reinstall its dependencies,
    // then verify the explicit data directory survives independently.
    await buildPlugin({ outputDir });
    assert.equal(await fs.stat(path.join(runtime, 'node_modules')).catch(() => null), null);
    await execFileAsync(process.execPath, [launcher, 'setup'], { cwd, env, timeout: 120000, maxBuffer: 4 * 1024 * 1024 });
    const next = await openClient();
    const found = await next.client.callTool({ name: 'knowledge_search', arguments: { keyword: 'Portable plugin proof' } });
    assert.equal(found.structuredContent.data.data[0].id, savedId);
    await next.client.close();
    const symlinkPath = path.join(cwd, 'knowledge');
    await fs.symlink(path.join(runtime, 'cli/knowledge.js'), symlinkPath);
    const viaSymlink = await execFileAsync(symlinkPath, ['search', 'Portable plugin proof', '--config', configPath], { cwd, env });
    assert.equal(JSON.parse(viaSymlink.stdout).data.totalItems, 1);
    const mcpSymlink = path.join(cwd, 'knowledge-mcp');
    await fs.symlink(path.join(runtime, 'mcp/server.js'), mcpSymlink);
    const binClient = new Client({ name: 'npm-bin-test', version: '1.0.0' });
    const binTransport = new StdioClientTransport({ command: mcpSymlink, args: ['--config', configPath], cwd, env, stderr: 'pipe' });
    await binClient.connect(binTransport);
    t.after(() => binClient.close());
    assert.equal(binClient.getServerVersion().version, packageJson.version);
    assert.equal((await binClient.listTools()).tools.length, 18);
    await binClient.close();
});
