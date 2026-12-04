/**
 * ADR-0389 item 10 — the operator's room access routes: the list, taking the
 * access back, and covering the roster of now with the operator as giver.
 */

import { strict as assert } from 'node:assert';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';

import express from 'express';

import type { AgentRow } from '@idaria/orchestrator';

import type { RoomAccessPlaceRef } from '../src/agentTeams/roomAccess.js';
import type { RoomAccessResult, RoomAccessRoomView, RoomAccessRow } from '../src/agentTeams/roomAccessStore.js';
import { createOperatorAgentRoomAccessRouter } from '../src/routes/operatorAgentRoomAccess.js';

const CHAT = '19:chat@thread.v2';
const BOUND_CHAT = '19:bound@thread.v2';
const NOW = new Date('2026-12-04T10:00:00Z');

const management = { id: 'id-management', slug: 'management' } as AgentRow;

const ROOM: RoomAccessRoomView = {
  channelType: 'teams',
  conversationId: CHAT,
  scopeId: null,
  addedBy: 'user:marta@example.org',
  roomAccess: {
    outcome: 'granted',
    detail: null,
    covered: 2,
    notCovered: 1,
    uncovered: [{ principal: null, name: 'dora', reason: 'no_email' }],
    at: NOW,
  },
};

const row = (principal: string, how: RoomAccessRow['how'], givenBy: string): RoomAccessRow => ({
  channelType: 'teams',
  conversationId: CHAT,
  scopeId: null,
  agentId: 'id-management',
  principal,
  givenBy,
  how,
  createdAt: NOW,
  updatedAt: NOW,
  endedAt: null,
  endReason: null,
});

describe('operator room access routes (ADR-0389 item 10)', () => {
  let server: Server;
  let base: string;
  const revoked: RoomAccessPlaceRef[] = [];
  const refreshed: Array<{ place: RoomAccessPlaceRef; operator: string }> = [];
  const redrawn: RoomAccessPlaceRef[] = [];
  let refreshResult: RoomAccessResult = { outcome: 'granted', detail: null, covered: 3, notCovered: 0, uncovered: [] };

  before(async () => {
    const app = express();
    app.use((req, _res, next) => {
      (req as unknown as { session: unknown }).session = { email: 'olga@example.org' };
      next();
    });
    app.use(
      '/api/v1/operator',
      createOperatorAgentRoomAccessRouter({
        getConfigStore: () => ({ getAgentBySlug: async (slug: string) => (slug === 'management' ? management : null) }) as never,
        roomAccess: {
          revoke: async (place) => {
            revoked.push(place);
            return [row('user:bob@example.org', 'invited', 'user:marta@example.org')];
          },
          refreshByOperator: async (place, _agent, operator) => {
            refreshed.push({ place, operator });
            return refreshResult;
          },
          onBound: async (place) => {
            redrawn.push(place);
            return { status: 'granted', covered: 4, notCovered: 0 };
          },
        },
        roomsOf: async () => [ROOM],
        openOf: async () => [
          row('user:bob@example.org', 'invited', 'user:marta@example.org'),
          row('user:carl@example.org', 'operator', 'user:olga@example.org'),
          // The same person through the binding of another room the bot is not in.
          { ...row('user:bob@example.org', 'bound', 'user:peter@example.org'), conversationId: BOUND_CHAT },
        ],
        // Peter drew the binding and has lost the agent since: that access rests.
        giverHolds: (_agentId, _type, principal) => principal !== 'user:peter@example.org',
      }),
    );
    server = await new Promise<Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/api/v1/operator`;
  });

  after(() => {
    server.close();
  });

  const roomPath = `/agents/management/room-access/teams/${encodeURIComponent(CHAT)}`;

  it('lists the rooms, the last invitation, and who is covered by whom', async () => {
    const res = await fetch(`${base}/agents/management/room-access`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { rooms: Array<Record<string, unknown>> };
    assert.deepEqual(body.rooms[0], {
      channel_type: 'teams',
      conversation_id: CHAT,
      scope_id: null,
      bot_present: true,
      sources: ['invitation'],
      added_by: 'user:marta@example.org',
      last_invitation: {
        outcome: 'granted',
        detail: null,
        covered_count: 2,
        not_covered_count: 1,
        not_covered: [{ principal: null, name: 'dora', reason: 'no_email' }],
        at: NOW.toISOString(),
      },
      covered_count: 2,
      covered: [
        {
          principal: 'user:bob@example.org',
          given_by: 'user:marta@example.org',
          operator: null,
          how: 'invited',
          source: 'invitation',
          giver_holds: true,
          since: NOW.toISOString(),
        },
        {
          principal: 'user:carl@example.org',
          given_by: null,
          operator: 'user:olga@example.org',
          how: 'operator',
          source: 'invitation',
          giver_holds: true,
          since: NOW.toISOString(),
        },
      ],
    });
    // A room the agent has only through a binding is listed too.
    assert.deepEqual(body.rooms[1], {
      channel_type: 'teams',
      conversation_id: BOUND_CHAT,
      scope_id: null,
      bot_present: false,
      sources: ['binding'],
      added_by: null,
      last_invitation: null,
      covered_count: 1,
      covered: [
        {
          principal: 'user:bob@example.org',
          given_by: 'user:peter@example.org',
          operator: null,
          how: 'bound',
          source: 'binding',
          giver_holds: false,
          since: NOW.toISOString(),
        },
      ],
    });
  });

  it('a room the agent has only through a binding can be taken back and refreshed', async () => {
    const path = `/agents/management/room-access/teams/${encodeURIComponent(BOUND_CHAT)}`;
    const del = await fetch(`${base}${path}`, { method: 'DELETE' });
    assert.equal(del.status, 200);
    assert.equal(revoked.at(-1)?.conversationId, BOUND_CHAT);
    const res = await fetch(`${base}${path}/refresh`, { method: 'POST' });
    assert.equal(res.status, 200);
    assert.equal(redrawn.at(-1)?.conversationId, BOUND_CHAT, 'the binding is drawn again');
    assert.equal(((await res.json()) as { covered_count: number }).covered_count, 4);
  });

  it('404 for an unknown agent or a room its bot is not in', async () => {
    assert.equal((await fetch(`${base}/agents/nobody/room-access`)).status, 404);
    const res = await fetch(`${base}/agents/management/room-access/teams/${encodeURIComponent('19:else@thread.v2')}`, { method: 'DELETE' });
    assert.equal(res.status, 404);
  });

  it('DELETE takes the access back for the room', async () => {
    const res = await fetch(`${base}${roomPath}`, { method: 'DELETE' });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, ended: 1 });
    assert.deepEqual(revoked.at(-1), { channelType: 'teams', conversationId: CHAT, scopeId: undefined });
  });

  it('POST refresh covers the roster of now with the signed-in operator as giver', async () => {
    refreshResult = { outcome: 'granted', detail: null, covered: 3, notCovered: 0, uncovered: [] };
    const ok = await fetch(`${base}${roomPath}/refresh`, { method: 'POST' });
    assert.equal(ok.status, 200);
    assert.equal(refreshed.at(-1)?.operator, 'user:olga@example.org');
    refreshResult = { outcome: 'roster_unavailable', detail: 'the roster is partial', covered: 0, notCovered: 0, uncovered: [] };
    const refused = await fetch(`${base}${roomPath}/refresh`, { method: 'POST' });
    assert.equal(refused.status, 409);
    assert.equal(((await refused.json()) as { outcome: string }).outcome, 'roster_unavailable');
  });
});
