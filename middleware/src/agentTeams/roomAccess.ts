/**
 * ADR-0389 — inviting an agent into a room lets the people in that room use
 * it there.
 *
 * A person who may use an agent by its OWN availability adds the agent's own
 * bot to a room: the people on the room's complete roster at that moment may
 * use the agent in that room (item 1–3). People who join later are covered
 * only when a person entitled to it added them (item 5). The access ends for
 * a person who leaves, for everyone when the bot leaves or the agent is
 * deleted, and when the operator takes it back (item 8, 10).
 *
 * Who gave it is part of every row: routing counts a row only while its giver
 * may still use the agent by its own availability (item 7, checked by the
 * router on every turn). Room access is never read to decide who may GIVE an
 * agent: `mayGive` is the agent's own availability, nothing else.
 *
 * An operator who binds a conversation to an agent gives its people the
 * agent the same way (item 12, `onBound`): given by the operator, `bound`,
 * ended when the binding goes (`onUnbound`; the router also checks on every
 * turn that the binding still names the agent).
 *
 * Fail closed throughout: an unknown inviter, a roster that is not complete,
 * no provider, a throw or no answer within the bound: nobody is covered, and
 * the presence row says why.
 */

import {
  rosterStatusOf,
  type ChannelUserRef,
  type ConversationParticipant,
  type ConversationRoster,
  type ConversationRosterRequest,
  type MembersAddedEvent,
  type MembersRemovedEvent,
} from '@idaria/channel-sdk';

import { systemAuditActor, type AuditActor, type AuditEntryInput } from '../auth/adminAuditLog.js';
import { normalizeRoomPrincipal } from './roomAccessIndex.js';
import {
  sourceOf,
  type RoomAccessHow,
  type RoomAccessInput,
  type RoomAccessOutcome,
  type RoomAccessResult,
  type RoomAccessRow,
  type RoomAccessStore,
  type RoomAccessUncovered,
} from './roomAccessStore.js';

/** The system actor of every room access audit entry the kernel writes on its own. */
export const ROOM_ACCESS_ACTOR = 'system:room-access' as const;
/** The kernel's bound on one roster read (item 3: no answer within it = no roster). */
export const ROOM_ACCESS_ROSTER_TIMEOUT_MS = 15_000;
/** Bound of the principals named in one audit entry; the counts are always complete. */
const MAX_AUDITED_PRINCIPALS = 1000;

const PERSON_LEFT = 'the person left the room';
const BOT_LEFT = 'the bot left the room';
const AGENT_DELETED = 'the agent was deleted';
const TAKEN_BACK = 'taken back by the operator';
const NOT_ON_NEW_ROSTER = 'not on the roster of a new invitation';
const UNBOUND = 'the binding was removed or names another agent';

/** What a binding came to (ADR-0389 item 12), for the route's answer. */
export interface RoomAccessBindResult {
  readonly status: RoomAccessOutcome;
  readonly covered: number;
  readonly notCovered: number;
  readonly detail?: string;
}

/** What a route that writes a binding tells the room access (ADR-0389 item 12). */
export type RoomBindingAccess = Pick<RoomAccess, 'onBound' | 'onUnbound'>;

export interface RoomAccessAgent {
  readonly id: string;
  readonly slug: string;
}

/** A room as an event names it. */
export interface RoomAccessPlaceRef {
  readonly channelType: string;
  readonly conversationId: string;
  readonly scopeId?: string | undefined;
}

/** Who did something, as far as the kernel could tell (ADR-0386 item 2). */
export interface RoomAccessActor {
  /** The routing principal; absent = the channel named nobody. */
  readonly principal?: string;
  /** `false` when the person is not known by e-mail: treated as unknown. */
  readonly identified: boolean;
}

export interface RoomAccessDeps {
  readonly store: Pick<RoomAccessStore, 'openIn' | 'cover' | 'endIn' | 'endOfAgent'>;
  /** The agent's presence row: what an invitation came to (it gives nobody anything). */
  readonly presence: {
    readonly note: (channelType: string, conversationId: string, agentId: string, result: RoomAccessResult) => Promise<void>;
    readonly noteUncovered: (
      channelType: string,
      rooms: readonly string[],
      agentId: string,
      people: readonly RoomAccessUncovered[],
    ) => Promise<void>;
    readonly presentIn: (
      channelType: string,
      rooms: readonly string[],
    ) => Promise<readonly { readonly agentId: string; readonly conversationId: string; readonly outcome: RoomAccessOutcome | null }[]>;
  };
  readonly getRoster: (
    channelType: string,
    conversationId: string,
    opts: ConversationRosterRequest,
  ) => Promise<ConversationRoster | undefined>;
  /** A live agent by id; undefined for a deleted or unknown one. */
  readonly agentById: (agentId: string) => RoomAccessAgent | undefined;
  /** The agent's own bot on the channel type, if it has one that is served. */
  readonly ownChannelKey: (agentSlug: string, channelType: string) => string | undefined;
  /** The agent that owns a bot key; a roster member with one is a bot, not a person. */
  readonly identityOwnerFor: (channelType: string, channelKey: string) => string | undefined;
  /** May this person use the agent by its OWN availability (never by room access)? */
  readonly mayGive: (agentId: string, sender: { channelType: string; principal: string }) => boolean;
  /** The index routing reads changed; reload it. */
  readonly onChanged?: () => Promise<void>;
  readonly audit?: (entry: AuditEntryInput) => Promise<void>;
  readonly log?: (message: string) => void;
  readonly rosterTimeoutMs?: number;
}

/** A roster read: the people on it, or why there is none. */
type RosterRead =
  | { readonly ok: true; readonly people: readonly RosterPerson[] }
  | { readonly ok: false; readonly detail: string };

interface RosterPerson {
  readonly participant: ConversationParticipant;
  /** `user:<e-mail>`; `null` = the roster named no e-mail. */
  readonly principal: string | null;
}

function principalOfAddress(address: string | null | undefined): string | null {
  const trimmed = address?.trim();
  return trimmed?.includes('@') ? normalizeRoomPrincipal(`user:${trimmed}`) : null;
}

function nameOf(ref: ChannelUserRef): string | null {
  return ref.displayName?.trim() || null;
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

const roomsOf = (place: RoomAccessPlaceRef): string[] =>
  [...new Set([place.scopeId, place.conversationId].filter((id): id is string => !!id))];

export class RoomAccess {
  constructor(private readonly deps: RoomAccessDeps) {}

  /**
   * Items 1–4: the agent's own bot was added to a room by `inviter` (the
   * person of ADR-0386 item 2, the operator for an install the kernel did).
   * The caller has ruled out a person's own chat, `bot_present`, the default
   * bot and a member bot the kernel brought in.
   */
  async onInvited(place: RoomAccessPlaceRef, agent: RoomAccessAgent, inviter: RoomAccessActor): Promise<RoomAccessResult> {
    const refuse = async (outcome: RoomAccessOutcome, detail: string): Promise<RoomAccessResult> => {
      const result: RoomAccessResult = { outcome, detail, covered: 0, notCovered: 0, uncovered: [] };
      await this.deps.presence.note(place.channelType, place.conversationId, agent.id, result);
      await this.audit(agent, place, systemAuditActor(ROOM_ACCESS_ACTOR), {
        event: 'refused',
        given_by: inviter.principal ?? null,
        outcome,
        reason: detail,
      });
      return result;
    };
    const giver = inviter.principal;
    if (giver === undefined || !inviter.identified) {
      return refuse('inviter_unknown', 'the kernel could not tell who added the agent by e-mail');
    }
    if (!this.deps.mayGive(agent.id, { channelType: place.channelType, principal: giver })) {
      return refuse('inviter_not_available', 'the person who added the agent may not use it by its own availability');
    }
    const roster = await this.readRoster(place, agent);
    if (!roster.ok) return refuse('roster_unavailable', roster.detail);
    return this.coverRoster(place, agent, roster.people, giver, 'invited', systemAuditActor(ROOM_ACCESS_ACTOR));
  }

  /**
   * Item 10: the operator reads the roster now and covers the people on it,
   * as the giver (`operator`: it rests on nobody). Fails like an invitation
   * when the roster is not complete.
   */
  async refreshByOperator(
    place: RoomAccessPlaceRef,
    agent: RoomAccessAgent,
    operator: string,
    actor: AuditActor,
  ): Promise<RoomAccessResult> {
    const roster = await this.readRoster(place, agent);
    if (!roster.ok) {
      const result: RoomAccessResult = { outcome: 'roster_unavailable', detail: roster.detail, covered: 0, notCovered: 0, uncovered: [] };
      await this.deps.presence.note(place.channelType, place.conversationId, agent.id, result);
      await this.audit(agent, place, actor, { event: 'refused', given_by: operator, outcome: result.outcome, reason: roster.detail });
      return result;
    }
    return this.coverRoster(place, agent, roster.people, operator, 'operator', actor);
  }

  /** Item 10: the operator takes the access back for everyone in the room. */
  async revoke(place: RoomAccessPlaceRef, agent: RoomAccessAgent, actor: AuditActor): Promise<readonly RoomAccessRow[]> {
    const ended = await this.deps.store.endIn(
      { channelType: place.channelType, rooms: [place.conversationId] },
      agent.id,
      TAKEN_BACK,
    );
    await this.changed();
    await this.audit(agent, place, actor, { event: 'taken_back', ...this.principals(ended.map((row) => row.principal)) });
    return ended;
  }

  /**
   * Item 12: an operator bound this conversation to the agent. The people on
   * its complete roster get the agent there, given by the operator, only
   * when the operator may use the agent by its own availability. The binding
   * itself is the caller's; it stands whatever this answers.
   */
  async onBound(
    place: RoomAccessPlaceRef,
    agent: RoomAccessAgent,
    operator: string | undefined,
    actor: AuditActor,
  ): Promise<RoomAccessBindResult> {
    const refuse = async (status: RoomAccessOutcome, detail: string): Promise<RoomAccessBindResult> => {
      await this.audit(agent, place, actor, { event: 'refused', how: 'bound', given_by: operator ?? null, outcome: status, reason: detail });
      return { status, covered: 0, notCovered: 0, detail };
    };
    if (operator === undefined) return refuse('inviter_unknown', 'the signed-in operator has no principal');
    if (!this.deps.mayGive(agent.id, { channelType: place.channelType, principal: operator })) {
      return refuse('inviter_not_available', 'the operator may not use the agent by its own availability, so the binding gives nobody the agent');
    }
    const roster = await this.readRoster(place, agent, { orDefaultIdentity: true });
    if (!roster.ok) return refuse('roster_unavailable', roster.detail);
    const result = await this.coverRoster(place, agent, roster.people, operator, 'bound', actor);
    return { status: result.outcome, covered: result.covered, notCovered: result.notCovered };
  }

  /** Item 12: the binding of this conversation was removed or names another agent now. */
  async onUnbound(channelType: string, conversationId: string, agentId: string, actor: AuditActor): Promise<void> {
    const ended = await this.deps.store.endIn({ channelType, rooms: [conversationId] }, agentId, UNBOUND, undefined, 'binding');
    if (ended.length === 0) return;
    await this.changed();
    const agent = this.deps.agentById(agentId) ?? { id: agentId, slug: agentId };
    await this.audit(agent, { channelType, conversationId }, actor, {
      event: 'ended',
      reason: UNBOUND,
      ...this.principals(ended.map((row) => row.principal)),
    });
  }

  /** Item 8: the agent's bot left these rooms (reported, or removed by the kernel). */
  async botLeft(channelType: string, agentId: string, rooms: readonly string[]): Promise<void> {
    // A binding's access does not hang on the bot (item 12).
    const ended = await this.deps.store.endIn({ channelType, rooms }, agentId, BOT_LEFT, undefined, 'invitation');
    if (ended.length === 0) return;
    await this.changed();
    await this.auditEnded(agentId, ended, BOT_LEFT);
  }

  /** Item 8: the agent is deleted; call before the delete. */
  async agentLeavesService(agentId: string): Promise<void> {
    const ended = await this.deps.store.endOfAgent(agentId, AGENT_DELETED);
    if (ended.length === 0) return;
    await this.changed();
    await this.auditEnded(agentId, ended, AGENT_DELETED);
  }

  /**
   * Items 5 and 8: people joined. The roster is read again for every agent
   * with access in the room: whoever is no longer on it loses the access;
   * the new people are covered only when `adder` may use the agent by its
   * own availability. Without a complete roster nothing changes.
   */
  async onMembersAdded(event: MembersAddedEvent, adder: RoomAccessActor): Promise<void> {
    await this.reconcile(event, adder);
  }

  /** Item 8: people left. Their access ends, read against a complete roster. */
  async onMembersRemoved(event: MembersRemovedEvent): Promise<void> {
    await this.reconcile(event, undefined);
  }

  private async reconcile(event: MembersAddedEvent | MembersRemovedEvent, adder: RoomAccessActor | undefined): Promise<void> {
    const { channelType } = event;
    if (!channelType) return;
    const place: RoomAccessPlaceRef = { channelType, conversationId: event.conversationId, scopeId: event.scopeId };
    const rooms = roomsOf(place);
    const open = await this.deps.store.openIn({ channelType, rooms });
    const present = await this.deps.presence.presentIn(channelType, rooms);
    // "Such a room": the agent has access rows there, or its last invitation was granted.
    const agents = new Map<string, string>();
    for (const row of open) agents.set(row.agentId, row.conversationId);
    for (const row of present) if (row.outcome === 'granted' && !agents.has(row.agentId)) agents.set(row.agentId, row.conversationId);
    for (const [agentId, conversationId] of agents) {
      const agent = this.deps.agentById(agentId);
      if (!agent) continue;
      const here: RoomAccessPlaceRef = { channelType, conversationId, scopeId: event.scopeId };
      try {
        await this.reconcileAgent(here, rooms, agent, open.filter((row) => row.agentId === agentId), event, adder);
      } catch (err) {
        this.deps.log?.(`[room-access] could not reconcile ${agent.slug}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  private async reconcileAgent(
    place: RoomAccessPlaceRef,
    rooms: readonly string[],
    agent: RoomAccessAgent,
    open: readonly RoomAccessRow[],
    event: MembersAddedEvent | MembersRemovedEvent,
    adder: RoomAccessActor | undefined,
  ): Promise<void> {
    const roster = await this.readRoster(place, agent, { orDefaultIdentity: open.some((row) => row.how === 'bound') });
    if (!roster.ok) {
      this.deps.log?.(`[room-access] ${agent.slug}: membership changed, roster not complete (${roster.detail}); nothing changes`);
      return;
    }
    const onRoster = new Set(roster.people.map((person) => person.principal).filter((p): p is string => p !== null));
    const gone = [...new Set(open.map((row) => row.principal).filter((principal) => !onRoster.has(principal)))];
    let changed = false;
    if (gone.length > 0) {
      const ended = await this.deps.store.endIn({ channelType: place.channelType, rooms }, agent.id, PERSON_LEFT, gone);
      if (ended.length > 0) {
        changed = true;
        await this.audit(agent, place, systemAuditActor(ROOM_ACCESS_ACTOR), {
          event: 'person_left',
          ...this.principals(ended.map((row) => row.principal)),
        });
      }
    }
    if (event.kind === 'members_added') {
      changed = (await this.coverNewcomers(place, rooms, agent, roster.people, event, adder, open)) || changed;
    }
    if (changed) await this.changed();
  }

  /** Item 5: the people an event added. Returns whether rows were written. */
  private async coverNewcomers(
    place: RoomAccessPlaceRef,
    rooms: readonly string[],
    agent: RoomAccessAgent,
    people: readonly RosterPerson[],
    event: MembersAddedEvent,
    adder: RoomAccessActor | undefined,
    open: readonly RoomAccessRow[],
  ): Promise<boolean> {
    const alreadyCovered = new Set(open.map((row) => row.principal));
    const newcomers: { principal: string | null; name: string | null }[] = [];
    for (const ref of event.members) {
      if (this.deps.identityOwnerFor(place.channelType, ref.id) !== undefined) continue;
      const match = people.find(
        (person) =>
          (person.participant.userRef.kind === ref.kind && person.participant.userRef.id === ref.id) ||
          (person.participant.externalId !== undefined && person.participant.externalId === ref.id),
      );
      // A member the complete roster does not list is a bot or not in the room.
      if (!match) continue;
      const principal = principalOfAddress(ref.email) ?? match.principal;
      if (principal !== null && alreadyCovered.has(principal)) continue;
      newcomers.push({ principal, name: nameOf(ref) ?? nameOf(match.participant.userRef) });
    }
    if (newcomers.length === 0) return false;
    const entitled =
      adder?.principal !== undefined &&
      adder.identified &&
      this.deps.mayGive(agent.id, { channelType: place.channelType, principal: adder.principal });
    const coverable = entitled ? newcomers.filter((p): p is { principal: string; name: string | null } => p.principal !== null) : [];
    const uncovered: RoomAccessUncovered[] = newcomers
      .filter((p) => !coverable.includes(p as { principal: string; name: string | null }))
      .map((p) => ({ principal: p.principal, name: p.name, reason: entitled ? 'no_email' : 'joined_later' }));
    if (uncovered.length > 0) {
      await this.deps.presence.noteUncovered(place.channelType, rooms, agent.id, uncovered);
      await this.audit(agent, place, systemAuditActor(ROOM_ACCESS_ACTOR), {
        event: 'not_covered',
        added_by: adder?.principal ?? null,
        reason: entitled ? 'no e-mail on the roster' : 'added by somebody who may not give the agent, or by nobody the channel named',
        not_covered_count: uncovered.length,
        ...this.principals(uncovered.map((p) => p.principal).filter((p): p is string => p !== null)),
      });
    }
    if (coverable.length === 0 || adder?.principal === undefined) return false;
    await this.deps.store.cover(
      coverable.map((person) => this.input(place, agent, person.principal, adder.principal as string, 'joined')),
    );
    await this.audit(agent, place, systemAuditActor(ROOM_ACCESS_ACTOR), {
      event: 'extended',
      given_by: adder.principal,
      covered_count: coverable.length,
      ...this.principals(coverable.map((p) => p.principal)),
    });
    return true;
  }

  /** Cover the people of a complete roster; people not on it lose an earlier access in this conversation. */
  private async coverRoster(
    place: RoomAccessPlaceRef,
    agent: RoomAccessAgent,
    people: readonly RosterPerson[],
    giver: string,
    how: RoomAccessHow,
    actor: AuditActor,
  ): Promise<RoomAccessResult> {
    const principals = [...new Set(people.map((person) => person.principal).filter((p): p is string => p !== null))];
    const uncovered: RoomAccessUncovered[] = people
      .filter((person) => person.principal === null)
      .map((person) => ({ principal: null, name: nameOf(person.participant.userRef), reason: 'no_email' }));
    await this.deps.store.cover(principals.map((principal) => this.input(place, agent, principal, giver, how)));
    const coveredNow = new Set(principals);
    const source = sourceOf(how);
    const open = await this.deps.store.openIn({ channelType: place.channelType, rooms: [place.conversationId] }, agent.id);
    const stale = [
      ...new Set(
        open
          .filter((row) => sourceOf(row.how) === source)
          .map((row) => row.principal)
          .filter((principal) => !coveredNow.has(principal)),
      ),
    ];
    if (stale.length > 0) {
      await this.deps.store.endIn(
        { channelType: place.channelType, rooms: [place.conversationId] },
        agent.id,
        NOT_ON_NEW_ROSTER,
        stale,
        source,
      );
    }
    const result: RoomAccessResult = {
      outcome: 'granted',
      detail: null,
      covered: principals.length,
      notCovered: uncovered.length,
      uncovered,
    };
    // The presence row records invitations of the bot; a binding answers its route.
    if (source === 'invitation') await this.deps.presence.note(place.channelType, place.conversationId, agent.id, result);
    await this.changed();
    await this.audit(agent, place, actor, {
      event: 'given',
      how,
      given_by: giver,
      covered_count: principals.length,
      not_covered_count: uncovered.length,
      ...(stale.length > 0 ? { ended_count: stale.length } : {}),
      ...this.principals(principals),
    });
    return result;
  }

  /**
   * Item 3: the roster through the agent's own bot, without the cache, within
   * the kernel's bound. Only a complete roster counts. Bots are not people.
   */
  private async readRoster(
    place: RoomAccessPlaceRef,
    agent: RoomAccessAgent,
    options: { readonly orDefaultIdentity?: boolean } = {},
  ): Promise<RosterRead> {
    const asChannelKey = this.deps.ownChannelKey(agent.slug, place.channelType);
    if (asChannelKey === undefined && !options.orDefaultIdentity) {
      return { ok: false, detail: 'the agent has no own bot on this channel' };
    }
    const read = (opts: ConversationRosterRequest): Promise<ConversationRoster | undefined> =>
      withTimeout(
        this.deps.getRoster(place.channelType, place.conversationId, opts),
        this.deps.rosterTimeoutMs ?? ROOM_ACCESS_ROSTER_TIMEOUT_MS,
      );
    let roster: ConversationRoster | undefined;
    try {
      roster = asChannelKey !== undefined ? await read({ asChannelKey, fresh: true }) : undefined;
      // Item 12: a bound conversation the agent's own bot is not in is read
      // through the channel's default identity.
      if (roster === undefined && options.orDefaultIdentity) roster = await read({ fresh: true });
    } catch (err) {
      return { ok: false, detail: `the roster could not be read: ${err instanceof Error ? err.message : String(err)}` };
    }
    if (!roster) return { ok: false, detail: 'the channel gave no roster for this room' };
    const status = rosterStatusOf(roster);
    if (status !== 'complete') {
      const why = roster.statusDetail?.trim();
      return { ok: false, detail: `the roster is ${status}${why ? `: ${why.slice(0, 200)}` : ''}` };
    }
    const people: RosterPerson[] = [];
    for (const participant of roster.participants) {
      if (participant.isBot === true) continue;
      if (this.deps.identityOwnerFor(place.channelType, participant.userRef.id) !== undefined) continue;
      people.push({
        participant,
        principal: principalOfAddress(participant.userRef.email) ?? principalOfAddress(participant.userPrincipalName),
      });
    }
    return { ok: true, people };
  }

  private input(place: RoomAccessPlaceRef, agent: RoomAccessAgent, principal: string, givenBy: string, how: RoomAccessHow): RoomAccessInput {
    return {
      channelType: place.channelType,
      conversationId: place.conversationId,
      scopeId: place.scopeId ?? null,
      agentId: agent.id,
      principal,
      givenBy,
      how,
    };
  }

  private principals(list: readonly string[]): { principals: readonly string[]; principals_truncated?: true } {
    return list.length > MAX_AUDITED_PRINCIPALS
      ? { principals: list.slice(0, MAX_AUDITED_PRINCIPALS), principals_truncated: true }
      : { principals: list };
  }

  private async auditEnded(agentId: string, ended: readonly RoomAccessRow[], reason: string): Promise<void> {
    const agent = this.deps.agentById(agentId) ?? { id: agentId, slug: agentId };
    const byConversation = new Map<string, RoomAccessRow[]>();
    for (const row of ended) {
      const key = `${row.channelType}\u0000${row.conversationId}`;
      byConversation.set(key, [...(byConversation.get(key) ?? []), row]);
    }
    for (const rows of byConversation.values()) {
      const first = rows[0];
      if (!first) continue;
      await this.audit(
        agent,
        { channelType: first.channelType, conversationId: first.conversationId, scopeId: first.scopeId ?? undefined },
        systemAuditActor(ROOM_ACCESS_ACTOR),
        { event: 'ended', reason, ...this.principals(rows.map((row) => row.principal)) },
      );
    }
  }

  private async changed(): Promise<void> {
    try {
      await this.deps.onChanged?.();
    } catch (err) {
      // The index reloads on its own timer; the change is stored.
      this.deps.log?.(`[room-access] index reload failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private async audit(
    agent: RoomAccessAgent,
    place: RoomAccessPlaceRef,
    actor: AuditActor,
    after: Record<string, unknown>,
  ): Promise<void> {
    const entry: AuditEntryInput = {
      actor,
      action: 'agent.room_access',
      target: `agent:${agent.slug}`,
      before: null,
      after: {
        channel_type: place.channelType,
        conversation_id: place.conversationId,
        scope_id: place.scopeId ?? null,
        ...after,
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
