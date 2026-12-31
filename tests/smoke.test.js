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

test('AI tools module exports listTools and callTool', async () => {
  const { listTools, callTool } = await import('../src/ai/tools.js');
  const tools = listTools();
  assert.ok(tools.length >= 10);
  const names = tools.map((t) => t.name);
  for (const expected of ['snapshot', 'navigate', 'click', 'fill', 'evaluate', 'screenshot', 'tabs']) {
    assert.ok(names.includes(expected), expected);
  }
  assert.equal(typeof callTool, 'function');
  // every tool has an MCP-shaped schema
  for (const tool of tools) {
    assert.equal(typeof tool.description, 'string');
    assert.equal(tool.inputSchema.type, 'object');
    assert.ok(tool.inputSchema.properties);
  }
  const unknown = await callTool('nope', {}, {});
  assert.equal(unknown.isError, true);
  assert.match(unknown.content[0].text, /Unknown tool: nope/);
});
