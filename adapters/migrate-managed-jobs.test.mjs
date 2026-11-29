import test from 'node:test';
import assert from 'node:assert/strict';
import { migrate, parseMigrationArgs } from './migrate-managed-jobs.mjs';

test('default preview uses only the read-only observer, closes it, and prints no profile secrets', async () => {
    let closed = 0;
    const sdk = { openProjectObserver: () => ({ readJobsSettings: () => ({ revision: 5, settings: {
        profiles: { private: { command: '/private/path', env: { TOKEN: 'secret' } } }, limits: { maxDurationMs: 60000 },
    } }), close: () => closed++ }), createProjectAgent() { assert.fail('Preview must never initialize a writer'); } };
    const result = await migrate({ sdk });
    assert.equal(result.status, 'would-migrate'); assert.equal(result.revision, 5); assert.equal(closed, 1);
    assert.equal(JSON.stringify(result).includes('secret'), false);
    assert.equal(JSON.stringify(result).includes('/private/path'), false);
    await assert.rejects(migrate({ sdk, apply: true, expectedRevision: 4 }), /revision conflict/);
    assert.equal(closed, 2);
});
test('unsupported observation fails closed without a writer', async () => {
    let closed = false;
    await assert.rejects(migrate({ sdk: { openProjectObserver: () => ({ close() { closed = true; } }),
        createProjectAgent() { assert.fail('Unsupported readers must not fall back to a writer'); } } }), /readJobsSettings/);
    assert.equal(closed, true);
});
test('apply rechecks revision after observation and always releases the writer', async () => {
    let stops = 0, closes = 0;
    const snapshot = { revision: 3, settings: { profiles: { command: {} }, limits: { maxDurationMs: 60000 } } };
    const sdk = { openProjectObserver: () => ({ readJobsSettings: () => snapshot, close() {} }),
        createProjectAgent: () => ({ init() { return this; }, getJobsSettings: () => ({ ...snapshot, revision: 4 }),
            configureJobs() { assert.fail('A changed revision cannot be applied'); }, stop: async () => stops++, close: () => closes++ }) };
    await assert.rejects(migrate({ sdk, apply: true, expectedRevision: 3 }), /revision conflict/);
    assert.equal(stops, 1); assert.equal(closes, 1);
});
test('CLI requires an explicit apply/revision pair and refuses malformed or duplicate options', () => {
    assert.deepEqual(parseMigrationArgs([]), { apply: false });
    assert.deepEqual(parseMigrationArgs(['--apply', '--expected-revision', '5']), { apply: true, expectedRevision: 5 });
    for (const args of [['--apply'], ['--expected-revision', '5'], ['--apply', '--expected-revision', '5.0'],
        ['--apply', '--apply', '--expected-revision', '5'], ['--apply', '--expected-revision', '9007199254740992'], ['--config', 'private']]) {
        assert.throws(() => parseMigrationArgs(args), /Usage:/);
    }
});
