/**
 * FrameManager: tracks the frame tree of each tab via chrome.webNavigation.
 *
 * It records frameId -> parentFrameId / url / documentId so Page.frame() and
 * Page.frames() can return Playwright-like Frame objects. It is event-driven and
 * lazily populated: a frame appears when navigation events mention it.
 *
 * Boundary: chrome.webNavigation reports frame lifecycle for top-level and
 * child frames; it does not expose the DOM tree. Frame URLs are the best
 * identity available without CDP.
 */

import { EventEmitter } from './events.js';
import { TimeoutError } from './errors.js';

export class FrameManager extends EventEmitter {
  /**
   * @param {{ chrome?: any }} [options]
   */
  constructor(options = {}) {
    super();
    this.chrome = options.chrome ?? globalThis.chrome;
    this._frames = new Map(); // tabId -> Map<frameId, frameInfo>
    this._unsubs = [];
    this._install();
  }

  _install() {
    const wn = this.chrome?.webNavigation;
    if (!wn) return;

    const onCommitted = (details) => {
      if (!details || details.tabId === undefined) return;
      const tabFrames = this._ensureTab(details.tabId);
      const existing = tabFrames.get(details.frameId);
      // The main frame is never its own child, even if an event carries a
      // parentFrameId for it.
      const parentFrameId = details.frameId === 0 ? -1 : (details.parentFrameId ?? 0);
      tabFrames.set(details.frameId, {
        frameId: details.frameId,
        parentFrameId,
        url: details.url ?? existing?.url ?? '',
        documentId: details.documentId ?? existing?.documentId,
        parentDocumentId: details.parentDocumentId,
        created: existing?.created ?? Date.now(),
      });
      this.emit('frameChanged', { tabId: details.tabId, frameId: details.frameId });
    };

    const onError = (details) => {
      if (!details || details.tabId === undefined) return;
      // Frame navigation aborted: drop the frame entry if it was a subframe.
      if (details.frameId !== 0) {
        this._frames.get(details.tabId)?.delete(details.frameId);
        this.emit('frameRemoved', { tabId: details.tabId, frameId: details.frameId });
      }
    };

    const onRemoved = (tabId) => {
      this._frames.delete(tabId);
    };

    const listen = (event, fn) => {
      if (!event?.addListener) return;
      event.addListener(fn);
      this._unsubs.push(() => event.removeListener?.(fn));
    };
    listen(wn.onCommitted, onCommitted);
    listen(wn.onErrorOccurred, onError);
    listen(wn.onFrameNavigated, onCommitted);
    listen(this.chrome.tabs?.onRemoved, onRemoved);
  }

  _ensureTab(tabId) {
    let map = this._frames.get(tabId);
    if (!map) {
      map = new Map();
      this._frames.set(tabId, map);
      map.set(0, { frameId: 0, parentFrameId: -1, url: '', created: Date.now() });
    }
    return map;
  }

  /** All known frames of a tab, in insertion order (main frame first). */
  frames(tabId) {
    const map = this._ensureTab(tabId);
    return [...map.values()].map((f) => ({ ...f }));
  }

  /** Get one frame by id, or null. */
  frame(tabId, frameId) {
    return this._ensureTab(tabId).get(frameId) ?? null;
  }

  /** Child frames of a frame (optionally recursive). */
  children(tabId, frameId = 0, recursive = false) {
    const map = this._ensureTab(tabId);
    const direct = [...map.values()].filter((f) => f.parentFrameId === frameId);
    if (!recursive) return direct.map((f) => ({ ...f }));
    const out = [];
    const visit = (parentId) => {
      for (const child of map.values()) {
        if (child.parentFrameId === parentId) {
          out.push({ ...child });
          visit(child.frameId);
        }
      }
    };
    visit(frameId);
    return out;
  }

  /**
   * Wait until a frame matching `predicate` appears/updates (e.g. by URL).
   * @param {number} tabId
   * @param {(frame: object) => boolean} predicate
   * @param {{ timeout?: number }} [options]
   */
  async waitForFrame(tabId, predicate, options = {}) {
    const timeout = options.timeout ?? 30000;
    const matches = (frame) => {
      const f = frame.frameId === 0 ? { ...frame, url: frame.url || '' } : frame;
      return predicate(f);
    };
    // Existing match wins immediately.
    for (const frame of this.frames(tabId)) {
      if (matches(frame)) return frame;
    }
    return new Promise((resolve, reject) => {
      let timer = null;
      let settled = false;
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        this.off('frameChanged', onChanged);
      };
      const finish = (error, value) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (error) reject(error);
        else resolve(value);
      };
      const onChanged = ({ tabId: id, frameId }) => {
        if (id !== tabId) return;
        const frame = this.frame(tabId, frameId);
        if (frame && matches(frame)) finish(null, { ...frame });
      };
      this.on('frameChanged', onChanged);
      timer = setTimeout(() => finish(new TimeoutError(`waitForFrame timed out after ${timeout}ms`)), timeout);
      if (typeof timer.unref === 'function') timer.unref();
    });
  }

  removeTab(tabId) {
    this._frames.delete(tabId);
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
    this._frames.clear();
    this.removeAllListeners();
  }
}

export default FrameManager;
