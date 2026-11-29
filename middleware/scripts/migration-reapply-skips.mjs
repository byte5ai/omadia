#!/usr/bin/env node
/**
 * Which migration files cannot be re-applied once a later file renamed a
 * column they name.
 *
 * THE PROBLEM
 * -----------
 * The runners apply each file once (filename ledger). Two places apply files
 * a second time anyway, to prove idempotency: the CI schema job's re-apply
 * pass and `test/mcpRegistrySchema.pg.test.ts`. A file that created an index
 * on a column a later migration renamed fails there (`column ... does not
 * exist`), and applied files are never edited (ADR-0362 renamed brand-named
 * columns this way).
 *
 * THE RULE
 * --------
 * A rename migration declares each rename on a comment line:
 *
 *   -- renames-column: <table>.<old> <new>
 *
 * Every file of the same directory that sorts before the declaring file and
 * names `<old>` as a whole word is superseded: it is skipped on re-apply.
 * A new rename only needs its declaration; no list to maintain.
 *
 *   node scripts/migration-reapply-skips.mjs <migrations-dir>...
 *
 * prints the superseded files, one path per line, as given plus file name.
 */
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DECLARATION = /^--\s*renames-column:\s*([a-z_][a-z0-9_]*)\.([a-z_][a-z0-9_]*)\s+([a-z_][a-z0-9_]*)\s*$/gim;

/** Superseded file names (not paths) of one migrations directory, sorted. */
export function supersededMigrations(dir) {
  const files = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
  const texts = new Map(files.map((f) => [f, readFileSync(path.join(dir, f), 'utf8')]));
  const superseded = new Set();
  for (const [declaring, text] of texts) {
    for (const [, , oldName] of text.matchAll(DECLARATION)) {
      const word = new RegExp(`\\b${oldName}\\b`, 'i');
      for (const f of files) {
        if (f < declaring && word.test(texts.get(f))) superseded.add(f);
      }
    }
  }
  return [...superseded].sort();
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  for (const dir of process.argv.slice(2)) {
    for (const f of supersededMigrations(dir)) console.log(path.join(dir, f));
  }
}
