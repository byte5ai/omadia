# 0363 — byte5's own instance runs released images on Azure; the Fly instance and its deploy script are retired

## Status

Accepted

- **Date:** 2026-11-30
- **Deciders:** Marcel Wege (owner decision, 2026-11-30)
- **Supersedes:** in part [ADR-0148](0148-build-stamp-is-the-version-of-record-and-health-reports-it.md)
  (only the rule that byte5's own Fly instance is deployed through `scripts/fly-deploy.sh`)

## Context and Problem Statement

byte5 ran two instances of idaria: a Fly instance (`odoo-bot-middleware`, `odoo-bot-harness`
and six sidecar apps) that grew out of the first prototype, and an Azure host
(`idaria.byte5.net`) that was set up in October 2026 as the production target. The Fly
instance was the one every change was deployed to and verified on. It was built from a commit
of `main` by `scripts/fly-deploy.sh`, with a lock, a config-diff gate and live checks that
existed only for these two apps. Which of the two is byte5's instance, and how does a change
reach it?

## Decision Drivers

- One instance to operate, pay for and keep consistent with Teams, Entra and the channels.
- byte5 should run what operators run: the published images and the self-updater.
- The Fly apps carried the history of the prototype: old app names, an unversioned deploy
  recipe, bot registrations bound to `fly.dev` hosts.
- A deploy path that only one deployment uses is maintenance without a second user.

## Considered Options

- **A — Azure is the instance, on released images; the Fly instance and its script go**
- **B — Keep both: Fly as staging for commits of `main`, Azure as production**
- **C — Keep Fly as the instance and drop Azure**

## Decision Outcome

Chosen option: **A**.

- byte5's own instance is `idaria.byte5.net` (API `api.idaria.byte5.net`) on Azure. It is
  built up fresh; the state of the Fly instance is archived, not restored.
- It runs the published release images and is updated through Admin → Update, the same
  self-update path every Compose operator has ([ADR-0156](0156-operator-triggered-self-update-through-an-isolated-updater.md)).
  The version it reports on `/health` is a release tag, not `sha-<8>`.
- A change is live on byte5's instance only after it is merged to `main`, tagged by
  `auto-release` and applied by an update. Deploying a commit to byte5's instance is no
  longer a supported path.
- `scripts/fly-deploy.sh` and `docs/fly-deploy.md` are removed. The Fly apps `odoo-bot-*`
  are shut down and are removed from the Fly account.
- Fly stays a deployment target of the product: `fly/deploy.sh`, the `fly/*.fly.toml`
  templates and the updater's Fly engine are unchanged.
- The rest of ADR-0148 stands: the build stamp is the running version, `/health` reports it,
  an unstamped image warns at build time.

### Consequences

- 🟢 **Good:** byte5 exercises the release, image and self-update path on every update, the
  path operators depend on.
- 🟢 **Good:** One instance, one set of bot registrations and redirect URIs, no repo script
  that names private app names.
- 🔴 **Bad, accepted:** No instance runs an unreleased commit any more. Live verification of
  a change happens after its release; before that, verification is local (Compose) or in CI.
  A `chore:` or `docs:` merge alone produces no release and therefore no update.
- 🔴 **Bad, accepted:** The live checks of the script (`wss://` upgrade answered `401`
  without a session, `Secure` cookies on both hosts) are no longer run after every deploy.
- ⚪ **Neutral:** The infrastructure description of the Azure host (Bicep, cloud-init,
  runbook) stays outside the public repository.

## Pros and Cons of the Options

### A — Azure is the instance, on released images

- 🟢 Same path as operators; nothing instance-specific left in the repository.
- 🔴 Slower loop from merge to live.

### B — Fly as staging, Azure as production

- 🟢 A commit can be tried on a real instance with real channels before its release.
- 🔴 Two instances compete for the same Teams tenant and bot identities; two sets of
  secrets, plugins and data to keep apart; the deploy script stays.

### C — Keep Fly, drop Azure

- 🟢 No migration of habits.
- 🔴 Keeps the prototype's names and the private deploy recipe; the pin of a self-update
  does not survive a later `fly deploy` (ADR-0156).

## More Information

- [ADR-0148](0148-build-stamp-is-the-version-of-record-and-health-reports-it.md),
  [ADR-0156](0156-operator-triggered-self-update-through-an-isolated-updater.md),
  [ADR-0158](0158-tag-only-automated-releases-with-two-phase-publish.md).
- `AGENTS.md`, section "Unsere Hauptinstanz"; `docs/deployment.md` for the product's
  deployment targets.
