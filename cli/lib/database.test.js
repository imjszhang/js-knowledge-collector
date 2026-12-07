import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from './database.js';

async function withTempDb(fn) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-db-'));
    const dbPath = path.join(dir, 'data.db');
    const db = new Database(dbPath);
    await db.connect();
    try {
        await fn(db);
    } finally {
        await db.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

test('findBySourceUrl returns null when missing', async () => {
    await withTempDb(async (db) => {
        assert.equal(await db.findBySourceUrl('https://example.com/a'), null);
    });
});

test('addRecord then findBySourceUrl', async () => {
    await withTempDb(async (db) => {
        const added = await db.addRecord({
            title: 'Hello',
            source_url: 'https://example.com/a',
            summary: 's',
        });
        assert.ok(added.record_id);
        assert.equal(added.existed, undefined);

        const found = await db.findBySourceUrl('https://example.com/a');
        assert.equal(found.id, added.record_id);
        assert.equal(found.title, 'Hello');
    });
});

test('addRecord dedups by source_url', async () => {
    await withTempDb(async (db) => {
        const first = await db.addRecord({
            title: 'One',
            source_url: 'https://example.com/dup',
        });
        const second = await db.addRecord({
            title: 'Two',
            source_url: 'https://example.com/dup',
        });
        assert.equal(second.record_id, first.record_id);
        assert.equal(second.existed, true);

        const listed = await db.listAllArticles({ fields: 'id,title,source_url' });
        assert.equal(listed.length, 1);
        assert.equal(listed[0].title, 'One');
    });
});

test('getArticles sourceUrl exact match', async () => {
    await withTempDb(async (db) => {
        await db.addRecord({ title: 'A', source_url: 'https://example.com/a' });
        await db.addRecord({ title: 'B', source_url: 'https://example.com/b' });
        const result = await db.getArticles({ sourceUrl: 'https://example.com/b' });
        assert.equal(result.totalItems, 1);
        assert.equal(result.data[0].title, 'B');
    });
});

test('concurrent connections and calls deduplicate inserts atomically', async () => {
    await withTempDb(async db => {
        const second = new Database(db.dbPath);
        await second.connect();
        try {
            const results = await Promise.all(Array.from({ length: 12 }, (_, i) =>
                (i % 2 ? db : second).addRecord({ title: `Attempt ${i}`, source_url: 'https://example.com/concurrent' })));
            assert.equal(new Set(results.map(r => r.record_id)).size, 1);
            assert.equal(results.filter(r => !r.existed).length, 1);
            assert.equal((await db.getStats()).total, 1);
        } finally { await second.close(); }
    });
});

test('video channel filters and statistics separate video channels from WeChat articles', async () => {
    await withTempDb(async db => {
        await db.addRecord({ title: '公众号', source_url: 'https://mp.weixin.qq.com/s/article' });
        await db.addRecord({ title: '视频号链接', source_url: 'https://channels.weixin.qq.com/web/pages/feed?id=1' });
        await db.addRecord({ title: '视频号标识', source_url: 'wxchannels:123' });
        await db.addRecord({ title: '分享链接', source_url: 'https://weixin.qq.com/sph/ABC' });
        assert.equal((await db.getArticles({ source: 'wxchannels' })).totalItems, 3);
        assert.equal((await db.getArticles({ source: 'wechat' })).totalItems, 1);
        assert.equal((await db.getArticles({ source: 'other' })).totalItems, 0);
        assert.equal((await db.getStats()).sources.wxchannels, 3);
    });
});

test('douyin and xiaohongshu filters and stats include short and variant domains', async () => {
    await withTempDb(async db => {
        await db.addRecord({ title: '抖音主站', source_url: 'https://www.douyin.com/video/7123456789' });
        await db.addRecord({ title: '抖音短链', source_url: 'https://v.douyin.com/iRNBho6u/' });
        await db.addRecord({ title: '抖音分享', source_url: 'https://www.iesdouyin.com/share/video/7123456789' });
        await db.addRecord({ title: '小红书主站', source_url: 'https://www.xiaohongshu.com/discovery/item/abc?type=video' });
        await db.addRecord({ title: '小红书短链', source_url: 'https://xhslink.cn/o/6WhdEM8KwKL' });
        assert.equal((await db.getArticles({ source: 'douyin' })).totalItems, 3);
        assert.equal((await db.getArticles({ source: 'xiaohongshu' })).totalItems, 2);
        assert.equal((await db.getArticles({ source: 'other' })).totalItems, 0);
        const stats = await db.getStats();
        assert.equal(stats.sources.douyin, 3);
        assert.equal(stats.sources.xiaohongshu, 2);
    });
});
