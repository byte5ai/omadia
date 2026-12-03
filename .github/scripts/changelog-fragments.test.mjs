// ADR 0380: changelog entries are fragments in docs/changelog.d/, folded into
// docs/CHANGELOG.md by hand. These tests hold the fragment shape, the guard
// that ci.yml runs on every pull request, and `generate-changelog.mjs fold`.
//
// Run: node --test .github/scripts/
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { decideGuard, isFragmentPath, validateFragment } from './changelog-fragments.mjs';
import { insertUnderHeading } from './generate-changelog.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const GOOD = '### Fixed — the thing (2026-12-03)\n\nWhy it broke and what changed.\n';

test('a fragment is a dated file with a ### heading and a paragraph', () => {
  assert.deepEqual(validateFragment('2026-12-03-fix-the-thing.md', GOOD), []);
  assert.equal(validateFragment('fix-the-thing.md', GOOD).length, 1);
  assert.equal(validateFragment('2026-12-03-Fix_Thing.md', GOOD).length, 1);
  assert.equal(validateFragment('2026-13-45-x.md', GOOD).length, 1);
  assert.equal(validateFragment('2026-12-03-x.md', '').length, 1);
  assert.equal(validateFragment('2026-12-03-x.md', 'Just prose.\nMore prose.\n').length, 1);
  assert.equal(validateFragment('2026-12-03-x.md', '### Heading only\n').length, 1);
  assert.equal(validateFragment('2026-12-03-x.md', `${GOOD}\n## [0.1.0]\n`).length, 1);
});

test('the README of the fragment directory is no fragment', () => {
  assert.equal(isFragmentPath('docs/changelog.d/README.md'), false);
  assert.equal(isFragmentPath('docs/changelog.d/2026-12-03-x.md'), true);
  assert.equal(isFragmentPath('docs/changelog.d/sub/2026-12-03-x.md'), false);
  assert.equal(isFragmentPath('docs/2026-12-03-x.md'), false);
});

const guard = (files, labels = [], contents = {}) =>
  decideGuard({
    files: files.map(([status, filename]) => ({ status, filename })),
    labels,
    readFile: (file) => contents[file] ?? GOOD,
  });

test('a pull request with a good fragment passes quietly', () => {
  assert.deepEqual(guard([['modified', 'middleware/src/a.ts'], ['added', 'docs/changelog.d/2026-12-03-a.md']]), {
    errors: [],
    warnings: [],
  });
});

test('a bad fragment fails', () => {
  const { errors } = guard([['added', 'docs/changelog.d/2026-12-03-a.md']], [], {
    'docs/changelog.d/2026-12-03-a.md': 'no heading\nbut prose\n',
  });
  assert.equal(errors.length, 1);
  assert.match(errors[0], /docs\/changelog\.d\/2026-12-03-a\.md/);
});

test('writing docs/CHANGELOG.md directly fails, a fold may', () => {
  assert.equal(guard([['modified', 'docs/CHANGELOG.md']]).errors.length, 1);
  assert.equal(
    guard([['modified', 'docs/CHANGELOG.md'], ['added', 'docs/changelog.d/2026-12-03-a.md']]).errors.length,
    1,
    'adding a fragment does not make a direct edit a fold',
  );
  assert.deepEqual(
    guard([['modified', 'docs/CHANGELOG.md'], ['removed', 'docs/changelog.d/2026-12-01-a.md']]).errors,
    [],
  );
  assert.deepEqual(guard([['modified', 'docs/CHANGELOG.md']], ['changelog-fold']).errors, []);
});

test('code without a fragment warns, unless labelled no-changelog', () => {
  assert.equal(guard([['modified', 'middleware/src/a.ts']]).warnings.length, 1);
  assert.equal(guard([['modified', 'admin-ui.json']]).warnings.length, 1);
  assert.equal(guard([['modified', 'middleware/src/a.ts']], ['no-changelog']).warnings.length, 0);
  assert.equal(guard([['modified', 'docs/adr/README.md']]).warnings.length, 0, 'docs alone need none');
  assert.equal(guard([['modified', 'README.md']]).warnings.length, 0);
  assert.equal(guard([['modified', 'middleware/src/a.ts']]).errors.length, 0, 'a warning only');
});

test('fragments go on top of the section body, the heading stays put', () => {
  const content = '# Changelog\n\n---\n\n## [Unreleased]\n\n---\n\n## [0.2.0] - 2026-01-02\n\n### Added\n\n- b\n';
  const out = insertUnderHeading(content, '## [0.2.0]', ['### One\n\nfirst\n', '### Two\n\nsecond\n']);
  assert.equal(
    out,
    '# Changelog\n\n---\n\n## [Unreleased]\n\n---\n\n## [0.2.0] - 2026-01-02\n\n### One\n\nfirst\n\n### Two\n\nsecond\n\n### Added\n\n- b\n',
  );
  const unreleased = insertUnderHeading(content, '## [Unreleased]', ['### New\n\nnot tagged yet\n']);
  assert.match(unreleased, /## \[Unreleased\]\n\n### New\n\nnot tagged yet\n\n---\n\n## \[0\.2\.0\]/);
  assert.throws(() => insertUnderHeading(content, '## [9.9.9]', ['### x\n\ny\n']));
});

test('fold files each fragment under the release that shipped it and deletes it', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'changelog-fold-'));
  const sh = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text);
  };
  const commit = (subject) => {
    sh('add', '-A');
    sh('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '--allow-empty', '-m', subject);
  };
  try {
    sh('init', '-q');
    write(
      'docs/CHANGELOG.md',
      '# Changelog\n\n---\n\n## [Unreleased]\n\n---\n\n## [0.1.0] - 2026-01-01\n\n- first\n\n[Unreleased]: https://example.invalid/compare/v0.1.0...HEAD\n[0.1.0]: https://example.invalid/releases/tag/v0.1.0\n',
    );
    write('docs/changelog.d/README.md', '# fragments\n');
    commit('feat: first');
    sh('tag', 'v0.1.0');
    write('docs/changelog.d/2026-01-02-shipped.md', '### Shipped one\n\nIn 0.2.0.\n');
    commit('feat: second');
    sh('tag', 'v0.2.0');
    write('docs/changelog.d/2026-01-03-pending.md', '### Pending one\n\nNot tagged.\n');
    commit('fix: third');

    execFileSync(process.execPath, [path.join(here, 'generate-changelog.mjs'), 'fold'], { cwd: dir, encoding: 'utf8' });

    const out = fs.readFileSync(path.join(dir, 'docs/CHANGELOG.md'), 'utf8');
    assert.match(out, /## \[Unreleased\]\n\n### Pending one\n\nNot tagged\.\n\n---/);
    assert.match(out, /## \[0\.2\.0\] - \d{4}-\d{2}-\d{2}\n\n### Shipped one\n\nIn 0\.2\.0\.\n\n### Added\n\n- second/);
    assert.deepEqual(fs.readdirSync(path.join(dir, 'docs/changelog.d')), ['README.md']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
