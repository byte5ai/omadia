# 0369 — A pull request that only moves the operator UI pin skips the core suites

## Status

Proposed — refined by [ADR-0380](0380-changelog-entries-are-fragments-folded-by-hand.md) (the companion of a pin bump is its changelog fragment, no longer `docs/CHANGELOG.md`)

- **Date:** 2026-12-02
- **Deciders:** Marcel Wege (owner), platform engineering
- **Supersedes:** —

## Context and Problem Statement

Since [ADR-0364](0364-operator-ui-lives-in-its-own-repository-core-pins-a-commit.md) a change to
the operator UI reaches users only through a pull request in this repository that moves
`admin-ui.json`. Such a pull request changes no code here, yet it ran the whole of `ci.yml`:
19 to 28 minutes for the last three pin bumps, most of it the middleware suite testing the tree
`main` already tested. The UI now changes several times a day without the core being touched.
Which checks does a pull request need that changes nothing but the pin?

## Decision Drivers

- A pin bump must not wait for suites that cannot be affected by it.
- The required status checks (`middleware`, `schema`, `desktop`, two `audit` legs) keep their
  names; branch protection is not loosened and nobody merges around it.
- [ADR-0149](0149-ci-gates-fail-loud-and-ratchets-only-tighten.md): a check must not pass
  because something went wrong. A shortcut that is taken by accident is worse than none.
- The pinned commit itself still has to be proven to build.

## Considered Options

- **A — A `scope` job in `ci.yml` decides per pull request; the suites are skipped for a pin-only
  one.**
- **B — `paths-ignore` on the workflow.** The required checks then never report and the pull
  request cannot merge.
- **C — Publish the UI image from the admin repository and drop the pin.** Gives up the one
  version of record of ADR-0364.
- **D — Keep running everything.**

## Decision Outcome

Chosen option: **A**, because it removes the wait without touching branch protection or the
release path, and the rule is small enough to state and test.

- **The rule.** A pull request is *pin-only* when it comes from this repository, changes
  `admin-ui.json`, and changes nothing else except `docs/CHANGELOG.md`. The rule is
  `.github/scripts/ci-scope.mjs`; its test runs in the `scope` job on every run.
- **What is skipped.** `middleware`, `desktop` and `schema` are skipped as jobs, which GitHub
  counts as passed. `audit` is a matrix whose two legs are required checks and would not report
  when skipped as a whole, so the job runs and its steps are skipped. Its lockfiles are those of
  `main`.
- **The pin build carries the required checks.** `admin-ui pin (build, no push)` moves from
  `build.yml` into `ci.yml` and builds the image from the pinned commit, as before. Both `audit`
  legs wait for it and fail when it ended any other way than success (failed, cancelled, timed
  out); in a full run it may also be skipped (fork, push). So no required check of a pin bump is green before the pinned UI has built. The admin
  repository's own CI has tested that commit; the release leg builds it again (ADR-0364).
- **Doubt is the full run.** Any other event, a fork, an empty file list, a second file: full
  run. The gated jobs run unless `scope` answered `full=false` in so many words, so a `scope`
  job that fails, is cancelled late or gives no output does not turn into passed checks. A test
  holds that condition on every job that needs `scope`.
- **Pushes to `main` are not shortened.** They block nothing and keep the record of `main`
  complete.
- **The release is a separate decision.** What happens between the merge and the published
  image is [ADR-0370](0370-releases-are-tagged-one-at-a-time-and-built-in-parallel.md).

### Consequences

- 🟢 **Good:** A pin bump merges after the pin build (about six minutes) instead of the full
  suite, and cannot merge before it.
- 🟢 **Good:** Required checks and branch protection are unchanged.
- 🔴 **Bad:** The pin build reports through the `audit` legs, not under its own name in branch
  protection: a red audit leg on a pin bump means "the pin did not build". The error message
  says so. Making the pin job a required check of its own is a repository setting and can follow.
- 🔴 **Bad:** Every full run's `audit` now starts after the pin job; without a pin change that
  job takes seconds.
- 🔴 **Bad:** A pin bump is not tested against the kernel: no test here drives the pinned UI
  (already a stated cost of ADR-0364). Literals both sides share are pinned in tests under
  `middleware/` and `desktop/`; a bump that moves one changes those files and is no longer
  pin-only.
- ⚪ **Neutral:** A pull request that edits the rule or the workflow is by definition not
  pin-only and runs in full.

## Pros and Cons of the Options

### A — `scope` job

- 🟢 Check names stay; the decision is visible as a notice on the run.
- 🔴 One more job in front of every run (a few seconds).

### B — `paths-ignore`

- 🔴 Required checks stay "expected" forever; needs an admin merge every time.

### C — Image from the admin repository

- 🟢 No core pull request at all for a UI change.
- 🔴 Two version lines, and the updater's health gate would compare unrelated versions.

### D — Everything

- 🟢 Nothing to explain.
- 🔴 Twenty minutes of an unchanged suite per UI change.
