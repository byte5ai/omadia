# 0384 — An agent may lead a team of agents, as a named relation without authority

## Status

Proposed

- **Date:** 2026-12-04
- **Deciders:** Marcel Wege (owner), kernel maintainers
- **Supersedes:** —

## Context and Problem Statement

Operators build a workforce the way they think of their company: a management agent with an
accountant and an HR agent around it. The org chart of the operator UI should show that, and
inviting the management agent into a channel should bring its people along
([ADR-0386](0386-a-leads-team-comes-along-when-its-bot-is-added-to-a-conversation.md)).

idaria has nothing between two agents except a consultation grant:

- Agents are peers. The management layer routes; no agent routes to, commands or stands in for
  another ([ADR-0012](0012-agents-are-virtual-employees.md)).
- One agent asks another only through a directed grant, one level deep, and the asked agent
  answers as itself ([ADR-0018](0018-consultation-instead-of-delegation.md), ADR-0379,
  ADR-0382).
- An area groups agents and has no head ([ADR-0377](0377-an-agent-may-carry-an-area-for-grouping-only.md),
  item 5: "no supervisor").

A consultation grant says "A may ask B". It does not say "B belongs to A's team": a sales agent
may ask the accountant without leading it. How can an operator say which agents form a team
around one of them, without that agent gaining anything over the others?

## Decision Drivers

- The team is something an operator names and sees, and that a person benefits from when
  inviting an agent. It is not a way to hand out work or rights.
- No new rights layer next to availability, grants, reach, consultation grants and discretion.
- Consultation stays the only way two agents work together, and stays explicit: off by
  default, per pair, visible, revocable (ADR-0018).
- The org chart must be readable: one place per agent.
- Written like every other agent config: explicit, audited, with an expected revision
  (ADR-0238, ADR-0277).

## Considered Options

- **A — A table of directed edges `agent_team_members (lead, member)`, with a closed list of
  effects**
- **B — A column `agents.lead_agent_id`**
- **C — Derive the team from consultation grants** (whoever A may ask is in A's team)
- **D — Give `agents.area` a head** (the area is the team)
- **E — A real hierarchy**: the lead delegates work to members and answers for them

## Decision Outcome

Chosen option: **A**.

1. **The relation.** `agent_team_members (lead_agent_id, member_agent_id, created_by,
   created_at)`, migration 0130. The edge reads "`lead` leads the team `member` belongs to".
   - **One lead.** An agent has at most one lead (`UNIQUE (member_agent_id)`). A lead has any
     number of members. The org chart is a forest.
   - **Chains.** A member may lead a team of its own. The kernel stores the chain and follows
     it nowhere: every effect below reads direct members only.
   - **No cycle.** An edge that would put a lead under its own team is refused
     (`closesTeamCycle`); so is an agent as its own member (CHECK).
   - **Standard agents only.** An agent whose archetype omits consultation (a facilitator,
     ADR-0022) neither leads nor joins a team: it is neutral towards the agents in the room.
   - **The instance default agent** (ADR-0366) may lead or be a member like any other agent.
     The relation gives it no module and no grant, so ADR-0366 holds.
2. **The effects are these, and no others.**
   - **(a) The org chart.** `GET /api/v1/operator/agents` lists `team: { lead, members }` per
     agent (slugs); the agent detail `GET /api/v1/operator/agents/:slug/graph` carries the same
     as `agent.team`; `GET /api/v1/operator/agent-teams` lists every edge as
     `{ teams: [{ lead, member }] }`.
   - **(b) Co-invitation.** When a person adds the lead's own bot to a conversation, the direct
     members are brought along where the platform allows it (ADR-0386).
   - **(c) A reading of what consultation lacks.** Adding a member, and `GET
     /agents/:slug/team`, answer `consultation: { ready, lead_may_consult, member_consultable,
     granted }` for lead → member. The kernel **writes none of it**. The switches and the grant
     are created through the consultation routes, by the operator or by a tool that shows them
     for confirmation first, and stay ordinary grants: visible on both agents, revocable on
     their own, unaffected when the team edge goes.
3. **What the relation is not.**
   - **Not a reporting line.** The lead cannot instruct a member, start a turn of a member,
     read a member's memory or conversations, or see more than any other agent.
   - **Not delegation.** A member does not act for the lead and the lead does not answer for a
     member. What a member says reaches people as that member (ADR-0013, ADR-0379).
   - **Not a grant.** Being in a team does not let anyone ask anyone. Without a consultation
     grant the lead cannot consult its own member.
   - **Not availability.** Who may address the lead says nothing about who may address a
     member; each agent keeps its own availability (ADR-0012 item 4).
4. **No effect at run time** beyond (b). Nothing that decides about a turn reads the relation:
   - not routing or the default-agent table,
   - not availability, grants or reach,
   - not the consultation broker (neither the list of colleagues nor the call),
   - not discretion or the privacy shield,
   - not the prompt or identity,
   - not triggers, execution scopes or the model gateway.

   A change rebuilds no agent and reloads no registry. `middleware/test/agentTeams.test.ts`
   holds this with a source guard: only the store, the co-invitation, the operator routes and
   the bootstrap that wires them touch the tables or the store, and the bootstrap hands the
   store to those three and nobody else. Extending that list needs a new ADR.
5. **Writes.**
   - `PUT /api/v1/operator/agents/:slug/team/members/:member` adds a member to the team of
     `:slug`; `DELETE` on the same path removes it. Adding an existing member changes nothing, moves no
     revision and is not audited.
   - **Revision:** `team` is a config resource of the **lead** (ADR-0277). A stale
     `expected_revision` answers 409 `config_revision_conflict`. A refused add moves no
     revision. Deleting a member moves the revision of the lead that stays.
   - **Refusals:** 400 `self_member`; 409 `team_member_has_lead` (with `current_lead`), 409
     `team_cycle`, 409 `archetype_omits`, 409 `preview_draft_agent`.
   - **Audit:** `agent.team_change`, once on each agent of the edge.
6. **Deletion.** A deleted agent leads no team and belongs to none. The delete route removes
   its edges at the soft delete and audits each on the agent that stays; reads list edges
   between live agents only, and the next write drops an edge a tombstone left behind. The
   relation is keyed by agent id, so nothing moves under the tombstone's slug (ADR-0218). The
   purge removes what is left through the foreign keys.

**Relation to ADR-0377.** Item 5 of ADR-0377 says an area has no head and the lines of the org
chart never mean "reports to". Both stand. A team is a second, separate notion: an area is a
label on one agent, a team is an edge between two. The team line in the org chart means
"belongs to the team around", and item 3 above keeps it from meaning more. An agent may have
an area and a team; neither reads the other.

### Consequences

- 🟢 **Good:** an operator states the team once; the org chart and the co-invitation follow.
- 🟢 **Good:** no agent gains access through the relation. Removing every team edge changes
  no answer any agent gives.
- 🟢 **Good:** consultation keeps its one authorization model; a team cannot become a second
  way to ask a colleague.
- 🔴 **Bad (accepted):** a team is set up in two steps (the edge, then the consultation
  switches and grant) and can be half done. The readiness in the answers shows what is
  missing.
- 🔴 **Bad (accepted):** an agent that serves two teams (one accountant for two departments)
  has one lead. The other team reaches it through a consultation grant, which needs no team.
- 🔴 **Bad (accepted):** the word "lead" invites the expectation of authority. The UI and the
  terminology say "team around", not "reports to".
- ⚪ **Neutral:** widening to several leads later is additive (drop the unique index); the
  read contract would then need `leads: string[]`.

## Pros and Cons of the Options

### A — A table of edges with a closed list of effects

- 🟢 Carries who added the edge and when; the co-invitation record can refer to it.
- 🟢 Room for several leads later without a second migration of data.
- 🔴 One more table, and "one lead" is an index, not the shape of the data.

### B — A column `agents.lead_agent_id`

- 🟢 "One lead" is the shape of the data.
- 🔴 A second column on `agents` that every `SELECT *` carries into the config snapshot the
  runtime reads; keeping it away from routing would rest on the guard alone.
- 🔴 The edge has no author or time of its own, and its revision would sit on the member
  although the operator edits the team at the lead.

### C — Derive the team from consultation grants

- 🟢 Nothing new to store.
- 🔴 Mixes "may ask" with "belongs to". A grant to a colleague outside the team would pull
  that colleague into every conversation the asker is invited to.
- 🔴 Revoking a grant would silently change the org chart and the co-invitation.

### D — Give the area a head

- 🟢 One grouping notion.
- 🔴 Contradicts ADR-0377 item 5, and an area is free text shared by spelling.

### E — A real hierarchy

- 🟢 Matches what "management" suggests.
- 🔴 Contradicts ADR-0012 (no orchestrator agent, the management layer routes) and ADR-0018
  (asking adds skill, never access; the asked agent answers as itself).

## More Information

- `middleware/migrations/0130_agent_teams.sql`, `middleware/src/agentTeams/agentTeamStore.ts`,
  `middleware/src/agentTeams/teamView.ts`, `middleware/src/routes/operatorAgentTeams.ts`,
  `middleware/src/routes/operatorAgents.ts` (list, delete), `middleware/src/routes/agentBuilder.ts`
  (graph), `AGENT_CONFIG_RESOURCES` in
  `middleware/packages/harness-orchestrator/src/registry/configStore.ts`.
- Tests: `middleware/test/agentTeams.test.ts`, `agentTeams.pg.test.ts`,
  `operatorAgentTeamsRouter.test.ts`, `operatorAgentsRouter.test.ts`,
  `internalHelperBuilderRoutes.test.ts`.
- Terminology: "Team | Team" in `docs/terminology.md`.
- Reader: the workforce canvas of the operator UI (`byte5ai/idaria-admin`), ADR 0364.
- Related: ADR 0012, ADR 0022 (facilitators), ADR 0018, ADR 0218, ADR 0238, ADR 0277,
  ADR 0366, ADR 0377, ADR 0379, ADR 0382, ADR 0386.
