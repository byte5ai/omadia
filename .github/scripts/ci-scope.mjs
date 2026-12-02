// Decides how much of CI a pull request needs (ADR 0369).
//
// A pull request that changes nothing but the operator UI pin (and the
// changelog line that announces it) touches no code of this repository: the
// middleware, desktop and schema suites would test the same tree as main. For
// those pull requests the suites are skipped and `admin-ui pin (build, no
// push)` is the check that carries the change; the audit legs wait for it.
//
// Anything else, and any doubt, is the full run: an event that is no pull
// request, a fork, an empty or unreadable file list.
//
// Run in CI: node .github/scripts/ci-scope.mjs  (writes `full` to GITHUB_OUTPUT)
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

/** The pin itself. A pin-only pull request must change it. */
export const PIN_FILE = 'admin-ui.json';

/** Files a pin bump may change besides the pin. */
export const PIN_COMPANIONS = new Set(['docs/CHANGELOG.md']);

/**
 * @param {{ event: string, sameRepository: boolean, files: readonly string[] }} input
 * @returns {{ full: boolean, reason: string }}
 */
export function decideScope({ event, sameRepository, files }) {
  if (event !== 'pull_request') return { full: true, reason: `event ${event}` };
  // A fork gets no `admin-ui pin` build, so nothing would check its pin.
  if (!sameRepository) return { full: true, reason: 'pull request from a fork' };
  if (files.length === 0) return { full: true, reason: 'no changed files listed' };
  if (!files.includes(PIN_FILE)) return { full: true, reason: `${PIN_FILE} is unchanged` };
  const other = files.filter((file) => file !== PIN_FILE && !PIN_COMPANIONS.has(file));
  if (other.length > 0) {
    return { full: true, reason: `changes outside the pin: ${other.slice(0, 5).join(', ')}` };
  }
  return { full: false, reason: `only ${files.join(', ')} changed` };
}

function changedFiles(repository, number) {
  const out = execFileSync(
    'gh',
    ['api', `repos/${repository}/pulls/${number}/files`, '--paginate', '--jq', '.[].filename'],
    { encoding: 'utf8' },
  );
  return out.split('\n').filter(Boolean);
}

function main() {
  const event = process.env.GITHUB_EVENT_NAME ?? '';
  const repository = process.env.GITHUB_REPOSITORY ?? '';
  const number = process.env.PR_NUMBER ?? '';
  const sameRepository = process.env.PR_HEAD_REPOSITORY === repository;
  const files = event === 'pull_request' && sameRepository ? changedFiles(repository, number) : [];
  const { full, reason } = decideScope({ event, sameRepository, files });
  const title = full ? 'CI scope: full' : 'CI scope: operator UI pin only';
  const body = full
    ? reason
    : `${reason}. The middleware, desktop, schema and audit suites are skipped; the audit legs pass once "admin-ui pin (build, no push)" has built the pin.`;
  console.log(`::notice title=${title}::${body}`);
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `full=${full}\n`);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main();
