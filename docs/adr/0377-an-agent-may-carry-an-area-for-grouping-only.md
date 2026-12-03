# 0377 — An agent may carry an area, for grouping the workforce only

## Status

Accepted

- **Date:** 2026-12-03
- **Deciders:** Marcel Wege (owner), kernel maintainers
- **Supersedes:** —

## Context and Problem Statement

The operator UI's canvas becomes an org chart of the workforce:

- inputs (channels, triggers, routines) at the top,
- agents in the middle,
- systems at the bottom.

With more than a handful of agents, operators want them grouped the way their organisation
thinks of them: Sales, Service, Finance. idaria has no such notion. The archetype ("Berufsbild")
is a job profile fixed at creation, not a part of the organisation.

An org chart also suggests lines of command, a lead agent that hands work to agents below it.
idaria rules this out:

- The management layer routes; there is no orchestrator agent, and no agent routes to another
  (ADR-0012).
- Agents are peers, and an agent asks a colleague only through a directed consultation grant,
  one level deep (ADR-0018).

How can an operator group agents without the group meaning anything an agent or the management
layer acts on?

## Decision Drivers

- Grouping is what an operator sees and arranges, nothing more.
- No new rights layer next to availability, grants, reach, consultation grants and discretion.
- Agents stay peers: no supervisor, no reporting line (ADR-0012, ADR-0018).
- Not to be confused with the `role:` principals of availability, which name groups of
  people, not of agents.
- Small: one optional field, written like every other agent config with an expected revision
  (ADR-0216, ADR-0277).

## Considered Options

- **A — An optional free-text column `agents.area`**
- **B — A table `agent_areas` (name, order) and a reference from `agents`**
- **C — No area. The UI groups by archetype, or not at all**

## Decision Outcome

Chosen option: **A**, because it covers everything the org chart needs today (a group name per
agent) with one column. The rest of B can be added later without breaking A.

The rules:

1. **The value.** `agents.area` is free text or `null` (no area). It is stored
   normalised: trimmed, inner whitespace collapsed to one space, 1 to 60 characters
   (code points), no control characters; blank input means `null`.
   - `normalizeAgentArea` / `AgentAreaField` in `middleware/src/agents/agentArea.ts` apply
     this at the boundary.
   - The column's CHECK `agents_area_shape` (migration 0129) holds the same rules for every
     other writer: length, no edge or doubled whitespace, no control characters. It uses
     Postgres' whitespace classes, so a non-ASCII space at the edge that the route would trim
     passes a direct write.
   - Two agents are in the same area when their values are equal. The kernel does not fold
     case.
2. **Writes.**
   - **Route:** `PUT /api/v1/operator/agents/:slug/area` with `{ area: string | null,
     expected_revision? }`.
   - **Revision:** `area` is its own config resource (ADR-0277). A stale write answers 409
     `config_revision_conflict`, so a drag in the org chart never overwrites a change made in
     another tab. `GET /:slug/config-revisions` names the current revision.
   - **Response:** `{ ok, area, revision }`.
   - **Create:** `POST /api/v1/operator/agents` accepts `area` too.
   - **Audit:** every change is audited (`agent.area_change`).
3. **Reads.** `GET /api/v1/operator/agents` lists `area` per agent. The agent detail
   (`GET /api/v1/operator/agents/:slug/graph`, `agent.area`) carries it too.
4. **No effect at run time.** Nothing that decides about a turn reads the area:
   - not routing or the default-agent table,
   - not availability or grants,
   - not reach or discretion,
   - not consultation,
   - not the prompt or identity,
   - not triggers or execution scopes,
   - not the model gateway.

   A change rebuilds no agent and reloads no registry. `middleware/test/agentArea.test.ts`
   enforces this in two ways:
   - **Rebuild:** a changed area yields no diff action.
   - **Readers:** a source guard fails when any file other than the store, the validation and
     the two operator read routes touches the field. The guard looks for member access,
     destructuring, index access, the store's writer and SQL naming the column.

   Giving the area a meaning at run time needs a new ADR.
5. **No supervisor.** An area has no head, no lead agent and no reporting line. Agents in one
   area are peers, as are agents in different areas. The lines of the org chart mean "who can
   reach the agent" (input → agent), "what the agent reaches" (agent → system) and "who may ask
   whom" (consultation grant, ADR-0018), never "reports to".
6. **Not a role.** An area groups agents. `role:<name>` principals of availability
   (ADR-0110) group people and decide who may use an agent; an area decides nothing.

**Why no table `agent_areas` (option B), for now.**

- The org chart needs a name per agent. The UI derives the list of areas from the agents, and
  their order (alphabetical, or by size).
- An empty area that has no agent yet, a fixed order, a colour or a rename of an area in one
  step are what a table would add. None is asked for today (YAGNI).
- When one is, a table can take the distinct values of the column as its first rows and the
  column can become a reference, without a change to the read and write contract above.
  Renaming an area today means one `PUT` per agent in it.

### Consequences

- 🟢 **Good:** operators group the workforce in the org chart, with conflict-safe writes.
- 🟢 **Good:** no new rights layer. The org chart cannot imply a supervisor the kernel would
  then be asked to honour.
- 🔴 **Bad (accepted):** spelling variants ("Vertrieb", "vertrieb") make two areas. The UI
  offers the existing values to pick from; the kernel stays neutral.
- 🔴 **Bad (accepted):** renaming an area touches every agent in it, one revision per agent.
- ⚪ **Neutral:** an agent's area is operator-entered text and appears in the admin audit
  trail.

## Pros and Cons of the Options

### A — A free-text column

- 🟢 One column, one route, one revision; the UI owns the presentation.
- 🔴 No empty areas, no stored order, rename per agent.

### B — A table `agent_areas`

- 🟢 Empty areas, order, rename in one place.
- 🔴 A second resource with its own lifecycle (create, rename, delete with agents still in
  it), its own revision and its own routes, for needs nobody has stated yet.

### C — No area

- 🟢 Nothing to build.
- 🔴 Grouping by archetype mixes a job profile with a part of the organisation. A flat row of
  thirty agents does not read as a workforce.

## More Information

- `middleware/migrations/0129_agent_area.sql`, `middleware/src/agents/agentArea.ts`,
  `middleware/packages/harness-orchestrator/src/registry/configStore.ts` (`AgentRow.area`,
  `setAgentArea`, `AGENT_CONFIG_RESOURCES`), `middleware/src/routes/operatorAgents.ts`
  (`PUT /:slug/area`), `middleware/src/routes/agentBuilder.ts` (`agentNode`).
- Tests: `middleware/test/agentArea.test.ts`, `agentArea.pg.test.ts`,
  `operatorAgentsRouter.test.ts`.
- Terminology: "Area | Bereich" in `docs/terminology.md`.
- Reader: the workforce canvas of the operator UI (`byte5ai/idaria-admin`), ADR 0364.
- Related: ADR 0012 (agents are virtual employees, no orchestrator agent, the management layer
  routes), ADR 0015 (archetypes), ADR 0018 (consultation), ADR 0110 (typed
  principals), ADR 0216 and ADR 0277 (revisions), ADR 0238 (explicit canvas writes).
