/**
 * Wire formats for the MCP bridge.
 *
 * This module is imported by BOTH Node processes (native host, MCP server) and
 * the Chrome extension (service worker / extension pages), so it must not use
 * Node-only globals such as Buffer in the browser-reachable functions.
 *
 * - Chrome native messaging: 4-byte native-endian length prefix + UTF-8 JSON.
 *   The host -> Chrome message limit is 1 MB, so large messages (snapshots,
 *   screenshots) are split into `{__chunk, cid, seq, total, data}` frames.
 * - MCP stdio transport: newline-delimited JSON (no embedded newlines).
 * - MCP server <-> native host: newline-delimited JSON over a Unix socket.
 */

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8');

function toUint8Array(chunk) {
  if (chunk instanceof Uint8Array) return chunk;
  if (typeof chunk === 'string') return textEncoder.encode(chunk);
  if (typeof Buffer !== 'undefined' && Buffer.isBuffer(chunk)) return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  if (chunk instanceof ArrayBuffer) return new Uint8Array(chunk);
  throw new TypeError('Unsupported chunk type');
}

function concatBytes(a, b) {
  if (a.length === 0) return b;
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

function utf8Length(str) {
  // Avoid Buffer in the browser; TextEncoder is available in Node >= 11 and all
  // modern browsers/workers.
  return textEncoder.encode(str).length;
}

/**
 * Encode a message in Chrome native messaging format.
 * Works in Node and in browser contexts.
 */
export function encodeNativeMessage(obj) {
  const body = textEncoder.encode(JSON.stringify(obj));
  if (body.length > 0xffffffff) throw new RangeError('native message too large');
  const out = new Uint8Array(4 + body.length);
  new DataView(out.buffer).setUint32(0, body.length, true); // little-endian (native on all supported platforms)
  out.set(body, 4);
  return out;
}

/** Incremental decoder for Chrome native messaging frames. Works in Node and browsers. */
export function createNativeDecoder() {
  let buffer = new Uint8Array(0);
  return {
    push(chunk) {
      buffer = concatBytes(buffer, toUint8Array(chunk));
      const out = [];
      while (buffer.length >= 4) {
        const len = new DataView(buffer.buffer, buffer.byteOffset, 4).getUint32(0, true);
        if (len > 64 * 1024 * 1024) throw new Error(`native message too large: ${len}`);
        if (buffer.length < 4 + len) break;
        const json = textDecoder.decode(buffer.subarray(4, 4 + len));
        buffer = buffer.subarray(4 + len);
        out.push(JSON.parse(json));
      }
      return out;
    },
    get pending() {
      return buffer.length;
    },
  };
}

/** Newline-delimited JSON codec (MCP stdio and Unix socket). */
export function encodeLine(obj) {
  return JSON.stringify(obj) + '\n';
}

export function createLineDecoder() {
  let buffer = '';
  return {
    push(chunk) {
      buffer += typeof chunk === 'string' ? chunk : textDecoder.decode(toUint8Array(chunk));
      const out = [];
      let index;
      while ((index = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (line) out.push(JSON.parse(line));
      }
      return out;
    },
  };
}

/** Split a serialized message into native-messaging chunk frames if needed. */
export function chunkForNative(obj, maxBytes = 600 * 1024) {
  const json = JSON.stringify(obj);
  if (utf8Length(json) <= maxBytes) return [obj];
  const cid = `c${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const chunkSize = 400 * 1024; // characters; well under the 1 MB native limit for ASCII-heavy JSON
  const total = Math.ceil(json.length / chunkSize);
  const frames = [];
  for (let i = 0; i < total; i++) {
    frames.push({
      __chunk: true,
      cid,
      seq: i,
      total,
      data: json.slice(i * chunkSize, (i + 1) * chunkSize),
    });
  }
  return frames;
}

/** Reassemble chunked native messages. Returns the completed message or null. */
export function createChunkReassembler() {
  const pending = new Map();
  return {
    accept(message) {
      if (!message || message.__chunk !== true) return message;
      let entry = pending.get(message.cid);
      if (!entry) {
        entry = { total: message.total, parts: new Array(message.total), received: 0 };
        pending.set(message.cid, entry);
      }
      if (entry.parts[message.seq] === undefined) {
        entry.parts[message.seq] = message.data;
        entry.received++;
      }
      if (entry.received === entry.total) {
        pending.delete(message.cid);
        return JSON.parse(entry.parts.join(''));
      }
      return null;
    },
    clear() {
      pending.clear();
    },
  };
}

/** Encode a frame for `port.postMessage` in the extension (array is serializable via structured clone). */
export function encodeNativeForPostMessage(obj) {
  return Array.from(encodeNativeMessage(obj));
}
