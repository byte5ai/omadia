# 0382 — `consult` offers only colleagues available to the asker

## Status

Proposed — superseded in part by [ADR-0387](0387-a-team-assignment-lets-the-lead-ask-its-members-with-their-own-rights.md) (a member of the asker's own team is reached through the lead)

- **Date:** 2026-12-04
- **Deciders:** Owner (byte5)
- **Supersedes:** item 3 of [ADR-0379](0379-a-consulted-agent-answers-as-itself-or-is-not-consulted.md)
  ("B's availability does not decide whether B is consulted")

## Context and Problem Statement

[ADR-0379](0379-a-consulted-agent-answers-as-itself-or-is-not-consulted.md) hides why a colleague
B could not be asked from a person B is not available to (`COLLEAGUE_HIDDEN_MESSAGE`). Three paths
still told such a person that B exists:

- The description of the `consult` tool listed every colleague A holds a grant for, with its name
  and short description, whoever asked. A could name B to the person.
- A request for a slug that does not exist answered "there is no active colleague 'lisa'", a
  facilitator answered "facilitators neither consult nor are consulted". Both differ from the hidden
  text, so a person could tell a hidden colleague from a missing one.
- A granted B that was not listed could still be asked by its slug ("frag lisa"). B's own bot then
  answered a person B is not available to.

Does B's availability to the asker decide whether B is offered and consulted?

## Decision Drivers

- Who may not address an agent does not learn that it exists, where it is or how to reach it
  (availability routing, spec 2042 §5.3).
- One rule for the list and for the call: a list filter alone is bypassed by naming the slug.
- Turns without an asking person (trigger, routine, API) keep working as before.

## Considered Options

- **A — Availability decides, in the list and in the broker**
- **B — Filter only the list**
- **C — Keep ADR-0379 item 3**

## Decision Outcome

Chosen option: **A** (owner decision 2026-12-04).

1. **The list.** With a routed sender, `targetsFor` lists only colleagues available to that
   sender. `currentRoutedSender` is set by `managementChatAgent` for web chat and messenger turns,
   and by the channel dispatcher around a channel's own service that takes an addressed turn (the
   canvas helper), which runs the agent without the management layer's chat agent.
   The list is built per turn. When none is left, `consult` is not offered.
2. **The call.** With a routed sender, the broker refuses a granted colleague the sender may not
   address with `not_available` and `COLLEAGUE_HIDDEN_MESSAGE`. It checks this before any switch,
   grant or connection of B is looked up, and B does not run.
3. **Existence is not told.** `unknown_agent` (no such colleague, or disabled) and `archetype` (a
   facilitator on either side) answer with `COLLEAGUE_HIDDEN_MESSAGE` as well. The reason code
   stays in the log.
4. **No sender.** A turn without a routed sender (trigger, routine, API) consults by the grant alone,
   as before; refusals there stay hidden (ADR-0379 item 2).
5. Everything else of ADR-0379 stands: grants decide among available colleagues, and an available
   colleague's refusal names the cause and the way out.

### Consequences

- 🟢 **Good:** A person learns nothing about colleagues not available to them: not from the tool
  list, not from a refusal, not from a colleague's own message.
- 🟢 **Good:** One rule in two places; naming a slug does not get around the list.
- 🔴 **Bad:** A grant A→B does nothing for people B is not available to. An operator who wants B
  consulted for everybody makes B available to everybody.
- 🔴 **Bad:** The tool list depends on the sender, so the prompt cache of A's turn can differ per
  person.
- ⚪ **Neutral:** Unattended turns still consult by grant; their output reaches a room, not one
  asker.

## Pros and Cons of the Options

### B — Filter only the list

- 🟢 Smaller change; ADR-0379 item 3 would hold for the broker.
- 🔴 A slug from the person's message still reaches B, whose bot then answers that person.

### C — Keep ADR-0379 item 3

- 🟢 No change.
- 🔴 The tool list and the two refusal texts keep telling who exists.

## More Information

- Code: `middleware/src/consultation/consultationBroker.ts` (`targetsFor`, `check`),
  `middleware/packages/harness-orchestrator/src/consultation/consultTool.ts`
  (`ConsultRefusalReason` `not_available`), `middleware/packages/harness-orchestrator/src/routing/routedSender.ts`,
  `middleware/src/channels/orchestratorDispatcher.ts` (the sender around a channel's service).
- Tests: `middleware/test/consultation/{consultationBroker,canvasConsultationAvailability}.test.ts`,
  `middleware/test/dispatcherAgentAddressing.test.ts`.
- Related: [ADR-0018](0018-consultation-instead-of-delegation.md),
  [ADR-0379](0379-a-consulted-agent-answers-as-itself-or-is-not-consulted.md).
