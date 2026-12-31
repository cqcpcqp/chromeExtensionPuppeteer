/**
 * Extension-side native-messaging bridge for the MCP server.
 *
 * Runs in the MV3 service worker. It connects to the native host
 * (mcp/native-host.js) via chrome.runtime.connectNative and executes tool calls
 * using the same chrome-pw library + AI tool layer that the side panel uses.
 *
 * Message protocol (JSON over native messaging):
 *   { type: 'request', id, method: 'tools/list' | 'tools/call' | 'ping', params }
 *   { type: 'response', id, result } | { type: 'response', id, error: { code, message } }
 *   { type: 'heartbeat' } / { type: 'heartbeat_ack' }  (keeps the MV3 worker alive)
 *
 * The host name must match the manifest installed by `npm run install-mcp`.
 * The extension only tries to connect when the user enabled the bridge in
 * chrome.storage.local (key: bridgeEnabled) so that users who never install the
 * native host don't see reconnect errors in the service worker console.
 */

import { attach } from '../index.js';
import { listTools, callTool } from './tools.js';
import { createChunkReassembler, chunkForNative } from '../../mcp/framing.js';

export const NATIVE_HOST = 'com.chromepw.bridge';
const STORAGE_KEY = 'bridgeEnabled';

let port = null;
let reconnectTimer = null;
let heartbeatTimer = null;
let enabled = false;
let browserPromise = null;
const reassembler = createChunkReassembler();

export async function browserForBridge() {
  if (!browserPromise) browserPromise = attach();
  return browserPromise;
}

/** Pick the tab the MCP client should act on. */
async function resolvePage(explicitTabId, browserOverride) {
  const browser = browserOverride ?? (await browserForBridge());
  const pages = await browser.pages();
  if (explicitTabId !== undefined && explicitTabId !== null) {
    const found = pages.find((p) => p.tabId === Number(explicitTabId));
    if (!found) throw new Error(`No tab with id ${explicitTabId}`);
    return found;
  }
  // Same policy as the side panel: active web tab, then most recently used.
  const tabs = await chrome.tabs.query({});
  const isWeb = (t) => t.url && /^https?:/i.test(t.url) && t.id !== undefined;
  const active = tabs.find((t) => t.active && isWeb(t));
  const fallback = tabs.filter(isWeb).sort((a, b) => (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0))[0];
  const tab = active ?? fallback;
  if (!tab) throw new Error('No http(s) tab available. Open a web page first.');
  const page = pages.find((p) => p.tabId === tab.id);
  if (!page) throw new Error(`No Page wrapper for tab ${tab.id}`);
  return page;
}

/** Handle one bridge request. Exported for unit tests. */
export async function handleBridgeRequest(message, deps = {}) {
  const { attachFn = browserForBridge, tools = { listTools, callTool } } = deps;
  const method = message.method;
  const params = message.params ?? {};
  try {
    if (method === 'ping') return { ok: true, version: '0.1.0' };
    if (method === 'tools/list') {
      return { tools: tools.listTools(undefined) };
    }
    if (method === 'tools/call') {
      if (!params.name) throw new Error('tools/call requires params.name');
      const browser = await attachFn();
      const page = await resolvePage(params.tabId, browser);
      const result = await tools.callTool(params.name, params.arguments ?? {}, { page, browser });
      return result;
    }
    throw new Error(`Unknown bridge method: ${method}`);
  } catch (error) {
    return { __error: true, error: { code: error?.code ?? error?.name ?? 'ERROR', message: error?.message ?? String(error) } };
  }
}

function postToHost(message) {
  if (!port) return false;
  try {
    for (const frame of chunkForNative(message)) port.postMessage(frame);
    return true;
  } catch (error) {
    console.warn('[chrome-pw] postToHost failed', error?.message ?? error);
    return false;
  }
}

function onNativeMessage(message) {
  console.log('[chrome-pw] native message', message?.type, message?.id ?? '', message?.method ?? '');
  const full = reassembler.accept(message);
  if (!full) return;
  if (full.type === 'heartbeat_ack') return;
  if (full.type !== 'request') return;
  const { id } = full;
  handleBridgeRequest(full)
    .then((result) => {
      if (result?.__error) {
        postToHost({ type: 'response', id, error: result.error });
      } else {
        postToHost({ type: 'response', id, result });
      }
    })
    .catch((error) => {
      postToHost({ type: 'response', id, error: { code: error?.code ?? 'ERROR', message: error?.message ?? String(error) } });
    });
}

function connect() {
  if (!enabled || port) return;
  try {
    port = chrome.runtime.connectNative(NATIVE_HOST);
  } catch (error) {
    console.warn('[chrome-pw] connectNative failed', error);
    scheduleReconnect();
    return;
  }
  port.onMessage.addListener(onNativeMessage);
  port.onDisconnect.addListener(() => {
    const detail = chrome.runtime.lastError?.message;
    if (detail) console.warn('[chrome-pw] native bridge disconnected:', detail);
    port = null;
    reassembler.clear();
    stopHeartbeat();
    scheduleReconnect();
  });
  startHeartbeat();
}

function scheduleReconnect() {
  if (!enabled || reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connect();
  }, 3000);
}

function startHeartbeat() {
  if (heartbeatTimer) return;
  // Keeps the MV3 service worker from being idled out while the bridge is in use.
  heartbeatTimer = setInterval(() => postToHost({ type: 'heartbeat' }), 20000);
}

function stopHeartbeat() {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
}

/** Start/stop the bridge based on a stored flag. Called from the service worker. */
export async function syncBridgeFromStorage() {
  const stored = await chrome.storage.local.get(STORAGE_KEY).catch(() => ({}));
  enabled = Boolean(stored[STORAGE_KEY]);
  if (enabled) connect();
  else disconnectBridge();
  return enabled;
}

export function disconnectBridge() {
  enabled = false;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  stopHeartbeat();
  if (port) {
    try {
      port.disconnect();
    } catch {
      /* ignore */
    }
    port = null;
  }
  reassembler.clear();
}

export function isBridgeConnected() {
  return Boolean(port);
}
