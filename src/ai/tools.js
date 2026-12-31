/**
 * AI tool layer for chrome-pw.
 *
 * The library core (Page/Locator) is Playwright-shaped for developers. LLM
 * agents work better with a different shape: a compact semantic snapshot of
 * the page plus short stable refs, and a small set of high-level tools.
 *
 * `listTools()` returns MCP-shaped descriptors: { name, description, inputSchema }.
 * `callTool(name, args)` dispatches one tool against a Page and returns
 * { content: [{ type: 'text', text }], isError? } — the same shape an MCP
 * server would return, so wrapping this in a stdio bridge later is mechanical.
 *
 * No chrome.debugger / CDP is used here either.
 */

import { TimeoutError, UnsupportedError } from '../errors.js';

/**
 * Build the tool list. `page` is optional; when omitted, tools that need a
 * page still appear (the server owns the page and passes it to callTool).
 */
export function listTools(page) {
  return [
    {
      name: 'snapshot',
      description:
        'Return a compact accessibility-style snapshot of the current page. ' +
        'Every interactive element has a ref like e5; pass that ref to click/fill tools. ' +
        'Call this before acting and after navigation or DOM changes.',
      inputSchema: {
        type: 'object',
        properties: {
          maxElements: { type: 'integer', minimum: 1, maximum: 1000, description: 'Maximum elements to include (default 300).' },
        },
        additionalProperties: false,
      },
    },
    {
      name: 'navigate',
      description: 'Navigate the current tab to a URL and wait for the page to load.',
      inputSchema: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'Absolute URL to open.' },
          waitUntil: { type: 'string', enum: ['load', 'domcontentloaded', 'networkidle', 'commit'], default: 'load' },
          timeout: { type: 'integer', minimum: 1, description: 'Milliseconds before giving up.' },
        },
        required: ['url'],
        additionalProperties: false,
      },
    },
    {
      name: 'click',
      description:
        'Click an element by ref or selector. Uses a synthetic click (isTrusted=false); ' +
        'if the page rejects synthetic events, report it rather than retrying blindly.',
      inputSchema: {
        type: 'object',
        properties: {
          ref: { type: 'string', description: 'Element ref from the latest snapshot, e.g. e5.' },
          selector: { type: 'string', description: 'CSS/text/role selector (use ref when possible).' },
          timeout: { type: 'integer', minimum: 1 },
        },
        additionalProperties: false,
      },
    },
    {
      name: 'fill',
      description: 'Focus a text field and set its value (native setter + input/change events).',
      inputSchema: {
        type: 'object',
        properties: {
          ref: { type: 'string' },
          selector: { type: 'string' },
          text: { type: 'string' },
          timeout: { type: 'integer', minimum: 1 },
        },
        required: ['text'],
        additionalProperties: false,
      },
    },
    {
      name: 'type',
      description: 'Type text into an element character by character (synthetic keyboard events).',
      inputSchema: {
        type: 'object',
        properties: {
          ref: { type: 'string' },
          selector: { type: 'string' },
          text: { type: 'string' },
          timeout: { type: 'integer', minimum: 1 },
        },
        required: ['text'],
        additionalProperties: false,
      },
    },
    {
      name: 'press',
      description: 'Press a single key on an element (e.g. Enter, Tab, Escape).',
      inputSchema: {
        type: 'object',
        properties: {
          ref: { type: 'string' },
          selector: { type: 'string' },
          key: { type: 'string' },
          timeout: { type: 'integer', minimum: 1 },
        },
        required: ['key'],
        additionalProperties: false,
      },
    },
    {
      name: 'select',
      description: 'Select option(s) in a <select> element.',
      inputSchema: {
        type: 'object',
        properties: {
          ref: { type: 'string' },
          selector: { type: 'string' },
          values: { type: 'array', items: { type: 'string' } },
          timeout: { type: 'integer', minimum: 1 },
        },
        required: ['values'],
        additionalProperties: false,
      },
    },
    {
      name: 'wait',
      description: 'Wait until a selector/ref exists and is visible, then return its ref.',
      inputSchema: {
        type: 'object',
        properties: {
          selector: { type: 'string', description: 'Selector to wait for.' },
          ref: { type: 'string', description: 'Ref to wait for (must still be in the latest snapshot).' },
          timeout: { type: 'integer', minimum: 1 },
        },
        additionalProperties: false,
      },
    },
    {
      name: 'wait_for_text',
      description: 'Wait until the page (or a selector) contains the given text.',
      inputSchema: {
        type: 'object',
        properties: {
          text: { type: 'string' },
          selector: { type: 'string' },
          timeout: { type: 'integer', minimum: 1 },
        },
        required: ['text'],
        additionalProperties: false,
      },
    },
    {
      name: 'read_text',
      description: 'Read visible text from an element by ref/selector, or the whole page body when neither is given.',
      inputSchema: {
        type: 'object',
        properties: {
          ref: { type: 'string' },
          selector: { type: 'string' },
        },
        additionalProperties: false,
      },
    },
    {
      name: 'evaluate',
      description:
        'Evaluate a JavaScript function in the page MAIN world. Pass a function expression such as ' +
        '`() => document.title`. String expressions with eval are not supported in MV3.',
      inputSchema: {
        type: 'object',
        properties: {
          expression: { type: 'string', description: 'Function expression to execute.' },
        },
        required: ['expression'],
        additionalProperties: false,
      },
    },
    {
      name: 'screenshot',
      description: 'Capture the visible area of the tab as a PNG data URL (not a full-page screenshot).',
      inputSchema: {
        type: 'object',
        properties: {
          format: { type: 'string', enum: ['png', 'jpeg'] },
        },
        additionalProperties: false,
      },
    },
    {
      name: 'tabs',
      description: 'List open tabs, or switch to a tab by id.',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'switch'] },
          id: { type: 'integer', description: 'Tab id when action is switch.' },
        },
        additionalProperties: false,
      },
    },
    {
      name: 'history',
      description: 'Go back, go forward, or reload the current page.',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['back', 'forward', 'reload'] },
          timeout: { type: 'integer', minimum: 1 },
        },
        required: ['action'],
        additionalProperties: false,
      },
    },
    {
      name: 'get_url',
      description: 'Return the current page URL and title.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
  ];
}

/** Convert any thrown error into an MCP-style error result. */
function errorResult(error) {
  const code = error?.code ?? error?.name ?? 'ERROR';
  return {
    content: [{ type: 'text', text: `ERROR[${code}]: ${error?.message ?? String(error)}` }],
    isError: true,
  };
}

function textResult(text, extra = {}) {
  return { content: [{ type: 'text', text }], ...extra };
}

/** Resolve a target ref/selector for element tools. */
function targetOf(args) {
  if (args.ref) return `ref=${args.ref}`;
  if (args.selector) return args.selector;
  throw new Error('Either ref or selector is required');
}

/** Turn an evaluate() expression string into a callable function. */
function toFunction(expression) {
  if (typeof expression !== 'string' || !expression.trim()) {
    throw new Error('expression must be a non-empty function expression');
  }
  const trimmed = expression.trim();
  if (/^(async\s*)?(\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/.test(trimmed) || /^(async\s+)?function\b/.test(trimmed)) {
    // Function expression: compile it inside the extension, then the function
    // itself is serialized to the page (no eval in the page needed).
    // eslint-disable-next-line no-new-func
    return Function(`"use strict"; return (${trimmed});`)();
  }
  throw new Error('expression must be a function expression, e.g. "() => document.title"');
}

/**
 * Dispatch a tool call against a Page (and its Browser).
 *
 * @param {string} name
 * @param {object} args
 * @param {{ page: any, browser?: any, timeout?: number }} context
 * @returns {Promise<{content: Array<{type: 'text', text: string}>, isError?: boolean, structuredContent?: any}>}
 */
export async function callTool(name, args = {}, context = {}) {
  const { page, browser } = context;
  try {
    switch (name) {
      case 'snapshot': {
        requirePage(page);
        const snap = await page._executor.snapshot(page.tabId, {
          maxElements: clampInt(args.maxElements, 1, 1000, 300),
        });
        return textResult(snap.tree, { structuredContent: { url: snap.url, title: snap.title, tree: snap.tree, refs: snap.refs } });
      }

      case 'navigate': {
        requirePage(page);
        await page.goto(args.url, {
          waitUntil: args.waitUntil ?? 'load',
          timeout: args.timeout ?? context.timeout ?? 30000,
        });
        return textResult(`Navigated to ${await page.url()} (title: ${await page.title()})`);
      }

      case 'click': {
        requirePage(page);
        const res = await page.locator(targetOf(args)).click({ timeout: args.timeout ?? context.timeout });
        return textResult(
          `Clicked ${targetOf(args)}. NOTE: synthetic event (isTrusted=false).` +
            (res.trusted === false ? '' : ''),
        );
      }

      case 'fill': {
        requirePage(page);
        await page.locator(targetOf(args)).fill(args.text, { timeout: args.timeout ?? context.timeout });
        return textResult(`Filled ${targetOf(args)} with ${JSON.stringify(args.text)}`);
      }

      case 'type': {
        requirePage(page);
        await page.locator(targetOf(args)).type(args.text, { timeout: args.timeout ?? context.timeout });
        return textResult(`Typed ${JSON.stringify(args.text)} into ${targetOf(args)}`);
      }

      case 'press': {
        requirePage(page);
        await page.locator(targetOf(args)).press(args.key, { timeout: args.timeout ?? context.timeout });
        return textResult(`Pressed ${args.key} on ${targetOf(args)}`);
      }

      case 'select': {
        requirePage(page);
        await page.locator(targetOf(args)).selectOption(args.values, { timeout: args.timeout ?? context.timeout });
        return textResult(`Selected ${JSON.stringify(args.values)} on ${targetOf(args)}`);
      }

      case 'wait': {
        requirePage(page);
        const selector = targetOf(args);
        const handle = await page.waitForSelector(selector, { timeout: args.timeout ?? context.timeout });
        return textResult(`Element is ready: ${selector}` + (handle?.ref ? ` (ref=${handle.ref})` : ''));
      }

      case 'wait_for_text': {
        requirePage(page);
        const timeout = args.timeout ?? context.timeout ?? 30000;
        const selector = args.selector ?? 'body';
        const deadline = Date.now() + timeout;
        const needle = String(args.text ?? '');
        for (;;) {
          const text = await page.locator(selector).innerText({ timeout });
          if (text.includes(needle)) return textResult(`Found text: ${JSON.stringify(needle)}`);
          if (Date.now() >= deadline) {
            throw new TimeoutError(`wait_for_text timed out after ${timeout}ms`);
          }
          await new Promise((r) => setTimeout(r, 100));
        }
      }

      case 'read_text': {
        requirePage(page);
        const selector = args.ref ? `ref=${args.ref}` : args.selector ?? 'body';
        const text = await page.locator(selector).innerText();
        return textResult(text);
      }

      case 'evaluate': {
        requirePage(page);
        const fn = toFunction(args.expression);
        const value = await page.evaluate(fn);
        return textResult(stringify(value));
      }

      case 'screenshot': {
        requirePage(page);
        const shot = await page.screenshot({ format: args.format });
        return {
          content: [
            { type: 'text', text: `Screenshot (visible area only, ${shot.format})` },
            { type: 'image', data: shot.dataUrl.replace(/^data:[^,]+,/, ''), mimeType: shot.format === 'jpeg' ? 'image/jpeg' : 'image/png' },
          ],
          structuredContent: { format: shot.format, fullPage: false, visibleOnly: true },
        };
      }

      case 'tabs': {
        if (!browser) throw new Error('tabs tool requires the browser context');
        if (args.action === 'switch') {
          if (!Number.isInteger(args.id)) throw new Error('tabs switch requires an integer id');
          const tabs = await browser.pages();
          const target = tabs.find((p) => p.tabId === args.id);
          if (!target) throw new Error(`No tab with id ${args.id}`);
          await target.bringToFront();
          return textResult(`Switched to tab ${args.id}: ${await target.url()}`);
        }
        const tabs = await browser.pages();
        const lines = [];
        for (const p of tabs) {
          lines.push(`- id=${p.tabId} url=${await p.url()}${p.isClosed() ? ' (closed)' : ''}`);
        }
        return textResult(lines.join('\n'));
      }

      case 'history': {
        requirePage(page);
        if (args.action === 'back') await page.goBack({ timeout: args.timeout ?? context.timeout });
        else if (args.action === 'forward') await page.goForward({ timeout: args.timeout ?? context.timeout });
        else if (args.action === 'reload') await page.reload({ timeout: args.timeout ?? context.timeout });
        else throw new Error(`Unknown history action: ${args.action}`);
        return textResult(`Performed history.${args.action}; now at ${await page.url()}`);
      }

      case 'get_url': {
        requirePage(page);
        return textResult(`${await page.url()}\n${await page.title()}`);
      }

      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  } catch (error) {
    return errorResult(error);
  }
}

/** Convenience: attach an AI tool dispatcher to a browser/page pair. */
export function createToolContext({ page, browser, timeout } = {}) {
  return {
    page,
    browser,
    timeout,
    listTools: () => listTools(page),
    callTool: (name, args) => callTool(name, args, { page, browser, timeout }),
  };
}

function requirePage(page) {
  if (!page) throw new Error('This tool requires a page');
}

function clampInt(value, min, max, fallback) {
  const n = Number.isInteger(value) ? value : fallback;
  return Math.min(max, Math.max(min, n));
}

function stringify(value) {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

export { UnsupportedError };
