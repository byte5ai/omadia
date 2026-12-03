# 0372 — A release is published when its images are pushed; desktop installers are built on request and carry the latest flag

## Status

Proposed

- **Date:** 2026-12-03
- **Deciders:** Marcel Wege (owner decision, 2026-12-03), platform engineering
- **Supersedes:** in part [ADR-0158](0158-tag-only-automated-releases-with-two-phase-publish.md)
  (the two-phase publish gated on the macOS feed, and installers built with every release) and
  [ADR-0370](0370-releases-are-tagged-one-at-a-time-and-built-in-parallel.md) (the rule that
  `promote-release` gives the latest flag to the highest published release)

## Context and Problem Statement

[ADR-0370](0370-releases-are-tagged-one-at-a-time-and-built-in-parallel.md) let the images of a
release build without waiting for the release before it. The release itself was still published
only after its desktop installers: `promote-release` waited for `desktop-apps`, and the kernel's
update check read `releases/latest`. For v0.254.0 the images were pushed 47 minutes after the
merge and the release was published 18 minutes later; for v0.253.0 it was 55 and 43 minutes.
byte5's instance and every Compose operator install images only
([ADR-0363](0363-byte5s-own-instance-runs-released-images-on-azure.md)); the installers are
needed for few releases. Each release held two macOS runners for 35 to 60 minutes. When is a
release published, who builds the installers, and what does the latest flag mean?

## Decision Drivers

- A merged `feat`/`fix` is installable on a server as soon as its images are in the registry.
- A desktop install must never be pointed at a release without its update feed (#928): the
  desktop updater asks `releases/latest` and then that release for `latest-mac.yml`.
- No change to installed desktop apps; they cannot be reconfigured from here.
- A published release must be installable: no release without its images.

## Considered Options

- **A — Publish with the images, without the latest flag; servers read the release list; the
  latest flag follows the desktop installers, which are built on request.**
- **B — As A, but keep building the installers with every release** (after publication).
- **C — Publish and flag latest with the images.** Every desktop install gets a 404 on its feed
  until installers exist, for good on a release that never gets any.
- **D — Keep ADR-0158's order** and only make the builds faster.

## Decision Outcome

Chosen option: **A**.

- **Published when the images are pushed.** `auto-release.yml` creates the release as a draft
  and `publish-release` publishes it once `publish-images` succeeded, without the latest flag.
  If an image leg failed the release stays a draft and the job fails red.
- **Servers read the release list.** The update check
  (`middleware/src/update/releaseLookup.ts`) asks `GET /repos/<repo>/releases` and takes the
  highest published version that is neither a draft nor a prerelease. It no longer reads
  `releases/latest`.
- **The latest flag belongs to the desktop installers.** It is on the highest published release
  that has the merged macOS feed attached, and only `desktop-apps.yml` moves it (`flag-latest`).
  Desktop installs and the download links that follow `releases/latest` see the last release
  with installers.
- **Installers on request.** `desktop-apps.yml` is started by hand with the tag of a published
  release. `auto-release.yml` no longer calls it.

### Consequences

- 🟢 **Good:** time from merge to "can be installed" is the image build, about 15 minutes with
  a warm cache, instead of the image build plus the macOS installers.
- 🟢 **Good:** no macOS runners per release.
- 🔴 **Bad (accepted):** desktop apps get an update only when someone asks for a build. The
  "Latest" badge on the Releases page names the last release with installers, not the newest.
- 🔴 **Bad (accepted):** a kernel older than this decision still reads `releases/latest` and
  is offered only releases that got installers. `POST /api/v1/admin/update` takes any release
  version, so such an instance can be moved once; from then on it reads the list. The release
  that carries this decision gets installers so that every instance is offered it.
- 🔴 **Bad (accepted):** the protection of desktop installs rests on electron-updater reading
  `releases/latest`. It does while the desktop version is plain semver (`allowPrerelease`
  false). A prerelease version scheme moves it to `releases.atom`, where a published release
  without installers would be offered; ADR-0158 used a draft to be safe against that. Such a
  scheme needs a new decision here first.
- 🔴 **Bad (accepted):** the release list costs one request like `releases/latest` did, but a
  burst of more than 30 releases between two checks could hide a higher version behind the
  page. Releases are listed newest first; 30 is far above any day so far.
- ⚪ **Neutral:** ADR-0370 stands otherwise: one tag at a time, images in parallel, floating
  image tags follow the registry.

## Pros and Cons of the Options

### B — Installers with every release, after publication

- 🟢 Desktop apps stay as current as servers.
- 🔴 Two macOS runners for up to an hour per release, several at once on a busy day, for
  installers few releases need.

### C — Publish and flag latest with the images

- 🔴 Breaks update checks of every desktop install until installers exist (#928).

### D — Keep the order

- 🔴 The macOS builds and Apple's notarization set the pace of every server update.

## More Information

- `.github/workflows/auto-release.yml` (`publish-release`), `.github/workflows/desktop-apps.yml`
  (`flag-latest`), `middleware/src/update/releaseLookup.ts`,
  `middleware/test/updateReleaseLookup.test.ts`.
- Related: ADR 0148 (build stamp), ADR 0156 (self-update), ADR 0158, ADR 0363, ADR 0370.
