/**
 * Capability registry for chrome-pw.
 *
 * Every public API is listed here with its honest support status:
 *   supported   - behaves as documented
 *   degraded    - works, but with a documented behavioural difference (e.g. synthetic events)
 *   planned     - on the roadmap, not implemented yet
 *   unsupported - cannot be done without CDP; will throw UnsupportedError
 *
 * CAPABILITIES.md is generated from this file by `npm run check`.
 */

export const VERSION = '0.1.0';

export const STATUS = Object.freeze({
  SUPPORTED: 'supported',
  DEGRADED: 'degraded',
  PLANNED: 'planned',
  UNSUPPORTED: 'unsupported',
});

const entry = (id, status, note) => ({ id, status, note });

export const capabilities = [
  // --- Browser / session ---
  entry('browser.attach', STATUS.SUPPORTED, 'Connect to existing tabs; no debugger permission required'),
  entry('browser.pages', STATUS.SUPPORTED, 'List page objects for tabs'),
  entry('browser.newPage', STATUS.SUPPORTED, 'Create a new tab and return a Page'),
  entry('browser.close', STATUS.UNSUPPORTED, 'Never closes the user browser; only disconnects the library'),
  entry('browser.newContext', STATUS.UNSUPPORTED, 'Extensions share one browser profile'),

  // --- Page navigation ---
  entry('page.goto', STATUS.SUPPORTED, 'tabs.update + webNavigation lifecycle; networkidle is approximate'),
  entry('page.reload', STATUS.SUPPORTED, 'tabs.reload'),
  entry('page.goBack', STATUS.SUPPORTED, 'history.back() via injected script'),
  entry('page.goForward', STATUS.SUPPORTED, 'history.forward() via injected script'),
  entry('page.close', STATUS.SUPPORTED, 'chrome.tabs.remove'),

  // --- Page content & evaluation ---
  entry('page.url', STATUS.SUPPORTED, 'Read from tab/executed script'),
  entry('page.title', STATUS.SUPPORTED, 'document.title'),
  entry('page.content', STATUS.SUPPORTED, 'document.documentElement.outerHTML'),
  entry('page.evaluate', STATUS.SUPPORTED, 'Function form always; string form via optional chrome.userScripts (needs user toggle)'),
  entry('page.screenshot', STATUS.DEGRADED, 'Visible area via captureVisibleTab; fullPage scroll+stitch is experimental'),
  entry('page.cookies', STATUS.SUPPORTED, 'chrome.cookies'),
  entry('page.setRequestInterception', STATUS.UNSUPPORTED, 'No CDP Fetch domain; use requestRules() (DNR rules) instead'),
  entry('page.route', STATUS.UNSUPPORTED, 'Declarative DNR rules cannot replace dynamic route handlers; use requestRules()'),
  entry('page.pdf', STATUS.UNSUPPORTED, 'No extension API equivalent'),

  // --- Locator ---
  entry('locator.click', STATUS.DEGRADED, 'Synthetic click: isTrusted === false'),
  entry('locator.fill', STATUS.DEGRADED, 'Native setter + input/change events'),
  entry('locator.type', STATUS.DEGRADED, 'Synthetic keyboard events'),
  entry('locator.textContent', STATUS.SUPPORTED, 'Read-only DOM text'),
  entry('locator.waitFor', STATUS.SUPPORTED, 'MutationObserver + polling with timeout'),

  // --- Events ---
  entry('page.on.console', STATUS.DEGRADED, 'Monitor injection + polling; pre-injection logs can be missed'),
  entry('page.on.pageerror', STATUS.DEGRADED, 'Monitor injection + polling'),
  entry('page.on.request', STATUS.SUPPORTED, 'Read-only webRequest metadata; no response body'),
  entry('page.on.response', STATUS.SUPPORTED, 'Read-only webRequest metadata; no response body'),
  entry('page.on.close', STATUS.SUPPORTED, 'tabs.onRemoved'),
  entry('page.screenshot.fullPage', STATUS.DEGRADED, 'Scroll + captureVisibleTab + canvas stitch; fixed/sticky repeat, slow, PNG only, not in SW'),

  // --- AI tool layer ---
  entry('ai.snapshot', STATUS.SUPPORTED, 'Accessibility-style semantic tree with refs'),
  entry('ai.listTools', STATUS.SUPPORTED, 'MCP-shaped tool descriptions with JSON Schema'),
  entry('ai.callTool', STATUS.SUPPORTED, 'Dispatch a tool call by name'),

  // --- Network body & interception ---
  entry('page.evaluate.string', STATUS.DEGRADED, 'String eval needs chrome.userScripts + user-enabled "Allow user scripts" (Chrome 138+) / Developer Mode (<138); Chrome 135+ for execute()'),
  entry('frames.frames', STATUS.SUPPORTED, 'webNavigation frame topology per tab'),
  entry('frames.frame', STATUS.SUPPORTED, 'by frameId / URL / name (name best effort)'),
  entry('frames.locator', STATUS.SUPPORTED, 'executeScript frameIds target'),
  entry('frames.evaluate', STATUS.SUPPORTED, 'MAIN world of the target frame'),
  entry('frames.snapshot', STATUS.SUPPORTED, 'snapshot of the frame document'),
  entry('frames.waitForFrame', STATUS.SUPPORTED, 'wait until a frame matching URL appears'),
  entry('network.responseBody', STATUS.UNSUPPORTED, 'webRequest does not expose response bodies'),
  entry('network.requestAbort', STATUS.UNSUPPORTED, 'MV3 webRequest blocking removed; use requestRules().block()'),
  entry('page.requestRules.block', STATUS.SUPPORTED, 'DNR session rule scoped to the tab; declarative, not dynamic'),
  entry('page.requestRules.redirect', STATUS.SUPPORTED, 'DNR redirect rule (url -> redirectUrl)'),
  entry('page.requestRules.modifyHeaders', STATUS.SUPPORTED, 'DNR modifyHeaders for request/response headers (Chrome header whitelist applies)'),
];

const byId = new Map(capabilities.map((c) => [c.id, c]));

/** Get the support status of a capability id. */
export function getCapability(id) {
  return byId.get(id);
}

/** Throw if a capability is explicitly unsupported. */
export function assertSupported(id) {
  const cap = byId.get(id);
  if (cap && cap.status === STATUS.UNSUPPORTED) {
    const error = new Error(`Unsupported capability: ${id} (${cap.note})`);
    error.name = 'UnsupportedError';
    error.code = 'UNSUPPORTED';
    throw error;
  }
  return cap;
}
