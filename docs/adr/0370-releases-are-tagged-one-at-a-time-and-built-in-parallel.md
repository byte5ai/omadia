# 0370 — Releases are tagged one at a time; their artifacts build in parallel and never move a pointer backwards

## Status

Proposed

- **Date:** 2026-12-02
- **Deciders:** Marcel Wege (owner), platform engineering
- **Supersedes:** — (refines [ADR-0158](0158-tag-only-automated-releases-with-two-phase-publish.md))

## Context and Problem Statement

`auto-release.yml` was one concurrency group: a release run started only when the run before it
had ended, and a run ends with the desktop installers (macOS arm64 about 35 minutes, Intel
longer). The images of the next release therefore waited for installers of the previous one.
For v0.253.0, a release that only moved the operator UI pin, the image build started 40 minutes
after the merge and took 14 more. byte5's instance runs released images only
([ADR-0363](0363-byte5s-own-instance-runs-released-images-on-azure.md)), so that wait is the
time from "merged" to "can be installed". What has to be serialized in a release, and what not?

## Decision Drivers

- A merged `feat`/`fix` should be installable as fast as its images build.
- Two releases must never get the same version.
- With artifacts in parallel, an older release can finish after a newer one. `:latest`, `:X.Y`
  and the release's latest flag must not go back to a lower version.
- The two-phase publish of ADR-0158 (draft until the macOS feed is attached) stays as it is.

## Considered Options

- **A — Serialize only the tagging job; guard every floating pointer.**
- **B — Keep one group for the workflow** (the state before).
- **C — Serialize per artifact kind** (one group for images, one for installers).
- **D — Skip the installers for UI-only releases.**

## Decision Outcome

Chosen option: **A**.

- **One tag at a time.** The `release` job (read last tag, push next tag, create the draft) is
  the only job in a concurrency group (`auto-release-tag`). It takes seconds.
- **Artifacts in parallel.** `publish-images` and `desktop-apps` of different releases run side
  by side. `desktop-apps` keeps its own group per tag.
- **Floating image tags only move forward.** `publish-images.yml` reads the repository's version
  tags before it builds. `:latest` is pushed only for the highest version, `:X.Y`/`:vX.Y` only
  for the highest version of that minor. `:X.Y.Z` and `:vX.Y.Z` are always pushed. This also
  covers the manual dispatch for an old tag, which could move `:latest` back before. A tag list
  that cannot be read fails the job.
- **The latest flag only moves forward.** `promote-release` publishes its draft as before, but
  flags it latest only when no higher version is already published.
- **One build cache per image.** The three image legs shared one cache entry and overwrote each
  other's layers; each now has its own scope.

### Consequences

- 🟢 **Good:** The image build starts right after the tag, whatever the previous release is
  still doing.
- 🟢 **Good:** A manual `publish-images` run for an old tag can no longer take `:latest`.
- 🔴 **Bad, accepted:** The tag list is read before the build. If a newer release is tagged
  after that read and its build still finishes first, the older build moves `:latest` (or `:X.Y`)
  back until the next release. It needs a newer build to overtake an older one by more than its
  head start; a version pin (`IDARIA_VERSION`) is not affected.
- 🔴 **Bad:** Several releases in a row now hold several macOS runners at once instead of one
  after another. The total is the same.
- 🔴 **Bad:** GitHub keeps one pending job per concurrency group. A third push while one
  `release` job runs and one waits cancels the waiting one, and its run shows as cancelled. The
  surviving job reads every commit since the last tag, so nothing is left out of a release.
- ⚪ **Neutral:** Every release still builds all three images and all installers; the middleware
  image carries the version stamp and cannot be reused across versions
  ([ADR-0148](0148-build-stamp-is-the-version-of-record-and-health-reports-it.md)).

## Pros and Cons of the Options

### A — Serialize the tag, guard the pointers

- 🟢 Removes the wait without touching what a release contains.
- 🔴 Ordering is now a property the workflow has to keep, not one it gets for free.

### B — One group

- 🟢 Order for free.
- 🔴 Every release waits for the slowest job of the one before.

### C — Groups per artifact kind

- 🔴 The one-pending-job rule would cancel the image build of a middle release: a published
  version without images.

### D — No installers for UI-only releases

- 🔴 The desktop app bundles the UI; a release without installers stays a draft under ADR-0158.
