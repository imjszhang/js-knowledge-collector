import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runIntake, REQUEST_FILE, RECEIPT_FILE } from './intake.mjs';
import { JobStore } from '../cli/lib/job-store.js';
import { runBatch } from '../cli/lib/batch-worker.js';

function fixture(t) {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'knowledge-intake-'));
    t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
    const config = { dataDir: cwd, jobsDbPath: path.join(cwd, 'jobs.db'), worker: { mode: 'scheduled', leaseMs: 30000 }, schedule: { batchLimit: 100 } };
    return { cwd, config, write: request => fs.writeFileSync(path.join(cwd, REQUEST_FILE), JSON.stringify(request)) };
}
test('trusted intake acknowledges durable bulk queue, replays after completion, and replaces symlink receipt safely', async t => {
    const { cwd, config, write } = fixture(t);
    write({ requestId: 'message-1', source: { channel: 'feishu', messageId: 'message-1', chatId: 'chat' },
        items: [{ url: 'https://example.com/a', tags: ['topic'], note: 'later', noSummary: true }, { url: 'https://example.com/b' }] });
    const outside = path.join(cwd, 'unrelated.txt'); fs.writeFileSync(outside, 'untouched');
    fs.symlinkSync(outside, path.join(cwd, RECEIPT_FILE));
    const first = await runIntake({ cwd, config });
    assert.equal(first.ok, true); assert.equal(first.data.enqueued, 2);
    assert.equal(fs.readFileSync(outside, 'utf8'), 'untouched');
    assert.equal(fs.lstatSync(path.join(cwd, RECEIPT_FILE)).isSymbolicLink(), false);
    const store = await new JobStore(config.jobsDbPath).connect();
    try {
        assert.equal((await store.queueStatus()).counts.pending, 2);
        await runBatch({ config, collect: async () => ({ record_id: 'saved' }) });
        const retry = await runIntake({ cwd, config });
        assert.equal(retry.data.replayed, true); assert.equal(retry.data.enqueued, 0);
        assert.deepEqual(retry.data.jobs.map(row => row.job.id), first.data.jobs.map(row => row.job.id));
        assert.equal((await store.list({ limit: 100 })).length, 2);
    } finally { await store.close(); }
});

test('trusted intake denies file targets, credential URLs, command/config injection and linked request files', async t => {
    const { cwd, config, write } = fixture(t);
    for (const bad of [
        { requestId: '1', items: [{ path: '/etc/passwd' }] },
        { requestId: '1', items: [{ url: 'https://user:password@example.com/' }] },
        { requestId: '1', items: [{ url: 'https://example.com/' }], configPath: '/tmp/other.json' },
    ]) {
        write(bad);
        await assert.rejects(runIntake({ cwd, config }), { code: 'INVALID_INPUT' });
    }
    write({ requestId: '1', items: [{ url: 'https://example.com/', command: 'touch forbidden' }] });
    const invalid = await runIntake({ cwd, config });
    assert.equal(invalid.ok, false); assert.equal(fs.existsSync(config.jobsDbPath), false);
    fs.unlinkSync(path.join(cwd, REQUEST_FILE));
    fs.symlinkSync(path.join(cwd, RECEIPT_FILE), path.join(cwd, REQUEST_FILE));
    await assert.rejects(runIntake({ cwd, config }), { code: 'INVALID_INPUT' });
});

test('trusted Flomo default preserves explicit opt-out and stable replay', async t => {
    const { cwd, config, write } = fixture(t);
    config.flomo = { defaultEnabled: true };
    write({ requestId: 'flomo-default', items: [
        { url: 'https://example.com/default' }, { url: 'https://example.com/opt-out', flomo: false },
        { url: 'https://example.com/explicit', flomo: true },
    ] });
    const first = await runIntake({ cwd, config });
    assert.equal(first.ok, true);
    assert.deepEqual(first.data.jobs.map(row => row.job.input.flomo), [true, false, true]);
    const replay = await runIntake({ cwd, config });
    assert.equal(replay.data.replayed, true);
    assert.deepEqual(replay.data.jobs.map(row => row.job.id), first.data.jobs.map(row => row.job.id));
});
