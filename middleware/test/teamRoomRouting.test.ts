/**
 * ADR-0386 — the coupled room. A member that came along with its lead into a
 * room may be addressed there by whoever may use that lead; everywhere else
 * the member's own availability decides (ADR-0012 item 4). The router knows
 * no team: it asks one question about a room and checks the lead it is given
 * like any agent.
 */

import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';

import type { AgentRow, ConfigSnapshot } from '../packages/harness-orchestrator/src/registry/configStore.js';
import { SnapshotRoutingView } from '../packages/harness-orchestrator/src/registry/routingView.js';
import {
  ManagementRouter,
  type RouteOutcome,
  type RouteRequest,
  type TeamRoomAccess,
} from '../packages/harness-orchestrator/src/routing/managementRouter.js';
import { CoupledRooms } from '../src/agentTeams/coupledRooms.js';
import type { TeamInviteRecord } from '../src/agentTeams/agentTeamStore.js';

const NOW = new Date('2026-12-04T00:00:00Z');
const MARTA = 'user:marta@example.org';
const BOB = 'user:bob@example.org';
const TEAM = 'team-test';

function agent(slug: string, overrides: Partial<AgentRow> = {}): AgentRow {
  return {
    id: `id-${slug}`,
    slug,
    name: slug,
    description: null,
    privacyProfile: 'default',
    status: 'enabled',
    availableToEveryone: false,
    availableChannels: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

/** Management serves Marta. HR and accounting serve nobody themselves. Each has a bot on Teams. */
function snapshot(overrides: { management?: Partial<AgentRow>; hr?: Partial<AgentRow> } = {}): ConfigSnapshot {
  const agents = [agent('management', overrides.management), agent('hr', overrides.hr), agent('accounting')];
  return {
    agents,
    agentPlugins: [],
    channelBindings: [],
    availabilityPrincipals: [{ agentId: 'id-management', principal: MARTA }],
    channelIdentities: agents.map((a) => ({ agentId: a.id, channelType: 'teams', channelKey: `28:${a.slug}` })),
  } as unknown as ConfigSnapshot;
}

/** HR came along with management into the team `TEAM`. */
const HR_IN_TEAM: TeamRoomAccess = (agentId, channelType, room) =>
  agentId === 'id-hr' && channelType === 'teams' && room.scopeId === TEAM ? ['id-management'] : [];

function route(request: RouteRequest, access: TeamRoomAccess | undefined = HR_IN_TEAM, snap = snapshot()): RouteOutcome {
  return new ManagementRouter({
    view: new SnapshotRoutingView(snap),
    ...(access ? { teamRoomAccess: access } : {}),
  }).route(request);
}

const toHrBot = (principal: string | undefined, room?: RouteRequest['room']): RouteRequest => ({
  channelType: 'teams',
  channelKey: '28:hr',
  ...(principal !== undefined ? { principal } : {}),
  ...(room ? { room } : {}),
});
const served = (outcome: RouteOutcome): string | undefined => (outcome.kind === 'agent' ? outcome.slug : undefined);
const refused = (outcome: RouteOutcome): string | undefined => (outcome.kind === 'notice' ? outcome.code : undefined);
const IN_TEAM = { conversationId: '19:channel@thread.tacv2', scopeId: TEAM };

describe('the coupled room (ADR-0386)', () => {
  it('in the room, who may use the lead may address the member directly', () => {
    assert.equal(served(route(toHrBot(MARTA, IN_TEAM))), 'hr');
    // Any channel of the team is the room: another conversation, the same scope.
    assert.equal(served(route(toHrBot(MARTA, { conversationId: '19:other@thread.tacv2', scopeId: TEAM }))), 'hr');
  });

  it('who may not use the lead is refused, with the ordinary notice', () => {
    const outcome = route(toHrBot(BOB, IN_TEAM));
    assert.equal(refused(outcome), 'agent_not_available');
    assert.equal(outcome.kind === 'notice' ? outcome.agent?.slug : undefined, 'hr');
    assert.equal(refused(route(toHrBot(undefined, IN_TEAM))), 'agent_not_available', 'nobody named');
  });

  it('outside the room the member\'s own availability decides', () => {
    // A one-to-one chat with the member's bot, another team, no room stated.
    for (const room of [{ conversationId: 'a:1on1' }, { conversationId: '19:x@thread.tacv2', scopeId: 'another-team' }, undefined]) {
      assert.equal(refused(route(toHrBot(MARTA, room))), 'agent_not_available', JSON.stringify(room));
    }
    // Another channel type with the same ids.
    assert.equal(
      refused(route({ channelType: 'slack', channelKey: 'c', explicitSlug: 'hr', principal: MARTA, room: IN_TEAM })),
      'agent_not_available',
    );
    // The web chat: an explicit address, no room of a lead.
    assert.equal(
      refused(route({ channelType: 'web', channelKey: 'web-conversation', explicitSlug: 'hr', principal: MARTA })),
      'agent_not_available',
    );
  });

  it('a member that did not come along is not reached, lead or not', () => {
    assert.equal(
      refused(route({ channelType: 'teams', channelKey: '28:accounting', principal: MARTA, room: IN_TEAM })),
      'agent_not_available',
    );
  });

  it('without the installed question there is no exception', () => {
    const outcome = new ManagementRouter({ view: new SnapshotRoutingView(snapshot()) }).route(toHrBot(MARTA, IN_TEAM));
    assert.equal(refused(outcome), 'agent_not_available');
  });

  it('the lead is checked like any agent: disabled, deleted from the view, or limited to other channels', () => {
    assert.equal(
      refused(route(toHrBot(MARTA, IN_TEAM), HR_IN_TEAM, snapshot({ management: { status: 'disabled' } }))),
      'agent_not_available',
    );
    assert.equal(
      refused(route(toHrBot(MARTA, IN_TEAM), HR_IN_TEAM, snapshot({ management: { availableChannels: ['web'] } }))),
      'agent_not_available',
    );
    assert.equal(
      refused(route(toHrBot(MARTA, IN_TEAM), () => ['id-nobody'])),
      'agent_not_available',
      'a lead the view does not hold',
    );
  });

  it('the member itself still has to be in service', () => {
    assert.equal(
      refused(route(toHrBot(MARTA, IN_TEAM), HR_IN_TEAM, snapshot({ hr: { status: 'disabled' } }))),
      'agent_disabled',
    );
  });

  it('an explicit address in a conversation uses that conversation as the room', () => {
    const inChat: TeamRoomAccess = (agentId, _type, room) =>
      agentId === 'id-hr' && room.conversationId === 'chat-1' ? ['id-management'] : [];
    const request = { channelType: 'teams', channelKey: 'chat-1', explicitSlug: 'hr' };
    assert.equal(served(route({ ...request, principal: MARTA }, inChat)), 'hr');
    assert.equal(refused(route({ ...request, principal: BOB }, inChat)), 'agent_not_available');
    assert.equal(refused(route({ ...request, channelKey: 'chat-2', principal: MARTA }, inChat)), 'agent_not_available');
  });

  it('a binding or a default entry never borrows a lead\'s availability', () => {
    const snap = {
      ...snapshot(),
      channelBindings: [{ agentId: 'id-hr', channelType: 'teams', channelKey: 'chat-1' }],
    } as unknown as ConfigSnapshot;
    const everywhere: TeamRoomAccess = () => ['id-management'];
    assert.equal(
      refused(route({ channelType: 'teams', channelKey: 'chat-1', principal: MARTA }, everywhere, snap)),
      'agent_not_available',
    );
  });
});

describe('the index of coupled rooms', () => {
  function record(overrides: Partial<TeamInviteRecord>): TeamInviteRecord {
    return {
      channelType: 'teams',
      conversationId: '19:general@thread.tacv2',
      scopeId: TEAM,
      leadAgentId: 'id-management',
      memberAgentId: 'id-hr',
      status: 'invited',
      detail: null,
      inviteUrl: null,
      invitedBy: null,
      broughtByKernel: true,
      createdAt: NOW,
      updatedAt: NOW,
      ...overrides,
    };
  }

  it('answers by the scope where the platform named one, else by the conversation', async () => {
    const rooms = new CoupledRooms({
      store: {
        listCoupledRooms: async () => [
          record({}),
          record({ channelType: 'slack', conversationId: 'C1', scopeId: null, memberAgentId: 'id-accounting' }),
        ],
      },
    });
    await rooms.refresh();
    assert.deepEqual(rooms.leadsOf('teams', { scopeId: TEAM, conversationId: '19:other@thread.tacv2' }, 'id-hr'), ['id-management']);
    assert.deepEqual(rooms.leadsOf('teams', { conversationId: '19:general@thread.tacv2' }, 'id-hr'), [], 'the conversation of a team is not the room');
    assert.deepEqual(rooms.leadsOf('teams', { scopeId: 'another-team' }, 'id-hr'), []);
    assert.deepEqual(rooms.leadsOf('teams', { scopeId: TEAM }, 'id-accounting'), []);
    assert.deepEqual(rooms.leadsOf('slack', { conversationId: 'C1' }, 'id-accounting'), ['id-management']);
    assert.deepEqual(rooms.leadsOf('slack', {}, 'id-accounting'), []);
  });

  it('follows the store: an ended room is gone with the next reload', async () => {
    let rows = [record({})];
    const rooms = new CoupledRooms({ store: { listCoupledRooms: async () => rows } });
    await rooms.refresh();
    assert.equal(rooms.leadsOf('teams', { scopeId: TEAM }, 'id-hr').length, 1);
    rows = [];
    await rooms.refresh();
    assert.deepEqual(rooms.leadsOf('teams', { scopeId: TEAM }, 'id-hr'), []);
  });

  it('lets nobody in when the store cannot be read, and says so once', async () => {
    let fail = false;
    const logs: string[] = [];
    const rooms = new CoupledRooms({
      store: {
        listCoupledRooms: async () => {
          if (fail) throw new Error('db down');
          return [record({})];
        },
      },
      log: (m) => logs.push(m),
    });
    await rooms.refresh();
    fail = true;
    await rooms.refresh();
    await rooms.refresh();
    assert.deepEqual(rooms.leadsOf('teams', { scopeId: TEAM }, 'id-hr'), []);
    assert.equal(logs.filter((line) => line.includes('could not load')).length, 1);
  });

  it('after a start without a database it retries at once until the first load, then keeps the interval', async () => {
    let attempts = 0;
    const rooms = new CoupledRooms({
      store: {
        listCoupledRooms: async () => {
          attempts += 1;
          if (attempts < 3) throw new Error('agent team store: no database');
          return [record({})];
        },
      },
      bootRetryMs: 5,
      refreshMs: 60_000,
    });
    const stop = rooms.start();
    try {
      await new Promise((resolve) => setTimeout(resolve, 80));
      assert.equal(attempts, 3, 'two failures, one load, then the long interval');
      assert.equal(rooms.leadsOf('teams', { scopeId: TEAM }, 'id-hr').length, 1);
    } finally {
      stop();
    }
  });
});
