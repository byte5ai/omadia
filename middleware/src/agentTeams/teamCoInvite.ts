/**
 * ADR-0386 — co-invitation: when a person adds a lead's own bot to a
 * conversation, the lead's team members come along where the platform allows
 * it, and the operator sees what happened to each of them.
 *
 * The kernel decides who is asked for (direct members of the team, available
 * to the person who invited, with a bot of their own on that channel). The
 * channel plugin's {@link ConversationCoInviteProvider} says what the platform
 * did. Nothing here lets a member speak through another bot, and nothing here
 * is read when a turn is routed: a member that came along is addressed, and
 * checked for availability, like any other agent.
 */

import {
  channelUserPrincipal,
  normalizeAgentIdentityKey,
  type BotAddedEvent,
  type ChannelUserRef,
  type CoInviteOutcome,
  type ConversationCoInviteProvider,
  type ConversationMembershipEvent,
} from '@idaria/channel-sdk';

import type { AuditEntryInput } from '../auth/adminAuditLog.js';
import {
  TEAM_INVITE_SETTLED,
  type AgentTeamStore,
  type TeamInviteRecord,
  type TeamInviteStatus,
} from './agentTeamStore.js';

/** The system actor of every co-invitation audit entry. */
export const TEAM_INVITE_ACTOR = 'system:team-invite';
const DEFAULT_INVITE_TIMEOUT_MS = 30_000;
const MAX_DETAIL_LENGTH = 500;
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
  readonly store: Pick<AgentTeamStore, 'membersOf' | 'invitesIn' | 'recordInvite'>;
  /** The agent that owns a bot key, whatever its state; undefined = nobody's bot. */
  readonly identityOwnerFor: (channelType: string, channelKey: string) => string | undefined;
  /** A live agent by id; undefined for a deleted or unknown one. */
  readonly agentById: (agentId: string) => CoInviteAgent | undefined;
  /** The agent's own bot on the channel type, if it has one that is served. */
  readonly ownChannelKey: (agentSlug: string, channelType: string) => string | undefined;
  /** Availability routing (ADR-0012 item 4): enabled, the channel, then the person. */
  readonly isAvailableTo: (agentId: string, sender: { channelType: string; principal?: string }) => boolean;
  readonly providerFor: (channelType: string) => ConversationCoInviteProvider | undefined;
  /**
   * The verified e-mail of a person the channel named without one, from what
   * the kernel already knows about people (the Entra directory, ADR-0300).
   * `undefined` = not known; the person is then matched by the channel's own
   * id only, which a named availability rarely holds. Never a guess.
   */
  readonly emailOfChannelUser?: (channelType: string, user: ChannelUserRef) => Promise<string | undefined>;
  readonly audit?: (entry: AuditEntryInput) => Promise<void>;
  readonly log?: (message: string) => void;
  readonly inviteTimeoutMs?: number;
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
      if (event.kind !== 'bot_added') return;
      void this.onBotAdded(event).catch((err: unknown) => {
        this.deps.log?.(`[team-invite] failed: ${err instanceof Error ? err.message : String(err)}`);
      });
    });
  }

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
    const leadChannelKey = normalizeAgentIdentityKey(event.botChannelKey);
    const leadId = this.deps.identityOwnerFor(channelType, leadChannelKey);
    if (leadId === undefined) return [];
    const lead = this.deps.agentById(leadId);
    if (!lead) return [];

    const existing = await this.deps.store.invitesIn(channelType, conversationId);
    const inviter = await this.inviterOf(channelType, event.addedBy);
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
      await this.deps.store.recordInvite({ ...record, status: 'invited', detail: null, inviteUrl: null });
    }
    // One level only: a member that came with its lead does not bring a team
    // of its own. A person who adds that member themselves does, also later
    // in a conversation it once came along into.
    if (cameWithItsLead) return [];

    const members = await this.deps.store.membersOf(lead.id);
    if (members.length === 0) return [];

    const outcomes: TeamCoInviteOutcome[] = [];
    for (const edge of members) {
      const member = this.deps.agentById(edge.memberAgentId);
      if (!member) continue;
      const before = existing.find(
        (record) => record.leadAgentId === lead.id && record.memberAgentId === member.id,
      );
      if (before && TEAM_INVITE_SETTLED.includes(before.status)) continue;
      // Held until the outcome is stored, so the member's own `bot_added`
      // always finds either the running call or its record.
      const flight = this.key(channelType, conversationId, member.id);
      this.inFlight.add(flight);
      try {
        const result = await this.inviteMember(event, lead, leadChannelKey, member, inviter);
        const record = await this.deps.store.recordInvite({
          channelType,
          conversationId,
          leadAgentId: lead.id,
          memberAgentId: member.id,
          status: result.status,
          detail: result.detail,
          inviteUrl: result.inviteUrl,
          invitedBy,
        });
        outcomes.push({ member, record });
      } finally {
        this.inFlight.delete(flight);
      }
    }
    if (outcomes.length > 0) await this.auditOutcomes(event, lead, invitedBy, outcomes);
    return outcomes;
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
    // Availability decides first: who may not address the member does not get
    // it brought into their conversation (ADR-0012 item 4, ADR-0382).
    if (!this.deps.isAvailableTo(member.id, { channelType, ...(principal !== undefined ? { principal } : {}) })) {
      // The operator reads why: a person the kernel could not identify is
      // matched by nothing but "everyone".
      return { status: 'not_available', detail: inviter.unidentified, inviteUrl: null };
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

  private async auditOutcomes(
    event: BotAddedEvent,
    lead: CoInviteAgent,
    invitedBy: string | null,
    outcomes: readonly TeamCoInviteOutcome[],
  ): Promise<void> {
    const entry: AuditEntryInput = {
      actor: { id: TEAM_INVITE_ACTOR },
      action: 'agent.team_invite',
      target: `agent:${lead.slug}`,
      before: null,
      after: {
        channel_type: event.channelType ?? null,
        conversation_id: event.conversationId,
        invited_by: invitedBy,
        members: outcomes.map((outcome) => ({ member: outcome.member.slug, status: outcome.record.status })),
      },
    };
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
