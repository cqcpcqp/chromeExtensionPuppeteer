import { JSDOM } from 'jsdom';

/**
 * Create a jsdom window and install its globals so pageEntry (which uses
 * `document`, `window`, `HTMLInputElement`, ...) can run directly in Node.
 *
 * Returns { dom, window, cleanup }. Call cleanup() in t.after().
 */
export function setupDom(html = '<!doctype html><html><body></body></html>', url = 'https://example.test/') {
  // Reset the page runtime state so each jsdom window behaves like a fresh realm.
  delete globalThis[Symbol.for('chrome-pw.state')];

  const dom = new JSDOM(html, { url, pretendToBeVisual: true, runScripts: 'dangerously' });

  // jsdom does not implement layout; give elements a non-zero box so
  // visibility checks work predictably in tests.
  dom.window.Element.prototype.getBoundingClientRect = function getBoundingClientRect() {
    return { x: 10, y: 10, width: 100, height: 20, top: 10, left: 10, right: 110, bottom: 30, toJSON() { return this; } };
  };
  dom.window.HTMLElement.prototype.scrollIntoView = function scrollIntoView() {};

  const keys = [
    'window', 'document', 'navigator', 'location', 'getComputedStyle',
    'HTMLInputElement', 'HTMLTextAreaElement', 'HTMLSelectElement', 'HTMLOptionElement',
    'Element', 'HTMLElement', 'Node', 'Event', 'MouseEvent', 'KeyboardEvent', 'InputEvent',
    'CustomEvent', 'PointerEvent', 'CSS', 'MutationObserver', 'console', 'history',
  ];
  const saved = {};
  for (const key of keys) {
    saved[key] = Object.getOwnPropertyDescriptor(globalThis, key);
    if (key in dom.window) {
      try {
        Object.defineProperty(globalThis, key, { value: dom.window[key], configurable: true, writable: true });
      } catch {
        /* some globals are non-configurable; skip */
      }
    }
  }

  const cleanup = () => {
    for (const key of keys) {
      const desc = saved[key];
      if (desc) Object.defineProperty(globalThis, key, desc);
      else delete globalThis[key];
    }
    dom.window.close();
  };

  return { dom, window: dom.window, cleanup };
}
