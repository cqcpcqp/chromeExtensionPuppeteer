/**
 * Real end-to-end smoke test for the MCP bridge (optional, not part of `npm test`).
 *
 * Chain exercised:
 *   MCP JSON-RPC over stdio -> mcp/server.js -> Unix socket -> mcp/native-host.js
 *   -> native messaging -> extension service worker -> chrome-pw -> real page
 *
 * What it does:
 *   1. Syncs the library into examples/extension (npm run ext:prepare).
 *   2. Creates a fresh Chrome profile under /tmp with a native-host manifest in
 *      <profile>/NativeMessagingHosts/ (per-profile host manifests; no write to
 *      the system Chrome directory needed).
 *   3. Launches Chrome for Testing with --load-extension on examples/extension,
 *      opens the side panel and enables the bridge through the extension API.
 *   4. Starts the MCP server, sends initialize / tools/list / tools/call
 *      (snapshot, fill, click, read_text) over stdio and checks results.
 *
 * Fake CDP (puppeteer-core) is used ONLY to drive the browser in this test; the
 * extension itself never uses chrome.debugger.
 *
 * Prerequisites:
 *   npx @puppeteer/browsers install chrome@stable --path /tmp/cft
 *   npm i -D puppeteer-core
 *
 * Usage:
 *   CHROME_PATH="/path/to/Google Chrome for Testing" node scripts/smoke-mcp-bridge.mjs
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EXTENSION_DIR, REPO_ROOT, prepareExtension } from './prepare-extension.mjs';

prepareExtension({ quiet: true });
const EXT_DIR = realpathSync(EXTENSION_DIR);
const REPO = realpathSync(REPO_ROOT);
const CHROME_PATH = process.env.CHROME_PATH;
const PORT = Number(process.env.CDP_PORT ?? 9336);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

if (!CHROME_PATH) {
  console.error('Set CHROME_PATH to a Chrome for Testing binary (regular Chrome ignores --load-extension).');
  process.exit(2);
}
let puppeteer;
try {
  puppeteer = (await import('puppeteer-core')).default;
} catch {
  console.error('puppeteer-core is required: npm i -D puppeteer-core');
  process.exit(2);
}

const extensionId = (() => {
  const hash = createHash('sha256').update(EXT_DIR).digest('hex').slice(0, 32);
  return [...hash].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('');
})();

// A dedicated profile so module/service-worker caches from older builds cannot
// mask code changes.
const profileDir = mkdtempSync(join(tmpdir(), 'chrome-pw-mcp-'));
const hostDir = join(profileDir, 'NativeMessagingHosts');
mkdirSync(hostDir, { recursive: true });
const hostManifest = join(hostDir, 'com.chromepw.bridge.json');
const { writeFileSync } = await import('node:fs');
writeFileSync(
  hostManifest,
  JSON.stringify(
    {
      name: 'com.chromepw.bridge',
      description: 'chrome-pw MCP bridge native host (smoke test)',
      path: join(REPO, 'mcp', 'native-host.js'),
      type: 'stdio',
      allowed_origins: [`chrome-extension://${extensionId}/`],
    },
    null,
    2,
  ),
);

// Serve the self-test page over HTTP (extension pages cannot be script-injected).
const httpServer = spawn('python3', ['-m', 'http.server', '8899', '--bind', '127.0.0.1'], {
  cwd: EXT_DIR,
  stdio: 'ignore',
  detached: true,
});
httpServer.unref();
await wait(600);

const chrome = spawn(
  CHROME_PATH,
  [
    `--user-data-dir=${profileDir}`,
    `--load-extension=${EXT_DIR}`,
    `--disable-extensions-except=${EXT_DIR}`,
    '--no-first-run',
    '--no-default-browser-check',
    `--remote-debugging-port=${PORT}`,
    '--no-sandbox',
    '--disable-gpu',
    'about:blank',
  ],
  { stdio: 'ignore', detached: true },
);
chrome.unref();

let browser;
let mcp;
let exitCode = 0;
try {
  let ready = false;
  for (let i = 0; i < 60 && !ready; i++) {
    try {
      ready = (await fetch(`http://127.0.0.1:${PORT}/json/version`)).ok;
    } catch {}
    if (!ready) await wait(250);
  }
  if (!ready) throw new Error('Chrome did not start');

  browser = await puppeteer.connect({ browserURL: `http://127.0.0.1:${PORT}`, defaultViewport: null });

  // A web page to automate.
  const web = await browser.newPage();
  await web.goto('http://127.0.0.1:8899/ui/selftest.html', { waitUntil: 'load' });

  // Open the panel and enable the bridge through its runtime message API.
  const panel = await browser.newPage();
  await panel.goto(`chrome-extension://${extensionId}/ui/panel.html`, { waitUntil: 'domcontentloaded' });
  await wait(500);
  const enabled = await panel.evaluate(async () => {
    try {
      return await chrome.runtime.sendMessage({ type: 'chrome-pw:bridge', action: 'enable' });
    } catch (error) {
      return { error: error.message };
    }
  });
  console.log('bridge enable:', JSON.stringify(enabled));
  if (!enabled?.connected) throw new Error('bridge did not connect (is the native host installed?)');

  // Start the MCP server over stdio.
  mcp = spawn(process.execPath, [join(REPO, 'mcp', 'server.js')], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const serverLog = [];
  mcp.stderr.on('data', (d) => serverLog.push(String(d)));
  let buffer = '';
  const waiters = new Map();
  mcp.stdout.on('data', (d) => {
    buffer += d;
    let i;
    while ((i = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, i);
      buffer = buffer.slice(i + 1);
      if (!line.trim()) continue;
      const message = JSON.parse(line);
      const waiter = waiters.get(message.id);
      if (waiter) {
        waiters.delete(message.id);
        waiter(message);
      }
    }
  });
  const rpc = (id, method, params) =>
    new Promise((resolvePromise, reject) => {
      const timer = setTimeout(() => reject(new Error(`rpc timeout: ${method}`)), 20000);
      waiters.set(id, (message) => {
        clearTimeout(timer);
        resolvePromise(message);
      });
      mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });

  const init = await rpc(1, 'initialize', {});
  console.log('initialize:', init.result?.serverInfo?.name, init.result?.serverInfo?.version);
  const tools = await rpc(2, 'tools/list', {});
  if (!tools.result?.tools) console.log('tools/list raw:', JSON.stringify(tools).slice(0, 400));
  console.log('tools/list:', tools.result?.tools?.length, 'tools');
  const snap = await rpc(3, 'tools/call', { name: 'snapshot', arguments: {} });
  console.log('snapshot:', snap.result?.content?.[0]?.text?.split('\n').slice(0, 3).join(' | '));
  const fill = await rpc(4, 'tools/call', { name: 'fill', arguments: { selector: '#name', text: 'MCP User' } });
  console.log('fill:', fill.result?.content?.[0]?.text);
  const click = await rpc(5, 'tools/call', { name: 'click', arguments: { selector: '#greet' } });
  console.log('click:', click.result?.content?.[0]?.text?.slice(0, 80));
  const read = await rpc(6, 'tools/call', { name: 'read_text', arguments: { selector: '#result' } });
  console.log('read_text:', read.result?.content?.[0]?.text);

  const ok =
    init.result?.serverInfo?.name === 'chrome-pw' &&
    (tools.result?.tools?.length ?? 0) >= 10 &&
    fill.result?.content?.[0]?.text?.includes('MCP User') &&
    read.result?.content?.[0]?.text === 'Hello MCP User (one)';
  if (!ok) throw new Error('unexpected tool results');
  console.log('\nMCP bridge smoke test passed.');
} catch (error) {
  exitCode = 1;
  console.error('MCP bridge smoke test failed:', error.message);
} finally {
  mcp?.kill();
  await browser?.disconnect().catch(() => {});
  try {
    process.kill(-chrome.pid, 'SIGTERM');
  } catch {}
  try {
    process.kill(-httpServer.pid, 'SIGTERM');
  } catch {}
  process.exit(exitCode);
}
