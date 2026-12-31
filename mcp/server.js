#!/usr/bin/env node
/**
 * chrome-pw MCP server (stdio transport).
 *
 *   MCP client (Claude Desktop / Cursor / ...)
 *        │  stdio: newline-delimited JSON-RPC 2.0
 *        ▼
 *   THIS SERVER
 *        │  Unix socket: newline-delimited JSON
 *        ▼
 *   native-host.js (launched by Chrome)
 *        │  native messaging stdio
 *        ▼
 *   extension service worker (src/ai/bridge.js)
 *        │  chrome-pw library + AI tool layer
 *        ▼
 *   the user's real Chrome tabs (no CDP)
 *
 * The extension connects to the native host only when the user enables it
 * (chrome.storage.local.bridgeEnabled = true). See README "MCP bridge".
 */

import net from 'node:net';
import os from 'node:os';
import fs from 'node:fs';
import { realpathSync } from 'node:fs';
import { createLineDecoder, encodeLine } from './framing.js';
import { fileURLToPath } from 'node:url';

const PROTOCOL_VERSION = '2025-06-18';
const SERVER_NAME = 'chrome-pw';
const SERVER_VERSION = '0.1.0';
const SOCKET_PATH = process.env.CHROME_PW_SOCKET || `/tmp/chromepw-${os.userInfo().username}.sock`;

const log = (...args) => process.stderr.write(`[chrome-pw-mcp] ${args.join(' ')}\n`);

// ---------------------------------------------------------------------------
// Bridge: MCP server <-> native host over Unix socket
// ---------------------------------------------------------------------------

let extensionSocket = null;
let nextRequestId = 1;
const pending = new Map(); // id -> { resolve, reject, timer }
let helloOrigin = null;
let signedIn = false; // set after tools/list succeeded (or first call)

function startSocketServer() {
  try {
    if (fs.existsSync(SOCKET_PATH)) fs.unlinkSync(SOCKET_PATH);
  } catch {
    /* ignore */
  }
  const server = net.createServer((socket) => {
    const decoder = createLineDecoder();
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => {
      let messages;
      try {
        messages = decoder.push(Buffer.from(chunk, 'utf8'));
      } catch (error) {
        log('bad message from extension:', error.message);
        return;
      }
      for (const message of messages) {
        if (message.type === 'hello') {
          helloOrigin = message.origin;
          extensionSocket = socket;
          log(`native host connected (origin ${message.origin})`);
          continue;
        }
        if (message.type === 'response' && message.id !== undefined) {
          const entry = pending.get(message.id);
          if (!entry) continue;
          pending.delete(message.id);
          clearTimeout(entry.timer);
          if (message.error) entry.reject(Object.assign(new Error(message.error.message ?? 'bridge error'), { code: message.error.code }));
          else entry.resolve(message.result);
        }
      }
    });
    socket.on('error', () => {});
    socket.on('close', () => {
      if (extensionSocket === socket) {
        extensionSocket = null;
        helloOrigin = null;
      }
    });
  });
  server.on('error', (error) => log('socket server error:', error.message));
  server.listen(SOCKET_PATH, '127.0.0.1', () => {
    try {
      fs.chmodSync(SOCKET_PATH, 0o600);
    } catch {
      /* ignore */
    }
    log(`listening on ${SOCKET_PATH}`);
  });
  return server;
}

/** Send one request to the extension and await its response. */
function callExtension(method, params = {}, timeoutMs = 60000) {
  return new Promise((resolve, reject) => {
    if (!extensionSocket) {
      reject(new Error('Chrome extension is not connected to the chrome-pw bridge. Load the extension and enable the bridge (side panel → MCP 桥).'));
      return;
    }
    const id = nextRequestId++;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`extension request timed out after ${timeoutMs}ms (${method})`));
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    pending.set(id, { resolve, reject, timer });
    extensionSocket.write(encodeLine({ type: 'request', id, method, params }));
  });
}

async function waitForExtension(timeoutMs = 15000) {
  if (extensionSocket) return;
  const deadline = Date.now() + timeoutMs;
  while (!extensionSocket && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 100));
  }
  if (!extensionSocket) {
    throw new Error('Chrome extension is not connected to the chrome-pw bridge. Load the extension, open the side panel → MCP 桥 tab and click "启用桥接" (the native host must be installed with `npm run install-mcp`).');
  }
}

// ---------------------------------------------------------------------------
// MCP JSON-RPC 2.0 handling
// ---------------------------------------------------------------------------

const TOOL_HINTS = {
  snapshot: 'Take a snapshot first; refs are valid until the next snapshot or navigation.',
  click: 'Uses a synthetic click (isTrusted=false). If a site rejects it, report the failure.',
  fill: 'Sets the value with a native setter and fires input/change events.',
  evaluate: 'Pass a function expression like "() => document.title"; string eval is unsupported.',
  screenshot: 'Visible area only; not a full-page screenshot.',
};

/** Tools that mutate the page; we fetch a fresh snapshot after them for the model. */
const MUTATING = new Set(['navigate', 'click', 'fill', 'type', 'press', 'select', 'history', 'tabs']);

async function handleJsonRpc(message) {
  const { id, method, params } = message ?? {};
  if (message?.jsonrpc !== '2.0') return null;

  // Notifications have no id and expect no response.
  if (method === 'notifications/initialized' || method === 'notifications/cancelled') return null;
  if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };

  try {
    if (method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: PROTOCOL_VERSION,
          serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
          capabilities: { tools: { listChanged: false } },
          instructions:
            'chrome-pw controls the user\'s real Chrome tab through a browser extension WITHOUT CDP. ' +
            'Start every task with a `snapshot` tool call and act using the refs it returns. ' +
            'Call `snapshot` again after navigation or DOM changes. ' +
            'Clicks and typing are synthetic (isTrusted=false); some sites may reject them. ' +
            'Response bodies, dynamic request interception, and full-page screenshots are not available.',
        },
      };
    }

    if (method === 'tools/list') {
      // Give a just-starting client a short grace period, then fail clearly.
      await waitForExtension(2000);
      const result = await callExtension('tools/list', {}, 15000);
      return { jsonrpc: '2.0', id, result: { tools: result.tools ?? [] } };
    }

    if (method === 'tools/call') {
      const name = params?.name;
      const args = params?.arguments ?? {};
      if (!name) throw new Error('tools/call requires params.name');
      await waitForExtension(5000);
      const result = await callExtension('tools/call', { name, arguments: args }, 120000);
      const content = Array.isArray(result?.content) ? result.content : [{ type: 'text', text: JSON.stringify(result) }];
      const response = {
        content,
        ...(result?.isError ? { isError: true } : {}),
      };
      // Append a lightweight page URL line to text results so the model keeps
      // track of where it is without an extra get_url call.
      if (MUTATING.has(name) && !result?.isError && args?.__noSnapshot !== true) {
        try {
          const snap = await callExtension('tools/call', { name: 'snapshot', arguments: { maxElements: args?.__maxElements ?? 80 } }, 30000);
          if (snap && !snap.isError) {
            response.content.push({ type: 'text', text: `\n--- page state after ${name} ---\n${snap.content?.[0]?.text ?? ''}` });
          }
        } catch {
          /* best-effort only */
        }
      }
      return { jsonrpc: '2.0', id, result: response };
    }

    if (method === 'resources/list') return { jsonrpc: '2.0', id, result: { resources: [] } };
    if (method === 'prompts/list') return { jsonrpc: '2.0', id, result: { prompts: [] } };

    throw Object.assign(new Error(`Method not found: ${method}`), { rpcCode: -32601 });
  } catch (error) {
    return {
      jsonrpc: '2.0',
      id: id ?? null,
      error: { code: error.rpcCode ?? -32000, message: error.message ?? String(error) },
    };
  }
}

// ---------------------------------------------------------------------------
// stdio transport
// ---------------------------------------------------------------------------

function writeMessage(message) {
  process.stdout.write(encodeLine(message));
}

function startStdio() {
  const decoder = createLineDecoder();
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    let messages;
    try {
      messages = decoder.push(Buffer.from(chunk, 'utf8'));
    } catch (error) {
      log('invalid JSON on stdin:', error.message);
      return;
    }
    for (const message of messages) {
      handleJsonRpc(message).then((response) => {
        if (response) writeMessage(response);
      });
    }
  });
  process.stdin.on('end', () => shutdown('stdin ended'));
  process.stdin.on('error', () => shutdown('stdin error'));
}

let server = null;
function shutdown(reason) {
  log(`shutting down (${reason})`);
  try {
    server?.close();
  } catch {
    /* ignore */
  }
  try {
    if (fs.existsSync(SOCKET_PATH)) fs.unlinkSync(SOCKET_PATH);
  } catch {
    /* ignore */
  }
  process.exit(0);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

// Allow importing for tests (handleJsonRpc) without starting the server.
// Compare real paths: a symlinked launch path (/tmp -> /private/tmp on macOS)
// would otherwise make this false and the stdio server would silently not start.
function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}
if (isMainModule()) {
  server = startSocketServer();
  startStdio();
  log(`ready (socket ${SOCKET_PATH}); waiting for Chrome extension bridge`);
}

export { handleJsonRpc, callExtension, startSocketServer, waitForExtension, PROTOCOL_VERSION, TOOL_HINTS };
