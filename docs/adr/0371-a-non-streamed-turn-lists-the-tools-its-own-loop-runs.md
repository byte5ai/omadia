# 0371 — A non-streamed turn lists the tools its own loop runs

## Status

Accepted

- **Date:** 2026-12-03
- **Deciders:** Marcel Wege (owner), kernel maintainers
- **Supersedes:** in part [ADR-0368](0368-running-turns-are-a-process-local-list-read-by-operators.md)
  (only the sentence of rule 2 that a turn run without a stream lists no tools)

## Context and Problem Statement

[ADR-0368](0368-running-turns-are-a-process-local-list-read-by-operators.md) reads a turn's tool
calls off its stream and accepts that a turn run without one lists none. It names routines,
triggers, consultations and workflow steps for that case. The channel plugins belong to it too:
Teams and Telegram ask through `chat()`, never `chatStream()`. On byte5's instance a Teams message
that ran an SEO check was listed as a running turn, and the operator UI's canvas drew the line from
the channel to the agent, but never the line to the system the turn was calling. The view answers
"which system is it waiting for" for the web chat only. How does a non-streamed turn name its tools?

## Decision Drivers

- The channels operators watch most (Teams, Telegram) must show the system in use.
- No change to a channel plugin, the channel SDK or the plugin API (ADR-0368's first consequence).
- A turn lists what its own loop called, as a stream does. What a tool starts in turn (a helper,
  a consultation) is another turn's or nobody's.
- The list stays a view (ADR-0368): reporting to it can never fail or change a turn.

## Considered Options

- **A — The loop that runs a non-streamed turn's tools reports them to the turn around it**
- **B — Channel plugins switch to `chatStream()`**
- **C — `chat()` drains `chatStream()` internally**
- **D — Leave it** (ADR-0368 as written)

## Decision Outcome

Chosen option: **A**.

- `trackLiveTurn` runs the call inside an async context that holds the turn's entry.
- The orchestrator's non-streamed tool loop wraps each dispatch in `trackLiveTurnTool(id, name, …)`:
  the call is listed as open while it runs and under `tools_used` afterwards. The `claude-cli`
  runtime's `chat()` hands the tool events of its run to `noteLiveTurnEvent`.
- **Own loop only.** Inside a tool call, and inside every stream, the context holds no entry. A
  turn started there with its own entry (a consultation) reports to that entry; a loop without one
  (an in-process helper) reports nowhere. This is what a stream lists.
- Outside a listed turn both functions do nothing but run the work.
- Unchanged from ADR-0368: one process-local list, metadata only (tool names, never input or
  output), read by polling, the 60-minute cap. Routines, triggers, consultations and workflow
  steps that run through the same loop now list their tools as well.

### Consequences

- 🟢 **Good:** a turn from any channel shows the system it waits for; no plugin changes.
- 🟢 **Good:** one rule for both ways of running a turn: its own loop's calls, nothing nested.
- 🔴 **Bad (accepted):** the non-streamed loop reports at the dispatch, the stream at the event.
  A call the loop refuses before dispatch (an obligation gate, a replay) can be listed on one path
  and not the other. The list is a view; no decision reads it.
- ⚪ **Neutral:** an async context more per non-streamed turn and per tool call.

## Pros and Cons of the Options

### A — The loop reports

- 🟢 Two call sites in the kernel, covers every caller of `chat()`.
- 🔴 A second way tools reach the list.

### B — Channel plugins switch to `chatStream()`

- 🔴 The stream's `done` carries text, attachments and the trace, not the `SemanticAnswer` the
  channels render from (speaker, choice and slot cards, notices, disclosure). Every channel plugin
  would rebuild that, and Telegram, routines and consultations would still list nothing.

### C — `chat()` drains `chatStream()`

- 🟢 One path.
- 🔴 `chat()` and `chatStream()` are separate implementations with different results today
  (ADR-0072); merging them is a change to every channel's production path for the sake of a view.

### D — Leave it

- 🔴 The canvas shows the system in use only for the web chat.

## More Information

- `middleware/packages/harness-orchestrator/src/liveTurns.ts` (`trackLiveTurnTool`,
  `noteLiveTurnEvent`), `orchestrator.ts` (non-streamed tool loop), `cliChatAgent.ts` (`chat()`);
  `middleware/test/liveTurns.test.ts`.
- Related: ADR 0072 (stream events), ADR 0364 (operator UI), ADR 0368.
