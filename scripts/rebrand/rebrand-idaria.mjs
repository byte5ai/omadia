#!/usr/bin/env node
/**
 * Codemod: rename the product omadia -> idaria in a git repository (ADR-0362).
 *
 *   node scripts/rebrand/rebrand-idaria.mjs <repo-root> [options]
 *
 * Options:
 *   --dry-run            report what would change, touch nothing
 *   --allow-dirty        run on a working tree with uncommitted changes
 *   --no-lockfiles       do not regenerate package-lock.json files
 *   --exceptions <file>  allowlist (default: rebrand-exceptions.json next to this file)
 *
 * What it does, in order:
 *   1. rewrites the content of every tracked text file (`git ls-files`),
 *      skipping binaries, symlinks and the allowlisted paths;
 *   2. renames every tracked file whose path contains the old brand (`git mv`);
 *   3. regenerates each tracked package-lock.json that still names the old
 *      brand (`npm install --package-lock-only --ignore-scripts`), because
 *      lockfiles are never text-replaced;
 *   4. prints the residual occurrences, grouped by the exception that keeps them.
 *
 * Mapping (see brand-rules.mjs): OMADIA -> IDARIA; Omadia inside an identifier
 * -> Idaria; every other occurrence -> idaria (the brand is lowercase in prose,
 * also at the start of a sentence). Deterministic and idempotent: a second run
 * changes nothing. Works on any git repo, so it is reused for the plugin repos.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import {
  DEFAULT_EXCEPTIONS_FILE,
  OLD_BRAND_RE,
  decodeText,
  loadExceptions,
  matchPathRule,
  rebrandText,
  stripAllowed,
  trackedFiles,
} from './brand-rules.mjs';

function parseArgs(argv) {
  const opts = { root: null, dryRun: false, allowDirty: false, lockfiles: true, exceptions: DEFAULT_EXCEPTIONS_FILE };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--allow-dirty') opts.allowDirty = true;
    else if (a === '--no-lockfiles') opts.lockfiles = false;
    else if (a === '--exceptions') opts.exceptions = path.resolve(argv[++i] ?? '');
    else if (a.startsWith('--')) throw new Error(`unknown option ${a}`);
    else if (opts.root === null) opts.root = path.resolve(a);
    else throw new Error(`unexpected argument ${a}`);
  }
  if (!opts.root) throw new Error('usage: rebrand-idaria.mjs <repo-root> [--dry-run] [--allow-dirty] [--no-lockfiles] [--exceptions <file>]');
  return opts;
}

function git(root, args) {
  return execFileSync('git', args, { cwd: root, maxBuffer: 256 * 1024 * 1024 }).toString('utf8');
}

function assertRepo(opts) {
  const top = git(opts.root, ['rev-parse', '--show-toplevel']).trim();
  if (path.resolve(top) !== opts.root) throw new Error(`${opts.root} is not a repository root (top level: ${top})`);
  if (!opts.allowDirty && !opts.dryRun && git(opts.root, ['status', '--porcelain', '--untracked-files=no']).trim()) {
    throw new Error('working tree has uncommitted changes; commit them or pass --allow-dirty');
  }
}

/** Step 1: content. Returns the number of rewritten files. */
function rewriteContents(opts, exceptions, files) {
  let changed = 0;
  for (const rel of files) {
    if (matchPathRule(exceptions, rel)) continue;
    const abs = path.join(opts.root, rel);
    const buf = readFileSync(abs);
    const text = decodeText(rel, buf);
    if (text === null || !OLD_BRAND_RE.test(text)) continue;
    const next = rebrandText(text, exceptions);
    if (next === text) continue;
    changed++;
    if (!opts.dryRun) writeFileSync(abs, next);
  }
  return changed;
}

/** Step 2: paths. Returns the list of [from, to] renames. */
function renamePaths(opts, exceptions, files) {
  const renames = [];
  for (const rel of files) {
    if (!OLD_BRAND_RE.test(rel) || matchPathRule(exceptions, rel)?.scope === 'frozen') continue;
    const next = rebrandText(rel, exceptions);
    if (next !== rel) renames.push([rel, next]);
  }
  const targets = new Set(renames.map(([, to]) => to));
  if (targets.size !== renames.length) throw new Error('two paths would be renamed to the same target');
  for (const [from, to] of renames) {
    if (existsSync(path.join(opts.root, to))) throw new Error(`rename target exists: ${to} (from ${from})`);
    if (opts.dryRun) continue;
    mkdirSync(path.dirname(path.join(opts.root, to)), { recursive: true });
    git(opts.root, ['mv', '--', from, to]);
  }
  return renames;
}

/** Step 3: lockfiles. Returns per-lockfile outcomes. */
function regenerateLockfiles(opts) {
  const outcomes = [];
  for (const rel of trackedFiles(opts.root).filter((f) => path.basename(f) === 'package-lock.json')) {
    const abs = path.join(opts.root, rel);
    const dir = path.dirname(abs);
    if (!OLD_BRAND_RE.test(readFileSync(abs, 'utf8'))) continue;
    if (!existsSync(path.join(dir, 'package.json'))) {
      outcomes.push({ rel, status: 'skipped: no package.json beside it' });
      continue;
    }
    if (opts.dryRun) {
      outcomes.push({ rel, status: 'would regenerate' });
      continue;
    }
    try {
      execFileSync('npm', ['install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund'], {
        cwd: dir,
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      const left = OLD_BRAND_RE.test(readFileSync(abs, 'utf8'));
      outcomes.push({ rel, status: left ? 'regenerated, old brand still present (external dependency?)' : 'regenerated' });
    } catch (err) {
      outcomes.push({ rel, status: `npm failed: ${String(err.stderr ?? err.message).trim().split('\n').slice(-3).join(' | ')}` });
    }
  }
  return outcomes;
}

/** Step 4: residual occurrences, grouped by the rule that keeps them. */
function residuals(opts, exceptions) {
  const groups = new Map();
  const add = (key, n) => groups.set(key, (groups.get(key) ?? 0) + n);
  for (const rel of trackedFiles(opts.root)) {
    const rule = matchPathRule(exceptions, rel);
    const buf = readFileSync(path.join(opts.root, rel));
    const text = decodeText(rel, buf);
    const count = text === null ? 0 : (text.match(/omadia/gi) ?? []).length;
    if (rule && count) {
      add(`path ${rule.glob} (${rule.scope})`, count);
      continue;
    }
    if (text !== null) {
      for (const t of exceptions.tokens) add(`token ${t.pattern}`, (text.match(t.re) ?? []).length);
      const kept = (text.match(/omadia/gi) ?? []).length
        - exceptions.tokens.reduce((n, t) => n + (text.match(t.re) ?? []).length, 0);
      const unexplained = stripAllowed(text, exceptions).join('\n').match(/omadia/gi)?.length ?? 0;
      add('keep-marker blocks', kept - unexplained);
      if (unexplained) add(`UNEXPLAINED in ${rel}`, unexplained);
    }
    if (!rule && OLD_BRAND_RE.test(stripAllowed(rel, exceptions).join('\n'))) add(`UNEXPLAINED path name ${rel}`, 1);
  }
  return [...groups].filter(([, n]) => n > 0).sort(([a], [b]) => a.localeCompare(b));
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  assertRepo(opts);
  const exceptions = loadExceptions(opts.exceptions);
  const files = trackedFiles(opts.root);
  const changed = rewriteContents(opts, exceptions, files);
  const renames = renamePaths(opts, exceptions, files);
  const locks = opts.lockfiles ? regenerateLockfiles(opts) : [];
  const verb = opts.dryRun ? 'would rewrite' : 'rewrote';
  console.log(`[rebrand] ${verb} ${changed} file(s), ${opts.dryRun ? 'would rename' : 'renamed'} ${renames.length} path(s)`);
  for (const [from, to] of renames) console.log(`  mv ${from} -> ${to}`);
  for (const l of locks) console.log(`  lockfile ${l.rel}: ${l.status}`);
  if (opts.dryRun) return;
  console.log('[rebrand] residual occurrences of the old brand:');
  for (const [key, n] of residuals(opts, exceptions)) console.log(`  ${String(n).padStart(6)}  ${key}`);
}

try {
  main();
} catch (err) {
  console.error(`[rebrand] ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
