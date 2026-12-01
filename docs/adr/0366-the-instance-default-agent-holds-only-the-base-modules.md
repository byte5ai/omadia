# 0366 — The instance default agent holds only the base modules; every further capability is an explicit grant

## Status

Proposed

- **Date:** 2026-12-01
- **Deciders:** Owner (byte5)
- **Supersedes:** in part [ADR-0016](0016-least-privilege-and-the-agent-envelope.md) (the
  rule that an agent with broad grants may become the default after a confirmation)

## Context and Problem Statement

The instance default agent (formerly "Standard Orchestrator", see `docs/terminology.md`)
answers every turn that has no agent of its own: unaddressed messages, the canvas
(`canvasChatAgent`, `agentToolInvoker`), unbound channel keys, routines created before
routines migration `0005`, and the shared `chatAgent@1` (`createScopedChatAgent`). Whoever
reaches the instance reaches this agent.

ADR-0016 made plugin grants explicit, but two paths still give the default agent, and every
other standard agent, more than it was granted:

- **Kernel-registered tools are ungated.** `Orchestrator.isPluginGranted` treats a tool
  without an owning plugin as "not governed by the grant model". That covers `execute`
  (sandbox code), `publish` / `publish_rollback`, the process-memory tools
  (`write_process`, `edit_process`, `query_processes`, `run_stored_process`),
  `manage_routine`, the trigger tools and `deliver_data`, `transcribe_recording`,
  `book_meeting` / `find_free_slots` and `request_self_extension`. Only the credential
  broker is already a granted capability ([ADR-0290](0290-credential-broker-reaches-agents-only-as-a-granted-capability.md)).
- **A boot without a registry is ungated.** Without Postgres the legacy `chatAgent@1`
  bundle has no grant set, so it offers every plugin's and every kernel tool.

ADR-0016 also lets an operator make an agent with all-system access the default after a
confirmation. A confirmation does not shrink the blast radius: an unaddressed message still
reaches every system the default holds.

What may the instance default agent use, and how does any agent get more?

## Decision Drivers

- The agent that answers unaddressed traffic must not be anyone's master key, whatever an
  operator clicked once.
- An agent's reach must be what its grants say. A kernel tool that writes, executes or
  publishes is reach.
- One grant model for plugin tools and kernel tools: same rows, same reach view, same
  audit trail, same refusal.
- An instance must still be usable with nothing but the default agent: it answers, it
  remembers in its own scope, it asks back, it hands over by consultation.

## Considered Options

- **A — Fixed base set for the default agent; every kernel capability beyond it is a
  grant for every agent**
- **B — Keep ADR-0016 as is; only gate kernel tools behind grants**
- **C — Restrict the default agent by convention** (admin UI warning, no kernel rule)

## Decision Outcome

Chosen option: **A**.

- **Base modules.** The kernel keeps one fixed list of base modules. A base module reaches
  no system outside the instance, writes nothing outside the agent's own envelope,
  executes no code, publishes nothing and starts nothing that runs later. Today:
  - `memory` in the agent's own scope (the kernel scoping stays as it is),
  - `read_attachment` for files of the current turn,
  - `ask_user_choice`, `suggest_follow_ups`, `get_chat_participants`,
  - `consult` (the consulted agent decides with its own envelope, [ADR-0018](0018-consultation-instead-of-delegation.md)),
  - `query_knowledge_graph` and `query_dataset`, read only and under the turn's audience
    boundary ([ADR-0040](0040-one-graph-read-boundary-per-turn.md), [ADR-0044](0044-plugins-read-the-graph-through-bounded-services.md)),
  - `deliver_data`, the side channel that shows what the agent's own read tools returned
    (spec 2042 §5.13); it reaches nothing by itself.

  Adding a tool to the list is an architecture decision and needs a new ADR.
- **Kernel capabilities are grants.** Every kernel-registered tool that is not a base
  module is a kernel capability with a stable id. An agent holds it only through an
  explicit grant, stored, audited and refused like a plugin grant: an `agent_plugins` row
  whose `plugin_id` is `kernel:<capability>`. The capabilities today: `sandbox`
  (`execute`), `publish` (`publish`, `publish_rollback`), `processMemory` (the four process
  tools), `routines` (`manage_routine`), `triggers` (`on_event`, `wake_at`, `wake_every`,
  `list_triggers`, `cancel_trigger`), `transcription` (`transcribe_recording`), `calendar`
  (`find_free_slots`, `book_meeting`), `selfExtension` (`request_self_extension`). The
  credential broker tools keep their own grant ([ADR-0290](0290-credential-broker-reaches-agents-only-as-a-granted-capability.md)).
  A kernel tool on none of these lists is refused for every agent with a grant set
  (fail closed); a guard test keeps the lists complete. "No owning plugin" no longer means "ungated" for any agent of the archetype
  `standard`; facilitators keep their archetype's stricter rule
  (the `toolGrant` omission, [ADR-0022](0022-native-facilitators-as-an-archetype-plugin.md)).
- **The instance default agent holds only the base modules.** The registry builds it with
  the base set and nothing else, whatever grant rows exist. The admin API refuses to grant
  a plugin or kernel capability to the agent that is the instance default, and refuses to
  make an agent with such grants the instance default; both answer `409` with a typed
  reason (`default_agent_base_only`). Capabilities go to named agents, which people
  address or reach through a binding or consultation.
- **Every surface without an agent of its own runs base only.** Canvas deterministic
  actions, unbound channel keys, ownerless routines and the shared `chatAgent@1` get the
  instance default and thus the base set. A surface that needs more is bound to a named
  agent.
- **No registry, base only.** A boot without a registry builds the legacy bundle with the
  base set. Such a boot is for development and smoke tests; it is no longer a way around
  the grant model.
- **Which agent is the instance default is read live** on every grant check, so changing
  the instance entry of the default-agent table needs no rebuild.
- **Existing instances fail loud, not silent** (INV-7). On upgrade, grant rows of the
  current instance default stay stored but are not used. The registry log names them once
  per change; the admin UI shows them on the agent page with the offer to move them to a
  named agent. A write that only takes grants away from the default still passes, so an
  upgraded instance can be cleaned up step by step; so does re-saving the agent that already
  is the instance default.
- **Helpers, skills and working modes** can still be configured on the instance default; the
  runtime rule makes their tools unavailable there. The write side refuses only what
  widens the reach: plugin and kernel capability rows and MCP tool grants.

### Consequences

- 🟢 **Good:** An unaddressed message reaches no third-party system and runs no code,
  regardless of configuration.
- 🟢 **Good:** One grant model: an agent's reach lists every tool it can call, kernel or
  plugin.
- 🟢 **Good:** The Postgres-less boot stops being the one ungated path.
- 🔴 **Bad:** Instances that run all their work on the default agent lose those tools after
  the upgrade until the operator creates a named agent and binds channels or routines to
  it.
- 🔴 **Bad:** Canvas deterministic actions on plugin tools stop working on the default
  agent; the canvas needs a binding to a named agent.
- 🔴 **Bad:** One more grant kind in the agent editor and the onboarding flow.
- ⚪ **Neutral:** Existing named standard agents keep today's reach: a one-time migration
  (`0128_kernel_capability_grants_for_existing_agents`) writes one `kernel:*` row per
  capability for every agent that is not a facilitator (agents of plugin-provided
  archetypes included), not for the instance default. Agents created later start without.
- ⚪ **Neutral:** Pre-existing and out of scope: `ctx.tools.invoke` lets a plugin call kernel
  tools without an agent grant; that path is a follow-up issue.
- ⚪ **Neutral:** Follow-ups outside the kernel: the admin UI in `idaria-admin` (kernel
  capabilities in the agent editor and the first-run picker, inactive grants of the default)
  and kernel capabilities in the reach view.

## Pros and Cons of the Options

### A — Fixed base set for the default, kernel capabilities as grants

- 🟢 The default agent's reach is a constant, not a configuration.
- 🟢 Closes the ungated kernel tools for all standard agents in one move.
- 🔴 Breaks setups that rely on a powerful default; needs an upgrade path.

### B — Gate kernel tools only, keep ADR-0016 for the default

- 🟢 Smaller change, no upgrade break for the default.
- 🔴 The default agent can still hold every system after one confirmation; unaddressed
  traffic keeps the master key.

### C — Convention and UI warning

- 🟢 No kernel change.
- 🔴 Nothing stops an API call, an import or a forgotten click; the kernel stays the only
  reliable place for a security rule.

## More Information

- Builds on [ADR-0012](0012-agents-are-virtual-employees.md) (no orchestrator agent, no
  fallback role), [ADR-0016](0016-least-privilege-and-the-agent-envelope.md) (explicit
  plugin grants), [ADR-0290](0290-credential-broker-reaches-agents-only-as-a-granted-capability.md)
  (the first kernel capability as a grant).
- Code today: `Orchestrator.isPluginGranted` / `isToolGranted`
  (`middleware/packages/harness-orchestrator/src/orchestrator.ts`),
  `MultiOrchestratorRegistry.instanceDefaultSlug` and `grantedPluginIdsFor`
  (`.../src/registry/index.ts`), `resolveScopedBundle` / `createScopedChatAgent`
  (`.../src/scopedChatAgent.ts`), `agentToolInvoker` in `middleware/src/index.ts`.
- Per-user and per-channel default agents keep the ADR-0016 rule (explicit confirmation);
  this record binds the instance default only.
