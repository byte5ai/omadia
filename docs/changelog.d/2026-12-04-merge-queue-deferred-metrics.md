### Merge queue deferred for a week of measurement; `scripts/landing-metrics.mjs`

The owner deferred switching on the merge queue of ADR-0381: from 2026-12-04 to 2026-12-11
`main` keeps landing with `strict` and changelog fragments (ADR-0380), and the result decides
the switch. ADR-0381 stays `Proposed` and says so in its status. The new
`scripts/landing-metrics.mjs --since <date> [--until <date>]` reports, for the pull requests
merged in a period, the `ci.yml` runs per pull request, update rounds (merge commits from
`main`, force pushes), the time from the first and the last green run to the merge, and the
files that conflicted in each merge from `main` (replayed locally with `git merge-tree`). It
reads GitHub through REST only. Baseline 2026-11-29 to 2026-12-03 (before fragments): 40
pull requests, 2.08 runs each, 39 update rounds in 20 pull requests, 17 pull requests with a
conflict, 15 of them in `docs/CHANGELOG.md`.
