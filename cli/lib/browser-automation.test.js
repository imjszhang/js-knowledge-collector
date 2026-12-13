import assert from 'node:assert/strict';
import test from 'node:test';
import BrowserAutomation from './browser-automation.js';
import { resolveBrowserTarget } from './scraper.js';

function createSilentLogger() {
    return { info() {}, warn() {}, error() {}, debug() {} };
}

test('openOrReuseTab matches tab in secondary browser and routes subsequent calls to its target', async () => {
    const ba = new BrowserAutomation('ws://127.0.0.1:18080', { logger: createSilentLogger() });
    const recorded = [];
    const chromeClientId = 'chrome-client-1';
    const firefoxClientId = 'firefox-client-2';

    ba._client = {
        async getTabs() {
            return {
                activeTabId: '100',
                tabs: [
                    { id: '100', url: 'https://example.com/home', status: 'complete' },
                    { id: '1', url: 'https://example.com/post/42', status: 'complete' },
                ],
                browsers: [
                    {
                        clientId: chromeClientId,
                        browserName: 'chrome',
                        tabs: [{ id: '100', url: 'https://example.com/home', status: 'complete' }],
                    },
                    {
                        clientId: firefoxClientId,
                        browserName: 'firefox',
                        tabs: [{ id: '1', url: 'https://example.com/post/42', status: 'complete' }],
                    },
                ],
            };
        },
        async executeScript(tabId, _code, opts) {
            recorded.push(['executeScript', tabId, opts?.target]);
            return { readyState: 'complete', url: 'https://example.com/post/42', title: 'Example' };
        },
        async getTabHtml(tabId, opts) {
            recorded.push(['getTabHtml', tabId, opts?.target]);
            return '<html><body>ok</body></html>';
        },
        async closeTab(tabId, opts) {
            recorded.push(['closeTab', tabId, opts?.target]);
            return true;
        },
    };

    const result = await ba.scrapePage('https://example.com/post/42', { reuseTab: true, closeAfter: true });
    assert.equal(result.tabId, '1');
    assert.equal(result.isReused, true);
    assert.equal(result.target, firefoxClientId);
    assert.deepEqual(recorded, [
        ['getTabHtml', '1', firefoxClientId],
        ['closeTab', '1', firefoxClientId],
    ]);

    await ba.executeScript('99', '1+1', { target: chromeClientId });
    assert.deepEqual(recorded[2], ['executeScript', '99', chromeClientId]);
});

test('openOrReuseTab respects explicit target filter and binds target for newly opened tabs', async () => {
    const ba = new BrowserAutomation('ws://127.0.0.1:18080', { logger: createSilentLogger() });
    const calls = [];

    ba._client = {
        async getTabs() {
            return {
                tabs: [{ id: '10', url: 'https://example.com/post/99', status: 'complete' }],
                browsers: [
                    {
                        clientId: 'chrome-1',
                        browserName: 'chrome',
                        tabs: [{ id: '10', url: 'https://example.com/post/99', status: 'complete' }],
                    },
                    {
                        clientId: 'firefox-2',
                        browserName: 'firefox',
                        tabs: [],
                    },
                ],
            };
        },
        async openUrl(url, tabId, windowId, opts) {
            calls.push(['openUrl', url, tabId, windowId, opts?.target]);
            return '55';
        },
        async getTabHtml(tabId, opts) {
            calls.push(['getTabHtml', tabId, opts?.target]);
            return '<html><body>new</body></html>';
        },
        async closeTab(tabId, opts) {
            calls.push(['closeTab', tabId, opts?.target]);
            return true;
        },
    };

    const opened = await ba.openOrReuseTab('https://example.com/post/99', { target: 'firefox-2' });
    assert.equal(opened.isReused, false);
    assert.equal(opened.tabId, '55');
    assert.equal(opened.target, 'firefox-2');

    await ba.getTabHtml('55');
    await ba.closeTab('55');
    assert.deepEqual(calls, [
        ['openUrl', 'https://example.com/post/99', null, null, 'firefox-2'],
        ['getTabHtml', '55', 'firefox-2'],
        ['closeTab', '55', 'firefox-2'],
    ]);
});

test('openOrReuseTab keeps compatibility with legacy tabs-only responses', async () => {
    const ba = new BrowserAutomation('ws://127.0.0.1:18080', { logger: createSilentLogger() });
    ba._client = {
        async getTabs() {
            return {
                tabs: [{ id: 7, url: 'https://example.com/legacy', status: 'complete' }],
            };
        },
    };

    const res = await ba.openOrReuseTab('https://example.com/legacy');
    assert.equal(res.tabId, 7);
    assert.equal(res.isReused, true);
    assert.equal(res.target, null);
});

test('resolveBrowserTarget matches domain suffixes with longest-match precedence and falls back cleanly', () => {
    const cfg = {
        target: 'chrome',
        domainTargets: {
            'x.com': 'firefox',
            'twitter.com': 'firefox',
            '.example.com': 'firefox',
            'sub.example.com': 'edge',
        },
    };

    assert.equal(resolveBrowserTarget('https://x.com/user/status/1', cfg), 'firefox');
    assert.equal(resolveBrowserTarget('https://mobile.twitter.com/user/status/1', cfg), 'firefox');
    assert.equal(resolveBrowserTarget('https://www.example.com/page', cfg), 'firefox');
    assert.equal(resolveBrowserTarget('https://sub.example.com/page', cfg), 'edge');
    assert.equal(resolveBrowserTarget('https://x.com.evil.test/status/1', cfg), 'chrome');
    assert.equal(resolveBrowserTarget('not-a-url', cfg), 'chrome');
    assert.equal(resolveBrowserTarget('https://example.org', {}), null);
});
