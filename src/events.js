/**
 * Minimal, correct event emitter.
 *
 * Why not reuse the old implementation: it lost `once` listeners when an `on`
 * listener existed, fired `once` listeners repeatedly, and called an undefined
 * lodash helper in `removeListener`.
 *
 * Semantics:
 *  - `emit(name, ...args)` passes every argument through to listeners.
 *  - `once` listeners fire exactly once, even if an `on` listener exists.
 *  - `off(name, listener)` removes only that listener; `off(name)` removes all
 *    listeners for that event.
 *  - A throwing listener does not prevent other listeners from running; the
 *    error is reported through `onError` (or rethrown asynchronously).
 *  - `waitFor(name, { timeout, predicate })` resolves with the args array.
 */

export class EventEmitter {
  #listeners = new Map(); // event -> Array<{ fn, once }>
  #onError = null;

  /** @param {{ onError?: (error: unknown, event: string) => void }} [options] */
  constructor(options = {}) {
    this.#onError = options.onError ?? null;
  }

  on(event, listener) {
    if (typeof listener !== 'function') throw new TypeError('listener must be a function');
    if (!this.#listeners.has(event)) this.#listeners.set(event, []);
    this.#listeners.get(event).push({ fn: listener, once: false });
    return this;
  }

  once(event, listener) {
    if (typeof listener !== 'function') throw new TypeError('listener must be a function');
    if (!this.#listeners.has(event)) this.#listeners.set(event, []);
    this.#listeners.get(event).push({ fn: listener, once: true });
    return this;
  }

  off(event, listener) {
    const list = this.#listeners.get(event);
    if (!list) return this;
    if (listener === undefined) {
      this.#listeners.delete(event);
      return this;
    }
    const next = list.filter((entry) => entry.fn !== listener);
    if (next.length) this.#listeners.set(event, next);
    else this.#listeners.delete(event);
    return this;
  }

  removeListener(event, listener) {
    return this.off(event, listener);
  }

  removeAllListeners(event) {
    if (event === undefined) this.#listeners.clear();
    else this.#listeners.delete(event);
    return this;
  }

  listenerCount(event) {
    return this.#listeners.get(event)?.length ?? 0;
  }

  eventNames() {
    return [...this.#listeners.keys()];
  }

  /**
   * Deliver an event synchronously. Returns true if at least one listener ran.
   * Listener errors are isolated so one bad handler cannot break the pipeline.
   */
  emit(event, ...args) {
    const list = this.#listeners.get(event);
    if (!list || list.length === 0) return false;

    // Snapshot so listeners that add/remove listeners during dispatch don't
    // corrupt iteration. Remove each `once` entry before invoking it so a
    // listener that re-emits the same event cannot loop forever.
    const snapshot = list.slice();

    let fired = false;
    for (const entry of snapshot) {
      if (entry.once) {
        // Remove this exact registration (by identity) before calling it.
        const current = this.#listeners.get(event);
        if (current) {
          const idx = current.indexOf(entry);
          if (idx !== -1) {
            current.splice(idx, 1);
            if (current.length === 0) this.#listeners.delete(event);
          }
        }
      }
      fired = true;
      try {
        entry.fn(...args);
      } catch (error) {
        this.#reportError(error, event);
      }
    }
    return fired;
  }

  /** Like emit, but awaits async listeners and isolates failures. */
  async emitAsync(event, ...args) {
    const list = this.#listeners.get(event);
    if (!list || list.length === 0) return false;
    const snapshot = list.slice();
    let fired = false;
    for (const entry of snapshot) {
      if (entry.once) {
        const current = this.#listeners.get(event);
        if (current) {
          const idx = current.indexOf(entry);
          if (idx !== -1) {
            current.splice(idx, 1);
            if (current.length === 0) this.#listeners.delete(event);
          }
        }
      }
      fired = true;
      try {
        await entry.fn(...args);
      } catch (error) {
        this.#reportError(error, event);
      }
    }
    return fired;
  }

  /**
   * Wait for the next matching event.
   * @param {string} event
   * @param {{ timeout?: number, predicate?: (...args: any[]) => boolean, signal?: AbortSignal }} [options]
   * @returns {Promise<any[]>} the arguments passed to emit
   */
  waitFor(event, options = {}) {
    const { timeout, predicate, signal } = options;
    return new Promise((resolve, reject) => {
      let timer = null;
      let settled = false;

      const cleanup = () => {
        if (timer) clearTimeout(timer);
        this.off(event, handler);
        if (signal) signal.removeEventListener('abort', onAbort);
      };
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        cleanup();
        fn(value);
      };
      const handler = (...args) => {
        if (predicate && !predicate(...args)) return;
        finish(resolve, args);
      };
      const onAbort = () => {
        const error = new Error('waitFor aborted');
        error.name = 'AbortError';
        error.code = 'ABORTED';
        finish(reject, error);
      };

      this.on(event, handler);
      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }
      if (timeout !== undefined && timeout !== null) {
        timer = setTimeout(() => {
          const error = new Error(`waitFor(${event}) timed out after ${timeout}ms`);
          error.name = 'TimeoutError';
          error.code = 'TIMEOUT';
          finish(reject, error);
        }, timeout);
        // Do not keep a Node process alive just for a timer in tests.
        if (typeof timer.unref === 'function') timer.unref();
      }
    });
  }

  #reportError(error, event) {
    if (this.#onError) {
      try {
        this.#onError(error, event);
        return;
      } catch {
        // fall through to async rethrow
      }
    }
    // Surface asynchronously without breaking other listeners.
    queueMicrotask(() => {
      throw error;
    });
  }
}

export default EventEmitter;
