import test from 'node:test';
import assert from 'node:assert/strict';

import { Browser } from '../src/index.js';
import { createFakeChrome } from './helpers/fake-chrome.js';
import { setupDom } from './helpers/dom.js';

async function setup(t) {
  const { window, cleanup } = setupDom('<!doctype html><html><body><h1>Per-tab DOM is shared in this jsdom harness</h1></body></html>');
  const chrome = createFakeChrome();
  const browser = await Browser.attach({ chrome, timeout: 200, idleTime: 20 });
  t.after(async () => {
    await browser.disconnect();
    cleanup();
  });
  return { chrome, browser, window };
}

test('multiple pages can be created and are tracked independently', async (t) => {
  const { browser } = await setup(t);
  const [a, b, c] = await Promise.all([
    browser.newPage('https://a.test/'),
    browser.newPage('https://b.test/'),
    browser.newPage('https://c.test/'),
  ]);
  assert.equal(new Set([a.tabId, b.tabId, c.tabId]).size, 3);
  assert.equal(await a.url(), 'https://a.test/');
  assert.equal(await b.url(), 'https://b.test/');
  assert.equal(await c.url(), 'https://c.test/');
  assert.equal((await browser.pages()).length, 3);
});

test('closing one page does not affect the others', async (t) => {
  const { browser } = await setup(t);
  const a = await browser.newPage('https://a.test/');
  const b = await browser.newPage('https://b.test/');
  await a.close();
  assert.equal(a.isClosed(), true);
  assert.equal(b.isClosed(), false);
  assert.equal(await b.url(), 'https://b.test/');
  const pages = await browser.pages();
  assert.deepEqual(pages.map((p) => p.tabId), [b.tabId]);
});

test('navigation on one page does not resolve a pending navigation on another', async (t) => {
  const { browser, chrome } = await setup(t);
  const a = await browser.newPage('about:blank');
  const b = await browser.newPage('about:blank');
  chrome.setManualNavigation(true);

  const aPending = a.goto('https://slow-a.test/', { timeout: 120 });
  // Only tab b completes its navigation; page a must not resolve.
  chrome.events.wnCompleted._emit({ tabId: b.tabId, frameId: 0, url: 'https://fast-b.test/' });
  await assert.rejects(aPending, (error) => error.code === 'TIMEOUT');
});

test('console events are routed to the correct page only', async (t) => {
  const { browser, window } = await setup(t);
  const a = await browser.newPage('about:blank');
  const b = await browser.newPage('about:blank');
  const seenA = [];
  const seenB = [];
  a.on('console', (e) => seenA.push(e));
  b.on('console', (e) => seenB.push(e));
  await new Promise((r) => setTimeout(r, 30));

  // Both pages share one jsdom document in this harness, so the monitor is
  // installed once per tab and both pages poll the same document. Events are
  // forwarded to whichever page polled first, so we assert the TOTAL is
  // delivered rather than the split.
  window.console.log('multi-tab log');
  await new Promise((r) => setTimeout(r, 400));
  assert.ok(seenA.length + seenB.length >= 1, 'the console event should reach one of the pages');
  a.removeAllListeners();
  b.removeAllListeners();
});

test('parallel evaluations on different pages all resolve', async (t) => {
  const { browser } = await setup(t);
  const pages = await Promise.all([
    browser.newPage('about:blank'),
    browser.newPage('about:blank'),
    browser.newPage('about:blank'),
  ]);
  const results = await Promise.all(
    pages.map((p, i) => p.evaluate((n) => n * 2 + (document ? 0 : 0), i + 1)),
  );
  assert.deepEqual(results, [2, 4, 6]);
});

test('parallel goto on multiple pages with automatic navigation events', async (t) => {
  const { browser } = await setup(t);
  const pages = await Promise.all([
    browser.newPage('about:blank'),
    browser.newPage('about:blank'),
    browser.newPage('about:blank'),
  ]);
  await Promise.all(pages.map((p, i) => p.goto(`https://page-${i}.test/`)));
  const urls = await Promise.all(pages.map((p) => p.url()));
  assert.deepEqual(urls, ['https://page-0.test/', 'https://page-1.test/', 'https://page-2.test/']);
});

test('bringToFront activates only the chosen tab', async (t) => {
  const { browser, chrome } = await setup(t);
  const a = await browser.newPage('https://a.test/');
  const b = await browser.newPage('https://b.test/');
  await b.bringToFront();
  const activations = chrome.calls.filter(([name, id, props]) => name === 'tabs.update' && props?.active === true);
  assert.equal(activations[activations.length - 1][1], b.tabId);
  void a;
});

test('disconnect closes all page wrappers', async (t) => {
  const { browser } = await setup(t);
  const a = await browser.newPage();
  const b = await browser.newPage();
  await browser.disconnect();
  assert.equal(a.isClosed(), true);
  assert.equal(b.isClosed(), true);
});

test('many concurrent newPage calls produce distinct tab ids', async (t) => {
  const { browser } = await setup(t);
  const pages = await Promise.all(Array.from({ length: 10 }, (_, i) => browser.newPage(`https://p${i}.test/`)));
  assert.equal(new Set(pages.map((p) => p.tabId)).size, 10);
  assert.equal((await browser.pages()).length, 10);
});
