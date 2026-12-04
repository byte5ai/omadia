/**
 * ADR-0389 item 10 — operator API for room access. Mounted beside
 * `/api/v1/operator/agents` (same auth gate):
 *
 *   GET    /api/v1/operator/agents/:slug/room-access
 *          the rooms the agent's own bot is in: outcome of the last invitation,
 *          who added it, the people covered (with giver and how) and not covered
 *   DELETE /api/v1/operator/agents/:slug/room-access/:channelType/:conversationId
 *          take the access back for everyone there; it stays off until the next invitation
 *   POST   /api/v1/operator/agents/:slug/room-access/:channelType/:conversationId/refresh
 *          read the roster now and cover the people on it, the operator as the giver
 *
 * Every change is audited as `agent.room_access` with the operator as actor.
 */

import { Router, type Request, type Response } from 'express';

import type { AgentRow, ConfigStore } from '@idaria/orchestrator';

import { auditActorFromRequest } from '../auth/adminAuditLog.js';
import type { RoomAccess } from '../agentTeams/roomAccess.js';
import type { RoomAccessResult, RoomAccessRoomView, RoomAccessRow } from '../agentTeams/roomAccessStore.js';
import { requestPrincipal } from './managementLayer.js';

export interface OperatorAgentRoomAccessRouterOptions {
  readonly getConfigStore: () => Pick<ConfigStore, 'getAgentBySlug'> | undefined;
  readonly roomAccess: Pick<RoomAccess, 'revoke' | 'refreshByOperator'> | undefined;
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

function coveredView(row: RoomAccessRow): Record<string, unknown> {
  return {
    principal: row.principal,
    given_by: row.how === 'operator' ? null : row.givenBy,
    operator: row.how === 'operator' ? row.givenBy : null,
    how: row.how,
    since: row.updatedAt.toISOString(),
  };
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

  /** The room named in the path, among the rooms the agent's bot is in; otherwise 404. */
  async function roomOr404(req: Request, res: Response, agent: AgentRow): Promise<RoomAccessRoomView | undefined> {
    const channelType = req.params['channelType'];
    const conversationId = req.params['conversationId'];
    const room = (await options.roomsOf(agent.id)).find(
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
      res.json({
        rooms: rooms.map((room) => ({
          channel_type: room.channelType,
          conversation_id: room.conversationId,
          scope_id: room.scopeId,
          added_by: room.addedBy,
          last_invitation: room.roomAccess ? { ...resultView(room.roomAccess), at: room.roomAccess.at.toISOString() } : null,
          covered: open
            .filter((row) => row.channelType === room.channelType && row.conversationId === room.conversationId)
            .map(coveredView),
        })),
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
      const result = await options.roomAccess.refreshByOperator(
        { channelType: room.channelType, conversationId: room.conversationId, scopeId: room.scopeId ?? undefined },
        { id: agent.id, slug: agent.slug },
        operator,
        auditActorFromRequest(req),
      );
      // A roster that is not complete covers nobody: the operator reads why.
      res.status(result.outcome === 'granted' ? 200 : 409).json(resultView(result));
    } catch (err) {
      fail(res, err);
    }
  });

  return router;
}
