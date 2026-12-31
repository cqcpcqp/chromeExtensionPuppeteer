import test from 'node:test';
import assert from 'node:assert/strict';

import { Browser } from '../src/index.js';
import { HTTPRequest, HTTPResponse } from '../src/network-models.js';
import { createFakeChrome } from './helpers/fake-chrome.js';
import { setupDom } from './helpers/dom.js';

async function setup(t) {
  const { window, cleanup } = setupDom('<!doctype html><html><body><h1>Hi</h1></body></html>');
  const chrome = createFakeChrome();
  const browser = await Browser.attach({ chrome, timeout: 150, idleTime: 20 });
  const page = await browser.newPage('about:blank');
  t.after(async () => {
    await browser.disconnect();
    cleanup();
  });
  return { window, chrome, browser, page };
}

const REQUEST = {
  tabId: 1,
  requestId: 'r1',
  url: 'https://api.test/items?q=1',
  method: 'POST',
  type: 'xmlhttprequest',
  frameId: 0,
  requestHeaders: [
    { name: 'Content-Type', value: 'application/json' },
    { name: 'X-Test', value: 'one' },
    { name: 'X-Test', value: 'two' },
    { name: 'Bad Header', value: 'ignored' },
  ],
  requestBody: { raw: '{"a":1}' },
};

const RESPONSE = {
  tabId: 1,
  requestId: 'r1',
  url: 'https://api.test/items?q=1',
  statusCode: 201,
  statusLine: 'HTTP/1.1 201 Created',
  responseHeaders: [{ name: 'Content-Type', value: 'application/json' }],
};

test('request event delivers an HTTPRequest with Playwright-style metadata', async (t) => {
  const { chrome, page } = await setup(t);
  const seen = [];
  page.on('request', (request) => seen.push(request));

  chrome.emitWebRequest('request', REQUEST);
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(seen.length, 1);
  const req = seen[0];
  assert.ok(req instanceof HTTPRequest);
  assert.equal(req.url(), 'https://api.test/items?q=1');
  assert.equal(req.method(), 'POST');
  assert.deepEqual(req.headers(), {
    'content-type': 'application/json',
    'x-test': 'one, two',
  });
  assert.equal(req.resourceType(), 'xmlhttprequest');
  assert.equal(req.isNavigationRequest(), false);
  assert.equal(req.postData(), '{"a":1}');
  assert.deepEqual(req.postDataJSON(), { a: 1 });
});

test('response event delivers an HTTPResponse linked to its request', async (t) => {
  const { chrome, page } = await setup(t);
  const requests = [];
  const responses = [];
  page.on('request', (r) => requests.push(r));
  page.on('response', (r) => responses.push(r));

  chrome.emitWebRequest('request', REQUEST);
  chrome.emitWebRequest('response', RESPONSE);
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(responses.length, 1);
  const res = responses[0];
  assert.ok(res instanceof HTTPResponse);
  assert.equal(res.status(), 201);
  assert.equal(res.ok(), true);
  assert.equal(res.statusText(), 'HTTP/1.1 201 Created');
  assert.deepEqual(res.headers(), { 'content-type': 'application/json' });
  assert.equal(res.request(), requests[0]);
  assert.equal(res.url(), REQUEST.url);
});

test('response body methods throw UnsupportedError instead of hanging', async (t) => {
  const { chrome, page } = await setup(t);
  const responses = [];
  page.on('response', (r) => responses.push(r));
  chrome.emitWebRequest('request', REQUEST);
  chrome.emitWebRequest('response', RESPONSE);
  await new Promise((r) => setTimeout(r, 10));

  const res = responses[0];
  for (const method of ['text', 'json', 'body']) {
    await assert.rejects(res[method](), (error) => error.code === 'UNSUPPORTED');
  }
});

test('requestfinished fires when a request completes', async (t) => {
  const { chrome, page } = await setup(t);
  const finished = [];
  page.on('requestfinished', (req, res) => finished.push({ req, res }));
  chrome.emitWebRequest('request', REQUEST);
  chrome.emitWebRequest('response', RESPONSE);
  chrome.emitWebRequest('completed', RESPONSE);
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(finished.length, 1);
  assert.ok(finished[0].req instanceof HTTPRequest);
  assert.ok(finished[0].res instanceof HTTPResponse);
});

test('requestfailed carries the failure reason', async (t) => {
  const { chrome, page } = await setup(t);
  const failed = [];
  page.on('requestfailed', (req) => failed.push(req));
  chrome.emitWebRequest('request', REQUEST);
  chrome.emitWebRequest('error', { ...REQUEST, error: 'net::ERR_ABORTED' });
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(failed.length, 1);
  assert.equal(await failed[0].failure(), 'net::ERR_ABORTED');
});

test('network events are routed to the matching tab only', async (t) => {
  const { chrome, browser, page } = await setup(t);
  const other = await browser.newPage('about:blank');
  const seenA = [];
  const seenB = [];
  page.on('request', () => seenA.push(1));
  other.on('request', () => seenB.push(1));
  chrome.emitWebRequest('request', { ...REQUEST, tabId: other.tabId });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(seenA.length, 0);
  assert.equal(seenB.length, 1);
});

test('request.abort/continue/respond throw UnsupportedError', async () => {
  const req = new HTTPRequest(REQUEST);
  for (const method of ['abort', 'continue', 'respond']) {
    await assert.rejects(req[method](), (error) => error.code === 'UNSUPPORTED');
  }
});

// --- cookies & screenshot ---

test('page.cookies returns chrome cookie objects in Playwright shape', async (t) => {
  const { chrome, page } = await setup(t);
  await page.goto('https://example.test/');
  chrome.cookiesStore.push({
    name: 'sid',
    value: 'abc',
    url: 'https://example.test/',
    domain: 'example.test',
    path: '/',
    expirationDate: 1234567890,
    httpOnly: true,
    secure: true,
    sameSite: 'Lax',
  });
  const cookies = await page.cookies();
  assert.equal(cookies.length, 1);
  assert.deepEqual(cookies[0], {
    name: 'sid',
    value: 'abc',
    domain: 'example.test',
    path: '/',
    expires: 1234567890,
    httpOnly: true,
    secure: true,
    sameSite: 'Lax',
  });
});

test('page.addCookies and clearCookies round-trip', async (t) => {
  const { chrome, page } = await setup(t);
  await page.goto('https://example.test/');
  await page.addCookies([{ name: 'token', value: 'xyz', url: 'https://example.test/' }]);
  assert.ok(chrome.cookiesStore.some((c) => c.name === 'token' && c.value === 'xyz'));
  await page.clearCookies();
  assert.equal(chrome.cookiesStore.length, 0);
});

test('page.screenshot activates the tab and returns a PNG data URL', async (t) => {
  const { chrome, page } = await setup(t);
  const shot = await page.screenshot();
  assert.equal(shot.format, 'png');
  assert.equal(shot.visibleOnly, true);
  assert.equal(shot.fullPage, false);
  assert.match(shot.dataUrl, /^data:image\/png;base64,/);
  assert.ok(chrome.calls.some(([name, id, props]) => name === 'tabs.update' && id === page.tabId && props.active === true));
});
