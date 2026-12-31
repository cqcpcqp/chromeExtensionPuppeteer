/**
 * Check the capability registry against CAPABILITIES.md.
 *
 * - Validates that every registered capability has a valid status.
 * - Verifies every capability id appears somewhere in CAPABILITIES.md.
 * - Prints a summary table so docs and code can be compared.
 *
 * Exit code 1 when an id is missing from the docs or a status is invalid.
 */
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { capabilities, STATUS, getCapability } from '../src/capabilities.js';

const here = dirname(fileURLToPath(import.meta.url));
const docsPath = join(here, '..', 'CAPABILITIES.md');

const valid = new Set(Object.values(STATUS));
const problems = [];

for (const cap of capabilities) {
  if (!valid.has(cap.status)) problems.push(`invalid status for ${cap.id}: ${cap.status}`);
  if (!cap.note || !cap.note.trim()) problems.push(`empty note for ${cap.id}`);
  if (getCapability(cap.id) !== cap) problems.push(`duplicate capability id: ${cap.id}`);
}

let docs = '';
try {
  docs = await readFile(docsPath, 'utf8');
} catch {
  problems.push('CAPABILITIES.md not found');
}

if (docs) {
  for (const cap of capabilities) {
    // cap ids are written in docs as the API path without the capability prefix (e.g. page.goto -> `goto`),
    // so check the longest dotted suffix, then the last segment.
    const parts = cap.id.split('.');
    const candidates = [cap.id, parts.slice(1).join('.'), parts[parts.length - 1]];
    if (!candidates.some((c) => c && docs.includes(c))) {
      problems.push(`CAPABILITIES.md does not mention: ${cap.id}`);
    }
  }
}

const counts = {};
for (const cap of capabilities) counts[cap.status] = (counts[cap.status] ?? 0) + 1;

console.log('Capability summary:');
for (const status of Object.values(STATUS)) {
  console.log(`  ${status.padEnd(11)} ${counts[status] ?? 0}`);
}

if (problems.length) {
  console.error('\nProblems:');
  for (const p of problems) console.error('  - ' + p);
  process.exitCode = 1;
} else {
  console.log('\nCAPABILITIES.md is consistent with src/capabilities.js');
}
