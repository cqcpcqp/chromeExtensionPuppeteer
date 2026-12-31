/**
 * Locator: Playwright-style selector with auto-waiting and actions.
 *
 * All DOM work happens in the page runtime; this class only orchestrates
 * waiting/retrying and exposes a comfortable API.
 *
 * Supported selectors: CSS, `text=...`, `role=button[name="..."]`, `ref=eN`,
 * plus `:has-text("...")` and `:visible` suffixes (see injected/runtime.js).
 *
 * Actions are synthetic (isTrusted === false), which is the fundamental
 * limitation of the no-CDP approach. Every action result says so explicitly.
 */

import { ActionabilityError, StaleRefError, TimeoutError } from './errors.js';

const DEFAULT_TIMEOUT = 30000;

export class Locator {
  /**
   * @param {import('./page.js').Page} page
   * @param {string} selector
   * @param {{ index?: number, hasText?: string }} [options]
   */
  constructor(page, selector, options = {}) {
    if (typeof selector !== 'string' || !selector.trim()) {
      throw new TypeError('locator(selector) expects a non-empty string');
    }
    this.page = page;
    this.selector = selector;
    this._index = options.index ?? 0;
    this._timeout = options.timeout ?? DEFAULT_TIMEOUT;
    this._frameId = options.frameId ?? 0;
  }

  /** Executor options carrying the frame this locator belongs to. */
  _opts(extra = {}) {
    return this._frameId && this._frameId !== 0 ? { frameId: this._frameId, ...extra } : extra;
  }

  _derive(selector, index) {
    const next = new Locator(this.page, selector, { index, timeout: this._timeout, frameId: this._frameId });
    return next;
  }

  /** A locator for the Nth match. */
  nth(index) {
    return this._derive(this.selector, index);
  }

  first() {
    return this.nth(0);
  }

  last() {
    // index -1 is resolved by the runtime as the last match
    return this._derive(this.selector, -1);
  }

  /** Narrow to matches containing the given text. */
  filter(options = {}) {
    if (options.hasText !== undefined) {
      return this._derive(`${this.selector}:has-text(${JSON.stringify(String(options.hasText))})`, this._index);
    }
    return this;
  }

  /** Chain another selector under the current match (compound CSS or nested). */
  locator(selector, options = {}) {
    const nested = `${this.selector} ${selector}`;
    return new Locator(this.page, nested, { index: options.index ?? 0, timeout: this._timeout, frameId: this._frameId });
  }

  // -------------------------------------------------------------------------
  // Waiting
  // -------------------------------------------------------------------------

  /**
   * Wait until the element is present and — unless state is 'attached' —
   * visible and enabled. Resolves with the element's descriptor.
   * @param {{ state?: 'attached'|'visible'|'hidden'|'detached', timeout?: number }} [options]
   */
  async waitFor(options = {}) {
    const state = options.state ?? 'visible';
    const timeout = options.timeout ?? this._timeout;
    const deadline = Date.now() + timeout;
    let lastReason = 'not-found';

    for (;;) {
      const probe = await this._probe();
      const ok = checkState(probe, state);
      if (ok) {
        if (state === 'detached' || state === 'hidden') return null;
        return probe;
      }
      lastReason = reasonFor(probe, state);
      if (Date.now() >= deadline) {
        throw new TimeoutError(
          `locator(${JSON.stringify(this.selector)}).waitFor(${state}) timed out after ${timeout}ms: ${lastReason}`,
        );
      }
      await sleep(50);
    }
  }

  async _probe() {
    return this.page._executor.probe(this.page.tabId, {
      selector: this.selector,
      index: this._index,
    }, this._opts());
  }

  /**
   * Probe with the actionability checks needed for an action.
   * Retries until the element is present, visible, enabled and stable (same
   * box across two consecutive probes), or the timeout expires.
   * @param {{ timeout?: number, needEnabled?: boolean, needVisible?: boolean }} [options]
   */
  async _awaitActionable(options = {}) {
    const timeout = options.timeout ?? this._timeout;
    const deadline = Date.now() + timeout;
    let last = null;
    let lastReason = 'not-found';
    let previousBox = null;

    for (;;) {
      if (this.page.isClosed()) throw new ActionabilityError('Page is closed', { details: { reason: 'closed' } });
      const probe = await this._probe();
      last = probe;
      if (!probe?.found) {
        lastReason = 'not-found';
        previousBox = null;
      } else if (options.needVisible !== false && !probe.visible) {
        lastReason = 'not-visible';
        previousBox = null;
      } else if (options.needEnabled !== false && probe.enabled === false) {
        lastReason = 'disabled';
        previousBox = null;
      } else {
        const box = probe.box;
        const stable = previousBox && box
          && Math.abs(box.x - previousBox.x) < 0.5 && Math.abs(box.y - previousBox.y) < 0.5
          && Math.abs(box.width - previousBox.width) < 0.5 && Math.abs(box.height - previousBox.height) < 0.5;
        if (stable || !box) return probe;
        previousBox = box;
      }

      if (Date.now() >= deadline) {
        throw new ActionabilityError(
          `locator(${JSON.stringify(this.selector)}) is not actionable within ${timeout}ms: ${lastReason}`,
          { details: { reason: lastReason, probe: last } },
        );
      }
      await sleep(50);
    }
  }

  // -------------------------------------------------------------------------
  // Actions
  // -------------------------------------------------------------------------

  async _act(action, payload = {}, options = {}) {
    const probe = await this._awaitActionable(options);
    const res = await this.page._executor.act(this.page.tabId, {
      selector: this.selector,
      index: this._index,
      action,
      ...payload,
    }, this._opts());
    if (!res?.ok) {
      throw new ActionabilityError(
        `locator(${JSON.stringify(this.selector)}).${action} failed: ${res?.reason ?? 'unknown'}`,
        { details: { reason: res?.reason } },
      );
    }
    return res;
  }

  async click(options = {}) {
    return this._act('click', {}, options);
  }

  async dblclick(options = {}) {
    return this._act('dblclick', {}, options);
  }

  async hover(options = {}) {
    return this._act('hover', {}, options);
  }

  async focus(options = {}) {
    return this._act('focus', {}, { ...options, needEnabled: false });
  }

  async scrollIntoViewIfNeeded(options = {}) {
    const probe = await this._awaitActionable({ ...options, needVisible: false, needEnabled: false });
    return this.page._executor.act(this.page.tabId, {
      selector: this.selector,
      index: this._index,
      action: 'scrollIntoViewIfNeeded',
    }, this._opts());
  }

  async fill(value, options = {}) {
    return this._act('fill', { value: String(value ?? '') }, options);
  }

  /** Playwright's type() is deprecated in favour of pressSequentially. */
  async type(text, options = {}) {
    return this._act('type', { text: String(text ?? ''), replace: options.replace }, options);
  }

  async pressSequentially(text, options = {}) {
    return this._act('type', { text: String(text ?? ''), replace: options.replace }, options);
  }

  async press(key, options = {}) {
    return this._act('press', { key: String(key), keyCode: options.keyCode }, options);
  }

  async check(options = {}) {
    return this._act('check', {}, options);
  }

  async uncheck(options = {}) {
    return this._act('uncheck', {}, options);
  }

  async selectOption(values, options = {}) {
    const list = Array.isArray(values) ? values : [values];
    return this._act('selectOption', { values: list.map(String), value: list[0] }, options);
  }

  // -------------------------------------------------------------------------
  // Reads
  // -------------------------------------------------------------------------

  async _read(prop, extra = {}, options = {}) {
    await this.waitFor({ state: 'attached', timeout: options.timeout });
    const res = await this.page._executor.read(this.page.tabId, {
      selector: this.selector,
      index: this._index,
      prop,
      ...extra,
    }, this._opts());
    if (!res?.ok) {
      throw new ActionabilityError(
        `locator(${JSON.stringify(this.selector)}).${prop} failed: ${res?.reason ?? 'unknown'}`,
        { details: { reason: res?.reason } },
      );
    }
    return res.value;
  }

  async textContent(options = {}) {
    return this._read('textContent', {}, options);
  }

  async innerText(options = {}) {
    return this._read('innerText', {}, options);
  }

  async innerHTML(options = {}) {
    return this._read('innerHTML', {}, options);
  }

  async inputValue(options = {}) {
    return this._read('value', {}, options);
  }

  async getAttribute(name, options = {}) {
    return this._read('attr', { name }, options);
  }

  async isVisible(options = {}) {
    const probe = await this._probe();
    return Boolean(probe?.found && probe.visible);
  }

  async isEnabled(options = {}) {
    const probe = await this._probe();
    return Boolean(probe?.found && probe.enabled);
  }

  async isChecked(options = {}) {
    const probe = await this._probe();
    return Boolean(probe?.found && probe.checked);
  }

  async count() {
    const res = await this.page._executor.read(this.page.tabId, {
      selector: this.selector,
      prop: 'count',
    }, this._opts());
    return res?.value ?? 0;
  }

  async boundingBox(options = {}) {
    const probe = await this._probe();
    if (!probe?.found || !probe.visible) return null;
    return probe.box;
  }

  // -------------------------------------------------------------------------
  // Element handles (lightweight proxies, not live DOM references)
  // -------------------------------------------------------------------------

  /**
   * Resolve the current match to a handle that can be passed to
   * `page.evaluate(fn, handle, ...)` and other APIs. Handles are short-lived:
   * they point at a tab/frame/ref and become stale after navigation or a new
   * snapshot.
   */
  async elementHandle(options = {}) {
    const probe = await this.waitFor({ state: options.state ?? 'attached', timeout: options.timeout });
    return new ElementHandle(this.page, this.selector, this._index, probe?.ref);
  }

  async elementHandles() {
    const count = await this.count();
    const handles = [];
    for (let i = 0; i < count; i++) {
      handles.push(new ElementHandle(this.page, this.selector, i));
    }
    return handles;
  }
}

/**
 * A proxy for a DOM element in the page. It is NOT a live JSHandle backed by a
 * CDP remote object; operations are routed back through the selector/ref.
 */
export class ElementHandle {
  constructor(page, selector, index = 0, ref = null) {
    this.page = page;
    this.selector = selector;
    this.index = index;
    this.ref = ref;
  }

  _locator() {
    return this.page.locator(this.selector, { index: this.index });
  }

  async click(options = {}) {
    return this._locator().click(options);
  }

  async dblclick(options = {}) {
    return this._locator().dblclick(options);
  }

  async hover(options = {}) {
    return this._locator().hover(options);
  }

  async fill(value, options = {}) {
    return this._locator().fill(value, options);
  }

  async type(text, options = {}) {
    return this._locator().type(text, options);
  }

  async press(key, options = {}) {
    return this._locator().press(key, options);
  }

  async check(options = {}) {
    return this._locator().check(options);
  }

  async uncheck(options = {}) {
    return this._locator().uncheck(options);
  }

  async selectOption(values, options = {}) {
    return this._locator().selectOption(values, options);
  }

  async textContent() {
    return this._locator().textContent();
  }

  async innerText() {
    return this._locator().innerText();
  }

  async innerHTML() {
    return this._locator().innerHTML();
  }

  async getAttribute(name) {
    return this._locator().getAttribute(name);
  }

  async inputValue() {
    return this._locator().inputValue();
  }

  async isVisible() {
    return this._locator().isVisible();
  }

  async isEnabled() {
    return this._locator().isEnabled();
  }

  async isChecked() {
    return this._locator().isChecked();
  }

  async boundingBox() {
    return this._locator().boundingBox();
  }

  async dispose() {
    // Handles hold no page-side resources; nothing to free.
  }

  async evaluate(pageFunction, ...args) {
    return this.page.evaluate(pageFunction, this, ...args);
  }
}

function checkState(probe, state) {
  const found = Boolean(probe?.found);
  if (state === 'attached') return found;
  if (state === 'detached') return !found;
  if (state === 'hidden') return !found || !probe.visible;
  // visible
  return found && probe.visible;
}

function reasonFor(probe, state) {
  if (!probe?.found) return 'no matching element';
  if (state === 'hidden' || state === 'detached') return 'element is still present';
  if (!probe.visible) return 'element is not visible';
  return 'unknown';
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export default Locator;
