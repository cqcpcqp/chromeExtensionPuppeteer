import test from 'node:test';
import assert from 'node:assert/strict';

import { Browser } from '../src/index.js';
import { Executor } from '../src/executor.js';
import { createFakeChrome } from './helpers/fake-chrome.js';
import { setupDom } from './helpers/dom.js';

async function setup(t) {
  const { cleanup } = setupDom('<!doctype html><html><body><h1>Hello</h1><p id="x">42</p></body></html>');
  const chrome = createFakeChrome();
  const browser = await Browser.attach({ chrome, timeout: 150, idleTime: 20 });
  const page = await browser.newPage('about:blank');
  t.after(async () => {
    await browser.disconnect();
    cleanup();
  });
  return { chrome, browser, page };
}

test('evaluate(string) throws UnsupportedError when userScripts is unavailable', async (t) => {
  const { chrome, page } = await setup(t);
  delete chrome.userScripts;
  await assert.rejects(page.evaluate('1 + 1'), (error) => error.code === 'UNSUPPORTED' && /userScripts/.test(error.message));
});

test('evaluate(string) runs code and returns its completion value when enabled', async (t) => {
  const { chrome, page } = await setup(t);
  chrome.userScriptsEnabled = true;

  assert.equal(await page.evaluate('1 + 1'), 2);
  assert.equal(await page.evaluate('document.querySelector("#x").textContent'), '42');
  assert.equal(await page.evaluate('document.title'), '');

  // The call went through chrome.userScripts.execute with the USER_SCRIPT world.
  const call = chrome.calls.find(([name]) => name === 'userScripts.execute');
  assert.ok(call);
  assert.equal(call[2], 'USER_SCRIPT');
});

test('evaluate(string) reports a disabled userScripts toggle as UnsupportedError with guidance', async (t) => {
  const { chrome, page } = await setup(t);
  // API exists but the user toggle is off: chrome.userScripts.execute throws.
  chrome.userScriptsEnabled = false;
  await assert.rejects(
    page.evaluate('1 + 1'),
    (error) => error.code === 'UNSUPPORTED' && /Allow user scripts/.test(error.message),
  );
});

test('evaluate(string) rejects extra arguments', async (t) => {
  const { chrome, page } = await setup(t);
  chrome.userScriptsEnabled = true;
  await assert.rejects(page.evaluate('x', 1), /does not accept extra arguments/);
});

test('canEvaluateString reports availability without throwing', async (t) => {
  const { chrome, page } = await setup(t);
  assert.deepEqual(await page.canEvaluateString(), { ok: false, reason: 'disabled', message: 'User Scripts API is not enabled for this extension' });
  chrome.userScriptsEnabled = true;
  assert.deepEqual(await page.canEvaluateString(), { ok: true });
});

test('canEvaluateString reports no-api when chrome.userScripts is missing', async () => {
  const executor = new Executor({ chrome: {} });
  assert.deepEqual(await executor.canEvaluateString(), { ok: false, reason: 'no-api' });
});

test('function-form evaluate still works regardless of userScripts', async (t) => {
  const { page } = await setup(t);
  assert.equal(await page.evaluate(() => 1 + 1), 2);
});
