#!/usr/bin/env node
/**
 * chrome-pw native messaging host.
 *
 * Launched by Chrome when the extension calls chrome.runtime.connectNative().
 * It bridges Chrome's native-messaging stdio to the MCP server's Unix socket:
 *
 *   MCP client <--stdio--> mcp/server.js <--unix socket--> THIS HOST <--native messaging--> extension SW
 *
 * argv[2] is the calling extension origin (chrome-extension://<id>/).
 * Logs go to stderr only; stdout is reserved for native-messaging frames.
 */
import net from 'node:net';
import os from 'node:os';
import { createNativeDecoder, encodeNativeMessage, encodeLine, createLineDecoder, chunkForNative } from './framing.js';

const HOST_NAME = 'com.chromepw.bridge';
const SOCKET_PATH = process.env.CHROME_PW_SOCKET || `/tmp/chromepw-${typeof os.userInfo === 'function' ? os.userInfo().username : 'user'}.sock`;
const origin = process.argv[2] ?? '(unknown)';

import { appendFileSync } from 'node:fs';
const DEBUG_LOG = process.env.CHROME_PW_DEBUG ? '/tmp/chromepw-host.log' : null;
function log(...args) {
  process.stderr.write(`[chrome-pw-host] ${args.join(' ')}\n`);
  if (DEBUG_LOG) {
    try {
      appendFileSync(DEBUG_LOG, `[chrome-pw-host] ${args.join(' ')}\n`);
    } catch {
      /* ignore */
    }
  }
}

let socket = null;
let shuttingDown = false;
let reconnectTimer = null;
let socketDecoder = createLineDecoder();

function connect() {
  if (shuttingDown) return;
  const s = net.createConnection(SOCKET_PATH);
  s.setEncoding('utf8');

  s.on('connect', () => {
    log(`connected to MCP server at ${SOCKET_PATH} (origin ${origin})`);
    socket = s;
    // Announce ourselves; the MCP server can use this for diagnostics.
    s.write(encodeLine({ type: 'hello', origin, pid: process.pid }));
  });

  s.on('data', (chunk) => {
    let messages;
    try {
      messages = socketDecoder.push(Buffer.from(chunk, 'utf8'));
    } catch (error) {
      log('bad message from MCP server:', error.message);
      return;
    }
    for (const message of messages) writeToChrome(message);
  });

  s.on('error', (error) => {
    // MCP server may not be running yet; retry for a while so the user can
    // start it after Chrome. Errors are normal before the server listens.
    if (!shuttingDown) {
      log(`socket error: ${error.code ?? error.message}; retrying`);
    }
  });

  s.on('close', () => {
    if (socket === s) socket = null;
    socketDecoder = createLineDecoder();
    if (shuttingDown) return;
    if (!reconnectTimer) {
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        connect();
      }, 2000);
      if (typeof reconnectTimer.unref === 'function') reconnectTimer.unref();
    }
  });
}

function writeToChrome(message) {
  log('-> chrome', message?.type ?? '', message?.id ?? '', message?.method ?? '');
  try {
    for (const frame of chunkForNative(message)) {
      process.stdout.write(encodeNativeMessage(frame));
    }
  } catch (error) {
    log('failed to write native message:', error.message);
  }
}

// --- Chrome stdin -> MCP server ---
const nativeDecoder = createNativeDecoder();
process.stdin.on('data', (chunk) => {
  let messages;
  try {
    messages = nativeDecoder.push(chunk);
  } catch (error) {
    log('bad native message:', error.message);
    return;
  }
  for (const message of messages) {
    log('chrome -> socket', message?.type, message?.id ?? '', message?.method ?? '');
    if (message?.type === 'heartbeat') {
      writeToChrome({ type: 'heartbeat_ack' });
      continue;
    }
    if (message?.type === 'ping') {
      writeToChrome({ type: 'pong' });
      continue;
    }
    if (socket) {
      socket.write(encodeLine(message));
    } else {
      // Best-effort: tell the extension the bridge is down so it can retry.
      writeToChrome({ type: 'response', id: message.id, error: { message: 'MCP server is not connected yet', code: 'BRIDGE_DOWN' } });
    }
  }
});

process.stdin.on('end', () => shutdown('stdin ended'));
process.stdin.on('error', () => shutdown('stdin error'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

function shutdown(reason) {
  if (shuttingDown) return;
  shuttingDown = true;
  log(`shutting down (${reason})`);
  if (reconnectTimer) clearTimeout(reconnectTimer);
  try {
    socket?.end();
  } catch {
    /* ignore */
  }
  process.exit(0);
}

connect();
log(`host started (${HOST_NAME})`);
