# 0376 — A running turn names its origin and the turn that asked

## Status

Accepted

- **Date:** 2026-12-03
- **Deciders:** Marcel Wege (owner), kernel maintainers
- **Supersedes:** — (refines rule 2 of [ADR-0368](0368-running-turns-are-a-process-local-list-read-by-operators.md))

## Context and Problem Statement

[ADR-0368](0368-running-turns-are-a-process-local-list-read-by-operators.md) lists every running
agent turn with its agent, channel type, conversation id, the asking agent of a consultation and
its tools. The operator UI's workforce canvas draws each running turn on its path: from the
input that started it (a channel, the web chat, a trigger, a routine, a workflow) to the agent,
and from an asking agent to the one it consults. The list cannot say what started a turn:

- a routine, a trigger firing, a workflow step and a facilitation turn all show no channel;
- a web routine runs in its owner's web room and shows `web`, though nobody typed;
- a consultation names the asking agent, but not which of its running turns asked.

The canvas would have to guess, and two turns of the same agent at once make the guess wrong.
How does a listed turn name its origin and the turn that asked for it?

## Decision Drivers

- Every way into an agent states its origin: channel, web chat, consultation, routine, trigger
  firing, Conductor step, agent discussion, facilitation turn.
- Stated by the code that starts the turn, never inferred afterwards. ADR-0368 already requires
  this for the asking agent.
- The list stays a view (ADR-0368 consequence): no limit, routing or rights decision reads it.
- Metadata only. An origin is a kind and an id, never content, a person or a principal.
- No change to a channel plugin, the channel SDK or the plugin API.

## Considered Options

- **A — Each start path states the origin in an async context; the turn takes it when it is
  listed; the consultation broker states the asking turn**
- **B — A new field on `ChatTurnInput`** (`liveOrigin`)
- **C — Derive the origin from the session scope** (`routine:<id>`, `trigger:<id>`,
  `conductor:<run>:<step>`)

## Decision Outcome

Chosen option: **A**, because it needs no contract change, cannot be faked by a plugin's input,
and keeps the statement next to the code that knows it.

Additions to rule 2 of ADR-0368:

1. **`origin`.** Each listed turn carries `{ kind, ref }`. `kind` is one of `channel`, `web`,
   `consultation`, `routine`, `trigger`, `workflow`, `discussion`.
   - `ref` is the id of what started the turn, where no other field names it:
     - the routine id,
     - the trigger id,
     - the workflow id of a Conductor step or an agent discussion (#2067),
     - the engine's process id for a facilitation turn (`agentTurn@2`).
   - For `channel`, `web` and `consultation`, `ref` is `null`: `channel_type`,
     `conversation_id`, `asked_by` and `asked_by_turn` already name them.
   - `origin` is `null` when no start path stated one and no channel origin names the turn,
     for example a Conductor builder turn or a sub-agent a plugin runs inside another turn.
     It is never guessed.
2. **Precedence.**
   1. A consultation run of this agent is `consultation`. B runs with A's channel origin, but
      the colleague started it, not the channel. The check is by agent: a turn of B itself that
      B's consultation run starts in turn (rare: a tool of B that runs a Conductor step as B) is
      listed as `consultation` too, with A's asking turn. Display only, accepted.
   2. Then what the start path stated. A web routine runs in its owner's web room, and a
      routine started it.
   3. Then the channel: the web chat's `http` origin is `web`, any other channel type is
      `channel`.
3. **Stated, not inherited.** `runWithLiveTurnOrigin(origin, fn)` (`@idaria/orchestrator`) holds
   the origin for every turn `fn` starts directly, one after another included (a builder retry,
   a routine's second attempt). Inside a listed turn, its tool calls and its stream steps, the
   statement is cleared, so a turn started there (a helper, a workflow step run by a tool) does
   not inherit the outer turn's origin.
4. **`asked_by_turn`.** Each listed turn's id is held in an async context for the whole turn,
   tool calls included; `currentLiveTurnId()` reads it. The consultation broker reads it when A
   asks and puts it on the consultation scope (`ConsultationRunScope.askedByTurn`). B's listed
   turn takes it from there. It is `null` when A's turn is not listed.
5. **The start paths** that state an origin:
   - the trigger executor (`trigger`),
   - the routine runner (`routine`, both the in-process `runTurn` and the subscription CLI's
     `chat`),
   - Conductor agent steps (`workflow`, or `discussion` for a run carrying the discussion
     authorization),
   - the kernel-run agent turn of the facilitation engine (`discussion`).

   Channels and the web chat need no statement: their `TurnOrigin` names them.
6. **A routine on an in-process runtime is listed.** Its run calls the orchestrator's `runTurn`,
   which bypasses the agent's chat agent and with it the wrapper that lists turns. Before this
   decision such a routine turn was missing from the list, although ADR-0368 names routines among
   the covered entry paths. The routine wiring (`routineOrchestratorOf`) now lists the `runTurn`
   call itself.

The route `GET /api/v1/operator/turns` adds to each turn:

```json
{
  "asked_by_turn": "turn-12",
  "origin": { "kind": "routine", "ref": "3f2c…" }
}
```

`asked_by_turn` is `string | null` and `origin` is `{ kind, ref: string | null } | null`. Both are
additive; every existing field keeps its meaning.

### State of rule 2 after ADR-0371 and this record

Rule 2 of ADR-0368 still says that a turn run without a stream (routines, triggers,
consultations, workflow steps) lists no tools. That has been wrong since #2431
([ADR-0371](0371-a-non-streamed-turn-lists-the-tools-its-own-loop-runs.md)):

- The orchestrator's non-streamed loop (`chat()` and `runTurn()`) reports each dispatch
  (`trackLiveTurnTool`).
- The `claude-cli` runtime's `chat()` reports the tool events of its run
  (`noteLiveTurnEvent`).

So turns from Teams and Telegram list their tools, and so does every other non-streamed turn
that runs through one of these loops: triggers, consultations, workflow steps, facilitation turns
and, with point 6, routines on an in-process runtime. Nested work still reports to nobody but
its own listed turn. ADR-0368 now carries this as a status note; its body stays as written.

### Consequences

- 🟢 **Good:** the canvas draws the exact path of a running turn, from input to agent and from
  asking turn to asked turn, without guessing.
- 🟢 **Good:** no contract change. The origin is not in `ChatTurnInput`, so a channel plugin
  cannot state one through its input. Code in the same process can still call
  `runWithLiveTurnOrigin`, which kernel start paths only are meant to; nothing decides on the
  value, so a wrong statement misdraws a line and grants nothing.
- 🟢 **Good:** routine turns on in-process runtimes are listed, with their tools.
- 🔴 **Bad (accepted):** a new start path that states nothing is listed with its channel origin
  or with `origin: null`. Tests pin every path named above. A new path needs its statement and
  a test.
- 🔴 **Bad (accepted):** `asked_by_turn` names a turn of this process only (ADR-0368's
  per-process list). Today every deployment target runs one.
- ⚪ **Neutral:** two process-wide async contexts more per turn.
- ⚪ **Neutral:** still a view. No limit, kill switch, routing or rights decision may read
  `origin` or `asked_by_turn` (ADR-0368, ADR-0030, ADR-0165).

## Pros and Cons of the Options

### A — Stated in an async context

- 🟢 The start paths are kernel code; the statement sits next to the knowledge.
- 🟢 Not part of a channel plugin's input (an in-process caller can still state one; it is a
  view).
- 🔴 An implicit channel: a path that forgets to state shows no origin. Tests close this.

### B — A field on `ChatTurnInput`

- 🟢 Explicit at every call.
- 🔴 A channel-sdk contract change. Every caller of `chat()`, plugins included, could state
  any origin, and the kernel would have to check it against the caller (as ADR-0302 does for
  `TurnOrigin.channelType`).

### C — Derived from the session scope

- 🔴 Inference, which ADR-0368 rules out for the asking agent. Session scopes are a memory and
  transcript key: a preview step has none, a consultation has none, and their format is no
  contract.
- 🔴 Cannot name the asking turn at all.

## More Information

- `middleware/packages/harness-orchestrator/src/liveTurns.ts` (`runWithLiveTurnOrigin`,
  `currentLiveTurnId`, `liveTurnStartOf`), `consultation/consultationScope.ts`;
  `middleware/src/consultation/consultationBroker.ts`, `src/triggers/kernelExecutors.ts`,
  `src/plugins/routines/routineRunner.ts`, `src/conductor/realStepEffects.ts`
  (`stepTurnOrigin`), `src/agents/agentTurnService.ts`, `src/index.ts` (routine `runTurn`),
  `src/routes/operatorTurns.ts`, `src/plugins/routines/routineOrchestrator.ts` (routine
  `runTurn`).
- Tests: `middleware/test/liveTurnOrigin.test.ts`, `liveTurns.test.ts`, `routineRunner.test.ts`,
  `agentTurnService.test.ts`.
- Reader: the operator UI's workforce canvas (`byte5ai/idaria-admin`,
  `src/features/agents/canvas/`), ADR 0364.
- Related: ADR 0018 (consultation), ADR 0020 (triggers), ADR 0030 (execution scopes), ADR 0242
  (unattended routines and triggers), ADR 0302 (turn origin checked against the plugin), ADR 0368,
  ADR 0371.
