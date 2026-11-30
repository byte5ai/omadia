# 0364 — The operator UI lives in its own repository; the core pins a commit and publishes the image under the unchanged name

## Status

Proposed

- **Date:** 2026-11-30
- **Deciders:** Marcel Wege (owner decision of 2026-11-30)
- **Supersedes:** in part [ADR-0155](0155-lume-token-tier-is-the-single-source-of-the-operator-ui-theme.md),
  [ADR-0159](0159-web-ui-i18n-plain-json-catalogs-and-ratchets.md) and
  [ADR-0160](0160-web-ui-loading-boundaries-and-true-404-status.md), as far as they bind code in
  this repository. Amends [ADR-0161](0161-web-ui-same-origin-front-and-runtime-proxy.md) and
  [ADR-0154](0154-desktop-shell-supervises-the-unmodified-stack-with-bundled-postgres.md);
  refines [ADR-0066](0066-plugin-ui-runs-in-a-same-origin-frame-with-a-fixed-style-vocabulary.md).

## Context and Problem Statement

The operator UI (`web-ui/`, a Next.js app) has been rebuilt as a separate application,
`byte5ai/idaria-admin`: Next.js 16 standalone, its own `Dockerfile` at the repository root,
entry `idaria-server.mjs`, port 3000, and the same runtime contract as before (`MIDDLEWARE_URL`,
`WEB_UI_PUBLIC_SCHEME`, `UI_FRAME_ANCESTORS`, the `IDARIA_VERSION` build stamp, `/health`, the
`/bot-api/*` and `/p/*` proxies, the `/idaria-ui/canvas` WebSocket relay and
`/.well-known/idaria-ui`). Keeping two UIs is not an option. Every existing install runs the
image `ghcr.io/byte5ai/idaria-web-ui` as the compose service `web-ui`, and the updater sidecar
(`UPDATER_SERVICES: middleware,web-ui`) recreates those containers under the same image name
with a new tag. Where does the UI source live, which version does a user run, and how does a
UI change reach an install?

## Decision Drivers

- Existing installs must receive the new UI through the update path they already have, without
  editing their compose file, Fly apps or Render blueprint.
- One version of record ([ADR-0148](0148-build-stamp-is-the-version-of-record-and-health-reports-it.md)):
  `/health` of both processes and the updater must keep agreeing on one release tag.
- The UI calls the kernel's HTTP API, so a UI build is only correct against the kernel it was
  built for.
- The UI is developed at its own pace, with its own toolchain, tests and design tokens.
- The desktop app keeps bundling the UI ([ADR-0154](0154-desktop-shell-supervises-the-unmodified-stack-with-bundled-postgres.md)).

## Considered Options

- **A — Keep the UI in the core repository** (replace `web-ui/` with the new app in place).
- **B — Own repository with its own image name and version line.** The admin repo releases
  `idaria-admin` images on its own tags; the updater, compose, Fly and Render track two versions.
- **C — Own repository; the core pins an admin commit and builds the UI image from it,
  stamped with the core version, under the unchanged image name.**

## Decision Outcome

Chosen option: **C**, because it is the only option that keeps one version of record and the
unchanged update path while letting the UI live and be tested on its own.

- **Source.** `web-ui/` is removed from this repository. The operator UI lives in
  `byte5ai/idaria-admin`.
- **The pin.** `admin-ui.json` at the repository root names the admin repository and one full
  40-character commit sha (`{ "repository": "byte5ai/idaria-admin", "ref": "<sha>" }`). That sha
  is the UI this core commit ships. It is also the compatibility statement: the UI's API layer
  must match this kernel.
- **One version of record.** Release CI (`.github/workflows/publish-images.yml`) checks out the
  pinned commit into `./web-ui` and builds `./web-ui/Dockerfile` with the same `IDARIA_VERSION`
  stamp and tags as the middleware image. The image name `ghcr.io/byte5ai/idaria-web-ui`, the
  compose service `web-ui`, `UPDATER_SERVICES`, `fly/web-ui.fly.toml` and `render.yaml` do not
  change. A pinned commit without a `Dockerfile` fails the release leg; it is never skipped.
- **One checkout path.** The composite action `.github/actions/checkout-admin-ui` validates the
  pin and checks the admin commit out into `./web-ui` with the read-only deploy key
  `IDARIA_ADMIN_DEPLOY_KEY`; `publish-images.yml`, `desktop-apps.yml` and `build.yml` use it.
  Locally, `node scripts/admin-ui-checkout.mjs` does the same (detached, `--ref` to override,
  never touches a `web-ui/` with uncommitted changes). `/web-ui/` is gitignored.
- **Desktop.** `desktop-apps.yml` builds the bundled UI from the same pin, so
  `desktop/scripts/stage-runtime.mjs`, `desktop/src/paths.ts` and `electron-builder.yml` read
  `./web-ui` as before.
- **CI.** The `web-ui` job, its `audit` leg, its Dependabot blocks and the `web-ui (build, no
  push)` image job leave this repository; the admin repository runs its own. `build.yml` gains
  `admin-ui pin (build, no push)`, which builds the pinned commit without pushing for pull
  requests from this repository that change the pin or its wiring.
- **Plugin UI vocabulary stays in the core.** The stylesheet core serves to plugin UIs
  ([ADR-0066](0066-plugin-ui-runs-in-a-same-origin-frame-with-a-fixed-style-vocabulary.md)) is a
  kernel contract. Its generator moves to `middleware/scripts/build-plugin-ui-css.mjs`, its
  sources (`plugin-ui.source.css`, `theme.css`, `tailwind-bridge.css`) to
  `middleware/assets/plugin-ui/src/`, and the drift check to the middleware CI job. These three
  files are a frozen copy of the Lume tokens as of the split and the only source of the plugin
  UI vocabulary; the admin repository has its own design tokens.
- **Contracts the core can no longer read.** Tests that read UI source to catch drift keep their
  kernel half and pin the UI's value as a literal (the MCP input reply prefix in
  `middleware/test/mcpInputReplyContract.test.ts`, the shell locales in
  `desktop/test/shellLocale.test.mts`). A change on either side moves the literal in the pin bump.

### Consequences

- 🟢 **Good:** One version of record: the core release tag stamps both images, and `/health`
  of the UI reports the same version as the kernel.
- 🟢 **Good:** The update path is unchanged; every existing install receives the new UI as an
  ordinary update of the `web-ui` service.
- 🟢 **Good:** The UI is developed, tested and reviewed in its own repository with its own
  toolchain, without slowing the core's CI.
- 🔴 **Bad:** A UI change reaches users only through a pin bump in the core, and only a `feat:`
  or `fix:` merge cuts a release ([ADR-0158](0158-tag-only-automated-releases-with-two-phase-publish.md)).
  A UI fix that is merged in the admin repository is not shipped until someone bumps the pin.
- 🔴 **Bad:** The pin is the compatibility statement between UI and kernel. A kernel API change
  that the pinned UI does not follow breaks the UI at release, and no test in this repository
  exercises the UI against the kernel any more.
- 🔴 **Bad:** While `byte5ai/idaria-admin` is private, the public repository no longer contains
  the UI source: building the full stack from source needs access to that repository, and
  release CI needs the deploy key `IDARIA_ADMIN_DEPLOY_KEY`. Fork pull requests receive no
  secrets, so they cannot build the UI; `admin-ui pin` runs only for same-repository pull
  requests.
- 🔴 **Bad:** The 300 web-ui test files and the i18n catalog and literal checks leave this
  repository's CI; their coverage now depends on the admin repository's CI.
- 🔴 **Bad:** The plugin UI vocabulary is a frozen copy of the tokens. Palette and light/dark
  switches still reach plugin UIs through the CSS variables, but a later token change in the
  admin repository does not, until someone carries it over here.
- ⚪ **Neutral:** The required status checks `web-ui (lint + typecheck + vitest)`,
  `audit (high+critical block) (web-ui)` and `web-ui (build, no push)` disappear; branch
  protection is updated by an admin.

## Pros and Cons of the Options

### A — Keep the UI in the core repository

- 🟢 One repository, one CI run, kernel and UI always change together; no deploy key.
- 🔴 The rebuilt app would replace `web-ui/` wholesale and drag its toolchain, tests and
  Dependabot traffic back into the core's slow CI.
- 🔴 The UI keeps no life of its own; every UI change is a core PR.

### B — Own repository, own image name and version line

- 🟢 Fully independent releases; no pin to bump.
- 🔴 Existing installs run `idaria-web-ui`; a new image name strands them on the old UI unless
  every compose file, Fly app and Render blueprint is edited by hand.
- 🔴 Two versions of record: the updater, `/health` and the update page must track and match
  two version lines, and nothing states which UI version fits which kernel.

### C — Own repository, core pins a commit (chosen)

- 🟢 Unchanged image name and update path; one version of record; an explicit compatibility pin.
- 🔴 A pin bump is needed to ship any UI change; the private repository needs a deploy key and
  excludes forks.

## Records this touches

- [ADR-0161](0161-web-ui-same-origin-front-and-runtime-proxy.md) (same-origin front, runtime
  proxy): **amended.** The contract is unchanged; the files it names (`web-ui/app/_lib/…`,
  `web-ui/proxy.ts`, `web-ui/Dockerfile`, `scripts/runtime/idaria-server.mjs`) now live in
  `byte5ai/idaria-admin`, under that repository's layout.
- [ADR-0154](0154-desktop-shell-supervises-the-unmodified-stack-with-bundled-postgres.md)
  (desktop shell): **amended.** The shell still bundles the unmodified UI build; that build is
  made from the pinned admin commit.
- [ADR-0066](0066-plugin-ui-runs-in-a-same-origin-frame-with-a-fixed-style-vocabulary.md)
  (plugin UI vocabulary): **refined.** The decision stands; the stylesheet is generated from a
  frozen copy of the tokens in `middleware/assets/plugin-ui/src/` instead of the shell's own,
  and the drift check runs in the middleware CI job.
- [ADR-0155](0155-lume-token-tier-is-the-single-source-of-the-operator-ui-theme.md) (Lume token
  tier): **superseded in part.** In this repository only the frozen plugin UI vocabulary source
  remains; "one token file shared by the shell and the plugin stylesheet" no longer holds,
  because the admin repository keeps its own tokens. Lume as the design language is not changed
  here.
- [ADR-0159](0159-web-ui-i18n-plain-json-catalogs-and-ratchets.md) (i18n catalogs and
  ratchets): **superseded in part.** The operator UI catalogs, their checks and the literal
  ratchet leave this repository. The rule for in-tree plugin manifests (`npm run
  manifest:i18n:check` in the middleware job) and the desktop shell's own string tables stay and
  are unchanged.
- [ADR-0160](0160-web-ui-loading-boundaries-and-true-404-status.md) (loading boundaries):
  **superseded in part.** It bound only `web-ui/app/` and its guard test; no code in this
  repository is bound by it any more.
- [ADR-0010](0010-lume-icon-and-state-glyph-adoption.md) (Lume icons, state as glyph): **not
  changed.** Its code already moved to `byte5ai/idaria-ui-support` (#1682, see its errata); it
  bound no `web-ui/` code.
- ADRs whose UI half lived in `web-ui/` while their kernel half stays here (for example
  [0006](0006-in-context-background-stream-surfacing.md),
  [0216](0216-operator-config-writes-carry-an-expected-revision.md),
  [0277](0277-agent-config-writes-carry-a-revision-per-resource.md),
  [0310](0310-web-chat-uploads-are-stated-by-the-kernel-route-that-stored-them.md),
  [0333](0333-web-chat-uploads-are-checked-by-content-and-capped-per-account.md)) are not
  changed: the kernel half remains binding here, the UI half is the admin repository's to keep.

## More Information

- Pin: `admin-ui.json`. Local checkout: `scripts/admin-ui-checkout.mjs`. CI checkout:
  `.github/actions/checkout-admin-ui/action.yml`.
- Release: `.github/workflows/publish-images.yml` (called by `release.yml` and
  `auto-release.yml`, which pass `IDARIA_ADMIN_DEPLOY_KEY`); desktop:
  `.github/workflows/desktop-apps.yml`; pin smoke: `.github/workflows/build.yml`.
- Plugin UI vocabulary: `middleware/scripts/build-plugin-ui-css.mjs`,
  `middleware/assets/plugin-ui/src/`, `middleware/test/pluginUiVocabulary.test.ts`,
  `specs/470-dev-platform-plugin/plugin-ui-vocabulary.md`.
