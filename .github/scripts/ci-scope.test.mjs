// ADR 0369: only a pull request from this repository that changes the operator
// UI pin and nothing but its changelog fragment (ADR 0380) may skip the suites. Every other
// case, and every unclear one, runs them.
//
// Run: node --test .github/scripts/
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { decideScope } from './ci-scope.mjs';

const pr = (files, over = {}) =>
  decideScope({ event: 'pull_request', sameRepository: true, files, ...over });

test('a pin bump with its changelog fragment skips the suites', () => {
  assert.equal(pr(['admin-ui.json']).full, false);
  assert.equal(pr(['admin-ui.json', 'docs/changelog.d/2026-12-03-pin-admin-ui.md']).full, false);
});

test('a pin bump that writes docs/CHANGELOG.md directly runs the suites (ADR 0380)', () => {
  assert.equal(pr(['admin-ui.json', 'docs/CHANGELOG.md']).full, true);
  assert.equal(pr(['admin-ui.json', 'docs/changelog.d/README.md']).full, true);
  assert.equal(pr(['admin-ui.json', 'docs/changelog.d/nested/2026-12-03-x.md']).full, true);
});

test('anything beside the pin runs the suites', () => {
  assert.equal(pr(['admin-ui.json', 'middleware/src/index.ts']).full, true);
  assert.equal(pr(['admin-ui.json', '.github/workflows/ci.yml']).full, true);
  assert.equal(pr(['admin-ui.json', 'docs/adr/README.md']).full, true);
  // A file that only looks like the pin.
  assert.equal(pr(['admin-ui.json', 'middleware/admin-ui.json']).full, true);
});

test('a changelog fragment without the pin is no pin bump', () => {
  assert.equal(pr(['docs/changelog.d/2026-12-03-x.md']).full, true);
});

test('doubt runs the suites', () => {
  assert.equal(pr([]).full, true);
  assert.equal(pr(['admin-ui.json'], { sameRepository: false }).full, true);
  assert.equal(pr(['admin-ui.json'], { event: 'push' }).full, true);
  assert.equal(pr(['admin-ui.json'], { event: 'merge_group' }).full, true);
});

// A job that needs `scope` is skipped when `scope` fails, and a skipped
// required check counts as passed. Every gated job therefore has to run
// unless `scope` said "false" in so many words.
test('every job of ci.yml that needs scope runs when scope gives no answer', () => {
  const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
  const yml = fs.readFileSync(path.join(repo, '.github/workflows/ci.yml'), 'utf8');
  const jobs = yml.split(/\n(?=  [a-z][a-z0-9_-]*:\n)/).slice(1);
  // `needs: scope` or a list that names it first, e.g. the `middleware` job
  // that collects the middleware jobs (ADR 0375).
  const gated = jobs.filter((job) => /\n    needs: (scope|\[scope(, [a-z0-9_-]+)*\])\n/.test(job));
  assert.deepEqual(
    gated.map((job) => job.match(/^  ([a-z0-9_-]+):/)[1]).sort(),
    ['audit', 'desktop', 'middleware', 'middleware-checks', 'middleware-pg', 'middleware-unit', 'schema'],
  );
  for (const job of gated) {
    const name = job.match(/^  ([a-z0-9_-]+):/)[1];
    assert.match(job, /\n    if: \$\{\{ !cancelled\(\) (&& needs\.scope\.outputs\.full != 'false' )?\}\}\n/, name);
    assert.doesNotMatch(job, /outputs\.full == 'true'/, name);
  }
});

// The required checks of a pin-only pull request must not be green before the
// pinned UI has built: both audit legs wait for the pin job and fail without it.
test('audit waits for the pin build and fails when a pin-only pull request has none', () => {
  const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
  const yml = fs.readFileSync(path.join(repo, '.github/workflows/ci.yml'), 'utf8');
  const audit = yml.slice(yml.indexOf('\n  audit:\n'));
  assert.match(audit, /\n    needs: \[scope, admin-ui-pin\]\n/);
  const steps = audit.slice(audit.indexOf('\n    steps:\n'));
  const first = steps.split(/\n      - /)[1];
  assert.match(first, /^name: The pinned operator UI built\n/);
  assert.ok(
    first.includes(
      "if: (needs.admin-ui-pin.result != 'success' && needs.admin-ui-pin.result != 'skipped') || (needs.scope.outputs.full == 'false' && needs.admin-ui-pin.result != 'success')",
    ),
  );
  assert.match(first, /exit 1/);
});

// ADR 0375: the required check `middleware (lint + typecheck + test)` is a job
// that collects the middleware jobs. It must wait for every one of them and
// fail unless each succeeded, or a job that never ran would pass as a skipped
// required check. The floor counts every Postgres shard.
test('the middleware check collects every middleware job and every Postgres shard', () => {
  const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
  const yml = fs.readFileSync(path.join(repo, '.github/workflows/ci.yml'), 'utf8');
  const jobs = Object.fromEntries(
    yml
      .split(/\n(?=  [a-z][a-z0-9_-]*:\n)/)
      .slice(1)
      .map((job) => [job.match(/^  ([a-z0-9_-]+):/)[1], job]),
  );
  const collector = jobs.middleware;
  assert.match(collector, /\n    name: middleware \(lint \+ typecheck \+ test\)\n/);
  assert.match(collector, /\n    needs: \[scope, middleware-checks, middleware-unit, middleware-pg\]\n/);
  for (const [job, env] of [
    ['middleware-checks', 'CHECKS'],
    ['middleware-unit', 'UNIT'],
    ['middleware-pg', 'PG'],
  ]) {
    assert.ok(collector.includes(`${env}: \${{ needs.${job}.result }}`), job);
    assert.ok(collector.includes(`[ "$${env}" != success ]`), job);
  }
  const shards = jobs['middleware-pg'].match(/\n        shard: \[([0-9, ]+)\]\n/)[1].split(',').length;
  assert.ok(collector.includes(`\n          SHARDS: '${shards}'\n`), `SHARDS must be ${shards}`);
  assert.match(collector, /\n          PG_TEST_FLOOR: '[0-9]+'\n/);
});

// ADR 0381: main lands through a merge queue. A merge group must trigger the
// workflow (else every group waits until the queue's timeout), always runs in
// full, and never runs the job that holds a secret.
const ciYml = () =>
  fs.readFileSync(
    path.join(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..'), '.github/workflows/ci.yml'),
    'utf8',
  );
const jobsOf = (yml) =>
  Object.fromEntries(
    yml
      .split(/\n(?=  [a-z][a-z0-9_-]*:\n)/)
      .slice(1)
      .map((job) => [job.match(/^  ([a-z0-9_-]+):/)[1], job]),
  );

test('ci.yml runs for merge groups', () => {
  assert.match(ciYml(), /\non:\n[\s\S]*?\n  merge_group:\n    types: \[checks_requested\]\n/);
});

test('a merge group is always the full run', () => {
  const decision = decideScope({ event: 'merge_group', sameRepository: true, files: ['admin-ui.json'] });
  assert.equal(decision.full, true);
  assert.match(decision.reason, /merge group/);
});

test('no job of a merge group can read a secret', () => {
  const jobs = jobsOf(ciYml());
  const withSecrets = Object.entries(jobs)
    .filter(([, body]) => /\$\{\{\s*secrets\./.test(body))
    .map(([name]) => name);
  assert.deepEqual(withSecrets, ['admin-ui-pin'], 'a new job with a secret needs the same pull_request-only guard');
  assert.match(
    jobs['admin-ui-pin'],
    /\n    if: github\.event_name == 'pull_request' && github\.event\.pull_request\.head\.repo\.full_name == github\.repository\n/,
  );
});
