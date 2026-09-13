/** Optional authenticated Codex acceptance run. All fixtures live in a temp directory. */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import Database from '../cli/lib/database.js';

const isolatedEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(KNOWLEDGE_|REMOTE_DB_|LLM_|FLOMO_|DB_PATH$|JS_EYES_)/.test(key)));
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'knowledge codex acceptance '));
const plugin = path.join(root, 'dist/js-knowledge-collector');
const configPath = path.join(dir, 'config.json');
await fs.writeFile(configPath, JSON.stringify({ dataDir: path.join(dir, 'data'), llm: { apiKey: '', baseURL: '' }, remote: { enabled: false }, browser: { useBrowser: false } }));
await fs.writeFile(path.join(dir, '同步笔记.md'), '# 同步笔记\n\nMCP lets the knowledge collector expose structured tools.');
await fs.writeFile(path.join(dir, '后台笔记.md'), '# 后台笔记\n\nDurable jobs persist across worker restarts.');
await fs.cp(path.join(plugin, 'skills/knowledge-collector'), path.join(dir, '.agents/skills/knowledge-collector'), { recursive: true });
const server = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end('<html><head><title>本地知识网页</title></head><body><article><h1>本地知识网页</h1><p>MCP provides structured knowledge collection tools, durable queues and local exports.</p></article></body></html>');
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const url = `http://127.0.0.1:${server.address().port}/article`;
const worker = spawn(process.execPath, [path.join(plugin, 'scripts/launch.mjs'), 'worker', '--config', configPath], { env: isolatedEnv, stdio: ['ignore', 'pipe', 'pipe'] });
let workerLog = ''; worker.stderr.on('data', chunk => { workerLog += chunk; });
const prompt = `使用 knowledge-collector 技能完成本地验收。所有知识库操作必须调用 knowledge MCP 工具，不用 shell 或自行编程替代工具。只操作下列测试资料：
1. 同步收藏网页 ${url}，useBrowser:false、noSummary:true。
2. 同步收藏文件 ${path.join(dir, '同步笔记.md')}，noSummary:true。
3. 搜索关键词 MCP，展开搜索到的一篇文章并读取正文。
4. 将当前这两篇文章导出 Markdown 到 ${path.join(dir, 'exports')}。
5. 将文件 ${path.join(dir, '后台笔记.md')} 提交后台任务，noSummary:true；worker 已启动，查询该任务直至 succeeded。
返回三个文章 ID、任务 ID、导出路径和真实状态。不修改源代码、不访问其他网址、不调用 LLM API 或 Flomo。`;
const args = ['exec', '--ignore-user-config', '--ephemeral', '--skip-git-repo-check', '--json', '-C', dir,
    '-c', 'approval_policy="on-request"',
    '-c', 'approvals_reviewer="auto_review"',
    '-c', 'features.plugins=false',
    // The user-requested acceptance run authorizes these fixture-only writes.
    // This applies to this ephemeral process, never the user's saved config.
    '-c', 'mcp_servers.knowledge.tools.knowledge_collect.approval_mode="approve"',
    '-c', 'mcp_servers.knowledge.tools.knowledge_enqueue.approval_mode="approve"',
    '-c', 'mcp_servers.knowledge.command="node"',
    '-c', `mcp_servers.knowledge.args=${JSON.stringify([path.join(plugin, 'scripts/launch.mjs'), 'mcp', '--config', configPath])}`,
    '-c', 'mcp_servers.knowledge.tool_timeout_sec=120',
    '-c', 'mcp_servers.knowledge.startup_timeout_sec=30',
    '-o', path.join(dir, 'answer.md'), prompt];
const child = spawn('codex', args, { env: isolatedEnv, stdio: ['ignore', 'pipe', 'pipe'] });
let stdout = ''; let stderr = '';
child.stdout.on('data', chunk => { stdout += chunk; });
child.stderr.on('data', chunk => { stderr += chunk; });
const timeout = setTimeout(() => child.kill('SIGTERM'), 300000);
console.log(`Codex acceptance running; fixtures and transcript: ${dir}`);
try {
    const code = await new Promise((resolve, reject) => { child.on('error', reject); child.on('exit', resolve); });
    await fs.writeFile(path.join(dir, 'events.jsonl'), stdout);
    await fs.writeFile(path.join(dir, 'stderr.log'), stderr);
    assert.equal(code, 0, stderr.slice(-1200));
    const db = new Database(path.join(dir, 'data/data.db')); await db.connect();
    try { assert.equal((await db.getStats()).total, 3); } finally { await db.close(); }
    const exported = await fs.readdir(path.join(dir, 'exports')); assert.ok(exported.some(name => name.endsWith('.md')));
    const calls = stdout.split('\n').filter(Boolean).map(line => JSON.parse(line)).filter(event => event.type === 'item.completed' && event.item?.type === 'mcp_tool_call').map(event => event.item.tool);
    for (const tool of ['knowledge_collect', 'knowledge_search', 'knowledge_get', 'knowledge_export', 'knowledge_enqueue', 'knowledge_job_status']) assert.ok(calls.includes(tool), `Missing actual tool call ${tool}`);
    console.log(`PASS: three articles, export and actual MCP calls verified. ${dir}`);
    console.log(await fs.readFile(path.join(dir, 'answer.md'), 'utf8'));
} finally {
    clearTimeout(timeout); child.kill('SIGTERM'); worker.kill('SIGTERM');
    await new Promise(resolve => server.close(resolve));
    await fs.writeFile(path.join(dir, 'worker.log'), workerLog);
}
