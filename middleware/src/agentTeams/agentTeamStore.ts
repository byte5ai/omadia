/**
 * ADR-0384 / ADR-0386 — agent teams (`agent_team_members`) and the record of
 * co-invitations (`conversation_team_invites`), migrations 0130–0134. Postgres
 * only. An agent may have several leads; the relation is acyclic.
 *
 * A team is a named, directed relation lead → member. It is read by the
 * operator routes (org chart), by the co-invitation, and by the consultation
 * broker for one question: does the asking agent lead the asked one directly
 * (ADR-0387)? Nothing else that decides about a turn reads it;
 * `test/agentTeams.test.ts` holds that.
 */

import type { Pool } from 'pg';

import { liveAgentRow } from '@idaria/orchestrator';

import {
  ROOM_ACCESS_OUTCOMES,
  type RoomAccessOutcome,
  type RoomAccessResult,
  type RoomAccessRoomView,
  type RoomAccessUncovered,
} from './roomAccessStore.js';
import { StoreNotReadyError } from './storeNotReady.js';

export interface TeamEdge {
  readonly leadAgentId: string;
  readonly memberAgentId: string;
  readonly createdBy: string;
  readonly createdAt: Date;
}

export const TEAM_INVITE_STATUSES = [
  'invited',
  'already_present',
  'needs_human',
  'no_own_bot',
  'not_available',
  'unsupported',
  'failed',
  // The lead or the member left the room (migration 0131).
  'ended',
] as const;
export type TeamInviteStatus = (typeof TEAM_INVITE_STATUSES)[number];

/** Statuses after which the member's bot is in the conversation. */
export const TEAM_INVITE_SETTLED: readonly TeamInviteStatus[] = ['invited', 'already_present'];

export interface TeamInviteRecord {
  readonly channelType: string;
  readonly conversationId: string;
  /** The container the lead was added to when it is wider than the conversation (Teams: the team). */
  readonly scopeId: string | null;
  readonly leadAgentId: string;
  readonly memberAgentId: string;
  readonly status: TeamInviteStatus;
  readonly detail: string | null;
  readonly inviteUrl: string | null;
  readonly invitedBy: string | null;
  /** The kernel's own request put the member's bot into the room (it may take it out again). */
  readonly broughtByKernel: boolean;
  /** The kernel still has to take the member's bot out: the channel could not confirm it yet (migration 0134). */
  readonly removalPending?: boolean;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

/** A room an agent's own bot was added to (migration 0133). Read by the co-invitation only. */
export interface AgentRoomPresence {
  readonly channelType: string;
  readonly conversationId: string;
  readonly scopeId: string | null;
  readonly agentId: string;
  /** The routing principal of the person who added the bot; `null` = the channel did not say. */
  readonly addedBy: string | null;
}

export type TeamInviteInput = Omit<TeamInviteRecord, 'createdAt' | 'updatedAt' | 'removalPending'>;
/** A presence row with what its last invitation came to (operator list). */
export type AgentRoomPresenceWithAccess = AgentRoomPresence & RoomAccessRoomView;

/** Bound of the stored list of people not covered in one room. */
export const MAX_UNCOVERED_LISTED = 50;

/** Why a member could not be added. Mapped to a 409 by the route. */
export class TeamMembershipError extends Error {
  constructor(
    readonly code: 'team_cycle',
    message: string,
  ) {
    super(message);
    this.name = 'TeamMembershipError';
  }
}

interface EdgeDbRow {
  lead_agent_id: string;
  member_agent_id: string;
  created_by: string;
  created_at: Date;
}

interface InviteDbRow {
  channel_type: string;
  conversation_id: string;
  scope_id: string | null;
  lead_agent_id: string;
  member_agent_id: string;
  status: string;
  detail: string | null;
  invite_url: string | null;
  invited_by: string | null;
  brought_by_kernel: boolean;
  removal_pending_since: Date | null;
  created_at: Date;
  updated_at: Date;
}

const EDGE_COLUMNS = 'e.lead_agent_id, e.member_agent_id, e.created_by, e.created_at';
const INVITE_COLUMNS =
  'channel_type, conversation_id, scope_id, lead_agent_id, member_agent_id, status, detail, invite_url, invited_by, brought_by_kernel, removal_pending_since, created_at, updated_at';
/** Both ends of an edge are live agents (a tombstone has no team). */
const LIVE_EDGE = `EXISTS (SELECT 1 FROM agents l WHERE l.id = e.lead_agent_id AND ${liveAgentRow('l')})
  AND EXISTS (SELECT 1 FROM agents m WHERE m.id = e.member_agent_id AND ${liveAgentRow('m')})`;
const MAX_INVITES_LISTED = 200;
/**
 * What an end closes: the settled rows, and the rows still waiting for a
 * person or a retry (`needs_human`, `failed`). A waiting row that outlived
 * its lead would couple the room without the lead once the member's bot
 * arrived there on its own.
 */
export const TEAM_INVITE_OPEN: readonly TeamInviteStatus[] = ['invited', 'already_present', 'needs_human', 'failed'];
const OPEN_STATUSES_SQL = TEAM_INVITE_OPEN.map((status) => `'${status}'`).join(', ');

function mapEdge(row: EdgeDbRow): TeamEdge {
  return {
    leadAgentId: row.lead_agent_id,
    memberAgentId: row.member_agent_id,
    createdBy: row.created_by,
    createdAt: row.created_at,
  };
}

function isInviteStatus(value: string): value is TeamInviteStatus {
  return (TEAM_INVITE_STATUSES as readonly string[]).includes(value);
}

function mapInvite(row: InviteDbRow): TeamInviteRecord {
  return {
    channelType: row.channel_type,
    conversationId: row.conversation_id,
    scopeId: row.scope_id,
    leadAgentId: row.lead_agent_id,
    memberAgentId: row.member_agent_id,
    // The CHECK holds the set; anything else reads as the outcome that claims least.
    status: isInviteStatus(row.status) ? row.status : 'failed',
    detail: row.detail,
    inviteUrl: row.invite_url,
    invitedBy: row.invited_by,
    broughtByKernel: row.brought_by_kernel === true,
    removalPending: row.removal_pending_since !== null && row.removal_pending_since !== undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Would `lead → member` close a cycle? True when `member` is `lead` itself or
 * already above it. `leadsOf` maps an agent to its leads: an agent may have
 * several (ADR-0384), so the walk goes up every one of them.
 */
export function closesTeamCycle(
  leadsOf: ReadonlyMap<string, readonly string[]>,
  leadAgentId: string,
  memberAgentId: string,
): boolean {
  const seen = new Set<string>();
  const open = [leadAgentId];
  for (let current = open.pop(); current !== undefined; current = open.pop()) {
    if (current === memberAgentId) return true;
    if (seen.has(current)) continue;
    seen.add(current);
    open.push(...(leadsOf.get(current) ?? []));
  }
  return false;
}

/** Every agent's leads, from the edges of the relation. */
export function leadsByMember(edges: readonly Pick<TeamEdge, 'leadAgentId' | 'memberAgentId'>[]): Map<string, string[]> {
  const leads = new Map<string, string[]>();
  for (const edge of edges) leads.set(edge.memberAgentId, [...(leads.get(edge.memberAgentId) ?? []), edge.leadAgentId]);
  return leads;
}

export class AgentTeamStore {
  /** `pool` may be late-bound, like the consultation store's. */
  constructor(private readonly poolRef: Pool | (() => Pool | undefined)) {}

  private get pool(): Pool {
    const pool = typeof this.poolRef === 'function' ? this.poolRef() : this.poolRef;
    if (!pool) throw new StoreNotReadyError('agent team store');
    return pool;
  }

  /** Every team edge between live agents. */
  async listEdges(): Promise<readonly TeamEdge[]> {
    const { rows } = await this.pool.query<EdgeDbRow>(
      `SELECT ${EDGE_COLUMNS} FROM agent_team_members e WHERE ${LIVE_EDGE} ORDER BY e.created_at, e.member_agent_id, e.lead_agent_id`,
    );
    return rows.map(mapEdge);
  }

  /** The members `leadAgentId` leads, oldest first. */
  async membersOf(leadAgentId: string): Promise<readonly TeamEdge[]> {
    const { rows } = await this.pool.query<EdgeDbRow>(
      `SELECT ${EDGE_COLUMNS} FROM agent_team_members e
        WHERE e.lead_agent_id = $1 AND ${LIVE_EDGE}
        ORDER BY e.created_at, e.member_agent_id`,
      [leadAgentId],
    );
    return rows.map(mapEdge);
  }

  /** The edges to the leads of `memberAgentId`, oldest first; an agent may have several. */
  async leadsOf(memberAgentId: string): Promise<readonly TeamEdge[]> {
    const { rows } = await this.pool.query<EdgeDbRow>(
      `SELECT ${EDGE_COLUMNS} FROM agent_team_members e
        WHERE e.member_agent_id = $1 AND ${LIVE_EDGE}
        ORDER BY e.created_at, e.lead_agent_id`,
      [memberAgentId],
    );
    return rows.map(mapEdge);
  }

  /** Does `leadAgentId` lead `memberAgentId` directly? */
  async isLeadOf(leadAgentId: string, memberAgentId: string): Promise<boolean> {
    const { rows } = await this.pool.query(
      `SELECT 1 FROM agent_team_members e
        WHERE e.lead_agent_id = $1 AND e.member_agent_id = $2 AND ${LIVE_EDGE}`,
      [leadAgentId, memberAgentId],
    );
    return rows.length > 0;
  }

  /**
   * Add `memberAgentId` to the team of `leadAgentId`. Idempotent for an
   * existing edge (`created: false`). The member keeps the leads it has.
   * Throws {@link TeamMembershipError} when the edge would close a cycle.
   *
   * One transaction: edges left behind by a deleted agent are dropped first
   * (the delete route removes them; this heals a row written past it), then
   * the cycle is checked on the state the insert sees.
   */
  async addMember(
    leadAgentId: string,
    memberAgentId: string,
    createdBy: string,
  ): Promise<{ readonly edge: TeamEdge; readonly created: boolean }> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // Serialise team writes: the cycle check reads the whole relation.
      await client.query(`SELECT pg_advisory_xact_lock(hashtext('agent_team_members'))`);
      await client.query(
        `DELETE FROM agent_team_members e WHERE NOT (${LIVE_EDGE})`,
      );
      const { rows: all } = await client.query<EdgeDbRow>(
        `SELECT ${EDGE_COLUMNS} FROM agent_team_members e`,
      );
      const existing = all.find((row) => row.lead_agent_id === leadAgentId && row.member_agent_id === memberAgentId);
      if (existing) {
        await client.query('COMMIT');
        return { edge: mapEdge(existing), created: false };
      }
      if (closesTeamCycle(leadsByMember(all.map(mapEdge)), leadAgentId, memberAgentId)) {
        await client.query('COMMIT');
        throw new TeamMembershipError('team_cycle', 'the agent is above this lead already; a team cannot contain its own lead');
      }
      const { rows } = await client.query<EdgeDbRow>(
        `INSERT INTO agent_team_members AS e (lead_agent_id, member_agent_id, created_by)
         VALUES ($1, $2, $3)
         RETURNING ${EDGE_COLUMNS}`,
        [leadAgentId, memberAgentId, createdBy],
      );
      await client.query('COMMIT');
      const row = rows[0];
      if (!row) throw new Error('agent team store: insert returned no row');
      return { edge: mapEdge(row), created: true };
    } catch (err) {
      if (!(err instanceof TeamMembershipError)) await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  /** Remove one member from one team. Returns the removed edge, if any. */
  async removeMember(leadAgentId: string, memberAgentId: string): Promise<TeamEdge | undefined> {
    const { rows } = await this.pool.query<EdgeDbRow>(
      `DELETE FROM agent_team_members e
        WHERE e.lead_agent_id = $1 AND e.member_agent_id = $2
        RETURNING ${EDGE_COLUMNS}`,
      [leadAgentId, memberAgentId],
    );
    return rows[0] ? mapEdge(rows[0]) : undefined;
  }

  /**
   * The agent leaves service (soft delete): its team and its membership end.
   * Returns the removed edges, for the audit.
   */
  async removeAgent(agentId: string): Promise<readonly TeamEdge[]> {
    const { rows } = await this.pool.query<EdgeDbRow>(
      `DELETE FROM agent_team_members e
        WHERE e.lead_agent_id = $1 OR e.member_agent_id = $1
        RETURNING ${EDGE_COLUMNS}`,
      [agentId],
    );
    return rows.map(mapEdge);
  }

  // ── co-invitations (ADR-0386) ─────────────────────────────────────────

  async recordInvite(input: TeamInviteInput): Promise<TeamInviteRecord> {
    const { rows } = await this.pool.query<InviteDbRow>(
      `INSERT INTO conversation_team_invites
         (channel_type, conversation_id, lead_agent_id, member_agent_id, status, detail, invite_url, invited_by, scope_id, brought_by_kernel)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       ON CONFLICT (channel_type, conversation_id, lead_agent_id, member_agent_id) DO UPDATE
         SET status = EXCLUDED.status, detail = EXCLUDED.detail, invite_url = EXCLUDED.invite_url,
             invited_by = EXCLUDED.invited_by, scope_id = EXCLUDED.scope_id,
             brought_by_kernel = EXCLUDED.brought_by_kernel, removal_pending_since = NULL, updated_at = now()
       RETURNING ${INVITE_COLUMNS}`,
      [
        input.channelType,
        input.conversationId,
        input.leadAgentId,
        input.memberAgentId,
        input.status,
        input.detail,
        input.inviteUrl,
        input.invitedBy,
        input.scopeId,
        input.broughtByKernel,
      ],
    );
    const row = rows[0];
    if (!row) throw new Error('agent team store: invite upsert returned no row');
    return mapInvite(row);
  }

  /**
   * Note on one row what became of the member's bot after the room ended.
   * `removalPending`: the channel could not confirm the removal and may be
   * asked again; the mark keeps the time of the first such attempt.
   */
  async noteOnInvite(
    record: Pick<TeamInviteRecord, 'channelType' | 'conversationId' | 'leadAgentId' | 'memberAgentId'>,
    detail: string,
    removalPending = false,
  ): Promise<void> {
    await this.pool.query(
      `UPDATE conversation_team_invites
          SET detail = $5,
              removal_pending_since = CASE WHEN $6 THEN COALESCE(removal_pending_since, now()) ELSE NULL END,
              updated_at = now()
        WHERE channel_type = $1 AND conversation_id = $2 AND lead_agent_id = $3 AND member_agent_id = $4`,
      [record.channelType, record.conversationId, record.leadAgentId, record.memberAgentId, detail, removalPending],
    );
  }

  /** Ended rows whose member the kernel still has to take out, marked within `maxAgeMs`. */
  async pendingRemovals(maxAgeMs: number): Promise<readonly TeamInviteRecord[]> {
    const { rows } = await this.pool.query<InviteDbRow>(
      `SELECT ${INVITE_COLUMNS} FROM conversation_team_invites
        WHERE status = 'ended' AND removal_pending_since IS NOT NULL
          AND removal_pending_since > now() - ($1::double precision * interval '1 millisecond')
        ORDER BY removal_pending_since
        LIMIT ${MAX_INVITES_LISTED}`,
      [maxAgeMs],
    );
    return rows.map(mapInvite);
  }

  /** The co-invitations of one conversation, whoever led them. */
  async invitesIn(channelType: string, conversationId: string): Promise<readonly TeamInviteRecord[]> {
    // By conversation: the row's key. A lead re-added in another channel of
    // the same team writes a row of its own for that conversation.
    const { rows } = await this.pool.query<InviteDbRow>(
      `SELECT ${INVITE_COLUMNS} FROM conversation_team_invites WHERE channel_type = $1 AND conversation_id = $2`,
      [channelType, conversationId],
    );
    return rows.map(mapInvite);
  }

  /**
   * The rooms a member shares with people through its lead: every settled
   * co-invitation whose team edge still exists between two live agents.
   * Read by the routing exception of ADR-0386 and by nothing else.
   */
  async listCoupledRooms(): Promise<readonly TeamInviteRecord[]> {
    const { rows } = await this.pool.query<InviteDbRow>(
      `SELECT ${INVITE_COLUMNS.split(', ').map((column) => `i.${column}`).join(', ')}
         FROM conversation_team_invites i
         JOIN agent_team_members e
           ON e.lead_agent_id = i.lead_agent_id AND e.member_agent_id = i.member_agent_id
        WHERE i.status IN ('invited', 'already_present') AND ${LIVE_EDGE}`,
    );
    return rows.map(mapInvite);
  }

  /**
   * An agent's bot left a room: every open co-invitation there that it led,
   * or came along with, ends (settled ones and those still waiting). `rooms` are the ids the event named (the
   * scope and the conversation). Returns the rows that ended.
   */
  async endInRoom(
    channelType: string,
    rooms: readonly string[],
    agentId: string,
    detailAsLead: string,
    detailAsMember: string,
  ): Promise<readonly TeamInviteRecord[]> {
    if (rooms.length === 0) return [];
    const { rows } = await this.pool.query<InviteDbRow>(
      `UPDATE conversation_team_invites
          SET status = 'ended',
              detail = CASE WHEN lead_agent_id = $3 THEN $4 ELSE $5 END,
              invite_url = NULL,
              updated_at = now()
        WHERE channel_type = $1
          AND (scope_id = ANY($2::text[]) OR conversation_id = ANY($2::text[]))
          AND (lead_agent_id = $3 OR member_agent_id = $3)
          AND status IN (${OPEN_STATUSES_SQL})
        RETURNING ${INVITE_COLUMNS}`,
      [channelType, rooms, agentId, detailAsLead, detailAsMember],
    );
    return rows.map(mapInvite);
  }

  /**
   * An agent leaves service: every settled co-invitation it led, or came
   * along with, ends, in every room. Returns the rows that ended.
   */
  async endOfAgent(agentId: string, detailAsLead: string, detailAsMember: string): Promise<readonly TeamInviteRecord[]> {
    const { rows } = await this.pool.query<InviteDbRow>(
      `UPDATE conversation_team_invites
          SET status = 'ended',
              detail = CASE WHEN lead_agent_id = $1 THEN $2 ELSE $3 END,
              invite_url = NULL,
              updated_at = now()
        WHERE (lead_agent_id = $1 OR member_agent_id = $1)
          AND status IN (${OPEN_STATUSES_SQL})
        RETURNING ${INVITE_COLUMNS}`,
      [agentId, detailAsLead, detailAsMember],
    );
    return rows.map(mapInvite);
  }

  /**
   * The settled co-invitations of one member on a channel type, in every
   * room: which leads hold it where. Asked before its bot is taken out.
   */
  async settledOfMember(channelType: string, memberAgentId: string): Promise<readonly TeamInviteRecord[]> {
    const { rows } = await this.pool.query<InviteDbRow>(
      `SELECT ${INVITE_COLUMNS} FROM conversation_team_invites
        WHERE channel_type = $1 AND member_agent_id = $2
          AND status IN ('invited', 'already_present')
        ORDER BY created_at, lead_agent_id`,
      [channelType, memberAgentId],
    );
    return rows.map(mapInvite);
  }

  /** A member left its lead's team: their settled co-invitations end, in every room. */
  async endOfPair(leadAgentId: string, memberAgentId: string, detail: string): Promise<readonly TeamInviteRecord[]> {
    const { rows } = await this.pool.query<InviteDbRow>(
      `UPDATE conversation_team_invites
          SET status = 'ended', detail = $3, invite_url = NULL, updated_at = now()
        WHERE lead_agent_id = $1 AND member_agent_id = $2
          AND status IN (${OPEN_STATUSES_SQL})
        RETURNING ${INVITE_COLUMNS}`,
      [leadAgentId, memberAgentId, detail],
    );
    return rows.map(mapInvite);
  }

  // ── the rooms an agent's own bot is in (ADR-0386, migration 0133) ─────

  /** The agent's own bot was added to a room; a row that had ended is reopened. */
  async notePresence(presence: AgentRoomPresence): Promise<void> {
    await this.pool.query(
      `INSERT INTO conversation_agent_presence (channel_type, conversation_id, scope_id, agent_id, added_by)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (channel_type, conversation_id, agent_id) DO UPDATE
         SET scope_id = EXCLUDED.scope_id, added_by = EXCLUDED.added_by, updated_at = now(), ended_at = NULL`,
      [presence.channelType, presence.conversationId, presence.scopeId, presence.agentId, presence.addedBy],
    );
  }

  /** The rooms the agent's own bot is in, newest first (bounded). */
  async presenceOf(agentId: string): Promise<readonly AgentRoomPresence[]> {
    const { rows } = await this.pool.query<{
      channel_type: string;
      conversation_id: string;
      scope_id: string | null;
      agent_id: string;
      added_by: string | null;
    }>(
      `SELECT channel_type, conversation_id, scope_id, agent_id, added_by
         FROM conversation_agent_presence
        WHERE agent_id = $1 AND ended_at IS NULL
        ORDER BY updated_at DESC
        LIMIT ${MAX_INVITES_LISTED}`,
      [agentId],
    );
    return rows.map((row) => ({
      channelType: row.channel_type,
      conversationId: row.conversation_id,
      scopeId: row.scope_id,
      agentId: row.agent_id,
      addedBy: row.added_by,
    }));
  }

  /** The agent's bot left: in these rooms, or (no rooms given) everywhere. */
  async endPresence(agentId: string, room?: { readonly channelType: string; readonly rooms: readonly string[] }): Promise<void> {
    if (room && room.rooms.length === 0) return;
    await this.pool.query(
      `UPDATE conversation_agent_presence
          SET ended_at = now(), updated_at = now()
        WHERE agent_id = $1 AND ended_at IS NULL
          AND ($2::text IS NULL OR (channel_type = $2 AND (scope_id = ANY($3::text[]) OR conversation_id = ANY($3::text[]))))`,
      [agentId, room?.channelType ?? null, room?.rooms ?? []],
    );
  }

  /** The co-invitations a lead caused, newest first (bounded). */
  async invitesOfLead(leadAgentId: string): Promise<readonly TeamInviteRecord[]> {
    const { rows } = await this.pool.query<InviteDbRow>(
      `SELECT ${INVITE_COLUMNS} FROM conversation_team_invites
        WHERE lead_agent_id = $1
        ORDER BY updated_at DESC
        LIMIT ${MAX_INVITES_LISTED}`,
      [leadAgentId],
    );
    return rows.map(mapInvite);
  }

  /**
   * ADR-0389 item 9 — what the last invitation of the agent's bot into this
   * conversation came to. Only an open presence row takes it.
   */
  async noteRoomAccess(
    channelType: string,
    conversationId: string,
    agentId: string,
    result: RoomAccessResult,
  ): Promise<void> {
    await this.pool.query(
      `UPDATE conversation_agent_presence
          SET room_access_outcome = $4, room_access_detail = $5, room_access_covered = $6,
              room_access_not_covered = $7, room_access_uncovered = $8::jsonb, room_access_at = now()
        WHERE channel_type = $1 AND conversation_id = $2 AND agent_id = $3 AND ended_at IS NULL`,
      [
        channelType,
        conversationId,
        agentId,
        result.outcome,
        result.detail,
        result.covered,
        result.notCovered,
        JSON.stringify(result.uncovered.slice(0, MAX_UNCOVERED_LISTED)),
      ],
    );
  }

  /**
   * ADR-0389 item 5 — people who joined later and are not covered: added to
   * the list of the open presence rows in these rooms (bounded), counted.
   */
  async noteRoomAccessUncovered(
    channelType: string,
    rooms: readonly string[],
    agentId: string,
    people: readonly RoomAccessUncovered[],
  ): Promise<void> {
    if (rooms.length === 0 || people.length === 0) return;
    const { rows } = await this.pool.query<{ conversation_id: string; room_access_uncovered: unknown }>(
      `SELECT conversation_id, room_access_uncovered FROM conversation_agent_presence
        WHERE channel_type = $1 AND agent_id = $2 AND ended_at IS NULL
          AND (scope_id = ANY($3::text[]) OR conversation_id = ANY($3::text[]))`,
      [channelType, agentId, rooms],
    );
    for (const row of rows) {
      const before = Array.isArray(row.room_access_uncovered) ? (row.room_access_uncovered as RoomAccessUncovered[]) : [];
      const known = new Set(before.map((p) => p.principal ?? `name:${p.name ?? ''}`));
      const added = people.filter((p) => !known.has(p.principal ?? `name:${p.name ?? ''}`));
      if (added.length === 0) continue;
      await this.pool.query(
        `UPDATE conversation_agent_presence
            SET room_access_uncovered = $4::jsonb,
                room_access_not_covered = COALESCE(room_access_not_covered, 0) + $5
          WHERE channel_type = $1 AND conversation_id = $2 AND agent_id = $3 AND ended_at IS NULL`,
        [channelType, row.conversation_id, agentId, JSON.stringify([...before, ...added].slice(0, MAX_UNCOVERED_LISTED)), added.length],
      );
    }
  }

  /**
   * ADR-0389 item 8 — the agents whose own bot is in one of these rooms, with
   * the outcome of their last invitation. Read by the room access on a
   * membership event; decides nothing about routing.
   */
  async presentIn(
    channelType: string,
    rooms: readonly string[],
  ): Promise<readonly { readonly agentId: string; readonly conversationId: string; readonly outcome: RoomAccessOutcome | null }[]> {
    if (rooms.length === 0) return [];
    const { rows } = await this.pool.query<{ agent_id: string; conversation_id: string; room_access_outcome: string | null }>(
      `SELECT agent_id, conversation_id, room_access_outcome FROM conversation_agent_presence
        WHERE channel_type = $1 AND ended_at IS NULL
          AND (scope_id = ANY($2::text[]) OR conversation_id = ANY($2::text[]))`,
      [channelType, rooms],
    );
    return rows.map((row) => ({
      agentId: row.agent_id,
      conversationId: row.conversation_id,
      outcome: (ROOM_ACCESS_OUTCOMES as readonly string[]).includes(row.room_access_outcome ?? '')
        ? (row.room_access_outcome as RoomAccessOutcome)
        : null,
    }));
  }

  /** ADR-0389 item 10 — the rooms the agent's bot is in, with their last invitation's outcome (bounded). */
  async roomAccessOf(agentId: string): Promise<readonly AgentRoomPresenceWithAccess[]> {
    const { rows } = await this.pool.query<{
      channel_type: string;
      conversation_id: string;
      scope_id: string | null;
      agent_id: string;
      added_by: string | null;
      room_access_outcome: string | null;
      room_access_detail: string | null;
      room_access_covered: number | null;
      room_access_not_covered: number | null;
      room_access_uncovered: unknown;
      room_access_at: Date | null;
    }>(
      `SELECT channel_type, conversation_id, scope_id, agent_id, added_by, room_access_outcome, room_access_detail,
              room_access_covered, room_access_not_covered, room_access_uncovered, room_access_at
         FROM conversation_agent_presence
        WHERE agent_id = $1 AND ended_at IS NULL
        ORDER BY updated_at DESC
        LIMIT ${MAX_INVITES_LISTED}`,
      [agentId],
    );
    return rows.map((row) => {
      const outcome = (ROOM_ACCESS_OUTCOMES as readonly string[]).includes(row.room_access_outcome ?? '')
        ? (row.room_access_outcome as RoomAccessOutcome)
        : null;
      return {
        channelType: row.channel_type,
        conversationId: row.conversation_id,
        scopeId: row.scope_id,
        agentId: row.agent_id,
        addedBy: row.added_by,
        roomAccess:
          outcome === null || row.room_access_at === null
            ? null
            : {
                outcome,
                detail: row.room_access_detail,
                covered: row.room_access_covered ?? 0,
                notCovered: row.room_access_not_covered ?? 0,
                uncovered: Array.isArray(row.room_access_uncovered) ? (row.room_access_uncovered as RoomAccessUncovered[]) : [],
                at: row.room_access_at,
              },
      };
    });
  }
}
