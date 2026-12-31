#!/usr/bin/env node
/**
 * Install (or print) the native messaging host manifest and MCP client config.
 *
 * Usage:
 *   npm run install-mcp                 # install native host manifest for Chrome (user-level)
 *   npm run install-mcp -- --dry-run    # print what would be written
 *   npm run install-mcp -- --print-config   # print MCP client JSON only
 *   npm run install-mcp -- --uninstall
 *
 * Chrome looks for native messaging manifests in a per-browser directory:
 *   Chrome:                 ~/Library/Application Support/Google/Chrome/NativeMessagingHosts/   (macOS)
 *   Chrome for Testing:     ~/Library/Application Support/Google/Chrome for Testing/NativeMessagingHosts/
 *   Chrome (Linux):         ~/.config/google-chrome/NativeMessagingHosts/
 *   Chrome (Windows):       HKCU\Software\Google\Chrome\NativeMessagingHosts\com.chromepw.bridge (registry)
 *
 * The extension id is derived from the unpacked extension path: SHA-256 of the
 * absolute path, first 32 hex chars mapped to a-p. The default extension path
 * is examples/extension; if you load it from a different path, pass --ext-id or
 * --ext-path explicitly. Run `npm run ext:prepare` first so the extension has
 * the synced library in its vendor/ directory.
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import os from 'node:os';

const HOST_NAME = 'com.chromepw.bridge';
const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..');
const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const value = (name, fallback) => {
  const i = args.indexOf(name);
  return i !== -1 && args[i + 1] ? args[i + 1] : fallback;
};

// Chrome derives the unpacked extension id from the REAL path (symlinks resolved).
// The loadable unpacked extension lives under examples/extension.
let extPath = resolve(value('--ext-path', resolve(repoRoot, 'examples', 'extension')));
try {
  extPath = realpathSync(extPath);
} catch {
  /* keep resolved path if the directory does not exist yet */
}
const extId = value('--ext-id', computeExtensionId(extPath));
const nativeHostPath = resolve(repoRoot, 'mcp', 'native-host.js');

function computeExtensionId(path) {
  const hash = createHash('sha256').update(path).digest('hex').slice(0, 32);
  return [...hash].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('');
}

function nativeHostDirs() {
  const platform = process.platform;
  const home = os.homedir();
  if (platform === 'darwin') {
    return [
      join(home, 'Library', 'Application Support', 'Google', 'Chrome', 'NativeMessagingHosts'),
      join(home, 'Library', 'Application Support', 'Google', 'Chrome for Testing', 'NativeMessagingHosts'),
    ];
  }
  if (platform === 'linux') {
    return [
      join(home, '.config', 'google-chrome', 'NativeMessagingHosts'),
      join(home, '.config', 'chromium', 'NativeMessagingHosts'),
      join(home, '.config', 'google-chrome-for-testing', 'NativeMessagingHosts'),
    ];
  }
  if (platform === 'win32') {
    return []; // registry-based; handled separately below
  }
  return [];
}

const manifest = {
  name: HOST_NAME,
  description: 'chrome-pw MCP bridge native host',
  path: nativeHostPath,
  type: 'stdio',
  allowed_origins: [`chrome-extension://${extId}/`],
};
const manifestJson = JSON.stringify(manifest, null, 2) + '\n';

const mcpServerPath = resolve(repoRoot, 'mcp', 'server.js');
const clientConfig = {
  mcpServers: {
    'chrome-pw': {
      command: process.execPath,
      args: [mcpServerPath],
      env: {},
    },
  },
};

if (flag('--print-config')) {
  console.log(JSON.stringify(clientConfig, null, 2));
  process.exit(0);
}

console.log(`extension path : ${extPath}`);
console.log(`extension id   : ${extId}`);
console.log(`native host    : ${nativeHostPath}`);
console.log(`host manifest  : ${HOST_NAME}.json`);

if (flag('--dry-run')) {
  console.log('\n--- native host manifest ---');
  console.log(manifestJson);
  console.log('--- MCP client config ---');
  console.log(JSON.stringify(clientConfig, null, 2));
  process.exit(0);
}

const dirs = nativeHostDirs();
if (process.platform === 'win32') {
  console.error('Windows: write the manifest JSON above and register it with reg add, e.g.:');
  console.error(`  reg add "HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${HOST_NAME}" /ve /t REG_SZ /d "<path-to-manifest>" /f`);
  process.exit(1);
}
if (dirs.length === 0) {
  console.error(`Unsupported platform: ${process.platform}. Write the manifest to your browser's NativeMessagingHosts directory.`);
  process.exit(1);
}

let changed = 0;
for (const dir of dirs) {
  const target = join(dir, `${HOST_NAME}.json`);
  if (flag('--uninstall')) {
    if (existsSync(target)) {
      unlinkSync(target);
      console.log(`removed ${target}`);
      changed++;
    }
    continue;
  }
  try {
    mkdirSync(dir, { recursive: true });
    const previous = existsSync(target) ? readFileSync(target, 'utf8') : null;
    if (previous !== manifestJson) {
      writeFileSync(target, manifestJson);
      console.log(`wrote ${target}`);
      changed++;
    } else {
      console.log(`unchanged ${target}`);
    }
  } catch (error) {
    // Chrome and Chrome for Testing live in separate directories; a failure to
    // write one (e.g. a sandboxed environment or no regular Chrome installed)
    // should not prevent the other from being installed.
    console.warn(`skipped ${target}: ${error.code ?? error.message}`);
  }
}

if (!flag('--uninstall')) {
  console.log('\nMCP client config (add to Claude Desktop / Cursor / etc.):');
  console.log(JSON.stringify(clientConfig, null, 2));
  console.log('\nNext steps:');
  console.log('  1. Run `npm run ext:prepare`, load examples/extension as an unpacked extension, and restart Chrome.');
  console.log('  2. Open the extension side panel → “MCP 桥” tab → 启用桥接.');
  console.log('  3. Add the MCP client config above to your MCP client and start a session.');
  console.log('  Note: Chrome for Testing and regular Chrome have separate NativeMessagingHosts directories; both were written.');
}
if (changed === 0 && !flag('--uninstall')) console.log('Nothing changed.');
