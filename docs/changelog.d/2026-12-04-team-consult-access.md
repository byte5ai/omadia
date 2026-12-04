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
