/**
 * Page: a wrapper around one Chrome tab.
 *
 * Navigation waits are built on chrome.webNavigation (commit/complete events)
 * registered *before* the navigation starts, so fast navigations cannot slip
 * past the waiter. `networkidle` is an approximation based on webRequest
 * in-flight counts (see NetworkTracker).
 */

import { EventEmitter } from './events.js';
import { RequestRules } from './request-rules.js';
import { Frame } from './frame.js';
import { fullPagePlan, stitchCaptures, decodeDataUrl } from './fullpage.js';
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
    this._frameManager = options.browser?._frames ?? null;
    this._installNetworkForwarding();
  }

  _installNetworkForwarding() {
    const network = this.browser?._network;
    if (!network?.on) return;
    const tabId = this.tabId;
    const handlers = {
      request: (details, request) => this.emit('request', request ?? details),
      response: (details, response) => this.emit('response', response ?? details),
      requestfinished: (details, request, response) => this.emit('requestfinished', request ?? details, response ?? null),
      requestfailed: (details, request) => this.emit('requestfailed', request ?? details),
    };
    this._networkUnsubs = [];
    for (const [event, handler] of Object.entries(handlers)) {
      const listener = (...args) => {
        if (args[0]?.tabId === tabId) handler(...args);
      };
      network.on(event, listener);
      this._networkUnsubs.push(() => network.off(event, listener));
    }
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
    for (const fn of this._networkUnsubs ?? []) {
      try {
        fn();
      } catch {
        /* ignore */
      }
    }
    this._networkUnsubs = [];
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

  /** Wait for a fixed amount of time (Playwright's waitForTimeout). */
  async waitForTimeout(ms) {
    this._assertOpen();
    await sleep(Math.max(0, Number(ms) || 0));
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
      // String form goes through the optional chrome.userScripts API. It is
      // unavailable unless the manifest declares the permission and the user
      // enabled "Allow user scripts"; the caller gets an actionable error.
      if (args.length > 0) {
        throw new ChromePwError('evaluate(string) does not accept extra arguments; pass a function instead');
      }
      return this._executor.executeString(this.tabId, pageFunction, { timeout: this._timeout });
    }
    if (typeof pageFunction !== 'function') {
      throw new TypeError('page.evaluate expects a function');
    }
    const result = await this._executor.call(this.tabId, pageFunction, args);
    return result;
  }

  /**
   * Whether string evaluation is available right now (userScripts permission +
   * user toggle). Useful for UI/docs without throwing.
   */
  async canEvaluateString() {
    return this._executor.canEvaluateString();
  }

  // -------------------------------------------------------------------------
  // Frames
  // -------------------------------------------------------------------------

  /** All known frames of this page (main frame first). */
  frames() {
    if (!this._frameManager) return [new Frame(this, 0)];
    const list = this._frameManager.frames(this.tabId);
    return list.map((info) => new Frame(this, info.frameId, info));
  }

  /** The main frame. */
  mainFrame() {
    const info = this._frameManager?.frame(this.tabId, 0) ?? this._frameManager?.frames(this.tabId).find((f) => f.frameId === 0);
    return new Frame(this, 0, info ?? {});
  }

  /**
   * Get a frame by Chrome frameId, URL (string or RegExp), or name (best
   * effort; names are probed in the page because webNavigation does not expose
   * window.name).
   * @param {{ frameId?: number, url?: string|RegExp, name?: string }} selector
   */
  frame(selector = {}) {
    if (typeof selector === 'number') selector = { frameId: selector };
    const frames = this.frames();
    if (selector.frameId !== undefined) {
      return frames.find((f) => f.frameId === selector.frameId) ?? null;
    }
    if (selector.url !== undefined) {
      const match = selector.url;
      return frames.find((f) => (match instanceof RegExp ? match.test(f._url) : f._url === match)) ?? null;
    }
    if (selector.name !== undefined) {
      // Names are only available if the caller already resolved them.
      return frames.find((f) => f._name === selector.name) ?? null;
    }
    return null;
  }

  /**
   * Wait for a frame matching URL and return it.
   * @param {{ url?: string|RegExp, timeout?: number }} [options]
   */
  async waitForFrame(options = {}) {
    const timeout = options.timeout ?? this._timeout;
    if (!this._frameManager) return this.mainFrame();
    const match = options.url ?? (() => true);
    const info = await this._frameManager.waitForFrame(
      this.tabId,
      (f) => (match instanceof RegExp ? match.test(f.url) : typeof match === 'string' ? f.url === match : true),
      { timeout },
    );
    return new Frame(this, info.frameId, info);
  }

  /**
   * Convenience for iframes: locate an iframe element and return a Frame for
   * its content frame. Waits until the iframe exists.
   * @param {string} selector CSS selector of the <iframe>/<frame> element
   * @param {{ timeout?: number }} [options]
   */
  async frameLocator(selector, options = {}) {
    await this.locator(selector).waitFor({ state: 'attached', timeout: options.timeout });
    // Find the content frame by URL reported via injection: the iframe's
    // contentWindow.location is not cross-origin readable, but webNavigation
    // has already recorded all framed navigations. Pick a child frame that is
    // neither the main frame nor a nested one; if there is exactly one child,
    // return it, otherwise wait for the next subframe commit.
    const children = this.frames().filter((f) => f.frameId !== 0);
    if (children.length === 1) return children[0];
    if (children.length > 1) return children[children.length - 1];
    return this.waitForFrame({ timeout: options.timeout ?? this._timeout });
  }

  /**
   * Rule-based request interception scoped to this tab (declarativeNetRequest).
   * This is NOT page.route(): rules are declarative, evaluated by Chrome, and
   * cannot inspect bodies or decide per request in JavaScript.
   * @returns {RequestRules}
   */
  requestRules() {
    if (!this._requestRules) {
      this._requestRules = new RequestRules({ chrome: this.chrome, tabId: this.tabId });
    }
    return this._requestRules;
  }

  /**
   * Accessibility-style snapshot of the current page with refs (AI-friendly).
   * Refs are stable until the next snapshot or navigation; pass them back as
   * `page.locator('ref=e5')` or via the AI tools.
   * @param {{ maxElements?: number }} [options]
   */
  async snapshot(options = {}) {
    this._assertOpen();
    return this._executor.snapshot(this.tabId, { maxElements: options.maxElements ?? 300 });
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
  // Cookies
  // -------------------------------------------------------------------------

  /** All cookies visible to the page's current URL. */
  async cookies(urls) {
    this._assertOpen();
    if (!this.chrome.cookies?.getAll) throw new ChromePwError('chrome.cookies is unavailable (missing permission?)');
    const list = Array.isArray(urls) ? urls : urls ? [urls] : [await this.url()];
    const all = [];
    for (const url of list) {
      const found = await this.chrome.cookies.getAll({ url });
      all.push(...found);
    }
    return all.map((c) => ({
      name: c.name,
      value: c.value,
      domain: c.domain,
      path: c.path,
      expires: c.expirationDate ?? -1,
      httpOnly: c.httpOnly ?? false,
      secure: c.secure ?? false,
      sameSite: c.sameSite ?? 'None',
    }));
  }

  /**
   * Add cookies (Playwright-style array of objects).
   * @param {Array<{name: string, value: string, url?: string, domain?: string, path?: string, expires?: number, httpOnly?: boolean, secure?: boolean, sameSite?: string}>} cookies
   */
  async addCookies(cookies) {
    this._assertOpen();
    if (!this.chrome.cookies?.set) throw new ChromePwError('chrome.cookies is unavailable (missing permission?)');
    const pageUrl = await this.url();
    const out = [];
    for (const c of cookies ?? []) {
      const details = {
        url: c.url ?? pageUrl,
        name: c.name,
        value: c.value ?? '',
        path: c.path ?? '/',
        secure: c.secure ?? false,
        httpOnly: c.httpOnly ?? false,
      };
      if (c.domain) details.domain = c.domain;
      if (c.expires !== undefined && c.expires >= 0) details.expirationDate = c.expires;
      if (c.sameSite) details.sameSite = c.sameSite;
      out.push(await this.chrome.cookies.set(details));
    }
    return out;
  }

  /** Clear all cookies visible to the current URL. */
  async clearCookies() {
    this._assertOpen();
    if (!this.chrome.cookies?.getAll || !this.chrome.cookies?.remove) {
      throw new ChromePwError('chrome.cookies is unavailable (missing permission?)');
    }
    const url = await this.url();
    const cookies = await this.chrome.cookies.getAll({ url });
    for (const c of cookies) {
      await this.chrome.cookies.remove({ url, name: c.name });
    }
  }

  // -------------------------------------------------------------------------
  // Screenshot (visible area only; degraded vs Playwright's full page)
  // -------------------------------------------------------------------------

  /**
   * Capture the visible area of the tab as a PNG data URL.
   * Unlike Playwright this cannot capture the full page or an element: Chrome
   * only offers captureVisibleTab, which requires the tab's window to be
   * focused and is rate-limited (about 2 calls/second).
   * @param {{ format?: 'png'|'jpeg', quality?: number }} [options]
   */
  async screenshot(options = {}) {
    this._assertOpen();
    if (!this.chrome.tabs?.captureVisibleTab) {
      throw new ChromePwError('chrome.tabs.captureVisibleTab is unavailable');
    }
    await this.bringToFront();
    // Let the tab paint after activation before capturing.
    await sleep(options.settleMs ?? 60);
    if (options.fullPage) return this._fullPageScreenshot(options);
    const format = options.format === 'jpeg' ? 'jpeg' : 'png';
    const dataUrl = await this.chrome.tabs.captureVisibleTab(undefined, {
      format,
      ...(format === 'jpeg' && options.quality !== undefined ? { quality: options.quality } : {}),
    });
    return { dataUrl, format, fullPage: false, visibleOnly: true };
  }

  /**
   * Experimental full-page screenshot: scroll + captureVisibleTab + stitch.
   * See src/fullpage.js for the caveats (fixed/sticky repetition, rate limits,
   * no service-worker canvas, cross-origin iframes, PNG only).
   * @param {{ maxTiles?: number, hideFixed?: boolean, settleMs?: number }} [options]
   */
  async _fullPageScreenshot(options = {}) {
    const info = await this._executor.run(this.tabId, 'scrollInfo');
    if (!info?.ok) throw new ChromePwError(`full-page screenshot failed: ${info?.reason ?? 'scrollInfo unavailable'}`);
    const { scrollHeight, viewportHeight, originalX, originalY } = info;
    if (scrollHeight <= viewportHeight) {
      // Fits in one viewport: a normal capture is already the full page.
      const dataUrl = await this.chrome.tabs.captureVisibleTab(undefined, { format: 'png' });
      return { dataUrl, format: 'png', fullPage: true, visibleOnly: false, tiles: 1, stitched: false };
    }
    const plan = fullPagePlan({ scrollHeight, viewportHeight, maxTiles: options.maxTiles ?? 50 });
    const images = [];
    // Never rely on requestAnimationFrame alone: the extension page may be a
    // background tab (hidden) while the target tab is in front, and hidden tabs
    // do not receive animation frames.
    const raf = () => new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve();
      };
      if (globalThis.requestAnimationFrame) requestAnimationFrame(finish);
      setTimeout(finish, 80);
    });
    try {
      for (let i = 0; i < plan.length; i++) {
        const { scrollTo } = plan[i];
        await this._executor.run(this.tabId, 'scrollTo', { x: originalX, y: scrollTo });
        await raf();
        await sleep(options.settleMs ?? 120);
        const dataUrl = await this.chrome.tabs.captureVisibleTab(undefined, { format: 'png' });
        images.push(await decodeDataUrl(dataUrl));
      }
      const result = await stitchCaptures(images, plan, {
        viewportHeightCss: viewportHeight,
        scrollHeightCss: scrollHeight,
        canvasFactory: options.canvasFactory,
      });
      return {
        dataUrl: result.dataUrl,
        format: 'png',
        fullPage: true,
        visibleOnly: false,
        width: result.width,
        height: result.height,
        tiles: result.tiles,
        stitched: true,
      };
    } finally {
      for (const bitmap of images) bitmap.close?.();
      // Restore the page's original scroll position, best effort.
      await this._executor.run(this.tabId, 'scrollTo', { x: originalX, y: originalY }).catch(() => {});
    }
  }

  // -------------------------------------------------------------------------
  // Unsupported (CDP-only) APIs, kept explicit so callers get a clear error.
  // -------------------------------------------------------------------------

  async setRequestInterception() {
    throw new UnsupportedError('page.setRequestInterception', 'no CDP Fetch domain; use declarativeNetRequest rules');
  }

  async route() {
    throw new UnsupportedError('page.route', 'declarativeNetRequest cannot replace dynamic route handlers; use page.requestRules()');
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
