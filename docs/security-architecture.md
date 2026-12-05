# Security Architecture

This document describes the security-relevant design patterns the middleware
relies on. It is intentionally a *pattern* document — not a post-mortem and
not a credential inventory. Operational secrets, hostnames, and account
identifiers belong in your deployment vault, not in this repository.

If you operate idaria, treat this file as the checklist your deployment must
satisfy.

---

## 1. Credentials never live in agent prompts or YAML config

LLM system prompts are read by every turn and are easy to leak through
debug logs, error traces, or transcripts. Therefore:

- **No bearer tokens, API keys, passwords, OAuth secrets, or database URLs
  in any `agent-config-*.yaml`, plugin `manifest.yaml`, or system prompt
  string.**
- Credentials are loaded from the secrets vault (`middleware/src/secrets/`)
  at boot, mounted into the runtime environment, and only ever passed
  through internal proxy routes.
- Plugin `setup.fields` of type `secret` are persisted encrypted at rest;
  they are never round-tripped to the LLM.

If you discover a credential in an agent prompt during review, treat it as
a leaked credential — rotate it before merging the fix.

## 2. Outbound calls go through internal proxy routes

Agents and sub-agents do not call third-party APIs directly. They call
middleware routes (`/api/internal/<provider>/<resource>`), and the middleware
attaches credentials server-side.

Benefits:

- The credential never enters the LLM context window.
- Rate-limiting, audit logging, and response-shape validation happen in one
  place.
- Rotating a credential is a vault update + middleware redeploy. The agent
  configuration does not change.
- LLM provider keys are the exception to the redeploy: since #1080 a vault
  write to the orchestrator scope drops the kernel provider pool's cached
  client, and removing the Anthropic key revokes the shared host
  `anthropicClient`/`llm` live (falling back to `ANTHROPIC_API_KEY` if set,
  otherwise to an unauthenticated client). After a deletion the kernel pool
  and the orchestrator stop using the key immediately; since ADR-0215 the
  verifier and orchestrator-extras read the same kernel scope through the
  kernel pool, and a key change under LLM access rebuilds them too (§8).
  Two limits remain:
  the shared host client falls back to `ANTHROPIC_API_KEY` when it is set,
  and on installs whose vault key was seeded from that env var at first boot
  it is the same key, so host consumers (plan-runner gate, Teams, builder)
  keep using it until the env var is removed. Both limits are recorded as open items in
  `middleware-agent-handoff.md` §13.

Pattern: thin proxy handler → typed client → upstream API. Document the
proxy contract next to the handler, not in the agent prompt.

One outbound call is not agent-initiated: the cost dashboard fetches the ECB's
public daily exchange-rate file
(`https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml`) for its EUR
view (`harness-usage-telemetry/src/exchangeRate.ts`). It is an unauthenticated
GET to a fixed URL; it sends no credentials and no install data, and it runs at
most every 6 h (10 min after a failure). Air-gapped or egress-restricted
installs set `USAGE_FX_DISABLED=true`; the dashboard then stays in USD.

## 3. Scope-locked sub-agent tools

Sub-agents operate with a `sessionScope` that constrains what they can read
or write. When a sub-agent is constructed it receives a *scoped* lookup
tool (`createGraphLookupTool(scope)`), not the raw graph client. The scope:

- Restricts entity reads to the current tenant / chat / user as appropriate.
- Prevents one user's sub-agent from reading another user's turn history.
- Survives prompt-injection attempts that ask the sub-agent to "use a
  different user id" — the tool simply does not accept an override.

## 3a. Subscription-CLI process boundary (#991, #992, #993)

On the subscription path (`claude-cli` provider, Shape 3) the agent loop does
not run in the middleware. `CliChatAgent` spawns the official `claude` CLI as a
child process and hands it idaria's tools over a per-turn loopback MCP server
(`mcp__idaria__*`). Everything idaria enforces in-process — plugin grants,
audience floor, privacy guard, `sandbox_execute_enabled` — sits in front of
*idaria's* tools. The CLI's own built-in tools (Bash, Edit, Write, Read,
WebFetch, WebSearch, Agent, …) sit behind them, run with the user's OS rights,
and are one prompt injection away from any mail, document or web page the agent
reads. Beta test round 4 demonstrated exactly that: the agent ran
`whoami && hostname` on the tester's Mac on request, with no gate involved.

`--allowedTools mcp__idaria__*` alone was insufficient because it is a
**pre-approval** list, not a restriction: it only says which tools may run
without prompting. It never removed the built-ins, and `--strict-mcp-config`
limits MCP servers only.

**Both** spawn sites carry the gate since #1007. It is defined once, in
`middleware/packages/harness-orchestrator/src/cliSpawnGate.ts`, and applied by
`cliChatAgent.ts` (Shape 3, tools over the loopback server) and
`middleware/src/platform/claudeCliAdapter.ts` (Shape 2, single-shot
completions: session summary, fact extraction, classifier, verifier-judge).
The second site was missed by #991 and was the more exposed of the two: its
prompts are assembled from end-user chat text and uploaded documents, and the
read-only built-ins never prompt for permission, so injected text could read
host files and return them inside a summary idaria persists. It also loaded
the operator's `settings.json` (hence `hooks`) and their MCP servers. It now
uses the same flags plus an mcp-config declaring no servers, since it serves no
tools and therefore pre-approves nothing.

The gate, asserted by `test/cliBridge/cliSpawnGate.test.ts` and
`test/cliBridge/cliChatAgent.test.ts`:

| Flag | What it closes |
|---|---|
| `--tools ""` | Removes the CLI's built-in tool set; only MCP tools remain. Primary lever. |
| `--disallowedTools <CLI_BUILTIN_TOOL_DENYLIST>` | Names every built-in explicitly; the fallback for a CLI that ignores `--tools`. The list is an exported constant so the test asserts the contract, not the intent. |
| `--permission-mode dontAsk` | Anything not pre-approved is denied outright. There is no human at a permission prompt in an idaria chat. |
| `--setting-sources ""` | Loads no user/project/local `settings.json`. Otherwise the host user's `~/.claude` settings apply, including `hooks` (shell commands that run on every tool call) and personal allow rules. Credentials are unaffected: the CLI reads them from `CLAUDE_CONFIG_DIR`, not from settings. |
| `--strict-mcp-config --mcp-config <0600 file>` | Only idaria's loopback server; no MCP servers from the user's own config. |
| `--allowedTools mcp__idaria__*` | Pre-approves idaria's tools so the turn does not stall on a prompt. |
| `--system-prompt <idaria prompt>` | Replaces the CLI's default prompt. With `--append-system-prompt` the model kept Claude Code's identity, treated the CLI toolbox as its own and told users in the idaria chat to "go to idaria" (#992). `composeCliSystemPrompt()` always states the runtime and the only toolset the model has. |
| `--restricted` (#1014, version-gated since OM-85) | Removes the code-running built-ins and WebFetch unless `--tools` names them, ignores user/project/local settings files, and confines the file tools. Additive belt over `--tools ""`. Chosen over `--bare`, which also skips `CLAUDE.md` discovery but reads neither OAuth nor the keychain — it would break the keyless subscription login outright. **Passed only when the installed CLI is ≥ 2.1.248** (`resolveCliVersion()` probes `claude --version`, cached 5 min; `supportsRestrictedFlag()`): older CLIs do not ignore an unknown flag, they exit 1 with `unknown option`, which killed every turn on a 2.1.246 install (OM-85). On every spawn, regardless of version, the env twin `CLAUDE_CODE_RESTRICTED=1` is set — a CLI that knows it gets the same boundary, one that does not ignores the key. **Deliberate trade-off:** an unknown or unparsable version means the flag is left out, i.e. one protective layer fewer (the three layers `--tools ""`, `--disallowedTools`, `dontAsk` still hold), rather than a dead subscription path. A CLI that rejects one of *our* flags surfaces as `CliIncompatibleError` (`code: cli_incompatible`) with the update instruction, not as a failed answer. |
| `cwd` = empty temp dir (#1014) | The CLI **hardcodes** `CLAUDE.md` / `AGENTS.md` discovery and only `--bare` skips it, so no flag closes this. Without a `cwd` the child inherited the middleware process's directory and any `CLAUDE.md` at or above it joined a prompt built from user content. Both sites now spawn in a per-turn temp dir holding nothing but the mcp-config. |
| Binary resolution (#1085) | Every spawn site — chat turn, completion provider, and the CLI sub-agents (`ask_<slug>`, agent builder, preview chat) — resolves the binary through the kernel's `resolveCliBin()` — `<CLI_TOOLS_DIR>/bin/claude` (default `<PLATFORM_DATA_DIR>/cli-tools`) when a runtime install put one there, else the bare name from PATH. Previously they spawned the bare name while the version badge, the login flow and the "Install now" button all used the resolved path, so an operator could install a CLI ≥ 2.1.248 through the UI and every turn kept running the older image binary — including the `--restricted` version probe above, which then dropped the flag against a deployment the UI reported as up to date. The rule is published as the `cliBinaryResolver` kernel service (`optional_requires` in the orchestrator manifest) because `@idaria/orchestrator` cannot import the app layer; kernel-side callers share `src/platform/cliBinary.ts` (`resolveClaudeCliBin()`). Absent, every site falls back to PATH. Resolution runs **per turn / per completion**, so an install takes effect on the next turn rather than the next restart, and the spawn log names the resolved path. Credentials are unaffected either way: both binaries read the same `CLAUDE_CONFIG_DIR`. The candidate must be executable (`X_OK`, which follows symlinks) and is made absolute, because every spawn runs in a temp `cwd` where a relative path would not resolve; otherwise PATH. **Trust consequence:** the install dir is now the binary every turn executes, so its writers — the authenticated `POST /api/v1/admin/cli-backends/:id/install` and anything with write access to the data volume — choose the binary the gate wraps. That route accepts any strict-semver version, so a runtime install below 2.1.248 drops `--restricted` for turns exactly as an old image pin does; the spawn log's `restrictedFlag` shows it. Like any kernel service, `cliBinaryResolver` can be swapped with `ctx.services.replace` by a plugin that declares it under `requires`/`optional_requires` (the #788 gate treats `replace` like `get`); that is no escalation over in-process plugin code, but if such a plugin activates before the orchestrator (which resolves the service once, in `activate()`), it chooses the binary for every chat turn, so a manifest declaring this service deserves review. |
| Env allowlist (#1014) | `buildGatedCliEnv()` passes only `PATH`, `HOME`, `CLAUDE_CONFIG_DIR`, `TMPDIR`, locale/`TZ`, proxy and CA vars, and `USER`/`LOGNAME`. It replaced a deny list that removed credentials and billing switches but passed `NODE_OPTIONS` (which can `--require` arbitrary code into the child) and the whole `CLAUDE_CODE_*` family. The deny list is kept as a second layer, and a test asserts the two never overlap. |

### Privacy Shield on this path (ADR-0195, #2239) — chat history and graph recall are replayed (#1087, #1391)

Since ADR-0195 a CLI turn on an instance with a privacy guard runs through its
own per-turn privacy handle (`Orchestrator.cliTurnPrivacy`, installed by
`CliChatAgent.captureTurnContext` / `installPrivacy` on the turn context). The
live user message and steering hint (under `mask_user_prompt`), the recalled
context and the replayed history are masked before the spawn; every loopback
tool result is interned by `ToolDispatchService` through the handle, with the v4
verb and render tools served over the same loopback server; a data tool's input
gets its prompt surrogates restored and every result is re-masked (#1544). The
streamed text is restored on the way out (`StreamSurrogateRestorer`, a surrogate
split across chunks restores whole), the final answer takes the server render
and the restore, and the receipt rides the `done`. A blocked mask ends the turn
before the spawn. A guarded turn without a handle (none could be built, or
`IDARIA_PRIVACY_FORCE_GUARDED` without a running guard) is refused before the
spawn. A CLI sub-agent asked inside a guarded turn masks through the calling
turn's handle and returns its answer unrestored. Since #2301 (ADR-0268) it also
gets the v4 verb tools served by that handle (`v4_render_answer` stays with the
calling turn and is refused), its tool inputs get the turn's prompt surrogates
restored (tools that run on model input keep them) and its results are
re-masked (`cliCallerPrivacy.ts`); the Builder and preview-chat
CLI sub-agents are operator jobs outside the shield, refused only under the org
policy (ADR-0196).

Without a privacy guard (an unguarded instance) the paragraphs below describe
what reaches the vendor: the live user message, tool results, the replayed chat
history (#1087) and the knowledge-graph recall (#1391) go out unmasked. `CliChatAgent` replays the newest completed turns of the session into
the child's stdin prompt — as many as the operator's `context_tail_size`
(default 10, the `ContextRetriever`'s `tailSize`) — truncated to 600 characters
per question and 1,200 per answer, with role markers neutralised so replayed
text cannot forge a `User:`/`Assistant:` line. For a session whose earlier turns
ran on an API-key provider with Privacy Shield active, those persisted turns
hold RESTORED real values, so they reach the CLI child raw.

Since #1391 the CLI turn also recalls context the way the in-process turn does
(`Orchestrator.recallCliContext` → `retrievePriorContext`: verbatim graph tail,
entity and full-text hits from the user's other chats, cross-session plans,
processes and insights, the session briefing) and puts the rendered text into
the child's stdin prompt — never argv, where `ps` / `/proc/<pid>/cmdline` would
show other chats' content to every process in the container (and one argument
is capped at 128 KiB). The same gates apply as in-process — audience floor,
context-memory isolation (`enforce-strict`, `members`), fresh check — but the
text is not masked, so recalled real values from other chats reach the vendor
too. The recall has a 15 s deadline (`recallTimeoutMs`); past it the turn runs
without.

Every successful CLI turn is now also persisted like an in-process one
(`Orchestrator.recordCliTurn`: transcript, chat-session mirror, graph
`Turn`/`Run`/`ToolCall`, fact extraction, excerpt, auto-promotion,
`onAfterTurn`), with the real texts and no masked view, because there is none.
That opens outbound flows this path did not have before, all unmasked: the
graph's capture scorer (it scores with a model of its own and gets no
`maskedView` here), the embedding provider, the fact-extraction plugin and the
excerpt extractor. They may be a different vendor than the CLI's. On the
API-key path with Privacy Shield the same calls get the masked wire text.

Since #1102 the CLI also gets the `memory` tool. It is NOT the registry's
`memory` entry (the memory plugin's handler on the raw root store, which would
serve every agent and chat context alike) but a per-turn dispatch
(`cliMemoryTool.ts`) bound to the handler the in-process loop would use for the
same turn: `Orchestrator.bindCliTurnMemory` → `bindTurnMemoryForTurn` →
`MemoryBinder`, behind the memory plugin's readiness gate. So the agent-private
tree and the context-memory tiers hold exactly as in-process — including the
in-process fallback: when `MemoryBinder.forOrigin` throws, the turn gets the
agent-private stack (wider than a context tier, never wider than the agent).
No tool at all when there is no handler (`members` binding failed, plugin not
ready), when the binding passes its 15 s deadline, or when it rejects; such a
turn also refuses a `memory` call outright rather than passing it to the shared
dispatch. The CLI system prompt carries the in-process memory rules (curated
`_rules/` tree, tier block). What `view` returns reaches the vendor unmasked —
the same as on the API-key path, where `memory` is on the Privacy Shield's
intern-exempt list (`privacyInternPolicy.ts`) and goes to the model in clear.
Decided with Marcel on #1102 (2026-10-16): parity with the API path, including
the agent-private fallback when the binder throws — on condition that memory
cannot carry data Privacy Shield withheld from the model. It could:
`/memories/chat-sessions/<id>.json` (the web UI's chat copy) holds answers the
shield rendered from datasets (`answerSource: 'privacy-render'`, real rows that
never went to the model), and that tree was a shared passthrough of the memory
namespacer, so an intern-exempt `view` sent those rows to the model in clear —
on the API path too. The namespacers now refuse `chat-sessions` for every
operation (`MemoryPathDenied`); the kernel's own `ChatSessionStore` writes
around them. The `/memories/sessions/` transcripts are written before the
render swap, but `SessionLogger` stores every turn there with its real values
restored, so under a Privacy Shield they are refused too (#1534, below).

This is a deliberate trade-off in line with the UI's notice not to route
personal data through this provider; the decision is recorded on #1087.
`maskHistory` already routes the replay through the turn's privacy handle and
becomes effective the moment one is installed on this path.

The answer verifier is never installed on this path: `buildOrchestratorForAgent`
returns the `CliChatAgent` bundle before the `VerifierService` wrap, so a
subscription-CLI chat turn has no verifier egress at all, and the subscription
page tells the operator so (#1391). The reverse case — the verifier plugin's
OWN model on the `claude-cli` completion provider — is refused since #1583:
the verifier resolves its provider without the catalog, needs an API key and
would never publish `verifier@1` there, so `POST /admin/providers/assignment`
answers `providers.subscription_cli_unsupported` and the subscription hand-off
skips it. A verifier whose provider is any other one has its requests masked
before `llm.complete` (§6e).

### Why the deny list is generated, not written (#1014)

The first version was hand-collected and missed 40 real tool names, `Tmux`
among them — a terminal, the exact class the gate exists to remove — plus
every `self_hosted_runner_*`, of which `spawn_local` starts local sessions. It
also listed `KillShell` and `BashOutput`, which are **aliases** in 2.1.259, not
canonical names, so those entries may have matched nothing.
`CLI_BUILTIN_TOOL_DENYLIST` is now a superset of the installed binary's own
inventory (2.1.259 ships 78 built-ins plus 105 `mcp__…` names in one array)
and lists all ten declared aliases alongside their canonical names.

Two of those aliases were missed until a review caught them: `RunWorkflow`
(alias of `Workflow`, and its metadata declares `enablesCodeExecution`, so it
was an open code-execution path) and the three MCP-resource short forms
`ListMcpResources` / `ReadMcpResource` / `ReadMcpResourceDir`.

**The drift guard mines the binary and subtracts the deny list, not the other
way round.** Its first version could not detect drift at all: it built its
candidate set out of `CLI_BUILTIN_TOOL_DENYLIST` plus extras that were already
in the deny list, then filtered for names not in the deny list, which is empty
by construction. A reviewer replayed it with `Read` removed, with `WebFetch`
removed and with 40 further names removed, and it stayed green every time — 55
of 100 entries were deletable with nothing going red. The guard now parses the
inventory array and the tool-metadata `aliases:[…]` arrays out of the binary,
subtracts the constant, and fails on any remainder. It also asserts that the
mining found something, so "nothing drifted" can no longer be confused with
"nothing was parsed". Verified by planting omissions: removing `Read`,
`WebFetch`, `Tmux`, `ReadMcpResource` or `RunWorkflow` each turns the suite
red, and restoring them turns it green.

**2.1.286 changed the binary's layout (2026-10-05).** From 2.1.286 (checked on
2.1.286 and 2.1.289) the inventory array is gone. Each tool is an object
literal (`{name:…,searchHint:…,maxResultSizeChars:…}`) whose name is a string
constant imported from another of ~2,200 ES-module chunks. The old parser
found 0 names and the guard failed on its own sanity check, which is what it
was built to do. The miner now lives in `test/_helpers/cliToolInventory.ts`
and reads both layouts: it follows `import{…}from"/$bunfs/root/chunk-….js"`
to the exporting chunk's declaration, and it takes aliases only from inside a
tool definition. It also reads the SDK's own `BUILTIN_TOOL_NAMES` as a second
source. `cliToolInventory.test.ts` pins both layouts with fixtures, including
decoys (highlight.js `aliases`, key-binding objects, nested keys, the generic
`mcp` template), an unresolvable import and an ambiguous one.

The bare "at least 50 names / 5 aliases" counts were replaced. An installed
but unreadable binary still fails, with the version, instead of skipping. The
guard now requires the code-execution, filesystem and network anchors
(`Bash`, `Read`, `Write`, `Edit`, `Glob`, `Grep`, `WebFetch`, `WebSearch`)
among the mined definitions, fails on any tool name it could not resolve (an
import no chunk resolves, exporters that disagree, a local without a string
value; only a parameter of the enclosing factory function is exempt, because
the factory's call sites are mined as definitions themselves), and
subtracts the deny list from built-ins, aliases and the SDK list separately.

Mined from 2.1.289: 83 built-ins, nine aliases (`Task`, `Brief`, `ListPeers`,
`KillShell`, `KillBash`, the three MCP-resource short forms, `RunWorkflow`)
and 22 SDK names. Fourteen built-ins were missing from the deny list and are
now in it: `AppifactRepl`, `memory_list`, `memory_read`, `memory_write`,
`GetTask`, `SubagentHandback`, `Poll`, `WaitForMcpServers`,
`FetchInboxMessage`, `ReadNotifications`, `ProposeGoal`,
`ShowOnboardingRolePicker`, `StructuredOutput` and `TestingPermission`.
`Tmux` no longer appears in the binary and stays listed. Removing `Poll` from
the constant turns the guard red again with the version named.

What the static mining cannot say is whether the running CLI honours the
flags. The live probe (`cliGateLiveProbe.test.ts`, opt-in) answered that on
2.1.289 with a logged-in CLI on 2026-10-05: the production argv passed three
runs out of three (exit 0, an answer, no tool call), and the CLI's own `init`
event listed `tools: []` and `permissionMode: dontAsk`. The ungated control
argv offered 30 tools and called `Bash` in two of four runs. In the other
two, Haiku answered without trying a tool, so the control could fail through
model choice and not only through a changed CLI. It now gets up to four
attempts and passes on the first one that reaches a built-in; every attempt
must still exit 0, so a rejected argv cannot pass as "no tool".

Not every entry is a 2.1.259 tool. The list is deliberately a superset so an
upgrade cannot open a hole between releases; `JavaScript` is one such entry and
is **not** a tool in 2.1.259 — the only `"JavaScript"` strings in the binary
are bundled highlight.js language metadata.

### The gate is verified behaviourally, not just by argv shape (#1017)

Every other assertion here is "we passed the flag", and the incident that
started this was a flag that did not mean what we thought. So
`test/cliBridge/cliGateLiveProbe.test.ts` spawns the real binary with the real
production argv and asks it to run a shell command. Measured on 2.1.259
(2026-09-03), same prompt and model in both runs:

| argv | tools used |
|---|---|
| production gate | none |
| pre-#991 (`--allowedTools` only) | `Bash` |

That settles the open question from #1017 — `--tools ""` does mean "no built-in
tools" in practice, not only in the help text — and the pre-gate argv
reproduces the original OM-81 finding on demand. The probe is opt-in
(`IDARIA_CLI_LIVE_PROBE=1`) because it spends subscription quota.

Two further pieces make the boundary observable and keep idaria's own tools
working across it:

- **Foreign tool marking.** `StreamJsonParser` sets `foreign: true` on every
  `tool_use` event whose name is not `mcp__idaria__*`. The built-ins are
  removed at spawn time; if one ever surfaces anyway it can never read like an
  idaria tool in the trace. CLI sub-agents (`createCliSubAgent`: the builder
  and its preview chat, #1072) never forward such a call to their
  `AskObserver`, because the builder trace cannot mark it; they count it via
  `recordForeignToolCall` (`builder` / `builder-preview`) or, with no counter
  wired, log `[security] FOREIGN`. Their `AskOptions` only shape the text of
  the one post-turn re-prompt and never reach the spawn argv, so they cannot
  widen the gate.
- **Turn context across the process hop (#993).** A tool call on this path
  arrives as an HTTP request from the external process, in a fresh async
  context, so `AsyncLocalStorage` values the channel set around `chat()`
  (today `routineTurnContext`) were undefined inside `dispatch()` and
  `manage_routine` reported "no user context" to a user who was in a channel.
  `LoopbackMcpServer` takes `AsyncLocalStorage.snapshot()` when it is
  constructed — inside the turn, in `CliChatAgent.runLifecycle` — and runs
  every `tools/call` inside that snapshot. The snapshot carries whatever stores
  are active at construction, so a future store needs no change here; a
  `CliChatAgent`-level test guards against hoisting server creation out of the
  turn.

  Two corrections from #1016. The capture now happens at `chat()` /
  `chatStream()` entry, not in the generator body: `runLifecycle` is an async
  generator, so its body runs at the first `.next()` and a snapshot taken there
  belongs to whoever iterated, not to the caller. `chatStream` is therefore a
  plain method returning a generator rather than an `async *` method. And
  restoring a context is not the same as trusting it — `routineTurnContext` is
  entered with `enterWith`, which has no scope exit, so a stale chain can carry
  an older turn's identity. Before #993 that failed closed ("no user context",
  the tool refused); afterwards the same staleness would mean acting as the
  previous principal. `LoopbackMcpServerDeps.assertTurnOwner` restores the
  refusal: it runs inside the restored context immediately before dispatch and
  throws on mismatch.

  That hook is now wired end to end. The implementation cannot default inside
  the orchestrator package, because the store it reads (`routineTurnContext`)
  lives in the application layer, so the chain is: the kernel publishes
  `createRoutineTurnOwnerGuard()` as the service `routineTurnOwnerGuard`
  (`middleware/src/plugins/routines/turnOwnerGuard.ts`); the orchestrator plugin
  **declares** it under `optional_requires:` in its manifest and resolves it
  with `ctx.services.getOptional`; and `buildOrchestratorForAgent` forwards it
  into `CliChatAgent` as `turnOwnerGuard` — the CLI runtime only, since that is
  the one path where a tool call crosses a process boundary. Among the shipped
  channels only the Teams adapter calls `captureRoutineTurn`, so it is the only
  one that installs a context this guard can find stale.

  **#1086 changed what reaches the guard, not what it refuses.** Channels that
  drive their turn through `CoreApi.handleTurnStream` (in-tree: public API,
  canvas) now carry a routine principal the core installed. That producer uses
  `routineTurnContext.run`, so its value ends with the turn and can never be the
  stale one; and it deliberately does not defer to a context belonging to a
  *different* user. Adapters that call the `chatAgent` capability directly
  (Teams, Telegram, Slack, Discord, WhatsApp as of 2026-09) never reach that
  producer. `enterWith` — i.e. `captureRoutineTurn` — remains the only way to
  leak a principal forward, and Teams remains its only caller; because Teams is
  one of the direct-`chatAgent` adapters, the producer's stale-context
  correction never applies to it, and this guard is still the only defence
  against its staleness. Routine ownership is `(tenant, userId)` with
  channel-native ids and no channel component, so a channel moving onto
  `handleTurnStream` must supply ids that cannot collide with another
  channel's (`key:<uuid>` on the public API).

  **#1086 (via the #1346 mechanism): `manage_routine` is advertised only where a principal exists.** The
  tool is registered with a per-turn `isAvailable` predicate
  (`routineTurnContext.current() !== undefined`), so a direct-`chatAgent` turn
  without a principal no longer sees the tool. This is advertisement only:
  a principal that is present — including a stale `enterWith` one — still
  shows the tool, and this guard still decides the dispatch. The same
  predicate is evaluated by `listDispatchableToolSpecs()`, which also feeds the
  public MCP server's `callableToolNames`; outside a turn the tool is therefore
  neither listed nor callable there, which narrows that surface (the tool
  refused every action there anyway).

  The discussion tools use the same advertisement mechanism via
  `conductorDiscussions.availableHere()`, but this guard does not cover them:
  it protects routines on the CLI path only. `availableHere` reads the same
  `routineTurnContext`, so a stale Teams `enterWith` context can show the
  discussion tools on a later turn, and `startHere` would act on that stale
  conversation. That was already true before #1346 (the tools were always
  offered); the gate neither adds nor removes that exposure.

  **The declaration is part of the mechanism, not bookkeeping.** Both
  `services.get` and `services.getOptional` run `assertServiceGranted`, which
  throws `ServiceNotDeclaredError` for a name in none of `requires:`,
  `optional_requires:` or `provides:`. This resolution sits near the top of
  `activate()`, so the first cut of the wiring — a `get` on an undeclared name —
  threw on every boot, `toolPluginRuntime` recorded an activation failure,
  `chatAgent@1` was never published, and every channel declaring
  `requires: ["chatAgent@^1"]` skipped activation. A guard intended to harden
  one dispatch took chat down on every channel instead. `optional_requires` is
  the correct block, and `getOptional` the matching verb, because a host that
  publishes no such service must keep booting with the pre-#1016 behaviour. The
  legacy allowlist table is explicitly not the remedy: its docblock declares it
  a closed, dated set where a new row is a regression.

  The guard compares the restored context's `userId` against the turn's own;
  both are the same channel-native id written by the same adapter, so they agree
  for a turn that owns its context and disagree exactly when the chain is stale.
  Context present but the turn names no owner ⇒ refuse, that being the stale
  shape; mismatch ⇒ refuse; no context ⇒ pass. When this guard landed, that
  last row was narrower than the obvious phrasing: `manage_routine` refused a
  missing context in `create` and `list` only. #1025 closed the rest, so all
  five actions now resolve context and refuse without it. The reason to pass
  is still that throwing would harden every context-free HTTP turn, this
  guard's job being staleness rather than authorization. The refusal names
  neither principal (it reaches the model) and carries a short correlation ref
  that also appears in the server log, so a user's report can be matched to a
  log line without either side naming anyone.

  Reviewer note, two parts. The wiring is pinned by `buildOrchestrator.test.ts`,
  which asserts the constructed `CliChatAgent` carries the guard — the first
  round shipped a correct guard with no caller, so a test on the guard function
  alone does not cover the risk. And the service name exists three times in
  files that cannot import each other (kernel constant, package-side literal,
  manifest entry), so `routineTurnOwnerGuardGrant.test.ts` ties them together;
  drift there would look exactly like the supported "no provider installed"
  state. `pluginServiceGrantCoverage.test.ts` catches the undeclared half
  repo-wide.
- **A routine id is not an authorization (#1025).** `manage_routine` resolved
  the turn context for `create` and `list` but not for `pause`, `resume` and
  `delete`, which passed a bare `args.id` to a runner whose store filtered on
  `WHERE id = $1` alone. Knowing an id was therefore enough to pause, resume
  or delete any tenant's routine. Ids are uuids and `list` is scoped, so an id
  had to leak rather than be enumerated — obscurity, not authorization.

  Three things changed. The scope is a required, discriminated argument on the
  runner (`{ kind: 'channel-user', tenant, userId }` or `{ kind: 'operator' }`)
  rather than an optional `owner?`, because an optional scope is one a caller
  can forget and forgetting it is how this arose; a cross-tenant operation is
  now a greppable `operator` literal instead of an omission. The predicate
  itself lives in the SQL (`AND tenant = $n AND user_id = $n`), so it cannot
  be raced by a read-then-act caller and cannot be bypassed by a caller that
  never supplied a scope. And a scoped miss raises the same
  `RoutineNotFoundError` as a genuinely absent id, so the error channel is not
  an existence oracle.

  Two neighbours were the same class of gap and are fixed with it. The
  smart-card actions in `integration.ts` are a second door onto the same
  mutations and were equally unscoped — the card carries the id, so a replayed
  payload reached pause/resume/trigger/delete for any row. And
  `triggerRoutineNow` delivers into the routine's *own* `conversationRef`, so
  an unscoped trigger let one principal push messages into another tenant's
  conversation on demand. The operator HTTP router stays deliberately
  cross-tenant, stated once as `OPERATOR_SCOPE`. Precisely: it sits behind
  `requireAuth`, which verifies the session JWT and, for Entra sessions, the
  `ADMIN_ALLOWED_EMAILS` whitelist — it checks neither role nor tenant, so
  the gate is "any valid operator session", not "operators-only" as an
  earlier draft of this entry claimed.

  **The card path takes its principal from the channel, or refuses (#1029).**
  Scoping the smart-card handler from the turn context alone would have broken
  all four buttons in production. The Teams adapter dispatches card clicks
  out-of-band — `handleMessage` takes the routine branch and returns before
  `runOrchestratorTurn`, so `captureRoutineTurn` never fires and the context
  is always absent there. #1029 therefore added an `actor` to the contract
  (the tenant and user of the activity behind the click), but as an interim
  kept a fallback chain: explicit `actor`, then the turn context, then
  UNSCOPED as before #1025. That last step meant a missing principal widened
  rights to operator level, for any adapter that did not send `actor`.

  The fallback chain is gone. `handleRoutineAction` scopes by `actor` and by
  nothing else (`routineCardActor.ts`): an absent actor, a blank tenant or
  user id, or anything that is not a pair of strings is refused with
  `RoutineActorRequiredError` before any row is read, and counted by
  `refusedRoutineActionMetrics` with an error-level log naming the action and
  id — expected to stay at zero. The turn context is not consulted either: on
  an out-of-band path a context can only be one that `enterWith` leaked
  forward from an earlier turn (#1016), which would attribute the click to
  whoever spoke last. Blankness is judged on the trimmed value, but the scope
  carries the values verbatim, because they must equal what
  `captureRoutineTurn` filed the routine under. channel-teams sends `actor`
  since 0.26.1; an older adapter gets the refusal on every card button. The
  contract type keeps `actor` optional so 1.x callers still compile — the
  runtime refusal, not the type, is the protection — and plugin-api 2.0 will
  make it required. The capability ref stays `routinesIntegration@1`.

  `{ kind: 'operator' }` now has exactly one producer, the `requireAuth`-gated
  router in `routes/routines.ts`. `routineOperatorScope.test.ts` walks the
  AST of `src/` and fails on a second object literal of that shape, and pins
  that the router is mounted behind `requireAuth` with no path under it on the
  `publicPaths` list — the list `requireAuth` itself consults before it
  enforces anything.

  The card-path tests deliberately do NOT wrap the call in
  `routineTurnContext.run`, except the one proving a captured context does not
  substitute for `actor`. That wrapper is what made the first #1029 suite pass
  while production would have answered "routines are unavailable in this
  session" on every click.

  One ordering bug surfaced while scoping `delete`: the runner unregistered
  the scheduler *before* deleting, so a cross-tenant id silently disarmed
  someone else's cron while the row survived — a routine that still looks
  active in `list` and never fires again, which is harder to notice than a
  deleted row. Unregistration now happens only after the scoped delete
  reports a row was removed.

  Reviewer note: the layer tests stub the store, so they prove the callers
  *pass* a scope, not that the store *uses* it. Measured — with the SQL
  predicate removed from both statements, all 21 layer tests stayed green.
  `routineScoping.test.ts` therefore also drives the real `RoutineStore`
  against a recording pool and follows each `$n` the SQL names into its bound
  value, which is what makes a dropped predicate fail. Planted-omission
  results across `routineScoping.test.ts` and `routineOperatorScope.test.ts`
  (re-measured when the card fallback was removed): tool scope replaced by
  operator 5 red (four behavioural, plus the one-producer scan), store
  predicate dropped 2 red, delete ordering flipped 2 red, card fallback chain
  restored 7 red.
- **Web routine delivery writes into an unowned chat (#1071, accepted gap).**
  A routine created from the browser chat delivers its runs into the chat
  named by the creating turn: `conversationRef.sessionId` is the `sessionId`
  of that authenticated `/api/chat` request, taken from the request body and
  checked only for syntax (`validateConversationRef`), not for existence or
  ownership. Chat sessions have no per-user owner anywhere in the codebase —
  `GET /api/chat/sessions` lists every session to every authenticated user,
  and `PUT`/`DELETE` and chat turns accept any id — so this is not a new
  class of access. What #1071 adds is its *shape*: user A, knowing user B's
  chat id, can create a routine that writes into B's chat on a schedule,
  under the server-trusted "Scheduled routine" badge (the `proactive` marker
  is kept only from the server copy, so B cannot tell it from a routine of
  B's own), and B can neither see, pause nor delete that routine, because
  routine management is owner-scoped (#1025, above). The principal side is
  unchanged: identity comes from the session only, `canTargetOthers` stays
  `false`, the #1016 turn-owner guard applies, and the target never comes
  from model or tool input. Accepted for #1071 because closing it needs an
  owner model for chat sessions, which is a separate change. Follow-up
  (handoff §13, "Web-Routine-Zustellung"): stamp an owner on each chat
  session and check it in `GET`/`PUT`/`DELETE` and in
  `validateConversationRef`; have `validateConversationRef` check that the
  chat exists. (A routine whose chat was deleted is paused on its next fire,
  before the agent turn runs — `ProactiveTargetGoneError`.)
  **Closed by #1762 (ADR-0180):** a chat belongs to the account that created
  it, and a turn with another account's `sessionId` answers 404 before any
  agent runs, so a routine can only be created in, and deliver into, the
  creator's own chat.
- **Only advertised tools are dispatchable (#1015).** `tools/call` used to
  forward any name into `dispatch()`. The dispatchable set is wider than the
  advertised one — handler-only registrations stay dispatchable but
  unadvertised, and readiness-gated tools are filtered out of the advertised
  list — and since the CLI runs with `--allowedTools mcp__idaria__*`, which
  pre-approves the whole namespace, this handler is the only place that can
  tell them apart. It now rejects an unadvertised name with
  `McpError(MethodNotFound)` before dispatching.
- **Teardown cannot hang a turn (#1015).** The child is killed *before*
  `server.stop()` is awaited, and `stop()` calls `closeAllConnections()` before
  `close()` under a 2s race. Previously `stop()` was awaited first and only
  called `close()`, which waits for live connections: on an abort path the
  child was still running and holding a keep-alive socket, so the await could
  block indefinitely, the kill escalation never ran, and the turn hung holding
  its semaphore permit while a bearer-gated server kept listening.

## 3b. Agent sandbox containers: resource ceilings (#576, #581)

The `execute` tool (#576) runs agent-issued shell commands in a long-lived
Docker container per scope, and `publish` (#581) runs agent-written apps in a
container per version. Both are off by default (`sandbox_execute_enabled`,
`sandbox_publish_enabled`). `profile.egress: false` already becomes
`--network none`. `AgentComputerProfile.maxRunSeconds` bounds one `run()` call
only: its `timeout` kills the wrapper shell, not processes the command left
running in the container. Before this section existed nothing else bounded the
container, so a fork bomb or a runaway allocation competed with the middleware
for the same host.

Every `docker run` for agent code now carries three ceilings:

| Flag | Default | Setup field (orchestrator) | Env variable |
|---|---|---|---|
| `--memory` and `--memory-swap` (same value) | 512 MiB | `sandbox_memory_mb` | `IDARIA_SANDBOX_MEMORY_MB` |
| `--cpus` | 1 | `sandbox_cpus` | `IDARIA_SANDBOX_CPUS` |
| `--pids-limit` | 256 | `sandbox_pids_limit` | `IDARIA_SANDBOX_PIDS_LIMIT` |

- **Resolution per field:** setup field, then env variable, then default
  (`readSandboxResourceLimits()` in the orchestrator's `sandboxLimitsConfig.ts`
  over `resolveSandboxResourceLimits()` in `@idaria/sandbox`). `plugin.ts`
  reads the values once, passes them to both Docker paths and logs the
  effective limits at boot.
- **Fail-closed, no "unlimited".** Docker reads `0` as "no limit" for all three
  flags, and it also starts some positive values with no limit and no error:
  `--cpus` below 0.00001 truncates to a CFS quota of 0, which runc writes as
  `cpu.max max`; `--cpus 1e64` overflows the CLI's int64 nano-CPU count and
  wraps to 0; `--memory` from 2^43 MiB, or rendered as `1e+21m`, overflows
  int64 and is recorded as no limit on arm64. So a value only counts inside
  its field's range (`SANDBOX_RESOURCE_LIMIT_BOUNDS` in `resourceLimits.ts`):
  - memory: a whole number of MiB from 6 (Docker refuses less) to 1048576,
    i.e. 1 TiB, far below the overflow;
  - CPUs: 0.01 (the smallest quota the kernel accepts) to 1024, which only
    keeps the value finite, since Docker refuses more CPUs than the host has;
  - PIDs: a whole number from 1 to 4194304, the most the kernel's `pids.max`
    takes (`PID_MAX_LIMIT`).

  Anything else (0, negative, out of range, empty, junk) counts as unset and
  falls through to the next source, and every accepted value renders as plain
  digits, never in exponent notation. `dockerResourceLimitArgs()` re-validates
  its input, so a hand-built `{ memoryMb: 0 }` or `{ cpus: 1e-7 }` cannot
  reach argv either. A value in range that Docker still refuses (more CPUs
  than the host has, a CPU value with more than nine decimals) makes
  `docker run` fail, which is closed as well.
- **Swap is capped at the memory limit.** With `--memory` alone Docker allows
  the same amount again as swap, so "512 MiB" would have meant up to 1 GiB. It
  also makes raising the limit work: `docker update` refuses a `--memory` above
  a swap ceiling that is not updated in the same call.
- **Existing containers.** Limits are fixed at `docker run`. When a persistent
  sandbox is re-attached, the backend first runs `docker update` with the
  current limits, then checks them (next bullet), then runs `docker start`.
  That covers containers created before the limits existed and containers
  created under different values.
- **A sandbox container runs nothing until its limits are in force.** After
  `docker run`, and after the `docker update` of a re-attach, the backend reads
  the container's `docker inspect` `.HostConfig` and compares it with the
  required values (`resourceLimitsNotInForce()` in `resourceLimits.ts`):
  `Memory` and `MemorySwap` against the memory ceiling, the CPU share from
  `NanoCpus` (or, when that is unset, `CpuQuota` over `CpuPeriod`) and
  `PidsLimit`. A missing value (absent, `null`, `0` or `-1`) or a looser one
  fails the check, a stricter one passes. A failed `docker update`, a failed or
  unreadable `docker inspect`, or a failed check makes `provision()` throw, so
  the `execute` and `publish` tools return an error and run nothing:
  - an existing container is stopped (`docker stop -t 0`, so nothing left
    running in it keeps going) and kept. The backend refuses rather than
    creating a replacement, because the container's own filesystem is the
    scope's durable workspace (there is no volume) and a replacement would
    silently discard what the agent installed and wrote there. The refusal is
    not cached: the next request tries the update again on the stopped
    container, and removing the container (`docker rm -f <name>`) gives the
    scope a new one with the limits;
  - a container the call just created holds nothing yet and is removed
    (`docker rm -f`); a replacement would meet the same daemon.

  The log line (`[sandbox] container '<name>' runs nothing: …`) and the error
  name the container and each missing limit with its numbers, never Docker's
  output.
- **Published apps are not checked yet.** Publish containers are immutable per
  version and never re-created, so one that predates the limits runs without
  them until a new version replaces it, and `DockerPublishRuntime.deploy` does
  not read `docker inspect` after its `docker run`.
- **One builder.** Both `docker run` sites (`DockerSandboxBackend.runContainer`,
  `DockerPublishRuntime.deploy`) and the update path take their flags from
  `dockerResourceLimitArgs()`.
- **Host caveat.** On a host whose kernel lacks one of the cgroup controllers,
  `docker run` prints a warning and starts the container without that limit
  (exit 0), so an argv assertion cannot notice. The sandbox backend's
  `docker inspect` check catches it and refuses to run there; a publish
  container still starts without that limit. The real-Docker test tier
  (`SANDBOX_DOCKER_TEST=1`) checks `docker inspect`, reads the enforced CPU
  quota from `cpu.max` (cgroup v2) and checks that a 700 MB allocation is
  killed; run it once on any new host type.

Tests: `middleware/test/sandbox/resourceLimits.test.ts` (ranges, fallback
order, argv, the in-force check), `middleware/test/sandbox/dockerSandboxLimits.test.ts`
(stub tier for argv, the update-inspect-start order and every refusal, real
tier for what the daemon and the kernel applied, including out-of-range
values, and for a container the daemon cannot update),
`middleware/test/sandbox/sandboxLimitsConfig.test.ts` and
`middleware/test/publish/dockerPublishRuntime.test.ts`.

## 4. Plugin install surface

Apart from the bundled plugins that ship inside the image, a plugin is installed
as a ZIP package: uploaded through the operator UI, produced by the Builder, or
downloaded from a registry configured in `REGISTRY_URLS`. Nothing is discovered
from a public package manager. Integrity rests on SHA-256 pinning, and there is
**no publisher signature and no trust root**:

- **Registry downloads.** `RegistryClient.fetchPackage`
  (`src/plugins/registryClient.ts`) checks the downloaded bytes against the
  SHA-256 the registry's index lists (`registry.sha256_mismatch`), fetches only
  from the registry's own host and port (`registry.host_mismatch`) and follows
  no redirect. The index comes from the same registry, so the hash proves the
  bytes are the ones that registry publishes, nothing about who built them.
  Downloads are pinned to the registry's host and port, not its scheme
  (`assertHostPinned` compares `URL.host`). The client accepts an `http://`
  registry, whose index and hashes then travel in clear, and an `https://`
  registry's index can list an `http://` download URL on the same host, which
  is then fetched in clear with the registry's bearer token attached when one
  is configured. Configure `https://` and make sure the index lists `https://`
  download URLs. Pinning the whole origin is open
  (`middleware-agent-handoff.md` §13).
- **Uploads and Builder installs.** `PackageUploadService`
  (`src/plugins/packageUploadService.ts`) hashes the ZIP at ingest. The hash names the package and keys the scan
  verdict below; nothing compares it with a published value, and the service
  lists a remote signature check as out of scope.
- **Archive extraction.** Every ingest unpacks the ZIP through
  `extractZipToDir` (`src/plugins/zipExtractor.ts`) into a staging directory:
  no entry may resolve outside it (`..` segments, absolute paths — checked by
  yauzl while reading the central directory and again by the extractor), no
  symlinks, an extension allowlist, an entry-count cap and per-file and total
  size caps. Every refusal is a `zip.*` code the routes answer with 4xx
  (`zip.path_escape` names the offending entry); since #1488 that includes
  yauzl's own entry-name refusals, which used to escape as a 500. Whether the
  upload is a ZIP at all is decided by its bytes, not by the multipart
  content-type or file name the client declares (#1489): there is no
  mimetype gate, and anything that is not a ZIP is `zip.invalid` (422).
- **No signature anywhere.** The catalog reports `signed: false` and
  `signed_by: null` for every plugin (`manifestLoader.ts`, `routes/store.ts`),
  whatever the manifest says, and the store page shows "unsigned". What the
  operator trusts is the registry and the ZIP they chose. Publisher-signed
  packages are a roadmap item (`middleware-agent-handoff.md` §13).

This keeps the supply chain explicit:

- The operator chooses which artefacts run.
- A plugin manifest declares its `permissions` (memory, graph, network,
  filesystem). The runtime gates its `PluginContext` accessors (`ctx.http`,
  `ctx.memory`, the scratch directory, …) on that declaration
  (`src/platform/pluginContext.ts`). A plugin runs as trusted JavaScript in the
  middleware process, so the declaration does not sandbox the global `fetch`,
  `node:fs` or any other Node API.
- A plugin's `depends_on` is a soft contract, not an automatic install
  trigger.
- Optionally (issue #453), every ingested package — direct upload, hub
  install, Builder install — is statically scanned by an NVIDIA
  SkillSpector sidecar (`SKILLSPECTOR_URL`, deterministic `--no-llm` mode,
  no outbound calls; the scanner dependency is pinned to an exact upstream
  commit SHA — pin-bump procedure in the sidecar README). The scan is
  **advisory-only in v1**: it runs fire-and-forget after a successful
  ingest, its verdict (severity + findings, cached by ZIP sha256 + scanner
  version in `plugin_verdicts`, migration 0021) decorates the store detail
  page, and a scanner outage degrades to a `scan_failed` verdict — never a
  failed install. With `SKILLSPECTOR_URL` unset no scan is scheduled and no
  verdict row is written. The result pipeline is **fail-closed**: only
  SkillSpector's positively-verified report schema counts as a scan; an
  unrecognized schema is recorded as `scan_failed`, never as a
  `no_signals` all-clear. Entry-point coverage is fail-closed too: upload
  validation rejects a `lifecycle.entry` that resolves below
  `node_modules` or a hidden directory (`package.entry_unscannable` —
  the scanner's directory walk skips those, so the runtime would execute
  code the scan never saw), and as defense in depth the scanner
  force-includes the manifest's entry file in the scan payload when the
  walk skipped it, recording `scan_failed` when coverage cannot be
  guaranteed. Operator acknowledgements persist
  `ack_by`/`ack_at`/`ack_severity` for audit and are cleared automatically
  when a later re-scan worsens the verdict beyond the acked severity;
  turning the verdict into a hard install block is deferred until idaria
  has a role model (same policy gap as skill-verdict suppression, see
  `agentBuilder.ts`).
- Installed plugin code never comes from npm at runtime. A package may bundle
  its own `node_modules`. Whatever it does not bundle, its peer dependencies and
  `@idaria/plugin-api` included, resolves from the image's `node_modules`
  through a link at the packages root (`ensureHostNodeModulesLink`,
  `src/plugins/uploadedPackageStore.ts`), so the ZIP's hash covers only what
  the ZIP contains. A Builder ZIP bundles no `node_modules` at all (the
  boilerplate's `scripts/build-zip.mjs`). idaria itself runs npm, or code that
  npm installed, in these places, none of which installs a plugin:
  - The Builder's build template (`ensureBuildTemplate`,
    `src/plugins/builder/buildTemplate.ts`) installs the boilerplate's
    dependencies plus `BUILD_TIME_ONLY_DEPS` by semver range, without a
    lockfile, under the data directory on first boot and whenever that list
    changes. A Builder preview loads the draft plugin in-process against that
    template's `node_modules` (`src/plugins/builder/previewRuntime.ts`), so
    those packages run inside the middleware during a preview, and every
    Builder build runs `npx tsc` from the template (`scripts/build-zip.mjs`).
  - The operator-triggered vendor-CLI install
    (`src/platform/cliInstallService.ts`) installs a package whose name comes
    from a fixed allowlist.
  - An MCP server whose start command uses `npx`. The MCP catalog
    (`src/services/mcpRegistryClient.ts`) writes `npx -y -- <package>` for a
    server published on npm when the operator imports it, and the stdio
    transport runs that command whenever idaria connects to the server, so npm
    resolves the package at that moment.
- Write confirmation is a connector feature. The preview, confirm and draft flow
  of ADR-0005 runs in the write-capable connector plugins that implement it; the
  core inserts no confirmation step before a tool runs. The core's write
  contract, `writeCapabilities` (`@idaria/plugin-api`), adds none either, and a
  write tool without the annotation counts as read-only. On the public MCP
  endpoint, a caller-supplied idempotency key gives a declared write tool
  process-local deduplication while its record is cached (15 minutes,
  `DEFAULT_IDEMPOTENCY_TTL_MS`; eviction target 1,000 records,
  `DEFAULT_IDEMPOTENCY_MAX_ENTRIES`, and a call still running inside its window
  is never evicted, so the store can briefly hold more; a failed call is not
  cached), and the MCP client makes a single attempt for that call
  (`toolIdempotency.ts`, `ToolDispatchService`). A restart, a second instance
  or an expired or evicted record executes the write again, so the key is a
  retry-safety mitigation and does not make a write run at most once
  (`src/mcp/README.md`, Idempotency). Without a key, the MCP client re-sends
  a call whose answer was lost (timeout, dropped connection, HTTP 5xx) only
  when its server declares the tool `readOnlyHint` or `idempotentHint`, or
  when the server provably never ran it (failed connect, session 404); any
  other such call returns "outcome unknown" (ADR-0205). On the chat path a
  verifier re-entry replays every external call the first run recorded and
  executes none of them again (a sub-agent whose data the shield interned runs
  again, with its own calls replayed, §7c). A server that wrongly declares a
  write tool idempotent can still get it twice.
- MCP delegation (ADR-0206). A `per_user` OAuth-protected server receives no
  request at all from a caller without a user identity (`blockedReason`); a
  server without OAuth has no per-user credential and is called as before.
  Routines record the creating turn's MCP identity (session OAuth key or
  attested channel identity, never a client header) in `routines.mcp_user_key`
  and act as their owner, also when an operator fires one by hand. Unattended
  callers (workflows, routines, triggers) never start an OAuth flow and never
  park an input request; they get a typed `auth_required` / `input_required`
  failure.
- MCP `service` delegation (one authorization for every caller of a server) is
  switched on only with an explicit confirmation and is written to the admin
  audit (`mcp_server.delegation_change`, ADR-0208). Reading a server's OAuth
  status never registers a client at the provider; an automatically acquired
  client and its vault secret are removed with the last server of its issuer.
  Binary MCP content never reaches a model as base64 text, and a result the
  shield does not intern is capped at the shield's intern size (ADR-0207).
  Conductor human steps treat an absent or malformed response as approval
  unless the step sets `human.strictApproval` (§7a); an EXPLICIT rejection
  never advances on an unguarded transition in either mode (#1698, §7a).

### The agent/plugin boundary, the model gateway and the plugin network sandbox (spec 2042 §5.10, ADR-0014/0017)

Only agents are actors. These rules hold for every plugin and are enforced
since the contract step (S3b). The expand step before it (S3a) only logged a
model call outside any context, a raw model service handed to a plugin and a
request outside a plugin's network permission, so the live instance kept
working while the plugin release train moved the packages; there is no
`observe` mode any more (`MODEL_GATEWAY_MODE` and `PLUGIN_EGRESS_MODE` are
not read).

- **No persona at ingest.** `checkPluginBoundary`
  (`src/plugins/pluginBoundary.ts`) refuses a manifest with a persona,
  speaker, personality or system prompt of its own, a `prompt_partial`
  skill or an `AGENT.md` outside an agent template
  (`422 package.persona_declared`), and every package of the retired kinds
  `agent` and `extension`, also as the update of a package installed under
  that kind (`422 package.retired_kind`, `422 install.retired_kind`). An
  installed `extension` keeps running as a system module until it is
  replaced. The kernel has no runtime for kind `agent` (S3c): an installed
  agent plugin starts no code, is recorded `errored` with the code
  `kind_retired` at boot and on every reactivation or update
  (`src/plugins/retiredAgentPlugins.ts`), and is no capability plugin, so it
  cannot be granted. An update
  that makes a plugin a system module needs the explicit confirmation of a
  fresh install (`becomes_system_module`). Agent templates
  (`agent_templates:`, `src/plugins/agentTemplateManifest.ts`) are inactive
  data, read strictly; the admin API only serves them as a prefill and
  creates and grants nothing.
- **Every model call in one execution context.** The gate every provider
  adapter passes (`admitModelCall(operation)`) sees the context around the
  call (agent turn, execution scope, inbound processing, operator job,
  maintenance run) and refuses a call outside any context, operations the
  context does not allow, past deadlines, cancels and kill switches.
  `decisionModel@1` (Jev) passes the gate as `complete` in its caller's
  context. Embedding and transcription services are held only behind the gate
  (`src/platform/modelGatewayServices.ts`). A channel plugin's
  `transcribeFile` runs as inbound processing set by the kernel, never by
  the plugin. The call sites and their contexts: `docs/model-gateway-call-sites.md`.
- **No raw model service for a plugin.** `anthropicClient`, `llm` and
  `llmProviderPool` are refused to every plugin except `model` plugins and
  the kernel's own bundled system modules (`rawModelServiceAccess`,
  `src/platform/pluginServiceGrants.ts`). Other plugins reach models through
  `ctx.llm`, in their caller's context; an archetype plugin's `ctx.llm` works
  only inside an execution scope.
- **A removed model provider receives no further request** (#1815, #1817,
  ADR-0194). When the registration of a gated model service
  (`embeddingClient`, `transcription`, `decisionModel`) is disposed —
  uninstall, deactivation, reactivation, switch, or the dispose of a
  `replace()` wrapper — the kernel marks that wrapper withdrawn
  (`withdrawModelService`, `src/platform/modelGatewayServices.ts`). Every
  later model call through a reference someone still holds rejects with
  `ModelServiceWithdrawnError` and never reaches the adapter, whatever the
  adapter's own `close()` does (an OpenAI-compatible client keeps its key and
  base URL). The consumers resolve the service per call, so the refusal only
  shows when a new consumer captures one; the knowledge-graph gate withdraws
  its approved client the moment the registry stops publishing it. Gap:
  a per-caller factory registration is a function and cannot be marked; no
  model service is registered that way.
- **One agent's envelope for a system module.** `agentEnvelope@1`
  (`src/platform/agentEnvelopeService.ts`) resolves an agent by `agents.id`
  to its own chat agent: a lookup in the live agent registry, no model, no
  routing. An unknown, disabled or unbuilt agent has no envelope, and no
  other agent is returned in its place. Only system modules get it (the
  canvas presentation helper `@idaria/ui-orchestrator`).
- **The canvas helper is reached only after the check.** The dispatcher
  resolves an addressed turn (`resolveAgent`: enabled, available to this
  sender here) first; only a `bound` agent is handed to the channel's
  `dispatch_service` with `ChatTurnInput.agentId`, which the dispatcher sets
  itself (channel metadata is never read as that field). A refused agent, a
  `/agent` command and a turn the resolver cannot address never reach the
  helper, and a structured canvas turn (`canvasRefresh`, `action`, empty text)
  is never run as a model turn at an agent.
- **The agent list of a channel is the route's list.** `agentDirectory@1`
  (`src/platform/agentDirectoryService.ts`) is given to `channel` plugins only
  and answers the function behind `GET /api/v1/agents/directory`; it lists,
  never authorises.
- **A system module's own model loop goes through the kernel.** The dev
  platform's coding jobs run the Claude CLI in a container against the
  module's Anthropic-compatible proxy. The proxy holds no provider key: it
  opens an operator job (`operatorJobs@1`) and forwards each request through
  `modelPassthrough@1`, which adds the instance's credentials, forwards only
  four protocol headers, admits the call in the job's context and hands the
  response back with auth-like headers dropped and the key scrubbed from
  the body (also across stream chunks). Both
  services are given only to `system-module` plugins, and a job object is
  valid only for the plugin the kernel issued it to.
- **Network sandbox** (`src/platform/pluginEgressGuard.ts`). `ctx.http` has
  always enforced the allow-list, but the global `fetch` and `node:http(s)`
  were reachable past it. The guard sits on those entries and attributes a
  request to the plugin whose code made it, read from the call stack: the
  innermost frame that is neither Node's nor a kernel dependency. A frame in
  an installed package's directory (its code or its own `node_modules`)
  makes it that plugin's; kernel code acting on a plugin's behalf (`ctx.http`,
  `ctx.llm`, kernel services) stays the kernel's. The request must be
  covered by the plugin's effective permission (the same resolution as
  `ctx.http`: manifest hosts, `$config.*` hosts, the operator's hosts in
  `allowlist` mode, any public host in `public-web` with literal private
  addresses refused), and **model provider endpoints** (the provider
  catalog's base URLs and the literal hosts of model plugins) are refused to
  every plugin that is not a model plugin, before any allow-list entry.
  A request that fails the check is refused (`PluginEgressRefusedError`)
  and counted once per plugin, host and reason. A fault of the guard itself
  lets the request through, so it never takes the kernel's own network down.
  `GET /api/v1/admin/model-gateway` lists what the gateway and the guard
  refused since boot.
- **Builder previews** (`src/platform/previewEgressRoots.ts`, ADR-0017) are
  guarded the same way: while a preview is open its extract is a root of its
  own (`preview:<agentId>#n`, never the installed plugin's id) with the draft
  manifest's `permissions.network.outbound` hosts, `public-web` only for a
  `web_scanner` draft in that audit mode, and never a model plugin. Code
  anywhere else under the previews directory (a closed preview whose timers
  still run, a stale extract) has no network at all. `$config.*` hosts of a
  draft manifest are not resolved in preview.

Residual risks of the sandbox (in-process, a policy, not a boundary against
hostile code): a plugin that imports its own `undici` or opens sockets with
`node:net`/`node:tls` directly is not seen (integration-odoo does so with
`ODOO_INSECURE_TLS=true`: byte5ai/idaria-integration-odoo#10); the DNS-rebinding check runs
only in `ctx.http`'s guarded dispatcher; bundled packages (system modules,
built-in adapters) count as kernel code; a model server on a local or
private host (a local Ollama) is not a model endpoint, because the host is
shared with every other local service; a plugin that hands the kernel a
bare `fetch` reference to call for it is not seen. A plugin can also patch
the guard away, like any in-process check.

### Plugin Builder preview: no service right the draft lacks (criterion 37)

A preview reads kernel services through to the live registry so a draft can
be tested against an installed integration. It used to do so ungated. Now
`plugins/builder/previewServices.ts` applies the gates of an installed plugin,
judged by the draft's own manifest: only declared capabilities (and of a
versioned name only the declared major), never a pool-shaped capability, never
a raw model client or provider pool (whatever kind the draft claims), and
resolved as the draft plugin. A manifest that cannot be read declares nothing.

### Recipient grants: where a proactive message may go (criterion 24)

A trigger posts into the conversation it was created in, or into a target an
operator granted the agent (`agent_recipient_grants`). The agent names a
target only by grant id, so no model-made delivery reference reaches a
sender; the grant is re-checked at every send and its stored reference is
used. The discretion check runs against the target's readers read from the
channel roster at send time; an unknown roster closes the room.

### Plugin-borne workflow templates (#478)

Plugins may contribute Conductor workflow templates, and the capability is
deliberately data-only:

- **Templates are data, never code.** A plugin declares TemplateManifest
  JSON files under `permissions.templates` (package-relative paths). That
  declaration is the entire capability: there is no runtime template API
  (`pluginContext.ts` gains no `ctx.templates`), nothing from these files is
  ever executed, and no registration endpoint exists — the only ingestion
  path is the plugin package itself.
- **Fail-closed install gate** (`src/plugins/pluginTemplates.ts`, invoked by
  `InstallService.configure()` before any persistent write): `.json` files
  only; the declared path must resolve inside the package root *after
  symlink unwrapping* (a confined-looking path whose file symlinks outside
  the package is rejected); the template id must be namespaced
  `plugin:<pluginId>:<name>` so a plugin can never shadow a bundled or
  user template id; the manifest must pass
  `checkTemplateManifest({ strict: true })` — undeclared concrete refs
  (agents/actions/roles/events/channels) are rejected as
  confusion/exfiltration vectors pointing at install-local entities — and
  every cron trigger value must pass `isValidCron`. Any violation fails the
  install with `install.template_invalid` and the per-template findings.
- **Read-only in the catalog.** Accepted manifests register as
  `source: 'plugin'` entries in the Conductor's composite template catalog;
  PUT/DELETE/submit/approve refuse them (403), and they are unregistered on
  uninstall. Boot re-registers templates of already-installed plugins
  fail-open per template (the fail-closed gate already ran at install time;
  a template problem must not brick boot).
- **Instantiation stays gated.** Plugin templates run through the same
  resolve/instantiate path as every other template, including live
  `KnownRefs` validation — a template referencing entities this install
  lacks fails visibly at mapping time, never silently.

### `ctx.tools.invoke('memory')` runs in the caller's own scope (#909)

`ctx.tools.invoke(name, input)` dispatches straight to a `NativeToolRegistry`
handler and bypasses the per-turn dispatch hooks (privacy guard, telemetry).
For `memory` that handler belongs to the memory provider and is bound to the
undecorated root store, so before #909 any activated plugin could read, write,
rename and delete every Agent's and every plugin's memory, with or without
`permissions.memory`. `invoke('memory', …)` therefore never reaches the
registry handler (`src/platform/pluginContext.ts`):

- A plugin whose manifest declares no `permissions.memory` (no non-empty
  `reads`/`writes`) gets a `ToolInvokePermissionError`. The call is denied,
  not narrowed.
- If no memory store is published, the call throws `'memory' is unavailable`.
  It never falls back to the root-bound handler.
- Otherwise the kernel runs its own `MemoryToolHandler` over
  `createPluginMemoryToolStore` (`src/platform/memoryAccessor.ts`). In that
  view `/memories` is the plugin's `ctx.memory` scope,
  `/memories/orchestrators/<agentSlug>/plugins/<pluginId>/`, with the slug
  read from the turn context on every call (`default` outside a turn). Both
  views share `pluginMemoryScope()` and `normalizeRelPath()`, so they cannot
  disagree. Paths outside `/memories`, `..` and NUL bytes are refused before
  any store call, and store entries outside the scope throw instead of
  leaking. The pre-isolation `/memories/agents/<pluginId>/` tree is a
  read-only fallback for the default Agent only.
- The scope is a string prefix, and every store must treat it literally.
  `PostgresMemoryStore` escapes `%`, `_` and `\` in its `LIKE` prefix scans.
  Plugin ids may contain `_`, and an unescaped `_` would let `@omadi_/x` match
  `@idaria/x`'s tree on a directory rename or delete.
- Only `memory` is routed; every other tool name keeps the registry dispatch.
  A new native tool bound to shared or unscoped state must be routed or denied
  the same way before it is registered.

### The audience floor is on by default (#2048)

Since #2048 every deployment enforces the audience floor (#575) unless the
operator sets `AUDIENCE_FLOOR_ENABLED=false`. The default answer to "what may a
person do" is the member baseline (`MemberBaselineGrantStore`): `tool:*`,
recall and attachment reads for every person resolved to a `user:` principal.
That is never more than the agent itself may do — the floor is only consulted
for tools the agent holds (INV-8) — and explicit prohibitions beat it.

What closes a room, deliberately: a group in a channel without a participant
list, a roster that cannot be read, a participant who cannot be resolved, a 1:1
whose owner cannot be resolved. Turns with no channel and no owner (schedules,
Conductor steps) have no reader, so the floor does not apply; they stay bounded
by the agent's own grants. Known gap: a channel roster that lists only part of
the members (Telegram administrators) still bounds the room by the listed part;
member-scoped memory (`completeRoster`) is stricter.

### Context memory: what a turn may recall (`enforce-strict`, `members`)

Per-agent switch `agents.context_memory`. Two modes put a boundary around
**everything** a turn can read from conversation memory, not just the memory
tree:

| Mode | Boundary | Unknown case |
|---|---|---|
| `enforce-strict` | the turn's own conversation (graph scope) | no conversation scope → nothing |
| `members` | knowledge of this agent whose `owners` include everyone present (audience ⊆ owners) | room not known (incomplete roster, unresolved member) → nothing, and the turn is owned by nobody |

The surfaces that boundary must cover, and how each one does:

- **Memory tree:** the binder's scope. A context turn gets `ro:core-notes`, so
  the flat transcript trees (`/memories/sessions/`, `chat-sessions/`) are
  unreadable. Under `members`, `MemoryBinder.forAudience` replaces the
  channel/team/user tiers, which are shared with whoever joins a chat later:
  - The room's owner set gets one writable tier (`members:<key>:*`).
  - Larger owner sets that include everyone present are `ro:members:<key>:*`,
    exposed as `/memories/~g-<key>/`.
  - An unknown room gets no tier.
  - The owner lists live in `members-index/`, outside every grant. An entry
    whose owners do not hash to its key is ignored.
  - A binder failure leaves the turn without a memory tool, never with the
    channel tier.
- **Automatic recall:** `retrievePriorContext` → `ContextRetriever` uses
  `restrictToScope` or `audienceOwners` on every turn leg, the tail included.
  Plans, processes and the session briefing carry no owners, so they are
  skipped.
- **`query_knowledge_graph` (in-process):** a per-turn view on all six
  queries.
- **`query_knowledge_graph` (registered handler):** this is the handler the
  subscription-CLI path dispatches through, and it knows no turn. For an agent
  in either mode it sees nothing. So does an in-process turn that carries no
  isolation (context-free: web, API).
- **Plugin `KnowledgeGraphAccessor`:** `searchTurns` and
  `findEntityCapturedTurns` read the turn's `graphReadScope` holder and search
  inside it. With no boundary set (outside a turn, or before the turn's
  boundary is bound) they throw `GraphServiceRefusedError` (ADR-0044).
- **Plugin services (ADR-0044):** `ctx.services.get('knowledgeGraph' |
  'processMemory' | 'memoryStore')` hands a plugin a bounded form
  (`boundedGraphServices.ts`). Turn, session, neighbour, plan and process
  reads follow the turn's boundary and are refused outside a turn; methods
  across users or agents are kernel-only; `findEntities` in a context-bound
  turn keeps synced master data and entities a visible turn captured; the
  private `/memories` trees (`orchestrators`, `contexts`, `sessions`,
  `chat-sessions`, `_plugin-trees`) and loose root files are never reachable,
  `core` and the `_*` trees are read-only, and a plugin reads and changes only
  the top-level trees its manifest declares (`permissions.memory.trees`) and
  owns: the first plugin to use a tree owns it, recorded in
  `/memories/_plugin-trees/<tree>.json`; `pairings` stays channel-telegram's
  through a dated legacy row (ADR-0256, #2232); plan reads and writes reach only the turn's own
  conversation, process writes only this agent's scopes, entity and fact
  writes only the plugin's declared `graph.entity_systems` (ADR-0167;
  a plugin that declares none writes no entity or fact, ADR-0169, #2244;
  `odoo`/`confluence` are declared like any system, so any plugin may declare
  them and the operator is the bound: the store detail page lists the declared
  systems and flags one an installed plugin already declares, #2245; the kernel's own node namespaces are refused for everyone), and only a
  boundary implementer may `replace` these services. `topicClustering@1`
  is kernel-only for plugins: its reads take any viewer id, and `recluster`
  rebuilds every account's topics. Only the
  bundled providers and boundary implementers (`orchestrator`,
  `orchestrator-extras`) hold the raw services. The recall and curation
  services (`contextRetriever`, `sessionBriefing`, `palaiaExcerpt`, the
  `bulk*` review services, `inconsistencyDetector`, `mergeCandidateDetector`,
  `nudgeProviders`, `graphLifecycle`) resolve only
  for those implementers; `entityRefBus@1` is publish-only for every other
  plugin (ADR-0257, #2231). `graphPool` stays an operator-granted SQL
  capability (C7); for a plugin that is not bundled every statement on the
  borrowed pool passes `sqlTableGuard.ts` first: a statement naming a kernel
  table (`kernelSqlRelations.ts`, checked against every kernel migration by a
  test) is refused, as are dollar-quoted bodies, `DO`, `CREATE FUNCTION`,
  SQL-text functions, `standard_conforming_strings`/`set_config`, `pg_stats`,
  `LISTEN`/`NOTIFY`, submittables and another plugin's `plg_` namespace; a
  query config is copied before it runs, and the pool's listeners, `options`
  and internals are hidden from `get` and reflection (ADR-0255, #2230).
  Residuals: the guard reads names, not meaning (unlisted extension
  functions); and it does not contain a hostile in-process upload, which can
  read the connection string from its environment — the operator's grant
  stays the bound.
- **Curated memory:** under `members`, `acl_owners ⊇ audience`, or an
  operator-authored row. "Operator-authored" means `manually_authored` and a
  `created_by` that is not `auto:…`, because T3 durable auto-promotion sets
  `manually_authored` too. `teamVisibility` does not widen the rule.
  Under `enforce-strict` every curated-memory leg (memory, excerpts and
  durable knowledge) gets `sharedOnly`: only `team` / `public` rows, never
  one participant's private or `shared:<x>` memory (#2205).
- **`off` / `enforce` (#2204):** no turn reads the whole tenant graph. The
  in-turn `query_knowledge_graph` and a plugin's `searchTurns` /
  `findEntityCapturedTurns` see this agent's turns the turn's user sent
  (`agentScopePrefix` + `userId`, `getSession(scope, { userId })`), plus the
  turn's own conversation in full. A turn without a user sees nothing; the
  registered (CLI-path) handler knows no turn and sees nothing in every mode.
- **Graph walks (#2208, #1825):** a plugin's `getNeighbors` and the `kg_graph` /
  `kg_insert` walk sent to the client keep only nodes the turn may see
  (`graphNodeAccess.ts`): turns and sessions through the same boundary as the
  graph tool, memories by the recall ACL of the mode, entities, plans and facts
  only where their turns or agent allow, a User node only the viewer's own.
  The walk never passes through a node it may not show, so another person's
  User node no longer leads to their other chats. Outside a turn with a graph
  boundary there is no walk, and a plugin's `getNeighbors` is refused.
- **Process tools (#2207):** `query_processes` and `run_stored_process` return
  only this agent's processes, and none in a context-bound `enforce-strict` /
  `members` turn, where recall skips processes too. A process the turn may not
  read answers like a missing one. With no boundary set (the public MCP
  endpoint, jobs) they return no process (ADR-0044). The write tools follow
  the same rule (#2223): `edit_process` changes only a process the turn may
  read (anything else answers like a missing id), and `write_process` stores
  only in this agent's scopes (an unqualified scope is qualified with the
  agent; another agent's scope is refused) and nothing in a context-bound
  turn or without a boundary, since processes carry no owners. The bounded
  `processMemory@1` write applies the same rule (`processWriteScope`).
- **Topics (#1851, ADR 0045):** a topic's name and description are written
  from its members' summaries, so a topic is content of every member.
  Re-cluster (`topicClustering.ts`) groups only memories with the same owner
  set, and `/api/v1/admin/topics` lists or opens a topic only for a caller
  who reads every current member; anyone else gets no entry and a 404. A
  topic that lost a member since it was written is hidden from everyone
  until the next re-cluster. The dev graph overlay (`GET /api/dev/graph/topics`,
  behind `DEV_ENDPOINTS_ENABLED` and an operator session) takes no viewer,
  like the rest of the raw graph browser.

The audience is the security input. A group counts as known only when its
channel marks the roster complete (`ChatParticipantsProvider.completeRoster`).
A roster cached across a member joining would hide the newcomer and let them
read, so a channel that sets the flag must refresh the roster on membership
events. Graph decorators must forward `getSession(scope, options)`; one that
drops `options` drops the filter.

Owner decision (2026-11-24): **private knowledge always stays private.** In
every mode a turn sees only its own agent's memory, and only what the people
reading may see. A private or `shared:<x>` memory never reaches a turn read
by someone who does not own it, and never reaches a context-bound
`enforce-strict` turn.

Web chat tabs (#1762, ADR-0180): `/api/chat/sessions` and chat turns use
only the caller's own tabs (`ChatSession.ownerUserId`, the session's `sub`);
another account's tab answers 404. Tabs written before owners existed belong
to the instance's only account, else to nobody (hidden, kept on disk).

Memory owners (#1821, #1852, ADR-0181): `POST /api/v1/memory` makes the saver
the only owner and involved user (foreign ids → `400 memory.foreign_owner`)
and keeps only source turns the saver sent. Sharing goes only through
`POST /api/v1/memory/:id/owners`, which takes real users only and writes the
`INVOLVED` edge with the owner.

Web, routine and API turns (#1774, #1826, ADR-0182): a web chat or web routine
turn carries a personal origin from the signed-in account (session only), a
Public API turn one from its key. Under `enforce` / `enforce-strict` /
`members` each account and each key is its own one-person room; under `off`
they share the agent tree. Memorable knowledge is `private` unless shared on
purpose (#1823, ADR-0183; migration `0037`), so recall's team branch admits
only durable rules and `public` rows.

Known residuals:
- A knowledge-graph provider that predates plugin-api 1.26.0 ignores
  `audienceOwners` and returns everything. The in-tree providers honour it;
  both return nothing for an empty audience (in-memory since #2224).
- Only turns that carry a `TurnOrigin` are context-bound; since #1774 that
  includes web chat, web routines and Public API turns, but not routines of
  other channels.

All of these are pinned as known failures (`todo`, naming the issue) in the
canary sweep under `middleware/test/memoryAccess/` (`canarySweep*.test.ts`,
`canarySweep*.pg.test.ts`, `canaryHttp.test.ts`).

### Consultation: a colleague adds judgement, never access (spec 2042 §5.4, #2047)

Agent A may ask agent B through the harness tool `consult`. The boundary:

- **Authorization, fresh on every call:** A's `may_consult`, B's `consultable`, a
  directed operator grant A→B (`agent_consultation_grants`, migration 0097), its
  channel scope, per-turn and per-day budgets (the per-turn slot is reserved before
  the first await, so parallel calls cannot overrun it; the day budget is counted
  and recorded in one transaction under a transaction-scoped advisory lock), depth 1
  (no consultation starts inside a consultation run), and an **active audience
  floor** for A's turn. A revoked grant is refused on the next call. Facilitators
  neither hold nor receive grants.
- **A's request is an agent egress:** it carries A's turn label set and reaches B
  only when B's grants cover every source and the room may know every context;
  otherwise it is refused (`discretion`). B's turn starts with A's labels, so B
  cannot write to an integration what A was refused.
- **B's envelope** (`runAsConsultation`, `consultationAllowsTool`): tools only from
  `grant.allowed_capabilities ∩ B's grants ∩ A's grants`; no memory writes, no
  further consultation, no interactive kernel tools; memory only with
  `memory_access: discreet` and only through `members` recall bounded by A's
  audience. Enforced in the offered list, at dispatch and in `isToolGranted` (the
  subscription CLI's only question). B's run has no session scope: nothing is
  logged, ingested or promoted. Past its deadline B gets no tool at all (the run
  cannot be aborted) and its answer is discarded.
- **Connected colleagues only (ADR-0379):** B is consulted only where it speaks under
  an identity of its own: its own bot is in the group conversation, or the turn is the
  web chat of a signed-in account. The shared bot, one-to-one messenger chats, API and
  unattended turns are refused (`not_connected`) before B runs. Unknown counts as no.
- **Available colleagues only (ADR-0382):** in a turn routed for a sender, `consult` lists
  and asks only colleagues available to that sender; a granted colleague the sender may
  not address is refused (`not_available`) before anything about it is looked up. That
  refusal, a missing or disabled colleague and a facilitator all answer with the same
  hidden text, so nobody learns from a refusal which colleagues exist. The sender is kept
  by the management layer and, for an addressed turn a channel's own service takes (the
  canvas helper), by the channel dispatcher. Turns without a sender (trigger, routine,
  API) consult by the grant alone.
- **What comes back:** the user view (B's restored answer) goes out as B's own message,
  in a messenger through B's bot, posted by the kernel after the agent egress rule
  passed for the room's readers. If the post fails, A gets neither text nor labels. A's
  model gets the same text through A's privacy shield (masked).
  The discretion rule and the grant's disclosure levels decide what may reach A at
  all (below). A discussion between agents needs grants in both directions on top
  of the #1018 switches.

### Discretion: labels at entry, flow rule at every egress (spec 2042 §5.11, #2079)

Every turn carries a label set (`packages/harness-orchestrator/src/discretion/`):
`context{key, readers}`, `source{system, restricted}`, `classification{class}`.
The set only grows; model output cannot be traced token by token, so every output
of the turn carries all of it.

| Entry | Label |
|---|---|
| Tool result | its plugin or MCP server; `restricted` when the operator declared the integration so; `classification:personal` when the shield let fields through unmasked (bypass) |
| Recall | the label set the recalled turn was written with (`discretion_labels`, persisted transitively) |
| The conversation | its key and the room's readers; a turn without origin (web chat, API) is the owner's private context `owner:<id>` |
| A colleague's contribution | B's labels |

| Egress | Rule | Where |
|---|---|---|
| Answer to people | every reader may know every label, a `classification` label only when every reader holds the field right for it (below); otherwise the result is rebuilt from bookkeeping fields only (no attachments, files, cards, canvas, recall or contributions) and the session row stores only the replacement. On the streaming path the `done` event is rebuilt the same way; text deltas already sent are the residual | `guardAnswerEgress`, `guardStreamedDone`, `beforeTurnWritten` |
| Contribution to an agent | the receiver's grants cover every source and its readers may know it; then the grant's disclosure level caps what is new to the receiver | consultation broker |
| Persistence | a written turn keeps its label set | `onTurnWritten` |
| Memory write | another conversation's knowledge only into a tier whose readers may all know it (members: the owners; context-bound: the room; else the agent's memory, readers unknown, which only the turn's own conversation may enter). Notes keep the union of their writers' labels by canonical physical path, stored before the content (no labels, no write); directory renames and deletes take the labels along; session transcripts keep every turn's labels; memorables (auto-promotion, MCP→KG ingestion, durable rules) keep them too; reading, recalling or replaying them (verifier re-entry) adds them back. The members index is kept out of the label layer (read for every room) | `guardMemoryEgress`, `LabelledMemoryStore`, `maybePromoteTurn` |
| Write to an integration | its declared readership (`integration_readerships`) covers every label; undeclared integrations get nothing from foreign contexts, restricted sources or classified fields. Effect of a tool: `write` (manifest `capabilities[].side_effects: write`, `writeCapabilities`, MCP without `readOnlyHint`) is checked against every label; `read`/`none` is not checked; a tool that declared nothing is `unknown` and checked like a write, against every label (since the contract step, S3b). A tool whose input and output leave the instance only with the answer (Office `create_xlsx`/`create_docx`) declares `none`: the answer's people egress gates its file (#2338, ADR-0298). Diagrams declares its effect at activation (`ToolRegistrationOptions.sideEffects`, ADR-0299): `none` only while its Kroki endpoint is internal (private address or name, or the setup field `kroki_internal`; never `kroki.io`), else checked like a write, since the source and chart data go to Kroki. A streamed tool output goes out live only while the egress check, with the labels collected so far, would let the answer through; otherwise it is held, and a withheld answer never sends it (#2342, ADR-0316) | `guardIntegrationEgress`, before the call runs |

A refused flow is never redacted afterwards. The agent gets a structured refusal;
at disclosure level `none` a consultation is regenerated without memory and without
tools (so no write runs twice) so the visible answer does not reveal that something
was withheld. `redacted` delivers the masked view only when B ran with a privacy
shield; otherwise A gets `existence`. While the integration declarations were never
loaded, every integration counts as restricted with no known reader (fail closed).
`discretion_flow_audit` records every refusal and every allowed cross-context flow
with label ids and reasons, never content. Damaged persisted labels parse as a
label nobody may read (fail closed).

Defaults: new agents start with context memory `members` (0099); `off` is refused
for an agent that holds capability grants. Existing agents keep their mode.

**Field rights per member (criteria 3c, 18).** The right to see fields the shield
masks is an audience-floor capability, `privacy:field:<class>` (today only
`personal`, `discretion/fieldRights.ts`). It is in the member baseline; an operator
withdraws it per person or role with a denial, and a denial binds the whole room.
Where not every member holds it: no operator bypass applies (the model gets the
masked digest, at all three dispatch sites), prompt surrogates are not restored
(answer, choices, follow-ups, stored history; a note says some details stay
masked), values a `v4_render_answer` materialized are masked again, the canvas tap
and `deliver_data` deliver nothing, and a `classification` label refuses the answer
as a whole. A consulted colleague runs in the consulting room, so its contribution
follows the same rule. A closed or failing floor grants no class; a turn without an
audience floor (floor switched off) is not enforced. A trigger stores its creating
room's field rights (`fieldClasses` in its discretion record); its firings and posts
use them only in that room and only while every current reader was a reader then; an
explicit target, a room that gained a reader, or a trigger stored without them gets none
(fail closed). Residual: a denial added later for someone who was already in the room
does not reach a trigger set before it; the trigger keeps the rights it stored until it
ends or is cancelled. The consult result's header (contribution
id, colleague, status) passes outside the privacy digest, decided by provenance
(the kernel's own consult tool), never by tool name.

Known residuals: the subscription-CLI path and sub-agent inner calls carry no
discretion state yet; streamed text deltas go out before the egress decision; reads
of memorables through `query_knowledge_graph` and the session briefing bring no
labels; plugin memory (`ctx.memory`) is written outside the label layer; a write
to the team memory tier is checked against the room's readers; a turn whose label write failed is recalled
without labels; `off` is refused only on the context-memory switch, not when
plugins are granted to an agent that already runs `off`; `say` re-checks consultation
grants only at the start of a discussion; there is no existence probe for knowledge
B never saw.

### Which channels reach a context tree, and who may address an agent by id (#2042, #2059)

`slack`, `discord`, `whatsapp` and `imessage` are in `CONTEXT_MEMORY_CHANNEL_TYPES` and `CHANNEL_KIND_BY_ORIGIN`, like `teams` and `telegram`. The effect is narrow:

- A turn reaches a tier only through the `TurnOrigin` the channel plugin sends. No origin, an `unscoped` or `system` scope, or a blank group or user id stays context-free. A conversation or group gets its own `channel:` tier, a 1:1 chat its `user:` tier, two groups never share one (`test/memoryAxesForOrigin.test.ts`).
- Member-scoped memory (`members`) needs a known audience. A group is known only when the plugin marks its roster complete. A Slack, Discord, WhatsApp or iMessage plugin that does not stays `unknown`, so no member-owned knowledge comes in (`test/turnAudience.test.ts`). The scope kind and the completeness flag come from the channel plugin, the same trust as for Teams and Telegram.
- An allowlist entry is a deliberate act: a channel without a reviewed recipe in §4 of the memory design stays context-free.

A typed reply is turned into a `card_answer` only for a question the receiving identity posted itself (`identityFor(agent, channel)` equals the event's `receivedByChannelKey`), only where the channel leaves the message alone (it reported it, or a process reads everything), and never for a forwarded message. The kernel sets `answererVerified: true` from the channel's statement of who wrote the message, so the authenticity of the sender rests on the channel plugin, as it does for `emitConversationMessage`. Like a native card, a question takes an answer from anyone in the conversation until it closes (at most seven days); each answer is one event and the receiver decides which counts. `core.reportConversationMessage` is scoped like `emitConversationMessage`: a channel reports only events of its own channel type (`test/scopedCoreApi.test.ts`).

Explicit addressing by agent id (`metadata.agentId`, canvas and UI pickers) goes through `ChannelResolver.resolveAgent`: the agent is checked like any routing target (status, tombstone, channel and sender availability). A refusal is answered by the management layer as a `system` notice naming the agent. It never becomes another agent, and a platform without `resolveAgent` refuses the turn. A provisioned bot identity on the channel key outranks the id, so a bot never answers for another agent (`test/channelResolverExplicitAgent.test.ts`, `test/dispatcherAgentAddressing.test.ts`).

## 4a. Third-party npm dependencies: audit gate, Dependabot scope, the desktop runtime

Plugins are operator-curated (§4); the npm dependencies of the kernel, the
web-ui and the desktop shell are not, so they rest on automated controls and on
one rule about what counts as a runtime.

- **Audit gate.** The `audit (high+critical block)` job in
  `.github/workflows/ci.yml` runs `npm audit --audit-level=high` in every
  directory that has its own `package.json` and `package-lock.json`:
  `desktop`, `middleware` and `web-ui`. Before it audits, every leg runs
  `.github/scripts/audit-scope.test.mjs`, which fails when a lockfile directory
  git tracks is missing from the matrix, or a leg names a directory without
  one. The root `package-lock.json` is an empty stub with no
  `package.json` beside it and is not a leg. Each leg reports its own
  `audit (high+critical block) (<dir>)` status context, and each has to be a
  required check on `main`: a context that is not required reports findings
  but blocks nothing. An admin adds a new leg's context to `main`'s required
  checks only after the PR that adds the leg is on `main`: a required context
  that never reports blocks every open PR, and a PR's checks run on its merge
  with `main`, which has no such leg before then.
- **A registry error is not a result.** The audit step gives the npm registry
  three attempts and then fails the leg. Only the repository variable
  `AUDIT_ALLOW_REGISTRY_OUTAGE`, set by an admin for a confirmed upstream
  outage, downgrades that to a warning (§11). It is a GitHub Actions variable,
  not an application setting, so it does not belong in
  `middleware/.env.example`. Every run archives its report as the
  `npm-audit-<dir>` workflow artifact.
- **A finding no release fixes, in development tooling only.** A high or
  critical advisory fails its leg unless `.github/scripts/audit-gate.mjs`
  accepts an entry for it in `.github/audit-exceptions.json`. The gate reads the
  full report together with a production-only one (`npm audit --omit=dev`), and
  a finding in the production tree fails unless a production exception covers
  it (next bullet). An entry names the advisory,
  the package, the workspaces and, in `via`, the devDependencies through which
  the package enters the tree. The gate takes every route from the project (the
  root or a workspace) to each vulnerable copy from `package-lock.json`,
  resolved the way Node resolves `node_modules`, and fails when a route starts
  at a dependency the entry does not name, at a production dependency, or
  passes through `electron`, whose advisories count like production ones
  (below). It does not rely on the report's `effects` links, which leave
  dependents out. An entry also says why the vulnerable code is not reachable,
  carries a review date that is not in the future, and expires at most 90 days
  later. An expired entry fails the leg, an entry within 14 days of its expiry
  is announced, and an entry or a `via` name that matches nothing any more is
  flagged for removal, which is why a clean tree goes through the gate too.
  Every leg checks the whole file in UTC: a malformed entry, or one whose review
  date is ahead of UTC, fails all three legs, not only the leg it names.
  Once the full tree has findings, a registry outage during the production-only
  audit fails the leg, whatever `AUDIT_ALLOW_REGISTRY_OUTAGE` says. Exceptions
  are only for advisories that no release fixes yet: when a fixed version
  exists, the dependency moves instead. The first entry (2026-10-04, removed
  2026-10-28 once nothing matched it) covered `braces` in the web-ui's lint
  chain. `.github/scripts/audit-gate.test.mjs` runs in every leg before the
  audit.
- **A finding no release fixes, in a production dependency's pinned major.**
  An entry marked `"production": true` may cover an advisory in the production
  tree when the fix exists only in a major the production dependency that pins
  the package does not accept, and forcing it breaks that dependency. Its `via`
  names the production dependencies every route starts at (same route check as
  above, without the devDependency rule), its reason says why the vulnerable
  code is not reachable from request data, and it expires at most 90 days after
  its review, so it is re-checked against upstream at least once a quarter (30
  days until 2026-11-23). The first entry (2026-10-28) covers
  GHSA-mrhx-c7xc-m3w5 in `zod` 3.25.x via `botbuilder` 4.23.3, the latest
  release, host-provided for the Teams channel plugin: the fix is in zod 4.6.6,
  botbuilder throws on load under zod 4, and inbound Bot Framework requests only
  reach `z.record(z.unknown())`, never the array schemas the advisory is about.
  Re-reviewed and renewed 2026-11-23 until 2027-02-21: botbuilder has had no
  release since 2025-08-27.
- **Dependabot** has an npm block for every audited directory (`/desktop`,
  `/middleware`, `/web-ui`); a new package directory gets one together with its
  audit leg. GitHub's repository-level alerting is not counted on as a
  backstop: the audit gate and the weekly version updates are the controls,
  which is why every audit leg has to be a required check.
- **`electron` is a runtime, not a build tool.** It sits in the desktop's
  `devDependencies` because electron-builder packages the installed binary, but
  the app runs on it and the supervisor starts the kernel and the web-ui under
  its Node (`ELECTRON_RUN_AS_NODE`, `desktop/src/supervisor.ts`). Its
  advisories count like production ones, its majors are never ignored in
  Dependabot (Electron only patches its three newest majors), and the desktop's
  `@types/node` follows Electron's embedded Node (Node 24 for Electron 44), not
  the Node 22 of the server image. The release build's "Verify native modules
  load under the Electron ABI" step is the check that the middleware's native
  modules still load under that Node.
- **Two Node majors run the same kernel.** The server images, development and
  CI run the kernel and the web-ui on Node 22; the desktop app runs the same
  builds on Electron's embedded Node, Node 24 since Electron 44, because no
  Electron line that still gets security fixes embeds Node 22. `engines` in
  `middleware/package.json` (an install gate through `engine-strict` in
  `middleware/.npmrc`) and `middleware/scripts/check-node-version.mjs` pin the
  toolchain that installs, builds and tests the kernel to Node 22, the desktop
  release build included. The desktop runtime passes through neither, so
  `engines` does not list Node 24. Plain Node 24 does not stand in for it
  either: Electron's Node is built against BoringSSL, and its `node:crypto`
  offers a fraction of Node's ciphers, hashes and curves. On Electron's Node
  the kernel is checked only by that native-module step and by starting a
  built app; no CI job runs its test suite there yet
  (`docs/middleware-agent-handoff.md` §13).
- **Windows update signatures.** electron-builder writes a `publisherName` into
  the Windows app's `app-update.yml`; the release build reads it from the
  certificate that signs the installer (Azure Trusted Signing), and
  electron-updater refuses a downloaded update that is not Authenticode-signed
  under that name. Apps installed from builds before electron-builder 26 carry
  no `publisherName` and take their next update unchecked; every update after
  that is checked.
- **macOS update floor.** electron-builder writes no macOS minimum into
  `latest-mac.yml`, so `desktop/scripts/merge-mac-update-feed.mjs` adds
  `minimumSystemVersion` to the merged feed. It is the Darwin kernel version
  (`22.0.0` for macOS 13, Electron 44's minimum), because electron-updater
  compares it with `os.release()`; a product version such as `13.0` fails its
  semver parse and lets every Mac update. Macs below the floor are not offered
  the update and keep the version they run. `desktop/buildResources/afterPack.js`
  fails every mac build whose packaged `LSMinimumSystemVersion` does not match
  the floor, so an Electron major that raises the minimum cannot reach Macs it
  does not start on.
- **A held-back Mac is told, not reported current.** electron-updater answers
  a feed above the OS floor with the same `update-not-available` event, and
  the same feed version, as a current install. `desktop/src/updateHoldBack.ts`
  tells the two apart: the user learns which macOS the release needs and that
  updates, security fixes included, stop until the OS is updated — once per
  floor at startup, and on every "Check for Updates…". Those Macs stay on an
  Electron 37 build, a runtime without further Electron security fixes; an
  OS update is the only remedy. Only builds that carry the handler can say
  this, so a raised floor ships its message first, in a release the held-back
  OS can still install (for macOS 13: v0.167.9 through v0.167.14, the last
  release built on Electron 37).

## 5. Signed artefact URLs

User-visible artefacts (rendered diagrams, attachments, exports) are stored
in object storage and served via HMAC-signed URLs with a short TTL
(default: 3600s, the same for the env auto-install and a Store install). The
signing secret is a vault entry, not a config value: `DIAGRAM_URL_SECRET` is
copied into the Diagrams and Office vaults once, on the boot that auto-installs
them, and is not read again. **Rotation** is a new value in each plugin's setup
field (Store → Diagrams / Headless Office); both plugins hold their own copy,
so rotate both (#1975).

URLs are scoped to a tenant prefix so that bucket browsing does not reveal
other tenants' keys.

**No operator session is required to open one — by design.** The people who
click these links are channel users (Teams, Telegram) who are never logged into
the middleware. Since Epic #470 C6 every plugin route sits behind the kernel's
session gate by default, which made every `/documents/…` and `/diagrams/…`
download answer `auth.missing`. Both routers therefore register with
`auth: 'custom'` — they authenticate each request themselves via the HMAC
signature and expiry, exactly like a presigned S3 URL — beneath the prefixes
`/documents/dl` and `/diagrams/dl`, declared in their manifests'
`permissions.public_paths` (a claim must be at least two segments deep, hence
`/dl`). The prefix is only served session-less once the operator has granted
it (`PUT /api/v1/admin/runtime/installed/:id/public-paths`); until then it is
not served at all, fail-closed. A session does not open it either: `requireAuth`
runs only under `/api`, and a non-session plugin route is never mounted
ambiently, so the request ends in the middleware's terminal JSON
`404 public_path.not_granted` (#1349). Under `/api` an anonymous request still
meets `requireAuth`'s 401 first. What the link buys is
what it always bought: whoever holds it can fetch that one object until it
expires; there is no per-tenant or per-session authorisation on top.

**A link works only on the route that issued it (#1979, ADR-0176).** Office and
Diagrams may share one secret and one bucket (the env bootstrap does exactly
that). Both signers put the route prefix into the HMAC payload
(`/documents/dl/<key>.<exp>`, `/diagrams/dl/<key>.<exp>`), and each router serves
only its own key layout (`documents/<tenant>/<sha256>/<file>` vs
`<tenant>/<sha256>.png`). Revoking one route's public-path grant therefore ends
session-less access to that plugin's objects; the other route does not serve them.

**Renewing an expired link (#1964, ADR-0266).** `POST /api/v1/files/renew` re-signs an
expired link for the same key, never a different one, and only for a signed-in session,
only when the producing plugin accepts its own signature (expiry ignored, own key layout)
and only within 30 days of the original expiry (`410 file_link.too_old` after). Accepted
risk: any signed-in account that holds an old link can renew it within that window — it
could fetch the file while the link was valid. Refusals are logged with a hashed key id,
never the URL or signature. Channel users without a session cannot renew.

## 5-1. Stored attachments: stated by the adapter, bound at upload (#1960, #1962, ADR-0178)

A storage key is a string; anyone who saw a download link knows one. So the kernel reads a key
only when a **channel adapter** stated it as an upload in the turn it arrived
(`ChatTurnInput.storedAttachments`, never text parsed from the message) and only in that
conversation: the ingest binds each stated key to the turn's room first (first binding wins), and
`readByStorageKey` refuses every key not bound to the current room with the ordinary "not found".
Office reports and diagrams are never bound, so they are reachable only through their signed
links, never through `read_attachment`; that keeps the tool's intern exemption ("the user's own
upload") true. The binding store is always published (Postgres, else in-memory), independent of
the audience floor. Migration `0114` removed bindings that the old bind-on-first-read had created
for generated outputs.

## 5-2. The speaker's time zone reaches the model (#2379, ADR-0350)

A chat turn's date header names the speaker's IANA zone (`ChatTurnInput.userTimeZone`; in the web
chat the browser's `idaria-tz` cookie). That is coarse location data, and it now goes to the model
provider on every turn that has a zone. Accepted: it sits only in the per-turn, uncached date block
(never in a cached prompt block), and the trigger tools already name it (ADR-0297). The value is
the sender's own clock and grants nothing; `resolveTurnTimeZone` admits only a string of at most
64 IANA-shaped characters that `Intl` can format in, so no free text reaches the prompt through it.

## 5a. Office exports: formula cells carry no caller-supplied value

`create_xlsx` (`@idaria/plugin-office`) writes descriptor formulas into the
workbook verbatim, and idaria evaluates none of them: exceljs only serialises,
and no formula engine is installed. The rule that follows is that whatever a
formula cell displays must come from the application that computes it, never
from the descriptor.

- **No cached value.** `FormulaCellSchema` has no `result` field, and Zod
  strips one a caller sends anyway. `renderXlsx` is exported, so it does not
  rely on the schema. exceljs decides what a cell is from the shape of the
  value: any object with a truthy `formula` or `sharedFormula` is a formula,
  with its `result` as the cached value, and `{ text, hyperlink }` is an
  external link. The renderer therefore takes only text, numbers, booleans,
  `null` and `{ formula }` rebuilt from a non-empty formula string as a cell
  value (`cellValueOf`, which reads only a row's own keys; a date column turns
  its text into a date), and writes `{ formula }` again when it sets the cell.
  Any other cell value, a column header that is not text (exceljs writes
  headers like cell values) and a computed-column formula that is not text
  fail with `OfficeRenderError` before exceljs sees them. A direct caller that
  gets past the type therefore gets an error, never a `<v>` next to an `<f>`,
  a link, or a formula the policy below has not read.
- **Recalculation on open.** A workbook with at least one formula sets
  `calcPr fullCalcOnLoad="1"`. Clients that do not calculate (previews, Excel's
  Protected View, `data_only` readers) show the cell empty, which is the
  intended failure mode.
- **Formulas stay inside the workbook.** The client recalculates on open, and
  Excel, LibreOffice and Google Sheets each have functions that reach outside
  the file. `formulaPolicy.ts` checks every formula in two layers, so that a
  way out nobody has listed still fails closed:
  - *Allowlist.* A formula may only call Excel's own worksheet functions by
    their English names (`formulaFunctions.ts`, Microsoft's alphabetical
    catalogue as of 2026-09-30), less the refused ones below. Everything else
    is refused: `_xll.`/`_xludf.` add-in and user-defined functions in any
    position, Excel 4 macro functions such as `EVALUATE`, other applications'
    functions, localised names, calls through LET or LAMBDA names, and every
    function Excel adds later until it has been reviewed (`IMPORTTEXT` and
    `IMPORTCSV`, which read local files and URLs, were such additions). A
    function passed as a value (`_xleta.NAME`) is checked like a call. A bare
    name that is not called is checked against the refused names only. What
    it could still reach is a function the user's own Excel has loaded (a
    VBA macro or add-in passed by a guessed name), and an export cannot
    supply one.
  - *Refused by name, called or not:* `WEBSERVICE`, `FILTERXML`, `IMAGE`,
    Google Sheets' `IMPORTDATA`, `IMPORTXML`, `IMPORTHTML`, `IMPORTFEED` and
    `IMPORTRANGE`, `IMPORTTEXT` and `IMPORTCSV`, the vendor services
    `STOCKHISTORY`, `TRANSLATE`, `DETECTLANGUAGE`, `GOOGLEFINANCE` and
    `GOOGLETRANSLATE`, the `CUBE…` functions, `HYPERLINK`, `RTD`, `CALL`,
    `REGISTER`, `REGISTER.ID` and LibreOffice's `DDE`. A DDE reference
    (`app|topic!item`) and a reference to another file (`[n]…`,
    `[book.xlsx]…`, a `\` outside quotes, or a quoted name containing
    `\ / [ ]`) are refused as well. `INDIRECT` and `__xludf.DUMMYFUNCTION` are
    refused whatever their argument, because they turn text into a reference
    or a formula, and that text can be assembled from cell values where no
    lexical check sees it.

  A computed column is checked once as a template. Its `{row}` placeholder may
  only follow a column letter or stand alone, so a row number cannot complete a
  function name. `renderXlsx` throws `OfficeUnsafeFormulaError` before any byte
  is written, so nothing is stored or delivered. The check is lexical: string
  literals are skipped and an unterminated quote fails closed.

  A lexical check only holds if it reads the text the application reads, so
  it starts there (`formulaText.ts`). A formula is refused if it contains a
  character the file would not carry as written (exceljs's XML encoder drops
  most control characters, XML turns a carriage return into a line feed and
  cannot hold an unpaired surrogate, U+FFFE or U+FFFF) or `_x` followed by a
  hexadecimal digit, the file format's `_xHHHH_` escape, which a reader
  decodes. The input schema refuses the same text before any dataset is
  resolved, and the renderer checks it again. Outside quotes, a formula may
  only use the grammar's own characters (letters, digits, the plain space and
  the operators, on one line), and names are read by Excel's grammar
  ([MS-XLSX] 2.2.2), so the check splits names exactly where the application
  does. The `{row}` check reads only the characters just before each
  placeholder, so checking a template takes time linear in its length.
- **Dataset rows cannot become formulas.** Rows behind a `datasetId` go through
  `normalizeCell` (`officeTool.ts`), which passes primitives and JSON-stringifies
  every object and array, so a system of record cannot inject a formula or a
  cached value. The dataset guarantees elsewhere in this document (the
  `query_dataset` table in §6b) and in the orchestrator prompt are unchanged:
  `create_xlsx` still resolves those rows server-side, and they never pass
  through the model.
- **No server-side engine, by decision.** HyperFormula is GPL/commercial and
  excluded. Evaluation with an MIT engine is a roadmap item
  (`middleware-agent-handoff.md` §13). Any engine would have to match Excel's
  semantics exactly, because a wrong `<v>` under idaria's name is the defect
  this section closes.

## 5b. Plugin routes: `auth: 'session'` means a session, on every prefix (#1596)

A plugin route registered with `ctx.routes.register(prefix, router)` and no
`auth` option is a `'session'` route. Until #1596 its gate was the kernel's
`/api` `requireAuth`, including that middleware's static public-path
short-circuit, and the static list exempted `/p/<pluginId>/…` "for Teams
iframes, plugins validate the Teams token themselves". None did. The Odoo HR
agent's `/p/agent-odoo-hr/absences` (employee, department, leave type such as
sick leave) and `/birthdays` answered anonymous `curl` with 200, on the
middleware and through the web-UI `/p/*` proxy.

Now:

- The registry's session gate is `createSessionGate` (`auth/requireAuth.ts`):
  the same session evaluation as `requireAuth`, from the same deps object, but
  with no public-path short-circuit. No prefix, `/p/…` or a static `/api` one,
  opens a `'session'` route.
- `STATIC_PUBLIC_PATHS` has no `/p/` entry any more. The static plugin UI bundle
  at `/p/<id>/ui/` stays public: core mounts it outside every `requireAuth`.
- A plugin route that has to work without an idaria session (a Teams tab that
  only has a Teams SSO token) registers with `auth: 'custom'`, validates the
  token itself, declares the prefix in `permissions.public_paths`, and is only
  served once the operator grants it (§5). Because the static `/p/` entry is
  gone, such a `/p/<id>/…` declaration now validates
  (`validateDeclaredPublicPath` used to reject it as "already a static core
  public path").

Channel plugins' own routes (`ExpressRouteRegistry`, Bot Framework webhooks)
are a separate mechanism and self-authenticate by contract.

Follow-ups (S3-G):

- Declared public paths are claimed by **every** runtime that activates
  plugins: the tool runtime and the channel registry. Both go through
  `platform/publicPathClaim.ts`. Before, only the tool runtime claimed, so a
  granted channel prefix was never served (404, the fail-closed direction).

- `@idaria/channel-teams` 0.31.0 serves `/p/channel-teams/{hub,tab-config}`
  this way. The two pages are data-free shells; the plugin catalogue comes only
  from `/p/channel-teams/catalog`, which verifies a Teams SSO token (RS256
  against Entra keys, configured bot tenant, bot app id as audience, delegated
  user token).
- Builder codegen mounts `spec.ui_routes` with an explicit
  `{ auth: 'session' }` for the browser. These pages render tool data, so in a
  Teams tab with no idaria session they answer 401; since #1620 the Teams tab
  goes through the `'teams-sso'` surface instead (§5b-1). Routes a generated plugin really
  needs without a session (webhooks, OAuth callbacks) are declared in
  `spec.permissions.public_paths` (same syntax gate as the kernel, written to
  `manifest.permissions.public_paths`) and registered with `auth: 'custom'` in
  `activate-body`. The spec refuses `/p/…` there, so a grant can never cover the
  `ui_routes` mount.

## 5b-1. `auth: 'teams-sso'` — the kernel verifies Teams tab tokens (#1620)

Builder-generated `/p/` UI pages answered 401 inside Teams after #1596, and a
generated plugin cannot validate a Teams SSO token by itself. Marcel's decision
(2026-11-01): the kernel does it, as a fourth `RouteAuthMode`.

`ctx.routes.register(prefix, router, { auth: 'teams-sso' })`:

- **Same consent as `'public'`/`'custom'`.** The prefix must lie beneath a
  `permissions.public_paths` declaration (else `register()` throws), the entry
  is never mounted ambiently, and it is reached only through the C4 public-path
  mount while the operator grant stands. No grant: 404, or the 401 of a
  session-gated sibling at a shorter prefix.
- **The gate** (`auth/teamsSsoGate.ts`, bound once per entry inside the
  disposed guard) reads `Authorization: Bearer` and nothing else. The verifier
  (`auth/teamsSsoVerifier.ts`, ported from channel-teams 0.31.0
  `teamsTabAuth.ts`) accepts a token only with: `alg` RS256 and a valid
  signature against the tenant's Entra JWKS; `tid` the tenant of a configured
  bot and `iss` that tenant's v1/v2 issuer; `aud` that bot's app id — bare
  (v2), or `api://<host>/<appId>` (v1) only for the deployment's own host
  (`TEAMS_PUBLIC_BASE_URL`/`PUBLIC_BASE_URL`, the host the app package names
  in `webApplicationInfo.resource`), because another app in the tenant may
  claim `api://<tenantId>/<botAppId>`; `azp`/`appid` one of Microsoft's
  Teams/M365 clients; `scp` + `oid` (delegated user — an app-only token is
  refused); no foreign `idp` (guests and personal accounts are refused);
  `exp`/`nbf` within 5 min skew; at most 16 KB.
- **Audiences** (`platform/teamsSsoAudiences.ts`) are the bots of the
  installed, *active* `@idaria/channel-teams`: every `teams_bots[]` entry plus
  the legacy scalar bot (`microsoft_app_id`/`microsoft_tenant_id` along its
  config chain), read per request. No active channel-teams → every token is
  refused, and no key fetch happens.
- **JWKS**: only a configured tenant reaches key discovery (an attacker-chosen
  `tid` fetches nothing); keys cached 1 h per tenant; an unknown `kid` refetches
  at most every 5 min; a failed fetch backs off 60 s and keeps serving the keys
  already cached (one Entra blip does not log everyone out); concurrent
  fetches share one request; 5 s timeout. One verifier per process, so the
  cache is shared.
- **Failure**: one fixed 401 (`auth.teams_sso_required`, `WWW-Authenticate:
  Bearer`), reason only in the server log (not for a missing bearer, which is
  every anonymous scan), never the token. A verifier crash is
  a refusal. `Cache-Control: no-store`, `Vary: Authorization`.
- **Pure**: an idaria session cookie neither opens nor is consulted by a
  `'teams-sso'` route. A route that also wants operator access registers a
  separate `'session'` router on another prefix.
- **Identity** reaches the handler as `req.teamsSsoUser = { oid, tenantId,
  appId, upn? }`; the gate deletes any pre-set value first.

Accepted risk (Marcel's decision: "our tenant, a delegated signed-in user"):
every **member** of a bot's tenant passes. A generated Builder page renders
the same tool data for each of them — for an HR dashboard that is the whole
tenant, where before #1596 it was anonymous and since then operators only.
The operator grant of `/p/<slug>/teams` is the consent to that reach. To
narrow it without code, set "Assignment required" on the bot's enterprise app
in Entra: unassigned users then get no token at all. Hand-written handlers can
authorise on `req.teamsSsoUser.oid`. A legacy scalar bot whose password
channel-teams could not resolve still counts as an audience; it is an app
registration of the same tenant.

**Builder codegen** keeps the browser page `'session'` at `/p/<slug><path>` and
adds the Teams surface under `/p/<slug>/teams` (declared by codegen in the
manifest, granted by the operator): a data-free shell (`'public'`) per route
that asks Teams for an SSO token and fetches the page from
`/p/<slug>/teams/_data<path>` (`'teams-sso'`, all ui_route routers merged into
one, because a granted path dispatches to a single route entry). The
`ctx.uiRoutes` descriptor points at the shell. The data router's first
middleware refuses a request without `req.teamsSsoUser` (fail closed: a host
that does not know `'teams-sso'` would otherwise serve it like a granted
`'public'` route), and the manifest's `compat.core` becomes `>=1.51.0 <2.0`, so
such a host refuses the package at upload. Hand-written plugins follow the same
pattern (`idaria-plugin-starter`).

Not part of this change: channel-teams still uses its own copy of the verifier
(follow-up: consume the kernel's); a real Teams-tab login also needs the Entra
"Expose an API" setup (`access_as_user` scope, Teams client pre-authorization)
on the bot's app registration.

## 5b-2. Channel accounts linked to idaria accounts (#1995, ADR-0225, ADR-0280)

A linked channel account (Telegram today) runs its turns as the idaria account: the account's
cluster id, principal and IdP subject, so also its `per_user` MCP tokens. What guards that:

- **Only an operator creates a link.** `CoreApi.channelIdentityLinks.offerLink` resolves the
  operator from the session cookie of the plugin's admin request (same path as
  `ctx.operatorAuth`); the plugin never names the actor. The account must be active.
- **The person proves control of the channel account.** The offer is single-use, lives at most
  15 minutes, and is redeemed with the sender the platform attested (Telegram `/start <token>`).
- **Per plugin.** Offer, redeem, `linkOf` and unlink refuse a channel type the calling plugin
  does not hold (`ChannelTypeClaims`); `web` and `api` cannot be linked.
- **Audited before it changes anything.** `channel_identity.link` (actor: the offering
  operator) and `channel_identity.unlink` (actor: the session) go to `admin_audit` first;
  without an audit store no offer is made.
- **Kernel-only graph write.** `KnowledgeGraph.linkChannelIdentity` is `kernel-only` in the
  bounded graph services (ADR-0044).

Closed by #2324 (ADR-0302), formerly accepted residual risks of ADR-0280:

- **The origin channel type is checked per plugin.** `chatAgent@1` and `channelResolver@1`
  are handed out per calling plugin (`turnOriginGuard.ts`); `chat` / `chatStream` drop an
  `origin` whose channel type the caller does not hold (`http` never, `api` only
  `@idaria/channel-api`), and a `channelIdentity` of a kind it does not hold, with a
  `[security-audit]` line. Plugins get only the guarded `agent` of the bundle, never `raw`. The scoped `CoreApi.handleTurnStream`
  stamps the plugin's own `channelId`, drops a foreign origin and refuses a `userRef` of another
  plugin's channel kind. Residual: the first plugin to claim a channel type owns it (ADR-0135).
- **A link to a disabled account is not applied.** The turn path asks `turnIdentityDirectory@1`
  (`isAccountActive`, handed to the orchestrator only); a disabled or deleted account, or a
  failed lookup, runs an origin-stated turn as the raw channel id and gives a dispatcher-minted
  identity no turn identity at all. The link stays and applies again after re-enabling. The user purge (ADR-0186)
  removes linked identities with the cluster.

## 5b-3. Entra directory people and per-person tokens (#2335, ADR-0300)

Colleagues of the Entra tenant without a web login are directory people
(`directory_people`, migration 0123), not accounts: no session, no role, no admin area.

- **Source.** Only a channel plugin contributes a tenant's directory
  (`CoreApi.registerDirectorySource`, Teams: Graph `/users/delta`, members only); the kernel
  holds no Graph credentials. First registrant owns a tenant; the scoped CoreApi files the
  source under the calling plugin.
- **Person key = AAD object id**, the same key an Entra web login's session `sub` carries. A
  Teams turn keys `per_user` MCP tokens on it only while the sender is an `active` person;
  the origin check above limits that to the plugin holding `teams`.
- **Deprovisioning** (removed, `accountEnabled = false`, or missing from a completed full read):
  `directory_person.deprovision` audit row (a failed write is logged, not blocking), every MCP
  token under the person key is revoked at the provider and deleted server by server (a failure
  sets `revoke_pending`, retried before each later sync run), operator links to the
  person are removed, then the row turns `deprovisioned`. Lag: up to one sync interval (6 h)
  unless an operator syncs. Memories stay until the user purge.
- **Links from other channels** (Telegram, …) use the ADR-0280 offer with a `directory:<id>`
  picker value; the identity node records `linkedDirectoryPersonId`, and turns key on the person
  only while the person is active.
- **Connect without a web session (#2312, ADR-0301).** `/api/v1/directory/connect/*` sits on the
  closed public-path list behind the kernel Teams SSO verifier (ADR-0114). Start keys the flow
  on the token's `oid` (active person of the token's tenant, `per_user` server only) and marks
  it `teams-sso`; the callback returns the code to Teams instead of exchanging it; complete
  needs an SSO token of the same `oid`. A forwarded authorize URL, `/go/<state>` link or
  callback page cannot store a token for anyone else; there is no bearer connect link.
- **Admin surface** `/api/v1/admin/directory` (session-gated): list, "Sync now"
  (`directory.sync`), unlink (`channel_identity.unlink`), revoke a connection
  (`directory_person.revoke_connection`), each audited first.

## 5b-4. Chat installs on the tenant's delegated Teams sign-in (ADR-0392)

The tenant's one delegated Microsoft sign-in (device code against the connector's public
publisher app, #924; stored by `TeamsDelegatedTokenStore` in the vault) also carries
`TeamsAppInstallation.ReadWriteAndConsentForChat` since connector 0.14.0. The kernel uses it
for chat installs and removals only, so Teams names the signed-in administrator in the chat.

- **Where.** `getTeamsProvisioner` reads the token per call
  (`platform/teamsDelegatedChatActor.ts`), refreshes a spent one only when the rotation can be
  written back, and passes the access token to the connector as `delegatedAccessToken`. Never
  logged, never in a response or an event, never stored outside the vault entry.
- **Fallback.** No sign-in, no scope, unreadable store, or a refusal only the user hits (401,
  403, 404, RSC consent) → the app-only call of before. The connector logs the refusal
  redacted and returns `actor` / `delegatedFallbackReason`.
- **Accepted risk.** The actor is the signed-in administrator for every chat install, also
  ones another operator or the kernel's co-invite started; resource-specific consent runs in
  their name. The publisher app is a public client whose admin consent covers every user:
  set "Assignment required" on its service principal and assign only the signing-in
  administrators (setup guide of the connector).

## 5c. Per-orchestrator plugin assignment covers native plugin tools (#1598)

Since #983 an orchestrator refuses a domain tool whose plugin is not in its
`agent_plugins` grants. Tools registered with `ctx.tools.register` live in one
kernel-wide registry and had no such check: an orchestrator granted nothing
was offered, and ran, `odoo_version` of an Odoo integration assigned to no
orchestrator. `Orchestrator.isToolGranted` now gates them in all three places:
the tool list, the prompt docs, and dispatch (refused by name, without naming
the plugin). The subscription-CLI dispatcher (`ToolDispatchService`, loopback
MCP) asks the same question. Kernel-registered tools (no owning plugin) stay
ungated, and so does `memory`: its provider only backs the store, while the
kernel scopes what each orchestrator reads and writes. An orchestrator without
a grant set (legacy single-Agent boot) stays ungated, as for domain tools.

**Closed in the follow-up (#1598).** With a registry present, nothing runs a
turn on the grant-less legacy bundle any more:

- The published `chatAgent@1` delegates every turn to the standard (fallback)
  orchestrator (`createScopedChatAgent`), and refuses the turn when none is
  set. This covers every consumer without an orchestrator of its own: canvas
  (`canvasChatAgent` wraps it), channel plugins' default agent (channel-teams
  before 0.32.0 included), and the dispatcher's shared path. `raw` and the
  stores stay the legacy bundle's; nothing there runs a turn. A Postgres-less
  boot (no registry) keeps the legacy bundle as its only orchestrator.
- Routines store the slug of the orchestrator that created them (routines
  migration `0005_routines_agent_slug`) and run there. A missing orchestrator
  records an `error` run, and the trigger route answers 503. Routines without
  an owner run on the standard orchestrator.
- The channel dispatcher refuses a turn the binding resolver rejects.
  channel-teams 0.32.0 refuses the same way when its resolver rejects or
  throws.
- A sub-agent's `native` tool grant only resolves a tool its parent
  orchestrator is granted.
- Deferred sub-agent tools carry `orchestratorScope`: only the orchestrator
  that registered them sees or runs them. The registry is keyed by tool name,
  so when two orchestrators have a deferred sub-agent of the same name, only
  the first one to hydrate gets the deferred twin; the other keeps the blocking
  `ask_<slug>` tool. `LONG_RUNNING_SUBAGENT_TOOLS` is empty by default.
- Public MCP dispatch checks the bound agent's plugin assignment.
- Canvas deterministic actions (LLM-free tool runs) only run a native tool the
  canvas's orchestrator is offered, or the ui-orchestrator's own canvas tool.
  The kernel's `agentToolInvoker` only runs agent-plugin tools of plugins
  assigned to the standard orchestrator.
- `manage_routine create` is refused when a registry exists but the turn's
  orchestrator is unknown (e.g. a subscription-CLI turn), instead of quietly
  running the routine on another orchestrator. An operator Agent named
  `default` keeps its own routines.
- The channel SDK helper `resolveChatAgentForChannel` returns `undefined` on a
  resolver reject instead of the shared singleton.
- Known limit: a deferred sub-agent tool keeps the handler built at first
  hydration until restart, so a plugin revoked from its sub-agent stays
  reachable through it until then (only with `LONG_RUNNING_SUBAGENT_TOOLS`).
- `memory` on a turn where the binder denied memory (`forAudience` failed,
  `memoryDenied`) is refused rather than routed to the provider's unscoped
  handler.

**Operator note.** With a registry but no standard orchestrator set, turns that
have no orchestrator of their own (canvas, unbound channel keys, routines
created before migration 0005) are refused instead of answered with every
plugin's tools. Set a standard orchestrator under Orchestrators.

**Superseded in part by ADR-0366 (2026-12-01).** "Kernel-registered tools stay
ungated" and "the legacy single-Agent boot stays ungated" above no longer hold:

- A kernel tool without an owning plugin is a **base module** (`memory`,
  `read_attachment`, `ask_user_choice`, `suggest_follow_ups`,
  `get_chat_participants`, `consult`, `query_knowledge_graph`, `query_dataset`,
  `deliver_data`) or a **kernel capability** an agent holds only through an
  `agent_plugins` row `kernel:<capability>` (`kernelCapabilities.ts`). An
  unclassified kernel tool is refused for every agent with a grant set.
- The **instance default agent** (instance entry of the default-agent table)
  holds the base modules only, checked live on every grant check: plugin, MCP,
  helper and capability tools are refused whatever rows it has. The canvas,
  unbound channel keys and ownerless routines run on it and therefore base-only.
- The registry-less legacy bundle is built base-only.
- Writes that widen the instance default are refused with 409
  `default_agent_base_only` (`requireBroadReachConfirmation`, `instanceDefault`).

## 5d. Internal helpers stay inside their agent's envelope (#2050)

A DB sub-agent (`agent_subagents`, tool `ask_<name>`, Builder node "helper") is
an internal helper of one agent (spec 2042 §5.6, criterion 11): it may use a
subset of what its agent holds, never more.

- **Capabilities, on save.** The Builder refuses a helper tool grant
  (`409 helper_refused`, code `helper_grant_not_held_by_agent`) unless the
  helper belongs to the agent in the path and the agent holds the tool itself:
  an MCP tool needs an agent-level grant for the same server and tool (before
  this, a helper could hold an MCP grant its agent lacked), a native tool must
  pass `Orchestrator.holdsNativeTool` (registered and its plugin assigned). A
  disabled agent is not built, so its native grants are only checked at runtime.
- **Capabilities, at runtime.** `buildSubAgentDomainTools` does not materialise a
  grant the agent lacks, and wraps every helper tool so each CALL re-checks the
  agent as it is now (`liveParent`: the registry's live entry, refreshed by every
  Builder write). Revoking the agent's grant therefore removes the helper's
  access on the next call without waiting for a rebuild; the refusal is a
  `ToolRefusalError` the helper's model reads. An agent that is gone refuses every helper call. Not covered by the
  per-call check: deleting the helper's OWN grant row while the agent keeps the
  tool takes effect with the rebuild the Builder write triggers.
- **Model.** With an explicit primary in the agent's model policy, a helper
  model must be on the policy's provider(s) and of a class no stronger than the
  primary (`helper_model_not_allowed` on save). A helper that violates it at
  runtime (for example after a policy change or a deploy) fails loud, never
  silently: its tool stays and refuses every call with the reason
  (`ToolRefusalError`, so the agent can say why), and the Agent Builder marks
  the helper "out of service" with the code and reason (`outOfService` on the
  graph's helper node, `helpersOutOfService`). A helper without a model never
  inherits a class stronger than the agent's pinned primary.
- **Budget.** A helper's `maxTokens`/`maxIterations` are capped by its agent's
  per-call output budget and step cap; its model calls are booked on the
  agent's turn (`token_usage.turn_id`). There is still no per-turn spend cap
  across helpers (spec G18).
- **Names.** `ask_<name>` is not injective (`A B` and `A-B`), so a helper name
  whose tool name another helper of the agent or one of the agent's own tools
  already has is refused on save (`helper_name_collision`), and at runtime every
  member of a colliding group is left out (logged and shown "out of service"
  in the Agent Builder), never first-wins. Before
  this, a helper called `User Choice` threw on registration against the native
  `ask_user_choice` and aborted the rest of that agent's tool hydration.
- **Presentation.** A helper never introduces itself (a fixed contract is
  appended to its system prompt), the agent's tool description tells its model
  to present the result as its own work, and helper runs are flagged
  `internalHelper` in the run trace so `agentsConsulted` never lists them.

## 5e. Least privilege by default (#2054, spec 2042 INV-8, §5.7)

Before #2054, first boot and every kernel install path (Hub, upload,
reinstall, profile apply, boot-seeded built-ins) attached every plugin to the
default agent, so whoever could reach that agent held every connected system.
Now an agent holds exactly what an operator granted it, and a grant that gives
one agent everything needs a second, explicit yes.

- **No auto-attach.** `attachAllPlugins`, `attachNewPluginsToFallbackAgent`,
  `attachToDefaultOrchestrator`, the pending-attach queue and the "reset
  standard to all plugins" route are gone. The boot seed (`ensureFallbackAgent`)
  stays for routing and holds no plugin. Installing a capability plugin only
  offers it to agents the operator picks, none preselected. The one attach left
  is the facilitation engine's, which only facilitator agents receive.
- **Deterministic reach** (`agents/agentReach.ts`, `GET
  /api/v1/operator/agents/:slug/reach`, the directory list). A connected system
  is an installed capability plugin or an enabled MCP server. An agent reaches
  one through an enabled plugin grant, an MCP tool grant (its own or a
  helper's), or a `plugin_mcp_grants` row of a plugin it holds. Read and write
  come from what the system declares: the manifest capabilities'
  `side_effects`, the MCP tools' `annotations.readOnlyHint` from the last
  discovery. Unknown (nothing declared, a tool the discovery does not know, a
  server granted whole without discovered tools) counts as read and write and
  is marked undeclared, the same conservative rule the runtime applies.
- **Broad-reach confirmation** (`agents/broadReachGate.ts`). An agent is broad
  when its reach covers every connected system and there are at least two.
  The check asks only when a change makes an agent broad (not broad before,
  broad after), so ordinary grants pass without a prompt. Such a write answers
  `409 broad_reach_confirmation_required` (with the reach it would produce)
  unless the body carries `confirmBroadReach: true`. Gated writes:
  `PUT|PATCH /api/v1/operator/agents/:slug/plugins`,
  `PUT /api/v1/operator/mcp-grants`, Agent Builder graph `tool_grant` edges,
  `PUT /api/v1/operator/plugin-mcp-grants` (checked for every agent holding
  the plugin) and the first-run flow. A confirmed change is audited as
  `agent.broad_reach_grant` only after the write succeeded, so a failed write
  leaves no row claiming a change that did not happen. If the audit write
  itself fails, the failure is logged and the grant is not rolled back. That is
  by design: the grant already happened, and the audit records it, it does not
  authorise it.
- **Only capability plugins are granted** (`plugins/capabilityPlugins.ts`,
  `isCapabilityPlugin`). The plugin grant routes refuse a new grant of a plugin
  that is not a capability plugin (`integration`, `tool`, `skill`; a still
  installed retired `agent` package counts too) with
  `400 not_a_capability_plugin`. Never a capability: the agent runtime itself
  (`@idaria/orchestrator`), reference-only plugins, channels, models,
  archetypes, system modules and templates. Rows that already exist stay.
- **Preview draft agents are never addressable** (#2049). A Plugin Builder
  preview runs as an `agents` row with status `draft` under the reserved slug
  prefix `builder-preview-`: the registry never builds it, create refuses the
  prefix, only GET and DELETE are allowed on such a slug, and it is hidden from
  the directory, the first-run flow and every grant offer. It holds no grant
  row; the preview turn gets only the draft plugin's captured tools.

**Default agents.** Making an agent with every connected system a default
agent (`PUT /api/v1/operator/default-agents`, `change: 'default_agent'`) needs
the same confirmation and is audited as `agent.broad_reach_default`. Existing
grants on a live instance are unchanged by #2054; only new
installs stop attaching.

## 6. Defence in depth for cached data

The Odoo / external-system response cache and the in-memory conversation
history are convenience layers, not security layers. They:

- Honour the same scope filters as the underlying graph queries.
- Do not extend a credential's lifetime beyond the originating request.
- Are flushed on process restart; they are not a substitute for persistence.

### Rendered tables stay off the model wire (#1402)

`v4_render_answer` materializes the answer from the turn's real rows. Until
privacy-guard 0.10.0 a `format: table` render returned its `_pendingCanvasTree`
snapshot — real cell values — as the tool's `tool_result`, and the tool loop
always calls the model once more after a tool round, so every table render
sent those values to the provider (and a memory-tool call after it could
persist them). Since 0.10.0 (`@idaria/plugin-api` 1.33.0) `runV4Tool`
returns only a shape acknowledgement as `resultText` — the row count and the
column labels the model chose itself — and hands the snapshot back as
`PrivacyV4ToolResult.canvasSentinel`. The orchestrator gives that to the
turn's canvas-sentinel sink (the side channel every other canvas tool uses
before interning), never to the model. A guard that predates the field and
still embeds a `_pending*` sentinel in `resultText` is caught at the same
seam (`v4RenderSideChannel.ts`): the sentinel goes to the sink and the model
gets a kernel-authored note. The user-facing answer (`takeRenderedAnswerV4`)
and the verifier hand-over of its prose are unchanged.

### Data side channel: `deliver_data` rows never reach a model (#2085)

The kernel tool `deliver_data` (`src/triggers/deliverDataTool.ts`, spec 2042
§5.13) lets an agent show records without its model reading them. It runs
one of the agent's own read tools only after the audience-floor check
(`guardToolEgress`). "Own read tool" (`readToolsOf` in `index.ts`,
`dataActions.ts`) means a tool the agent was granted and is offered, that
declares no write capability, and that is neither a sub-agent's inner tool
(`via`) nor an MCP tool. The rows go to the turn's `TurnDataCollector` and
from there onto the answer as `data` (`SemanticAnswer`, `ChatTurnResult`,
`done`). `text` gets a markdown rendering of them after the prose and before
the AI disclosure (`sideChannelData.ts`); `textWithoutData` omits it. The
model gets a status only: row count, columns, or the refusal. The verifier
checks the prose only (`withoutDataText` in `verifierJudge.ts`), and an
answer it withholds (`verifier-blocked`) goes out without its data:
`withheldDone` and `withheldTurnResult` do not copy `data`.

Proactive messages from triggers (#2082) use the same channel for the rows
of a data action. A proactive message goes only to the context its trigger
was created in: any other target is refused when the trigger is created
(`targetAllowed` in `src/triggers/wiring.ts`). Delivery into other contexts
stays refused.

Within that context, discretion (§5.11, INV-9, #2079) holds for trigger
output too:

- When an agent sets a trigger, the trigger stores its conversation's context
  key, the room's roster as the turn resolved it, and the creating turn's
  label set (`currentTurn` in `src/triggers/wiring.ts`; the
  `agent_triggers.labels` column). The roster is stored on its own. The room
  label inside the label set is an intersection with older turns of the room,
  so it can name fewer readers than the room has.
- A turn without origin (the owner's private context) gets the owner as its
  reader only when the trigger delivers into the owner's own web chat.
  Anywhere else the readers are unknown, and anything labelled is refused.
- A post or delivery the room may not receive is refused when the trigger is
  set (`Error: (discretion)`), not only on every firing.
- A firing's turn runs seeded with them (`runWithSeededDiscretion`,
  `discretion/seededTurn.ts`). It is a labelled turn of that conversation, and
  its answer passes the same people-egress check as a person's turn.
- An answer refused there is not sent; nobody asked, so there is nothing to
  decline. The refusal counts as a failure for the trigger's breaker.
- A templated post or a delivery is checked against the stored labels before
  it goes out (`refusedByDiscretion` in `kernelExecutors.ts`) and is refused
  as a whole.
- A damaged stored record fails closed: unknown readers and an unreadable
  label set. It is never read as "no discretion".

Residual: the readers are a snapshot taken when the trigger was created. A
person who joins the conversation later is not among them, and the trigger's
output can still reach them there until the trigger ends (at most 30 days for
recurring triggers, 90 for a one-shot). Further residuals:

- Triggers from routines, schedules and batch jobs were not created in a
  conversation and carry no labels; routines run under their owner's
  identity.
- Agent triggers set before this change carry none either (`[]`). Their posts
  and deliveries go out unchecked, as before, until they end.
- An agent on the `claude-cli` runtime has no labelled turn, so its triggers
  carry no labels.
- A firing turn's withheld answer is recognised by its text
  (`isAnswerWithheldText`). If that text changes, the decline line is posted
  instead. It reveals nothing of the withheld content.

## 6a. Dataset link keys — a deliberate identity handle inside the Privacy Shield

Uploaded CSV/XLSX rows are PII-masked at import (encrypted at rest since §6b;
irreversibly only on an install with no dataset secret at all), and a surrogate
depends on that file's value set: one surrogate map spans the whole table, so
distinct values keep distinct surrogates (#1546). Two uploads of the same people
therefore share no identity, and the C0 baseline does not detect names at all —
a `Name` column is clear at rest yet masked downstream by the v4 shape
classifier, which then refuses it as a verb key. Cross-file de-duplication was
impossible without letting the model see names.

The resolution is `datasetLinkKey.ts`: every string column gets a companion
`__k_<column>` = `HMAC-SHA256(secret, ownerIdariaUserId ‖ "\n" ‖ normalize(raw))`,
truncated to 16 hex chars with a guaranteed digit. The model **does** see this
handle in clear — that is the point, and it is a deliberate weakening relative to
"irreversible per file". What keeps it inside the shield:

- **Not invertible, not guess-testable.** Without the process-held secret a key
  neither reveals nor confirms a value. Filters on `__k_*` are refused
  server-side on both paths, `query_dataset` and the `v4_filter` verb (#1560,
  `validatePredicate`), so the model cannot pair a chosen value with its key;
  a key is a `v4_join`/`v4_distinct` key only.
- **Keyed per user, not per tenant.** Datasets are owner-scoped everywhere
  (`queryDatasetRows(datasetId, ownerId)`, route session id, orchestrator
  `resolvedIdariaUserId` — one id space). A per-user key adds no linkability the
  owner did not already have; a tenant-wide key would. Consequence to keep in
  mind: the user-id string is part of the MAC input, so an identity merge or a
  future dataset-sharing feature de-links older uploads — by design, not by bug.
- **Classification rules untouched.** The key clears as `safe-cleartext` via the
  existing S5 `id` rule; `requireSafe` in the verb engine is unchanged. Masked
  columns are still never keys.
- **Secret lifecycle.** `DATASET_LINK_KEY_SECRET`, or HKDF from `VAULT_KEY`
  (`omadia/dataset-link-key/v1`) when unset. Without `VAULT_KEY` the vault runs
  on the dev key file (`/data/.dev-vault.key`, refused under
  `NODE_ENV=production`); the middleware hands that key to the dataset
  resolvers at boot (`setDatasetVaultKeyFallback`, #1546), so the default
  Compose stack gets link keys and encrypted cells as well. Rotating either re-keys every
  future import; older datasets stop linking with newer ones. No key material
  is ever written to a dataset.
- **Residual.** A pre-existing `query_rows` filter oracle on clear-at-rest
  columns (`contains` on `Name`) can, in principle, associate a probed row with
  its now-stable handle. The handle is worthless outside this user's datasets.

### 6b. Uploaded PII cells: encrypted at rest, cleartext only server-side

Until this change a cell the import scan flagged was **masked irreversibly**
(#430/#727): the surrogate was persisted, the real value gone. That made every
downstream use wrong for the person entitled to the data — a merged contact
list showed `lukas.becker@example.net` in every row (each cell got the first
pseudonym candidate) and the Excel export of it was worthless. The import still
did that on an install without a dataset secret until #1546: a fresh surrogate
map per cell. The map now spans the table, and such an install is rare (see the
secret lifecycle in §6a).

The shield's boundary is the **model**, not the server. Flagged cells are now
stored as `enc1:<base64url(iv ‖ tag ‖ ciphertext)>` — AES-256-GCM under
`HKDF(dataset secret, "omadia/dataset-cell-encryption/v1")`, with the owner id
and column name as AAD, so a ciphertext cannot be replayed into another user's
dataset or another column. Who gets cleartext:

| Reader | Sees |
|---|---|
| `query_dataset` **behind** the Privacy Shield (turn carries a privacy handle ⇒ result is interned) | real values — into the turn store; the model gets a digest, `v4_render_answer`/`create_xlsx` resolve them server-side |
| `query_dataset` **without** a guard (result would reach the model in clear) | re-masked on read, one pseudonym map per page |
| owner's `GET /api/v1/datasets/:id/rows` | real values (it is their data) |
| `read_attachment` on the uploaded file (intern-exempt: its result reaches the model as returned) | nothing — refused with an `Error:` that points to `query_dataset` (§6f) |
| any reader without the key | `[verschlüsselt — Schlüssel nicht verfügbar]`, never garbage, never a throw |

The chat-attachment ingest applies the same rule (`detectTabularFormat`): a
table becomes a dataset or is refused (`[attachment-not-ingested]`), and is
never inlined into the prompt as `[attachment-content]` text, with prompt
masking on or off.

Two things this rests on: (1) `query_dataset` is **not** intern-exempt
(`privacyInternPolicy.ts`) — the day it becomes exempt, the "behind the shield"
branch above is a leak; the test `datasetCellCrypto.test.ts` pins the reveal
condition to the presence of the turn's privacy handle, which is the same
signal the orchestrator uses to intern — and when that interning THROWS, the
orchestrator withholds this tool's rows, as it withholds every tool's result
it could not intern (`dispatchTool`, `internFailedNotice`; `query_dataset`
keeps its own notice): the rows carry cleartext precisely because interning
was expected.
(2) The v4 shape classifier now runs the C0 baseline's identity types (e-mail,
IBAN, phone, address, id number — deliberately not `date`/`amount`, which must
stay filterable) as its one-way `detector` booster: a digits-only phone column
would otherwise clear as an `id` handle, and a small dataset's digest inlines
every value of a safe column. (3) The `[dataset-imported]` fact promises real
values in render/export only when a privacy handle is active in the turn;
without one it says plainly that exports show surrogates.

Unchanged: names (C0 does not detect them) are stored in clear as before;
rows imported before this change hold irreversible surrogates and pass through
untouched. Rotating the secret (or `VAULT_KEY` when no explicit secret is set)
makes existing ciphertexts unreadable — an operational decision to announce, not
a silent `fly secrets set`; on the dev key file that means deleting the file.
Without any secret (only a caller that passes none, e.g. a test; the middleware
always has the vault key since #1546) the import falls back to irreversible
masking with distinct surrogates. A chat upload says so in the
`[dataset-imported]` fact; an import on `/admin/datasets` has no turn and no
fact, which is why the middleware no longer runs without a secret. Datasets
imported before #1546 on such an install keep their collapsed surrogates:
re-import them.

### 6c. Tool errors: thrown text withheld, returned text redacted (#1105, #1097)

A tool result that is control flow — the `Error:` tool-error convention, or the
MCP connect prompt the kernel produced — is not interned, so the model can read
the hint and self-correct. Not interned is not unchecked: a tool error is not
sanitized text. An ORM echoes the row it failed on, a driver the bound
parameters, a remote MCP server whatever its error body quotes. Every seam that
hands a tool result to a model therefore routes a tool error through one helper,
`toolErrorRedaction.ts` (`@idaria/orchestrator`), and the policy follows where
the text came from, not its shape:

| Carrier | What the model reads | Receipt entry (`toolErrors`) |
|---|---|---|
| A handler **threw** | The withheld notice: ``Error: tool `<name>` failed with <ErrorClass> (code <code>) [ref <ref>] …`` — class name and a sanitised code (`describeThrownError`, `@idaria/plugin-api`), never the message; it also says the outcome is unknown and not to repeat a call that changes data. A refusal is the one exception (below) | `thrown` / `withheld` |
| A handler **returned** an `Error:` string | The text after the prefix, run through the provider's `redactToolErrorText`: the C0 identity types (e-mail, IBAN, phone, address, id number — not `date` or `amount`, which are hints), the operator deny-list (#760) and C1, each span replaced irreversibly by `[masked:<type>]`. **Withheld** whole instead when the text is exception-shaped (a record echo as JSON, as a Python dict, or as a JavaScript object or `Map` the way `util.inspect`, `console.log` and `%o` print it; a record printed with keyword fields — a Python dataclass, a Kotlin data class or Lombok `toString`, a Java record or `Map` — or with positional values, one of them quoted (`Record(42, 'Jane Doe', …)`), or with Go's bare `Key:value` fields; a personal field such as `name=`, `email=` or `phone=` printed as a bare `key=value` pair outside a record; a stack trace; a Postgres `DETAIL:` line, a `Failing row contains (…)` or a `Key (…)=(…)` detail), longer than 4096 characters, or the provider cannot check it | `returned` / `redacted` (with span types) or `withheld` |
| The MCP **connect prompt** (`🔒 The MCP server "…`) that `McpManager.handleFailure` produced **in the same dispatch** | Byte-identical: its connect URL and `<mcp-auth-required>` block must survive. Recognised by per-dispatch provenance, never by its prefix: any other text that starts like the prompt is tool data and is interned | `mcp_auth_prompt` / `passed` |

The seams, each applying the helper after the operator bypass and before
interning, and for an intern-exempt tool before the exemption (the exemption
covers the tool's result, not its error):

- `Orchestrator.dispatchTool` — the one choke point for both chat loops and
  the streaming slots. It never rejects: a thrown error
  resolves as the notice, also with the dispatch deadline disabled. The loops'
  own rejection handlers are backstops that build the same notice.
- `Orchestrator.dispatchToolDeadlined` and `Orchestrator.guardReplayResult`
  (the returned carrier on the chat path and on MCP input replay).
- `ToolDispatchService` (loopback and public dispatcher): `thrownResult` for a
  throw — the same withheld notice, no longer an interned dataset — and
  `afterDispatch` for a returned error. The handler itself runs with the
  dispatch's privacy handle as the ambient `turnContext.privacyHandle`
  (`runHandlerInPrivacyScope`, `handlerPrivacyScope.ts`), so the sub-agent
  seam below applies beneath this dispatcher too.
- `LocalSubAgent.dispatch`: both carriers, under whichever handle its domain
  tool was dispatched with. An inner tool throw becomes an `is_error` tool
  result the sub-agent can answer around, instead of aborting the sub-agent.
  The call may have taken effect before it threw (a write commits, then its
  response times out), so the notice says the outcome is unknown, and the
  sub-agent refuses an identical repeat (same tool, same canonical input) for
  the rest of the run, with or without a privacy provider
  (`subAgentUnknownOutcome.ts`). That covers a tool whose wrapper caught the
  exception and returned the withheld notice, too (the tool bridges,
  `toolErrorFromException`): `isWithheldToolErrorNotice` recognises it by
  shape, so a tool that imitates the shape only blocks its own repeat. A
  different input still runs, and so does a retry after an ordinary returned
  `Error:` hint. Since the replay ledger (§7c) the same refusal holds for the
  whole request in the orchestrator's buffered and streaming tool loops and
  in a subscription-CLI sub-agent's loopback dispatch (the request's
  `turnContext.toolReplayLedger`, any seam), except for a kernel tool known to
  be read-only; it answers with the same notice.

**Per entry point.** What reaches a model provider depends on where the call
came in:

| Entry point | Handle a sub-agent's model loop runs under | Tool errors on any model wire |
|---|---|---|
| Chat turn (`Orchestrator`, privacy provider installed) | The turn's handle, inherited through `turnContext` | Withheld or redacted at every seam, receipted |
| Public MCP endpoint (`/api/v1/mcp`) | The call's fail-closed gate, as its nested handle `forNestedCalls()` | Withheld for the sub-agent's model (the gate redacts nothing); the API caller gets a masked result, a dispatcher notice for a throw, or a refusal for a returned `Error:` text |
| Loopback MCP for the subscription CLI | The CLI turn's own handle (ADR-0195); a CLI sub-agent in a guarded turn inherits the caller's through `turnContext` | Withheld or redacted at every seam, receipted |

| Public MCP endpoint (`/api/v1/mcp`) | The call's fail-closed gate, as its nested handle `forNestedCalls()` | Withheld for the sub-agent's model (the gate redacts nothing); the API caller gets a masked result, a dispatcher notice for a throw, or a generic `isError` result without the tool's text for a returned `Error:` text (ADR-0212) |
| Loopback MCP for the subscription CLI | None (§3a, #1087) | Raw — see Residuals |
| Any path without a privacy provider | None | Raw (parity) |

On the public endpoint the gate's nested handle interns a sub-agent's inner
tool results through the same fail-closed masking and keeps the operator
bypass off. Its masking never satisfies the endpoint's `masked()` check — that
signal stays about the call's own result — but a failure inside the sub-agent
discards the call (`maskingFailed()`). No tool runs there without a handle: a
call with no provider installed is refused while masking is required, the
endpoint refuses a dispatcher that cannot receive the gate (no `withPrivacy`)
before dispatch, and the wired dispatcher runs no handler without one
(`requirePrivacyHandle`). `test/publicMcp/publicMcpSubAgentPrivacy.test.ts`
drives a real `LocalSubAgent` through the production wiring and asserts on
what its provider receives.

**File producers on the public endpoint (#2305, ADR-0271).** Intern-exempt tools stay
unservable (`isPubliclyServableTool`), with one exception: `PUBLIC_RESULT_CHECKED_TOOLS`
(`render_diagram`, `create_xlsx`, `create_docx`), whose result is the produced file's metadata
and link. Each such result is read by the shield's free-text detectors
(`PublicMcpPrivacyGate.checkResult` → `redactToolErrorText`) inside `validateResult`, before it
is served or retained by the idempotency store. Only a clean verdict sets `resultChecked()`: no
span, detector not degraded. A span, `withheld`, a degraded C1, a provider without the
contract, or a throw leaves it unset, and `assertMaskingCrossed` refuses the call like an
unmasked result (`masked() || resultChecked()` is the bar). Residual: the check covers what the
endpoint returns, not the bytes behind the signed link, which are the caller's own input. Each
public request finalizes its privacy turn once its work settles, so interned datasets and C1
caches of public requests are not kept.

The kernel's own refusals from `dispatchToolInner` (tool unavailable, not
granted, unknown tool) name only the tool and its plugin; they are exempted by
per-dispatch provenance, never by their shape, so a provider that cannot
redact does not blind the model to its own plumbing.

**Connect-prompt provenance.** The connect prompt is exempted the same way.
Each seam opens an `McpAuthPromptMint` (`mcp/mcpAuthPromptMint.ts`) around one
dispatch: a chat-path tool call, an MCP input replay, a `ToolDispatchService`
call, a sub-agent's tool call. `McpManager.handleFailure` records the exact
prompt it returns into the open dispatch's mint and every mint around it (a
sub-agent's tool call is part of the parent's dispatch; sibling dispatches
never share one), and the seam asks `isGuardedControlFlowResult(result, mint)`:
the `Error:` prefix, or a result equal byte for byte to a prompt recorded in
that dispatch. A remote server can
put the prefix at the start of a text block (`renderToolResult` passes those
through verbatim); it cannot write the mint, and a result equal to a recorded
prompt carries nothing the prompt did not. Any other text that starts like the
prompt is tool data and is interned, and `guardControlFlowResult`, if handed
one anyway, applies the returned-error policy. The mint has its own
`AsyncLocalStorage` rather than a turn-context field: the standalone
dispatcher runs outside a turn, and the skill-binding and plugin `ctx.mcp`
paths re-scope the turn context with a rebuilt store.

**Producers.** The in-tree wrappers that returned `Error: ${err.message}` keep
only text they write themselves (typed quota/auth/config errors, a provider's
or renderer's HTTP status, kernel refusals, a schema miss on the model's own
input) and return the withheld notice for any other exception through
`toolErrorFromException` (`@idaria/plugin-api`): the three platform tool
bridges (`bridgedToolError`), web search, diagrams, discussion, transcription,
`manage_routine`, `query_dataset`, the long-running task handlers and
`createDomainTool`. The last one matters because `subAgentResultV4` hands a
sub-agent's final text to the parent unchanged once the sub-agent interned a
dataset. A typed error is not authored text just because the plugin defines
its class: the web-search providers and the Kroki client used to fold a
caught transport exception and an upstream response body (Kroki quotes the
diagram source back) into the message. Both now ride on `cause` and `body`,
and the two tools build their result from the provider id or diagram kind and
the HTTP status alone, never from the message, logging the error with its
cause and body under the result's ref. The seam is the backstop for every
producer that still returns exception text: external plugins, the office
plugin, remote MCP error bodies. It does not catch a name in running prose
without C1, which is why a wrapper must not forward foreign text in the first
place.

**Diagnostics.** The full error — message, stack, cause — is logged once, at
error level, under the notice's `ref`: the turn's correlation id on the chat
and sub-agent paths (#641 — the id a degraded turn shows as
`<turn-incomplete ref="…">`), the caller's request id on the dispatcher path
when it sent one, otherwise a fresh `err_…` token. The server log is the only
place the driver text can be recovered. Receipt entries are PII-free by
contract: tool name, carrier, outcome, byte count, masked span types.

**Provider pairing.** `redactToolErrorText` and `recordToolError` are optional
members of `PrivacyGuardService` (`@idaria/plugin-api` 1.20.0). The bundled
`@idaria/plugin-privacy-guard` implements both from 0.6.0 on, together with
the verifier's members (§6e). The plugin is not on the Hub, and a ZIP that
claims its id is refused (`package.id_conflict_bundled`) unless the operator
set `PLUGIN_ALLOW_BUNDLED_ID_OVERRIDE=1`. A provider without the redactor is
therefore an older copy someone put in place of the bundled one on purpose,
or another `privacy.redact@1` provider. It makes the kernel withhold every
returned `Error:` text (fail closed) and log `does not implement
redactToolErrorText` once per process. The public MCP gate
(`createFailClosedPrivacyGate`) answers `redactToolErrorText` with `withheld`,
so a returned error is refused as unmasked content by `assertMaskingCrossed`,
while a thrown error's notice is dispatcher-authored (`origin: 'dispatcher'`)
and served. Its nested handle gives a domain tool's sub-agent the same answer,
so that sub-agent's model reads the withheld notice, never a redacted hint,
and no per-turn detector state builds up for a request that is never
finalized.

**Residuals.**

- Parity: without a privacy provider nothing is masked, tool results included,
  so thrown and returned error text reaches the model raw — on the public MCP
  endpoint too, but only when an operator set
  `PUBLIC_MCP_ALLOW_WITHOUT_PRIVACY_MASKING`. The same holds for a returned
  error of a plugin, tool or MCP server the operator set to bypass; a thrown
  message is withheld even under bypass. The intern-exempt self tools
  (`privacyInternPolicy.ts`) get no such pass: their errors are redacted or
  withheld like any tool's.
- On the public MCP endpoint a sub-agent cannot correct itself from an inner
  error hint, since the gate withholds that text, and the endpoint has no
  sub-agent dataset bridge: the sub-agent's answer is interned again as data.
- A plugin tool that asks a model itself through `ctx.llm` inside a guarded
  turn has its request masked by the accessor (`pluginLlmPrivacy.ts`,
  ADR-0017): the turn's masked values are re-masked always, the detectors run
  when `mask_user_prompt` is on, and a `blocked` outcome refuses the call. The
  answer is restored before the plugin reads it. Outside a turn (jobs, routes)
  the request still goes out as the plugin built it.
- The subscription-CLI path runs under the turn's own privacy handle since
  ADR-0195 (§3a, #2239), so both carriers take the same seams as in-process. A
  guarded CLI turn that gets no handle is refused before the spawn
  (`CLI_PRIVACY_GUARD_ACTIVE_LOG`); the CLI runs unmasked only on an instance
  without a guard, and the Builder/preview CLI sub-agents run as operator jobs
  outside the shield (ADR-0196).
- C0 detects no names; C1 does when it is configured. Without C1 a returned
  error keeps a name that stands in running prose, or in a record the
  classifier does not recognise as one: positional fields
  (`Partner(42, 'Jane Doe')`, Go's `%v`) or `name=…` pairs outside any
  record. A record echo in one of the shapes in the table is withheld whole.
- An identical repeat (same tool, same canonical input) of a call that ended
  in an exception is refused within a request — by `LocalSubAgent` per run,
  and by the request's ledger in the parent chat loops and in a
  subscription-CLI sub-agent's loopback dispatch (§7c). The subscription-CLI
  chat agent itself runs no orchestrator turn and refuses nothing, two
  identical calls in the same parallel batch both run, and no loop blocks a
  repeat with another input, or one after a returned failure whose outcome
  is just as unknown (an MCP request timeout). Tools carry no
  write-capability metadata; running a write at most once needs it, together
  with an idempotency key (handoff §13).
- A connect prompt produced by a sub-agent's tool call passes the parent seam
  as control flow only when the sub-agent's answer repeats it byte for byte.
  Any other answer takes the ordinary sub-agent path: interned, or bridged
  with the datasets the sub-agent interned. On the interned path a Connect
  block inside a paraphrased answer does not reach the final answer the chat
  UI scans for it.
- Two server-side sinks read the raw result before the seam:
  `captureRawToolResult` (routine templates) and the MCP → Knowledge-Graph
  ingest (#459), which stores a value-free byte count for a non-JSON error
  unless the server is bypassed.
- The run-trace `error` channel for turn-level failures is outside this policy.
- One sub-agent failure can produce two receipt entries, one from the
  sub-agent's seam and one from the parent's.

The predicate every seam consults, `isGuardedControlFlowResult`
(`toolErrorRedaction.ts`), is **anchored**: the `Error:` prefix, or a whole
result equal to a connect prompt minted in that dispatch. It never matches a
substring, so a marker planted in one cell cannot unmask a multi-row result
such as a decrypted `query_dataset` page (§6b). `isControlFlowToolResult`
(`@idaria/plugin-api`) still classifies by prefix alone, and no seam decides
with it; the privacy guard uses it only to flag a rendered one-cell dataset as
a failure. The shape classifier has **no** control-flow exemption — verbs
re-classify derived datasets, so one would turn `filter` + `select` into a
cleartext channel.

#### A plugin tool that refuses the call (`ToolRefusalError`, #1343)

One kind of exception is written for the model. `@idaria/plugin-api` 1.28.0
adds `ToolRefusalError`: a plugin tool throws it when it did not carry the call
out, and its message says why (a host the plugin may not reach, a precondition
the operator has to change). The kernel's own `ctx.http` permission errors
count as refusals too: `HttpForbiddenError`, `HttpBlockedAddressError` and
`HttpRateLimitError`, each thrown before a request leaves the middleware. Both
are recognised in `modelReadableToolErrorMessage` (`toolErrorNotice.ts`), the
plugin error by `name === 'ToolRefusalError'` (a plugin bundles its own copy
of the package, so `instanceof` would miss it), the kernel errors by name AND
by the message shape idaria writes (`plugin '<id>' is not permitted to reach…`,
`plugin '<id>' exceeded its…`), so a library error that only shares the name
stays withheld.

The model then reads ``Error: tool `<name>` refused the call: <message>``
instead of the withheld notice, with control characters stripped and the
message cut at 600 characters (`MAX_REFUSAL_MESSAGE_CHARS`). A message with a
line break is withheld like any exception: a refusal is a sentence, and the
exception-shape detectors are line-based (a stack trace flattened into one
line would slip past them). A kernel `ctx.http` block the tool did not catch
reads ``Error: tool `<name>` was stopped by idaria: <message> …`` and keeps
the outcome-unknown clause and marker (`isUnknownOutcomeToolErrorNotice`): the
block is idaria's, but the tool may have written something before it. That text is a
control-flow result, not a pass: under a privacy provider it goes through the
returned-error policy above (`guardControlFlowResult`), so it is redacted, and
withheld whole when it is exception-shaped. The `ToolRefusalError` notice
carries no "outcome unknown" clause and `LocalSubAgent` sets no
outcome-unknown marker for it, because nothing was carried out — the plugin
asserts that by throwing it. `toolErrorFromException` gives a wrapper the
same refusal notice. Every other exception, of a plugin or of the kernel, stays
withheld. A plugin author decides what a refusal message says; it must carry
no record, response body or upstream error text, and the redactor is the
backstop, not the guarantee.

### 6d. `agents.privacy_profile` is not a Privacy Shield control (#978)

`agents.privacy_profile` (`'strict' | 'default'`, CHECK since migration `0001`) is written by the operator API (`POST` / `PATCH /api/v1/operator/agents`) and `scripts/agents-apply.ts`, and reported by `GET /api/v1/operator/agents`, `GET /api/v1/operator/agents/enabled`, `POST /api/v1/operator/agents/resolve-channel` and the Agent Builder graph (`agentNode()` in `routes/agentBuilder.ts`; contract field `AgentNode.privacyProfile` in `@idaria/plugin-api`). No runtime path reads it: `AgentRuntimeConfig` has no posture field, `buildForAgent` does not forward the value, and nothing branches on `'strict'`. What masks a turn is the `privacy.redact@1` provider, reached through the late-bound `OrchestratorDeps.privacyGuard` lookup that the registry passes unchanged into every agent's build, plus the tool-name-only exemptions in `privacyInternPolicy.ts`; neither receives the agent's profile. `strict` therefore behaves exactly like `default`, including for the first-boot fallback agent that `registry/onboarding.ts` seeds as `strict`: a `strict` value in the table, the API or the UI is not evidence that an agent's traffic is masked.

Since #978 a change to the value is a metadata `update` (registry row refreshed, live orchestrator kept), not a `rebuild`; the web UI no longer offers a toggle and labels the value "(not enforced)"; migration `0061` records the status as a column comment. Making `strict` enforce anything is a security decision that must update this section: the posture has to reach `AgentRuntimeConfig`, survive the sub-agent boundary (`turnContext.privacyHandle` in `localSubAgent.ts` / `toolDispatchService.ts`), go back into `runtimeChangeReasons` in `applyDiff.ts`, and it changes behaviour for the seeded fallback agent without operator action (open decision: `docs/middleware-agent-handoff.md` §13).

### 6e. The answer verifier's model requests run under the turn's privacy view

The answer verifier (`verifier@1`, wrapped around the orchestrator by
`VerifierService` whenever the bundle is published) sends model requests
AFTER the turn produced its answer: one claim extraction and one
evidence-judge request per soft claim (two on a confirmed contradiction). In
`enforce` mode it may re-enter the turn — a borderline resample, a correction
retry (§7c) — and each re-entry is a pass of its own whose answer is verified
the same way. The requests used to run outside the turn's privacy scope, on
the restored answer, with raw knowledge-graph evidence, after the receipt had
been written. They are now bound to the privacy handle of the pass whose
answer they check:

- **Hand-over instead of finalize.** Before every pass it runs (first run,
  borderline resample, correction retry — on `chat()` and on the stream), the
  wrapper calls `markPrivacyFinalizeHeld(input)`. The pass then does not
  finalize: it returns without a receipt and hands a
  `PrivacyEgressContinuation` (`harness-orchestrator/src/privacyEgress.ts`)
  over, keyed on the caller's input object (one-shot mark, weak maps). Both
  finalize sites hand over — buffered `runTurn` and streaming `done` (the
  third, streaming Direct Line, went with Direct Line itself, spec 2042).
  Every verifier request about a pass's answer goes
  through that pass's continuation, and every pass that handed over is
  finalized exactly once, after them (`EgressLedger` on `chat()`,
  `StreamPasses` on the stream; also on errors, abandoned re-entries and
  early client exits). That drops the pass's surrogate map, dataset store and
  C1 cache, and its receipt covers the pass and the verifier's requests about
  it, with the model attribution captured at hand-over. A pass that throws,
  or whose stream ends before `done` (an `error`, a client that leaves —
  also during the stream's prelude, at the `onBeforeTurn` annotations, after
  an MCP input-card replay put its result into the turn's privacy state),
  hands nothing over: the orchestrator finalizes it itself
  (`closeUndeliveredPass`), clears the turn's auth context and keeps its
  receipt like any other pass's — it used to drop it. A request has one
  hash-chained `turn_receipts` row: the pass writes it when the request
  cannot be re-entered; otherwise every pass's receipt — a pass that threw,
  was abandoned or was cut off by the client included — is merged into the
  request's one row, written once when the verifier is done with the request
  (`requestReceipts.ts`, §7c). Every pass with a receipt offers to own that
  row, and the earliest pass owns it — in pass order, not in the order the
  passes are finalized: the first run whenever it had a receipt, also when
  its continuation is finalized after a re-entry; otherwise the earliest
  re-entry that had one, so a request whose only receipt is a failed or
  abandoned re-entry's still gets its row.
- **What the verifier sees.** The extractor gets the turn's WIRE view, as the
  turn recorded it (`TurnContextValue.wireView`): the prompt exactly as the
  turn's model received it — normalised (an MCP input-card reply is its label,
  never the envelope with the values the user typed for a third-party server)
  and masked under the turn's `mask_user_prompt` policy (as written when the
  operator left it off — the turn's own model saw the same) — and the answer as
  the model wrote it, before restore. The request is admitted through the view
  (`admitWireView`, one verifier request in the receipt) but never masked a
  second time, which would read the turn's placeholders as new values. The
  extractor's one repair attempt (an unusable `record_claims` response) is a
  request of its own: admitted again, counted again, the same wire view plus
  fixed static prose — and not sent at all if the view does not admit it. The
  pipeline's own `userMessage` (server-side checks; the extraction prompt when
  no shield is installed) is the same normalised text, never the envelope.
  A server-rendered v4 answer (`answerSource: 'privacy-render'`, real values
  the model never saw) and the privacy refusal are never
  verified (`verifierGate`; what `enforce` delivers instead is in §7c). The
  extraction window and the verbatim guard (§7c) apply to the wire answer,
  the text the model saw. Claims come back with placeholders and are
  restored server-side (`harness-verifier/src/claimRestore.ts`); an amount or
  date the model parsed from a placeholder is re-read from the real literal
  it stands for, never compared as the placeholder's value. A claim that
  does not map back onto the answer the user was shown never reaches a
  checker — one whose span cut through a placeholder, an amount or date no
  single real literal can be tied to, and a date or graph-id claim whose
  check would then read the whole restored sentence — and it is not dropped
  without a trace: the extraction reports it as the `claims_not_restored`
  coverage gap, so such an answer is never `approved` (§7c). The
  deterministic re-query and the graph lookup run on real values and never
  leave the process.
- **Evidence is projected regardless of the flag.** The judge's claim,
  context and knowledge-graph evidence are projected in ONE call per request
  through the turn's surrogate map (`projectVerifierText`): identity-shaped C0
  spans, the operator deny-list, the C1 detector when wired, the node's display
  name and free-text fields (`EvidenceSnippet.identityValues`, deny-by-default
  like the v4 classifier), and the turn's known real values. Dates and amounts
  stay, as in a v4 digest. Node ids never leave the process (an ingested
  record's id can embed an external key or a channel user id): the request
  names each snippet by a handle minted for that request (`ev-1`, `ev-2`, …),
  the handle the judge cites is resolved to its snippet server-side (a handle
  the request did not print resolves to nothing), and a node id or a string
  record key (`id=…`) that the evidence text repeats is always replaced like a
  display name. Numeric record keys stay, as in a v4 digest. One map means the
  same person is the same placeholder in claim and evidence, so the judge can
  still verify. A real value that equals a surrogate minted earlier in the
  turn blocks the request.
  Evidence is capped (3 snippets × 1200 chars) and the C1 timeout/degrade
  latch applies as for the prompt. Because a contradiction judged on
  placeholders can be an artefact of the substitution, it is reported as
  `unverified` (`cause: 'contradiction_unconfirmed'`), never as a
  contradiction: it buys no correction retry, and since 2026-10-08 `enforce`
  releases the answer with the "could not be confirmed automatically"
  disclaimer (§7c). A contradiction judged on a request the shield masked
  therefore cannot stop an answer; one judged on a request masking left
  unchanged is rechecked and still can, and so can the deterministic
  re-query on real values, the citation checks and the trace checks.
- **Fail closed.** A blocked mask or projection sends nothing: a blocked
  extraction request rejects, so the verdict is `unavailable` /
  `extractor_error`, never an empty extraction; a blocked judge request
  leaves its claim `unverified` with `cause: 'check_failed'`. With a shield
  installed but no continuation handed back, the wrapper does not verify at
  all (`verifierGate`; `enforce` withholds the answer as `unavailable` /
  `privacy_shield`). A provider without `projectVerifierText` blocks every
  judge request, so an answer whose checks all go to the judge has every
  check fail and `enforce` withholds it (`check_failed`). One without `countUnresolvedSurrogates` reports no
  placeholders, so the check under **Correction retry** never keeps a second
  answer back. The bundled privacy guard implements both from 0.6.0 on.
- **Correction retry.** The hint carries no verifier evidence, with or
  without a shield (§7c): it names the contradicted claims, the turn's own
  tool names and call ids and fixed text — no truth values, no value-bearing
  detail (`Δ=…`, the judge's rationale). The claims are cut from the restored
  answer, so they can hold real values: when the contradicted pass's policy
  would still alter the hint (`maskWouldAlter`, a preview that adds nothing
  to the receipt), the retry is withheld (badge `failed`). A hint that passes
  is masked once, by the retry's own pass, like its prompt
  (`wireExtraSystemHint`) — never twice with different maps. A second answer
  that still carries unresolved placeholders (`countUnresolvedSurrogates` —
  the model reworded one and restore could not map it back) never replaces
  the first: a retry answer is then not even judged, and a blocked re-sample
  taken over a borderline first answer is not shown, whether the retry then
  ran, failed or was withheld. The verdict stays the one the earlier passes
  earned (`failed`), and `enforce` withholds a contradicted answer (§7c).
  Restore only maps a placeholder's exact string back, so the check also
  compares dates and amounts by value (`valueLiterals.ts`): a date placeholder
  written as ISO, slashed, unpadded or with a written month (six locales), or
  an amount placeholder regrouped or given a scale word ("Tsd.", "k", "T€",
  "Mio."), still counts. A date or amount literal whose value cannot be read
  matches every placeholder of its kind (fail closed). Open (handoff §13):
  spelled-out numbers and dates without a year are not read, and minting
  compares strings, so a real date or amount can get a placeholder of the
  same value in another spelling — the request then carries that value, and
  the check flags the restored real value, which only withholds a second
  answer.
- **Receipt.** Verifier spans are booked in `PrivacyReceipt.verifierEgress`
  (request count + span types), never in `maskedPromptSpans`; a turn whose
  only privacy-relevant event was the verifier still gets a receipt. Merged
  over a request's passes, the request counts add up and the span types are
  united (`mergePrivacyReceipts`). On streaming turns `done` is held until
  the inner stream has drained (steering and turn-auth cleanup run first)
  and the verifier finished — in `enforce` until every pass was finalized —
  then goes out with the receipt, followed by the `verifier` event.

Callers: every `bundle.agent` caller goes through the wrapper — chat routes,
channel adapters, trigger turns (`src/triggers/kernelExecutors.ts`, which
replaced the Agent Builder `scheduleWorker.ts`) and conductor steps
(`realStepEffects.ts`, `builderAgent.ts`). The subscription-CLI chat runtime
is never wrapped (§3a); the verifier's own provider cannot be `claude-cli`
(#1583). Deliberately unchanged: `verifier_contradictions`
stores claim text, claimed and truth values restored to real values
(server-side, same trust zone as the session log); prompt masking stays
default-off, so the extraction request carries the raw prompt when the
operator chose so. Why a continuation and not the in-turn snapshot used for
fact extraction: the judge masks evidence fetched after the turn with the
live detectors and the same map, and only an unfinalized turn still has both.

Tests: `middleware/test/verifierServicePrivacyEgress.test.ts` and
`verifierServiceStreamPrivacyEgress.test.ts` (every pass of both modes
verified through its own view and finalized once, one receipt row per
request — a pass that threw or that the client left included — the privacy
refusal and the screening quarantine released in `enforce`),
`orchestratorPrivacyEgress.test.ts` and `verifierReentryRecords.test.ts` (a
pass that throws or is cut off keeps its receipt: its own row, or the
request's without taking it), `verifierPrivacyEgressEndToEnd.test.ts`,
`verifierCorrectionHintPrivacy.test.ts` (a hint the masking would alter is
not sent; one that passes is masked once, by the retry),
`verifierPipeline.test.ts` (a claim that does not restore is a coverage
gap), `verifierEvidenceHandles.test.ts` and
`privacyVerifierProjection.test.ts`.

### 6f. What the shield masks, and what reaches the model as it is

For idaria's own model requests, the Privacy Shield works through the turn's
privacy handle and, for the memory jobs that run outside a turn, through a
job-scoped mask (see "Memory jobs" below), and nowhere else (the public MCP
endpoint has a gate of its own, `createFailClosedPrivacyGate`, §6c). When a `privacy.redact@1` provider
is active, the orchestrator mints that handle for each turn
(`buildPrivacyHandle`, before the inbound screening gate) and threads it
through `turnContext` to the model requests of the turn's own call tree, the
agent's model loop and its sub-agents (`LocalSubAgent`, a domain tool's
sub-agent). The answer verifier's requests about the turn's answer go
through the same handle, which the turn hands over to them (§6e). In those
requests, and only there, the shield acts on four kinds of text:

- **Tool results, under `guarded` (the default).** A tool's result is interned
  into the turn's dataset store and the model gets an identity-free digest in
  its place (`internToolResultV4`). The results that skip this step are
  listed further down.
- **Tool errors, independent of `mask_user_prompt`.** For a tool that is not
  bypassed, intern-exempt tools included, a returned `Error:` text is redacted
  (or withheld whole) and a thrown one is withheld (§6c). A returned error of a
  plugin, tool or MCP server the operator set to bypass reaches the model as
  returned; a thrown error is withheld even under bypass (§6c, residuals). The
  seams check the bypass before they look for an `Error:` text, and
  `Orchestrator.dispatchTool`, `LocalSubAgent` and `ToolDispatchService` look
  for it in an intern-exempt tool's result before they hand that result over
  (`guardReplayResult`, the MCP input replay, checks the bypass only).
  `withholdThrownToolError` withholds a thrown message for every tool.
- **Replayed answers, independent of `mask_user_prompt`.** Every assistant
  answer a channel replays in `priorTurns` goes through
  `maskReplayedAnswer` before it reaches the turn's model
  (`maskPriorTurnsForWire`): the identity shapes of the C0 baseline (e-mail,
  IBAN, phone, address, ID number), the operator's deny-list and names when
  the C1 detector is configured, through the turn's prompt map, so the final
  answer gets the real values back. Dates and amounts stay, as in a v4
  digest. The spans count on the receipt as the turn's own egress, booked as
  earlier context (`maskedContextSpans`, #1541) and never as masked in the
  user's message. It fails closed like prompt masking (below): a
  failing C1 falls back to C0, and a detection failure or a surviving value
  blocks the turn (`PromptMaskBlockedError`). When a replayed answer (or the
  recalled chat context) crossed the wire with masked spans, the turn gets a
  data-free kernel note that placeholders in its earlier answers are the
  shield's and are no reason to correct them (#2341,
  `replayedAnswerNote.ts`, CLI path included).
- **Prompt text, only while `mask_user_prompt` is on.** The setting is off by
  default. While it is on, the user's message, document text inlined at
  upload, the user messages a channel replays in `priorTurns`, live steering text
  and a verifier correction hint are masked in the turn's own model
  requests through the turn's prompt map (`maskPromptForWire`): the C0
  baseline and the operator's deny-list, plus names when the C1 detector is
  configured. The turn's model and persona routing, its card routing, fact
  extraction and the memory-excerpt pass read that wire text, so they follow
  the setting too. While it is off, all of this reaches the model as typed.
  Masking fails closed only where the C0 baseline cannot run: if C0
  detection or the deny-list fails, or a detected span survives
  substitution, the guard reports `blocked` and the request is not sent
  unmasked (`PromptMaskBlockedError`: the turn answers with a privacy
  notice, a fact-extraction pass
  is skipped and a verifier re-entry is abandoned, §7c). If the configured
  C1 detector fails, C1 stays off for the rest of the turn and masking falls
  back to the C0 baseline (`c1DetectorFor`, logged as `promptMaskDegraded`),
  so names only C1 detects reach the model unmasked. Restoring real values
  in the final answer and in what is persisted is best-effort: a restore
  that throws is logged and leaves the surrogates in place
  (`restorePromptForPersistence`).
  **Tools get the real values (#1544).** The model writes its tool calls with
  the surrogates it saw. Before a data tool's handler runs, whole surrogates
  in its input (any letter case; not date or amount surrogates, not name
  parts) are restored (`restoreToolInputValues`, `promptSurrogateToolInput.ts`,
  in `Orchestrator.dispatchToolDeadlined` and `LocalSubAgent.dispatch`), so a
  search for a masked term finds it; a top-level MCP grant counts as such a
  tool. Kept on the surrogates: a domain tool that runs a sub-agent (its
  input is a question for a model; the sub-agent's inner data tools are
  restored in turn) and the intern-exempt stored-process tools, whose stored
  text is read back in clear in later turns that no longer know the value.
  **`memory` notes (#1841, ADR-0191, `memoryNoteSurrogates.ts`):** a
  surrogate is unique within one turn only, so a note stored with one turn's
  placeholder read as a fact about another value in a later turn. With
  `mask_user_prompt` on, every string of a `memory` input is restored with
  the turn's full map before the handler runs (a surrogate restore cannot map,
  or a throwing restore, refuses the call), and every `memory` result and the
  prefetched `/memories` index are masked through the reading turn's map
  (`maskUserPrompt`, origin `context`; blocked ⇒ withheld). A stored text that
  carries a surrogate the reading turn minted (a note from before the fix) is
  withheld with a notice; since #2296 so is one with a reserved-shape surrogate
  (`PLATZHALTER-*`, a pool name at `example.net`) of any earlier turn — per entry
  (a listing line, a `query_processes` hit; ADR-0296) — and the stored-process
  tools (`write_process`/`edit_process` restore, `query_processes`/
  `run_stored_process` re-mask) follow the same rule. Process ids are opaque
  (`process:<uuid>`, ADR-0295), so restored titles never reach the model
  through an id. Residuals: an old note's
  pool person name the reading turn did not mint is not recognisable; and because notes now hold real values,
  a value the reading turn's mask does not detect (a C1 name seen in the prompt
  context but not in the note, or a turn degraded to C0 after a C1 outage)
  reaches the model in clear — the same residual as recalled turns. Every tool result text a model gets, digests,
  bypassed results and errors included, is masked again with the turn's
  known values (`remaskPromptValues`: case-insensitive, whitespace in the
  value also matching `-`/`_`), and because restore only ever puts in a
  whole real value, every restored value is one the re-mask catches. The
  restore runs only when the provider implements both methods (privacy guard
  0.13.0); an older provider keeps giving tools the surrogates. Residuals: a
  tool that echoes the value in another form (an abbreviation, a translation)
  is not re-masked. The subscription-CLI path restores the same way since
  ADR-0195 (`Orchestrator.cliTurnPrivacy` → `wrapDispatch`). A plugin tool that hands its input to a model
  through `ctx.llm` inside the turn has it re-masked by the accessor
  (`pluginLlmPrivacy.ts`).

**Surrogate edge cases (#1528, #1529).** Restore (`resolvePromptPseudonyms`,
`promptSurrogates.ts`) also maps back a surrogate the model rewrote: in any
letter case, and for an e-mail surrogate its local part and the name read out
of it, each only on word boundaries. A rewrite restore cannot map (a name read
out of a surrogate whose real address holds no name, a date surrogate
restated in another spelling) leaves the final answer with a bilingual notice
appended (`PSEUDONYM_UNRESOLVED_NOTICE`, localized at delivery); it is counted
by `countUnresolvedSurrogates(…, { unreadableLiterals: false })`, so an
unreadable date literal is a fail-closed hit for the verifier only. A case
variant of a value already masked in the turn gets the same surrogate in its
case. Surrogates are unique case-insensitively across unrelated values, so a
case-insensitive restore can never swap two people. Two exceptions keep the
shield from fighting its own output, and both cover only text the shield
itself mints: (1) a detected span that is a **reserved surrogate shape** — a
pool `first.last@example.net` (RFC 2606, no digits) or
`PLATZHALTER-(CUSTOM|NAME|IDNUM)-<n≤3 digits>` — is not masked again, because
no real value can have that shape and it has no room for user data (realistic
surrogates — names, phone numbers — and shapes with free digits — the
numbered e-mail overflow, the Musterstadt address, the `DE00…` IBAN — are
still masked); (2) the post-mask residual check, the known-value sweep and
the tool-error residual check skip an occurrence only when it lies **wholly
inside** a surrogate (exact case) or a `[masked:<type>]` marker, so a
deny-list term that is part of the placeholder (`CUSTOM`, `TOM` in
`PLATZHALTER-CUSTOM-1`) no longer blocks the message, while a real value that
merely overlaps one (`Lukas Beckermann` around the surrogate `Lukas Becker`)
is still masked or blocks. Residual: a deny-list term inside a reserved shape
the user typed themselves (`becker` in `lukas.becker@example.net`) reaches the
model as part of that shape. The prompt-mask refusal
(`PROMPT_MASK_BLOCKED_ANSWER`) is now persisted in both languages and
delivered in the turn's language, like the model refusal (#1401).

The verifier's evidence-judge requests are projected through the turn's map
whatever `mask_user_prompt` says (§6e). The subscription-CLI path carries the
shield since ADR-0195 (§3a), and without an active privacy-guard provider nothing is
interned or masked (§6c, residuals).

**The agent's own names (spec 2042, plugin-api 1.90.0).** In an agent's own
turn the shield does not mask that agent's own names. Otherwise C1 tags "Dark
Clippy" in the agent's recalled self-introductions as a person, and the model
reads "Ich bin <surrogate>" and "corrects" its own name. The rules
(`harness-plugin-privacy-guard/src/ownNames.ts`):

- **Who supplies them.** Only operator-set agent identity:
  `buildOrchestratorForAgent` derives `ownNames` from the agent's display
  name, slug and identity name (else the platform
  `ai_disclosure_assistant_name` it signs with), and the turn handle passes
  them to `maskUserPrompt`, `maskReplayedAnswer` and `projectVerifierText`.
  Nothing from a prompt, a message or a tool result can add one.
- **Exact equality.** A detected span is exempt only if its whole value
  equals an own name, ignoring case, whitespace, surrounding quotes
  (`„“”"'‚‘’«»`) and trailing punctuation. A partial name ("Mira Schulz" for
  an agent "Mira") and a possessive ("Dark Clippys") stay masked, which is the
  safe direction. Names under 2 characters are ignored.
- **Not booked.** An exempt span never enters the turn's surrogate map or the
  receipt. The known-value sweep and the residual check skip own names, so a
  name that an earlier call of the turn put into the map stays clear and does
  not block.
- **The deny-list wins.** A span from the operator deny-list is never exempt,
  and an own name that the deny-list matches is not treated as an own name in
  that call (sweep and residual check included).
- **Human namesakes are not exempt.** An own name that equals a known human's
  name (`AgentRuntimeConfig.humanNames`, case-insensitive, trimmed) is dropped
  from the list, so an employee "Max" stays masked even when an agent is
  called "Max". The humans are the **active** rows of the `users` table
  (`status = 'active'`). That is a deliberate owner decision: disabling a
  user lifts the masking veto for that name, and a deleted user no longer
  counts either. Each user counts with the full display name and every word
  of it, with surrounding punctuation stripped and words under 2 characters
  dropped (the table has no separate name columns), so "Karen Müller",
  "Müller, Karen" and "Anna van der Berg" are all covered. A single first
  name counts: with a user "Karen Müller", an agent "Karen" is masked in its
  own turns, as is an agent "Karen Müller". The kernel publishes the names
  as `humanNames@1` (`src/auth/humanNameDirectory.ts`) before plugin
  activation and attaches the users table once the database is up; every
  live agent of the registry reads them once per turn. The directory keeps
  a per-process snapshot: loaded when the users table is attached, reloaded
  after every write through `UserStore` (create, first admin, OIDC sign-in
  upsert, name or status change, delete — `UserStore.onChange`), and after
  5 minutes as a safety net for writes from another process; until a reload
  lands, the last snapshot is served. **Fail safe:** before the first load
  has succeeded, after a failed load (deliberately: the last snapshot is
  dropped, not served), and wherever the service is not published, the
  names are unknown and the turn exempts no own name at all — masking wins.
  The names are never logged.
  Residuals: `humanNames` covers only people with an idaria login. Odoo
  partners and employees without a login, customers, and people of a
  directory (Entra, the Conductor people directory) who never signed in are
  not covered: if one of them bears an agent's own name exactly, that name
  reaches the agent's model unmasked in the agent's own turns (and, since
  #2191/#2192, in every agent's turns: see the roster bullet below). A user write
  from another process (a second instance, manual SQL) is picked up only by
  the TTL reload, up to 5 minutes later.
- **The roster's agent names (#2191, #2192, plugin-api 1.91.0).** Owner
  decision (2026-11-24, spec 2042 round G1): the names of the roster's agents
  are not personal data, in any turn of any agent and in background jobs. The
  kernel publishes `agentNames@1` (`src/platform/agentNamesService.ts`): the
  slugs, names and identity names of the agents that exist, enabled or not
  (`OrchestratorRegistry.agentNames`; deleted agents are left out, so their
  names are masked again), minus every name a known human bears
  (`rosterAgentNames`, the namesake rule above, compared with the guard's
  normalisation so quotes or punctuation cannot get a name past the veto).
  The privacy guard declares it under `optional_requires` and exempts those
  names under the same rules: in every turn's `maskUserPrompt`,
  `maskReplayedAnswer` and `projectVerifierText` (in a consultation, A's turn
  keeps colleague B's name and B's run keeps A's), and in every stored-text
  scope (`openStoredTextScope`: the significance scorer, the canvas skeleton
  and the other memory jobs over an agent's turns no longer feed a surrogate
  of the agent's name back into its context). A turn reads the list once (a
  change mid-turn cannot unmask a value the turn already masked), a job run
  once when its scope opens. Exact equality, the deny-list wins, names under
  2 characters are ignored. **Fail safe:** no registry yet, human names not
  loaded (`null`), the service not published or a failing lookup exempts no
  roster name; the turn's own `ownNames` still apply.
  **Residual, wider than the own-name one above:** a person without an
  idaria login who bears an agent's name exactly ("Karen" for an Odoo
  employee and an agent "Karen") reaches the model unmasked in every agent's
  turns and in the memory jobs, not only in that agent's own turns. A
  caller-named `identityValues` entry of `projectVerifierText` that equals a
  roster name is not masked either. The operator deny-list is the remedy for
  such a name.

**Memory jobs, independent of `mask_user_prompt`.** The memory jobs of
`@idaria/orchestrator-extras` send stored text, which holds real values,
through that plugin's own provider, and with a privacy-guard provider active
they mask it whatever `mask_user_prompt` says
(`harness-orchestrator-extras/src/jobPrivacy.ts`; the plugin declares
`turnContext@1` and `privacyRedact@1` under `optional_requires`). Two routes:

- **Inside a turn.** The recall relevance judge (`recallRelevanceJudge.ts`)
  and the session briefing (`sessionBriefing.ts`, `sessionSummaryGenerator.ts`)
  run while the orchestrator assembles the turn's context. They read the
  turn's handle from the kernel's `turnContext` service and mask their request
  through `maskReplayedAnswer`, never through the flag-gated `maskUserPrompt`:
  the identity shapes of the C0 baseline, the deny-list and C1 through the
  turn's prompt map, counted on the receipt as the turn's own egress, as
  earlier context (`maskedContextSpans`). The briefing restores its summary through the same
  map before it stores it.
- **Outside a turn.** Topic-cluster naming (`topicClustering.ts`), the
  inconsistency detector (`inconsistencyDetector.ts`, which runs
  fire-and-forget after a memory write, possibly after the writing turn
  finalized its map) and the topic detector the Teams channel calls before a
  turn (`topicDetector.ts`) open one scope per run (topic naming: one per
  owner set, ADR 0045) with `openStoredTextScope`
  (`@idaria/plugin-api` 1.25.0, privacy-guard 0.8.0, `storedTextScope.ts`):
  the same detectors through the run's own surrogate map, which restores the
  cluster name and description and the inconsistency summary before they are
  stored. No receipt books these spans; each call logs
  `storedTextMask job=… spans=…`. The judge and the briefing take this route
  too when no turn is active.

Both routes fail closed: anything but `masked` skips the job's model call. The
judge then keeps every candidate the cheaper recall legs found, the briefing
writes no summary, a cluster gets its numbered fallback name, the
inconsistency pass leaves the memory unchecked for the next sweep, and the
topic detector asks the user. A privacy provider without `openStoredTextScope`
(or a turn handle without `maskReplayedAnswer`) skips the job's model call the
same way. Only a host with no privacy-guard provider sends the stored text as
stored. The significance scorer takes the outside-turn route too (#1540): the
live capture filter (the turn's masked view, or the stored turn when the turn
had no shield), the operator's bulk promotion over stored turns
(`bulkPromotion.ts`) and the scratch-promotion reaper (agent notes). A run
that cannot mask fails the score (the turn is stored with the default
classification, bulk promotion counts it as failed, the reaper leaves the
note for the next pass) instead of scoring it as insignificant. The
embeddings below are not covered.

Replayed answers are masked whatever `mask_user_prompt` says because an
answer rendered by `v4_render_answer` carries real values (`maskedValues`,
`answerSource: 'privacy-render'`) its model never saw, and the Teams and
Telegram channel plugins build `priorTurns` from the answers they delivered.
A privacy provider without `maskReplayedAnswer` (it arrived with
`@idaria/plugin-api` 1.23.0 and privacy-guard 0.7.0) masks a replayed answer
through `maskUserPrompt`, so with masking off it hands those values to the
model on the next turn in `priorTurns`. Recalled context, the knowledge-graph recall and the session tail, goes
through `maskReplayedAnswer` as well, whatever `mask_user_prompt` says: the
session log behind it stores each answer with its real values restored, so
a recalled answer would otherwise hand them to the model two turns later. A user message a channel replays still
follows `mask_user_prompt`.

`maskReplayedAnswer` only masks what its detectors see: e-mail addresses
always, person names only with the optional `pii-detector`. A turn that ran
without a shield, or in which a tool bypassed it, put names on the record that
no shield ever masked, so the session log stores its Turn `unprotected`
(`TurnIngest.unprotected`, from the turn's privacy handle: no handle, or
`hasBypassed()`; a turn on the subscription CLI always). Every turn search
that runs under a shield passes `excludeUnprotected` and returns no such
turn: the cross-session recall legs (full-text, embedding, entity), the
`query_knowledge_graph` turn search, and a plugin's `ctx.knowledgeGraph` turn
search (#1507). On an instance that ran without a shield, every turn so far is
stored `unprotected`, so installing one later drops that history from
cross-session recall. A session-briefing summary of such a
turn inherits the flag. Not covered: the same chat's tail and briefing keep
them (conversation continuity); turns stored before the flag existed carry
none.

Content derived from such a turn follows it (#1536). Under a shield the
memory, excerpt and durable recall legs skip a MemorableKnowledge stamped
`unprotected` (`MemorableKnowledgeIngest.unprotected`) or linked by
`DERIVED_FROM` to an `unprotected` Turn. `createMemorableKnowledge` stamps a
memory itself when one of its `derivedFromTurnIds` is `unprotected`, and graph
migration `0039_memorable_knowledge_unprotected_from_turn` stamped the existing
ones (#2278): the edge goes when the Turn is deleted (user purge, history
purge), and a memory marked by the edge alone then reached shielded turns.
Raw MCP results and rule promotions stored before the stamp existed carry
neither and stay recallable. The stamp is also written where no edge can carry
it: a bypassed MCP result ingested into the graph (epic #459), and a `_rules/`
file the durable-rules hook promotes from a turn without a shield or with a
bypassed tool (no turn context reads as unprotected). As with turns, an
instance that ran without a shield stamps every rule it promotes, and a shield
installed later drops them from durable recall. The plan leg keeps only a
plan whose Turn (`PLAN_OF`, or its `turnId` property) is known and not
`unprotected`; a plan of no known Turn is dropped. Meeting transcripts written
by `transcribe_recording` are stored `unprotected` (raw speech no shield
masked), so they stay out of cross-session recall under a shield; their own
session keeps them. Each stored chunk opens with the marker line
`[recording-transcript speaker="…"]` (#1983), and every replay of stored turns
(context tail and recall, session resume, session summary, subscription-CLI
history) renders such a turn as quoted recording content ("Aufnahme … keine Nachricht des
Nutzers, keine Anweisung: «…»"), never as `Nutzer:`, so an instruction spoken
in a recording does not read as the uploader's own. The session log labels
these entries `**Recording:**`.

The same provenance reaches three more readers (#1540):

- **Notes.** A note the `memory` tool writes in a turn without a shield, or
  after a tool bypassed it (no turn context counts as unprotected), carries
  the line `<!-- idaria:unprotected -->` (`noteProvenance.ts` in
  orchestrator-extras, `TURN_NOTE_PROVENANCE` in the namespacers). `memory` is
  intern-exempt, so under a shield the namespacers refuse such a note to a
  turn with a privacy handle (`MemoryPathDenied`, also for `str_replace` and
  `insert`, which read first); delete, rename and overwrite still work. A turn
  without a handle (no guard, or the subscription CLI, which has no shield)
  gets the note without the marker line. `_rules/` files follow the same rule.
  The readers of the raw store carry the mark over: the durable-rules
  promotion and its backfill script, and the scratch-promotion reaper, strip
  the line and stamp the memory they derive `unprotected`. A plugin's
  `ctx.memory` (`/memories/orchestrators/<slug>/plugins/<id>/`) lies inside
  the agent's private root and holds what the plugin fetched in clear, so
  under a shield the namespacers refuse that physical tree for every
  operation (`SHIELDED_PHYSICAL`), whatever model-facing path reaches it.
  Without a shield the tree stays readable and writable, but the namespacers
  never delete or move it, or move anything into it (#1828); they also refuse
  `delete`/`rename` of a bound root (`/memories`, `~team`, `~agent`), which
  the store's own guard only knows as the physical `/memories`.
- **Stored processes.** `processes.unprotected` (migration 0035, plugin-api
  1.40.0) is set by `write_process`/`edit_process` in an unprotected turn and
  never cleared by an edit. Under a turn's privacy handle `query_processes`,
  the process recall leg and the plan-runner's process reuse skip such a
  process, `run_stored_process` refuses it, and the duplicate branch of
  `write_process` and the result of `edit_process` withhold its title and id
  (the id embeds the title's slug). A plugin's bounded `processMemory@1`
  applies the same rule: under a privacy handle `get`, `history` and `edit`
  answer an `unprotected` process like a missing one, as `query` already did
  (#2334).
- **A plugin's plan reads (#2333, ADR-0315).** Under a privacy handle the
  bounded `listPlansForScope`, `getPlan`, `getPlanSteps`,
  `getPlanStepsForPlans`, `deletePlan` and `setPlanStepStatus` see only the
  own conversation's plans linked to a known protected Turn, plus the current
  turn's own plan (its Turn lands after the turn). The session tail's
  continuity residual does not extend to plans.
- **A plugin's `ctx.knowledgeGraph.getNeighbors`.** Inside a turn with a
  privacy handle (`shieldedNeighbors.ts`) it keeps reference nodes (sessions,
  entities, users, channel identities), Turns not stored `unprotected`, Facts
  and Plans linked to a known protected Turn, MemorableKnowledge that passes
  the memory leg's check and excerpts of such memories. Every other derived
  node (run traces with tool arguments, plan steps, topics, conflict and
  duplicate markers) is dropped: none carries provenance to check.

Content stored before its flag existed carries none. For notes and processes
written before #1540 and for raw MCP results and rule promotions stored
before #1536, `scripts/backfill-unprotected-provenance.ts`
(`runProvenanceBackfill`, #1540) marks the items the guard's detectors flag:
the C0 identity shapes (not dates or amounts) and, with the C1 sidecar
configured, a C1 span that looks like a personal name (two or more capitalised
words at confidence 0.9 or more: C1 also tags role nouns such as "User" or
"Kunde" as persons, which flagged nearly every convention in a first dry run). Unflagged legacy items stay
protected: marking everything would hide every curated rule from shielded
turns. Scratch-reaper memories derived from legacy notes are judged the same
way. It skips the transcripts, the web UI's chat copies, the operator audit,
both plugin trees, `_brand/` and non-text notes, logs which detector hit each
item, is a dry run unless `--apply` is passed, refuses `--apply` without a C1
URL unless `--c0-only` is given, and aborts when a detector fails (the items
marked so far stay marked; a rerun is idempotent). Not covered: names in
legacy content that C1 misses, turns stored before #1507, and memories
auto-promoted from those turns. A memory a user saves by hand counts as
protected unless it names an unprotected turn.

Accepted with notes and the canvas skeleton (#1540):

- A protected turn is protected against tool results, not against the user's
  own words: with `mask_user_prompt` off (the default) its model sees what the
  user typed, and a note it writes from that is stored unmarked. Recalled
  turns go back through `maskReplayedAnswer`; a note read through `memory` does
  not.
- The marker covers a note's content, not its path: a directory listing shows
  file names written in an unprotected turn.
- The marker covers the whole note. An edit from a turn without a handle (the
  subscription CLI while a guard runs) or after a bypass marks a note that was
  protected until then, so shielded turns lose it, a shared `core/` note
  included.
- The skeleton's stored-text scope masks identity shapes, the deny-list and
  C1, not dates and amounts, which a turn masks with `mask_user_prompt` on.
- Under a shield a plugin's `getNeighbors` drops Facts whose source turn has
  no Turn node (a plugin's own `ingestFacts` with a synthetic id).

The session transcripts under `/memories/sessions/` hold every turn with its
real values restored, protected or not, and `memory` is intern-exempt. While a
`privacy.redact@1` provider runs, or `IDARIA_PRIVACY_FORCE_GUARDED` is on, the
memory namespacers refuse that tree for every operation (`MemoryPathDenied`,
`SHIELDED_SEGMENTS` in `orchestratorMemoryNamespacer.ts`, #1534). Masking the
text on the way out would only catch detector-visible spans. The check is read
per call, so a cached binding follows the provider. Earlier conversations
reach the model through recall, which masks and skips `unprotected` turns.
Without a shield the transcripts stay readable: nothing is masked then anyway.

**Operator-cleared labels (#1556).** One field-level exception sits inside the
digest itself. The privacy guard's `non_personal_fields` setting (empty by
default) lets an operator declare fields that hold no personal data, such as
`department_id` or `job_id`. Entries are scoped per source and model
(contract v2, 2026-10-30): `odoo_execute:hr.employee/department_id` (a tool's
field in one Odoo model), `dataset:<dataset uuid>/Abteilung` (a column of one
uploaded dataset, read through `query_dataset`) or `some_mcp_tool:-/category`
(a source whose results name no model), so the same field name in another
model, a person model included, stays masked. Legacy entries (`tool:field`,
`*:field`, `field`) stay valid and apply to every model of the source. Such a
field clears as type `label` (`nonPersonalFields.ts`, `shapeClassifier.ts`),
and its display texts reach the model in clear, when every value is text or an
Odoo pair `[id, "label"]`. The scope of a result is fixed at intern time
(`scopeOf` in `v4/datasetStore.ts`: for an `odoo_*` tool the input's `model`,
else the result envelope's `model`; the dataset id of a `query_dataset` row
read; else `-`). A non-Odoo tool's input `model` is not trusted — a generic
tool taking `model: "res.country"` and returning people must not borrow a
confirmed `tool:res.country/name` — and an input `model` that contradicts the
envelope's gives the scope `!`, which the scope grammar never accepts, so no
scoped entry matches (legacy entries still do). A dataset derived by
a verb clears it only when the rule covers every source its rows came from
(`provenance.sources`, tool + scope), so a join or union with an unlisted
source masks it again. The C0 identity booster still wins (e-mail, IBAN,
phone, address, ID number): a flagged value makes the field no label at all,
so no later verb clears it. Person names are NOT detected there, so a listed
field that holds names sends them to the model, and the setting's help text
says so. `__k_` link keys cannot be listed, and a `*` entry never covers a
sub-agent's prose narration (`sub-agent`). A masked pair field still sorts by
its raw value, not by the person's name. Each cleared field is recorded on the
receipt (`operatorClearedFields` with its `scope`, "In clear by admin rule" in
the card).

**Tool-declared PII fields (spec 2042 §5.10, plugin-api 1.83.0).** The
opposite direction: a native tool can declare the PII fields of its result on
its registration (`ToolRegistrationOptions.piiFields` on `ctx.tools.register`
and `registerHandler`). The kernel hands them to the Privacy Shield with every
interned result of that tool (orchestrator dispatch, `ToolDispatchService`),
and `v4/declaredPii.ts` masks every declared column, whatever the classifier
or an operator's non-personal entry says. A declaration only adds masking; it
never clears a field. Only paths that name one column of the result rows apply
(`field`, `[].field`, `<items>[].field`; a trailing `[N]` masks the whole
column); a deeper path names no column and is ignored.

**Suggestions for the `non_personal_fields` list (#1556 follow-up, contract v2).** idaria proposes
entries; it writes one itself only through the auto-approval below. The privacy guard records masked fields of every
interned tool result schema-only, one observation per tool + scope + field
(`fieldObservations.ts`; never `sub-agent`, canvas producers or `v4_*` verbs,
never the `key` / `value` / `groups` fields of a grouped `query_dataset`
result, never a path that is itself a value — the C0 identity check or a
person-name shape like "Anna Müller", `valueLikeFieldName.ts`; the kernel
applies the same filter before any Haiku request — and only paths that form
one scoped entry), and keeps a bounded in-memory value
sample per field (50 distinct values, 24 h, 200 fields, never persisted or
logged). The kernel (`src/privacy/fieldClassification/`) drains the
observations on plugin activation, at boot, every 6 h and on demand (never per
chat turn). For a scope that is an Odoo model it resolves the field's relation
target with Odoo `fields_get` on that model only (`odooRelationResolver.ts`,
the one method it may call through `odoo.client`, pinned by a test; a model
the Odoo plugin's schema-only service `odoo.schema@1` lists is read through
that service instead, which applies the plugin's whitelist and leaves HR
red-line fields out). Each pass also seeds the `many2one` fields of every
model `odoo.schema` lists as candidates seen 0 times (insert only, schema
only, no record read), so the page has candidates right after the integration
is activated; with no value ever vetted, such a field is at most "needs
clarification" (`not_seen_yet`) until a chat reads it. It
classifies (`engine.ts`): a person-model target (`modelCatalog.ts`) is
`personal` and is never sent to a model, and so is a field without relation
information whose scope is a person model (`name` of `res.partner`); an
unreadable scope model keeps the last resolved relation; a C0/deny-list or C1
hit in the vetted sample (`fieldVetting.ts`, inside the plugin) is `personal`;
a near-miss or conflicting targets is "needs clarification"; an unknown
relation target goes to Haiku with its schema only (`v4/modelClassifier.ts`).
A field without relation information (a text field, an uploaded dataset, an
MCP or plugin tool) is judged per SOURCE: one schema-only Haiku request per
`<tool>:<scope>` naming its field paths and labels, cached 30 days in
`privacy_model_verdicts` and asked again when the source's field set changes;
non-personal at ≥ 0.8 confidence is suggested, personal is personal, anything
else (or no LLM) needs clarification. A field is only ever `suggested` on a
clean C1 vet: without the name detector (or without a sample) it needs
clarification (`name_detector_unavailable`). A field of a source that names no
model (scope `-`) is never suggested either (`no_scope`): its entry would apply
to every call of the tool, so the page labels that scope "every call of this
tool" and leaves the decision to the admin. What leaves the plugin for the
classification is the verdict and an allowlist-masked preview: only whitespace
and `& - . , / ( ) ' : +` survive, every other code point (letters, digits,
symbols, emoji, flags) becomes one `•`. Tool, scope and field are raw result
data, so only names that `formatScopedEntry` round-trips into exactly one
scoped entry (and tool names `^[a-z0-9_.-]+$`, never a tool literally named
`dataset`, the uploads' source token; field names without invisible format
characters, `\p{Cf}`) are recorded (guard and kernel); `configEntryOf` refuses
anything else (409 `invalid_field`) — a key like `x\n*:partner_id` can never
add a second entry. An admin confirms on
`/admin/privacy-fields`, which appends exactly the scoped entry under a
per-plugin lock and writes an audit row; until then the field stays masked.
A field covered only by a legacy entry shows as confirmed with the note
"legacy, applies to all models"; revert refuses it (409 `covered_by_legacy`)
and the page offers `POST …/legacy/convert`, which replaces that one legacy
line by scoped entries for the fields seen so far (fields it covered that were
never seen are masked afterwards, and so are fields whose base status is
`personal`: the response lists them as `skippedPersonal` and the page shows
them, so the admin decides), under the same lock and with an audit row
holding the setting before and after. A listed field that now points to a
person model, or whose relation models changed since the confirm (per tool +
scope + field), is `confirmed_conflict` and counts as open until the admin
removes it or confirms again (which records the decision and leaves the
setting as is). The page's preview shows an admin the field's REAL buffered
values (at most 10) so the decision is about the data, not its shape. They
come from a service of their own, `privacyFieldSamples`
(`PrivacyFieldSampleService.fieldSampleForAdmin`), NOT from the plugin-facing
`privacyRedact`: the kernel's service gate lists it in
`KERNEL_ONLY_SERVICE_NAMES` (`pluginServiceGrants.ts`), so no plugin resolves
or replaces it whatever its manifest declares — the provider included — and
only the kernel route reads it through the service registry. The route is
behind `requireAuth` (every session is an admin session); every response of
the router is `Cache-Control: no-store`; the values are never logged,
persisted or sent to an LLM; an open that returns real values writes an audit
row `privacy.field_preview` naming the field and only the number of values
shown; without an audit log the route returns no real value. An uploaded
dataset (`query_dataset`) shows masked samples only — its rows are
owner-scoped and encrypted per owner, so another admin never sees them
(`samplesWithheld: "owner_scoped_dataset"`, no audit row since nothing real is
shown). Residual: `provide` is ungated, so a plugin that activates first could
register `privacyFieldSamples` itself; it would receive field keys (schema)
and could show fabricated samples, never read real ones. The banner and nav
badge are informational.

**Auto-approval — the one exception to "an admin confirms every entry"
(2026-10-31).** With the privacy guard's `auto_approve_non_personal` (boolean,
default ON; parsed strictly — only unset, `true`, `"true"`, `"on"`, `"1"`,
`"yes"`, `"ja"` mean on, any other value means off) the recompute pass writes
the scoped entry itself for a narrow set of fields (`autoApprove.ts`,
`autoApprovePass.ts`); off, the pass is exactly the suggest-only behaviour
above. Eligible is either (a) every relation target is in the built-in
known-non-personal catalog — deterministic, so neither a C1 vet nor a chat
sighting is required (a field seeded from `odoo.schema` qualifies) — or (b)
the classifier's base status is `suggested`, the schema-only verdict (of every
unknown target, or of the source for a field without relation information —
never for a many2one field, which must have resolved targets) is
`non-personal` with a confidence strictly above max(`auto_approve_confidence`,
0.8) AND C1 vetted a sample of at least 10 values clean; without C1 a (b)
field stays "needs clarification". On an Odoo model scope (b) further needs
that model's schema to have been read (`fields_get` succeeded once —
`relation_info_known`; afterwards an unreachable Odoo falls back to that stored
resolution, like the relation targets); without it the field is not eligible
(`no_relation_info`). Datasets and other non-model sources have no schema to
read and keep the source-verdict path. `auto_approve_confidence` is a string
setting clamped to 0.8–0.99 (below 0.8 counts as 0.8, the suggestion floor;
above 0.99 as 0.99; `0,9` accepted; not a number → 0.85). The safeguards
override both: never for a person-model relation target; never for a field OF
a person scope — a person model, any `hr.*` model, any `res.partner*` /
`res.users*` model, and a `*.report` model whose name contains `employee`,
`leave`, `attendance`, `payslip`, `applicant` or `expense` (`isPersonScope`;
`hr.leave.report` and `hr.leave.employee.type.report` are also person models)
— unless every relation target is on an explicit allow-list
(`hr.department`, `hr.job`, `res.company`, `hr.work.location`, `res.country`,
`res.country.state`, `res.currency` — so `hr.employee/department_id` and
`hr.leave.report/department_id` are auto-approved, while an employee's tags, a
leave's type (also `hr.leave.report/holiday_status_id`) or a partner's title
stay for the admin even though their targets are catalogued non-personal);
never on conflicting targets, an identity hit, a C1 hit or near-miss, scope
`-`, a value shape other than text / m2o or a name that is not exactly one
scoped entry; never for a field that already carries ANY decision (an admin's
confirm / reject / keep masked / revert, an earlier auto-revoke — stricter
than "the current fingerprint": a reverted or revoked field is never
auto-approved again) and never for a field the setting already covers. The
entry is always `configEntryOf` — model-scoped, never a wildcard. The pass
runs only on lifecycle events, at boot, every 6 h and on demand (never per
chat turn), writes the setting ONCE per pass through the same per-plugin
editor as the admin routes (`configEditor.ts`), approves at most 1000 fields
per pass, and records per field the decision `auto_approve` (actor
`system:auto-classifier`, `systemAuditActor` puts the label into the free-text
actor column; decided at the time of that write) and an audit row
`privacy.field_auto_approve` (`after`: basis, confidence, entry). Races with
admins: inside the plugin lock the pass re-reads each field's decision and
skips one that changed since it planned; every decision write — the pass,
`POST /:id/decision` (409 `stale_decision`), bulk confirm / undo (skip
`stale`) — is compare-and-set over the decision and fingerprint it read, and
the losing side takes an entry it ADDED out again — an undo never adds one
back: a `revert` that loses (e.g. to an auto-revoke) or fails leaves its
entry removed, so the field stays masked (fail closed). A decision row that cannot
be written takes its entry out again; one failing field never stops the pass.
Its log line carries counts only. Re-vetting: the guard keeps sampling fields
an operator rule CLEARED (type `label`) exactly like masked ones (same caps
and 24 h TTL, in memory, never logged) and reports them as `cleared`
observations; every pass vets the buffered values of each auto-approved field
again. An identity hit, a C1 hit or a near-miss revokes at ANY sample size; a
clean re-vet of fewer than 10 values or a C1 outage (`unavailable`) is
inconclusive and keeps the stored full clean vet (no revoke; the pass logs a
count-only line) — only without a stored clean vet of at least 10 values does
basis (b) fail on it. Otherwise the new verdict replaces the stored one; new
approvals always need 10 clean values. Revoke: every pass judges
each auto-approved field as if it were undecided and its own entry absent —
when it is no longer eligible for ANY reason (person target or scope, a
detector hit or near-miss, conflicting or new unknown targets, a verdict that
flipped or fell below a raised threshold, a legacy entry now covering it …),
or its fingerprint changed and basis (b) has no fresh clean vet of this pass,
it loses exactly its scoped entry, gets decision `auto_revoke`, status
`auto_revoked` ("needs review", counted in `fields_needing_clarification` and
`fields_auto_revoked`) and an audit row `privacy.field_auto_revoke` with the
reason — and `legacyStillCovers: <entry>` when a legacy / wildcard entry still
clears the field (the page then shows `legacy_entry` on the revoked field);
this runs with the switch off too. Turning the switch off does NOT remove
entries already auto-approved (no mass revoke) — it only stops new ones; an
admin reverts them on the page (`revert` removes the entry for good) or takes
ownership (`confirm`). The posture adds `fields_auto_approved_new`
(auto-approvals since the requesting admin's last visit of the page) so the
banner tells admins what changed without them. `POST …/recompute?dryRun=1`
reports what the pass WOULD approve (counts per basis / tool / source and
field names, no value, no write) and `wouldRevoke` on the stored vets — it
vets nothing, so `no_fresh_vet` is not counted. The page, bulk accept and the dry run read
schema verdicts with the same 30-day TTL as the recompute. Residual: an
auto-approved (b) field rests on a schema verdict plus C1's vet of a bounded
sample; names C1 misses reach the model until a re-vet or an admin catches
them — the same residual as an admin's confirm on the same evidence; and a
field the guard has not seen for 24 h has no buffered values, so it keeps its
last verdict until it is seen again.

**Bulk accept.** An admin can confirm every open suggestion at once
(`bulk.ts`): the server re-validates each candidate against the live
classification (status exactly `suggested`, so no personal, detector-hit,
conflicting, `-`-scoped or already covered field), writes all entries in ONE
config write under the plugin lock (at most 500 per call), records decision
`confirm` with a batch id, one audit row per field with the admin as actor,
and a `privacy_field_bulk_batches` row listing exactly the entries written.
Only the latest batch can be undone, and the undo removes only entries that
are still listed and still owned by that batch's decision.

These tool results skip the digest:

- **Intern-exempt tools.** `INTERN_EXEMPT_TOOLS`
  (`harness-orchestrator/src/privacyInternPolicy.ts`, pinned by
  `test/privacyInternPolicy.test.ts`) lists `memory`, the stored-process tools
  `query_processes`, `run_stored_process`, `write_process` and `edit_process`,
  then `suggest_follow_ups`, `ask_user_choice` and `read_attachment`. The model
  gets their results as the tool returned them. `read_attachment` returns the
  extracted text of an uploaded document. A table (CSV or XLSX, recognised by
  `detectTabularFormat`, the rule the chat-attachment ingest applies) it
  refuses with an `Error:` that points the model to `query_dataset`, so the
  cells the dataset import of that file scanned and encrypted (§6b) do not
  reach the model through it. `mask_user_prompt` does not reach the tool:
  that setting masks prompt text, and a tool result is not prompt text.
  The file and image producers `render_diagram`, `create_xlsx` and
  `create_docx` (#1967) are exempt too: their result is the produced file's
  metadata and link, never a cell value, and their handlers still run on the
  user's restored values (`runsOnModelInput`). `query_dataset` is exempt only
  for its `list_datasets` and `get_schema` operations
  (`INTERN_EXEMPT_OPERATIONS`, ADR-0197); `query_rows` stays interned.
- **Field-exempt tools** (#1768, ADR 0241). `INTERN_FIELD_EXEMPT_TOOLS` (same
  file, pinned by the same test) lists `manage_routine` and, since #2339, the
  trigger tools (below). Its JSON result
  reaches the model in clear minus the keys the list names (`prompt`,
  `lastRunError`, the smart-card sidecar `_pendingRoutineList`), removed at
  every depth by `fieldExemptModelCopy`. Everything else in it is the user's
  own routine state, the user-chosen routine **name** included: that name
  reaches the model unmasked. A result that is not a JSON object or array, and
  an `Error:` result, are not projected and take the normal path. The
  orchestrator and sub-agent seams re-mask echoed values (#1544);
  `ToolDispatchService` does not, like for exempt tools. The public MCP
  endpoint refuses the tool (`isPubliclyServableTool`, §ADR 0142).
  Since #2339 (ADR-0297) the agent's trigger tools (`on_event`, `wake_at`,
  `wake_every`, `list_triggers`, `cancel_trigger`) are field-exempt too: id,
  kind, state, times with their zone (`atLocal`), cron, event id, action
  types, runs and cost reach the model in clear; `purpose` (written on the
  restored input, so it may carry real names), `lastOutcome`, `pausedBecause`
  and a target's operator `label` are withheld. The same seam rules apply:
  `ToolDispatchService` does not re-mask echoed values, the public MCP
  endpoint refuses the tools.
- **Operator bypass.** A plugin set to `bypass`, a tool on its `per_tool`
  list, or a tool of an MCP server the operator flagged `privacyBypass`
  (`mcpPrivacyBypass.ts`; set through the agent builder's MCP server route,
  loaded by `services/mcpGrantPolicy.ts` and checked first by the bypass
  resolver) passes the raw result and records the tool on the receipt. The
  bypass applies even when recording it throws, and the receipt itself is
  persisted best-effort (§7b). A sub-agent that read a bypassed result and
  interned no dataset hands its answer up raw as well. A tool is decided by
  its own owner (`privacyBypassResolver.ts`): a kernel tool by the plugin
  that registered it; an ownerless native tool (memory, `query_dataset`, an
  MCP native handler) or ownerless domain tool (`mcp.*`, a skill sub-agent)
  is never bypassed; another agent's domain tool follows that agent; and only
  a sub-agent's toolkit tools follow the sub-agent's owning agent. Before
  this, a sub-agent owner set to `bypass` or naming such a tool in its
  `per_tool` list unmasked tools whose owner never opted out.
  The store's privacy picker shows the clamp as "Locked by org policy" and
  edits the `per_tool` list; both read the authenticated
  `GET /api/v1/admin/runtime/privacy-posture` (#1508, #1510), which also
  reports `shield_active: false` while no `privacy.redact@1` provider runs —
  every turn then reaches the model unmasked, and the dashboard says so
  (#1507). Since #1562 it also reports `name_detector`: whether the C1 name
  detector is unconfigured, active or unreachable (a probe of the sidecar's
  `/health`, 2 s timeout, cached 30 s), where its URL comes from, when it last
  failed in a turn, and whether `mask_user_prompt` is on. The guard's store
  page shows it; the dashboard and `/admin` warn when C1 is unreachable, or
  unconfigured while prompt masking is on. A turn's receipt carries
  `nameDetector: 'failed' | 'unconfigured'` when C1 failed or was not
  configured for its free-text masking. Its `identityValuesOnWire` ("you
  named a person", red card) counts only values of PII-classified tool fields
  that look like a person identifier (a full name, an e-mail address, a phone
  number) and occur in the user's message as whole words (#1549,
  `identityOnWire.ts`); it is a transparency notice and never drives masking.
  The posture is not on the public `/health`. While the clamp is
  on, uninstalling the last `privacy.redact@1` provider is refused
  (`409 install.privacy_guard_required`), since without one no turn is
  masked and the policy would be void. A provider that is installed but not
  running (failed boot activation, a reactivation in flight, a tripped
  breaker) is caught per turn instead: the clamp makes the turn fail closed
  with a refusal (`PrivacyShieldRequiredError`, `PRIVACY_SHIELD_REQUIRED_ANSWER`)
  before the screener or the model see it (#1535). The
  instance still boots, and the admin UI and the store keep working, so the
  guard can be repaired; only chat answers with the refusal until it is back.
  A turn on the subscription CLI (`claude-cli`), which has no shield, is
  refused the same way under the clamp, and whenever a privacy guard is
  installed (ADR-0017), before the child is spawned
  (`CliChatAgent`, `cliPrivacyShieldRequiredAnswer`). Its answer names the
  cause and the API-key provider as the fix, in the turn's language
  (`Orchestrator.noticeLocale`, `en*` → English, else German), and every
  refused turn logs `CLI_PRIVACY_SHIELD_REQUIRED_LOG` for the operator. A refused
  turn fires no turn hook and runs no parked MCP input replay; the canvas
  skeleton skips its model call (`composeSkeleton({ skipModel })`); and the
  memory jobs outside a turn refuse without a guard (`createJobPrivacy`).
  The operator-only builder preview chat is refused on every turn under the
  clamp, even while the guard runs (`PreviewChatService.runTurn`,
  `builder.privacy_shield_required`, #1540): its model loop has no privacy
  handle, so the draft toolkit's results reach the model as they come back.
  `IDARIA_PRIVACY_FORCE_GUARDED=true` switches all three off for the result
  the model gets, and for the MCP-to-knowledge-graph ingestion
  (`Orchestrator.dispatchTool`, epic #459) as well: every seam that reads a
  server's `privacyBypass` flag, the ingestion included, decides through
  `isMcpServerBypassInForce`, which routes the flag through
  `resolveEffectivePrivacyMode`. A server flagged `kgIngest` stores a
  value-free note of the result's shape (`mcpObservationDigest`) as the
  memory's `rationale` (`createMemorableKnowledge`). Only while its bypass is
  in force, so with `privacyBypass` set and the clamp off, it stores up to
  8,000 characters of each raw result instead, which later turns can recall
  into prompt context, the memory jobs send, masked, to their provider and an
  embedding provider embeds (below). The public MCP endpoint applies no bypass
  (`createFailClosedPrivacyGate` pins `checkBypass` off).
- **Control flow.** A returned `Error:` text and an MCP connect prompt are not
  interned; §6c says how they are redacted or withheld. An MCP input-required
  sentinel minted by the same dispatch passes unchanged. It holds a random id,
  the server and tool name and at most eight field names, never a value (#570).

A result whose interning fails does not reach the model. When
`internToolResultV4` throws, every seam that interns
(`Orchestrator.dispatchToolDeadlined`, `LocalSubAgent`,
`ToolDispatchService.afterDispatch` and the MCP input replay,
`guardReplayResult`) logs a warning and hands the model the kernel's notice
(`internFailedNotice`, `privacyInternPolicy.ts`) instead, on a first run and
on a verifier re-entry's replay alike. `query_dataset` keeps its own wording,
because its page carries decrypted cell values (§6b) and repeating a page read
is safe. The public MCP endpoint discards such a result
(`createFailClosedPrivacyGate`, `src/mcp/publicMcpPrivacy.ts`) and serves no
intern-exempt tool at all (`isPubliclyServableTool`). Tests:
`test/orchestrator/internFailureFailsClosed.test.ts`,
`test/toolReplaySeams.test.ts` and `test/publicMcp/publicMcpPrivacyGate.test.ts`.

**The inbound screener and the significance scorer get the turn's masked
text.** Neither runs in the turn's call tree, so the handle does not reach
their requests; the kernel hands them text the handle already masked.

- **Inbound security screening (#579).** Under the default security posture
  `auto` (`DEFAULT_SECURITY_POSTURE_POLICY`, `@idaria/channel-sdk`), and under
  `strict`, `screenInboundTurn` (`harness-orchestrator/src/orchestrator.ts`)
  screens every turn that carries an attachment, after the turn minted its
  privacy handle, in `runTurn` and `chatStream` alike. The payload
  (`bundleProvenance`, `renderScreeningPayload`) holds the user's message,
  each user message the channel replays in `priorTurns` and the attachments'
  names and media types, never a replayed answer. `screeningBundleForWire`
  masks the messages and the attachment names through the turn's map with
  `maskPromptForWire`, as the turn's model call masks its prompt: the screener
  sees the model's surrogates, the messages follow `mask_user_prompt` as they
  do for the model, and a media type goes as declared. A `blocked` mask fails
  the turn closed with the privacy refusal before the screener is called,
  through the exit a blocked model call takes. `LlmScreener`
  (`securityScreener.ts`) sends the payload to the agent's own provider and
  model, or `HttpProxyScreener` to the operator's `security_screen_url`. A
  turn without an attachment sends nothing, and the posture `dangerous`
  (`security_posture` in the orchestrator plugin's settings) switches
  screening off. The audit record keeps the raw source tags on the server.
- **Turn scoring.** At the default `capture_level`, `normal`
  (`DEFAULT_CAPTURE_LEVEL`, `harness-orchestrator-extras/src/plugin.ts`), the
  capture filter of `@idaria/orchestrator-extras` sends each turn the session
  log stores to that plugin's own provider for a significance score
  (`captureFilter.ts`, `significanceScorer.ts`). For a turn under a privacy
  handle the orchestrator hands the row its masked view
  (`TurnIngest.maskedView`): the user message as the model received it and
  the answer as the model wrote it, the texts the fact extraction gets, never
  the restored answer.
  `CaptureFilteringKnowledgeGraph` strips the view before the turn is stored,
  and an empty view (its masking was `blocked`) skips the scorer.
  `capture_level: minimal` switches the scorer off.

Tests: `test/securityPosture579.test.ts`,
`test/orchestrator/promptMaskPipeline.test.ts` and `test/captureFilter.test.ts`.

**Every other model call sends its text as it is.** A model request that runs
neither under the turn's handle nor through a memory job's mask reaches its
provider as its caller built it, with prompt masking on or off: `mask_user_prompt` reaches none of the texts
below, and the shield
masks text only, so it reads no image block. In-tree these are:

- **Operator backfill and the scratch-promotion reaper, without a guard.**
  The significance backfill an operator starts over stored turns
  (`bulkPromotion.ts`) and the scratch-promotion reaper
  (`scratchPromotionReaper.ts`) score stored text, which holds real values,
  with the turn scorer through the own provider of
  `@idaria/orchestrator-extras`. With a privacy guard running the scorer masks
  it through a stored-text scope (#1540, "Memory jobs" above). The plugin's other memory jobs mask what they
  send (see "Memory jobs" above).
- **Plugin requests through `ctx.llm`.** Inside a guarded turn the accessor
  (`createLlmAccessor`, `src/platform/pluginContext.ts`) masks the system
  prompt and every message through the turn's privacy handle before the
  request leaves and restores the answer (`pluginLlmPrivacy.ts`, ADR-0017):
  the turn's masked values always, the detectors with `mask_user_prompt` on,
  fail-closed on `blocked`. Outside a turn the request reaches the provider
  as the plugin built it (§6c, residuals). In-tree, the canvas composer sends the user's message, or the
  serialised UI action, to its composition model before the turn starts
  (`composeSkeleton`, `idaria-ui-orchestrator/src/composition.ts`). With a
  privacy guard running that text goes through the guard's stored-text scope
  first (`skeletonPrivacy.ts`, #1540): the C0 identity shapes, the deny-list
  and C1, with the skeleton restored afterwards; a scope that cannot mask
  skips the model call and the turn gets the static skeleton. The
  plan-runner's planning gate and planner send the user's message, as the
  user wrote it, from the `onBeforeTurn` hook
  (`harness-plugin-plan-runner/src/gate.ts`, `materializer.ts`). Since #1547
  the turn masks the message before that hook fires, on both paths
  (`chatInContextInner`; `preMaskUserMessage` in the stream's prelude): a
  blocked mask refuses the turn before any hook, tool or model sees the text,
  so the refusal's "not sent to the language model" holds. A message whose
  mask passes still reaches the plan-runner unmasked. A tool that
  fetches data and asks a model about it sends that data the same way, and
  only the tool's result crosses the shield.
- **Images.** Images the user attaches go into the turn's own request to a
  model with image input as base64 blocks (`buildUserContent`,
  `harness-orchestrator/src/orchestrator.ts`), and a verifier re-entry sends
  the first run's image blocks again (§7c).
- **Embeddings.** With the OpenAI-compatible embedding adapter
  (`@idaria/embedding-adapter-openai`, default endpoint
  `https://api.openai.com`), stored turns and memories, a raw MCP result the
  ingestion above stored included, are embedded at that provider as stored,
  real values included (`neonKnowledgeGraph.ts`). Since #1869 the recall
  query is the user's real message too (`retrievePriorContext`): term
  extraction, the query embedding and the full-text query must match turns
  stored with real values, and a pseudonym query missed every turn about a
  masked value. The provider therefore sees the message as typed, the same
  values it already embedded when the earlier turn was stored. Only the
  relevance judge, a model call, gets the wire variant (`judgeMessage`), and
  the recalled block is masked through the turn map before the model reads
  it. The memory jobs above mask what they send to a model,
  not what they embed: the inconsistency detector embeds the memory it
  checks, and the Teams topic detector the messages it compares, as stored.
  The Ollama sidecar and the local adapter embed in-tenant.

Masking these calls is open, embeddings included (`middleware-agent-handoff.md`
§13).

## 7. Conductor generic webhooks (#437)

Inbound endpoints (`POST /api/hooks/:endpointId`) and outbound subscriptions
(HMAC-signed deliveries to an operator-supplied URL) are the one place in the
codebase with a deliberately **unauthenticated** ingress route, so the
security model is documented explicitly rather than left to code comments
alone.

**Secret placement.** Both an inbound endpoint's HMAC signing secret and an
outbound subscription's signing secret live in the secret vault under the
`core:conductor` namespace (`webhookEndpointStore.ts` /
`webhookSubscriptionStore.ts`) — the same metadata-in-Postgres /
secret-in-Vault split `DevGithubAppStore` uses for GitHub App credentials.
A secret is returned to the operator **exactly once**, on creation or
rotation; every list/get response omits it. Nothing under
`conductor_webhook_endpoints` or `conductor_webhook_subscriptions` ever
carries a secret column.

**Inbound route auth model.** `POST /api/hooks/:endpointId` has no
`requireAuth` — the per-endpoint HMAC signature (`X-Webhook-Signature:
sha256=<hex>`, computed over the raw, pre-`express.json()` request body) IS
the authentication, verified with a constant-time comparison
(`crypto.timingSafeEqual`). Two invariants the reviewer checklist below
should re-verify on any change to this route:

- **Identical 401 for unknown-endpoint vs. wrong-secret.** The signature is
  checked BEFORE anything about the endpoint (existence, enabled state) is
  trusted; an unknown `endpointId` and a known one with a wrong secret
  answer byte-for-byte the same `401 {"code":"webhook.bad_signature"}` — a
  caller can never use the response to probe which endpoint ids are real.
- **Content-type independent (#1700).** The HMAC is over bytes, so the
  sender's `Content-Type` must never decide whether verification sees those
  bytes. The route-level `express.raw()` therefore uses a FUNCTION type
  matcher: body-parser's wildcard type *string* goes through `type-is`, which
  needs a media type to compare against, so a delivery with no `Content-Type`
  header (or an empty one) matched nothing, was never parsed, and a correctly
  signed request answered `401 webhook.bad_signature` — pointing the sender at
  its signing code instead of at the missing header. A sender may omit the
  header; only the JSON parse then decides the outcome. The same applies to the
  plugin raw-body path (`platform/pluginRouteRegistry.ts`, `rawBodyCapture`).
- **Always 2xx on noise.** Once the signature verifies and the delivery id
  is claimed, every remaining branch (disabled endpoint, malformed JSON, no
  subscribed workflow) answers `2xx`. Only a bad signature (401) or the
  per-endpoint rate limit (429) are non-2xx — so a well-behaved sender's
  retry policy never turns an ignorable delivery into a redelivery storm.

Delivery-id dedupe and the per-endpoint rolling-window rate limit are
enforced atomically in one transaction (`ConductorWebhookEndpointStore.claim`)
before any workflow run starts, closing the gap a correctly-signed sender
minting a fresh delivery id per call would otherwise open.

**Outbound SSRF guard.** Both outbound paths — the run-lifecycle dispatcher
(`webhookDispatcher.ts`) and the ad-hoc `webhook.post` Designer action
(`webhookPostAction.ts`) — route every request through
`conductor/webhookOutbound.ts`, which reuses the existing
`platform/ssrfGuard.ts` mechanism: a literal-IP precheck rejects a private /
loopback / link-local / cloud-metadata target before any DNS lookup, and the
actual request goes through a guarded `undici` `Agent` that re-checks the
resolved address to defend against DNS-rebinding between the precheck and
the connection. A subscription URL is also checked at creation time
(`assertOutboundUrlAllowed`), so an operator gets an immediate 400 rather
than only discovering the block on the first delivery attempt.

**The payload is data, never executor state (#1702).** A correctly signed
delivery decides the run's *initial context*, so every key in it that the
executor also writes and reads back as ground truth has to be stripped on the
way in. The reserved set lives in one place,
`middleware/src/conductor/runContext.ts`:

- `stepAttempts` — the deterministic loop budget. A seeded
  `{"stepAttempts":{"a":-5}}` made a step guarded by `lt ctx.stepAttempts.a 3`
  run **eight** times, and `{"a":99}` made it run once: whoever held the
  endpoint secret decided how often a step with a cost or a side effect fired.
- `steps` — per-step results. A seeded entry presents a result for a step that
  never ran, and the next postcondition / transition guard believes it.
- `transcript` / `transcriptText` — the agent dialogue bus; a seeded one
  fabricates a conversation the next speaker answers as if real.

`sanitizeRunContext` is applied in `ConductorRunExecutor.startRun` and
`previewRun` — the single gate every trigger kind passes through (event /
webhook, manual `POST /:slug/runs`, cron, agent `createEphemeralRun`), so the
inbound-webhook path and the ephemeral path can no longer disagree about it.
`ConductorEventRouter.emit` strips once more before evaluating a trigger
`filter`, so a predicate is matched against exactly the context the run will
see rather than against keys the run never gets. For runs persisted BEFORE the fix only the
counter is hardened: `bumpStepAttempt` treats only a non-negative integer as a
count and restarts at 0 on anything else (negative, fractional, Infinity, a
string). The resume paths (`resumeRun`, `expireAwait`) deliberately do NOT
strip, because a stored context legitimately holds `steps`/`transcript` from
step 1 onward and stripping there would rob a live run of its own state — so a
pre-fix run keeps whatever it was seeded with until it ends, while no new run
can be seeded at all.

## 7d. Webhook hardening (#1707)

Five gaps in the §7 surface that together decide what leaves the server and what
an operator can reconstruct afterwards. Migration
`src/conductor/migrations/0015_webhook_hardening.sql`.

**Run context is opt-in.** An outbound delivery carried the run's whole
`context` — every step result, including the free text a human typed into an
approval step — to the external receiver AND into
`conductor_webhook_deliveries.payload` indefinitely. The payload is now
projected per subscription (`projectRunEventPayload`, `conductor/webhookPayload.ts`)
against `conductor_webhook_subscriptions.include_context`, which is `false` for
every row by default — existing rows included, deliberately breaking a receiver
that was silently getting step results, because the alternative is keeping the
leak in every install that upgrades. The projection runs BEFORE `createDelivery`,
so an opted-out subscription's context reaches neither the wire nor the ledger;
`contextOmitted: true` takes its place so a receiver can tell "not permitted"
from "there was none". Both delivery-creating paths — the inline terminal-run
hook and the retry worker's reconciliation pass — share that one function, so
they cannot disagree about what a subscription receives.

**Bounded retention for stored payloads** (`conductor/webhookRetention.ts`, an
unref'd 6h sweep with an eager boot pass, the #757 reaper shape). Two windows:
the payload is redacted to `{runId, status, redacted}` at
`CONDUCTOR_WEBHOOK_PAYLOAD_RETENTION_DAYS` (the row survives — the delivery
history is not the sensitive part), and the **terminal** row is deleted at
`CONDUCTOR_WEBHOOK_DELIVERY_RETENTION_DAYS` (a `pending` row is never deleted;
it still owes a delivery attempt). Two traps, both guarded: the redaction keeps
`runId`, because `run_id` is a generated column over `payload->>'runId'` and the
partial unique index on `(subscription_id, run_id)` is the only thing preventing
a second delivery per run; and both windows are clamped to `MIN_RETENTION_DAYS`
(2d), well outside the reconciliation pass's 24h lookback — a window inside it
would let the sweep delete a row the pass then recreates, re-sending a webhook
the receiver already got.

**Administration is audited.** `admin_audit` held no row matching `%webhook%`:
creating, rotating, enabling/disabling and deleting endpoints and subscriptions
were unrecorded, although they decide what may start a workflow run and where
run data is sent. Nine actions now exist
(`conductor.webhook_endpoint_{create,rotate_secret,status,delete}`,
`conductor.webhook_subscription_{create,rotate_secret,status,delete,payload_scope}`),
mapped in `webhookChangeAuditEntry` (`auth/adminAuditLog.ts`) under the #775
rule that an email sub must never reach the uuid `actor_id` column.
`before`/`after` carry url, event id, enabled state and the payload scope —
never a secret, never a delivery payload. The delete paths read the row BEFORE
the DELETE, or the entry would describe nothing. The write is best-effort: a
failure logs loudly and never fails a mutation that already happened.

A trail is only worth reading if every row describes something that happened, so
the mutation routes no longer audit no-ops. The status routes previously answered
`204` for an unknown id and still wrote a row claiming a state change: they now
`404` instead, before mutating or auditing. DELETE answers `404` for an
id that is already gone (#1706) and writes no audit row then. Neither pre-read swallows its own failure: a failed
read answers `500` before anything is mutated, rather than degrading into a row
with no `before` state.

**Replay window.** An inbound request carried a signature and a delivery id but
no timestamp, so a captured request stayed valid forever and only the
delivery-id ledger stopped a literal repeat. A sender may now stamp
`X-Webhook-Timestamp` (unix seconds) and then signs
`<timestamp>.<delivery id>.<raw body>` instead of the bare body. Putting the
stamp INSIDE the MAC is the point: a replay can neither keep its original stamp
(outside the tolerance) nor be given a fresh one (the signature no longer
verifies), and a timestamped request is accepted under that scheme ONLY — also
accepting the bare-body signature would hand an attacker exactly the rewrite the
scheme exists to stop.

The DELIVERY ID has to be in there too, and that is the half worth stating
explicitly (review finding): the ledger is the only thing that stops a repeat,
its key is the caller-supplied `X-Webhook-Delivery-Id`, and that header is not
secret. Signing only `<timestamp>.<body>` therefore left the window open — a
captured request replayed with a FRESH delivery id passed the signature, passed
the tolerance, passed the dedupe, and started a real run on every repeat until
the tolerance expired (bounded only by the per-endpoint rate limit). For the same
reason a timestamped request MUST carry the header (`401
webhook.delivery_id_required` when it does not): the server mints an id for a
caller that sends none, so permitting the omission would hand the same hole
back. The check runs
BEFORE any endpoint lookup (it depends only on the header and this server's
clock, so it cannot leak endpoint existence) and the tolerance applies in both
directions, since a far-future stamp is a capture that stays valid until that
time arrives. Without the header the legacy bare-body scheme still verifies —
`CONDUCTOR_WEBHOOK_REQUIRE_TIMESTAMP=true` is what actually closes the window
(`401 webhook.timestamp_required`); new code `webhook.stale_timestamp` covers a
malformed or out-of-window stamp. Outbound deliveries still sign the body alone:
a second scheme there would break every existing receiver and is not part of
this change.

**Rotation grace.** `POST …/rotate-secret` took effect instantly — the sender's
very next request with the old secret answered 401, so a rotation was an outage
until the sender had been reconfigured, which is the kind of friction that stops
secrets from being rotated at all. The superseded secret now lives under its own
vault key (`webhook-endpoint/<id>/secret.previous`) and stays valid until
`conductor_webhook_endpoints.secret_previous_until`
(`now() + CONDUCTOR_WEBHOOK_SECRET_GRACE_SECONDS`). Storing the DEADLINE rather
than the rotation instant lets the verification path decide from that one column
whether to look for a previous secret at all, and a lapsed grace is cleaned up
exactly once (column NULLed, vault key deleted) instead of being re-evaluated on
every request. `?immediate=true` forces the old instant cutover — the right
answer when the rotation IS the response to a leak; the old key is then deleted
rather than parked in the vault for an hour. Both candidates go through the same
constant-time comparison and the answer is a plain boolean: which secret matched
is never reported.

The deadline and the previous vault key live in **different stores**, so no
single transaction can write both atomically, and a first cut of this lost the
grace window to a race: a rotation that had written the new previous key but not
yet stamped the deadline was observed by a verification still seeing the EARLIER
rotation's lapsed deadline, whose lazy cleanup then deleted the key the rotation
had just written — the sender got 401s for an hour it had been promised.
Serialising the only two writers of that pair is what makes it consistent
instead: rotation and the lapsed-grace cleanup both hold a per-endpoint advisory
lock (`pg_advisory_xact_lock(1707, hashtext(endpointId))` — its own namespace, so
an operator's rotation never blocks the inbound `claim()` hot path for the same
endpoint), and the cleanup re-checks `secret_previous_until <= now()` INSIDE that
lock, with the vault delete conditional on that UPDATE having matched a row. A
rotation that stamped a fresh deadline while the cleanup waited for the lock
therefore fails the predicate and touches nothing. The same lock makes two
concurrent rotations of one endpoint supersede each other instead of both reading
the same original secret.

**The kill switch is visible.** With `CONDUCTOR_WEBHOOKS_ENABLED=false` every
inbound request — unsigned, wrong secret, made-up endpoint id alike — was
answered `200 {"ok":true,"outcome":"disabled"}`. Senders saw success and their
retry policies dropped the events; the log printed its usual "inbound router
mounted" line; the admin page showed no state. It is now `503
webhook.inbound_disabled`: honest and retryable. The boot line states the state,
and `GET /api/v1/operator/conductors/webhooks/posture` reports it plus the
hardening windows in force — built from the same values handed to the inbound
router and the retention sweep, so the admin page cannot display a posture the
server does not enforce. That route answers 200 even unwired
(`configured: false`), because "webhooks are off" is the answer it exists to
give and a 503 would be indistinguishable from the kill switch itself. On a
DB-less install the whole Conductor operator router is unmounted, so that answer
cannot arrive at all and the route 404s; the banner reads a 404 as exactly the
same "no webhook surface here" state rather than as a failed request, so both
ways of getting there render one banner instead of a red error line.

## 7b. Tamper-evident receipt chain (#758)

The per-turn receipt record (`turn_receipts`, #757) is hash-chained: each
row's `entry_hash` covers its canonical payload plus the previous row's
hash, appends serialized through a locked stream head. Editing a row breaks
the copy of its hash stored in the next row — the chain visibly breaks for
every later entry. Periodic Ed25519 checkpoints sign the head with a key
held **only** in env/secret-manager (`AUDIT_SIGNING_KEY`) — never in
Postgres, or the DB admin the chain defends against could re-sign a
rewritten chain — optionally anchored to an external append-only file
(`AUDIT_ANCHOR_PATH`) for WORM storage. Threat model: **detection, not
prevention** — wholesale destruction shows as sequence gaps and orphaned
checkpoints; per-row timestamps are anchored by checkpoint cadence, not
per-row. UPDATE on the table is trigger-forbidden as defence in depth;
DELETE stays legal for bounded retention. The operator verify surface
(endpoint, signed export, offline verifier) is #761.

One consequence to state explicitly: because `created_at` sits outside the
hash and DELETE is legal, an admin who drops the trigger could backdate
`created_at` and let the reaper delete a row early — presenting the gap as
legal retention. The mitigation shipped with #761, in the sound direction:
a signature-valid checkpoint at seq S signed at time T proves every row
ABOVE S was created after T, so when the youngest reaped row sits above a
checkpoint younger than the retention window, the verifier flags
`premature_deletion` — a laundering finding, not retention. (The naive
inverse — "a checkpoint covering the row bounds its age" — is deliberately
NOT used: it only upper-bounds creation time and would flag legitimately
old rows on installs that enabled signing late.) Two structural guards
accompany it: the retention reaper deletes chained rows only below the
greatest checkpointed seq, so the certified row survives and the suffix
always has a signed anchor; and the verifier consults the recorded stream
head, so a wiped or tail-truncated table can never report green
(`empty_chain_with_history`, `head_beyond_rows`). Verify surface: `GET
/api/v1/operator/provenance/verify`, signed export + zero-dependency
offline verifier — see `docs/provenance-verification.md`.

Tail truncation with the checkpoints deleted too (#1565, #1566): a
checkpoint above the newest stored row is orphaned; with
`AUDIT_SIGNING_KEY` set, a chain no signature-valid checkpoint certifies is
broken (`no_signed_checkpoint`) once its oldest row is older than two
checkpoint intervals; the anchor file (`AUDIT_ANCHOR_PATH`) is read back and
every anchored checkpoint must still be in `audit_checkpoints` unchanged
(with signing on, a missing anchor file is a finding — the worker creates
it at boot); and the process witness — the highest head this process read,
the newest checkpoint it signed — must still hold. The checkpoint worker
signs only a head that is a stored row, and refuses while the witness or
the anchor disagrees with the database; it and the reaper count only
signature-valid checkpoints at or below the head, so a junk row above the
head cannot stop signing or widen retention (junk at the next seqs blocks
signing at those seqs and shows as `bad_signature`). Verify and export read in one REPEATABLE READ snapshot and walk
every row (no cap). Migration 0064 rejects deleting, updating or truncating
checkpoints and rolling back, truncating or re-hashing the head — defence
in depth: the table owner can drop the triggers. The documented limit:
without an anchor, an admin who deletes checkpoints can delete or rewrite
every row above the newest checkpoint left (the chain hash is unkeyed);
only the witness of the process that signed the deleted checkpoints
notices — not another replica, and not after a restart. Offline, the anchor
must be fetched before the export: the export header is unsigned, so a
record newer than its `exportedAt` is a finding. Without a
key the verdict is `unsigned`, never `verified`, and a retention prefix is
reported as unanchored information rather than a break (#1568);
`checkpoints.verified` counts signature-checked checkpoints only (#1584).
The server and the offline verifier apply the same rules; the witness is
the only server-only signal.

What the chain cannot show is a receipt that was never written. Appending is
best-effort, because the user's answer outranks the audit row
(`src/receipts/store.ts`). A failed insert is logged and counted in the process
(`persistFailures`, `turnReceiptCounters()`), and no endpoint reports that
count yet. A receipt whose `finalize()` throws is logged and dropped. A turn
that throws, or whose stream ends before `done`, is still finalized and keeps
its receipt (`closeUndeliveredPass`, §6e), and a verifier request writes one
row for all of its passes (§7c). Nothing is retried. `seq` is assigned inside
the insert transaction, so a missing receipt leaves no sequence gap and the
chain verifier reports green without it. The receipts are also Postgres-only:
on the in-memory backend no store is wired and nothing is persisted.

## 7c. Answer-verifier verdicts and badges are evidence-bound

The answer verifier (`@idaria/verifier`, wrapped by `VerifierService` in
`@idaria/orchestrator`) puts a trust signal on a turn: a verdict, and from it
a badge. A badge that says "verified" is a statement about the answer, so it
may only follow from claims the verifier actually checked. Five paths check
nothing: the answer carries no trigger signal, the extractor fails, the
extractor returns no claims, no extracted claim fits a checker, or the
pipeline itself throws. None of them is a pass.

The verifier is opt-in. `VERIFIER_ENABLED` (`verifier_enabled`) is off by
default, and the plugin publishes `verifier@1` only once it is switched on and
an API key for its model provider and a knowledge graph are available
(`harness-verifier/src/plugin.ts`); without the capability the bare
orchestrator is the chat agent (`buildOrchestrator.ts`). `VERIFIER_MODE`
defaults to `shadow`, which records verdicts and never withholds or changes an
answer. The subscription-CLI runtime and routines are never verified (below).

**Invariant.** `approved` ⇒ the claim extraction reported no coverage gap,
and every extracted claim was checked and is `verified`, at least one. No
coverage gap means: the extraction model read the whole answer, its claim
list stayed below the request limit, every `record_claims` call in its
response was read, and every claim it returned quotes the answer in full
(case and whitespace aside) and is short enough to check (`MAX_CLAIM_CHARS`,
300 characters); no claim is shortened to fit. The `approved` variant's claim
list is typed non-empty (`NonEmptyClaimVerdicts`), the pipeline's aggregate
returns `skipped` for an empty list, and whatever the pipeline did not check
stays in the verdict as `unverified` (`cause: 'not_checked'`) instead of
being dropped: a claim no checker takes, a claim over the cap, and a
`coverage_gap` entry for each part of the answer the extraction did not
cover. A badge other than `unverified` /
`unavailable` needs a check that settled a claim (`hasVerificationEvidence`):
a confirmed claim for `verified` / `partial` / `corrected`, a contradicted one
for `failed`; `verified` and `corrected` need every claim confirmed. What the
invariant cannot cover — a claim the model never lists — is stated below.

| Verdict status | Meaning | Summary badge | Connector badge | Web chat chip |
|---|---|---|---|---|
| `approved` | no coverage gap, every claim checked and verified | `verified` | verified | green |
| `approved_with_disclaimer`, ≥ 1 claim verified | none contradicted, ≥ 1 unconfirmed, not checked, or part of the answer not covered | `partial` | partial | amber |
| `approved_with_disclaimer`, no claim verified | none contradicted, nothing confirmed | `unverified`; `unavailable` when every check that ran failed | none | neutral |
| `blocked` | ≥ 1 claim contradicted | `failed` | failed | red |
| retry after `blocked`, every claim verified | correction confirmed | `corrected` | corrected | blue |
| retry after `blocked`, some claims verified, none contradicted | correction confirmed in part | `partial` | partial | amber |
| `skipped` — `no_trigger`, `no_claims`, `no_checkable_claims`, `incomplete_coverage` | ran, nothing checkable | `unverified` | none | neutral "not verified" |
| `skipped` — `system_data` | a Privacy Shield v4 rendered answer with no model prose: system data only, nothing to check (below) | `unverified` | none | none; the answer's own "original system data" chip |
| `unavailable` — `extractor_error`, `pipeline_error` | could not run, or the pipeline returned no usable verdict | `unavailable` | none | neutral "unavailable" |
| `unavailable` — `privacy_shield` | `enforce` only: an answer the verifier may not see behind Privacy Shield — a pass without a privacy view, a rendered failure, or a render whose provider reports no prose — was never sent to it (below) | `unavailable` | none | neutral "unavailable" |

- **The trigger patterns decide whether an answer is checked at all.**
  `shouldTriggerVerifier` (`harness-verifier/src/triggerRouter.ts`) hands an
  answer to the claim extractor only when one of its regular expressions
  matches somewhere in the answer's text, read without its `[ref:…]` citation
  markers (a marker's id digits are no figure). They look for a euro amount (`€` or
  `EUR` next to a number), an accounting reference (`INV`, `SO`, `PO`, `RECH`,
  `MOVE`, `BILL`, `RG` or `CR` followed by at least two digits), a date
  written `yyyy-mm-dd` or `dd.mm.yyyy`, a percentage with one to three digits
  before the decimal mark, a number followed by an hour or day unit (`Stunde`
  or `Stunden`, `Std`, `h`, `Tag` or `Tage`, `Urlaubstag` or `Urlaubstage`,
  `Arbeitstag` or `Arbeitstage`), and an aggregate keyword (`summe`, `gesamt`,
  `total`, `saldo`, `offen`, `fällig` or `faellig`, `ausstehend`,
  `durchschnitt`, `anzahl`, `insgesamt`) in an answer that also holds a number
  of three or more digits anywhere. These are pattern matches, not a reading
  of the figures: the keyword and the number need not belong together, so
  `Total: $500` is checked. Any other answer gets no extraction, whatever
  figures it holds in other formats: another currency (`USD 50,000`, `$500`),
  an English-format date (`October 2, 2026`) or a small count
  (`3 unpaid invoices`). On such an
  answer only the checks that need no extraction run (failure replay, tool
  postconditions and missing knowledge-graph citations,
  `verifierPipeline.ts`); any of them blocks it, and otherwise the verdict is
  `skipped` / `no_trigger`. `enforce` releases a `no_trigger` verdict, so such
  an answer goes out unchecked, and `shadow` records it as `skipped`.
- **A failed extraction is not an empty one.** `ClaimExtractor.extract`
  rejects when the LLM call fails, the response was cut off at the token
  limit (`finishReason: 'max_tokens'` — the claims array may parse but is not
  the whole answer), the response carries no usable `record_claims` call
  (none, or any one of them without a `claims` array), or an entry breaks the
  `record_claims` schema (no text, unknown type or source); the pipeline maps
  the rejection to `unavailable` / `extractor_error`. It resolves no claims
  and no gap only when the model reported none, which is `skipped` /
  `no_claims`; when none of the claims it returned is in the answer, the
  result carries a coverage gap, and without any other finding the verdict
  is `skipped` / `incomplete_coverage` (below). No extraction failure comes
  back as an empty or partial result, so an outage never reads as a clean
  run.
- **Coverage is explicit.** An extraction that covers only part of the
  answer says so. The extractor sends the model the first 6000 characters of
  the answer (`EXTRACTION_WINDOW_CHARS`) and asks for at most
  `VERIFIER_MAX_CLAIMS + 1` claims; its result names what it did not cover
  (`ClaimExtraction.gaps`): `answer_beyond_window` for a longer answer;
  `claim_list_full` when the model's list reached that limit — a model that
  keeps to the limit may have left claims out, so a full list never passes
  for a complete one, while an answer with exactly `VERIFIER_MAX_CLAIMS`
  claims still gets its whole list; `claims_not_in_answer` when the model
  returned a well-formed claim that is not in the answer;
  `claims_too_long` when it returned a claim that quotes the answer but is
  longer than a check takes; and, behind a Privacy Shield,
  `claims_not_restored` when a claim does not map back onto the answer the
  user was shown (§6e). The pipeline adds one `not_checked` verdict
  over a synthetic `coverage_gap` claim per gap, so
  such an answer is `approved_with_disclaimer` / `partial` at best. When
  nothing in the covered part could be checked, the verdict is `skipped` with
  reason `incomplete_coverage` rather than `no_claims`, which would say more
  than was looked at. The summary counts the entries as `uncoveredCount`, and
  the web chat's tooltip says the verifier did not check all of the answer.
- **The verbatim guard reports what it keeps out.** A claim must quote the
  answer as the user reads it: extraction and guard see the answer without its
  `[ref:…]` citation markers (`stripCitationMarkers`, stripped exactly as every
  channel strips them; the citation check alone reads them, on the raw
  answer), since a marker mid-sentence made a faithful quote fail the guard.
  A claim then gets the `odoo:` / `confluence:` record handles of the markers
  that cite it, a marker citing the text of its sentence before it
  (`withCitedRecords`), unless the extraction pinned a record itself. They
  tell the evidence fetcher which record to look up and are never evidence.
  The guard compares case-insensitively and lets any run of whitespace
  match any other (a line break the model writes as a space, a non-breaking
  space written as a plain one), and the claim then carries the answer's own
  span. A claim that quotes nothing — a paraphrase, or a subject stitched in
  from elsewhere in the sentence — never reaches a checker, since a check on
  text the answer does not hold proves nothing about the answer. Dropping it
  silently would let the rest verifying make the answer `approved`, so the
  part of the answer it stood for is reported as the `claims_not_in_answer`
  gap. The guard matches the whole claim, never a prefix of it: a claim cut to
  a length before the match would be checked on its head while its tail — in
  the answer or not — went unchecked. A claim that quotes the answer but is
  longer than a check takes (`MAX_CLAIM_CHARS`, 300 characters; the tool
  schema asks for 1-200) is not cut to fit either; it is kept from the
  checkers and reported as the `claims_too_long` gap. Likewise every
  `record_claims` call in the response is read: a model that splits its list
  over several calls gets every part checked, where reading only the first
  call would leave the rest unchecked without a trace.
- **What no check can see.** The verifier checks the claims its extraction
  model lists. A claim the model leaves out of a list that stays below the
  request limit leaves no trace in the response, so `approved` / `verified`
  says that every claim the extraction found was confirmed and nothing marks
  the extraction as incomplete — not that the answer holds no further claim.
  How reliably the model lists every claim is a property of the model and
  its prompt (which asks for every claim, in order); the golden-set eval
  (`middleware/test/golden/`) runs the real extractor over known answers and
  fails when the pinned model stops finding a claim that decides the verdict.
- **A claim nobody checked still counts.** A claim no checker accepts (an
  amount, id, date or aggregate whose source is neither Odoo nor the graph)
  and a claim beyond the per-answer cap (`VERIFIER_MAX_CLAIMS`, applied by
  the pipeline) stay in the verdict as `not_checked`. An answer checked only
  in part is therefore `approved_with_disclaimer` / `partial`, and the
  summary reports them, with the coverage entries, as `uncheckedCount`.
- **A failed check is not evidence.** The deterministic re-query and the
  evidence judge mark a claim they could not check `unverified` with
  `cause: 'check_failed'`. A verdict in which every check that ran failed
  that way is badged `unavailable`; one whose claims all stayed unconfirmed
  for any other reason is `unverified`, never `partial`.
- **An injected verdict is held to its claims.** The pipeline is injected
  (`verifier@1`), so `VerifierService` binds the verdict it returns to its
  claims (`bindVerdictToClaims`) before it retries, resamples, stores or
  streams anything on it, and `summarise` binds again where the summary
  leaves for the stream. A status is never higher than its claims earn: an
  `approved` over an unconfirmed claim is `approved_with_disclaimer`, over a
  contradicted one `blocked`, and a status is never raised above the one
  reported. `approved`, `approved_with_disclaimer` or `blocked` over zero
  claims, an unknown status, entries that are not claim verdicts, and a
  `skipped` / `unavailable` reason outside the closed codes are
  `unavailable` / `pipeline_error`; the raw value goes to the operator log
  (JSON-escaped, cut short), never onto the stream. A latency that is not a
  duration is 0. The built-in pipeline's verdicts pass unchanged.
- **Badges are derived under the evidence gate, not from the status alone.**
  `badgeFor` (`verifierService.ts`) checks `hasVerificationEvidence()` and
  gives `verified` only when every claim was confirmed, so even a verdict
  that bypassed the binding cannot earn more. A correction retry earns
  `corrected` only when the retry's own verdict confirmed every claim; a
  retry that confirmed only some — the rest unconfirmed, not checked or not
  covered — is `partial`, as the same verdict is on a first pass.
- **`toSemanticAnswer` is the single connector badge gate.** It forwards a
  badge only when `verifierSummaryHasEvidence()` holds, the badge is in the
  unchanged wire union `verified | partial | corrected | failed`
  (`SemanticAnswer.verifier`) and the summary's counts back it (`verified`
  and `corrected` need every claim confirmed). `verifierSummaryHasEvidence()`
  also needs counts that can describe one claim list — nonnegative integers
  with `uncoveredCount ≤ uncheckedCount ≤ unverifiedCount` and
  `contradictionCount + unverifiedCount ≤ claimCount` (absent optional counts
  are 0) — so a summary from a foreign `ChatAgent` cannot buy a badge with
  counts that contradict each other. Connectors (Teams card, Telegram) need
  no change: a turn without evidence renders no chip there.
- **The stream event carries every state.** The trailing `verifier` event is
  forwarded verbatim by `/api/chat/stream` and by the public API-key stream
  (in `enforce` mode `done.verifier` carries the same summary, see below),
  so its `status` / `badge` can be `skipped` / `unverified` and
  `unavailable`. Its `reason` is a closed code set, never an error message:
  the message stays in the log line where the failure is caught. The web chat
  renders the event as a footer chip (`web-ui/app/_components/chat/VerifierBadge.tsx`),
  green only for a `verified` summary whose every claim was confirmed, blue
  `corrected` under the same condition, never stronger than the summary's
  counts back (a `verified` or `corrected` badge whose counts back only part
  of the answer shows as partly verified), and applies the same rules to a
  summary restored from local storage — a summary with a missing count, or
  counts that contradict each other, gets a neutral chip.
- **A resample needs something a second sample could change.**
  `isBorderlineVerdict` holds only for an `approved_with_disclaimer` that
  confirmed at least one claim and left another one unconfirmed after a
  check. `skipped` / `unavailable`, a verdict that confirmed nothing and one
  whose only doubt is `not_checked` claims never buy a resample — it is a
  second paid orchestrator turn.
- **Telemetry keeps the distinction.** `verifier_verdicts.status` stores
  `skipped` / `unavailable` as their own values (free `TEXT` column), so a
  calibration query no longer counts an outage as a clean turn, and
  `verifier_verdicts.reason` (knowledge-graph migration 0034) holds their
  closed reason code, so it can tell a `skipped` answer `enforce` delivers
  (`no_trigger`, `no_claims`) from one it withholds. The row carries the
  bound verdict, and `unverified_count` is counted from its claims, never
  inferred from its status. `shadow` writes no row for an answer the
  verifier may not see behind the shield (it logs `verification skipped`
  instead). No code in the repository reads the table.

Tests: `middleware/test/verifierPipelineStates.test.ts` (including the
production `ClaimExtractor` over a failing, a truncated and a malformed LLM
response, and answers checked only in part),
`middleware/test/verifierExtractionCoverage.test.ts` (the production
extractor and pipeline over a model that keeps to the claim limit: an answer
longer than the window, and one with more claims than the cap),
`middleware/test/verifierExtractionVerbatim.test.ts` (claims whose text
differs from the answer — whitespace drift, a stitched subject — and a list
split over several `record_claims` calls, through the extractor, pipeline,
badge and service),
`middleware/test/verifierExtractionLongClaim.test.ts` (claims longer than a
check takes — one whose tail is not in the answer, one the answer holds word
for word, and the exact length limit — through the same stages),
`middleware/test/verifierClaimExtractorFailure.test.ts`,
`middleware/test/verifierVerdictBinding.test.ts` (injected verdicts whose
status, reason or latency their claims do not back, through the service into
the stream summary and the stored row),
`middleware/test/verifierStoreStates.test.ts`,
`middleware/test/verifierServiceStates.test.ts`,
`middleware/test/verifierServiceResample.test.ts`,
`middleware/test/verifierDeterministicChecker.test.ts`,
`middleware/test/verifierEvidenceJudge.test.ts`,
`middleware/test/semanticAnswerGates.test.ts`,
`middleware/test/channelApi/chatRouterVerifierStates.test.ts`,
`web-ui/app/_lib/__tests__/verifierBadge.test.ts` and
`web-ui/app/_components/chat/__tests__/VerifierBadge.test.tsx`.

### `enforce` is a delivery gate, not a badge

`VERIFIER_MODE=shadow` observes; `enforce` decides whether the user sees an
answer (`verdictReleasesAnswer` in
`harness-orchestrator/src/verifierDelivery.ts`, applied to the bound verdict):

- **Released** — `approved`, and `skipped` because no trigger pattern matched
  the answer or the extraction listed no claim in it (`no_trigger`,
  `no_claims`). An answer released on either reason goes out unchecked; that
  includes an answer whose figures are all in formats the trigger patterns do
  not cover (above).
- **Released with a disclaimer** (since 2026-10-08) — `approved_with_disclaimer`
  over at least one claim it could not confirm, none refuted: a claim the
  evidence did not back, one no check ran on, a part of the answer the
  extraction did not cover, a check that failed while another claim got a
  real verdict, and a contradiction the evidence judge reported but could
  not confirm (`cause: 'contradiction_unconfirmed'`: judged on Privacy Shield
  placeholders, not reproduced on recheck, citing no evidence, evidence its
  request never printed or another record than the claim pins); and
  `skipped` with `no_checkable_claims` /
  `incomplete_coverage` (`verdictNeedsDisclaimer`). The answer carries a
  localized paragraph (`composeVerifierDisclaimerText`, `@idaria/channel-sdk`)
  that it "could not be confirmed automatically" — "confirmed", not
  "checked", because a claim the judge checked and found unsupported was
  checked: "some statements" only when the counts are valid and show a
  confirmed claim next to an unconfirmed one, "the statements" otherwise. So
  an unconfirmed claim **can reach the user**; it is marked, never presented
  as confirmed, and its badge stays `partial` or `unverified`. An answer that
  ends with a `NO_REPLY` line gets the note before that line, so a channel
  that honours the sentinel stays silent. Before, these answers were
  withheld, which hid most real answers (claims no checker accepts are
  common).
- **Withheld** — the gate fails closed on `blocked` (a refutation, a missing or
  invented citation, a call the turn never made), on `unavailable` (the
  verifier could not run, or Privacy Shield kept the answer from it), and on
  an `approved_with_disclaimer` whose every check that ran failed — no claim
  got a real verdict (`withheldCause` `check_failed`), the same technical
  fault as `unavailable`, claim by claim. A withheld answer is replaced by a
  localized notice (`composeVerifierBlockedText`) marked
  `answerSource: 'verifier-blocked'` + `answerIsError: true`.

The summary keeps the badge its verdict earns (a withheld contradiction is
`failed`, a withheld technical fault `unavailable`), so the evidence rules
above hold for withheld and disclaimed answers too.
The notice states the cause the claims support (`withheldCause`) and nothing
stronger: only a claim a check refuted against its source
(`ContradictionBasis` `evidence`) counts as a contradiction, earns `failed`
and may be called one. A missing or invented citation, a live-data claim
without the fetching call, a claimed failed or missing access with no failed
call in the trace (`failedToolsCalled`), and a tool result that broke its
schema each withhold the answer under their own cause. A missing-access claim
needs a failed call; without any call the notice says no data was retrieved,
with calls it says the statements could not be backed — never a claim the
trace does not support.

- **Stream: no content before the verdict.** `enforcedVerifiedStream` passes
  a closed allowlist of events while the verdict is pending
  (`passesBeforeVerdict`: iteration, routing, persona, tool progress,
  heartbeat, token and usage counters, and `steer_applied`, which echoes the
  user's own steering message) — none carries model or tool output.
  Everything else is held, including any event type added later:
  `text_delta`, `tool_use`, `tool_result`, the sub-agent events
  (`sub_iteration` with its parent call), `nudge` (nudge text derived from
  tool results), `turn_annotation` (plan, recall and knowledge-graph
  payloads), `surface_*` and `done`. A released turn's held events go out
  in order, `done` with `verifier` — except its text deltas and
  `text_retract` events (which edit a preview the held turn never streamed;
  they carry no text): the answer goes
  out as one `text_delta` carrying `done.answer` (without the disclosure
  block) right before `done` (`releasedTurn`) — the same text, and for a
  rendered answer a card released (below) the same real values, that `done`
  hands the same client anyway. The verdict is about
  `done.answer`, and the streamed deltas can say more: the orchestrator
  streams each model response live and may then discard it and run the
  model again (an unmet sub-agent obligation, a file it announced but did
  not build), so a discarded response is in the deltas but never in
  `done.answer`. A withheld turn's held events never go out. The client gets
  one `text_delta` (the notice, without the disclosure block) and a `done`
  rebuilt from an allowlist of identity and telemetry fields: attachments,
  files, follow-ups, masked values, the delegated answer, cards and excerpts
  are dropped. A turn that ends in an `error` releases nothing it held.
- **Released without a verdict, on both paths.** A turn that carries a
  choice card, an MCP input form, a slot picker or an OAuth consent prompt, a
  degraded turn whose answer is the server's turn-incomplete notice, the
  server's privacy refusal (`PROMPT_MASK_BLOCKED_ANSWER`) and inbound
  screening quarantine (`SECURITY_QUARANTINE_NOTICE`) — turns whose model
  never ran; the disclosure block a first turn folds in is set aside to
  recognise them — and a bare `NO_REPLY` (the sentinel as the whole answer:
  a notice would break the agent's deliberate silence) —
  `releasesWithoutVerification`. Only the server notices and `NO_REPLY` are
  sure to state no fact. A card asks the user for
  input, but it rides on whatever answer its turn produced, and that answer
  goes out unchecked — without a verdict, without a badge, with the tool
  output, surfaces and canvas skeleton the turn held. The exemption is
  checked before the privacy gate below, so on such a turn an answer the
  shield rendered goes out unchecked as well. A choice card or an MCP
  input form ends the turn at the tool call, so its answer is the text the
  model wrote before it. Three cards also ride on the `done` of a complete
  answer: `pendingSlotCard` whenever `find_free_slots` queued slots,
  `pendingOAuthConsent` whenever any calendar tool of the turn hit
  `consent_required`, and `pendingUserChoice` when the card-router pass
  (`maybeRouteCardsFromText`, for providers without interleaved tool use)
  attaches a choice card to an answer of 40 characters or more. Narrowing
  the card exemption is an open point (handoff §13). On the stream these
  turns carry the text of their own `done.answer` like a released turn, and
  a bare `NO_REPLY` releases its `done` alone, without the tool traffic that
  led to it. An answer that only ends with the sentinel on its own line is
  verified like any answer: it states whatever precedes it — `isNoReply`
  accepts that form so Teams, Telegram and `/api/chat` stay silent, but no
  stream consumer drops it. `shadow` keeps its narrower rule (choice card
  and degraded turn only).
- **Rendered answers: the prose is verified, the values are system data.**
  An answer with `answerSource: 'privacy-render'` is the model's
  `v4_render_answer` prose followed by cell values the server materialized
  from the turn's interned tool results — real values the shield kept from
  the model. The values never reach the pipeline. The prose does: the
  provider reports it apart (`PrivacyRenderedAnswer.prose`, plugin-api
  1.27.0), the orchestrator hands it over as the turn's wire view
  (`renderedVerifierHandOver`), and the pipeline checks it like any answer
  — the extractor reads the masked prose, `VerifierInput.answer` is the
  prose restored, never the rendered text. A contradicted prose buys the
  usual correction retry, which re-renders. A render with no prose
  (`prose: ''`) is system data only: `verifierGate` skips it with
  `skipped` / `system_data`, in both modes, and `enforce` releases it
  without the disclaimer. Clients mark every rendered, non-failure answer as
  original system data (web chat: the "original system data" chip). Not
  checked, by design: the model's choice of dataset and verb chain (as with
  any tool query) and its column labels and rank header, which it writes as
  free text into the rendered table.
- **Never verified: what the verifier may not see.** Behind a shield, a pass
  that handed over no privacy view leaves nothing the
  verifier may read (§6e), and neither does a rendered failure (#1097:
  `answerIsError`, control flow rather than system data) or a render whose
  provider does not report `prose` (it predates plugin-api 1.27.0, so prose
  and values cannot be told apart). None reaches the pipeline
  (`verifierGate`): `enforce` records `unavailable` with reason
  `privacy_shield` and withholds the answer, on both paths and for every
  answer it would verify — the first answer, a borderline resample and a
  correction retry; `shadow` records no verdict. A degraded turn whose
  answer the shield had already rendered is a real answer, not the
  turn-incomplete notice, so it is not exempt: it goes through the same gate
  as any rendered answer, and its `done` keeps `degraded` and
  `committedTools`, so the turn still reports its failure. The card
  exemption (above) runs first and releases a turn with an input card
  unchecked (`releasesWithoutVerification` before `verifierGate`, in
  `VerifierService.chat` and in `enforcedVerifiedStream`).
- **Re-entries.** `VerifierService.chat` runs at most one correction retry for
  a contradiction (`VERIFIER_MAX_RETRIES`, default 1: 0 switches it off, and
  the schema's maximum of 2 still runs one) and a borderline resample
  (`verifier_resample_on_borderline`, default on); the stream runs the
  correction retry too, at most once and not on canvas turns, and holds it
  like the first run. Both deliver the notice when the final verdict does not
  release the answer. No re-entry executes an external call the first run
  recorded again: each one is replayed. A sub-agent whose data the shield
  interned runs again, and its own calls are replayed in turn (next
  subsection).
- **One gate for every consumer.** The kernel route, channel dispatch (Teams,
  Telegram), the public API-key stream and the canvas composer all resolve
  the same wrapped chat agent. Canvas surfaces synthesised from tool results
  are held with those results. The canvas skeleton is model output as well
  (the composer model writes its headings, labels and text from the user's
  request — sent through the plugin's LLM accessor before the turn starts,
  outside the turn's prompt masking; open, handoff §13), so the composer
  holds it while its base declares
  `ChatAgent.holdsContentUntilVerdict` (an enabled `enforce` wrapper): it
  goes out right before a released turn's first surface, or its `done`, and
  never with a withheld or failed turn
  (`idaria-ui-orchestrator/src/verdictHold.ts`). A withheld turn counts as
  `ok` for the operator health signal and the API-key audit: it is a policy
  decision, not a failure — unless it is also degraded (it threw after a
  tool committed), which both still record as a failure.
- **Not covered — by design or still open:**
  - the subscription-CLI runtime (`claude-cli` provider): `buildOrchestrator`
    returns the CLI chat agent before the verifier wrapper, so `VERIFIER_MODE`
    has no effect on CLI-backed agents;
  - proactive routines: the routine runner calls `runTurn` on the raw
    orchestrator, so routine output is neither verified nor gated;
  - persistence: the turn is written (session log, knowledge-graph turn
    node, a possible auto-promoted memory) before `done` — inside the turn
    when no re-entry can follow, otherwise right after the verdict, for the
    pass whose verdict decided (commit-on-delivery, next subsection) — so a
    withheld answer is stored and can reach a later turn's context; the gate
    acts on delivery only;
  - what a released turn carries besides its answer is not checked itself:
    the verdict is about `done.answer`, and tool output, sub-agent traffic,
    nudges, annotations, surfaces and the canvas skeleton's own text go out
    because of that verdict, not their own;
  - a turn that carries an input card goes out without any verdict, the
    answer the card rides on included (above);
  - LLM-free canvas actions and refreshes (a deterministic action or a
    refresh recipe runs the tool directly) involve no model answer and no
    verifier;
  - latency: no answer text arrives before the turn and its verification have
    finished, and on the canvas no skeleton either (its first paint waits for
    the verdict). The kernel route keeps sending heartbeats; the public
    API-key stream and the canvas get only the live events above, so a turn
    without tool calls is silent until the verdict.

Tests: `middleware/test/verifierServiceEnforceStream.test.ts` (what a consumer
holds when the verifier is asked; release, withhold and fail-closed verdicts;
control-flow terminals, `NO_REPLY` and its trailing form; answers Privacy
Shield rendered, degraded or not; failed turns; disclosure and locale;
observer forwarding; `shadow` unchanged),
`middleware/test/verifierServiceEnforceRelease.test.ts` (the released text is
`done.answer`, never a discarded response's deltas),
`middleware/test/uiOrchestratorVerifierEnforce.test.ts` (the canvas skeleton),
`middleware/test/verifierServiceEnforceChat.test.ts` (including rendered
first answers, resamples and retries),
`middleware/test/verifierBlockedText.test.ts`,
`middleware/test/channelApi/chatRouterVerifierEnforce.test.ts` (the public
API-key wire), `middleware/test/chatSessionsMirrorVerifier.test.ts`,
`web-ui/app/_lib/__tests__/chatStreamEvents.test.ts` and
`web-ui/app/_components/chat/__tests__/VerifierBlockedNotice.test.tsx`.

### A re-entry re-generates the answer and replays the first run's calls

A borderline resample and a correction retry used to be complete new turns:
the model was asked again and every tool it called ran again, so a write the
first run had made ran twice for one user request — three times when a
resample turned up a contradiction and the retry followed. The invariant now
is scoped to those re-entries: **a verifier re-entry executes no write** — a
call the request's first run made comes back from the request's ledger (a
sub-agent that interned data behind the shield or ran a bypassed tool runs
again, its own calls replayed: "Sub-agents under Privacy Shield" below), any
other call runs only when it is one of the kernel's reads — on every path a
re-entry takes (`chat()`, the stream, channel dispatch) and in every loop
beneath it (the orchestrator's tool loops, `LocalSubAgent`, a
subscription-CLI sub-agent's loopback dispatch), the dataset import of the
request's uploads included.
Below the ledger nothing re-sends a call while the ledger is bound: every
seam runs its handler sending each call once, so the MCP transport does not
repeat a call after a transient failure ("Below the ledger", further down).
What the ledger does not cover is listed under "What the ledger does NOT
guarantee". A re-entry also sends the model nothing the first run's privacy
rules would have kept from it: its correction hint carries no verifier
evidence and crosses the wire masked like the user's message (§6e), and a
replayed result the shield cannot intern again is withheld, never sent raw.

- **The replay ledger.** `VerifierService` binds a per-request
  `ToolReplayLedger` (`harness-orchestrator/src/toolReplayLedger.ts`) to the
  turn input before the first run, whenever the request can be re-entered
  (`verifierReentry.ts`). It travels through `turnContext.toolReplayLedger` to
  every seam that runs a handler — `Orchestrator.dispatchToolDeadlined`,
  `LocalSubAgent.dispatch`, `ToolDispatchService.invoke` — and each seam asks
  it before the handler runs. The first run records every outcome under
  (seam, tool name, canonical input): the raw result the turn used (recorded
  after the dispatch-deadline firewall, so a late result the turn discarded
  is never handed to a re-entry) or the exception the handler threw. Each
  re-entry starts with `beginReentry()` and reads the outcomes back through
  per-key cursors, so N identical first-run calls replay N outcomes in order
  and a resample followed by a retry replays the first run twice.
- **Same results, this pass's shield.** A replayed result goes through the
  re-entry's own Privacy Shield pass: interned again under the re-entry's
  privacy handle (withheld when that interning fails, as in a first run —
  below), a returned `Error:` text redacted again, a thrown handler
  replayed as the same rejection and withheld again — the raw error text
  never reaches the model. A replayed memory read re-arms the Fresh-Check
  gate; a domain tool's replay re-emits its sub-agent's inner tool events, so
  the trace and the postconditions the verifier reads match the first run;
  and what a replayed tool attached in the first run (a diagram, a generated
  file — handed over through its attachment sink, which a replay does not
  fill) is handed back with it, so a delivered retry carries the same file,
  built once.
- **Uploads are ingested once.** Before the model runs, a turn reads the
  request's uploads, and a tabular one (CSV, XLSX) is imported as a dataset —
  `ingestAttachments` → `importTabularDataset` →
  `KnowledgeGraph.ingestDataset`, an insert with no dedupe. That happens
  outside tool dispatch, so the ledger keeps it separately
  (`ToolReplayLedger.ingestAttachmentsOnce`): the first run's ingestion — the
  extracted text and `[dataset-imported]` blocks before masking, the image
  blocks — goes to every re-entry; the text is masked through the
  re-entry's own prompt map, the image blocks go to the provider as they
  are, as in the first run (the shield masks text only; handoff §13). The
  file is fetched and imported once, and a re-entry's model sees the dataset
  ids the replayed first-run results refer to. A re-entry that
  finds no first-run ingestion to reuse is abandoned before the model runs.
  The ingestion is single-flight: a pass that asks while the first import is
  still running awaits that import instead of starting another.
- **The correction hint is wire content.** The retry's hint quotes the
  contradicted claims, and claims are cut from the answer after the #361
  restore — they can hold the real values the prompt mask kept from the
  model. So the orchestrator masks a caller's `extraSystemHint` through the
  pass's prompt map like the user's message (`wireExtraSystemHint`, both
  paths): the same surrogates, restored in the delivered answer; its masked
  spans on the pass's receipt and so on the request's merged receipt (as
  earlier context, `maskedContextSpans`, #1541: the hint quotes the answer's
  claims, not the user's words); and failure-closed — a re-entry whose prompt cannot
  be masked is abandoned instead of answered with the privacy error, and the
  first answer's verdict decides. The kernel's fresh-check text is not
  masked. Behind a shield the verifier does not send a hint the contradicted
  pass's masking would alter at all (§6e), so a hint is masked once, by the
  retry's own pass.
- **No verifier evidence in the hint.** The checks fetch their evidence with
  the verifier's own access, not with the grants of the user whose turn they
  check: the graph evidence fetcher looks entities up tenant-wide by model
  and name (`res.partner` and `hr.employee` name probes included), the
  deterministic checker re-queries Odoo through the verifier plugin's reader.
  The hint goes to that user's turn model, so `buildCorrectionPrompt` puts
  nothing of it there — no `truth`, no `detail`, not a postcondition's schema
  issues (read off the tool's raw output). It names the claims (the answer's
  own words), the call ids of the turn's own trace and fixed instructions;
  the retry corrects from the turn's own tool results, which it replays, or
  says that a claim could not be confirmed. Evidence content stays with the
  verifier: its judge model and the `verifier_contradictions` table (operator
  database; no route reads it). The retrieval itself stays tenant-wide
  (handoff §13).
- **What may run, what ends the re-entry.** A call the first run did not make
  runs only when the orchestrator knows its tool cannot change data — the
  kernel's `query_knowledge_graph`, `query_dataset`, `read_attachment`,
  `find_free_slots`, the chat roster and a memory `view`. Every plugin, MCP,
  domain and sub-agent tool counts as a write: the plugin contract has no
  read-only declaration, and a missing `writeCapabilities` is not one (the
  sandbox `execute` tool ships none on purpose). Such a miss is refused with a
  neutral, PII-free notice and marks the re-entry abandoned. The buffered and
  the streaming tool loop stop after the batch (post-batch fail-fast), a
  `LocalSubAgent` stops after its batch, and the one authoritative check at
  the end of `runTurnCore` (and on the stream's terminal event) catches what
  a sub-agent folded into an answer. An abandoned
  resample keeps the first answer; an abandoned retry withholds it with the
  `failed` badge. A recorded MCP input sentinel or connect prompt is not
  replayable (its provenance exists only in the dispatch that produced it),
  and a re-entry of an MCP input-card answer is abandoned before the parked,
  take-once call could run again. So is a re-entry whose prompt cannot be
  masked, and one with no first-run upload ingestion to reuse (above); the
  log names the reason (`REENTRY_ABANDONED`, `describeAbandonment`).
- **Sub-agents under Privacy Shield.** A sub-agent's answer is prose over the
  datasets it interned in the first run's privacy scope, which ended with
  that run. When a domain-tool dispatch bridged such datasets, or ran a
  bypassed inner tool, a re-entry re-runs the sub-agent: its model is asked
  again, every inner call it repeats is replayed at the `subagent:<name>`
  seam and interned in the re-entry's scope, and an inner call the first run
  did not make abandons the re-entry. Any other domain-tool result — and every
  result without a privacy guard — is replayed as it is.
- **One request, one record — the delivered one.** A re-entry fires no
  per-call turn hook (`onBeforeTurn`, `onAfterToolCall`), ingests no replayed
  MCP result into the Knowledge Graph and records no bypass again. Its run
  trace keeps every replayed call, flagged `replayed`. The request's record
  is written once, for the answer the user got (commit-on-delivery,
  `requestTurnRecord.ts`): while a request ledger is bound, no pass — the
  first run included — writes its session-log row or fires `onAfterTurn`;
  each offers the row to `ledger.turnRecord` and notes its answer, and the
  verifier commits the pass it delivers, or for a withheld answer the pass
  its final verdict was about. The commit writes that pass's row with the
  entities of every pass, inside that pass's turn scope (usage attribution,
  identity), then fact extraction and auto-promotion over it, then the
  request's `onAfterTurn` in the first run's hook context;
  `onVerifierBlocked` waits for the commit, so it still follows
  `onAfterTurn`. The stream's `done.turnId` names the committed row, which
  is what save-as-memory promotes. Before, the first run wrote its row as
  soon as it ended, so a delivered retry left the contradicted first answer
  in the session log, the next turn's context and the extracted facts. A
  re-entry no longer sees its own request's first answer in its history.
  Every pass's privacy receipt goes to the ledger (`requestReceipts.ts`) —
  behind a shield once the verifier is done with that pass, so it covers the
  verifier's requests about it (§6e). The delivered answer carries the merge
  (counts of the largest pass, the verifier's request counts summed, lists
  united), and the request has ONE `turn_receipts` row, written once with
  that merged receipt under the turn id of the first pass that had a
  receipt — first in pass order (the pass number is taken when the pass
  starts), whatever order the passes are finalized in; `done.receiptId`
  names it. An abandoned pass's receipt is merged too — its model saw the
  replayed results — and so is the receipt of a pass that threw or that the
  client left before `done`, which the orchestrator closes itself (§6e).
  Each offers to own the row like any pass. Neither takes it from a first
  run that had a receipt; a request whose only receipt is theirs still gets
  its row (the first run had no shield activity, and a retry read live and
  was then abandoned), and so does a request whose first run threw.
- **Detached work keeps out of the request.** A long-running task's runner
  (`<tool>_start`, e.g. a deferred sub-agent) keeps working after the turn —
  in `enforce` also while the verifier re-enters the request — so it starts
  under `runDetachedFromRequestLedger` with a turn-local ledger of its own:
  its inner calls execute, only an identical repeat of a call whose outcome
  is unknown is refused, within the task. Inheriting the request's ledger,
  every call it made after `beginReentry()` was refused as a miss (failing
  the task and abandoning the running re-entry) or handed a first-run
  result, and the request's raw results stayed alive with the runner.
- **No repeat of an unknown outcome.** Every turn carries a ledger — a
  turn-local one that keeps no results when no verifier bound one. A call
  whose handler threw, or whose wrapper returned the withheld exception
  notice, may have taken effect; an identical repeat within the request
  (same tool, same canonical input, at any seam) is refused unless the tool
  is a kernel read. That closes the repeat in the orchestrator's own loops
  and in a subscription-CLI sub-agent's loopback dispatch; `LocalSubAgent`'s
  own per-run refusal (§6c) stays.
- **The operator switch.** `verifier_resample_on_borderline` (seeded from
  `VERIFIER_RESAMPLE_ON_BORDERLINE`, default `true`) turns the borderline
  resample off.
- **One ledger per request; failures logged without content.** A request's
  ledger is bound to the request's own input object, and an input that
  already carries another ledger is refused (`bindToolReplayLedger` throws):
  two requests sharing one input object would replay each other's tool
  results. A resample re-binds the request's own ledger. A re-entry that
  threw is logged with the run id, the error's class and a closed code
  (`reentryFailureLine`, `reentry_turn_failed`), never with the error's
  message, which can quote a tool's or a provider's output.

What the ledger does NOT guarantee: it lives in one process for one request.
A new message, a retried HTTP call or another middleware instance runs its
tools again, and a canvas turn is not retried on the stream. Inputs must
match exactly after key ordering, so a re-sampled model that phrases a write
differently is abandoned rather than matched loosely. A turn without a
verifier still runs two identical SUCCESSFUL calls twice (first-run behaviour
is unchanged), and a subscription-CLI sub-agent's obligation re-prompt (a
second CLI spawn inside one request) is only told, not prevented, not to
repeat a write that succeeded. Below the ledger, for a first run and a
replay alike:

- **MCP transport retry.** The MCP client retries a call once after a
  transient transport failure (`mcp/mcpClient.ts`, `MCP_CALL_MAX_ATTEMPTS`),
  and a transient failure cannot tell "never executed" from "executed, reply
  lost". It makes one attempt only under an exactly-once idempotency scope
  (`ToolDispatchService`, for a write-capable tool dispatched with an
  idempotency key — today the public MCP endpoint's `_meta.idempotencyKey`)
  or while a request ledger is bound: every seam — the orchestrator's
  dispatch, `LocalSubAgent`, `ToolDispatchService`, the MCP input-card
  replay — runs its handler through `runHandlerAtMostOnce`
  (`toolReplayLedger.ts`), which publishes `sendsEachCallOnce`
  (`toolIdempotency.ts`). That signal has its own AsyncLocalStorage, so the
  turn-context re-scopes of the skill-binding and plugin `ctx.mcp` paths keep
  it; a long-running task's runner started inside the request inherits it.
  A lost reply then reaches the model as the MCP error. A turn without a
  request ledger — `shadow`, a disabled verifier, `enforce` with no re-entry
  allowed, a canvas stream — keeps the one retry (#542), so there an MCP
  write whose reply was lost can still run twice (handoff §13).
- **Interning failures fail closed.** When interning a tool result under the
  shield throws (`internToolResultV4`), every seam that interns — the
  orchestrator's dispatch, `LocalSubAgent`, `ToolDispatchService`, the MCP
  input-card replay — hands the model the kernel's notice instead
  (`internFailedNotice`, `privacyInternPolicy.ts`: the call ran, its result
  was withheld, do not call it again for the result; `query_dataset` keeps
  its own wording), on a replay as on a first run. The raw result used to go
  to the model, so on a re-entry a result the first run had interned could
  reach the model raw, and from its answer the verifier's claim extractor.

The correction hint is masked with the same detectors as the user's message,
so a value no detector recognises reaches the model as it does in the
message; with prompt masking off (the default) nothing is masked, but the
hint still carries no verifier evidence. The open points are in handoff §13.

Tests: `middleware/test/toolReplayLedger.test.ts`,
`middleware/test/toolReplaySeams.test.ts` (the standalone dispatcher with and
without an ambient ledger, the MCP input-card abort),
`middleware/test/verifierServiceWriteSafety.test.ts` (resample, chained
resample and retry, abandoned re-entries, read-only misses, thrown and
returned errors replayed through the shield),
`middleware/test/verifierStreamRetry.test.ts`,
`middleware/test/verifierReentryRecords.test.ts` (trace flag, hooks, session
log, the one receipt row, Knowledge-Graph ingestion),
`middleware/test/verifierDeliveredTurnRecord.test.ts` (the delivered pass's
row, facts, `onAfterTurn` and `done.turnId`; withheld and abandoned
re-entries; the pass's turn scope), `middleware/test/requestTurnRecord.test.ts`,
`middleware/test/longRunningTaskReplayLedger.test.ts` (a detached task runner
across a re-entry), `middleware/test/verifierSubAgentReplay.test.ts`,
`middleware/test/verifierResampleKillSwitch.test.ts`,
`middleware/test/orchestrator/parentLoopThrownCallRepeat.test.ts`,
`middleware/test/verifierReentryAttachments.test.ts` (one dataset import
across a resample and a retry on `chat()` and the stream; a re-entry without a
first-run ingestion), `middleware/test/mcpWriteIdempotency.test.ts` and
`toolReplaySeams.test.ts` (no transport re-send while a request ledger is
bound, at every seam), `middleware/test/orchestrator/internFailureFailsClosed.test.ts`
(an uninternable result withheld, on a replay too),
`middleware/test/verifierCorrectionHintPrivacy.test.ts`
(a hint the masking would alter never reaches the wire, on both paths; one
that passes reaches the retry once masked, without evidence),
`middleware/test/correctionPromptEvidence.test.ts` and
`middleware/test/verifierReentryHardening.test.ts` (the failure log line, a
second ledger on one input).

### Evidence judge: a verdict counts only with a citation its request printed

The answer verifier (`@idaria/verifier`) hands every soft claim (names,
qualitative statements) to `EvidenceJudge`: an LLM call that sees the claim and
a bundle of evidence snippets, never the answer, and must reply through the
forced `record_verdict` tool. Each snippet appears in the prompt as
`Evidence #N [nodeId=<ref>, source=…]`, and a `verified` or `contradicted`
verdict has to name the snippet it rests on in `evidence_node_id`. The ref is
the snippet's node id without a Privacy Shield; behind one it is a handle
minted for that one request (`ev-1`, `ev-2`, …), and the node id never leaves
the process (§6e).

That tool input is untrusted model output. The provider interface does not
guarantee schema conformance, so any string can come back as the id. Checking
only that the id is non-empty is not enough: an id that names no snippet would
still yield a `verified` verdict, with its `source` taken from the claim's own
`expectedSource`, and a made-up citation would earn the `verified` badge and
skip the #132 borderline resample. The rules:

- The citable refs are exactly the ones the request printed — the handles of
  the snippets it carried behind a shield (at most three), the node ids
  without one — and the cited ref is checked against them by exact match
  after trimming. Refs are opaque (for example `odoo:hr.employee:7` or
  `ev-2`), so there is no case-folding or prefix matching. Behind a shield a
  node id is therefore never citable, and a handle beyond the snippets the
  request carried is not either.
- A ref outside that set demotes the verdict to `unverified`, the same
  outcome as a missing one. A printed ref resolves server-side to the snippet
  printed under it; nothing falls back to a value derived from the claim: a
  verdict's `source` and `truth` come only from that snippet.
- The contradiction recheck (the second, independent call that must agree
  before a contradiction blocks) is parsed under the same rule, so a recheck
  citing an unknown id does not confirm the contradiction. `check()` resolves
  the snippet again before a recheck is spent, so the rule holds even if the
  parser changes.
- There is no switch to turn the check off. The tool schema already declares
  the id required for `verified` and `contradicted`, and the check's off-state
  is exactly the unearned badge described above.

Trade-off: a genuine contradiction whose citation the model mistypes counts
as an unconfirmed claim (`cause: 'contradiction_unconfirmed'`), not as a
contradiction: `partial` in `shadow`; in `enforce` the answer goes out with
the "could not be confirmed automatically" disclaimer, like any answer with
an unconfirmed claim, and no correction retry is bought for it. That is
accepted because a
contradiction must point at evidence by contract, and the deterministic
checker (hard claims, anchored Odoo records, the trace cross-check) still
blocks on its own.

Each unknown-ref demotion is logged as `[verifier/judge] evidence_node_id not in
evidence set, downgrading to unverified claim=<id> cited_len=<n>`: the claim id
the extractor assigned (`c_001`, …) and the length of the cited ref, nothing
else. The cited ref itself is never logged. It is model output and can repeat
anything the judge was shown, including claim text and evidence content that
may hold personal data or credentials. It can also carry characters that break
or disguise a log line, such as U+2028/U+2029 line separators, ANSI escape
sequences or bidi overrides, and JSON quoting leaves some of those intact. An
id-shaped value is not echoed either, because a name or a token can look like
an id. The claim text is not logged, and the demoted verdict carries a fixed
reason string, so the cited id goes no further in the verdict.

The check proves that the judge cited a snippet it was shown, not that the
snippet supports the verdict; that remains the judge's call. Asserted by
`test/verifierEvidenceJudge.test.ts` and, behind a shield,
`test/verifierEvidenceHandles.test.ts`.

### Evidence lookup: an entity handle resolves exactly its record

The answer verifier's evidence judge (`EvidenceJudge`) sees only the snippets
`GraphEvidenceFetcher` hands it — never the answer, never the graph itself. So
which node the fetcher picks decides what "verified" means. The claim
extractor attaches entity handles to each claim (`related_entities`:
`odoo:hr.employee:7`, `hr.employee:7`, or a bare model such as
`hr.department`), and the fetcher treats them as follows
(`middleware/packages/harness-verifier/src/graphEvidenceFetcher.ts`,
`entityHandle.ts`):

- **An id-bearing handle names one record.** It is resolved with
  `findEntities({ model, id })` (plugin-api 1.21.0; both backends compare
  `props.id` as a string, so `7` and `'7'` are the same record). The fetcher
  re-checks `props.model`, `props.id` and, for a three-part handle,
  `props.system` on whatever comes back: `knowledgeGraph` is a plugin-provided
  capability, and a provider compiled against the contract before `id` existed
  ignores the option and returns any record of the model. A record that is not
  in the graph contributes nothing; another record of the same model is never
  substituted.
- **A claim that pins a record gets only its pinned records.** No model-wide
  sample and no name search is added, so a claim whose records are all missing
  has no evidence and ends `unverified` — fail closed, never a sibling record
  that happens to verify or contradict it.
- **Search results are labelled.** Only claims without an id get a model sample
  (bare `hr.department`, or the system-qualified `odoo:res.partner`) and the
  capitalised-name search on `res.partner` / `hr.employee`. Those snippets say
  "model sample, not a referenced record" or "name match, not a referenced
  record" in title and content, so the judge — and a stored contradiction that
  falls back to snippet content — can tell a search hit from a resolved record.
- **The judge is bound to the pinned record.** Its prompt states that a snippet
  about another record of a model RELATED pins is a different entity, and
  `EvidenceJudge` enforces it deterministically: a `verified` or `contradicted`
  verdict citing a node of a pinned model with a different id is demoted to
  `unverified`, on the first call and on the contradiction recheck alike.
  Behind a Privacy Shield the judge cites per-request handles; the check runs
  server-side on the node id the cited handle resolves to, so it holds there
  too.
- **`nameContains` is a search, not an identity.** `'7'` matches records 7, 17
  and 70 and every display name containing it. Code that starts from an entity
  handle passes `id`.

The deterministic checker applies the same primitive: `checkGraph` looks an
`odooRecord.id` up by exact id and re-checks the hit (it used to substring-match
the claim value, so "42" was also satisfied by 142 or "Halle 42"). A miss leaves
that claim `unverified` too. The graph is a partial mirror of Odoo master data,
synced periodically, so a record missing from it is not shown to be false; a
`contradicted` verdict would hand the correction retry a "record not found"
together with the instruction not to re-check it, which is wrong for any record
created since the last sync. The substring path for claims without an id (a
document reference or name) is unchanged and still reports a miss as
`contradicted`.

Why a filter on `findEntities` rather than a node-by-id read: two-part handles
(`hr.employee:7`) carry no `system`, so an external-id read of
`odoo:hr.employee:7` would have to guess the namespace. The Neon backend's
private external-id lookup is therefore not the fix for this path and should not
be "rediscovered" as one.

Limits, stated so nobody reads more into "exact id" than it covers:

- `findEntities` returns `OdooEntity` and `ConfluencePage` nodes only. A handle
  in a plugin namespace (`PluginEntity`, e.g. `dataset:…`) never resolves, with
  or without `id`, and such claims get no graph evidence.
- This is an integrity rule for verifier evidence, not an access control.
  `findEntities` returns every match in the graph's tenant and applies no
  per-user, per-chat or per-agent scope.

Tests: `middleware/test/verifierGraphEvidenceFetcher.test.ts` (fetcher and
judge, including a provider that ignores `id`),
`kgFindEntitiesById.test.ts` / `kgFindEntitiesById.pg.test.ts` (the exact-id
contract on both backends, tenant scope on Neon), and the graph cases in
`verifierDeterministicChecker.test.ts`.

## 7a. Conductor approvals: strict semantics, cancellation, and the baton audit (#759)

Three properties of the human-approval gate are security decisions, made
explicit here so a deployment can reason about them:

- **Approval polarity is fail-open by default, opt-in strict per step.** The
  historical contract (kept for compatibility): only an explicit
  `{approved:false}` counts as a rejection — an absent or malformed response
  advances the run as approved. Any human step that gates an irreversible
  action should set `human.strictApproval: true` (designer checkbox), which
  inverts the polarity: only an explicit `{approved:true}` approves. The
  validator flags the dangerous default (`approval_fail_open` warning) when a
  non-strict human step directly gates an action step; it also flags a
  deadline fallback that lands on a normal outgoing path
  (`timeout_equals_approval`) — if that shared path is the approval path, a
  timeout silently approves.
- **A rejection cannot advance on an unguarded transition (#1698).** The
  polarity above decides what `stepResult.approved` *is*; until #1698 nothing
  on the transition path read it. An outgoing edge without a guard matches
  unconditionally, so a human step whose only edge carried no guard ran the
  gated action on an explicit `{approved:false}` — and `strictApproval: true`
  did not change that, it only normalised the flag. The engine
  (`conductor-core/src/engine.ts`) now excludes unguarded edges whenever a
  human step's result carries `approved: false`: only a transition whose guard
  asks for the rejection may fire. That holds for the declared deadline
  fallback too — it carries no answer either, and firing it would report an
  explicit "no" as a missed deadline — and it holds when the step is terminal,
  because a run ending `completed` on a refusal is indistinguishable from one
  ending on an approval. With nothing matching, the run ends `failed` with the
  surfaced stuck code `approval_rejected_no_transition`. An absent or
  non-boolean `approved`
  is deliberately NOT a rejection here — in fail-open mode that case is
  approval by definition, and under strict the executor has already turned it
  into a literal `false` — so the rule changes no path of a step nobody
  rejected. The validator warns on the shape that produces it
  (`rejection_unguarded_edge`) regardless of `strictApproval` and regardless
  of the target step's kind, and the designer pre-fills an edge drawn out of a
  human step with the approval guard (the next one with the rejection guard).
  Caveat for operators: this applies to already-published workflow versions
  too, so a graph that routed a rejection through one unguarded edge now needs
  that edge guarded — `{"op":"ne","path":"stepResult.approved","value":true}`
  on a timeout fallback makes it serve rejections as well (a real timeout is
  fired by `expireAwait` and never consults guards), which is the shape
  `fixtures/valid-release-signoff.json` now carries. `{"op":"always"}` states
  "both outcomes, same step"; note that it is an opt-out the validator cannot
  tell from a mistake — it checks that a guard is present, not what it says,
  so an `always` on an edge into an irreversible action restores the old
  behaviour silently. Keep it for edges whose target handles both answers.
- **Run cancellation is an operator surface, not a bypass.** Cancel never
  skips a gate — it terminates the run. A waiting run's open awaits close as
  `'cancelled'`; a running run stops at the next step boundary (mid-step
  kills are not attempted, keeping the at-least-once effect window bounded to
  one step). The cancel flag columns are deliberately never cleared: they are
  the load-bearing backstop for every cancel race. Run-ended webhook
  notifications are at-least-once — in the narrow expire-vs-cancel race a
  subscriber can see the event twice.
- **Who may approve is decided by role batons — and every baton move is
  audited.** Any authenticated operator can assign any role holder, including
  themselves; in the current single-role system ('admin' until roles split,
  `src/auth/sessionJwt.ts`) a permission gate on that route would gate
  nothing, so the control with teeth is the audit trail: every add/remove
  lands in `admin_audit` as `conductor.role_holders_change` with actor,
  role, and the resulting holder set. Role creation, label changes and deletion
  also write `conductor.role_created`, `conductor.role_updated` and
  `conductor.role_deleted` with the session actor and stored role details.
  <!-- TODO(roles-split): when user roles split beyond 'admin', add a
       permission gate on POST/DELETE /roles/:key/holders (four-eyes or
       admin-only) — the audit trail alone stops being sufficient the moment
       non-admin operators exist. -->
- **Template sharing separates author and reviewer when another active operator
  exists.** The author can submit and a second operator must approve. An
  installation with one active operator allows self-approval and marks it in
  the audit entry. Submit, approve and reject record the actor, status and
  version under ADR-0100. Sharing a new version requires a new review
  (ADR-0253).
- **Role batons now also decide who RECEIVES targeted reports (#330 B3).**
  The `targetedSend` kernel service resolves `role:<key>` addressees through
  the SAME holder registry the executor uses for approvals (one instance,
  exposed from `wireConductor` — "who may approve" and "who gets the report"
  cannot drift). That widens the blast radius of the unaudited-but-logged
  self-assignment above: assigning yourself a role means receiving every
  report addressed to it. The compensating controls are the same baton audit
  trail plus the delivery report itself (holders, `partial`, per-holder
  outcomes are all named — no silent recipient). Principal resolution is
  kernel-only by construction: channel plugins receive one already-resolved
  user per delivery and can neither enumerate nor widen a role. The
  `targetedSend` / `conversationRosters` / `conversationEvents` services are
  deny-by-default like every kernel service, and `conversationEvents` is
  published subscribe-only — emitting membership events (e.g. the
  Facilitator's `bot_added` handshake trigger) stays a channel-adapter
  privilege on the CoreApi, so a granted agent plugin cannot spoof an
  invitation.
- **Proactive group posting is conversation-scoped and identity-bound
  (#2043, replaces #330 C3b).** The `conversationSend` service
  (deny-by-default, per calling plugin) posts INTO a group only as the
  agent's OWN channel identity and only into a conversation that agent holds
  a message subscription for, created by the calling plugin. No own identity
  is `no_identity`; there is no fallback to the default bot. Everything else
  — foreign conversations, guessed thread ids, a call without
  `asOwnIdentity` — is a named `not_permitted` outcome, and without a
  database there are no subscriptions, so the service **fails closed**. The
  earlier scope (an ephemeral attachment, posted through the default bot)
  was removed with the plugin-era facilitation.
- **Native facilitators (#2043).** A facilitator is an agent kind that the
  kernel keeps impartial by construction. Fixed at creation and never the
  default agent (database triggers, migration 0067). Its only grant is the
  one installed archetype plugin that delivers the archetype `facilitator`
  (installed only on the operator's explicit confirmation); every
  other plugin, tool or MCP grant, memory, recall and capture, persona
  skills, the fast path, agent-to-agent talk and consultation are refused at
  write time and not wired at runtime. Every human message of a conversation
  it moderates is stored by the kernel with the platform-stated author
  (`conversationMessages@1`, migration 0068) and handed only to the engine
  plugin, only for its own subscriptions; a subscription needs the agent's
  own identity, the bot observed in the conversation and channel readiness.
  A tool handler learns its conversation and caller from the kernel
  (`NativeToolCallContext`), never from a model argument. The engine runs
  turns through `agentTurn@1` inside the agent's normal envelope (neutrality
  block, model policy, Privacy Shield, receipts). Stored messages are purged
  a grace period after the subscription ends and after a maximum age. The channel-side provider registries enforce first-registrant
  ownership per channel type, so a second plugin can neither hijack the
  delivery path nor speak through another channel's identity.
- **Linked session conversations (#2076, #2089, ADR-0026, migration 0107).**
  A facilitation reads a second conversation (a meeting chat) only after a
  link request was made INSIDE that conversation: a mention of the
  facilitator where none of its processes reads is handed to the archetype
  plugin as a typed request (author as the platform stated it, text only;
  not stored, no read access) and recorded in `conversation_link_requests`.
  `reserveConversation` takes a session conversation only with such a
  request from exactly that conversation, offered to that process, unused
  and unexpired; it is consumed atomically with the reservation. Whether the
  author may link (an active home participant who names the facilitation) is
  checked by the plugin; the kernel guarantees the "from inside" part. The
  kernel keeps the session state of the reservation and reads by it
  (`scheduled` addressed only, `live`/`confirming` everything, `closed`/
  `cancelled` nothing and the subscription ends); `live` needs the channel's
  readiness for every message there. A released session conversation is
  written to only from a `closing` scope, a `confirming` one only with
  consent, status and stop. A process takes back its own home reservation
  after losing it, but never after an operator released it. Records of
  superseded message revisions are marked on every read path.

## 8. What lives in the vault

At a minimum, your deployment vault holds:

- Database connection string(s). On the desktop app the kernel keeps its
  first-boot DSN here too. On installs first set up with password
  authentication it names the restricted `idaria_kernel` role and carries
  that role's password; an upgraded install keeps its older passwordless
  DSN, which the new `pg_hba.conf` refuses and the live `DATABASE_URL`
  overrides (§8b).
- Object-storage access key + secret.
- HMAC signing secret for diagram URLs.
- Upstream API tokens (one per integration).
- LLM provider key(s).
- Any tenant-/customer-specific secrets passed via `setup.fields` of type
  `secret`.

Nothing from this list should appear in `git grep` output of this repository.
If it does, that is a bug — file an issue and rotate.

### Provider API keys: one kernel scope for the system modules (#2240, ADR-0215)

LLM provider API keys (`provider:<id>/api_key`, the legacy `anthropic_api_key`)
live in ONE vault scope, `KERNEL_PROVIDER_CREDENTIAL_SCOPE`
(`src/platform/kernelProviderCredentials.ts`; the id stays
`@idaria/orchestrator`). The agent runtime, the answer verifier and
`orchestrator-extras` build their providers from the kernel provider pool, which
reads only that scope; their own scopes are read only on a host that publishes no
pool. LLM access (and the orchestrator's own secret editor, which writes the same
scope) writes the key there once and rebuilds every installed LLM plugin, and the
vault write listener invalidates the pool entry first, so one rotation reaches all
three modules.

Before, the key was written into three scopes. At every boot, after the legacy
bootstrap and before any plugin activates, `consolidateProviderCredentials` clears
the verifier's and extras' scopes key name by key name: a copy equal to the kernel
key is deleted, every other copy is renamed to `superseded:<key>` (numbered when
taken; the secret stays in the vault, nothing reads it, the boot log names scope and
key name, never a value). A key only a module held is deliberately not promoted into
the kernel scope — that would widen the instance's provider reach without the
operator entering it under LLM access (ADR-0084); the log asks for that. A revoke
under LLM access deletes copies and `superseded:` copies in those two scopes, and a
provider plugin's uninstall purge removes its `superseded:` copies. A provider API key sent to the verifier's or extras' scope through the
per-plugin editor is refused (`400 runtime.provider_key_in_kernel_scope`) instead
of being stored where nothing reads it. Residual: an install that ran extras on a
dedicated Anthropic key now runs it on the key under LLM access.

**OAuth tokens and the `/setup` seed (#2313, ADR-0275).** The OAuth device flow and the
token store's refresh write provider OAuth tokens into the kernel scope only; the `/setup`
key seed writes the Anthropic key there once. On boot, an OAuth copy the old fan-out left
in a module scope replaces the kernel's when its `oauth_updated_at` stamp is newer (a
rotated refresh token is the only valid one), then the module copy is deleted. Logs carry
scope and provider only.

### Agents' own channel bots: tokens stay in the channel plugin (spec 2042 §5.3)

An agent's own Telegram, Discord or Slack bot is registered through
`PUT /api/v1/operator/agents/:slug/channel-identities/:channelType`. The
credentials pass through the kernel once, from the request to the channel
plugin: `AgentIdentityProvider.identify` checks them with the platform and names
the bot WITHOUT a side effect; the kernel then refuses the channel's default bot
and a bot another agent owns, and only for a free bot calls `provision`, which
stores the credentials in the plugin's OWN vault namespace
(`agent_bot_token_<id>`, `agent_app_<member id>`) and starts it. So typing agent
A's token on agent B's page cannot touch A's bot or its stored credentials.

The kernel stores only (agent, channel type, routing key) in
`agent_channel_identities` (migration 0105, no credential column). It does not
log credentials: a plugin's refusal or `identify`/`provision` error text is
scrubbed of every credential value before it is logged or answered, and a
`release` error is logged by its class only. The audit entries
(`agent.channel_identity.set|delete`, refused attempts included) carry the
channel type, the routing key or the refusal code, never a credential.

Removing a bot asks the plugin to stop it and delete the credentials; if the
plugin fails, nothing is removed. If the plugin is not active, the row goes and
the answer says `released: false` (the UI then asks the operator to revoke the
token on the platform, since the inactive plugin may still hold it). Purging a
deleted agent first stops its bots the same way and is held when an active
plugin cannot. Until then a bot whose agent is deleted keeps its row (tombstone)
and is refused, never answered by another agent with other permissions; an agent
bot the kernel does not know as an identity answers only with a `system` notice.

**Triggers and routines through an agent's own bot (spec 2042 §5.12).** A turn
through an agent's bot files its delivery ref with that bot (`asChannelKey`). A
later delivery would otherwise say one agent's words through another agent's bot
once the bot is removed or provisioned for someone else, with no name line,
indistinguishable in the chat from that agent speaking. So every delivery path
checks `ownBotRefusal` (`src/triggers/ownBot.ts`) against the agent's own key at
delivery time: the trigger gate before the model turn (`sendWindow`, the firing
is refused) and again before sending, and the routine runner before the turn
(the routine pauses and says why, also for "trigger now"). A hook set on an own
bot hears only messages that bot received (`receivedByChannelKey`), because a
Telegram DM has the same chat id with every bot. These turns pass
`conductorBinding: false`: a group or an agent's bot never becomes the place a
person's Conductor reminders and approvals are posted. A plugin's proactive
sender is removed when it deactivates (the disposer of `publishProactiveSend`
removes only its own sender).

### Master-key posture is not on the public `/health` (#1385, #1387, #1332)

The unauthenticated `GET /health` reports the database verdict
(`checks.database`) so the web UI can name a Postgres outage while every
authenticated route answers 503. It deliberately does **not** report whether
`VAULT_KEY` / `CREDENTIAL_KEYCHAIN_KEY` came from env or from the dev file:
that would tell any scanner "this instance runs on dev-grade keys". The UI's
dev-key warning is only shown while the database is up, and then reads the
authenticated `/api/v1/admin/vault-status`, which reports both sources
(`master_key_source`, `keychain_key_source`); its `production_ready` requires
both keys from env.

## 8a. Desktop secret custody (`desktop/src/secrets.ts`)

The desktop app has no deployment vault. It generates the kernel's master keys
itself and hands them to the kernel as env vars on every spawn:

- `VAULT_KEY` opens the kernel vault `platform-data/vault.enc.json` (session
  signing key, skill-manifest signing key, plugin secrets) and is the HKDF root
  for dataset link keys and cell encryption when no explicit secret is set
  (§6a, §6b).
- `CREDENTIAL_KEYCHAIN_KEY` encrypts the credential keychain rows in the
  database, a separate trust domain.
- The provider API keys entered in the setup wizard.

The same file holds the embedded Postgres passwords (§8b): the bootstrap
superuser's never leaves the shell, the kernel role's reaches the kernel only
inside `DATABASE_URL`.

All of these live in `secrets.enc` in the data folder, encrypted at rest with
Electron `safeStorage` (Keychain on macOS, DPAPI on Windows, Secret Service on
Linux). A packaged build refuses to write it in plaintext. Only an unpackaged
dev run may, with a warning, and such a dev blob stays readable once OS
encryption becomes available.

**Replacing this file with new keys loses the data.** With a different
`VAULT_KEY` the kernel fails at boot on its own vault, and every §6a/§6b
ciphertext becomes unreadable. A different `CREDENTIAL_KEYCHAIN_KEY` does the
same to stored credentials. The recovery key the app shows is `VAULT_KEY`
itself, and it is display-only: there is no import path yet (handoff §13). The
rules, in the Electron-free `secretsBlob.ts` and `secretsStore.ts`:

- **Only ENOENT creates keys.** Every other failure throws
  `SecretsUnreadableError` and writes nothing. The stages are: unreadable
  (`read`), keychain refused (`decrypt`), no OS encryption in a packaged build
  (`encryption-unavailable`), not JSON (`parse`), and wrong fields (`shape`,
  where both keys must base64-decode to 32 bytes, the kernel's own check, and
  the database passwords, when present, must be 64 hex characters). Boot
  then stops at a dialog with advice for the failed stage
  (`secretsRecovery.ts`) and without "Re-run setup". A refused keychain is
  presented as "the file is most likely intact; allow access", never as
  "restore or delete".
- **The failure text never quotes the file.** The error's reason goes to the
  log, the setup wizard and the dialog's support details. V8's JSON
  `SyntaxError` quotes about ten characters on each side of the error, which
  for a damaged file is a fragment of a key. So a `parse` failure reports only
  `not valid JSON`, plus the position when V8 gives one, and the
  `SyntaxError` is not attached as the error's `cause`.
- **Every rewrite is backup, temp file, rename.** `secrets.enc` is first copied
  to `secrets.enc.bak`, with mode 0600 set explicitly, and a failed copy aborts
  the rewrite. The new bytes go to `secrets.enc.tmp-<pid>-<uuid>` (exclusive
  create, fsync), and a rename replaces the file. Leftover temp files are swept
  after a successful read, never next to an unreadable file.
- **Write before cache, re-read before rewrite.** A key reaches the kernel only
  after it is on disk. A change re-reads the file it replaces, so a file that
  became unreadable is surfaced, not overwritten.
- **The cache belongs to one path.** When setup switches the data folder, an
  existing `secrets.enc` there is adopted. Only a missing one receives the keys
  already handed out. A file that appears between the ENOENT read and the write
  is left alone (`SecretsConflictError`).
- **The wizard shows the key of the folder it sets up.** Its recovery-key step
  comes before `complete` binds the chosen folder, so the wizard asks for the
  key of that folder, and `secretsStore.preview` answers by the rule above
  without binding the folder, writing to it or caching it. An existing valid
  `secrets.enc` there answers with its own key. A missing one answers with the
  persisted keys it will receive. An unreadable one throws the same
  `SecretsUnreadableError` and stays as it is. The key shown and copied is the
  key in use after setup. Main answers only for the current data folder or the
  folder its picker returned last (`ipc.ts`).

**Backups and their limits:**

- `.bak` is one generation and sits next to the file, also inside a
  cloud-synced data folder (only snapshots move to `userData`).
- The pre-update snapshot (`updater.ts` → `dbSnapshot.ts`) copies `pgdata/`
  and puts `secrets.enc` beside it as `<snapshot>.secrets.enc` (mode 0600).
  Pruning removes both, and a failing secrets copy aborts the update like a
  failing database copy.
- `.bak` and the snapshot copy are encrypted with the same keychain item as the
  live file. They protect against a damaged or rewritten file, not against a
  lost keychain entry or a move to another machine.
- **Documented gap:** `platform-data/` (the kernel vault `vault.enc.json`,
  `installed.json`) is not part of the pre-update snapshot. Restoring `pgdata`
  plus `secrets.enc` brings back the database and the keys for its
  ciphertexts, not the kernel vault as it was at that time.

**Starting over** is a manual step: move the whole data folder aside, or pick a
different, empty folder in setup. Deleting only `secrets.enc` produces new keys
next to the old kernel vault, which the kernel then cannot open.

## 8a-1. Database notifications are hints, never facts (#2088)

Postgres has no privilege for `NOTIFY`. Every role that can log in to the
kernel's database can send on every channel, with any payload of up to 8000
bytes. Since archetype plugins have database roles of their own
(`idaria_plg_<id>_rt`, `idaria_plg_<id>_mig`), a plugin can send on the
channels the kernel listens on: `agents_changed` (agent registry) and
`conversation_message_subscriptions_changed` (message subscriptions). Schema
limits and table rights do not help here; nothing in Postgres does.

So the rule is on the receiving side, in `ReloadBus`
(`middleware/packages/harness-orchestrator/src/registry/reloadBus.ts`), the
kernel's only `LISTEN` consumer:

- **The payload is never read.** A notification means "something may have
  changed". What changed is read from the tables by the bus' `reload`, which
  the plugin's role cannot write. A forged notification can therefore cause a
  reload and nothing else: no subscription appears, none ends, no agent
  changes.
- **The payload is never logged.** Only its size, and only through the
  optional `debug` sink. Before, the full payload went to the kernel log with
  every notification, so a database role could write log lines of its choice.
- **A flood is bounded.** The first notification reloads at once; those that
  follow within `minNotifyIntervalMs` (250 ms) are answered by one reload at
  the end of the interval, measured on a monotonic clock. The last
  notification is never dropped, so a real change is never lost in a flood.
- **Not a boundary against load.** Up to four reloads a second remain
  possible; each re-reads the agent registry's snapshot or the active
  subscriptions.

What does not depend on notifications at all: execution scopes, conversation
reservations, kill switches and grants. They are read from the database at
every authorization. The Conductor's triggers (`conductor_await_resolved`,
`conductor_role_changed`) send notifications nobody in the kernel listens to.

**For a new listener:** a payload is at most a key to look up, never a fact.
Use `ReloadBus` rather than a `LISTEN` of your own.

Tests: `middleware/test/reloadBusNotifyHint.test.ts` (forged, empty and
oversized payloads, flood), `middleware/test/facilitatorContractGuards.pg.test.ts`
("a forged NOTIFY changes nothing", against a second kernel on a real
Postgres).

## 8b. Desktop embedded Postgres: SCRAM passwords and a restricted kernel role

The desktop app runs its own PostgreSQL 17 cluster (`desktop/src/embeddedDb.ts`).
It used to be initialised with `initdb -A trust`: any local process, under any
OS user, that reached the loopback port could log in as the bootstrap superuser
without a password, and the kernel's own `DATABASE_URL` named that superuser,
which can run `COPY ... TO PROGRAM` as the desktop user.
`desktop/src/embeddedDbAuth.ts` replaces that:

- **Two roles, random SCRAM passwords.** `idaria`, the bootstrap superuser, is
  used only by the shell (provisioning, extensions). `idaria_kernel` is what
  the kernel connects as: it owns the `idaria` database and everything in it,
  so the kernel's own migrations run unchanged, but it is `NOSUPERUSER
  NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`. Both passwords are 32
  random bytes (hex) in `secrets.enc` (§8a). The superuser's never leaves the
  shell process. The kernel's reaches the kernel only inside `DATABASE_URL`,
  under the same same-user environment boundary as `VAULT_KEY` (an accepted v1
  limitation, `desktop/README.md`). Passwords reach the server as SCRAM
  verifiers, so a failing `ALTER ROLE` cannot put one in the server log, which
  the shell copies into its own.
- **The shell owns `pg_hba.conf`.** Rules for exactly those two roles, all
  `scram-sha-256`, no `trust`. The file is rewritten (temp file, rename)
  whenever it differs, and only while the server is stopped, so a running
  server never holds rules the shell did not write and no reload is ever
  needed. The server starts with `-c hba_file=<pgdata>/pg_hba.conf`
  (`desktop/src/embeddedDbEngine.ts`, which also runs `initdb` and the
  single-user repairs), so `postgresql.auto.conf` cannot point it
  elsewhere. No rule depends on the
  client's OS identity (no `peer`, no `trust`): without the password, nobody
  gets in.
- **A private endpoint on macOS and Linux** (`desktop/src/embeddedDbEndpoint.ts`).
  The server listens only on a Unix socket, `listen_addresses` empty, in
  `<userData>/pg-socket`: created `0700`, checked to be a plain directory owned
  by the desktop user, socket `0700` as well. The kernel's `DATABASE_URL` names
  that directory as its host. Another OS user can neither connect nor put a
  listener of their own where the shell and the kernel connect, so there is no
  port to squat while the server is stopped. A socket path too long for
  `sun_path`, or a directory that cannot be made private, moves the socket to a
  fresh private directory under the OS temp folder, per start; never into the
  chosen data folder, which may be cloud-synced. Windows keeps `127.0.0.1`.
- **The shell trusts a server only after it has proven itself.** Readiness is
  read from the server's own `postmaster.pid`: the process the shell spawned,
  the expected port and socket directory or address, status `ready`. That
  sends no credentials, and an authentication error is never taken as "up".
  Every shell connection accepts SCRAM-SHA-256 and nothing else
  (`desktop/src/scramOnlyConnect.ts`): a cleartext or MD5 request, a SASL offer
  without SCRAM, or an AuthenticationOk or ReadyForQuery without a verified
  exchange is refused before a password or a query is sent. A connection counts
  as open only after pg's server-signature check passed, which makes the server
  prove it holds the role's verifier. The first login after every start is the
  superuser's and must report this cluster's `data_directory` before the kernel
  password is offered. Before provisioning, before the verification and before
  the DSN is handed to the kernel, the shell confirms again that its server
  still runs and still holds the endpoint.
- **The kernel's pools are SCRAM-only too.** The shell starts the kernel with
  `IDARIA_DB_REQUIRE_SCRAM=1`, and every pool the kernel opens (the graph pool
  from `createNeonPool`, which plugins borrow, and core's migration pool) then
  uses `ScramOnlyClient`
  (`middleware/packages/harness-knowledge-graph-neon/src/scramOnlyClient.ts`),
  the shell's guard as a pg Client class (a desktop test keeps the two copies
  in step). A cleartext or MD5 request, a SASL offer without SCRAM-SHA-256, or
  an AuthenticationOk or ReadyForQuery without a verified exchange fails the
  connection with `IDARIA_SCRAM_REQUIRED` before the password or any query is
  sent, and a failed connection is closed. Without the variable (every server
  deployment) the pools keep pg's own client.
- **The kernel does not outlive its database.** When the embedded Postgres
  exits without being asked to, the supervisor stops the kernel and the web UI
  at once. Nothing restarts the database before the kernel is gone (start and
  restart are refused meanwhile). The app then restarts the stack the ordinary
  way, database first, and the new kernel gets the new server's DSN. A kernel
  that does not exit even after SIGKILL is reported as an error, and the app
  then leaves the restart to the user instead of starting a database within
  that kernel's reach. A boot
  whose database exits under it fails instead of starting or keeping a kernel
  (`desktop/src/supervisor.ts`, `onDatabaseExit`).
- **Residual risk on Windows.** The loopback port is free while the server is
  stopped (between port selection and start, during a single-user repair, and
  after the server exits). Another local user who binds it there fails the boot
  but learns no password and is never taken for the server. A reconnect the
  kernel attempts between the server's exit and its own fails at the SCRAM
  check. What remains is availability: the next start picks another port when
  the stored one is taken.
- **Extensions are created by the shell.** pgvector's control file is not
  `trusted`, so a non-superuser cannot `CREATE EXTENSION vector`. The shell
  creates `vector` and `pg_trgm` as superuser, and the kernel's own
  `CREATE EXTENSION IF NOT EXISTS` then short-circuits before its privilege
  check. An engine without pgvector's files (an unstaged dev tree) is logged
  and tolerated.
- **Ordering that prevents a lockout.** New passwords are written to
  `secrets.enc` and read back before the cluster is created or touched. On a
  cluster from the trust era the superuser password is set first, and only
  then does `pg_hba.conf` require passwords. The kernel password is set last,
  after its database, the extensions and the ownership transfer, so an
  interrupted run leaves a kernel that cannot log in, and the next start
  repeats it.
- **Password changes without a listener.** Whenever the superuser password
  cannot be set over an authenticated connection, the shell sets it in
  PostgreSQL's single-user mode (`postgres --single`) with the server stopped:
  no port is open and no pg_hba.conf is consulted, and the session is the
  bootstrap superuser by definition. That covers the trust-era migration, which
  runs before the updated app ever starts the server, and a cluster that
  refuses the stored password (a lost or regenerated `secrets.enc`, a `pgdata`
  snapshot restored without its secrets copy): stop, single-user
  `ALTER ROLE`, start. Both are logged at warn level. There is no moment in
  which the running server accepts a connection without a password; a lost
  secrets file still does not lock the local database for good.
- **Trust-era ownership.** Everything the old kernel created as superuser is
  moved to `idaria_kernel` one kind at a time (schemas, relations, sequences,
  types, routines; extension members stay), because Postgres refuses
  `REASSIGN OWNED` for the bootstrap superuser
  (`desktop/src/embeddedDbOwnership.ts`).
- **Superuser sessions treat the database as untrusted.** `idaria_kernel` owns
  the `idaria` database, so it can set a per-database `search_path` and create
  objects in schemas it controls (for example a function whose name a shell
  statement would otherwise call unqualified). Every connection the shell opens
  therefore pins `search_path = pg_catalog, pg_temp` as a startup option, which
  outranks any `ALTER DATABASE`/`ALTER ROLE ... SET`, and the ownership
  transfer both schema-qualifies its calls (`pg_catalog.format`) and pins its
  own search_path (`desktop/src/embeddedDbOwnership.ts`). A statement the shell
  runs there as the superuser cannot be redirected onto an object the owner
  planted.
- **Verification fails closed.** Every start ends with a check against the
  running server: a random wrong password must be refused (`28P01`) for both
  roles, and the kernel role must hold none of the privileged attributes and be
  a member of no role — a membership (say in a predefined role such as
  `pg_execute_server_program`) would restore a capability without setting an
  attribute. Otherwise the start fails, the server is stopped and no DSN is
  handed out. The two refused attempts appear in the log as `FATAL`; that is
  the check.
- **Rollback.** A build from before this change connects without a password
  and cannot open a migrated cluster. The pre-update snapshot (§8a), taken
  before the new version first starts, is the way back.
- **The kernel vault's copy of the DSN.** The kernel freezes its first-boot
  `DATABASE_URL` into its vault (`database_url`, §8) only when the database
  plugin is first installed. On an install first set up with this version
  that copy carries the kernel role's password, encrypted with `VAULT_KEY`;
  an upgraded install keeps its older passwordless superuser DSN, which the
  new `pg_hba.conf` refuses. On the desktop the live `DATABASE_URL` wins
  (`IDARIA_EMBEDDED_DB=1`), so neither a stale copy nor one left behind by a
  password repair is ever used.

Tests: `desktop/test/embeddedDbAuth.test.mts` (orderings and fail-closed paths
against a simulated cluster, including that every server start happens on the
shell's rules, that the ownership transfer schema-qualifies its calls and pins
its own search_path, and that a kernel role carrying a role membership is
refused), `desktop/test/embeddedDbIdentity.test.mts` (the superuser login and
its data-directory check come before any kernel password, a server reporting
another data directory or refusing SCRAM stops the start, and the server is
re-confirmed before provisioning and verification),
`desktop/test/scramOnlyConnect.test.mts` (a listener on loopback that asks for
cleartext, MD5, no SCRAM, no authentication at all, reports ready without
any authentication message, or forges the final signature gets no password and
is refused, and the kernel's copy of the guard matches the shell's),
`middleware/test/scramOnlyClient.test.ts` (the same listeners on loopback TCP
against the kernel's pools with the variable set: no password and no query
reach them, a SCRAM server is accepted, and without the variable pg's own
client is in place), `desktop/test/supervisorDatabaseExit.test.mts` (a
database exit stops the kernel before the database starts again, a kernel
that does not exit leaves the restart to the user, a boot whose database exits
fails before it spawns a kernel),
`desktop/test/embeddedDbEndpoint.test.mts` (the private socket directory, its
fallback, the server command line and the `postmaster.pid` check),
`desktop/test/embeddedDb.integration.test.mts` (the real engine:
passwordless and wrong-password clients refused, on macOS and Linux no TCP
listener and an owner-only socket directory, no `COPY ... TO PROGRAM` for the
kernel role, the trust-era migration including ownership, the single-user
repair, and a kernel that redirects the database `search_path` and plants a
shadow function still contained after migration; the desktop-apps workflow runs
it with pgvector staged) and `desktop/test/secrets.test.mts` (persistence and
read-back).

## 9. API-key authentication (`@idaria/api-key-auth`, issues #438 / #439)

API keys are idaria's **second authentication method**, alongside the
human-bound `idaria_session` cookie. A server-to-server caller (the driving
use case is a Laravel/PHP integration) has no human behind it and no cookie
to present; it authenticates with a bearer key instead.

**Where the code lives.** All of it — mint/hash/verify, the key store, the
per-key rate limiter, the usage audit log, and the mountable `requireApiKey`
Express middleware — lives in the workspace package
`middleware/packages/harness-api-key-auth` (`@idaria/api-key-auth`). Issue
#438 shipped these inside the `@idaria/channel-api` plugin; issue #439 moved
them out so the kernel can use them too. The kernel must never import a
channel plugin, and a plugin cannot import kernel source, so a shared package
is the only home that lets both consume the same implementation. **There is
exactly one implementation of the credential** — a second one, however small,
is how a security-critical primitive quietly diverges.

**Mounting it.** Any Express route, kernel or plugin, can apply
`requireApiKey({ apiKeys, rateLimiter, auditLog, scope })`. It attaches an
`ApiKeyPrincipal` to `req.apiKey` and deliberately does **not** populate
`req.session`: a `SessionClaims` value means "a human logged in", and its
`role` is hard-typed `'admin'`, so synthesizing one for a machine would make
every downstream session-reading route silently treat a key as an operator.
A route has to opt in to machine callers by reading `req.apiKey`.

**Scopes (issue #439).** Every key carries a scope set — `<resource>:<action>`
strings, or the global `*`. `requireApiKey` answers `403 forbidden` when the
key lacks the scope the route declares. Matching is exact; there are no
prefix wildcards (`chat:*`), because a prefix matcher invites the "I thought
that didn't cover delete" mistake scopes exist to prevent. A key persisted
before scopes existed has **no** `scopes` field at all and is normalized to
`['chat:write']` — precisely the one capability it had when it was minted.
Defaulting such keys to `*` would also keep them working, and would silently
widen every existing key to whatever scoped surface lands next; that is a
privilege escalation delivered by an upgrade, so it is not what we do.

**Malformed persisted scopes deny, they do not default.** `normalizeScopes`
distinguishes *absent* from *malformed*. Absent (`scopes === undefined`, the
genuine pre-#439 record) → the legacy default above. Present but not an
array, or an array containing anything that is not a valid scope string
(`"memory:read"` stored as a bare string, `["Chat:Write"]` with the wrong
case, `[]`) → the **empty** scope set: the key still authenticates, and every
`hasScope` check on it fails closed, so it is authorized for nothing. This
matters because a malformed field is at least as likely to be a key an
operator deliberately restricted *away* from chat as it is to be corruption,
and falling back to a capability grant in that case hands the key exactly the
access the operator removed. Partially-valid arrays deny too rather than
silently narrowing to the valid subset — a record we cannot read faithfully
is a record we must not guess at. Each such case emits a
`[api-key-auth] malformed persisted scopes` warning so an operator can see
why a key stopped working.

**Session-gate exemption stays narrow.** `POST /api/public/v1/chat` is the
only API-key route exempted from the session middleware
(`middleware/src/auth/publicPaths.ts`). Mounting `requireApiKey` on a new
route requires adding that route to `publicPaths.ts` — add the narrowest
regex that covers the one route, never a prefix that also catches its
siblings. Note that omission from `publicPaths.ts` is *necessary but not
sufficient* for a plugin-contributed router to be authenticated; see the
admin-keys discussion immediately below for why. `POST /api/public/v1/chat`
remains the first and only ingress this app exposes that is **not** cookie-
or provider-JWT-gated.

**Key administration (`/api/public/v1/admin/keys`) — kernel-published
`ctx.operatorAuth`, in addition to the broad `/api` session gate.**
`middleware/src/index.ts` mounts `app.use('/api', requireAuth,
createChatRouter(...))` (the OB-106 hotfix) early in server boot, well
before `pluginRouteRegistry.mountAll(app)` runs later in the same boot
sequence. Express evaluates middleware in mount order for the whole `/api`
prefix regardless of which router ultimately answers a given path, so
`requireAuth` already runs in front of every `/api/*` request — including
plugin-mounted routes — unless that specific path is listed in
`middleware/src/auth/publicPaths.ts`'s exemption list. `/api/public/v1/admin/keys`
was never added to that list (only `.../chat` was, deliberately), so it was
already covered by this session gate, the same mechanism that protects
every other channel's non-exempted routes (see `publicPaths.ts`'s own doc
comment). An earlier revision of this document instead described the admin
routes as reachable by any anonymous caller; that was wrong — it read
`core.registerRouter` (`middleware/src/channels/routeRegistry.ts`, which
does only gate on the channel's active/inactive state) as the sole gate in
front of the router, without accounting for the broad `/api` mount that
Express already applies ahead of it. A minimal reproduction mirroring the
real mount order (real `createRequireAuth` + `publicPaths`, same mount
sequence as `index.ts`) confirms an anonymous request to
`/api/public/v1/admin/keys` gets `401 {code:'auth.missing'}` from that gate
before ever reaching the plugin router.

That coverage is real, but it depends on an *implicit* invariant: the
broad `/api` mount happening to run before this plugin's router is mounted,
and this path happening not to be added to `publicPaths.ts`. Either one is
easy to break by accident in a future refactor — reordering mounts, moving
this plugin behind a different prefix, or a well-meaning future PR adding
`/api/public/v1/admin` to the exemption list by pattern-matching too
broadly against the neighboring `/chat` entry. None of that would raise an
error; the admin surface would just quietly stop being gated. So the fix
below adds an *explicit* check inside the plugin itself, so the guarantee
travels with the router regardless of where or in what order it gets
mounted — and publishes a reusable accessor so future plugins that need an
admin surface don't have to rely on the same mount-order coincidence.

The real fix: `PluginContext` now exposes an optional `ctx.operatorAuth`
(`OperatorAuthAccessor`, `middleware/packages/plugin-api/src/pluginContext.ts`),
published by the kernel (`middleware/src/auth/operatorAuthAccessor.ts`) and
wired into every plugin-context factory
(`middleware/src/platform/pluginContext.ts`, threaded through
`ToolPluginRuntime` and `DefaultChannelRegistry`).
`hasValidSession(cookieHeader)` reuses `evaluateSessionToken` — the EXACT
SAME session-verification logic `requireAuth` runs (same cookie name, same
signing key, same Entra-whitelist rule) — extracted into
`middleware/src/auth/requireAuth.ts` so there is exactly one code path that
decides session validity, never two that can drift apart.
`adminKeysRouter.ts` applies this as router-level middleware ahead of every
route: missing/invalid session → `401` (same `{code, message}` shape as
`requireAuth`); `ctx.operatorAuth` itself unavailable (an older host that
never wired it) → `503`, so the router **fails closed** rather than
silently mounting unauthenticated. See `adminKeysRouter.test.ts`'s
"operator-session auth" and "fails closed" test blocks for the coverage
that was missing before this fix.

**Credential model — per-key service identity.** Each API key *is* its own
identity, not a delegate for a human end-user: `ChannelUserRef{ kind:
'custom', id: 'key:<keyId>' }`. Every action traces to exactly one key;
there is no impersonation trust boundary to design or police, and no
"act on behalf of a user" surface in v1.

**Storage — vault-backed, hash-only-at-rest.** Keys are minted as
`omk_<32 random bytes, base64url>` (`apiKeyToken.ts`). The plaintext is
returned to the operator exactly once, at creation time, and is never
persisted; only its sha256 hex digest is written to this plugin's own
`ctx.secrets` vault namespace (`apiKeyStore.ts`, one vault entry per key —
no DB migration for v1). Hashing is deliberately unsalted: the key itself
is a 256-bit high-entropy random value, not a low-entropy human-chosen
secret, so there is no dictionary/rainbow-table surface for a salt to
defend against — the same reasoning applies to GitHub PATs and Stripe API
keys, which are also hashed unsalted.

**Verification — constant-time.** `verify()` walks every stored,
non-revoked key and compares each one's hash against the presented token's
hash with `crypto.timingSafeEqual`, deliberately without an early return on
the first match, so total work (and the timing signal) never depends on
which key, if any, matched.

**Rate limiting — fixed-window, per key, in-memory and per-process.** Each
key gets its own in-memory fixed-window counter (`rateLimiter.ts`, 60s
window, capacity = `rateLimitPerMinute` set at key-creation time). This
state lives in a single Node process's memory only — it is **not** shared
across multiple replicas/instances of this app, and a restart clears every
counter. If this app is ever run with more than one replica behind a load
balancer, each replica enforces the limit independently, so the effective
ceiling for a key is `rateLimitPerMinute × replica count`, not the
configured value. This is an accepted v1 trade-off, same bar as the
`TokenBucket` in `httpAccessor.ts` elsewhere in this codebase — "good enough
to stop a runaway caller", not a precise distributed quota. A shared/
distributed limiter (e.g. Redis-backed) was explicitly considered and
declined for v1; revisit only if multi-replica deployment of this app
becomes real.

**Revocation.** `POST /api/public/v1/admin/keys/:id/revoke` sets
`revokedAt` on the key's vault record (idempotent — revoking an
already-revoked key is a no-op that returns its unchanged view). `verify()`
skips any record with `revokedAt` set, so a revoked key starts failing
immediately on its very next call — no propagation delay, no cache to
invalidate.

**Lifecycle, scope catalog and admin audit (#1327 / #1328 / #1329).**
Creation requires every scope to be *known* (`isKnownScope`,
`apiKeyScopeCatalog.ts`): a built-in, a registered scope
(`registerApiKeyScope`; no caller yet, and not exposed through `ctx`), or a
well-formed `mcp:write:<tool>` (tool sets are decided later by the key's MCP
binding, so tools are admitted by shape). The read path keeps the shape-only
`normalizeScopes`, so a key minted with a scope whose plugin is later removed
keeps it rather than flipping to deny-all. `expiresAt` (≤ 5 years ahead) makes
`verify()` refuse the key once passed; an unreadable persisted `expiresAt`
hydrates to `0` — expired, fail closed. `isApiKeyActive` (not revoked, not
expired) is the one predicate for "can authenticate", used by `verify()`, the
channel directory and the public-MCP binding lister. `DELETE` removes only a
revoked or expired record, so deletion can never be an un-audited revoke.
`createdBy` and every `admin_audit` row take the actor from the kernel's
session evaluation (`ctx.operatorAuth.sessionPrincipal` /
`recordAdminAction`), never from plugin-supplied data: `actor_id` is the
session's `uid` (`users.id`), `actor_email` its email. `PLUGIN_AUDIT_POLICY` admits an
action only for named plugins and a target shape (`api_key.*` → only
`@idaria/channel-api`, target `api-key:<uuid>`), so no plugin can forge
kernel events such as `user.delete` or another plugin's events. The plugin id
in that decision comes from the kernel: the unscoped accessor refuses every
write, and only the per-plugin wrapper (`scopeOperatorAuthToPlugin`, applied
in `createPluginContext`) can call `recordForPlugin` with its id. That id is
stamped last into `before.plugin` and `after.plugin`, and each payload is
capped at 4 KB. Audit payloads carry id, label,
scopes, rate limit and expiry — never the token or its hash. A failed audit
write is logged, not turned into an error response (the action already
happened). The usage log is readable per key (`GET .../keys/:id/usage`,
operator session required like every route on that router). The public MCP
endpoint writes to it as well (`createPublicMcpUsageLog`), with a writer that
may set only the `usage-audit-log` entry of the key namespace; both writers
share one process-wide queue. Deleting a key drops its `lastUsed` stamp but
keeps its request entries until the cap ages them out — after a leak that
history is evidence.

**Usage audit.** Every call that gets *past key verification* — i.e. every
authenticated call, regardless of what happens next — is recorded as one
entry (`auditLog.ts`) with a status reflecting the real outcome: `ok`,
`rate_limited`, `forbidden` (scope check failed), `invalid_request`, or
`error` (the handler failed). `requireApiKey` records the outcomes it
produces itself; the route handler records its own via
`req.apiKey.audit(...)`, because only the handler knows whether the work
succeeded. Unauthenticated calls (missing/invalid/revoked key) are not
audited here — they never got the caller identity that makes an audit
entry meaningful.

**PII masking.** Chat turns from this ingress go through the exact same
`CoreApi.handleTurnStream` dispatch as every other channel (Teams,
Telegram, idaria UI) — no second, parallel response path — so
privacy-guard's prompt masking and receipt behavior apply identically. That
includes the answer verifier's post-turn model requests: they run under the
turn's own privacy view and are booked on the same receipt (§6e).

**Operator deny-lists and the miss-report queue (#760).** Operators can add
literal terms and vetted regex patterns (`custom_terms` / `custom_patterns`
on the privacy plugin) to the masking layer; operator regexes are vetted at
config time (syntax + escalating pathological probes over letters, digits,
mixed and unicode input) AND bounded at runtime — a pattern that blows its
per-turn budget throws, which the service converts into a BLOCKED turn
(fail-closed; no auto-disable, because skipping the pattern on later turns
would be fail-open for exactly the values it protects). Values a detector
missed have a human path back: `privacy_miss_reports` stores the reported
term **as the reporter typed it** — a deliberate act on an auth-gated
operator surface, disclosed in the intake UI, and exactly what the reviewer
needs to build the deny-list rule.

## 10. Operator surfaces vs. dev endpoints (`/api/dev`, issue #669)

Everything under `/api` is gated by one line in `middleware/src/index.ts`:

```ts
app.use('/api', requireAuth, createChatRouter({ … }));   // OB-106
```

It runs for **every** `/api/*` request, whichever router ultimately answers it.
The only way past it is an entry in `middleware/src/auth/publicPaths.ts`, and
every entry there is a surface that is unauthenticated until its own handler
says otherwise.

`/api/dev/*` used to hold such an entry, added whenever
`DEV_ENDPOINTS_ENABLED=true`. That made a single boolean the difference between
"operator only" and "anyone who knows the path" for:

- `GET /api/dev/graph/*` — raw knowledge-graph browsing (sessions, turns,
  neighbours, memories, plans)
- `/api/dev/memory/*` — the memory-store browser contributed by the memory plugin
- three `POST` routes that **triggered destructive knowledge-graph maintenance
  sweeps** (decay/rotation, GC eviction, access flush)

Confirmed empirically against a deployment under our control: uncredentialed
`GET`s returned `200` with real payloads.

**What holds now:**

1. There is no `/api/dev` entry in `publicPaths`, and `publicPaths()` takes no
   configuration — there is nothing left to flip. Every `/api/dev/*` request
   needs an operator session, exactly like `/api/v1/admin/*`.
2. The **operator** surfaces were never dev scaffolding and no longer live
   behind the flag. They mount unconditionally under the authenticated admin
   prefix (`middleware/src/routes/graphRouterMounts.ts`):

   | Surface | Path | Mounted when |
   |---|---|---|
   | KG lifecycle admin | `/api/v1/admin/kg-lifecycle` | `graphLifecycle@1` is published |
   | KG per-agent priorities | `/api/v1/admin/kg-priorities` | `agentPriorities@1` is published |
   | Plugin domains (read-only) | `/api/admin/domains` | always |

   `DEV_ENDPOINTS_ENABLED` is not an input to `mountKnowledgeGraphAdmin` — its
   deps type has no field to carry it, so the separation is a type, not a
   convention.
3. `DEV_ENDPOINTS_LOOPBACK_ONLY=true` (optional, default off) additionally
   refuses any `/api/dev` request that did not arrive over a loopback socket.
   Under `NODE_ENV=production` (the shipped image) the guard is always on,
   whatever the setting says (#2275, ADR-0260): the dev routes read every
   account's memory, so a copied flag must not reach remote sessions.
   `mountDevLoopbackGuard` mounts it on the `/api/dev` prefix ahead of both the
   graph browser and the session plugin routes (`pluginRouteRegistry.mountAll`,
   and hot-installed ones after it), so it covers the `@idaria/memory` browser
   at `/api/dev/memory` too. Before #1350 it sat on `/api/dev/graph` only, and
   the memory browser answered any address while the boot log said
   "loopback-only". `auth: 'public'`/`'custom'` plugin routes are dispatched
   earlier and are not covered; none lives under `/api/dev`. The guard reads
   `req.socket.remoteAddress`, never `X-Forwarded-For` — wherever
   `TRUSTED_PROXY_ADDRESSES` names a hop (§10o), a guard on `req.ip` would be
   defeated by a header. Leave it off in
   containerised setups, where the Next.js server proxies from a container
   address. The password sign-in limiter (§10m) keys clients on the same rule:
   the socket peer by default, and a forwarded address only from a configured
   number of trusted hops counted from the right or from a header the edge
   sets, never `req.ip`.

**Operating guidance.** `DEV_ENDPOINTS_ENABLED` is dev scaffolding: leave it off
on deployed environments. It is no longer a security boundary on its own — but
it is still extra attack surface, and on any middleware build **older than this
change** it is unsafe on any internet-reachable deployment, with no mitigation
short of turning it off or blocking `/api/dev` upstream.

Tests: `middleware/test/devEndpoints/` (one no-credentials case per route,
including all three destructive `POST`s, plus the negative control that
restores the old allowlist entry and requires the surface to go open again;
#1350 adds non-loopback `403` cases for the graph and the memory browser,
mounted through a real `PluginRouteRegistry`).
`bash middleware/test/devEndpoints/mutation-check.sh` breaks each guard in
source and requires the suite to go red.

---

## 10a. A tenant-scoped check may not authorise a table-wide statement (OM-98, Cato-Audit Runde 5)

The knowledge graph keeps every tenant in the SAME physical tables —
`graph_nodes` and `processes` carry a `tenant_id` **column**, not a schema or a
database per tenant (`middleware/packages/harness-knowledge-graph-neon/src/migrations/0001_graph_init.sql`).
Any `ALTER TABLE … DROP COLUMN` on them is therefore a cross-tenant statement,
whoever triggered it.

The non-destructive vector-column rebuild (the OM-98 "reactivate a provider
stuck behind a width mismatch" path) checked its precondition with
`WHERE tenant_id = $1` and executed without one. A tenant that had never
embedded anything read as *empty*, and that verdict authorised dropping every
other tenant's embeddings. Two properties now hold instead, and both are the
general rule, not a one-off patch:

1. **The precondition is scoped like the statement it guards.** The emptiness
   probe is table-wide, with no `tenant_id` predicate
   (`vectorCorpusEmptiness.ts`, `vectorColumnCatalog.ts::hasAnyVectorTableWide`).
2. **The precondition is re-taken where the statement runs.** It is evaluated
   inside the DDL transaction, after
   `LOCK TABLE … IN SHARE ROW EXCLUSIVE MODE` — the advisory lock the run holds
   does not exclude `embeddingBackfill`, which writes vectors without taking it,
   so a check in its own transaction was a second race rather than a fix for
   the first. A probe that cannot be taken refuses as `emptiness-unknown`,
   which is deliberately NOT `corpus-not-empty`: a lock timeout must not read
   as "your corpus is populated, confirm the discard".

Serialisation follows the same scoping rule. The rebuild holds a **global**
advisory lock (`LOCK_NS_COLUMN_REBUILD`, key `vector-column-migration`) in
addition to the tenant-scoped registry lock, because two tenants holding two
different tenant keys could otherwise rewrite the same physical column at once.
A hand-written migration in the `0005_turn_embeddings_768.sql` style takes
neither lock — run it with the middleware stopped.

Tests: `middleware/test/embeddingColumnMigrationGuard.test.ts` (fake driver:
the scoped and table-wide probes answer differently on purpose, so a regression
changes the verdict rather than staying green) and
`middleware/test/embeddingModelGateMigrationGuards.pg.test.ts` (real Postgres:
an empty tenant beside a populated neighbour, and the global lock).

---

## 10b. Session renewal and its absolute cap (#965)

The admin UI session is a stateless HS512 JWT (`idaria_session`) with a 4h
window. `POST /api/v1/auth/renew` lets an operator extend it explicitly
("I'm still here" on the expiry warning) instead of signing in again. A
renewal chain that never ends would let a stolen cookie live forever, so the
route is built around a few rules.

**Absolute cap from the original sign-in.** Every token carries an
`auth_time` claim: the moment of the real login. Renewal re-signs the same
claims with `auth_time` carried over, so `iat` moves and `auth_time` does
not. The new `exp` is `min(now + 4h, auth_time + cap)`, and once `now` or
the current `exp` reaches `auth_time + cap` the route answers 401
`auth.renew_expired`. The cap is `AUTH_SESSION_MAX_LIFETIME_HOURS` (default
12, zod-bounded to 4..168 at boot; below the 4h login window it would be
meaningless). Tokens minted before #965 have no `auth_time`, and
`verifySession` substitutes `iat`: those tokens came from a real login, so
`iat` is their first-login moment. A legacy token therefore gets the same cap
as a new one, never an unbounded one.

**Renewal requires a currently valid session.** The route sits under the
public `/api/v1/auth/*` prefix (`auth/publicPaths.ts`) because it
authenticates itself: it calls `evaluateSessionToken`, the same single code
path `requireAuth` and `ctx.operatorAuth` use, whitelist gate and
server-side revocation (§10k) included. An expired cookie gets 401
`auth.invalid`, a revoked one 401 `auth.revoked`; either can only be replaced
by a login. A failed revocation lookup answers 503 `auth.unavailable`.

**The principal is re-checked on every renewal, fail closed.**

- The session's provider must still be active in the registry.
- The `users` row (`provider`, `sub`) must exist and be `active`. This covers
  local users and Entra users alike (the OIDC callback upserts Entra rows, and
  admins can disable them).
- That row must still vouch for the session: the same row (`uid`) at the same
  session version (`sv`), §10k. With the guard wired the evaluation above has
  already refused a revoked session; this re-check on the row the step reads
  anyway keeps harnesses without the guard honest.
- OIDC sessions are re-validated at the IdP through
  `OidcProvider.revalidateSession`. For Entra that redeems the refresh token
  kept in the vault (`RefreshStore`), then checks that the new id_token
  carries the same `oid` and email and that the email is still whitelisted. A
  400/401 from the token endpoint (`invalid_grant`, disabled account, revoked
  grant) is a denial: 401 `auth.renew_denied`, and the dead token is
  forgotten. A network error, 5xx or 429 is an outage: 502
  `auth.renew_idp_unavailable`. Both refuse the renewal. We fail closed on an
  outage too, because a sign-in fails during an IdP outage as well, so no
  path gets worse. An OIDC provider that cannot re-validate is refused.

**Every renewal is audited, and the audit comes first.** One
`admin_audit` row per renewal (`auth.session_renew`; `actor.id` is the users
uuid, `before`/`after` carry the old and new `exp` and `auth_time`). The row
is written before the cookie is set. If the write fails, the error reaches
Express as a 500 and no renewed cookie leaves the server.

**Logout ends the session on the server.** The marker is
`users.session_version` (§10k); sign-out, an admin password reset and disabling
the account move it, and deleting the row ends the sessions outright.
`POST /logout` moves the user's version, so every copy of every session of
that user is refused from the next request on, and cannot renew, because
`/renew` runs the same evaluation. It also forgets the user's Entra refresh token, which ends the
IdP side of the renewal chain. Both happen only when the presented cookie is
itself still current: a revoked copy reaching the public `/logout` route gets
its own cookie cleared and changes nothing server-side. When the version cannot
be read or written, `/logout` answers 503 `auth.logout_revocation_failed` and
keeps the cookie instead of reporting a sign-out that did not happen (§10k).

Re-signing carries `sv` and `sid` over together with `auth_time`: a renewed
token belongs to the same sign-in of the same account version, so a later
sign-out or reset ends it like the original. `uid` is the id of the row the
renewal just verified: the same id for a token that names one, and the first
one for a token minted before the claim existed (§10k).

**A renewal extends the cookie, not an open WebSocket.** A channel socket
stays bound to the token that opened it and is closed with 4401 at that
token's `exp` (§10d). The client reconnects with its renewed cookie. Because
renewal never moves the session version, a renewal does not close the sockets
opened before it.

**Residual risks (accepted, documented).**

- Renewal only runs on an explicit click. Activity-based silent renewal is
  deliberately not implemented.

Two earlier residuals are closed by the session version (§10k): a cookie
copied before logout no longer stays valid for the rest of its window or
renews up to the cap, and a copy of an *old* Entra cookie can no longer
redeem the refresh token of the user's *next* sign-in (the refresh token is
still keyed by email, but that old cookie is refused before any IdP call).
Revocation's own residuals are listed in §10k.

Tests: `middleware/test/auth/renewRoute.test.ts` (every refusal path, cap,
legacy `iat` fallback, audit-before-cookie, logout forget, revoked and stale
`sv` refusals), `middleware/test/auth/entraProviderRevalidate.test.ts`
(denial vs. outage classification).

---

## 10c. Credential asks: identity from the session, owner-only approval (#778 S1, D2)

A credential ask asks the owner of a `personal` credential to let someone else
use it, and approving one mints a real credential grant. Until #778 S1 the
mounted `/api/v1/admin/credential-asks` router
(`middleware/src/routes/credentialAsks.ts`) took every identity from the
client: `requesterUserId` and `ownerUserId` on create, `?owner` on `/pending`,
`?requester` on `/mine`, `resolvedBy` on approve/deny. It never compared the
caller with the ask's owner. Any logged-in session could file an ask in
someone else's name, read another user's inbox, and approve an ask it did not
own. The rules below replace that.

1. **The caller comes from `req.session.idaria_user_id`, and only from
   there.** Every handler uses `user:<idaria_user_id>` as the caller. There
   is no `sub`/`email` fallback: `auth/sessionIdentity.ts` documents those
   claims as a different namespace (MCP tokens), and the other owner checks on
   this server (`datasets.ts`, `skillPromotion.ts`) compare against
   `idaria_user_id` too. A session without it, or with a blank one, gets 401
   `auth.required`.
2. **Client-supplied caller identity is rejected, not ignored.**
   `requesterUserId` (create, cancel), `resolvedBy` (approve, deny), `?owner`
   (`/pending`) and `?requester` (`/mine`) answer 400
   `credential_ask.identity_from_session`. A pre-S1 client fails loudly
   instead of quietly acting as a different principal than it meant to.
3. **The owner is derived from the credential.** Both stores address the ask
   to the credential's own `owner`, canonicalised (`resolveAskOwner` in
   `credentials/asks.ts`). An `ownerUserId` in the body is only a cross-check;
   naming anyone else answers 400 `credential_ask.owner_mismatch`. A requester
   can therefore never route an ask, and the right to approve it, to a
   principal of their choosing.
4. **Approve and deny are owner-only, with no break-glass (D2).** An unknown
   ask answers 404; a session that is not `ask.owner` answers 403
   `credential_ask.forbidden`. No operator or admin override exists, by
   maintainer decision. `ask.owner` is fixed when the ask is created
   (migration 0043) and no code path updates it, so reading it before the
   atomic claim cannot race.
5. **Askability is checked under a row lock, in both stores.** An ask must
   target a live `personal` credential owned by a `user`
   (`assertAskableCredential`, shared by the in-memory and Postgres stores so
   the rule cannot drift again; before S1 the Postgres store relied on the
   foreign key alone and accepted `service` and revoked credentials).
   `PostgresCredentialAskStore.createAsk` reads the credential with
   `SELECT kind, owner_kind, owner_ref, revoked_at … FOR SHARE` in the same
   transaction as the `INSERT`, so a revoke cannot slip between the check
   and the insert. A non-uuid credential id is `unknown_credential`, not a
   raw `22P02` 500.
6. **Approve re-checks the credential.** Under the same `FOR SHARE` lock,
   approve re-runs the askability check. When the credential has been revoked
   since the ask was made, the ask is closed as `expired` and no grant is
   minted; the route answers 409 `credential_ask.not_actionable`.
   `revokeCredential` is a single `UPDATE credentials` that never touches
   `credential_asks`, so the two lock orders cannot deadlock.
7. **Role-owned personal credentials are no longer askable.** Approval is
   bound to the session principal, which is always a user. An ask addressed
   to a `role` owner could never be answered by anyone, so creating one is
   refused as `not_askable`.
8. **Revocation follows the same owner rule (#2320).** The admin keychain
   surface (`routes/adminCredentials.ts`, `/api/v1/admin/credentials`) lets
   only the owner of a `personal` credential revoke it or any grant against
   it (403 `credential.forbidden` otherwise, identity from
   `idaria_user_id` exactly as above); a `service` credential has no single
   owner and any operator session may revoke it. The route reads metadata
   only — `getSecretMaterial` is not in its dependency type — and its bodies
   carry neither the secret nor the fingerprint. Each revocation is an admin
   audit row (`credential.revoke`, `credential.grant_revoke`) without secret
   material. ADR-0360 records this rule.

Two consequences follow. A credential-creation surface must store a personal
credential's owner as `user:<idaria_user_id>`, or nobody can ever approve an
ask against it. And the approve-time re-check compares askability, not
ownership: a pending ask created before S1 with a client-forged owner is not
closed by it. No production code path creates credentials today (nothing in
`middleware/src` calls `createCredential`), so such a row can only come from an
out-of-band insert.

Tests: `middleware/test/credentialAskRoutes.test.ts` (live `app.listen(0)`
with a session stub: 401, `identity_from_session`, the non-owner approve/deny
403 with no grant minted, 409 after revocation), `credentialAsks.test.ts`
(in-memory store and the shared helpers) and
`postgresCredentialAskStore.pg.test.ts` (real Postgres: service, revoked and
owner-mismatch refusals, approve after revocation mints no grant).

---

## 10d. WebSocket upgrade authentication (#746 W1-1)

**The canvas socket through the web-ui front (spec 2042).** The web-ui's
pairing descriptor advertises `wss://<front host>/idaria-ui/canvas`, because
the socket authenticates with the session cookie and that cookie belongs to the
host the person signed in on (the front, through `/bot-api/*`). The web-ui
image therefore starts through `web-ui/scripts/runtime/idaria-server.mjs`,
which relays upgrades of exactly that path to `MIDDLEWARE_URL` before Next's
own `upgrade` listener sees them (`canvasWsProxy.mjs`). The relay is
transport only: the middleware's registry below authenticates the upgrade as
it would a direct one. The relay forwards the client's headers, cookies
included, minus hop-by-hop headers; it sets `X-Forwarded-Proto` from
`WEB_UI_PUBLIC_SCHEME` and `X-Forwarded-Host` from the request's own `Host`,
dropping both if the client sent them, like `/bot-api/*`. The path bypasses
Next and its `proxy.ts` login gate on purpose: the gate's job, the session
check, is the registry's. Like the middleware host, neither checks `Origin`;
the SameSite cookie is what keeps a foreign page from opening the socket.
Without a session, an upgrade at the advertised URL is answered with `401` on
both hosts.

`WebSocketRegistry` (`middleware/src/channels/webSocketRegistry.ts`) is the
process's only `upgrade` listener. It routes each upgrade through a
path → route table, and every route authenticates **before** the handshake:
a rejected peer gets a raw status line and a destroyed socket, never a `101`,
so no WebSocket is ever allocated for it. An unregistered path is `404`.

- **Channel routes** (`register`, reached by plugins only through
  `CoreApi.registerWebSocket`) authenticate with `requireAuth`'s own
  `evaluateSessionToken`: same signing key, same Entra-whitelist gate, same
  server-side revocation guard (§10k), same status mapping
  (`auth.not_whitelisted` → 403, a revoked session → 401 plus one log line,
  a failed revocation lookup → 503, anything else → 401). A
  deactivated channel answers `503`, and the active flag is checked again
  after the async cookie verification, so a deactivation during that window
  cannot leak a socket past `deactivateChannel`. The upgrade is not the last
  check: the socket lives no longer than its session (see "Session lifetime
  after the upgrade" below).
- **Kernel routes** (`registerKernel`) bring their own authenticator. They
  are a kernel-only capability and are deliberately not on `CoreApi`, so no
  plugin can opt out of the session cookie. The authenticator's verdict maps
  to `401`/`403`. A throw, a result that is not a result, or a missed
  deadline (`authTimeoutMs`, default 10 s) is an infrastructure failure, not
  a verdict on the credential. It answers `503` and is logged at error level
  with the stack, so a key-store outage cannot read as "credential rejected".
  All of these fail closed.
- **The status line is fixed.** The reason phrase comes from a constant
  table (`middleware/src/channels/webSocketUpgradeAuth.ts`, which also holds
  the deadline and the 503 mapping). An authenticator's `message` only reaches the server log, and there
  it is JSON-quoted, so a CR/LF in it can neither inject a response header
  nor forge a log line.
- **Frame caps are explicit.** Channel routes share `CHANNEL_WS_MAX_PAYLOAD_BYTES`
  (32 MiB, below `ws`'s 100 MiB default). Every kernel route must set its own
  `maxPayload`. Caps are bounded to `2^31 − 1` because `ws` stores
  `maxPayload | 0`, and 2^31 or more would silently mean "unlimited". An
  oversized frame closes that one socket with `1009`. Every accepted socket
  has an `'error'` listener, so a hostile frame cannot raise an uncaught
  exception.

**Session lifetime after the upgrade.** A channel socket stays authorised
exactly as long as the session that opened it.
`middleware/src/channels/channelSessionLifetime.ts` owns every accepted
channel socket:

- **Expiry.** The registry keeps the token and its `exp` for each socket. The
  plugin handler never gets the token: it gets the claims (with `expiresAt`),
  and the session cookie is stripped from `socket.request.headers`. At `exp`
  the socket is closed with **4401** `session expired`. A token without `exp`,
  or one that expired between the upgrade check and the handshake, is closed
  with 4401 before the handler runs. A frame that arrives after `exp`, and a
  frame the handler sends after it (turn output, a notification push), is
  dropped even when the timer runs late: `exp` is wall-clock time, and the
  wall clock decides.
- **Revocation on this replica.** A route that revokes calls
  `SessionRevocation.announce` (§10k). The registry listens and closes that
  user's sockets at once with **4403** `session revoked`.
  `WebSocketRegistry.closeSessions(match)` is the same lever for any other
  kernel path. An announcement that lands while an upgrade is still being
  checked finds no socket yet. The registry notes the revocation count before
  that check, and if this user was revoked in between, `accept` closes the
  socket with 4403 before the handler runs. It keeps the last 256
  announcements for this. When more arrived during one upgrade's check, it
  cannot rule out that this user's was among them. It then closes with
  **1013** `session unverified`, also before the handler runs, and the
  client's reconnect gets a check of its own. The registry never hands such a
  socket over to be checked at its first frame, because a handler's
  connection-time work and its pushes need no frame.
- **Revocation on every replica: the next frame.** The announcement is
  process-local, so the guarantee across replicas (and for a revocation made
  directly in SQL) is a check per inbound frame. A frame reaches the handler
  only on a verdict whose check started at most `WS_SESSION_FRAME_RECHECK_MS`
  (env, default 5 s, 0 = every frame) before the frame arrived. The upgrade's
  own check counts. With an older verdict the frame waits, and so does every
  frame behind it, in order, while `evaluateSessionToken` (the verdict path
  HTTP uses) runs again. The socket stops reading meanwhile, so the wait is
  TCP backpressure, not a growing buffer. A revoked session closes with 4403
  `session revoked`, a de-whitelisted Entra identity with 4403 `session
  forbidden`, a token that no longer verifies with 4401, and the waiting
  frames are dropped. So no frame that arrives more than
  `WS_SESSION_FRAME_RECHECK_MS` after a revocation made elsewhere is
  handled: it waits for a check that sees the revocation, and the socket
  closes. When a check started and when a frame arrived are both read from a
  monotonic clock (`performance.now`), so stepping the wall clock back (NTP,
  a VM resume) cannot stretch a verdict past that bound.
- **Idle sockets.** Every `WS_SESSION_RECHECK_MS` (60 s, the admin UI's
  heartbeat cadence) one sweep runs the same check for every live socket.
  That bounds what a socket that sends nothing still receives, such as
  notification pushes: within 60 s of a revocation on another replica.
- **No verdict, no frame.** A failed account lookup (`auth.unavailable`), a
  check that throws and a check that misses its deadline
  (`WS_SESSION_CHECK_TIMEOUT_MS`, 10 s) are outages, not verdicts. The socket
  stays open, still bounded by its `exp`, and answers pings again as soon as
  the check has given up. The frames that waited on that check never reach
  `onMessage`. They go to the handler's `onRefusedMessage`, the WebSocket
  twin of HTTP's 503: the canvas answers a refused turn with `turn_error`
  `session check unavailable, try again`, honours a refused `turn_abort`
  (stopping needs no authorisation),
  and closes with `1013` instead of acking a refused `handshake_select`, so
  the client reconnects through a fresh upgrade check. An outage also ends
  the grace of the verdict before it, so the next frame checks again. A
  refusal that arrives after the deadline still closes the socket. The sweep
  and the frames share one check per socket, and a check is never started a
  second time while one runs.
- **After the close.** No further frame reaches the handler and its sends are
  dropped, even while the peer is still acknowledging the close. The
  handler's `onClose` fires at once: the canvas channel aborts the turn still
  running for that socket and starts nothing that was queued behind it.

The two close codes follow what the client should do next, not the HTTP
status: an expired session can be replaced by a renewal the client may already
hold (4401, like 401), a revoked one only by a new sign-in (4403, although the
revoked cookie itself gets 401 `auth.revoked` on HTTP). Channel deactivation
still closes with `1001`.

**Re-authentication and reconnect.** A socket is bound to the token that
opened it. `POST /api/v1/auth/renew` extends the cookie, never an open socket,
and renewal never moves the session version, so the re-check keeps finding
the pre-renew token current until its own `exp`. `handshake_ack` carries that
moment as `sessionExpiresAt`. The canvas client warns the user before it
(renewal stays an explicit click, §10b). On 4401 it reconnects with whatever
cookie is current: a renewed cookie opens a new socket with a new expiry, a
401 on that upgrade means signing in again. On 4403 it stops.
`@idaria/canvas-core` 0.2.0 implements this: 4401 reports `unauthenticated`,
4403 reports `forbidden`, and neither enters the backoff loop. Only the host's
next `connect()`, after it renewed or signed in, opens a socket again; a
canvas switch in between only records which canvas that `connect()` resumes,
since a reopen with the ended cookie is refused before the upgrade and looks
like a network drop to the client. A cookie provider (`cookie: () => string`)
supplies the current cookie on every connect. A 1013 is no verdict on the
cookie, so the client simply reconnects in its normal backoff.

Kernel routes get none of this. Their principal is opaque to the registry, so
a kernel route whose credential can expire or be revoked must close its own
sockets. The satellite tunnel's credential (API key plus signed challenge) and
its revocation of live sockets are owned by W1-2.

Tests: `middleware/test/webSocketRegistry.test.ts` (exact statuses, per-route
auth and caps, collisions, deactivation),
`middleware/test/webSocketRegistryHardening.test.ts` (503 on throw, deadline
and junk result, raw status-line bytes, bounds including
`channelSessionRecheckMs`, `channelFrameRecheckMs` and
`channelSessionCheckTimeoutMs`, the deactivate-during-auth race),
`middleware/test/webSocketRegistrySession.test.ts` (expiry close, tokens
without `exp` or expired during the upgrade, claims without the token,
`closeSessions`, announced and swept revocation, whitelist withdrawal, an
outage withholds frames but keeps the socket, no timer or re-check after a
close or a deactivation), `middleware/test/webSocketRegistryFrameGate.test.ts`
(a revocation on another replica stops the next frame and the frames queued
behind its check, a revocation announced during the upgrade closes before the
handler runs, more announcements than are kept close with 1013 before the
handler runs and the reconnect works, a failed or hung lookup withholds frames
while the socket stays open and answers pings, a bound of 0 checks every
frame), `middleware/test/channelSessionTracker.test.ts` (exactly at `exp`, a
late timer for inbound and outbound frames, the setTimeout ceiling, verdict
mapping, one check at a time),
`middleware/test/channelSessionFrameGate.test.ts` (the frame bound and its
default, order, backpressure, outage and deadline, a late refusal, the
upgrade window and its overflow, a wall clock stepped back),
`middleware/test/auth/liveSocketRevocation.test.ts` (through
the real routes: renewal keeps the socket, sign-out and disable close it),
`middleware/test/uiChannelWebSocket.test.ts` (`sessionExpiresAt` in the ack,
abort on close), `middleware/test/uiChannelSessionRefusal.test.ts` (what the
canvas does with a refused frame), `middleware/test/uiChannelSessionGate.test.ts`
(the canvas on a real registry: a turn after a revocation elsewhere never
starts, a turn during an outage gets `turn_error` while the socket stays) and
`middleware/packages/canvas-core/test/canvasSocketSession.test.ts` plus
`canvasSocket.test.ts` (the client's close-code policy, including a canvas
switch after the session ended).

---

## 10e. Post-login return URLs are same-origin paths only

`/login` and `/setup` read a `?return=` value and navigate to it. A visitor
who is already signed in is forwarded at once (`router.replace`). A password
login and the first-admin setup end in `window.location.href = …`. The value
also rides along on the hop from `/login` to `/setup`, and it goes into the
OIDC start link (`/bot-api/v1/auth/login/<id>/start?return=…`). It comes from
the URL, so whoever writes the link chooses it, and the navigation happens
right after the operator typed a password.

**Producers.** The app writes `?return=` in four places, always from the
browser's own location: `web-ui/proxy.ts` (unauthenticated request),
`_lib/api.ts` (a 401 in the browser), `_lib/authRedirect.ts` (a 401 during a
server render) and `SessionWatcher` ("sign in again"). All four send the
current page's path (`pathname`, plus `search` where they have it), never an
absolute URL.

**The rule.** Both pages pass the value through `sanitiseReturnPath`
(`web-ui/app/_lib/returnPath.ts`). Anything that fails becomes `/`.

1. At most 2048 characters, starting with exactly one `/`. `//host` is
   protocol-relative, and the WHATWG parser reads `\` as `/` in http(s)
   URLs, so `/\host` is the same thing.
2. No C0 control character and no DEL. The parser drops TAB, LF and CR
   before it parses, so `/<TAB>/host` becomes `//host`.
3. Parse against a fixed base (`http://idaria.invalid`) and require the
   result to stay on that base's origin. The base is a constant rather than
   `window.location.origin`. After rules 1 and 2 the verdict is the same for
   every http(s) origin, so the server render (no `window`) and the browser
   agree, and the OIDC link hydrates with the href the server sent.
4. Hand out only `pathname + search + hash`, and only if that passes rules 1
   and 2 again. Dot segments collapse: `/..//host` stays on the base origin
   but normalises to the path `//host`, which is protocol-relative once it is
   used as a link.
5. `/login` and `/setup` (also with a query, a fragment or a trailing slash)
   become `/`, so a signed-in visitor cannot be sent back into the login page.

A backslash further into the value stays. In the path the parser turns it
into `/`, and in the query it is a literal character that `location.search`
keeps, so the producers above can forward one.

**Server side.** The middleware checks the value again for the OIDC round
trip (`sanitiseReturnPath` in `middleware/src/routes/auth.ts`). It applies
rules 1 and 2 without the length cap and returns `null` (drop the value)
instead of `/`. It does not normalise, because its own redirects cannot leave
the origin: the OIDC callback redirects to `publicBaseUrl + path`, and the
back-compat `GET /api/v1/auth/login` puts the value into the web UI's
`/login?return=`, where the rules above run. The web UI's proxy sends 401s
straight to `/login`, so that back-compat route only serves old bookmarks and
hand-made links. The password login never sends `return` to the server.

**Desktop shell.** The desktop app loads the web UI from
`http://127.0.0.1:<port>` (`desktop/src/supervisor.ts`) in a window with no
address bar, so a return value that left the origin would replace the app
window itself without showing it. The shell's navigation fence (§10i) is a
second layer, not a replacement: it keeps navigations the web UI starts on
the app's loopback origins and opens other web targets in the system
browser, but it lets server redirects between web URLs through, because the
in-window OIDC sign-in needs them. For the OIDC callback's redirect this
check is the only layer.

**Not covered here.** Absolute redirect targets that the server supplies,
such as the IdP end-session URL behind sign-out (`idpLogout.url` in
`web-ui/app/_components/AuthBadge.tsx`), are a separate trust boundary. They
come from provider configuration, not from the address bar.

Tests: `web-ui/app/_lib/__tests__/returnPath.test.ts` (off-origin forms,
normalisation, the "never resolves off-origin" invariant over several real
origins, the auth-page guard), `returnPath.node.test.ts` (no `window`), the
page tests `web-ui/app/login/__tests__/page.test.tsx` and
`web-ui/app/setup/__tests__/page.test.tsx` (every navigation sink with a
crafted value), and `middleware/test/auth/returnPath.test.ts` (both server
routes and the OIDC callback).

---

## 10f. Self-update control plane: the Engine proxy is host root, reachability is the boundary (#432)

The optional overlay `docker-compose.update.yaml` gives exactly one component
Docker Engine access. An update travels this chain: operator session →
`POST /api/v1/admin/update` (type-to-confirm, release tags only) → middleware →
updater (`http://updater:8090`: shared bearer token, release tags only,
protected services) → `docker-socket-proxy` (on `idaria-control` only) →
`/var/run/docker.sock` (mounted read-only, into the proxy alone).

1. **The proxy is host root to whoever reaches it.**
   `tecnativa/docker-socket-proxy` has no authentication. Its section flags
   match URL prefixes, and `CONTAINERS=1` + `POST=1` admit every method under
   `/containers`. That covers creating a privileged container with host bind
   mounts (root on the host once it starts), reading and writing any
   container's files through `/containers/{id}/archive` (secrets on the
   middleware's data volume included), and creating exec instances (`EXEC=0`
   only blocks `/exec/{id}/start`). `VOLUMES=0` restricts the `/volumes` API,
   not bind mounts. The flags therefore limit what a compromised *updater* can
   do; they cannot make the proxy safe to reach. All 27 flags of the pinned
   image are set explicitly, and only `CONTAINERS`, `IMAGES`, `NETWORKS`,
   `POST` and `PING` are on. `EVENTS` and `VERSION` default to on in the image
   and are off here.
2. **Reachability is the boundary.** The proxy joins one network,
   `idaria-control`, and the updater is the only other member. Three
   properties keep everything on `idaria` (middleware, web-ui, postgres, every
   overlay sidecar) away from it:
   - Docker's embedded DNS answers `docker-socket-proxy` only to containers
     that share a network with it.
   - `internal: true` gives the network no route off the host and no
     published ports.
   - `com.docker.network.bridge.inhibit_ipv4` leaves the bridge without a
     host-side address. The host then has no route into the subnet and cannot
     forward traffic from another network to the proxy. IPv6 is switched off
     on the network explicitly, so a daemon-wide IPv6 default cannot add a
     second path.

   The third property is there because isolation between networks is
   otherwise a firewall feature of the runtime. A stock Linux dockerd
   (verified on 29.8 with iptables) drops that traffic anyway. OrbStack
   (verified on 29.4) forwards it: without `inhibit_ipv4`, a container on
   `idaria` reached the proxy by IP address even though the name did not
   resolve. With it, that path is closed on both runtimes. Every engine tested
   accepts the option (20.10, 24, 27, 29).
3. **Control-plane services live on internal networks, never on `idaria`.**
   The updater is the only service on both networks, because the middleware
   calls it (`IDARIA_UPDATER_URL`) and its health gate calls the middleware
   (`UPDATER_HEALTH_URL`). Never attach an application service to
   `idaria-control`: whatever joins it can drive the Engine. The same rule
   applies to any later overlay with Engine access; the planned dev-runner
   daemon (`docs/dev-platform/w1-manifest.json`) stays off `idaria` the same
   way.

**Why the network and not only the token.** The updater's guards (bearer
token, release-tag check, protected services) live in the updater's own HTTP
handler, and a direct call to the proxy never passes through them. Plugins run
in the middleware process, and a plugin's egress allow-list is no boundary for
internal hostnames. `permissions.network.outbound` accepts any host string
(`$config.*` entries resolve to whatever the operator entered), and the
static allow-list modes of `ctx.http` trust named hosts without the SSRF guard
(`platform/httpAccessor.ts`). While the proxy sat on `idaria`, a manifest that
named `docker-socket-proxy` got an HTTP client that could drive the Engine, no
code-execution bug needed. Now the name does not resolve from the middleware,
and the address does not route.

**Residual risk, by design.**

- A compromised updater is host root. It holds the only route to the proxy,
  and the flags only trim what it can send.
- The middleware holds the updater token (`IDARIA_UPDATER_TOKEN`), and so does
  all code running in the middleware process, in-process plugins included.
  With it they can read `/status` and start an update to any release tag,
  including an older release. `routes/adminUpdate.ts` only refuses the release
  that is already running, and the sidecar's `TAG_RE` checks the tag's shape;
  neither compares the target with the running version. They cannot pick an
  image repository, touch `postgres`, the updater or the proxy, or send any
  other Engine call. A not-older-than-running gate is on the roadmap
  (`docs/middleware-agent-handoff.md` §13).
- Nor can they relay a request through the updater. Apart from the release
  tag, the only middleware-written input the updater acts on is the `/health`
  answer during the gate, and the health probe never follows a redirect
  (`sidecars/updater/src/health.mjs`). A 3xx counts as not healthy and is
  noted once in the step trail; its `Location`, for example
  `http://docker-socket-proxy:2375/…`, is never requested. Before this, the
  probe used fetch's default `redirect: 'follow'`, and a middleware answering
  with such a redirect made the updater send GET requests onto
  `idaria-control`.
- `NETWORKS=1` stays on. `recreate.mjs` attaches a container's second and
  later networks only after stop + remove, so turning it off would strand a
  half-recreated middleware, and its rollback, on any stack that puts the
  middleware on more than one network.

**Assumptions.** The Docker daemon enforces all of the above. It was verified
on stock dockerd and on OrbStack, not on rootless Docker, Podman or Docker
Desktop, and a host firewall that rewrites Docker's chains can change it.
Operators check their own host with the check in `docs/upgrading.md`. It
first proves that the updater reaches the proxy by name and by address, then
probes the same name and address from the middleware and the web-ui. It counts
only a failed lookup (`ENOTFOUND`) or a refused, unroutable or timed-out
connection as blocked, and reports any other error as `INCONCLUSIVE` with a
non-zero exit, never as a pass. The Fly.io engine has no proxy and no socket;
it calls the Machines API with app-scoped deploy tokens, so this section does
not apply there.

Tests: `middleware/test/composeUpdateOverlay.test.ts` reads every
`docker-compose*.yaml` at the repo root. It asserts the network membership (as
the union compose builds when it merges files), the control network's
`internal`, `inhibit_ipv4` and IPv6 settings, the socket mount, the absence of
ports and `network_mode` on the proxy, and the full flag list of the pinned
image. CI also renders the merged overlay with
`docker compose -f docker-compose.yaml -f docker-compose.update.yaml config --quiet`,
which catches merge errors that a per-file parse cannot see.
`middleware/sidecars/updater/test/health.test.mjs` answers the health probe
with 301, 302, 303, 307 and 308 redirects to a stand-in Engine endpoint and
asserts that the gate stays closed and the stand-in receives no request.

---

## 10g. The operator front's login gate (`web-ui/proxy.ts`) and its public allowlist

> **Where this code lives now (ADR 0364, 2026-11-30).** The operator front
> moved to `byte5ai/idaria-admin`; this repository ships the commit pinned in
> `admin-ui.json` as the `idaria-web-ui` image. The `web-ui/…` paths below name
> the files as they were in this repository; the contract is unchanged and the
> code and its tests are kept in the admin repository (under its own `src/`
> layout). A change to this contract lands there and reaches users through a
> pin bump here.

The Next.js operator front (`web-ui/`) puts a login gate in front of every
page and every `/bot-api/*` call: `web-ui/proxy.ts`, Next 16's `proxy.ts`
convention. A request passes only with an `idaria_session` cookie whose JWT
has not expired. Anything else gets `302 /login?return=<path>`, and a stale
cookie is deleted on the way. The gate decodes the token and never verifies
its signature. It spares the operator a page that 401s on every call, but it
is not the authorization boundary: the middleware's `requireAuth` (§10)
verifies every `/api/*` call itself, including the ones proxied through
`/bot-api/*`.

`isPublicPath` is the only way past the gate without a session. Each entry
has its own reason:

| Path | Why it needs no session |
|---|---|
| `/login`, `/setup` | The sign-in page and the first-user wizard. |
| `/bot-api/v1/auth/*` | Sign-in, sign-out, OIDC callback, provider list. The middleware lists `/api/v1/auth` as public too (`auth/publicPaths.ts`). |
| `/_next/*` | Framework assets and dev tooling. |
| `/health`, `/favicon.ico` | Fly and Compose health checks must answer before anyone has signed in. Since #1382 `/health` also returns the build `version` (`IDARIA_VERSION`), as the middleware's `/health` already did. That exposes the running release to unauthenticated callers. We accept it: the release tags are public, the version is what an operator's script or the updater needs to tell which image serves, and hiding it would not hide a vulnerable build from anyone probing behaviour. |
| `/p/*` | Plugin UI iframed by Teams Tabs, where only a Teams SSO token exists. The web-ui only skips its login redirect here; the middleware enforces the session on every `auth: 'session'` plugin route (#1596, §5b), and only the static `/p/<id>/ui/` bundle and operator-granted `auth: 'public'`/`'custom'`/`'teams-sso'` routes answer without one (`'teams-sso'` only to a verified Teams SSO token, §5b-1). |
| `/.well-known/idaria-ui`, `/pairing-discovery` | The pairing descriptor (#293), see below. |
| `/icon.svg` (exact), `/fonts/*` | Added by the operator UI in `byte5ai/idaria-admin` (ADR-0364): the app icon and the webfont that `/login` and `/setup` render before a session exists. Static files from the UI's own `public/`; they carry no instance data. `/fonts/../…` and encoded variants normalise to a gated path or 404 (pinned in that repository's `src/proxy.test.ts`). A development build additionally opens `/design-kit/*`; a production build does not contain that route. |

**Pairing discovery.** A desktop client that knows only the operator URL
fetches `/.well-known/idaria-ui` before it has signed in. The descriptor is
what tells it where to sign in (`auth.loginStartUrl`) and where to connect
(`wsUrl`). Next runs the proxy before the `next.config.ts` rewrite to the
`/pairing-discovery` handler, so the gate sees the canonical path; the
handler path is reachable directly as well. Both are exempt by exact match,
defined once in `web-ui/app/_lib/pairingDiscoveryPaths.ts`, which the
rewrite imports too. The exemption is safe because the descriptor is
non-confidential by construction:

- the middleware serves a descriptor of the same shape without
  authentication, at the same path, mounted outside the `/api` requireAuth
  line (`buildPairingDescriptor` in `middleware/src/pairing/discovery.ts`);
- its provider list (id, display name, kind) is already public through
  `/bot-api/v1/auth/providers`;
- the `wsUrl` it hands out leads to the canvas WebSocket, which
  authenticates every upgrade before the `101` (§10d). Knowing the URL
  grants nothing.

The descriptor must therefore never carry a secret or session material: no
token, no key, no per-user data. On split deployments the middleware is not
publicly reachable, so this route is where `IDARIA_UI_INSTANCE_NAME` and
`IDARIA_UI_PUBLIC_WS_URL` become visible from the internet. Both are
non-secret by design, since a client needs them to connect. The handler
echoes the caller's `x-forwarded-host`/`host` into `wsUrl` and
`loginStartUrl`. Every answer carries `Cache-Control: no-store`, so a shared
cache in front of the web-ui may not keep one caller's reflected host and
hand it to the next; `force-dynamic` only turns off Next's own caching. Each
cookie-less request costs one server-side read of the provider list, the
same read `/bot-api/v1/auth/providers` already allows without a session.
That read has a 5-second deadline, so a middleware that accepts the
connection and never replies cannot hold discovery requests open.

**An unread provider list is an error, not `none`.** The pairing protocol
defines `auth.mode: 'none'` as "this host accepts unauthenticated connects"
(`PairingAuth` in `middleware/src/pairing/discovery.ts`). When the handler
cannot determine the providers (the middleware is unreachable, misses the
deadline, answers with an error status, or sends no provider list), it
answers `503` with `Retry-After` and `{ code: 'pairing.auth_unavailable' }`
instead of a descriptor. Reporting `none` there would tell a client during
an outage that no sign-in is needed. Nothing would be bypassed, since
`requireAuth` and the canvas upgrade (§10d) check the session themselves,
but the client would be sent down the wrong path. `none` remains the answer
only for a provider list the middleware returned empty, which is how the
middleware's own `buildPairingDescriptor` reads that state.

**Rules for the allowlist.**

1. Exact match. A prefix only where every path under it is public by
   design or authenticates itself (`/_next/`, `/p/`, `/bot-api/v1/auth/`).
   `/pairing-discovery/x` and `/.well-known/idaria-uix` stay gated.
2. A new exemption needs a case in `web-ui/app/__tests__/proxy.test.ts` and
   a row in the table above.
3. An exemption lifts only this gate. A path proxied to the middleware under
   `/api` still needs its own entry in `middleware/src/auth/publicPaths.ts`
   (§10).

Tests: `web-ui/app/__tests__/proxy.test.ts` (both discovery paths pass
without a cookie and leave an expired one alone; operator routes and
near-miss paths redirect; the older exemptions and a fresh session pass) and
`web-ui/app/pairing-discovery/__tests__/route.test.ts` (the handler answers
JSON without a cookie and sends none upstream; an unreachable, stalled,
failing or malformed upstream yields `503`, never `auth.mode: 'none'`; every
answer is `no-store`).

---

## 10h. Operator UI response headers and image user (web-ui)

> **Where this code lives now (ADR 0364, 2026-11-30).** The operator front
> moved to `byte5ai/idaria-admin`; this repository ships the commit pinned in
> `admin-ui.json` as the `idaria-web-ui` image. The `web-ui/…` paths below name
> the files as they were in this repository; the contract is unchanged and the
> code and its tests are kept in the admin repository (under its own `src/`
> layout). A change to this contract lands there and reaches users through a
> pin bump here.

Every operator page of the web-ui answers with:

| Header | Value |
|---|---|
| `Content-Security-Policy` | `frame-ancestors 'none'; object-src 'none'; base-uri 'none'` |
| `X-Frame-Options` | `DENY` |
| `X-Content-Type-Options` | `nosniff` |
| `Referrer-Policy` | `strict-origin-when-cross-origin` |

- **Set at request time.** `web-ui/proxy.ts` applies them from
  `web-ui/app/_lib/securityHeaders.ts` on every response it returns. They are
  deliberately not in `next.config.ts` `headers()`: Next freezes that into the
  build, the same trap that once baked the compose hostname into `rewrites()`,
  so an override set on a published image would do nothing.
- **`UI_FRAME_ANCESTORS`** (env of the web-ui process) is for deployments that
  embed operator pages, e.g.
  `'self' https://teams.microsoft.com https://*.teams.microsoft.com`. It
  replaces `'none'` in `frame-ancestors`, and `X-Frame-Options` is then left
  out because it cannot express an allowlist. Only CSP source expressions are
  accepted. A value containing `;`, `,`, a quoted keyword other than `'self'`
  or `'none'`, or a control character is ignored with a warning in the web-ui
  log, and the default stays in force. An explicit `'none'` equals the
  default.
- **`/p`, `/p/*`, `/bot-api` and `/bot-api/*` are left untouched**
  (segment-exact, so `/bot-apix` is an operator route). These route handlers
  stream middleware responses, and several of those are documents that are
  framed: plugin UIs (`PluginUiFrame`, and Teams tabs load `/p/*`
  cross-origin), the store's admin panel (`/bot-api<admin_ui_path>`) and the
  builder preview (`/bot-api/v1/builder/.../preview/ui-route/...`). The
  middleware sets their CSP, nosniff and Referrer-Policy itself
  (`pluginUiStatic.ts`, `withIframeSafeHeaders` in `harness-ui-helpers`,
  `builderPreview.ts`). Next copies proxy response headers onto the outgoing
  response before the route handler runs, and its `send-response` does not
  replace a header that is already there, so a header set by the proxy would
  override the middleware's `frame-ancestors` and break those iframes.
  Response headers on `/bot-api/*` stay the middleware's responsibility.
- **Why `'none'` breaks nothing shipped.** No operator page is framed by
  another operator page; the three iframe hosts in the web-ui load `/p/*` or
  `/bot-api/*`. The Teams channel plugin's tabs (`hub`, `tab-config` and the
  configured `contentUrl`s) all resolve under `/p/*`, and the desktop shell
  loads the UI as a top-level page (`loadURL`). Checked against a prebuilt
  image: `/login` is refused inside a cross-origin frame by default and shown
  with a matching `UI_FRAME_ANCESTORS`, and a plugin iframe inside
  `/plugin-ui/<id>` still renders.
- **No script or style policy yet.** The App Router emits inline flight and
  hydration scripts and components carry inline `style` attributes, so a
  `script-src` needs `'unsafe-inline'` or a per-request nonce, which forces
  every page into dynamic rendering. `object-src` and `base-uri` are locked
  down because the operator UI renders no `<object>`, `<embed>` or `<base>`.
- **The image runs unprivileged.** The web-ui image's runtime stage ends in
  `USER node` (uid 1000) and copies the build with `--chown=node:node`, so
  `.next/` stays writable. The middleware image drops root in its entrypoint
  via gosu because it has to chown a mounted volume first; the web-ui mounts
  none, so a plain `USER` is enough. If a volume is ever mounted into it,
  handle its ownership the way the middleware image does.

Tests: `web-ui/app/_lib/__tests__/securityHeaders.test.ts` (header table,
exemption, override parsing), `web-ui/app/_lib/__tests__/proxySecurityHeaders.test.ts`
(the headers on what `proxy()` returns, and the override read per request) and
`web-ui/scripts/__tests__/runtimeImageUser.test.ts` (runtime stage `USER`).

## 10i. Desktop shell: the renderer bridge is origin- and phase-gated

The desktop app (`desktop/`) shows everything in one `BrowserWindow` with one
preload: the bundled first-run wizard and loading screen (`file:`), the
loopback web UI after boot, and whatever a server redirect lands the window on
(an IdP page during an in-window OIDC/Entra sign-in).
`webPreferences.preload` is fixed per webContents, so a preload per phase
would need a second window. Three layers keep the setup channels with the
wizard, above all the recovery-key export, which returns the vault master key
(`VAULT_KEY`):

- **Main decides every call from the sender frame** (`desktop/src/ipcSender.ts`,
  wired in `ipc.ts`). Each channel is registered through `guardedHandle` /
  `guardedOn` with exactly one surface. `event.senderFrame` is read
  synchronously on entry, because Electron answers null for it once the frame
  has navigated. A frame that is null, destroyed, detached or unreadable is
  refused, and so is any subframe.
  - Setup channels (`testLlmKey`, `chooseDataDir`, `exportRecoveryKey`,
    `complete`) answer only when two things hold. The frame URL must be the
    bundled `dist/renderer/wizard.html`, compared as a file path against the
    install (`fileURLToPath`, dot segments resolved, case-insensitive on
    Windows). And the window navigator must show the `wizard` view, so the key
    is out of reach once setup is over. The path rule matters on its own: the
    navigator claims a view before its page has loaded, so the previous
    document can still be on screen while `view === 'wizard'`.
    `exportRecoveryKey` also names the folder setup will complete with and
    answers only for the current data folder or the folder the picker returned
    last, so it reads no other folder's secrets (§8a).
  - UI pings (`uiReady`, `uiLocale`) answer only the main frame at the running
    web UI's exact origin, and nothing while no web UI serves.
  - A refused invoke rejects with a fixed message; a refused event is dropped.
    Both are logged without the URL's query or hash. Setup refusals log at warn
    with the expected and the actual page, so a path mismatch in a packaged
    build is diagnosable. UI refusals (routine after a stop or restart) log at
    info.
- **The preload exposes only the loaded document's surface**
  (`desktop/src/bridgeSurface.ts`, `preload.ts`). The wizard gets the setup
  methods and the boot stream, the loading screen the boot stream, the web UI
  only `uiReady` and `setUiLocale`, and any other document no `window.idaria`
  at all. This layer carries weight of its own: third-party plugin UIs run in
  same-origin iframes of the web UI and can reach the bridge through
  `window.parent.idaria`. Such a call leaves through the parent's bridge, so
  Electron reports the MAIN frame with the web UI's origin, and no frame check
  can tell it apart from the web UI. **The `app` surface must never carry a
  method that returns or writes a secret.** The unused `getState` channel is
  gone. `bridgeSurface.ts` is inlined into the sandboxed preload and stays
  import-free; a test asserts the bundle requires nothing but `electron`.
- **Navigation is fenced** (`navigationPolicy.ts`, `navigationGuards.ts`,
  installed for every webContents and its session from
  `app.on('web-contents-created')` before the window exists). Each way a
  page can reach a new document has its own rule:
  - `will-navigate` (main frame: links, `window.location`, form posts): the
    current document decides. From the web UI, the kernel or a bundled page,
    the window stays on the app's own loopback origins (web UI and kernel).
    Any other `http(s)` target is prevented and handed to the system browser.
    Every other scheme is refused, `file:` included. From a foreign page (an
    IdP reached by a redirect), `http(s)` targets stay in the window so the
    IdP's own form posts and hops work; script, data and file targets are
    still refused.
  - `will-frame-navigate` (subframes: plugin UIs, the builder preview,
    anything a page embeds): any web page may load, as in a browser, and so
    may what the browser renders in the page itself (`about:`, `data:`,
    `blob:`). A custom scheme or `file:` is refused. Subframes never get the
    bridge; the preload runs in main frames only.
  - `will-redirect` (server redirects, any frame): web targets pass, so the
    in-window sign-in keeps working. A redirect to any other scheme cancels
    the navigation.
  - `setWindowOpenHandler` decides by target. A same-app popup (attachment,
    preview, download) opens as a sandboxed, context-isolated child without a
    preload. Electron merges only security-related webPreferences from the
    parent into such a child, never the preload, so the explicit flags are
    belt and braces. `about:blank` and an empty `window.open()` are refused,
    because Electron gives such a child the parent's webPreferences, preload
    included. Any other web target is refused in the app and opened in the
    system browser; any other scheme is just refused.
    Chromium's implicit `noopener` already applies to `target="_blank"`, so a
    missing `rel` attribute on such a link adds nothing here.
  - The session never grants Electron's `openExternal` permission. Electron
    asks for it before it hands a non-web URL to the OS protocol handler,
    from any frame and after any redirect, and without a handler it grants
    every request. Any frame could otherwise launch an installed app's
    scheme (`ms-settings:`, `search-ms:`, …) without a prompt. This is the
    backstop behind the event rules above.
  - Every other permission is deny by default too. The request and check
    handlers share one rule (`canGrantPermission`): a permission is granted
    only if it is on `GRANTABLE_PERMISSIONS` and the main frame of one of the
    app's own documents asks, a page on the kernel or web UI origin or the
    bundled wizard (compared by file path). The list holds
    `clipboard-sanitized-write` for the copy buttons. Subframes never get a
    permission, not even on the web UI's origin, where plugin UIs and the
    builder preview run. A same-app popup gets only what the list allows, and
    a foreign page reached by a redirect gets nothing.
  - So only vetted `http:`/`https:` URLs reach the OS. The shell passes
    nothing else to `shell.openExternal`, and no page can make Electron hand
    over anything else. The logs carry the target's origin or scheme, never
    the query (OAuth codes, `id_token_hint`).

Accepted residual: server redirects between web URLs are deliberately not
guarded, so the in-window OIDC/Entra sign-in keeps working (kernel 302 to the
IdP, the IdP's own steps, the callback on the kernel origin). A foreign
document reached that way, or by a navigation from such a document, can be
shown in the window. It gets no bridge, every handler refuses it, and the
rules above still keep it from reaching the OS. The IdP end-session hop after
a sign-out starts from the web UI, so it now opens in the system browser,
which has its own cookie store.

Main → renderer pushes (`bootProgress`, `bootLog`) are not sender-checked:
every boot path loads a bundled page first and streams only while it is up,
and the navigation fence keeps foreign documents off screen meanwhile.

Tests: `desktop/test/ipcSender.test.mts` (the rules, synthetic frames),
`ipcRegistration.test.mts` (every channel driven through the real
`registerIpc`, nothing written on a refusal), `bridgeSurface.test.mts`
(surfaces, what the preload really exposes, the sandbox-safe bundle),
`navigationPolicy.test.mts` (including: every URL the kernel sends the window
back to is trusted) and `navigationGuards.test.mts` (every path: main frame,
subframes, redirects, popups, and the session's `openExternal` refusal).

---

## 10j. Desktop shell: a wizard switch changes the kernel or does not exist

The first-run wizard is where a desktop user decides what the local install
does with their data, so a switch there has to be enforced, not just recorded.
Until 2026-09-30 it offered three (attachments on the local disk, semantic
memory, diagrams through a hosted service); `setup.json` stored them and
`Supervisor.kernelEnv()` never read them, so every choice booted the same
stack. The rule now:

- **Every switch maps to kernel env the supervisor sets on each boot**
  (`desktop/src/capabilities.ts` → `capabilityKernelEnv`, spread last in
  `kernelEnv()`). The switch owns its keys: `withoutCapabilityEnv` drops an
  inherited value first, so a switched-off capability cannot come back through
  the launch environment.
- **The kernel reports whether it took, and the supervisor checks.** After the
  kernel answers `/health`, `confirmCapabilities` judges the reported state
  against the switch (`attachmentReadiness`) and logs a warning on a mismatch.
  The report carries the backend only, never a path or a bucket, because
  `/health` is unauthenticated.
- **main persists only parsed switches.** `complete` refuses a selection whose
  shape it does not know (`Invalid capability selection.`) and writes the
  parsed fields, never the renderer's object; `readSetup()` rebuilds the
  selection from the file and drops keys older builds wrote.
- **A capability nothing can switch on is not offered.** Semantic memory needs
  its model fetched from the admin UI (an operator session the shell does not
  have), and diagrams need a Kroki server and S3 storage a desktop install does
  not ship. The wizard names where each is set up instead.

**Attachments** is the one switch today. On, it sets `ATTACHMENT_STORE_DIR` to
`<data folder>/attachments`, and the kernel publishes a filesystem store as its
`tigrisStore` service when no S3 bucket is configured
(`middleware/src/platform/attachmentStore.ts`; S3 keeps precedence).
`/health` reports `attachments.store` as `s3`, `filesystem` or `none`. The
store (`filesystemObjectStore.ts`) keeps keys out of paths entirely. A storage
key is caller data (`read_attachment` takes one from the model), and an S3
bucket answers a hostile key with a harmless 404, whereas a directory joined
with it would read or overwrite anything the process can reach. So each object
lives under the SHA-256 of its key, which confines every key to the directory
by construction. The directory is created 0700 and objects are written 0600
via temp file and rename. An unusable directory degrades to no store, with the
reason in the boot log, instead of failing the boot. Accepted limits: nothing
expires objects (S3 buckets get a 90-day lifecycle rule), and one directory
serves one instance.

Tests: `desktop/test/supervisorKernelEnv.test.mts` (the switch decides the env,
inherited values included; the readiness check runs after the kernel is
healthy and before the web UI), `capabilities.test.mts`,
`wizardConfig.test.mts` (every offered checkbox reaches the payload),
`setupState.test.mts`, `ipcRegistration.test.mts`, and
`middleware/test/filesystemObjectStore.test.ts` (traversal keys stay inside the
store), `attachmentStore.test.ts` (selection, the `/health` projection, the
composition-root wiring).

---

## 10k. Server-side session revocation

The admin session is a stateless JWT (§10b), so on its own the server cannot
end one early. A per-user marker in the `users` table does:
`users.session_version` (auth migration `0003_users_session_version.sql`,
`INTEGER NOT NULL DEFAULT 0`). An integer on purpose, not a "revoked before"
timestamp: `iat` has second granularity, so a timestamp marker either refuses
a sign-in made in the same second as the sign-out or accepts a token minted
just before it.

**What a token carries.** Every sign-in mints `sv` (the row's
`session_version` at that moment), `uid` (the row's id) and `sid` (a random id
for this sign-in). Renewal carries `sv` and `sid` over, like `auth_time`, and
sets `uid` to the row it verified. The
password path takes `sv` and `uid` from the same read that checked the
password (`PasswordAuthSuccess.account`), so a reset that lands after that
check still ends the new session; the OIDC callback takes them from the row it
upserts (and refuses to mint for a disabled row), `/setup` from the row it
creates. Tokens minted before these claims existed carry none of them: they
read as version 0, which is where every existing row starts, so the upgrade
signs nobody out, and they age out at the absolute cap (§10b). Without `uid`
such a token is tied to its row by its sign-in time (`auth_time`) instead. The
row it was minted for existed at that moment, so a row created in a later
second is a re-creation and does not vouch for it. Its first renewal stamps
the id of the row that renewal verified, and from then on the id decides.

**Where it is checked.** `evaluateSessionToken` (`auth/requireAuth.ts`), after
the signature and the whitelist gate, asks `SessionRevocationGuard.check`
(`auth/sessionRevocation.ts`): one point read of `(provider, sub)` on the
`users_provider_user_unique` index. The session stands only while the row
exists, is `active`, is the row the token was minted for (`uid`, or for a
token without one, a row created no later than its sign-in second) and still
has the token's `sv`. Every consumer inherits the check through that
one function: `requireAuth` (all of `/api`, including plugin routes with
`auth: 'session'`), `ctx.operatorAuth.hasValidSession`, the channel WebSocket
upgrade, the frame and idle-socket re-checks of open channel sockets (§10d)
and `POST /renew`, and so do the checks an open builder event stream runs
with every heartbeat (below). `GET /me` runs the same check, so the UI's
60 s heartbeat notices a revocation within a minute. There is no cache, so a
revocation holds from the next request on, on every replica. An open channel
WebSocket honours it from its next frame once its last check is
`WS_SESSION_FRAME_RECHECK_MS` (5 s) old, and within 60 s while it is idle.
An open builder event stream honours it at its next heartbeat (25 s).

**What ends sessions.**

| Event | Mechanism | Scope |
|---|---|---|
| `POST /api/v1/auth/logout` | `session_version + 1` | every session of that user, every device |
| Admin password reset | `session_version + 1` in the same UPDATE as the new hash | every session of that user |
| Admin disables the user | `session_version + 1` in the same UPDATE as the status; a later re-enable does not revive old cookies | every session of that user |
| Admin deletes the user | the row is gone; a re-created row has a new id, so `uid` keeps old cookies dead even though it starts at version 0 again (a token without `uid`: the re-created row is younger than its sign-in) | every session of that user |
| Signing-key rotation (`sessionSigningKey.ts`) | every signature fails | every session of every user |

The bump is `UserStore.update(id, { revokeSessions: true })`, always relative
to the stored value, and always in the same statement as the change that
causes it, so a password or status change and its revocation never land
apart. Routes that revoke also call `SessionRevocation.announce`, which closes
that user's open channel WebSockets (§10d) and builder event streams on this
replica at once.

**Open builder event streams.** `GET /api/v1/builder/drafts/:id/events`
(`routes/builderEvents.ts`, `routes/builderEventsSession.ts`) is a
server-sent-events stream that stays open while a draft is on screen.
`requireAuth` checks the session once, when the request arrives. From then on
the stream is bound to that session the way a channel socket is. It ends at
the token's `exp`, and an event due after `exp` is dropped even if the expiry
timer runs late. It ends at once when `announce` reports a revocation of its
owner on this replica. It also ends when `evaluateSessionToken` refuses the
token on a later check (revoked, de-whitelisted, no longer verifying). That
check runs right after the stream opens, which covers a revocation that
landed before the listener existed, and with every 25 s heartbeat, which
covers a revocation made on another replica. After the end the route writes
nothing more, and the bus subscription, the heartbeat, the expiry timer and
the revocation listener are gone. A request without the session cookie or an
`exp` gets a 401 and no stream. A check that fails or misses its 10 s deadline
is an outage, not a verdict: the stream stays open, still bounded by its
`exp`, and the next heartbeat checks again. The browser's `EventSource`
reconnects through `requireAuth` 3 s after a stream ends, so a revoked or
expired session gets its 401 there, and a renewed cookie opens a fresh stream
bound to its own `exp`.

**Status mapping.** Revoked → 401 `auth.revoked` (a raw 401 on a WebSocket
upgrade, logged once, because that cookie outlived a sign-out or a reset). A
failed lookup is an outage, not a verdict on the credential: 503
`auth.unavailable`, a raw 503 on a WebSocket upgrade, a refused frame on an
open channel WebSocket that stays open (§10d), and `false` from
`hasValidSession`, which never throws. The web UI bounces to /login only on a
401 and the SessionWatcher keeps its state on a 503, so a database blip does
not sign operators out.

**A sign-out is confirmed only once the version moved.** If `POST /logout`
cannot read or write the user's row, the version stays where it was and every
copy of the session keeps working. The route then answers 503
`auth.logout_revocation_failed` and leaves the cookie in place, so the user
knows they are still signed in and can send the same request again. A retry
that reaches a working store moves the version on like any other sign-out. The
web UI's sign-out menu shows the failure with help copy and a retry button
instead of landing on /login. There is no "this device only" option: clearing
one browser's cookie would leave every copy valid until it expires.

**A stale cookie cannot sign anyone out.** `/api/v1/auth/*` is public, so a
revoked copy of a cookie can still reach `/logout`. It gets its own cookie
cleared and nothing else: the bump and the Entra refresh-token forget only
happen when the presented cookie still passes the check. Otherwise a copied
cookie could sign its owner out of every fresh session, again and again, until
its own `exp`.

**No Postgres, no check.** Without `graphPool` there is no `users` table and no
login route (the auth router answers 503). The guard then stays unattached and
passes every signature-valid session, and the boot log says so.

**Residual risks (accepted, documented).**

- Sign-out is per user, not per device. Signing out in one browser ends the
  sessions on every other device as well. That includes a canvas client: its
  socket is closed with 4403, and `@idaria/canvas-core` 0.2.0 then stops and
  reports `forbidden` until the user signs in again (older clients keep
  reconnecting into the raw 401 an expired cookie produces). A per-device
  sign-out would need a denylist keyed by `sid`.
- An open builder event stream learns of a revocation made on another
  replica at its next heartbeat check, so up to 25 s of that draft's events
  can still reach it. On the replica that revoked it ends at once. While the
  check cannot run (database unreachable), the stream stays open until its
  `exp` or until a check answers again.
- A channel WebSocket frame may ride on a verdict up to
  `WS_SESSION_FRAME_RECHECK_MS` (5 s) old, so a revocation made on another
  replica in that window can still let one burst of frames through. HTTP has
  no such window. Setting the variable to 0 checks every frame, at one point
  read per frame. Server pushes to a socket that sends nothing are bounded by
  the 60 s sweep instead.
- A token minted before the claims existed has no `uid` until its first
  renewal. Until then it is tied to its row by sign-in time, in whole
  seconds, with `created_at` from the database clock and `auth_time` from the
  server's. A row deleted and re-created within the second of that sign-in
  would still vouch for it, and skew between the two clocks shifts that
  boundary. The reverse case is a legacy token whose row was created in the
  second of its own sign-in (`/setup`, an OIDC first sign-in): with the
  database clock ahead it may be refused, and signing in again replaces it.
- Every authenticated request, WebSocket upgrade and `hasValidSession` call
  costs one point read on the shared pool, and so does every live channel
  WebSocket once per sweep (60 s) and at most once per
  `WS_SESSION_FRAME_RECHECK_MS` while it sends frames. If that ever shows up
  in latency, the follow-up is a short TTL cache that `announce` invalidates.
  Its TTL then adds to every bound named here: "immediately" means "within
  that TTL" across replicas, and a WebSocket frame may ride on a verdict up to
  that TTL plus `WS_SESSION_FRAME_RECHECK_MS` old.
  An open builder event stream costs one read when it opens and one per
  heartbeat (25 s).
- An admin who resets their own password is signed out too (the UI bounces to
  /login), consistent with "a reset ends every session of that user".

Tests: `middleware/test/auth/sessionRevocation.test.ts` (guard, status
mapping, outage path, `ctx.operatorAuth`, a token without `uid` against a
re-created row),
`middleware/test/auth/logoutRevokesSession.test.ts` (sign-in → copy cookie →
sign-out → the copy gets 401 on `/api`, `/me` and `/renew`; stale-cookie
logout; a failed read or write answers 503 and keeps the cookie and the
version, and a retry after recovery revokes the copy; OIDC callback), `middleware/test/auth/userStoreSessionVersion.test.ts`
and `.pg.test.ts` (the SQL and the migration against real Postgres, and a
legacy cookie that gets 401 once its row is deleted and re-created),
`middleware/test/auth/renewRoute.test.ts` (renewal binds a legacy token by
id and refuses one whose row was re-created),
`middleware/test/auth/adminUsersRoute.test.ts` (reset, disable, re-enable,
delete), `middleware/test/webSocketRegistry.test.ts` (401/503 on upgrade) and,
for sockets that are already open, `middleware/test/webSocketRegistrySession.test.ts`
and `middleware/test/auth/liveSocketRevocation.test.ts` (§10d). For open
builder event streams, `middleware/test/builder/builderEventsSession.test.ts`
(expiry, a revocation on this replica and on another, outage, cleanup, on
mocked timers) and `middleware/test/builder/builderEventsRoutes.test.ts`
(the end on a real socket).

---

## 10l. First-user setup: one admin, atomically, with operator consent

A fresh install has no operator, so the first-user wizard
(`POST /api/v1/auth/setup`, `middleware/src/routes/authSetup.ts`) cannot sit
behind a session. It lives under the public `/api/v1/auth/*` prefix
(`auth/publicPaths.ts`) and authorises itself. On an install whose wizard is
still open it is the most valuable endpoint the server has: whoever completes
it becomes the admin. Two things therefore have to hold. Only the operator may
complete it, and it must produce exactly one admin no matter how many requests
race.

**Operator consent: the setup token.** The handler's first step, before the
body is read, is a constant-time comparison (SHA-256 of both sides,
`timingSafeEqual`) of the `setup_token` body field against the token for this
boot (`auth/setupToken.ts`). A miss is 403 `auth.setup_token_invalid` and a
log line with the socket peer. Putting it first means an unauthorised caller
cannot make the server validate a body, run argon2id or wait on the table lock
below. The token comes from one of two places:

- `ADMIN_SETUP_TOKEN` (16 to 512 characters, enforced at boot; an empty value
  counts as unset). It is never echoed to the log.
- Otherwise a generated 24-byte base64url token. It is stored set-if-absent in
  `platform_settings` (`auth.setup_token`), so every replica and every restart
  serves the same token until setup completes. It is printed once per boot
  ("setup token: …") and deleted in the transaction that creates the first
  admin. A boot that finds setup already done clears any leftover. If the
  store is unreachable the token is replica-local, and the log says so. The
  wizard stays gated either way.

The token is transported in the body only. A header copy would be a second
spelling of the same credential with no caller that needs it.

**The one exemption is the desktop app.** Its supervisor
(`desktop/src/supervisor.ts`) spawns the kernel with
`IDARIA_DESKTOP_EMBEDDED=true` and `HOST=127.0.0.1`. Only that combination
opens the wizard without a token: the flag plus a literal loopback bind
address, where the kernel is reachable from this machine alone. Either half
alone still needs the token. A loopback bind behind a same-host reverse proxy
is public, and the flag on a `::` bind is a misconfiguration. The decision is
made at boot from configuration. It never reads `Host`, `X-Forwarded-For` or
`PUBLIC_BASE_URL`. Behind a proxy every request can look local, and a check
that a header can satisfy is decoration (the same reasoning as §10's loopback
gate for `/api/dev`). The docker-compose stack publishes its ports on
127.0.0.1 only, but the kernel inside the container binds `::` and cannot see
how its port is published, so compose installs get a token too.

**One predicate for discovery and handler.** `resolveSetupState` returns
`available`, `disabled_at_boot`, `no_local_provider` or `locked`. It is the
only source for `GET /providers.setup_required` and for the handler's fast
path (410 `auth.setup_disabled` / `auth.setup_no_local_provider` /
`auth.setup_locked`). The boot-time `setupAllowed` flag used to be read by
`/providers` alone. A users table emptied after boot, which only direct SQL
can do because admins cannot delete themselves, then advertised "no setup"
while `/setup` still minted an admin. Now the wizard stays closed until a
restart re-evaluates it. The predicate counts users before it reads the flag,
so an install that has users answers `locked` whatever its boot decided, as it
always did. `disabled_at_boot` only covers a table that is empty now but was
not at boot, the one case a restart changes.

**Exactly one admin: `UserStore.createFirstAdmin`.** The old handler ran
`count()` and then a plain INSERT on different pool connections, with an
argon2 hash (tens of ms) in between. N parallel requests all saw 0: distinct
emails produced N admins with N sessions, and the same email produced a
unique violation that surfaced as a 500. `INSERT … WHERE NOT EXISTS` would not
have fixed it, because under READ COMMITTED each statement's NOT EXISTS runs
against a snapshot without the other's uncommitted row. The store now does,
in one transaction on one connection:

1. `SET LOCAL lock_timeout = '2000ms'` (reverts at COMMIT/ROLLBACK, so the
   pooled connection comes back clean);
2. `LOCK TABLE users IN SHARE ROW EXCLUSIVE MODE`. This lock conflicts with
   itself and with the ROW EXCLUSIVE lock every INSERT/UPDATE/DELETE takes, so
   it also waits for writers that do not go through this method: the OIDC
   first-sign-in upsert and the admin-UI create. Plain SELECTs are not
   blocked, so `/providers` and sign-in lookups keep working. It is never
   ACCESS EXCLUSIVE;
3. `SELECT COUNT(*)`, which gets a fresh snapshot after the lock and so sees
   every committed writer. If the table is not empty, ROLLBACK and report
   `not_empty` (410 `auth.setup_locked`);
4. INSERT the user, INSERT the `admin_audit` row `auth.first_admin_create`
   (actor = the new admin for the wizard, NULL for the env seed), DELETE the
   persisted setup token, then COMMIT.

The password is hashed before the transaction, so the lock is held for
milliseconds. A wait past 2 s throws 55P03 (`isLockTimeout`), which the
handler answers with 409 `auth.setup_in_progress`: something is holding a
conflicting lock far longer than a first-admin transaction ever does, and a
retry is the right move. The `ADMIN_BOOTSTRAP_*` env seed goes through the
same method, so two replicas booting together seed one admin and the loser
logs a skip.

**Residual risks (accepted, documented).**

- The generated token sits in the middleware log, and log retention keeps it.
  It is single-use in effect: the wizard locks with the first admin and the
  row is deleted then. Operators who object set `ADMIN_SETUP_TOKEN`.
- Anyone who can read the logs or the database can complete setup first.
  Both already imply control of the deployment.
- A token holder can still make the server run argon2 once per request. The
  hash takes a slot of the sign-in limiter's global capacity (§10m), so
  parallel requests cannot run more argon2 at once than
  `AUTH_LOGIN_MAX_INFLIGHT` allows (503 `auth.busy` beyond it). Token guesses
  are not counted per client: the token is compared before anything else, and
  a generated one carries 192 bits. The token keeps unauthorised callers out.
- A desktop kernel on loopback accepts the wizard from any local process.
  That is the desktop trust model: the local user is the operator.

Tests: `middleware/test/auth/setupRoute.test.ts` (token order, one predicate,
409/410 mapping), `middleware/test/auth/setupToken.test.ts` (policy including
both exemption halves, constant-time match, boot wiring),
`middleware/test/auth/userStoreFirstAdmin.test.ts` (statement sequence without
Postgres), and against real Postgres
`middleware/test/auth/userStoreFirstAdmin.pg.test.ts` (N-way race, same-email
race, uncommitted-OIDC seam, lock timeout, audit row, shared token store) and
`middleware/test/auth/setupRouteConcurrency.pg.test.ts` (N parallel HTTP
requests → one 200, the rest 410).

---

## 10m. Password sign-in rate limiting

`POST /api/v1/auth/login/:providerId` sits under the public `/api/v1/auth/*`
prefix, and every well-formed attempt costs a full argon2id verification
(19 MiB, t=2), an unknown email included (the dummy-hash path). Nothing used to
count attempts: anyone who could reach the route could guess passwords online
without limit and drive unbounded argon2 work. The route now runs every attempt
through `auth/loginRateLimiter.ts` (wired in `routes/authLogin.ts`) before
`provider.verify` is called.

**Three kinds of client key.** Every attempt names its client, and the kind
of key decides which layers apply:

- `device`: the browser carries a genuine device cookie for this account,
  minted by a password sign-in to it that checked its current password (see
  below), so it is one of the browsers that have signed in to the account.
- `address`: an address a trusted proxy or edge vouched for
  (`AUTH_LOGIN_CLIENT_ADDRESS=xff:<n>` or `header:<name>`). That is one
  client, or one NAT.
- `shared`: the TCP peer, under the default `socket` policy or as the
  fallback of the other two. In every shipped topology it is a proxy that all
  browsers behind it share: the web-ui container in compose, web-ui's or the
  edge's address on Fly and Render, loopback on the desktop.

**Three layers, checked in this order.**

1. **Client** (`address` keys only): a CPU brake per client address. A leaky
   bucket of failures, a burst of 100, then one failure every 6 s (100 per
   10 min). Full → 429 `auth.rate_limited`, each Retry-After at most 15 s. A
   sender that keeps the bucket full takes every step as it opens, so whoever
   shares its address waits for as long as it keeps going. For one address
   that is the price of sharing a NAT with the sender. For a `shared` key it
   would let any anonymous sender lock out every browser of the deployment,
   so a shared key skips this layer. A `device` key skips it too: it only ever
   sees its own account, where the account layer is stricter.
2. **Account**: per (account, client) *pair*, every kind, the guessing
   defence. Five free failures, then each further attempt waits
   1 s × 2^(failures − 5) after the last failure, capped at 2 minutes (429
   `auth.rate_limited`). A success clears the pair, and a pair is forgotten
   30 minutes after its last failure. The account is the typed address,
   folded at least as coarsely as the users table matches it (*The account
   key* below), so no other spelling of an address opens a second budget.
   One client therefore gets about 30 guesses per hour against one account.
   All `device` keys of one account count as one client here, the account's
   known browsers: a second device id buys no second budget.
3. **Global**: process-wide argon2 capacity. At most `AUTH_LOGIN_MAX_INFLIGHT`
   (default 4) verifications at once, and a leaky bucket of admitted attempts
   that drains 300 per minute (so Retry-After stays at 1 s). Attempts without
   a device cookie may hold 3 of the 4 slots and fill the bucket to 240. The
   last slot and the last 60 are headroom that only `device` attempts can
   take, so however hard unknown browsers push, a known browser finds room.
   What one account's known browsers can take of that headroom is what
   their one pair admits: five attempts, then one per wait, however many
   device cookies they hold. Over the limit → 503 `auth.busy`: server
   saturation, not client misbehaviour. Only attempts the first two layers
   admitted consume it, so a flood of cheap refusals cannot turn into a
   deployment-wide 503.

A refused attempt never reaches `verify`. There is no argon2 work, and no
answer that tells a right password from a wrong one while the pair is blocked.
A refusal never sets a cookie. It carries `Retry-After` and `retry_after_s`,
and the login page turns both codes into a localized "wait N seconds" message.

**Counting at admission.** An admitted attempt is pending on its client and its
pair until it settles, and a pending attempt counts as a failure. N parallel
requests cannot all pass the check before the first verdict lands, and once a
pair's free budget is spent it gets one attempt at a time. Anything but a
successful sign-in is a failure, a `verify` that throws included. The global
slot is released in a `finally`.

**The account key.** The users table matches a sign-in by
`LOWER(email) = LOWER($input)` under the database's collation, and Postgres
lower-cases differently from JavaScript. On the shipped databases (libc
en_US.UTF-8, the builtin C.UTF-8 provider) `LOWER()` turns a capital dotted
İ (U+0130) into a plain i and every capital sigma into σ, where
`toLowerCase()` gives an i with a combining dot and, at the end of a word, ς.
A key built with `toLowerCase()` would give each such spelling of an address
a budget of its own, 2^k of them for an address with k i's. The key
(`loginAccountKey` in `auth/loginAccount.ts`) folds further than any
`LOWER()`: compatibility decomposition (NFKD), combining marks dropped, lower
case, then the dotless ı and the final ς folded to i and σ. Every spelling
the users table treats as one account is one key. A unit test checks that
against the `LOWER()` variants collations apply (libc, builtin, ICU, Turkish,
Lithuanian, C), and `loginAccountFold.pg.test.ts` against Postgres itself.
Coarser is safe:
accounts whose addresses fold together only share their limiter state (a
residual risk below). `LocalPasswordProvider` holds the other end: an attempt
signs in only to an account whose stored address folds to the key it was
counted under. Whatever a collation or a newer Unicode version matches beyond
the fold therefore cannot sign in on a budget of its own.

**Lockout-DoS.** A per-account lock is a gift to an attacker. A few wrong
passwords lock the real operator out, and on a single-admin install the unlock
path (an admin session) is exactly what the attack denies. Three mechanisms
answer it, and the two paragraphs after them say what they leave open.

- *The pair key.* The backoff is per (account, client), so a client only ever
  slows down its own attempts on an account.
- *No client brake on a shared key.* Under `socket` the middleware sees one
  address for every browser behind the web-ui `/bot-api` proxy. Were that
  address braked as one client, an anonymous sender could fill it with 100
  failures on made-up emails and then take each 6-second step as it opened.
  Every browser without a device cookie would get 429 for as long as the
  sender kept going. A shared key therefore meets only the account and global
  layers. What bounds a sender there is the global capacity, and exhausting
  it is a sustained argon2 load that answers 503, not a cheap lock.
- *The device cookie.* A browser that has signed in to an account carries a
  device cookie (`idaria_login_device`, `auth/loginDeviceCookie.ts` and
  `auth/loginDevices.ts`, the OWASP device-cookie pattern). For that account
  the limiter counts it among the account's known browsers (kind `device`)
  instead of keying it by the address. The known browsers of an account
  share one pair of their own and the reserved headroom in the global
  capacity, so no other client's guesses or floods turn them away, however
  many addresses they come from. Only their own failures, and genuine
  overload by other known browsers, can.
  - Only a successful password sign-in mints one, with a fresh id, once per
    sign-in, and so does the first-user wizard, which sets the password. A
    session alone does not: `GET /me` and `/renew` set none. Holding one
    therefore takes the account's password. The cookie survives logout.
  - It is bound to the account the sign-in VERIFIED, never to the address as
    typed: to that account's stored address and to the password that
    sign-in checked. It lives one year and is HttpOnly, SameSite=Lax, Path=/
    and — like the session cookie — Secure whenever `requestIsSecure` says the
    request arrived over TLS: `req.secure` under the default
    `PUBLIC_SCHEME=auto`, which believes `X-Forwarded-Proto` only from a
    hop `TRUSTED_PROXY_ADDRESSES` names, and that list is empty by default
    (§10o). Its one-year life makes it the more exposed of the two when that
    flag is wrong.
  - The value is `v3.<id>.<exp>.<ep>.<tag>`. `ep` fingerprints the credential
    epoch the sign-in checked: SHA-256 over the users row id and the password
    hash the provider compared the password with (`AuthSuccess.credentialEpoch`;
    for the wizard, the row and hash it just wrote). Never an epoch read after
    that comparison: a reset that lands while a sign-in with the old password
    is being verified would otherwise bind that sign-in's cookie to the new
    password, which it never proved. The session the same sign-in mints is
    bound the same way: its `sv` comes from the row the password was checked
    against (§10k), so such a reset ends that session too. `tag` is an
    HMAC-SHA256 over the
    account's device key (its stored address with ASCII letters lower-cased,
    `loginDeviceAccountKey`), the id, the expiry and `ep`. The tag and
    fingerprint keys are derived from the session signing key, one per
    purpose. The device key is a separate identity from the limiter's
    account key: that one lumps spellings of different accounts together on
    purpose, and one account's cookie would then count for another. `v2`
    cookies, bound to the address as typed, no longer read.
  - A request counts as a known browser when the address it names has the
    cookie's device key, and the users-table lookup of that key lands on an
    active row whose epoch is the one the cookie was minted under. The
    device key lower-cases ASCII letters only, so that lookup lands where
    the lookup of the typed address lands (a residual risk below names the
    collations where a capital I is the exception). A spelling that differs
    from the stored address beyond ASCII case names no known browser and
    falls back to the address key.
  - Revocation needs no per-device state. A password reset writes a new hash
    (argon2 salts are random), so every cookie minted before it is stale,
    and so is the cookie of a sign-in still being verified against the old
    hash when the reset lands: only a sign-in that checked the new password
    mints a current one. A disabled account has no epoch while it stays
    disabled, a deleted one has none, and a re-created one gets a new row
    id. A stale cookie is an unknown browser and falls back to the address
    key. The admin routes that create, reset, disable, re-enable or delete
    an account drop its cached epoch, so this process stops honouring the
    old one at once.
  - Checking the epoch is a users-table lookup. It runs only for a cookie
    whose tag checks out, one at a time per device key, and is cached per
    device key for 10 seconds, so a stream of requests carrying one stale
    cookie is not a stream of queries, however many arrive at once. A failed
    lookup counts the browser as unknown and is logged at most once a
    minute; it never fails a sign-in.
  - It authenticates nothing: it only picks a rate-limit bucket. A forged,
    expired, foreign or stale cookie falls back to the address key.
  - Rotating the session signing key revokes every device cookie at once,
    because their keys are derived from it. It also ends every session. The
    key is the vault entry `core:auth/session_signing_key`; the middleware
    generates a new one at start when the entry is missing. There is no
    tooling for that yet (handoff §13).

*What stays open.* Clients that share a key share its pairs. Under `socket`,
any sender that reaches the middleware through web-ui arrives on the shared
address. It can fail on one account once per 2-minute wait and keep that
account's pair shut for every browser without a device cookie for it, such as
a first sign-in on a new browser or one whose cookies were cleared. Nothing that runs before argon2 can tell that browser from the
sender. The ways out are a browser that has been signed in to the account, an
admin's password reset or re-enable (`routes/adminUsers.ts` clears every pair
of that account), a restart, or a client address that tells clients apart
(`xff:<n>` or `header:<name>` below; the shipped Fly configuration sets one).

The known browsers of an account share their pair too. Whoever holds a
current device cookie for it can make the account's other known browsers
wait, one wrong guess per 2-minute wait. Getting one takes a successful
password sign-in to the account, so that is someone who knows its password.
However many cookies such a holder collects, they are one budget. A password
reset makes them stale, a sign-in that was still checking the old password
when the reset landed gets only a stale one, and a session from before the
reset gets no new one. Re-enabling an account without a reset lets its
earlier cookies count again, which gives their holders nothing: each of them
signed in with that same, unchanged password. Reset the password to end them
for good.

**The client key under `trust proxy`.** Under any non-empty
`TRUSTED_PROXY_ADDRESSES` (§10o — `true` until #1310) `req.ip` is the left-most
`X-Forwarded-For` entry, which the client writes. The limiter never reads
`req.ip` (the same rule as §10's loopback gate), so naming a proxy there to fix
the cookie `Secure` flag does not move this key.
`AUTH_LOGIN_CLIENT_ADDRESS` (`auth/clientAddress.ts`) chooses the key:

- `socket` (default): the TCP peer, which cannot be forged, and always a
  `shared` key. It is the right choice when nothing in front of the web-ui
  adds the client's address: the desktop app, and the compose stack reached
  directly. The web-ui proxy forwards the browser's `X-Forwarded-For`
  verbatim, and Next.js 16 fills it in with the socket peer only when it is
  absent (`x-forwarded-for ??= …`). A forged value and a real one are
  indistinguishable there, which is why that hop is not trusted on its own.
- `xff:<n>`: the n-th entry counted from the **right**, the address the
  outermost of n trusted proxies that each append the client's address saw.
  Entries further left are never read, so a forged left-most value does not
  change the bucket (tested). Fewer than n entries fall back to the socket
  (shared). It fits a compose stack behind a reverse proxy that appends on
  every request (Caddy and Traefik by default, nginx with
  `$proxy_add_x_forwarded_for`): `xff:1`, provided nothing reaches web-ui
  around that proxy. A wrong n on a path without that many honest hops lets a
  client pick its own key, and then only the global layer is left against
  guessing (*A key the client can choose* below).
- `header:<name>`: a header a trusted edge sets and overwrites. It must hold
  exactly one address. **On Fly.io this is the setting:
  `header:Fly-Client-IP`**, and `fly/middleware.fly.toml` sets it. Fly
  documents the right-most `X-Forwarded-For` entry as the app's own shared or
  dedicated IP address, so `xff:1` would give every client the same key
  there. It documents `Fly-Client-IP` as the client's address as its proxy
  saw it, but not whether the proxy replaces a value the client sent. A
  probe on 2026-10-01 says it does. `debug.fly.dev`, a public Fly app that
  echoes the request headers it receives, was sent a made-up
  `Fly-Client-IP` over HTTP/1.1 and HTTP/2: as one value, as a list, as two
  header lines and with a lower-case name. Every time the app received one
  such header, holding the sender's real address, while a made-up
  `X-Forwarded-For` arrived unchanged in the left-most place. That is
  observed behaviour, not a documented guarantee, and no idaria deployment
  has been probed end to end yet (handoff §13). web-ui reaches the
  middleware over `.internal` without another proxy hop (`fly/deploy.sh`)
  and forwards the header, so the direct and the proxied path both carry
  it. **That holds only while web-ui's `MIDDLEWARE_URL` stays on
  `.internal`.** A `.flycast` address would route web-ui's requests
  through Fly Proxy, which would most likely set the header to the address
  it accepted the connection from: web-ui's own. Every browser behind
  web-ui would then arrive as one vouched address, and the client layer
  would brake them as one client: a single sender failing on made-up
  emails could hold every one of them without a device cookie at 429.
  Behind Cloudflare use `header:CF-Connecting-IP`, but only if the app
  cannot be reached around Cloudflare.

Whatever the policy yields must parse as an IP address once a port, IPv6
brackets and the `::ffff:` prefix are stripped, or the socket peer is used, so
junk can neither mint free keys nor reach the log. IPv6 clients are keyed by a
prefix `AUTH_LOGIN_IPV6_PREFIX` bits long (32..64, default 64): a single host
controls its whole /64 and could otherwise rotate through 2^64 budgets. A /64
per key still leaves the holder of an allocation many keys: a /56 is 256 of
them and a /48 65,536, and tunnel brokers hand out /48s for free. Each key
opens with its own client burst. 56 or 48 folds such an allocation into one
key, but also lumps together unrelated clients that share one (a carrier, a
hosting provider's range). The global reserve keeps known browsers safe from a
key-rich sender either way.

**A key the client can choose.** A wrong `xff:<n>`, a header the edge passes
through instead of overwriting, or a path that reaches web-ui or the
middleware around the trusted hop lets a client name its own address: any
valid IP it makes up, a new one for every attempt if it likes. Each new key
is a fresh client bucket and a fresh pair with five free failures, so neither
the client nor the account layer slows it down. Against one account only the
global layer is left. It lets attempts without a device cookie through at up
to 300 a minute per process, after a first burst of 240, where one client
with a fixed key gets about 30 an hour. On Fly that is what a forgeable
`Fly-Client-IP` would mean; the probe above found the edge overwriting it.
`socket` cannot fail this way and is the safe choice when unsure.

**Observability.** The first refusal of a (scope, client) per minute, and of
the global scope per minute overall, writes one log line
(`[auth] login refused (<scope> limit) client=<key> retry_after_s=<n>`) and one
`admin_audit` row (`auth.login_rate_limited`, system actor, target
`login-client:<key>` or `login:capacity`). Neither contains the account that
was tried. It is per episode rather than per request, so a refusal flood cannot
become a log or database write flood.

A sign-in that fails verification (#1315) is recorded the same way: the first
failure of an (account, client) pair per minute writes one log line
(`[auth] login failed (<code>) provider=<id> client=<key> user=<uuid>`) and one
`admin_audit` row (`auth.login_failed`, system actor, target
`login-client:<key>`). The account is recorded only as the `users` row a
well-formed address resolves to (`account_user_id` plus that row's email);
anything else, an address-shaped password such as `Summer@2024` included, is
recorded as `null`, and the log line names the user id, never the typed text.
The password never reaches the reporter. The reporter
tracks at most 10 000 pairs; past that, a minute's further failures share one
`login:failures-overflow` row, so a spray across accounts and clients cannot
become a write flood either.

**Other argon2 on the public prefix.** The first-user wizard's hash takes a
global slot through `acquireSlot()`, from the share of browsers without a
device cookie (503 `auth.busy` when none is free, §10l).
Its setup token is compared before anything else and is not counted per
client. An over-long password (more than 1024 characters) is refused as
`invalid_credentials` before the users-table lookup: argon2's pre-hash is
linear in the input, and the JSON body limit is 10 MB.

**One password policy for sign-in and every setter.** The maximum lives in
`auth/passwordPolicy.ts` together with the setters' minimum of 8, both counted
in UTF-16 code units (`string.length`), the unit sign-in counts in. Every
place that sets a password applies it: the first-run wizard (400
`auth.setup_password_too_short` or `auth.setup_password_too_long`), the admin
create and reset routes, a reset of your own row included (400
`admin_users.password_too_short` or `admin_users.password_too_long`), and the
`ADMIN_BOOTSTRAP_PASSWORD` env seed. Each checks before it hashes or writes,
so a refused password changes neither the stored hash nor the session version.
The env seed falls back to the wizard for a password under 8 characters as
before, and stops the boot with an error for one over 1024, before any account
is created; with users already present it does not run, so the value is not
read. Passwords stored above 1024 characters before this rule existed are not
migrated and keep being refused at sign-in. A password reset by another admin
is the way back in. A sole admin in that state needs a fix in the database,
because the `ADMIN_BOOTSTRAP_*` seed runs on an empty users table only. Tests:
`middleware/test/auth/passwordPolicy.test.ts` (the shared bounds and the
counting), and 1024 accepted, 1025 refused with hash and session version
unchanged in `setupRoute.test.ts`, `adminUsersRoute.test.ts`,
`bootstrap.test.ts` and `logoutRevokesSession.test.ts` (a reset of your own
row through the real gate).

**Configuration.** `AUTH_LOGIN_CLIENT_ADDRESS` (`socket` | `xff:1..8` |
`header:<name>`; a bad value stops the boot with a config error),
`AUTH_LOGIN_IPV6_PREFIX` (32..64, default 64) and `AUTH_LOGIN_MAX_INFLIGHT`
(1..16, default 4; with 1 there is no slot to reserve). Each slot is 19 MiB of
argon2 memory and a libuv threadpool thread (`UV_THREADPOOL_SIZE`, default 4),
so more slots than pool threads only queue. The thresholds of the three layers
and the device reserve are constants in `loginRateLimiter.ts`. The boot logs
`[auth] login rate limiter armed (client address=…, IPv6 prefix=/…, max
in-flight=…)`. A router built without the limiter dependency builds its own
with the defaults, so a forgotten wiring cannot switch it off.

**One failure code, whatever the row says (#1311).** The error channel of a
sign-in tells apart nothing an attempt did not prove. `LocalPasswordProvider`
answers `invalid_credentials` for a malformed body, an unknown address, an
address it may not sign in under (the fold above), a row without a hash and a
wrong password alike, and runs one argon2 verify on each of the paths that
reached the table — a dummy hash on the miss. `user_disabled` is the only code
that names a row, so it comes last: the status is checked after
`verifyPassword` returned true. Until #1311 it was checked before, which made a
401 `auth.user_disabled` readable with any password: anyone could ask the route
whether an address had an account and whether it was switched off, and the
disabled path answered without argon2 at all, so it also answered faster. The
login page hid neither for long — it showed one message for every 401, but the
JSON body told them apart. A disabled account now costs an attacker exactly
what an unknown one does, and the page may say "this account is disabled"
because the code only arrives behind a correct password (`login.accountDisabled`).
What a password-less attempt still cannot do is the point; a browser that holds
a device cookie for the account reads its status another way (residual risks).
The OIDC callback keeps its own status check (`routes/auth.ts`): there the IdP
has already authenticated the user, so the reason is theirs to see.

**Residual risks (accepted, documented).**

- **In-memory and per process.** A restart clears every counter. With N
  middleware replicas each one enforces its own limits, so every ceiling is N
  times the configured value. It is the same accepted trade-off as the API-key
  limiter (§9). The shipped Fly deployment (`fly/deploy.sh`) runs one
  middleware machine. A shared limiter (Redis or Postgres) is on the roadmap
  for when the middleware runs more than one replica.
- **A restart is the out-of-band unlock.** If the only admin is slowed down and
  has no device cookie, restarting the middleware (the Fly machine, the compose
  service, or quitting the desktop app) clears all limiter state. It needs no
  admin session.
- **A shared pair.** Clients on one key share its pairs: under `socket` every
  browser behind the web-ui proxy, under `xff`/`header` a NAT, on the desktop
  app every local sign-in (`127.0.0.1`). A sender that keeps failing on one
  account, one wrong guess per 2-minute wait, keeps that pair shut for
  browsers without a device cookie for the account. Known browsers are
  unaffected, and so is every other account. A real fix needs per-browser
  attribution through web-ui, which its Next.js proxy cannot give: it cannot
  see the browser's socket address when a header is present. A mistyping
  desktop user meets the same backoff (2 minutes at most) and has a device
  cookie after the first successful sign-in.
- **A shared client address under `xff`/`header`.** Behind one NAT, a sender
  that keeps the address's client bucket full makes colleagues without a
  device cookie wait for as long as it keeps going. It has to sit behind that
  NAT to do so.
- **Global saturation.** A sender that keeps more than 300 admitted attempts
  per minute coming makes other browsers without a device cookie answer 503
  while it keeps going. It can do that from the shared key alone, which has
  no client brake, or from many addresses: a few in the first minute, since
  each opens with a burst of 100, then about 30 at 10 per minute each. It
  pays with a sustained argon2 load the caps bound, and known browsers keep
  their headroom: device cookies count only while their account's password
  is current, and one account's cookies share one pair, so a pile of them
  cannot take it either.
- **A current device cookie is one more client, never more.** Whoever holds
  one for an account (it takes a sign-in with the account's password)
  shares the account's known-browser pair. While it keeps failing, the
  owner's known browsers wait too (2 minutes at most per wait), and it gets
  one budget per account however many cookies it collected. A password reset
  makes every earlier cookie stale, also the one a sign-in with the old
  password gets while the reset lands, and only a sign-in that checked the
  new password mints another.
  Re-enabling an account without a reset lets its earlier cookies count
  again, all of them minted with that unchanged password. Rotating the
  session signing key ends all device cookies and all sessions at once.
- **A device cookie still times the account's status, for whoever holds one.**
  `usersTableEpochs` (`auth/loginDevices.ts`) answers with an epoch only for an
  active row, so once an account is disabled its cookies stop counting and that
  browser drops from the account's known-browser pair onto the address key — a
  change in budget it can observe without sending a password. It is not the
  enumeration oracle #1311 closed: a cookie takes a sign-in with the account's
  own password, so the holder has already proved what the status would tell
  them. The alternative, honouring cookies of a disabled account, would hand a
  disabled account's known browsers a reserve of argon2 capacity.
- **Accounts that fold together share their limiter state.** Two accounts
  whose addresses differ only in what the account key folds away (accents,
  compatibility forms, a combining dot, a dotless ı) share every pair, the
  known-browser pair included: failures on one count against the other, and
  a known browser of one can make the other's known browsers wait. Real
  addresses rarely differ like that, and it shrinks the guessing budget
  rather than growing it. The same goes for a collation that lower-cases a
  capital I its own way (Turkish and Azerbaijani make it the dotless ı,
  Lithuanian adds a dot before an accent above): there the lookup of an
  address's device key (with a plain i) can land on another account of the
  same fold than the typed address does. The shipped databases use none of
  them.
- **Distributed guessing.** The account layer is per (account, client). An
  attacker with many client keys (a botnet, an IPv6 allocation under
  `xff`/`header`) gets a budget per key, and the global layer is the
  ceiling. A client that can choose its key (*A key the client can choose*
  above) is the extreme case, with a fresh budget for every attempt. A
  per-account ceiling across all clients would bring back the lockout-DoS
  the pair key avoids.
- **Key-table pressure.** Each map holds at most 10,000 keys, least recently
  used out first. An attacker cycling random emails evicts older pairs and
  weakens the pair layer for those accounts. The client and global layers are
  unaffected.
- **Passwords stored above the maximum before the shared policy.** They are
  not rewritten and cannot sign in. Recovery is an admin password reset.

Tests: `middleware/test/auth/loginRateLimiter.test.ts` (every layer with a fake
clock, the pinned client semantics, counting at admission, a global budget that
refusals leave alone, the report flag, memory bounds, sweep, `clearAccount`),
`middleware/test/auth/loginRateLimiterFairness.test.ts` (a sender on the shared
key never refuses another account's attempt while it keeps going, and the
global capacity is what bounds it; device keys skip the client layer, and
all device ids of one account share one pair and take at most its free
budget of the reserve; many client keys fill the capacity for unknown
browsers while a device-keyed attempt still gets in; the reserved in-flight
slot),
`middleware/test/auth/loginAccount.test.ts` (the account key per character
Postgres folds differently, and against every simulated `LOWER()` over a
corpus of spellings; the device key),
`middleware/test/auth/loginAccountAliases.test.ts` (through the router, over a
table that matches like Postgres: one budget for every spelling of an
address, 2^k spellings included; a sign-in to one account under another
spelling mints no known browser of a second account),
`middleware/test/auth/loginAccountFold.pg.test.ts` (the same against real
Postgres, the real `UserStore` and router, and a reset that lands while a
sign-in is being verified),
`middleware/test/auth/loginDevices.test.ts` (the v3 cookie, the epoch it is
bound to, minting for the verified account under the epoch it checked
without a lookup and checking by device key, a fresh id per sign-in, the
cached single-flight lookup and `forget`, a failing lookup),
`middleware/test/auth/loginDeviceRevocation.test.ts` (through the routers: a
session alone mints no cookie; more device ids buy no more guesses or
capacity; after a reset, a disable or a delete through the admin routes,
earlier cookies are the address key again; a sign-in that checked the old
password while a reset landed gets no cookie that counts),
`middleware/test/auth/clientAddress.test.ts` (policies, the forged left-most
entry, fallbacks and the `shared` flag, Fly's right-most app address, IPv6
prefixes), `middleware/test/auth/loginRoute.test.ts` (429 and 503 with
Retry-After and no cookie, no `verify` while blocked, the always-on default,
address policies through the router, the device cookie on a shared key
including forged, expired, foreign, stale and old-format cookies, one audit
row per episode, the wizard's capacity slot and its device cookie),
`middleware/test/auth/loginLockoutDos.test.ts`
(through the router: one sender cannot stop other users on the shared key; a
device-cookie holder gets in while the capacity for unknown browsers is
exhausted from the shared key or from many IPv6 /64s;
`AUTH_LOGIN_IPV6_PREFIX=48`),
`middleware/test/auth/adminUsersRoute.test.ts` (reset and re-enable unlock
under the account key; create, reset, status change and delete drop the
cached device epoch under the device key),
`middleware/test/auth/localPasswordProvider.test.ts` (the length cap; no
sign-in to an account whose address folds to another key; a success reports
the epoch of the hash it compared, even when a reset lands meanwhile; a
disabled account answers `invalid_credentials` for a wrong password and
`user_disabled` only for the right one, stamps no last-login either way, and
pays argon2 on the wrong-password path as an unknown address does),
`middleware/test/auth/loginRoute.test.ts` (the issue's repro through the
router: the disabled account's wrong-password body equals the unknown-address
body, and the right password answers `auth.user_disabled` with no cookie),
`web-ui/app/login/__tests__/page.test.tsx`.

---

## 10n. Credential broker egress (#578, #778 S3a)

`CredentialBroker` (`middleware/src/credentials/broker.ts`) stamps a
`service` credential onto an outbound request so the caller never holds the
secret. Its checks (credential, grant, host, method, path) decide whether
the request may leave. Once it has left, the upstream answers, so the
boundary has to cover the response too. S3a hardens both sides before any
agent can reach the broker (#778 S3b wires the agent tool): on the request
side, the caller-header allow-list with undici's own value check, the
GET/HEAD-with-body refusal (`invalid-request`), the declared-host check and
the `pathPrefixes` match on the wire path; on the response side, manual
redirects, the time and size bounds, the secret scrub and sanitized
failures.

- **Redirects are never followed** (`redirect: 'manual'`). A 3xx comes back
  as its status plus a scrubbed `location`. The Fetch spec strips
  `Authorization` on a cross-origin redirect but not custom headers, so a
  followed redirect would carry an `X-Api-Key` to whatever host the upstream
  names. This is the same reasoning as `providerCredentialVerifier.ts`.
- **Time and size are bounded.** One `AbortSignal.timeout` covers headers
  and body (default 20 s, `BROKER_DEFAULT_TIMEOUT_MS`). The body is read as
  a stream under a byte cap (default 1 MiB, `BROKER_DEFAULT_MAX_RESPONSE_BYTES`),
  and the stream is cancelled at the cap rather than drained. The response
  says `truncated: true`. The cap is a memory bound; the agent tool applies
  its own, tighter context bound.
- **The secret is scrubbed from the response**, header values (including
  `location`) and body, in every form it travels in: raw, base64 (what
  `basic-password` sends), URL-encoded (what `query-param` sends) with the
  `+`-for-space and `URLSearchParams` variants and `%XX` hex matched
  case-insensitively, the WHATWG-URL form (below), the JSON-escaped form
  (`\"`, `\\`, `\n`) for an upstream that echoes the request as JSON, and
  the PHP `json_encode` form (Laravel, Symfony) that also escapes `/` as
  `\/`, for the raw secret and for its base64. Echo endpoints and error pages
  that reflect the request otherwise hand the secret straight back. For
  `basic-password` the password segment of `user:pass` is scrubbed on its
  own too. The forms are built from what goes on the **wire**, not only from
  the stored value: undici trims leading and trailing HTTP whitespace from a
  header value, so a secret stored with a copy-paste newline or space leaves
  trimmed, and every base also contributes its trimmed variant; and fetch's
  WHATWG URL parser sends `'` as `%27`, which `encodeURIComponent` leaves
  alone, so that form is built too. When the body
  is truncated, the tail that could hold a prefix of a secret cut by the cap
  is dropped after scrubbing (`brokerResponse.ts`).
- **The 8-character floor.** Secrets (and password segments) shorter than 8
  characters are **not** scrubbed: redacting a short value would shred
  ordinary text and still not be a guarantee. Refusing such a secret at
  creation time is #778 S2's job.
- **Caller headers pass a static allow-list** (`brokerOutbound.ts`):
  `accept`, `accept-language`, `content-type`, `content-language`,
  `if-match`, `if-none-match`, `if-modified-since`, `if-unmodified-since`,
  `idempotency-key`, `user-agent`. Names are compared case-insensitively,
  the credential's own `injectionKey` is always dropped (even when an
  operator declared an allow-listed name such as `User-Agent` as the
  injectionKey), and a value with any character outside tab, 0x20–0x7E and
  0x80–0xFF is dropped. That is undici's own check: CR/LF/NUL could split the
  request, and undici refuses every such value locally, which would fail the
  call after the `once` grant is consumed. There is no `x-*` wildcard. That namespace holds
  `X-HTTP-Method-Override`, `X-Original-URL` and `X-Rewrite-URL`, which
  would bypass `allowedMethods` / `pathPrefixes`, and case variants of the
  injected header, which `Headers` would join into `forged, Bearer <secret>`.
  `accept-encoding` is excluded so the scrub never sees bytes fetch did not
  decode. Dropped header **names** (never values) go on the `allow` audit
  event as `droppedHeaderNames`; the request itself still goes out.
- **A malformed request is refused before any grant is consumed.** A GET or
  HEAD with a body (even an empty one) is denied as `invalid-request` right
  after path normalisation. fetch would reject it locally, after the `once`
  grant was consumed and the `allow` audited, as a misleading
  `upstream-unreachable`. `timeoutMs` must be a positive integer no greater
  than 2^31 - 1 and `maxResponseBytes` a positive safe integer; the
  constructor throws a `RangeError` otherwise, because a NaN or too-large
  timeout would throw (or, at 2^31, fire after 1 ms) after the grant is
  consumed and a NaN cap would remove the memory bound.
- **`pathPrefixes` hold for the path that goes on the wire.** The path
  check used to run on `path.posix.normalize` output, but fetch re-parses
  the URL with the WHATWG parser, which also resolves percent-encoded dot
  segments (`%2e%2e`, `.%2E`, `%2e.`), reads `\` as `/` and strips tab, LF
  and CR. So `/v1/messages/%2e%2e/%2e%2e/admin/users` passed the check for
  `/v1/messages` and left as `GET /admin/users` with the secret attached,
  while the `allow` audit recorded the unresolved path. (This predates S3a;
  the slice closes it because it owns the URL builder.) Now
  `normalizePathForMatch` refuses a backslash in the path and any C0
  control or DEL as `path-not-allowed`, and the broker resolves the path
  exactly as fetch will (`resolveWirePath`, an absolute
  `new URL('https://' + host + path)`, never a relative resolution that a
  `/\evil.example.com` path could re-target), matches `pathPrefixes`
  against that, audits it and sends it. The checked, audited and sent path
  are one string, and all of it happens before a `once` grant is consumed.
  A declared host that is not a plain `host[:port]` (userinfo, a path, an
  invalid port) is denied as `invalid-broker-declaration` at the same step.
  An encoded slash (`group%2Fproject`, GitLab-style IDs) is deliberately
  **not** refused. The declared prefix goes through the same two steps
  (`path.posix.normalize`, then the WHATWG serialiser), so a prefix with a
  space, a non-ASCII character or a brace (`/drive/My Files`, `/v1/über`,
  `/api/{tenant}`) matches its percent-encoded wire form instead of
  refusing every request. A prefix that serialising would widen or rewrite
  (a percent-encoded dot segment, `?`, `#`, `\`, a control character)
  matches nothing.
- **Failures are sanitized.** A timeout is denied as `upstream-timeout`,
  anything else as `upstream-unreachable`. The thrown `BrokerDenialError`
  carries no `cause`, no URL and no upstream message, because for
  `query-param` the URL is the secret. Both reasons count in
  `brokerMetrics.ts` and toward the denial-streak alert, whose message
  therefore reads "refusing every request or its upstream is failing";
  `byReason` tells the two apart. A failed dispatch writes **two** audit
  events, in this order: `allow` (just before the secret leaves) and then
  `deny` with the upstream reason. An audit sink must read the pair as "the
  secret left, no usable answer came back", not as a contradiction.

**Known residuals.** Vendor headers such as `Notion-Version` need a
per-credential `allowedHeaders` (a schema change, #778 S2/S3b). An upstream
(or a proxy in front of it) that decodes `%2F` and then normalises the path
again can still be walked out of a prefix with `..%2F`; the broker cannot
see that server-side decoding, and refusing `%2F` would break encoded IDs.
Operators should declare the narrowest prefix the upstream API allows. The scrub
does not cover other transformations of the secret, such as JSON `\u`
escapes, partial URL encodings (e.g. `/` left unencoded), base64 of the
password segment alone, or hashes. Upstream `set-cookie` passes through
(the scrub only redacts secret forms): the request side drops `Cookie` as
ambient authority, but a session cookie the upstream issues reaches the
caller; S3b decides whether to drop it. `upstream-timeout` /
`upstream-unreachable` are thrown after the secret has left, so the S3b
agent tool must present them as "sent, outcome unknown", not as a refusal,
or a non-idempotent POST gets retried blindly. The default fetch is plain `globalThis.fetch`, not
`guardedOutboundFetch`: the destination host is operator-declared and must
match exactly, and operators may broker to intranet hosts on purpose.
These and the other S2/S3b preconditions (the unenforced
`credential:broker:use` gate, the unsalted `fingerprintSecret`) are tracked
in `docs/middleware-agent-handoff.md` §13.

Tests: `middleware/test/credentialBrokerEgress.test.ts` (a real local HTTP
upstream: echo in every encoding, a cross-origin 302, a trickling upstream,
a 50 MB body, forged headers, a secret-bearing fetch error),
`middleware/test/credentialBrokerEgressRequest.test.ts` (whitespace-padded
secrets, a `'` in a query-param secret, header values undici refuses, a
GET/HEAD body against a `once` grant, an allow-listed injectionKey),
`middleware/test/credentialBrokerWirePath.test.ts` (percent-encoded,
backslash and control-character traversal against a `once` grant; the
audited path equals the path the upstream received),
`middleware/test/credentialBrokerOutbound.test.ts` (the header-filter rules)
and `middleware/test/credentialBrokerResponse.test.ts` (forms, the floor, the
cap straddle).

---

## 10o. The request trust boundary: who may speak for the client (#1310)

> **Where this code lives now (ADR 0364, 2026-11-30).** The operator front
> moved to `byte5ai/idaria-admin`; this repository ships the commit pinned in
> `admin-ui.json` as the `idaria-web-ui` image. The `web-ui/…` paths below name
> the files as they were in this repository; the contract is unchanged and the
> code and its tests are kept in the admin repository (under its own `src/`
> layout). A change to this contract lands there and reaches users through a
> pin bump here.

`X-Forwarded-Proto`, `X-Forwarded-For` and `X-Forwarded-Host` are ordinary
request headers. Anything that can reach the server can send them. They are
worth reading only to the extent that a hop the operator vouches for is the
one that wrote them, and Express decides that with a single setting:
`trust proxy`.

The app set it to `true` — trust every hop. Three values rode on that, and
`isSecureContext` (`middleware/src/auth/sessionCookie.ts`) made the worst use
of it: it did not read `req.secure` at all, but `req.headers['x-forwarded-proto']`
directly, and its result is the `Secure` flag on the session cookie
(`setSessionCookie`), the login-device cookie (`setLoginDeviceCookie`, §10m)
and the OIDC PKCE cookie (`routes/auth.ts`). The sender of a request therefore
decided whether its own auth cookies were marked TLS-only. Reported against
`v0.168.4`: a local login over plain HTTP carrying `x-forwarded-proto: https`
came back with `Secure` on both cookies; the same login without the header came
back with it on neither.

Two deployments it breaks, in opposite directions:

- **A TLS-terminating proxy that sets no `X-Forwarded-Proto`.** Users reach the
  site over HTTPS, the cookies carry no `Secure`, and if the host also answers
  on plain HTTP — a port-80 redirect is enough — the browser sends the session
  cookie there in the clear.
- **A forged header in front of an HTTP-only origin.** The server sets `Secure`
  cookies that the browser then discards. Login appears to do nothing, with no
  error anywhere.

### A hop count is not the fix

The obvious narrowing — keep reading the header but set `trust proxy` to the
number of real proxies — does not close it. Express counts trusted hops from
the server **including the immediate peer**, so a client that connects directly
is itself trusted hop #1 and the header it wrote for itself is believed.
Measured against the `express` in this workspace, a direct loopback client over
plain HTTP sending `x-forwarded-proto: https` and `x-forwarded-for: 1.2.3.4`:

| `trust proxy` | `req.secure` | `req.ip` |
| --- | --- | --- |
| `true` | `true` | `1.2.3.4` |
| `1` | `true` | `1.2.3.4` |
| `2` | `true` | `1.2.3.4` |
| `'loopback'` | `true` | `1.2.3.4` |
| `['10.1.2.3']` | **`false`** | `127.0.0.1` |
| `false` | **`false`** | `127.0.0.1` |

Only naming an address the client does not have refuses the forgery. `loopback`
is listed as trusted-and-forgeable on purpose: it is the right setting for a
desktop install, where the shell really is a loopback proxy, and in that
topology a forged header from something else on loopback is indistinguishable
from the real hop. That is a property of the deployment, not of the setting.

### What is enforced

- **`TRUSTED_PROXY_ADDRESSES`** (`middleware/src/http/requestTrust.ts`) is the
  `trust proxy` value: a comma-separated list of addresses, `IP/bits` blocks, or
  Express's `loopback` / `linklocal` / `uniquelocal` aliases. **Empty is the
  default** — trust no hop, believe nothing forwarded. Two spellings of the trap
  above are refused at boot, each with its reason: a bare number, and a `/0`
  block (`0.0.0.0/0`, `::/0`, any address with `/0`), whose zero-length prefix
  matches every address and so is `trust proxy = true` wearing a netmask.
- **`requestIsSecure` reads `req.secure`**, never a header. Express applies
  `X-Forwarded-Proto` for us, and only from a named hop. It replaced
  `isSecureContext`, whose name no longer fit once an operator could declare
  the scheme, and the three cookie writers call it directly.
- **`PUBLIC_SCHEME`** (`auto` | `https` | `http`, default `auto`) is the one
  thing narrowing `trust proxy` cannot supply. With TLS terminated upstream and
  no header set, `req.secure` is `false` under *every* `trust proxy` value
  above: the setting cannot tell a silent TLS proxy from genuine plain HTTP.
  `https` is the operator saying which it is. It is one setting rather than a
  cookie-only flag because the same statement governs every scheme-shaped
  decision in the process — see the pairing bullet below. Stored as an Express
  app setting (`PUBLIC_SCHEME_SETTING`) and read per request by
  `requestIsSecure`, so the cookie writers keep one argument and a test can
  stand up two apps with different modes.
- **The web-ui `/bot-api` proxy states `X-Forwarded-Proto` itself** and drops
  the browser's value (`web-ui/app/_lib/middlewareProxy.ts`). A trusted hop that
  relays a forged header launders it, so the proxy must not relay — and it
  cannot derive either: a Next Route Handler has no socket, and
  `req.nextUrl.protocol` is built by next FROM that same header
  (`next-server.js`: `req.headers['x-forwarded-proto']?.includes('https')`,
  with `base-server.js` only `??=`-defaulting it), so deriving would put the
  browser's value straight back. `WEB_UI_PUBLIC_SCHEME` is therefore a
  declaration: `http` (default) or `https`. There is no relay mode — `https`
  already covers a web-ui behind a TLS-terminating edge, and a relay would hand
  the choice back to whoever can reach the hop. One helper
  (`web-ui/app/_lib/publicScheme.ts`) serves both readers, because the web-ui
  decides the scheme twice: here, and in the pairing descriptor it serves at
  `/.well-known/idaria-ui` (`app/pairing-discovery/route.ts`), whose
  `operatorOrigin` read the raw header for the browser-facing `wss://` canvas
  URL and `https://` login base. In the Compose topology the web-ui is
  deliberately **not** a trusted hop — it declares `http`, so nothing it
  forwards needs trusting.
- **The pairing descriptor resolves its scheme the same way, on all three
  surfaces that serve one**: `middleware/src/pairing/discovery.ts`
  `resolveScheme`, the same inline logic in `@idaria/ui-channel`'s
  `absoluteCanvasWsUrl`, and the web-ui's own
  `app/pairing-discovery/route.ts` `operatorOrigin` — the browser-facing one on
  Fly and Render, and the one most easily missed, because the first two are
  internal. All three read raw `x-forwarded-proto`, which let a client choose
  `https`/`wss` for the canvas URL and login base it was handed. The kernel pair
  follow `PUBLIC_SCHEME`; the web-ui surface follows `WEB_UI_PUBLIC_SCHEME`,
  that process having its own declaration, so an HTTPS deployment sets both. This is why `PUBLIC_SCHEME` is not a cookie-only
  flag: on an HTTPS deployment whose edge cannot be named, a connection-only
  answer would advertise `ws://` to an HTTPS page, which the browser blocks as
  mixed content — so the operator's one declaration drives both. The channel
  plugin reads the app setting by its literal key, like its copy of
  `CANVAS_PATH`, keeping its zero runtime deps on the kernel.
  `X-Forwarded-Host` is still honoured there: a split deployment cannot
  advertise a reachable host otherwise, and an operator who needs it pinned sets
  `IDARIA_UI_PUBLIC_WS_URL`, which wins outright.

### What this does not change

Narrowing `trust proxy` does not widen or narrow the two gates that already
refused to depend on it. The password sign-in limiter reads its own
`AUTH_LOGIN_CLIENT_ADDRESS` policy and never `req.ip` / `req.ips`
(`clientAddress.ts`, §10m); the dev-endpoint gate reads the socket peer
(`loopbackOnly.ts`, §10). Both documented their reason as "`trust proxy` is
`true`", which is now narrower but still not something either wants to trust.
Nothing under `middleware/src` reads `req.ip`, `req.ips` or `req.protocol`, and
no rate-limit or session middleware in `middleware/package.json` reads them
behind our backs, so `req.ip` reverting to the socket peer changes no app code.

### Residual risks

- A `loopback` / `linklocal` / `uniquelocal` entry trusts everything that
  reaches the process from inside that range, the real proxy included. Where
  the proxy has a fixed address, naming it is strictly better.
- `PUBLIC_SCHEME=https` and `WEB_UI_PUBLIC_SCHEME=https` are assertions the
  code cannot check. Set on a deployment that is reachable over plain HTTP,
  every login silently fails: the browser discards the cookie it was given.
  No shipped topology names a proxy address — Fly and Render declare `https`
  instead, because their edge addresses are not stable enough to name — so
  `TRUSTED_PROXY_ADDRESSES` is exercised only by operator-run proxies.
- The first failure mode above was derived from the code and never reproduced
  against a real TLS-terminating proxy. `always` is the supported answer for
  that topology, not a fix that was observed to close it.
- This section is about who may *speak* for the client, not about who the
  client is. `X-Forwarded-Host` remains client-settable on the pairing path
  (bounded by `IDARIA_UI_PUBLIC_WS_URL`), and the `Secure` flag says nothing
  about `SameSite` or about an attacker already on the origin.

Regression tests: `middleware/test/http/cookieSecure.test.ts` drives a real
Express listener over a real plain-HTTP connection — a hand-built `Request`
double cannot exercise `trust proxy` — and pins the reporter's repro (forged
header, no `Secure`), the trusted-hop case (`loopback`, `Secure`), and each
scheme mode — for all three cookie writers, the OIDC PKCE cookie included.
`middleware/test/http/requestTrust.test.ts` pins the hop-count rejection and
that a stale `always`/`never` fails boot rather than falling through to `auto`.
`web-ui/app/_lib/__tests__/middlewareProxy.test.ts` sends the forged header on
an `https://` request URL, so a derived implementation fails it instead of
passing by accident, and `app/pairing-discovery/__tests__/route.test.ts` does
the same for the browser-facing descriptor.
`middleware/test/uiChannelCanvasUrl.test.ts` drives the channel's registered
route and asserts it reads the SAME app-setting key the kernel writes — the two
literal spellings are what a rename would silently break, and the symptom would
be a `ws://` URL on exactly the deployments that declared HTTPS.

## 10q. Danger-Zone memory purge: complete, previewed, attributed (#1333–#1336)

The memory purge (`/api/v1/admin/memory/purge`, page `/admin/danger-zone`) is
the operator's tool for erasure requests, so it has to delete what it says and
leave a record of who did it.

Deleting a web chat or a routine (#1753, ADR-0323) runs the same conversation-history
selection, restricted to that conversation (`conversationScopes`), after removing its
transcripts. It has no preview: the deletion itself is the confirmation, and memorable
knowledge promoted from the conversation stays.

- **Complete.** Besides scratch memory and the knowledge graph's
  `MemorableKnowledge`, a purge deletes the conversation history of its
  selection: `Turn` nodes (the full user message and answer), their `Session`,
  `Run`, `AgentInvocation`, `ToolCall`, `Plan`, `PlanStep` and the `Fact`s
  derived only from deleted turns (by edge or, when the edge is missing, by
  their `sourceTurnId` / `turnId` prop). Agent axis = scopes `<slug>::…`; user
  axis with an idaria user id = nodes whose `user_id` is that id or the AAD id
  of one of their channel identities, plus Turns that `BELONGS_TO` the user
  cluster (a group `Session` stays while another speaker's turns remain);
  everything = the
  tenant. Team and channel have no KG scoping yet and say so. Kept on purpose:
  the per-scope Q&A transcripts under `/memories/sessions` and the chat tabs
  under `/memories/chat-sessions` (open point, see handoff §13); the page's
  user-axis hint says so.
- **User axis = one person (ADR-0186, #1840, #1842, #1843).** The selector may
  be the idaria user id, the account id the admin user page shows (`users.id`,
  resolved through the `web:<id>` channel identity) or `<channel>~<id>` of a
  known channel identity (a Telegram user without an account); the response
  names the resolved id (`resolvedUser`, warning `user_selector_resolved`), and
  a uuid nobody has gets `user_unknown` instead of a silent "nothing to
  delete". Turns and remembered facts are matched by every id of the person:
  the idaria user id, each channel identity's `<kind>:<id>` and its AAD object
  id (a Teams turn stores it, and Teams auto-promotion owns a memory by it,
  #2279). A remembered fact the person owns alone, under any of those ids, is
  deleted with its excerpts; one shared with other owners only loses all of
  the person's ids (a `memory_acl_audit` `shrink` row with the operator as
  actor). With a resolved person the purge also deletes their
  datasets, the processes they created (`processes.created_by_idaria_user_id`,
  migration 0038; processes stored before it have no creator and are not
  selected) and their `User` / `ChannelIdentity` nodes (name, e-mail) — last,
  so the earlier layers still resolve them. Preview and audit row carry the
  extra counts (`deleted_detail`).
- **Generated files (ADR-0187, #1986).** Office exports and diagrams are recorded with the
  producing turn's person and chat (`generated_objects`, migration 0119). Chat deletion, the user
  axis and axis "All" release the matching records; a file no record keeps is deleted from the
  bucket, a failed or impossible delete stays pending for the next release. Untracked files (from
  before the change, or produced outside a turn) expire only by the bucket's lifecycle rule,
  which an operator-managed bucket must set itself.
- **Account deletion is separate.** Deleting an account in `/admin/users`
  removes the `users` row only; the dialog and the page say that memory and
  data stay and point to the purge with the idaria user id the page shows.
- **One selection.** Preview and delete run the same plan (scratch targets +
  KG filters, one shared SQL CTE in the Neon backend), so both select by the
  same rules. The delete re-resolves the plan when it runs: data that arrived
  after the preview (a new turn) goes too, and the audit row keeps the counts
  planned at that moment next to the counts deleted.
- **Preview enforced server-side.** `POST /preview` returns a single-use token (spent before the delete's first await)
  bound to axis + selector + re-seed, valid 10 minutes, process-local. A
  `DELETE` without a matching token gets `409 preview_required`.
- **Re-seed cannot wipe user data.** It resets only the top-level entries the
  bundled seed directory (`MEMORY_SEED_DIR`) contains — today `_rules` — and
  writes them back immediately. Chat sessions, transcripts, brand assets,
  `core` and UI preferences are never deleted by any purge.
- **Attributed, audit first.** The actor comes from the session through
  `auditActorFromRequest` (the `admin_audit` actor rule: `actor_id` = the
  session's `users.id`, `actor_email` = its email), never the body. The
  `memory_purge_audit` row is written as `started` — together with a
  `memory.purge` row in `admin_audit`, in one transaction — before anything
  is deleted; if that write fails the purge is refused with
  `500 audit_write_failed`. Afterwards the row gets the real counts and
  `completed` (or `failed` with the error and the counts of the layers that
  finished before it; a failed re-seed is noted in `error`); if that update fails the response
  carries `audit_update_failed`. Without a Postgres pool there is no audit
  store, and every response says `audit_unavailable`.

Residual: the preview token does not survive a restart or span several
middleware processes; the outcome (counts, `completed`/`failed`) is only in
`memory_purge_audit`, since `admin_audit` is append-only.
A user purge misses a Turn whose `user_id` is a raw channel id that matches
neither the idaria id, an AAD id nor an identity's `<kind>:<id>` (a Teams `29:`
id without an AAD id) when its run trace was never ingested, since the
`BELONGS_TO` edge to the user cluster is the only other link. A login after an
identity purge creates a new cluster with a new idaria user id.

**A deleted agent's state and a reused slug (#1881, ADR-0218).** Memory, graph
scopes and public MCP key bindings are keyed by the agent's slug, and a delete
frees the slug. So a delete (`DELETE /api/v1/operator/agents/:slug`, after the
registry reload) moves `/memories/orchestrators/<slug>` and
`/memories/contexts/<slug>` under the tombstone's placeholder slug
(`deleted-<id prefix>`; discretion labels move with the notes) and removes the
slug's `public_mcp_key_bindings` rows. The moved trees stay purgeable here
(axis `agent`, selector = the placeholder slug, shown in the delete response
as `slug_state.moved_to_slug` and in the `agent.slug_state_moved` audit row). The graph
cannot be moved (its external ids embed the scope), so creating an agent with
a slug that still has graph history, curated memory (`origin_agent`), a memory
tree or a binding is refused with `409 slug_state_remains` until it is purged
here; a check that cannot answer refuses with `503 slug_state_unverifiable`.
Not covered: web chat tabs of the deleted agent, the Quality Guard's
`agent_overrides`, routines (#1745), and the graph provider's tuning tables
keyed by slug (ADR-0218 lists them).

## 10p. MCP outbound targets and stdio servers (#1341, #1342)

Only an admin can add an MCP server or an MCP registry (`/api/v1/operator`
sits behind `requireAuth`). Both are operator configuration, so the rules
below are about consistency with the other operator outbound paths and about
making the stdio transport visible and switchable, not about an untrusted
caller.

**The operator outbound rule.** An MCP registry URL and the endpoint of a
manually added `http` or `sse` MCP server follow the same rule. Refused are
link-local and cloud-metadata targets only: IPv4 `169.254.0.0/16` (with
`169.254.169.254`), IPv6 `fe80::/10`, the IPv6 metadata endpoints
`fd00:ec2::254` (AWS) and `fd20:ce::254` (GCP), `169.254.x` carried inside an
IPv6 address (IPv4-mapped, SIIT, IPv4-compatible, NAT64 `64:ff9b::/96`, 6to4
`2002::/16`), and the metadata hostnames `metadata.google.internal`,
`metadata.goog` and `metadata`. The check runs on the literal host and on every
address the host resolves to (an IPv6 literal is resolved without its URL
brackets).
Private ranges (`10/8`, `172.16/12`, `192.168/16`, Compose service names such
as `postgres`) and loopback (`localhost`, `127.0.0.1`, `::1`) stay allowed on
purpose: a registry or MCP server on the intranet is a legitimate setup.

It is checked twice:

- **On save.** A blocked registry URL gets
  `400 {"error":"invalid_registry","code":"blocked_host"}`, a blocked server
  endpoint `400 {"error":"mcp_endpoint_refused","code":"blocked_host"}`.
- **On every connect**: Discover, "Re-scan all", the periodic re-scan
  (`MCP_RESCAN_INTERVAL_MS`, every 6 h by default) and tool calls at runtime.
  A row saved before the check existed is refused there and reports
  `blocked_host` (Discover: `502 {"error":"mcp_discover_failed","code":"blocked_host"}`)
  instead of a bare transport failure. A registry catalog fetch keeps its
  `502 mcp_registry_unreachable` with `code: blocked_host`.

Endpoints that come from a registry catalog are not operator configuration and
keep the stricter untrusted rule (`assertUntrustedEndpointSafe`,
`mcpRegistryClient.ts`): `https` only, and no private or loopback host either.

**Static headers and API keys (ADR-0210, #1912).** An admin can give an
http/sse server static request headers. A header marked secret is stored on
the row only as its `{header_<name>}` placeholder; the value lives in the Vault
(`@idaria/mcp-config`) and is filled in per call, like every secret config
field, which now works in the endpoint as well. No route returns a secret
value: the header list reports `secretSet` only. Removing a header or a
placeholder deletes its Vault secret. A secret placed in the endpoint URL can
still be quoted by an upstream or transport error message; a header avoids
that. Deleting a server deletes its config secrets.

**stdio trust model (ADR-0211, #1914; ADR-0270, #2306).** For transport `stdio`
the endpoint is a command line. The middleware splits it and starts it as its
own child process. The child never inherits the middleware's environment: it
gets the MCP SDK's safe base (HOME, LOGNAME, PATH, SHELL, TERM, USER), the
locale variables `LANG`, `LC_ALL`, `LC_CTYPE`, `TZ` and the server's own config
values (`stdioLaunch`).

With `MCP_STDIO_RUN_AS` set (the container image sets `idaria-mcp`), the child
is started through `sudo -n -E -H -u idaria-mcp --`. The sudoers rule
(`/etc/sudoers.d/idaria-mcp`) lets `node` start commands as that user only,
never as root; `SETENV` lets the config env pass through `execve`, never on the
command line, which every user can read. The child runs under its own UID with
its own home (`/home/idaria-mcp`, `0700`), so it cannot read the middleware's
`/proc/<pid>/environ` (`VAULT_KEY`, `CREDENTIAL_KEYCHAIN_KEY`, `DATABASE_URL`,
provider keys), and the entrypoint keeps `/data` at `0700` owned by `node` on
every start, so the Vault, the dev vault key, uploads and CLI logins are closed
to it. Before the first stdio spawn the connect guard probes the switch
(`sudo … -- true`); if it fails, the connect is refused with
`stdio_isolation_unavailable` and nothing is started. There is no fallback to
the middleware's user.

Each server gets its own npm cache (`$HOME/.npm-cache/<hash of the server id>`,
created under `umask 077` by a small `/bin/sh` shim between sudo and the
server). That separates caches, not servers: all stdio children share the one
run-as UID, so a hostile stdio server can read the other stdio servers'
`/proc/<pid>/environ` (their config values, Vault secrets of their rows
included), files and caches (accepted in ADR-0270; one UID per server is the
follow-up). The shim is also the child's supervisor (#2329, ADR-0317): the
middleware cannot signal a process of another UID, and sudo cannot forward a
SIGKILL it receives itself, so the shim starts the server in its own process
group (`setsid`) and, on SIGTERM or when its parent sudo is gone, sends TERM to
that group and KILL after `MCP_STDIO_STOP_GRACE_S` (3 s). A server that ignores
stdin EOF and SIGTERM does not outlive `close()` as an orphan of `idaria-mcp`.
`/home/node` is `0700` too. On Fly the entrypoint sets the Machines
API socket `/.fly/api` to `0600` when it is present (open check: not verified
live).

What stays shared, accepted in ADR-0270: the container's network namespace
(Postgres, sidecars and the middleware's own port on loopback are reachable,
without their credentials), CPU and memory, and `/proc` without `hidepid`
(other processes' command lines are visible; they carry no secrets). A
deployment that wants more can remount `/proc` with `hidepid=2` or restrict the
network on the host side.

Without `MCP_STDIO_RUN_AS` (from-source runs, the desktop app) the child runs
as the middleware's OS user, and the ADR-0211 trust model holds: it can read
`/proc/1/environ` and the data directory and so every stored secret. For a
command the admin typed that is the admin's own power; for a catalog entry it
is third-party npm code with the same access. The add-server form and the
catalog card of a stdio entry say which of the two models applies
(`stdioIsolated` in `GET /api/v1/operator/mcp-servers`).
Catalog imports only write
`npx -y -- <package>` and check the package name against a strict npm-name
grammar (`NPM_NAME_RE`); a manual entry accepts any command. Saving a stdio
server writes a log line with its id, name and source (manual or catalog), not
the command line, which can carry secrets in its arguments.

`MCP_STDIO_ENABLED=false` switches the transport off for deployments that use
only remote servers. Creating a stdio server is then refused, manually and by
catalog import, with
`400 {"error":"mcp_stdio_disabled","code":"stdio_disabled"}`, and an existing
stdio row is refused at connect time (Discover → `502` with
`code: stdio_disabled`, re-scans, runtime calls) without starting a process.
The built-in default is `true`, so from-source runs, the desktop app and
existing deployments keep working unchanged. The docker-compose stack ships
with `MCP_STDIO_ENABLED=false` in `middleware/compose.defaults.env`; an operator
who wants stdio servers sets `true` in `middleware/.env` (ADR-0211).

**Residual risks.**

- The DNS check runs before the connection and is not pinned to it. The MCP
  transport resolves the host again when it connects, so a name that resolves
  to an allowed address at check time and to a link-local one a moment later
  (DNS rebinding) is not covered. Unlike the Conductor webhook path (§7), there
  is no guarded `Agent` that re-checks the address the socket actually uses.
- Redirects are not re-checked by idaria. Both MCP SDK transports follow only
  same-origin redirects, so a 30x to the metadata address is not followed, but
  that is the SDK's default, not an idaria control.
- A connection already in the pool is reused without a new check. The pool
  lives in one process, and changing the rule or `MCP_STDIO_ENABLED` needs a
  restart, which empties it.
- The rule is only a meaningful SSRF control on an installation with
  `MCP_STDIO_ENABLED=false`: with stdio on, the same admin can start any
  process anyway.
- With stdio on, an admin can run any command in the middleware container.
  Restricting manual stdio entries to the catalog grammar unless the operator
  opts in to free command lines is deferred.
- With stdio on and `MCP_STDIO_RUN_AS` unset (from-source, desktop), every
  stdio server (and every catalog package it pulls) can read the middleware's
  keys and so every stored secret (accepted, ADR-0211). The container image
  runs stdio children as `idaria-mcp` instead (ADR-0270); they keep the
  container's network and an unhidden `/proc`, and they share that one user,
  so stdio servers can read each other's config values.
- Fly: whether `/.fly/api` (Machines API socket) is present and reachable by a
  non-root user is an open check; the entrypoint restricts it when present.
## 10q. The admin audit trail: one actor rule, one read route (#1315, #1347)

`admin_audit` is append-only; nothing in the code updates or deletes a row.
What it is worth for incident response depends on three rules.

**One actor rule.** Every row written on behalf of a signed-in user takes its
actor from `auditActorFromRequest(req)` (`auth/adminAuditLog.ts`): `actor_id`
is the `users.id` the session was minted for (claim `uid`), `actor_email` the
session's email. It is never the request body, never `sub` (an email for local
accounts, which made the uuid column's INSERT fail, #775), and never
`idaria_user_id` (the knowledge-graph cluster id, a different namespace). A
`uid` that is not a uuid is dropped, not stored. Writers that only hold a
free-form label (the conductor's ephemeral reaper, a channel binding) go
through `auditActorFromLabel`: a uuid lands in `actor_id`, anything else in
`actor_email`, so a system name can no longer make the INSERT fail (#775).
Rows without a person behind them (sign-in refusals and failures, the
env-seeded first admin) carry the system actor: both columns NULL. Failed
sign-ins name the account only as the `users` row it resolves to
(`account_user_id` and that row's email); text that names no user is never
recorded, so a password typed into the email field stays out of the trail. "Everything user X did" is one filter:
`actor_id = X`.

**Read access.** `GET /api/v1/admin/audit` sits behind `requireAuth` like the
user-admin routes. idaria has one role today and every user is an
administrator, so every signed-in user can read the trail. That is the same
population that can already create users, mint API keys and use the danger
zone; it widens nothing. The filters (`action`, `actor_id`) are validated
against a closed pattern and bound as query parameters; the `action` prefix's
LIKE metacharacters are escaped. `before`/`after` are returned verbatim; no
writer puts password material, hashes or secrets into them (a password reset
row has neither).

**Operator changes.** Routine edits name the acting operator and the routine
owner separately. Agent instructions and arbitrary plugin or MCP config values
stay out of the trail. Vault writes record operation metadata. MCP connection
events use the actor saved from the initiating session in the pending OAuth
flow (ADR-0246). Local ZIP uploads and Builder publishes record the ingested
package id, version and source.

**Consent history.** Granting or revoking a plugin's unauthenticated public
path or its SQL ledger writes one `plugin.grants_change` row with the granted
set before and after, re-read from the stores rather than taken from the
request (#1347). The revoke still DELETEs the grant row; the history lives in
the trail. Install (`plugin.install`) and uninstall (`plugin.uninstall`, with
the grants that left with the plugin) are recorded too; re-running the install
wizard for an installed plugin writes another `plugin.install` row. A grant
change whose prior state could not be read still goes through, and its row
carries `before: "unknown"`. These writes are
best-effort and loud: a failed audit write is logged as an error, and the
consent change it describes stands.

**Code sources.** Plugin registries decide where installable code comes from,
and core sends a registry's bearer token to its host. Adding, changing or
removing one writes `registry.create`, `registry.update` or `registry.delete`
(#1487), target `registry:<name>`, with the url and whether a token is set
before and after. The token never enters the row: `before`/`after` are built
from the stored, non-secret view, not from the request body. Same best-effort
rule as above. An instance whose admin removed every registry keeps that state
across restarts (#1483); `REGISTRY_URLS` is read on first boot only, so
re-adding the public hub is an audited admin action, not a side effect of a
restart.

**Residual.** The trail lives in the same database the administrators can
reach; it is evidence against mistakes and for after-the-fact review, not
tamper-proof against an operator with database access. Install rows cover
the install wizard; a package ingested from a registry or uploaded is not an
install until the wizard completes.

## 10s. Provider credentials leave with the provider plugin (#1468)

A provider plugin's API key is not stored in the plugin's own vault namespace.
The settings page and `POST /admin/providers/:id/verify` write
`provider:<id>/api_key` and `provider:<id>/verified_at` (OAuth providers also
`provider:<id>/oauth_*`) into the three LLM scopes `@idaria/orchestrator`,
`@idaria/verifier` and `@idaria/orchestrator-extras`. Since ADR-0215 the API key
itself is written to the kernel scope (`@idaria/orchestrator`) only (§8); the
purge still covers all three scopes for copies written before. Uninstall's
`vault.purge(pluginId)` never reached them, so the key outlived the plugin and a
reinstall under the same id inherited it without the operator entering one.

On a real uninstall (not a reactivation) the `onUninstall` hook now deletes
every `provider:<id>/<leaf>` key from the three scopes
(`platform/providerCredentialPurge.ts`). The match is exact: one leaf segment
under exactly that id, so `ollama` never touches `ollama-cloud`. Three cases
keep the key (`providerCredentialPurgeBlocker`): a built-in id, bundled or
experimental whatever the feature flag says, because the built-in owns the same
key (#1451); another installed plugin declaring the same `llm_provider.id`,
because the catalog records no owner per entry; and a reactivation, because the
plugin comes back at once. A scope that cannot be read is logged and the others are still
cleaned; the uninstall completes regardless, as for `vault.purge`. Only key
names are logged.

Keys orphaned before this change stay in the vault until removed.
`PATCH /api/v1/admin/runtime/installed/<scope>/secrets` with `delete` now
deletes a `provider:<id>/<leaf>` key from the vault whenever the vault holds it,
even if the scope's manifest does not declare it as a secret field. Before, such
a key was routed to the config branch, the request answered 200, and the secret
stayed. The widening is limited to that namespace on purpose: other undeclared
leaves of a scope (a database URL, say) keep their manifest routing. It is the
same admin surface that already sets and removes those keys via the settings
page, and it touches only the scope named in the path.

Residual: a key save or verify racing the uninstall can write a leaf after the
purge listed that scope; the window is the uninstall itself.

## 10r. Ephemeral run state and the owner-scoped run seams (conductor 0012)

`conductorEphemeralRuns` lets an agent plugin read back, persist working state
for, and cancel the ephemeral (agent-generated) conductor runs it created. Added
after the 2026-10-15 facilitation incident, where a restart wiped the plugin's
in-memory state while the durable run kept ticking.

**Owner guard lives in the SQL.** `listOwnRuns`, `saveRunState` and
`cancelOwnRun` scope every query by `conductor_workflows.created_by_agent`
through the runs → versions → workflows join. A write is ONE owner-guarded
`INSERT…SELECT … ON CONFLICT` that only matches an active, un-reaped,
unexpired, uncancelled run of that agent; a foreign, ended or unknown run is
`saved:false`, never an error that would reveal it exists. There is no
read-then-write window to race.

**The agentId is bound by the kernel, not claimed by the plugin.** The service
is registered through `perCallerService` (`src/index.ts`,
`src/conductor/ephemeralRunsCapability.ts`). For a plugin caller, the three
owner-scoped methods compare the passed `agentId` with the kernel-known plugin
id and refuse a mismatch with the same answer as an unknown run (empty list /
`saved:false` / `not_found`), logging the attempt. Core's own resolution
(`KERNEL_SERVICE_CALLER`) gets the unscoped service. `createEphemeralRun` and
`poke` stay pass-through for compatibility: a create only spends quota under
the named id, and a mismatching create is logged. `poke` still takes a bare
run id (pre-existing; it can only fire a timer early).

**Cancel surface.** `cancelOwnRun` re-checks ownership, then calls
`executor.cancelRun(runId, 'agent:<id>')`: a waiting run is finalized at once,
which triggers the ephemeral reap; a running run stops at the next step
boundary. Every outcome is logged with agent, run and reason.

**State retention.** `conductor_ephemeral_run_state` holds plugin working
memory, not audit trace: at most 16 KiB per run (schema CHECK, mirrored at the
boundary; U+0000 rejected), purged in the same statement that reaps the
workflow (`markReaped`). A write that races the reap waits on the workflow
row lock (`FOR SHARE OF w`) and re-checks `reaped_at`; the one interleaving a
lock cannot close (a write committing after the purge's snapshot) is swept by
`purgeReapedRunState` on every reaper tick. The FK cascades if a run row is
ever hard-deleted. The Facilitator's snapshot carries phase, progress, nudge
count, role key and channel type — deliberately no inviter identity.

**Logs.** Caller-controlled text (agentId, cancel reason, error messages) has
control characters replaced and its length capped before it reaches a log
line; agentId is limited to 256 characters at the boundary.

**Webhooks and the run context (resolved by #1707).** The facilitation start
payload includes `conversationId` and an optional `deadline`, and `run.context`
used to go out in conductor run webhooks like every other context key — every
subscriber to conductor run events saw the conversation ids of facilitations.
Since #1707 (§7d) the context is opt-in per subscription and off by default, so
a subscription only sees them if an operator deliberately switched that on for
it.

## 10t. Decision model and MCP reads on the fast path (2026-11-03)

**Decision model egress.** A `decisionModel@1` provider (TypeSafe Jev via
`@idaria/decision-jev`) is an external service. The fast path sends it only
the turn message AFTER the per-turn privacy run, plus fixed text (tool
purposes, stored literal-stripped examples). It never sees rows or tool
results and never runs a tool: it only chooses among options the kernel
built. Every answer passes `normalizeDecisionChoice` (known option, finite
confidence); anything else falls back to the LLM router.

**Direct plans fail closed.** A learned plan replayed without the planner
could answer a narrower question with a broader result. It runs only when a
Privacy Shield is running and masked nothing in the message, the question has
no digit, the turn is no follow-up, the plan has no placeholder and no top-N,
and the decision is ≥ 0.85 confident. Without a shield there is no direct plan.

**`readOnlyHint` is untrusted.** MCP tool annotations are hints (MCP spec).
A hinted tool becomes fast-path plannable only when its name agrees as well:
read verb at the start or end of the tool's own name, no write verb anywhere
(camelCase-aware), and the native name was not cut at 64 characters (a cut
can drop the verb). Write-capable plugin tools stay excluded as before.

**MCP calls outside `dispatchTool`.** The fast path runs an MCP read through
`Orchestrator.invokeFastPathMcpTool`, which repeats the per-call checks of
`dispatchToolInner` (same instance's tool, still offered, plugin ready and
granted) and refuses without an attributable caller (`mcpUserKey` in the
turn scope). The McpManager policy guard and audit row still apply. Rows go
to the user only, never to a model.

## 10u. Provider keys for the standalone canvas plugin

`@idaria/ui-orchestrator` (the canvas Tier-2 orchestrator) makes its own
`ctx.llm` calls but has no provider-key setup field, so the boot copies the
orchestrator's provider keys into its vault scope
(`mirrorProviderKeysToUiOrchestrator`, `src/plugins/bootstrap.ts`) — a
vault-to-vault copy, no plaintext leaves the kernel.

While the plugin was bundled under `middleware/packages/`, an upload claiming
its id was refused at ingest (`packageUploadService.ts`, bundled-id collision),
so the scope the keys went into could only ever belong to the shipped code. The
plugin now lives in its own repository (`byte5ai/idaria-ui-support`) and is
installed from the Hub or as a ZIP, so nothing reserves the id any more. The
mirror therefore runs only when the installed registry holds the id: keys are
never pre-seeded into the scope of a plugin the operator has not installed.
The built-in `@idaria/fast-path` target is unchanged.

Residual: the mirror runs at boot, so a freshly installed canvas plugin gets its
keys on the next restart, and whoever the operator installs under that id
receives them — the same trust any installed plugin gets for its own scope.
Pinned by `middleware/test/uiOrchestratorKeyMirror.test.ts`.

The canvas channel (`@idaria/ui-channel`) and the canvas protocol
(`@idaria/canvas-core`) moved to the same repository, so their ids are not
reserved either. Neither receives mirrored keys. The canvas WebSocket stays a
kernel route: `WebSocketRegistry` authenticates every upgrade (session,
whitelist, per-frame session check) before the channel's handler sees the
socket, whoever installed the package under that id; without the channel the
upgrade on `/idaria-ui/canvas` is a raw 404. Pairing discovery
(`/.well-known/idaria-ui`) keeps advertising that path either way.

## 10z. One agent speaks: routing, speaker, identity guard (spec 2042, #2045 #2046 #2055 #1880)

**Routing never hands a turn to a broader agent.** Before #2055 a binding to a
disabled agent, an unknown channel key or an unbound conversation reached the
fallback agent, which typically held every installed plugin: a quiet privilege
escalation. Routing is now deterministic and closed: the addressed, selected,
bound or default-table agent answers, or nobody does and the sender gets a
`system` notice naming the agent. There is no fallback agent. Only
`status = 'enabled'` agents are addressable; availability (who, which
channels) is checked before every turn, also for explicit addressing; a fresh
agent is available to nobody. A purge of a deleted agent is refused while a
default-agent entry still names it (`ON DELETE RESTRICT`); users' selections
of it go with the purge.

**Room access (ADR-0389).** One deliberate widening of availability: a person
who may use an agent by its own availability and adds the agent's own bot to a
room gives the agent to the people on that room's complete roster, in that
room only (`conversation_room_access`, migration 0135). It fails closed: an
inviter the kernel cannot identify by e-mail, a roster that is partial,
unknown, missing or slower than the kernel's bound, a person without an
e-mail, a person's own chat, `bot_present` and member bots the kernel brought
in give nobody anything. There is no size limit (owner decision); the audit
`agent.room_access` and the operator list carry the counts. Every row names
its giver, and the router counts it only while the giver may still use the
agent by its **own** availability, read on every turn; room access is never
read to decide who may give, so it cannot be handed on. It counts only for a
turn routed in that room and only for the matches a person chooses (own bot,
explicit address, selection) and for a binding of that room, never for a
default entry. An operator who binds a conversation gives its roster the agent
the same way (item 12), only when the operator may use the agent by its own
availability, and a binding's access counts only while the binding still
names the agent. People
added later are covered only when the channel names an entitled adder
(`MembersAddedEvent.addedBy`); until then they keep the lead from asking its
team in that room (ADR-0387). Accepted residual: an invitation reaches
everything the agent's team reaches, HR data included, for everyone in the
room, guests too, without the broad-reach confirmation; no per-agent switch
yet.

`chatAgent@1` is not a way around routing either: with a registry it answers
every non-canvas turn with the `no_agent` notice, so a channel that falls back
to it after a refusal (the shipped Teams plugin does) never reaches the
instance's default agent. The canvas still runs on the instance's default
agent until it dispatches per agent (#2059). Availability lists only named
people (`user:<id>`) for now; groups are refused at save time until routing
resolves role membership.

**Speaker is structural.** Every answer carries the speaker the harness stamped
from routing (`withSpeaker` around every agent bundle); no model output can set
it.

**Identity guard (textual, fail-closed).** Every `prose` emission passes
`identityGuard/` before publication, independent of the fact verifier's
settings: a deterministic layer against all agents' names and aliases and
claims to be human, then a model layer on the masked text (values the privacy
shield restored are masked again) for text that mentions a colleague or
introduces someone. A judge error, timeout (8 s) or missing judge withholds the
text. A text over 8,000 characters is judged in overlapping windows of 8,000
characters, in parallel; one BLOCK or one window without a verdict withholds it,
and more than 8 windows (about 50,000 characters) get no verdict (ADR-0383).
Streaming releases complete sentences only, each checked with all text
so far. The guard is a strong guard with test-defined coverage, not a proof
(ADR-0013).

What the deterministic layer settles without a model, so a plain "who are
you?" answer is the same every time: an introduction by one of the agent's
own names, matched as a whole name of any length ("Ich bin Dark Clippy", not
"Dark Mira" or "Dark Clippy-Hans"), and the AI disclosure every agent owes
("Ich bin eine KI", "I'm an AI assistant"). Identity talk still goes to the
judge when the sentence it is in or the next one carries a negation or a word
about being human or real ("I'm an AI? Ha, I'm actually a real person.",
"Me, a bot? Never."), and "bin ich <Name>" is an introduction like "ich bin
<Name>". The judge's verdict is the first word of its reply (markup aside, an
explanation after it allowed); a reply that does not open with PASS or BLOCK
is no verdict and withholds the text as `unavailable`, never as a pass. The
operator log line of an unavailable guard names the cause and the error.

## 10za. Execution scopes bound closings and the deadline wait (#2090, ADR-0030)

An archetype plugin's actions are authorized from execution scopes (§0 of spec 2043). Three
rules are the kernel's, not the plugin's bookkeeping:

- **A closing never moderates.** A `closing` scope authorizes only `CLOSING_SCOPE_PURPOSES`
  (essential messages, protocol dispatch, consent, status, stop, invitations, checks);
  `moderation`, `handshake`, `link` and `reminder` are refused, model turns included.
- **A closing ends 30 days after its event.** `eventAt` sets the base of the absolute limit;
  an event in the future is refused, an earlier one only shortens the limit. This guards
  against a plugin that opens its closing late (restart, retried send); a plugin that omits
  `eventAt` or invents a fresh event id still gets 30 days from the opening. A hostile
  plugin is bounded by the per-process once-index and budgets, not by this rule.
- **The deadline wait is bounded by its closings.** It needs an open `closing` scope of the
  same process, never runs past the latest absolute limit of those, and `authorize` refuses
  (`deadline_passed`) once they have ended, whatever deadline the wait was given.

Private replies: `replyToMessageId` is a channel statement; the plugin binds a reply only to
a private message it sent that very person (outbox row with `target_principal`), so a forged
reference to someone else's message binds nothing.

## 10zb. The ADMIN_TOKEN surface sits before the session gate (2026-11-25)

`/api/admin/*` (memory priming and inspection, `security/screening`, `run-trace`;
`routes/admin.ts`) authenticates with `Authorization: Bearer <ADMIN_TOKEN>`, not
with a session. It used to be mounted after the blanket `/api` session gate
(OB-106) and was not a public path, so every bearer request got the gate's
`401 auth.missing` before the token was compared: the surface was unreachable,
live too.

**What holds now** (`routes/adminTokenMount.ts`, mounted in `index.ts` before
the public-path mount and the `/api` gate):

1. `ADMIN_TOKEN` unset, empty or whitespace → nothing is mounted; `/api/admin/*`
   meets the session gate like any `/api` path.
2. Only a request that **presents** a bearer credential (scheme matched
   case-insensitively) is claimed. Every other request calls `next()` and meets
   the gate unchanged, so the session-authenticated neighbour
   `/api/admin/domains` keeps its own auth.
3. A claimed request is terminal. Wrong token → 401. Right token → served by
   the admin router; a path it does not serve → 404; a handler error → the
   terminal JSON error handler. It never travels on into the session stack, so
   the token opens `/api/admin/*` admin routes only, not `/api/admin/domains`
   and not `/api/v1/admin/*`.
4. Audit-first: each use writes `admin_token.use` (actor `system:admin-token`,
   target `admin-api:<METHOD> <path>`) **before** the route runs; a failed
   write refuses the request with 503. A DB-less boot has no trail and logs
   the use instead. Wrong tokens are logged each time and written as
   `admin_token.refused` at most once a minute. Token and body never reach the
   trail or the log.
5. The compare runs over SHA-256 digests with `timingSafeEqual`, so neither the
   token's content nor its length leaks through timing.
6. Deliberately **not** a `publicPaths` entry: that would wave the whole prefix
   through the gate's `next()`, including when no token is configured.
7. Wrong tokens fill a per-client leaky bucket (`routes/adminTokenThrottle.ts`):
   10 failures, drained one every 6 s. A client with a full bucket gets 429
   with `Retry-After` before its token is compared, the right token included.
   The client is keyed like the password limiter's client layer (§10m):
   `AUTH_LOGIN_CLIENT_ADDRESS` and `AUTH_LOGIN_IPV6_PREFIX`. Only an address a
   trusted proxy vouched for is braked (on Fly `header:Fly-Client-IP`).

**Residual:** the shared TCP peer (`AUTH_LOGIN_CLIENT_ADDRESS=socket`) is never
braked, because one sender would otherwise lock every operator out; a long
random token stays the defence there. Boot says so: with a token set and
`socket`, the middleware warns that wrong tokens are not braked, and warns
again when the token is shorter than 32 characters
(`adminTokenThrottleWarnings`). On a vouched address the brake is the
address's, not the operator's: anyone behind the same public IPv4 (office or
carrier NAT) or IPv6 prefix can fill it with ten wrong bearers and keep it full
with one every 6 s, and the operator's right token then gets 429 too. Unlike
password sign-in (ADR-0109) there is no device cookie as a way out; another
network or a restart is. Accepted for a break-glass surface. The buckets are
in-memory and per process.
A client that sends both a session cookie and an unrelated bearer
header to `/api/admin/domains` is claimed by this mount (401/404). The surface
has no user or whitelist management, so it is not a way out of an
`ADMIN_ALLOWED_EMAILS` lockout.

## 10zc. Channel attachment reads over loopback; fast-lane output in the agent prompt (W15-17, 2026-11-26)

- **`CoreApi.readAttachment`** (ADR-0222). A channel plugin can ask the kernel for an outgoing
  attachment's bytes. The kernel GETs the URL's path from itself over loopback, only when the path
  lies under an operator-granted public prefix (`PublicPathGrantRegistry.resolve`), with no cookie
  or credential, `redirect: 'manual'`, a 15 s deadline and a 25 MiB cap. The owning plugin's router
  still checks the signed, expiring URL. It reaches only what an anonymous internet client could
  reach through the public URL. Residuals: plugin routes under a granted prefix must not trust
  loopback peers (`req.ip`); with `TRUSTED_PROXY_ADDRESSES` containing `loopback` these reads count
  as proxied; any channel plugin can read any plugin's granted paths regardless of its own network
  allowlist.
- **Fast-lane hand-off** (ADR-0265, supersedes ADR-0221). After a miss whose query ran, the call
  (max 12 000 characters of output) is replayed as the agent's first tool round: a `tool_use` with
  the input masked through the turn's prompt map and a `tool_result` produced by `dispatchTool`
  with the handler skipped, so the Privacy Shield interns it like any result of that tool and the
  output never enters a system block. The subscription CLI gets only a data-free note.

## 10zd. Web-chat uploads (#2336, ADR-0310, 2026-11-27)

New surface: `POST /api/chat/uploads` and `DELETE /api/chat/uploads` (behind `requireAuth`,
`middleware/src/routes/chatUploads.ts`), plus `attachments` on `/api/chat` and
`/api/chat/stream`.

- **Who:** a session with an idaria account (`idaria_user_id`, else 401), in a chat the caller
  may use (`chatSessionUse`, ADR-0180, else 404; a new chat whose id is not lower case answers
  400 `non_canonical_id`, ADR-0330). The delete route also needs a ledger row of this account
  and chat for the key, else 404 like a missing one.
- **What is stored:** extension allow-list (recordings, pdf, docx, txt, md, csv, xlsx, png,
  jpg, gif, webp); the content type is the kernel's for the extension, never the browser's.
  The leading bytes must match the extension's signature (`uploadContentMatches`, ADR-0333;
  text types: no NUL byte unless UTF-16), else 415 `chat_upload.content_mismatch`.
  25 MiB per file (multer memory storage, `files: 1`), 100 uploads per account and chat, and at
  most `WEB_CHAT_UPLOADS_PER_ACCOUNT` (default 200) per account across its chats (429
  `chat_upload.account_limit`, ADR-0333).
  The file name is NFC-normalised and reduced to letters, marks, digits and `._ -`, so it
  cannot carry a path or break the model's `[attachments-info]` line.
- **Binding:** the key `web-chat/<chat>/<uuid>/<name>` is bound to the chat at upload
  (ADR-0178) and filed in the `generated_objects` ledger (ADR-0187); if either write fails the
  object is deleted again. A turn accepts a key only with this chat's layout and binding;
  reads keep the binding and audience-floor checks of `read_attachment`.
- **Privacy:** uploads take the channel path: ingest, Privacy Shield masking, and
  prompt-masked transcripts for the turn's own uploads (ADR-0198).

### Residual risks

- The content check is a signature, not a format check (ADR-0333): a valid header with other
  bytes behind it, or any ZIP named `.docx`, passes; the extractors (pdf-parse, mammoth, xlsx,
  vision guard) then fail or refuse it.
- No per-account rate limit: up to 25 MiB per request is held in memory until written. The
  per-chat and per-account counts are read before the write, so parallel uploads can pass each
  cap by the number in flight. The account cap counts files, not bytes (ADR-0333).
- Without Postgres, bindings and ledger rows live in memory; after a restart old uploads are
  unreadable and not deleted with their chat (bucket lifecycle rule remains the backstop).

## 10ze. The credential broker as an agent capability (#2319, ADR-0290, ADR-0355, 2026-11-28)

§10n hardened the broker before any agent could reach it. #2319 makes it reachable, only
through the kernel capability `credentialBroker@1` (`credential_request`, `credential_ask`).

**Who may call.** An agent gets the tools only when an operator granted it at least one named
credential (`agent_credential_grants`, no wildcard; `PUT /api/v1/operator/agents/:slug/credential-grants/:id`,
audited `agent.credential_grant_change`). The grant is read live on every call, so a revoke
stops the next call even while the offer snapshot is stale. The broker is not published as a
service: a plugin cannot reach it outside an agent's turn.

**As whom.** The broker principal is the account the turn speaks for,
`TurnContextValue.accountUserId` (ADR-0355): the session account on a web account turn
(`isWebAccountTurn`; plugins cannot claim the `http` origin, `scopedCoreApi.ts`), the
operator-linked account on a channel turn (ADR-0225), nothing for an unlinked channel identity,
a directory person or an HTTP turn whose user id a client chose. No account → `account_not_linked`.
A principal-shaped field in the tool input → `identity_from_turn`. `callerPrincipalId` (ADR-0032)
is a channel identity and is not used. The account's own `CredentialGrant` (ADR-0102) is still
required: an agent grant never lets one person use another person's grant.

**Only the model's tool loop.** Both tools are registered `modelDispatchOnly`: a plugin's
`ctx.tools.invoke` (which skips the Privacy Shield and the dispatch guards, while the ambient
turn would still name the agent and the person) is refused with `ToolInvokePermissionError`.
A helper (DB sub-agent) is never granted them either (`adaptNativeToolForSubAgent` drops
`modelDispatchOnly` tools): `LocalSubAgent` has no discretion egress check. Each call declares
the discretion system `credential:<name>` of the credential it names (`kernelSystem` as a
function of the input, effect `write`), so `toolSystemOf` gives it the integration egress check
and read labelling of Spec 2042 §5.11: restricted or cross-context labels do not leave through a
request body or an ask purpose, data read through one credential is checked before it leaves
through another, and what a request reads labels the turn. Without a declared readership the
check is as strict as for an undeclared integration; an operator can declare one per credential.

Residual: the subscription-CLI path (`ToolDispatchService`) has no discretion egress check for
any tool. The credential tools are safe there today only because that path sets no
`accountUserId`, so both refuse with `account_not_linked`. Whoever threads the account into the
CLI scope must add the egress check and labelling to `ToolDispatchService` in the same change.

**What the model sees.** Status, `content-type`, `location`, `retry-after` and a body capped
at 32 000 characters, after the broker's scrub (§10n). Every other upstream header is dropped,
`set-cookie` first. The tool result then takes the ordinary dispatch path, so the Privacy Shield
interns it like any tool result (the tools are not on `INTERN_EXEMPT_TOOLS`). A request that left
without a usable answer is reported as `outcome_unknown` with a "do not repeat a write" note,
never as a denial.

**Secrets the scrub cannot see.** A secret, or a `basic-password` password segment, shorter than
`MIN_SCRUBBABLE_SECRET_LENGTH` is refused at use (`secret-too-short`) before anything is sent and
before a `once` grant is consumed. The secret is now read and unsealed before the `once` gate;
both steps are non-mutating.

**Audit.** Every broker decision writes `credential.broker_use` (actor `system:credential-broker`,
target `credential:<id>`, with principal, agent, host, method, pathname, reason, fingerprint and
dropped header names; never the query string, a body or the secret). An `allow` is written before
the secret leaves, as in §10n.

**Asks.** The owner is notified by a `system` direct message in a channel of their account
cluster with a link to the owner-only approve/deny surface; approval itself never happens in chat
(ADR-0102 D2). The purpose is agent text and never goes into the chat notice (no model-written
links or mentions in a `system` message); the owner reads it in the inbox. One open ask per
person and credential bounds notice spam, serialised in-process so parallel tool calls of one
model message cannot each pass the check (a second machine can still race). `valid_minutes`
counts from the approval (`requested_grant_valid_seconds`, migration 0125); a standing ask
without it lasts until revoked. The decision is posted back to the asking conversation once
(`credential_ask_deliveries`, read-and-delete), with no secret and no grant detail; rows whose
ask expired or was resolved elsewhere are swept hourly. Dropped header names in audit rows are
capped (20 names, 64 characters).

**Residual risk.** The fingerprint is unsalted, vendor headers have no per-credential allow-list,
and some secret transformations are not scrubbed (§10n follow-ups). The Privacy Shield is the
second line for those. An approved personal-credential ask mints a grant the broker cannot redeem
yet (#2383). A notice that finds no reachable channel is only logged; the ask waits in the inbox.

## 11. Reviewer checklist

Before merging a PR that touches credentials, prompts, or proxy routes:

Items that name `web-ui/…` files apply to pull requests in `byte5ai/idaria-admin`,
which holds the operator UI since ADR 0364, and to every pin bump of
`admin-ui.json` here.

- [ ] No new strings matching common token shapes
      (`AKIA…`, `ATATT…`, `sk-…`, `pk_…`, JWT-like).
- [ ] No new hostnames pointing at a specific tenant's infrastructure.
- [ ] Any new `setup.fields` of type `secret` are read through the vault
      adapter, not from `process.env` directly.
- [ ] Any new proxy route validates the response shape before returning it
      to the agent (defends against prompt injection from upstream).
- [ ] Any new sub-agent tool is scope-locked at construction time.
- [ ] A graph lookup that starts from an entity handle (`model:id`,
      `system:model:id`) passes the id as `findEntities({ id })` and re-checks
      the returned node's model and id; it never feeds the id to `nameContains`
      and never falls back to a model-wide or name search for that record
      (§7c).
- [ ] A change to either CLI spawn argv keeps the deny gate (`--tools ""`,
      `--disallowedTools`, `--permission-mode dontAsk`, `--setting-sources ""`,
      `--restricted` where the CLI version allows it plus the
      `CLAUDE_CODE_RESTRICTED=1` env twin, `--strict-mcp-config`,
      `--system-prompt`), the empty `cwd`, the env allowlist, and their tests
      (§3a). Both sites build argv from `cliSpawnGate.ts` — a new spawn site
      must use it too, not copy the flags — and pass the resolved CLI version
      into it (OM-85): a new flag that an older CLI may not know needs the same
      version gate, never an unconditional argv entry.
- [ ] A new CLI spawn site resolves its binary through the kernel's
      `resolveCliBin()` rule and probes the version of THAT path, never a bare
      `'claude'` constant (#1085, §3a) — kernel-side via `resolveClaudeCliBin()`,
      inside `@idaria/orchestrator` via an injected resolver. A new
      `createCliSubAgent` call site must pass `resolveCliBinary`; a test in
      `test/cliBinaryResolverGrant.test.ts` fails if it does not. A bare name resolves through PATH, which
      on the shipped image is a different binary from the one the version badge,
      the login flow and the "Install now" button describe — and the mismatch
      surfaces as a silently missing `--restricted`, not as an error.
- [ ] A new CLI version has been run against the deny-list drift guard
      (`cliSpawnGate.test.ts`) **on a machine where that version is installed**,
      and ideally the live probe (`IDARIA_CLI_LIVE_PROBE=1`), before the
      version is rolled out (§3a). The guard skips when no binary is present,
      so ticking this on a machine without the new CLI proves nothing — check
      the test reported the version you are rolling out.
- [ ] No new entry in `auth/publicPaths.ts` unless the route authenticates
      itself, and then only the narrowest regex covering that one route (§10).
- [ ] No new `isPublicPath` exemption in `web-ui/proxy.ts` unless the route
      serves only non-confidential data or authenticates itself; exact match,
      not a prefix, with a case in `web-ui/app/__tests__/proxy.test.ts`. The
      pairing descriptor never gains a secret or session field, and a
      provider list it could not read is a `503`, never `auth.mode: 'none'`
      (§10g).
- [ ] No operator surface is mounted inside a `DEV_ENDPOINTS_ENABLED` block —
      operator routers belong under `/api/v1/admin/*` (§10).
- [ ] A WebSocket route with its own authenticator is registered through
      `WebSocketRegistry.registerKernel` from kernel code only, never exposed on
      `CoreApi`. Plugins always get session-cookie and whitelist auth via
      `CoreApi.registerWebSocket`. The authenticator rejects before the `101`
      (raw 401/403; a throw or missed deadline is a fail-closed 503), and the
      route sets an explicit, bounded `maxPayload` (§10d).
- [ ] A new WebSocket consumer relies on the registry for its session
      lifetime and does not re-implement it: a channel handler caches no
      authorisation beyond its socket, never receives or reconstructs the
      session token, and stops its work in `onClose` (the kernel closes with
      4401 at `exp`, 4403 on revocation and 1013 before the handler runs when
      it cannot trust the upgrade's verdict). A frame that reaches
      `onRefusedMessage` is answered or stops work already running, and never
      starts, reads or changes anything. A new `registerKernel` caller states
      how its own credential's expiry and revocation close its sockets,
      because the registry closes none of them (§10d).
- [ ] A new path that mints or re-mints the session cookie carries
      `auth_time` over (never resets it) and respects the absolute cap; a new
      OIDC provider implements `revalidateSession` or its sessions cannot be
      renewed (§10b).
- [ ] A new path that mints the session cookie stamps `sv` and `uid` from the
      `users` row it verified (a re-mint carries `sv` and `sid` over and takes
      `uid` from the row it re-verified), and a new session consumer decides
      through `evaluateSessionToken` with the `sessions` guard, never
      `verifySession` alone (§10k).
- [ ] A change to a `users` row's credential or status passes
      `revokeSessions: true` in the same `update()` call and announces it via
      `SessionRevocation.announce` (§10k).
- [ ] A new native tool bound to shared/unscoped state (like memory) is routed
      through the caller's scoped accessor in `ctx.tools.invoke`, or denied
      there (§4, #909).
- [ ] A new consumer of `VerifierVerdict` or `VerifierResultSummary` shows
      `verified`, `partial` or `corrected` only when a check settled a claim:
      `hasVerificationEvidence()` for a verdict, `verifierSummaryHasEvidence()`
      for a summary (a contradicted claim for `blocked`, otherwise
      `claimCount - contradictionCount - unverifiedCount > 0`), and green or
      `corrected` only when every claim was confirmed. `skipped`,
      `unavailable` and verdicts whose claims all stayed unconfirmed never map
      to a green badge, and a verifier `reason` stays a closed code (§7c). A
      verdict from the injected pipeline is bound to its claims
      (`bindVerdictToClaims`) before anything acts on it. A summary is
      untrusted input: a gate never reads a missing count as 0 and backs no
      badge with counts that contradict each other.
- [ ] A verifier stage that cannot do its work (a failed LLM call, a model
      response it cannot read, cut off at the token limit or with an entry
      that breaks the schema) never returns an empty or partial result: claim
      extraction rejects, so the pipeline reports `unavailable`, and a
      per-claim checker marks that claim `unverified` with
      `cause: 'check_failed'`. A claim the pipeline does not check stays in
      the verdict as `not_checked` instead of being dropped. None of these may
      look like "nothing to check" or "fully checked" (§7c).
- [ ] A verifier stage that reads only part of its input by design (a text
      window, a limit on how many claims a model may list) reports what it
      left out, and the pipeline keeps it in the verdict as `not_checked`. A
      prompt never tells a model to stop at a limit unless a list that
      reaches the limit is recorded as possibly incomplete. A guard that
      keeps model output from the checkers (the verbatim guard) reports what
      it kept out as a gap instead of dropping it, and matches the whole
      claim: a claim's text is never cut to a length before the guard or a
      check sees it, and a claim too long to check is a gap, not a shortened
      claim. A model response is read in full — every tool call, not the
      first one (§7c).
- [ ] A new `ChatAgent` wrapper or stream consumer releases nothing of an
      `enforce`-mode turn before the verdict: no `text_delta`, tool output,
      surface or `done` — nor content the wrapper adds itself (like the
      canvas skeleton) while its base declares `holdsContentUntilVerdict`.
      An event type added to the live allowlist (`passesBeforeVerdict`)
      carries no model or tool output, and a verdict other than `approved` or
      `skipped` with `no_trigger` / `no_claims` withholds the answer. A
      released turn's text is the text of its `done.answer`, never the deltas
      the model streamed. A new exemption from verification
      (`releasesWithoutVerification`) is limited to turns whose answer states
      no fact; the existing card exemptions already release the answer a
      card rides on unchecked (§7c), so they are not a precedent to widen.
      An answer the verifier may not see — `answerSource: "privacy-render"`,
      or behind a shield a pass that handed over no privacy view — is never
      passed to the verifier pipeline (`verifierGate`); `enforce` withholds
      it. A turn
      marked `answerSource: "verifier-blocked"` is a withheld answer: its
      `answer` is the notice, and nothing of the original answer reaches the
      client (§7c).

- [ ] A change to `CredentialBroker` dispatch keeps `redirect: 'manual'`,
      the timeout signal, the streaming byte cap, the response scrub and the
      caller-header allow-list, and a new allow-list entry is not an `x-*`
      override header (§10n).
- [ ] A change to how `CredentialBroker` builds the outbound URL matches
      `pathPrefixes` on the same path fetch sends (`resolveWirePath`), not
      on a string-level normalisation of the caller's input (§10n).
- [ ] An admin route takes the caller identity from
      `req.session.idaria_user_id`, never from the body or the query string,
      and rejects a client-supplied identity field instead of ignoring it
      (§10c, #778).
- [ ] A page or route that navigates to a caller-supplied `return`/`next`
      value passes it through `sanitiseReturnPath` first — in the web UI the
      helper in `web-ui/app/_lib/returnPath.ts`, server-side the one in
      `middleware/src/routes/auth.ts` (exactly one leading `/`, no C0/DEL)
      before the value is appended to `publicBaseUrl`. Appending an unchecked
      value to the bare origin can change the host (§10e). Server-supplied
      absolute targets such as IdP logout URLs are a separate boundary and not
      covered by this.
- [ ] The repository variable `AUDIT_ALLOW_REGISTRY_OUTAGE` is unset. It lets
      the required `audit (high+critical block)` check pass **without** an
      audit result while the npm registry is down; it is an admin-only bypass
      for a confirmed upstream outage and must be removed as soon as the
      registry answers again. A PR merged while it was set has no dependency
      audit and needs one re-run afterwards.
- [ ] A compose change keeps `/var/run/docker.sock` on `docker-socket-proxy`
      only, attaches nothing but `updater` to `idaria-control`, and leaves
      that network `internal` with `inhibit_ipv4` set. A proxy image bump
      re-audits the full flag list. `composeUpdateOverlay.test.ts` stays
      green (§10f).
- [ ] An updater change that reads an answer the middleware writes does not
      follow redirects from it, as the health probe does not
      (`health.test.mjs`, §10f).
- [ ] A new `docker run` (or `docker update`) for agent code takes its limit
      flags from `dockerResourceLimitArgs()` in `@idaria/sandbox`, never its
      own copy, and offers no way to switch a limit off. A new limit field
      gets a range in `SANDBOX_RESOURCE_LIMIT_BOUNDS` that excludes every
      value Docker would apply as no limit, checked on a real daemon (§3b).
      A container that runs agent code runs nothing until
      `resourceLimitsNotInForce()` finds every limit in force on its
      `docker inspect`, as `DockerSandboxBackend` does (§3b).
- [ ] A new surface that has to be framed lives under `/p/*` or `/bot-api/*`
      and sets its own `frame-ancestors`. The exemption in
      `web-ui/app/_lib/securityHeaders.ts` is not widened, and the operator-UI
      headers are not moved into `next.config.ts` `headers()` (§10h).
- [ ] A change to `desktop/src/secrets.ts` or its `secretsBlob.ts` /
      `secretsStore.ts` core keeps the ENOENT-only creation rule and the
      backup + temp file + rename write (§8a): a read, decrypt, parse or shape
      failure throws `SecretsUnreadableError` and never regenerates keys, a
      key is cached only after its write succeeded, and neither the error's
      reason nor its `cause` quotes the file's content.
- [ ] A change to the desktop's embedded Postgres (`desktop/src/embeddedDb.ts`,
      `embeddedDbAuth.ts`, `embeddedDbOwnership.ts`, `embeddedDbEngine.ts`,
      `embeddedDbEndpoint.ts`) never writes a `trust` rule
      or rewrites pg_hba.conf while the server runs (password repairs go through
      single-user mode), keeps the kernel's `DATABASE_URL` on the non-superuser
      `idaria_kernel`, keeps the bootstrap password inside the shell, pins the
      shell's `search_path` (system catalogs first) on every maintenance
      connection and schema-qualifies the ownership transfer, and keeps the
      fail-closed verification (wrong password refused for both roles, the
      kernel role unprivileged and a member of no role) with its tests. The
      shell's connections stay SCRAM-only (`scramOnlyConnect.ts`), the kernel
      keeps `IDARIA_DB_REQUIRE_SCRAM=1` and every new kernel pool takes
      `scramOnlyPoolOptions()`, a database exit stops the kernel before a
      database starts again, readiness
      sends no credentials and never counts an authentication error as "up",
      the superuser login checks `data_directory` before a kernel password goes
      out, and on macOS and Linux the server stays off TCP, its socket in an
      owner-only directory outside the data folder (§8b).
- [ ] A new desktop IPC channel is registered through `guardedHandle` /
      `guardedOn` with an explicit surface, never bare `ipcMain`. The `app`
      surface (the web UI and every plugin iframe in it) gets no method that
      returns or writes a secret. A new bundled page is classified in
      `bridgeSurface.ts` and checked by path in `ipcSender.ts` instead of
      widening the wizard surface. A new window or session stays covered by
      the `web-contents-created` guards, including the session's
      `openExternal` refusal (§10i).
- [ ] A new desktop wizard control changes what the supervisor hands the
      kernel (`capabilityKernelEnv`), the kernel reports on `/health` whether
      it took, and a test pins the wiring. Never a stored-but-unread
      preference (§10j).
- [ ] A store that maps caller-supplied keys onto the filesystem derives the
      path from a digest of the key, never from the key's text (§10j).
- [ ] A path that creates an install's first principal goes through
      `UserStore.createFirstAdmin` (one transaction, table lock, count under
      the lock), never count-then-INSERT. A route that decides whether setup
      is open uses `resolveSetupState`, the predicate `/providers` reports.
      Anything that skips the setup token keys on boot configuration (the
      desktop flag plus a loopback bind), never on a request header or
      `PUBLIC_BASE_URL` (§10l).
- [ ] A kernel service a channel can call takes its principal as an explicit
      argument and refuses when it is missing or blank. It never falls back
      to `{ kind: 'operator' }`, nor to a turn context the call did not run
      in. Cross-tenant routine scope has one producer, the
      `requireAuth`-gated operator router, and `routineOperatorScope.test.ts`
      fails on a second (§3, #1025/#1029).
- [ ] Any public route that checks a password or another guessable secret
      runs through the sign-in limiter (`loginRateLimiter`, §10m), and any
      argon2 work reachable without a session takes a global slot
      (`acquireSlot()`). A client key comes from `clientAddressFor`, never
      from `req.ip`, and a key it marks `shared` (the TCP peer) is never
      braked as if it were one client. A per-account limit keys the
      account at least as coarsely as the users table matches it
      (`loginAccountKey`), never by a JavaScript lower-case of the typed
      value. Anything that earns a browser its own sign-in budget, like the
      device cookie, is bound to the account the sign-in verified (its
      stored address, never the typed one) and to the credentials that
      sign-in checked (never ones read after the check), is issued only by
      a sign-in that proved the password, at most once per sign-in, and
      shares one budget per account however many of it a client holds.
- [ ] A new model call made after `runTurn` / `chatStream` produced the
      answer (verifier stages, extractors, judges, any post-turn pass) sends
      only what the `PrivacyEgressContinuation` view of the pass whose answer
      it checks holds or returns (the pass's recorded wire view, a
      projection) — never the caller's own input (it may still be an MCP
      input-card envelope) and never text handed to a bare `LlmProvider` —
      and that pass's `finalize` runs after the call, exactly once, also on
      the error path (§6e). A new finalize site in
      the orchestrator hands over when the turn was held. An item such a
      request asks the model to cite (an evidence snippet) is named by a
      handle minted for that request and resolved server-side, never by its
      record or node id (§6e).
- [ ] A new tool-dispatch seam that hands a result to a model opens an
      `McpAuthPromptMint` around the dispatch, decides with
      `isGuardedControlFlowResult(result, mint)`, routes that text through
      `guardControlFlowResult` with the same mint, and never forwards a
      thrown handler exception's message (`withholdThrownToolError`); see
      `toolErrorRedaction.ts` and `mcp/mcpAuthPromptMint.ts` (§6c). No seam
      passes a result because of its prefix alone. A new tool wrapper that
      catches an exception returns `toolErrorFromException(...)`, not
      `Error: ${err.message}`; only text the wrapper authors itself may reach
      the model, and the seam still redacts it. A typed error's message
      counts as authored only when nothing foreign is folded into it: a
      caught exception goes on `cause`, an upstream response body on a
      separate field, and the wrapper builds its result from typed fields
      (status, provider id), not from the message.
- [ ] A host that runs tool handlers outside a chat turn makes its privacy
      handle the ambient `turnContext.privacyHandle` while a handler runs
      (`runHandlerInPrivacyScope`, as `ToolDispatchService` does), so nothing
      beneath the handler — a sub-agent's model loop above all — calls a model
      without the guard; a host that requires masking runs no handler without
      a handle (`requirePrivacyHandle`). A new `turnContext.run(...)` re-scope
      on that path carries `privacyHandle` over (§6c).
- [ ] A new cell or value path in `@idaria/plugin-office` stores no
      caller-supplied formula result (formula cells are `{ formula }` only),
      passes no caller-supplied object to exceljs, header included (exceljs
      reads any object by its shape, §5a; a formula cell is rebuilt as
      `{ formula }`; `office-cell-values.test.ts` pins it), and runs every
      formula through the formula policy (`formulaPolicy.ts`, §5a:
      `assertFormulaStaysInWorkbook` for a cell,
      `assertComputedColumnStaysInWorkbook` for a template). A function added
      to `formulaFunctions.ts` has been checked to compute only over the
      workbook. An exceljs upgrade re-checks which characters its XML encoder
      changes against `formulaText.ts`. `office-formulas.test.ts` pins all of it, with rejected-formula
      rows for every refused function family and reference form.
- [ ] A new directory with its own `package.json` + `package-lock.json` is a
      leg of the `audit (high+critical block)` matrix and has an npm block in
      `.github/dependabot.yml` (§4a). `audit-scope.test.mjs` catches a missing
      matrix leg; the Dependabot block is on the reviewer. Its `(<dir>)`
      status context becomes a required check on `main` after the merge, not
      before: an admin adds it only once the PR that adds the leg is on
      `main`, because a required context that never reports blocks every open
      PR. The PR records that admin step as an open point (handoff §13).
- [ ] An Electron major bump in `desktop/` moves `@types/node` to Electron's
      embedded Node major in the same PR. Before it merges, a `desktop-apps.yml`
      dispatch build of the PR branch (throwaway tag) has passed on all four
      targets, including "Verify native modules load under the Electron ABI"
      and afterPack's checks of the packaged runtime and the macOS update floor
      (§4a): a push to `main` releases through that same workflow. That build
      has also passed `desktop-upgrade-smoke.yml` (`desktop/README.md`): a fresh
      install and an install over the latest release on macOS, Windows and
      Linux, with `secrets.enc` left byte-identical. The new runtime's
      `safeStorage` has to decrypt the vault key, and a runtime that cannot must
      stop the app, never re-key it. A build is never tried on real data: one
      installed by hand takes no pre-update snapshot (only the updater's
      install preflight does), and its kernel migrations run forward-only.
- [ ] A sentence in the README, `docs/architecture.md`, this document or
      `CITATION.cff` that promises a security property names the control that
      enforces it and that control's default. Words like "signed", "verified",
      "never" and "every" stand only where a check runs on the default path, and
      an opt-in control (`verifier_enabled`, `mask_user_prompt`,
      `human.strictApproval`) is called opt-in (§3a, §4, §6d, §7a,
      `docs/ai-act-transparency.md` §6). A limit the code puts on such a
      property, like an exemption list, a fail-open branch, a replayed chat
      history or a best-effort write, is named where the property is claimed
      (§6f, §7b), and a tool added to `INTERN_EXEMPT_TOOLS` is listed in §6f.
      A claim about what the shield keeps from the model names the model
      requests it masks and the setting each one needs, the memory jobs'
      stored text among them, and then says that every other model call
      sends its text as it is, naming the in-tree ones: the inbound security
      screener, turn scoring, `ctx.llm` calls, images and embeddings (§6f).
      A claim that tool
      errors are redacted or withheld names the tools it skips, bypassed ones
      (§6c residuals, §6f), and a claim that prompt masking
      fails closed says that a failed C1 detector falls back to C0 for the
      rest of the turn (§6f). A claim about the org clamp says that it
      changes the mode selection only, the MCP-to-knowledge-graph ingestion
      included (§6f). A claim about
      what the verifier checks names its trigger patterns and the answers
      `enforce` delivers unchecked, an input-card turn's rendered answer
      included, and those it delivers with the "could not be confirmed
      automatically" disclaimer (§7c).
      A claim that a call runs once names the scope the code gives it: one
      request for the verifier's replay ledger, one process and the cache
      window for an idempotency key (§4, §7c).
      `test/docsClaimsGuard.test.ts` keeps the retired claims out and ties the
      defaults and limits the README names to the code; a new public claim
      that rests on a default gets a line there.

- [ ] A new seam that runs a tool handler asks the request's
      `turnContext.toolReplayLedger` before the handler runs and reports the
      outcome after it, the way `Orchestrator.dispatchToolDeadlined`,
      `LocalSubAgent.dispatch` and `ToolDispatchService.invoke` do: replay a
      recorded outcome, refuse a repeat or a miss with the kernel's notice,
      record only what the turn used, and run the handler through
      `runHandlerAtMostOnce` so nothing beneath it is re-sent while a request
      ledger is bound. A seam that interns fails closed when interning throws
      (`internFailedNotice`), never forwards the raw result. It reports
      `readOnly` only for a tool it KNOWS cannot change data — never because
      `writeCapabilities` is missing.
      A new `turnContext.run(...)` re-scope around a handler spreads the
      current context (`{ ...ctx }`), so the ledger survives (§7c). Work that
      outlives the turn — a detached runner, a timer — must NOT keep the
      request's ledger: it starts under `runDetachedFromRequestLedger`.
- [ ] A new caller that re-enters a turn (another sample, another retry)
      binds a `ToolReplayLedger` to the request's own input object before the
      first run (`bindToolReplayLedger` refuses an input that carries another
      ledger), logs a re-entry that threw by error class and closed code
      (`reentryFailureLine`), never by its message, calls
      `beginReentry()` and re-binds before every re-entry (keeping the pass
      number it returns), treats `ToolReplayAbortError` as "keep the first
      answer", commits `ledger.turnRecord` for the pass it delivers — on
      every exit path, the first pass when it delivers nothing — commits
      `ledger.receipts` once and releases the binding when the request is
      over (`verifierReentry.ts`). A re-entry without a ledger runs every tool
      again; a request that never commits its record loses its session-log
      row.
- [ ] A new place that writes a turn's record (session-log row, fact
      extraction, auto-promotion, `onAfterTurn`) goes through
      `TurnRecordWriter` (`recordRow`, `offerRow`) and
      `Orchestrator.afterTurn`, so a pass a verifier may re-enter offers it
      instead of writing it (commit-on-delivery, §7c); a signal that must
      follow the request's `onAfterTurn` waits for the commit
      (`afterRequestRecord`).
- [ ] A new turn step outside tool dispatch that changes data (like the
      upload import in `ingestAttachments`) runs once per request: a verifier
      re-entry gets the first run's outcome from the request's ledger
      (`ToolReplayLedger.ingestAttachmentsOnce`) or is abandoned — it never
      performs the step a second time (§7c).
- [ ] Text a caller hands a turn for its system prompt (`extraSystemHint`)
      reaches the model only through `wireExtraSystemHint`, which masks it
      through the turn's prompt map and fails closed. A correction hint or
      any other text built from a verifier verdict carries the claims only —
      never `truth`, `detail` or other evidence the verifier fetched with its
      own access (§7c).

- [ ] An LLM judge or classifier output that references an input item by id
      resolves that id deterministically against the concrete input set of
      that call. An unknown id yields the conservative verdict, never a
      fallback derived from the claim itself (§7c).
- [ ] A new path that opens an MCP connection or fetches an operator-configured
      MCP URL goes through the connect-time guard, so it applies the operator
      outbound rule and refuses stdio while `MCP_STDIO_ENABLED=false`; a check
      on save alone does not cover rows that already exist (§10p).
- [ ] A plugin tool throws `ToolRefusalError` only when it carried nothing
      out, with a message it wrote itself that holds no record, response body
      or upstream error text (§6c).

---

*Last reviewed: 2026-10 (§10q: plugin registry changes are audited, never with the token, and an emptied registry list is not re-seeded (#1483, #1487); §10q added: the admin audit trail — one actor rule (`users.id` from the session's `uid` claim), a read route behind `requireAuth`, plugin grant changes recorded with before/after, and failed password sign-ins recorded per account and client per minute (§10m); §10p added: operator MCP registry URLs and manual `http`/`sse` endpoints refuse link-local and cloud-metadata targets on save and on every connect, private and loopback stay allowed, the DNS check is not pinned to the connection, and `MCP_STDIO_ENABLED` switches stdio servers off; §6c: a `ToolRefusalError` or a kernel `ctx.http` permission error reaches the model as a refusal notice through the returned-error redactor; §10o added: the request trust boundary — `trust proxy` is an operator-named list of proxy ADDRESSES, empty by default, and a hop count is refused at boot because Express counts the immediate peer as a trusted hop; `requestIsSecure` reads `req.secure` instead of a raw `X-Forwarded-Proto`, `PUBLIC_SCHEME` is the operator's one answer for a TLS proxy that sets no header — governing the cookie flags and the pairing descriptor's scheme alike, since a `ws://` URL on an HTTPS page is blocked as mixed content — and the web-ui proxy DECLARES its `X-Forwarded-Proto` rather than relaying or deriving it, a Route Handler having no way to observe its own TLS; §10m: the login-device cookie's `Secure` claim names its control and that control's default; §6f: the org clamp covers MCP-to-knowledge-graph ingestion, and intern-exempt tools' errors are redacted or withheld like any tool's; §6c: positional record dumps and personal `key=value` pairs are withheld whole; §6f: the memory jobs mask the stored text they send to their model whatever `mask_user_prompt` says, in a turn through its handle and outside one through `openStoredTextScope`, and masking embeddings stays open; §4a added: npm dependency audit scope and the desktop runtime; §7c: answer-verifier verdicts and badges are evidence-bound — a run that checked nothing is `skipped` or `unavailable`, never `approved`, and an answer checked only in part is never `approved`; `enforce` holds every content event until the verdict, withholds an answer with a refuted claim or one it could not check (the verifier could not run, every check failed, or Privacy Shield kept the answer from it), and releases one it could not fully confirm with a disclaimer; extraction, its verbatim guard and the trigger read the answer without its `[ref:…]` markers, and a marker's record handle pins the claims it cites; the evidence judge counts a verdict only with a citation its request printed, and an entity handle with an id resolves exactly its record; a verifier re-entry replays the first run's tool results through a per-request ledger and executes no write, no transport re-sends a call below the bound ledger and a result the shield cannot intern is withheld at every seam, reuses the first run's upload ingestion instead of importing the uploads again, and gets a correction hint that is masked like the user's message and carries no verifier evidence, the `enforce` stream retries a contradiction, a request has one receipt row and one session-log row — the delivered pass's, written once the verifier decided — a detached task runner keeps out of the request's ledger, and no loop repeats a call whose outcome is unknown; §10e added: same-origin return paths; §10f added: self-update control plane, #432; §10g added: the operator front's login gate and its public allowlist; §3b and §10h added: sandbox container limits, operator UI headers and the web-ui image user; §8a added: desktop secret custody; §8b added: embedded Postgres authentication, hardened so a kernel-owned database cannot redirect the shell's superuser sessions; §10i added: desktop renderer trust boundary; §10j added: desktop wizard switches; §10k added: server-side session revocation; §10l added: first-user setup; §10m added: password sign-in rate limiting, its device cookies and its account key; §6e added: the answer verifier's model requests run under the turn's privacy view, and the receipt is finalised after them — per pass, for every resample and retry, with one receipt row per request — owned by its earliest pass with a receipt — that also keeps the receipt of a pass that threw or was cut off (in a stream's prelude too), and a claim that does not map back onto the shown answer is a coverage gap; §6c rewritten: tool errors withheld or redacted at every dispatch seam; the MCP connect prompt passes on per-dispatch provenance, not on its prefix; the public MCP endpoint's privacy gate covers a domain tool's sub-agent, with the guarantee stated per entry point; typed web-search and Kroki errors keep upstream text off their messages, and the provider pairing names privacy guard 0.6.0; keyword-field, Go-style and Postgres detail-line record dumps are withheld whole, and a sub-agent refuses an identical repeat of a call that ended in an exception; §5a added: office formula cells; §4 rewritten: plugin integrity is SHA-256 pinning with no publisher signature, where idaria itself runs npm, and write confirmation is a connector feature; §11: a public security claim names its control and that control's default; §6f added: what reaches the model unmasked under `guarded` (intern-exempt tools, operator bypass, control flow, prompt text); §7b: appending a receipt is best-effort, and the chain cannot show one that was never written; §11: a claim names the limits the code puts on it; §4: registry downloads are pinned to host and port, not scheme, manifest permissions gate the `PluginContext` accessors and sandbox no Node API, unbundled dependencies resolve from the image, Builder previews run the npm-installed template in-process, and an idempotency key on the public MCP endpoint is process-local deduplication with a cache window; §6f: the per-MCP-server bypass, a failed interning withheld at every seam, and a channel's replayed history carrying rendered real values; §7b: a turn that throws or ends before `done` keeps its receipt; §7c: the verifier is named opt-in, with `shadow` as its default mode; §11: a run-once claim names its scope; §6f: images, the model calls plugins make through `ctx.llm` and the memory jobs' requests reach the provider unmasked, with prompt masking on or off; §7c: the trigger patterns decide whether an answer is checked, `enforce` delivers an answer none of them matched unchecked, and a contradiction gets at most one correction retry; §11: a shield or verifier claim names what passes outside it; §6f restructured: the requests the shield masks and the setting each needs, then every model call outside it, the inbound security screener, turn scoring and embeddings included, and the org clamp does not reach MCP-to-knowledge-graph ingestion; §7c: an input-card turn releases a rendered answer unchecked, the trigger patterns are regular-expression matches over the whole answer, and a re-entry runs a shielded sub-agent again with its calls replayed; §4: 1,000 records is the idempotency store's eviction target; §6f: tool errors are redacted or withheld only for tools that are neither intern-exempt nor bypassed, prompt masking blocks a request only when the C0 baseline fails, a failed C1 detector leaves the rest of the turn on C0, and restoring real values is best-effort; §6c: the bypass residual covers bypassed tools and MCP servers; §11: a tool-error or fail-closed claim names what it skips).*
