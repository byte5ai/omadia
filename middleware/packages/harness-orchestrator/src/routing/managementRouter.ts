/**
 * The management layer's routing (#2055, #1880; spec 2042 INV-1, INV-6,
 * INV-7, §5.3, §5.6). Deterministic, no model: which agent a turn belongs to,
 * or which `system` notice the sender gets instead.
 *
 * Order, the first that applies decides:
 *   1. the agent's own channel identity (its bot) — explicit addressing;
 *   2. an explicit address in the turn (web chat or API slug);
 *   3. the sender's stored selection for this conversation;
 *   4. the conversation's binding;
 *   5. the default-agent table: (user, channel), (user), (channel), instance;
 *      the first entry that exists wins, `off` included;
 *   6. nothing: `no_agent`.
 *
 * Whatever names an agent, that agent answers or nobody does: a disabled,
 * deleted or unavailable target gives a notice naming it (INV-7), never
 * another agent. Only an agent with status `enabled` is addressable; every
 * other status (`disabled`, `draft`, anything added later) is not.
 */

import type { NoticeAgentRef, SystemNoticeCode } from '@idaria/plugin-api';

import type { DefaultAgentEntryRow } from '../registry/routingTables.js';

/** The one addressable status. Everything else is not addressable. */
export const ADDRESSABLE_STATUS = 'enabled';

/** What routing knows about an agent, live or deleted. */
export interface RoutingAgentRecord {
  readonly id: string;
  readonly slug: string;
  /** The name it wears (identity display name, else the registry name). */
  readonly displayName: string;
  readonly status: string;
  readonly deleted: boolean;
  readonly availableToEveryone: boolean;
  /** Channel types it serves; null = all. */
  readonly availableChannels: readonly string[] | null;
  /** Named people (`user:<id>`) and groups (`role:<key>`). */
  readonly availablePrincipals: readonly string[];
  /** False when the archetype omits being reached through a binding (facilitator). */
  readonly bindable: boolean;
  /** False when the archetype omits the default-agent role (facilitator). */
  readonly defaultable: boolean;
}

/** The registry's routing data, as routing needs it. */
export interface RoutingView {
  agentById(id: string): RoutingAgentRecord | undefined;
  /** A live agent by slug, else a deleted one that had this slug. */
  agentBySlug(slug: string): RoutingAgentRecord | undefined;
  /** The agent whose provisioned identity this key is, whatever its state. */
  identityOwner(channelType: string, channelKey: string): string | undefined;
  /** The agent bound to this conversation, whatever its state. */
  bindingOwner(channelType: string, channelKey: string): string | undefined;
  selectionOwner(channelType: string, conversationKey: string, principal: string): string | undefined;
  defaultEntries(): readonly DefaultAgentEntryRow[];
}

export interface RouteRequest {
  readonly channelType: string;
  /** The conversation (channel key). */
  readonly channelKey: string;
  /** The sender, `user:<id>`, when the channel names one. */
  readonly principal?: string;
  /** An explicit address in the turn: the agent slug the sender chose. */
  readonly explicitSlug?: string;
  /** An explicit address by agent id (a canvas or UI picker, #2059). */
  readonly explicitAgentId?: string;
  /**
   * ADR-0386 — where the turn happens, when the channel says so: the
   * conversation and, on a platform that installs bots per container, that
   * container (Teams: the team). With an agent's own bot `channelKey` is the
   * bot, so the conversation is known only from here.
   */
  readonly room?: RouteRoom;
}

export interface RouteRoom {
  readonly conversationId?: string;
  readonly scopeId?: string;
}

/**
 * ADR-0386 — the one exception to "an agent's own availability decides":
 * in a room a lead was added to, a member that came along may be addressed
 * by whoever may use that lead. The router knows no team. It asks this
 * question, the kernel answers it from the co-invitation record, and the
 * router checks the lead it is given exactly as it checks any agent.
 *
 * Returns the agent ids of the leads the addressed agent came along with into
 * this room; empty = no exception.
 */
export type TeamRoomAccess = (agentId: string, channelType: string, room: RouteRoom) => readonly string[];

const TEAM_ROOM_ACCESS_KEY = Symbol.for('idaria.routing.teamRoomAccess');
type TeamRoomAccessHolder = Record<symbol, TeamRoomAccess | undefined>;

/** Kernel-only: install (or, with `undefined`, remove) the room exception. Not installed = no exception. */
export function setTeamRoomAccess(access: TeamRoomAccess | undefined): void {
  (globalThis as unknown as TeamRoomAccessHolder)[TEAM_ROOM_ACCESS_KEY] = access;
}

function installedTeamRoomAccess(): TeamRoomAccess | undefined {
  return (globalThis as unknown as TeamRoomAccessHolder)[TEAM_ROOM_ACCESS_KEY];
}

/**
 * ADR-0389 — who gave a person an agent in a room they invited it into.
 * `givenBy` is the giver's routing principal; absent = the operator gave it,
 * and it rests on nobody.
 */
export interface RoomAccessGiver {
  readonly givenBy?: string;
  /**
   * ADR-0389 item 12 — given by binding this conversation key: counts only
   * while the binding still names the agent.
   */
  readonly boundTo?: string;
}

/**
 * ADR-0389 — the room access: a person who may use an agent by its own
 * availability invited it into a room and gave it to the people there, in
 * that room only. The router knows no table. It asks this question, the
 * kernel answers it from its index, and the router checks every giver's own
 * availability on every turn (item 7): access whose giver lost the agent
 * counts for nothing, and comes back when the giver gets it back.
 *
 * Returns who gave `principal` the agent in this room; empty = nobody.
 */
export type RoomAccess = (agentId: string, channelType: string, room: RouteRoom, principal: string) => readonly RoomAccessGiver[];

const ROOM_ACCESS_KEY = Symbol.for('idaria.routing.roomAccess');
type RoomAccessHolder = Record<symbol, RoomAccess | undefined>;

/** Kernel-only: install (or, with `undefined`, remove) the room access. Not installed = nobody has any. */
export function setRoomAccess(access: RoomAccess | undefined): void {
  (globalThis as unknown as RoomAccessHolder)[ROOM_ACCESS_KEY] = access;
}

function installedRoomAccess(): RoomAccess | undefined {
  return (globalThis as unknown as RoomAccessHolder)[ROOM_ACCESS_KEY];
}

/**
 * The room a routed turn happens in, as the router reads it: what the channel
 * stated, and for every match but the agent's own bot the conversation key
 * (with its own bot the key is the bot). `undefined` = no room is known.
 */
export function routeRoomOf(match: RouteMatch, request: Pick<RouteRequest, 'channelKey' | 'room'>): RouteRoom | undefined {
  const room: RouteRoom = {
    ...(match !== 'identity' ? { conversationId: request.channelKey } : {}),
    ...request.room,
  };
  return room.conversationId === undefined && room.scopeId === undefined ? undefined : room;
}

/** The matches by which a person addresses an agent themselves. */
const ADDRESSED_BY_THE_PERSON: readonly string[] = ['identity', 'explicit', 'selection'];

export type RouteMatch = 'identity' | 'explicit' | 'selection' | 'binding' | 'default';

export type RouteOutcome =
  | {
      readonly kind: 'agent';
      readonly agentId: string;
      readonly slug: string;
      readonly match: RouteMatch;
      /** True for the agent's own identity: an adapter probing several keys prefers it. */
      readonly exclusive: boolean;
    }
  | {
      readonly kind: 'notice';
      readonly code: SystemNoticeCode;
      readonly agent?: NoticeAgentRef;
      /** What led to the notice; absent for `no_agent`. */
      readonly match?: RouteMatch;
    };

/** Decides whether the sender holds a group (`role:<key>`). */
export type RoleMembership = (principal: string, roleKey: string) => boolean;

/**
 * The process's role membership (spec 2042 §5.3): the kernel installs the
 * Conductor's role snapshot once it is wired (`setRoleMembership`); every
 * router without an explicit `hasRole` asks it. Kept on `globalThis` under a
 * registered symbol because this package can be loaded twice (source and
 * dist), and both copies must see the one the kernel installed. Before it is
 * installed nobody holds any role (fail closed).
 */
const ROLE_MEMBERSHIP_KEY = Symbol.for('idaria.routing.roleMembership');

type RoleMembershipHolder = Record<symbol, RoleMembership | undefined>;

/** Kernel-only: install (or, with `undefined`, remove) the role membership. */
export function setRoleMembership(membership: RoleMembership | undefined): void {
  (globalThis as unknown as RoleMembershipHolder)[ROLE_MEMBERSHIP_KEY] = membership;
}

function installedRoleMembership(principal: string, roleKey: string): boolean {
  return (globalThis as unknown as RoleMembershipHolder)[ROLE_MEMBERSHIP_KEY]?.(principal, roleKey) === true;
}

export interface ManagementRouterOptions {
  readonly view: RoutingView;
  /** Overrides the process's installed role membership (tests). */
  readonly hasRole?: RoleMembership;
  /** Overrides the process's installed room exception (tests). */
  readonly teamRoomAccess?: TeamRoomAccess;
  /** Overrides the process's installed room access (tests). */
  readonly roomAccess?: RoomAccess;
}

function ref(agent: RoutingAgentRecord): NoticeAgentRef {
  return { slug: agent.slug, displayName: agent.displayName, agentId: agent.id };
}

export class ManagementRouter {
  constructor(private readonly options: ManagementRouterOptions) {}

  route(request: RouteRequest): RouteOutcome {
    const { view } = this.options;
    const { channelType, channelKey, principal } = request;

    const identity = view.identityOwner(channelType, channelKey);
    if (identity !== undefined) return this.serve(identity, 'identity', request, true);

    if (request.explicitAgentId !== undefined) {
      return this.serve(request.explicitAgentId, 'explicit', request, false);
    }

    if (request.explicitSlug !== undefined) {
      const agent = view.agentBySlug(request.explicitSlug);
      if (!agent) {
        return {
          kind: 'notice',
          code: 'agent_unknown',
          agent: { slug: request.explicitSlug, displayName: request.explicitSlug },
          match: 'explicit',
        };
      }
      return this.serveRecord(agent, 'explicit', request, false);
    }

    if (principal !== undefined) {
      const selected = view.selectionOwner(channelType, channelKey, principal);
      if (selected !== undefined) return this.serve(selected, 'selection', request, false);
    }

    const bound = view.bindingOwner(channelType, channelKey);
    if (bound !== undefined) return this.serve(bound, 'binding', request, false);

    const entry = defaultEntryFor(view.defaultEntries(), principal, channelType);
    if (entry && entry.agentId !== null) return this.serve(entry.agentId, 'default', request, false);
    return { kind: 'notice', code: 'no_agent' };
  }

  private serve(agentId: string, match: RouteMatch, request: RouteRequest, exclusive: boolean): RouteOutcome {
    const agent = this.options.view.agentById(agentId);
    if (!agent) {
      // A reference to a row routing does not hold (purged between reloads):
      // nobody is named, so nobody answers.
      return { kind: 'notice', code: 'agent_unknown', agent: { slug: agentId, displayName: agentId, agentId }, match };
    }
    return this.serveRecord(agent, match, request, exclusive);
  }

  private serveRecord(
    agent: RoutingAgentRecord,
    match: RouteMatch,
    request: RouteRequest,
    exclusive: boolean,
  ): RouteOutcome {
    if (agent.deleted) return { kind: 'notice', code: 'agent_deleted', agent: ref(agent), match };
    if (agent.status !== ADDRESSABLE_STATUS) {
      return { kind: 'notice', code: 'agent_disabled', agent: ref(agent), match };
    }
    if ((match === 'binding' && !agent.bindable) || (match === 'default' && !agent.defaultable)) {
      return { kind: 'notice', code: 'agent_not_available', agent: ref(agent), match };
    }
    if (
      !this.isAvailable(agent, request) &&
      !this.coveredByRoomAccess(agent, match, request) &&
      !this.reachedThroughItsLead(agent, match, request)
    ) {
      return { kind: 'notice', code: 'agent_not_available', agent: ref(agent), match };
    }
    return { kind: 'agent', agentId: agent.id, slug: agent.slug, match, exclusive };
  }

  /**
   * ADR-0386 — the agent is not available to the sender itself. Is it a
   * member that came along with a lead into this room, and may the sender use
   * that lead? The lead is checked like any routing target: live, enabled,
   * the channel, then the sender. Without an installed exception, without a
   * room, or for a match the person did not choose: no.
   */
  private reachedThroughItsLead(agent: RoutingAgentRecord, match: RouteMatch, request: RouteRequest): boolean {
    if (!ADDRESSED_BY_THE_PERSON.includes(match)) return false;
    const access = this.options.teamRoomAccess ?? installedTeamRoomAccess();
    if (!access) return false;
    const room = routeRoomOf(match, request);
    if (room === undefined) return false;
    for (const leadId of access(agent.id, request.channelType, room)) {
      const lead = this.options.view.agentById(leadId);
      if (!lead || lead.deleted || lead.status !== ADDRESSABLE_STATUS) continue;
      // ADR-0389 item 6 — the lead counts here also for a person who has it through this room.
      if (this.isAvailable(lead, request) || this.hasRoomAccess(lead, { ...request, room })) return true;
    }
    return false;
  }

  /**
   * ADR-0389 item 6 — routing: for the matches by which a person addresses
   * the agent themselves, and for a binding of that room (item 12). A
   * default entry never takes this path.
   */
  private coveredByRoomAccess(agent: RoutingAgentRecord, match: RouteMatch, request: RouteRequest): boolean {
    if (!ADDRESSED_BY_THE_PERSON.includes(match) && match !== 'binding') return false;
    const room = routeRoomOf(match, request);
    return room !== undefined && this.hasRoomAccess(agent, { ...request, room });
  }

  /**
   * ADR-0389 — may this person use the agent in this room because somebody
   * gave it to them there? The agent's own channel condition holds; every
   * giver is checked by its OWN availability (never by room access: what was
   * handed on cannot be handed on again), on every call. The caller checks
   * that the agent is live and enabled.
   */
  hasRoomAccess(
    agent: RoutingAgentRecord,
    request: Pick<RouteRequest, 'channelType' | 'principal'> & { readonly room?: RouteRoom | undefined },
  ): boolean {
    const { principal, room } = request;
    if (principal === undefined || room === undefined) return false;
    if (room.conversationId === undefined && room.scopeId === undefined) return false;
    if (agent.availableChannels !== null && !agent.availableChannels.includes(request.channelType)) return false;
    const access = this.options.roomAccess ?? installedRoomAccess();
    if (!access) return false;
    for (const giver of access(agent.id, request.channelType, room, principal)) {
      // A binding's access lives as long as the binding names this agent.
      if (giver.boundTo !== undefined && this.options.view.bindingOwner(request.channelType, giver.boundTo) !== agent.id) {
        continue;
      }
      if (giver.givenBy === undefined) return true;
      if (this.isAvailable(agent, { channelType: request.channelType, principal: giver.givenBy })) return true;
    }
    return false;
  }

  /** Availability (spec §5.3): the channel, then the sender. */
  isAvailable(agent: RoutingAgentRecord, request: Pick<RouteRequest, 'channelType' | 'principal'>): boolean {
    if (agent.availableChannels !== null && !agent.availableChannels.includes(request.channelType)) {
      return false;
    }
    if (agent.availableToEveryone) return true;
    const principal = request.principal;
    if (principal === undefined) return false;
    for (const allowed of agent.availablePrincipals) {
      if (allowed === principal) return true;
      const hasRole = this.options.hasRole ?? installedRoleMembership;
      if (allowed.startsWith('role:') && hasRole(principal, allowed.slice('role:'.length))) {
        return true;
      }
    }
    return false;
  }
}

/**
 * The default-agent entry for a sender in a channel: (user, channel), then
 * (user), then (channel), then the instance. The first that exists wins.
 */
export function defaultEntryFor(
  entries: readonly DefaultAgentEntryRow[],
  principal: string | undefined,
  channelType: string,
): DefaultAgentEntryRow | undefined {
  const find = (p: string | null, c: string | null): DefaultAgentEntryRow | undefined =>
    entries.find((e) => e.principal === p && e.channelType === c);
  if (principal !== undefined) {
    const exact = find(principal, channelType) ?? find(principal, null);
    if (exact) return exact;
  }
  return find(null, channelType) ?? find(null, null);
}
