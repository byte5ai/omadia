# 0386 — A lead's team comes along when its bot is added to a conversation

## Status

Accepted — amended by [ADR-0389](0389-inviting-an-agent-into-a-room-lets-the-people-in-that-room-use-it-there.md) (items 8 and 9: a person who has the lead through a room counts as a person who may use it there)

- **Date:** 2026-12-04
- **Deciders:** Marcel Wege (owner), kernel maintainers
- **Supersedes:** [ADR-0012](0012-agents-are-virtual-employees.md) item 4 in part (availability inside a lead's coupled room, item 8 below)

## Context and Problem Statement

An agent may lead a team ([ADR-0384](0384-an-agent-may-lead-a-team-of-agents.md)). An operator
who invites the management agent into a channel expects the accountant and the HR agent to be
there too, without adding three bots by hand.

On a chat platform "being there" is a fact of the platform. Every agent has a bot of its own
per channel and never speaks through another one
([ADR-0134](0134-agents-own-bots-on-channels.md)). Whether one bot can bring another into a
conversation differs per platform, and on some only a person can.

Three things were missing in the kernel:

- A `bot_added` membership event did not say **which** bot was added, so the kernel could not
  tell which agent a person had invited.
- There was no way to ask a channel to bring a bot into a conversation.
- There was no place where an operator sees what happened to each team member.

What does "the team comes along" mean, who decides, and what happens where the platform does
not allow it?

## Decision Drivers

- A member is in a conversation only as itself, with its own bot. No substitute bot, no
  speaking through the lead's bot (ADR-0134, ADR-0012 item 5).
- Availability stays what decides who may use an agent. Co-invitation must not bring an agent
  to people who may not address it (ADR-0012 item 4, ADR-0382).
- Platform differences belong to the channel plugin, as an optional capability, not as channel
  cases in the kernel.
- What could not be done is visible to the operator, per member, with the reason.
- Bringing agents into a conversation is audited: who invited.

## Considered Options

- **A — The kernel decides who, an optional channel capability does it, every member gets a
  recorded outcome**
- **B — Presence in the kernel only**: members count as present and answer through the lead's
  bot with attribution
- **C — Each channel plugin implements co-invitation on its own**, reading the team
- **D — Operator-only**: a button "bring the team into this conversation", nothing automatic

## Decision Outcome

Chosen option: **A**.

1. **The trigger.** A `bot_added` event that names the bot: `BotAddedEvent.botChannelKey`
   (channel-sdk, additive), the bot's routing key, the same string as `asChannelKey`.
   - The kernel resolves the agent that owns the key. No key, the channel's default bot, or a
     bot of a deleted agent: nothing happens.
   - A person's own chat with the lead (`conversationType: 'direct'`) is not a room: nobody
     is brought along there.
   - `bot_present` and member changes invite nobody. `bot_present` only says a bot is there;
     the deliberate entry stays `bot_added`.
2. **Who is asked for.** The **direct** members of that agent's team, in the order they were
   added. For each, in this order:
   - **The lead's availability, not the member's** (owner decision 2026-12-04, with
     [ADR-0387](0387-a-team-assignment-lets-the-lead-ask-its-members-with-their-own-rights.md)).
     A team hangs on its lead: the members come along when the person who added the lead may
     use the **lead**, in that channel type, by the same rule as a routed turn
     (`ManagementRouter.isAvailable`). The person is `addedBy` of the event as a routing
     principal. When the channel names no inviter, only a lead available to everyone brings
     its team. Otherwise every member is `not_available`, with the reason in `detail`, and the
     channel is not asked. The member's own availability is not asked; a member that is
     disabled does not come.
   - **An install the kernel did for an operator.** `POST /operator/agents/:slug/teams` makes
     the kernel install the lead's app; Teams then reports the installing app, or nobody, as
     the inviter. The operator who called the route is the person who invited the lead: the
     route notes the signed-in person (`requestPrincipal`, `user:<e-mail>`) for that agent and target (in memory, ten
     minutes, used once), and the co-invitation takes the note **only** when the channel named
     no person the kernel can identify. The note is void when the install does not start or
     is undone, lives ten minutes, and counts only while the kernel's own install into that
     room is running or recorded: after a failed install, a person who adds the lead there
     is not taken for the operator. The operator is then checked like any person; one who
     may not use the lead brings nobody. A note lost to a restart leaves the inviter unknown
     (fail closed).
   - **Who the person is.** A channel that verified the person's e-mail states it, and the
     principal is `user:<e-mail>` as for a routed turn. Teams names the inviter by Entra
     object id only. The kernel then asks what it already knows about people, the Entra
     directory of ADR-0300 (an active, enabled person with that object id), and no plugin.
     A person it cannot identify keeps the channel's own id (`user:teams-aad:<oid>`), which a
     named availability rarely holds: fail closed. The record then says in `detail` that the
     person is not known by e-mail, so the operator reads why a member stayed out.
   - **Own bot.** The member needs a bot of its own on that channel type that the registry
     serves. Otherwise: `no_own_bot`.
   - **Capability.** The channel type needs a `ConversationCoInviteProvider`. Otherwise:
     `unsupported`.
3. **The channel capability.** `core.registerCoInviteProvider?.(channelId, provider)`, one
   provider per channel type, owned by the plugin that holds the type, dropped when it
   deactivates. `invite({ conversationId, conversationType?, leadChannelKey,
   memberChannelKey, addedBy? })` answers, and never throws for a platform refusal:
   - `invited`: the member's bot is now in the conversation;
   - `already_present`;
   - `needs_human`: the platform lets only a person add this bot here; optional `detail` and
     an `inviteUrl` a person can open (kept only when it is `https:`);
   - `failed` with a `detail` that carries no secret.

   The kernel bounds the call (30 s) and records a throw or a timeout as `failed`. The plugin
   must not use another bot than the one asked about.
4. **One level.** Co-invitation does not follow a chain. A member that came with its lead
   brings no team of its own. A member's `bot_added` counts as the kernel's doing while the
   invite call runs and until its outcome is stored, and for ten minutes after an `invited`
   or a `failed` outcome (a call that timed out in the kernel may still complete on the
   platform). Any other `bot_added` of that member is a person inviting that agent, and its
   direct members are asked for, also later in a conversation it once came along into.
5. **The record.** `conversation_team_invites` (migrations 0130, 0131) keeps one row per (channel
   type, conversation, lead, member): `status`, `detail`, `invite_url`, `invited_by`. It holds
   no message content and no credential.
   - `GET /api/v1/operator/agents/:slug/team/invitations` lists what a lead caused, newest
     first.
   - A settled row is no proof that the bot is still there: a channel may never report that a
     bot left (seen with Teams apps removed through Graph, 2026-12-04). So every `bot_added` of
     the lead asks the channel again for every member; a bot that is there answers
     `already_present`, and keeps `brought_by_kernel` when the kernel brought it in. A repeated
     report that changes nothing is not audited.
   - When the bot of a member that was waiting (`needs_human`, `failed`) is added, its row
     becomes `invited`. A member the kernel refused (`not_available`, `no_own_bot`,
     `unsupported`) keeps its row: the channel was never asked for it.
   - `invited_by` is the person who added the lead, not whoever added a member later.
6. **Audit.** One entry `agent.team_invite` per event, actor `system:team-invite`, target
   `agent:<lead>`: channel type, conversation, the inviting principal and the outcome per
   member.
7. **No substitute.** Where a member's bot is not in the conversation, the member is not in
   the conversation. It does not speak through the lead's bot.
   - The lead can still **ask** a member of its team (ADR-0387). ADR-0379 applies unchanged:
     the member answers through its own bot, or, where it has none there, is not consulted.
   - A member that came along is there for that question at once. In Teams a bot that is in a
     channel counts as present in every thread of that channel
     (`contributionDelivery.ts`): Teams gives a bot its reference for the channel when the app
     is added to the team, and the plugin posts into a thread from it. Before, a member could
     be asked in a thread only after somebody had addressed it there. Other channels of the
     team have no reference until the bot is addressed in them; there the lead still answers
     that the colleague is not in the conversation.
   - So on a platform without the capability the operator reads `unsupported` or
     `needs_human` and adds the bots, and until then the team is not there. That is said, not
     papered over.
8. **The room, and who may address a member in it** (owner decision 2026-12-04: "agentic
   teams are coupled to human teams through the agents and their links").
   - **The room** is where the lead was added and the member came along: the co-invitation
     record while it is `invited` or `already_present`. The channel says what a room is. It
     states `scopeId` on its membership events and with every routed turn
     (`ChannelRouteContext.scopeId`) when the room is wider than the conversation, as in Teams,
     where an app is installed per team and every channel of the team is one room. Without
     `scopeId` the conversation is the room.
   - **The exception.** In that room, a person who may use the **lead** may address the
     member directly (its own bot, an explicit address, a stored selection). Everywhere else
     the member's own availability decides, as ADR-0012 item 4 says: a one-to-one chat with the
     member, another team or channel, the web chat.
   - **How it is checked.** The management router knows no team. When the addressed agent is
     not available to the sender itself, it asks one installed question
     (`setTeamRoomAccess`): with which leads did this agent come along into this room? The
     kernel answers from the record (`coupledRooms.ts`), and the router checks each lead like
     any routing target: live, enabled, the channel, then the sender. A binding or a default
     entry never takes this path.
   - **Fail closed.** No installed question, no room stated by the channel, no settled record,
     a team edge that is gone, a lead that is disabled or deleted, a records read that failed:
     no exception. The person gets the ordinary `agent_not_available` notice naming the member;
     the notice does not say why (ADR-0382). The reason is in the routing log and in the
     record.
   - **It ends at once** when the member is taken out of the team (the operator route reloads
     the rooms), when the lead or the member is deleted or disabled, and when the lead's or the
     member's bot leaves the room (below). The records are held in memory and reloaded after
     each of these and every 30 seconds for changes made by another instance.
   - The person's principal is the routed turn's own, the one every availability check uses.
     No second resolution of who somebody is.
9. **Leaving.** A channel that can tell says which of its bots left
   (`MembersRemovedEvent.removedBotChannelKeys`).
   - **The lead leaves:** every record it led in that room becomes `ended`; the exception of
     item 8 is gone. The kernel then takes out again the member bots **its own request brought
     in** (`brought_by_kernel`), through the optional `ConversationCoInviteProvider.remove`. A
     bot that was there before, or that a person added, stays: it is not the kernel's to
     remove, and it is addressed by its own availability from then on. The record says what
     became of each: taken out, could not be taken out and why, or the channel cannot.
     A removal the channel could not confirm (`retryable`) is asked again after one and after
     five minutes, unless the lead came back. Seen with Teams on 2026-12-04: Graph answered
     "not installed" for a member while the lead's removal from the same team was in progress,
     and removed it a minute later.
     The Microsoft 365 connector (0.13.2) no longer reports such a removal as done: it confirms
     absence against the full list of the team and otherwise throws, which the kernel records
     as "not confirmed" and asks again.
   - **What an end closes.** Not only the settled records: also those still waiting for a
     person or a retry (`needs_human`, `failed`). A waiting record that outlived its lead
     would couple the room without the lead once the member's bot arrived there on its own.
     For the same reason a waiting record is settled by the member's arrival only while its
     lead is still in the room (its presence row, or another member it holds there).
     Records the kernel refused itself (`not_available`, `no_own_bot`, `unsupported`) stay.
   - **Whose bot it is.** `brought_by_kernel` says the kernel has a bot in the room that it
     must take out. It is cleared when the bot is out (taken out by the kernel, or removed by a
     person or the operator), or when another lead's coupling takes the duty over. A bot a
     person removed and later added again is that person's: the kernel takes it out for
     nobody. A record that ended while the removal failed or is still pending keeps
     it, so a lead that returns and finds the member there (`already_present`) leaves the
     bot the kernel's for the next end.
   - **A removal does not need the lead.** The channel is asked with the member's bot and
     the room; the lead's bot is named only while it is known
     (`CoInviteRemovalRequest.leadChannelKey` is optional). A lead deleted since does not
     stop the sweep. While the member's own bot is not known, nothing is asked and the mark
     stays.
   - **A removal that stays unconfirmed.** The two timers live in memory. A row whose
     removal the channel called retryable is therefore marked
     (`removal_pending_since`, migration 0134), and a sweep asks again every five minutes,
     also after a restart, for up to a day after the first attempt. The mark goes when the
     bot is out, when the channel gives a final answer, when another lead holds the member
     in the room by then, or when the member is brought in again. The operator reads it as
     `removal_pending` in the lead's invitation list, with the last answer in `detail`.
     *What the kernel cannot repair:* a platform that reports an install as absent while it
     exists. With Teams the connector confirms absence against the full list of the team
     and the kernel does not believe "absent" for an install younger than ten minutes; if
     Graph still does not list an older install, the kernel takes its word, drops its
     record, and the app stays in the team until a person removes it (seen: the list lagged
     for minutes after a catalog update of the app, within the ten minutes).
   - **A member leaves:** its own record becomes `ended` (with several leads in the room:
     every record of it there). Nothing else changes.
   - **A member with several leads** (ADR-0384). It comes along with whichever of its leads
     is added; a second lead added to the same room finds it there (`already_present`). When
     one of them leaves, or the member leaves that lead's team, that record ends and the
     member **stays for as long as another lead holds it in this room**: its bot is taken out
     only when no coupling in the room is left. The duty to take out a bot the kernel brought
     in (`brought_by_kernel`) moves to the coupling that remains, so the order in which the
     leads leave does not matter. A bot a person added is never taken out. In the coupled
     room the member may be addressed by people who may use **one** of the leads present
     (item 8 already asks every lead of the record).
   - **The lead comes back:** `ended` is not settled, so its team is asked for again.
   - **An agent joins a team whose lead is already in a room** (owner decision 2026-12-04:
     agent teams hang on human teams through the lead). `PUT …/team/members/:member` makes
     the new member follow its lead (`TeamCoInvite.memberJoinedTeam`, after the route
     answered): into every room the lead is coupled to, by the rules of item 2 and with the
     same outcomes (`invited`, `already_present`, `no_own_bot`, `needs_human`, `unsupported`,
     `failed`, `not_available`), `brought_by_kernel` as there. Audit `agent.team_invite` with
     `reason: "joined the team"`.
     - *Which rooms:* the rooms the lead's **own bot was added to**. The kernel records that
       when it happens, with or without a team (`conversation_agent_presence`, migration
       0133: conversation, room, agent, the person who added the bot): a room is coupled to
       an agent from the moment a person brings its bot in, also while it has no member yet.
       The row ends when the bot leaves the room (reported, or removed by the kernel) or the
       agent is deleted, and is reopened when the bot is added again. A bot that merely came
       along with its lead gets no row (one level), nor does a person's own chat. For a room
       coupled before 0133 the lead's co-invitation records say it, unless they ended
       because the lead left or was deleted, and only where a member was in fact in the
       room once (`invited`, `already_present` or `ended`): a row that merely failed, such
       as a person's own chat recorded before the kernel skipped those, is no room.
       **The row gives nobody anything:** its one reader is this catch-up. The room
       exception of item 8 still needs a member's settled co-invitation, and no routing,
       availability or consultation code reads the table (source guard in
       `agentTeams.test.ts`).
     - *Who invited:* the person who added the lead to that room, as recorded
       (`invited_by`), and only if that person may still use the lead. Otherwise nobody is
       brought in and the record says why (`not_available`). The operator who edited the
       team is not the inviter.
     - *Several leads:* once per lead and room; a member that is there already is
       `already_present`.
   - **Ends the platform does not report.** The end of a coupling does not depend on how it
     came about; `TeamCoInvite` settles each of these like a reported leave (records `ended`
     with the reason, exception gone at once, bots the kernel brought in taken out with the
     same retries, audit):
     - *The kernel removes a bot itself* (`DELETE /operator/agents/:slug/teams/:teamId`):
       Teams sends no leave for a removal over Graph, so the route says it
       (`agentLeftRoom`). A lead's removal takes its kernel-brought members out; a member's
       removal ends that member's record only.
     - *A member is taken out of the team* (`DELETE …/team/members/:member`): its records
       with that lead end in every room (`memberLeftTeam`), and a bot the kernel brought in
       for that lead goes. A bot that was there before, or that a person added, stays.
     - *An agent is deleted:* before the delete, while its bots are still known, everything
       it led or came along in ends (`agentLeavesService`); the kernel-brought bots of a
       team that no longer exists go. The deleted agent's own bot is not touched here; that
       is the business of its end of service and purge.
     - *An agent is disabled:* nothing ends and no bot is removed. Disabling is reversible
       and the bot is still in the room; the exception is suspended by the router for as long
       as the lead is disabled (item 8), and a disabled member answers nobody.
   - The rows stay as history and go with the agent's purge. Audit: `agent.team_invite`.
10. **Nothing else reads it.** Being co-invited gives a member no binding, no selection, no
    grant and no right outside the room. A message to its bot is routed like any other
    (ADR-0012 item 3, ADR-0028 for channel-triggered workflows).

**Departure from the first sketch.** The task's sketch let a member without a bot count as
"present in the kernel's sense, reachable through the lead, contribution with attribution".
ADR-0379 (2026-12-03) removed attributed delivery through the asker's bot: a consulted agent
answers through its own identity or is not consulted. Option B would bring that back for team
members only. It is not built; changing it means superseding ADR-0379, not this record.

### What each platform allows (2026-12)

| Channel | A bot can bring another bot in | What the plugin's provider would do |
|---|---|---|
| Teams | Yes. An agent's Teams app is installed into a team or a chat through Graph `installedApps` by the M365 connector, with the application permissions the operator's own "install into a team" already uses. | **The kernel provides this one itself** (`teamsCoInviteProvider.ts`): the member's app is installed through the Teams identity store and the provisioning runner, as for the operator route `POST /operator/agents/:slug/teams`. The plugin states `botChannelKey` and, for a channel conversation, the team's group id as `scopeId`. |
| Slack | Yes for public channels (the member's app joins itself, `channels:join`); for private channels only when the lead's app may invite (`groups:write.invites`), else a person. | `conversations.join` as the member app, else `conversations.invite` as the lead app, else `needs_human`. |
| Discord | No. Bots are members of a server, added by a person with "Manage Server" through an OAuth link. A member bot already in the server sees the channel when its permissions allow. | `already_present` when the member bot can see the channel, else `needs_human` with the OAuth link. |
| Telegram | No. Only a person adds a bot to a group. | `needs_human` with `https://t.me/<bot>?startgroup=true`. |
| WhatsApp, iMessage | No per-agent bots in group conversations. | No provider: `unsupported` / `no_own_bot`. |
| Web chat | No bots and no shared conversation; a person picks the agent. | No provider, and no `bot_added`. |

**Teams is provided by the kernel.** ADR-0134 keeps Teams apart: the kernel provisions an
agent's Teams app and records where it is installed (`agent_teams_identities`,
`agent_teams_installs`). Which app belongs to a bot key, and the step that installs it, are
therefore the kernel's, and the Teams plugin could only repeat them from a second,
hand-maintained list. So the kernel registers the `teams` provider itself:

- The target is `scopeId` of the event (`BotAddedEvent.scopeId`, the group id of the team) or,
  for a chat, the conversation id. A channel conversation without `scopeId` fails; the kernel
  does not guess a team from a channel (the rule of `teamsInstallTarget.ts`).
- It installs only an app that is already in the tenant catalog (`catalog_uploaded`,
  `installed`). Any earlier state is `needs_human`: co-invitation never starts the
  provisioning chain, which creates an Entra app and a bot.
- It refuses what the operator route refuses (a run of that agent towards another target, a
  second target without the bindings table) and uses no permission that route does not use.
- Taking a member out again (`remove`) is the operator's
  `DELETE /operator/agents/:slug/teams/:teamId` in the same order: the Graph removal, the
  binding, then the identity's state when no install is left.
- The run is awaited within the kernel's bound. A run that takes longer is recorded `failed`
  and becomes `invited` when the member's `bot_added` arrives (item 4).

**The Teams plugin's own auto-invite is removed.** Up to 0.52.0 `idaria-channel-teams`
installed every agent app listed in its `teams_agent_apps` setting when its bot was added to a
team, for whoever added the bot, whatever the agents' team or availability (#860 W2). Two rules
for the same moment would bring agents the team rule leaves out, so the plugin drops the
setting, its installer and its result card (0.53.0); the team is the only rule. Owner decision
of 2026-12-04, on the owner's statement that `teams_agent_apps` is configured on no instance;
that was not verified against the instances. An instance that did rely on it gets the same
effect by putting those agents into the team of the agent that is invited.

### Consequences

- 🟢 **Good:** on Teams and Slack one invitation brings the team; elsewhere the operator sees
  per member what a person has to do, with a link where the platform has one.
- 🟢 **Good:** a human team gets an agent and with it that agent's team, in the place where
  the team works, and nowhere else. A member never appears under another agent's bot.
- 🟢 **Good:** what the kernel brought into a room it takes out again; nothing is left behind
  that only an operator would know to clean up.
- 🟢 **Good:** the kernel has no channel cases; a new platform is a provider.
- 🔴 **Bad (accepted):** nothing happens until each channel plugin states `botChannelKey` and
  registers a provider. The kernel part ships first.
- 🔴 **Bad (accepted):** a member's own availability no longer keeps it out of a room its lead
  is invited to. An operator who wants a member kept from certain people keeps the lead from
  them, or keeps the member out of the team. Inside the room the check is per sender: who may
  not use the lead is refused on every message.
- 🔴 **Bad (accepted):** the room exception is a second way an agent becomes addressable. It
  is bounded to the record of one room and one lead, and the router still decides.
- 🔴 **Bad (accepted):** a room lives up to 30 seconds longer on another instance than on the
  one that ended it.
- 🔴 **Bad (accepted):** on Discord and Telegram "automatically" means "told what to click".
- 🔴 **Bad (accepted):** a person who adds a member by hand within ten minutes of a failed
  attempt does not bring that member's own team; the kernel cannot tell the two apart.
- ⚪ **Neutral:** an operator-triggered retry for a conversation the lead is already in is
  not built; re-adding the lead retries.

## Pros and Cons of the Options

### B — Presence in the kernel only

- 🟢 Works on every channel at once.
- 🔴 A member would speak through another agent's bot, which ADR-0134 and ADR-0379 rule out.

### C — Each plugin on its own

- 🟢 No SDK contract.
- 🔴 Every plugin would read the team and re-implement availability; the rule would differ
  per channel.

### D — Operator-only

- 🟢 No automatism to explain.
- 🔴 Not what was asked for: the person inviting is usually not the operator.

## More Information

- `middleware/packages/harness-channel-sdk/src/coInvite.ts`, `membershipEvent.ts`
  (`botChannelKey`, `scopeId`, `removedBotChannelKeys`), `channelRouting.ts`
  (`ChannelRouteContext`), `middleware/src/agentTeams/coupledRooms.ts`,
  `middleware/packages/harness-orchestrator/src/routing/managementRouter.ts`
  (`setTeamRoomAccess`), `middleware/migrations/0131_team_invite_rooms.sql`, `middleware/src/agentTeams/teamsCoInviteProvider.ts`, `coreApi.ts` (`registerCoInviteProvider`);
  `middleware/src/agentTeams/teamCoInvite.ts`, `agentTeamStore.ts`;
  `middleware/src/channels/{coreApi,scopedCoreApi,channelRegistry}.ts`;
  `middleware/src/routes/operatorAgentTeams.ts`; `middleware/migrations/0130_agent_teams.sql`.
- Tests: `middleware/test/teamCoInvite.test.ts`, `teamRoomRouting.test.ts`, `teamsCoInviteProvider.test.ts`, `agentTeams.pg.test.ts`,
  `coreApiOptionalCapabilities.test.ts`, `scopedCoreApi.test.ts`.
- Related: ADR 0012, ADR 0018, ADR 0028, ADR 0134, ADR 0379, ADR 0382, ADR 0384.
