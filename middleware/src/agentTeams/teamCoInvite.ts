/**
 * ADR-0386 — co-invitation: when a person adds a lead's own bot to a
 * conversation, the lead's team members come along where the platform allows
 * it, and the operator sees what happened to each of them.
 *
 * The team hangs on its lead: the members come along when the person who
 * invited may use the LEAD (owner decision 2026-12-04, ADR-0387). The kernel
 * asks for the direct members that are in service and have a bot of their own
 * on that channel; the channel's {@link ConversationCoInviteProvider} says
 * what the platform did. No member speaks through another bot.
 *
 * The record written here is also what lets people who may use the lead
 * address a member directly in that room (`coupledRooms.ts`). It ends when
 * the lead's or the member's bot leaves the room.
 */

import {
  channelUserPrincipal,
  normalizeAgentIdentityKey,
  type BotAddedEvent,
  type ChannelUserRef,
  type CoInviteOutcome,
  type CoInviteRemovalRequest,
  type ConversationCoInviteProvider,
  type ConversationMembershipEvent,
  type MembersAddedEvent,
  type MembersRemovedEvent,
} from '@idaria/channel-sdk';

import { systemAuditActor, type AuditEntryInput } from '../auth/adminAuditLog.js';
import {
  TEAM_INVITE_SETTLED,
  type AgentTeamStore,
  type TeamInviteRecord,
  type TeamInviteStatus,
} from './agentTeamStore.js';
import type { RoomAccess } from './roomAccess.js';

/**
 * The system actor of every co-invitation audit entry. Written through
 * `systemAuditActor`: `admin_audit.actor_id` is a uuid column, a label there
 * makes the insert fail and the entry is lost.
 */
export const TEAM_INVITE_ACTOR = 'system:team-invite' as const;
const DEFAULT_INVITE_TIMEOUT_MS = 30_000;
const MAX_DETAIL_LENGTH = 500;
const LEAD_LEFT = 'the lead left the room';
const MEMBER_LEFT = 'the member left the room';
const MEMBER_LEFT_TEAM = 'the member left the team';
const LEAD_DELETED = 'the lead was deleted';
const MEMBER_DELETED = 'the member was deleted';
const JOINED_TEAM = 'joined the team';
/** Statuses that prove a member was in the room with its lead at some point. */
const COUPLED_ONCE: readonly TeamInviteStatus[] = ['invited', 'already_present', 'ended'];
const DEFAULT_REMOVE_RETRY_DELAYS_MS: readonly number[] = [60_000, 300_000];
/** How often rows with a removal still pending are asked for again, and for how long. */
const REMOVAL_SWEEP_MS = 5 * 60_000;
const REMOVAL_PENDING_MAX_AGE_MS = 24 * 60 * 60_000;
/**
 * How long after the kernel asked for a member its `bot_added` still counts
 * as the kernel's doing. Platforms report a join within seconds; a call that
 * timed out here may still complete there.
 */
const KERNEL_ARRIVAL_WINDOW_MS = 10 * 60 * 1000;
/** Outcomes a person can settle by adding the bot themselves. */
const WAITING_FOR_A_PERSON: readonly TeamInviteStatus[] = ['needs_human', 'failed'];

export interface CoInviteAgent {
  readonly id: string;
  readonly slug: string;
}

export interface TeamCoInviteDeps {
  readonly store: Pick<
    AgentTeamStore,
    | 'membersOf'
    | 'invitesIn'
    | 'invitesOfLead'
    | 'recordInvite'
    | 'endInRoom'
    | 'endOfAgent'
    | 'endOfPair'
    | 'noteOnInvite'
    | 'settledOfMember'
    | 'notePresence'
    | 'presenceOf'
    | 'endPresence'
    | 'pendingRemovals'
  >;
  /** The agent that owns a bot key, whatever its state; undefined = nobody's bot. */
  readonly identityOwnerFor: (channelType: string, channelKey: string) => string | undefined;
  /** A live agent by id; undefined for a deleted or unknown one. */
  readonly agentById: (agentId: string) => CoInviteAgent | undefined;
  /** The agent's own bot on the channel type, if it has one that is served. */
  readonly ownChannelKey: (agentSlug: string, channelType: string) => string | undefined;
  /** Availability routing (ADR-0012 item 4): enabled, the channel, then the person. Asked for the LEAD. */
  readonly isAvailableTo: (agentId: string, sender: { channelType: string; principal?: string }) => boolean;
  /** Is the agent enabled (in service)? A disabled member does not come along. */
  readonly isInService: (agentId: string) => boolean;
  /** The rooms index changed (a co-invitation settled or ended); reload it. */
  readonly onRoomsChanged?: () => Promise<void>;
  readonly providerFor: (channelType: string) => ConversationCoInviteProvider | undefined;
  /**
   * The verified e-mail of a person the channel named without one, from what
   * the kernel already knows about people (the Entra directory, ADR-0300).
   * `undefined` = not known; the person is then matched by the channel's own
   * id only, which a named availability rarely holds. Never a guess.
   */
  readonly emailOfChannelUser?: (channelType: string, user: ChannelUserRef) => Promise<string | undefined>;
  /**
   * The operator who asked the kernel to install this agent into one of these
   * rooms, as a routing principal, once. Asked for every `bot_added` of the
   * agent's own bot: while the kernel's own install there is running or
   * recorded, the operator is the inviter even when the channel names a
   * person (ADR-0389 item 2; Teams may name somebody for an app-only install).
   */
  readonly operatorWhoInstalled?: (
    agentId: string,
    channelType: string,
    rooms: readonly string[],
  ) => string | undefined | Promise<string | undefined>;
  /**
   * ADR-0389 — the room access. Told of every invitation of an agent's own
   * bot (with the same inviter as the team's co-invitation), of people who
   * join or leave, and of every end of the bot's presence. Absent = none.
   */
  readonly roomAccess?: Pick<RoomAccess, 'onInvited' | 'onMembersAdded' | 'onMembersRemoved' | 'botLeft' | 'agentLeavesService'>;
  readonly audit?: (entry: AuditEntryInput) => Promise<void>;
  readonly log?: (message: string) => void;
  readonly inviteTimeoutMs?: number;
  /** When to ask again after a removal the channel could not confirm. Default: after 1 and 5 minutes. */
  readonly removeRetryDelaysMs?: readonly number[];
  readonly now?: () => number;
}

/** Who added the lead, as far as the kernel can tell. */
interface Inviter {
  readonly principal?: string;
  /** Why the person could not be identified by e-mail; `null` when they were. */
  readonly unidentified: string | null;
}

export interface TeamCoInviteOutcome {
  readonly member: CoInviteAgent;
  readonly record: TeamInviteRecord;
}

function clip(text: string | undefined): string | null {
  if (text === undefined) return null;
  const trimmed = text.trim();
  if (trimmed.length === 0) return null;
  return trimmed.length > MAX_DETAIL_LENGTH ? `${trimmed.slice(0, MAX_DETAIL_LENGTH - 1)}…` : trimmed;
}

/** Only an `https:` link is kept; anything else a plugin returns is dropped. */
function safeInviteUrl(raw: string | undefined): string | null {
  if (raw === undefined) return null;
  try {
    const url = new URL(raw);
    return url.protocol === 'https:' ? url.toString() : null;
  } catch {
    return null;
  }
}

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no answer within ${String(ms)} ms`)), ms);
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err: unknown) => {
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      },
    );
  });
}

export class TeamCoInvite {
  /** `(channelType, conversation, agent)` the kernel is bringing in right now. */
  private readonly inFlight = new Set<string>();

  constructor(private readonly deps: TeamCoInviteDeps) {}

  /** Subscribe at the conversation event hub; returns the unsubscribe function. */
  attach(hub: { subscribe(fn: (event: ConversationMembershipEvent) => void): () => void }): () => void {
    return hub.subscribe((event) => {
      const work =
        event.kind === 'bot_added'
          ? this.onBotAdded(event)
          : event.kind === 'members_removed'
            ? this.onMembersRemoved(event)
            : event.kind === 'members_added'
              ? this.onMembersAdded(event)
              : undefined;
      void work?.catch((err: unknown) => {
        this.deps.log?.(`[team-invite] failed: ${err instanceof Error ? err.message : String(err)}`);
      });
    });
  }

  /** Removals in progress, so a timer and the sweep never ask twice at once. */
  private readonly removing = new Set<string>();

  private key(channelType: string, conversationId: string, agentId: string): string {
    return `${channelType}::${conversationId}::${agentId}`;
  }

  /**
   * A bot was added to a conversation. When it is a lead's own bot, each
   * direct member of its team is brought in or its outcome recorded.
   * Returns what was recorded (empty when nothing applied).
   */
  async onBotAdded(event: BotAddedEvent): Promise<readonly TeamCoInviteOutcome[]> {
    const { channelType, conversationId } = event;
    if (!channelType || !event.botChannelKey) return [];
    // A person's own chat with an agent is not a room a team comes along
    // into: nobody else is there, and the members are reached through the lead.
    if (event.conversationType === 'direct') return [];
    const leadChannelKey = normalizeAgentIdentityKey(event.botChannelKey);
    const leadId = this.deps.identityOwnerFor(channelType, leadChannelKey);
    if (leadId === undefined) return [];
    const lead = this.deps.agentById(leadId);
    if (!lead) return [];

    const existing = await this.deps.store.invitesIn(channelType, conversationId);
    const inviter = await this.operatorBehind(lead.id, event, await this.inviterOf(channelType, event.addedBy));
    const principal = inviter.principal;
    const invitedBy = principal ?? null;

    // The bot that just arrived may itself be a member the kernel (or, after
    // `needs_human`, a person) brought in for its lead.
    const now = (this.deps.now ?? Date.now)();
    const asMember = existing.filter((record) => record.memberAgentId === lead.id);
    const recent = (record: TeamInviteRecord): boolean =>
      now - record.updatedAt.getTime() <= KERNEL_ARRIVAL_WINDOW_MS;
    // The kernel's doing: a call still running, one that just succeeded, or
    // one that just failed here (a timeout) and completed on the platform.
    const cameWithItsLead =
      this.inFlight.has(this.key(channelType, conversationId, lead.id)) ||
      asMember.some((record) => (record.status === 'invited' || record.status === 'failed') && recent(record));
    for (const record of asMember) {
      // The bot is there now, by a person or by a call that reported late.
      // A member the kernel refused (`not_available`, `no_own_bot`,
      // `unsupported`) keeps its row: nobody asked the channel for it.
      if (!WAITING_FOR_A_PERSON.includes(record.status)) continue;
      // A waiting row couples the room only while its lead is still there. A
      // lead that left ends its rows; this holds for one written before that.
      if (!(await this.leadIsInRoom(record))) continue;
      // Within the window it is the kernel's late success; later a person did it.
      await this.deps.store.recordInvite({
        ...record,
        status: 'invited',
        detail: null,
        inviteUrl: null,
        broughtByKernel: record.status === 'failed' && recent(record),
      });
      await this.deps.onRoomsChanged?.();
    }
    // One level only: a member that came with its lead does not bring a team
    // of its own. A person who adds that member themselves does, also later
    // in a conversation it once came along into.
    if (cameWithItsLead) return [];

    // The room is this agent's from now on, with or without a team: a member
    // it gets later follows it here (`memberJoinedTeam`). Nothing else reads it.
    await this.deps.store.notePresence({
      channelType,
      conversationId,
      scopeId: event.scopeId ?? null,
      agentId: lead.id,
      addedBy: invitedBy,
    });
    // ADR-0389 — the same invitation gives the room the agent, by the same inviter.
    await this.giveRoom(event, lead, inviter);

    const members = await this.deps.store.membersOf(lead.id);
    if (members.length === 0) return [];

    const outcomes: TeamCoInviteOutcome[] = [];
    // A platform may report one join more than once: audited when something changed.
    let changed = false;
    for (const edge of members) {
      const member = this.deps.agentById(edge.memberAgentId);
      if (!member) continue;
      const before = existing.find(
        (record) => record.leadAgentId === lead.id && record.memberAgentId === member.id,
      );
      const brought = await this.bringIn(event, lead, leadChannelKey, member, inviter, before);
      if (brought.changed) changed = true;
      outcomes.push(brought.outcome);
    }
    if (outcomes.length > 0) await this.deps.onRoomsChanged?.();
    if (changed) await this.auditOutcomes(event, lead, invitedBy, outcomes);
    return outcomes;
  }

  /**
   * Is the lead of this record still in the room? Its own bot's presence
   * says so (migration 0133); for a room coupled before that, another member
   * it holds there does. Neither: the lead is not known to be there.
   */
  private async leadIsInRoom(record: TeamInviteRecord): Promise<boolean> {
    const rooms = new Set([record.scopeId, record.conversationId].filter((id): id is string => !!id));
    const inRoom = (r: { channelType: string; scopeId: string | null; conversationId: string }): boolean =>
      r.channelType === record.channelType && ((r.scopeId !== null && rooms.has(r.scopeId)) || rooms.has(r.conversationId));
    if ((await this.deps.store.presenceOf(record.leadAgentId)).some(inRoom)) return true;
    return (await this.deps.store.invitesOfLead(record.leadAgentId)).some(
      (other) => inRoom(other) && TEAM_INVITE_SETTLED.includes(other.status),
    );
  }

  /**
   * One member of a lead that is in a room: ask the channel, store the
   * outcome. `before` is the pair's record in this conversation, if any.
   */
  private async bringIn(
    event: BotAddedEvent,
    lead: CoInviteAgent,
    leadChannelKey: string,
    member: CoInviteAgent,
    inviter: Inviter,
    before: TeamInviteRecord | undefined,
  ): Promise<{ readonly outcome: TeamCoInviteOutcome; readonly changed: boolean }> {
    const channelType = event.channelType ?? '';
    // A settled row is not proof that the bot is still there: a channel may
    // never report that a bot left. The channel is asked every time; a bot
    // that is there answers `already_present`.
    // A row that ended while the kernel's bot is still in the room (its
    // removal failed or is pending) keeps that bot the kernel's: a row loses
    // `broughtByKernel` only when the bot is out or another lead took it over.
    const wasBroughtByKernel =
      before !== undefined &&
      before.broughtByKernel &&
      (TEAM_INVITE_SETTLED.includes(before.status) || before.status === 'ended');
    // Held until the outcome is stored, so the member's own `bot_added`
    // always finds either the running call or its record.
    const flight = this.key(channelType, event.conversationId, member.id);
    this.inFlight.add(flight);
    try {
      const result = await this.inviteMember(event, lead, leadChannelKey, member, inviter);
      const record = await this.deps.store.recordInvite({
        channelType,
        conversationId: event.conversationId,
        scopeId: event.scopeId ?? null,
        leadAgentId: lead.id,
        memberAgentId: member.id,
        status: result.status,
        detail: result.detail,
        inviteUrl: result.inviteUrl,
        invitedBy: inviter.principal ?? null,
        // `invited` is the provider's answer to the kernel's own request;
        // a bot the kernel brought in earlier and that is still there stays its own.
        broughtByKernel: result.status === 'invited' || (result.status === 'already_present' && wasBroughtByKernel),
      });
      const changed = !before || before.status !== record.status || before.broughtByKernel !== record.broughtByKernel;
      return { outcome: { member, record }, changed };
    } finally {
      this.inFlight.delete(flight);
    }
  }

  /**
   * An agent was added to the team of a lead. It follows that lead into the
   * rooms the lead is coupled to: the rooms the lead's own bot was added to
   * (its co-invitation records), not rooms the lead merely came along into as
   * somebody's member. The inviting person is whoever added the lead to that
   * room, as recorded, and has to be allowed to use the lead still; the
   * operator who edited the team is not that person.
   */
  async memberJoinedTeam(leadAgentId: string, memberAgentId: string): Promise<readonly TeamCoInviteOutcome[]> {
    const lead = this.deps.agentById(leadAgentId);
    const member = this.deps.agentById(memberAgentId);
    if (!lead || !member) return [];
    /** A room the lead's own bot is in, and who added it there. */
    interface LeadRoom {
      readonly channelType: string;
      readonly conversationId: string;
      readonly scopeId: string | null;
      readonly addedBy: string | null;
      /** The pair's record in this room, if it had one. */
      readonly before: TeamInviteRecord | undefined;
    }
    const roomKey = (r: { channelType: string; scopeId: string | null; conversationId: string }): string =>
      `${r.channelType}\u0000${r.scopeId ?? r.conversationId}`;
    const byRoom = new Map<string, TeamInviteRecord[]>();
    // Newest first, so the first record of a room is its latest word.
    for (const record of await this.deps.store.invitesOfLead(lead.id)) {
      byRoom.set(roomKey(record), [...(byRoom.get(roomKey(record)) ?? []), record]);
    }
    const leadRooms = new Map<string, LeadRoom>();
    // The presence of the lead's bot is the record of the room (migration 0133)…
    for (const presence of await this.deps.store.presenceOf(lead.id)) {
      const records = byRoom.get(roomKey(presence)) ?? [];
      leadRooms.set(roomKey(presence), {
        ...presence,
        before: records.find((record) => record.memberAgentId === member.id),
      });
    }
    // …and for a room coupled before that table existed, the lead's
    // co-invitation records say it, unless they ended because the lead left.
    const leadGone = (record: TeamInviteRecord): boolean =>
      record.status === 'ended' && [LEAD_LEFT, LEAD_DELETED].some((why) => (record.detail ?? '').startsWith(why));
    for (const [key, records] of byRoom) {
      if (leadRooms.has(key)) continue;
      const anchor = records.find((record) => !leadGone(record));
      if (!anchor) continue;
      // Only a room in which a member was in fact brought along: a row that
      // merely failed (a person's own chat, before the kernel skipped those)
      // is no room, and nobody is brought into it now.
      if (!records.some((record) => COUPLED_ONCE.includes(record.status))) continue;
      leadRooms.set(key, {
        channelType: anchor.channelType,
        conversationId: anchor.conversationId,
        scopeId: anchor.scopeId,
        addedBy: records.find((record) => !leadGone(record) && record.invitedBy !== null)?.invitedBy ?? null,
        before: records.find((record) => record.memberAgentId === member.id),
      });
    }
    const all: TeamCoInviteOutcome[] = [];
    for (const room of leadRooms.values()) {
      const before = room.before;
      if (before && TEAM_INVITE_SETTLED.includes(before.status)) continue;
      const leadKey = this.deps.ownChannelKey(lead.slug, room.channelType);
      if (leadKey === undefined) continue;
      const inviter: Inviter =
        room.addedBy !== null
          ? { principal: room.addedBy, unidentified: null }
          : { unidentified: 'the record of this room does not say who added the lead' };
      const event: BotAddedEvent = {
        kind: 'bot_added',
        channelId: TEAM_INVITE_ACTOR,
        channelType: room.channelType,
        conversationId: (before ?? room).conversationId,
        ...(room.scopeId ? { scopeId: room.scopeId } : {}),
        members: [],
        occurredAt: new Date((this.deps.now ?? Date.now)()).toISOString(),
        botChannelKey: leadKey,
      };
      const brought = await this.bringIn(event, lead, normalizeAgentIdentityKey(leadKey), member, inviter, before);
      all.push(brought.outcome);
      await this.deps.onRoomsChanged?.();
      await this.auditOutcomes(event, lead, inviter.principal ?? null, [brought.outcome], JOINED_TEAM);
    }
    return all;
  }

  /**
   * Bots of the channel left a room. What an agent's presence carried there
   * ends: as a lead, the co-invitation of its members; as a member, its own.
   * When a lead left, the kernel takes out again the member bots its own
   * request brought in, where the channel can. A bot that was there before or
   * that a person added stays, addressed by its own availability from now on.
   * Returns the records that ended.
   */
  async onMembersRemoved(event: MembersRemovedEvent): Promise<readonly TeamInviteRecord[]> {
    const { channelType } = event;
    if (!channelType) return [];
    const rooms = [...new Set([event.scopeId, event.conversationId].filter((id): id is string => !!id))];
    const ended: TeamInviteRecord[] = [];
    for (const rawKey of event.removedBotChannelKeys ?? []) {
      const agentId = this.deps.identityOwnerFor(channelType, normalizeAgentIdentityKey(rawKey));
      if (agentId === undefined) continue;
      await this.deps.store.endPresence(agentId, { channelType, rooms });
      await this.roomAccessStep('a bot left', () => this.deps.roomAccess?.botLeft(channelType, agentId, rooms));
      ended.push(...(await this.deps.store.endInRoom(channelType, rooms, agentId, LEAD_LEFT, MEMBER_LEFT)));
    }
    // ADR-0389 item 8 — a person left: the access of whoever is no longer on a complete roster ends.
    if (this.namesAPerson(channelType, event.members)) {
      await this.roomAccessStep('a person left', () => this.deps.roomAccess?.onMembersRemoved(event));
    }
    return this.settleEnded(ended, (record) => record.detail === LEAD_LEFT, event.conversationType);
  }

  /**
   * ADR-0389 item 5 — people joined a room. They are covered only when the
   * person who added them may use the agent by its own availability; that
   * person is identified as an inviter is (no operator note: no kernel install).
   */
  async onMembersAdded(event: MembersAddedEvent): Promise<void> {
    const { channelType } = event;
    if (!channelType || !this.deps.roomAccess || !this.namesAPerson(channelType, event.members)) return;
    const adder = await this.inviterOf(channelType, event.addedBy);
    await this.roomAccessStep('people joined', () =>
      this.deps.roomAccess?.onMembersAdded(event, {
        ...(adder.principal !== undefined ? { principal: adder.principal } : {}),
        identified: adder.unidentified === null,
      }),
    );
  }

  /** Does an event name somebody who is not one of the kernel's bots? */
  private namesAPerson(channelType: string, members: MembersAddedEvent['members']): boolean {
    return members.some((ref) => this.deps.identityOwnerFor(channelType, normalizeAgentIdentityKey(ref.id)) === undefined);
  }

  /** ADR-0389 — the room access follows the invitation; its failure never stops the team's. */
  private async giveRoom(event: BotAddedEvent, agent: CoInviteAgent, inviter: Inviter): Promise<void> {
    const access = this.deps.roomAccess;
    if (!access || !event.channelType) return;
    const channelType = event.channelType;
    await this.roomAccessStep('an invitation', () =>
      access.onInvited(
        { channelType, conversationId: event.conversationId, scopeId: event.scopeId },
        agent,
        {
          ...(inviter.principal !== undefined ? { principal: inviter.principal } : {}),
          identified: inviter.unidentified === null,
        },
      ),
    );
  }

  private async roomAccessStep(what: string, step: () => Promise<unknown> | undefined): Promise<void> {
    try {
      await step();
    } catch (err) {
      this.deps.log?.(`[room-access] ${what} could not be handled: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * The kernel took an agent's bot out of a room itself (the operator's
   * uninstall). The platform reports no leave for that, so the route says it:
   * the same end as a reported leave. `rooms` are the ids the install named.
   */
  async agentLeftRoom(channelType: string, agentId: string, rooms: readonly string[]): Promise<readonly TeamInviteRecord[]> {
    await this.deps.store.endPresence(agentId, { channelType, rooms });
    await this.roomAccessStep('a bot the kernel removed', () => this.deps.roomAccess?.botLeft(channelType, agentId, rooms));
    const ended = await this.deps.store.endInRoom(channelType, rooms, agentId, LEAD_LEFT, MEMBER_LEFT);
    return this.settleEnded(ended, (record) => record.detail === LEAD_LEFT);
  }

  /**
   * A member was taken out of its lead's team: it is no longer there for that
   * lead in any room, and a bot the kernel brought in goes.
   */
  async memberLeftTeam(leadAgentId: string, memberAgentId: string): Promise<readonly TeamInviteRecord[]> {
    const ended = await this.deps.store.endOfPair(leadAgentId, memberAgentId, MEMBER_LEFT_TEAM);
    return this.settleEnded(ended, () => true);
  }

  /**
   * The agent is about to be deleted. Call BEFORE the delete: the bots are
   * still known then. Everything it led or came along in ends, and the bots
   * the kernel brought in for a team that no longer exists go.
   */
  async agentLeavesService(agentId: string): Promise<readonly TeamInviteRecord[]> {
    await this.deps.store.endPresence(agentId);
    await this.roomAccessStep('a deleted agent', () => this.deps.roomAccess?.agentLeavesService(agentId));
    const ended = await this.deps.store.endOfAgent(agentId, LEAD_DELETED, MEMBER_DELETED);
    return this.settleEnded(ended, () => true);
  }

  /**
   * What follows every end, however it came about: the room exception goes
   * at once, the bots the kernel brought in are taken out where `takeOutWhen`
   * says so, and each lead's audit says what ended where.
   */
  private async settleEnded(
    ended: readonly TeamInviteRecord[],
    takeOutWhen: (record: TeamInviteRecord) => boolean,
    conversationType?: MembersRemovedEvent['conversationType'],
  ): Promise<readonly TeamInviteRecord[]> {
    if (ended.length === 0) return [];
    await this.deps.onRoomsChanged?.();
    // The member's own bot left the room (a person removed it, or the
    // operator did): the kernel has no bot there any more. Whoever brings it
    // back later, it is theirs, and the kernel takes it out for nobody.
    for (const record of ended) {
      if (record.detail !== MEMBER_LEFT || !record.broughtByKernel) continue;
      await this.deps.store.recordInvite({ ...record, broughtByKernel: false });
    }
    // Resolved before anything else: after a delete the bots are unknown.
    const removals = ended
      .filter((record) => record.broughtByKernel && takeOutWhen(record))
      .map((record) => ({ record, request: this.removalRequest(record, conversationType) }));
    for (const { record, request } of removals) {
      // A member may have several leads (ADR-0384). Its bot stays for as long
      // as another lead holds it in this room; that coupling inherits the
      // duty to take it out when it ends in turn.
      const holder = await this.heldByAnotherLead(record);
      if (holder) {
        await this.deps.store.recordInvite({ ...holder, broughtByKernel: true });
        const by = this.deps.agentById(holder.leadAgentId)?.slug ?? 'another lead';
        await this.deps.store.recordInvite({
          ...record,
          detail: `${record.detail ?? LEAD_LEFT}; the member stays, ${by} still holds it in this room`,
          broughtByKernel: false,
        });
        continue;
      }
      await this.takeOut(record, request);
    }
    const groups = new Map<string, TeamInviteRecord[]>();
    for (const record of ended) {
      const key = `${record.leadAgentId}\u0000${record.channelType}\u0000${record.conversationId}`;
      groups.set(key, [...(groups.get(key) ?? []), record]);
    }
    for (const records of groups.values()) {
      const first = records[0];
      if (!first) continue;
      const lead = this.deps.agentById(first.leadAgentId);
      await this.audit({
        actor: systemAuditActor(TEAM_INVITE_ACTOR),
        action: 'agent.team_invite',
        target: `agent:${lead?.slug ?? first.leadAgentId}`,
        before: null,
        after: {
          channel_type: first.channelType,
          conversation_id: first.conversationId,
          scope_id: first.scopeId ?? null,
          reason: first.detail,
          members: records.map((record) => ({
            member: this.deps.agentById(record.memberAgentId)?.slug ?? record.memberAgentId,
            status: record.status,
          })),
        },
      });
    }
    return ended;
  }

  private async inviteMember(
    event: BotAddedEvent,
    lead: CoInviteAgent,
    leadChannelKey: string,
    member: CoInviteAgent,
    inviter: Inviter,
  ): Promise<{ status: TeamInviteStatus; detail: string | null; inviteUrl: string | null }> {
    const channelType = event.channelType ?? '';
    const none = { detail: null, inviteUrl: null };
    const principal = inviter.principal;
    // The team hangs on its lead: who may use the lead gets its team brought
    // along (ADR-0387). The member's own availability is not asked; a member
    // that is out of service does not come.
    if (!this.deps.isAvailableTo(lead.id, { channelType, ...(principal !== undefined ? { principal } : {}) })) {
      // The operator reads why: a person the kernel could not identify is
      // matched by nothing but "everyone".
      return {
        status: 'not_available',
        detail: inviter.unidentified ?? `the person who added ${lead.slug} may not use it, so its team does not come along`,
        inviteUrl: null,
      };
    }
    if (!this.deps.isInService(member.id)) {
      return { status: 'not_available', detail: 'the agent is disabled', inviteUrl: null };
    }
    const memberChannelKey = this.deps.ownChannelKey(member.slug, channelType);
    if (memberChannelKey === undefined) return { status: 'no_own_bot', ...none };
    const provider = this.deps.providerFor(channelType);
    if (!provider) return { status: 'unsupported', ...none };

    try {
      const outcome: CoInviteOutcome = await withTimeout(
        provider.invite({
          conversationId: event.conversationId,
          ...(event.conversationType ? { conversationType: event.conversationType } : {}),
          leadChannelKey,
          memberChannelKey: normalizeAgentIdentityKey(memberChannelKey),
          ...(event.scopeId ? { scopeId: event.scopeId } : {}),
          ...(event.addedBy ? { addedBy: event.addedBy } : {}),
        }),
        this.deps.inviteTimeoutMs ?? DEFAULT_INVITE_TIMEOUT_MS,
      );
      switch (outcome.status) {
        case 'invited':
        case 'already_present':
          return { status: outcome.status, ...none };
        case 'needs_human':
          return { status: 'needs_human', detail: clip(outcome.detail), inviteUrl: safeInviteUrl(outcome.inviteUrl) };
        case 'failed':
          return { status: 'failed', detail: clip(outcome.detail), inviteUrl: null };
        default:
          return { status: 'failed', detail: 'the channel answered with an unknown outcome', inviteUrl: null };
      }
    } catch (err) {
      this.deps.log?.(
        `[team-invite] ${channelType} could not bring ${member.slug} into a conversation of ${lead.slug}: ${err instanceof Error ? err.message : String(err)}`,
      );
      return { status: 'failed', detail: clip(err instanceof Error ? err.message : String(err)), inviteUrl: null };
    }
  }

  /** Another lead's settled co-invitation of the same member in the same room, if there is one. */
  private async heldByAnotherLead(record: TeamInviteRecord): Promise<TeamInviteRecord | undefined> {
    const rooms = new Set([record.scopeId, record.conversationId].filter((id): id is string => !!id));
    const settled = await this.deps.store.settledOfMember(record.channelType, record.memberAgentId);
    return settled.find(
      (other) =>
        other.leadAgentId !== record.leadAgentId &&
        ((other.scopeId !== null && rooms.has(other.scopeId)) || rooms.has(other.conversationId)),
    );
  }

  /**
   * What the channel is asked to take out: the member's bot and the room.
   * The lead's bot is named when it is still known; a lead deleted since has
   * none, and the removal does not depend on it. `undefined` only when the
   * member's own bot is no longer known.
   */
  private removalRequest(
    record: TeamInviteRecord,
    conversationType?: MembersRemovedEvent['conversationType'],
  ): CoInviteRemovalRequest | undefined {
    const lead = this.deps.agentById(record.leadAgentId);
    const member = this.deps.agentById(record.memberAgentId);
    const leadKey = lead && this.deps.ownChannelKey(lead.slug, record.channelType);
    const memberKey = member && this.deps.ownChannelKey(member.slug, record.channelType);
    if (!memberKey) return undefined;
    return {
      conversationId: record.conversationId,
      ...(conversationType ? { conversationType } : {}),
      ...(record.scopeId ? { scopeId: record.scopeId } : {}),
      ...(leadKey ? { leadChannelKey: normalizeAgentIdentityKey(leadKey) } : {}),
      memberChannelKey: normalizeAgentIdentityKey(memberKey),
    };
  }

  /**
   * Take a member bot the kernel brought in out of the room again. A removal
   * the channel could not confirm (Teams answers "not there" while the team's
   * membership is changing) is asked again later; the record says what became
   * of the member after each attempt. `record.detail` is why the end came.
   */
  private async takeOut(record: TeamInviteRecord, request: CoInviteRemovalRequest | undefined, attempt = 0): Promise<void> {
    const flight = `${this.key(record.channelType, record.conversationId, record.memberAgentId)}::${record.leadAgentId}`;
    if (this.removing.has(flight)) return;
    this.removing.add(flight);
    let retry = false;
    try {
      // The first clause of the detail is why the end came; what follows is
      // what an earlier attempt said.
      const why = (record.detail ?? LEAD_LEFT).split(';')[0] ?? LEAD_LEFT;
      const provider = this.deps.providerFor(record.channelType);
      let detail: string;
      let out = false;
      if (!request && record.removalPending === true) {
        // The member's bot is not known right now (its agent is being
        // replaced or its identity reloaded). The mark stays: asked again.
        return;
      }
      if (!provider?.remove || !request) {
        detail = `${why}; this channel cannot take the member out, it stays until a person removes it`;
      } else {
        try {
          const outcome = await withTimeout(provider.remove(request), this.deps.inviteTimeoutMs ?? DEFAULT_INVITE_TIMEOUT_MS);
          if (outcome.status === 'failed') {
            retry = outcome.retryable === true;
            detail = `${why}; the member could not be taken out: ${clip(outcome.detail) ?? 'no reason given'}`;
          } else {
            detail = `${why}; the member was taken out with it`;
            out = true;
          }
        } catch (err) {
          detail = `${why}; the member could not be taken out: ${clip(err instanceof Error ? err.message : String(err)) ?? 'error'}`;
        }
      }
      // A retryable failure stays marked: the timers below ask again soon,
      // the sweep later and after a restart.
      // Out of the room: the row no longer says the kernel has a bot there.
      if (out) await this.deps.store.recordInvite({ ...record, detail, broughtByKernel: false });
      else await this.deps.store.noteOnInvite(record, detail, retry);
    } finally {
      this.removing.delete(flight);
    }
    const delays = this.deps.removeRetryDelaysMs ?? DEFAULT_REMOVE_RETRY_DELAYS_MS;
    const delay = delays[attempt];
    if (!retry || delay === undefined) return;
    const timer = setTimeout(() => {
      void this.retryTakeOut(record, request, attempt + 1);
    }, delay);
    timer.unref?.();
  }

  /**
   * Ask again for every removal the channel has not confirmed: what the
   * timers gave up on, and what a restart forgot. A row is asked for up to a
   * day after its first attempt; after that it keeps its note and a person
   * removes the bot.
   */
  async retryPendingRemovals(): Promise<number> {
    const pending = await this.deps.store.pendingRemovals(REMOVAL_PENDING_MAX_AGE_MS);
    const noTimers = (this.deps.removeRetryDelaysMs ?? DEFAULT_REMOVE_RETRY_DELAYS_MS).length;
    for (const record of pending) {
      const holder = await this.heldByAnotherLead(record);
      if (holder) {
        // Another lead brought the member into this room in the meantime.
        const by = this.deps.agentById(holder.leadAgentId)?.slug ?? 'another lead';
        const why = (record.detail ?? LEAD_LEFT).split(';')[0] ?? LEAD_LEFT;
        await this.deps.store.recordInvite({ ...holder, broughtByKernel: true });
        await this.deps.store.recordInvite({
          ...record,
          detail: `${why}; the member stays, ${by} still holds it in this room`,
          broughtByKernel: false,
        });
        continue;
      }
      await this.takeOut(record, this.removalRequest(record), noTimers);
    }
    return pending.length;
  }

  /** Run {@link retryPendingRemovals} on a timer. Returns the stop function. */
  startRemovalSweep(intervalMs: number = REMOVAL_SWEEP_MS): () => void {
    const timer = setInterval(() => {
      void this.retryPendingRemovals().catch((err: unknown) => {
        this.deps.log?.(`[team-invite] sweep of pending removals failed: ${err instanceof Error ? err.message : String(err)}`);
      });
    }, intervalMs);
    timer.unref?.();
    return () => clearInterval(timer);
  }

  /** A later attempt, unless the member is there for its lead again in the meantime. */
  private async retryTakeOut(record: TeamInviteRecord, request: CoInviteRemovalRequest | undefined, attempt: number): Promise<void> {
    try {
      const now = (await this.deps.store.invitesIn(record.channelType, record.conversationId)).find(
        (row) => row.leadAgentId === record.leadAgentId && row.memberAgentId === record.memberAgentId,
      );
      if (!now || now.status !== 'ended') return;
      // Another lead brought the member into this room in the meantime.
      if (await this.heldByAnotherLead(record)) return;
      await this.takeOut(record, request, attempt);
    } catch (err) {
      this.deps.log?.(`[team-invite] retry of a removal failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * The routing principal of the person who added the lead. A channel that
   * verified an e-mail states it; otherwise the kernel's own knowledge of
   * people is asked. Fails closed: an unknown person keeps the channel's id.
   */
  private async inviterOf(channelType: string, addedBy: ChannelUserRef | undefined): Promise<Inviter> {
    if (!addedBy) return { unidentified: 'the channel did not say who added the agent' };
    if (addedBy.email?.includes('@')) return { principal: channelUserPrincipal(addedBy), unidentified: null };
    let email: string | undefined;
    try {
      email = await this.deps.emailOfChannelUser?.(channelType, addedBy);
    } catch (err) {
      this.deps.log?.(
        `[team-invite] could not look up who added an agent on ${channelType}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (email?.includes('@')) return { principal: channelUserPrincipal({ ...addedBy, email }), unidentified: null };
    return {
      principal: channelUserPrincipal(addedBy),
      unidentified: 'the person who added the agent is not known to this instance by e-mail; only agents available to everyone come along',
    };
  }

  /**
   * An install the kernel did for an operator has that operator as its
   * inviter, whatever person the channel names (ADR-0389 item 2): Teams may
   * name somebody for an app-only install through Graph. Without such an
   * install the person the channel named stays the inviter.
   */
  private async operatorBehind(leadId: string, event: BotAddedEvent, named: Inviter): Promise<Inviter> {
    const rooms = [event.scopeId, event.conversationId].filter((room): room is string => Boolean(room));
    const operator = await this.deps.operatorWhoInstalled?.(leadId, event.channelType ?? '', rooms);
    return operator === undefined ? named : { principal: operator, unidentified: null };
  }

  private async auditOutcomes(
    event: BotAddedEvent,
    lead: CoInviteAgent,
    invitedBy: string | null,
    outcomes: readonly TeamCoInviteOutcome[],
    reason?: string,
  ): Promise<void> {
    const entry: AuditEntryInput = {
      actor: systemAuditActor(TEAM_INVITE_ACTOR),
      action: 'agent.team_invite',
      target: `agent:${lead.slug}`,
      before: null,
      after: {
        channel_type: event.channelType ?? null,
        conversation_id: event.conversationId,
        invited_by: invitedBy,
        ...(reason !== undefined ? { reason } : {}),
        members: outcomes.map((outcome) => ({ member: outcome.member.slug, status: outcome.record.status })),
      },
    };
    await this.audit(entry);
  }

  private async audit(entry: AuditEntryInput): Promise<void> {
    try {
      if (this.deps.audit) await this.deps.audit(entry);
      else this.deps.log?.(`[security-audit] ${entry.action} ${entry.target}`);
    } catch (err) {
      this.deps.log?.(
        `[security-audit] ${entry.action} ${entry.target} could not be recorded: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}
