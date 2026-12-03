# 0380 — Changelog entries are fragments, folded into the changelog by hand

## Status

Proposed

- **Date:** 2026-12-03
- **Deciders:** Marcel Wege (owner), platform engineering
- **Supersedes:** — (amends the companion rule of [ADR-0369](0369-a-pin-only-pull-request-skips-the-core-suites.md))

## Context and Problem Statement

`AGENTS.md` makes a changelog entry part of every change, and the entry went under
`## [Unreleased]` in `docs/CHANGELOG.md`. Of the 35 pull requests merged between 2026-11-29
and 2026-12-03, 33 edited that file. Two pull requests that both insert a section directly
below the same heading always conflict as text. `main` requires up-to-date branches, GitHub's
`update-branch` refuses a conflicting merge, and every local resolution starts another full CI
run: 69 runs for 35 pull requests, 537 of 1,208 runner minutes spent on runs after the first.
A merge queue (ADR-0381) does not help on its own: a merge group with a conflict is dropped
from the queue.

At the same time the block had outgrown its name: 18,256 lines and 721 sections under
`[Unreleased]`, although every one of them had shipped. The mirror had not been refreshed since
`[0.142.2]` (2026-08-28), 115 releases earlier. How do pull requests record their changelog
entry without colliding, and what happens to the block?

## Decision Drivers

- Two pull requests must not conflict because both wrote a changelog entry.
- The hand-written entries stay: they carry the reasoning behind each change, and `AGENTS.md`
  sends every new session to them.
- The GitHub Releases stay the canonical changelog per version (ADR-0158); the file is a mirror.
- No standing credential and no bot pull request (the organisation forbids Actions to open one).
- A pull request that only moves the operator UI pin keeps its fast path (ADR-0369).

## Considered Options

- **A — One fragment file per pull request in `docs/changelog.d/`, folded into the changelog by
  hand.**
- **B — `merge=union` in `.gitattributes`.** GitHub applies no merge drivers on the server
  (mergeability, `update-branch`, merge queue), so nothing changes where the conflicts happen.
- **C — Drop the file; the changelog is only the release notes from commit subjects.** Loses
  the prose; the squash body that could carry it is not free to set in a merge queue.
- **D — Keep writing under `[Unreleased]`, resolve conflicts with a script.** Today's state; it
  costs a CI run per resolution and does not work in a merge queue.

## Decision Outcome

Chosen option: **A**, because new files never conflict, the prose stays where the next session
looks for it, and the rule is small enough to check in CI.

- **The fragment.** `docs/changelog.d/<YYYY-MM-DD>-<slug>.md`: date of writing plus a slug,
  because the pull request number does not exist yet; the name also sorts chronologically. The
  content is what used to be one `[Unreleased]` section: a `###` heading and at least one
  paragraph. `docs/changelog.d/README.md` is the writer's guide.
- **Nobody writes `docs/CHANGELOG.md` directly.** Only a fold does. `fold` in
  `.github/scripts/generate-changelog.mjs` runs `backfill`, puts each fragment verbatim at the
  top of the section of the first tag that contains the commit which added it (a fragment no
  tag contains goes under `[Unreleased]`), and deletes it. A person runs it in a pull request
  labelled `changelog-fold`; nothing runs it automatically, for the reason in ADR-0158.
- **The guard.** The CI job `changelog fragment` (`.github/scripts/changelog-fragments.mjs`)
  fails a malformed fragment and an edit of `docs/CHANGELOG.md` by a pull request that neither
  deletes a fragment nor carries `changelog-fold`. It warns when code (anything outside `docs/`
  that is not Markdown) changes without a fragment; the label `no-changelog` silences that. It
  is not a required check, so a missing fragment never blocks a merge.
- **The pin fast path (amends ADR-0369).** A pin-only pull request changes `admin-ui.json` and
  nothing else except changelog fragments. `docs/CHANGELOG.md` is no longer a companion: a pin
  bump that edits it runs the full suites (and fails the guard).
- **The old block is archived, not folded.** The 721 sections under `[Unreleased]` move verbatim
  into `docs/changelog-journal-2026-07-06-to-2026-12-03.md`, frozen; `backfill` generates the
  313 missing version sections from tags in the same pull request. Folding them into version
  sections was rejected: the entries carry dates, not commits, so assigning each to its release
  would be guesswork on 18,000 lines, and a wrong assignment is worse than an honest archive. The
  archive keeps the text greppable and leaves `[Unreleased]` empty, so it means "not released"
  again.

### Consequences

- 🟢 **Good:** The changelog no longer causes conflicts; with ADR-0381 parallel pull requests
  land without rebasing.
- 🟢 **Good:** `docs/CHANGELOG.md` shrinks from 20,762 to about 5,800 lines and is a real mirror
  again: every tag has a section, `[Unreleased]` holds only what is unreleased.
- 🟢 **Good:** After a fold, a fragment sits under the release that shipped it.
- 🔴 **Bad:** "What happened recently" now spans three places: the newest fragments, the
  changelog, and the frozen journal. `AGENTS.md` names the reading order.
- 🔴 **Bad:** Pull requests open when this lands that wrote under `[Unreleased]` conflict once
  more and move their entry into a fragment.
- 🔴 **Bad:** Labels are read when a CI run starts; a label set after the push needs a re-run of
  the job.
- ⚪ **Neutral:** `docs/adr/README.md` and `docs/middleware-agent-handoff.md` remain conflict
  hotspots; generating the ADR index is a separate decision.
- ⚪ **Neutral:** Adding fragments to the GitHub Release notes is possible later and not part of
  this decision.

## Pros and Cons of the Options

### A — Fragments, folded by hand

- 🟢 No conflict by construction; checkable in CI.
- 🔴 One more directory and a manual fold.

### B — `merge=union`

- 🟢 No effort.
- 🔴 Ignored by GitHub on the server, where the conflicts block.

### C — Release notes only

- 🟢 Nothing to write.
- 🔴 Loses the reasoning that the hand-written entries carry.

### D — Status quo with scripted resolution

- 🟢 No change of habit.
- 🔴 A CI run per resolution; incompatible with a merge queue.

## More Information

- Analysis with the numbers: Kepler note "Analyse: Merge Queue + CHANGELOG-Fragmente für main
  (2026-12-03)".
- [ADR-0158](0158-tag-only-automated-releases-with-two-phase-publish.md) — releases from commit
  subjects; the file stays a mirror refreshed by hand.
- [ADR-0369](0369-a-pin-only-pull-request-skips-the-core-suites.md) — the pin fast path; its
  companion rule changes as stated above.
- ADR-0381 (merge queue, proposed in a follow-up pull request) — the queue this makes effective.
- Code: `.github/scripts/changelog-fragments.mjs`, `.github/scripts/generate-changelog.mjs`
  (`fold`), `.github/scripts/ci-scope.mjs` (`isPinCompanion`), job `changelog` in
  `.github/workflows/ci.yml`.
