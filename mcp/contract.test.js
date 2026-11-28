import test from 'node:test';
import assert from 'node:assert/strict';
import { operationSchemas, createOperationExecutor, toToolResult } from './tools.js';
import { parseKnowledgeArgs } from '../cli/knowledge.js';
import { parseServerArgs } from './server.js';

test('collection validation rejects ambiguous targets and invalid protocols before side effects', async () => {
    let calls = 0;
    const execute = createOperationExecutor({}, { service: { collect() { calls++; } } });
    for (const input of [
        {},
        { url: 'https://example.com', path: '/tmp/article.md' },
        { url: 'file:///etc/passwd' },
        { path: '/tmp/article.md', unexpected: true },
        { path: '/tmp/article.md', noSummary: 'true' },
    ]) {
        const result = await execute('collect', input);
        assert.equal(result.ok, false);
        assert.equal(result.error.code, 'INVALID_INPUT');
        assert.equal(toToolResult(result).isError, true);
    }
    assert.equal(calls, 0);
});

test('list/get responses are bounded and search requires an actual query', () => {
    assert.equal(operationSchemas.list.safeParse({ perPage: 101 }).success, false);
    assert.equal(operationSchemas.list.safeParse({ source: 'made_up_platform' }).success, false);
    assert.equal(operationSchemas.list.safeParse({ source: 'x_com' }).success, true);
    assert.equal(operationSchemas.get.safeParse({ id: 'a', contentLimit: 100001 }).success, false);
    assert.equal(operationSchemas.search.safeParse({}).success, false);
    assert.equal(operationSchemas.search.safeParse({ sourceUrl: 'file:///tmp/a.md' }).success, true);
    assert.equal(operationSchemas.get.parse({ id: 'a' }).contentLimit, 20000);
});

test('business failures retain stable code and retryability in both MCP channels', async () => {
    const execute = createOperationExecutor({}, { service: { get() {
        throw Object.assign(new Error('Temporary store outage'), { code: 'STORE_UNAVAILABLE', retryable: true });
    } } });
    const result = toToolResult(await execute('get', { id: 'a' }));
    assert.equal(result.isError, true);
    assert.deepEqual(result.structuredContent, JSON.parse(result.content[0].text));
    assert.equal(result.structuredContent.error.code, 'STORE_UNAVAILABLE');
    assert.equal(result.structuredContent.error.retryable, true);
});

test('JSON CLI parses explicit booleans, global config and hyphenated numeric flags', () => {
    assert.deepEqual(parseKnowledgeArgs(['--config', '/tmp/config.json', 'collect', '/tmp/a.md', '--no-summary', '--use-browser=false']), {
        operation: 'collect', input: { path: '/tmp/a.md', noSummary: true, useBrowser: false }, config: { configPath: '/tmp/config.json' },
    });
    assert.deepEqual(parseKnowledgeArgs(['search', 'two words', '--per-page', '12']).input, { keyword: 'two words', perPage: 12 });
    assert.deepEqual(parseKnowledgeArgs(['job-status', 'job1']).input, { id: 'job1' });
    assert.deepEqual(parseKnowledgeArgs(['export', '--ids', 'a,b']).input.ids, ['a', 'b']);
    assert.deepEqual(parseKnowledgeArgs(['collect', '--json', '{"path":"/tmp/a.md","noSummary":true}']).input, { path: '/tmp/a.md', noSummary: true });
});

test('CLI rejects ambiguous JSON, missing values and unsupported command names', () => {
    for (const argv of [
        ['collect', '--json', '{}', '--force'],
        ['collect', '--json', '[]'],
        ['get', 'a', '--id', 'b'],
        ['get', '--id'],
        ['collect', '--force=maybe'],
        ['search', 'two', 'words'],
        ['toString'],
    ]) assert.throws(() => parseKnowledgeArgs(argv), { code: 'INVALID_INPUT' });
    assert.throws(() => parseServerArgs(['--config']), /Invalid server argument/);
});

test('unknown operations cannot dispatch inherited object methods', async () => {
    const execute = createOperationExecutor({}, { service: {} });
    assert.equal((await execute('toString')).error.code, 'INVALID_INPUT');
});

 test('explicit video routing is available through JSON and flag intake but task identity is internal', () => {
    const parsed = parseKnowledgeArgs(['enqueue', 'https://example.com/clip', '--video']);
    assert.equal(parsed.input.video, true);
    assert.equal(operationSchemas.enqueue.parse(parsed.input).video, true);
    assert.equal(operationSchemas.enqueue.safeParse({ ...parsed.input, videoTask: { taskId: 'untrusted' } }).success, false);
    assert.equal(operationSchemas.enqueue.safeParse({ url: 'https://example.com/clip', video: 'yes' }).success, false);
});
