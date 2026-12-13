import assert from 'node:assert/strict';
import test from 'node:test';
import WebScraper, { decodeWechatJsString, extractWechatCgiData } from './web-scraper.js';

test('decodeWechatJsString unescapes JS hex escapes and HTML entities', () => {
    assert.equal(decodeWechatJsString('hello\\x0a\\x0a\\x26gt; quoted &amp; safe<br/>end'), 'hello\n\n> quoted & safe\nend');
});

test('WebScraper preserves traditional .rich_media_content WeChat article extraction', async () => {
    const html = `<!doctype html>
    <html>
      <head>
        <meta name="description" content="传统图文摘要" />
        <meta name="author" content="测试作者" />
        <meta property="og:image" content="https://example.com/cover.png" />
      </head>
      <body>
        <h1 class="rich_media_title"> 传统图文标题 </h1>
        <div class="rich_media_content" id="js_content">
          <p>第一段正文。</p>
          <p>第二段包含<strong>重点</strong>说明。</p>
        </div>
      </body>
    </html>`;

    const scraper = new WebScraper('https://mp.weixin.qq.com/s/test-classic-article');
    const result = await scraper.scrapeFromHtml(html);
    assert.equal(result.error, '0');
    assert.equal(result.data.title, '传统图文标题');
    assert.equal(result.data.author, '测试作者');
    assert.equal(result.data.description, '传统图文摘要');
    assert.equal(result.data.cover_url, 'https://example.com/cover.png');
    assert.match(result.data.content, /第一段正文。/);
    assert.match(result.data.content, /\*\*重点\*\*/);
});

test('WebScraper extracts WeChat short-text post (item_show_type 10) from window.cgiDataNew', async () => {
    const html = `<!doctype html>
    <html>
      <head><title></title></head>
      <body>
        <script>
          window.cgiDataNew = {
            nick_name: '示例作者号',
            title: '短图文测试标题',
            desc: '',
            content_noencode: '第一行正文内容\\x0a\\x0a\\x26gt;\\x26gt; 提示词段落\\x0a包含结尾。',
            cdn_url: '',
            picture_page_info_list: []
          };
        </script>
      </body>
    </html>`;

    const scraper = new WebScraper('https://mp.weixin.qq.com/s/test-short-text');
    const result = await scraper.scrapeFromHtml(html);
    assert.equal(result.error, '0');
    assert.equal(result.data.title, '短图文测试标题');
    assert.equal(result.data.author, '示例作者号');
    assert.equal(result.data.content, '第一行正文内容\n\n>> 提示词段落\n包含结尾。');
    assert.match(result.data.description, /^第一行正文内容/);
});

test('extractWechatCgiData and WebScraper extract picture_page_info_list images cleanly', async () => {
    const html = `<!doctype html>
    <html>
      <body>
        <script>
          window.cgiDataNew = {
            nick_name: '图集作者',
            title: '小绿书图集测试',
            desc: '图集描述',
            content_noencode: '',
            picture_page_info_list: [
              { cdn_url: 'https://example.com/img1.jpg' },
              { cdn_url: 'https://example.com/img1.jpg' },
              { cdn_url: 'https://example.com/img2.jpg?from=1&amp;size=large' }
            ],
            text_page_info: {
              content: '来自 text_page_info 的说明正文'
            }
          };
        </script>
      </body>
    </html>`;

    const cgi = extractWechatCgiData(html);
    assert.equal(cgi.content, '来自 text_page_info 的说明正文');
    assert.deepEqual(cgi.imageUrls, [
        'https://example.com/img1.jpg',
        'https://example.com/img2.jpg?from=1&size=large',
    ]);

    const scraper = new WebScraper('https://mp.weixin.qq.com/s/test-image-post');
    const result = await scraper.scrapeFromHtml(html);
    assert.equal(result.error, '0');
    assert.equal(result.data.cover_url, 'https://example.com/img1.jpg');
    assert.equal(result.data.content, '来自 text_page_info 的说明正文');
    assert.deepEqual(result.data.image_urls, [
        'https://example.com/img1.jpg',
        'https://example.com/img2.jpg?from=1&size=large',
    ]);
});
