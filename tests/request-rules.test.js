import test from 'node:test';
import assert from 'node:assert/strict';

import { Browser } from '../src/index.js';
import { RequestRules } from '../src/request-rules.js';
import { createFakeChrome } from './helpers/fake-chrome.js';
import { setupDom } from './helpers/dom.js';

async function setup(t) {
  const { cleanup } = setupDom('<!doctype html><html><body></body></html>');
  const chrome = createFakeChrome();
  const browser = await Browser.attach({ chrome, timeout: 150, idleTime: 20 });
  const page = await browser.newPage('about:blank');
  t.after(async () => {
    await browser.disconnect();
    cleanup();
  });
  return { chrome, browser, page };
}

test('page.requestRules() returns a RequestRules instance bound to the tab', async (t) => {
  const { page } = await setup(t);
  const rules = page.requestRules();
  assert.ok(rules instanceof RequestRules);
  assert.equal(rules.tabId, page.tabId);
  assert.equal(page.requestRules(), rules, 'cached per page');
});

test('block adds a tab-scoped session rule', async (t) => {
  const { chrome, page } = await setup(t);
  const rule = await page.requestRules().block('*/ads/*');

  assert.equal(rule.action.type, 'block');
  assert.equal(rule.condition.urlFilter, '*/ads/*');
  assert.deepEqual(rule.condition.tabIds, [page.tabId]);
  assert.ok(rule.condition.resourceTypes.includes('script'));
  assert.equal(chrome.sessionRules.length, 1);
  assert.deepEqual(await page.requestRules().list(), [rule]);
});

test('redirect rule carries redirectUrl', async (t) => {
  const { page } = await setup(t);
  const rule = await page.requestRules().redirect('||cdn.example.com^', 'https://self.example.com/asset.js', {
    resourceTypes: ['script'],
  });
  assert.deepEqual(rule.action, { type: 'redirect', redirect: { url: 'https://self.example.com/asset.js' } });
  assert.deepEqual(rule.condition.resourceTypes, ['script']);
});

test('modifyHeaders accepts an object map and defaults to set/remove', async (t) => {
  const { page } = await setup(t);
  const rule = await page.requestRules().modifyHeaders('||api.example.com^', {
    requestHeaders: { 'User-Agent': 'chrome-pw-test', 'X-Remove-Me': null },
    responseHeaders: { 'Access-Control-Allow-Origin': '*' },
  });

  assert.equal(rule.action.type, 'modifyHeaders');
  assert.deepEqual(rule.action.requestHeaders, [
    { header: 'User-Agent', operation: 'set', value: 'chrome-pw-test' },
    { header: 'X-Remove-Me', operation: 'remove' },
  ]);
  assert.deepEqual(rule.action.responseHeaders, [
    { header: 'Access-Control-Allow-Origin', operation: 'set', value: '*' },
  ]);
});

test('rules can be un-scoped from the tab with tabScoped: false', async (t) => {
  const { page } = await setup(t);
  const rule = await page.requestRules().block('*/tracking/*', { tabScoped: false });
  assert.equal(rule.condition.tabIds, undefined);
});

test('rule ids increment and remove/clear work', async (t) => {
  const { chrome, page } = await setup(t);
  const rules = page.requestRules();
  const r1 = await rules.block('*/a/*');
  const r2 = await rules.block('*/b/*');
  assert.equal(r1.id + 1, r2.id);
  assert.equal(chrome.sessionRules.length, 2);

  await rules.remove(r1.id);
  assert.deepEqual((await rules.list()).map((r) => r.id), [r2.id]);

  await rules.clear();
  assert.equal(chrome.sessionRules.length, 0);
});

test('invalid rules are rejected with clear errors', async (t) => {
  const { page } = await setup(t);
  const rules = page.requestRules();
  await assert.rejects(() => rules.add({ action: 'block' }), /urlFilter or regexFilter/);
  await assert.rejects(() => rules.add({ action: 'redirect', urlFilter: 'x' }), /redirectUrl/);
  await assert.rejects(() => rules.add({ action: 'allow', urlFilter: 'x' }), /Unsupported DNR action/);
  await assert.rejects(
    () => rules.add({ action: 'modifyHeaders', urlFilter: 'x', requestHeaders: [{ header: 'X', operation: 'bogus' }] }),
    /invalid operation/,
  );
});

test('dynamic page.route() still throws UnsupportedError and points to requestRules()', async (t) => {
  const { page } = await setup(t);
  await assert.rejects(page.route(), (error) => error.code === 'UNSUPPORTED' && /requestRules/.test(error.message));
  // setRequestInterception remains unsupported too
  await assert.rejects(page.setRequestInterception(true), (error) => error.code === 'UNSUPPORTED');
});

test('missing declarativeNetRequest gives a helpful error', async () => {
  const rules = new RequestRules({ chrome: {}, tabId: 1 });
  await assert.rejects(() => rules.block('*/x/*'), (error) => error.code === 'CHROME_PW_ERROR' && /declarativeNetRequest/.test(error.message));
});
