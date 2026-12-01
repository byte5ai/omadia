#!/usr/bin/env node
// Checks out the operator UI (byte5ai/idaria-admin) into ./web-ui at the commit
// this core commit pins in admin-ui.json (ADR 0364). The layout matches what
// release CI builds: docker-compose.build.yaml (context ./web-ui), the desktop
// shell (desktop/scripts/stage-runtime.mjs, desktop/src/paths.ts) and
// electron-builder.yml all read ./web-ui.
//
// Usage (from anywhere inside the repository):
//   node scripts/admin-ui-checkout.mjs              # clone or fetch, check out the pin
//   node scripts/admin-ui-checkout.mjs --ref <x>    # a branch, tag or sha instead
//
// The checkout is detached. A ./web-ui with uncommitted changes is never
// touched; commit or stash there first. While the admin repository is private
// the clone needs GitHub access (SSH key or gh-configured HTTPS credentials).
// IDARIA_ADMIN_REMOTE overrides the clone URL (e.g. a local mirror).
//
// Plain Node, no dependencies.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PIN_FILE = path.join(REPO_ROOT, 'admin-ui.json');
const TARGET = path.join(REPO_ROOT, 'web-ui');
const REPOSITORY_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SHA_PATTERN = /^[0-9a-f]{40}$/;
const REF_PATTERN = /^[A-Za-z0-9._/-]+$/;

function fail(message) {
  console.error(`[admin-ui-checkout] ${message}`);
  process.exit(1);
}

function git(args, options = {}) {
  return execFileSync('git', args, {
    encoding: 'utf8',
    stdio: options.inherit ? 'inherit' : ['ignore', 'pipe', 'pipe'],
    cwd: options.cwd ?? TARGET,
  });
}

function readPin() {
  let pin;
  try {
    pin = JSON.parse(fs.readFileSync(PIN_FILE, 'utf8'));
  } catch (err) {
    fail(`cannot read ${path.relative(REPO_ROOT, PIN_FILE)}: ${err.message}`);
  }
  if (!REPOSITORY_PATTERN.test(pin?.repository ?? '')) {
    fail(`admin-ui.json: "repository" must be owner/name, got ${JSON.stringify(pin?.repository)}`);
  }
  if (!SHA_PATTERN.test(pin?.ref ?? '')) {
    fail(`admin-ui.json: "ref" must be a full 40-character commit sha, got ${JSON.stringify(pin?.ref)}`);
  }
  return pin;
}

function parseArgs(argv) {
  const args = { ref: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--ref') {
      args.ref = argv[i + 1] ?? fail('--ref needs a value');
      i += 1;
    } else if (arg.startsWith('--ref=')) {
      args.ref = arg.slice('--ref='.length);
    } else if (arg === '-h' || arg === '--help') {
      console.log('usage: node scripts/admin-ui-checkout.mjs [--ref <branch|tag|sha>]');
      process.exit(0);
    } else {
      fail(`unknown argument ${JSON.stringify(arg)} (try --help)`);
    }
  }
  if (args.ref !== null && (!REF_PATTERN.test(args.ref) || args.ref.startsWith('-'))) {
    fail(`--ref ${JSON.stringify(args.ref)} is not a plain branch, tag or sha`);
  }
  return args;
}

/** Clone into ./web-ui, or verify an existing ./web-ui is a clean clone of it. */
function prepareTarget(remote) {
  if (!fs.existsSync(TARGET)) {
    console.log(`[admin-ui-checkout] cloning ${remote} into web-ui/`);
    git(['clone', '--no-checkout', remote, TARGET], { cwd: REPO_ROOT, inherit: true });
    return;
  }
  if (!fs.existsSync(path.join(TARGET, '.git'))) {
    fail('web-ui/ exists but is not a git checkout; move it away and rerun');
  }
  const dirty = git(['status', '--porcelain', '--untracked-files=normal']).trim();
  if (dirty !== '') {
    fail(`web-ui/ has uncommitted changes; commit or stash them there first:\n${dirty}`);
  }
  console.log('[admin-ui-checkout] fetching into existing web-ui/');
  git(['fetch', '--tags', '--prune', 'origin'], { inherit: true });
}

function resolveRef(ref) {
  // A sha (full or abbreviated) or a tag resolves directly; a branch name is
  // taken from origin so a stale local branch never wins.
  for (const candidate of [`origin/${ref}`, ref]) {
    try {
      return git(['rev-parse', '--verify', '--quiet', `${candidate}^{commit}`]).trim();
    } catch {
      // try the next form
    }
  }
  try {
    // A sha the default fetch did not bring (e.g. on an unmerged branch).
    git(['fetch', 'origin', ref], { inherit: true });
    return git(['rev-parse', '--verify', 'FETCH_HEAD^{commit}']).trim();
  } catch {
    return fail(`ref ${JSON.stringify(ref)} not found in the admin repository`);
  }
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const pin = readPin();
  const remote = process.env.IDARIA_ADMIN_REMOTE || `git@github.com:${pin.repository}.git`;
  const ref = args.ref ?? pin.ref;

  prepareTarget(remote);
  const sha = resolveRef(ref);
  git(['-c', 'advice.detachedHead=false', 'checkout', '--detach', sha], { inherit: true });

  const note = sha === pin.ref ? 'the pinned commit' : `NOT the pin (${pin.ref.slice(0, 12)})`;
  console.log(`[admin-ui-checkout] web-ui/ is at ${sha} (${note})`);
}

main();
