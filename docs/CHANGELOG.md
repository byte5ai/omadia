# Changelog

All notable changes to idaria are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

The canonical, always-current changelog per version is each release's GitHub
Release notes — generated automatically by `.github/workflows/auto-release.yml`
from Conventional Commit messages, no release ships without one.

**Do not write entries into this file.** A pull request records its entry as a
fragment of its own, `docs/changelog.d/<YYYY-MM-DD>-<slug>.md` (see
[`changelog.d/README.md`](changelog.d/README.md) and ADR-0380). Two pull
requests that both added a section under `[Unreleased]` always conflicted; two
new files never do. The `changelog fragment` check in CI fails a pull request
that edits this file without folding.

This file is refreshed **by hand**, in a pull request labelled `changelog-fold`:

```
node .github/scripts/generate-changelog.mjs fold
```

`fold` first runs `backfill` (a generated section for every tag not yet listed
here), then moves each fragment, verbatim, to the top of the section of the
release that shipped it and deletes the fragment. Fragments no release contains
yet go under `[Unreleased]`.

Nothing refreshes it automatically, and that is deliberate rather than an
oversight — `main` requires a pull request and this org forbids GitHub Actions
from opening one, so the alternatives were a standing PAT-backed bot identity
or a PR per release to merge manually. Both were judged worse than a mirror
that drifts. See the reasoning in `.github/workflows/auto-release.yml`.

**So this file can be behind.** For what happened recently, read the newest
files in `docs/changelog.d/` first. To check the version sections, compare the
newest `## [x.y.z]` heading below against `git tag --sort=-v:refname | head -1`;
if they differ, the GitHub Releases are authoritative.

The hand-written entries from 2026-07-06 to 2026-12-03 (v0.143.0 to v0.257.0)
sat under `[Unreleased]` because the mirror was not refreshed in that span.
They are kept verbatim in
[`changelog-journal-2026-07-06-to-2026-12-03.md`](changelog-journal-2026-07-06-to-2026-12-03.md);
the version sections for those releases are generated from the commit subjects.

---

## [Unreleased]

---

## [0.258.0] - 2026-12-03

### Added

- operator UI offers permission templates for agents (#2447)

---

## [0.257.1] - 2026-12-03

### Fixed

- Teams chat search skips ids for words, renews in background (#2444)

---

## [0.257.0] - 2026-12-03

### Added

- operator UI shows the workforce as an org chart (#2443)

---

## [0.256.0] - 2026-12-03

### Added

- running turns name their origin, agents carry an area (#2442)

### Changed

- image dependency layers survive code changes (#2437)

---

## [0.255.0] - 2026-12-03

### Added

- a release is installable as soon as its images are pushed (#2432)

---

## [0.254.3] - 2026-12-03

### Fixed

- operator UI on @xyflow/react 13 and current dependencies (#2439)

---

## [0.254.2] - 2026-12-03

### Fixed

- operator UI no longer calls a quiet conversation a stale binding (#2434)

---

## [0.254.1] - 2026-12-03

### Fixed

- running turns from Teams and Telegram list the tools they call (#2431)

---

## [0.254.0] - 2026-12-02

### Added

- operator UI canvas shows the system in use, hides built-ins (#2430)

---

## [0.253.0] - 2026-12-02

### Added

- operator UI canvas searches Teams chats, shows running turns (#2428)

---

## [0.252.0] - 2026-12-02

### Added

- operators can read the turns that run right now (#2427)

---

## [0.251.0] - 2026-12-02

### Added

- let the host theme plugin UIs through role variables (#2420)

---

## [0.250.0] - 2026-12-02

### Added

- operator UI canvas gets colours, dialogs, folded stacks and activity (#2424)

---

## [0.249.2] - 2026-12-02

### Fixed

- **deps**: lift tar to 8.x and ws to 7.5.14 for the audit gate (#2425)

---

## [0.249.1] - 2026-12-01

### Fixed

- **ci**: build the macOS pgvector against the runner's SDK (#2422)

---

## [0.249.0] - 2026-12-01

### Added

- instance default agent holds only the base modules (#2416)

---

## [0.248.0] - 2026-12-01

### Added

- **registry**: seed registry.idaria.ai as the public default

---

## [0.247.0] - 2026-12-01

### Added

- operator UI gets a canvas of channels, agents and systems (#2418)

---

## [0.246.0] - 2026-12-01

### Added

- operator UI ships from byte5ai/idaria-admin (#2408)

---

## [0.245.1] - 2026-11-30

### Fixed

- migrate discretion labels and grant-use rows in the idaria instance migration (#2401)

---

## [0.245.0] - 2026-11-30

### Added

- one-time instance migration for the idaria rename (#2400)

---

## [0.244.0] - 2026-11-28

### Added

- admin views for credentials, skills, sandboxes, publish (#2384)

---

## [0.243.0] - 2026-11-28

### Added

- credential broker as granted agent capability (#2319) (#2385)

---

## [0.242.0] - 2026-11-28

### Added

- chat turns read the clock in the speaker's time zone (#2382)

---

## [0.241.2] - 2026-11-28

### Fixed

- turn clock time and CLI sub-agent MCP connect (#2378)

---

## [0.241.1] - 2026-11-27

### Fixed

- wave 8 residuals — chat ids, disclosure language, uploads (#2375)

---

## [0.241.0] - 2026-11-27

### Added

- per-user MCP connect from Teams bound to Teams SSO (#2312)

---

## [0.240.0] - 2026-11-27

### Added

- Entra directory of people as anchor for channel identities (#2335)

### Fixed

- inner tool results wait for their parent's check (#2342)
- hold only tool outputs the egress check would refuse (#2342)
- Entra sources only from Teams, mass-deprovision brake (#2335)
- review follow-ups for #2333, #2342, #2351 and #2329
- process re-key skips a legacy id another row holds (#2358)
- stdio shim kills a stubborn MCP server under run-as (#2329)
- file-announcement detector edge cases (#2351)
- a withheld streamed answer sends no tool outputs (#2342)
- bounded processMemory hides unprotected processes by id (#2334)
- a plugin's plan reads follow the shield's plan rule (#2333)
- check a turn origin against the calling plugin (#2324)

---

## [0.239.0] - 2026-11-27

### Added

- attach files in the web chat composer (#2336)
- web-chat turns state their uploads as storedAttachments (#1985)
- web-chat upload route bound to its chat (#2336)

### Changed

- append routine deliveries and transcript turns (#1753)

### Fixed

- bind a chat's graph purge to the deleting person (#1753)
- budget pre-check before a manual routine run (#2357)
- classify web-chat upload route, mark ADR-0178 refined (#2336)
- purge graph history of deleted chats and routines (#1753)
- push routine deliveries live into the open web chat (#2354)
- AI disclosure line follows the answer language (#2353)
- harden web-chat uploads after review (#2336)

---

## [0.238.1] - 2026-11-27

### Fixed

- a capability list no longer forces a file-build retry

---

## [0.238.0] - 2026-11-27

### Added

- diagrams follow their kroki endpoint at the egress
- manage_routine run_now (#2339)
- move boot-seeded settings to the ADR-0193 rule (#2299)
- move agents on memory mode off to members (#2290)
- renew expired file and diagram links (#1964)
- keep a pending topic decision's uploads for the click (#2304)
- replay a fast-lane miss's call as a tool round (#2300)

### Changed

- one system actor constant for audit rows (#2297)

### Fixed

- opaque process ids and per-entry withholding (#2296)
- trigger tool answers reach the model readable (#2339)
- agent triggers run in the person's time zone (#2339)
- tell the model why its replayed answer shows placeholders
- office export tools declare no integration effect
- classify renew route, renumber versions for landing
- retract factory model services, skip withdrawn embeds (#2298)
- close excerpt pairs on delete, allow un-retiring turns (#2295)
- run the discretion check in bulk memory promotion (#2294)
- user purge reaches all identities, ends sessions (#2292, #2293)
- bind debug-scope turns and steering to the account (#2291)
- bind /api/dev to loopback under NODE_ENV=production (#2275)
- address W32 review findings
- deliver files and diagrams from CLI turns (#2303)
- give guarded CLI sub-agents the v4 verb tools (#2301)
- allow date range filters in query_rows (#2302)

---

## [0.237.0] - 2026-11-27

### Added

- serve file producers on public MCP behind a result check
- show MCP images to the model on unmasked servers (#1920)
- give channel chats their routine deliveries as context (#2316)

### Fixed

- keep the wrapped chat agent reachable behind conversation context
- omit tokenState.storedBy when no attribution exists
- scrub old MCP input-card values from stored chats (#2311)
- drop a deleted API key's public MCP binding (#2310)
- localize the MCP OAuth callback page (#1959)
- honest MCP delegation UI and service token attribution
- cap exempt and dispatch-service tool results (#2309)
- replace a stdio MCP child after a call timeout
- carry routine deliveries as conversation context (#2317)
- revision checks for the other agent config writes (#2315)
- refuse a stale chat pin of a deleted agent (#2314)
- OAuth tokens and /setup key only in the kernel scope (#2313)
- record chat deletion in the admin audit (#2318)

---

## [0.236.0] - 2026-11-27

### Added

- <!-- rebrand-keep:start -->link channel accounts to omadia accounts in the kernel (#1995)<!-- rebrand-keep:end -->
- isolate stdio MCP servers (own user, no /data, no env)

### Fixed

- harden channel account links after review (#1995)
- per-server npm cache and honest stdio isolation limits

---

## [0.235.3] - 2026-11-27

### Fixed

- user purge reaches memories owned by the person's Teams id (#2279)
- **privacy**: stamp memories derived from unprotected turns (#2278)
- scopeGraphKey no longer passes its own output through (#2277)

---

## [0.235.2] - 2026-11-27

### Changed

- move #1986 out of this PR into its own

### Fixed

- **web-ui**: translate the kg-priorities Remove button
- list generated_objects as a kernel SQL relation (ADR-0255)
- **memory**: address review findings
- **privacy**: memory notes are restored on write, re-masked on read
- **recall**: KG priorities apply to real agents and sessions (#1820)
- **recall**: a user-corrected memory outranks older turns (#1863)
- **recall**: trust rules name the headings the chat path renders (#1856)
- **recall**: search with the real message under prompt masking (#1869)
- **recall**: full-text recall OR-matches content terms (#1822)
- **memory**: memorable knowledge lifecycle (ADR-0190)
- delete generated Office/Diagram files with chat and person
- delete generated Office/Diagram files with chat and person
- **memory**: the user purge erases one person, not co-owners
- **memory**: reaper skips plugin storage, rules follow the seed
- preserve Builder editor input across saves and templates
- localize Builder copy and generated setup labels
- confirm Agent Builder graph writes and refresh deletions
- make Builder publish outcomes and Store actions accurate
- attribute Builder previews and resolve choice cards

---

## [0.235.1] - 2026-11-27

### Fixed

- **embeddings**: address review findings
- **web-ui**: translate memory/graph admin copy, drop planning refs
- **web-ui**: graph audit tab follows the selected memory
- **memory**: page /memories, label excerpt deletions, 404 for non-owners
- **memory**: env vars seed graph backfill settings only when set (ADR-0193)
- **memory**: saved memory-backend choice survives every boot (ADR-0192)
- **embeddings**: truthful health, no setup loop, threshold provenance
- **embeddings**: consumers follow provider changes live (ADR-0194)
- **mcp**: address review — fail-closed client cleanup, confirm
- **mcp-oauth**: honest reasons, confirmed service delegation
- **mcp**: no base64 to the model, one result cap, clean KG ingest
- **mcp**: helper descriptors, fresh snapshot, grant dedupe, names

---

## [0.235.0] - 2026-11-27

### Added

- **routines**: routines page shows next run, agent, cost, translated
- agent identity saves check the revision they were read at
- **routines**: cost per run and manual runs on the trigger (ADR 0243)
- **routines**: routine and trigger turns are unattended (ADR 0242)
- **routines**: zone, next run and typed refusals in manage_routine
- **scheduler**: zone-aware cron helper and schedule check (ADR 0240)

### Fixed

- **routines**: account cleanup counts live logins, reports failures
- **routines**: review follow-ups for deliveries and cleanup
- **routines**: clean up routines with their user, chat and history
- **routines**: deliveries are part of the chat, with time and receipt
- package-missing checks include the local-dev package store
- **web-ui**: Back/forward asks before leaving unsaved agent input
- binding routes accept the kernel's web chat channel type
- **web-ui**: keep the error code when a refusal has no reason text
- **web-ui**: first-run create explains slug refusals in the UI language
- first identity save is revision-checked too (ADR-0216)
- localize slug-state refusals, renumber binding migration
- **prompts**: English summary and file-retry prompts, no caps
- **agents**: measure character sliders against the real model
- **agents**: Prompt tab shows the identity head the agent sends
- **agents**: keep the platform identity when only limits are set
- **agents**: a reused slug no longer inherits a deleted agent's state
- agent page marks assigned plugins whose package is missing
- Teams identity form warns up front when M365 is missing
- inspector names the agent's resolved model as its default
- agent create keeps input and names the rejected field
- drain/kill find the agent's web chats and report the count
- refuse bindings under channel types no channel routes
- **web-ui**: localize agent page labels, kinds, routes and axes
- agent plugin editor reseeds from the stored set after save
- **web-ui**: agent Limits tab labels, unset guard level, rule typing
- **routines**: review follow-ups for routine execution
- **routines**: refuse html/empty templates, static-only and silent runs
- **routines**: bind routines to their agent by id, pause them with it
- **routines**: cancel, time out and serialise routine runs; CLI path

---

## [0.234.0] - 2026-11-27

### Added

- system modules use the kernel provider pool (ADR-0215)

### Fixed

- narrow provider-plugin rebuilds; kernel key edits reach all
- credential migration keeps module-only keys aside
- model_unavailable reaches every turn entry point
- provider plugin config change rebuilds the LLM plugins
- agent model policy reaches the running agent and fails visibly
- **files**: readable pages for expired or missing file links
- **platform**: memoryStore@1 changes only declared, owned trees (ADR-0256)
- **platform**: recall and curation services are boundary-only (ADR-0257)
- **platform**: table guard on the borrowed graphPool (ADR-0255)
- review follow-ups for the W07-08 fixes
- **orchestrator**: transcripts stored as recording content, whole
- **plugins**: adapter probes, provider state, declared hosts
- diagrams/office setup, reinstall, signed-link docs and metadata
- **office**: strip leading = in formulas, strict xlsx type coercion
- **orchestrator**: file export needs the grant, attachment drops visible

---

## [0.233.0] - 2026-11-26

### Added

- **mcp**: structuredContent feeds the data side channel
- **mcp**: vault-backed static headers and API keys for MCP servers

### Fixed

- **builder**: dashboard page preview slug and tool input
- **builder**: redact reports, purge test creds, SkillSpector exit 1
- **builder**: runtime smoke on stub credentials, handler must run
- **builder**: codegen lists, escaping, requires, clean build errors
- **builder**: slot code travels with the spec everywhere
- **mcp**: address review — OAuth-only block, unattended scopes
- **mcp**: typed call outcomes, unattended callers, true audit caller
- **mcp**: re-send only safe calls, keep shared connections alive
- **mcp**: review follow-ups for W11-12
- **mcp-ui**: input checks, re-scan results, risk/grant errors, stdio flag, i18n
- **public-mcp**: live write limits, usage log, tool errors, binding writes

---

## [0.232.0] - 2026-11-26

### Added

- **privacy**: CLI masking, intern exemptions, dataset fixes (W05-06) (#2261)

---

## [0.231.0] - 2026-11-26

### Added

- **chat**: operator tool assigns owner-less legacy chats (#2273)

### Fixed

- **memory**: reaper, rule sync, owner-less delete, user erasure (W02) (#2264)

---

## [0.230.5] - 2026-11-26

### Fixed

- web chat, turn output and fast lane (wave 5 W15-17) (#2257)
- **memory**: separate memory between accounts (W01) (#2267)

---

## [0.230.4] - 2026-11-26

### Fixed

- audit operator changes and harden dev setup (#2250)
- **platform**: retire the last standalone grandfather row, channel-teams graphPool (#838) (#2263)
- harden Conductor scheduling and workflow authoring (#2252)

---

## [0.230.3] - 2026-11-26

### Fixed

- W00 security fast track (MCP OAuth, attachments, sinks) (#2253)
- **channels**: channel plugins get the SQL grant check and kernel-run migrations; ADR 0225 (W19-27p) (#2254)

---

## [0.230.2] - 2026-11-26

### Fixed

- **builder**: one build-status emitter, real buildN, all SSE events (#2251)

---

## [0.230.1] - 2026-11-26

### Fixed

- **graph**: undeclared plugins write no entities or facts (ADR-0169) (#2249)

---

## [0.230.0] - 2026-11-26

### Added

- **store**: show entity systems and overlaps before install (#2248)

---

## [0.229.5] - 2026-11-26

### Fixed

- **graph**: plugins declare odoo/confluence entity systems (ADR-0167) (#2247)

---

## [0.229.4] - 2026-11-26

### Fixed

- **mcp-oauth**: report dead tokens and revoke the grant on disconnect (#2243)

---

## [0.229.3] - 2026-11-26

### Changed

- **graph**: one batched neighbour read in bounded findEntities

### Fixed

- small review follow-ups (xlsx sheet names, docx tabs, admin-token warning, builder ingestFacts example) (#2246)
- **graph**: kernel node namespaces are never an entity system
- **auth**: brake wrong ADMIN_TOKEN bearers per client
- **usage**: CLI usage rows keep the 1-hour cache-write split
- **graph**: topicClustering@1 is kernel-only for plugins
- **web-ui**: readable Conductor canvas edges in dark mode
- **graph**: plugin entity writes stay in declared systems (ADR-0167)
- **cli**: CLI turns bind the graph boundary without a memory tool

---

## [0.229.2] - 2026-11-25

### Fixed

- align code with ADRs 0002, 0012, 0017, 0018 (#2237)
- admin-token gate order and 1-hour cache-write pricing (#2236)

---

## [0.229.1] - 2026-11-25

### Fixed

- topics show no content of memories the caller cannot read (#1851) (#2235)

---

## [0.229.0] - 2026-11-25

### Added

- draft previews run agent steps as tool-less turns (#2217) (#2228)

### Fixed

- plugins read the graph only through bounded services (ADR 0044) (#2233)
- **mcp-oauth**: keep refresh token and scope when a refresh omits them (#2227)

---

## [0.228.7] - 2026-11-25

### Fixed

- follow-ups from the pr-flow sweeps 2026-11-18…25 (#2229)
- one builder turn per draft, and Stop ends it on the server (#2214) (#2226)
- **office**: keep line breaks in docx text and give xlsx sheets valid unique names (#2220)

---

## [0.228.6] - 2026-11-25

### Fixed

- **orchestrator**: name the fallback model in streamed done events (#2222)
- **office**: send non-ASCII download names as RFC 6266 filename* (#2219)

---

## [0.228.5] - 2026-11-25

### Fixed

- **office**: refuse dataset columns the dataset does not have (#2221)

---

## [0.228.4] - 2026-11-25

### Fixed

- process tools read only this agent's processes (#2213)

---

## [0.228.3] - 2026-11-25

### Fixed

- graph walks show only what the viewer may see (#2212)

---

## [0.228.2] - 2026-11-25

### Fixed

- bound query_knowledge_graph to the user's own chats (#2210)

---

## [0.228.1] - 2026-11-25

### Fixed

- keep private durable knowledge out of enforce-strict rooms (#2209)

---

## [0.228.0] - 2026-11-24

### ⚠ BREAKING CHANGES

- harden Conductor webhooks (context, replay, audit, rotation) (#2033)

### Fixed

- **conductor**: prevent live agent execution in previews (#2007)
- harden Conductor webhooks (context, replay, audit, rotation) (#2033)

---

## [0.227.19] - 2026-11-24

### Fixed

- enable/disable a conductor workflow from the list (#1711) (#2197)
- **conductor**: keep timer awaits out of the operator inbox (#1712) (#2203)
- **conductor**: event slots instantiable with an empty event catalog (#2211)

---

## [0.227.18] - 2026-11-25

### Fixed

- keep builder turns alive after disconnect (#1899)
- **middleware**: detect credential forwarding in MCP tool descriptions (#2006)

---

## [0.227.17] - 2026-11-24

### Changed

- kernel drops retired plugin ids; Teams names its bot (#2201)

### Fixed

- **memory**: agents may not write, delete or move transcripts (#2216)

---

## [0.227.16] - 2026-11-24

### Fixed

- hold derived cards until the answer check, atomic label merges (#2200)
- discretion labels for recalled plans/processes and CLI turns (#2199)

---

## [0.227.15] - 2026-11-24

### Fixed

- agent names stay clear in jobs and consultations, recall card behind discretion (#2042) (#2195)

---

## [0.227.14] - 2026-11-24

### Fixed

- remaining #2042 gaps (preview retract, trigger field rights, budgets) (#2196)

---

## [0.227.13] - 2026-11-24

### Fixed

- feed humanNames from the users table (#2042) (#2193)

---

## [0.227.12] - 2026-11-23

### Fixed

- never mask an agent's own name in its own turn (#2042) (#2190)
- **memory**: make /memories/_rules read-only for agents (#2040)

---

## [0.227.11] - 2026-11-23

### Fixed

- **memory**: refuse deleting or moving a parent of the audit log (#2037)
- **memory**: refuse deleting the /memories root and plugin storage (#2034)
- **web-ui**: show the not-found text on the memory detail page (#1859) (#2026)
- run history spans a conductor workflow's versions (#1710) (#2181)

---

## [0.227.10] - 2026-11-23

### Fixed

- #2042 follow-ups — OpenAI effort, withheld answers out of memory, guard verdict, acceptance 40/40 (#2189)
- **memory**: write str_replace new_str literally (#2023)

---

## [0.227.9] - 2026-11-23

### Fixed

- **conductor**: render run placeholders in awaits and action inputs (#2173)
- **conductor**: check the id shape before the store call (#2030)
- **conductor**: deliver a cancelled run as run.cancelled (#1705) (#2021)

---

## [0.227.8] - 2026-11-23

### Fixed

- **mcp-oauth**: send the RFC 8707 resource on token requests (#2131)
- **builder**: show FAILED + Fix with Builder after reload, not IDLE (#1836)
- **transcription**: meter billed minutes and refuse non-recordings (#2083)

---

## [0.227.7] - 2026-11-23

### Fixed

- **privacy**: mask only the value — short zero-led numbers, trailing full stop (#1865, #1868) (#2093)

---

## [0.227.6] - 2026-11-23

### Fixed

- the PASS/BLOCK judges are budgeted for an always-thinking model (#2183)

---

## [0.227.5] - 2026-11-23

### Fixed

- a consultation run answers with the consulting turn's readers (#2180)

---

## [0.227.4] - 2026-11-23

### Fixed

- a self-description of the agent's limits is no replayed failure (#2042) (#2177)

---

## [0.227.3] - 2026-11-23

### Fixed

- the caller of a tool call is named like the author of a message (ADR 0032); CardSupport.asText (plugin-api 1.88.0) (#2178)

---

## [0.227.2] - 2026-11-23

### Fixed

- agent triggers found in the live Teams E2E (spec 2042) (#2176)
- the identity judge's verdict is its first word; an unavailable guard logs why (#2042) (#2175)

---

## [0.227.1] - 2026-11-23

### Fixed

- canvas turns in the agent's gateway context, the canvas socket on the front, a deterministic identity guard (#2042) (#2174)

---

## [0.227.0] - 2026-11-23

### Added

- close the open acceptance criteria of spec 2042 (#2172)

---

## [0.226.0] - 2026-11-23

### ⚠ BREAKING CHANGES

- S3c — agent plugin runtime removed, native tool results, invalid grants (#2171)

### Added

- S3c — agent plugin runtime removed, native tool results, invalid grants (#2171)

---

## [0.225.0] - 2026-11-22

### Added

- kernel bounds closing scopes and the deadline wait; private reply reference (#2090) (#2157)

---

## [0.224.1] - 2026-11-22

### Fixed

- **conductor**: start channel-triggered workflows only for the addressed agent (#2155)

---

## [0.224.0] - 2026-11-22

### ⚠ BREAKING CHANGES

- plugin contract — retired kinds, enforced gateway (S3b) (#2152)

### Added

- plugin contract — retired kinds, enforced gateway (S3b) (#2152)

---

## [0.223.0] - 2026-11-20

### Added

- reactions as an agent's own identity under an execution scope (plugin-api 1.82.0, channel-sdk 0.3.9, ADR 0027) (#2061) (#2151)

### Fixed

- ?tab= deep link hydration; archetype sync without config store (#2153)

---

## [0.222.0] - 2026-11-20

### Added

- kernel session state and link requests for facilitations (#2150)
- facilitator modes, per-facilitator defaults, channel readiness (#2147)

---

## [0.221.0] - 2026-11-20

### Added

- an agent's own bot on Telegram, Discord and Slack (S7) (#2145)

---

## [0.220.0] - 2026-11-20

### Added

- trigger firings in gateway context and as labelled turns (#2146)

---

## [0.219.0] - 2026-11-20

### Added

- plugin boundary, model gateway and plugin sandbox (S3a) (#2140)
- agents act unasked through bounded triggers; data side channel (#2141)

---

## [0.218.0] - 2026-11-20

### Added

- consultation and discretion for agents (#2047, #2079) (#2138)

### Fixed

- a facilitator resolves the people in its group, so the audience floor does not refuse every tool (#2144)

---

## [0.217.0] - 2026-11-20

### Added

- least privilege and the two builders (S2, epic #2042) (#2143)

---

## [0.216.0] - 2026-11-20

### Added

- channels and UIs, agents as colleagues (S6, #2042) (#2142)

---

## [0.215.0] - 2026-11-20

### Added

- one agent speaks — routing, speaker, identity guard (#2139)

---

## [0.214.3] - 2026-11-20

### Fixed

- Teams provisioning resumes at boot again (D40); installed entries without a package are reported (#2137)

---

## [0.214.2] - 2026-11-20

### Fixed

- a database notification is only a hint to the kernel (payload not logged, flood bounded) (#2134)
- a stopped reload bus reloads nothing and ends its session (reloadBusListen flake) (#2133)

---

## [0.214.1] - 2026-11-20

### Changed

- the kernel contract suites use the second majors; the first-major code is deleted; a switch to all needs readiness (K6.4) (#2130)

### Fixed

- a kill switch for one process finds its agent from the process (#2132)

---

## [0.214.0] - 2026-11-19

### Added

- the first majors of agentTurn, conversationMessages and conversationSend are no longer provided (K6.3) (#2129)
- the facilitation engine is found by the archetype it delivers; the database grant is no longer a trust step (K6.2) (#2127)

---

## [0.213.0] - 2026-11-19

### Added

- drop kind, the predecessor of an agent's archetype (K6.1) (#2126)

---

## [0.212.1] - 2026-11-19

### Fixed

- agentTurn@2 finds its inbound event; stale discussion reservations are released and every held conversation is visible (D35, D34) (#2125)

---

## [0.212.0] - 2026-11-19

### Added

- one answer to a mention while a facilitation is in follow-up (onAddressedMessage, K4.8) (#2123)
- an archetype plugin never gets the shared database pool; an unisolated plugin database is refused with the fix named (K3b) (#2122)
- running agent discussions under "Running processes"; remove the old facilitation lens (K5) (#2121)

### Fixed

- archetype updates ask first, the agent directory uses the app dialog, no agent while its archetype plugin is down (D32, D33) (#2124)

---

## [0.211.0] - 2026-11-19

### Added

- transcript segments as inbound events (contract and storage, no producer) (#2120)
- kernel-issued grants for a facilitation's mail and calendar operations (K4.5) (#2119)

---

## [0.210.0] - 2026-11-19

### Added

- a participant can ask a facilitator for the status in a private chat (K4.7) (#2118)
- conversationSend@2, posts and direct messages drawn from an execution scope (K4.4) (#2117)
- conversationMessages@2, message subscriptions and reads bound to a process (K4.3) (#2116)
- a gate before every provider call bounds a turn to its reservation (K4.2b) (#2115)

---

## [0.209.0] - 2026-11-19

### Added

- agentTurn@2 draws every turn from an execution scope (K4.2) (#2114)
- execution scopes, shared conversation reservations, kill switch (K4.1) (#2113)

---

## [0.208.0] - 2026-11-19

### Added

- archetype plugins get their own schema and roles; ctx.sql accessor; one-time move from public (K3a) (#2112)

### Fixed

- an archetype plugin is updated and stopped in the runtime it runs in (#2111)

---

## [0.207.0] - 2026-11-19

### Added

- end of service, guarded uninstall of archetype plugins, tombstone delete for agents (K2b) (#2110)

---

## [0.206.0] - 2026-11-19

### Added

- archetype plugins: manifest kind, enforced descriptor, registration, install confirmation (K2a) (#2109)

### Fixed

- a 403 right after creating an app registration is replication, not missing consent (#2107)

---

## [0.205.0] - 2026-11-19

### Added

- question cards, contract and kernel side (typed questions out, typed answers in) (#2105)

### Fixed

- no session-scoped Postgres state behind a transaction-mode pooler (migration locks, LISTEN, KG vector locks) (#2106)

---

## [0.204.0] - 2026-11-19

### Added

- agent archetypes, registry and agents.archetype next to kind (K1 of the spec alignment) (#2104)

---

## [0.203.4] - 2026-11-19

### Fixed

- facilitator rollout follow-up (reset confirmation, roster as the asking agent, one AI marking per post) (#2098)

---

## [0.203.3] - 2026-11-18

### Fixed

- Teams provisioning and target picker after the facilitator rollout (reset purge, bot probe, re-run rebuild, picker cache and search) (#2097)
- the channel states its native conversation id; the kernel no longer parses the session scope (#2096)

---

## [0.203.2] - 2026-11-18

### Fixed

- Teams provisioning for facilitators: bot routable before install, RSC refusals classified, target picker bounded (#2095)

---

## [0.203.1] - 2026-11-18

### Fixed

- rollout defects of native facilitators (Teams revision file, stale Hub index, facilitator 0.7.x) (#2094)

---

## [0.203.0] - 2026-11-18

### Added

- native facilitators, kernel and web-ui with the engine in a plugin (#2092)

---

## [0.202.6] - 2026-11-18

### Fixed

- **web-ui**: builder shows "waiting for your choice" instead of "likely stuck" (#2032)
- **middleware**: store integer setup fields as numbers after an edit (#2038)
- **privacy-guard**: keep the custom pattern worker ref'd while it holds a request (#2084)
- **web-ui**: switching persona templates replaces the axes (#2031)

---

## [0.202.5] - 2026-11-18

### Fixed

- **privacy**: word the record-count placeholder in German (#1883) (#2027)
- **privacy**: restore a lone name part the answer itself anchors; ask for full names (#2075)

---

## [0.202.4] - 2026-11-18

### Fixed

- **privacy**: a Teams conversation id is not an e-mail address (#2074)
- **plugins**: defer KG reactivation while extras wraps its service (#2036)
- **office**: date zip entries 1980, drop core.xml dates (#2039)
- **mcp**: render structuredContent when content yields no text (#1946) (#2028)

---

## [0.202.3] - 2026-11-18

### Fixed

- **skills**: risk scan detects German verbs starting with an umlaut (#1801) (#2024)
- **conductor**: fail a webhook.post step on a non-2xx response (#1703) (#2019)

---

## [0.202.2] - 2026-11-18

### Fixed

- **conductor**: webhook delivery failures name their cause (#1704) (#2020)

---

## [0.202.1] - 2026-11-18

### Fixed

- **conductor**: facilitation pattern v6 — definition of done as worded (#2071)

---

## [0.202.0] - 2026-11-17

### Added

- EUR view and cache savings on the usage dashboard (#2029)

---

## [0.201.5] - 2026-11-16

### Fixed

- restore Node activation after orb snapshot startup

---

## [0.201.4] - 2026-11-16

### Fixed

- **conductor**: a rejection no longer takes an unguarded edge (#1698) (#1833)

---

## [0.201.3] - 2026-11-16

### Fixed

- **conductor**: record why a run failed (#1699) (#1837)
- **conductor**: disabled endpoint must not consume the delivery id (#1913)
- **webhooks**: missing Content-Type no longer fails the HMAC (#1700) (#1850)

---

## [0.201.2] - 2026-11-16

### Fixed

- **conductor**: trigger payloads cannot steer the loop budget (#1702) (#1926)

---

## [0.201.1] - 2026-11-06

### Fixed

- **store**: offer the hub version over a stale download (#1686)

---

## [0.201.0] - 2026-11-05

### Added

- <!-- rebrand-keep:start -->**canvas**: move the canvas packages to omadia-ui-support (#1682)<!-- rebrand-keep:end -->
- **chat**: send captureDisclosure on the stream's done event (#1681)

### Fixed

- Admin API gaps for duplicates, skill ack, workflow version (#1680)

---

## [0.200.4] - 2026-11-05

### Fixed

- **mcp**: stop reading failed auth discovery as "not protected" (#1685)

---

## [0.200.3] - 2026-11-04

### Fixed

- **builder**: Teams data router fails closed, compat.core >=1.51 (#1683)

---

## [0.200.2] - 2026-11-04

### Fixed

- **desktop**: usage ledger, chat footer, memory noise and admin copy (#1679)
- **desktop**: one module instance, clean kernel exit, usable update dialog (#1678)

---

## [0.200.1] - 2026-11-04

### Fixed

- **providers**: assign a CLI that was already signed in (#1677)

---

## [0.200.0] - 2026-11-03

### Added

- **canvas**: generic LLM-free row details through the agent's detail tool (#1676)

### Fixed

- **fast-path**: an itemsPath that resolves to nothing uses the one record array (#1675)

---

## [0.199.0] - 2026-11-03

### Added

- **fast-path**: plan a sub-agent's own read tools (fast_path_agent_tools) (#1674)

---

## [0.198.1] - 2026-11-03

### Fixed

- **fast-path**: a confident 'no source fits' from the Jev turn gate is a model turn (#1672)

---

## [0.198.0] - 2026-11-03

### Added

- **canvas**: chart wishes stay data turns on the canvas; badge steps (#1671)
- **fast-path**: Jev turn gate — one request per turn, slot filling, Jev for recall/significance/verifier (#1670)

### Fixed

- **canvas**: ui.layout reports the table when a chosen chart does not fit (#1673)

---

## [0.197.0] - 2026-11-03

### Added

- **canvas**: Jev builds the canvas view, layout decision, trace steps (#1669)

---

## [0.196.0] - 2026-11-03

### Added

- **fast-path**: decisionModel@1 gate before triage, MCP reads, Jev badge in web chat (#1668)

---

## [0.195.2] - 2026-11-02

### Fixed

- **routines**: web chat passes the turn's orchestrator to manage_routine (#1667)

---

## [0.195.1] - 2026-11-02

### Fixed

- **docs**: correct versions in the 2026-10-28 dependency entry (#1666)

---

## [0.195.0] - 2026-11-01

### Added

- **platform**: kernel teams-sso route auth for Teams tabs (#1653)

---

## [0.194.1] - 2026-11-01

### Fixed

- **usage**: price unknown on the dashboard, prompt hygiene (#1652)

---

## [0.194.0] - 2026-10-31

### Added

- **privacy**: auto-approve non-personal fields, bulk accept (#1651)

### Changed

- **orchestrator**: the save-as-memory excerpt no longer holds back the verifier (#1650)

---

## [0.193.1] - 2026-10-30

### Changed

- **verifier**: log wall time and tokens of the extractor and judge calls (#1641)

### Fixed

- **web-ui**: a refused send appends no ghost bubble to the chat (#1649)

---

## [0.193.0] - 2026-10-30

### Added

- **store**: boolean setup fields as a Ja/Nein switch after install (#1644)

### Changed

- **verifier**: low effort for its model calls; adapter drops effort a model cannot take (#1647)

---

## [0.192.0] - 2026-10-30

### Added

- **conductor**: missing-connector cards with inline MCP connect, people directory, MCP tools as action steps (#1643)

### Fixed

- **plan-runner**: a delegation advances one step per successful inner call (#1648)
- **privacy**: list seeded fields as not_seen_yet on the page (#1645)
- **fast-path**: planner — generic role words are not name filters (#1646)

---

## [0.191.0] - 2026-10-30

### Added

- **privacy**: Odoo relation pre-fetch; fly-deploy.sh; deflake #1622 (#1642)

### Changed

- **extras**: low effort, no thinking for the recall judge and the excerpt (#1639)

---

## [0.190.2] - 2026-10-30

### Changed

- **orchestrator**: overlap recall with onBeforeTurn, skip plan gate on simple turns (#1640)

### Fixed

- **chat-sessions**: list only chats created in the web UI (#1637)
- **fast-path**: an empty result hands the turn to the agent (#1636)

---

## [0.190.1] - 2026-10-30

### Changed

- **orchestrator**: prefetch the /memories index instead of an opening model round (#1633)

### Fixed

- **orchestrator**: an empty memory tree is an empty index, not a skipped prefetch (#1635)

---

## [0.190.0] - 2026-10-30

### Added

- **privacy**: suggest non-personal fields + field classification page (#1630)

### Changed

- **sub-agents**: SUB_AGENT_EFFORT bounds sub-agent thinking (#1632)
- **orchestrator**: stable prompt first + 1-hour prompt cache; fewer tool rounds (#1634)

---

## [0.189.1] - 2026-10-30

### Fixed

- **fast-path**: answer cache — check summaries with their format tokens filled in (#1631)

---

## [0.189.0] - 2026-10-30

### Added

- **privacy**: operator-listed non-personal fields as labels (#1556) (#1629)

---

## [0.188.1] - 2026-10-29

### Changed

- **canvas**: answer-cache hit builds the skeleton from the plan — no composer call (#1628)

### Fixed

- **fast-path**: answer cache — column headers get pattern checks, not the person detector (#1627)

---

## [0.188.0] - 2026-10-29

### Added

- **fast-path**: zero-LLM answer cache for repeated question shapes (#1625)
- **fast-path**: partner money labels, learned rankings, variant + generic-tool switches (#1623)

### Fixed

- **fast-path**: answer cache — a span that only masked a slot sentinel is no personal data (#1626)
- **verifier**: contradict a missing reference only on reference models (#1624)

---

## [0.187.5] - 2026-10-29

### Fixed

- **privacy**: masking correctness and data rendering (S3-B) (#1615)
- **security**: no grant-less orchestrator behind any shared path (#1621)

---

## [0.187.4] - 2026-10-29

### Fixed

- **verifier**: accept a leave total over every request, not only approved (#1617)
- **privacy**: link the receipt card by receipt id (#1619)

---

## [0.187.3] - 2026-10-29

### Fixed

- **plugins**: all runtimes claim public_paths; Builder spec field (#1616)
- **privacy**: make Privacy Shield receipts and posture truthful (#1612)

---

## [0.187.2] - 2026-10-29

### Changed

- **ui-orchestrator**: split plugin.ts into cohesive modules (#1614)

### Fixed

- **canvas**: many2one cells show the name, not the raw [id, "Name"] pair (#1618)

---

## [0.187.1] - 2026-10-29

### Fixed

- **fast-path**: per-group rankings go to the agent; planner cuts a top N with take (#1611)
- **verifier**: confirm Odoo answers, scoped totals, turn ids, AI disclosure (#1613)
- **receipts**: chain tamper evidence for truncation and retention (#1609)
- **orchestrator**: choice cards, per-agent quality guard, CLI tools, plan mapping (#1610)

---

## [0.187.0] - 2026-10-29

### Added

- **fast-path**: generic planner specs for every plugin read tool (#1607)

### Fixed

- **security**: session-gate /p/ routes, scope native plugin tools (#1608)

---

## [0.186.0] - 2026-10-29

### Added

- **canvas**: human headers for agent tables, recipes for sorted/top-N datasets (#1606)

---

## [0.185.1] - 2026-10-29

### Changed

- **fast-path**: speculative planner, mask only user text once per turn (#1604)

### Fixed

- **privacy**: intern envelope tool results as their records; protocol keys become metadata (#1605)

---

## [0.185.0] - 2026-10-29

### Added

- **fast-path**: router + forced planner, recipes for agent-filled tables, LLM-free action variants (#1603)

---

## [0.184.0] - 2026-10-29

### Added

- **canvas**: LLM-free row details + {currency} summary token (#1602)

---

## [0.183.2] - 2026-10-29

### Fixed

- **fast-path**: self-test findings — JSON-only first attempt, limit 100 for lookups, human headers, required summary shape (#1600)

---

## [0.183.1] - 2026-10-29

### Fixed

- **fast-path**: five live findings — persist plans/recipes in a fixed scope, default summary, interactive masking, tolerant JSON (#1595)

---

## [0.183.0] - 2026-10-28

### Added

- **fast-path**: one triage + deterministic fast path for every orchestrator, PII sidecar priority lane (#1594)

### Fixed

- **privacy**: name-like C1 spans only in the backfill (#1540) (#1593)

---

## [0.182.0] - 2026-10-28

### Added

- **canvas**: learning fast path — learn read plans from agent turns, reuse them tenant-wide (#1591)
- **privacy**: provenance backfill for legacy content (#1540) (#1592)

---

## [0.181.10] - 2026-10-28

### Changed

- **canvas**: fast path knows the Odoo schema, sums safely, composes without thinking (#1590)
- **privacy**: cache C1 detection per stored turn, cap the canvas recall tail (#1589)

### Fixed

- **verifier**: count odoo_query as a live Odoo read (#1588)

---

## [0.181.9] - 2026-10-28

### Changed

- **canvas**: stream the skeleton, cut per-turn overhead, add a deterministic fast path (#1586)

### Fixed

- **privacy**: close pre-existing Shield leak paths (#1540) (#1587)

---

## [0.181.8] - 2026-10-28

### Fixed

- **privacy**: close residual Privacy Shield leaks (S2-N15) (#1539)
- **store**: one tab per plugin, honest hub tags, hub permissions, search (#1517)

---

## [0.181.7] - 2026-10-28

### Fixed

- **privacy**: block guard uninstall under policy, recall skips unprotected (#1537)
- **ui-orchestrator**: declare privacyRedact so datasetId canvas publishes work (#1533)

---

## [0.181.6] - 2026-10-28

### Fixed

- **privacy**: masking edge cases (#1525, #1528, #1529) (#1532)
- **middleware**: integer setup defaults, receipt seq order, fenced Haiku JSON (#1524, #1526, #1527) (#1531)
- **plugins**: built-in versions, sticky uninstall, shared attach (#1520)

---

## [0.181.5] - 2026-10-28

### Fixed

- **orchestrator**: recall ignores unevidenced plan steps, retract preamble preview (#1530)
- **privacy**: surface shield config in UI, fix false/empty masking (#1516)
- **plugins**: one error contract for upload, Hub and builder (#1519)

---

## [0.181.4] - 2026-10-28

### Fixed

- **orchestrator**: honest plan step status and no tool-call preamble in answers (#1502, #1500, #1476) (#1522)
- **plugins**: report activation state truthfully across store and API (#1523)
- **plugins**: propagate plugin changes to dependents and vaults (#1521)

---

## [0.181.3] - 2026-10-28

### Fixed

- **compose**: swap vanished MinIO for SeaweedFS (#1506) (#1514)
- **registry**: bound and cache registry fetches, surface failures, seed once, audit changes (#1518)
- **web-ui**: plugin UI host keeps state and names the plugin (#1512)

---

## [0.181.2] - 2026-10-28

### Fixed

- **store**: honour boolean setup defaults and show saving progress (#1464, #1475) (#1513)

---

## [0.181.1] - 2026-10-28

### Fixed

- **plugins**: guard plugin downgrades, keep a rollback copy (#1455) (#1511)

---

## [0.181.0] - 2026-10-28

### Added

- **plugins**: probe plugin credentials on activation (#1453) (#1485)

### Fixed

- **plugins**: record activation failures on plugin update (#1452) (#1473)
- **llm**: restore built-in provider on provider-plugin uninstall (#1451) (#1472)

---

## [0.180.2] - 2026-10-28

### Fixed

- **web-ui**: 404 plugin UI host page with no bundle (#1454) (#1486)

---

## [0.180.1] - 2026-10-16

### Fixed

- durable run state for ephemeral facilitation runs (#1430)
- **verifier**: drop the 'Hinweis' paragraph on unconfirmed answers (#1431)

---

## [0.180.0] - 2026-10-16

### Added

- **cli**: give the subscription CLI a turn-scoped memory tool (#1426)

---

## [0.179.1] - 2026-10-16

### Fixed

- **web-ui**: answer HTTP 404 for notFound() pages (#1428)

---

## [0.179.0] - 2026-10-16

### Added

- **plugins**: {en, de} manifest text, in-tree translations, CI checks (#1427)

---

## [0.178.9] - 2026-10-16

### Fixed

- **i18n**: render install and upload errors in the UI locale (#1422)

---

## [0.178.8] - 2026-10-16

### Fixed

- **privacy**: keep v4 table-render rows out of the model's tool_result (#1402) (#1412)
- **memory-purge**: delete history, honest re-seed, real audit actor (#1424)
- **tools**: offer channel-bound tools only on turns that can serve them (#1416)
- **kernel**: keep tools, extras and discovered model across reactivation (#1419)

---

## [0.178.7] - 2026-10-16

### Fixed

- admin settings, webhook errors and help copy (C11) (#1413)
- **plugin-ui**: scoped plugin UI route + shared boundary presets (#1414)
- **usage**: correct cost dashboard and close ledger gaps (#1421)
- **auth**: readable admin audit trail, strict user admin (C07) (#1415)

---

## [0.178.6] - 2026-10-16

### Fixed

- **usage-telemetry**: bill Haiku 5.5 prompts over 100k at the long-context rate (#1389) (#1411)
- platform health reporting and degraded-mode UX (#1420)

---

## [0.178.5] - 2026-10-16

### Fixed

- **api-keys**: known scopes, expiry/owner/delete, admin audit trail (#1425)
- **cli**: fail CLI turns honestly and persist them like API turns (#1418)
- **security**: tool refusals, SEO SSRF gaps, MCP outbound guard (#1423)

---

## [0.178.4] - 2026-10-16

### Fixed

- **orchestrator**: keep sub-agent system prompt stable on wrap-up (#1417)
- <!-- rebrand-keep:start -->JSON error responses and an omadia 404 page (C09) (#1410)<!-- rebrand-keep:end -->
- **dev-endpoints**: loopback guard covers all /api/dev; compose sets public URLs (#1409)

---

## [0.178.3] - 2026-10-16

### Fixed

- **update**: honest update page, release-check backoff, versions (#1408)

---

## [0.178.2] - 2026-10-15

### Fixed

- **verifier**: check rendered answers by their prose, not withhold (#1407)

---

## [0.178.1] - 2026-10-15

### Fixed

- **kernel**: re-bind domain tools when the orchestrator plugin re-activates (#1406)

---

## [0.178.0] - 2026-10-15

### Added

- **orchestrator**: sub-agents fall back to the orchestrator's model (#1405)

---

## [0.177.3] - 2026-10-14

### Fixed

- **anthropic**: replay thinking blocks in the tool loop (#1207) (#1355)
- **orchestrator**: no tool escalation into a text-only sub-agent turn (#1404)
- **builder**: de-tool the pure-LLM agent boilerplate (#1217) (#1308)
- **auth**: cookie Secure follows the connection, not a client header (#1356)

---

## [0.177.2] - 2026-10-14

### Fixed

- **auth**: user_disabled erst nach der Passwortprüfung (#1311) (#1357)
- **usage-telemetry**: price the 5.5 generation and Fable (#1307)
- **orchestrator**: budgets cover thinking, clamped per model (#1210) (#1301)

---

## [0.177.1] - 2026-10-14

### Fixed

- **orchestrator**: direct-line note survives its token cap (#1209) (#1302)
- **orchestrator**: size screener and persona budgets for thinking (#1309)

---

## [0.177.0] - 2026-10-14

### Added

- **conductor**: audience framing replaces prompt word caps (#1234) (#1305)

---

## [0.176.0] - 2026-10-09

### Added

- Antwortumfang im Web-Chat (Stream-done + Buttons) (#1373)

---

## [0.175.0] - 2026-10-09

### Added

- Antwortumfang pro Turn (Phase 3) (#1372)

---

## [0.174.1] - 2026-10-09

### Fixed

- **admin-settings**: accept keys of hot-installed providers (#1371)

---

## [0.174.0] - 2026-10-09

### Added

- Antwortumfang pro Agent (Identity-Tab, Migration 0063) (#1370)

---

## [0.173.0] - 2026-10-09

### Added

- answer_verbosity — Antwortumfang als Orchestrator-Setup-Feld (#1369)

---

## [0.172.0] - 2026-10-08

### ⚠ BREAKING CHANGES

- **verifier**: release unconfirmed enforce answers with a note (#1367)

### Added

- **verifier**: release unconfirmed enforce answers with a note (#1367)

---

## [0.171.6] - 2026-10-08

### Fixed

- **verifier**: strip citation markers, keep their records (#1366)

---

## [0.171.5] - 2026-10-08

### Fixed

- **verifier**: strict record_claims tool, claim-sized token budget (#1365)

---

## [0.171.4] - 2026-10-08

### Fixed

- **verifier**: one repair for an unusable claim extraction (#1364)

---

## [0.171.3] - 2026-10-07

### Fixed

- **orchestrator**: resolve Teams sender before run-trace ingest (#1362)
- **conductor**: route the default Teams bot like chat does (#1361)

---

## [0.171.2] - 2026-10-07

### Fixed

- **verifier**: honest withhold causes and working citation retries (#1360)

---

## [0.171.1] - 2026-10-07

### Fixed

- **deps**: @modelcontextprotocol/sdk 1.32.1 (GHSA-6qxp-vccf-f47h) (#1363)

---

## [0.171.0] - 2026-10-06

### Added

- **memory-ui**: member groups in the memory browser (#1353)

---

## [0.170.1] - 2026-10-06

### Fixed

- **deps**: sharp 0.35.5 (GHSA-wq5f-xc86-pv6w) (#1354)

---

## [0.170.0] - 2026-10-06

### Added

- **memory**: members notes belong to the people present (#1348)

---

## [0.169.0] - 2026-10-06

### Added

- **memory**: members mode — knowledge belongs to the people present (#1340)

---

## [0.168.9] - 2026-10-06

### Fixed

- **cli-gate**: deny CLI 2.1.291's OfferChromeSetup built-in (#1313)
- **memory**: enforce-strict keeps other channels' conversations out (#1312)

---

## [0.168.8] - 2026-10-06

### Fixed

- **deps**: proxy-addr 2.0.8 and source-map-js 1.2.2 (#1316)

---

## [0.168.7] - 2026-10-05

### Fixed

- **kg**: store an API-key turn's run trace under the canonical user (#1306)

---

## [0.168.6] - 2026-10-05

### Fixed

- **web-ui**: explain a fresh install on the orchestrator page (#1304)

---

## [0.168.5] - 2026-10-05

### Fixed

- **cli-gate**: read the CLI 2.1.286+ tool layout in the deny-list guard (#1303)

---

## [0.168.4] - 2026-10-04

### Fixed

- **desktop**: the wizard shows the recovery key of the folder it sets up, kernel pools accept only SCRAM (#1287)

---

## [0.168.3] - 2026-10-04

### Fixed

- **security**: sign-out reports a failed revocation, one password policy, builder streams end with the session, sandbox limits enforced (#1286)

---

## [0.168.2] - 2026-10-02

### Fixed

- **privacy**: close clamp, exempt-error and log gaps at dispatch (#1284)

---

## [0.168.1] - 2026-10-02

### Fixed

- **plugins**: load tool plugins on older hosts, enforce compat.core at install (#1279)
- **privacy**: mask the stored text the memory jobs send to their model (#1282)

---

## [0.168.0] - 2026-10-02

### Added

- **prompts**: prompt audit cleanup with refusal handling and structured output (#1278)

### Fixed

- **privacy**: screen and score the masked turn text (#1281)
- **privacy**: mask replayed answers and refuse table uploads in read_attachment (#1277)
- **desktop**: web permissions only for the app's own pages; quiet quit during first load; flush the log (#1276)
- **routines**: deliver web-chat routines into the originating chat (#1206)

---

## [0.167.17] - 2026-10-02

### Fixed

- **credentials**: harden broker egress, response and wire-path checks (#1205)
- **providers**: keep model class refs selectable per agent (#1204)

---

## [0.167.16] - 2026-10-02

### Fixed

- **prompts**: prompt-audit follow-ups from Sophie (#1211, #1213–#1216) (#1275)

---

## [0.167.15] - 2026-10-02

### Fixed

- **desktop**: move to Electron 44, refresh the build toolchain (#1271)

---

## [0.167.14] - 2026-10-02

### Fixed

- **verifier**: honest states, enforce buffering, replay-safe retries (#1267)

---

## [0.167.13] - 2026-10-01

### Fixed

- **desktop**: password-only embedded Postgres with a kernel role (#1264)

---

## [0.167.12] - 2026-10-01

### Fixed

- **privacy**: shield verifier and tool errors; safe office formulas (#1265)

---

## [0.167.11] - 2026-10-01

### Fixed

- **auth**: rate-limit sign-in and first-admin setup (#1263)

---

## [0.167.10] - 2026-10-01

### Fixed

- **auth**: revocable sessions, socket expiry, setup token, actors (#1262)

---

## [0.167.9] - 2026-10-01

### Fixed

- **desktop**: renderer trust boundary, secret store, update notice (#1257)

---

## [0.167.8] - 2026-10-01

### Fixed

- **deps**: raise axios and next past new advisories (#1258)
- harden the operator front, updater network and sandbox (#1256)

---

## [0.167.7] - 2026-09-30

### Fixed

- **web-ui**: validate login and setup return URLs by origin (#1254)

---

## [0.167.6] - 2026-09-30

### Fixed

- **deps**: resolve npm advisories in middleware and web-ui (#1240)

---

## [0.167.5] - 2026-09-25

### Fixed

- forward CLI turn budget to registry agents, harden budget field (#1202)

---

## [0.167.4] - 2026-09-25

### Changed

- **channels**: per-route WebSocket auth and frame caps (#1201)

### Fixed

- **credentials**: bind credential asks to the session (#1203)

---

## [0.167.3] - 2026-09-25

### Fixed

- **providers**: rebuild extras when orchestrator provider changes (#1200)

---

## [0.167.2] - 2026-09-25

### Fixed

- **cli**: spawn the runtime-installed claude on every CLI path (#1199)

---

## [0.167.1] - 2026-09-25

### Fixed

- **plugins**: guard in-tree plugin ZIPs, restore office guide (#1195)
- **orchestrator**: declare privacy_profile inert, stop rebuilds (#1194)
- **orchestrator**: forward observer and AskOptions through createCliSubAgent (#1193)
- **orchestrator**: count capture-filtered turns (#1192)

---

## [0.167.0] - 2026-09-25

### Added

- **auth**: "I'm still here" session renewal with absolute cap (#1190)
- **teams**: persist structured Teams provisioning error code (#1189)

### Fixed

- **web-ui**: state when privacy receipts are actually written (#1191)

---

## [0.166.6] - 2026-09-25

### Fixed

- **subscription-clis**: paste prompt decides the login mode (#1188)
- **llm**: resolve sub-agent class refs on every provider (#1187)
- **middleware**: invalidate provider pool on credential writes (#1186)
- **desktop**: shell dialogs follow the UI language, not the OS locale (#1185)

---

## [0.166.5] - 2026-09-25

### Fixed

- **web-ui**: stop header nav overlapping controls at ~1100 px (#1184)
- **bootstrap**: purge agent bindings on bootstrap auto-removals (#1183)
- **platform**: scope ctx.tools.invoke('memory') to the caller (#1182)

---

## [0.166.4] - 2026-09-25

### Fixed

- **routines**: manage_routine works on core-dispatched channels (#1197)

---

## [0.166.3] - 2026-09-24

### Fixed

- **orchestrator**: replay chat history on the CLI path (#1180)

---

## [0.166.2] - 2026-09-24

### Fixed

- **dashboard**: dead middleware no longer ticks setup step 1 (#1179)
- **onboarding**: count only operator-installed plugins (#1178)
- point first-run copy at the pages that still exist (#1177)
- **web-ui**: render timestamps in the operator's timezone (#1176)
- **plan-runner**: harden processReuseThreshold parsing (#1175)

---

## [0.166.1] - 2026-09-24

### Fixed

- **datasets**: guard non-uuid dataset_id, keep the turn alive (#1174)
- **orchestrator**: mark degraded turns, drop fake success (#1173)
- **orchestrator**: rejected tool no longer kills stream turn (#1172)
- **context**: decouple session tail from capture filter (#1171)
- **privacy-shield**: never intern control-flow tool results (#1170)

---

## [0.166.0] - 2026-09-24

### Added

- **web-ui**: per-turn routing toggle on LLM-access page (#1167)

### Fixed

- **usage-telemetry**: attribute cost-ledger rows to turn + call time (#1169)
- **agent-identity**: boundaries override the sycophancy guard (#1166)

---

## [0.165.1] - 2026-09-24

### Fixed

- splice custom boundary lines verbatim (#1165)
- **desktop**: name the log file in loading and setup error hints (#1163)

---

## [0.165.0] - 2026-09-24

### Added

- **desktop**: sign Windows installers via Azure Trusted Signing (#559)

---

## [0.164.1] - 2026-09-23

### Fixed

- **orchestrator**: tell the user when the model refuses a turn (#1161)

---

## [0.164.0] - 2026-09-23

### Added

- **model-discovery**: surface vendor models no rule classifies (#1162)

---

## [0.163.5] - 2026-09-23

### Fixed

- **orchestrator**: stop advertising #1143 kernel natives twice (#1160)

---

## [0.163.4] - 2026-09-23

### Fixed

- **orchestrator**: never offer the same tool name twice (#1159)

---

## [0.163.3] - 2026-09-23

### Fixed

- **llm**: offer Claude Fable, degrade forced tool_choice on Opus 5.5 / Fable 5.1 (#1157)

---

## [0.163.2] - 2026-09-21

### Fixed

- **plan-runner**: declare reuseProcesses + processReuseThreshold setup fields (#1103) (#1141)

---

## [0.163.1] - 2026-09-21

### Fixed

- mark privacy-render answers on the public API stream (#1105) (#1138)

---

## [0.163.0] - 2026-09-21

### Added

- **channel-api**: bind agents to the Public API channel per API key (#1106) (#1137)

---

## [0.162.0] - 2026-09-21

### Added

- label API-turn receipts channel=api + emit done.receiptId (#1107) (#1126)

### Fixed

- **orchestrator**: gate get_chat_participants on the per-turn roster (#1108) (#1125)

---

## [0.161.2] - 2026-09-21

### Fixed

- **channel-api**: reject unknown fields and missing Content-Type on public chat (#1109) (#1122)

---

## [0.161.1] - 2026-09-21

### Fixed

- **web-ui**: pass explicit now to relativeTime on providers page (#1060)

---

## [0.161.0] - 2026-09-18

### Added

- encrypt uploaded PII cells at rest, decrypt only server-side (#1124)

---

## [0.160.2] - 2026-09-18

### Fixed

- cap chat renders at 50 rows instead of letting channels tear the table (#1123)

---

## [0.160.1] - 2026-09-18

### Fixed

- serve signed /documents and /diagrams downloads without a session (#1120)

---

## [0.160.0] - 2026-09-17

### Added

- link keys + v4_union/v4_distinct for cross-file dataset dedup (#1119)

---

## [0.159.2] - 2026-09-11

### Fixed

- **embeddings**: table-wide emptiness check + lock for column rebuild

---

## [0.159.1] - 2026-09-11

### Fixed

- **ui**: Runde 5 W4 shell dialogs, chat status, redirect, RSC timeout

---

## [0.159.0] - 2026-09-10

### Added

- **subscription**: Runde 5 W3 parity on the CLI path (OM-82/101/103/104)

---

## [0.158.2] - 2026-09-10

### Fixed

- **memory**: Runde 5 W2b memory features on the orchestrator provider
- **embeddings**: Runde 5 W2 keyless adapter on subscription (OM-97/98/99)
- **boot**: Runde 5 W1 boot robustness (OM-87/88/89/93/95)

---

## [0.158.1] - 2026-09-10

### Fixed

- **cli**: Runde 5 W0 hotfix (OM-85/86/94/104)

---

## [0.158.0] - 2026-09-08

### Added

- **llm**: live model discovery from the vendor APIs, class refs as defaults (#1058)

---

## [0.157.0] - 2026-09-07

### Added

- **web-ui**: Agent-Detailseite als Tabs statt One-Pager (#1057)

---

## [0.156.0] - 2026-09-07

### Added

- **agents**: Peer-Chat-Picker zeigt Chat-Namen statt Conversation-IDs (#1056)

---

## [0.155.0] - 2026-09-07

### Added

- **agents**: Peer-Chats aus der Bot-Präsenz wählen statt Conversation-IDs tippen (#1055)

---

## [0.154.1] - 2026-09-07

### Fixed

- **bootstrap**: kein zweiter embeddingClient@1-Provider beim Boot (#1053)

---

## [0.154.0] - 2026-09-04

### Added

- W4 — Modell- und Peers-Sektion, Dashboard/Inspector/Providers-UI (#1040)
- W3 — Provider-Fallback ausführen: ein Hop, Breaker, Persona je Family (#1039)

---

## [0.153.0] - 2026-09-04

### Added

- **embeddings**: make the keyless embedder installable from the admin page (#1042)
- W2 — model_policy je Agent, Persona je Model-Family, Effort Ende-zu-Ende (#1038)

---

## [0.152.0] - 2026-09-04

### Added

- **embeddings**: a keyless embedding provider — the other half of OM-84 (#1041)
- W1 — Peer-Gate (Start, Äußerung, Roster) + Provider-Pool (#1037)

---

## [0.151.0] - 2026-09-04

### Added

- W0 — Receipt-Attribution, effort-Vertrag, Agent-zu-Agent-Schalter, peer_delivery (#1036)

---

## [0.150.1] - 2026-09-04

### Fixed

- <!-- rebrand-keep:start -->**desktop**: stop shipping omadia.Setup.0.1.0.exe — repair the entry-point guards (#1034)<!-- rebrand-keep:end -->

---

## [0.150.0] - 2026-09-04

### Added

- beliebig viele Teilnehmer, dynamische Länge und Tipp-Anzeige (#1032)

---

## [0.149.2] - 2026-09-04

### Fixed

- Diskussions-Tool live lauffähig machen (#1027)

---

## [0.149.1] - 2026-09-04

### Fixed

- scope routine actions, unify the sandbox-listen guard (#1028)
- close the last three round-4 open items (#1023)

---

## [0.149.0] - 2026-09-04

### Added

- Themenkonversation direkt aus dem Teams-Chat starten (#1026)

---

## [0.148.0] - 2026-09-04

### Added

- zwei Agenten führen eine Themenkonversation als eigene Teams-Bots (#1021)

---

## [0.147.17] - 2026-09-03

### Fixed

- close the CLI spawn gate, clear the round-4 leftovers (#1020)
- subscription login hands off to the orchestrator, chat 503s explain themselves (OM-73, OM-76, OM-77, OM-79, OM-80) (#1013)

---

## [0.147.16] - 2026-09-03

### Fixed

- close the subscription-CLI process boundary (OM-81, OM-82, OM-83) (#1009)
- dashboard and readiness banner tell the truth about the runtime (OM-72, OM-74, OM-75, OM-78, OM-84) (#1012)

---

## [0.147.15] - 2026-09-03

### Fixed

- **desktop**: mDNS no longer renames the Mac, shell dialogs get a parent (OM-70, OM-71) (#1010)

---

## [0.147.14] - 2026-09-02

### Fixed

- a dropped connection on a release runner no longer strands the release (#990)

---

## [0.147.13] - 2026-09-02

### Fixed

- a plugin granted to a running agent works now, not after the next restart (#989)

---

## [0.147.12] - 2026-09-01

### Fixed

- answer marketplace search from the cached catalog when only the registry's search is broken (#988)

---

## [0.147.11] - 2026-09-01

### Fixed

- MCP marketplace search failed slowly and silently instead of fast and legibly (#987)

---

## [0.147.10] - 2026-09-01

### Fixed

- work started by a message to a bot runs as that bot's agent, or not at all (#986)

---

## [0.147.9] - 2026-09-01

### Fixed

- a provisioned bot answers with its own agent's rights or not at all (#984)

---

## [0.147.8] - 2026-09-01

### Fixed

- let the FIRST Teams provisioning pick a target instead of typing a GUID (#982)

---

## [0.147.7] - 2026-09-01

### Fixed

- mask what the turn already knows, even when this pass detects nothing (#981)

---

## [0.147.6] - 2026-09-01

### Changed

- cache C1 results per turn — and stop retrying a dead sidecar (#979)

### Fixed

- latch the C1 degrade per turn, not per text (#980)

---

## [0.147.5] - 2026-09-01

### Fixed

- close the Teams module's silent gaps — chat uninstall, full reset, honest switches (#977)

---

## [0.147.4] - 2026-09-01

### Fixed

- tell the model an upload's privacy facts instead of letting it guess (#976)

---

## [0.147.3] - 2026-09-01

### Fixed

- give each agent its own name and Steckbrief in its prompt (#975)
- ship the fp32 PII model — the quantized one computes noise on our CPU (#974)

---

## [0.147.2] - 2026-09-01

### Fixed

- bind the PII-detector sidecar dual-stack so Fly can reach it (#973)

---

## [0.147.1] - 2026-08-31

### Fixed

- route each provisioned bot to its own agent (#972)

---

## [0.147.0] - 2026-08-31

### Added

- import CSV and XLSX through one privacy-scanned dataset path (#971)

---

## [0.146.6] - 2026-08-31

### Fixed

- let a provisioned Teams bot answer to the name it was given (#970)

---

## [0.146.5] - 2026-08-31

### Changed

- **web-ui**: rebuild the orchestrator plugin-config editor as a dialog (#968)

### Fixed

- ride out the catalog replication window instead of failing the first run (#969)

---

## [0.146.4] - 2026-08-31

### Fixed

- let Teams reach the per-bot messaging endpoints (#966)

---

## [0.146.3] - 2026-08-31

### Fixed

- stop refusing the group chats Graph itself hands us (#964)

---

## [0.146.2] - 2026-08-31

### Fixed

- refresh the tenant sign-in instead of claiming there is none, and offer a full reset (#962)

---

## [0.146.1] - 2026-08-31

### Fixed

- start a run again after a reset, search the target lists, stop the token display lying (#953)

---

## [0.146.0] - 2026-08-30

### Added

- pick an install target from a list, and reset a failed provisioning run (#951)

---

## [0.145.0] - 2026-08-29

### Added

- install a provisioned agent into a group chat, not just a team (#950)

---

## [0.144.0] - 2026-08-29

### Added

- publish agent app packages through a one-time tenant sign-in (#949)

---

## [0.143.0] - 2026-08-28

### Added

- show what Teams provisioning is doing between two chain states (#939)

---

## [0.142.4] - 2026-08-28

### Fixed

- promote-release could not tell gh which repository to publish (#948)

---

## [0.142.3] - 2026-08-28

### Fixed

- the desktop shell tells the user what is happening (#946)
- the desktop shutdown path stops lying during an update (#944)

---

## [0.142.2] - 2026-08-28

### Fixed

- promote a release to latest only once its artifacts exist (#943)
- tell a spawn failure apart from a failed npm install (#945)

---

## [0.142.1] - 2026-08-28

### Fixed

- PATH augmentation misses ~/.local/node/bin for CLI install (#941)

---

## [0.142.0] - 2026-08-28

### Added

- the full persona designer on the agent's own identity page (#940)

---

## [0.141.0] - 2026-08-28

### Added

- agents own their identity, decoupled from the Agent Builder (#923)
- persist team bindings per (agent, team) and show teams by name (#919)

---

## [0.140.3] - 2026-08-28

### Fixed

- qualify the Azure bot handle, and stop retrying a taken one (#922)
- **web-ui**: render localized setup-field labels in the plugin config drawer (#917)

---

## [0.140.2] - 2026-08-28

### Fixed

- persist the Entra app id the moment the registration exists (#920)

---

## [0.140.1] - 2026-08-28

### Fixed

- **#911**: runtime-readiness banner now points to the actual LLM access page (#913)

---

## [0.140.0] - 2026-08-28

### Added

- write the teams_bots entry automatically after provisioning (#912)

---

## [0.139.1] - 2026-08-27

### Fixed

- sub-agent memory tool writes through the scoped store (#908)
- **#906**: desktop kernel PATH augmentation now checks ~/.local/bin (#907)

---

## [0.139.0] - 2026-08-27

### Added

- enable team uninstall for provisioned agent identities (#905)
- make the context-memory ACL switchable from the operator UI (#903)

---

## [0.138.2] - 2026-08-27

### Fixed

- **#887**: billing-posture badge no longer reads as a second status (#902)

---

## [0.138.1] - 2026-08-27

### Fixed

- **#886**: dashboard onboarding step 3 shows a result, not a stale CTA, when done (#901)

---

## [0.138.0] - 2026-08-27

### Added

- operator UI for Teams agent identities + end-to-end smoke (#896)

---

## [0.137.5] - 2026-08-27

### Fixed

- **#889**: dashboard onboarding step 1 links to both API-key and subscription paths (#895)

---

## [0.137.4] - 2026-08-27

### Fixed

- **#884**: plugin Hub stops counting a plugin ready with no verified LLM credential (#894)

---

## [0.137.3] - 2026-08-27

### Fixed

- **#890**: desktop first-run wizard offers a subscription path, not just API key (#893)

---

## [0.137.2] - 2026-08-27

### Fixed

- **#883**: write real version into desktop package before packaging (#892)

---

## [0.137.1] - 2026-08-27

### Fixed

- **#882**: augment kernel PATH so npm-based CLI install/builder work on desktop (#891)

---

## [0.137.0] - 2026-08-27

### Added

- chat-context memory ACL — per-team/channel/user agent memory with fail-closed scoping (#881)

---

## [0.136.2] - 2026-08-26

### Fixed

- accept the Teams app-package template on plugin ingest (#880)

---

## [0.136.1] - 2026-08-26

### Fixed

- Fresh-Check-Button nur bei echtem Recall, nicht beim Chat-Tail (#878)

---

## [0.136.0] - 2026-08-26

### Added

- agent factory — Teams identity provisioning via teamsProvisioner@1 (#877)

---

## [0.135.0] - 2026-08-25

### Added

- per-agent plugin & MCP grant assignment (operator UI + endpoints) (#876)

---

## [0.134.3] - 2026-08-25

### Fixed

- teams_conversation_refs migration was orphaned — move to KG-neon series as 0031 with per-bot key (#875)

---

## [0.134.2] - 2026-08-25

### Fixed

- gate verifier badge on real checked claims + memoryUsed signal for Fresh Check (#859)

---

## [0.134.1] - 2026-08-25

### Fixed

- facilitation lens must read the verdict from ctx.steps.moderate, not ctx.stepResult (#330 follow-up) (#858)

---

## [0.134.0] - 2026-08-25

### Added

- interim results table per DoD point in the facilitation details modal (#330 follow-up) (#857)

---

## [0.133.0] - 2026-08-24

### Added

- facilitation details modal; hide the panel when nothing runs (#330 follow-up) (#856)

---

## [0.132.0] - 2026-08-24

### Added

- readable facilitation cards and tick nudge discipline (#330 follow-up) (#855)

---

## [0.131.0] - 2026-08-24

### Added

- admin lens and stop for running facilitations (#330 round 4) (#854)

### Fixed

- **publish**: atomic version allocation — upsert instead of SELECT FOR UPDATE + bare INSERT (fixes #834) (#852)

---

## [0.130.0] - 2026-08-24

### Added

- **channels**: channel directory entries can carry resolved member names (#851)

---

## [0.129.0] - 2026-08-24

### Added

- bot_present opens facilitation eligibility (#330 round 3) (#850)

---

## [0.128.0] - 2026-08-23

### Added

- restart-proof facilitation groundwork (#330 field report) (#841)

---

## [0.127.0] - 2026-08-22

### Added

- cancel Conductor runs straight from the run list (#330 field report) (#840)

---

## [0.126.1] - 2026-08-21

### Fixed

- **install**: derive the install job's terminal state from the activation outcome — errored vs failed, activation_state (fixes #825) (#833)

---

## [0.126.0] - 2026-08-21

### Added

- delete conductor workflows from the library (#836)

### Fixed

- **verifier**: pass enclosing sentence to judge for fragment claims (#831)
- **platform**: provides: grants only after a real provide(), gate replace(), origin-scoped legacy allowlist, refuse bundled-id uploads (fixes #788 #789) (#835)

---

## [0.125.0] - 2026-08-21

### Added

- persist observed-invite index across restarts (0048) (#837)
- timer steps, machine-checkable DoD loops and scoped conversation nudges (#330 C3) (#830)

---

## [0.124.0] - 2026-08-21

### Added

- transcription@1 capability + batch recording ingestion (#584 WS T+I) (#829)

---

## [0.123.0] - 2026-08-21

### Added

- **update**: blocking progress dialog with stepper, visible polling, decoded rollback (#828)

---

## [0.122.0] - 2026-08-21

### Added

- zero-touch facilitator setup — agent provisioning, invite-guarded auto-bind, scoped role assignments (#330 C2a) (#827)

---

## [0.121.0] - 2026-08-21

### Added

- **runtime**: one operator consent for plugin SQL + public-path grants — wizard step, grants panel, in-process re-activation (epic #470 C16, fixes #817) (#824)

---

## [0.120.0] - 2026-08-21

### Added

- **llm**: Sign in with ChatGPT — OAuth device flow (#294) (#823)

---

## [0.119.0] - 2026-08-21

### Added

- knowledge-graph datasets admin UI with paginated list (#532) (#821)
- channel-SDK group-conversation primitives + principal-addressed targeted delivery (#330 Workstream B1) (#822)

---

## [0.118.0] - 2026-08-21

### Added

- pattern-based ephemeral conductor workflows with TTL reaper (#330 Workstream A) (#818)

### Fixed

- **#764, #775**: run workspace package suites in CI; land the role-holders audit row (#820)

---

## [0.117.1] - 2026-08-21

### Fixed

- run the declared ledger handoff before core's pre-activate migrations (#470 C15) (#815)

---

## [0.117.0] - 2026-08-21

### Added

- **admin**: runtime install of subscription CLIs from the admin UI (#816)

### Changed

- **auth**: drop the two static public-path exemptions of the extracted subsystem (epic #470 C12) (#807)

---

## [0.116.0] - 2026-08-21

### Added

- **platform**: plugin migration handoff with schema witnesses + ctx.sql.seedLedger (epic #470 C11) (#806)

### Changed

- **core**: delete the Dev Platform — now byte5ai/idaria-dev-platform (epic #470 C10) (#804)

---

## [0.115.3] - 2026-08-21

### Fixed

- **#603**: native required on upload-covered fields blocked the submit silently (#812)

---

## [0.115.2] - 2026-08-21

### Fixed

- **#603**: the install wizard's json_file upload was wired to nothing (#811)

---

## [0.115.1] - 2026-08-21

### Fixed

- fresh installs died at first boot — supervisor never passed CREDENTIAL_KEYCHAIN_KEY (#810)

---

## [0.115.0] - 2026-08-20

### Added

- close the field-test gap list — localized descriptions, visible connection verdicts, error classes, app menu, subscription notice (#809)

---

## [0.114.0] - 2026-08-20

### Added

- **platform**: optional_requires, core migrations at boot, pluginUi nav (epic #470 C9; fixes #795 #796 #798) (#802)

### Fixed

- **platform**: bundled plugins reach graphPool through the C7 SQL gate (#794) (#801)

---

## [0.113.1] - 2026-08-20

### Fixed

- four defects found retesting the packaged Intel app against the field-test report (#800)

---

## [0.113.0] - 2026-08-20

### Added

- **platform**: permissions.sql gate for graphPool + shared advisory-locked plugin migrations (epic #470 C7/G4) (#787)

### Fixed

- **#470**: make the C8 plugin-UI host actually work — same-origin frame, scoped ids, emitted CSS (C8b) (#793)
- **install**: report a failed activation as errored, not active (#470 P5) (#799)

---

## [0.112.0] - 2026-08-20

### Added

- **#778**: wire #577 skill-promotion route + #578 credential-asks mount (W1) (#792)
- **platform**: plugin route auth modes + route-local raw body slot (epic #470 C6) (#791)

---

## [0.111.0] - 2026-08-20

### Added

- **platform**: operator-consented plugin public-path grants with terminating early mount (epic #470 C4/H1) (#782)

---

## [0.110.0] - 2026-08-20

### Added

- **#470**: grant-gate ctx.services.get and cut plugin-api 1.0.0 (C2b) (#783)
- **#470**: plugin UI — generated Tailwind subset, static SPA serving, ingest gate (C8) (#784)
- **#581**: publish sharing via GrantStore — read=use, write=redeploy/rollback (P3) (#790)

---

## [0.109.0] - 2026-08-20

### Added

- **#581**: publish/publish_rollback native tools behind sandbox_publish_enabled (P2) (#786)
- **#581**: publish primitive P1 — version store + Docker runtime + origin-isolating gateway (#785)
- **plugin-api**: golden .d.ts API snapshot test (epic #470 C1) (#780)

---

## [0.108.0] - 2026-08-20

### Added

- **#576**: durable per-scope sandbox — P3 scope durability + RO-layer content hash + reaper (#779)

### Fixed

- **verifier**: check Odoo record existence for anchored soft claims (#781)

---

## [0.107.0] - 2026-08-20

### Added

- **#576**: durable per-scope sandbox — P2 execute tool + command-policy gate (#777)
- **#576**: durable per-scope sandbox — P1 interface + Docker backend (#776)
- **#578**: keychain-asks — request, owner-approval, grant (phase 3/4) (#774)

---

## [0.106.0] - 2026-08-20

### Added

- **#578**: credential broker — the egress-stamping layer (phase 2/4) (#772)
- **#578**: credential keychain data model + store (phase 1/4) (#769)
- **#577**: sharing via GrantStore + admin-gated promotion + cron write-guard (P3) (#771)

---

## [0.105.0] - 2026-08-20

### Added

- provenance verification surface — verify API, signed export, offline verifier (#761) (#773)
- **#577**: scope-ordered skill resolution with shadowing (P2) (#768)
- **#577**: skill ownership + lifecycle model (P1) (#767)
- tamper-evident receipt chain with signed checkpoints (#758) (#770)

---

## [0.104.0] - 2026-08-20

### Added

- privacy shield operator deny-lists, miss queue, idnum, eval gate (#760) (#766)
- conductor run cancellation + strict approvals + baton audit (#759) (#765)

---

## [0.103.0] - 2026-08-20

### Added

- persist per-turn privacy receipts with operator API (#757) (#763)

---

## [0.102.0] - 2026-08-20

### Added

- **i18n**: sweep the remaining #687 translate-category literals (#762)
- **i18n**: sweep the I6 toLocaleString tail (#687) (#756)

---

## [0.101.0] - 2026-08-20

### Added

- **i18n**: resolve #687 tagline and roadmap-stamp product questions (#755)

---

## [0.100.0] - 2026-08-20

### Added

- **ci**: deterministic Odoo fixture + full verified/contradicted coverage (#753)
- **#343**: adopt Lume icon + state-as-glyph specs (additive, gate-ready) (#725)

---

## [0.99.0] - 2026-08-20

### Added

- **#749**: make a failing security screener visible (#750)

---

## [0.98.4] - 2026-08-20

### Fixed

- **#687**: triage the I3 literal tail — 21 sites, 7 files on the ratchet (#751)

---

## [0.98.3] - 2026-08-20

### Fixed

- **ci**: the decoupling ratchet was timing out before it ran (#752)

---

## [0.98.2] - 2026-08-19

### Fixed

- **#687**: measure i18n literals with an AST scan, sweep ListView (#747)

---

## [0.98.1] - 2026-08-19

### Fixed

- drop temperature for models that reject it (screener was fail-open) (#748)

---

## [0.98.0] - 2026-08-19

### Added

- **#498**: adversarial injection/manipulation eval suite (#730)

---

## [0.97.0] - 2026-08-19

### Added

- **#580**: shell-normalizing command policy + honest-inert enforcement seam (#736)

---

## [0.96.1] - 2026-08-19

### Fixed

- **#727**: mask ISO-8601 dates as dates, not phone numbers (#744)

---

## [0.96.0] - 2026-08-19

### Added

- **#575**: sharedOnly recall — a restricted room keeps what it may have (#745)

---

## [0.95.1] - 2026-08-19

### Fixed

- **#326**: render masked columns on the canvas dataset-publish path (#743)

---

## [0.95.0] - 2026-08-19

### Added

- **#575**: a restricted room narrows its recall instead of losing it (#742)

---

## [0.94.0] - 2026-08-19

### Added

- **#575**: read outbound hosts as an allow-list, behind a flag (#741)

---

## [0.93.0] - 2026-08-19

### Added

- **#575**: a room can forbid an outbound host (#740)

---

## [0.92.0] - 2026-08-18

### Added

- **#575**: prohibitions — one participant's veto binds the whole room (#739)
- **#575**: bind an attachment handle to the room that minted it (#738)

---

## [0.91.0] - 2026-08-18

### Added

- **#575**: durable audience-floor grants + an operator surface for them (#737)

---

## [0.90.1] - 2026-08-18

### Fixed

- **channel-sdk**: keep NO_REPLY suppressible after the Art. 50 disclosure fold (#735)

---

## [0.90.0] - 2026-08-18

### Added

- **#575**: let a deployment switch the audience floor on (#734)
- **#575**: wire the audience floor's handle-resolution guard (#733)

---

## [0.89.0] - 2026-08-18

### Added

- **#575**: wire the audience floor's context-recall guard (#732)

---

## [0.88.0] - 2026-08-18

### Added

- **#575**: wire the audience floor's egress guard into tool dispatch (#731)

---

## [0.87.0] - 2026-08-18

### Added

- **#575**: the audience floor and capability grants (phase 2) (#729)

---

## [0.86.0] - 2026-08-18

### Added

- **#333**: role sources + pluggable role→holder resolution (phases 2 and 3) (#726)

---

## [0.85.0] - 2026-08-17

### Added

- **#333**: Principal — the platform's typed answer to "who is this?" (phase 1) (#724)

---

## [0.84.0] - 2026-08-17

### Added

- **#579**: org security postures + provenance-labelled inbound scree… (#681)

---

## [0.83.0] - 2026-08-17

### Added

- **#575**: unsharedConversationScope — a channel turn never lands in a shared scope (#714)

---

## [0.82.0] - 2026-08-17

### Added

- **#575**: ScopeId, and directLineSticky drops both denylists (#713)

---

## [0.81.2] - 2026-08-16

### Fixed

- **#709**: anchor the resume/reaper test on the store's own clock (#710)

---

## [0.81.1] - 2026-08-16

### Fixed

- **#707**: route the remaining test servers through a loopback listen helper (#708)

---

## [0.81.0] - 2026-08-15

### Added

- **issue-545**: cache mcp tool lists (#702)

---

## [0.80.0] - 2026-08-14

### Added

- **#700**: serve MRTR to 2026-07-28 clients on the public MCP endpoint (#704)

---

## [0.79.3] - 2026-08-14

### Fixed

- bind test servers to the IPv4 loopback they dial (#703)

---

## [0.79.2] - 2026-08-14

### Fixed

- **#696**: cap the Fly machine-wait at the API limit and roll back what was really replaced (#706)

---

## [0.79.1] - 2026-08-14

### Fixed

- **#696**: thread the Fly lease nonce so the updater stops blocking itself (#705)

---

## [0.79.0] - 2026-08-14

### Added

- **#432**: name the operator's actual Fly apps in the manual update command (#698)

---

## [0.78.0] - 2026-08-14

### Added

- **#562**: read MRTR off the declared 2026-07-28 contract (phase 3) (#699)

---

## [0.77.0] - 2026-08-14

### Added

- **#562**: connect http MCP servers on the v2 client family (phase 2) (#697)

---

## [0.76.0] - 2026-08-14

### Added

- **#562**: serve the loopback MCP server on the v2 SDK family (phase 1) (#695)

### Fixed

- **skills**: surface frontmatter the SKILL.md import silently drops (#690)

---

## [0.75.0] - 2026-08-14

### Added

- **#432**: publish the updater sidecar image, document the Fly path (#693)

---

## [0.74.2] - 2026-08-14

### Fixed

- **#568**: bridge channel turns to per_user MCP tokens via the IdP subject (#691)

---

## [0.74.1] - 2026-08-13

### Fixed

- **#679**: close the structural i18n categories I3-I6 (#688)

---

## [0.74.0] - 2026-08-13

### Added

- **#648**: make the AI-marking posture readable per channel (#686)

---

## [0.73.0] - 2026-08-13

### Added

- **#650**: record model and provider on the persisted run trace (#683)

---

## [0.72.0] - 2026-08-13

### Added

- **#603**: json_file setup fields — upload the key, do not transcribe it (#682)

---

## [0.71.2] - 2026-08-13

### Fixed

- **#641,#667**: give turn errors a correlation handle and stop blaming the middleware (#680)

---

## [0.71.1] - 2026-08-13

### Fixed

- **#601**: translate the flagged German strings and make the i18n gate real (#678)

---

## [0.71.0] - 2026-08-13

### Added

- **#544**: render MRTR input_required on the public MCP endpoint (#677)

---

## [0.70.2] - 2026-08-13

### Fixed

- **#570**: exempt the MRTR sentinel from interning by provenance, not by prefix (#676)
- **ci**: stop source-building better-sqlite3 in the desktop build (#675)

---

## [0.70.1] - 2026-08-13

### Fixed

- **#561**: fence the orphan-sweep metric at the store, not the schedule (#670)

---

## [0.70.0] - 2026-08-13

### Added

- **#602**: localized setup-field labels + store-card setup profile (OM-17/OM-15) (#673)

---

## [0.69.0] - 2026-08-13

### Added

- **#560**: durable Postgres TaskStore + boot resume driver for long-running tools (#663)

---

## [0.68.5] - 2026-08-12

### Fixed

- **#669**: authenticate /api/dev and lift the KG operator surfaces off the dev flag (#674)

---

## [0.68.4] - 2026-08-12

### Fixed

- **#671**: stop the store offering installs the server refuses, and say why a key is unverified (#672)

---

## [0.68.3] - 2026-08-12

### Fixed

- **#665**: stop the KG plugin ending the process-wide pg pool (#668)

---

## [0.68.2] - 2026-08-12

### Fixed

- **#566**: guard the file-scoped test timeout instead of splitting by size (#666)

---

## [0.68.1] - 2026-08-12

### Changed

- **dev-platform**: one-way layering + namespaced config (epic #470 C3) (#557)
- **plugins**: delete the never-provided ctx.devJobs surface (epic #470 C2a) (#555)
- **conductor**: delete the dead dev-job step coupling (epic #470 C5) (#554)

### Fixed

- **#605**: declare the ICU parser, correct the i18n docs, pin test concurrency (#664)

---

## [0.68.0] - 2026-08-12

### Added

- **#567**: admin UI for channel API keys (#608)

---

## [0.67.2] - 2026-08-11

### Fixed

- **#573**: typecheck test/ + scripts/ trees behind a ratchet (#611)

---

## [0.67.1] - 2026-08-11

### Fixed

- **ci**: run *.pg.test.ts suites — middleware job had no postgres ser… (#612)

---

## [0.67.0] - 2026-08-11

### Added

- **channel-sdk**: channel-agnostic AI-disclosure carrier in outgoing… (#661)

---

## [0.66.0] - 2026-08-11

### Added

- **ci**: golden-set regression eval for LLM verifier behaviour (#129) (#640)

---

## [0.65.0] - 2026-08-11

### Added

- **office**: deterministic OOXML provenance metadata in .docx/.xlsx … (#656)
- **channel-api**: AI-Act Art. 50 provenance marker in public chat-API and MCP envelope (#647) (#660)

---

## [0.64.0] - 2026-08-11

### Added

- **diagrams**: stamp AI-Act provenance iTXt chunk into rendered diagram PNGs (#646) (#657)

---

## [0.63.0] - 2026-08-10

### Added

- **privacy-guard**: locale-aware C0 prompt-PII patterns for es/fr/nl (#482) (#614)

---

## [0.62.1] - 2026-08-09

### Fixed

- **deps**: bump nanoid to 3.3.18 (GHSA-2v37-7h3g-55p8) (#627)

---

## [0.62.0] - 2026-08-09

### Added

- **web-ui**: migrate drifted buttons to canonical Button + add raw-<button> lint gate (#290) (#616)

---

## [0.61.0] - 2026-08-07

### Added

- OM-09 in-product help — localized error help catalogue (#621)

### Changed

- **mcp**: give pooled connections an explicit lifetime (#563) (#622)

---

## [0.60.0] - 2026-08-07

### Added

- **privacy**: account MCP structured output in the turn receipt (#569) (#624)

---

## [0.59.2] - 2026-08-07

### Fixed

- **web-ui**: override js-yaml to ^4.3.1 (GHSA-5p4m-2wfm-xmqj) (#623)

---

## [0.59.1] - 2026-08-06

### Fixed

- **web-ui**: route chat stream writes by session id (#617) (#620)

---

## [0.59.0] - 2026-08-05

### Added

- **chat**: surface background streams as per-tab status dots (#409)

### Changed

- **read-me**: docs: hoist Prerequisites and Quickstart above the 2-minute pitch (#597)

---

## [0.58.3] - 2026-08-04

### Fixed

- **plugins**: bound the setup-field match, not the worker's birth (#607) (#609)

---

## [0.58.2] - 2026-08-03

### Fixed

- accept {n,} patterns and localize setup-field hints (#606)

---

## [0.58.1] - 2026-08-03

### Fixed

- honest status reporting, routines crash, and setup-field safety (#599)

---

## [0.58.0] - 2026-07-31

### Added

- **desktop**: build and ship a macOS Intel (x64) installer (#574)

---

## [0.57.1] - 2026-07-31

### Fixed

- **desktop**: macOS installer ships an unopenable, unsigned app bundle (#558)

---

## [0.57.0] - 2026-07-31

### Added

- **plugins**: allow .sql in packages + make the 8 migrators concurrency-safe (#552)
- **channel-api**: public API channel with server-to-server API keys + scopes (#438, #439) (#549)
- **embeddings**: pluggable embedding provider with a live switch and a model/dimension safety gate (#440) (#537)
- **platform**: plugin-contributed navigation (phase 1 of Dev Platform extraction) (#536)
- **direct-line**: sticky multi-turn mode for Direct Line (#445) (#535)
- **conductor**: add inbound/outbound webhooks (#437) (#534)
- **issues**: attach sanitized diagnostics excerpt to issues (#433) (#486)
- **knowledge-graph**: structured dataset ingestion via CSV import (#533)
- **builder**: decompose health score into seven context-quality criteria (#499) (#522)
- **dev-platform**: epic #470 implementation — W0–W5 (job spine, isolation, Fly/webhooks/budget, hardening) (#485)
- **scripts**: spec-driven wave workflows + W0 unit manifest (epic #470) (#476)
- issue-adapt workflow pair — research-first adaptation of external toolset features (#480)
- **conductor**: workflow-template library — bundled catalog, slot mapping, guided instantiation (#429) (#479)
- **scripts**: add checklist reconciliation to the issue-triage workflow (#467)
- **mcp**: MCP as a first-class capability across Orchestrator/Sub-Agent/Skill/Plugin + Control Center (epic #459) (#464)

### Changed

- **470**: Dev Platform → installable plugin in its own repo — plan + implementation (#539)

### Fixed

- **ci**: auto-release never detects feat/fix once the log exceeds the pipe buffer (#556)
- **channel-api**: drop dev-platform cross-references from API-key comments (#553)
- **plugins**: reject path traversal in manifest identity before the install rm (#548)
- **dev-platform**: wire the runner image into the middleware's job policy + delete jobs (#529)
- MCP OAuth callback 401 + per-user token key mismatch (#531)
- **dev-platform**: wire GitHub-App onboarding + device-flow into the composition root (#497)
- **dev-platform**: make the local docker-compose deploy actually run a job (#496)
- **orchestrator**: gate unauthenticated plugin tools from the orchestrator's tool surface (#474) (#528)
- honest done-vs-error reporting on committed tools + routine retry reconciliation (#506) (#527)
- **orchestrator**: embed image attachments as vision input (#525)
- **builder**: synthesize manifest capabilities per tool (#507) (#523)
- **ci**: grant id-token: write to release.yml's edge-images job (#514)
- **scripts**: issue-loop follow-ups from the first live run (#475)
- **routines**: hot-enable on LLM key save — resolve chat agent live per run (#483)
- **web-ui**: humanize provider errors across chat surfaces (#403) (#472)
- **mcp**: store registry bearer tokens in the vault, not the DB row (#463) (#466)

---

## [0.56.0] - 2026-07-06

### Added

- **skills**: add skill verdict system (issue #436, OpenClaw/SkillSpector eval) (#452)

---

## [0.55.3] - 2026-07-06

### Fixed

- **release**: drop the PR-based docs/CHANGELOG.md auto-sync entirely (#451)
- **web-ui**: make session-warning "Relogin now" actually re-login (#412) (#449)

---

## [0.55.2] - 2026-07-06

### Fixed

- **web-ui**: replace hardcoded German UI strings with next-intl translations (#447)
- close #332 gaps — agentId, Direct Line privacy masking, standing L3 obligation, web-ui render (#446)

---

## [0.55.1] - 2026-07-06

### Fixed

- **release**: isolate the changelog PR job from image/desktop publishing (#444)

---

## [0.55.0] - 2026-07-06

### ⚠ BREAKING CHANGES

- **release**: automate a categorized changelog for every release (#443)

### Added

- **release**: automate a categorized changelog for every release (#443)

---

## [0.54.0] - 2026-07-06

### Added

- **web-ui/chat**: collapsible debug-chat intro banner (#428)

---

## [0.53.0] - 2026-07-06

### Added

- **web-ui**: restore Days One face for the idaria wordmark (#427)

---

## [0.52.3] - 2026-07-06

### Fixed

- **channels**: rebind inbound route handler on hot-reinstall (#395) (#407)

---

## [0.52.2] - 2026-07-06

### Changed

- move Orchestrators/Conductor into Admin cluster, enlarge chevron (#424)

### Fixed

- **web-ui**: stop chat auto-scroll from yanking user back to bottom (#404) (#425)

---

## [0.52.1] - 2026-07-06

### Fixed

- **web-ui**: allow changing or removing an LLM provider's API key (#402) (#423)

---

## [0.52.0] - 2026-07-03

### Added

- **builder**: wire type:oauth UI + gate provider/scopes
- **builder**: add oauth_providers descriptor + type:oauth wiring for AgentSpec (#371)

---

## [0.51.0] - 2026-07-03

### Added

- **skills**: skill lifecycle — import, edit, safety guard, multi-source adapters, bundles, and direct-answer persona skills (#411)

---

## [0.50.1] - 2026-07-03

### Fixed

- **store**: portal install drawer above global header

---

## [0.50.0] - 2026-07-02

### Added

- **orchestrator**: per-Agent LLM model selection

### Fixed

- **orchestrator**: address per-Agent model selection review

---

## [0.49.0] - 2026-07-02

### Added

- **ui-prefs**: persist Lume palette/appearance server-side per user (#287)

### Fixed

- **ui-prefs**: avoid 401 bounce; clear prefs cookie on logout

---

## [0.48.0] - 2026-07-01

### Added

- **store**: dynamic post-install setup options for plugin fields (#393)

---

## [0.47.0] - 2026-07-01

### Added

- **conductor**: guided designer UX — dropdowns + builders replace raw ISO/cron/JSON inputs (#398)

---

## [0.46.1] - 2026-06-30

### Fixed

- **ui**: update table rendering behavior (#366)

---

## [0.46.0] - 2026-06-30

### Added

- **conductor**: approval-card reminder contract + holder-authorized await resolution (#394)

---

## [0.45.0] - 2026-06-30

### Added

- **conductor**: principalRef identity-bridge for channel-binding delivery (P2a) (#389)

---

## [0.44.0] - 2026-06-30

### Added

- idaria Conductor — deterministic workflow engine (Spec 005, US1–US9 + waves 1–6 + channel event-emit) (#388)

---

## [0.43.1] - 2026-06-29

### Fixed

- implement pr feedback
- **ui**: update dropdown font + bg color

---

## [0.43.0] - 2026-06-29

### Added

- **platform**: plugin egress primitives — ctx.net (raw TCP) + $config.* in network.outbound (#370)

---

## [0.42.0] - 2026-06-29

### Added

- implement pr feedback

### Fixed

- **auth**: redirect /login to dashboard if already logged in

---

## [0.41.0] - 2026-06-24

### Added

- **#309**: run agents on LLM subscriptions via the official CLIs (#367)

---

## [0.40.0] - 2026-06-24

### Added

- in-app "Create Issue" button (operator GitHub device flow) (#363)

---

## [0.39.0] - 2026-06-23

### Added

- **builder**: run codegen + preview on any configured LLM provider (#297) (#320)

---

## [0.38.0] - 2026-06-22

### Added

- **platform**: declarative kernel OAuth broker (descriptor engine) — spec 005 core (#325)

---

## [0.37.3] - 2026-06-22

### Fixed

- **web-ui**: lowercase the idaria brand name in user-facing text (#359)

---

## [0.37.2] - 2026-06-22

### Fixed

- **desktop**: rename wizard bridge const to avoid global name collision (#358)

---

## [0.37.1] - 2026-06-22

### Fixed

- **desktop**: bundle preload so the onboarding wizard works (+ install verbosity) (#357)

---

## [0.37.0] - 2026-06-22

### Added

- **desktop**: native one-click installer with bundled PostgreSQL 17 + pgvector (macOS/Linux/Windows) (#355)

---

## [0.36.0] - 2026-06-19

### Added

- **desktop**: native one-click installer (Electron + embedded PGlite) + signing CI (#341)

---

## [0.35.1] - 2026-06-19

### Fixed

- **ci**: publish versioned + latest images on auto-release (#340)

---

## [0.35.0] - 2026-06-19

### Added

- minimal-core onboarding stack (prebuilt images + opt-in overlays) (#339)

---

## [0.34.0] - 2026-06-18

### Added

- **orchestrator**: agent transparency + Direct Line + forced delegation (#332) (#335)

---

## [0.33.2] - 2026-06-18

### Fixed

- **builder**: persist preview test-credentials on apply + host-backed preview ctx.llm (#334)

---

## [0.33.1] - 2026-06-18

### Fixed

- **builder**: provide ctx.jobs + ctx.status stubs in preview harness (#328)

---

## [0.33.0] - 2026-06-17

### Added

- **privacy-guard**: render V4 results as a structured, guard-flagged canvas table (#324)

---

## [0.32.0] - 2026-06-17

### Added

- **llm**: contract-only SDK-free core + wire-format adapter packages (#298) (#323)

---

## [0.31.0] - 2026-06-16

### Added

- **kg**: automatic self-curation — durable coverage grows + duplicates auto-merge (#322)

---

## [0.30.0] - 2026-06-16

### Added

- **platform**: runtime credentials + flow toolkit + plugin status (spec 004) (#318)

---

## [0.29.0] - 2026-06-16

### Added

- Lumens (Live Interactivity) 1.1 — canvas-core + Tier-2 producer (server) (#315)

---

## [0.28.0] - 2026-06-16

### Added

- **orchestrator**: durable long-term knowledge tier + auto-promotion (#317)

---

## [0.27.1] - 2026-06-16

### Fixed

- **web-ui**: widen markdown table cell spacing to Lume density (#316)

---

## [0.27.0] - 2026-06-15

### Added

- **orchestrator-extras**: relevance-gate + LLM-agnostic judge for cross-session recall (#310)

---

## [0.26.0] - 2026-06-15

### Added

- **llm-provider**: support keyless local providers (e.g. Ollama) (#308)

---

## [0.25.2] - 2026-06-15

### Fixed

- **ui-orchestrator**: canvas composition uses model classes + mirror provider keys (fixes stuck "Working on it…") (#307)

---

## [0.25.1] - 2026-06-15

### Fixed

- **llm**: register provider plugins on hot-install, not just at boot (#306)

---

## [0.25.0] - 2026-06-15

### Added

- **install**: multiline setup fields for string/secret values (#305)

---

## [0.24.1] - 2026-06-15

### Fixed

- **llm**: preserve server tools through the provider seam (live 400 hotfix) (#304)

---

## [0.24.0] - 2026-06-15

### Added

- **pairing**: friction-free idaria UI ↔ host pairing — server side (#293) (#303)

---

## [0.23.0] - 2026-06-15

### Added

- **admin**: data-driven provider compliance flags (requiresAvvDisclosure/euHosted) (#302)

---

## [0.22.0] - 2026-06-15

### Added

- **llm**: everything-is-a-plugin — pluggable provider seam + empty core (Anthropic/OpenAI/Mistral/MiniMax plugins) (#300)

---

## [0.21.0] - 2026-06-14

### Added

- **llm**: Mistral as a first-class admin-selectable provider (#299)

---

## [0.20.0] - 2026-06-14

### Added

- **llm**: pluggable LLM provider — OpenAI (GPT-5.x) as admin-selectable provider (#292)

---

## [0.19.0] - 2026-06-14

### Added

- **canvas**: publish privacy-shield datasets — canvas_publish_rows accepts datasetId

### Fixed

- **canvas**: carry the sentinel sink through the STREAMING turn scope too
- **canvas**: carry the sentinel sink into the turn scope — the tap never fired
- **canvas**: tap raw sentinels before privacy interning — guarded servers never rendered

---

## [0.18.0] - 2026-06-12

### Added

- **idaria-ui**: Tier-2 canvas pipeline — skeleton fix, producer tools (rows/charts/choice), typed UI actions, per-user canvas registry (#277)

---

## [0.17.1] - 2026-06-12

### Fixed

- **builder**: resolve Anthropic client per turn so vault-seeded keys reach the Builder (#281)

---

## [0.17.0] - 2026-06-10

### Added

- **builder**: one-click agent export from dashboard cards (#270) (#279)

---

## [0.16.2] - 2026-06-10

### Changed

- **plan-runner**: reuse stored processes + batch plan-step reads, cache overlay (#276)

### Fixed

- **memory**: stop logging expected memory-tool errors as crashes (#278)

---

## [0.16.1] - 2026-06-10

### Fixed

- **builder-preview**: wire ctx.http into the preview runtime (#275)

---

## [0.16.0] - 2026-06-09

### Added

- **ui-orchestrator**: skeleton composition + requirement handoff (#273)

---

## [0.15.0] - 2026-06-09

### Added

- **ui-channel**: thread localOperations + turn action into metadata (#272)

---

## [0.14.0] - 2026-06-08

### Added

- **admin**: de-duplicate per-plugin settings out of the .env admin page (#265)

---

## [0.13.2] - 2026-06-08

### Fixed

- **agent-builder**: propagate runtime agent installs to fallback even when boot was chat-disabled (#266)

---

## [0.13.1] - 2026-06-08

### Fixed

- **orchestrator**: forward modelRouting to per-Agent orchestrators (#263)

---

## [0.13.0] - 2026-06-08

### Added

- **chat**: show the Haiku-triage decision inline in the turn card (#261)

---

## [0.12.1] - 2026-06-08

### Fixed

- **web-ui**: dismiss stream toasts visually + explicit abort with confirm (#260)

---

## [0.12.0] - 2026-06-08

### Added

- **admin**: .env-based settings overview with live auto-apply + model-routing env wiring (#259)

---

## [0.11.1] - 2026-06-07

### Fixed

- **web-ui**: usage dashboard 404 + show per-turn model & tokens in chat (#258)

---

## [0.11.0] - 2026-06-07

### Added

- **plugins**: auto-author self-extension + standalone-plugin SDK (#255)

---

## [0.10.0] - 2026-06-07

### Added

- LLM cost telemetry, dashboard & per-turn Sonnet/Opus routing (#253)

---

## [0.9.0] - 2026-06-07

### Added

- **routines**: cold-start delivery-target model for proactive 1:1 outreach (#252)

---

## [0.8.2] - 2026-06-07

### Fixed

- **middleware**: propagate runtime plugin (de)activation to per-Agent orchestrators (#257)

---

## [0.8.1] - 2026-06-07

### Fixed

- **dynamic-runtime**: late-resolve vault-armed Anthropic client for sub-agents (#256)

---

## [0.8.0] - 2026-06-07

### Added

- **plugins**: operator-gated, non-escalating plugin self-extension (#254)

---

## [0.7.0] - 2026-06-07

### Added

- **plan-runner**: GC semantically-duplicate plans on materialise (#241)

---

## [0.6.1] - 2026-06-06

### Fixed

- **orchestrator**: raise tool-loop cap 25→100 with round-loop guard + best-effort finalize (#240)

---

## [0.6.0] - 2026-06-06

### Added

- **orchestrator**: live mid-turn steering of a running chat turn (#239)

---

## [0.5.2] - 2026-06-06

### Fixed

- **orchestrator**: raise tool-loop cap 12→25 with floor on stale configs (#237)

---

## [0.5.1] - 2026-06-06

### Fixed

- **config**: treat empty optional diagram/S3 env vars as unset, not a boot-crash (#238)

---

## [0.5.0] - 2026-06-06

### Added

- **ui-orchestrator**: Tier-2 surface synthesis in canvasChatAgent (PR-9b-1) (#235)

---

## [0.4.0] - 2026-06-06

### Added

- **builder**: codegen/build/runtime observability tools for the Builder agent (#227) (#236)

---

## [0.3.8] - 2026-06-05

### Fixed

- **middleware**: arm host-LLM plugins on vault key-entry so plan-runner works on fresh installs (#234)

---

## [0.3.7] - 2026-06-05

### Fixed

- **builder**: author plugins from spec.author, not hardcoded "byte5 GmbH" (#225) (#233)

---

## [0.3.6] - 2026-06-05

### Fixed

- **builder**: prevent message loss when toggling simple/extended view (#224) (#231)

---

## [0.3.5] - 2026-06-05

### Fixed

- **web-ui**: install drawer overlays render above global header (#232)

---

## [0.3.4] - 2026-06-05

### Fixed

- **web-ui**: survive stale/foreign chat-session shapes instead of a blank crash (#230)

---

## [0.3.3] - 2026-06-05

### Fixed

- **builder**: raise report_platform_issue summary cap 280→500 (#229)

---

## [0.3.2] - 2026-06-05

### Fixed

- **orchestrator**: boot gracefully without ANTHROPIC_API_KEY (Setup-Wizard key entry) (#228)

---

## [0.3.1] - 2026-06-05

### Fixed

- **knowledge-graph**: survive first-boot Postgres race instead of crash-looping (#226)

---

## [0.3.0] - 2026-06-05

### Added

- **builder**: native core-bug reporting — GitHub App direct-create + UI (#223)

---

## [0.2.1] - 2026-06-05

### Changed

- **builder**: user-facing 'Veröffentlichen' → 'Bereitstellen' (i18n de, redo of #208) (#217)

### Fixed

- **ci**: set git identity before annotated release tag (#218)
- **builder**: ctx.memory in preview runtime, accessor permission lint, and setup_fields rename (#207)

---

## [0.2.0] — 2026-06-05

Second public release of idaria — *An Agentic OS*. 155 commits since v0.1.0.
Headline work: a multi-orchestrator runtime, the idaria UI canvas channel with a
WebSocket transport, a plugin store with remote registries, a major builder
upgrade (persona / quality / audit), the answer verifier, operator-owned Privacy
Mode, and headless Office generation. Pre-1.0: schemas and internal surfaces may
still change between minor versions.

### Added

- **Multi-orchestrator runtime** (US1–US9): run multiple orchestrators with
  strict per-orchestrator memory + Knowledge-Graph isolation, per-channel
  `dispatch_service` routing, and per-binding agent routing with `channelType`
  autodiscovery.
- **idaria UI canvas channel**: an additive canvas interface surface on the
  channel SDK, a WebSocket transport for channel plugins (handshake + turn +
  surface fan-out), canvas sentinel parsers with a canvas-output gate, and
  skeleton `ui-channel` / `ui-orchestrator` plugins.
- **Plugin store (MVP)**: admin-managed remote registries, remote install with
  `depends_on` chaining, and update detection with store-card update prompts.
- **Builder upgrades**: service-type auto-discovery for integration-backed
  agents, preview that reads through to the live `ServiceRegistry`, persona
  templates + gallery (6 archetypes), a quality-score engine + panel, a
  live compiled system-prompt preview, culture presets (6 industry overlays),
  an audit-log backend + timeline UI, a `read_slot` tool, and plan-as-data
  foundations.
- **Answer verifier**: tool-output postcondition validation with retry,
  citation enforcement for Knowledge-Graph-grounded answers, and
  confidence-gated re-sampling on borderline verdicts.
- **Privacy**: operator-owned per-plugin Privacy Mode and stable-id
  tokenization for the privacy-guard proxy.
- **Headless Office**: deterministic `.xlsx` / `.docx` generation with
  multi-channel delivery.
- **Cross-session memory**: a Knowledge-Graph recall probe for plans, processes
  and team insights, with relevance-filtered cross-session plan recall.
- **Knowledge-Graph ACL + curated-memory** system.
- **Setup wizard collects the LLM key** (OB-61): the Anthropic API key is now
  gathered through the first-user setup wizard and stored encrypted in the
  per-plugin vault — `ANTHROPIC_API_KEY` in the environment is no longer
  required.
- **plugin-api**: structured-output + `writeCapabilities` contract, and
  `EntityRef.op` widened to `'read' | 'write'`.
- Localized third-party setup guides (`setup.guide`).
- Architecture Decision Records under `docs/adr`.
- Native issue-reporting + workaround-tracking for the agent builder.
  When the builder hits a platform-side failure (forbidden-import
  gate on valid code, codegen-internal error, core-stack-frame
  crash, admin-route schema violation), it now offers the operator
  a smart card with three options: report + workaround, report +
  pause, or skip. Reports go through a browser-submit flow against
  `byte5ai/idaria` so the operator owns the GitHub attribution; the
  middleware never sees a PAT in v1. A 64 KB sanitizer strips
  AWS keys / GitHub PATs / Slack tokens / IBANs / emails / internal
  URLs before the operator confirms. Per-operator rate limit of 3
  platform reports per 24 h, deduplication via a stable
  fingerprint hash + GitHub search, ETag-aware status cache with
  rate-limit backoff, pause-on-issue with operator-triggered
  resume. Workaround lifecycle state survives re-installs in the
  new `agent_workaround_state` table; identity (issue ref +
  fingerprint + summary) lives on the spec so the manifest carries
  it through to installed agents.
- RFC `docs/cross-channel-memory.md` proposing two new core capabilities,
  `platformIdentity@1` and `crossChannelConversationMemory@1`, plus four
  provider plugins (Neon + in-memory siblings per capability). Driven by
  the idaria-ui Tier-2 orchestrator's hard dependency on
  `crossChannelConversationMemory@1` and the "Telegram → desktop"
  continuity scenario. Additive against `harness-channel-sdk`: the
  existing `ConversationHistoryStore` contract stays unchanged; a new
  `DurableConversationHistoryStore` adapter bridges to the capability
  and falls back to in-memory behavior when the capability is not
  installed. The RFC also specifies a small additive extension to
  `TurnContextValue` in `harness-orchestrator` (`tenantId?`,
  `originatorUserRef?`, `originatorUserId?`, `canvasSessionId?`),
  which lands with PR 4 and absorbs the Phase-12 `tenantId` work from
  `docs/middleware-agent-handoff.md`. The RFC went through three
  Codex-style review rounds before landing: service-registry-key form,
  `TurnContextValue` field availability, the dual `ConversationTurn`
  shape in the SDK, misuse of `ctx.notifications` as an ops/audit
  surface, identity-merge race-safety, outbox idempotency via
  `client_message_id`, structured `CcmAppendError` failure taxonomy,
  audit-event PII minimization plus retention, and the absence of a
  `permissions.routes` manifest key were all fixed against the real
  code in `middleware/packages/` before merge. PR sequence and
  consumer mechanics are spelled out in §15 of the RFC;
  `docs/middleware-agent-handoff.md` §13 gains a Phase 13 roadmap
  entry pointing at the RFC.
- byte5ai engineering-standards applied to the repo
  (`status: applied` in `.github/engineering-standards.yml`):
  - `.hooks/pre-push` blocks direct pushes to `main`/`master` locally.
  - `script/setup` activates the hook and runs the npm bootstrap in one step.
  - AGENTS.md gained a "Git Workflow & Engineering Standards" section.
  - CONTRIBUTING.md documents the pre-push guard and forbids
    `Co-Authored-By:` trailers for AI agents.
  - Server-side branch protection on `main`: pull request required,
    force-push and deletion blocked, all five CI workflow contexts wired
    up as required status checks.
- GitHub Actions re-enabled after the 2026-05-11 outage; first
  post-reactivation runs landed green on the same day.

### Changed

- Public-facing text now brands the product as **idaria** (formerly "Harness").
- Default orchestrator model set to `claude-opus-4-7` (a stale id previously
  caused 404s).
- web-ui: `middleware.ts` renamed to `proxy.ts` for Next.js 16 compatibility.
- `docs/CHANGELOG.md` reformatted to follow the Keep-a-Changelog convention.
  Detailed operational history prior to v0.1.0 is preserved in the git log.
- Replaced the internal `docs/security-migration-plan.md` post-mortem with
  `docs/security-architecture.md`, which describes the generic patterns
  (proxy-over-direct calls, secrets in a vault, scope-locked sub-agent tools)
  without incident-specific identifiers.
- Sanitised `middleware/packages/harness-diagrams` package metadata to remove
  internal hostnames and branding.

### Fixed

- Orchestrator resilience: retry on mid-stream Anthropic `overloaded_error`,
  explicit `maxRetries=5` with turn-failure logging, quarantine of uninstalled
  plugins instead of aborting registry boot, and per-Agent domain tools scoped
  to enabled plugins only.
- Privacy: hardened outbound payloads against lone UTF-16 surrogates; the
  privacy-guard now renders real names instead of apologising, and expands
  "summary + detail" tool results into per-record rows.
- Builder: AST-writes `network.outbound` so integration-backed agents build,
  unblocked non-search plugin specs, scoped plugin ids work end-to-end, and
  new agents emit the `@idaria/agent-*` namespace.
- web-ui: visible session-expiry handling (warning + auto-logout), the plugin
  install drawer is scrollable for long config forms, and the React-Compiler
  warnings were cleared.
- CI pipeline brought back to green after the Actions outage:
  - `actions/setup-node` bumped from `20` to `22` to match
    `middleware/package.json` `engines.node ">=22 <23"`.
  - `schema (migrations on pgvector)` job moved from a stale hardcoded
    list to a glob over five migration domains; coverage went from 9 to
    20 migrations and is now self-updating.
  - `sharp` linux-x64 native binary installed explicitly so the diagram
    test suite can load on CI runners.
  - `middleware/src/index.ts` `prefer-const` false-positive on an
    intentional forward reference suppressed with a documented disable.
- Middleware test suite cleared of stale workshop-vs-public drift: back
  to 2168 passing / 0 failing (7 tests carry `it.skip()` with TODO
  comments documenting root cause — tracked separately for follow-up
  if/when operationally relevant).

---

## [0.1.0] — 2026-05-11

Initial public release of idaria — *An Agentic OS*.

### Added

- Middleware kernel with plugin runtime, capability registry, and
  scope-locked sub-agent tools.
- Web UI (`web-ui/`) for operator onboarding, plugin install via ZIP upload,
  and chat sessions.
- Reference plugins: `harness-diagrams`, `harness-memory`, and the
  `agent-reference-maximum` / `agent-seo-analyst` boilerplates.
- Docker Compose deployment recipe.
- AGENTS.md + four-file documentation set
  (`docs/README.md`, `docs/middleware-agent-handoff.md`,
  `docs/CHANGELOG.md`, `docs/security-architecture.md`).

### Notes

- Licence: MIT.
- The full pre-release development history is preserved in the maintainer's
  internal repository and is not part of the public git history.

[Unreleased]: https://github.com/byte5ai/idaria/compare/v0.258.0...HEAD
[0.258.0]: https://github.com/byte5ai/idaria/compare/v0.257.1...v0.258.0
[0.257.1]: https://github.com/byte5ai/idaria/compare/v0.257.0...v0.257.1
[0.257.0]: https://github.com/byte5ai/idaria/compare/v0.256.0...v0.257.0
[0.256.0]: https://github.com/byte5ai/idaria/compare/v0.255.0...v0.256.0
[0.255.0]: https://github.com/byte5ai/idaria/compare/v0.254.3...v0.255.0
[0.254.3]: https://github.com/byte5ai/idaria/compare/v0.254.2...v0.254.3
[0.254.2]: https://github.com/byte5ai/idaria/compare/v0.254.1...v0.254.2
[0.254.1]: https://github.com/byte5ai/idaria/compare/v0.254.0...v0.254.1
[0.254.0]: https://github.com/byte5ai/idaria/compare/v0.253.0...v0.254.0
[0.253.0]: https://github.com/byte5ai/idaria/compare/v0.252.0...v0.253.0
[0.252.0]: https://github.com/byte5ai/idaria/compare/v0.251.0...v0.252.0
[0.251.0]: https://github.com/byte5ai/idaria/compare/v0.250.0...v0.251.0
[0.250.0]: https://github.com/byte5ai/idaria/compare/v0.249.2...v0.250.0
[0.249.2]: https://github.com/byte5ai/idaria/compare/v0.249.1...v0.249.2
[0.249.1]: https://github.com/byte5ai/idaria/compare/v0.249.0...v0.249.1
[0.249.0]: https://github.com/byte5ai/idaria/compare/v0.248.0...v0.249.0
[0.248.0]: https://github.com/byte5ai/idaria/compare/v0.247.0...v0.248.0
[0.247.0]: https://github.com/byte5ai/idaria/compare/v0.246.0...v0.247.0
[0.246.0]: https://github.com/byte5ai/idaria/compare/v0.245.1...v0.246.0
[0.245.1]: https://github.com/byte5ai/idaria/compare/v0.245.0...v0.245.1
[0.245.0]: https://github.com/byte5ai/idaria/compare/v0.244.0...v0.245.0
[0.244.0]: https://github.com/byte5ai/idaria/compare/v0.243.0...v0.244.0
[0.243.0]: https://github.com/byte5ai/idaria/compare/v0.242.0...v0.243.0
[0.242.0]: https://github.com/byte5ai/idaria/compare/v0.241.2...v0.242.0
[0.241.2]: https://github.com/byte5ai/idaria/compare/v0.241.1...v0.241.2
[0.241.1]: https://github.com/byte5ai/idaria/compare/v0.241.0...v0.241.1
[0.241.0]: https://github.com/byte5ai/idaria/compare/v0.240.0...v0.241.0
[0.240.0]: https://github.com/byte5ai/idaria/compare/v0.239.0...v0.240.0
[0.239.0]: https://github.com/byte5ai/idaria/compare/v0.238.1...v0.239.0
[0.238.1]: https://github.com/byte5ai/idaria/compare/v0.238.0...v0.238.1
[0.238.0]: https://github.com/byte5ai/idaria/compare/v0.237.0...v0.238.0
[0.237.0]: https://github.com/byte5ai/idaria/compare/v0.236.0...v0.237.0
[0.236.0]: https://github.com/byte5ai/idaria/compare/v0.235.3...v0.236.0
[0.235.3]: https://github.com/byte5ai/idaria/compare/v0.235.2...v0.235.3
[0.235.2]: https://github.com/byte5ai/idaria/compare/v0.235.1...v0.235.2
[0.235.1]: https://github.com/byte5ai/idaria/compare/v0.235.0...v0.235.1
[0.235.0]: https://github.com/byte5ai/idaria/compare/v0.234.0...v0.235.0
[0.234.0]: https://github.com/byte5ai/idaria/compare/v0.233.0...v0.234.0
[0.233.0]: https://github.com/byte5ai/idaria/compare/v0.232.0...v0.233.0
[0.232.0]: https://github.com/byte5ai/idaria/compare/v0.231.0...v0.232.0
[0.231.0]: https://github.com/byte5ai/idaria/compare/v0.230.5...v0.231.0
[0.230.5]: https://github.com/byte5ai/idaria/compare/v0.230.4...v0.230.5
[0.230.4]: https://github.com/byte5ai/idaria/compare/v0.230.3...v0.230.4
[0.230.3]: https://github.com/byte5ai/idaria/compare/v0.230.2...v0.230.3
[0.230.2]: https://github.com/byte5ai/idaria/compare/v0.230.1...v0.230.2
[0.230.1]: https://github.com/byte5ai/idaria/compare/v0.230.0...v0.230.1
[0.230.0]: https://github.com/byte5ai/idaria/compare/v0.229.5...v0.230.0
[0.229.5]: https://github.com/byte5ai/idaria/compare/v0.229.4...v0.229.5
[0.229.4]: https://github.com/byte5ai/idaria/compare/v0.229.3...v0.229.4
[0.229.3]: https://github.com/byte5ai/idaria/compare/v0.229.2...v0.229.3
[0.229.2]: https://github.com/byte5ai/idaria/compare/v0.229.1...v0.229.2
[0.229.1]: https://github.com/byte5ai/idaria/compare/v0.229.0...v0.229.1
[0.229.0]: https://github.com/byte5ai/idaria/compare/v0.228.7...v0.229.0
[0.228.7]: https://github.com/byte5ai/idaria/compare/v0.228.6...v0.228.7
[0.228.6]: https://github.com/byte5ai/idaria/compare/v0.228.5...v0.228.6
[0.228.5]: https://github.com/byte5ai/idaria/compare/v0.228.4...v0.228.5
[0.228.4]: https://github.com/byte5ai/idaria/compare/v0.228.3...v0.228.4
[0.228.3]: https://github.com/byte5ai/idaria/compare/v0.228.2...v0.228.3
[0.228.2]: https://github.com/byte5ai/idaria/compare/v0.228.1...v0.228.2
[0.228.1]: https://github.com/byte5ai/idaria/compare/v0.228.0...v0.228.1
[0.228.0]: https://github.com/byte5ai/idaria/compare/v0.227.19...v0.228.0
[0.227.19]: https://github.com/byte5ai/idaria/compare/v0.227.18...v0.227.19
[0.227.18]: https://github.com/byte5ai/idaria/compare/v0.227.17...v0.227.18
[0.227.17]: https://github.com/byte5ai/idaria/compare/v0.227.16...v0.227.17
[0.227.16]: https://github.com/byte5ai/idaria/compare/v0.227.15...v0.227.16
[0.227.15]: https://github.com/byte5ai/idaria/compare/v0.227.14...v0.227.15
[0.227.14]: https://github.com/byte5ai/idaria/compare/v0.227.13...v0.227.14
[0.227.13]: https://github.com/byte5ai/idaria/compare/v0.227.12...v0.227.13
[0.227.12]: https://github.com/byte5ai/idaria/compare/v0.227.11...v0.227.12
[0.227.11]: https://github.com/byte5ai/idaria/compare/v0.227.10...v0.227.11
[0.227.10]: https://github.com/byte5ai/idaria/compare/v0.227.9...v0.227.10
[0.227.9]: https://github.com/byte5ai/idaria/compare/v0.227.8...v0.227.9
[0.227.8]: https://github.com/byte5ai/idaria/compare/v0.227.7...v0.227.8
[0.227.7]: https://github.com/byte5ai/idaria/compare/v0.227.6...v0.227.7
[0.227.6]: https://github.com/byte5ai/idaria/compare/v0.227.5...v0.227.6
[0.227.5]: https://github.com/byte5ai/idaria/compare/v0.227.4...v0.227.5
[0.227.4]: https://github.com/byte5ai/idaria/compare/v0.227.3...v0.227.4
[0.227.3]: https://github.com/byte5ai/idaria/compare/v0.227.2...v0.227.3
[0.227.2]: https://github.com/byte5ai/idaria/compare/v0.227.1...v0.227.2
[0.227.1]: https://github.com/byte5ai/idaria/compare/v0.227.0...v0.227.1
[0.227.0]: https://github.com/byte5ai/idaria/compare/v0.226.0...v0.227.0
[0.226.0]: https://github.com/byte5ai/idaria/compare/v0.225.0...v0.226.0
[0.225.0]: https://github.com/byte5ai/idaria/compare/v0.224.1...v0.225.0
[0.224.1]: https://github.com/byte5ai/idaria/compare/v0.224.0...v0.224.1
[0.224.0]: https://github.com/byte5ai/idaria/compare/v0.223.0...v0.224.0
[0.223.0]: https://github.com/byte5ai/idaria/compare/v0.222.0...v0.223.0
[0.222.0]: https://github.com/byte5ai/idaria/compare/v0.221.0...v0.222.0
[0.221.0]: https://github.com/byte5ai/idaria/compare/v0.220.0...v0.221.0
[0.220.0]: https://github.com/byte5ai/idaria/compare/v0.219.0...v0.220.0
[0.219.0]: https://github.com/byte5ai/idaria/compare/v0.218.0...v0.219.0
[0.218.0]: https://github.com/byte5ai/idaria/compare/v0.217.0...v0.218.0
[0.217.0]: https://github.com/byte5ai/idaria/compare/v0.216.0...v0.217.0
[0.216.0]: https://github.com/byte5ai/idaria/compare/v0.215.0...v0.216.0
[0.215.0]: https://github.com/byte5ai/idaria/compare/v0.214.3...v0.215.0
[0.214.3]: https://github.com/byte5ai/idaria/compare/v0.214.2...v0.214.3
[0.214.2]: https://github.com/byte5ai/idaria/compare/v0.214.1...v0.214.2
[0.214.1]: https://github.com/byte5ai/idaria/compare/v0.214.0...v0.214.1
[0.214.0]: https://github.com/byte5ai/idaria/compare/v0.213.0...v0.214.0
[0.213.0]: https://github.com/byte5ai/idaria/compare/v0.212.1...v0.213.0
[0.212.1]: https://github.com/byte5ai/idaria/compare/v0.212.0...v0.212.1
[0.212.0]: https://github.com/byte5ai/idaria/compare/v0.211.0...v0.212.0
[0.211.0]: https://github.com/byte5ai/idaria/compare/v0.210.0...v0.211.0
[0.210.0]: https://github.com/byte5ai/idaria/compare/v0.209.0...v0.210.0
[0.209.0]: https://github.com/byte5ai/idaria/compare/v0.208.0...v0.209.0
[0.208.0]: https://github.com/byte5ai/idaria/compare/v0.207.0...v0.208.0
[0.207.0]: https://github.com/byte5ai/idaria/compare/v0.206.0...v0.207.0
[0.206.0]: https://github.com/byte5ai/idaria/compare/v0.205.0...v0.206.0
[0.205.0]: https://github.com/byte5ai/idaria/compare/v0.204.0...v0.205.0
[0.204.0]: https://github.com/byte5ai/idaria/compare/v0.203.4...v0.204.0
[0.203.4]: https://github.com/byte5ai/idaria/compare/v0.203.3...v0.203.4
[0.203.3]: https://github.com/byte5ai/idaria/compare/v0.203.2...v0.203.3
[0.203.2]: https://github.com/byte5ai/idaria/compare/v0.203.1...v0.203.2
[0.203.1]: https://github.com/byte5ai/idaria/compare/v0.203.0...v0.203.1
[0.203.0]: https://github.com/byte5ai/idaria/compare/v0.202.6...v0.203.0
[0.202.6]: https://github.com/byte5ai/idaria/compare/v0.202.5...v0.202.6
[0.202.5]: https://github.com/byte5ai/idaria/compare/v0.202.4...v0.202.5
[0.202.4]: https://github.com/byte5ai/idaria/compare/v0.202.3...v0.202.4
[0.202.3]: https://github.com/byte5ai/idaria/compare/v0.202.2...v0.202.3
[0.202.2]: https://github.com/byte5ai/idaria/compare/v0.202.1...v0.202.2
[0.202.1]: https://github.com/byte5ai/idaria/compare/v0.202.0...v0.202.1
[0.202.0]: https://github.com/byte5ai/idaria/compare/v0.201.5...v0.202.0
[0.201.5]: https://github.com/byte5ai/idaria/compare/v0.201.4...v0.201.5
[0.201.4]: https://github.com/byte5ai/idaria/compare/v0.201.3...v0.201.4
[0.201.3]: https://github.com/byte5ai/idaria/compare/v0.201.2...v0.201.3
[0.201.2]: https://github.com/byte5ai/idaria/compare/v0.201.1...v0.201.2
[0.201.1]: https://github.com/byte5ai/idaria/compare/v0.201.0...v0.201.1
[0.201.0]: https://github.com/byte5ai/idaria/compare/v0.200.4...v0.201.0
[0.200.4]: https://github.com/byte5ai/idaria/compare/v0.200.3...v0.200.4
[0.200.3]: https://github.com/byte5ai/idaria/compare/v0.200.2...v0.200.3
[0.200.2]: https://github.com/byte5ai/idaria/compare/v0.200.1...v0.200.2
[0.200.1]: https://github.com/byte5ai/idaria/compare/v0.200.0...v0.200.1
[0.200.0]: https://github.com/byte5ai/idaria/compare/v0.199.0...v0.200.0
[0.199.0]: https://github.com/byte5ai/idaria/compare/v0.198.1...v0.199.0
[0.198.1]: https://github.com/byte5ai/idaria/compare/v0.198.0...v0.198.1
[0.198.0]: https://github.com/byte5ai/idaria/compare/v0.197.0...v0.198.0
[0.197.0]: https://github.com/byte5ai/idaria/compare/v0.196.0...v0.197.0
[0.196.0]: https://github.com/byte5ai/idaria/compare/v0.195.2...v0.196.0
[0.195.2]: https://github.com/byte5ai/idaria/compare/v0.195.1...v0.195.2
[0.195.1]: https://github.com/byte5ai/idaria/compare/v0.195.0...v0.195.1
[0.195.0]: https://github.com/byte5ai/idaria/compare/v0.194.1...v0.195.0
[0.194.1]: https://github.com/byte5ai/idaria/compare/v0.194.0...v0.194.1
[0.194.0]: https://github.com/byte5ai/idaria/compare/v0.193.1...v0.194.0
[0.193.1]: https://github.com/byte5ai/idaria/compare/v0.193.0...v0.193.1
[0.193.0]: https://github.com/byte5ai/idaria/compare/v0.192.0...v0.193.0
[0.192.0]: https://github.com/byte5ai/idaria/compare/v0.191.0...v0.192.0
[0.191.0]: https://github.com/byte5ai/idaria/compare/v0.190.2...v0.191.0
[0.190.2]: https://github.com/byte5ai/idaria/compare/v0.190.1...v0.190.2
[0.190.1]: https://github.com/byte5ai/idaria/compare/v0.190.0...v0.190.1
[0.190.0]: https://github.com/byte5ai/idaria/compare/v0.189.1...v0.190.0
[0.189.1]: https://github.com/byte5ai/idaria/compare/v0.189.0...v0.189.1
[0.189.0]: https://github.com/byte5ai/idaria/compare/v0.188.1...v0.189.0
[0.188.1]: https://github.com/byte5ai/idaria/compare/v0.188.0...v0.188.1
[0.188.0]: https://github.com/byte5ai/idaria/compare/v0.187.5...v0.188.0
[0.187.5]: https://github.com/byte5ai/idaria/compare/v0.187.4...v0.187.5
[0.187.4]: https://github.com/byte5ai/idaria/compare/v0.187.3...v0.187.4
[0.187.3]: https://github.com/byte5ai/idaria/compare/v0.187.2...v0.187.3
[0.187.2]: https://github.com/byte5ai/idaria/compare/v0.187.1...v0.187.2
[0.187.1]: https://github.com/byte5ai/idaria/compare/v0.187.0...v0.187.1
[0.187.0]: https://github.com/byte5ai/idaria/compare/v0.186.0...v0.187.0
[0.186.0]: https://github.com/byte5ai/idaria/compare/v0.185.1...v0.186.0
[0.185.1]: https://github.com/byte5ai/idaria/compare/v0.185.0...v0.185.1
[0.185.0]: https://github.com/byte5ai/idaria/compare/v0.184.0...v0.185.0
[0.184.0]: https://github.com/byte5ai/idaria/compare/v0.183.2...v0.184.0
[0.183.2]: https://github.com/byte5ai/idaria/compare/v0.183.1...v0.183.2
[0.183.1]: https://github.com/byte5ai/idaria/compare/v0.183.0...v0.183.1
[0.183.0]: https://github.com/byte5ai/idaria/compare/v0.182.0...v0.183.0
[0.182.0]: https://github.com/byte5ai/idaria/compare/v0.181.10...v0.182.0
[0.181.10]: https://github.com/byte5ai/idaria/compare/v0.181.9...v0.181.10
[0.181.9]: https://github.com/byte5ai/idaria/compare/v0.181.8...v0.181.9
[0.181.8]: https://github.com/byte5ai/idaria/compare/v0.181.7...v0.181.8
[0.181.7]: https://github.com/byte5ai/idaria/compare/v0.181.6...v0.181.7
[0.181.6]: https://github.com/byte5ai/idaria/compare/v0.181.5...v0.181.6
[0.181.5]: https://github.com/byte5ai/idaria/compare/v0.181.4...v0.181.5
[0.181.4]: https://github.com/byte5ai/idaria/compare/v0.181.3...v0.181.4
[0.181.3]: https://github.com/byte5ai/idaria/compare/v0.181.2...v0.181.3
[0.181.2]: https://github.com/byte5ai/idaria/compare/v0.181.1...v0.181.2
[0.181.1]: https://github.com/byte5ai/idaria/compare/v0.181.0...v0.181.1
[0.181.0]: https://github.com/byte5ai/idaria/compare/v0.180.2...v0.181.0
[0.180.2]: https://github.com/byte5ai/idaria/compare/v0.180.1...v0.180.2
[0.180.1]: https://github.com/byte5ai/idaria/compare/v0.180.0...v0.180.1
[0.180.0]: https://github.com/byte5ai/idaria/compare/v0.179.1...v0.180.0
[0.179.1]: https://github.com/byte5ai/idaria/compare/v0.179.0...v0.179.1
[0.179.0]: https://github.com/byte5ai/idaria/compare/v0.178.9...v0.179.0
[0.178.9]: https://github.com/byte5ai/idaria/compare/v0.178.8...v0.178.9
[0.178.8]: https://github.com/byte5ai/idaria/compare/v0.178.7...v0.178.8
[0.178.7]: https://github.com/byte5ai/idaria/compare/v0.178.6...v0.178.7
[0.178.6]: https://github.com/byte5ai/idaria/compare/v0.178.5...v0.178.6
[0.178.5]: https://github.com/byte5ai/idaria/compare/v0.178.4...v0.178.5
[0.178.4]: https://github.com/byte5ai/idaria/compare/v0.178.3...v0.178.4
[0.178.3]: https://github.com/byte5ai/idaria/compare/v0.178.2...v0.178.3
[0.178.2]: https://github.com/byte5ai/idaria/compare/v0.178.1...v0.178.2
[0.178.1]: https://github.com/byte5ai/idaria/compare/v0.178.0...v0.178.1
[0.178.0]: https://github.com/byte5ai/idaria/compare/v0.177.3...v0.178.0
[0.177.3]: https://github.com/byte5ai/idaria/compare/v0.177.2...v0.177.3
[0.177.2]: https://github.com/byte5ai/idaria/compare/v0.177.1...v0.177.2
[0.177.1]: https://github.com/byte5ai/idaria/compare/v0.177.0...v0.177.1
[0.177.0]: https://github.com/byte5ai/idaria/compare/v0.176.0...v0.177.0
[0.176.0]: https://github.com/byte5ai/idaria/compare/v0.175.0...v0.176.0
[0.175.0]: https://github.com/byte5ai/idaria/compare/v0.174.1...v0.175.0
[0.174.1]: https://github.com/byte5ai/idaria/compare/v0.174.0...v0.174.1
[0.174.0]: https://github.com/byte5ai/idaria/compare/v0.173.0...v0.174.0
[0.173.0]: https://github.com/byte5ai/idaria/compare/v0.172.0...v0.173.0
[0.172.0]: https://github.com/byte5ai/idaria/compare/v0.171.6...v0.172.0
[0.171.6]: https://github.com/byte5ai/idaria/compare/v0.171.5...v0.171.6
[0.171.5]: https://github.com/byte5ai/idaria/compare/v0.171.4...v0.171.5
[0.171.4]: https://github.com/byte5ai/idaria/compare/v0.171.3...v0.171.4
[0.171.3]: https://github.com/byte5ai/idaria/compare/v0.171.2...v0.171.3
[0.171.2]: https://github.com/byte5ai/idaria/compare/v0.171.1...v0.171.2
[0.171.1]: https://github.com/byte5ai/idaria/compare/v0.171.0...v0.171.1
[0.171.0]: https://github.com/byte5ai/idaria/compare/v0.170.1...v0.171.0
[0.170.1]: https://github.com/byte5ai/idaria/compare/v0.170.0...v0.170.1
[0.170.0]: https://github.com/byte5ai/idaria/compare/v0.169.0...v0.170.0
[0.169.0]: https://github.com/byte5ai/idaria/compare/v0.168.9...v0.169.0
[0.168.9]: https://github.com/byte5ai/idaria/compare/v0.168.8...v0.168.9
[0.168.8]: https://github.com/byte5ai/idaria/compare/v0.168.7...v0.168.8
[0.168.7]: https://github.com/byte5ai/idaria/compare/v0.168.6...v0.168.7
[0.168.6]: https://github.com/byte5ai/idaria/compare/v0.168.5...v0.168.6
[0.168.5]: https://github.com/byte5ai/idaria/compare/v0.168.4...v0.168.5
[0.168.4]: https://github.com/byte5ai/idaria/compare/v0.168.3...v0.168.4
[0.168.3]: https://github.com/byte5ai/idaria/compare/v0.168.2...v0.168.3
[0.168.2]: https://github.com/byte5ai/idaria/compare/v0.168.1...v0.168.2
[0.168.1]: https://github.com/byte5ai/idaria/compare/v0.168.0...v0.168.1
[0.168.0]: https://github.com/byte5ai/idaria/compare/v0.167.17...v0.168.0
[0.167.17]: https://github.com/byte5ai/idaria/compare/v0.167.16...v0.167.17
[0.167.16]: https://github.com/byte5ai/idaria/compare/v0.167.15...v0.167.16
[0.167.15]: https://github.com/byte5ai/idaria/compare/v0.167.14...v0.167.15
[0.167.14]: https://github.com/byte5ai/idaria/compare/v0.167.13...v0.167.14
[0.167.13]: https://github.com/byte5ai/idaria/compare/v0.167.12...v0.167.13
[0.167.12]: https://github.com/byte5ai/idaria/compare/v0.167.11...v0.167.12
[0.167.11]: https://github.com/byte5ai/idaria/compare/v0.167.10...v0.167.11
[0.167.10]: https://github.com/byte5ai/idaria/compare/v0.167.9...v0.167.10
[0.167.9]: https://github.com/byte5ai/idaria/compare/v0.167.8...v0.167.9
[0.167.8]: https://github.com/byte5ai/idaria/compare/v0.167.7...v0.167.8
[0.167.7]: https://github.com/byte5ai/idaria/compare/v0.167.6...v0.167.7
[0.167.6]: https://github.com/byte5ai/idaria/compare/v0.167.5...v0.167.6
[0.167.5]: https://github.com/byte5ai/idaria/compare/v0.167.4...v0.167.5
[0.167.4]: https://github.com/byte5ai/idaria/compare/v0.167.3...v0.167.4
[0.167.3]: https://github.com/byte5ai/idaria/compare/v0.167.2...v0.167.3
[0.167.2]: https://github.com/byte5ai/idaria/compare/v0.167.1...v0.167.2
[0.167.1]: https://github.com/byte5ai/idaria/compare/v0.167.0...v0.167.1
[0.167.0]: https://github.com/byte5ai/idaria/compare/v0.166.6...v0.167.0
[0.166.6]: https://github.com/byte5ai/idaria/compare/v0.166.5...v0.166.6
[0.166.5]: https://github.com/byte5ai/idaria/compare/v0.166.4...v0.166.5
[0.166.4]: https://github.com/byte5ai/idaria/compare/v0.166.3...v0.166.4
[0.166.3]: https://github.com/byte5ai/idaria/compare/v0.166.2...v0.166.3
[0.166.2]: https://github.com/byte5ai/idaria/compare/v0.166.1...v0.166.2
[0.166.1]: https://github.com/byte5ai/idaria/compare/v0.166.0...v0.166.1
[0.166.0]: https://github.com/byte5ai/idaria/compare/v0.165.1...v0.166.0
[0.165.1]: https://github.com/byte5ai/idaria/compare/v0.165.0...v0.165.1
[0.165.0]: https://github.com/byte5ai/idaria/compare/v0.164.1...v0.165.0
[0.164.1]: https://github.com/byte5ai/idaria/compare/v0.164.0...v0.164.1
[0.164.0]: https://github.com/byte5ai/idaria/compare/v0.163.5...v0.164.0
[0.163.5]: https://github.com/byte5ai/idaria/compare/v0.163.4...v0.163.5
[0.163.4]: https://github.com/byte5ai/idaria/compare/v0.163.3...v0.163.4
[0.163.3]: https://github.com/byte5ai/idaria/compare/v0.163.2...v0.163.3
[0.163.2]: https://github.com/byte5ai/idaria/compare/v0.163.1...v0.163.2
[0.163.1]: https://github.com/byte5ai/idaria/compare/v0.163.0...v0.163.1
[0.163.0]: https://github.com/byte5ai/idaria/compare/v0.162.0...v0.163.0
[0.162.0]: https://github.com/byte5ai/idaria/compare/v0.161.2...v0.162.0
[0.161.2]: https://github.com/byte5ai/idaria/compare/v0.161.1...v0.161.2
[0.161.1]: https://github.com/byte5ai/idaria/compare/v0.161.0...v0.161.1
[0.161.0]: https://github.com/byte5ai/idaria/compare/v0.160.2...v0.161.0
[0.160.2]: https://github.com/byte5ai/idaria/compare/v0.160.1...v0.160.2
[0.160.1]: https://github.com/byte5ai/idaria/compare/v0.160.0...v0.160.1
[0.160.0]: https://github.com/byte5ai/idaria/compare/v0.159.2...v0.160.0
[0.159.2]: https://github.com/byte5ai/idaria/compare/v0.159.1...v0.159.2
[0.159.1]: https://github.com/byte5ai/idaria/compare/v0.159.0...v0.159.1
[0.159.0]: https://github.com/byte5ai/idaria/compare/v0.158.2...v0.159.0
[0.158.2]: https://github.com/byte5ai/idaria/compare/v0.158.1...v0.158.2
[0.158.1]: https://github.com/byte5ai/idaria/compare/v0.158.0...v0.158.1
[0.158.0]: https://github.com/byte5ai/idaria/compare/v0.157.0...v0.158.0
[0.157.0]: https://github.com/byte5ai/idaria/compare/v0.156.0...v0.157.0
[0.156.0]: https://github.com/byte5ai/idaria/compare/v0.155.0...v0.156.0
[0.155.0]: https://github.com/byte5ai/idaria/compare/v0.154.1...v0.155.0
[0.154.1]: https://github.com/byte5ai/idaria/compare/v0.154.0...v0.154.1
[0.154.0]: https://github.com/byte5ai/idaria/compare/v0.153.0...v0.154.0
[0.153.0]: https://github.com/byte5ai/idaria/compare/v0.152.0...v0.153.0
[0.152.0]: https://github.com/byte5ai/idaria/compare/v0.151.0...v0.152.0
[0.151.0]: https://github.com/byte5ai/idaria/compare/v0.150.1...v0.151.0
[0.150.1]: https://github.com/byte5ai/idaria/compare/v0.150.0...v0.150.1
[0.150.0]: https://github.com/byte5ai/idaria/compare/v0.149.2...v0.150.0
[0.149.2]: https://github.com/byte5ai/idaria/compare/v0.149.1...v0.149.2
[0.149.1]: https://github.com/byte5ai/idaria/compare/v0.149.0...v0.149.1
[0.149.0]: https://github.com/byte5ai/idaria/compare/v0.148.0...v0.149.0
[0.148.0]: https://github.com/byte5ai/idaria/compare/v0.147.17...v0.148.0
[0.147.17]: https://github.com/byte5ai/idaria/compare/v0.147.16...v0.147.17
[0.147.16]: https://github.com/byte5ai/idaria/compare/v0.147.15...v0.147.16
[0.147.15]: https://github.com/byte5ai/idaria/compare/v0.147.14...v0.147.15
[0.147.14]: https://github.com/byte5ai/idaria/compare/v0.147.13...v0.147.14
[0.147.13]: https://github.com/byte5ai/idaria/compare/v0.147.12...v0.147.13
[0.147.12]: https://github.com/byte5ai/idaria/compare/v0.147.11...v0.147.12
[0.147.11]: https://github.com/byte5ai/idaria/compare/v0.147.10...v0.147.11
[0.147.10]: https://github.com/byte5ai/idaria/compare/v0.147.9...v0.147.10
[0.147.9]: https://github.com/byte5ai/idaria/compare/v0.147.8...v0.147.9
[0.147.8]: https://github.com/byte5ai/idaria/compare/v0.147.7...v0.147.8
[0.147.7]: https://github.com/byte5ai/idaria/compare/v0.147.6...v0.147.7
[0.147.6]: https://github.com/byte5ai/idaria/compare/v0.147.5...v0.147.6
[0.147.5]: https://github.com/byte5ai/idaria/compare/v0.147.4...v0.147.5
[0.147.4]: https://github.com/byte5ai/idaria/compare/v0.147.3...v0.147.4
[0.147.3]: https://github.com/byte5ai/idaria/compare/v0.147.2...v0.147.3
[0.147.2]: https://github.com/byte5ai/idaria/compare/v0.147.1...v0.147.2
[0.147.1]: https://github.com/byte5ai/idaria/compare/v0.147.0...v0.147.1
[0.147.0]: https://github.com/byte5ai/idaria/compare/v0.146.6...v0.147.0
[0.146.6]: https://github.com/byte5ai/idaria/compare/v0.146.5...v0.146.6
[0.146.5]: https://github.com/byte5ai/idaria/compare/v0.146.4...v0.146.5
[0.146.4]: https://github.com/byte5ai/idaria/compare/v0.146.3...v0.146.4
[0.146.3]: https://github.com/byte5ai/idaria/compare/v0.146.2...v0.146.3
[0.146.2]: https://github.com/byte5ai/idaria/compare/v0.146.1...v0.146.2
[0.146.1]: https://github.com/byte5ai/idaria/compare/v0.146.0...v0.146.1
[0.146.0]: https://github.com/byte5ai/idaria/compare/v0.145.0...v0.146.0
[0.145.0]: https://github.com/byte5ai/idaria/compare/v0.144.0...v0.145.0
[0.144.0]: https://github.com/byte5ai/idaria/compare/v0.143.0...v0.144.0
[0.143.0]: https://github.com/byte5ai/idaria/compare/v0.142.4...v0.143.0
[0.142.4]: https://github.com/byte5ai/idaria/compare/v0.142.3...v0.142.4
[0.142.3]: https://github.com/byte5ai/idaria/compare/v0.142.2...v0.142.3
[0.142.2]: https://github.com/byte5ai/idaria/compare/v0.142.1...v0.142.2
[0.142.1]: https://github.com/byte5ai/idaria/compare/v0.142.0...v0.142.1
[0.142.0]: https://github.com/byte5ai/idaria/compare/v0.141.0...v0.142.0
[0.141.0]: https://github.com/byte5ai/idaria/compare/v0.140.3...v0.141.0
[0.140.3]: https://github.com/byte5ai/idaria/compare/v0.140.2...v0.140.3
[0.140.2]: https://github.com/byte5ai/idaria/compare/v0.140.1...v0.140.2
[0.140.1]: https://github.com/byte5ai/idaria/compare/v0.140.0...v0.140.1
[0.140.0]: https://github.com/byte5ai/idaria/compare/v0.139.1...v0.140.0
[0.139.1]: https://github.com/byte5ai/idaria/compare/v0.139.0...v0.139.1
[0.139.0]: https://github.com/byte5ai/idaria/compare/v0.138.2...v0.139.0
[0.138.2]: https://github.com/byte5ai/idaria/compare/v0.138.1...v0.138.2
[0.138.1]: https://github.com/byte5ai/idaria/compare/v0.138.0...v0.138.1
[0.138.0]: https://github.com/byte5ai/idaria/compare/v0.137.5...v0.138.0
[0.137.5]: https://github.com/byte5ai/idaria/compare/v0.137.4...v0.137.5
[0.137.4]: https://github.com/byte5ai/idaria/compare/v0.137.3...v0.137.4
[0.137.3]: https://github.com/byte5ai/idaria/compare/v0.137.2...v0.137.3
[0.137.2]: https://github.com/byte5ai/idaria/compare/v0.137.1...v0.137.2
[0.137.1]: https://github.com/byte5ai/idaria/compare/v0.137.0...v0.137.1
[0.137.0]: https://github.com/byte5ai/idaria/compare/v0.136.2...v0.137.0
[0.136.2]: https://github.com/byte5ai/idaria/compare/v0.136.1...v0.136.2
[0.136.1]: https://github.com/byte5ai/idaria/compare/v0.136.0...v0.136.1
[0.136.0]: https://github.com/byte5ai/idaria/compare/v0.135.0...v0.136.0
[0.135.0]: https://github.com/byte5ai/idaria/compare/v0.134.3...v0.135.0
[0.134.3]: https://github.com/byte5ai/idaria/compare/v0.134.2...v0.134.3
[0.134.2]: https://github.com/byte5ai/idaria/compare/v0.134.1...v0.134.2
[0.134.1]: https://github.com/byte5ai/idaria/compare/v0.134.0...v0.134.1
[0.134.0]: https://github.com/byte5ai/idaria/compare/v0.133.0...v0.134.0
[0.133.0]: https://github.com/byte5ai/idaria/compare/v0.132.0...v0.133.0
[0.132.0]: https://github.com/byte5ai/idaria/compare/v0.131.0...v0.132.0
[0.131.0]: https://github.com/byte5ai/idaria/compare/v0.130.0...v0.131.0
[0.130.0]: https://github.com/byte5ai/idaria/compare/v0.129.0...v0.130.0
[0.129.0]: https://github.com/byte5ai/idaria/compare/v0.128.0...v0.129.0
[0.128.0]: https://github.com/byte5ai/idaria/compare/v0.127.0...v0.128.0
[0.127.0]: https://github.com/byte5ai/idaria/compare/v0.126.1...v0.127.0
[0.126.1]: https://github.com/byte5ai/idaria/compare/v0.126.0...v0.126.1
[0.126.0]: https://github.com/byte5ai/idaria/compare/v0.125.0...v0.126.0
[0.125.0]: https://github.com/byte5ai/idaria/compare/v0.124.0...v0.125.0
[0.124.0]: https://github.com/byte5ai/idaria/compare/v0.123.0...v0.124.0
[0.123.0]: https://github.com/byte5ai/idaria/compare/v0.122.0...v0.123.0
[0.122.0]: https://github.com/byte5ai/idaria/compare/v0.121.0...v0.122.0
[0.121.0]: https://github.com/byte5ai/idaria/compare/v0.120.0...v0.121.0
[0.120.0]: https://github.com/byte5ai/idaria/compare/v0.119.0...v0.120.0
[0.119.0]: https://github.com/byte5ai/idaria/compare/v0.118.0...v0.119.0
[0.118.0]: https://github.com/byte5ai/idaria/compare/v0.117.1...v0.118.0
[0.117.1]: https://github.com/byte5ai/idaria/compare/v0.117.0...v0.117.1
[0.117.0]: https://github.com/byte5ai/idaria/compare/v0.116.0...v0.117.0
[0.116.0]: https://github.com/byte5ai/idaria/compare/v0.115.3...v0.116.0
[0.115.3]: https://github.com/byte5ai/idaria/compare/v0.115.2...v0.115.3
[0.115.2]: https://github.com/byte5ai/idaria/compare/v0.115.1...v0.115.2
[0.115.1]: https://github.com/byte5ai/idaria/compare/v0.115.0...v0.115.1
[0.115.0]: https://github.com/byte5ai/idaria/compare/v0.114.0...v0.115.0
[0.114.0]: https://github.com/byte5ai/idaria/compare/v0.113.1...v0.114.0
[0.113.1]: https://github.com/byte5ai/idaria/compare/v0.113.0...v0.113.1
[0.113.0]: https://github.com/byte5ai/idaria/compare/v0.112.0...v0.113.0
[0.112.0]: https://github.com/byte5ai/idaria/compare/v0.111.0...v0.112.0
[0.111.0]: https://github.com/byte5ai/idaria/compare/v0.110.0...v0.111.0
[0.110.0]: https://github.com/byte5ai/idaria/compare/v0.109.0...v0.110.0
[0.109.0]: https://github.com/byte5ai/idaria/compare/v0.108.0...v0.109.0
[0.108.0]: https://github.com/byte5ai/idaria/compare/v0.107.0...v0.108.0
[0.107.0]: https://github.com/byte5ai/idaria/compare/v0.106.0...v0.107.0
[0.106.0]: https://github.com/byte5ai/idaria/compare/v0.105.0...v0.106.0
[0.105.0]: https://github.com/byte5ai/idaria/compare/v0.104.0...v0.105.0
[0.104.0]: https://github.com/byte5ai/idaria/compare/v0.103.0...v0.104.0
[0.103.0]: https://github.com/byte5ai/idaria/compare/v0.102.0...v0.103.0
[0.102.0]: https://github.com/byte5ai/idaria/compare/v0.101.0...v0.102.0
[0.101.0]: https://github.com/byte5ai/idaria/compare/v0.100.0...v0.101.0
[0.100.0]: https://github.com/byte5ai/idaria/compare/v0.99.0...v0.100.0
[0.99.0]: https://github.com/byte5ai/idaria/compare/v0.98.4...v0.99.0
[0.98.4]: https://github.com/byte5ai/idaria/compare/v0.98.3...v0.98.4
[0.98.3]: https://github.com/byte5ai/idaria/compare/v0.98.2...v0.98.3
[0.98.2]: https://github.com/byte5ai/idaria/compare/v0.98.1...v0.98.2
[0.98.1]: https://github.com/byte5ai/idaria/compare/v0.98.0...v0.98.1
[0.98.0]: https://github.com/byte5ai/idaria/compare/v0.97.0...v0.98.0
[0.97.0]: https://github.com/byte5ai/idaria/compare/v0.96.1...v0.97.0
[0.96.1]: https://github.com/byte5ai/idaria/compare/v0.96.0...v0.96.1
[0.96.0]: https://github.com/byte5ai/idaria/compare/v0.95.1...v0.96.0
[0.95.1]: https://github.com/byte5ai/idaria/compare/v0.95.0...v0.95.1
[0.95.0]: https://github.com/byte5ai/idaria/compare/v0.94.0...v0.95.0
[0.94.0]: https://github.com/byte5ai/idaria/compare/v0.93.0...v0.94.0
[0.93.0]: https://github.com/byte5ai/idaria/compare/v0.92.0...v0.93.0
[0.92.0]: https://github.com/byte5ai/idaria/compare/v0.91.0...v0.92.0
[0.91.0]: https://github.com/byte5ai/idaria/compare/v0.90.1...v0.91.0
[0.90.1]: https://github.com/byte5ai/idaria/compare/v0.90.0...v0.90.1
[0.90.0]: https://github.com/byte5ai/idaria/compare/v0.89.0...v0.90.0
[0.89.0]: https://github.com/byte5ai/idaria/compare/v0.88.0...v0.89.0
[0.88.0]: https://github.com/byte5ai/idaria/compare/v0.87.0...v0.88.0
[0.87.0]: https://github.com/byte5ai/idaria/compare/v0.86.0...v0.87.0
[0.86.0]: https://github.com/byte5ai/idaria/compare/v0.85.0...v0.86.0
[0.85.0]: https://github.com/byte5ai/idaria/compare/v0.84.0...v0.85.0
[0.84.0]: https://github.com/byte5ai/idaria/compare/v0.83.0...v0.84.0
[0.83.0]: https://github.com/byte5ai/idaria/compare/v0.82.0...v0.83.0
[0.82.0]: https://github.com/byte5ai/idaria/compare/v0.81.2...v0.82.0
[0.81.2]: https://github.com/byte5ai/idaria/compare/v0.81.1...v0.81.2
[0.81.1]: https://github.com/byte5ai/idaria/compare/v0.81.0...v0.81.1
[0.81.0]: https://github.com/byte5ai/idaria/compare/v0.80.0...v0.81.0
[0.80.0]: https://github.com/byte5ai/idaria/compare/v0.79.3...v0.80.0
[0.79.3]: https://github.com/byte5ai/idaria/compare/v0.79.2...v0.79.3
[0.79.2]: https://github.com/byte5ai/idaria/compare/v0.79.1...v0.79.2
[0.79.1]: https://github.com/byte5ai/idaria/compare/v0.79.0...v0.79.1
[0.79.0]: https://github.com/byte5ai/idaria/compare/v0.78.0...v0.79.0
[0.78.0]: https://github.com/byte5ai/idaria/compare/v0.77.0...v0.78.0
[0.77.0]: https://github.com/byte5ai/idaria/compare/v0.76.0...v0.77.0
[0.76.0]: https://github.com/byte5ai/idaria/compare/v0.75.0...v0.76.0
[0.75.0]: https://github.com/byte5ai/idaria/compare/v0.74.2...v0.75.0
[0.74.2]: https://github.com/byte5ai/idaria/compare/v0.74.1...v0.74.2
[0.74.1]: https://github.com/byte5ai/idaria/compare/v0.74.0...v0.74.1
[0.74.0]: https://github.com/byte5ai/idaria/compare/v0.73.0...v0.74.0
[0.73.0]: https://github.com/byte5ai/idaria/compare/v0.72.0...v0.73.0
[0.72.0]: https://github.com/byte5ai/idaria/compare/v0.71.2...v0.72.0
[0.71.2]: https://github.com/byte5ai/idaria/compare/v0.71.1...v0.71.2
[0.71.1]: https://github.com/byte5ai/idaria/compare/v0.71.0...v0.71.1
[0.71.0]: https://github.com/byte5ai/idaria/compare/v0.70.2...v0.71.0
[0.70.2]: https://github.com/byte5ai/idaria/compare/v0.70.1...v0.70.2
[0.70.1]: https://github.com/byte5ai/idaria/compare/v0.70.0...v0.70.1
[0.70.0]: https://github.com/byte5ai/idaria/compare/v0.69.0...v0.70.0
[0.69.0]: https://github.com/byte5ai/idaria/compare/v0.68.5...v0.69.0
[0.68.5]: https://github.com/byte5ai/idaria/compare/v0.68.4...v0.68.5
[0.68.4]: https://github.com/byte5ai/idaria/compare/v0.68.3...v0.68.4
[0.68.3]: https://github.com/byte5ai/idaria/compare/v0.68.2...v0.68.3
[0.68.2]: https://github.com/byte5ai/idaria/compare/v0.68.1...v0.68.2
[0.68.1]: https://github.com/byte5ai/idaria/compare/v0.68.0...v0.68.1
[0.68.0]: https://github.com/byte5ai/idaria/compare/v0.67.2...v0.68.0
[0.67.2]: https://github.com/byte5ai/idaria/compare/v0.67.1...v0.67.2
[0.67.1]: https://github.com/byte5ai/idaria/compare/v0.67.0...v0.67.1
[0.67.0]: https://github.com/byte5ai/idaria/compare/v0.66.0...v0.67.0
[0.66.0]: https://github.com/byte5ai/idaria/compare/v0.65.0...v0.66.0
[0.65.0]: https://github.com/byte5ai/idaria/compare/v0.64.0...v0.65.0
[0.64.0]: https://github.com/byte5ai/idaria/compare/v0.63.0...v0.64.0
[0.63.0]: https://github.com/byte5ai/idaria/compare/v0.62.1...v0.63.0
[0.62.1]: https://github.com/byte5ai/idaria/compare/v0.62.0...v0.62.1
[0.62.0]: https://github.com/byte5ai/idaria/compare/v0.61.0...v0.62.0
[0.61.0]: https://github.com/byte5ai/idaria/compare/v0.60.0...v0.61.0
[0.60.0]: https://github.com/byte5ai/idaria/compare/v0.59.2...v0.60.0
[0.59.2]: https://github.com/byte5ai/idaria/compare/v0.59.1...v0.59.2
[0.59.1]: https://github.com/byte5ai/idaria/compare/v0.59.0...v0.59.1
[0.59.0]: https://github.com/byte5ai/idaria/compare/v0.58.3...v0.59.0
[0.58.3]: https://github.com/byte5ai/idaria/compare/v0.58.2...v0.58.3
[0.58.2]: https://github.com/byte5ai/idaria/compare/v0.58.1...v0.58.2
[0.58.1]: https://github.com/byte5ai/idaria/compare/v0.58.0...v0.58.1
[0.58.0]: https://github.com/byte5ai/idaria/compare/v0.57.1...v0.58.0
[0.57.1]: https://github.com/byte5ai/idaria/compare/v0.57.0...v0.57.1
[0.57.0]: https://github.com/byte5ai/idaria/compare/v0.56.0...v0.57.0
[0.56.0]: https://github.com/byte5ai/idaria/compare/v0.55.3...v0.56.0
[0.55.3]: https://github.com/byte5ai/idaria/compare/v0.55.2...v0.55.3
[0.55.2]: https://github.com/byte5ai/idaria/compare/v0.55.1...v0.55.2
[0.55.1]: https://github.com/byte5ai/idaria/compare/v0.55.0...v0.55.1
[0.55.0]: https://github.com/byte5ai/idaria/compare/v0.54.0...v0.55.0
[0.54.0]: https://github.com/byte5ai/idaria/compare/v0.53.0...v0.54.0
[0.53.0]: https://github.com/byte5ai/idaria/compare/v0.52.3...v0.53.0
[0.52.3]: https://github.com/byte5ai/idaria/compare/v0.52.2...v0.52.3
[0.52.2]: https://github.com/byte5ai/idaria/compare/v0.52.1...v0.52.2
[0.52.1]: https://github.com/byte5ai/idaria/compare/v0.52.0...v0.52.1
[0.52.0]: https://github.com/byte5ai/idaria/compare/v0.51.0...v0.52.0
[0.51.0]: https://github.com/byte5ai/idaria/compare/v0.50.1...v0.51.0
[0.50.1]: https://github.com/byte5ai/idaria/compare/v0.50.0...v0.50.1
[0.50.0]: https://github.com/byte5ai/idaria/compare/v0.49.0...v0.50.0
[0.49.0]: https://github.com/byte5ai/idaria/compare/v0.48.0...v0.49.0
[0.48.0]: https://github.com/byte5ai/idaria/compare/v0.47.0...v0.48.0
[0.47.0]: https://github.com/byte5ai/idaria/compare/v0.46.1...v0.47.0
[0.46.1]: https://github.com/byte5ai/idaria/compare/v0.46.0...v0.46.1
[0.46.0]: https://github.com/byte5ai/idaria/compare/v0.45.0...v0.46.0
[0.45.0]: https://github.com/byte5ai/idaria/compare/v0.44.0...v0.45.0
[0.44.0]: https://github.com/byte5ai/idaria/compare/v0.43.1...v0.44.0
[0.43.1]: https://github.com/byte5ai/idaria/compare/v0.43.0...v0.43.1
[0.43.0]: https://github.com/byte5ai/idaria/compare/v0.42.0...v0.43.0
[0.42.0]: https://github.com/byte5ai/idaria/compare/v0.41.0...v0.42.0
[0.41.0]: https://github.com/byte5ai/idaria/compare/v0.40.0...v0.41.0
[0.40.0]: https://github.com/byte5ai/idaria/compare/v0.39.0...v0.40.0
[0.39.0]: https://github.com/byte5ai/idaria/compare/v0.38.0...v0.39.0
[0.38.0]: https://github.com/byte5ai/idaria/compare/v0.37.3...v0.38.0
[0.37.3]: https://github.com/byte5ai/idaria/compare/v0.37.2...v0.37.3
[0.37.2]: https://github.com/byte5ai/idaria/compare/v0.37.1...v0.37.2
[0.37.1]: https://github.com/byte5ai/idaria/compare/v0.37.0...v0.37.1
[0.37.0]: https://github.com/byte5ai/idaria/compare/v0.36.0...v0.37.0
[0.36.0]: https://github.com/byte5ai/idaria/compare/v0.35.1...v0.36.0
[0.35.1]: https://github.com/byte5ai/idaria/compare/v0.35.0...v0.35.1
[0.35.0]: https://github.com/byte5ai/idaria/compare/v0.34.0...v0.35.0
[0.34.0]: https://github.com/byte5ai/idaria/compare/v0.33.2...v0.34.0
[0.33.2]: https://github.com/byte5ai/idaria/compare/v0.33.1...v0.33.2
[0.33.1]: https://github.com/byte5ai/idaria/compare/v0.33.0...v0.33.1
[0.33.0]: https://github.com/byte5ai/idaria/compare/v0.32.0...v0.33.0
[0.32.0]: https://github.com/byte5ai/idaria/compare/v0.31.0...v0.32.0
[0.31.0]: https://github.com/byte5ai/idaria/compare/v0.30.0...v0.31.0
[0.30.0]: https://github.com/byte5ai/idaria/compare/v0.29.0...v0.30.0
[0.29.0]: https://github.com/byte5ai/idaria/compare/v0.28.0...v0.29.0
[0.28.0]: https://github.com/byte5ai/idaria/compare/v0.27.1...v0.28.0
[0.27.1]: https://github.com/byte5ai/idaria/compare/v0.27.0...v0.27.1
[0.27.0]: https://github.com/byte5ai/idaria/compare/v0.26.0...v0.27.0
[0.26.0]: https://github.com/byte5ai/idaria/compare/v0.25.2...v0.26.0
[0.25.2]: https://github.com/byte5ai/idaria/compare/v0.25.1...v0.25.2
[0.25.1]: https://github.com/byte5ai/idaria/compare/v0.25.0...v0.25.1
[0.25.0]: https://github.com/byte5ai/idaria/compare/v0.24.1...v0.25.0
[0.24.1]: https://github.com/byte5ai/idaria/compare/v0.24.0...v0.24.1
[0.24.0]: https://github.com/byte5ai/idaria/compare/v0.23.0...v0.24.0
[0.23.0]: https://github.com/byte5ai/idaria/compare/v0.22.0...v0.23.0
[0.22.0]: https://github.com/byte5ai/idaria/compare/v0.21.0...v0.22.0
[0.21.0]: https://github.com/byte5ai/idaria/compare/v0.20.0...v0.21.0
[0.20.0]: https://github.com/byte5ai/idaria/compare/v0.19.0...v0.20.0
[0.19.0]: https://github.com/byte5ai/idaria/compare/v0.18.0...v0.19.0
[0.18.0]: https://github.com/byte5ai/idaria/compare/v0.17.1...v0.18.0
[0.17.1]: https://github.com/byte5ai/idaria/compare/v0.17.0...v0.17.1
[0.17.0]: https://github.com/byte5ai/idaria/compare/v0.16.2...v0.17.0
[0.16.2]: https://github.com/byte5ai/idaria/compare/v0.16.1...v0.16.2
[0.16.1]: https://github.com/byte5ai/idaria/compare/v0.16.0...v0.16.1
[0.16.0]: https://github.com/byte5ai/idaria/compare/v0.15.0...v0.16.0
[0.15.0]: https://github.com/byte5ai/idaria/compare/v0.14.0...v0.15.0
[0.14.0]: https://github.com/byte5ai/idaria/compare/v0.13.2...v0.14.0
[0.13.2]: https://github.com/byte5ai/idaria/compare/v0.13.1...v0.13.2
[0.13.1]: https://github.com/byte5ai/idaria/compare/v0.13.0...v0.13.1
[0.13.0]: https://github.com/byte5ai/idaria/compare/v0.12.1...v0.13.0
[0.12.1]: https://github.com/byte5ai/idaria/compare/v0.12.0...v0.12.1
[0.12.0]: https://github.com/byte5ai/idaria/compare/v0.11.1...v0.12.0
[0.11.1]: https://github.com/byte5ai/idaria/compare/v0.11.0...v0.11.1
[0.11.0]: https://github.com/byte5ai/idaria/compare/v0.10.0...v0.11.0
[0.10.0]: https://github.com/byte5ai/idaria/compare/v0.9.0...v0.10.0
[0.9.0]: https://github.com/byte5ai/idaria/compare/v0.8.2...v0.9.0
[0.8.2]: https://github.com/byte5ai/idaria/compare/v0.8.1...v0.8.2
[0.8.1]: https://github.com/byte5ai/idaria/compare/v0.8.0...v0.8.1
[0.8.0]: https://github.com/byte5ai/idaria/compare/v0.7.0...v0.8.0
[0.7.0]: https://github.com/byte5ai/idaria/compare/v0.6.1...v0.7.0
[0.6.1]: https://github.com/byte5ai/idaria/compare/v0.6.0...v0.6.1
[0.6.0]: https://github.com/byte5ai/idaria/compare/v0.5.2...v0.6.0
[0.5.2]: https://github.com/byte5ai/idaria/compare/v0.5.1...v0.5.2
[0.5.1]: https://github.com/byte5ai/idaria/compare/v0.5.0...v0.5.1
[0.5.0]: https://github.com/byte5ai/idaria/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/byte5ai/idaria/compare/v0.3.8...v0.4.0
[0.3.8]: https://github.com/byte5ai/idaria/compare/v0.3.7...v0.3.8
[0.3.7]: https://github.com/byte5ai/idaria/compare/v0.3.6...v0.3.7
[0.3.6]: https://github.com/byte5ai/idaria/compare/v0.3.5...v0.3.6
[0.3.5]: https://github.com/byte5ai/idaria/compare/v0.3.4...v0.3.5
[0.3.4]: https://github.com/byte5ai/idaria/compare/v0.3.3...v0.3.4
[0.3.3]: https://github.com/byte5ai/idaria/compare/v0.3.2...v0.3.3
[0.3.2]: https://github.com/byte5ai/idaria/compare/v0.3.1...v0.3.2
[0.3.1]: https://github.com/byte5ai/idaria/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/byte5ai/idaria/compare/v0.2.1...v0.3.0
[0.2.1]: https://github.com/byte5ai/idaria/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/byte5ai/idaria/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/byte5ai/idaria/releases/tag/v0.1.0
