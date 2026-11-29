#!/usr/bin/env node
/**
 * The old product name stays gone (ADR-0362).
 *
 * THE RISK
 * --------
 * The product was renamed omadia -> idaria as a hard cut: no alias env vars,
 * cookies, headers or package names. A branch cut before the rename, a
 * copy-pasted snippet or a plugin template brings the old name back, and with
 * no alias layer a stray `OMADIA_*` env var or `@omadia/*` import is not
 * cosmetic: it is silently ignored or fails to resolve.
 *
 * THE RULE
 * --------
 * No tracked file contains "omadia" (any casing) in its content or its path,
 * except what `scripts/rebrand/rebrand-exceptions.json` allows, each entry
 * with its reason: repo names that are not renamed yet, cryptographic domain
 * separators of stored data, applied migration files, the rename ADR, the
 * codemod and this gate. Lines between `rebrand-keep:start` and
 * `rebrand-keep:end` markers are allowed too (the CHANGELOG entry of the
 * rename). Binary files are not inspected; brand artwork is tracked in the
 * handoff doc instead.
 *
 * Fix a hit by re-running the codemod, not by hand:
 *   node scripts/rebrand/rebrand-idaria.mjs . --allow-dirty
 *
 *   node scripts/check-no-old-brand.mjs
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  OLD_BRAND_RE,
  decodeText,
  loadExceptions,
  matchPathRule,
  stripAllowed,
  trackedFiles,
} from '../../scripts/rebrand/brand-rules.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const MAX_REPORTED = 200;

function findHits(exceptions) {
  const hits = [];
  for (const rel of trackedFiles(repoRoot)) {
    const rule = matchPathRule(exceptions, rel);
    if (rule?.scope === 'frozen') continue;
    if (OLD_BRAND_RE.test(stripAllowed(rel, exceptions).join(''))) {
      hits.push(`${rel}: old brand in the path`);
    }
    const text = decodeText(rel, readFileSync(path.join(repoRoot, rel)));
    if (text === null || !OLD_BRAND_RE.test(text)) continue;
    const original = text.split('\n');
    stripAllowed(text, exceptions).forEach((line, i) => {
      if (OLD_BRAND_RE.test(line)) hits.push(`${rel}:${i + 1}: ${original[i].trim().slice(0, 160)}`);
    });
  }
  return hits;
}

function main() {
  const hits = findHits(loadExceptions());
  if (hits.length === 0) {
    console.log('✓ old brand gate: no tracked file names the old product outside the allowlist');
    return;
  }
  for (const h of hits.slice(0, MAX_REPORTED)) console.error(`✗ ${h}`);
  if (hits.length > MAX_REPORTED) console.error(`… and ${hits.length - MAX_REPORTED} more`);
  console.error(
    `\n${hits.length} occurrence(s) of the old product name (ADR-0362). Re-run ` +
      '`node scripts/rebrand/rebrand-idaria.mjs . --allow-dirty` from the repo root, or add an ' +
      'entry with a reason to scripts/rebrand/rebrand-exceptions.json if the old name must stay.',
  );
  process.exit(1);
}

main();
