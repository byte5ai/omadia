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

A capability that works through another package lists the parents that are not ready
(`capabilities[].requires`, warning `capability_requires_system`); the plan grants only the
capability itself, never its parent.

The planner's model call is recorded in the usage ledger (source `workforce-plan`), and
`workforcePlanModel.ts` is listed as a delegate of the gated provider in the gateway guard test.

Where the team relation lets an agent have several leads (`teams.multipleLeads` in the inventory
wiring, `team_multiple_leads` in the response), a plan may put an agent under another lead: one
team step per missing pair, and a membership an agent has is never removed. Without it a second
lead stays the error `team_two_leads`.

A plan no longer writes who belongs to whose team into an agent's role, description, instructions
or persona notes: the model is told to describe role and way of working only, and the check warns
(`text_names_agents`) where such a text names another agent by slug or name.

Where the kernel asks a confirmation before a team opens a member's capabilities to everyone
(`teams.reachConfirmation` in the inventory wiring), a plan marks the steps it expects to be asked
(`steps[].confirmation`, warning `reach_needs_confirmation`). That is a preview: a plan has no
field that confirms ahead and no compiled request carries `confirmBroadReach`. The route asks and
names what it would open (ADR 0388).

Security review of the plan (before the first release of these routes): a confirmation is bound to
its content. `agents[].confirmed_changes` holds tokens (`proposals[].token`: the field and a digest
of the value shown), so a follow-up prompt cannot put another text under an earlier confirmation; a
bare field name confirms nothing. `available_to_everyone` and a consultation's disclosure are off
again when a follow-up changes the capabilities concerned, a grant to an agent everyone may use is
a warning (`grant_to_agent_for_everyone`), and package texts reach the model cut and marked as
data.

An empty optional text in a model's answer (`role`, `description`, `instructions`, `area`,
`language`) states nothing and is dropped; before, an agent without a role made the model copy an
empty role and the whole answer failed as `workforce.malformed`. The model no longer sees an
empty `role` in the inventory.
