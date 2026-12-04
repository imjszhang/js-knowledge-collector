import test from 'node:test';
import assert from 'node:assert/strict';
import { createRedactor, redact, redactError } from './redact.js';

test('redaction removes configured secrets, URL encodings, webhook addresses, and proxy credentials recursively', () => {
    const config = {
        llm: { apiKey: 'fixture/key+one', proxy: 'http://proxy-user:proxy-secret@proxy.example:8080' },
        vision: { apiKey: 'distinct-vision-key' },
        remote: { token: 'remote-fixture-token' },
        flomo: { apiUrl: 'https://flomo.example/i/fixture-hook-path/' },
    };
    const original = { warnings: [{message: 'Incorrect key: fixture/key+one (fixture%2Fkey%2Bone)'}],
        body: { trace: 'remote-fixture-token distinct-vision-key', webhook: config.flomo.apiUrl },
        cause: {message: `Failed ${config.llm.proxy}; password proxy-secret`}, normal: 'A readable diagnostic' };
    const safe = redact(original, config, {});
    const serialized = JSON.stringify(safe);
    for (const value of ['fixture/key+one', 'fixture%2Fkey%2Bone', 'remote-fixture-token', 'distinct-vision-key', 'fixture-hook-path', 'proxy-user', 'proxy-secret']) assert.ok(!serialized.includes(value), value);
    assert.equal(safe.normal, original.normal);
    assert.match(original.warnings[0].message, /fixture/); // No mutation of source data.
});

test('provider errors keep status/code/retryability and sanitize nested body, stack, and cause', () => {
    const error = Object.assign(new Error('Rejected secret-sentinel'), {
        status: 401, code: 'invalid_api_key', retryable: false,
        body: { error: { message: 'secret-sentinel', api_key: 'unknown-provider-secret' } },
        cause: new Error('secret-sentinel'),
    });
    const safe = redactError(error, {llm: {apiKey: 'secret-sentinel'}}, {});
    assert.ok(safe instanceof Error); assert.equal(safe.status, 401); assert.equal(safe.code, 'invalid_api_key'); assert.equal(safe.retryable, false);
    assert.ok(!JSON.stringify(safe).includes('secret-sentinel'));
    assert.ok(!JSON.stringify(safe).includes('unknown-provider-secret'));
    assert.ok(!safe.stack.includes('secret-sentinel'));
});

test('environment credentials and generic URL/Bearer tokens are redacted', () => {
    const safe = createRedactor({}, { LLM_API_KEY: 'environment-key' });
    const value = safe('environment-key https://name:pass@example.test/a?token=url-token&ok=1 Bearer unknown.bearer-token');
    for (const secret of ['environment-key', 'name:pass', 'url-token', 'unknown.bearer-token']) assert.ok(!value.includes(secret));
    assert.match(value, /ok=1/);
});

test('redaction bounds cyclic and very large structures without serializing credentials', () => {
    const cycle = {}; cycle.self = cycle;
    assert.equal(redact(cycle, {}, {}).self, '[CIRCULAR]');
    const safe = redact(Array(50000).fill('private-key'), { apiKey: 'private-key' }, {});
    assert.ok(safe.length <= 10000); assert.equal(safe.at(-1), '[TRUNCATED]');
    assert.ok(!JSON.stringify(safe).includes('private-key'));
});
