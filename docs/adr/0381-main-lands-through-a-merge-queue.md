# 0381 — `main` lands through a merge queue

## Status

Proposed — prepared, activation deferred until the measurement (owner decision, 2026-12-04)

The code side is on `main` (`merge_group` trigger, `scope`, the `admin-ui-pin` guard, the
squash title). The ruleset switch below is not made yet: for one week, 2026-12-04 to
2026-12-11, `main` lands with changelog fragments (ADR-0380) and `strict` as before, and
`scripts/landing-metrics.mjs` measures CI runs per pull request, update rounds, green-to-merge
time and conflicts. That measurement decides whether the queue is switched on; until then
this record stays `Proposed`.

- **Date:** 2026-12-03
- **Deciders:** Marcel Wege (owner), platform engineering
- **Supersedes:** —

## Context and Problem Statement

`main` requires the five checks `middleware`, `schema`, `desktop` and the two `audit` legs, and
it requires a branch to be up to date with `main` (`strict`). Every merge therefore puts every
other open pull request behind, and each one needs another full CI run before it may merge:
69 runs for the 35 pull requests of 2026-11-29 to 2026-12-03, 20 merge-from-main commits, and
local tooling (`land.sh`, `train.sh`, merge-commit trains) that only exists to babysit that
loop. Simply switching `strict` off is not an option: every `feat`/`fix` on `main` is released
with images right away (ADR-0370, ADR-0372), so two pull requests that are green on their own
but break together would be shipped. With conflict-free changelog entries (ADR-0380) the
remaining question is how pull requests get onto `main` tested against each other without one
rebase-and-rerun per merge.

## Decision Drivers

- `main` stays green: what lands has been tested as it lands, together with what lands before.
- No rebase-and-rerun loop and no local landing scripts.
- The required checks keep their names; nobody merges around them.
- No secret reaches code that nobody reviewed.
- The release path (ADR-0158, ADR-0370, ADR-0372) keeps working unchanged.
- Runner concurrency (about 60 jobs, 13 jobs per CI run) is shared with pull request runs.

## Considered Options

- **A — GitHub merge queue, squash, groups of up to three, three groups built at a time.**
- **B — `strict` off, no queue.** Cheapest; untested combinations land on `main` and ship.
- **C — Keep `strict` and the local landing scripts.** Today's state, about two runs per pull
  request and a person or agent watching it.
- **D — A self-hosted merge bot (bors-style).** Same idea as A with a service to run and a
  credential to keep.

## Decision Outcome

Chosen option: **A**, because it gives the guarantee of `strict` (tested against what is
ahead) at about one extra run per group instead of one per merge, and it is a repository
setting, not a service.

- **Queue parameters** (ruleset rule "Require merge queue" on `main`): merge method squash;
  build concurrency (`max_entries_to_build`) 3, so the queue never takes more than about 40 of
  the 60 runner slots from pull request runs; group size 1 to 3 (`min_entries_to_merge` 1,
  `max_entries_to_merge` 3); only all-green groups merge (`ALLGREEN`); check timeout 30
  minutes (a CI run takes about 8). The required status checks move into the same ruleset;
  `strict` is switched off in the classic branch protection, because the queue replaces it.
- **CI.** `ci.yml` runs on `merge_group` (`checks_requested`). A merge group is always the
  full run: `scope` answers `full` for it, and the five required checks report on the
  group's ref. The middleware collector of ADR-0375 reports there like on a pull request.
- **The pin fast path stays in the pull request run only** (ADR-0369). `admin-ui pin` never runs
  in a merge group: it uses the admin deploy key, and a merge-group run has secrets. The
  `audit` legs accept the skipped pin job in a full run, as they do for pushes. A pin-only pull
  request therefore runs the full suites once more in the queue (about 8 minutes); keeping the
  fast path there would change ADR-0369's contract and is a later, separate decision.
- **No job of a merge group reads a secret.** A test in `.github/scripts/ci-scope.test.mjs`
  holds that `admin-ui-pin` is the only job with a secret and that it is limited to pull
  requests from this repository.
- **Fork pull requests are enqueued only after review.** A merge-group run needs no approval
  for fork code and runs with repository context, so enqueuing *is* the approval. Whoever
  enqueues a fork pull request has reviewed its diff, including workflow and script changes.
  `pull_request_target` is not used as a way around this.
- **Commit subject (ADR-0158).** The queue squashes with the repository's default message, so
  `squash_merge_commit_title` is `PR_TITLE` (subject = pull request title plus `(#n)`, also for
  single-commit pull requests) and the body stays `COMMIT_MESSAGES`. The PR title is therefore
  the release-relevant line, as CONTRIBUTING.md already says.
- **Releases (ADR-0370, ADR-0372).** A group of several pull requests lands as one push with
  several squash commits. `auto-release` bumps once from `git log latest..HEAD` and cuts one
  release that carries all of them; fewer releases and image builds, same notes.
- **Landing tooling.** pr-flow enqueues (`gh pr merge <n> --auto`, which adds a pull request
  to the queue or enables auto-merge into it) instead of running `land.sh`/`train.sh`; the
  local scripts stay only as the fallback while the queue is switched off.
- **Bypass.** The ruleset's bypass actor (the owner) stays for emergencies. A bypass merge is
  not tested against the queue and is noted in a changelog fragment.

### Consequences

- 🟢 **Good:** No rebase loop: a green pull request is enqueued once and lands, tested together
  with what is ahead of it.
- 🟢 **Good:** `main` cannot break through two individually green pull requests, so a release
  is never cut from an untested combination.
- 🟢 **Good:** Batching cuts runs per pull request from about 2.0 to about 1.3–1.5 under load.
- 🔴 **Bad:** A failing group ejects its pull requests; with groups of three, one red pull
  request costs the other two a rerun (the queue retries them without it).
- 🔴 **Bad:** A pin-only pull request runs the full suites once in the queue.
- 🔴 **Bad:** Fork code runs with repository context once enqueued; the review rule above is
  procedure, not enforcement.
- ⚪ **Neutral:** Switching the ruleset is a repository-admin action, done by the owner from the
  runbook in the pull request that introduced this record, then piloted with two or three pull
  requests. It waits for the one-week measurement named under Status.

## Pros and Cons of the Options

### A — Merge queue

- 🟢 Tested-as-landed without a loop; batching; native.
- 🔴 Needs the changelog fragments (ADR-0380), otherwise conflicts eject pull requests.

### B — `strict` off

- 🟢 Fewest runs.
- 🔴 Ships untested combinations (ADR-0372 releases every `feat`/`fix`).

### C — Status quo

- 🟢 Nothing to change.
- 🔴 About two runs per pull request, local landing scripts, someone babysitting.

### D — Merge bot

- 🟢 Full control over batching.
- 🔴 A service and a credential to operate for what GitHub provides.

## More Information

- [ADR-0380](0380-changelog-entries-are-fragments-folded-by-hand.md) — conflict-free changelog
  entries, the precondition.
- [ADR-0369](0369-a-pin-only-pull-request-skips-the-core-suites.md) — pin fast path, pull
  request run only.
- [ADR-0375](0375-the-middleware-suite-runs-as-parallel-jobs-behind-one-required-check.md) — the
  collector job that carries the `middleware` check.
- [ADR-0158](0158-tag-only-automated-releases-with-two-phase-publish.md),
  [ADR-0370](0370-releases-are-tagged-one-at-a-time-and-built-in-parallel.md),
  [ADR-0372](0372-a-release-is-published-with-its-images-desktop-installers-on-request.md) —
  release path.
- Measurement: `scripts/landing-metrics.mjs --since <date> [--until <date>]` (REST only).
  Baseline before fragments, 2026-11-29 to 2026-12-03: 40 pull requests, 2.08 CI runs each,
  39 update rounds in 20 pull requests, 17 pull requests with a merge conflict (15 in
  `docs/CHANGELOG.md`, 8 in `docs/adr/README.md`).
- Code: `merge_group` trigger and `admin-ui-pin` guard in `.github/workflows/ci.yml`,
  `decideScope` in `.github/scripts/ci-scope.mjs`, tests in `.github/scripts/ci-scope.test.mjs`.
