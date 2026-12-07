import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { load } from 'cheerio';
const html = fs.readFileSync(new URL('../../src/index.html', import.meta.url), 'utf8');
const $ = load(html);
const script = $('script:not([src])').last().text();
new vm.Script(script);
const context = vm.createContext({ URL });
vm.runInContext(script.slice(script.indexOf('        function contentType('), script.indexOf('        // Reading cards')), context);
const kind = url => context.contentType({ source_url: url });
test('content type distinguishes video links, articles and misleading hosts', () => {
    assert.ok($('.filter-btn[data-source="douyin"]').length === 1);
    assert.ok($('.filter-btn[data-source="xiaohongshu"]').length === 1);
    for (const url of [
        'https://youtu.be/123', 'https://www.youtube.com/watch?v=123', 'https://youtube.com/shorts/123',
        'https://www.bilibili.com/video/BV123', 'https://b23.tv/abc',
        'https://www.douyin.com/video/7123456789', 'https://www.douyin.com/share/video/7123456789',
        'https://www.iesdouyin.com/share/video/7123456789', 'https://www.douyin.com/jingxuan?modal_id=7123456789',
        'https://v.douyin.com/iRNBho6u/',
        'https://www.xiaohongshu.com/discovery/item/6b0d4de5000000002b019c40?type=video',
        'https://www.xiaohongshu.com/explore/6b0d4de5000000002b019c40?type=video',
    ]) assert.equal(kind(url), 'video', url);
    for (const url of [
        'https://mp.weixin.qq.com/s/abc', 'https://www.bilibili.com/read/cv123', 'https://youtube.com/@channel',
        'https://example.com/?url=youtube.com/watch', 'https://youtube.com.evil.test/watch?v=1', '',
        'https://www.xiaohongshu.com/explore/6b0d4de5000000002b019c40',
        'https://www.douyin.com/user/123', 'https://douyin.com.evil.test/video/1',
    ]) assert.equal(kind(url), 'article', url);
    for (const url of ['https://channels.weixin.qq.com/web/pages/feed?objectId=1', 'wxchannels:123', 'https://weixin.qq.com/sph/ALRJZXDVbX']) assert.equal(kind(url), 'wxchannels');
});
test('detectPlatform recognizes douyin and xiaohongshu short links', () => {
    const detectCtx = vm.createContext({ URL });
    vm.runInContext(script.slice(script.indexOf('        function detectPlatform('), script.indexOf('        // Format date')), detectCtx);
    assert.equal(detectCtx.detectPlatform('https://www.douyin.com/video/7123456789').name, '抖音');
    assert.equal(detectCtx.detectPlatform('https://v.douyin.com/iRNBho6u/').name, '抖音');
    assert.equal(detectCtx.detectPlatform('https://www.iesdouyin.com/share/video/7123456789').name, '抖音');
    assert.equal(detectCtx.detectPlatform('https://www.xiaohongshu.com/explore/123').name, '小红书');
    assert.equal(detectCtx.detectPlatform('https://xhslink.cn/o/6WhdEM8KwKL').name, '小红书');
});
test('card rendering differentiates reading and watching and escapes stored text', () => {
    const fakeDocument = { createElement() { return { addEventListener() {}, querySelectorAll() { return []; }, querySelector() { return null; } }; } };
    Object.assign(context, { document: fakeDocument, detectPlatform: () => ({name:'测试',color:'#000'}), formatDate: () => '', truncateText: text => text, openModal() {} });
    vm.runInContext(script.slice(script.indexOf('        function createArticleCard('), script.indexOf('        // Modal functions')), context);
    const article = context.createArticleCard({title:'<img onerror=alert(1)>',summary:'正文',source_url:'https://mp.weixin.qq.com/s/1'});
    assert.match(article.className, /reading-card/);
    assert.match(article.innerHTML, /阅读原文/);
    assert.doesNotMatch(article.innerHTML, /video-cover|<img onerror/);
    const video = context.createArticleCard({source_url:'https://channels.weixin.qq.com/web/pages/feed?id=1'});
    assert.match(video.innerHTML, /video-cover/);
    assert.match(video.innerHTML, /视频号/);
    assert.match(video.innerHTML, /观看视频/);
    assert.equal(context.safeWebUrl('javascript:alert(1)'), '');
});
