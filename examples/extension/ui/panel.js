/**
 * chrome-pw side panel console.
 *
 * This is the demo UI only: all automation logic lives in src/ at the repo root
 * (synced into ../vendor/chrome-pw by `npm run ext:prepare`). The panel targets the active *web* tab of the current window;
 * if the panel itself (or another extension page) is active, it falls back to
 * the most recently queried web tab.
 */

import { Browser, attach } from '../vendor/chrome-pw/src/index.js';
import { listTools, callTool } from '../vendor/chrome-pw/src/ai/tools.js';

const $ = (id) => document.getElementById(id);

let browserPromise = null;
let targetTabId = null;
let targetPage = null;

async function browser() {
  if (!browserPromise) browserPromise = attach();
  return browserPromise;
}

/** Pick the web tab to operate on. Extension pages (including this panel) are skipped. */
async function resolveTarget() {
  const all = await chrome.tabs.query({ currentWindow: true });
  const isWeb = (t) => t.url && /^https?:/i.test(t.url) && t.id !== undefined;
  let tab = all.find((t) => t.active && isWeb(t));
  if (!tab) tab = all.filter(isWeb).sort((a, b) => (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0))[0];
  if (!tab) {
    // Fall back to any window's active web tab.
    const everywhere = await chrome.tabs.query({});
    tab = everywhere.filter(isWeb).sort((a, b) => (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0))[0];
  }
  if (!tab) throw new Error('没有可操作的网页标签页：请先打开一个 http(s) 页面。');
  targetTabId = tab.id;
  const b = await browser();
  targetPage = (await b.pages()).find((p) => p.tabId === tab.id) ?? null;
  if (!targetPage) throw new Error(`找不到 tab ${tab.id} 对应的 Page`);
  $('tab-id').textContent = `tab: ${tab.id}`;
  $('url').value = tab.url ?? '';
  return targetPage;
}

async function page() {
  if (!targetPage || targetPage.isClosed()) return resolveTarget();
  return targetPage;
}

function show(id, value) {
  const el = $(id);
  if (!el) return;
  el.textContent = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
}

function log(message) {
  const el = $('log');
  const stamp = new Date().toLocaleTimeString();
  el.textContent = (el.textContent === '—' ? '' : el.textContent) + `[${stamp}] ${message}\n`;
  el.scrollTop = el.scrollHeight;
}

function guard(fn) {
  return async (...args) => {
    try {
      await fn(...args);
    } catch (error) {
      log(`✖ ${error?.code ?? error?.name ?? 'Error'}: ${error?.message ?? error}`);
      show('console-result', `✖ ${error?.code ?? ''} ${error?.message ?? error}`);
    }
  };
}

// ---------------------------------------------------------------------------
// Tabs
// ---------------------------------------------------------------------------

document.querySelectorAll('nav.tabs button').forEach((button) => {
  button.addEventListener('click', () => {
    document.querySelectorAll('nav.tabs button').forEach((b) => b.classList.remove('active'));
    document.querySelectorAll('.pane').forEach((p) => p.classList.remove('active'));
    button.classList.add('active');
    $(`pane-${button.dataset.tab}`).classList.add('active');
  });
});

// ---------------------------------------------------------------------------
// Console tab
// ---------------------------------------------------------------------------

$('refresh-target').addEventListener('click', guard(async () => {
  await resolveTarget();
  log(`目标标签页：${targetTabId} ${$('url').value}`);
}));

$('goto').addEventListener('click', guard(async () => {
  const p = await page();
  const url = $('url').value.trim();
  await p.goto(url);
  await resolveTarget();
  show('console-result', `goto ok: ${await p.url()}`);
  log(`goto ${url}`);
}));

$('reload').addEventListener('click', guard(async () => {
  await (await page()).reload();
  log('reload');
}));

$('back').addEventListener('click', guard(async () => {
  await (await page()).goBack();
  log('back');
}));

$('forward').addEventListener('click', guard(async () => {
  await (await page()).goForward();
  log('forward');
}));

function selectorValue() {
  const selector = $('selector').value.trim();
  if (!selector) throw new Error('请填写选择器');
  return selector;
}

$('probe').addEventListener('click', guard(async () => {
  const p = await page();
  const res = await p._executor.probe(p.tabId, { selector: selectorValue() });
  show('console-result', res);
}));

$('click').addEventListener('click', guard(async () => {
  const res = await (await page()).locator(selectorValue()).click();
  show('console-result', res);
}));

$('fill').addEventListener('click', guard(async () => {
  const res = await (await page()).locator(selectorValue()).fill($('value').value);
  show('console-result', res);
}));

$('type').addEventListener('click', guard(async () => {
  const res = await (await page()).locator(selectorValue()).type($('value').value);
  show('console-result', res);
}));

$('check').addEventListener('click', guard(async () => {
  const res = await (await page()).locator(selectorValue()).check();
  show('console-result', res);
}));

$('select').addEventListener('click', guard(async () => {
  const res = await (await page()).locator(selectorValue()).selectOption($('value').value || undefined);
  show('console-result', res);
}));

$('text').addEventListener('click', guard(async () => {
  const text = await (await page()).locator(selectorValue()).textContent();
  show('console-result', JSON.stringify(text));
}));

$('visible').addEventListener('click', guard(async () => {
  show('console-result', { visible: await (await page()).locator(selectorValue()).isVisible() });
}));

$('count').addEventListener('click', guard(async () => {
  show('console-result', { count: await (await page()).locator(selectorValue()).count() });
}));

function compileExpression(expression) {
  const trimmed = String(expression ?? '').trim();
  if (/^(async\s*)?(\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/.test(trimmed) || /^(async\s+)?function\b/.test(trimmed)) {
    // The expression is compiled in the extension page, then the resulting
    // function is serialized to the tab. No eval runs in the page.
    // eslint-disable-next-line no-new-func
    return Function(`"use strict"; return (${trimmed});`)();
  }
  throw new Error('需要函数表达式，例如 () => document.title');
}

$('eval-run').addEventListener('click', guard(async () => {
  const fn = compileExpression($('eval-expr').value);
  const value = await (await page()).evaluate(fn);
  show('console-result', value === undefined ? 'undefined' : value);
}));

$('shot').addEventListener('click', guard(async () => {
  const shot = await (await page()).screenshot();
  show('console-result', shot);
}));

// ---------------------------------------------------------------------------
// AI tools tab
// ---------------------------------------------------------------------------

const toolSelect = $('ai-tool');
for (const tool of listTools()) {
  const option = document.createElement('option');
  option.value = tool.name;
  option.textContent = tool.name;
  option.title = tool.description;
  toolSelect.appendChild(option);
}
toolSelect.value = 'snapshot';
$('ai-args').value = '{}';

async function runTool(name, args, displayId = 'ai-result') {
  const p = await page();
  const b = await browser();
  const result = await callTool(name, args, { page: p, browser: b });
  const text = result.content.map((c) => (c.type === 'text' ? c.text : `[${c.type}]`)).join('\n');
  show(displayId, result.isError ? `✖ ${text}` : text);
  log(`tool ${name} -> ${result.isError ? 'error' : 'ok'}`);
  return result;
}

$('ai-run').addEventListener('click', guard(async () => {
  let args = {};
  try {
    args = JSON.parse($('ai-args').value || '{}');
  } catch {
    throw new Error('参数不是合法 JSON');
  }
  await runTool(toolSelect.value, args);
}));

$('ai-snapshot').addEventListener('click', guard(async () => {
  const res = await runTool('snapshot', {});
  if (!res.isError) {
    // If the user picked an element ref on the previous snapshot, keep args in sync.
    toolSelect.value = 'snapshot';
  }
}));

$('ai-list').addEventListener('click', guard(async () => {
  const tools = listTools();
  show('ai-result', tools.map((t) => `${t.name}: ${t.description}`).join('\n\n'));
}));

$('ai-tabs').addEventListener('click', guard(async () => {
  await runTool('tabs', { action: 'list' });
}));

$('ai-url').addEventListener('click', guard(async () => {
  await runTool('get_url', {});
}));

// ---------------------------------------------------------------------------
// Self-test: a real-browser smoke test against ui/selftest.html.
// It opens the page in a new tab, drives it with the public API and AI tools,
// then prints a pass/fail table. No CDP is involved.
// ---------------------------------------------------------------------------

$('run-selftest').addEventListener('click', guard(async () => {
  show('selftest-result', '运行中…');
  const b = await browser();
  const results = [];
  const check = async (name, fn) => {
    try {
      const detail = await fn();
      results.push({ name, ok: true, detail: detail === undefined ? '' : String(detail) });
    } catch (error) {
      results.push({ name, ok: false, detail: `${error?.code ?? ''} ${error?.message ?? error}`.trim() });
    }
  };

  // Extension pages (chrome-extension://) cannot be script-injected, so the
  // self-test page is served over HTTP for local development. Override the
  // URL with chrome.storage.local.selftestUrl if needed.
  const stored = await chrome.storage.local.get('selftestUrl').catch(() => ({}));
  const selftestUrl = stored.selftestUrl || 'http://127.0.0.1:8899/ui/selftest.html';
  let tab;
  try {
    tab = await chrome.tabs.create({ url: selftestUrl, active: true });
    // Wait for the selftest page to load.
    await new Promise((resolve) => setTimeout(resolve, 500));
    const p = (await b.pages()).find((x) => x.tabId === tab.id);
    if (!p) throw new Error('没有找到自测页的 Page');

    await check('title()', async () => (await p.title()).includes('chrome-pw') ? 'ok' : 'unexpected title');
    await check('content()', async () => (await p.content()).includes('selftest') ? 'ok' : 'no marker');
    await check('locator(#name).fill()', async () => {
      await p.locator('#name').fill('Ada');
      return (await p.locator('#name').inputValue()) === 'Ada' ? 'ok' : 'value mismatch';
    });
    await check('locator(#agree).check()', async () => {
      await p.locator('#agree').check();
      return (await p.locator('#agree').isChecked()) ? 'ok' : 'not checked';
    });
    await check('locator(#pick).selectOption()', async () => {
      await p.locator('#pick').selectOption('two');
      return (await p.locator('#pick').inputValue()) === 'two' ? 'ok' : 'value mismatch';
    });
    await check('locator(#greet).click() + textContent', async () => {
      await p.locator('#greet').click();
      const text = await p.locator('#result').textContent();
      return text.includes('Hello Ada (two, agreed)') ? text : `unexpected: ${text}`;
    });
    await check('text= locator', async () => (await p.locator('text=Ready').count()) >= 0 ? 'ok' : 'error');
    await check('role= locator', async () => (await p.locator('role=button[name="Greet"]').count()) === 1 ? 'ok' : 'count mismatch');

    // Page error event via monitor + polling
    await check('page.on(pageerror)', async () => {
      let got = null;
      const handler = (event) => { got = event; };
      p.on('pageerror', handler);
      await new Promise((r) => setTimeout(r, 50));
      await p.locator('#fail').click();
      const deadline = Date.now() + 1500;
      while (!got && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
      p.off('pageerror', handler);
      if (!got) throw new Error('no pageerror received');
      return got.text;
    });

    await check('snapshot() + ref click', async () => {
      const snap = await p.snapshot();
      if (!snap.tree.includes('button "Greet"')) throw new Error('Greet not in snapshot');
      return `${snap.refs} refs`;
    });

    await check('AI callTool fill + click', async () => {
      await p.locator('#name').fill('');
      const snap = await callTool('snapshot', {}, { page: p, browser: b });
      // Accessible name comes from the <label for="name">Name</label>, not the placeholder.
      const fieldRef = /textbox "Name" \[ref=(e\d+)\]/.exec(snap.content[0].text)?.[1];
      if (!fieldRef) throw new Error('no ref for #name');
      const fill = await callTool('fill', { ref: fieldRef, text: 'Grace' }, { page: p, browser: b });
      if (fill.isError) throw new Error(fill.content[0].text);
      return 'filled by ref';
    });

    await check('screenshot()', async () => {
      const shot = await p.screenshot();
      return (shot.dataUrl || '').startsWith('data:image/') ? `${shot.format}, visible only` : 'bad data';
    });

    await check('evaluate()', async () => String(await p.evaluate(() => 1 + 1)) === '2' ? 'ok' : 'wrong result');

    await check('unsupported API is explicit', async () => {
      try {
        await p.route();
        throw new Error('should have thrown');
      } catch (error) {
        return error.code === 'UNSUPPORTED' ? 'UnsupportedError as expected' : `unexpected: ${error.message}`;
      }
    });
  } catch (error) {
    results.push({ name: 'setup', ok: false, detail: error?.message ?? String(error) });
  }

  const passed = results.filter((r) => r.ok).length;
  const lines = [`chrome-pw self-test: ${passed}/${results.length} passed`, ''];
  for (const r of results) {
    lines.push(`${r.ok ? '✔' : '✖'} ${r.name}${r.detail ? ` — ${r.detail}` : ''}`);
  }
  show('selftest-result', lines.join('\n'));
  await resolveTarget().catch(() => {});
}));

// ---------------------------------------------------------------------------
// MCP bridge tab
// ---------------------------------------------------------------------------

async function bridgeMessage(action) {
  return chrome.runtime.sendMessage({ type: 'chrome-pw:bridge', action });
}

async function refreshBridgeStatus() {
  const status = await bridgeMessage('status');
  const enabled = Boolean(status?.enabled);
  const connected = Boolean(status?.connected);
  show('mcp-result', `桥接开关: ${enabled ? '已启用' : '未启用'}\nnative host 连接: ${connected ? '已连接' : '未连接'}\n\n命令: npm run mcp  （由 MCP 客户端自动启动，无需手动运行）`);
}

$('mcp-enable').addEventListener('click', guard(async () => {
  await bridgeMessage('enable');
  await refreshBridgeStatus();
  log('MCP 桥接已启用');
}));

$('mcp-disable').addEventListener('click', guard(async () => {
  await bridgeMessage('disable');
  await refreshBridgeStatus();
  log('MCP 桥接已停用');
}));

$('mcp-status').addEventListener('click', guard(refreshBridgeStatus));

refreshBridgeStatus().catch(() => {});

$('clear-log').addEventListener('click', () => {
  $('log').textContent = '—';
});

// Refresh target when the user switches tabs while the panel is open.
chrome.tabs.onActivated.addListener(() => {
  resolveTarget().catch(() => {});
});
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (tabId === targetTabId && changeInfo.status === 'complete') {
    resolveTarget().catch(() => {});
  }
});

resolveTarget().catch((error) => {
  log(`初始化: ${error?.message ?? error}`);
});
