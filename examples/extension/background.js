/**
 * MV3 service worker for the chrome-pw demo.
 *
 * Responsibilities:
 *  - wire the toolbar button to the side panel
 *  - host the optional MCP bridge (native messaging) when the user enables it
 *
 * Note the manifest has NO "debugger" permission.
 */

import { syncBridgeFromStorage, disconnectBridge, isBridgeConnected } from './vendor/chrome-pw/src/ai/bridge.js';

chrome.runtime.onInstalled.addListener(() => {
  chrome.sidePanel
    .setPanelBehavior({ openPanelOnActionClick: true })
    .catch((error) => console.error('[chrome-pw] setPanelBehavior failed', error));
  // If the user had enabled the MCP bridge before an update, reconnect.
  syncBridgeFromStorage().catch(() => {});
});

chrome.runtime.onStartup?.addListener(() => {
  chrome.sidePanel
    .setPanelBehavior({ openPanelOnActionClick: true })
    .catch(() => {});
  syncBridgeFromStorage().catch(() => {});
});

// No top-level native port: connectNative() only runs after the user enables
// the bridge (storage flag), so users without the native host see no errors.


// The service worker is the ONLY place that owns the native-messaging port.
// The side panel (and any other extension page) controls it through messages,
// so there is never more than one bridge connection.
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || message.type !== 'chrome-pw:bridge') return false;
  const reply = (payload) => sendResponse(payload);
  (async () => {
    try {
      if (message.action === 'enable') {
        await chrome.storage.local.set({ bridgeEnabled: true });
        await syncBridgeFromStorage();
        // Give the native port a moment to connect before reporting.
        await new Promise((r) => setTimeout(r, 500));
      } else if (message.action === 'disable') {
        await chrome.storage.local.set({ bridgeEnabled: false });
        disconnectBridge();
      } else if (message.action === 'status') {
        const stored = await chrome.storage.local.get('bridgeEnabled').catch(() => ({}));
        reply({ enabled: Boolean(stored.bridgeEnabled), connected: isBridgeConnected() });
        return;
      }
      const stored = await chrome.storage.local.get('bridgeEnabled').catch(() => ({}));
      reply({ enabled: Boolean(stored.bridgeEnabled), connected: isBridgeConnected() });
    } catch (error) {
      reply({ error: error?.message ?? String(error) });
    }
  })();
  return true; // keep the message channel open for the async response
});

// React to changes made from anywhere (e.g. devtools setting the storage flag).
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.bridgeEnabled) {
    syncBridgeFromStorage().catch(() => {});
  }
});
