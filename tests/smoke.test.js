import test from 'node:test';
import assert from 'node:assert/strict';

import { capabilities, VERSION } from '../src/capabilities.js';

test('package has a version', () => {
  assert.match(VERSION, /^\d+\.\d+\.\d+$/);
});

test('capability registry is non-empty and well-formed', () => {
  assert.ok(capabilities.length > 0);
  for (const entry of capabilities) {
    assert.equal(typeof entry.id, 'string');
    assert.ok(['supported', 'degraded', 'planned', 'unsupported'].includes(entry.status), entry.id);
    assert.equal(typeof entry.note, 'string');
  }
});
