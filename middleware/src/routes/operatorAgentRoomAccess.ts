/**
 * ADR-0389 item 10 — operator API for room access. Mounted beside
 * `/api/v1/operator/agents` (same auth gate):
 *
 *   GET    /api/v1/operator/agents/:slug/room-access
 *          every room the agent has: those its own bot is in (outcome of the
 *          last invitation, who added it) and those it has only through a
 *          binding; per room the sources, the people covered (giver, how,
 *          whether the giver still holds the agent) and not covered
 *   DELETE /api/v1/operator/agents/:slug/room-access/:channelType/:conversationId
 *          take the access back for everyone there; it stays off until the next invitation
 *   POST   /api/v1/operator/agents/:slug/room-access/:channelType/:conversationId/refresh
 *          read the roster now and cover the people on it, the operator as the giver;
 *          in a room the agent has only through a binding, the binding is drawn
 *          again (ADR-0389 item 12: the operator must hold the agent)
 *
 * Every change is audited as `agent.room_access` with the operator as actor.
 */

import { Router, type Request, type Response } from 'express';

import type { AgentRow, ConfigStore } from '@idaria/orchestrator';

import { auditActorFromRequest } from '../auth/adminAuditLog.js';
import type { RoomAccess } from '../agentTeams/roomAccess.js';
import {
  sourceOf,
  type RoomAccessResult,
  type RoomAccessRoomView,
  type RoomAccessRow,
} from '../agentTeams/roomAccessStore.js';
import { requestPrincipal } from './managementLayer.js';

export interface OperatorAgentRoomAccessRouterOptions {
  readonly getConfigStore: () => Pick<ConfigStore, 'getAgentBySlug'> | undefined;
  readonly roomAccess: Pick<RoomAccess, 'revoke' | 'refreshByOperator' | 'onBound'> | undefined;
  /**
   * ADR-0389 item 7 — may this giver still use the agent by its own
   * availability? The UI shows access whose giver lost it as resting.
   * Absent = not known (reported as true).
   */
  readonly giverHolds?: (agentId: string, channelType: string, principal: string) => boolean;
  /** The rooms the agent's own bot is in, with the outcome of the last invitation. */
  readonly roomsOf: (agentId: string) => Promise<readonly RoomAccessRoomView[]>;
  /** The open access rows of the agent. */
  readonly openOf: (agentId: string) => Promise<readonly RoomAccessRow[]>;
}

function resultView(result: RoomAccessResult): Record<string, unknown> {
  return {
    outcome: result.outcome,
    detail: result.detail,
    covered_count: result.covered,
    not_covered_count: result.notCovered,
    not_covered: result.uncovered,
  };
}

function coveredView(row: RoomAccessRow, giverHolds: boolean): Record<string, unknown> {
  return {
    principal: row.principal,
    given_by: row.how === 'operator' ? null : row.givenBy,
    operator: row.how === 'operator' ? row.givenBy : null,
    how: row.how,
    source: sourceOf(row.how),
    // Access the operator gave rests on nobody (item 10).
    giver_holds: row.how === 'operator' ? true : giverHolds,
    since: row.updatedAt.toISOString(),
  };
}

/** A room the agent's bot is in, or one it has only through open access rows (a binding). */
interface ListedRoom extends RoomAccessRoomView {
  /** True when the agent's own bot is in the room (a presence row). */
  readonly present: boolean;
}

const roomKey = (r: { channelType: string; conversationId: string }): string => `${r.channelType}\u0000${r.conversationId}`;

/** The union of the rooms the bot is in and the rooms with open access rows. */
function listRooms(rooms: readonly RoomAccessRoomView[], open: readonly RoomAccessRow[]): ListedRoom[] {
  const out = new Map<string, ListedRoom>(rooms.map((room) => [roomKey(room), { ...room, present: true }]));
  for (const row of open) {
    if (out.has(roomKey(row))) continue;
    out.set(roomKey(row), {
      channelType: row.channelType,
      conversationId: row.conversationId,
      scopeId: row.scopeId,
      addedBy: null,
      roomAccess: null,
      present: false,
    });
  }
  return [...out.values()];
}

export function createOperatorAgentRoomAccessRouter(options: OperatorAgentRoomAccessRouterOptions): Router {
  const router = Router();

  function fail(res: Response, err: unknown): void {
    console.error('[room-access] operator route failed:', err instanceof Error ? err.message : err);
    res.status(500).json({ error: 'internal_error' });
  }

  async function agentOr404(req: Request, res: Response): Promise<AgentRow | undefined> {
    const store = options.getConfigStore();
    if (!store) {
      res.status(503).json({ error: 'multi_orchestrator_unavailable' });
      return undefined;
    }
    const slug = req.params['slug'];
    if (typeof slug !== 'string' || slug.length === 0) {
      res.status(400).json({ error: 'invalid_slug' });
      return undefined;
    }
    const agent = await store.getAgentBySlug(slug);
    if (!agent) {
      res.status(404).json({ error: 'not_found', slug });
      return undefined;
    }
    return agent;
  }

  /** The room named in the path, among the agent's rooms (bot present, or open access rows); otherwise 404. */
  async function roomOr404(req: Request, res: Response, agent: AgentRow): Promise<ListedRoom | undefined> {
    const channelType = req.params['channelType'];
    const conversationId = req.params['conversationId'];
    const [rooms, open] = await Promise.all([options.roomsOf(agent.id), options.openOf(agent.id)]);
    const room = listRooms(rooms, open).find(
      (candidate) => candidate.channelType === channelType && candidate.conversationId === conversationId,
    );
    if (!room) {
      res.status(404).json({ error: 'room_not_found' });
      return undefined;
    }
    return room;
  }

  router.get('/agents/:slug/room-access', async (req, res) => {
    try {
      const agent = await agentOr404(req, res);
      if (!agent) return;
      const [rooms, open] = await Promise.all([options.roomsOf(agent.id), options.openOf(agent.id)]);
      const holds = new Map<string, boolean>();
      const giverHolds = (row: RoomAccessRow): boolean => {
        const key = `${row.channelType}\u0000${row.givenBy}`;
        if (!holds.has(key)) holds.set(key, options.giverHolds?.(agent.id, row.channelType, row.givenBy) ?? true);
        return holds.get(key) ?? true;
      };
      res.json({
        rooms: listRooms(rooms, open).map((room) => {
          const rows = open.filter((row) => row.channelType === room.channelType && row.conversationId === room.conversationId);
          return {
            channel_type: room.channelType,
            conversation_id: room.conversationId,
            scope_id: room.scopeId,
            bot_present: room.present,
            sources: [...new Set(rows.map((row) => sourceOf(row.how)))].sort(),
            added_by: room.addedBy,
            last_invitation: room.roomAccess ? { ...resultView(room.roomAccess), at: room.roomAccess.at.toISOString() } : null,
            covered_count: rows.length,
            covered: rows.map((row) => coveredView(row, giverHolds(row))),
          };
        }),
      });
    } catch (err) {
      fail(res, err);
    }
  });

  router.delete('/agents/:slug/room-access/:channelType/:conversationId', async (req, res) => {
    try {
      const agent = await agentOr404(req, res);
      if (!agent) return;
      if (!options.roomAccess) {
        res.status(503).json({ error: 'room_access_unavailable' });
        return;
      }
      const room = await roomOr404(req, res, agent);
      if (!room) return;
      const ended = await options.roomAccess.revoke(
        { channelType: room.channelType, conversationId: room.conversationId, scopeId: room.scopeId ?? undefined },
        { id: agent.id, slug: agent.slug },
        auditActorFromRequest(req),
      );
      res.json({ ok: true, ended: ended.length });
    } catch (err) {
      fail(res, err);
    }
  });

  router.post('/agents/:slug/room-access/:channelType/:conversationId/refresh', async (req, res) => {
    try {
      const agent = await agentOr404(req, res);
      if (!agent) return;
      if (!options.roomAccess) {
        res.status(503).json({ error: 'room_access_unavailable' });
        return;
      }
      const operator = requestPrincipal(req);
      if (operator === undefined) {
        res.status(403).json({ error: 'operator_unknown' });
        return;
      }
      const room = await roomOr404(req, res, agent);
      if (!room) return;
      const place = { channelType: room.channelType, conversationId: room.conversationId, scopeId: room.scopeId ?? undefined };
      if (!room.present) {
        // Only a binding gives the agent here: drawing it again (item 12),
        // the roster read through the channel's default identity.
        const bound = await options.roomAccess.onBound(place, { id: agent.id, slug: agent.slug }, operator, auditActorFromRequest(req));
        res.status(bound.status === 'granted' ? 200 : 409).json({
          outcome: bound.status,
          detail: bound.detail ?? null,
          covered_count: bound.covered,
          not_covered_count: bound.notCovered,
          not_covered: [],
        });
        return;
      }
      const result = await options.roomAccess.refreshByOperator(place, { id: agent.id, slug: agent.slug }, operator, auditActorFromRequest(req));
      // A roster that is not complete covers nobody: the operator reads why.
      res.status(result.outcome === 'granted' ? 200 : 409).json(resultView(result));
    } catch (err) {
      fail(res, err);
    }
  });

  return router;
}
