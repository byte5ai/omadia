# 0384 — An agent may lead a team of agents, as a named relation without authority

## Status

Accepted

- **Date:** 2026-12-04
- **Deciders:** Marcel Wege (owner), kernel maintainers
- **Supersedes:** —
- **Changed before acceptance (2026-12-04, owner decision):** items 2c, 3 and 4 and the
  consequences now say that the lead may ask its direct members by the assignment itself;
  [ADR-0387](0387-a-team-assignment-lets-the-lead-ask-its-members-with-their-own-rights.md)
  holds the rule and its bounds.
- **Changed before acceptance (2026-12-04, second owner decision):** an agent may have
  **several leads**. Asked to choose between "stay with one lead", "one lead, but a second
  line can be drawn" and "allow several leads", the owner chose the last: "An agent may be a
  member of several teams (the accountant under management AND under Frieda). The kernel rule
  and ADR 0384 are changed, the org chart shows it once and draws a second team line to
  further leads. Each lead then reaches it with its rights." Item 1, item 5, the read
  contract and the consequences below say so; migration 0132 drops the one-lead index.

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
- No new rights layer next to availability, grants, reach, consultation grants and discretion:
  a member keeps its own rights, a lead gains none of them.
- Consultation stays the only way two agents work together. Inside a team the assignment
  permits it (ADR-0387); everywhere else it stays explicit, per pair, off by default (ADR-0018).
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
   - **Several leads.** An agent may be a member of several teams; a lead has any number of
     members. What is unique is the pair (lead, member), the primary key. The relation is a
     directed acyclic graph, not a forest (migration 0132 drops
     `agent_team_members_one_lead_idx` of 0130). Every effect below applies **per edge**.
   - **Chains.** A member may lead a team of its own. The kernel stores the chain and follows
     it nowhere: every effect below reads direct members only.
   - **No cycle.** An edge that would put a lead under its own team is refused
     (`closesTeamCycle`, walking up **every** lead of the lead); so is an agent as its own
     member (CHECK). Team writes are serialised, so concurrent adds cannot close a ring.
   - **Standard agents only.** An agent whose archetype omits consultation (a facilitator,
     ADR-0022) neither leads nor joins a team: it is neutral towards the agents in the room.
   - **The instance default agent** (ADR-0366) may lead or be a member like any other agent.
     As a lead it gets no team consultation (ADR-0387), so ADR-0366 holds.
2. **The effects are these, and no others.**
   - **(a) The org chart.** `GET /api/v1/operator/agents` lists `team: { lead, members }` per
     agent (slugs); the agent detail `GET /api/v1/operator/agents/:slug/graph` carries the same
     as `agent.team`; `GET /api/v1/operator/agent-teams` lists every edge as
     `{ teams: [{ lead, member }] }`.
   - **(b) Co-invitation and the room.** When a person who may use the lead adds the lead's own
     bot to a conversation, the direct members are brought along where the platform allows it,
     and in that room the people who may use the lead may address those members directly
     (ADR-0386).
   - **(c) The lead may ask its direct members** when a person who may use the lead asks, and
     the member answers with its own rights
     ([ADR-0387](0387-a-team-assignment-lets-the-lead-ask-its-members-with-their-own-rights.md)).
     The kernel writes no switch and no grant for it: the permission is derived from the edge
     and ends with it. Adding a member, and `GET /agents/:slug/team`, answer `consultation:
     { ready, by, reason, lead_may_consult, member_consultable, granted }` for lead → member, by
     the rule the consultation broker uses (`teamConsultationBlock`): `by` is `team` and `reason`
     is `null` when the assignment is enough; otherwise `reason` says why not
     (`lead_is_default_agent`, `lead_not_active`, `member_not_active`, `archetype`), and only for
     the default agent as lead does an explicit grant with both switches still make it `ready`
     (`by: 'grant'`). The three flags state that grant.
3. **What the relation is not.**
   - **Not a reporting line.** The lead cannot instruct a member, start a turn of a member,
     read a member's memory or conversations, or see more than any other agent.
   - **Not delegation.** A member does not act for the lead and the lead does not answer for a
     member. What a member says reaches people as that member (ADR-0013, ADR-0379).
   - **Not a grant of systems.** The lead gains no tool and no module of a member. It may ask
     its direct members (2c); a member cannot ask its lead, members cannot ask each other, and
     a lead does not reach the members of a member, unless a consultation grant says so.
   - **Not availability for addressing**, outside the room of (b). Who may address the lead may
     not address a member elsewhere: each agent keeps its own availability (ADR-0012 item 4). What a member answers when its
     lead asks does reach the people who may use the lead (ADR-0387).
4. **No effect at run time** beyond (b) and (c). Nothing else that decides about a turn reads
   the relation:
   - routing only for the room of (b): the router asks one installed question about a room
     and is given leads to check; it holds no team and reads no table (ADR-0386 item 8),
   - not the default-agent table, grants or reach,
   - the consultation broker only for (c) and ADR-0387: whether the asking agent leads the asked
     one, which pairs `consult` is offered for, and which systems the team reaches,
   - discretion only as ADR-0387 item 9 says (`viaTeam`: what the lead remembers of its team
     lives as long as its basis),
   - the prompt and identity only as ADR-0387 items 10 and 12 say (the lead is told its team per
     turn; the identity judge reads the members' messages),
   - not triggers, execution scopes or the model gateway.

   A change rebuilds no agent and reloads no registry. `middleware/test/agentTeams.test.ts`
   holds this with a source guard: only the store, the co-invitation, the operator routes and
   the bootstrap that wires them touch the tables or the store, and the bootstrap hands the
   store to those three and the broker's two questions to the broker. Extending that list
   needs a new ADR.
5. **Writes.**
   - `PUT /api/v1/operator/agents/:slug/team/members/:member` adds a member to the team of
     `:slug`; `DELETE` on the same path removes it. Adding an existing member changes nothing, moves no
     revision and is not audited.
   - **Revision:** `team` is a config resource of the **lead** (ADR-0277). A stale
     `expected_revision` answers 409 `config_revision_conflict`. A refused add moves no
     revision. Deleting a member moves the revision of the lead that stays.
   - **Refusals:** 400 `self_member`; 409 `team_cycle`, 409 `archetype_omits`, 409
     `preview_draft_agent`. Adding a member that has another lead is **not** refused and
     does not detach it there (`team_member_has_lead` and `current_lead` no longer exist).
   - **Confirmation for what a lead opens to everyone (#2054).** A lead reaches its members
     with the members' own rights (ADR-0387). Whatever a member holds beyond the base
     modules (a system, a kernel capability) is therefore, under a lead that is **available
     to everyone**, reachable by everyone: an accountant with only the accounting package
     under such a lead makes the accounting reachable by everyone. That is the reach spec
     2042 §5.7 wants confirmed, and it does not take "every connected system". Three writes
     ask, all with the one mechanism of `broadReachGate.ts`, the error
     409 `broad_reach_confirmation_required` and `{ "confirmBroadReach": true }`:
     - `PUT …/team/members/:member` when the lead is available to everyone and the member
       holds a grant beyond the base modules (`change: "team_member"`);
     - `PUT …/agents/:slug/availability` when the agent becomes available to everyone and
       a direct member holds such a grant (`change: "lead_available_to_everyone"`);
     - a grant to an agent that is a member of such a lead (`change: "member_grant"`, the
       plugin and MCP grant routes of the agents router and the Agent Builder), so the
       confirmation cannot be avoided by assigning first and granting later.

     The refusal names what would become reachable: `lead` and `members` (or `leads` for
     `member_grant`) and `exposed: [{ member, grants, systems: [{ key, name }] }]`. A member
     that holds nothing beyond the base modules triggers nothing, nor does a lead for named
     people; "all channels" is no trigger of its own. The confirmed write is audited as
     `agent.broad_reach_team`. Not asked: members of members (the consultation goes one
     level), and grant routes that cannot read the agent's teams.
   - **Reads.** `team` on an agent is `{ lead, leads, members }`: `leads` holds every lead
     (oldest edge first), `lead` stays as the first of them for readers that draw one line.
     `GET …/agents/:slug/team` lists `leads` with each lead's status and availability, so
     the operator sees in one place who reaches the agent through its leads (ADR-0387).
     `GET /operator/agent-teams` lists the pairs.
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
- 🟢 **Good:** a team is set up in one step; no agent gains a system through the relation.
- 🔴 **Bad (accepted):** the edge carries access: people who may use the lead get what a
  member delivers with its own rights. ADR-0387 names the bounds and the residual risk.
- 🟢 **Good:** an agent that serves two teams (one accountant for two departments) is a
  member of both; the org chart shows it once with a line to each lead.
- 🔴 **Bad (accepted, owner decision):** access adds up over the leads. Each lead reaches the
  member with the member's rights (ADR-0387), so everyone who may use **any** of its leads
  gets what the member delivers, in a consultation and in a room a lead was added to
  (ADR-0386). The sum is shown at the member (`leads` with their availability); nothing
  bounds it.
- 🔴 **Bad (accepted):** the word "lead" invites the expectation of authority. The UI and the
  terminology say "team around", not "reports to".
- ⚪ **Neutral:** the widening to several leads was additive: one index dropped, `leads` added
  beside `lead`, no data moved.

## Pros and Cons of the Options

### A — A table of edges with a closed list of effects

- 🟢 Carries who added the edge and when; the co-invitation record can refer to it.
- 🟢 Room for several leads later without a second migration of data.
- 🔴 One more table. (The former "one lead" was an index, not the shape of the data, which
  is why dropping it sufficed.)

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
