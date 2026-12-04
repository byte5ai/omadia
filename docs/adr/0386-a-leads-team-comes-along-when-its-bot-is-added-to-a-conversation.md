# 0386 — A lead's team comes along when its bot is added to a conversation

## Status

Proposed

- **Date:** 2026-12-04
- **Deciders:** Marcel Wege (owner), kernel maintainers
- **Supersedes:** —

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
   - `bot_present` and member changes invite nobody. `bot_present` only says a bot is there;
     the deliberate entry stays `bot_added`.
2. **Who is asked for.** The **direct** members of that agent's team, in the order they were
   added. For each, in this order:
   - **Availability.** The member must be enabled and available to the person who added the
     lead, in that channel type, by the same rule as a routed turn (`ManagementRouter.isAvailable`).
     The person is `addedBy` of the event as a routing principal. When the channel names no
     inviter, only a member available to everyone passes. Otherwise: `not_available`, and the
     channel is not asked.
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
5. **The record.** `conversation_team_invites` (migration 0130) keeps one row per (channel
   type, conversation, lead, member): `status`, `detail`, `invite_url`, `invited_by`. It holds
   no message content and no credential.
   - `GET /api/v1/operator/agents/:slug/team/invitations` lists what a lead caused, newest
     first.
   - A member that is `invited` or `already_present` is not asked for again in that
     conversation. Any other outcome is tried again on the next `bot_added` of the lead.
   - When the bot of a member that was waiting (`needs_human`, `failed`) is added, its row
     becomes `invited`. A member the kernel refused (`not_available`, `no_own_bot`,
     `unsupported`) keeps its row: the channel was never asked for it.
   - `invited_by` is the person who added the lead, not whoever added a member later.
6. **Audit.** One entry `agent.team_invite` per event, actor `system:team-invite`, target
   `agent:<lead>`: channel type, conversation, the inviting principal and the outcome per
   member.
7. **No substitute, no kernel-side presence.** Where a member's bot is not in the
   conversation, the member is not in the conversation. It does not speak through the lead's
   bot and the kernel keeps no second notion of "present".
   - The lead can still **ask** such a member when a consultation grant allows it. Then
     ADR-0379 applies unchanged: the member answers through its own bot, or, where it has
     none there, is not consulted.
   - So on a platform without the capability the operator reads `unsupported` or
     `needs_human` and adds the bots, and until then the team is not there. That is said, not
     papered over.
8. **Leaving.** The kernel removes no bot. When the lead's bot is removed from a conversation
   its members stay until a person removes them; each is an agent of its own that people may
   have started to talk to. Removing a team edge changes no conversation either. The rows stay
   as history and go with the agent's purge.
9. **Nothing else reads it.** Being co-invited gives a member no binding, no selection and no
   right. A message to its bot is routed and checked for availability like any other
   (ADR-0012 item 3 and 4, ADR-0028 for channel-triggered workflows).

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
- 🟢 **Good:** a member never reaches people it is not available to, and never appears under
  another agent's bot.
- 🟢 **Good:** the kernel has no channel cases; a new platform is a provider.
- 🔴 **Bad (accepted):** nothing happens until each channel plugin states `botChannelKey` and
  registers a provider. The kernel part ships first.
- 🔴 **Bad (accepted):** availability is checked against the inviting person, not against
  everyone in the room. A member can sit in a conversation with people who may not address
  it; each of their messages to it is refused by routing as before.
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
  (`botChannelKey`, `scopeId`), `middleware/src/agentTeams/teamsCoInviteProvider.ts`, `coreApi.ts` (`registerCoInviteProvider`);
  `middleware/src/agentTeams/teamCoInvite.ts`, `agentTeamStore.ts`;
  `middleware/src/channels/{coreApi,scopedCoreApi,channelRegistry}.ts`;
  `middleware/src/routes/operatorAgentTeams.ts`; `middleware/migrations/0130_agent_teams.sql`.
- Tests: `middleware/test/teamCoInvite.test.ts`, `teamsCoInviteProvider.test.ts`, `agentTeams.pg.test.ts`,
  `coreApiOptionalCapabilities.test.ts`, `scopedCoreApi.test.ts`.
- Related: ADR 0012, ADR 0018, ADR 0028, ADR 0134, ADR 0379, ADR 0382, ADR 0384.
