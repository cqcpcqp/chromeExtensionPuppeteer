import test from 'node:test';
import assert from 'node:assert/strict';

import { Browser } from '../src/index.js';
import { Frame } from '../src/frame.js';
import { FrameManager } from '../src/frames.js';
import { createFakeChrome } from './helpers/fake-chrome.js';
import { setupDom } from './helpers/dom.js';

async function setup(t, html) {
  const { window, cleanup } = setupDom(html ?? '<!doctype html><html><body><h1>Main</h1></body></html>');
  const chrome = createFakeChrome();
  const browser = await Browser.attach({ chrome, timeout: 150, idleTime: 20 });
  const page = await browser.newPage('https://main.test/');
  t.after(async () => {
    await browser.disconnect();
    cleanup();
  });
  return { window, chrome, browser, page };
}

test('FrameManager tracks frames from webNavigation commits', async (t) => {
  const { chrome, page } = await setup(t);
  const manager = page._frameManager;
  assert.ok(manager instanceof FrameManager);

  chrome.emitFrameCommitted({ tabId: page.tabId, frameId: 0, url: 'https://main.test/' });
  chrome.emitFrameCommitted({ tabId: page.tabId, frameId: 11, parentFrameId: 0, url: 'https://embed.test/a' });
  chrome.emitFrameCommitted({ tabId: page.tabId, frameId: 12, parentFrameId: 11, url: 'https://embed.test/b' });

  const frames = manager.frames(page.tabId);
  assert.deepEqual(frames.map((f) => f.frameId).sort((a, b) => a - b), [0, 11, 12]);
  assert.equal(manager.frame(page.tabId, 11).parentFrameId, 0);
  assert.equal(manager.frame(page.tabId, 12).parentFrameId, 11);
  assert.deepEqual(manager.children(page.tabId, 0).map((f) => f.frameId), [11]);
  assert.deepEqual(manager.children(page.tabId, 0, true).map((f) => f.frameId), [11, 12]);
});

test('page.frames() and page.frame() return Frame objects', async (t) => {
  const { chrome, page } = await setup(t);
  chrome.emitFrameCommitted({ tabId: page.tabId, frameId: 11, parentFrameId: 0, url: 'https://embed.test/a' });

  const frames = page.frames();
  assert.equal(frames.length, 2);
  assert.ok(frames.every((f) => f instanceof Frame));
  assert.equal(page.mainFrame().frameId, 0);

  assert.equal(page.frame({ frameId: 11 })._url, 'https://embed.test/a');
  assert.equal(page.frame(11).frameId, 11);
  assert.equal(page.frame({ url: 'https://embed.test/a' }).frameId, 11);
  assert.equal(page.frame({ url: /embed\.test/ }).frameId, 11);
  assert.equal(page.frame({ frameId: 999 }), null);
});

test('a frame navigation error removes the subframe', async (t) => {
  const { chrome, page } = await setup(t);
  chrome.emitFrameCommitted({ tabId: page.tabId, frameId: 11, parentFrameId: 0, url: 'https://embed.test/a' });
  assert.equal(page.frames().length, 2);
  chrome.emitFrameError({ tabId: page.tabId, frameId: 11, url: 'https://embed.test/a' });
  assert.equal(page.frames().length, 1);
});

test('frame.locator() targets the frame document', async (t) => {
  const { chrome, page, window } = await setup(t);
  // Build a second document that represents the iframe content.
  const { JSDOM } = await import('jsdom');
  const frameDom = new JSDOM('<!doctype html><html><body><button id="in-frame">Frame Button</button></body></html>', {
    url: 'https://embed.test/a',
  });
  frameDom.window.Element.prototype.getBoundingClientRect = window.Element.prototype.getBoundingClientRect;
  frameDom.window.HTMLElement.prototype.scrollIntoView = () => {};
  chrome.frameDocs = new Map([[11, frameDom.window.document]]);
  chrome.emitFrameCommitted({ tabId: page.tabId, frameId: 11, parentFrameId: 0, url: 'https://embed.test/a' });
  t.after(() => frameDom.window.close());

  const frame = page.frame({ frameId: 11 });
  const button = frame.locator('#in-frame');
  assert.equal(await button.count(), 1);
  assert.equal(await button.innerText(), 'Frame Button');
  // Main document does not contain it.
  assert.equal(await page.locator('#in-frame').count(), 0);

  let clicks = 0;
  frameDom.window.document.querySelector('#in-frame').addEventListener('click', () => clicks++);
  await button.click();
  assert.equal(clicks, 1);
});

test('frame.evaluate runs in the frame document', async (t) => {
  const { chrome, page, window } = await setup(t);
  const { JSDOM } = await import('jsdom');
  const frameDom = new JSDOM('<!doctype html><html><body><h2>Inside</h2></body></html>', { url: 'https://embed.test/a' });
  chrome.frameDocs = new Map([[11, frameDom.window.document]]);
  chrome.emitFrameCommitted({ tabId: page.tabId, frameId: 11, parentFrameId: 0, url: 'https://embed.test/a' });
  t.after(() => frameDom.window.close());

  const frame = page.frame({ frameId: 11 });
  const heading = await frame.evaluate(() => document.querySelector('h2').textContent);
  assert.equal(heading, 'Inside');
  void window;
});

test('frame.snapshot produces a tree for that frame', async (t) => {
  const { chrome, page } = await setup(t);
  const { JSDOM } = await import('jsdom');
  const frameDom = new JSDOM('<!doctype html><html><body><button id="f">Frame Button</button></body></html>', {
    url: 'https://embed.test/a',
  });
  chrome.frameDocs = new Map([[11, frameDom.window.document]]);
  chrome.emitFrameCommitted({ tabId: page.tabId, frameId: 11, parentFrameId: 0, url: 'https://embed.test/a' });
  t.after(() => frameDom.window.close());
  // jsdom's getComputedStyle is per-window; patch visibility helpers by giving elements a rect.
  frameDom.window.Element.prototype.getBoundingClientRect = () => ({ x: 0, y: 0, width: 80, height: 20, top: 0, left: 0, right: 80, bottom: 20, toJSON() { return this; } });

  const frame = page.frame({ frameId: 11 });
  const snap = await frame.snapshot();
  assert.match(snap.tree, /button "Frame Button"/);
});

test('frame.childFrames and parentFrame relationships', async (t) => {
  const { chrome, page } = await setup(t);
  chrome.emitFrameCommitted({ tabId: page.tabId, frameId: 11, parentFrameId: 0, url: 'https://embed.test/a' });
  chrome.emitFrameCommitted({ tabId: page.tabId, frameId: 12, parentFrameId: 11, url: 'https://embed.test/b' });
  const parent = page.frame({ frameId: 11 });
  assert.deepEqual(parent.childFrames().map((f) => f.frameId), [12]);
  assert.equal(page.frame({ frameId: 12 }).parentFrame().frameId, 11);
  assert.equal(page.mainFrame().parentFrame(), null);
});

test('waitForFrame resolves for an existing or future frame', async (t) => {
  const { chrome, page } = await setup(t);
  chrome.emitFrameCommitted({ tabId: page.tabId, frameId: 11, parentFrameId: 0, url: 'https://embed.test/existing' });
  const existing = await page.waitForFrame({ url: /existing/ });
  assert.equal(existing.frameId, 11);

  const pending = page.waitForFrame({ url: 'https://embed.test/later', timeout: 500 });
  setTimeout(() => {
    chrome.emitFrameCommitted({ tabId: page.tabId, frameId: 12, parentFrameId: 0, url: 'https://embed.test/later' });
  }, 30);
  const later = await pending;
  assert.equal(later.frameId, 12);
});

test('waitForFrame times out when no frame matches', async (t) => {
  const { page } = await setup(t);
  await assert.rejects(page.waitForFrame({ url: /nope/, timeout: 40 }), (error) => error.code === 'TIMEOUT');
});

test('frameLocator resolves when there is exactly one child frame', async (t) => {
  const { chrome, page } = await setup(t, '<!doctype html><html><body><iframe src="https://embed.test/a"></iframe></body></html>');
  chrome.emitFrameCommitted({ tabId: page.tabId, frameId: 11, parentFrameId: 0, url: 'https://embed.test/a' });
  const frame = await page.frameLocator('iframe', { timeout: 200 });
  assert.equal(frame.frameId, 11);
});

test('frame.goto navigates by location.href and waits for the frame commit', async (t) => {
  const { chrome, page } = await setup(t);
  const { JSDOM } = await import('jsdom');
  const frameDom = new JSDOM('<!doctype html><html><body><p>x</p></body></html>', { url: 'https://embed.test/start' });
  chrome.frameDocs = new Map([[11, frameDom.window.document]]);
  chrome.emitFrameCommitted({ tabId: page.tabId, frameId: 11, parentFrameId: 0, url: 'https://embed.test/start' });
  t.after(() => frameDom.window.close());

  const frame = page.frame({ frameId: 11 });
  const pending = frame.goto('https://embed.test/next', { timeout: 500 });
  setTimeout(() => {
    chrome.emitFrameCommitted({ tabId: page.tabId, frameId: 11, parentFrameId: 0, url: 'https://embed.test/next' });
  }, 40);
  await pending;
  assert.equal(frame._url, 'https://embed.test/next');
  // jsdom does not perform real navigation on location assignment; the
  // important thing is that the wait resolved for the new frame URL.
  assert.equal(frameDom.window.location.href, 'https://embed.test/start');
});

test('frame.evaluate rejects string arguments explicitly', async (t) => {
  const { page } = await setup(t);
  const frame = page.mainFrame();
  await assert.rejects(frame.evaluate('1+1'), (error) => error.code === 'UNSUPPORTED');
});
