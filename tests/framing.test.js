import test from 'node:test';
import assert from 'node:assert/strict';

import {
  encodeNativeMessage,
  createNativeDecoder,
  encodeLine,
  createLineDecoder,
  chunkForNative,
  createChunkReassembler,
} from '../mcp/framing.js';

test('native message round-trips through 4-byte length framing', () => {
  const decoder = createNativeDecoder();
  const a = decodeAll(decoder, encodeNativeMessage({ type: 'request', id: 1, method: 'tools/list' }));
  assert.deepEqual(a, [{ type: 'request', id: 1, method: 'tools/list' }]);
});

test('native decoder handles partial chunks and multiple messages', () => {
  const decoder = createNativeDecoder();
  const buf = Buffer.concat([
    encodeNativeMessage({ n: 1 }),
    encodeNativeMessage({ n: 2, text: 'hello 世界' }),
  ]);
  // Feed one byte at a time to prove buffering works.
  let out = [];
  for (let i = 0; i < buf.length; i++) out = out.concat(decoder.push(buf.subarray(i, i + 1)));
  assert.deepEqual(out, [{ n: 1 }, { n: 2, text: 'hello 世界' }]);
  assert.equal(decoder.pending, 0);
});

test('native decoder rejects oversized frames', () => {
  const decoder = createNativeDecoder();
  const header = Buffer.alloc(4);
  header.writeUInt32LE(100 * 1024 * 1024, 0);
  assert.throws(() => decoder.push(header), /too large/);
});

test('line codec handles fragmented and multiple lines', () => {
  const decoder = createLineDecoder();
  assert.deepEqual(decoder.push(Buffer.from('{"a":1}\n{"b":')), [{ a: 1 }]);
  assert.deepEqual(decoder.push(Buffer.from('2}\n')), [{ b: 2 }]);
});

test('large messages are chunked and reassembled', () => {
  const big = { type: 'response', id: 1, result: { text: 'x'.repeat(1_500_000) } };
  const frames = chunkForNative(big, 100_000);
  assert.ok(frames.length > 1);
  assert.ok(frames.every((f) => f.__chunk === true));
  // Every frame must stay under the 1MB native-messaging limit.
  for (const frame of frames) {
    assert.ok(Buffer.byteLength(JSON.stringify(frame), 'utf8') < 1024 * 1024);
    assert.ok(encodeNativeMessage(frame).length < 1024 * 1024);
  }
  const reassembler = createChunkReassembler();
  let result = null;
  for (const frame of frames) result = reassembler.accept(frame) ?? result;
  assert.equal(result.result.text.length, 1_500_000);
});

test('small messages pass through unchanged', () => {
  const obj = { a: 1 };
  assert.deepEqual(chunkForNative(obj, 1000), [obj]);
  const reassembler = createChunkReassembler();
  assert.equal(reassembler.accept(obj), obj);
});

test('chunk frames arriving out of order still reassemble', () => {
  const big = { data: 'y'.repeat(900_000) };
  const frames = chunkForNative(big, 100_000).slice();
  frames.reverse();
  const reassembler = createChunkReassembler();
  let result = null;
  for (const frame of frames) result = reassembler.accept(frame) ?? result;
  assert.equal(result.data.length, 900_000);
});

function decodeAll(decoder, buf) {
  return decoder.push(buf);
}
