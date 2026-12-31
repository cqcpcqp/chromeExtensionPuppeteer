import test from 'node:test';
import assert from 'node:assert/strict';

import { Browser } from '../src/browser.js';
import { NetworkTracker } from '../src/network.js';
import { createFakeChrome } from './helpers/fake-chrome.js';
import { setupDom } from './helpers/dom.js';

async function setup(t) {
  const { window, cleanup } = setupDom('<!doctype html><html><head><title>Initial</title></head><body><h1>Hi</h1></body></html>');
  const chrome = createFakeChrome();
  const browser = await Browser.attach({ chrome, timeout: 200, idleTime: 30 });
  t.after(async () => {
    await browser.disconnect();
    cleanup();
  });
  return { chrome, browser, window };
}

test('Browser.attach returns pages for existing tabs and reuses wrappers', async (t) => {
  const { chrome, browser } = await setup(t);
  await chrome.tabs.create({ url: 'https://a.test/' });
  await chrome.tabs.create({ url: 'https://b.test/' });

  const pages = await browser.pages();
  assert.equal(pages.length, 2);
  assert.deepEqual(pages.map((p) => p.tabId).sort(), [1, 2]);
  assert.equal(await pages[0].url(), 'https://a.test/');
  const again = await browser.pages();
  assert.equal(again[0], pages[0]);
});

test('newPage creates a tab and returns a Page', async (t) => {
  const { chrome, browser } = await setup(t);
  const page = await browser.newPage('https://new.test/');
  assert.ok(page.tabId > 0);
  assert.equal(await page.url(), 'https://new.test/');
  assert.ok(chrome.calls.some(([name, url]) => name === 'tabs.create' && url === 'https://new.test/'));
});

test('goto waits for load and updates url', async (t) => {
  const { browser } = await setup(t);
  const page = await browser.newPage('about:blank');
  await page.goto('https://example.org/');
  assert.equal(await page.url(), 'https://example.org/');
});

test('goto rejects with TimeoutError when no load event arrives', async (t) => {
  const { chrome, browser } = await setup(t);
  const page = await browser.newPage('about:blank');
  chrome.setManualNavigation(true);
  await assert.rejects(page.goto('https://stuck.test/', { timeout: 30 }), (error) => error.code === 'TIMEOUT');
});

test('goto resolves when tab is already on the same URL and load fires', async (t) => {
  const { browser } = await setup(t);
  const page = await browser.newPage('about:blank');
  await page.goto('https://same.test/');
  await page.goto('https://same.test/');
  assert.equal(await page.url(), 'https://same.test/');
});

test('goto propagates a tabs.update failure instead of hanging', async (t) => {
  const { chrome, browser } = await setup(t);
  const page = await browser.newPage('about:blank');
  const originalUpdate = chrome.tabs.update;
  chrome.tabs.update = async () => {
    throw new Error('cannot navigate');
  };
  await assert.rejects(page.goto('https://bad.test/', { timeout: 100 }), /cannot navigate/);
  chrome.tabs.update = originalUpdate;
});

test('reload triggers a reload and waits', async (t) => {
  const { chrome, browser } = await setup(t);
  const page = await browser.newPage('about:blank');
  await page.reload();
  assert.ok(chrome.calls.some(([name]) => name === 'tabs.reload'));
});

test('goBack/goForward execute history and resolve even with no navigation event', async (t) => {
  const { chrome, browser } = await setup(t);
  const page = await browser.newPage('about:blank');
  chrome.setManualNavigation(true);
  await page.goBack({ timeout: 30 });
  await page.goForward({ timeout: 30 });
  const historyCalls = chrome.calls.filter(([name, , arg]) => name === 'scripting.executeScript' && arg === 'history');
  assert.equal(historyCalls.length, 2);
});

test('close marks the page closed and emits close', async (t) => {
  const { browser } = await setup(t);
  const page = await browser.newPage();
  let closed = false;
  page.on('close', () => {
    closed = true;
  });
  await page.close();
  assert.equal(page.isClosed(), true);
  assert.equal(closed, true);
});

test('closing a tab from outside emits close on the Page', async (t) => {
  const { chrome, browser } = await setup(t);
  const page = await browser.newPage();
  let closed = false;
  page.on('close', () => {
    closed = true;
  });
  await chrome.tabs.remove(page.tabId);
  assert.equal(closed, true);
});

test('operations on a closed page throw TargetClosedError', async (t) => {
  const { browser } = await setup(t);
  const page = await browser.newPage();
  await page.close();
  await assert.rejects(page.url(), (error) => error.code === 'TARGET_CLOSED');
  await assert.rejects(page.goto('https://x.test/'), (error) => error.code === 'TARGET_CLOSED');
});

test('page.title/content/url read from the injected page', async (t) => {
  const { browser } = await setup(t);
  const page = await browser.newPage('about:blank');
  assert.equal(await page.title(), 'Initial');
  assert.match(await page.content(), /<h1>Hi<\/h1>/);
  assert.equal(await page.url(), 'about:blank');
});

test('page.evaluate runs a function in the page and returns the result', async (t) => {
  const { browser } = await setup(t);
  const page = await browser.newPage('about:blank');
  const result = await page.evaluate((a, b) => a + b, 2, 3);
  assert.equal(result, 5);
  const fromDom = await page.evaluate(() => document.querySelector('h1').textContent);
  assert.equal(fromDom, 'Hi');
});

test('page.evaluate rejects string expressions with UnsupportedError', async (t) => {
  const { browser } = await setup(t);
  const page = await browser.newPage();
  await assert.rejects(page.evaluate('1 + 1'), (error) => error.code === 'UNSUPPORTED');
});

test('page.evaluate surfaces page exceptions as rejected promises', async (t) => {
  const { browser } = await setup(t);
  const page = await browser.newPage();
  await assert.rejects(
    page.evaluate(() => {
      throw new Error('page exploded');
    }),
    /page exploded/,
  );
});

test('page.waitForLoadState returns when the document is complete', async (t) => {
  const { browser } = await setup(t);
  const page = await browser.newPage('about:blank');
  await page.waitForLoadState('load', { timeout: 200 });
  await page.waitForLoadState('domcontentloaded', { timeout: 200 });
});

test('console listeners trigger monitor installation and emit events', async (t) => {
  const { browser, window } = await setup(t);
  const page = await browser.newPage('about:blank');
  const seen = [];
  page.on('console', (event) => seen.push(event));
  // Let the async monitor installation + first pump tick happen.
  await new Promise((r) => setTimeout(r, 30));
  window.console.log('from page', 1);
  await new Promise((r) => setTimeout(r, 350));
  assert.ok(seen.some((e) => e.text.includes('from page 1')), JSON.stringify(seen));
  page.removeAllListeners();
});

test('pageerror listeners receive uncaught page errors', async (t) => {
  const { browser, window } = await setup(t);
  const page = await browser.newPage('about:blank');
  const seen = [];
  page.on('pageerror', (event) => seen.push(event));
  await new Promise((r) => setTimeout(r, 30));
  // jsdom reports uncaught timer errors to its virtual console rather than
  // dispatching a window `error` event, so dispatch the event directly.
  window.dispatchEvent(new window.ErrorEvent('error', { message: 'page boom', error: new Error('page boom') }));
  await new Promise((r) => setTimeout(r, 350));
  assert.ok(seen.some((e) => e.text.includes('page boom')), JSON.stringify(seen));
  page.removeAllListeners();
});

test('Unsupported CDP-only APIs throw UnsupportedError', async (t) => {
  const { browser } = await setup(t);
  const page = await browser.newPage();
  await assert.rejects(page.setRequestInterception(), (error) => error.code === 'UNSUPPORTED');
  await assert.rejects(page.route(), (error) => error.code === 'UNSUPPORTED');
  await assert.rejects(page.pdf(), (error) => error.code === 'UNSUPPORTED');
  await assert.rejects(browser.newContext(), (error) => error.code === 'UNSUPPORTED');
  await assert.rejects(browser.close(), (error) => error.code === 'UNSUPPORTED');
});

test('bringToFront activates the tab and focuses its window', async (t) => {
  const { chrome, browser } = await setup(t);
  const page = await browser.newPage();
  await page.bringToFront();
  assert.ok(chrome.calls.some(([name, id, props]) => name === 'tabs.update' && id === page.tabId && props.active === true));
  assert.ok(chrome.calls.some(([name]) => name === 'windows.update'));
});

test('disconnect stops routing events to pages', async (t) => {
  const { chrome, browser } = await setup(t);
  const page = await browser.newPage();
  let closed = 0;
  page.on('close', () => closed++);
  await browser.disconnect();
  await chrome.tabs.remove(page.tabId);
  assert.equal(closed, 1); // emitted by disconnect, not by later tab removal
  assert.equal(browser.isConnected(), false);
});

test('NetworkTracker tracks pending requests and waits for idle', async (t) => {
  const chrome = createFakeChrome();
  const tracker = new NetworkTracker({ chrome, idleTime: 30 });
  t.after(() => tracker.disconnect());

  chrome.emitWebRequest('request', { tabId: 1, requestId: 'r1', url: 'https://x.test/a' });
  assert.equal(tracker.pending(1), 1);
  assert.equal(tracker.isIdle(1), false);

  const idle = tracker.waitForIdle(1, { idleTime: 30, timeout: 500 });
  setTimeout(() => {
    chrome.emitWebRequest('completed', { tabId: 1, requestId: 'r1', url: 'https://x.test/a' });
  }, 20);
  await idle;
  assert.equal(tracker.pending(1), 0);
});

test('NetworkTracker idle wait times out when requests never settle', async (t) => {
  const chrome = createFakeChrome();
  const tracker = new NetworkTracker({ chrome, idleTime: 30 });
  t.after(() => tracker.disconnect());
  chrome.emitWebRequest('request', { tabId: 1, requestId: 'r1', url: 'https://x.test/a' });
  await assert.rejects(tracker.waitForIdle(1, { idleTime: 30, timeout: 80 }), (error) => error.code === 'TIMEOUT');
});

test('NetworkTracker resolves networkidle navigation after load when quiet', async (t) => {
  const { browser } = await setup(t);
  const page = await browser.newPage('about:blank');
  await page.goto('https://idle.test/', { waitUntil: 'networkidle', timeout: 500 });
  assert.equal(await page.url(), 'https://idle.test/');
});

test('waitForTimeout resolves after the given delay', async (t) => {
  const { browser } = await setup(t);
  const page = await browser.newPage();
  const started = Date.now();
  await page.waitForTimeout(40);
  assert.ok(Date.now() - started >= 35);
});
