# 0375 — The middleware suite runs as parallel jobs behind one required check

## Status

Proposed

- **Date:** 2026-12-03
- **Deciders:** Marcel Wege (owner), platform engineering
- **Supersedes:** —

## Context and Problem Statement

The required check `middleware (lint + typecheck + test)` was one job: install and build
(~1.5 min), lint and the two typechecks (~2 min), the unit suite (~10 min), then the Postgres
suites (~8 min). It ran 22 minutes in the median (16 to 28, 65 pull request runs, 2026-11-29 to
2026-12-03) and was the only required check above two minutes. Branch protection requires the
branch to be up to date with `main`, so every landing of a merge train paid it again. How does
the suite run faster without weakening what the check promises?

## Decision Drivers

- The required check names stay as they are; branch protection is not touched.
- A check that did not run must never count as passed ([ADR-0369](0369-a-pin-only-pull-request-skips-the-core-suites.md):
  a job skipped through `needs` passes as a required check).
- The gates stay fail-loud ([ADR-0149](0149-ci-gates-fail-loud-and-ratchets-only-tighten.md)):
  `PG_TEST_FLOOR`, zero skipped Postgres tests, per-file timeout headroom, the loopback flag.
- Postgres suites keep a database to themselves and run serially on it
  ([ADR-0035](0035-postgres-tests-are-found-by-name-and-held-by-a-floor.md)).
- No change to the npm scripts developers run locally.

## Considered Options

- **A — Parallel jobs behind a collecting job: checks, the unit suite in shards, the Postgres
  suites in shards on their own databases; the required name moves to a job that needs them all.**
- **B — Split into jobs and make each a required check.** Changes branch protection, and every
  shard count change would change it again.
- **C — Raise the unit suite's concurrency in the one job.** The suite's concurrency is pinned at
  4 because more produced contention failures (#605); the runner has 4 cores.
- **D — A larger runner.** Costs money per minute for a public repository whose standard
  runners are free, and the serial Postgres half stays serial.

## Decision Outcome

Chosen option: **A**.

- **Four jobs.** `middleware-checks` (build, lint, typecheck, the drift and gate steps, the
  workspace, updater and sidecar suites), `middleware-unit` (three shards), `middleware-pg` (two
  shards). Each installs and builds through the composite action
  `.github/actions/middleware-setup`, so they cannot drift apart. Every one of them carries the
  `scope` condition of ADR-0369.
- **Shards through node.** `node --test --test-shard=<i>/<n>` splits the file list; CI passes the
  flag in `NODE_OPTIONS` because npm would append it after the file globs. The shard count is the
  length of the matrix (`strategy.job-total`). `--test-concurrency` stays at 4 per shard.
- **Postgres shards own their database.** Each `middleware-pg` leg has its own pgvector service
  and runs its share of `test:pg` serially. A shard fails on `skipped > 0` and on `ran = 0`.
- **The collecting job holds the name and the floor.** `middleware` is named `middleware (lint +
  typecheck + test)`, needs `scope` and the three jobs, runs unless `scope` answered
  `full=false`, and fails unless each of the three ended in `success`. It sums the shard counts
  (one artifact per shard, the expected number of shards checked) and compares the sum to
  `PG_TEST_FLOOR`, which stays in `ci.yml`.
- **A test holds the shape.** `.github/scripts/ci-scope.test.mjs` checks that every job needing
  `scope` carries its condition, that the collecting job waits for and checks all three jobs,
  and that its shard count matches the Postgres matrix.

### Consequences

- 🟢 **Good:** the required check finishes in the time of its longest job (about six to eight
  minutes, measured on the pull request that adds it) instead of the sum of its parts.
- 🟢 **Good:** branch protection is unchanged; the pin-only path of ADR-0369 still skips the
  middleware jobs and the collecting job together.
- 🔴 **Bad (accepted):** six runners per run instead of one, each installing and building
  (~1.5 min). Standard runners are free for this public repository.
- 🔴 **Bad (accepted):** a shard runs a different set of files side by side than the one job
  did. A test that depends on another file's side effects can now fail, or stop failing. Such a
  test is the cross-file pollution `AGENTS.md` names; it gets fixed, not hidden by a shard count.
- 🔴 **Bad (accepted):** a Postgres suite that silently relied on migrations another suite had
  applied to the shared database fails in a shard without it. That is the same bug a fresh
  database shows locally.
- ⚪ **Neutral:** `test:filetimes` checks the files of its own shard; together the shards check
  every file.

## Pros and Cons of the Options

### B — Every job a required check

- 🟢 Each failure shows under its own name in the merge box.
- 🔴 Branch protection changes with every split; a renamed or removed job leaves a required
  check that never reports and blocks every pull request.

### C — Higher concurrency

- 🟢 One job, no change to the layout.
- 🔴 Reintroduces the contention failures of #605 and does nothing for the serial Postgres half.

### D — Larger runner

- 🟢 No change to the layout.
- 🔴 Paid minutes; the Postgres half stays serial.
