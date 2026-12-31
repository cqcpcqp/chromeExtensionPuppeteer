/**
 * Frame: a Playwright-like wrapper for one frame of a page.
 *
 * Frames are identified by Chrome's frameId (0 = main frame). The DOM work runs
 * in that frame's document through chrome.scripting.executeScript({ frameIds }).
 * Cross-origin frames work as long as host permissions cover them; their
 * main-world JS variables are of course still isolated by the browser.
 *
 * Limitation: frame names (window.name) are not exposed by webNavigation, so
 * `page.frame({ name })` is matched via an injected name probe (best effort).
 */

import { Locator } from './locator.js';
import { ChromePwError, TimeoutError } from './errors.js';

export class Frame {
  /**
   * @param {import('./page.js').Page} page
   * @param {number} frameId
   * @param {{ url?: string, parentFrameId?: number, name?: string }} [info]
   */
  constructor(page, frameId, info = {}) {
    this.page = page;
    this.frameId = frameId;
    this._url = info.url ?? '';
    this.parentFrameId = info.parentFrameId ?? (frameId === 0 ? -1 : 0);
    this._name = info.name;
  }

  /** The owning Page. */
  page_() {
    return this.page;
  }

  /** Parent frame, or null for the main frame. */
  parentFrame() {
    if (this.frameId === 0) return null;
    return this.page.frame({ frameId: this.parentFrameId });
  }

  /** Child frames (optionally recursive). */
  childFrames() {
    const manager = this.page._frameManager;
    if (!manager) return [];
    return manager.children(this.page.tabId, this.frameId).map((info) => new Frame(this.page, info.frameId, info));
  }

  isDetached() {
    const manager = this.page._frameManager;
    if (!manager) return this.frameId !== 0;
    return !manager.frame(this.page.tabId, this.frameId);
  }

  async url() {
    const info = await this._pageInfo();
    this._url = info.url;
    return info.url;
  }

  async title() {
    return (await this._pageInfo()).title;
  }

  async content() {
    return (await this._pageInfo()).html;
  }

  async _pageInfo() {
    this._assertOpen();
    return this.page._executor.pageInfo(this.page.tabId, { frameId: this.frameId });
  }

  _assertOpen() {
    if (this.page.isClosed()) {
      throw new ChromePwError('Frame belongs to a closed page', { code: 'TARGET_CLOSED' });
    }
  }

  /** Playwright-style locator scoped to this frame. */
  locator(selector, options = {}) {
    this._assertOpen();
    return new Locator(this.page, selector, { ...options, frameId: this.frameId });
  }

  async $(selector) {
    return this.locator(selector).elementHandle();
  }

  async $$(selector) {
    return this.locator(selector).elementHandles();
  }

  async waitForSelector(selector, options = {}) {
    const locator = this.locator(selector);
    await locator.waitFor(options);
    return locator.elementHandle();
  }

  /**
   * Run a function in this frame's MAIN world.
   * @param {Function} pageFunction
   * @param {...any} args
   */
  async evaluate(pageFunction, ...args) {
    this._assertOpen();
    if (typeof pageFunction === 'string') {
      throw new ChromePwError('frame.evaluate(string) is unsupported; pass a function', { code: 'UNSUPPORTED' });
    }
    return this.page._executor.call(this.page.tabId, pageFunction, args, { frameId: this.frameId });
  }

  /** Accessibility-style snapshot of this frame's document. */
  async snapshot(options = {}) {
    this._assertOpen();
    return this.page._executor.snapshot(this.page.tabId, { maxElements: options.maxElements ?? 300 }, { frameId: this.frameId });
  }

  /**
   * Navigate this frame by assigning location.href (no tabs.update involved).
   * Waits for the frame's next commit when possible.
   */
  async goto(url, options = {}) {
    this._assertOpen();
    const timeout = options.timeout ?? this.page._timeout ?? 30000;
    const manager = this.page._frameManager;
    const waiter = manager
      ? manager.waitForFrame(this.page.tabId, (f) => f.frameId === this.frameId && f.url !== this._url, { timeout })
      : null;
    await this.evaluate((target) => {
      location.href = target;
    }, url);
    if (waiter) {
      try {
        const frame = await waiter;
        this._url = frame.url;
      } catch (error) {
        if (error.code !== 'TIMEOUT') throw error;
        throw new TimeoutError(`frame.goto(${url}) timed out after ${timeout}ms`, { cause: error });
      }
    }
    return null;
  }
}

export default Frame;
