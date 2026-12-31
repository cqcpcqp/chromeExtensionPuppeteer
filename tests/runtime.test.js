import test from 'node:test';
import assert from 'node:assert/strict';

import { pageEntry } from '../src/injected/runtime.js';
import { setupDom } from './helpers/dom.js';

const HTML = `<!doctype html><html><body>
  <h1>Hello World</h1>
  <button id="submit">Submit</button>
  <input id="name" placeholder="Your name" />
  <input id="agree" type="checkbox" />
  <a href="https://example.test/next">Next</a>
  <select id="pick"><option value="a">Alpha</option><option value="b">Beta</option></select>
  <div id="hidden" style="display:none">Secret</div>
  <div id="text">Some visible text</div>
</body></html>`;

function withDom(t) {
  const { window, cleanup } = setupDom(HTML);
  t.after(cleanup);
  return window;
}

test('ping returns ok', async (t) => {
  withDom(t);
  const res = await pageEntry('ping');
  assert.deepEqual(res, { ok: true });
});

test('pageInfo returns url, title, html and readyState', async (t) => {
  withDom(t);
  const res = await pageEntry('pageInfo');
  assert.equal(res.url, 'https://example.test/');
  assert.match(res.html, /Hello World/);
  assert.ok(['loading', 'interactive', 'complete'].includes(res.readyState));
});

test('probe finds a CSS element and reports visibility', async (t) => {
  withDom(t);
  const res = await pageEntry('probe', { selector: '#submit' });
  assert.equal(res.found, true);
  assert.equal(res.visible, true);
  assert.equal(res.tag, 'button');
  assert.match(res.ref, /^h\d+$/);
});

test('probe reports missing element', async (t) => {
  withDom(t);
  const res = await pageEntry('probe', { selector: '#nope' });
  assert.equal(res.found, false);
  assert.equal(res.count, 0);
});

test('probe does not treat hidden elements as visible', async (t) => {
  withDom(t);
  const res = await pageEntry('probe', { selector: '#hidden' });
  assert.equal(res.found, true);
  assert.equal(res.visible, false);
});

test('text= selector matches innermost element by text', async (t) => {
  withDom(t);
  const res = await pageEntry('probe', { selector: 'text=Submit' });
  assert.equal(res.found, true);
  assert.equal(res.tag, 'button');
});

test('role= selector matches by implicit role and name', async (t) => {
  withDom(t);
  const res = await pageEntry('probe', { selector: 'role=button[name="Submit"]' });
  assert.equal(res.found, true);
  assert.equal(res.tag, 'button');
});

test(':has-text() and :visible selector suffixes work', async (t) => {
  withDom(t);
  const byText = await pageEntry('probe', { selector: 'button:has-text("Sub")' });
  assert.equal(byText.found, true);
  const visibleOnly = await pageEntry('probe', { selector: 'div:visible' });
  assert.equal(visibleOnly.found, true);
  assert.equal(visibleOnly.tag, 'div');
});

test('act click fires a click listener', async (t) => {
  const window = withDom(t);
  let clicks = 0;
  window.document.querySelector('#submit').addEventListener('click', () => clicks++);
  const res = await pageEntry('act', { selector: '#submit', action: 'click' });
  assert.equal(res.ok, true);
  assert.equal(res.trusted, false);
  assert.equal(clicks, 1);
});

test('act click on a checkbox toggles checked state', async (t) => {
  const window = withDom(t);
  const box = window.document.querySelector('#agree');
  const res = await pageEntry('act', { selector: '#agree', action: 'check' });
  assert.equal(res.ok, true);
  assert.equal(box.checked, true);
  const res2 = await pageEntry('act', { selector: '#agree', action: 'uncheck' });
  assert.equal(res2.ok, true);
  assert.equal(box.checked, false);
});

test('act fill sets value and dispatches input/change', async (t) => {
  const window = withDom(t);
  const input = window.document.querySelector('#name');
  const events = [];
  input.addEventListener('input', () => events.push('input'));
  input.addEventListener('change', () => events.push('change'));
  const res = await pageEntry('act', { selector: '#name', action: 'fill', value: 'Ada' });
  assert.equal(res.ok, true);
  assert.equal(input.value, 'Ada');
  assert.deepEqual(events, ['input', 'change']);
});

test('act type appends characters one by one', async (t) => {
  const window = withDom(t);
  const input = window.document.querySelector('#name');
  const seen = [];
  input.addEventListener('input', () => seen.push(input.value));
  const res = await pageEntry('act', { selector: '#name', action: 'type', text: 'abc' });
  assert.equal(res.ok, true);
  assert.equal(input.value, 'abc');
  assert.deepEqual(seen, ['a', 'ab', 'abc']);
});

test('act selectOption selects by value', async (t) => {
  const window = withDom(t);
  const res = await pageEntry('act', { selector: '#pick', action: 'selectOption', value: 'b' });
  assert.equal(res.ok, true);
  assert.equal(window.document.querySelector('#pick').value, 'b');
});

test('act on a hidden element reports not-visible', async (t) => {
  withDom(t);
  const res = await pageEntry('act', { selector: '#hidden', action: 'click' });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'not-visible');
});

test('act on a missing element reports not-found', async (t) => {
  withDom(t);
  const res = await pageEntry('act', { selector: '#nope', action: 'click' });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'not-found');
});

test('read supports textContent, value, count, attr, checked, box', async (t) => {
  withDom(t);
  assert.equal((await pageEntry('read', { selector: '#submit', prop: 'textContent' })).value, 'Submit');
  assert.equal((await pageEntry('read', { selector: '#submit', prop: 'count' })).value, 1);
  assert.equal((await pageEntry('read', { selector: '#name', prop: 'attr', name: 'placeholder' })).value, 'Your name');
  const box = await pageEntry('read', { selector: '#submit', prop: 'box' });
  assert.equal(box.value.width, 100);
});

test('snapshot produces refs and a semantic tree', async (t) => {
  withDom(t);
  const snap = await pageEntry('snapshot');
  assert.match(snap.tree, /- heading "Hello World" \[ref=e\d+\] \[level=1\]/);
  assert.match(snap.tree, /- button "Submit" \[ref=e\d+\]/);
  assert.match(snap.tree, /- textbox "Your name" \[ref=e\d+\]/);
  // an unlabeled checkbox has no accessible name
  assert.match(snap.tree, /- checkbox \[ref=e\d+\] \[checked=false\]/);
  // hidden text must not appear
  assert.ok(!snap.tree.includes('Secret'));
  // every ref is unique
  const refs = [...snap.tree.matchAll(/ref=(e\d+)/g)].map((m) => m[1]);
  assert.equal(new Set(refs).size, refs.length);
  // refs can be resolved by the runtime
  const first = refs[0];
  const res = await pageEntry('probe', { selector: `ref=${first}` });
  assert.equal(res.found, true);
});

test('snapshot refs become stale after a second snapshot (old ref no longer resolves to the old element)', async (t) => {
  const window = withDom(t);
  const snap1 = await pageEntry('snapshot');
  const firstRef = [...snap1.tree.matchAll(/ref=(e\d+)/g)].map((m) => m[1])[0];
  const before = window.document.querySelector('h1');
  await pageEntry('act', { selector: 'ref=' + firstRef, action: 'click' });
  // Add a new element before h1 so refs shift on the next snapshot.
  const extra = window.document.createElement('button');
  extra.textContent = 'Injected';
  window.document.body.prepend(extra);
  await pageEntry('snapshot');
  const res = await pageEntry('probe', { selector: 'ref=' + firstRef });
  assert.equal(res.found, true); // new snapshot reuses the ref for a different element
  assert.notEqual(res.tag, 'h1');
  assert.ok(before);
});

test('installMonitor captures console calls and page errors', async (t) => {
  const window = withDom(t);
  const first = await pageEntry('installMonitor');
  assert.equal(first.ok, true);
  const second = await pageEntry('installMonitor');
  assert.equal(second.already, true);

  window.console.log('hello log', 42);
  window.document.querySelector('#submit').addEventListener('click', () => {
    window.eval('throw new Error("boom from page")');
  });
  window.document.querySelector('#submit').click();

  const { events } = await pageEntry('flushEvents');
  assert.ok(events.some((e) => e.type === 'console' && e.text.includes('hello log 42')));
  // jsdom reports uncaught errors through window.onerror / error event
  assert.ok(events.some((e) => e.type === 'pageerror'));
  // buffer is drained
  assert.deepEqual((await pageEntry('flushEvents')).events, []);
});

test('unknown op is reported, not thrown', async (t) => {
  withDom(t);
  const res = await pageEntry('doesNotExist');
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'unknown-op:doesNotExist');
});
