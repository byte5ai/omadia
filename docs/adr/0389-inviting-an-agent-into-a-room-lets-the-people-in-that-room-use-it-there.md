# 0389 — Inviting an agent into a room lets the people in that room use it there

## Status

Accepted

- **Date:** 2026-12-04
- **Deciders:** Marcel Wege (owner), kernel maintainers
- **Supersedes:** [ADR-0012](0012-agents-are-virtual-employees.md) item 4 in part (availability
  inside a room an agent was invited into); amends
  [ADR-0386](0386-a-leads-team-comes-along-when-its-bot-is-added-to-a-conversation.md) items 8
  and 9 and
  [ADR-0387](0387-a-team-assignment-lets-the-lead-ask-its-members-with-their-own-rights.md)
  ("when the rule applies", the shared room)

## Context and Problem Statement

Availability decides who may use an agent (ADR-0012 item 4): everyone, named people, groups.
In a shared room a lead asks its team only when **every** person on the roster may use the
lead (ADR-0387), and a member that came along may be addressed by whoever may use the lead
(ADR-0386 item 8).

Seen on 2026-12-04: the owner invited the management agent into a Teams group chat of four
people. The agent was available to him alone, so it answered him, refused the three others
and never asked accounting or HR, because three people on the roster could not use it. The
fix was an admin step: name the three in the agent's availability, which also lets them use
the agent everywhere else.

Owner decision of 2026-12-04: "Aber wenn ich ihn in die Gruppe einlade sollte das automatisch
passieren für die Leute in der Gruppe, das ist ja meine Entscheidung basierend auf den Leuten
in der Gruppe."

Who may give an agent to a room by inviting it, to whom exactly, where does it hold, and when
does it end?

## Decision Drivers

- The invitation is the decision. No admin step for the people who are in the room.
- The decision was made about the people the inviter saw. It does not cover whoever is put
  into the room later by somebody else.
- It holds in that room only. Nobody gains an agent in a chat of their own, in another room
  or in the web chat.
- Only a person who may use the agent can hand it on, and what was handed on cannot be handed
  on again.
- An agent with a team reaches systems it does not hold itself (ADR-0387), HR among them. The
  rule must fail closed wherever the kernel cannot tell who is in the room.
- The operator sees every room an agent was given to, who gave it, and can take it back.

## Considered Options

- **A — Room access per person, taken from the roster at the invitation**
- **B — The room as a whole: whoever is in the room may use the agent**
- **C — The invitation names the people in the agent's availability**
- **D — Leave it: the operator names the people**

## Decision Outcome

Chosen option: **A**.

The owner decided the principle (the invitation gives the room the agent). Items 2 to 11 are
its form, worked out by the task coordinator under that decision. Three of them the owner
decided himself on 2026-12-04, asked with the alternatives: a person who joins later is
covered "nur wenn ein Berechtigter sie hinzufügt" (item 5); the size of the room: "keine
Grenze" (item 4, against a proposed limit of 25 people); a switch per agent against being
given away by invitation: "später" (follow-up below).

1. **The trigger** is the one of ADR-0386 item 1: a `bot_added` event that names the agent's
   own bot (`botChannelKey`) in a room. Not a person's own chat (`conversationType: 'direct'`),
   not `bot_present`, not the channel's default bot, not a bot the kernel brought in as a team
   member (ADR-0386 item 4): a member is reached through its lead (item 8 below).
2. **Who may give.** The person who added the bot, identified exactly as in ADR-0386 item 2
   (the channel's verified e-mail, else the Entra directory, else the operator's note for an
   install the kernel did), and only when that person may use the agent **by its own
   availability** in that channel type (`ManagementRouter.isAvailable`: everyone, named,
   group). No administrator role is needed, and none is enough: an operator who may not use
   the agent gives it to nobody. Room access is never read for this question, so a person who
   has an agent only through a room cannot give it to another room. Unknown inviter: nothing.
   - **An install the kernel does** (amends ADR-0386 item 2). Teams installs an app through
     Graph without a user, and may still name a person in the event (seen 2026-12-04: the
     chat said "Teresita Biel hat hinzugefügt" for an install nobody of that name did; whether
     the event's `from` carries the same person is not verified). So while the kernel's own
     install of that agent into that room is running or recorded (the operator's note of
     ADR-0386 item 2, ten minutes, used once), the inviter is the operator who called the
     route, **whatever person the channel names**. Before, the note counted only when the
     channel named nobody. The same inviter is used for the co-invitation of the team.
3. **To whom.** The people on the room's roster at that moment. The kernel asks the channel's
   roster provider, through the agent's own bot and without the cache
   (`getRoster(conversationId, { asChannelKey, fresh: true })`).
   - A person is covered under the principal a routed turn of theirs carries:
     `user:<e-mail>`, from the roster's e-mail or user principal name, as ADR-0387 reads a
     roster. A person the roster names without one is not covered and is counted.
   - Bots are not people. The inviter is covered like everyone else.
   - Only a **complete** roster counts. `partial`, `unknown`, no provider, a throw or no
     answer within the kernel's bound: nobody is covered, and the record says why.
4. **No limit on the size of the room** (owner decision). A team channel with hundreds of
   people is covered like a chat of four, as long as the roster is complete (item 3): the
   inviter decided about that room. The broad-reach confirmation (ADR-0388) is not asked for;
   it belongs to what an operator changes in the configuration, and an invitation in a chat
   has nobody to show it to. The audit entry and the operator's list carry the number of
   people, so a wide room is seen (item 9).
5. **People who come later are not covered** by somebody else's doing. The decision was about
   the people the inviter saw; in a group chat any member can add a person.
   - A `members_added` event that names who added them (`MembersAddedEvent.addedBy`,
     channel-sdk, additive) and whose adder may use the agent by its own availability covers
     the new people: the same decision by a person entitled to it.
   - Otherwise the new person is not covered and is listed as such. While that person is in
     the room, the rule of ADR-0387 holds as before: not everybody on the roster may use the
     lead, so the lead does not ask its team there. The lead still answers the people who are
     covered.
   - It is repaired by a person entitled to it: adding the agent to the room again (remove
     and add) covers the roster of that moment, and so does the operator route of item 10.
6. **What it gives: the agent, in that room.** The room is the one of ADR-0386 item 8
   (`scopeId` where the channel states one, else the conversation; in Teams a team with all
   its channels). For a turn in that room, a covered person counts as a person who may use
   the agent, in every place that asks:
   - routing, for the matches by which a person addresses an agent themselves (its own bot,
     an explicit address, a stored selection), and for a binding of that room (item 12). A
     default entry never takes this path;
   - `consult`: the sender who may use the lead, and "every person on the roster may use the
     lead" of ADR-0387;
   - ADR-0386 item 8: a member that came along may be addressed there by a person who has the
     lead through this room.

   The agent's own conditions stay: enabled, not deleted, the channel type. Outside the room
   nothing changes: the person's own chat with the bot, another room, the web chat, the
   selection list.
7. **It rests on the giver.** A person's access counts only while the person who gave it may
   still use the agent by its own availability, read on every turn. Taking the agent from the
   inviter takes it from the rooms they gave it to, at once; giving it back restores them.
   Nothing is rewritten. Access an operator gave (item 10) rests on nobody.
8. **When it ends.**
   - The agent's bot leaves the room (reported, removed by the kernel, the agent deleted): for
     everyone in that room. A later invitation is a new decision about the roster of then.
   - A person leaves the room: for that person. After every membership event in such a room
     the kernel reads the roster again and ends the access of whoever is no longer on a
     complete roster. Without a complete roster nothing is ended and nothing is added.
   - The operator takes it back (item 10).
   - Disabling the agent ends nothing; a disabled agent answers nobody.
9. **The record and the audit.** `conversation_room_access` (migration 0135): one row per
   room, agent and person, with who gave it, how (`invited`, `joined`, `bound`, `operator`) and
   when it ended. The agent's presence row (`conversation_agent_presence`) gets what the last
   invitation came to: `granted`, or why not (`inviter_unknown`, `inviter_not_available`,
   `roster_unavailable`), with the number of people covered and not
   covered. Routing reads the access rows through one in-memory index, loaded like the
   coupled rooms (after every change the kernel makes, every 30 seconds, empty when the read
   fails). The presence row still gives nobody anything. Every change is audited as
   `agent.room_access` (actor `system:room-access`, or the operator): given, refused and why,
   extended, a person left, ended, taken back; with channel type, room, the giver and the
   principals concerned. No message content.
10. **The operator.** `GET /api/v1/operator/agents/:slug/room-access` lists the rooms, the
    outcome, the giver, and the people covered and not covered. `DELETE` on a room takes the
    access back for everyone there; it stays off until the next invitation. `POST …/refresh`
    reads the roster now and covers the people on it, with the operator as the giver. The operator UI shows the list on the agent's page.
11. **What it does not change.**
    - What the agent may say there. Discretion (ADR-0019) decides by the labels of the turn
      and the readers of the conversation, the member's shield masks what it masks (ADR-0387
      item 5), and knowledge from another conversation stays with its readers.
    - Whether a team comes along (ADR-0386 item 2): still the inviter's own availability.
    - Grants, bindings, selections, default entries, the agent's availability: nothing is
      written to any of them.
    - Rooms an agent was in before this change: no backfill. They were recorded under the
      promise that the record gives nobody anything.
12. **Binding a conversation to an agent is the same act** (owner decision 2026-12-04, on the
    workforce canvas: "Wenn ich die Linie ziehe sollte das dann schon gehen"). An operator who
    binds a conversation to an agent (`PUT /api/v1/operator/channels/binding`, the line from a
    room to an agent on the canvas) gives the people of that conversation the agent there, by
    the rules above:
    - *Who gives:* the signed-in operator (`requestPrincipal`), and only when that operator
      may use the agent by its own availability (item 2). Otherwise the binding is written as
      before and gives nobody anything.
    - *To whom:* the complete roster of that conversation (item 3), read through the agent's
      own bot when it is in the conversation, else through the channel's default identity.
      People who come later: item 5.
    - *The room* is the bound conversation. A binding names no wider container.
    - *How:* `bound`. It rests on the operator who drew it (item 7).
    - *The answer of the route* carries what the binding came to (`roomAccess: { status,
      covered, notCovered, detail? }`), so the canvas can say that a line gave nobody
      anything, and why.
    - *It ends* when the binding is removed or names another agent: for everyone who has the
      agent there through the binding. People who have it through an invitation into the
      same room keep it, and the other way round.
    - Existing bindings: no backfill; drawing the line again gives the access.
    - A binding still routes only to an agent the sender may use. New is that in the bound
      conversation the people covered here count (item 6).

### Consequences

- 🟢 **Good:** inviting an agent is enough for the people who are there; the lead asks its
  team in that room.
- 🟢 **Good:** the access is bound to one room, to named people and to a giver, and each of
  the three ends it.
- 🟢 **Good:** the operator reads where every agent was given away and by whom.
- 🔴 **Bad (accepted, owner decision):** every person who may use an agent may give it to a
  room of any size, a whole team with all its channels included, with everything the agent's
  team reaches, HR data too, and without the broad-reach confirmation an operator would get
  for the same reach. The same person could already ask
  the agent in front of that room; new is that the others ask their own questions. An
  operator who does not want that for an agent has no switch yet (follow-up below).
- 🔴 **Bad (accepted):** guests and people of another organisation on the roster are covered
  like anyone the inviter saw there.
- 🔴 **Bad (accepted):** a person added later by somebody without the agent stops the lead
  from asking its team in that room until a person entitled repairs it. That is the safe
  side, and it is visible only in the operator's list, not in the room.
- 🔴 **Bad (accepted):** where a channel has no roster provider or cannot read a complete
  roster, the invitation gives nobody anything, and the operator names the people as before.
- 🔴 **Bad (accepted):** a change is seen up to 30 seconds later on another instance.
- ⚪ **Neutral:** until a channel states `MembersAddedEvent.addedBy`, nobody who joins later
  is covered automatically.
- ⚪ **Neutral, follow-up (owner: later):** a switch per agent ("is not given away by
  invitation"), on the roadmap in `docs/middleware-agent-handoff.md` §13.
- ⚪ **Neutral, not built:** a notice in the room saying who gave the agent to whom.

## Pros and Cons of the Options

### A — Room access per person, taken from the roster at the invitation

- 🟢 Matches the owner's reason: a decision about the people in the room.
- 🟢 Fails closed on an unreadable roster, and a newcomer changes nothing for anyone else.
- 🔴 Needs the roster at the moment of the invitation and a reconciliation on every
  membership event.

### B — The room as a whole

- 🟢 No roster needed: whoever sends from the room is in it.
- 🔴 Whoever controls the room's membership controls who reaches the agent and its team. In a
  group chat that is every member, guests included. ADR-0387 guards the roster per person;
  this would drop that guard.

### C — The invitation names the people in the agent's availability

- 🟢 No second mechanism.
- 🔴 The people get the agent everywhere, in their own chat too, and keep it when the agent
  leaves the room. A person in a chat changes the operator's configuration.

### D — Leave it

- 🟢 Nothing new to secure.
- 🔴 The admin step the owner decided against, and it gives more than the room needs (C).

## More Information

- Code: `middleware/src/agentTeams/roomAccess.ts` (grant, reconcile, end),
  `middleware/src/agentTeams/roomAccessStore.ts` (the record),
  `middleware/src/agentTeams/roomAccessIndex.ts` (the index routing reads),
  `middleware/src/agentTeams/teamCoInvite.ts` (the inviter, item 2, and the membership events),
  `middleware/packages/harness-orchestrator/src/routing/managementRouter.ts`
  (`setRoomAccess`, `hasRoomAccess`, `routeRoomOf`),
  `middleware/packages/harness-orchestrator/src/routing/routedSender.ts` (`RoutedSender.room`),
  `middleware/src/consultation/consultationBroker.ts` (`hasRoomAccess`, `roomMayUseLead`),
  `middleware/src/routes/operatorAgentRoomAccess.ts`, `middleware/src/routes/bindingRoomAccess.ts`
  (item 12, used by `operatorChannels.ts`, `operatorAgents.ts` and `agentBuilder.ts`), migration
  `middleware/migrations/0135_conversation_room_access.sql`.
- Tests: `middleware/test/roomAccess.test.ts`, `middleware/test/roomAccessRouting.test.ts`,
  `middleware/test/operatorChannelsBindingRoomAccess.test.ts`,
  `middleware/test/roomAccess.pg.test.ts`, `middleware/test/operatorAgentRoomAccessRouter.test.ts`,
  `middleware/test/consultation/consultationBroker.test.ts` (ADR-0389 block),
  `middleware/test/agentTeams.test.ts` (source guard).
- Teams attribution: the line "… hat hinzugefügt" is rendered by Teams. The Teams plugin
  (0.54.0, `teamsBot.ts`) passes `conversationUpdate.from` on as `addedBy` unchanged. The giver
  is the person the kernel identifies (item 2); a person it cannot identify, or one who may not
  use the agent, gives nothing. Open: a live capture of `from` for an install through Graph.
- Related: ADR 0012, 0018, 0019, 0134, 0300, 0382, 0384, 0386, 0387, 0388.
