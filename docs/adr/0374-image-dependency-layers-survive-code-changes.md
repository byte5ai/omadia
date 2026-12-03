# 0374 — Image dependency layers survive code changes; the build stamp is the last layer

## Status

Proposed

- **Date:** 2026-12-03
- **Deciders:** Marcel Wege (owner), platform engineering
- **Supersedes:** —

## Context and Problem Statement

After [ADR-0373](0373-images-are-built-on-a-runner-of-their-own-architecture.md) a middleware
image leg took 6.5 to 9 minutes cold and 4.3 to 5.5 minutes with a warm cache. The layer cache
saved almost nothing, but its export cost 1 to 3.5 minutes per leg, because of the order of the
Dockerfile:

- `COPY middleware/packages` (all workspace sources) stood in front of `npm ci` in the builder,
  and `COPY --from=builder /app/packages` in front of `npm ci --omit=dev` in the runtime stage.
  Any change to a workspace package reinstalled every dependency, twice.
- `ARG IDARIA_VERSION` stood at the top of the runtime stage. A build arg is part of the cache
  key of every `RUN` after it, and the stamp differs on every build
  ([ADR-0148](0148-build-stamp-is-the-version-of-record-and-health-reports-it.md)), so apt, the
  Claude CLI and the runtime `npm ci` ran on every build.
- The last step ran `chown -R node:node /app`. That rewrote every file into a new layer:
  249 MB compressed of a 719 MB image, a second copy of `node_modules`. Every host pulled it, and
  every build uploaded it to the cache again.

The repository's Actions cache held 13 GB against its 10 GB limit, 3.2 GB of it written by pull
request builds that only the same pull request reads, so the main branch's entries were
evicted. How is the image laid out so that a code change rebuilds only what depends on code?

## Decision Drivers

- The image build is the time from merge to "can be installed"
  ([ADR-0363](0363-byte5s-own-instance-runs-released-images-on-azure.md)).
- The image keeps its contents: same files, same owners, same modes, same stamp.
- No new Dockerfile syntax and no build tooling outside the Dockerfile; operators build it too.
- No new registry artifacts next to the published images.

## Considered Options

- **A — Order the layers by how often they change: dependencies from the manifests only, the
  stamp last, ownership set when a file is created; pull request builds read main's cache and
  write none.**
- **B — BuildKit cache mounts for `~/.npm`.** Lost on every hosted runner; needs an extra action
  to carry the mount between jobs.
- **C — A registry cache on GHCR.** Faster to upload, but it adds cache tags to the public image
  packages and needs its own retention.
- **D — Keep the order and rely on the cache.** Measured: it does not hit.

## Decision Outcome

Chosen option: **A**.

- **Dependencies from the manifests only.** A `manifests` stage keeps only the
  `packages/*/package.json` files. Both `npm ci` steps run on those plus the lockfile; the
  sources and the compiled packages are copied after the install. A COPY is cached by content,
  so the install stays a hit until a manifest or the lockfile changes.
- **The stamp is the last layer.** `ARG IDARIA_VERSION`, its `ENV` and the empty-stamp warning
  come after everything else in the runtime stage. Nothing that changes per build may stand
  above a layer that does not.
- **Ownership at creation.** Everything under `/app` belongs to `node`, as before: `/app` is
  handed over while empty, every COPY into it says `--chown=node:node`, and the runtime install
  runs as `USER node`. No recursive `chown` over installed or copied trees.
- **Pull request builds read, main writes.** `middleware (build, no push)` and `admin-ui pin
  (build, no push)` read the cache of main's amd64 leg (`publish-<image>-amd64`) and write none.
  The middleware check builds with `INSTALL_SUBSCRIPTION_CLIS=true`, the published variant, so it
  can reuse those layers.

### Consequences

- 🟢 **Good:** a code-only commit rebuilds `npm run build` and the layers after it; the
  dependency layers come from the cache and are not uploaded again.
- 🟢 **Good:** the image loses the duplicate layer, about a third of its compressed size, on
  every pull by an operator, the updater and the desktop shell.
- 🟢 **Good:** the cache stays under its limit, so main's entries are not evicted.
- 🔴 **Bad (accepted):** a change to the lockfile or any workspace manifest still reinstalls
  everything; that is what it should do.
- 🔴 **Bad (accepted):** a pull request's repeated pushes no longer share a cache of their own.
  They read main's, which covers the dependency layers.
- ⚪ **Neutral:** the `manifests` stage runs on every build (a copy and a `find`, under a
  second); only its output is cached.

## Pros and Cons of the Options

### B — Cache mounts

- 🟢 Speeds up a changed lockfile too.
- 🔴 Hosted runners start empty; the mount needs an extra action to survive, and it still does
  not stop the stamp and the `chown` from invalidating the layers.

### C — Registry cache

- 🟢 Pushes at registry speed, and has no 10 GB limit.
- 🔴 Cache manifests show up as tags of the public image packages, next to the versions operators
  pull, and need a cleanup of their own. Once the layers stop changing with every commit, the
  Actions cache uploads little, so the speed is not needed.

### D — Keep the order

- 🟢 No change.
- 🔴 Measured on v0.254.2: warm legs still reinstalled the runtime dependencies and uploaded
  about 1 GB of cache each.
