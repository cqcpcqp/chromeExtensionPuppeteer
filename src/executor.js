/**
 * Executor: the only module that talks to chrome.scripting.
 *
 * It injects `pageEntry` from ./injected/runtime.js into a tab (optionally a
 * specific frame) in the MAIN world and unwraps the result/error.
 *
 * The chrome API is injected (rather than read from globalThis) so unit tests
 * can supply a fake implementation.
 */

import { pageEntry } from './injected/runtime.js';
import { toError, TimeoutError, TargetClosedError } from './errors.js';

export class Executor {
  /**
   * @param {{ chrome?: any, timeout?: number }} [options]
   */
  constructor(options = {}) {
    this.chrome = options.chrome ?? globalThis.chrome;
    this.timeout = options.timeout ?? 30000;
  }

  /**
   * Run an op in the page.
   * @param {number} tabId
   * @param {string} op
   * @param {object} [payload]
   * @param {{ frameId?: number, timeout?: number }} [options]
   */
  async run(tabId, op, payload = {}, options = {}) {
    if (!this.chrome?.scripting?.executeScript) {
      throw new Error('chrome.scripting is unavailable in this context');
    }
    const timeout = options.timeout ?? this.timeout;
    const target = { tabId };
    if (options.frameId !== undefined && options.frameId !== 0) target.frameIds = [options.frameId];

    const call = this.chrome.scripting.executeScript({
      target,
      world: 'MAIN',
      func: pageEntry,
      args: [op, payload],
    });

    let results;
    try {
      results = await withTimeout(call, timeout, `${op} timed out after ${timeout}ms`);
    } catch (error) {
      if (isMissingTabError(error)) throw new TargetClosedError(undefined, { cause: error });
      throw toError(error);
    }

    const result = results?.[0];
    if (!result) throw new Error(`executeScript returned no result for ${op}`);
    // Chrome versions differ on whether an uncaught error surfaces here.
    if (result.error) throw toError(result.error);
    const value = result.result;
    if (value && value.ok === false) {
      if (value.reason === 'exception' && value.error) throw toError(value.error);
      // Non-exception failures (not-found, not-visible, ...) are returned to the
      // caller so it can retry, instead of throwing away the reason.
    }
    return value;
  }

  /**
   * Run an arbitrary page function with serializable arguments in the MAIN world.
   * The function is serialized by chrome.scripting, so it must be self-contained
   * (no closures over extension-scope variables).
   */
  async call(tabId, fn, args = [], options = {}) {
    return this.runFunction(tabId, fn, args, options, 'evaluate');
  }

  /** Shared implementation for pageEntry ops and arbitrary page functions. */
  async runFunction(tabId, fn, args = [], options = {}, label = 'function') {
    if (!this.chrome?.scripting?.executeScript) {
      throw new Error('chrome.scripting is unavailable in this context');
    }
    const timeout = options.timeout ?? this.timeout;
    const target = { tabId };
    if (options.frameId !== undefined && options.frameId !== 0) target.frameIds = [options.frameId];

    let results;
    try {
      results = await withTimeout(
        this.chrome.scripting.executeScript({ target, world: 'MAIN', func: fn, args }),
        timeout,
        `${label} timed out after ${timeout}ms`,
      );
    } catch (error) {
      if (isMissingTabError(error)) throw new TargetClosedError(undefined, { cause: error });
      throw toError(error);
    }
    const result = results?.[0];
    if (!result) throw new Error(`executeScript returned no result for ${label}`);
    if (result.error) throw toError(result.error);
    return result.result;
  }

  /** Convenience wrappers used by Page / Locator. */
  async probe(tabId, payload, options) {
    return this.run(tabId, 'probe', payload, options);
  }

  async act(tabId, payload, options) {
    return this.run(tabId, 'act', payload, options);
  }

  async read(tabId, payload, options) {
    return this.run(tabId, 'read', payload, options);
  }

  async snapshot(tabId, payload, options) {
    return this.run(tabId, 'snapshot', payload, options);
  }

  async pageInfo(tabId, options) {
    return this.run(tabId, 'pageInfo', {}, options);
  }

  async installMonitor(tabId, options) {
    return this.run(tabId, 'installMonitor', {}, options);
  }

  async flushEvents(tabId, options) {
    return this.run(tabId, 'flushEvents', {}, options);
  }
}

function withTimeout(promise, ms, message) {
  if (!ms || ms <= 0 || !Number.isFinite(ms)) return promise;
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new TimeoutError(message)), ms);
    if (typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function isMissingTabError(error) {
  const message = error?.message ?? '';
  return /No tab with id|Invalid tabId|tab was closed|No frame with id/i.test(message);
}
