### Added — agents can lead a team, and the team comes along into a conversation (2026-12-04)

Operators think of their agents as a workforce: a management agent with an accountant and an HR
agent around it. Until now the only thing between two agents was a consultation grant, which
says "A may ask B" and nothing about who belongs together.

**Team (ADR-0384).** Migration `0130_agent_teams.sql` adds `agent_team_members`: a named
relation lead → member. An agent has at most one lead; a member may lead a team of its own;
cycles and facilitators are refused. `PUT`/`DELETE
/api/v1/operator/agents/:slug/team/members/:member` write it with a revision of its own (`team`
on the lead, ADR-0277) and audit `agent.team_change` on both agents; `GET …/agents/:slug/team`
reads it. `GET /api/v1/operator/agents` lists `team: { lead, members }` per agent, the agent
graph carries `agent.team`, and `GET /api/v1/operator/agent-teams` lists every edge, for the org
chart. The relation is no reporting line, no delegation
and no grant: routing, availability, the consultation broker, discretion and the prompt do not
read it (source guard in `test/agentTeams.test.ts`). The answers name what a consultation
lead → member still lacks; the switches and the grant are written through the consultation
routes as before. Deleting an agent ends its team edges.

**Co-invitation (ADR-0386).** When a channel reports `bot_added` with the new optional
`botChannelKey` and that bot belongs to a lead, the kernel asks for each direct member: it must
be in service, have a bot of its own on that channel, and the channel
must offer the new optional capability `core.registerCoInviteProvider?.()`
(`ConversationCoInviteProvider`, channel-sdk 0.3.25). The outcome per member (`invited`,
`already_present`, `needs_human`, `no_own_bot`, `not_available`, `unsupported`, `failed`, `ended`) is
kept in `conversation_team_invites`, read through `GET …/agents/:slug/team/invitations`, and
audited as `agent.team_invite`. A member never speaks through another bot, and the kernel
removes no bot.

**Agent cards in the list.** `GET /api/v1/operator/agents` now carries `identity: {
display_name, short_description, accent_color, avatar: { etag, url } | null }` per agent, the
same values as `GET …/:slug/identity` resolves, so the org chart draws its cards without one
request per agent. The single-agent route is unchanged.

**The team hangs on its lead (owner decisions of 2026-12-04, migration
`0131_team_invite_rooms.sql`).** Members come along when the person who added the lead may use
the lead; the member's own availability is not asked. In the room the lead was added to (in
Teams the whole team, `scope_id`), people who may use the lead may address the members
directly; everywhere else a member's own availability decides. The router asks one installed
question for this (`setTeamRoomAccess`) and holds no team. When the lead's bot leaves, the
records become `ended`, the exception is gone, and the kernel takes out the member bots its own
request brought in (`ConversationCoInviteProvider.remove`, for Teams the same steps as the
operator's removal). Channel SDK 0.3.26: `scopeId` on every membership event,
`MembersRemovedEvent.removedBotChannelKeys`, `ChannelRouteContext.conversationId`/`scopeId`.

A person Teams names only by Entra object id is identified through the kernel's Entra directory
(ADR-0300); someone it does not know is matched by nothing but "everyone", and the record says
so.

For Microsoft Teams the kernel provides the capability itself, because it provisions the
agents' Teams apps: a member's app is installed into the team (`scopeId` of the event) or the
chat through the same store and runner as `POST …/agents/:slug/teams`, only when the app is
already in the tenant catalog. The Teams plugin has to state `botChannelKey` and `scopeId`; the
other channel plugins state neither and register no provider yet, so nothing is co-invited
there until they follow (roadmap in `docs/middleware-agent-handoff.md` §13). No new ENV
variable.

**Found in the first run against Microsoft Teams (2026-12-04).** (1) The audit entry
`agent.team_invite` was never written: its system actor was passed as an id, and
`admin_audit.actor_id` is a uuid column. It is now written through `systemAuditActor`. (2)
Removing an agent's Teams app moments after installing it could leave an install nothing tracks:
Graph did not list the fresh install yet, the connector answered `already-absent`, and the
kernel dropped its record. Within ten minutes of an install that answer is no longer believed:
`DELETE /operator/agents/:slug/teams/:teamId` answers 409 `team_install_not_confirmed` and keeps
the record, and the automatic removal of a co-invited member records that it could not be
confirmed. (3) After a restart the index of coupled rooms stayed empty for up to 30 seconds,
because the first read ran before the database was there. It now retries every two seconds
until the first load. (4) A member recorded as
present was never asked for again, although nothing had told the kernel that its bot had been
removed: Teams reported no removal for apps taken out through Graph. Every `bot_added` of the
lead now asks the channel again for every member.

**From the check in Microsoft Teams (2026-12-04).** A person adding the lead to a team brought
both members along, a member could be addressed in the team and was refused in a one-to-one
chat, and Teams reported the lead's removal, which ended the room. Two changes came of it: a
person's own chat with the lead brings nobody along (it used to record two failures), and a
removal Teams could not confirm is asked again after one and five minutes instead of being left
to the operator.

**After the check (2026-12-04).** A colleague whose bot is in a Teams channel counts as present
in every thread of that channel, so a lead can ask its team in a thread right after the team
came along; it used to answer that the colleague is not in the chat until somebody had addressed
that colleague there. And when the Microsoft 365 connector (0.13.2) says that Teams lists an app
but did not remove it, the kernel keeps its record: `DELETE /operator/agents/:slug/teams/:teamId`
answers 409 `team_install_not_confirmed`, the automatic removal of a co-invited member asks
again later.

### Co-invitation: an operator install has the operator as its inviter

Installing a lead into a team through `POST /operator/agents/:slug/teams` made Teams report the installing app as the inviter, so a lead that is available to named people only brought nobody. The route now notes the operator of the session (`OperatorInstallIntents`, in memory, 30 minutes, used once) and `TeamCoInvite` takes that note when the channel named no identifiable person. The operator is checked against the lead's availability like any person (ADR 0386).

### Coupled room: every end is settled the same way

Removing a lead through `DELETE /operator/agents/:slug/teams/:teamId` left its members installed and their records `invited`: Teams reports no leave for a removal over Graph, and only a reported leave ended a coupling. The uninstall route, the removal of a member from a team and the deletion of an agent now call the same settlement as `members_removed` (`TeamCoInvite.agentLeftRoom`, `memberLeftTeam`, `agentLeavesService`): records `ended` with the reason, the direct-address exception gone at once, kernel-brought member bots taken out with the existing retries, audit `agent.team_invite`. Disabling an agent ends nothing; the router suspends the exception while the lead is disabled (ADR 0386 item 9).

### Teams: an agent may have several leads

Owner decision 2026-12-04. Migration `0132_agent_teams_many_leads.sql` drops the one-lead index of 0130; the pair (lead, member) stays unique and the relation acyclic (`closesTeamCycle` walks up every lead). `PUT …/team/members/:member` adds a lead without detaching another; `409 team_member_has_lead` and `current_lead` are gone. Reads: `team.leads` beside `team.lead` (the first), and `GET …/agents/:slug/team` lists every lead with its status and availability. `AgentTeamStore.leadOf` became `leadsOf` and `isLeadOf`. Co-invitation: a member with two leads in one room stays until the last coupling there ends; the duty to take out a kernel-brought bot moves to the remaining coupling (ADR 0384, ADR 0386 item 9).

### Operator install: the inviter is the signed-in person's principal

`5f6afc9d4` built the operator's principal by hand with an object literal `{ kind: 'operator', … }`, which the guard `routineOperatorScope.test.ts` (#1025) rightly counts as an operator scope outside the operator router. The install route now passes `requestPrincipal(req)`, the principal every routed web turn of that person carries.

### Coupled room: a new member follows its lead

An agent added to a team did not come into the rooms its lead was already in. `PUT …/team/members/:member` now calls `TeamCoInvite.memberJoinedTeam` after answering: the member is brought into every room the lead's own bot was added to, with the outcomes of the first co-invitation. The inviting person is whoever added the lead there (`invited_by` of the record) and must still be allowed to use the lead; otherwise the record says `not_available` and why. Rooms the lead only came along into do not count. Audit `agent.team_invite` with `reason: "joined the team"` (ADR 0386 item 9).

### Coupled room: a lead's rooms are recorded without a team

A lead that was added to a room while it had no member left no record of that room, so its first member did not follow it there. Migration `0133_agent_room_presence.sql` adds `conversation_agent_presence`: the rooms an agent's own bot was added to and by whom, ended when the bot leaves or the agent is deleted. Its only reader is `TeamCoInvite.memberJoinedTeam`; it creates no coupled-room exception and no availability. Deleting an agent whose team edges go now calls the same `onTeamChanged` hook as the team routes. `test/teamCoInvite.test.ts` no longer narrows `removals` to an empty tuple (test typecheck ratchet).

### Coupled room: unconfirmed removals survive a restart; personal chats are no room

Migration `0134_team_invite_removal_pending.sql` adds `removal_pending_since` to `conversation_team_invites`. A removal the channel could only answer with a retryable failure stays marked after the two in-memory timers; `TeamCoInvite.startRemovalSweep` asks again every five minutes for up to a day, and `GET …/team/invitations` shows `removal_pending`. The catch-up of a new member no longer treats a failed row of a person's own chat (recorded before those were skipped) as a room of the lead, which produced a `failed` record and an audit entry on every join.

### Team and coupled room: review findings before the pull request

Four defects two reviews found, and one decision. A co-invitation that still waited (`needs_human`, `failed`) outlived its lead and coupled the room when the member's bot arrived alone; an end now closes waiting records, and a waiting record is settled only while its lead is in the room. A lead that returned while a removal was open lost `brought_by_kernel` for its member, so the bot stayed for good at the next end; the flag now means "the kernel has a bot there" and is cleared only when the bot is out. The sweep gave up on a removal once the lead was deleted; a removal is asked with the member's bot and the room (`CoInviteRemovalRequest`, `leadChannelKey` optional, `@idaria/channel-sdk`). The note of the operator behind an install survived a failed install for 30 minutes; it is void when the install does not start or is undone, lives ten minutes, and counts only with the install running or recorded. Decision: adding a member with access to every connected system to a lead everyone may use, and making such a lead available to everyone, need `confirmBroadReach: true` (409 `broad_reach_confirmation_required`, changes `team_member` and `lead_available_to_everyone`, audit `agent.broad_reach_team`; ADR 0384).

### Team: the confirmation covers any grant a lead opens to everyone

Decision after the first version: the confirmation is not tied to "every connected system". It is asked whenever a member that holds anything beyond the base modules stands under a lead available to everyone: on `PUT …/team/members/:member`, on `PUT …/availability` of the lead, and now also on a grant to such a member (`change: "member_grant"`, `ReachSources.leadsForEveryone`). The 409 names the affected members, their grants and the systems they open (`exposed`).

### Coupled room: a bot a person removed is no longer the kernel's

When a person removed a member's bot the kernel had brought in, the record kept `brought_by_kernel`. A person who added the bot again then had it taken out by the kernel when the lead left, against ADR 0386 (the kernel takes out only what it brought in). The flag is cleared when the member's own bot leaves the room.

