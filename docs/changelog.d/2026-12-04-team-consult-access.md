### A team assignment lets the lead ask its members, who answer with their own rights (ADR-0387)

Owner decision of 2026-12-04. Until now a lead had to hold every system of its team to ask about
it (the intersection of ADR-0018), needed two switches and a grant per member, and its model got
the member's answer as one masked field it could not read. Now, when a person who may use the
lead asks and the lead consults a **direct** member of its team, the assignment itself is the
permission: no switch and no grant row, the member's own availability is not asked, the member
uses its own grants, and the lead's model reads the answer in the member's masked wording,
redacted once more by the lead's shield (`readableContribution.ts`). The lead may assess and
decide in its own voice; repeating the message or speaking for the member is still blocked (one
more PASS rule in the identity judge). Default terms without a grant row: all channels, no
memory, two calls a turn, fifty a day (`TEAM_CONSULTATION_TERMS`). The reading is one constant
(`LEAD_READS_MEMBER_ANSWER`). Unchanged: depth 1, direction, budgets, ledger, audience floor,
discretion, the member's own message; turns nobody started, a shared room in which not everybody
may use the lead, the instance default agent as lead and every consultation outside a team keep
ADR-0018 and ADR-0382. `consultation.ready` of the team routes is true for every member and
carries `by: 'team'`. The team routes refresh the broker's offering after a change. ADR-0384
(Proposed) is edited to match; `test/agentTeams.test.ts` now names the broker's two questions as
the only run-time reader of the relation. No migration.

**Operators:** making an agent a member of a team gives everybody who may use the lead what the
member delivers with its own rights. A lead no longer needs the systems of its team.

### Team consultation: later turns were refused, and the lead stayed silent

Seen live in `idaria-dev` on 2026-12-04 with the commit above. (1) After one answered
consultation every later one was refused with `discretion`. `discretion_flow_audit` named the
cause: `source:@idaria/memory-postgres:agent_lacks_grant`. The lead's `memory` call leaves the
plugin behind that base module as a source on the turn and on what it stored; no agent holds it
as a grant row, so the flow rule read it as a system the asked agent lacks. The broker now counts
the plugins behind the base modules as held by both agents (`baseModuleSystems`), for every
consultation. Towards a second member the turn also held the first member's source
(`source:@idaria/agent-odoo-accounting:agent_lacks_grant`): inside a team the member is now asked
with the person's own message of the turn instead of the lead's wording and starts with the
conversation's labels only, so nothing the lead read reaches it; the audit records what was held
back. Other violations, and every case outside a team, refuse as before. (2) The lead put its
assessment into a memory note and answered `NO_REPLY`. The readable result now tells it to give
the assessment the user asked for in its answer and to stay silent only when nothing beyond the
member's message was asked. The identity judge also passes "could not ask a colleague" without
what the colleague would have said. ADR-0387 items 7 and 8.

### Team routes report what the broker would do; the silence check is logged

`consultation` of `GET …/agents/:slug/team` and `PUT …/team/members/:member` said `ready: true,
by: 'team'` for every member, also when the lead is the instance default agent, for which
ADR-0387 gives no team consultation. Broker and routes now share one rule
(`consultation/teamConsultationStanding.ts`): the routes answer `ready`, `by` (`team`, `grant`
or `null`) and `reason` (`lead_is_default_agent`, `lead_not_active`, `member_not_active`,
`archetype`, or `null`). The one-time check after a silent end of a lead's turn now logs
`[consultation] silence-recheck asked|answered|kept-silent agent=<slug> turn=<id>`.

### Remembered team figures live only as long as their basis (ADR-0387 item 9)

A lead reads what its members answer and keeps conclusions. Until now those figures outlived
the assignment: with the accountant removed from the team, or its ERP grant taken away,
management could still quote the ledger from its memory, because the flow rule checks sources
only towards agents and integrations, never towards people. Now the broker marks every source
a member read for a lead that does not hold the system itself (`viaTeam` on the source label,
`readThroughTeam`), and anything that keeps such a label (a stored turn, a memorable, a plan, a
process, a memory note) is reused only while the agent reaches that system: it holds it itself,
or a direct, active member holds it (`ConsultationPort.reachableSystemsFor`, read fresh, at most
once per turn and only when a marked label is in play). The context assembler leaves such
subjects out before rendering (new `leaveOut` on `assembleForBudget`, exclusion reason
`withheld`), the session briefing is skipped in that turn, a memory note answers `view` and
edits with an error that says why, and the model gets a notice so it says that it cannot ask
anyone in its team right now instead of quoting from memory. The people egress holds the same
rule as the net (`team_source_unreachable`) with its own withheld line. Nothing is deleted: the
labels stay, and the knowledge is usable again when the member, its grant, or a grant of the
lead's own returns. Who may read it is unchanged (the conversation label), sources an agent
read itself carry no mark, and labels stored before this change are not covered. No migration:
the mark is an optional field in the stored JSON, and a damaged one reads back as unreadable.
Decided by the task coordinator under the owner's mandate of 2026-12-04; the owner released
the landing as a whole after seeing the rule and its live result (ADR-0387 item 9).

### A lead's answer from remembered team knowledge was withheld by the identity guard

Seen live in `idaria-dev` on 2026-12-04 with the commit above: with the basis back, discretion
released the remembered figure, and the lead's answer was withheld three times
(`identity_guard_blocked`, model layer, turns without a consultation). In such a turn no member
writes, so the judge had nothing to compare with and applied the strict rule of ADR-0379 to
"accounting reported …". A turn that reuses something that keeps a source read through the team
(a memory note, recalled context) while its basis holds now hands that text to the judge as
data (`IdentityJudgeRequest.teamKnowledge`, `AnswerRecordGate.noteTeamKnowledge`), with the rule
that the lead may state what this part contains and say whose figure it is, and is blocked when
it attributes to a colleague something the part does not contain or presents a memory as said
right now. No reference, no change. `labelTurnWithSubjects` now returns the labels it added.
ADR-0387 item 10.

### Team consultation with several leads of one member: tests and ADR-0387 item 11

Owner decision of 2026-12-04: an agent may have several leads (data model and routes change in
the team branch, ADR-0384). The consultation broker already decides per edge lead → member, so
no code changed here. `test/consultation/teamTwoLeads.test.ts` holds it: each lead is offered
the member and asks it, the person must be allowed to use the lead that asks, budgets are per
pair, removing one edge ends it for that lead only, and what a lead reaches for its remembered
team figures rests on its own members. ADR-0387 item 11 states the consequence: whoever may use
any one of a member's leads gets what the member delivers with its own rights.

### A lead learns its team from the kernel, each turn (ADR-0387 item 12)

Seen live in `idaria-dev` on 2026-12-04: a member added to a second lead was asked successfully,
and that lead told the person the member "does not belong to my team". Its instructions (written
by a plan) named two other members; the `consult` description listed all colleagues in one list
without saying who is in the team. The description now names the members of the agent's team as
of this turn first, says that this list takes precedence over instructions and memory, and
lists other colleagues apart (`ConsultTarget.teamMember`, from the same snapshot `consult` is
offered from, so nothing is told that is not offered). A member asked by its lead is told that
the asking agent leads a team it is a member of. The branch now includes the team branch with
several leads per agent (`8c55f4814`).

### Team consultation: five findings of the review before the first merge (ADR-0387 item 13)

Two reviews of the team branch (contracts, security) on 2026-12-04; nothing of this was live.
(1) The member's wording reached the lead's model without saying that it is data: the header of
the readable result now says so, and a line inside it cannot pose as a contribution header or as
the system's check (`asContributionData`). (2) A member's answer that repeats a surrogate of its
own shield (a name, an amount or a date of the person's message) could be read by the lead as a
real figure and calculated with: the member's turn now reports whether its shield vouches that
the wording holds none (`ConsultationRunResult.wireSurrogateFree`, set in a consultation run
only), and anything but a clear yes is interned whole, as outside a team; a redaction that ran
degraded no longer counts as redacted. A shield that cannot count its surrogates, or answers with
something that is not a number, is no yes either (`PrivacyTurnHandle.surrogateFree`). (3) A turn without an origin was read as a person's own
room on every channel: now only on web chat and API, otherwise no team. (4) In the identity
judge's user message a colleague's text or a remembered note could contain the divider `ANSWER
TO CHECK` or open a part of its own: both are neutralised in the data parts (`asJudgeData`).
(5) `consult` listed the team (name, short description) in a shared room without asking whether
everybody there may use the lead; the call itself was refused. The orchestrator now asks once
before the turn lists its tools (`ConsultationPort.teamRoomFor`,
`ConsultationTurnState.teamInRoom`), and without a yes no member is named. ADR-0387 item 9 now
states how it was decided (coordinator under the owner's mandate, landing released as a whole).

**Operators:** a lead no longer builds on a member's answer that repeats a name, an amount or a
date from the person's question; the person still gets the member's full answer.
