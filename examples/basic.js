/**
 * Example: drive a page with chrome-pw from an extension page / service worker.
 *
 * This file is reference code (not bundled by the extension). Copy the pattern
 * into your own extension, importing from 'chrome-pw' (or ./src/index.js).
 *
 * No chrome.debugger permission is required.
 */
import { attach } from '../src/index.js';

export async function main() {
  const browser = await attach();

  // Operate on the user's active tab instead of opening a new one:
  const [active] = await browser.pages();
  const page = active ?? (await browser.newPage('https://example.com'));

  await page.goto('https://example.com/', { waitUntil: 'load' });
  console.log('title:', await page.title());
  console.log('url:', await page.url());

  // Playwright-style locators with auto-waiting:
  await page.locator('input[name="q"]').fill('chrome-pw');
  await page.locator('button[type="submit"]').click();

  // Read content:
  console.log(await page.locator('#result').innerText());

  // Evaluate a function in the page's MAIN world:
  const count = await page.evaluate(() => document.querySelectorAll('a').length);
  console.log('links:', count);

  // Read-only network metadata; response bodies are not available without CDP.
  page.on('response', (response) => {
    console.log('response:', response.status(), response.url());
  });

  // Visible-area screenshot only (degraded vs Playwright's full page):
  // const shot = await page.screenshot();

  // The user's browser stays open; this only detaches the library.
  await browser.disconnect();
}
