# 0366 — The host themes plugin UIs; core keeps the vocabulary and the fallback

## Status

Proposed

- **Date:** 2026-12-01
- **Deciders:** Owner (byte5)
- **Supersedes:** in part [ADR-0364](0364-operator-ui-lives-in-its-own-repository-core-pins-a-commit.md)
  (the frozen Lume copy is no longer what an operator sees in a plugin UI; it becomes the
  fallback) and refines [ADR-0066](0066-plugin-ui-runs-in-a-same-origin-frame-with-a-fixed-style-vocabulary.md)

## Context and Problem Statement

A plugin UI links `/bot-api/_harness/plugin-ui.css` (ADR-0066). Since the operator UI moved to
`byte5ai/idaria-admin` (ADR-0364), that sheet is built from a frozen copy of the Lume tokens,
while the operator UI moved on to its own design (`idaria-admin/design/tokens.json`: Archivo,
the "Licht" colours, no accent). Every plugin page therefore looks like a different product
inside the shell: other font, other greys, other radii. Copying the new tokens into core would
freeze them again, and an operator UI from a third party could never bring its own design.
Where does a plugin UI's look come from?

## Decision Drivers

- A plugin UI looks like the shell it is shown in, without the plugin knowing that shell.
- A host other than ours can bring its own design system.
- A plugin UI never renders unstyled because a host is partial or absent (ADR-0066).
- The class vocabulary stays one contract plugin authors build against and core checks at
  ingest.

## Considered Options

- **A — Core keeps vocabulary and fallback values; the host appends a theme that sets a
  versioned list of role variables**
- **B — Copy the admin tokens into core on every pin bump**
- **C — The host serves the whole plugin stylesheet**

## Decision Outcome

Chosen option: **A**.

- **Two layers in one response.** Core keeps generating `plugin-ui.css` (vocabulary,
  element baseline, `.harness-*` helpers) exactly as before. Every rule reads custom
  properties. The host answers `/bot-api/_harness/plugin-ui.css` (and the `admin-ui.css`
  alias) itself: core's sheet, then its own host theme. Plugins change nothing; the URL they
  link stays the same.
- **The roles are the contract.** `middleware/assets/plugin-ui/host-theme-roles.json`
  (version 1) lists the custom properties a host theme may set: colour roles (`--bg`, `--fg`,
  `--accent`, `--border`, status colours …), type (`--font-sans`, `--font-mono`), shape
  (`--radius-*`, `--shadow-*`) and the compat layout knobs (`--harness-admin-max-width`,
  `--harness-admin-padding`). Removing or renaming a role raises the version.
- **Every role has a fallback in core.** `middleware/test/pluginUiHostThemeRoles.test.ts`
  holds that each listed role is declared (or read with a fallback) in the committed
  artifact. A host that sets no role, or the middleware reached directly without a host,
  renders the old Lume look rather than nothing.
- **A host theme sets roles on `:root, :root[data-palette]`** after core's sheet, so it wins
  over core's defaults and palette rules at equal specificity, and uses `light-dark()` so
  the `[data-theme]` a plugin sets from the host's `?theme=` keeps working.
- **Fonts come from the host's own origin.** The frame is same-origin with the host
  (ADR-0161), so the host's `@font-face` URLs pass the bundle CSP (`font-src 'self'`).
- **Page contract.** The host frame shows the page title and the disclosure; a plugin UI does
  not render its own page title. Hosts set `--harness-admin-max-width: none` so content fills
  the frame.
- **Gates for what defeats the theme.** The bundle is served with `style-src 'self'`
  (`'unsafe-inline'` removed), so inline styles do not apply. Package ingest rejects a
  `style` attribute, a `<style>` element or an `<h1>` in `ui/**/*.html` and
  `setAttribute('style', …)` in `ui/**/*.{js,mjs}` (`package.ui_markup`,
  `middleware/src/plugins/pluginUiMarkupScan.ts`). CSSOM styles and runtime headings stay
  unchecked: a text scan cannot tell them from framework code.
- **The host applies the appearance.** Because the frame is same-origin, the host sets
  `data-theme`, `data-palette` and `lang` on the plugin document on load and on every change;
  reading `?theme=` becomes optional for a plugin.
- **Fix in core's helpers.** `.harness-btn--primary` takes its text colour from
  `--accent-fg`, not `--bg`, so a host that maps the accent to its ink keeps the label
  readable.

### Consequences

- 🟢 **Good:** Plugin UIs follow the shell's design, and follow it again whenever the shell's
  tokens change, without a core release.
- 🟢 **Good:** A third-party operator UI themes every plugin by mapping one list of roles.
- 🟢 **Good:** No plugin changes; nothing renders unstyled when a host sets nothing.
- 🔴 **Bad:** A host themes colours, type, radii and shadows, not component shapes or
  heading weights; those stay core's baseline.
- 🔴 **Bad:** A plugin that relied on inline styles loses them on this core and is refused
  at its next upload until it moves to the vocabulary.
- 🔴 **Bad:** The plugin UI's look now depends on two repositories; a role the host maps
  badly is only visible in the browser.
- ⚪ **Neutral:** The frozen Lume copy in `middleware/assets/plugin-ui/src/` stays as the
  fallback and keeps its drift check.

## Pros and Cons of the Options

### A — Roles plus host theme

- 🟢 Host freedom with a guaranteed fallback; one URL for plugins.
- 🔴 Theming is limited to what the roles express.

### B — Copy tokens into core on every pin bump

- 🟢 One sheet, one repository.
- 🔴 Freezes the design again between bumps; a third-party host cannot theme at all.

### C — Host serves the whole sheet

- 🟢 Full freedom.
- 🔴 A host that misses one class renders that class unstyled, the failure ADR-0066 exists
  to prevent; core's ingest check would check against a vocabulary core no longer serves.

## More Information

- Related: [ADR-0066](0066-plugin-ui-runs-in-a-same-origin-frame-with-a-fixed-style-vocabulary.md),
  [ADR-0155](0155-lume-token-tier-is-the-single-source-of-the-operator-ui-theme.md),
  [ADR-0161](0161-web-ui-same-origin-front-and-runtime-proxy.md),
  [ADR-0364](0364-operator-ui-lives-in-its-own-repository-core-pins-a-commit.md).
- Paths: `middleware/assets/plugin-ui/host-theme-roles.json`,
  `middleware/assets/plugin-ui/src/plugin-ui.source.css`,
  `specs/470-dev-platform-plugin/plugin-ui-vocabulary.md` (section "Host theme");
  in `byte5ai/idaria-admin`: `scripts/build-tokens.mjs`,
  `src/app/bot-api/%5Fharness/`.
- Tests: `middleware/test/pluginUiHostThemeRoles.test.ts`, `middleware/test/pluginUiMarkupScan.test.ts`,
  `middleware/test/pluginUiStaticServing.test.ts`.
