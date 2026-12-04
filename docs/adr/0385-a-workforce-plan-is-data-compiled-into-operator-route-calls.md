# 0385 — A workforce plan is data, compiled into calls of the operator routes

## Status

Proposed

- **Date:** 2026-12-04
- **Deciders:** Owner (Marcel Wege), Core
- **Supersedes:** –

## Context and Problem Statement

An operator wants to describe a workforce in one prompt ("a managing director with an accountant
and an HR colleague as its team, both on Odoo, each with a personality that fits the role") and
get the agents, their grants and their relations. Setting this up by hand is about fifteen
separate writes across four routers. Who writes them when a model reads the prompt, and what may
the model decide?

## Decision Drivers

- Builders are admin tools and never agents; their model steps are operator jobs
  ([ADR-0014](0014-plugins-are-only-the-delivery-form.md),
  [ADR-0017](0017-model-gateway-and-execution-contexts.md)).
- There is no orchestrator agent ([ADR-0012](0012-agents-are-virtual-employees.md)): nothing may
  come out of this that configures agents by itself.
- Configuration is written explicitly, with the operator's confirmation
  ([ADR-0238](0238-agent-canvas-writes-configuration-explicitly.md)).
- Every write already has one route that checks and audits it: archetype rules, the base-only
  default agent ([ADR-0366](0366-the-instance-default-agent-holds-only-the-base-modules.md)),
  broad reach, consultation rules. A second way in would have to repeat all of them.
- A fresh agent is available to nobody (migration 0083). A model must not change that.

## Considered Options

- **A — The model writes a plan as data; the kernel checks it and compiles it into calls of the
  existing operator routes; the operator's client makes the calls after confirmation.**
- **B — The kernel applies a plan itself, in one request.**
- **C — A builder agent with tools that create and configure agents.**

## Decision Outcome

Chosen option: **A**.

1. **The plan.** A workforce plan (`middleware/src/workforce/workforcePlan.ts`, version 1) lists
   agents (slug, name, role, description, instructions, language, area, persona, capabilities,
   `available_to_everyone`), teams (a lead and its members), directed consultations and open
   points. The agent fields are those of an agent template plus the area; persona and limits are
   the schemas of the identity route. A plan is inactive data: nothing in it runs.
2. **Only what the instance has or its store offers.** `capabilities` are ids of capability
   plugins and kernel capabilities. A capability plugin may be installed and connected, installed
   but not connected yet, or a package the store's registries offer and nobody installed. An
   unknown id is an error of the check. What a prompt asks for and neither the instance nor its
   store has is an `open_point`, never a grant.
3. **A plan adds.** An entry whose slug exists changes that agent: only the stated fields, and
   grants and relations are added. Version 1 removes and renames nothing. Only agents of the
   archetype `standard` are created or changed.
4. **The model step** (`POST /api/v1/operator/workforce/plan`, `{ prompt, plan? }`) is the operator
   job `workforce_plan`: one `complete` call on the instance's main model and at most one
   correction round. It runs as no agent, has no tools and writes nothing. Its answer is read as
   data against the schema. Before the check the kernel sets `available_to_everyone` to `false`
   for every agent and turns each capability the instance does not have into an open point
   (`sanitizeModelPlan`). A follow-up prompt gets the current draft and returns the whole changed
   plan. The audit entry `workforce.plan_generate` records the actor, the model, the agents and
   the prompt's length and SHA-256, not its text.
5. **Check and compile** (`POST /api/v1/operator/workforce/plan/compile`, `{ plan }`, no model;
   also the second half of the model step). The check reads the plan strictly and against the
   instance: slugs, capabilities, the agents a relation may name, no self relation, one lead per
   member where the kernel holds one (point 16), no team cycle, no grant for the instance default agent. An `error` blocks the plan,
   a `warning` does not. The compile is a **diff**: what already holds yields no step. Both are
   pure functions of the plan and an inventory read once per request.
6. **The steps** are calls of existing operator routes, in a fixed order: create every new agent;
   per agent identity, area, one grant per capability; consultation switches; consultation
   grants; team memberships; availability last. The answer is `{ plan, issues, steps }`, each
   step with `id`, `kind`, `agent`, `subject` and `request: { method, path, body }`.
7. **The client runs the steps**, one by one, with the operator's session, after the operator
   confirmed the plan. Each route checks and audits its own write under that operator. The kernel
   has no route that applies a plan.
8. **Partial failure.** A failed step stops the run. Compiling the plan again lists what is still
   missing, so a run is continued, not repeated. Every step that ran is an ordinary setting the
   operator can see and undo.
9. **Only the operator widens.** Two fields decide who gets at what and are never taken from a
   model: `available_to_everyone` of an agent and the `disclosure` level of a consultation
   (default `none`). In a model's answer both are reset, except where the draft the client sent
   already carried the operator's choice for the same agent or pair. A consultation step names
   its grant in full: `allowedCapabilities` is what both agents hold after the plan (the envelope
   of a consultation is the intersection, [ADR-0018](0018-consultation-instead-of-delegation.md)),
   `disclosure.default` is the plan's level. The check warns when a pair shares no capability or
   discloses nothing, so an inert grant is not mistaken for a working one.
10. **Changes to existing agents are visible and guarded.** An identity step of an existing agent
    lists the fields it changes (`changes`) and sends the identity revision the plan was compiled
    at ([ADR-0216](0216-operator-config-writes-carry-an-expected-revision.md)); an identity edited
    since is a 409. A plan does not rename an agent (warning). The answer lists, for every
    capability the plan names, whether it writes in a connected system (`capabilities`).
    A plan never overwrites a stored identity value on its own: `agents[].confirmed_changes` lists
    the identity fields the operator confirmed, a model's answer confirms none, and the compile
    writes only confirmed fields (a field that is empty today is filled without confirmation,
    which is also how a run that stopped after "create agent" continues). The response lists
    every proposed overwrite with its stored and its planned value (`proposals`), so the client
    shows old and new before the operator ticks a field.
    A persona is merged, not replaced: the sliders a plan states go over the stored persona,
    every other slider stays, and the proposal shows only the sliders that change. The free note
    of a stored persona is kept: a plan's note is added behind it (a note that already holds the
    stored one is taken as it is; what does not fit is cut from the new part), and the proposal
    shows the note that would be written. Replacing or dropping the note needs
    `agents[].replace_persona_notes` (the request asks for it) and is a proposal of its own
    (`persona_notes`), confirmed apart from the sliders. A new agent gets the plan's persona as
    it is.
11. **Team steps** depend on the team relation of the workforce (its own ADR). On an instance
   without it, a team step is listed with `request: null` and `unavailable: 'team_relation'`, and
   the check says so. A team in a plan writes no consultation grant by itself: the plan names the
   consultations, and each is its own step.
12. **The area** ([ADR-0377](0377-an-agent-may-carry-an-area-for-grouping-only.md)) is read by the
    workforce plan's inventory, check, compile and model step, as operator tooling: the plan names
    an agent's area like the create form does. No turn reads it; the reader guard lists these four
    files.
13. **A system that is not connected is a guided step, not a dead end.** The inventory carries a
    `state` per capability, the store's readiness (`not_installed`, `config_required`,
    `connection_failed`, `awaiting_llm`, `errored`, `ready`). The plan response returns it, and
    the model sees it reduced to `ready`, `needs_setup` or `not_installed`: a state, never a setup
    value, a field name or what a system is connected with. A capability that is not `ready` is a
    warning of the check (`capability_not_installed`, `capability_not_connected`), so a plan can
    be applied before its systems are connected. The grant of a plugin nobody installed is listed
    with `request: null` and `unavailable: 'system_not_installed'`, and a consultation grant does
    not name it; compiling again after the operator connected the system lists the real calls.
    Connecting is the operator's work in the client, through the store's install and the plugin's
    setup: this ADR adds no install or configuration route, and a plan never carries a credential.
    The kernel holds one configuration per plugin and grants a plugin as a whole; credentials per
    agent and rights per tool are not part of this decision.
    A capability that works through another package (`depends_on`, the whole chain) names the
    parents that are not ready (`requires`, warning `capability_requires_system`). The parent is
    connected on the instance and never granted to the agent because of it: the kernel resolves
    a parent's service for every installed plugin, and an agent holds only what it needs
    (ADR-0016).
14. **A package's agent template is a starting point the plan names.** The inventory lists the
    agent templates of a capability plugin's manifest (standard archetype). The model may start
    an agent from one template of a capability it grants that agent, adapts role, instructions
    and persona to the request, and names it in `agents[].template` (`{ capability, id }`). The
    reference is information for the operator: the steps write the plan's own fields, never the
    template. A reference to a template the instance does not have is dropped from a model's
    answer and is a warning (`unknown_template`) in a plan a client holds. This holds for every
    plugin that ships templates; no plugin is named in the kernel.
15. **A team edge needs no consultation steps where the team is the permission.** On a kernel
    whose consultation broker lets a lead ask its direct members through the team relation (its
    own ADR, 0387; the inventory says so with `teamConsultation`), a plan writes neither
    consultation switches nor a grant for a pair lead → direct member, the lead gets none of its
    members' capabilities, and the warnings about shared capabilities, disclosure and the
    member's availability do not apply to that pair (`consult_covered_by_team` says why no step
    exists). A model's answer loses such a pair. Asking outside a team edge keeps points 6 and 9.
    Members stay available to nobody by default; the operator makes the lead available.
    The instance default agent is the exception (ADR-0366, ADR-0387): a team it leads lets it
    ask nobody, so such a pair is not covered, the plan warns (`team_lead_is_default_agent`), and
    the model is told not to make it a lead.
16. **A member may have several leads where the team relation allows it.** The inventory says so
    with `teamMultipleLeads` (wiring `teams.multipleLeads`; the response repeats it as
    `team_multiple_leads`). There a team of the plan is one more membership: one step per pair
    lead → member that does not hold yet, and no step ever takes an agent out of a team it is in.
    Cycles through any lead and a member of its own team stay errors. On a kernel that holds one
    lead per agent a second lead stays the error `team_two_leads`, because its step would be
    refused. The model is told to give an agent one lead unless the request asks for more.
17. **A plan's texts do not say who is in a team.** Role, description, instructions and persona
    notes describe a role and a way of working, never colleagues by name or slug: the team
    relation changes without these texts changing, and an agent that reads an old list of its
    team contradicts the kernel (seen live: a lead denied a member it had just been given). The
    model is told so, and the check warns (`text_names_agents`) where such a text names another
    agent of the plan or the instance by slug, full name or first name. Names shorter than four
    letters are not matched. What an agent's team is, the kernel says on each turn.
18. **A step that opens a member's capabilities to everyone names it and waits.** Where the
    kernel asks for a confirmation before a team does that (ADR-0384 item 5,
    `broad_reach_confirmation_required`; the inventory says so with `teamReachConfirmation`,
    wiring `teams.reachConfirmation`), the compile marks the steps that will be asked
    (`steps[].confirmation`: `change`, `leads`, `exposed` with member and capabilities) from the
    plan and the inventory: a member with a grant joins a lead everyone may use, a lead with
    such a member becomes available to everyone, or a member of such a lead is granted
    something. The check warns (`reach_needs_confirmation`). The compile never confirms on its
    own: the request carries `confirmBroadReach` only for a step the operator confirmed in
    `confirmed_reach` (point 19), and a model's answer confirms none. The prediction is a
    courtesy, the route decides: it does not see MCP grants, and a client must handle the 409 of
    any step.
19. **A confirmation covers what the operator saw and nothing more.** A follow-up prompt keeps
    the operator's confirmations of the draft, so a confirmation is never a bare name. It is a
    token: the thing confirmed and a digest of its content (`workforcePlanTokens.ts`).
    `proposals[].token` binds a change to an identity field to the value that would be written,
    `steps[].confirmation.token` binds a team step to its `change`, `leads` and `exposed`
    (members and capabilities). `agents[].confirmed_changes` and `confirmed_reach` hold tokens;
    content the model changed has another token and is unconfirmed again. A bare field name or
    step id confirms nothing.
    A grant to a member of a lead for everyone (`member_grant`) has no token and is never
    confirmed ahead: the grant routes also ask whether the agent then reaches every connected
    system (#2054), one flag answers both, and a plan sees only the team side. The client sends
    such a step without the flag and shows what the route names.
    The operator's other choices follow the same rule: `available_to_everyone` and a
    consultation's `disclosure` survive a follow-up only while the capabilities of the agents
    concerned stay the same; otherwise they are off again and an open point says so. A grant to
    an agent everyone may use is a warning of the check (`grant_to_agent_for_everyone`).

### Consequences

- 🟢 **Good:** One way to write agent configuration. A plan can do nothing the operator could not
  do by hand, and a rule added to a route applies to plans at once.
- 🟢 **Good:** The model decides nothing that takes effect: its output is a proposal an operator
  reads, changes and confirms, and it cannot widen who reaches an agent.
- 🟢 **Good:** Check and compile are pure and testable without a database or a model.
- 🔴 **Bad:** Applying is not atomic. A closed browser or a failed step leaves part of the plan in
  place; the operator continues by compiling again or undoes the steps by hand.
- 🔴 **Bad:** The steps do not send `expected_revision`
  ([ADR-0277](0277-agent-config-writes-carry-a-revision-per-resource.md)); a form opened before a
  plan ran is not warned, as with agent creation and templates today.
- 🔴 **Bad:** The step list is a contract between kernel and client: a route that changes its body
  must change the compile with it (`middleware/test/workforcePlan.test.ts` pins the bodies).
- 🔴 **Bad (open point):** The usage ledger records a plan's model call by its source
  (`workforce-plan`), model and tokens, but not the operator job or the operator who started it:
  `token_usage` has no column for either, and `session_id` and `turn_id` are empty outside a
  turn. That holds for every model call outside a turn (the kernel's `identity-guard` rows are
  the same), so it is not solved here; who generated a plan is in the audit entry
  `workforce.plan_generate`.
- 🔴 **Bad (accepted risk):** Names, descriptions and template texts of packages are written by
  third parties and reach the planning model. They are cut to fixed lengths and the model is told
  they are data, which lowers the chance of an injected instruction and does not remove it. What
  such a text could achieve is a proposal: new agents' instructions and grants are shown to the
  operator before a step runs, the model cannot make an agent available, and changes to existing
  agents wait for a confirmation bound to their content (point 19).
- ⚪ **Neutral:** Removing and renaming through a plan, other archetypes and channel bots are not
  part of version 1.

## Pros and Cons of the Options

### A — Plan as data, compiled into operator route calls, run by the client

- 🟢 No second write path; every guard and audit entry stays where it is.
- 🟢 The preview shows exactly what will be called.
- 🔴 Not atomic; needs a client that runs the steps.

### B — The kernel applies a plan in one request

- 🟢 One call, and it survives a closed browser.
- 🔴 Needs the route guards as shared functions first (they live in the handlers today) or
  repeats them. Registry reload, vault and audit are not transactional either, so it would not be
  atomic in effect.

### C — A builder agent with configuration tools

- 🟢 Conversational by nature.
- 🔴 An agent that configures agents is the orchestrator ADR-0012 rules out, and a builder is
  never an agent (ADR-0014). The model would decide writes directly.

## More Information

- Code: `middleware/src/workforce/`, `middleware/src/routes/operatorWorkforce.ts`,
  `WORKFORCE_PLAN` in `middleware/src/platform/modelWorkKinds.ts`.
- Tests: `middleware/test/workforcePlan.test.ts`.
- UI: `byte5ai/idaria-admin`, `src/features/agents/workforce-prompt/`.
