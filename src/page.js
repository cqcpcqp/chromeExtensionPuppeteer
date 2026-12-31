/**
 * Page: a wrapper around one Chrome tab.
 *
 * Navigation waits are built on chrome.webNavigation (commit/complete events)
 * registered *before* the navigation starts, so fast navigations cannot slip
 * past the waiter. `networkidle` is an approximation based on webRequest
 * in-flight counts (see NetworkTracker).
 */

import { EventEmitter } from './events.js';
import {
  ChromePwError,
  TimeoutError,
  TargetClosedError,
  UnsupportedError,
  toError,
} from './errors.js';

const WAIT_UNTIL = new Set(['load', 'domcontentloaded', 'networkidle', 'commit']);

export class Page extends EventEmitter {
  /**
   * @param {{ tabId: number, browser: any, chrome?: any, executor: any, timeout?: number }} options
   */
  constructor(options) {
    super();
    if (!options || options.tabId === undefined) throw new ChromePwError('Page requires a tabId');
    this.tabId = options.tabId;
    this.browser = options.browser;
    this.chrome = options.chrome ?? options.browser?.chrome ?? globalThis.chrome;
    this._executor = options.executor;
    this._timeout = options.timeout ?? options.browser?.timeout ?? 30000;
    this._closed = false;
    this._pumpTimer = null;
    this._monitorInstalled = false;
    this._lastUrl = null;
  }

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  isClosed() {
    return this._closed;
  }

  _markClosed() {
    if (this._closed) return;
    this._closed = true;
    this._stopPump();
    this.emit('close');
  }

  _assertOpen() {
    if (this._closed) throw new TargetClosedError();
  }

  /** Close the tab. */
  async close() {
    if (this._closed) return;
    this._assertOpen();
    await this.chrome.tabs.remove(this.tabId);
    // tabs.onRemoved in Browser usually calls _markClosed; mark immediately so
    // callers never operate on a tab that is being removed.
    this._markClosed();
  }

  /** Activate the tab (and its window). */
  async bringToFront() {
    this._assertOpen();
    await this.chrome.tabs.update(this.tabId, { active: true });
    const tab = await this.chrome.tabs.get(this.tabId);
    if (tab?.windowId !== undefined && this.chrome.windows?.update) {
      await this.chrome.windows.update(tab.windowId, { focused: true });
    }
  }

  // -------------------------------------------------------------------------
  // Navigation
  // -------------------------------------------------------------------------

  /**
   * Navigate to a URL and wait for the requested lifecycle state.
   * @param {string} url
   * @param {{ waitUntil?: 'load'|'domcontentloaded'|'networkidle'|'commit', timeout?: number }} [options]
   */
  async goto(url, options = {}) {
    this._assertOpen();
    const waitUntil = options.waitUntil ?? 'load';
    if (!WAIT_UNTIL.has(waitUntil)) {
      throw new ChromePwError(`Unknown waitUntil value: ${waitUntil}`);
    }
    const timeout = options.timeout ?? this._timeout;
    const deadline = Date.now() + timeout;

    await this._navigate(
      () => this.chrome.tabs.update(this.tabId, { url }),
      { waitUntil, timeout },
    );
    if (waitUntil === 'networkidle') {
      await this._waitForIdle(Math.max(1, deadline - Date.now()));
    }
    return null;
  }

  async reload(options = {}) {
    this._assertOpen();
    const waitUntil = options.waitUntil ?? 'load';
    const timeout = options.timeout ?? this._timeout;
    await this._navigate(() => this.chrome.tabs.reload(this.tabId), { waitUntil, timeout });
    if (waitUntil === 'networkidle') await this._waitForIdle(timeout);
    return null;
  }

  async goBack(options = {}) {
    return this._history('back', options);
  }

  async goForward(options = {}) {
    return this._history('forward', options);
  }

  async _history(direction, options = {}) {
    this._assertOpen();
    const timeout = options.timeout ?? this._timeout;
    // If there is no history entry the page stays put and no navigation event
    // arrives; treat that as a successful no-op rather than hanging.
    await new Promise((resolve, reject) => {
      let settled = false;
      let timer = null;
      const wn = this.chrome.webNavigation;
      const finish = (error) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        try {
          wn?.onCommitted?.removeListener?.(onCommitted);
        } catch {
          /* ignore */
        }
        if (error) reject(error);
        else resolve();
      };
      const onCommitted = (details) => {
        if (details.tabId === this.tabId && details.frameId === 0) finish();
      };
      wn?.onCommitted?.addListener?.(onCommitted);
      timer = setTimeout(() => finish(), timeout);
      if (typeof timer.unref === 'function') timer.unref();
      Promise.resolve()
        .then(() => this._executor.run(this.tabId, 'history', { direction }))
        .then((res) => {
          if (!res?.ok) throw new ChromePwError(`history.${direction} failed: ${res?.reason ?? 'unknown'}`);
        })
        .catch((error) => finish(toError(error)));
    });
    return null;
  }

  /**
   * Start a navigation and wait for the requested top-frame lifecycle state.
   * Listeners are registered before `start()` is called so a fast navigation
   * cannot complete before we are listening. Redirects are accepted: we wait
   * for the navigation that *this* call triggered, regardless of final URL.
   * @param {() => Promise<any>} start
   * @param {{ waitUntil?: string, timeout?: number }} [options]
   */
  _navigate(start, options = {}) {
    const { waitUntil = 'load', timeout = this._timeout } = options;
    const tabId = this.tabId;
    return new Promise((resolve, reject) => {
      let settled = false;
      let timer = null;
      const cleanups = [];
      const finish = (error) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        for (const fn of cleanups) {
          try {
            fn();
          } catch {
            /* ignore */
          }
        }
        if (error) reject(error);
        else resolve();
      };
      const onTopFrame = (eventName) => (details) => {
        if (details.tabId !== tabId || details.frameId !== 0) return;
        if (eventName === 'onCommitted') this._lastUrl = details.url;
        finish();
      };

      const wn = this.chrome.webNavigation;
      const listen = (event, fn) => {
        if (!event?.addListener) return;
        event.addListener(fn);
        cleanups.push(() => event.removeListener?.(fn));
      };

      if (waitUntil === 'commit') {
        listen(wn?.onCommitted, onTopFrame('onCommitted'));
      } else if (waitUntil === 'domcontentloaded') {
        listen(wn?.onDOMContentLoaded, onTopFrame('onDOMContentLoaded'));
      } else {
        // 'load' and 'networkidle' both need the load event first.
        listen(wn?.onCompleted, onTopFrame('onCompleted'));
      }

      // Fallback when webNavigation is unavailable: tab status changes.
      if (!wn?.onCompleted && this.chrome.tabs?.onUpdated) {
        listen(this.chrome.tabs.onUpdated, (changedTabId, changeInfo) => {
          if (changedTabId === tabId && changeInfo.status === 'complete') {
            if (waitUntil === 'domcontentloaded' || waitUntil === 'load' || waitUntil === 'networkidle') finish();
          }
        });
      }

      timer = setTimeout(() => {
        finish(new TimeoutError(`navigation (${waitUntil}) timed out after ${timeout}ms`));
      }, timeout);
      if (typeof timer.unref === 'function') timer.unref();

      Promise.resolve()
        .then(start)
        .catch((error) => finish(toError(error)));
    });
  }

  /** Wait for the document readyState in the top frame. */
  async waitForLoadState(state = 'load', options = {}) {
    this._assertOpen();
    const timeout = options.timeout ?? this._timeout;
    if (state === 'networkidle') return this._waitForIdle(timeout);
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      const info = await this._executor.pageInfo(this.tabId);
      if (state === 'domcontentloaded' && info.readyState !== 'loading') return;
      if (state === 'load' && info.readyState === 'complete') return;
      await sleep(50);
    }
    throw new TimeoutError(`waitForLoadState(${state}) timed out after ${timeout}ms`);
  }

  async _waitForIdle(timeout) {
    const network = this.browser?._network;
    if (!network?.waitForIdle) return;
    await network.waitForIdle(this.tabId, { timeout });
  }

  // -------------------------------------------------------------------------
  // Content & evaluation
  // -------------------------------------------------------------------------

  async url() {
    this._assertOpen();
    const tab = await this.chrome.tabs.get(this.tabId).catch(() => null);
    if (tab?.url) return tab.url;
    const info = await this._executor.pageInfo(this.tabId);
    return info.url;
  }

  async title() {
    this._assertOpen();
    const info = await this._executor.pageInfo(this.tabId);
    return info.title;
  }

  async content() {
    this._assertOpen();
    const info = await this._executor.pageInfo(this.tabId);
    return info.html;
  }

  /**
   * Run a function in the page's MAIN world.
   * String expressions are NOT supported without CDP (MV3 forbids unsafe-eval).
   * @param {Function} pageFunction
   * @param {...any} args serializable arguments
   */
  async evaluate(pageFunction, ...args) {
    this._assertOpen();
    if (typeof pageFunction === 'string') {
      throw new UnsupportedError('page.evaluate(string)', 'MV3 forbids unsafe-eval; pass a function instead');
    }
    if (typeof pageFunction !== 'function') {
      throw new TypeError('page.evaluate expects a function');
    }
    const result = await this._executor.call(this.tabId, pageFunction, args);
    return result;
  }

  /** Playwright-style locator (implemented in locator.js). */
  locator(selector, options = {}) {
    this._assertOpen();
    // Lazy import avoided: page imports Locator at module load below.
    const Locator = this.constructor.Locator;
    if (!Locator) throw new ChromePwError('Locator is not available');
    return new Locator(this, selector, options);
  }

  async $(selector) {
    return this.locator(selector).elementHandle();
  }

  async $$(selector) {
    return this.locator(selector).elementHandles();
  }

  /** Wait until at least one element matches and is visible (by default). */
  async waitForSelector(selector, options = {}) {
    const locator = this.locator(selector);
    await locator.waitFor(options);
    return locator.elementHandle();
  }

  // -------------------------------------------------------------------------
  // Console / page errors (monitor injection + polling)
  // -------------------------------------------------------------------------

  /** Start delivering console/pageerror events from the page. */
  _ensureMonitor() {
    if (!this._hasMonitorListeners()) return;
    if (!this._monitorInstalled) {
      this._monitorInstalled = true;
      this._executor.installMonitor(this.tabId).catch(() => {});
    }
    if (this._pumpTimer) return;
    this._pumpTimer = setInterval(() => this._pumpEvents(), 200);
    if (typeof this._pumpTimer.unref === 'function') this._pumpTimer.unref();
  }

  _pumpEvents() {
    if (this._closed) return this._stopPump();
    this._executor
      .flushEvents(this.tabId)
      .then((res) => {
        for (const event of res?.events ?? []) {
          if (event.type === 'console') this.emit('console', event);
          else if (event.type.startsWith('console.')) this.emit('console', event);
          else if (event.type === 'pageerror') this.emit('pageerror', event);
        }
      })
      .catch(() => {
        /* tab navigated or closed; next tick retries */
      });
  }

  _stopPump() {
    if (this._pumpTimer) {
      clearInterval(this._pumpTimer);
      this._pumpTimer = null;
    }
  }

  on(event, listener) {
    super.on(event, listener);
    if (event === 'console' || event === 'pageerror' || event.startsWith('console.')) {
      this._ensureMonitor();
    }
    return this;
  }

  removeAllListeners(event) {
    super.removeAllListeners(event);
    // If no console/pageerror listeners remain, stop polling; the monitor stays
    // installed in the page and buffered events are picked up when a new
    // listener is added (ensureMonitor restarts the pump).
    if (event === undefined || event === 'console' || event === 'pageerror' || event.startsWith('console.')) {
      if (this._hasMonitorListeners()) this._ensureMonitor();
      else this._stopPump();
    }
    return this;
  }

  _hasMonitorListeners() {
    if (this.listenerCount('console') + this.listenerCount('pageerror') > 0) return true;
    return ['console.info', 'console.warn', 'console.error', 'console.debug']
      .some((name) => this.listenerCount(name) > 0);
  }

  // -------------------------------------------------------------------------
  // Unsupported (CDP-only) APIs, kept explicit so callers get a clear error.
  // -------------------------------------------------------------------------

  async setRequestInterception() {
    throw new UnsupportedError('page.setRequestInterception', 'no CDP Fetch domain; use declarativeNetRequest rules');
  }

  async route() {
    throw new UnsupportedError('page.route', 'declarativeNetRequest cannot replace dynamic route handlers');
  }

  async pdf() {
    throw new UnsupportedError('page.pdf', 'no extension API equivalent');
  }
}

Page.Locator = null; // wired in index.js to avoid a circular import

function normalizeUrl(url) {
  try {
    return new URL(url).href;
  } catch {
    return url;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export default Page;
