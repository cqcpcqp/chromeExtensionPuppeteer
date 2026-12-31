import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { encodeLine, createLineDecoder, encodeNativeMessage, createNativeDecoder } from '../mcp/framing.js';
import { handleBridgeRequest } from '../src/ai/bridge.js';
import { Browser } from '../src/index.js';
import { createFakeChrome } from './helpers/fake-chrome.js';
import { setupDom } from './helpers/dom.js';

test('bridge handler: tools/list returns MCP-shaped tools', async () => {
  const res = await handleBridgeRequest({ method: 'tools/list' });
  assert.ok(Array.isArray(res.tools));
  assert.ok(res.tools.some((t) => t.name === 'snapshot'));
  assert.ok(res.tools.every((t) => t.inputSchema?.type === 'object'));
});

test('bridge handler: tools/call dispatches to the AI tool layer', async (t) => {
  const { cleanup } = setupDom('<!doctype html><html><body><h1>Bridge</h1><button>Go</button></body></html>');
  const chrome = createFakeChrome();
  globalThis.chrome = chrome;
  const browser = await Browser.attach({ chrome, timeout: 150, idleTime: 20 });
  await chrome.tabs.create({ url: 'https://bridge.test/' });
  const page = await browser.newPage('https://bridge.test/');
  t.after(async () => {
    await browser.disconnect();
    delete globalThis.chrome;
    cleanup();
  });

  // Provide a page whose executor runs against jsdom. Browser.attach() uses chrome.tabs, and pages() finds the tab.
  const res = await handleBridgeRequest(
    { method: 'tools/call', params: { name: 'snapshot', arguments: {} } },
    { attachFn: async () => browser },
  );
  assert.equal(res.__error, undefined, JSON.stringify(res));
  assert.ok(res.content[0].text.includes('Bridge'));
  void page;
});

test('bridge handler returns structured errors, not throws', async () => {
  const res = await handleBridgeRequest({ method: 'tools/call', params: {} });
  assert.equal(res.__error, true);
  assert.match(res.error.message, /tools\/call requires params\.name/);

  const res2 = await handleBridgeRequest({ method: 'unknown/method' });
  assert.equal(res2.__error, true);
  assert.match(res2.error.message, /Unknown bridge method/);
});

test('MCP server handles initialize / tools/list / tools/call over the bridge socket', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'chrome-pw-mcp-'));
  const socketPath = join(dir, 'bridge.sock');
  process.env.CHROME_PW_SOCKET = socketPath;

  const { cleanup } = setupDom('<!doctype html><html><body><h1>MCP Page</h1><button>Press</button></body></html>');
  const chrome = createFakeChrome();
  const browser = await Browser.attach({ chrome, timeout: 150, idleTime: 20 });
  globalThis.chrome = chrome;
  // The bridge resolves the active web tab; make sure there is one.
  await chrome.tabs.create({ url: 'https://mcp.test/', active: true });

  // Import the MCP server module (not as main) and start its socket listener.
  const serverModule = await import('../mcp/server.js');
  const mcpServer = serverModule.startSocketServer();
  t.after(async () => {
    await new Promise((r) => mcpServer.close(() => r()));
    await browser.disconnect();
    delete globalThis.chrome;
    cleanup();
    delete process.env.CHROME_PW_SOCKET;
  });

  // This is the same JSON-RPC entry point used by the stdio transport.
  const init = await serverModule.handleJsonRpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  assert.equal(init.result.serverInfo.name, 'chrome-pw');
  assert.ok(init.result.capabilities.tools);

  // stdio/main notification has no response
  assert.equal(await serverModule.handleJsonRpc({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);

  // Without an extension connected, tools/list must give an actionable error.
  const before = await serverModule.handleJsonRpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.match(before.error.message, /not connected/);

  // Connect a fake native host that speaks the server's hello/response protocol.
  const hostSocket = await new Promise((resolve, reject) => {
    const s = net.createConnection(socketPath, '127.0.0.1');
    s.setEncoding('utf8');
    const decoder = createLineDecoder();
    s.on('connect', () => resolve(s));
    s.on('error', reject);
    s.on('data', (chunk) => {
      for (const message of decoder.push(Buffer.from(chunk, 'utf8'))) {
        if (message.type !== 'request') continue;
        handleBridgeRequest(message, { attachFn: async () => browser }).then((result) => {
          if (result?.__error) s.write(encodeLine({ type: 'response', id: message.id, error: result.error }));
          else s.write(encodeLine({ type: 'response', id: message.id, result }));
        });
      }
    });
  });
  hostSocket.write(encodeLine({ type: 'hello', origin: 'chrome-extension://test/' }));
  await new Promise((r) => setTimeout(r, 100));

  const list = await serverModule.handleJsonRpc({ jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} });
  assert.ok(Array.isArray(list.result.tools));
  assert.ok(list.result.tools.some((x) => x.name === 'snapshot'));

  const call = await serverModule.handleJsonRpc({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'snapshot', arguments: {} } });
  assert.equal(call.error, undefined, JSON.stringify(call.error));
  assert.ok(call.result.content[0].text.includes('MCP Page'));
  // mutating tools get an automatic post-action snapshot appended; snapshot itself does not
  assert.equal(call.result.content.length, 1);

  const unknown = await serverModule.handleJsonRpc({ jsonrpc: '2.0', id: 5, method: 'nope' });
  assert.equal(unknown.error.code, -32601);

  // Close the peer so the server can close cleanly during teardown.
  hostSocket.destroy();
  await new Promise((r) => setTimeout(r, 50));
});

test('native framing carries an MCP request/response end to end through the host codec', () => {
  const decoder = createNativeDecoder();
  const incoming = decoder.push(encodeNativeMessage({ type: 'request', id: 7, method: 'tools/call', params: { name: 'snapshot' } }));
  assert.deepEqual(incoming, [{ type: 'request', id: 7, method: 'tools/call', params: { name: 'snapshot' } }]);
  const outgoing = decoder.push(encodeNativeMessage({ type: 'response', id: 7, result: { content: [] } }));
  assert.deepEqual(outgoing, [{ type: 'response', id: 7, result: { content: [] } }]);
});
