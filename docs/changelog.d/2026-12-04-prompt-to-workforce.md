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

A plan grants only capabilities installed on the instance; what a prompt asks for beyond that is
an open point. The model cannot make an agent available: `available_to_everyone` is forced to
`false` in its answer, and only the operator turns it on in the preview. A plan adds and never
removes. New audit action `workforce.plan_generate` (model, agents, length and SHA-256 of the
prompt, not its text). No migration, no new environment variable. Team steps need the team
relation of the workforce; without it they are listed as not runnable.
