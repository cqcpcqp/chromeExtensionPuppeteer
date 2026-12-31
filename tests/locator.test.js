import test from 'node:test';
import assert from 'node:assert/strict';

import { Browser } from '../src/index.js';
import { createFakeChrome } from './helpers/fake-chrome.js';
import { setupDom } from './helpers/dom.js';

const HTML = `<!doctype html><html><body>
  <form id="f">
    <label for="q">Search</label>
    <input id="q" name="q" placeholder="Type here" />
    <input id="agree" type="checkbox" />
    <select id="pick"><option value="a">Alpha</option><option value="b">Beta</option></select>
    <button id="go" type="button">Go</button>
  </form>
  <button class="row">First row</button>
  <button class="row">Last row</button>
  <div id="out"></div>
  <div id="hidden" style="display:none">Hidden</div>
</body></html>`;

async function setup(t) {
  const { window, cleanup } = setupDom(HTML);
  const chrome = createFakeChrome();
  const browser = await Browser.attach({ chrome, timeout: 150, idleTime: 20 });
  const page = await browser.newPage('about:blank');
  t.after(async () => {
    await browser.disconnect();
    cleanup();
  });
  return { window, chrome, browser, page };
}

test('locator resolves by CSS and by text', async (t) => {
  const { page } = await setup(t);
  assert.equal(await page.locator('#go').innerText(), 'Go');
  assert.equal(await page.locator('text=Go').innerText(), 'Go');
  assert.equal(await page.locator('role=button[name="Go"]').innerText(), 'Go');
});

test('locator count and nth/first/last', async (t) => {
  const { page } = await setup(t);
  const rows = page.locator('.row');
  assert.equal(await rows.count(), 2);
  assert.equal(await rows.first().innerText(), 'First row');
  assert.equal(await rows.last().innerText(), 'Last row');
  assert.equal(await rows.nth(1).innerText(), 'Last row');
});

test('locator.filter(hasText) narrows matches', async (t) => {
  const { page } = await setup(t);
  assert.equal(await page.locator('button').filter({ hasText: 'Last' }).count(), 1);
  assert.equal(await page.locator('button').filter({ hasText: 'Last' }).innerText(), 'Last row');
});

test('fill sets the value and triggers input/change', async (t) => {
  const { page, window } = await setup(t);
  const input = window.document.querySelector('#q');
  const events = [];
  input.addEventListener('input', () => events.push('input'));
  input.addEventListener('change', () => events.push('change'));
  const res = await page.locator('#q').fill('playwright');
  assert.equal(res.ok, true);
  assert.equal(input.value, 'playwright');
  assert.deepEqual(events, ['input', 'change']);
  assert.equal(await page.locator('#q').inputValue(), 'playwright');
});

test('fill works with a controlled React-style value setter', async (t) => {
  // Simulate a framework that tracks the native value setter and listens for input.
  const { page, window } = await setup(t);
  const input = window.document.querySelector('#q');
  let state = '';
  const descriptor = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value');
  const nativeSetter = descriptor.set;
  const nativeGetter = descriptor.get;
  Object.defineProperty(input, 'value', {
    configurable: true,
    get() {
      return nativeGetter.call(this);
    },
    set(v) {
      // A naive controlled component would ignore this setter; the library must
      // bypass it with the prototype setter.
      throw new Error('component setter should not be used by fill');
    },
  });
  input.addEventListener('input', () => {
    state = nativeGetter.call(input);
  });
  await page.locator('#q').fill('controlled');
  assert.equal(state, 'controlled');
  assert.equal(nativeGetter.call(input), 'controlled');
});

test('click triggers the element handler', async (t) => {
  const { page, window } = await setup(t);
  let clicked = 0;
  window.document.querySelector('#go').addEventListener('click', () => clicked++);
  const res = await page.locator('#go').click();
  assert.equal(clicked, 1);
  assert.equal(res.trusted, false);
});

test('waitFor waits until an element appears and then click works', async (t) => {
  const { page, window } = await setup(t);
  setTimeout(() => {
    const btn = window.document.createElement('button');
    btn.id = 'late';
    btn.textContent = 'Late';
    btn.addEventListener('click', () => (window.lateClicked = true));
    window.document.body.appendChild(btn);
  }, 60);
  await page.locator('#late').click({ timeout: 500 });
  assert.equal(window.lateClicked, true);
});

test('waitForSelector returns a handle once the element exists', async (t) => {
  const { page, window } = await setup(t);
  setTimeout(() => {
    const el = window.document.createElement('div');
    el.id = 'delayed';
    el.textContent = 'Ready';
    window.document.body.appendChild(el);
  }, 40);
  const handle = await page.waitForSelector('#delayed', { timeout: 500 });
  assert.equal(await handle.textContent(), 'Ready');
});

test('waitFor times out on a missing element', async (t) => {
  const { page } = await setup(t);
  await assert.rejects(
    page.locator('#never').waitFor({ timeout: 60 }),
    (error) => error.code === 'TIMEOUT' && /not-found|no matching element/.test(error.message),
  );
});

test('clicking a hidden element reports ActionabilityError not-visible', async (t) => {
  const { page } = await setup(t);
  await assert.rejects(
    page.locator('#hidden').click({ timeout: 60 }),
    (error) => error.code === 'NOT_ACTIONABLE' && /not-visible/.test(error.message),
  );
});

test('check/uncheck toggle a checkbox and isChecked reports it', async (t) => {
  const { page, window } = await setup(t);
  assert.equal(await page.locator('#agree').isChecked(), false);
  await page.locator('#agree').check();
  assert.equal(window.document.querySelector('#agree').checked, true);
  assert.equal(await page.locator('#agree').isChecked(), true);
  await page.locator('#agree').uncheck();
  assert.equal(await page.locator('#agree').isChecked(), false);
});

test('selectOption picks an option by value', async (t) => {
  const { page, window } = await setup(t);
  await page.locator('#pick').selectOption('b');
  assert.equal(window.document.querySelector('#pick').value, 'b');
});

test('read APIs: textContent, innerText, getAttribute, isVisible, boundingBox', async (t) => {
  const { page } = await setup(t);
  assert.equal(await page.locator('#go').textContent(), 'Go');
  assert.equal(await page.locator('#q').getAttribute('placeholder'), 'Type here');
  assert.equal(await page.locator('#go').isVisible(), true);
  assert.equal(await page.locator('#hidden').isVisible(), false);
  const box = await page.locator('#go').boundingBox();
  assert.equal(box.width, 100);
  assert.equal(await page.locator('#hidden').boundingBox(), null);
});

test('type enters characters one by one', async (t) => {
  const { page, window } = await setup(t);
  const input = window.document.querySelector('#q');
  const seen = [];
  input.addEventListener('input', () => seen.push(input.value));
  await page.locator('#q').type('abc');
  assert.equal(input.value, 'abc');
  assert.deepEqual(seen, ['a', 'ab', 'abc']);
});

test('press dispatches keydown/keyup on the element', async (t) => {
  const { page, window } = await setup(t);
  const input = window.document.querySelector('#q');
  const keys = [];
  input.addEventListener('keydown', (e) => keys.push(e.key));
  input.addEventListener('keyup', (e) => keys.push(e.key));
  await page.locator('#q').press('Enter');
  assert.deepEqual(keys, ['Enter', 'Enter']);
});

test('elementHandle proxies operations', async (t) => {
  const { page } = await setup(t);
  const handle = await page.locator('#go').elementHandle();
  assert.equal(await handle.textContent(), 'Go');
  assert.equal(await handle.isVisible(), true);
});

test('last() works with a negative index for reads and actions', async (t) => {
  const { page, window } = await setup(t);
  let lastClicked = false;
  const rows = window.document.querySelectorAll('.row');
  rows[rows.length - 1].addEventListener('click', () => {
    lastClicked = true;
  });
  await page.locator('.row').last().click();
  assert.equal(lastClicked, true);
});

test('a selector with no match returns count 0', async (t) => {
  const { page } = await setup(t);
  assert.equal(await page.locator('.does-not-exist').count(), 0);
});
