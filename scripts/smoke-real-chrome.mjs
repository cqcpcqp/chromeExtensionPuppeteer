/**
 * Real-browser smoke test (optional, not part of `npm test`).
 *
 * Syncs the library into examples/extension, loads that demo extension into
 * Chrome for Testing via --load-extension, opens the side panel, clicks
 * "运行自测" and prints the result. This is the only test that exercises the
 * whole stack against a real Chrome (main-world injection, webNavigation, tabs,
 * captureVisibleTab, ...).
 *
 * Prerequisites:
 *   npx @puppeteer/browsers install chrome@stable --path /tmp/cft
 *   npm i -D puppeteer-core
 *   npm run serve   # serves examples/extension/ui/selftest.html at :8899
 *
 * Usage:
 *   CHROME_PATH="/path/to/Google Chrome for Testing" node scripts/smoke-real-chrome.mjs
 */
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EXTENSION_DIR, prepareExtension } from './prepare-extension.mjs';

prepareExtension({ quiet: true });

const here = dirname(fileURLToPath(import.meta.url));
void here;
const EXT_DIR = EXTENSION_DIR;
const CHROME_PATH = process.env.CHROME_PATH;
const PORT = Number(process.env.CDP_PORT ?? 9335);

if (!CHROME_PATH) {
  console.error('Set CHROME_PATH to a Chrome for Testing binary (official Chrome ignores --load-extension).');
  process.exit(2);
}
let puppeteer;
try {
  puppeteer = (await import('puppeteer-core')).default;
} catch {
  console.error('puppeteer-core is required for the real-browser smoke test: npm i -D puppeteer-core');
  process.exit(2);
}

let selftestReachable = false;
try {
  const r = await fetch('http://127.0.0.1:8899/ui/selftest.html');
  selftestReachable = r.ok;
} catch {}
if (!selftestReachable) {
  console.error('Self-test page unreachable. Run `npm run serve` first (http://127.0.0.1:8899/ui/selftest.html).');
  process.exit(2);
}

const profile = mkdtempSync(join(tmpdir(), 'chrome-pw-'));
const child = spawn(CHROME_PATH, [
  `--user-data-dir=${profile}`,
  `--load-extension=${EXT_DIR}`,
  `--disable-extensions-except=${EXT_DIR}`,
  '--no-first-run', '--no-default-browser-check',
  `--remote-debugging-port=${PORT}`, '--no-sandbox', '--disable-gpu',
  'about:blank',
], { stdio: 'ignore', detached: true });
child.unref();

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let browser;
try {
  let ready = false;
  for (let i = 0; i < 40 && !ready; i++) {
    try {
      ready = (await fetch(`http://127.0.0.1:${PORT}/json/version`)).ok;
    } catch {}
    if (!ready) await wait(250);
  }
  if (!ready) throw new Error('Chrome did not start');

  browser = await puppeteer.connect({ browserURL: `http://127.0.0.1:${PORT}`, defaultViewport: null });

  // Find the chrome-pw panel by probing each extension service worker's id
  // and checking the panel's title. Built-in Chrome extensions won't match.
  // The MV3 worker can take a moment to appear after startup, so retry.
  let panelUrl = null;
  for (let attempt = 0; attempt < 20 && !panelUrl; attempt++) {
    for (const target of browser.targets().filter((t) => t.type() === 'service_worker')) {
      const id = target.url().split('/')[2];
      if (!id) continue;
      const url = `chrome-extension://${id}/ui/panel.html`;
      const probe = await browser.newPage();
      try {
        await probe.goto(url, { waitUntil: 'domcontentloaded', timeout: 3000 });
        if ((await probe.title()) === 'chrome-pw 操作台') panelUrl = url;
      } catch {
        /* not our extension */
      }
      await probe.close().catch(() => {});
      if (panelUrl) break;
    }
    if (!panelUrl) await wait(500);
  }
  if (!panelUrl) throw new Error('chrome-pw panel not found (extension failed to load)');

  const page = await browser.newPage();
  await page.goto(panelUrl, { waitUntil: 'domcontentloaded' });
  await wait(1000);
  await page.evaluate(() => document.getElementById('run-selftest').click());
  let result = '运行中…';
  for (let i = 0; i < 30 && result.includes('运行中'); i++) {
    await wait(1000);
    result = await page.evaluate(() => document.getElementById('selftest-result').textContent);
  }
  console.log(result);
  const match = /(\d+)\/(\d+) passed/.exec(result);
  if (!match || match[1] !== match[2]) process.exitCode = 1;
} catch (error) {
  console.error('smoke test failed:', error.message);
  process.exitCode = 1;
} finally {
  await browser?.disconnect().catch(() => {});
  try { process.kill(-child.pid, 'SIGTERM'); } catch {}
}
