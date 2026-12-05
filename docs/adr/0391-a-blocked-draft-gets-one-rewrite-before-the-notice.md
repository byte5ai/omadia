# 0391 — A draft the identity guard blocks gets one rewrite before the notice

## Status

Proposed

- **Date:** 2026-12-04
- **Deciders:** Owner (byte5), task coordinator under the owner's mandate of 2026-12-04 („Alles direkt sauber umsetzen“)
- **Supersedes:** — (amends [ADR-0013](0013-speaker-stamping-and-identity-guard.md): a blocked answer no
  longer goes straight to the notice)

## Context and Problem Statement

The identity guard ([ADR-0013](0013-speaker-stamping-and-identity-guard.md),
[ADR-0379](0379-a-consulted-agent-answers-as-itself-or-is-not-consulted.md),
[ADR-0383](0383-the-identity-judge-reads-long-answers-in-overlapping-windows.md)) replaces a blocked
answer with a `system` notice. Live on 2026-12-04 (v0.262.0) a person asked the lead `ceo` in a Teams
group chat whether it would give them their own address but not a colleague's. No consultation ran.
The draft said what a team member would hand out; the guard blocked it correctly and the person saw
only "CEO's answer was withheld because it spoke in the name of another agent or a person." The rule
held, the turn was lost: the agent could have answered the question in its own voice.

ADR-0387 item 8 already met the same shape for silence: a turn that ends with `NO_REPLY` after a
readable contribution is asked **once** by the harness whether more is due, and a second `NO_REPLY`
stands. Should a blocked draft get the same one chance, and how does the loop learn of the block
when the guard wraps the agent from outside and decides last?

## Decision Drivers

- The rule of ADR-0379 stays: nothing said in another agent's or a person's name reaches anybody.
- Nothing of a blocked draft reaches a person, the agent's memory, the record or a log
  ([ADR-0382](0382-consult-offers-only-colleagues-available-to-the-asker.md), discretion of
  [ADR-0019](0019-discretion-as-information-flow-control.md)).
- Bounded cost: one more model round at most, never a loop, never on a turn that already ran long.
- No side effect runs twice: tools the turn called (a consultation, a write) are not called again
  just because the wording failed.

## Considered Options

- **A — The loop asks the guard before it ends the turn; a blocked draft is written once more inside
  the same turn**
- **B — The guard wrapper re-runs the whole turn with an extra instruction**
- **C — Keep the notice; tune the prompt so fewer drafts are blocked**

## Decision Outcome

Chosen option: **A**.

1. **The check meets the loop through the turn's record gate.** The identity guard wrapper offers a
   check on the turn's `AnswerRecordGate` (`offerIdentityRewrite`). Before the orchestrator ends a
   turn with text (not silence, not a tool call, not the forced last round), it asks
   (`identityRewrite`). Streaming: the wrapper already gated the streamed draft sentence by sentence,
   so the answer is what that gate decided, plus a check of the held tail; when nothing streamed
   through the gate (a verifier holds the preview), the draft is checked whole. Non-streaming: the
   draft is checked whole and a pass is reused for the delivered answer when it is that very text
   without restored values, so a kept draft is not judged twice.
2. **Only a `blocked` verdict is rewritten.** `unavailable` (judge timeout, error, no judge) keeps
   the notice: a second call would fail the same way and double the wait.
3. **Once per turn.** The gate grants one rewrite; a later ask in the same turn, also from a verifier
   re-entry, gets nothing. The rewrite passes the guard like any answer: a second block stands and
   the notice of ADR-0013 goes out as before (with the colleagues' note of ADR-0387 item 6).
4. **Time limit.** No rewrite once the turn has run `IDENTITY_REWRITE_MAX_TURN_MS` (60 s) or its
   turn budget is used up. The model round itself has the loop's usual limits (iterations, budget).
5. **What the model is told** (`identityRewriteInstruction`, fixed wording, marked as a check by the
   system): the answer was not delivered, and why, as one of four fixed reasons (a human claim,
   another agent's identity, a quote or report of someone's words, or the judge's general finding).
   It speaks only for itself; when the user needs a colleague, it asks with `consult` where the turn
   offers it, or says it cannot answer for them, never what they would answer; it does not repeat
   the draft or mention the check. No name, no word of the draft and no reason text of the judge
   reach the instruction. The draft stays in the turn's own model context (the model wrote it), as
   every earlier round does; it is never stored.
6. **The preview.** A streamed draft is taken back before the rewrite streams: the orchestrator
   retracts the turn's preview, the wrapper retracts what its gate had released to the client and
   starts a new gate. A client ends with the rewrite only.
7. **Record and audit.** The turn's record carries the verdict of the delivered (or withheld)
   rewrite with `firstDraft` (`outcome: 'blocked'`, layer, latency, rule) — plugin-api 1.117.0,
   `TurnIdentityGuardVerdict.firstDraft`. The log says `[identity-guard] … rewrite=asked layer=… rule=…`,
   `rewrite requested agent=… turn=…` and at the end `rewrite=kept` or `rewrite=withheld`. A withheld
   rewrite is kept out of memory exactly like a withheld draft (the record gate drops the answer and
   the held fact extraction).

### Accepted consequences

- 🟢 **Good:** A question the agent can answer in its own voice gets that answer instead of a notice.
- 🟢 **Good:** Same pattern as the silence re-check (ADR-0387 item 8): one more round, decided by the
  harness, a second refusal stands.
- 🔴 **Bad:** A blocked turn costs one more model round and one more guard check (up to the judge's
  8 s), i.e. the person waits longer before they get either the rewrite or the notice.
- 🔴 **Bad:** Answers that bypass the orchestrator's loop (fast lane, facilitator, fixed answers) keep
  the old behaviour: they have no loop to ask. They speak in fixed or planned forms and are rarely
  blocked.
- ⚪ **Neutral:** The judge is not told that the text is a rewrite; it judges it like any answer.

## Pros and Cons of the Options

### A — Ask in the loop, rewrite inside the turn

- 🟢 The model keeps the turn's tool results; nothing runs twice.
- 🟢 The record holds one turn with one answer.
- 🔴 Needs a seam between the outermost wrapper and the loop (the record gate already is one).

### B — The wrapper re-runs the turn

- 🟢 No change in the loop.
- 🔴 Every tool runs again: a consultation posts twice, a write is repeated, records are written twice.

### C — Keep the notice

- 🟢 No cost.
- 🔴 The live case stays: a correct rule, a lost answer.

## More Information

- Code: `middleware/packages/harness-orchestrator/src/identityGuard/identityRewrite.ts`,
  `answerRecordGate.ts` (`offerIdentityRewrite`, `identityRewrite`), `guardedChatAgent.ts`,
  `orchestrator.ts` (`identityRewriteFor`, both loops). Tests: `middleware/test/identityGuardRewrite.test.ts`.
- Related: ADR 0013, 0019, 0379, 0382, 0383, 0387 (item 8: silence re-check, the pattern reused).
