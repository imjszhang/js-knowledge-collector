#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const embedded = path.join(pluginRoot, 'runtime');
const runtime = fs.existsSync(path.join(embedded, 'package.json')) ? embedded : path.resolve(pluginRoot, '../..');
const major = Number(process.versions.node.split('.')[0]);
if (major < 22 || (major === 22 && Number(process.versions.node.split('.')[1]) < 13)) {
    process.stderr.write('Knowledge Collector requires Node >=22.13.0.\n'); process.exit(1);
}
const [command = 'mcp', ...args] = process.argv.slice(2);
if (command === 'setup') {
    const result = spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['ci', '--omit=dev', '--no-audit', '--no-fund'], { cwd: runtime, stdio: ['inherit', 'inherit', 'inherit'], shell: process.platform === 'win32' });
    process.exit(result.status ?? 1);
}
const routes = { mcp: 'mcp/server.js', worker: 'cli/worker.js', cli: 'cli/knowledge.js' };
if (!routes[command]) { process.stderr.write('Usage: launch.mjs setup|mcp|worker|cli [args]\n'); process.exit(1); }
const entry = path.join(runtime, routes[command]);
if (!fs.existsSync(path.join(runtime, 'node_modules/@modelcontextprotocol/sdk'))) {
    process.stderr.write(`Dependencies missing. Run: node "${fileURLToPath(import.meta.url)}" setup\n`); process.exit(1);
}
// Entrypoints detect their main module using argv[1]. Absolute paths preserve arbitrary cwd.
process.argv = [process.execPath, entry, ...args];
await import(pathToFileURL(entry).href);
