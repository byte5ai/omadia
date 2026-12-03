# 0368 — Running turns are a process-local list of metadata that operators read by polling

## Status

Accepted — superseded in part by [ADR-0371](0371-a-non-streamed-turn-lists-the-tools-its-own-loop-runs.md) (a non-streamed turn lists its tools); refined by [ADR-0376](0376-a-running-turn-names-its-origin-and-the-turn-that-asked.md) (origin and asking turn)

- **Date:** 2026-12-02
- **Deciders:** byte5 (owner), kernel maintainers
- **Supersedes:** —

## Context and Problem Statement

The operator UI draws channels, agents and systems as a canvas and shows what
runs now. Until this decision the kernel could only name execution scopes,
agent discussions and running routines; an ordinary turn (a message a channel
hands to an agent) was visible nowhere while it ran, only as a receipt after
it ended. How does an operator see which agent is working on a message from
which channel, and which system it is waiting for, without the kernel
exposing what is being said?

## Decision Drivers

- Every way into an agent must be covered: channel plugins that call the
  `chatAgent` capability directly (Teams, Telegram, Slack, Discord, WhatsApp),
  the dispatcher (public API, canvas), the web chat, routines, triggers,
  workflow steps and consultations.
- A listed turn must always leave the list: answer, error, timeout, the
  consumer hanging up.
- Discretion (ADR 0019) and the privacy rules: a live view is a new reader, so
  it gets no content and no person.
- No new moving part for a view that is a convenience: no table, no migration,
  no bus.

## Considered Options

- **A — Process-local list filled by the outermost agent wrapper, read by `GET /api/v1/operator/turns`**
- **B — A row per turn in Postgres (started/ended), read by the same route**
- **C — A server-sent event stream of turn starts and ends**
- **D — Derive it from receipts**

## Decision Outcome

Chosen option: **A**, because one seam (`withAgentTurnExecution`, the
outermost layer of every agent's chat agent since spec 2042 §5.10) sees every
turn of every agent whatever started it, a `finally` around the call or
stream covers every ending, and a list in memory costs nothing per turn.

The rules this sets:

1. **One list per process** (`liveTurns()` in `@idaria/orchestrator`, kept on
   `globalThis`). A turn is entered at its first step and removed when its
   call settles or its stream ends or is closed.
2. **Metadata only.** Per turn: agent slug, channel type as the routing
   tables name it (the web chat's `http` origin is listed as `web`), the
   channel's own conversation id, the asking agent of a consultation, start
   and end time, and the names of the tools it is waiting for or has called.
   The route adds the plugin that registered each tool. Never message text,
   tool input, tool output, a user id field or a principal. Conversation ids
   and tool names are already what operators see in channel routing and
   traces; on a channel that keys a direct chat by the person, the
   conversation id names that person there as here. Tools are read off the
   stream: a turn run without a stream (routines, triggers, consultations,
   workflow steps) lists none, and a result the egress check holds back
   (ADR 0316) keeps its call listed as open until the turn ends. The asking
   agent is the one the consultation broker states, never inferred.
3. **Operators read it by polling** `GET /api/v1/operator/turns` behind
   `requireAuth`. The answer has `running`, and `recent` for turns that ended
   within `linger_ms` (15 s), so a reader asking every few seconds also sees a
   turn shorter than its interval.
4. **A running entry older than 60 minutes is dropped on the next read or start.** A stream
   that nobody drains and nobody closes cannot be seen ending; the cap is the
   backstop so the list never keeps a dead entry for good.

### Consequences

- 🟢 **Good:** every agent turn is visible while it runs, with one hook and no
  change to any channel plugin, the channel SDK or the plugin API.
- 🟢 **Good:** nothing is stored; a restart starts with an empty, correct list.
- 🔴 **Bad (accepted):** with more than one middleware process an operator
  sees only the turns of the process that answers the request. Today every
  deployment target runs one. A second process needs option B or a shared bus
  and a new ADR.
- 🔴 **Bad (accepted):** a turn that really runs longer than 60 minutes
  disappears from the list while it still runs. The tool loop's own bounds
  (ADR 0079) end turns long before that.
- ⚪ **Neutral:** the list is a view, never an input: no limit, kill switch
  or routing decision may read it. Execution scopes and the model gateway
  remain the controls (ADR 0030, ADR 0165).

## Pros and Cons of the Options

### A — Process-local list at the agent wrapper

- 🟢 One seam covers every entry path; endings are covered by `finally`.
- 🟢 No persistence, no migration, no cost when nobody looks.
- 🔴 Per process; lost on restart (which also ends the turns).

### B — A row per turn in Postgres

- 🟢 Correct across processes.
- 🔴 Two writes per turn on the hot path for a convenience view; rows of a
  crashed process need a reaper; deployments without Postgres get nothing.

### C — Server-sent events

- 🟢 No polling delay.
- 🔴 A long-lived stream per open canvas through the UI's proxy, with
  reconnect and replay rules, for a picture that tolerates two seconds. It can
  be added on top of the same list later without changing rule 1 or 2.

### D — Receipts

- 🔴 Written when a turn ends, carry no agent slug and no start time: they
  cannot show a running turn.

## More Information

- `middleware/packages/harness-orchestrator/src/liveTurns.ts`,
  `agentTurnExecution.ts`; `middleware/src/routes/operatorTurns.ts`;
  `middleware/test/liveTurns.test.ts`.
- Reader: the operator UI's canvas (`byte5ai/idaria-admin`,
  `src/features/agents/canvas/`), ADR 0364.
- Related: ADR 0019 (discretion), ADR 0030 (execution scopes), ADR 0072
  (stream events), ADR 0079 (loop bounds).
