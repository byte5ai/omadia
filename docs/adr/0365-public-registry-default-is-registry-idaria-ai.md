# 0365 — The public registry default is registry.idaria.ai; hub.idaria.ai stays a working alias

## Status

Accepted

- **Date:** 2026-12-01
- **Deciders:** idaria maintainers
- **Supersedes:** — (amends the default URL named in [ADR-0051](0051-plugin-registries-runtime-config-first-wins-and-graceful-degrade.md); its rules are unchanged)

## Context and Problem Statement

The registry service (`byte5ai/idaria-hub`) served both the registry contract and a
storefront under `hub.idaria.ai`. The storefront moves to the idaria website, which takes
over `hub.idaria.ai`, and the registry service runs headless under `registry.idaria.ai`.
Core seeds its registry list once and pins every download to the stored registry's host
([ADR-0051](0051-plugin-registries-runtime-config-first-wins-and-graceful-degrade.md)), so
every instance seeded so far has `https://hub.idaria.ai` stored.

Which URL does a new instance seed, and how do existing instances keep installing?

## Decision Drivers

- New instances should talk to the registry service directly, not through the website.
- Existing instances must keep installing without an operator touching Admin · Registries.
- The host pin, the redirect ban and the SHA-256 check stay as they are.

## Considered Options

- **A — Seed `https://registry.idaria.ai`; `hub.idaria.ai` keeps answering the registry paths as an alias**
- **B — Keep seeding `https://hub.idaria.ai`**
- **C — Seed `https://registry.idaria.ai` and migrate stored lists on boot**

## Decision Outcome

Chosen option: **A**.

- `DEFAULT_REGISTRY` in `middleware/src/plugins/registryConfigStore.ts` is
  `idaria-public` → `https://registry.idaria.ai`. It only affects first boot.
- `hub.idaria.ai` stays a valid registry URL. The website forwards `/registry/*` to the
  registry service with `x-hub-public-host: hub.idaria.ai`, and the registry service
  (`HUB_ALIAS_URLS`) then lists `registry.url` and every `download_url` on
  `hub.idaria.ai`. The host pin of an older instance therefore still matches, no
  redirect happens, and the bytes and their SHA-256 are unchanged.
- No migration rewrites stored registry lists; an operator may switch the URL in
  Admin · Registries at any time.

### Consequences

- 🟢 **Good:** New instances skip the extra hop through the website.
- 🟢 **Good:** Existing instances need no change and no new kernel.
- 🔴 **Bad:** Two public registry URLs exist for the same catalog, and `hub.idaria.ai`
  depends on the website forwarding correctly.
- ⚪ **Neutral:** Docs name `registry.idaria.ai` for registry and publish use and
  `hub.idaria.ai` for browsing the catalog.

## Pros and Cons of the Options

### A — New default, old URL as alias

- 🟢 No operator action, no migration.
- 🔴 The alias has to stay configured on the registry service and the website.

### B — Keep the old default

- 🟢 Nothing to change in core.
- 🔴 Every new instance routes registry traffic through the website for good.

### C — New default plus migration of stored lists

- 🟢 One URL everywhere after the upgrade.
- 🔴 Rewrites operator-managed config, which ADR-0051 leaves to the admin, and still
  needs the alias for instances that are not upgraded.
