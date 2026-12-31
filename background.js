/**
 * MV3 service worker for the chrome-pw demo.
 *
 * Intentionally tiny: the library is imported by the side panel directly, and
 * this worker only wires the toolbar button to the side panel. Note the
 * manifest has NO "debugger" permission.
 */

chrome.runtime.onInstalled.addListener(() => {
  chrome.sidePanel
    .setPanelBehavior({ openPanelOnActionClick: true })
    .catch((error) => console.error('[chrome-pw] setPanelBehavior failed', error));
});

chrome.runtime.onStartup?.addListener(() => {
  chrome.sidePanel
    .setPanelBehavior({ openPanelOnActionClick: true })
    .catch(() => {});
});
