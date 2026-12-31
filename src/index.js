/**
 * chrome-pw public entry point.
 *
 *   import { attach } from 'chrome-pw';
 *   const browser = await attach();
 *   const page = await browser.newPage('https://example.com');
 *   await page.locator('input[name=q]').fill('hello');
 *   await page.locator('button').click();
 *
 * No chrome.debugger permission is used anywhere in this library.
 */

export { Browser, Browser as ChromiumBrowser } from './browser.js';
export { Page } from './page.js';
export { Locator, ElementHandle } from './locator.js';
export { Executor } from './executor.js';
export { NetworkTracker } from './network.js';
export { RequestRules } from './request-rules.js';
export { planCaptures, fullPagePlan, stitchCaptures } from './fullpage.js';
export { EventEmitter } from './events.js';
export {
  ChromePwError,
  TimeoutError,
  UnsupportedError,
  StaleRefError,
  TargetClosedError,
  ActionabilityError,
  toError,
} from './errors.js';
export {
  capabilities,
  getCapability,
  assertSupported,
  STATUS,
  VERSION,
} from './capabilities.js';

import { Browser } from './browser.js';
import { Page } from './page.js';
import { Locator } from './locator.js';
import { Executor } from './executor.js';

// Wire the Locator class without creating a circular import between page.js
// and locator.js.
Page.Locator = Locator;

/** Connect to the running Chrome. Alias of Browser.attach. */
export async function attach(options = {}) {
  return Browser.attach(options);
}

/**
 * Playwright-like namespace for callers that prefer `chromium.attach()`.
 * There is no launch(): the library attaches to the user's browser.
 */
export const chromium = {
  attach,
  async launch() {
    const { UnsupportedError } = await import('./errors.js');
    throw new UnsupportedError('chromium.launch', 'chrome-pw attaches to the running browser; it cannot launch one');
  },
};

export { Executor as _internalExecutor };
