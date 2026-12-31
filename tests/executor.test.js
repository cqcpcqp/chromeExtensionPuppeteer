import test from 'node:test';
import assert from 'node:assert/strict';

import { Executor } from '../src/executor.js';
import { pageEntry } from '../src/injected/runtime.js';
import { setupDom } from './helpers/dom.js';

/** A fake chrome.scripting that actually executes the serialized function. */
function fakeChrome(run) {
  const calls = [];
  return {
    calls,
    scripting: {
      async executeScript({ target, func, args, world }) {
        calls.push({ target, world, name: func?.name, args });
        const result = await run(func, args, target);
        return [{ frameId: target.frameIds?.[0] ?? 0, result }];
      },
    },
  };
}

test('run injects into MAIN world with the op arguments', async (t) => {
  setupDom('<!doctype html><html><body><h1>Doc</h1></body></html>');
  t.after(() => {});
  const chrome = fakeChrome((func, args) => func(...args));
  const executor = new Executor({ chrome });

  const info = await executor.pageInfo(7);

  assert.equal(info.title, '');
  assert.equal(info.url, 'https://example.test/');
  assert.equal(chrome.calls.length, 1);
  assert.equal(chrome.calls[0].world, 'MAIN');
  assert.deepEqual(chrome.calls[0].target, { tabId: 7 });
  assert.equal(chrome.calls[0].name, 'pageEntry');
});

test('run forwards a non-zero frameId as frameIds', async () => {
  const chrome = fakeChrome(() => ({ ok: true }));
  const executor = new Executor({ chrome });
  await executor.run(7, 'ping', {}, { frameId: 12 });
  assert.deepEqual(chrome.calls[0].target, { tabId: 7, frameIds: [12] });
});

test('run unwraps page-side exceptions into thrown Errors', async () => {
  setupDom('<!doctype html><html><body></body></html>');
  const original = document.querySelectorAll;
  document.querySelectorAll = () => {
    throw new Error('boom from page');
  };
  try {
    const chrome = fakeChrome((func, args) => func(...args));
    const executor = new Executor({ chrome });

    await assert.rejects(
      executor.snapshot(1, {}),
      (error) => error instanceof Error && error.message === 'boom from page',
    );
  } finally {
    document.querySelectorAll = original;
  }
});

test('run returns non-exception failures as values', async (t) => {
  setupDom('<!doctype html><html><body></body></html>');
  const chrome = fakeChrome((func, args) => func(...args));
  const executor = new Executor({ chrome });

  const res = await executor.probe(1, { selector: '#missing' });
  assert.equal(res.found, false);
});

test('run throws TargetClosedError when the tab is gone', async () => {
  const chrome = fakeChrome(() => {
    throw new Error('No tab with id: 5.');
  });
  const executor = new Executor({ chrome });
  await assert.rejects(executor.run(5, 'ping'), (error) => error.code === 'TARGET_CLOSED');
});

test('run times out', async () => {
  const chrome = fakeChrome(() => new Promise(() => {}));
  const executor = new Executor({ chrome, timeout: 20 });
  await assert.rejects(executor.run(1, 'ping'), (error) => error.code === 'TIMEOUT');
});

test('a real pageEntry can be serialized and re-created standalone', async () => {
  // Simulates what chrome.scripting does: function -> source -> new Function,
  // with no access to module scope.
  const source = pageEntry.toString();
  const recreated = new Function(`return (${source})`)();
  assert.equal(typeof recreated, 'function');

  const { cleanup } = setupDom('<!doctype html><html><body><button>Hi</button></body></html>');
  const chrome = fakeChrome((func, args) => recreated(...args));
  const executor = new Executor({ chrome });
  const snap = await executor.snapshot(1, {});
  assert.match(snap.tree, /button "Hi"/);
  cleanup();
});
