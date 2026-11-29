# 0362 — The product name is idaria: a hard cut with a one-time instance migration

## Status

Accepted

- **Date:** 2026-11-29
- **Deciders:** Marcel Wege (owner decisions of 2026-11-29)
- **Supersedes:** none. No accepted record changes its decision; see "Records this touches".

This is the one record that keeps the old name on purpose. The CI gate below allowlists it.

## Context and Problem Statement

The product is renamed from omadia to idaria. The old name is in env vars, npm scope, plugin
ids, cookies, webhook headers, a well-known path, mDNS, MCP tool prefixes, browser storage
keys, container images, compose names, desktop and mobile app ids, domains, repositories,
database objects, and in every document. How far does the rename go, and what happens to
installations that already exist? No installation serves external users yet, which is the
only reason a clean answer is available now.

## Decision Drivers

- One name everywhere: a half-renamed system is harder to operate than either state.
- No installation serves external users, so a compatibility window protects nobody.
- Permanent alias code in the kernel (two env names, two cookie names, two header names)
  grows and is never removed in practice.
- Existing instances must keep their data: plugin ids, schemas and roles are stored state.
- The rename must be repeatable, because open pull requests and the plugin repositories
  carry the old name too.

## Considered Options

- **A — Hard cut, plus a one-time migration per existing instance.**
- **B — Compatibility window with dual names.**
- **C — Rename only user-visible surfaces; keep technical identifiers.**
- **D — Rename code and configuration; leave history (ADRs, changelog, specs) untouched.**

## Decision Outcome

Chosen option: **A**, because the only reason to carry old names is a consumer that cannot
change at once, and there is none. Everything below is decided.

**Name.** The product is `idaria`. Prose, UI and docs always write it lowercase, also at the
start of a sentence. Code identifiers follow their casing convention: `IDARIA_*` for env vars
and constants, `Idaria` inside PascalCase and camelCase identifiers.

**Renamed, without a window.**

- Env vars `OMADIA_*` → `IDARIA_*`.
- npm scope and plugin ids `@omadia/*` → `@idaria/*`. Plugin ids of the form `de.byte5.*` are
  unaffected.
- Cookies `omadia_session` and `omadia_login_device`; webhook headers `x-omadia-signature`,
  `x-omadia-event` and the rest of the `x-omadia-*` family; `/.well-known/omadia-mcp-client`;
  mDNS `_omadia._tcp`; MCP tool prefix `mcp__omadia__`; browser storage keys.
- Container images `ghcr.io/byte5ai/omadia-*`; compose database, user and network names.
- Desktop `appId` `ai.omadia.desktop` → `ai.idaria.desktop`; mobile `ai.omadia.ui` →
  `ai.idaria.ui`.
- Domains `omadia.ai` → `idaria.ai` (the plugin hub becomes `hub.idaria.ai`).
- GitHub repositories `byte5ai/omadia*` → `byte5ai/idaria*`. The organisation stays `byte5ai`.

**Existing instances.** A one-time migration, run once per instance, carries them over:
plugin ids in stored data, `plg_omadia_*` schemas, `omadia_plg_*` roles, renamed columns, the
installed-plugin registry and vault namespaces. It is not kept as permanent kernel
compatibility code. Database objects created by earlier migrations are renamed by one new
migration per series that owns them (core `0126`, knowledge graph `0041`): the core series
runs before the knowledge-graph series at boot, so a single core migration would not find the
knowledge-graph tables on a fresh database. Already-applied migration files are never edited.
Rows of the receipt chain (`turn_receipts`, checkpoints, stream heads, the anchor file) are
not rewritten: they are hash-chained and signed, so the old plugin ids stay there as data.
The tool is `scripts/rebrand/migrate-instance.mjs`; its runbook is
[`docs/rebrand-instance-migration.md`](../rebrand-instance-migration.md).

**History.** Accepted ADRs, the changelog and old specs are renamed mechanically, brand token
only. This is a one-time, explicitly sanctioned exception to "ADRs are immutable once
Accepted" ([README](README.md)): no decision, option or consequence changes, only the product
name. It is not a precedent for any other edit to an accepted record.

**Not renamed.** Git history, tags, published releases, closed issues and pull-request text,
and already-applied SQL migration files. Side repositories deferred: `omadia-website`,
`omadia-byte5-plugins`, `omadia-deck`, `omadia-proof`, `omadia-pre-public-history`,
`omadia-x`, `omadia-strategist`, `omadia-monty-python`.

**Kept on purpose.** Five string constants keep the old name because they are inputs to
signatures, key derivation or idempotency keys of data that already exists. Renaming them
changes no visible name and destroys stored state:

- `omadia-audit-checkpoint-v1`: signing domain of stored audit checkpoints.
- `omadia/dataset-cell-encryption/v1`: key-derivation label of encrypted dataset cells.
- `omadia/dataset-link-key/v1`: derives the persisted link-key columns.
- `omadia-teams-app:`: hash input of the stable Teams app id used for catalog upload.
- `omadia-teams-publisher` (Microsoft 365 connector): unique name of the publisher app in
  the customer's Entra tenant.

Each carries a comment that says so and is listed by exact string in the gate's allowlist.

**Azure objects of existing agents.** The kernel finds an agent's Entra app registration
(`uniqueName` `<prefix>-teams-bot-<slug>`) and Azure bot (handle `<prefix>-<slug>-<appId8>`)
by name, and both names are immutable. So the prefix is stored per Teams identity
(`agent_teams_identities.name_prefix`, core migration 0127): rows that exist when it runs keep
`omadia`, new rows get `idaria`, and a reset, which deletes the old objects, moves the row to
`idaria`. Resume and reset use the stored prefix, so agents provisioned before the rename keep
working and new agents are named idaria. A kept constant was rejected here: it would name
every new agent's objects with the old brand.

**Enforcement.** A CI gate fails on any tracked file that contains the old name outside an
allowlist (this record, the applied migrations, the rename migrations, the codemod itself,
the five kept constants, the deferred repository names).
The re-runnable codemod `scripts/rebrand/rebrand-idaria.mjs` is the source of the rename. It
is reused for the plugin repositories and to rebase open pull requests.

### Consequences

- 🟢 **Good:** One name in code, config, UI, docs and infrastructure; no alias code to carry.
- 🟢 **Good:** The kernel gains no permanent compatibility layer; the migration runs once and
  is then dead weight that can be deleted.
- 🟢 **Good:** The gate keeps the old name from creeping back through copy-paste or old branches.
- 🔴 **Bad:** Existing desktop installs must be reinstalled: the new `appId` has no
  auto-update bridge from the old one.
- 🔴 **Bad:** Every operator renames env vars on upgrade; an old name is simply ignored.
- 🔴 **Bad:** Sessions are invalidated once (new cookie name).
- 🔴 **Bad:** Registered OAuth and CIMD clients and webhook receivers must be re-registered or
  updated; receivers that check `x-omadia-*` headers or the well-known path break until they do.
- 🔴 **Bad:** Open pull requests conflict and are rebased by re-running the codemod.
- 🔴 **Bad:** The old container image names and the old hub domain stop being served.
- ⚪ **Neutral:** Old commits, tags, releases and closed issues keep the old name, so searching
  history needs both names.
- ⚪ **Neutral:** The deferred side repositories keep the old name until their own rename.

## Pros and Cons of the Options

### A — Hard cut with one-time migration

- 🟢 Cleanest end state; smallest long-term code.
- 🟢 Fits the facts: no external users to protect.
- 🔴 Every consumer breaks at once; the migration must be right the first time per instance.

### B — Compatibility window with dual names

- 🟢 Operators and receivers move at their own pace.
- 🔴 Needs dual reading for env, cookies, headers, ids and schemas, each with its own removal
  date and test matrix; windows tend to outlive their date.
- 🔴 Protects consumers that do not exist yet.

### C — Rename user-visible surfaces only

- 🟢 Least work and no data migration.
- 🔴 The old name stays in env vars, ids, images and schemas, so operators and plugin authors
  keep meeting it; the rename is later done again, at higher cost.

### D — Leave history untouched

- 🟢 Preserves the text of accepted records and honours their immutability rule.
- 🔴 Hundreds of documents keep naming a product that no longer exists, and the CI gate would
  need a large allowlist that hides real misses. The mechanical rename changes no decision.

## Records this touches

None of these changes its decision; only names inside them change, so all stay Accepted.

- [ADR-0001](0001-plugin-distribution-via-signed-zip.md), signed ZIP distribution: unchanged;
  the hub domain and plugin ids are renamed, the ZIP-plus-`sha256` model is not.
- [ADR-0002](0002-mit-license-for-oss-core.md), MIT licence: unchanged; the licence is
  independent of the name.
- [ADR-0007](0007-mcp-client-id-metadata-documents.md), CIMD: unchanged; the document path
  becomes `/.well-known/idaria-mcp-client` and clients register again.
- [ADR-0011](0011-readme-as-landing-page.md), README as landing page: unchanged; the
  guidelines apply to the renamed README.
- [ADR-0041](0041-conductor-webhook-hardening.md), webhook hardening: unchanged; the
  `x-omadia-*` headers become `x-idaria-*`, signing, retention and rotation grace stay.
- [ADR-0047](0047-built-in-plugins-seeded-reconciled-sticky-uninstall.md), built-in plugins:
  unchanged; seeding and reconcile run on the new ids, and the one-time migration rewrites
  stored ids so sticky uninstalls survive.
- [ADR-0049](0049-plugin-api-semver-snapshot-and-compat-core.md), plugin-api semver: unchanged
  in rule. Renaming exported symbols and the package scope is a breaking change by its
  wording, and is taken as one deliberate major-class break with no deprecation path, as the
  hard cut decides. The snapshot is regenerated.
- [ADR-0050](0050-plugin-database-access-declared-granted-and-kernel-run-migrations.md),
  plugin database access: unchanged; ledger names, `plg_omadia_*` schemas and
  `omadia_plg_*` roles are renamed by the one-time migration, the grant model is not.
- [ADR-0109](0109-password-sign-in-rate-limiting-pairs-and-device-cookie.md), sign-in limiting:
  unchanged; `omadia_login_device` becomes `idaria_login_device`, so existing devices count as
  unknown once.
- [ADR-0148](0148-build-stamp-is-the-version-of-record-and-health-reports-it.md), build stamp:
  unchanged; `OMADIA_VERSION` becomes `IDARIA_VERSION`, with the same kinds and `/health` contract.
- [ADR-0150](0150-compose-minimal-core-with-opt-in-overlays-and-prebuilt-images.md), compose
  and prebuilt images: unchanged; image names, database, user and network names change.
- [ADR-0152](0152-desktop-installers-signing-and-auto-update.md), desktop installers: unchanged;
  the new `appId` means no update path from existing installs, accepted above.
- [ADR-0156](0156-operator-triggered-self-update-through-an-isolated-updater.md), self-update:
  unchanged; `OMADIA_UPDATER_URL`, the updater image and the control network are renamed.
- [ADR-0158](0158-tag-only-automated-releases-with-two-phase-publish.md), releases: unchanged;
  existing tags and releases keep the old name, new ones come from the renamed repository.
- [ADR-0166](0166-archetype-plugin-database-roles-are-opt-in.md), archetype database roles:
  unchanged; the role names change through the one-time migration, opt-in rules stay.

None of these records promises a deprecation or compatibility window for names. The windows
they do define (secret rotation grace in ADR-0041, the `dcr` and `graphPool` deprecations in
ADR-0007 and ADR-0166) concern other things.

## More Information

- Codemod: `scripts/rebrand/rebrand-idaria.mjs`. CI gate: fails on the old name in tracked
  files outside the allowlist.
