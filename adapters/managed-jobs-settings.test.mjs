import test from 'node:test';
import assert from 'node:assert/strict';
import { intakeJobLimits, prepareManagedJobsMigration, applyManagedJobsMigration } from './managed-jobs-settings.mjs';

function saved() {
    return { revision: 5, settings: { paths: ['request.json', 'receipt.json'], lifecycle: 'turn', childWorkspace: 'parent-snapshot',
        childExecution: { driver: 'codex-app-server', timeoutMs: 600000 }, profiles: {
            intake: { kind: 'command', command: '/trusted/node', args: ['/trusted/intake.mjs'], timeoutMs: 30000 },
        }, limits: { maxJobs: 10, maxActive: 1, maxDepth: 2, maxDurationMs: 60000 } } };
}
test('new setup uses phase-specific limits and refuses saved old windows before mutation', () => {
    assert.deepEqual(intakeJobLimits(), { maxJobs: 10, maxActive: 1, backgroundTimeoutMs: 1800000, maxPreviewTtlMs: 1800000 });
    assert.throws(() => intakeJobLimits({ maxDurationMs: 60000 }), /explicit stopped-service budget migration/);
    assert.equal(intakeJobLimits({ maxActive: 2, backgroundTimeoutMs: 900000 }).maxActive, 2);
    assert.equal(intakeJobLimits({ backgroundTimeoutMs: 900000 }).backgroundTimeoutMs, 900000);
});
test('migration removes launch window, keeps preview cap and leaves command/identity settings unchanged', () => {
    const before = saved(), copy = structuredClone(before), prepared = prepareManagedJobsMigration(before);
    assert.deepEqual(before, copy);
    assert.equal(prepared.revision, 5);
    assert.equal(prepared.changed, true);
    assert.deepEqual(prepared.settings.limits, { maxJobs: 10, maxActive: 1, maxDepth: 2, backgroundTimeoutMs: 1800000, maxPreviewTtlMs: 60000 });
    const { limits, ...other } = before.settings;
    const { limits: newLimits, ...newOther } = prepared.settings;
    assert.deepEqual(newOther, other);
    assert.equal(prepareManagedJobsMigration({ revision: 6, settings: prepared.settings }).changed, false);
    assert.deepEqual(prepared.changes.map(change => change.field), ['limits.maxDurationMs', 'limits.backgroundTimeoutMs', 'limits.maxPreviewTtlMs']);
});
test('migration preserves custom old preview limit and refuses ambiguous or invalid snapshots', () => {
    const before = saved(); before.settings.limits.maxDurationMs = 120000;
    assert.equal(prepareManagedJobsMigration(before).settings.limits.maxPreviewTtlMs, 120000);
    before.settings.limits.backgroundTimeoutMs = 900000;
    assert.throws(() => prepareManagedJobsMigration(before), /Mixed old and phased/);
    for (const value of [undefined, {}, { revision: -1, settings: {} }, { revision: 1, settings: null }]) assert.throws(() => prepareManagedJobsMigration(value));
    const invalid = saved(); invalid.settings.limits.maxDurationMs = '60000';
    assert.throws(() => prepareManagedJobsMigration(invalid), /Invalid maxDurationMs/);
});
test('apply uses revision-fenced public configuration once and never replays work', () => {
    let snapshot = saved(), writes = 0;
    const agent = { getJobsSettings: () => structuredClone(snapshot), configureJobs(settings, options) {
        writes++; assert.equal(options.expectedRevision, snapshot.revision);
        snapshot = { revision: snapshot.revision + 1, settings }; return snapshot;
    } };
    assert.throws(() => applyManagedJobsMigration(agent, { expectedRevision: 4 }), /revision conflict/);
    assert.equal(writes, 0);
    assert.equal(applyManagedJobsMigration(agent, { expectedRevision: 5 }).status, 'migrated');
    assert.equal(writes, 1);
    assert.equal(applyManagedJobsMigration(agent, { expectedRevision: 6 }).status, 'unchanged');
    assert.equal(writes, 1);
    const busy = { getJobsSettings: saved, configureJobs() { throw new Error('Stop work before configuring managed jobs'); } };
    assert.throws(() => applyManagedJobsMigration(busy, { expectedRevision: 5 }), /Stop work/);
});
