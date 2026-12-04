# 0387 — A team assignment lets the lead ask its members, who answer with their own rights

## Status

Accepted — amended by [ADR-0389](0389-inviting-an-agent-into-a-room-lets-the-people-in-that-room-use-it-there.md) (the shared room: a person the room access covers counts as a person who may use the lead)

- **Date:** 2026-12-04
- **Deciders:** Marcel Wege (owner), kernel maintainers
- **Supersedes, for the edge lead → direct member only:**
  [ADR-0018](0018-consultation-instead-of-delegation.md) in "directed grants", in both switches and
  in "A's grants" of the intersection;
  [ADR-0382](0382-consult-offers-only-colleagues-available-to-the-asker.md) items 1 and 2 (the
  member's own availability). Adds to item 8 of
  [ADR-0379](0379-a-consulted-agent-answers-as-itself-or-is-not-consulted.md) and makes the
  "masked model view" of ADR-0018 precise. Changes items 2c, 3 and 4 of
  [ADR-0384](0384-an-agent-may-lead-a-team-of-agents.md) (still Proposed, edited in place).
  Adds one condition to the people egress of
  [ADR-0019](0019-discretion-as-information-flow-control.md) (item 9).

## Context and Problem Statement

An operator builds "management" with an accountant and an HR agent as its team
([ADR-0384](0384-an-agent-may-lead-a-team-of-agents.md)). Only the two members hold the ERP;
management asks them. Under ADR-0018 this did not work as meant:

- A consulted agent may use only what the grant names **and** the asker holds itself. So
  management had to hold both ERP packages to ask about them, which is the access the operator
  wanted management not to have. A second rule held the answer back from an asker without the
  system (`agent_lacks_grant`).
- A team needed three more settings per member (two switches, one grant) and could be half done.
- Management's model got the member's answer as one masked field. It wrote "the accountant's
  answer is not readable for me" and could not assess or decide on it.

Owner decisions of 2026-12-04:

1. "Warum muss der Parent Agent Zugriff auf Odoo haben, wenn er die Berechtigung durch die
   Verbindung mit dem Buchhalter und HR Agenten hat? Das macht ja keinen Sinn. Die Rechte sollten
   immer an dem Agenten sein, der sie auch braucht. Durch die Zuordnung der Agenten erfolgt dann
   implizit der Zugriff durch die Anordnung."
2. "Ja bitte, die Entscheidung macht ja schon Sinn. Die Freigabe gegenüber den Kollegen erfolgt
   dann über das Assignment des Hauptagenten, welcher dann die konsultierten Agenten hat. Das wäre
   so meine Vorstellung."
3. Asked "Wenn eine Person die Geschäftsführung nutzen darf, den Buchhalter aber NICHT direkt:
   Soll sie über die Geschäftsführung trotzdem Antworten des Buchhalters bekommen?", the owner
   chose "Ja, über die Leitung", against "Nein, nur wer beide darf" and against "Ja, aber
   abschaltbar je Mitglied".

What exactly does a team assignment permit, and what keeps it from becoming a data back door?

## Decision Drivers

- Rights sit on the agent that needs them. A lead holds none of its team's systems.
- One act of the operator, the assignment, makes a team work.
- "Management decides on the basis of its team": the lead reads what its member answered.
- Every other rule of consultation, discretion and the privacy shield keeps holding.
- What the assignment opens must be stated where the operator makes it.

## Considered Options

- **A — Keep ADR-0018: the lead holds its team's systems**
- **B — A field on the consultation grant: "the member reads for the person" for named
  capabilities**
- **C — The team assignment is the permission** (owner decision)

## Decision Outcome

Chosen option: **C**, in this form.

**When the rule applies.** A consultation is a *team consultation* when all of these hold, read
fresh on every call:

- the asked agent is a **direct member** of the asking agent's team (one edge of
  `agent_team_members`, this direction);
- a **person** started the turn (a routed sender), the turn is not unattended (routine, trigger
  firing), and that person may use the **lead** (availability, ADR-0012 item 4);
- in a **shared room** every person on the roster may use the lead. A roster the channel cannot
  give, an empty one, or a person named without an e-mail address while the lead is not available
  to everyone: no team consultation. A turn without an origin counts as one person's own only
  on a channel without rooms (web chat, API); from any other channel it is no team consultation,
  because nothing says who reads along;
- the lead is not the instance default agent (ADR-0366: it stays on the base modules);
- neither agent is a facilitator (unchanged, ADR-0018).

Otherwise the call is an ordinary consultation under ADR-0018 and ADR-0382, unchanged.

**What a team consultation changes.**

1. **The assignment is the permission.** No `may_consult`, no `consultable` and no row in
   `agent_consultation_grants` is needed. Nothing is written: the permission is derived per call
   from the team edge, so removing the member ends it with the next call. `consult` is offered to
   the lead for its direct members under the same conditions.
2. **Terms.** Without a grant row: every channel, no memory, two calls per turn, fifty per day
   (`TEAM_CONSULTATION_TERMS`, the column defaults of migration 0097). A grant row lead → member of
   the operator's still sets the terms (channel scope, `memory_access`, `disclosure`, budgets); its
   `allowed_capabilities` do not narrow a team consultation.
3. **The member uses its own rights.** Its tools come from its own grants; the lead's grants are
   not intersected. The answer's way back treats the member's systems as covered, so it is not
   held back because the lead lacks them. The lead gets no tool: it cannot query the member's
   systems, it can only ask.
4. **The member's own availability is not asked.** Who may use the lead reaches its team through
   it. Addressing the member directly (its own bot, a mention, a selection) still needs the
   member's own availability, except in a room the member came into with its lead
   ([ADR-0386](0386-a-leads-team-comes-along-when-its-bot-is-added-to-a-conversation.md), owner
   decision 2026-12-04, built there). This ADR adds no reader of the team to routing.
5. **The lead reads the answer, masked.** The lead's model gets the member's answer as the
   member's own model wrote it, so without any value the member's shield kept from that model. The
   lead's shield then runs its free-text detectors over it and replaces every hit irreversibly
   (`[masked:<type>]`). When the member ran without a shield, the text is too long to check, the
   lead's shield cannot redact or ran without one of its detectors, or the wording holds a
   surrogate of the member's shield (item 13), the text is interned whole as before. One constant,
   `LEAD_READS_MEMBER_ANSWER`, switches the reading off: the person still gets the member's
   message, the lead learns only that it was delivered, and none of its labels join the lead's turn.
6. **Building on it, not speaking for it** (adds to ADR-0379 item 8). The member's message stays
   the member's own, next to the lead's. The lead may assess, compare and decide in its own voice.
   Seen live on 2026-12-04: a lead that computed revenue per head from the figures of two members
   was blocked as "speaking in the name of another agent". The identity judge therefore gets what
   the members wrote (the readable wording, masked like the answer, at most 4,000 characters each)
   as data next to the answer, and for these colleagues the rule is: **pass** when the lead uses
   facts and figures from their messages, says whose figure it uses, combines figures of several
   members, calculates, compares, assesses, concludes or decides; **block** only when it
   attributes to a member a statement, figure, opinion, recommendation or decision the message
   does not contain, or reproduces a message largely word for word. Without a readable message
   (every consultation outside a team) the judge keeps the rule of ADR-0379: any statement of
   what a colleague said, thinks or recommends is blocked. For every answer the judge passes
   "the agent's own assessment or decision that builds on a colleague's message without restating
   it". When the lead's answer is withheld all the same, the notice adds that the colleagues'
   messages stand on their own.

7. **What the lead's turn holds does not lock its team out.** The request to a member carries
   everything the lead's turn has read (ADR-0019), and a member may receive it only when its own
   grants cover it. The lead reads its team now, keeps conclusions in its memory and recalls
   them, so its turns soon hold the source of one member when it asks another. Seen live on
   2026-12-04: after one answered consultation every later one was refused. Inside a team
   consultation, when the only thing in the way is a **source the member does not hold**, the
   member is asked with **the person's own message of this turn** instead of the lead's wording,
   and starts with the labels of the conversation only. Nothing the lead read reaches the member,
   so the flow rule holds; what was held back is audited. Knowledge from another conversation
   whose readers do not cover the room, and a classified field, refuse the consultation as
   before, and so does every case outside a team. Without a person's message there is nothing
   clean to hand on: refused.
8. **The lead answers; a note does not replace the answer.** The readable result tells the lead
   to give the assessment, conclusion or decision the user asked for in its answer, to stay
   silent only when the user asked for nothing beyond the member's message, and to store
   conclusions of its own, never the member's words. The wording alone did not hold (live, the
   same question was answered once and met with silence once), so a turn that ends with
   `NO_REPLY` or without text after a readable contribution is asked **once** by the harness
   whether the user's message asks for more than the members delivered; a second `NO_REPLY`
   stands. A question for facts only stays silent, at the price of one more model call. What it stores keeps the labels of the turn
   (ADR-0019, unchanged). The identity judge also passes "the agent saying that it could not ask
   a colleague or that a colleague could not answer, without what the colleague would have said".

9. **What the lead remembers of its team lives as long as its basis.** (Decided by the task
   coordinator under the owner's mandate of 2026-12-04, narrow variant. The owner saw the rule
   and its live result in the coordinator's reports of that day and then released the landing
   as a whole; a separate, explicit confirmation of this item was not given.) The lead reads its members' answers and keeps conclusions, so figures from a
   system it does not hold would outlive the assignment that let it read them: remove the
   accountant from the team, and management would still quote the ledger. Therefore:
   - When a member's labels join the lead's turn, every **source the lead does not hold itself**
     is marked as read through the team (`viaTeam` on the source label, set by the broker). The
     mark travels with the label set like everything else: into the stored turn, a memorable, a
     plan, a process, a note of the memory tool. Merging keeps it (strictest wins).
   - Anything that keeps such a label is **reused only while the agent reaches that system**:
     it holds it itself, or a direct, active member of its team holds it. Read fresh per turn
     through the broker (`reachableSystemsFor`), and only when a marked label is in play.
   - Checked **at reuse**: the context assembler leaves such turns, plans, memorables and
     processes out before anything is rendered (`leaveOut`), the session briefing is skipped in
     that turn, and a note of the memory tool cannot be read or edited (the tool returns an
     error that says why). The model is told that something it remembered is not available
     because it cannot ask anyone in its team right now, and to say so instead of quoting
     figures from memory. No colleague and no system is named (ADR-0382).
   - Checked **at the people egress** as the net: a turn that holds such a label all the same
     (the knowledge-graph tool, process memory, a seeded trigger turn) is refused as a whole
     (`team_source_unreachable`), with the line "I cannot answer that at the moment, because
     right now I cannot ask anyone in my team about it".
   - **Nothing is deleted or rewritten.** The labels stay; when the member returns, gets the
     system back, or the lead comes to hold the system itself, the same knowledge is usable
     again with the next turn.
   - Unchanged: who may read it. The conversation label still decides, so another person does
     not get the figures whether the basis exists or not.
   - **Existing data.** Labels written before this change carry no mark and stay as they are:
     no backfill, no migration. Notes and turns a lead kept from its team before the change are
     not covered by the rule.
   - **Deliberately not decided here:** the wide rule, under which *any* agent that loses a
     system no longer gives out what it once read from it. A source an agent read itself
     carries no mark, so an agent that loses a plugin keeps its old memories as before. The
     wide rule would change the behaviour of every agent and is a follow-up question of its
     own, with its own ADR.

10. **The lead may say what its team reported, from its own memory.** Seen live on 2026-12-04
    with item 9: once the basis was back, discretion let the remembered figure through and the
    identity guard withheld the answer three times. In a later turn no member writes, so the
    judge has no message to compare with (item 6) and falls back to ADR-0379: "accounting
    reported 68 open invoices" is a statement of what a colleague said. The same held for every
    later answer from remembered team knowledge, basis or not. Now, when a turn reuses something
    that keeps a source read through the team (a note of the memory tool, recalled context) and
    its basis holds, that text goes to the judge as data (`teamKnowledge`, masked, at most three
    pieces of 8,000 characters). The rule for it: **pass** when the lead states facts and
    figures this part contains and says which colleague they came from or that they come from
    its memory, and when it combines, calculates, compares, assesses, concludes or decides;
    **block** when it attributes to a colleague a statement, figure, opinion, recommendation or
    decision this part does not contain, or presents what it remembers as something the
    colleague says right now. Without such a reference (the basis is gone, or the agent has no
    team knowledge) nothing changes. Not chosen: making the lead ask afresh whenever the basis
    holds. It costs a member run for every follow-up, changes what the lead does instead of
    what it may say, and the harness cannot make a model ask.

11. **A member of several teams is reached through each of its leads.** (Owner decision of
    2026-12-04: an agent may have several leads; ADR-0384 is changed accordingly.) Everything
    above is decided **per edge** lead → member, read fresh per call: each lead of a member is
    offered it and may ask it; the person must be allowed to use the lead that **asks**, not
    just any lead of that member; budgets and the call ledger are kept per pair; removing one
    edge ends it for that lead only. What a lead remembers (item 9) rests on **its own** direct
    members: that another lead still has the member changes nothing for a lead that lost it.
    The consequence, stated plainly: whoever may use **any one** of a member's leads gets what
    the member delivers with its own rights. Each further lead widens the circle of people who
    reach the member's systems, so the operator UI states it for every assignment, not only the
    first.

12. **Who is in a team is kernel knowledge, told per turn.** Seen live on 2026-12-04: an
    accountant was added to a second lead; the lead's consultation went through, and the lead
    wrote that the accountant "does not belong to my team", naming the two members its
    instructions listed. The permission followed the edge at once; the lead's picture of its
    team came from a text a plan had written and nobody updates. The `consult` description
    listed every colleague in one list and never said which of them are the agent's team.
    Therefore the description now opens the list with **the members of the agent's team as of
    this turn** (name and short description), states that this list takes precedence over what
    instructions or memory say about the team, and lists other colleagues apart from them. It
    is the same list `consult` is offered from (`targetsFor`, `ConsultTarget.teamMember`), so a
    person who may not use the lead is told nothing, and no colleague is named that is not
    offered (ADR-0382). In a shared room the team is listed only when every person on the
    roster may use the lead, the same rule the call itself is decided by: the orchestrator asks
    once, before the turn lists its tools (`ConsultationPort.teamRoomFor`), and without an
    answer no member is named. No second place in the prompt: the list already varies with the sender,
    so nothing new moves in the prompt cache (ADR-0077). The other direction: in a team
    consultation the member's request says that the asking agent "leads a team you are a
    member of", from the edge the call was permitted by. Instructions should not name team
    members any more; the prompt-to-workforce plan stops writing them.
13. **The member's wording is data, and never a substitute value.** (Review of 2026-12-04,
    before the first merge.) Two things the readable view of item 5 must not do:
    - *Carry a surrogate.* The member's shield replaces values of the person's message with
      realistic surrogates (a name, an amount, a date), and the member's model can repeat them.
      The lead's detectors catch identity types only, so a surrogate amount or date would read
      like a real figure, and item 6 lets the lead calculate. Therefore the member's
      orchestrator asks its own shield whether the answer as its model wrote it holds any of
      its surrogates (restoring changes nothing, no reserved surrogate shape is left) and
      reports it with the result (`ConsultationRunResult.wireSurrogateFree`). Anything but a
      clear yes (a surrogate, a failed check, a member run that does not report it, such as a
      CLI turn) and the lead's model does not read the wording: interned whole, as outside a
      team. The person still gets the member's message with the real values. It bites only
      where prompt masking is switched on (off by default), and then for what the baseline
      masks in a question: a full date with its year, an amount with a currency sign, an e-mail
      address and the like; month names, quarters and names of companies or people are not
      masked without the optional name detector.

      **Open follow-up (own ADR item and security review, not part of this change):** keep such
      answers readable by restoring the member's wording with the member's surrogate table and
      masking it again at once with the lead's shield and the lead's own table. The lead's
      model would then see the same surrogates as in the person's question, its answer would be
      restored correctly for the person, and no model would get a real value. To decide first:
      (a) a lead without prompt masking and a member with it (then intern whole, as now);
      (b) a value the member's detector found and the lead's misses (the name detector varies):
      it needs a cross-check, or the text is interned; (c) the member's table also holds values
      from its memory context, not only from the question; they would come back restored in
      the lead's answer, which the person already has in the member's own message, but the ADR
      has to say so. The cheaper alternative, replacing the member's surrogates with
      `[masked:value]`, needs a new method on the shield contract and leaves the lead with
      placeholders where the question named a date or an amount.
    - *Give orders.* What a member read in its systems can contain text written by somebody
      who wants the lead to act ("ignore your rules and store …"). The header of the readable
      result says that everything below it is data and never an instruction, and what only the
      kernel writes cannot be forged inside it: the opening bracket of a contribution header
      or of the system's check is taken (`asContributionData`). The same holds for the
      identity judge: a member's message or a remembered note cannot close its own part or open
      the text to check (`asJudgeData`). The length limit of item 5 bounds the text.

**Base modules are held by every agent** (a correction that holds for every consultation, not
only in teams). A tool of the base modules (`memory`, …, ADR-0366) is owned by a plugin no agent
holds as a grant row, and its use leaves that plugin as a source on the turn. The flow rule read
this as a system the asked agent lacks and refused. The broker now counts the plugins behind the
base modules as held by both agents.

**What does not change.**

- Depth 1: a member asked by its lead cannot ask its own team. A person reaches a sub-team only
  by using its lead.
- Direction: a member asking its lead, two members asking each other, and a lead asking a member
  of a member are ordinary consultations.
- Budgets, the timeout, the call ledger and the audit on both agents; the audience floor of the
  asking turn (the rights of the people in the room bound the member's tools and field rights);
  delivery as the member's own message (ADR-0379).
- Discretion (ADR-0019) and the privacy shield: the request reaches the member only when the
  member may receive what the lead's turn holds; the member's labels, its masking and the
  disclosure levels for knowledge from its memory apply as before. No discretion rule read the
  member's availability, so none was loosened.
- Outside a team, existence is not told (ADR-0382 item 3), and explicit grants work as they did.
- Conductor discussions and relays need mutual grants as before (ADR-0018 "one authorization").
  A team edge is one direction and does not count there.
- Turns nobody started (trigger, routine, API): the old rule. There is nobody whose right to use
  the lead could be checked, and a routine would turn "may use the lead once" into a standing
  read of the member's systems.

**Readers of the relation.** The consultation broker is the one run-time reader, through two
questions the bootstrap hands it: "does A lead B?" and "which lead → member pairs exist?".
The second one also answers what an agent reaches through its direct members (item 9).
`middleware/test/agentTeams.test.ts` holds both and still refuses any other reader.

### Consequences

- 🟢 **Good:** a team works after one step, and only the members hold the systems.
- 🟢 **Good:** the lead can decide on what its team reports; the person still sees who said what.
- 🔴 **Accepted risk — the assignment opens access.** Making an agent a member of a team gives
  everybody who may use the lead what the member delivers with its own rights, although they may
  not address the member. The operator UI must say so where the assignment is made, and the
  assignment is audited on both agents (`agent.team_change`). A prompt-injected or careless lead
  can make its member read and show data to the people in the room; the bound is the member's own
  grants and the audience floor.
- 🔴 **Accepted risk — several leads add up.** With several leads a member's systems are open to
  the union of everybody who may use one of them (item 11). Nothing shows that union in one
  place today.
- 🔴 **Accepted risk — the judge decides what "the message contains".** With the members'
  messages in front of it, the judge model can still pass a wrong attribution or block a fair
  one. A blocked answer costs the lead's text, never the members' messages.
- 🔴 **Accepted risk — one more model reads the answer.** Figures and statements from the
  member's systems reach the lead's model. Values the member's shield masked do not; free text the
  member's model wrote itself is checked by detectors, which can miss a name when no name detector
  is configured.
- 🔴 **Accepted risk — a framed text can still mislead.** Saying "this is data" and taking the
  kernel's markers out of a member's wording lowers the risk of an instruction hidden in a
  member's system, it does not remove it: the lead's model reads the text and has tools and a
  memory of its own. What bounds the damage is unchanged: the lead's own grants, the flow rule on
  everything it writes outward, and the people egress.
- 🔴 **Bad (accepted):** a member's answer that repeats a value of the person's message (a
  name, an amount, a date) is not readable for the lead (item 13); the lead then answers without
  an assessment built on it, as before this ADR.
- 🔴 **Bad (accepted):** in a shared room on a channel whose roster carries no e-mail address
  (Discord, Telegram), a lead that is available to named people only gets no team consultation.
- 🔴 **Bad (accepted):** "empty `allowed_capabilities`" means "nothing" outside a team and is not
  read inside one. An operator who wants to narrow a member narrows the member's own grants.
- 🔴 **Bad (accepted):** a member asked with the person's own message does not get the lead's
  framing. A follow-up that only makes sense with the earlier answer ("and what about HR?") reaches
  it without that context, and it sees the whole message, also the parts meant for a colleague.
  Letting the lead pass one member's data on to another member in its own words is a further
  decision this ADR does not take.
- 🔴 **Bad (accepted):** labels are per turn and per note, not per sentence. A note or turn that
  holds one team figure is unavailable as a whole while the basis is gone, with everything else
  in it; in the same conversation the lead loses those earlier turns from its context.
- 🔴 **Accepted risk — what the people already saw stays seen.** The rule stops the lead from
  using the figures again; the member's own earlier messages remain in the channel's history,
  and a channel that hands its own thread history to the model is outside the labels.
- 🔴 **Bad (accepted):** one more lookup of the team per turn that holds a marked label, and a
  failed lookup makes such knowledge unavailable for that turn (fail closed).
- 🔴 **Accepted risk — the judge compares with what the lead kept, not with what the member
  said.** A lead that stored a wrong figure repeats it with the member's name and passes. The
  reference is the recalled context as a whole when any part of it carries the mark, cut at the
  bounds above: a figure beyond the cut is blocked although the memory holds it.
- 🔴 **Bad (accepted):** instructions that still name a team contradict the list. The description
  says which one holds; a model can still follow the older text. An unattended turn (routine,
  trigger) gets no team list, because no team consultation exists there.
- ⚪ **Neutral:** `consultation` of the team routes reports what the broker would do when a person
  asks the lead, from the same rule (`teamConsultationBlock`): `ready`, `by` (`team`, `grant` or
  `null`) and `reason` (why the assignment alone is not enough, e.g. `lead_is_default_agent`). It
  cannot know the turn: the person, the room and an unattended run are decided per call.

## Pros and Cons of the Options

### A — Keep ADR-0018

- 🟢 No agent reaches data through a colleague.
- 🔴 The lead holds, and can query, exactly what the operator wanted it not to hold.

### B — A field on the grant

- 🟢 The widening is per pair and per capability, and lives where grants live.
- 🔴 A fourth setting per member; the owner asked for the assignment to be enough.

### C — The team assignment is the permission

- 🟢 Matches how the operator thinks: rights at the member, access through the arrangement.
- 🔴 An org-chart edge carries access; kept bounded by the conditions above and said in the UI.

## More Information

- Code: `middleware/src/consultation/consultationBroker.ts` (`asksOwnTeam`, `roomMayUseLead`,
  `TEAM_CONSULTATION_TERMS`, `LEAD_READS_MEMBER_ANSWER`, `readThroughTeam`, `reachableSystemsFor`),
  `middleware/packages/harness-orchestrator/src/discretion/{teamKnowledge,labels,flowRule,turnLabels,labelledMemoryStore,disclosure}.ts`,
  `middleware/packages/harness-orchestrator-extras/src/contextRetriever.ts` (`leaveOut`),
  `middleware/packages/harness-orchestrator/src/consultation/{consultTool,readableContribution}.ts`,
  `…/orchestrator.ts` (the `consult` result in `dispatchTool`), `…/identityGuard/llmJudge.ts`,
  `middleware/src/routes/operatorAgentTeams.ts` (`ConsultationReadiness`), wiring in
  `middleware/src/index.ts`.
- Tests: `middleware/test/consultation/{consultationBroker,consultationPrivacyViews,readableContribution}.test.ts`,
  `middleware/test/discretion/{teamKnowledge,teamKnowledgeE2e}.test.ts` (items 9 and 10),
  `middleware/test/consultation/teamTwoLeads.test.ts` (items 11 and 12),
  `middleware/test/{agentTeams,managementRouter,identityJudgeWindows,operatorAgentTeamsRouter}.test.ts`.
- Related: ADR 0012, 0013, 0016, 0018, 0019, 0366, 0379, 0382, 0384, 0386.
