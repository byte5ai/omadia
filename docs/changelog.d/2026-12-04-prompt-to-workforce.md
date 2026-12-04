### Added — prompt to workforce: a workforce plan from one prompt (2026-12-04)

An operator can describe several agents, their capabilities and their relations in one prompt.
`POST /api/v1/operator/workforce/plan` (`{ prompt, plan? }`) has the instance's main model write a
**workforce plan** as data (operator job `workforce_plan`: one call, at most one correction
round), `POST /api/v1/operator/workforce/plan/compile` (`{ plan }`) checks a plan without a
model. Both answer `{ plan, issues, steps }`. The steps are calls of the existing operator routes
(create agent, identity, area, one grant per capability, consultation switches and grants, team
membership, availability last); the kernel applies none of them. The operator's client makes the
calls after confirmation, and compiling again after a partial run lists only what is missing
([ADR-0385](../adr/0385-a-workforce-plan-is-data-compiled-into-operator-route-calls.md)).

A plan names capabilities the instance has or its store offers; what a prompt asks for beyond
that is an open point. Each capability carries a `state` (the store's readiness). A system that
is not connected yet is a warning, not an error: the operator connects it in a guided step of the
client, and the grant of a plugin nobody installed waits as a step with `request: null`
(`unavailable: 'system_not_installed'`) until then. The model sees the state of a system
(`ready`, `needs_setup`, `not_installed`) and never a setup value. The model cannot make an agent available: `available_to_everyone` is forced to
`false` in its answer, and only the operator turns it on in the preview. A plan adds and never
removes. New audit action `workforce.plan_generate` (model, agents, length and SHA-256 of the
prompt, not its text). No migration, no new environment variable. Team steps need the team
relation of the workforce; without it they are listed as not runnable.

An agent of a plan may start from an agent template its capability plugin ships
(`agents[].template`, `{ capability, id }`): the model takes the template's persona and
instructions as a base and adapts them; the plan names the template so the operator sees where
the personality comes from. The steps write the plan's own fields only.

A plan does not overwrite the identity of an agent that exists on its own. What it would replace
comes back as `proposals` (field, stored value, planned value); only fields the operator
confirmed (`agents[].confirmed_changes`) become part of an identity step, and a model's answer
confirms none. The model is told to leave fields of existing agents alone unless the request
means them, and to grant a capability only to the agent that needs it, never to a team's lead
because a member holds it.

Where the team relation is the permission to ask (`teams.consultationByTeam` in the inventory
wiring, ADR 0387), a plan writes no consultation switches and no grant for a lead and its direct
members; the team step is enough, and the lead gets none of its members' capabilities.

A persona change to an existing agent is merged in the compile: only the sliders and notes the
plan states change, the others stay, and the proposal lists just the changed sliders.

A team led by the instance default agent does not let it ask its members (ADR 0366): the plan
warns (`team_lead_is_default_agent`) instead of counting the pair as covered by the team.

The free note of an existing agent's persona is kept: a plan's note is added to it. Replacing the
note takes `agents[].replace_persona_notes` and is its own proposal (`persona_notes`), confirmed
apart from the sliders.
