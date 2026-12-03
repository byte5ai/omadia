# 0373 — Images are built on a runner of their own architecture and joined by digest

## Status

Accepted

- **Date:** 2026-12-03
- **Deciders:** Marcel Wege (owner), platform engineering
- **Supersedes:** —

## Context and Problem Statement

`publish-images.yml` built each image for `linux/amd64` and `linux/arm64` in one job on an amd64
runner; the arm64 half ran under QEMU. For v0.254.0 the middleware image took 46 minutes, 40 of
them in the emulated half: `npm run build` 1199 s (98 s natively), the two `npm ci` steps 652 s
and 535 s. With a warm layer cache the image took 10 to 15 minutes, but every change to
`package-lock.json` or the sources invalidates those layers, and a release is installable only
when its images are pushed
([ADR-0363](0363-byte5s-own-instance-runs-released-images-on-azure.md)). How are the two
architectures built?

## Decision Drivers

- The image build is the time from merge to "can be installed".
- Both architectures stay: Apple Silicon and arm64 hosts pull the same tags.
- A version tag must never name an image that one architecture cannot pull.
- No change to the Dockerfiles, which operators also build themselves.

## Considered Options

- **A — One job per image and architecture on a native runner, pushed by digest; a `manifest`
  job joins them under the tags.**
- **B — Cross-compile in the Dockerfile** (`FROM --platform=$BUILDPLATFORM` for the build stage).
- **C — Keep QEMU and rely on the layer cache.**
- **D — Drop arm64.**

## Decision Outcome

Chosen option: **A**.

- `build` runs for every image on `ubuntu-latest` (amd64) and `ubuntu-24.04-arm` (arm64), builds
  one platform and pushes it **by digest**, without a tag. Each leg has its own cache scope.
- `manifest` runs per image, takes the two digests and creates the exact tags (`:X.Y.Z`,
  `:vX.Y.Z`, or `:edge` and `:sha-<short>`) on the image that joins them. With one digest it
  fails and tags nothing; with none (the image's Dockerfile is not in the tree, or both legs
  failed) it tags nothing.
- `floating` (ADR-0370) now follows `manifest`.

### Consequences

- 🟢 **Good:** no emulation; the arm64 leg costs what the amd64 leg costs.
- 🟢 **Good:** a tag appears only when both architectures are in the registry. Before, one
  failed platform failed the whole build; that is unchanged in effect.
- 🔴 **Bad (accepted):** six build jobs and three manifest jobs per run instead of three, and
  untagged per-architecture manifests in the registry, which GHCR lists as untagged versions.
- 🔴 **Bad (accepted):** depends on GitHub's hosted arm64 runners, free for public repositories.
  A private fork without them has to change `runs-on`.
- ⚪ **Neutral:** provenance and SBOM attestations are produced per architecture and carried
  into the joined image by `imagetools create`.

## Pros and Cons of the Options

### B — Cross-compile in the Dockerfile

- 🟢 One job, no manifest step.
- 🔴 The images carry native modules (argon2, sharp, better-sqlite3) and `npm ci` per target;
  splitting what may run on the build platform from what must run on the target changes the
  Dockerfile operators build from, for the same result.

### C — Keep QEMU

- 🔴 Fast only while the cache holds; a lockfile change costs 40 minutes.

### D — Drop arm64

- 🔴 Breaks every arm64 host and Apple Silicon Docker user.

## More Information

- `.github/workflows/publish-images.yml` (`build`, `manifest`, `floating`).
- Related: ADR 0158 (image tags), ADR 0364 (operator UI image), ADR 0370 (floating tags).
