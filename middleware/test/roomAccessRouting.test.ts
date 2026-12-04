/**
 * ADR-0389 items 6 and 7 — routing with room access. In the room an agent
 * was given to, a covered person addresses it like a person it is available
 * to; nowhere else. The access counts only while its giver may still use the
 * agent by its own availability, read on every turn.
 */

import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';

import type { AgentRow, ConfigSnapshot } from '../packages/harness-orchestrator/src/registry/configStore.js';
import { SnapshotRoutingView } from '../packages/harness-orchestrator/src/registry/routingView.js';
import {
  ManagementRouter,
  type RoomAccess,
  type RouteOutcome,
  type RouteRequest,
  type TeamRoomAccess,
} from '../packages/harness-orchestrator/src/routing/managementRouter.js';
import { RoomAccessIndex } from '../src/agentTeams/roomAccessIndex.js';
import type { RoomAccessRow } from '../src/agentTeams/roomAccessStore.js';

const NOW = new Date('2026-12-04T00:00:00Z');
const MARTA = 'user:marta@example.org';
const BOB = 'user:bob@example.org';
const CHAT = '19:group-chat@thread.v2';
const OTHER_CHAT = '19:other-chat@thread.v2';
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

/** Management serves Marta by its own availability; HR serves nobody. Both have a Teams bot. */
function snapshot(options: { management?: Partial<AgentRow>; principals?: readonly string[]; binding?: string } = {}): ConfigSnapshot {
  const agents = [agent('management', options.management), agent('hr')];
  return {
    agents,
    agentPlugins: [],
    channelBindings: options.binding ? [{ agentId: 'id-management', channelType: 'teams', channelKey: options.binding }] : [],
    availabilityPrincipals: (options.principals ?? [MARTA]).map((principal) => ({ agentId: 'id-management', principal })),
    channelIdentities: agents.map((a) => ({ agentId: a.id, channelType: 'teams', channelKey: `28:${a.slug}` })),
  } as unknown as ConfigSnapshot;
}

function row(overrides: Partial<RoomAccessRow> = {}): RoomAccessRow {
  return {
    channelType: 'teams',
    conversationId: CHAT,
    scopeId: null,
    agentId: 'id-management',
    principal: BOB,
    givenBy: MARTA,
    how: 'invited',
    createdAt: NOW,
    updatedAt: NOW,
    endedAt: null,
    endReason: null,
    ...overrides,
  };
}

async function indexOf(rows: readonly RoomAccessRow[]): Promise<RoomAccess> {
  const index = new RoomAccessIndex({ store: { listOpen: async () => rows } });
  await index.refresh();
  return (agentId, channelType, room, principal) => index.giversOf(agentId, channelType, room, principal);
}

function route(request: RouteRequest, roomAccess: RoomAccess, snap = snapshot(), teamRoomAccess?: TeamRoomAccess): RouteOutcome {
  return new ManagementRouter({
    view: new SnapshotRoutingView(snap),
    roomAccess,
    ...(teamRoomAccess ? { teamRoomAccess } : {}),
  }).route(request);
}

const toBot = (slug: string, principal: string | undefined, room?: RouteRequest['room']): RouteRequest => ({
  channelType: 'teams',
  channelKey: `28:${slug}`,
  ...(principal !== undefined ? { principal } : {}),
  ...(room ? { room } : {}),
});
const served = (outcome: RouteOutcome): string | undefined => (outcome.kind === 'agent' ? outcome.slug : undefined);
const refused = (outcome: RouteOutcome): string | undefined => (outcome.kind === 'notice' ? outcome.code : undefined);

describe('room access in routing (ADR-0389)', () => {
  it('a covered person addresses the agent in that room, and only there', async () => {
    const access = await indexOf([row()]);
    assert.equal(served(route(toBot('management', BOB, { conversationId: CHAT }), access)), 'management');
    // The principal is compared case-insensitively, as the routed turn carries it.
    assert.equal(served(route(toBot('management', 'user:Bob@Example.org', { conversationId: CHAT }), access)), 'management');
    // Another room, the person's own chat with the bot (no room stated), the web chat.
    assert.equal(refused(route(toBot('management', BOB, { conversationId: OTHER_CHAT }), access)), 'agent_not_available');
    assert.equal(refused(route(toBot('management', BOB), access)), 'agent_not_available');
    assert.equal(
      refused(route({ channelType: 'web', channelKey: CHAT, principal: BOB, explicitSlug: 'management' }, access)),
      'agent_not_available',
    );
    // Somebody else in the room is not covered.
    assert.equal(refused(route(toBot('management', 'user:carl@example.org', { conversationId: CHAT }), access)), 'agent_not_available');
  });

  it('an explicit address and a binding of the room count; a default entry never takes this path', async () => {
    const access = await indexOf([row()]);
    const explicit: RouteRequest = { channelType: 'teams', channelKey: CHAT, principal: BOB, explicitSlug: 'management' };
    assert.equal(served(route(explicit, access)), 'management');
    // ADR-0389 item 12 — a binding of that room takes the room access path.
    const inChat: RouteRequest = { channelType: 'teams', channelKey: CHAT, principal: BOB };
    assert.equal(served(route(inChat, access, snapshot({ binding: CHAT }))), 'management');
    const def = { ...snapshot(), defaultEntries: [{ principal: null, channelType: null, agentId: 'id-management' }] } as unknown as ConfigSnapshot;
    const outcome = route(inChat, access, def);
    assert.ok(outcome.kind === 'notice' && outcome.match === 'default', JSON.stringify(outcome));
    assert.equal(refused(outcome), 'agent_not_available');
  });

  it('a binding\'s access counts only while the binding names the agent (ADR-0389 item 12)', async () => {
    const access = await indexOf([row({ how: 'bound', givenBy: MARTA })]);
    const inChat: RouteRequest = { channelType: 'teams', channelKey: CHAT, principal: BOB };
    assert.equal(served(route(inChat, access, snapshot({ binding: CHAT }))), 'management');
    // The binding is gone: closed, also for the agent's own bot in that room.
    assert.equal(refused(route(toBot('management', BOB, { conversationId: CHAT }), access)), 'agent_not_available');
    // The binding rests on the operator who drew it.
    assert.equal(refused(route(inChat, access, snapshot({ binding: CHAT, principals: [] }))), 'agent_not_available');
  });

  it('a Teams team is one room with all its channels', async () => {
    const access = await indexOf([row({ conversationId: '19:general@thread.tacv2', scopeId: TEAM })]);
    assert.equal(served(route(toBot('management', BOB, { conversationId: '19:other@thread.tacv2', scopeId: TEAM }), access)), 'management');
    assert.equal(refused(route(toBot('management', BOB, { conversationId: '19:other@thread.tacv2' }), access)), 'agent_not_available');
  });

  it('rests on the giver: taken from the giver it closes at once, given back it opens again', async () => {
    const access = await indexOf([row()]);
    const inRoom = toBot('management', BOB, { conversationId: CHAT });
    assert.equal(served(route(inRoom, access, snapshot({ principals: [MARTA] }))), 'management');
    assert.equal(refused(route(inRoom, access, snapshot({ principals: [] }))), 'agent_not_available');
    assert.equal(served(route(inRoom, access, snapshot({ principals: [MARTA] }))), 'management');
  });

  it('access the operator gave rests on nobody', async () => {
    const access = await indexOf([row({ how: 'operator', givenBy: 'user:olga@example.org' })]);
    assert.equal(served(route(toBot('management', BOB, { conversationId: CHAT }), access, snapshot({ principals: [] }))), 'management');
  });

  it('the agent\'s own conditions stay: enabled, the channel', async () => {
    const access = await indexOf([row()]);
    const inRoom = toBot('management', BOB, { conversationId: CHAT });
    assert.equal(refused(route(inRoom, access, snapshot({ management: { status: 'disabled' } }))), 'agent_disabled');
    assert.equal(refused(route(inRoom, access, snapshot({ management: { availableChannels: ['slack'] } }))), 'agent_not_available');
  });

  it('no chain: a giver who has the agent only through a room gives nothing', async () => {
    // Bob has management in CHAT only; he "gave" it to Carl in OTHER_CHAT.
    const access = await indexOf([row(), row({ conversationId: OTHER_CHAT, principal: 'user:carl@example.org', givenBy: BOB })]);
    assert.equal(
      refused(route(toBot('management', 'user:carl@example.org', { conversationId: OTHER_CHAT }), access)),
      'agent_not_available',
    );
  });

  it('ADR-0386 item 8: a member that came along may be addressed by a person who has the lead through this room', async () => {
    const access = await indexOf([row()]);
    const hrCameAlong: TeamRoomAccess = (agentId, _type, room) =>
      agentId === 'id-hr' && room.conversationId === CHAT ? ['id-management'] : [];
    assert.equal(served(route(toBot('hr', BOB, { conversationId: CHAT }), access, snapshot(), hrCameAlong)), 'hr');
    assert.equal(refused(route(toBot('hr', BOB, { conversationId: OTHER_CHAT }), access, snapshot(), hrCameAlong)), 'agent_not_available');
  });

  it('fails closed when the index could not be read', async () => {
    const index = new RoomAccessIndex({
      store: {
        listOpen: async () => {
          throw new Error('db down');
        },
      },
    });
    await index.refresh();
    const access: RoomAccess = (agentId, channelType, room, principal) => index.giversOf(agentId, channelType, room, principal);
    assert.equal(refused(route(toBot('management', BOB, { conversationId: CHAT }), access)), 'agent_not_available');
  });
});
