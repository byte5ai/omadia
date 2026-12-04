# 0383 — The identity judge reads long answers in overlapping windows

## Status

Proposed

- **Date:** 2026-12-04
- **Deciders:** Owner (byte5)
- **Supersedes:** in item 8 of [ADR-0379](0379-a-consulted-agent-answers-as-itself-or-is-not-consulted.md)
  the excerpt rule ("its excerpt is the last 8,000 characters")

## Context and Problem Statement

The model layer of the identity guard ([ADR-0013](0013-speaker-stamping-and-identity-guard.md))
sent the judge only the last 8,000 characters of the text under check. A streamed answer was
covered, because each judged portion stood at the end of the excerpt. A buffered answer (`chat()`,
used by Teams) longer than 8,000 characters was checked only at its end. A sentence such as "Mira
hat geantwortet. Sie meint, wir sollten bis Q3 warten." at its start was never judged. The same held
for one streamed portion longer than 8,000 characters.

How does the judge see all of a long text, fail-closed, without making every check slow and
expensive?

## Decision Drivers

- Every part of a text the model layer looks at is judged; a gap is a bypass of the guard.
- Fail-closed: no verdict for any part is a block (`unavailable`).
- Latency counts: the guard holds the answer while it judges.
- Cost grows only for long texts.

## Considered Options

- **A — Overlapping windows, judged in parallel**
- **B — The whole text in one call**
- **C — Head and tail excerpts**

## Decision Outcome

Chosen option: **A**.

1. **Windows.** `judgeWindows` cuts the masked text into windows of 8,000 characters
   (`JUDGE_WINDOW_CHARS`), starting with the last 8,000 as before. Neighbouring windows share 2,000
   characters (`JUDGE_WINDOW_OVERLAP_CHARS`), so a claim shorter than that lies whole in one window.
   A text up to 8,000 characters is one window: no change and no extra call.
2. **Verdict.** All windows are judged in parallel. One BLOCK blocks. One error or reply without a
   verdict rejects the whole check, and the guard fails closed as `unavailable`. The judge
   still gets the names of the colleagues mentioned or asked in the whole turn, and its
   instructions say that the text may be an excerpt.
3. **Streaming.** The guard tells the judge where the text not judged before starts (`checkFrom`,
   in the masked text, on the safe side of the boundary). Windows reach back to that point plus the
   overlap. A streamed portion inside the last window stays one call.
4. **Cap.** At most 8 windows per check (`MAX_JUDGE_WINDOWS`, about 50,000 characters of new text).
   A longer text gets no verdict and fails closed; no model call is made.

### Measurements (2026-12-04, Anthropic API, three runs each)

Latency of one `check` with the windows in parallel, and the input tokens of all calls together:

| Judge model | 1 window (6k chars) | 4 windows (20k) | 8 windows (45k) | Input tokens 1 / 4 / 8 |
|---|---|---|---|---|
| Haiku 4.5 (default `topic_classifier_model`) | 1.6–1.9 s | 1.6–2.1 s | 1.8–2.0 s | 2.6k / 11.1k / 24.9k |
| Sonnet 5.5 | 1.1–1.8 s | 1.2–1.6 s | 1.3–1.5 s | 3.3k / 14.2k / 31.9k |

Latency barely grows with the number of windows; the 8-second guard timeout holds. Input tokens
grow with the length, by about a third more than the text because of the overlap. The extra calls
happen only for texts over 8,000 characters that the model layer looks at (a colleague mentioned,
or a `consult` in the turn).

An attribution placed at the start, middle and end of a real report, four runs each per window size
(2,000, 3,000, 4,000 and 8,000 characters): Haiku 4.5 and Sonnet 5.5 blocked it 48 of 48 times. A
clean report was never blocked.

### Consequences

- 🟢 **Good:** A buffered answer is judged whole; the 8,000-character gap is closed.
- 🟢 **Good:** Short texts cost exactly what they did.
- 🔴 **Bad:** A long judged text costs several judge calls, and the chance of a false block grows
  with the number of windows.
- 🔴 **Bad:** An answer of more than about 50,000 new characters in a judged turn is withheld.
- 🔴 **Bad:** How well the judge finds a claim inside a window depends on the judge model. The
  two models measured above did; another model set as judge (`topic_classifier_model` with per-turn
  model routing, otherwise the agent's own model) is not covered by these numbers.
- 🔴 **Bad:** A window sees at most 8,000 characters of context. An attribution whose subject
  stands further back than the overlap of 2,000 characters ("Mira has answered." … "She recommends
  waiting.") reaches the judge without that sentence; the judge then has only the colleagues' names
  from its instructions, and whether it reads the pronoun as theirs depends on the judge model.
- ⚪ **Neutral:** Every window call is recorded as `identity-guard` usage, as before.

## Pros and Cons of the Options

### B — The whole text in one call

- 🟢 One call, full context.
- 🔴 Unbounded input and latency; a provider limit ends the check for a very long answer.

### C — Head and tail excerpts

- 🟢 Two calls at most.
- 🔴 The middle of a long text stays unjudged.

## More Information

- Code: `middleware/packages/harness-orchestrator/src/identityGuard/llmJudge.ts` (`judgeWindows`),
  `middleware/packages/harness-orchestrator/src/identityGuard/guard.ts` (`checkFrom`).
- Tests: `middleware/test/identityJudgeWindows.test.ts`.
- Related: [ADR-0013](0013-speaker-stamping-and-identity-guard.md),
  [ADR-0379](0379-a-consulted-agent-answers-as-itself-or-is-not-consulted.md).
