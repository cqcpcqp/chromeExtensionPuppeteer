import test from 'node:test';
import assert from 'node:assert/strict';

import { planCaptures, fullPagePlan, stitchCaptures } from '../src/fullpage.js';
import { Browser } from '../src/index.js';
import { createFakeChrome } from './helpers/fake-chrome.js';
import { setupDom } from './helpers/dom.js';

/** Fake 2D context recording drawImage calls. */
function fakeCanvasFactory() {
  const calls = [];
  let saved = null;
  return {
    calls,
    get saved() {
      return saved;
    },
    factory(width, height) {
      return {
        canvas: { width, height },
        ctx: {
          clearRect() {},
          drawImage(...args) {
            calls.push(args);
          },
        },
        async toDataURL(type) {
          saved = { type, width, height };
          return 'data:image/png;base64,STITCHED';
        },
      };
    },
  };
}

const img = (width, height) => ({ width, height });

test('planCaptures splits a page into viewport tiles', () => {
  const plan = planCaptures({ scrollHeight: 2000, viewportHeight: 800 });
  assert.deepEqual(
    plan.map((p) => ({ scrollTo: p.scrollTo, sourceTop: p.sourceTopCss, sourceHeight: p.sourceHeightCss, destTop: p.destTopCss })),
    [
      { scrollTo: 0, sourceTop: 0, sourceHeight: 800, destTop: 0 },
      { scrollTo: 800, sourceTop: 0, sourceHeight: 800, destTop: 800 },
      { scrollTo: 1200, sourceTop: 400, sourceHeight: 400, destTop: 1600 },
    ],
  );
});

test('planCaptures handles a page exactly one viewport tall', () => {
  const plan = planCaptures({ scrollHeight: 800, viewportHeight: 800 });
  assert.equal(plan.length, 1);
  assert.deepEqual(plan[0], { offset: 0, scrollTo: 0, sourceTopCss: 0, sourceHeightCss: 800, destTopCss: 0 });
});

test('planCaptures rejects invalid dimensions', () => {
  assert.throws(() => planCaptures({ scrollHeight: 0, viewportHeight: 800 }), /scrollHeight/);
  assert.throws(() => planCaptures({ scrollHeight: 100, viewportHeight: 0 }), /viewportHeight/);
});

test('fullPagePlan enforces maxTiles', () => {
  assert.throws(() => fullPagePlan({ scrollHeight: 100000, viewportHeight: 100, maxTiles: 5 }), /tiles/);
  assert.equal(fullPagePlan({ scrollHeight: 300, viewportHeight: 100, maxTiles: 5 }).length, 3);
});

test('stitchCaptures uses device pixel ratio and crop offsets', async () => {
  const fake = fakeCanvasFactory();
  const plan = planCaptures({ scrollHeight: 2000, viewportHeight: 800 });
  // DPR 2: each captured viewport image is 800 CSS px -> 1600 px tall.
  const images = [img(1200, 1600), img(1200, 1600), img(1200, 1600)];
  const result = await stitchCaptures(images, plan, {
    viewportHeightCss: 800,
    scrollHeightCss: 2000,
    canvasFactory: fake.factory,
  });

  assert.equal(result.width, 1200);
  assert.equal(result.height, 4000);
  assert.equal(result.tiles, 3);
  assert.equal(result.dataUrl, 'data:image/png;base64,STITCHED');
  assert.equal(fake.calls.length, 3);
  // tile 0: full viewport at dest 0
  assert.deepEqual(fake.calls[0], [images[0], 0, 0, 1200, 1600, 0, 0, 1200, 1600]);
  // tile 1: full viewport at dest 1600
  assert.deepEqual(fake.calls[1], [images[1], 0, 0, 1200, 1600, 0, 1600, 1200, 1600]);
  // tile 2: scroll clamped at 1200 -> skip 400 CSS px (800 device px), take remaining 400 CSS px (800 device px), dest 3200
  assert.deepEqual(fake.calls[2], [images[2], 0, 800, 1200, 800, 0, 3200, 1200, 800]);
});

test('stitchCaptures fills the full height even when the last tile is short', async () => {
  const fake = fakeCanvasFactory();
  const plan = planCaptures({ scrollHeight: 1000, viewportHeight: 800 });
  const images = [img(1000, 800), img(1000, 800)];
  const result = await stitchCaptures(images, plan, { viewportHeightCss: 800, scrollHeightCss: 1000, canvasFactory: fake.factory });
  assert.equal(result.height, 1000);
  assert.equal(fake.calls.length, 2);
  assert.deepEqual(fake.calls[1], [images[1], 0, 600, 1000, 200, 0, 800, 1000, 200]);
});

test('page.screenshot({fullPage:true}) captures and stitches tiles', async (t) => {
  const { cleanup } = setupDom('<!doctype html><html><body><div style="height:3000px">tall</div></body></html>');
  const chrome = createFakeChrome();
  t.after(cleanup);
  const browser = await Browser.attach({ chrome, timeout: 150, idleTime: 20 });
  const page = await browser.newPage('https://tall.test/');
  t.after(() => browser.disconnect());

  // The fake jsdom window has innerHeight 768; give the page a tall scrollHeight.
  Object.defineProperty(globalThis.document.documentElement, 'scrollHeight', { configurable: true, value: 2400 });
  Object.defineProperty(globalThis.window, 'innerHeight', { configurable: true, value: 800 });

  // captureVisibleTab returns a small PNG; decodeDataUrl needs createImageBitmap,
  // so stub the decode step by providing a canvas factory and a fake decode.
  const fake = fakeCanvasFactory();
  const originalDecode = globalThis.createImageBitmap;
  globalThis.createImageBitmap = async () => img(800, 800);
  t.after(() => {
    globalThis.createImageBitmap = originalDecode;
  });

  // Stub fetch for data URL decoding inside decodeDataUrl.
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ blob: async () => ({}) });
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const result = await page.screenshot({ fullPage: true, canvasFactory: fake.factory, settleMs: 0 });
  assert.equal(result.fullPage, true);
  assert.equal(result.visibleOnly, false);
  assert.equal(result.stitched, true);
  assert.equal(result.tiles, 3);
  assert.equal(result.height, 2400);
  assert.equal(fake.calls.length, 3);

  // scrollTo ops were emitted with increasing offsets, then the original position restored.
  const scrollCalls = chrome.calls.filter(([name, , arg]) => name === 'scripting.executeScript' && arg === 'scrollTo');
  assert.ok(scrollCalls.length >= 4);
});

test('page.screenshot({fullPage:true}) uses one tile when the page fits the viewport', async (t) => {
  const { cleanup } = setupDom('<!doctype html><html><body><div style="height:100px">short</div></body></html>');
  const chrome = createFakeChrome();
  t.after(cleanup);
  const browser = await Browser.attach({ chrome, timeout: 150, idleTime: 20 });
  const page = await browser.newPage('https://short.test/');
  t.after(() => browser.disconnect());

  Object.defineProperty(globalThis.document.documentElement, 'scrollHeight', { configurable: true, value: 200 });
  Object.defineProperty(globalThis.window, 'innerHeight', { configurable: true, value: 800 });

  const result = await page.screenshot({ fullPage: true, settleMs: 0 });
  assert.equal(result.fullPage, true);
  assert.equal(result.tiles, 1);
  assert.equal(result.stitched, false);
});
