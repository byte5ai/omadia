#!/usr/bin/env node
// Provides a built core checkout for the plugin repositories (byte5ai/idaria-*).
//
// The SDK packages (@idaria/plugin-api, @idaria/channel-sdk, ...) are on no
// registry (npm publishing is gated off, ADR 0158), so a plugin repository
// resolves them from a sibling directory, in most repositories
// `../odoo-bot/middleware/packages/*`. This script clones byte5ai/idaria into
// one permanent directory, builds it there, and links it as that sibling.
// Rerun it to update the SDK. The directory must survive a reboot, so a
// location under a temp directory is refused.
//
// Usage:
//   node scripts/plugin-sdk-setup.mjs --link <dir>   # <dir> holds the plugin checkouts
//     --name <name>   sibling name, repeatable (default: odoo-bot; some
//                     repositories expect _idaria-main)
//     --ref <ref>     branch, tag or full sha to build (default: main)
//     --replace       also replace a symlink that points to a live target
//
// IDARIA_PLUGIN_SDK_DIR overrides the directory (default ~/.idaria/plugin-sdk).
// A real directory under the sibling name is never touched, and neither is an
// SDK checkout with uncommitted changes.
//
// Plain Node, no dependencies.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';

const REMOTE = 'https://github.com/byte5ai/idaria.git';
const REF_PATTERN = /^[A-Za-z0-9._/][A-Za-z0-9._/-]*$/;
const NAME_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;

function fail(message) {
  console.error(`[plugin-sdk-setup] ${message}`);
  process.exit(1);
}

function run(cmd, args, cwd) {
  execFileSync(cmd, args, { cwd, stdio: 'inherit' });
}

/** Resolve symlinks of the deepest existing ancestor, so /tmp and /private/tmp compare equal. */
function realPath(p) {
  if (fs.existsSync(p)) return fs.realpathSync(p);
  const parent = path.dirname(p);
  return parent === p ? p : path.join(realPath(parent), path.basename(p));
}

function isTemporary(p) {
  return ['/tmp', '/var/tmp', os.tmpdir()].some((root) => {
    const rel = path.relative(realPath(root), realPath(p));
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  });
}

function checkoutSdk(sdkDir, ref) {
  if (!fs.existsSync(sdkDir)) {
    fs.mkdirSync(path.dirname(sdkDir), { recursive: true });
    run('git', ['clone', '--depth', '1', '--no-checkout', REMOTE, sdkDir]);
  } else {
    if (!fs.existsSync(path.join(sdkDir, '.git'))) fail(`${sdkDir} exists but is not a git checkout`);
    const dirty = execFileSync('git', ['status', '--porcelain', '--untracked-files=no'], {
      cwd: sdkDir,
      encoding: 'utf8',
    }).trim();
    // A clone interrupted before its first checkout has no index and may be reused.
    if (dirty !== '' && fs.existsSync(path.join(sdkDir, '.git', 'index'))) {
      fail(`${sdkDir} has uncommitted changes:\n${dirty}`);
    }
  }
  run('git', ['fetch', '--depth', '1', 'origin', ref], sdkDir);
  run('git', ['-c', 'advice.detachedHead=false', 'checkout', '--detach', 'FETCH_HEAD'], sdkDir);
}

function buildSdk(sdkDir) {
  const middleware = path.join(sdkDir, 'middleware');
  run('npm', ['ci', '--no-audit', '--no-fund'], middleware);
  run('npm', ['run', 'build'], middleware);
}

function checkLink(link, sdkDir, replace) {
  const stat = fs.lstatSync(link, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isSymbolicLink()) fail(`${link} is not a symlink; it is left alone`);
  if (!fs.existsSync(link) || isTemporary(link) || realPath(link) === realPath(sdkDir)) return;
  if (!replace) fail(`${link} points to ${fs.readlinkSync(link)}; pass --replace to change it`);
}

/** Swap the link with a rename, so a build running next to it never finds it missing. */
function writeLink(link, sdkDir) {
  const next = `${link}.${process.pid}.new`;
  fs.symlinkSync(sdkDir, next, 'dir');
  fs.renameSync(next, link);
  console.log(`[plugin-sdk-setup] ${link} -> ${sdkDir}`);
}

function readArgs() {
  try {
    return parseArgs({
      options: {
        link: { type: 'string' },
        name: { type: 'string', multiple: true, default: ['odoo-bot'] },
        ref: { type: 'string', default: 'main' },
        replace: { type: 'boolean', default: false },
      },
    }).values;
  } catch (err) {
    return fail(err.message);
  }
}

function main() {
  const args = readArgs();
  if (!args.link) fail('--link <directory that holds the plugin checkouts> is required');
  const linkDir = path.resolve(args.link);
  if (!fs.existsSync(linkDir)) fail(`${linkDir} does not exist`);
  if (!REF_PATTERN.test(args.ref)) fail(`--ref ${JSON.stringify(args.ref)} is not a plain ref`);
  for (const name of args.name) {
    if (!NAME_PATTERN.test(name)) fail(`--name ${JSON.stringify(name)} is not a plain directory name`);
  }
  const sdkDir = path.resolve(
    process.env.IDARIA_PLUGIN_SDK_DIR || path.join(os.homedir(), '.idaria', 'plugin-sdk'),
  );
  if (isTemporary(sdkDir)) fail(`${sdkDir} is a temporary directory; choose a permanent one`);

  const links = args.name.map((name) => path.join(linkDir, name));
  for (const link of links) checkLink(link, sdkDir, args.replace);
  checkoutSdk(sdkDir, args.ref);
  buildSdk(sdkDir);
  for (const link of links) writeLink(link, sdkDir);
}

main();
