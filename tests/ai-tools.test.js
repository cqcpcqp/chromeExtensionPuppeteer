import test from 'node:test';
import assert from 'node:assert/strict';

import { Browser } from '../src/index.js';
import { listTools, callTool, createToolContext } from '../src/ai/tools.js';
import { createFakeChrome } from './helpers/fake-chrome.js';
import { setupDom } from './helpers/dom.js';

const HTML = `<!doctype html><html><head><title>Todo App</title></head><body>
  <h1>Todos</h1>
  <input id="new-todo" placeholder="What needs to be done?" />
  <button id="add">Add</button>
  <ul id="list"></ul>
  <script>
    document.getElementById('add').addEventListener('click', () => {
      const input = document.getElementById('new-todo');
      const li = document.createElement('li');
      li.textContent = input.value;
      const btn = document.createElement('button');
      btn.textContent = 'Delete';
      btn.addEventListener('click', () => li.remove());
      li.appendChild(btn);
      document.getElementById('list').appendChild(li);
      input.value = '';
    });
  </script>
</body></html>`;

async function setup(t) {
  const { window, cleanup } = setupDom(HTML);
  const chrome = createFakeChrome();
  const browser = await Browser.attach({ chrome, timeout: 300, idleTime: 20 });
  const page = await browser.newPage('https://example.test/');
  t.after(async () => {
    await browser.disconnect();
    cleanup();
  });
  return { window, chrome, browser, page };
}

test('snapshot tool returns a tree with refs and structured content', async (t) => {
  const { page } = await setup(t);
  const result = await callTool('snapshot', {}, { page });
  assert.equal(result.isError, undefined);
  const text = result.content[0].text;
  assert.match(text, /url: https:\/\/example\.test\//);
  assert.match(text, /title: Todo App/);
  assert.match(text, /- heading "Todos" \[ref=e\d+\] \[level=1\]/);
  assert.match(text, /- textbox "What needs to be done\?" \[ref=e\d+\]/);
  assert.match(text, /- button "Add" \[ref=e\d+\]/);
  assert.equal(result.structuredContent.refs > 0, true);
});

test('full agent loop: snapshot -> fill by ref -> click by ref -> snapshot sees result', async (t) => {
  const { page } = await setup(t);
  const ctx = createToolContext({ page });

  const snap1 = await ctx.callTool('snapshot', {});
  const fieldRef = /textbox "What needs to be done\?" \[ref=(e\d+)\]/.exec(snap1.content[0].text)[1];
  const addRef = /button "Add" \[ref=(e\d+)\]/.exec(snap1.content[0].text)[1];

  const filled = await ctx.callTool('fill', { ref: fieldRef, text: 'Buy milk' });
  assert.equal(filled.isError, undefined, filled.content[0].text);
  assert.equal(await page.locator('#new-todo').inputValue(), 'Buy milk');

  const clicked = await ctx.callTool('click', { ref: addRef });
  assert.equal(clicked.isError, undefined, clicked.content[0].text);
  assert.match(clicked.content[0].text, /isTrusted=false/);

  const snap2 = await ctx.callTool('snapshot', {});
  assert.match(snap2.content[0].text, /Buy milk/);
  assert.match(snap2.content[0].text, /- button "Delete" \[ref=e\d+\]/);
});

test('stale or unknown refs return a clear tool error, not a hang', async (t) => {
  const { page } = await setup(t);
  const res = await callTool('click', { ref: 'e999', timeout: 40 }, { page });
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /ERROR\[NOT_ACTIONABLE\]/);
  assert.match(res.content[0].text, /not-found|not actionable/);
});

test('snapshot refs reflect the latest snapshot; old element refs can shift', async (t) => {
  const { page, window } = await setup(t);
  const snap1 = await callTool('snapshot', {}, { page });
  const addRef = /button "Add" \[ref=(e\d+)\]/.exec(snap1.content[0].text)[1];

  window.document.body.insertAdjacentHTML('afterbegin', '<a href="/docs">Docs</a>');
  const snap2 = await callTool('snapshot', {}, { page });
  const addRef2 = /button "Add" \[ref=(e\d+)\]/.exec(snap2.content[0].text)[1];
  assert.notEqual(addRef, addRef2, 'expected refs to be reassigned by the new snapshot');
});

test('read_text reads an element by ref and the page body by default', async (t) => {
  const { page } = await setup(t);
  const snap = await callTool('snapshot', {}, { page });
  const headingRef = /heading "Todos" \[ref=(e\d+)\]/.exec(snap.content[0].text)[1];
  const heading = await callTool('read_text', { ref: headingRef }, { page });
  assert.equal(heading.content[0].text, 'Todos');
  const body = await callTool('read_text', {}, { page });
  assert.match(body.content[0].text, /Todos/);
});

test('write tools require a ref or selector', async (t) => {
  const { page } = await setup(t);
  const res = await callTool('click', {}, { page });
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /ref or selector/i);
});

test('evaluate tool accepts a function expression and rejects raw code', async (t) => {
  const { page, window } = await setup(t);
  window.answer = 42;
  const ok = await callTool('evaluate', { expression: '() => window.answer + 1' }, { page });
  assert.equal(ok.isError, undefined, ok.content[0].text);
  assert.equal(ok.content[0].text, '43');

  const bad = await callTool('evaluate', { expression: '1 + 1' }, { page });
  assert.equal(bad.isError, true);
  assert.match(bad.content[0].text, /function expression/);
});

test('wait tool resolves a delayed element and returns its ref', async (t) => {
  const { page, window } = await setup(t);
  setTimeout(() => {
    window.document.getElementById('list').innerHTML = '<li id="row">Late row</li>';
  }, 50);
  const res = await callTool('wait', { selector: '#row', timeout: 500 }, { page });
  assert.equal(res.isError, undefined, res.content[0].text);
  assert.match(res.content[0].text, /Element is ready/);
});

test('wait_for_text waits until text appears', async (t) => {
  const { page, window } = await setup(t);
  setTimeout(() => {
    window.document.getElementById('new-todo').value = 'hi';
    window.document.getElementById('add').click();
  }, 50);
  const res = await callTool('wait_for_text', { text: 'hi', selector: '#list', timeout: 500 }, { page });
  assert.equal(res.isError, undefined, res.content[0].text);
  assert.match(res.content[0].text, /Found text/);
});

test('wait_for_text times out with a clear error', async (t) => {
  const { page } = await setup(t);
  const res = await callTool('wait_for_text', { text: 'never appears', selector: '#list', timeout: 80 }, { page });
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /ERROR\[TIMEOUT\]/);
});

test('tabs tool lists and switches tabs', async (t) => {
  const { browser, page } = await setup(t);
  const other = await browser.newPage('about:blank');
  const list = await callTool('tabs', { action: 'list' }, { page, browser });
  assert.equal(list.isError, undefined, list.content[0].text);
  assert.match(list.content[0].text, new RegExp(`id=${page.tabId}`));
  assert.match(list.content[0].text, new RegExp(`id=${other.tabId}`));

  const switched = await callTool('tabs', { action: 'switch', id: other.tabId }, { page, browser });
  assert.equal(switched.isError, undefined, switched.content[0].text);
  assert.match(switched.content[0].text, /Switched to tab/);
});

test('screenshot tool returns image content plus a text note', async (t) => {
  const { page } = await setup(t);
  const res = await callTool('screenshot', {}, { page });
  assert.equal(res.isError, undefined);
  const image = res.content.find((c) => c.type === 'image');
  assert.ok(image);
  assert.equal(image.mimeType, 'image/png');
  assert.equal(res.structuredContent.visibleOnly, true);
});

test('get_url and navigate tools work together', async (t) => {
  const { page } = await setup(t);
  const nav = await callTool('navigate', { url: 'https://target.test/path' }, { page });
  assert.equal(nav.isError, undefined, nav.content[0].text);
  const info = await callTool('get_url', {}, { page });
  assert.match(info.content[0].text, /https:\/\/target\.test\/path/);
});

test('listTools descriptions are model-readable and stable in shape', () => {
  const tools = listTools();
  for (const tool of tools) {
    assert.equal(typeof tool.name, 'string');
    assert.ok(tool.description.length > 10, tool.name);
    assert.equal(tool.inputSchema.type, 'object');
    assert.equal(typeof tool.inputSchema.properties, 'object');
  }
  // tool names are unique
  const names = tools.map((t) => t.name);
  assert.equal(new Set(names).size, names.length);
});
