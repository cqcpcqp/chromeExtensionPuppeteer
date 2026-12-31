import test from 'node:test';
import assert from 'node:assert/strict';

import { EventEmitter } from '../src/events.js';
import {
  UnsupportedError,
  TimeoutError,
  StaleRefError,
  TargetClosedError,
  ActionabilityError,
  toError,
} from '../src/errors.js';

test('on + once on the same event: once still fires, exactly once', () => {
  const emitter = new EventEmitter();
  const hits = [];
  emitter.on('x', (v) => hits.push(`on:${v}`));
  emitter.once('x', (v) => hits.push(`once:${v}`));

  emitter.emit('x', 1);
  emitter.emit('x', 2);

  assert.deepEqual(hits, ['on:1', 'once:1', 'on:2']);
});

test('once fires exactly once across repeated emits', () => {
  const emitter = new EventEmitter();
  let n = 0;
  emitter.once('y', () => n++);
  assert.equal(emitter.emit('y'), true);
  assert.equal(emitter.emit('y'), false);
  assert.equal(n, 1);
  assert.equal(emitter.listenerCount('y'), 0);
});

test('emit passes every argument through', () => {
  const emitter = new EventEmitter();
  let received;
  emitter.on('z', (...args) => {
    received = args;
  });
  emitter.emit('z', 'a', 2, { b: true });
  assert.deepEqual(received, ['a', 2, { b: true }]);
});

test('off removes only the matching listener', () => {
  const emitter = new EventEmitter();
  const a = () => {};
  const b = () => {};
  emitter.on('e', a).on('e', b);
  emitter.off('e', a);
  assert.equal(emitter.listenerCount('e'), 1);
  emitter.off('e');
  assert.equal(emitter.listenerCount('e'), 0);
});

test('emit returns false when there are no listeners', () => {
  const emitter = new EventEmitter();
  assert.equal(emitter.emit('nobody'), false);
});

test('a throwing listener does not prevent other listeners from running', () => {
  const errors = [];
  const emitter = new EventEmitter({ onError: (error) => errors.push(error) });
  const seen = [];
  emitter.on('e', () => {
    throw new Error('boom');
  });
  emitter.on('e', () => seen.push('second'));

  emitter.emit('e');

  assert.deepEqual(seen, ['second']);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].message, 'boom');
});

test('a once listener that re-emits the same event does not loop', () => {
  const emitter = new EventEmitter();
  let count = 0;
  emitter.once('loop', () => {
    count++;
    emitter.emit('loop');
  });
  emitter.emit('loop');
  assert.equal(count, 1);
});

test('waitFor resolves with the event arguments', async () => {
  const emitter = new EventEmitter();
  const pending = emitter.waitFor('ready', { timeout: 1000 });
  emitter.emit('ready', 'arg1', 'arg2');
  assert.deepEqual(await pending, ['arg1', 'arg2']);
});

test('waitFor honours predicate and timeout', async () => {
  const emitter = new EventEmitter();
  const pending = emitter.waitFor('n', { timeout: 20, predicate: (n) => n > 10 });
  emitter.emit('n', 1);
  emitter.emit('n', 2);
  await assert.rejects(pending, (error) => error.code === 'TIMEOUT');
});

test('waitFor can be aborted', async () => {
  const emitter = new EventEmitter();
  const controller = new AbortController();
  const pending = emitter.waitFor('never', { signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, (error) => error.name === 'AbortError');
});

test('emitAsync awaits async listeners', async () => {
  const emitter = new EventEmitter();
  const order = [];
  emitter.on('a', async () => {
    await new Promise((r) => setTimeout(r, 5));
    order.push('slow');
  });
  emitter.on('a', () => order.push('fast'));
  await emitter.emitAsync('a');
  assert.deepEqual(order, ['slow', 'fast']);
});

test('error helpers expose stable codes', () => {
  assert.equal(new UnsupportedError('page.pdf', 'no API').code, 'UNSUPPORTED');
  assert.equal(new TimeoutError('slow').code, 'TIMEOUT');
  assert.equal(new StaleRefError('e5').code, 'STALE_REF');
  assert.equal(new TargetClosedError().code, 'TARGET_CLOSED');
  assert.equal(new ActionabilityError('hidden').code, 'NOT_ACTIONABLE');
});

test('toError normalises page-side error objects', () => {
  const error = toError({ name: 'TypeError', message: 'bad thing' });
  assert.ok(error instanceof Error);
  assert.equal(error.message, 'bad thing');
  assert.equal(toError('plain').message, 'plain');
});
