#!/usr/bin/env node
/**
 * Sync the library into the demo extension.
 *
 * The demo extension (examples/extension) is loaded as an unpacked Chrome
 * extension, so every module it imports must live inside the extension root.
 * Chrome cannot import files outside that root, and this repo has no bundler.
 * This script copies the needed library files into examples/extension/vendor:
 *
 *   src/**                -> examples/extension/vendor/chrome-pw/src/**
 *   mcp/framing.js        -> examples/extension/vendor/chrome-pw/mcp/framing.js
 *
 * The vendor directory is generated and gitignored. Run this after changing
 * anything under src/ or mcp/framing.js:
 *
 *   npm run ext:prepare
 *
 * The smoke scripts call it automatically.
 */
import { cpSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(here, '..');
export const EXTENSION_DIR = join(REPO_ROOT, 'examples', 'extension');
export const VENDOR_DIR = join(EXTENSION_DIR, 'vendor', 'chrome-pw');

export function prepareExtension(options = {}) {
  const quiet = options.quiet ?? false;
  const srcDir = join(REPO_ROOT, 'src');
  const framingSrc = join(REPO_ROOT, 'mcp', 'framing.js');
  if (!existsSync(srcDir)) throw new Error(`Library source not found: ${srcDir}`);
  if (!existsSync(framingSrc)) throw new Error(`MCP framing module not found: ${framingSrc}`);

  rmSync(VENDOR_DIR, { recursive: true, force: true });
  mkdirSync(join(VENDOR_DIR, 'mcp'), { recursive: true });
  cpSync(srcDir, join(VENDOR_DIR, 'src'), { recursive: true });
  cpSync(framingSrc, join(VENDOR_DIR, 'mcp', 'framing.js'));
  if (!quiet) {
    console.log(`Synced library -> ${VENDOR_DIR}`);
    console.log('Now load examples/extension as an unpacked extension (chrome://extensions).');
  }
  return VENDOR_DIR;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) prepareExtension();
