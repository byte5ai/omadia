// Changelog fragments (ADR 0380).
//
// Every pull request writes its changelog entry as a file of its own,
// `docs/changelog.d/<YYYY-MM-DD>-<slug>.md`, instead of a section under
// `## [Unreleased]` in docs/CHANGELOG.md. Two pull requests that each insert a
// section at the same place always conflict; two new files never do.
//
// This module holds the fragment rules (shared by `generate-changelog.mjs fold`)
// and the guard that `ci.yml` runs on every pull request:
//   - a fragment with a wrong name or shape fails;
//   - an edit of docs/CHANGELOG.md fails unless the pull request folds
//     fragments (it deletes at least one) or carries the label `changelog-fold`;
//   - a pull request that changes code and brings no fragment gets a warning,
//     silenced by the label `no-changelog`.
//
// Run in CI: node .github/scripts/changelog-fragments.mjs
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const FRAGMENT_DIR = 'docs/changelog.d';
export const CHANGELOG_FILE = 'docs/CHANGELOG.md';
export const FOLD_LABEL = 'changelog-fold';
export const SKIP_LABEL = 'no-changelog';

const FRAGMENT_NAME = /^\d{4}-\d{2}-\d{2}-[a-z0-9][a-z0-9-]*\.md$/;

/** True for a path inside the fragment directory that is meant as a fragment. */
export function isFragmentPath(file) {
  return path.posix.dirname(file) === FRAGMENT_DIR && path.posix.basename(file) !== 'README.md';
}

/**
 * The problems of one fragment; empty when it is fine.
 * @param {string} name file name without directory
 * @param {string} text file content
 * @returns {string[]}
 */
export function validateFragment(name, text) {
  const problems = [];
  if (!FRAGMENT_NAME.test(name)) {
    problems.push(`name must be <YYYY-MM-DD>-<slug>.md in lower case, got "${name}"`);
  } else if (Number.isNaN(Date.parse(name.slice(0, 10)))) {
    problems.push(`"${name.slice(0, 10)}" is no date`);
  }
  const lines = text.split('\n');
  const first = lines.find((line) => line.trim() !== '');
  if (first === undefined) {
    problems.push('the fragment is empty');
    return problems;
  }
  if (!first.startsWith('### ')) {
    problems.push(`the first line must be a "### " heading, got "${first.slice(0, 60)}"`);
  }
  if (lines.some((line) => /^#{1,2} /.test(line))) {
    problems.push('"#" and "##" headings would break the changelog; use "###" and deeper');
  }
  if (lines.filter((line) => line.trim() !== '').length < 2) {
    problems.push('a heading alone is no entry; add the paragraph that says what changed and why');
  }
  return problems;
}

/** Code is anything outside docs/ that is not Markdown. */
function isCode(file) {
  return !file.startsWith('docs/') && !file.endsWith('.md');
}

/**
 * @param {{
 *   files: readonly { filename: string, status: string }[],
 *   labels: readonly string[],
 *   readFile: (file: string) => string,
 * }} input
 * @returns {{ errors: string[], warnings: string[] }}
 */
export function decideGuard({ files, labels, readFile }) {
  const errors = [];
  const warnings = [];
  const fragments = files.filter((f) => isFragmentPath(f.filename));
  const written = fragments.filter((f) => f.status !== 'removed');
  const folds = fragments.some((f) => f.status === 'removed') || labels.includes(FOLD_LABEL);

  for (const f of written) {
    for (const problem of validateFragment(path.posix.basename(f.filename), readFile(f.filename))) {
      errors.push(`${f.filename}: ${problem}`);
    }
  }
  if (files.some((f) => f.filename === CHANGELOG_FILE) && !folds) {
    errors.push(
      `${CHANGELOG_FILE} is written only by a fold (ADR 0380). Put the entry into ` +
        `${FRAGMENT_DIR}/<YYYY-MM-DD>-<slug>.md instead; a fold or backfill pull request carries the label "${FOLD_LABEL}".`,
    );
  }
  if (written.length === 0 && !labels.includes(SKIP_LABEL) && files.some((f) => isCode(f.filename))) {
    warnings.push(
      `This pull request changes code and adds no ${FRAGMENT_DIR}/<YYYY-MM-DD>-<slug>.md. ` +
        `Add one (AGENTS.md, "Was wo dokumentiert wird"), or set the label "${SKIP_LABEL}" when there is nothing to record.`,
    );
  }
  return { errors, warnings };
}

function changedFiles(repository, number) {
  const out = execFileSync(
    'gh',
    ['api', `repos/${repository}/pulls/${number}/files`, '--paginate', '--jq', '.[] | [.status, .filename] | @tsv'],
    { encoding: 'utf8' },
  );
  return out
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [status, filename] = line.split('\t');
      return { status, filename };
    });
}

function main() {
  const repository = process.env.GITHUB_REPOSITORY ?? '';
  const number = process.env.PR_NUMBER ?? '';
  if (!repository || !number) {
    console.error('changelog guard: GITHUB_REPOSITORY and PR_NUMBER are required');
    process.exit(2);
  }
  const labels = JSON.parse(process.env.PR_LABELS || '[]');
  const { errors, warnings } = decideGuard({
    files: changedFiles(repository, number),
    labels,
    readFile: (file) => fs.readFileSync(file, 'utf8'),
  });
  for (const w of warnings) console.log(`::warning title=changelog fragment::${w}`);
  for (const e of errors) console.log(`::error title=changelog fragment::${e}`);
  if (errors.length > 0) process.exit(1);
  console.log('changelog guard: ok');
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main();
