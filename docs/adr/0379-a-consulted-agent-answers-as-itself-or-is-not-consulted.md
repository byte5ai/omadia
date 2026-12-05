# 0379 — A consulted agent answers as itself, or is not consulted

## Status

Accepted — superseded in part by [ADR-0382](0382-consult-offers-only-colleagues-available-to-the-asker.md)
(item 3: availability decides whether B is offered and consulted) and
[ADR-0383](0383-the-identity-judge-reads-long-answers-in-overlapping-windows.md) (item 8: the
judge's excerpt is overlapping windows, not the last 8,000 characters); amended by [ADR-0387](0387-a-team-assignment-lets-the-lead-ask-its-members-with-their-own-rights.md) (item 8: the lead may combine and judge what its members reported; the judge reads the members' messages) and [ADR-0390](0390-a-turn-keeps-what-colleagues-contributed-and-the-tail-shows-it-as-theirs.md) (the asking agent's turn keeps what it received of a contribution)

- **Date:** 2026-12-03
- **Deciders:** Owner (byte5)
- **Supersedes:** the "Delivery" rule of [ADR-0018](0018-consultation-instead-of-delegation.md)
  (A's message carries B's contribution with an attribution when B has no identity there)

## Context and Problem Statement

[ADR-0018](0018-consultation-instead-of-delegation.md) lets agent A consult agent B. B's own
identity posts the contribution where it is present, "otherwise A's message carries it with a
plain attribution". Only the second half was ever built: every contribution arrived as a block
inside A's message ("Paul (consulted by Karen)"), with a preamble of A around it. To the reader
that is A speaking for B, the thing [ADR-0013](0013-speaker-stamping-and-identity-guard.md)
excludes. In the web chat the contribution was not shown at all.

Where may an agent be consulted, and whose message is its answer?

## Decision Drivers

- An agent speaks in its own name or not at all; a name inside another agent's message is a second,
  weaker claim about the speaker (the rule of [ADR-0126](0126-conductor-agent-dialogue-is-relayed-by-the-kernel.md)).
- No hidden delegation: what B contributes is visible as B's.
- A must be able to tell the person why it did not ask B.
- Discretion, grants and budgets stay as they are.

## Considered Options

- **A — B must have an identity of its own in the conversation and answers through it; otherwise no
  consultation**
- **B — Keep the attributed block in A's message as a fallback**
- **C — Post B's answer through the shared bot with a name line**

## Decision Outcome

Chosen option: **A**.

1. **Precondition, checked by the broker before B runs** and before any budget is used. B is
   connected to the conversation A's turn came from when one of these holds:
   - **Web chat** of a signed-in account: every agent has its own persona there. A routine that
     delivers into the web chat does not count: its delivery is one message of A.
   - **Group conversation in a messenger:** the channel posts as a named identity
     (`supports.asChannelKey`), B has its own provisioned bot (`channelIdentityFor`), and that bot is
     in the conversation. Teams: a row in `teams_conversation_refs`. Other channels: the bot can read
     the group's roster as itself.

   Everything else, and everything that cannot be determined, is not connected.
2. **Refusal:** `not_connected`, a typed `consult` result with the reason and what the person can
   do (write to B, add B to the conversation, use the web chat). A explains it and does not answer
   in B's place. The reason and the ways out are told **only when B is available to the person who
   asks** (owner decision 2026-12-03): the availability routing applies, for the sender the turn was
   routed for (`currentRoutedSender`, kept by `managementChatAgent`; `TurnOrigin.principal` is another
   form in Teams). Otherwise, also when the sender is unknown, A learns neither the name nor a cause
   and says only that it cannot ask a colleague here. The same holds for `not_consultable`,
   `no_grant` and `channel_not_granted`.
3. **B's availability does not decide whether B is consulted.** The operator's grant A→B decides, as
   before; availability only decides what a refusal tells.
4. **Delivery:** in a messenger the kernel posts B's answer through B's bot while A's turn runs,
   with B's words only and the AI marking every own-identity post carries. In the web chat the
   contribution travels on the answer and the UI shows it as B's own message.
5. **`SemanticAnswer.contributions`** lists only what the kernel did not post: web contributions and
   failures. No renderer puts a delivered contribution inside A's message.
6. **Failure:** when B's run fails, B's bot says that B could not answer. When B's post does not
   arrive, A gets neither B's text nor its labels, and the harness's failure line goes out with A's
   answer (when the channel split a long text and only a part arrived, it says so). What B's bot
   posts for B, the failure and the `existence` text of a withheld answer, is a kernel template in
   the first person; a line about B in the third person appears only with A's answer. A failure is
   never dropped, also when A's answer is withheld, and B's words never go out
   under A. An answer of B that its own identity guard or verifier refused counts as a failure: the
   notice is the harness's, not B's.
7. **One request, one set of contributions.** A verifier re-entry of A's turn replays `consult`
   without running it; what B contributed in the first pass travels with the pass that is delivered.
   A verifier-blocked answer keeps the contributions, as the identity guard does (INV-5); an answer
   refused by discretion keeps the failure lines only.

8. **A may stay silent, or say that B answered.** With nothing to add, A answers `NO_REPLY`. The
   identity guard's deterministic layer no longer blocks the bare fact ("Paul hat geantwortet.",
   "Pauls Antwort steht oben."), only as a whole sentence; the model layer still reads it, and
   anything attributed to B stays blocked. A streamed sentence that names nobody can attribute words
   through the one before it ("Er empfiehlt, zu warten."). So after any released text the model layer
   looked at, everything that follows goes to the judge with the whole answer, in portions of at
   least 1,500 characters (`JUDGED_PORTION_CHARS`) and at the end. That also closes the same gap for
   plain mentions, at the price of less fluent streaming after one and at least one more judge call.
   After a `consult` in the turn, answered or refused, the whole answer is judged whether it names
   anybody or not ("Er hat geantwortet. Er empfiehlt Q3."). The judge gets the names of the colleagues
   asked or mentioned explicitly, because its excerpt is the last 8,000 characters. Those names come
   from the agent directory only; a `consult` argument that names no listed colleague counts as "a
   colleague", so no text of the model reaches the judge's instructions.

### Accepted consequences

- **No consultation in a one-to-one chat of a messenger**, also when B has its own bot: the chat
  holds the person and A's bot, B cannot be in it. Wanted by the owner.
- **The shared (default) bot is never an identity of its own**, not even for the agent it answers
  as by default: A may be speaking through the same bot. This is stricter than ADR-0126, which lets
  a discussion speak through the default bot when it resolves to the speaker. An instance with one
  Teams bot has no consultations in Teams until its agents get their own bots. Wanted by the owner.

### Discretion at the earlier egress

B's message now leaves before A's answer is checked. No check is lost: what the broker delivers has
passed the `agent` egress rule with the readers of A's room. That rule is at least as strict as the
`people` egress of the same room: the context rule is the same and a classification never passes.
Field rights act inside B's run, which masks for the room's readers.

### Consequences

- 🟢 **Good:** The chat shows who speaks; A's preamble and the block are gone.
- 🟢 **Good:** A refused consultation is explained instead of silently worked around.
- 🔴 **Bad:** Fewer places where a consultation works (see above).
- 🔴 **Bad:** In a Teams channel thread B's bot needs a reference to that thread, as for discussions.
- 🔴 **Bad:** In Slack the conversation is the channel, not the thread: asked in a thread, B answers
  in the channel. The readers are the same. A thread in `ConversationSendOptions` would fix it.
- 🔴 **Bad:** B's message can appear although A's own answer is withheld afterwards. B's words were
  allowed for that room on their own labels.
- ⚪ **Neutral:** The details element of A's answer no longer lists a colleague whose message stands
  in the chat; the call ledger (`agent_consultation_calls`) records every call.

## Pros and Cons of the Options

### B — Attributed block as a fallback

- 🟢 Works with one bot.
- 🔴 A speaks for B; two presentations of the same thing.

### C — Shared bot with a name line

- 🟢 Works with one bot, a message per agent.
- 🔴 The sender the chat shows is not the speaker; contradicts ADR-0013 and ADR-0126.

## More Information

- Code: `middleware/src/consultation/{contributionDelivery,consultationBroker}.ts`,
  `middleware/packages/harness-orchestrator/src/consultation/consultTool.ts`,
  `middleware/packages/harness-channel-sdk/src/plainAnswer.ts`.
- Tests: `middleware/test/consultation/{contributionDelivery,consultationBroker,consultToolBudget}.test.ts`.
- Unchanged: ADR-0018 apart from delivery, [ADR-0016](0016-least-privilege-and-the-agent-envelope.md),
  [ADR-0019](0019-discretion-as-information-flow-control.md),
  [ADR-0238](0238-agent-canvas-writes-configuration-explicitly.md) (the canvas line is still the grant;
  it now says where it takes effect),
  [ADR-0366](0366-the-instance-default-agent-holds-only-the-base-modules.md).
