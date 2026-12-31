/**
 * A small fake of the chrome.* extension APIs used by chrome-pw.
 *
 * It models events, tabs, webNavigation, webRequest and scripting so tests can
 * exercise Page/Browser/NetworkTracker without a real browser. The scripting
 * fake actually executes the injected function in the current jsdom document.
 */

export function createEvent() {
  const listeners = new Map();
  return {
    addListener(fn, filter) {
      if (!listeners.has(fn)) listeners.set(fn, []);
      listeners.get(fn).push(filter);
    },
    removeListener(fn) {
      listeners.delete(fn);
    },
    hasListener(fn) {
      return listeners.has(fn);
    },
    listenerCount() {
      return listeners.size;
    },
    _emit(...args) {
      for (const fn of [...listeners.keys()]) fn(...args);
    },
  };
}

export function createFakeChrome(options = {}) {
  const state = {
    tabs: new Map(),
    nextTabId: 1,
  };

  const events = {
    tabRemoved: createEvent(),
    tabUpdated: createEvent(),
    wnCommitted: createEvent(),
    wnCompleted: createEvent(),
    wnDCL: createEvent(),
    wnError: createEvent(),
    wrBefore: createEvent(),
    wrResponseStarted: createEvent(),
    wrCompleted: createEvent(),
    wrError: createEvent(),
  };

  /** When true, tabs.update does not automatically fire navigation events. */
  let manualNavigation = false;

  const fake = {
    state,
    events,
    calls: [],

    tabs: {
      onRemoved: events.tabRemoved,
      onUpdated: events.tabUpdated,
      async query() {
        return [...state.tabs.values()].map((t) => ({ ...t }));
      },
      async get(tabId) {
        const tab = state.tabs.get(tabId);
        if (!tab) throw new Error(`No tab with id: ${tabId}.`);
        return { ...tab };
      },
      async create({ url = 'about:blank', active = true } = {}) {
        const id = state.nextTabId++;
        const tab = { id, url, active, windowId: 1, pendingUrl: undefined };
        state.tabs.set(id, tab);
        fake.calls.push(['tabs.create', url]);
        return { ...tab };
      },
      async update(tabId, props = {}) {
        const tab = state.tabs.get(tabId);
        if (!tab) throw new Error(`No tab with id: ${tabId}.`);
        fake.calls.push(['tabs.update', tabId, props]);
        if (props.active !== undefined) tab.active = props.active;
        if (props.url !== undefined && !manualNavigation) {
          tab.url = props.url;
          tab.pendingUrl = undefined;
          // Simulate a navigation completing on the next tick.
          queueMicrotask(() => {
            events.wnCommitted._emit({ tabId, frameId: 0, url: props.url });
            events.wnDCL._emit({ tabId, frameId: 0, url: props.url });
            events.wnCompleted._emit({ tabId, frameId: 0, url: props.url });
            events.tabUpdated._emit(tabId, { status: 'complete', url: props.url }, { ...tab });
          });
        }
        return { ...tab };
      },
      async reload(tabId) {
        const tab = state.tabs.get(tabId);
        if (!tab) throw new Error(`No tab with id: ${tabId}.`);
        fake.calls.push(['tabs.reload', tabId]);
        if (!manualNavigation) {
          queueMicrotask(() => {
            events.wnCommitted._emit({ tabId, frameId: 0, url: tab.url });
            events.wnDCL._emit({ tabId, frameId: 0, url: tab.url });
            events.wnCompleted._emit({ tabId, frameId: 0, url: tab.url });
          });
        }
      },
      async remove(tabId) {
        const tab = state.tabs.get(tabId);
        if (!tab) throw new Error(`No tab with id: ${tabId}.`);
        state.tabs.delete(tabId);
        fake.calls.push(['tabs.remove', tabId]);
        events.tabRemoved._emit(tabId, { windowId: 1, isWindowClosing: false });
      },
      async captureVisibleTab() {
        return 'data:image/png;base64,AAAA';
      },
    },

    windows: {
      async update(windowId, props) {
        fake.calls.push(['windows.update', windowId, props]);
        return { id: windowId, ...props };
      },
    },

    webNavigation: {
      onCommitted: events.wnCommitted,
      onCompleted: events.wnCompleted,
      onDOMContentLoaded: events.wnDCL,
      onErrorOccurred: events.wnError,
      onFrameNavigated: events.wnCommitted,
    },

    webRequest: {
      onBeforeRequest: events.wrBefore,
      onResponseStarted: events.wrResponseStarted,
      onCompleted: events.wrCompleted,
      onErrorOccurred: events.wrError,
    },

    scripting: {
      async executeScript({ target, func, args }) {
        fake.calls.push(['scripting.executeScript', target, args?.[0]]);
        const frameId = target.frameIds?.[0] ?? 0;
        const doc = fake.frameDocs?.get(frameId);
        if (doc) {
          // Temporarily expose this frame's document as the global document and
          // window so the injected function operates on the right DOM.
          const previousDoc = globalThis.document;
          const previousWindow = globalThis.window;
          const previousLocation = globalThis.location;
          globalThis.document = doc;
          globalThis.window = previousWindow && previousWindow.__frameWindows?.[frameId] ? previousWindow.__frameWindows[frameId] : previousWindow;
          try {
            const result = await func(...(args ?? []));
            return [{ frameId, result }];
          } finally {
            globalThis.document = previousDoc;
            globalThis.window = previousWindow;
            globalThis.location = previousLocation;
          }
        }
        const result = await func(...(args ?? []));
        return [{ frameId, result }];
      },
    },
    frameDocs: null,

    cookies: {
      async getAll(details) {
        return fake.cookiesStore.filter((c) => !details?.url || c.url?.startsWith(new URL(details.url).origin));
      },
      async set(details) {
        fake.cookiesStore.push(details);
        return details;
      },
      async remove(details) {
        fake.cookiesStore = fake.cookiesStore.filter((c) => !(c.name === details.name && c.url === details.url));
        return true;
      },
    },
    cookiesStore: [],

    // Optional chrome.userScripts fake. Off by default: tests that need it set
    // fake.userScriptsEnabled = true (or override the methods).
    userScripts: {
      async getScripts() {
        if (!fake.userScriptsEnabled) throw new Error('User Scripts API is not enabled for this extension');
        return [];
      },
      async execute({ target, js, world }) {
        if (!fake.userScriptsEnabled) throw new Error('User Scripts API is not enabled for this extension');
        fake.calls.push(['userScripts.execute', target, world, js?.[0]?.code]);
        // Evaluate the raw code in the fake page through a Function, mirroring
        // the completion-value semantics of userScripts.execute.
        // eslint-disable-next-line no-new-func
        const value = await new Function(`return (${js?.[0]?.code ?? 'undefined'});`)();
        return [{ frameId: target.frameIds?.[0] ?? 0, result: value }];
      },
    },
    userScriptsEnabled: false,

    // declarativeNetRequest fake: session rules only
    declarativeNetRequest: {
      async getSessionRules() {
        return fake.sessionRules.map((r) => JSON.parse(JSON.stringify(r)));
      },
      async updateSessionRules({ removeRuleIds = [], addRules = [] }) {
        const remove = new Set(removeRuleIds);
        fake.sessionRules = fake.sessionRules.filter((r) => !remove.has(r.id));
        for (const rule of addRules) fake.sessionRules.push(JSON.parse(JSON.stringify(rule)));
        fake.calls.push(['dnr.updateSessionRules', { removeRuleIds, addRules }]);
      },
    },
    sessionRules: [],

    // Test controls
    setManualNavigation(value) {
      manualNavigation = value;
    },
    emitFrameCommitted({ tabId, frameId, url, parentFrameId = 0 }) {
      events.wnCommitted._emit({ tabId, frameId, url, parentFrameId, documentId: `doc-${frameId}` });
    },
    emitFrameError({ tabId, frameId, url }) {
      events.wnError._emit({ tabId, frameId, url, error: 'net::ERR_ABORTED' });
    },
    emitWebRequest(kind, details) {
      const map = {
        request: events.wrBefore,
        response: events.wrResponseStarted,
        completed: events.wrCompleted,
        error: events.wrError,
      };
      map[kind]?._emit(details);
    },
  };

  return fake;
}
