# 0388 — A broad-reach confirmation never covers a check the operator has not seen

## Status

Proposed

- **Date:** 2026-12-04
- **Deciders:** Marcel Wege (owner), kernel maintainers
- **Supersedes:** —

## Context and Problem Statement

Spec 2042 §5.7 (#2054) asks the operator to confirm a change that gives an agent access to
every connected system, and [ADR-0384](0384-an-agent-may-lead-a-team-of-agents.md) item 5 added
three checks for what a lead that is available to everyone opens through its team members. All
of them answer 409 `broad_reach_confirmation_required` and pass with one flag,
`confirmBroadReach: true`.

One request can meet more than one check: a grant that makes an agent's reach broad **and**
reaches everyone through its lead; a plugin MCP grant that widens several agents at once. The
refusal named the first check only. The operator read one sentence, confirmed, and the flag
let the other checks through unseen. A second gap is in time: between the refusal and the
confirmation the state can change (the agent gets a lead that everyone may use), and the same
flag then confirms something that was never shown. What does a confirmation cover?

## Decision Drivers

- A confirmation is a statement about what the operator read. The kernel has to hold that,
  not the client.
- Existing clients send `confirmBroadReach: true` and read `change`, `slug`, `reach`; they
  must keep working.
- No new state on the server and no secret: the gate is asked on every write anyway.
- One mechanism (`broadReachGate.ts`) for every caller, as ADR-0384 item 5 says.

## Considered Options

- **A — Name every check, and tie the confirmation to them by a digest the client sends back**
- **B — Name every check, keep the bare flag**
- **C — One confirmation per check (a flag or a round trip for each)**
- **D — A server-side pending confirmation with an id**

## Decision Outcome

Chosen option: **A**.

1. **Every check is worked out before anything is answered.** The gate collects all checks a
   request meets and refuses with all of them: `changes: [{ change, slug, message, reach,
   lead?, members?, leads?, exposed? }]`, always present, also for a single check. The order
   is fixed: `grant` or `default_agent` first, then the team check.
2. **Older clients read what they read before.** The fields of the first check stay flat on
   the body (`change`, `slug`, `reach`, `message`, and `lead`/`members`/`leads`/`exposed`
   where they apply); `changes[0]` is those fields.
3. **A request that covers several agents names every one.** The plugin MCP grant of the
   Agent Builder is checked for every agent holding the plugin; `changes` holds the checks of
   all of them (`slugs` stays).
4. **The refusal carries `confirmToken`,** a digest of `changes`: for each check the change,
   the agent, the lead or leads, the members, whether the reach is broad, the system keys,
   and per exposed member its grants and system keys. Canonical: checks and every list in
   them are sorted, so the order a route found them in does not matter. The prose and the
   display names are left out. It is a comparison of content, not a credential: no secret
   goes into it, and whoever can read the refusal can compute it. Clients treat it as opaque.
5. **A confirmation that sends the token back is held to it.** With `confirmBroadReach: true`
   and `confirmToken`, the gate computes the checks as they are now and compares. Equal: the
   write goes on. Different: 409 again with the current `changes`, the current
   `confirmToken` and `staleConfirmation: true`, and nothing is written. When no check
   applies any more, there is nothing to confirm and the write goes on.
6. **Without a token the flag works as before.** A client that sends only
   `confirmBroadReach: true` confirms the checks that apply at that moment. That keeps
   existing clients working and is the residual risk below.
7. **The audit names what was confirmed.** The entry of a confirmed change carries
   `changes`, every check the confirmation covered (`agent.broad_reach_grant`,
   `agent.broad_reach_default`, `agent.broad_reach_team`).
8. **Every caller.** The plugin grant routes and the availability route of the agents
   router, the team member route, the default-agent table and the grant paths of the Agent
   Builder pass `confirmToken` to the gate. A new caller of the gate does the same; a caller
   that aggregates several gate results answers with `unconfirmedRefusal` over all of them.

This ADR adds to ADR-0384 item 5 and to #2054; it changes neither. Which checks exist and when
they apply stays where it is decided.

### Consequences

- 🟢 **Good:** the operator sees everything one confirmation covers, in one answer.
- 🟢 **Good:** a state that changed after the refusal is shown again instead of being
  confirmed blind.
- 🟢 **Good:** no session, no table, no secret; the gate stays a pure function of the request
  and the current state.
- 🔴 **Bad (accepted):** a client that does not send the token is not protected against a
  state that changed in between. It still sees every check of the refusal it got. The
  operator UI sends the token; the token cannot be made mandatory without breaking clients
  that confirm with the flag alone.
- 🔴 **Bad (accepted):** the token says the checks are the same, not that a person read
  them. A client can send it back without showing anything; that was true of the flag too.
- ⚪ **Neutral:** a change of the digest's content (a field added to a check) changes the
  token format; the prefix `brc1:` leaves room for that. Tokens are never stored.

## Pros and Cons of the Options

### A — Name every check, tie the confirmation by a digest

- 🟢 Closes both gaps with one additive field each way.
- 🔴 Protection in time only for clients that send the token.

### B — Name every check, keep the bare flag

- 🟢 Smallest change.
- 🔴 The state can still change between refusal and confirmation.

### C — One confirmation per check

- 🟢 Each check is confirmed on its own.
- 🔴 Breaks every existing client, and several round trips for one write the operator sees
  as one decision.

### D — A server-side pending confirmation with an id

- 🟢 The server knows exactly what it showed.
- 🔴 State to store, expire and clean up, per instance, for something a digest answers.

## More Information

- Code: `middleware/src/agents/broadReachGate.ts` (`refusalOf`, `unconfirmedRefusal`,
  `confirmTokenOf`), `middleware/src/routes/agentBuilder.ts` (`pluginMcpGrantBroadReachGate`).
- Tests: `middleware/test/teamReachConfirmation.test.ts`, `operatorAgentsRouter.test.ts`,
  `operatorAgentTeamsRouter.test.ts`, `pluginMcpGrantBroadReach.test.ts`.
- [ADR-0384](0384-an-agent-may-lead-a-team-of-agents.md) item 5 (the team checks),
  [ADR-0387](0387-a-team-assignment-lets-the-lead-ask-its-members-with-their-own-rights.md)
  (why a lead opens what its members hold), spec 2042 §5.7 / #2054 (the first check).
