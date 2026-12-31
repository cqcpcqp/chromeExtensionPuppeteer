/**
 * NetworkTracker: read-only webRequest observation per tab.
 *
 * MV3 removed webRequest blocking and never exposes response bodies, so this
 * module only tracks request lifecycle and (in a later step) wraps the metadata
 * as Request/Response objects. It is also what powers the approximate
 * `networkidle` navigation state.
 */

import { EventEmitter } from './events.js';
import { TimeoutError } from './errors.js';
import { HTTPRequest, HTTPResponse } from './network-models.js';

export class NetworkTracker extends EventEmitter {
  /**
   * @param {{ chrome?: any, idleTime?: number }} [options]
   */
  constructor(options = {}) {
    super();
    this.chrome = options.chrome ?? globalThis.chrome;
    this.idleTime = options.idleTime ?? 500;
    this._pending = new Map(); // tabId -> Set<requestId>
    this._requests = new Map(); // requestId -> { request, response, tabId }
    this._unsubs = [];
    this._install();
  }

  _install() {
    const wr = this.chrome?.webRequest;
    if (!wr) return;

    const onBefore = (details) => {
      if (!details || details.tabId === undefined || details.tabId < 0) return;
      let set = this._pending.get(details.tabId);
      if (!set) {
        set = new Set();
        this._pending.set(details.tabId, set);
      }
      set.add(details.requestId);
      const request = new HTTPRequest(details);
      this._requests.set(details.requestId, { request, response: null, tabId: details.tabId });
      this.emit('request', details, request);
    };

    const onResponseStarted = (details) => {
      if (!details || details.tabId === undefined || details.tabId < 0) return;
      const entry = this._requests.get(details.requestId);
      const request = entry?.request ?? new HTTPRequest(details);
      const response = new HTTPResponse(details, request);
      if (entry) entry.response = response;
      request._response = response;
      this.emit('response', details, response);
    };

    const onDone = (details) => {
      if (!details || details.tabId === undefined || details.tabId < 0) return;
      const set = this._pending.get(details.tabId);
      if (set) set.delete(details.requestId);
      const entry = this._requests.get(details.requestId);
      if (entry) {
        this.emit('requestfinished', details, entry.request, entry.response);
        this._requests.delete(details.requestId);
      } else {
        this.emit('requestfinished', details, new HTTPRequest(details), null);
      }
    };

    const onError = (details) => {
      if (!details || details.tabId === undefined || details.tabId < 0) return;
      const set = this._pending.get(details.tabId);
      if (set) set.delete(details.requestId);
      const entry = this._requests.get(details.requestId);
      const request = entry?.request ?? new HTTPRequest(details);
      request._setFailure(details.error);
      this.emit('requestfailed', details, request);
      this._requests.delete(details.requestId);
    };

    const filter = { urls: ['<all_urls>'] };
    for (const [event, fn] of [
      [wr.onBeforeRequest, onBefore],
      [wr.onResponseStarted, onResponseStarted],
      [wr.onCompleted, onDone],
      [wr.onErrorOccurred, onError],
    ]) {
      if (event?.addListener) {
        event.addListener(fn, filter);
        this._unsubs.push(() => {
          try {
            event.removeListener(fn);
          } catch {
            /* extension context may already be gone */
          }
        });
      }
    }
  }

  pending(tabId) {
    return this._pending.get(tabId)?.size ?? 0;
  }

  isIdle(tabId) {
    return this.pending(tabId) === 0;
  }

  /**
   * Resolve once the tab has had zero in-flight requests for `idleTime` ms.
   * @param {number} tabId
   * @param {{ idleTime?: number, timeout?: number }} [options]
   */
  waitForIdle(tabId, options = {}) {
    const idleTime = options.idleTime ?? this.idleTime;
    const timeout = options.timeout ?? 30000;
    return new Promise((resolve, reject) => {
      let idleTimer = null;
      let deadline = null;
      let settled = false;

      const cleanup = () => {
        if (idleTimer) clearTimeout(idleTimer);
        if (deadline) clearTimeout(deadline);
        this.off('request', onEvent);
        this.off('requestfinished', onEvent);
      };
      const finish = (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (error) reject(error);
        else resolve();
      };
      const schedule = () => {
        if (!this.isIdle(tabId)) {
          if (idleTimer) {
            clearTimeout(idleTimer);
            idleTimer = null;
          }
          return;
        }
        if (idleTimer) return;
        idleTimer = setTimeout(() => finish(), idleTime);
      };
      const onEvent = (details) => {
        if (details.tabId === tabId) schedule();
      };

      this.on('request', onEvent);
      this.on('requestfinished', onEvent);
      deadline = setTimeout(
        () => finish(new TimeoutError(`networkidle timed out after ${timeout}ms`)),
        timeout,
      );
      schedule();
    });
  }

  /** Called when the tab is removed; drops its pending set. */
  forgetTab(tabId) {
    this._pending.delete(tabId);
    for (const [requestId, entry] of this._requests) {
      if (entry.tabId === tabId) this._requests.delete(requestId);
    }
  }

  disconnect() {
    for (const fn of this._unsubs) {
      try {
        fn();
      } catch {
        /* ignore */
      }
    }
    this._unsubs = [];
    this._pending.clear();
    this._requests.clear();
    this.removeAllListeners();
  }
}

export default NetworkTracker;
