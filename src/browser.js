/**
 * Browser: attaches to the user's running Chrome via extension APIs.
 *
 * There is no launch/close: the browser already exists and belongs to the user.
 * `attach()` returns one Browser per `chrome` object (a WeakMap singleton), so
 * calling it repeatedly never stacks duplicate global listeners.
 */

import { EventEmitter } from './events.js';
import { Executor } from './executor.js';
import { NetworkTracker } from './network.js';
import { FrameManager } from './frames.js';
import { Page } from './page.js';
import { ChromePwError, UnsupportedError } from './errors.js';

const attached = new WeakMap();

export class Browser extends EventEmitter {
  /**
   * @param {{ chrome?: any, executor?: any, timeout?: number, idleTime?: number, network?: any }} [options]
   */
  constructor(options = {}) {
    super();
    const chrome = options.chrome ?? globalThis.chrome;
    if (!chrome?.tabs) {
      throw new ChromePwError('chrome.tabs is unavailable; chrome-pw must run in a Chrome extension context.');
    }
    this.chrome = chrome;
    this.timeout = options.timeout ?? 30000;
    this._executor = options.executor ?? new Executor({ chrome, timeout: this.timeout });
    this._network = options.network ?? new NetworkTracker({ chrome, idleTime: options.idleTime ?? 500 });
    this._frames = options.frames ?? new FrameManager({ chrome });
    this._pages = new Map();
    this._disconnected = false;
    this._unsubs = [];
    this._installListeners();
  }

  /** Connect to the running browser. Idempotent per chrome object. */
  static async attach(options = {}) {
    const chrome = options.chrome ?? globalThis.chrome;
    if (!chrome?.tabs) {
      throw new ChromePwError('chrome.tabs is unavailable; chrome-pw must run in a Chrome extension context.');
    }
    if (attached.has(chrome)) return attached.get(chrome);
    const browser = new Browser({ ...options, chrome });
    attached.set(chrome, browser);
    return browser;
  }

  _installListeners() {
    const { tabs } = this.chrome;
    const onRemoved = (tabId) => {
      const page = this._pages.get(tabId);
      if (page) {
        this._pages.delete(tabId);
        page._markClosed();
      }
      this._network.forgetTab?.(tabId);
    };
    tabs.onRemoved?.addListener(onRemoved);
    this._unsubs.push(() => tabs.onRemoved?.removeListener(onRemoved));

    const wn = this.chrome.webNavigation;
    if (wn) {
      const onCompleted = (details) => {
        if (details.frameId === 0) this._pages.get(details.tabId)?.emit('load', details);
      };
      const onDCL = (details) => {
        if (details.frameId === 0) this._pages.get(details.tabId)?.emit('domcontentloaded', details);
      };
      cn(wn.onCompleted, onCompleted, this._unsubs);
      cn(wn.onDOMContentLoaded, onDCL, this._unsubs);
    }
  }

  /** Create or reuse the Page wrapper for a tab. */
  _pageFor(tab) {
    const tabId = typeof tab === 'object' ? tab.id : tab;
    let page = this._pages.get(tabId);
    if (!page) {
      page = new Page({
        tabId,
        browser: this,
        chrome: this.chrome,
        executor: this._executor,
      });
      this._pages.set(tabId, page);
    }
    return page;
  }

  /** All open tabs as Page objects (existing wrappers are reused). */
  async pages() {
    this._assertConnected();
    const tabs = await this.chrome.tabs.query({});
    return tabs.filter((tab) => tab.id !== undefined).map((tab) => this._pageFor(tab));
  }

  /**
   * Open a new tab and return its Page.
   * @param {string} [url]
   * @param {{ active?: boolean }} [options]
   */
  async newPage(url = 'about:blank', options = {}) {
    this._assertConnected();
    const tab = await this.chrome.tabs.create({ url, active: options.active ?? true });
    return this._pageFor(tab);
  }

  /** Alias used in the target docs. */
  async newTab(url = 'about:blank', options = {}) {
    return this.newPage(url, options);
  }

  /** The extension cannot create isolated browser contexts. */
  async newContext() {
    throw new UnsupportedError('browser.newContext', 'extensions share one browser profile');
  }

  /** The user browser is never closed by this library. */
  async close() {
    throw new UnsupportedError('browser.close', 'use browser.disconnect() to detach the library');
  }

  /**
   * Stop routing events and drop all page wrappers. Tabs stay open and the
   * user's browser is untouched.
   */
  async disconnect() {
    if (this._disconnected) return;
    this._disconnected = true;
    for (const fn of this._unsubs) {
      try {
        fn();
      } catch {
        /* ignore */
      }
    }
    this._unsubs = [];
    this._network.disconnect?.();
    this._frames.disconnect?.();
    for (const page of this._pages.values()) page._markClosed();
    this._pages.clear();
    attached.delete(this.chrome);
    this.removeAllListeners();
  }

  isConnected() {
    return !this._disconnected;
  }

  _assertConnected() {
    if (this._disconnected) throw new ChromePwError('Browser has been disconnected');
  }

  /** UA of the running Chrome (Playwright's browser.version() returns a version string). */
  version() {
    return globalThis.navigator?.userAgent ?? '';
  }
}

function cn(event, listener, unsubs) {
  if (event?.addListener) {
    event.addListener(listener);
    unsubs.push(() => event.removeListener?.(listener));
  }
}

export default Browser;
