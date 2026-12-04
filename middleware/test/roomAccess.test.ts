/**
 * ADR-0389 — inviting an agent into a room lets the people in that room use
 * it there. Driven through the co-invitation's event handling (the one place
 * that identifies the inviter) and checked through the real index and router.
 * Every fail-closed case on its own.
 */

import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';

import type {
  BotAddedEvent,
  ChannelUserRef,
  ConversationParticipant,
  ConversationRoster,
  MembersAddedEvent,
  MembersRemovedEvent,
} from '@idaria/channel-sdk';

import {
  ManagementRouter,
  type RouteRoom,
  type RoutingAgentRecord,
  type RoutingView,
} from '../packages/harness-orchestrator/src/routing/managementRouter.js';
import type { AuditEntryInput } from '../src/auth/adminAuditLog.js';
import type { AgentRoomPresence, TeamInviteRecord } from '../src/agentTeams/agentTeamStore.js';
import { RoomAccess } from '../src/agentTeams/roomAccess.js';
import { RoomAccessIndex } from '../src/agentTeams/roomAccessIndex.js';
import { sourceOf, type RoomAccessResult, type RoomAccessRow, type RoomAccessStore, type RoomAccessUncovered } from '../src/agentTeams/roomAccessStore.js';
import { TeamCoInvite, type TeamCoInviteDeps } from '../src/agentTeams/teamCoInvite.js';

const CHANNEL = 'teams';
const CHAT = '19:chat@thread.v2';
const OTHER_CHAT = '19:other@thread.v2';
const MARTA = 'user:marta@example.org';
const BOB = 'user:bob@example.org';
const CARL = 'user:carl@example.org';
const OLGA = 'user:olga@example.org';

const person = (name: string, email?: string): ConversationParticipant => ({
  userRef: { kind: 'teams-aad', id: `oid-${name}`, displayName: name, ...(email ? { email } : {}) },
});
const ref = (name: string, email?: string): ChannelUserRef => ({
  kind: 'teams-aad',
  id: `oid-${name}`,
  displayName: name,
  ...(email ? { email } : {}),
});
const complete = (participants: readonly ConversationParticipant[]): ConversationRoster => ({
  conversationType: 'group',
  participants,
  partial: false,
  status: 'complete',
});
const MARTA_P = person('marta', 'marta@example.org');
const BOB_P = person('bob', 'Bob@Example.org');
const CARL_P = person('carl', 'carl@example.org');
const MGMT_BOT_P: ConversationParticipant = { userRef: { kind: 'teams-aad', id: 'bot:mgmt' }, isBot: true };

type RosterAnswer = ConversationRoster | 'throws' | 'hangs' | undefined;

interface World {
  /** Who may use which agent by its own availability; `everyone` = all. */
  readonly availability: Map<string, Set<string> | 'everyone'>;
  /** The roster each conversation answers with. */
  readonly rosters: Map<string, RosterAnswer>;
  /** lead → members (for the co-invitation of a team). */
  readonly teams?: ReadonlyArray<readonly [string, string]>;
  /** Teams-AAD id → e-mail, the Entra directory. */
  readonly directory?: Readonly<Record<string, string>>;
  /** The operator who asked the kernel for an install: `agent>room` → principal. */
  readonly operatorInstalls?: Record<string, string>;
  /** conversation → the agent it is bound to (ADR-0389 item 12). */
  readonly bindings?: Map<string, string>;
  /** Conversations the agent's own bot is NOT in: its own roster read answers nothing there. */
  readonly botAbsentFrom?: ReadonlySet<string>;
}

const BOTS: Record<string, string> = { management: 'bot:mgmt', hr: 'bot:hr' };

function setup(world: World) {
  // ── the room access record ───────────────────────────────────────────
  const rows = new Map<string, RoomAccessRow>();
  let coverCalls = 0;
  const keyOf = (r: Pick<RoomAccessRow, 'channelType' | 'conversationId' | 'agentId' | 'principal' | 'how'>): string =>
    `${r.channelType}|${r.conversationId}|${r.agentId}|${r.principal}|${sourceOf(r.how)}`;
  const inPlace = (r: RoomAccessRow, place: { channelType: string; rooms: readonly string[] }): boolean =>
    r.channelType === place.channelType && (place.rooms.includes(r.conversationId) || (r.scopeId !== null && place.rooms.includes(r.scopeId)));
  const store: Pick<RoomAccessStore, 'openIn' | 'cover' | 'endIn' | 'endOfAgent' | 'listOpen'> = {
    listOpen: async () => [...rows.values()].filter((r) => r.endedAt === null),
    openIn: async (place, agentId) =>
      [...rows.values()].filter((r) => r.endedAt === null && inPlace(r, place) && (agentId === undefined || r.agentId === agentId)),
    cover: async (inputs) => {
      coverCalls += 1;
      return inputs.map((input) => {
        const next: RoomAccessRow = {
          ...input,
          createdAt: new Date(0),
          updatedAt: new Date(0),
          endedAt: null,
          endReason: null,
        };
        rows.set(keyOf(next), next);
        return next;
      });
    },
    endIn: async (place, agentId, reason, principals, source) => {
      const ended: RoomAccessRow[] = [];
      for (const [key, r] of rows) {
        if (r.endedAt !== null || !inPlace(r, place)) continue;
        if (source !== undefined && sourceOf(r.how) !== source) continue;
        if (agentId !== undefined && r.agentId !== agentId) continue;
        if (principals !== undefined && !principals.includes(r.principal)) continue;
        const next = { ...r, endedAt: new Date(1), endReason: reason };
        rows.set(key, next);
        ended.push(next);
      }
      return ended;
    },
    endOfAgent: async (agentId, reason) => {
      const ended: RoomAccessRow[] = [];
      for (const [key, r] of rows) {
        if (r.endedAt !== null || r.agentId !== agentId) continue;
        const next = { ...r, endedAt: new Date(1), endReason: reason };
        rows.set(key, next);
        ended.push(next);
      }
      return ended;
    },
  };
  // ── the presence of the agents' own bots ─────────────────────────────
  const presences = new Map<string, AgentRoomPresence & { result?: RoomAccessResult; uncovered: RoomAccessUncovered[] }>();
  const audits: AuditEntryInput[] = [];
  const rosterAsks: Array<{ conversationId: string; asChannelKey?: string; fresh?: boolean }> = [];
  const index = new RoomAccessIndex({ store });
  const access = new RoomAccess({
    store,
    presence: {
      note: async (_type, conversationId, agentId, result) => {
        const p = presences.get(`${conversationId}>${agentId}`);
        if (p) presences.set(`${conversationId}>${agentId}`, { ...p, result, uncovered: [...result.uncovered] });
      },
      noteUncovered: async (_type, rooms, agentId, people) => {
        for (const [key, p] of presences) {
          if (p.agentId !== agentId || !rooms.includes(p.conversationId)) continue;
          presences.set(key, { ...p, uncovered: [...p.uncovered, ...people] });
        }
      },
      presentIn: async (_type, rooms) =>
        [...presences.values()]
          .filter((p) => rooms.includes(p.conversationId))
          .map((p) => ({ agentId: p.agentId, conversationId: p.conversationId, outcome: p.result?.outcome ?? null })),
    },
    getRoster: async (_type, conversationId, opts) => {
      rosterAsks.push({ conversationId, ...opts });
      if (opts.asChannelKey !== undefined && world.botAbsentFrom?.has(conversationId)) return undefined;
      const answer = world.rosters.get(conversationId);
      if (answer === 'throws') throw new Error('graph down');
      if (answer === 'hangs') return new Promise<ConversationRoster | undefined>(() => undefined);
      return answer;
    },
    agentById: (id) => (BOTS[id] ? { id, slug: id } : undefined),
    ownChannelKey: (slug) => BOTS[slug],
    identityOwnerFor: (_type, key) => Object.entries(BOTS).find(([, bot]) => bot === key)?.[0],
    mayGive: (agentId, sender) => {
      const allowed = world.availability.get(agentId);
      return allowed === 'everyone' || (allowed?.has(sender.principal) ?? false);
    },
    onChanged: () => index.refresh(),
    audit: async (entry) => {
      audits.push(entry);
    },
    rosterTimeoutMs: 30,
  });
  // ── the co-invitation, which identifies the inviter ──────────────────
  const invites = new Map<string, TeamInviteRecord>();
  const teamStore: TeamCoInviteDeps['store'] = {
    membersOf: async (lead) =>
      (world.teams ?? [])
        .filter(([l]) => l === lead)
        .map(([l, m]) => ({ leadAgentId: l, memberAgentId: m, createdBy: 'op', createdAt: new Date(0) })),
    invitesIn: async () => [...invites.values()],
    invitesOfLead: async (lead) => [...invites.values()].filter((r) => r.leadAgentId === lead),
    recordInvite: async (input) => {
      const record: TeamInviteRecord = { ...input, removalPending: false, createdAt: new Date(0), updatedAt: new Date(Date.now()) };
      invites.set(`${input.leadAgentId}>${input.memberAgentId}`, record);
      return record;
    },
    endInRoom: async () => [],
    endOfAgent: async () => [],
    endOfPair: async () => [],
    noteOnInvite: async () => undefined,
    settledOfMember: async () => [],
    notePresence: async (p) => {
      presences.set(`${p.conversationId}>${p.agentId}`, { ...p, uncovered: [] });
    },
    presenceOf: async (agentId) => [...presences.values()].filter((p) => p.agentId === agentId),
    endPresence: async (agentId, room) => {
      for (const [key, p] of presences) {
        if (p.agentId !== agentId) continue;
        if (room && !room.rooms.includes(p.conversationId)) continue;
        presences.delete(key);
      }
    },
    pendingRemovals: async () => [],
  };
  const coInvite = new TeamCoInvite({
    store: teamStore,
    identityOwnerFor: (_type, key) => Object.entries(BOTS).find(([, bot]) => bot === key)?.[0],
    agentById: (id) => (BOTS[id] ? { id, slug: id } : undefined),
    ownChannelKey: (slug) => BOTS[slug],
    isAvailableTo: (agentId, sender) => {
      const allowed = world.availability.get(agentId);
      return allowed === 'everyone' || (sender.principal !== undefined && (allowed?.has(sender.principal) ?? false));
    },
    isInService: () => true,
    providerFor: () => ({ channelType: CHANNEL, invite: async () => ({ status: 'invited' }) }),
    emailOfChannelUser: async (_type, user) => world.directory?.[user.id],
    operatorWhoInstalled: (agentId, _type, roomIds) => {
      for (const room of roomIds) {
        const principal = world.operatorInstalls?.[`${agentId}>${room}`];
        if (principal !== undefined) return principal;
      }
      return undefined;
    },
    roomAccess: access,
    inviteTimeoutMs: 50,
  });
  // ── the router, asking the index ─────────────────────────────────────
  const recordOf = (id: string): RoutingAgentRecord | undefined => {
    if (!BOTS[id]) return undefined;
    const allowed = world.availability.get(id);
    return {
      id,
      slug: id,
      displayName: id,
      status: 'enabled',
      deleted: false,
      availableToEveryone: allowed === 'everyone',
      availableChannels: null,
      availablePrincipals: allowed === 'everyone' || !allowed ? [] : [...allowed],
      bindable: true,
      defaultable: true,
    };
  };
  const view: RoutingView = {
    agentById: recordOf,
    agentBySlug: recordOf,
    identityOwner: (_type, key) => Object.entries(BOTS).find(([, bot]) => bot === key)?.[0],
    bindingOwner: (_type, key) => world.bindings?.get(key),
    selectionOwner: () => undefined,
    defaultEntries: () => [],
  };
  /** Is `principal`'s message in the conversation routed to its bound agent? */
  const servedByBinding = (conversationId: string, principal: string): string | undefined => {
    const outcome = new ManagementRouter({
      view,
      roomAccess: (agentId, channelType, r, p) => index.giversOf(agentId, channelType, r, p),
    }).route({ channelType: CHANNEL, channelKey: conversationId, principal });
    return outcome.kind === 'agent' ? outcome.slug : undefined;
  };
  /** May `principal` address `slug`'s own bot in this room? */
  const mayUse = (slug: string, principal: string, room?: RouteRoom): boolean =>
    new ManagementRouter({
      view,
      roomAccess: (agentId, channelType, r, p) => index.giversOf(agentId, channelType, r, p),
    }).route({ channelType: CHANNEL, channelKey: BOTS[slug]!, principal, ...(room ? { room } : {}) }).kind === 'agent';
  const openPrincipals = (agentId = 'management', conversationId = CHAT): string[] =>
    [...rows.values()]
      .filter((r) => r.endedAt === null && r.agentId === agentId && r.conversationId === conversationId)
      .map((r) => r.principal)
      .sort();
  const outcomeOf = (agentId = 'management', conversationId = CHAT) => presences.get(`${conversationId}>${agentId}`)?.result;
  return {
    coInvite,
    access,
    rows,
    presences,
    audits,
    rosterAsks,
    mayUse,
    servedByBinding,
    openPrincipals,
    outcomeOf,
    coverCalls: () => coverCalls,
  };
}

function botAdded(overrides: Partial<BotAddedEvent> = {}): BotAddedEvent {
  return {
    kind: 'bot_added',
    channelId: 'test.channel',
    channelType: CHANNEL,
    conversationId: CHAT,
    conversationType: 'group',
    members: [],
    occurredAt: new Date(0).toISOString(),
    addedBy: ref('marta', 'marta@example.org'),
    botChannelKey: 'bot:mgmt',
    ...overrides,
  };
}

function membersAdded(members: readonly ChannelUserRef[], addedBy?: ChannelUserRef, conversationId = CHAT): MembersAddedEvent {
  return {
    kind: 'members_added',
    channelId: 'test.channel',
    channelType: CHANNEL,
    conversationId,
    conversationType: 'group',
    members,
    occurredAt: new Date(0).toISOString(),
    ...(addedBy ? { addedBy } : {}),
  };
}

function membersRemoved(members: readonly ChannelUserRef[], removedBotChannelKeys?: readonly string[]): MembersRemovedEvent {
  return {
    kind: 'members_removed',
    channelId: 'test.channel',
    channelType: CHANNEL,
    conversationId: CHAT,
    conversationType: 'group',
    members,
    occurredAt: new Date(0).toISOString(),
    ...(removedBotChannelKeys ? { removedBotChannelKeys } : {}),
  };
}

/** Marta may use management by its own availability; the chat holds Marta, Bob, Carl and the bot. */
function martasChat(over: Partial<World> = {}): World {
  return {
    availability: new Map([['management', new Set([MARTA])]]),
    rosters: new Map<string, RosterAnswer>([[CHAT, complete([MARTA_P, BOB_P, CARL_P, MGMT_BOT_P])]]),
    ...over,
  };
}
const ROOM = { conversationId: CHAT };

describe('room access: the invitation gives the room the agent (ADR-0389)', () => {
  it('covers every person on the complete roster, inviter included, in that room only', async () => {
    const t = setup(martasChat());
    await t.coInvite.onBotAdded(botAdded());
    assert.deepEqual(t.openPrincipals(), [BOB, CARL, MARTA]);
    assert.equal(t.outcomeOf()?.outcome, 'granted');
    assert.equal(t.outcomeOf()?.covered, 3);
    // Read through the agent's own bot, without the cache.
    assert.deepEqual(t.rosterAsks, [{ conversationId: CHAT, asChannelKey: 'bot:mgmt', fresh: true }]);
    assert.ok(t.mayUse('management', BOB, ROOM));
    assert.ok(!t.mayUse('management', BOB, { conversationId: OTHER_CHAT }), 'not in another room');
    assert.ok(!t.mayUse('management', BOB), 'not in the person\'s own chat with the bot');
    const given = t.audits.find((a) => (a.after as { event?: string }).event === 'given');
    assert.equal(given?.action, 'agent.room_access');
    assert.equal((given?.after as { given_by: string }).given_by, MARTA);
  });

  it('a giver without the agent\'s own availability gives nothing', async () => {
    const t = setup(martasChat({ availability: new Map([['management', new Set([OLGA])]]) }));
    await t.coInvite.onBotAdded(botAdded());
    assert.deepEqual(t.openPrincipals(), []);
    assert.equal(t.outcomeOf()?.outcome, 'inviter_not_available');
    assert.deepEqual(t.rosterAsks, [], 'the channel is not even asked');
    assert.ok(t.audits.some((a) => (a.after as { event?: string; outcome?: string }).outcome === 'inviter_not_available'));
  });

  it('an unknown inviter gives nothing: nobody named, or nobody known by e-mail', async () => {
    for (const addedBy of [undefined, ref('marta')]) {
      const t = setup(martasChat());
      await t.coInvite.onBotAdded(botAdded(addedBy ? { addedBy } : { addedBy: undefined }));
      assert.deepEqual(t.openPrincipals(), []);
      assert.equal(t.outcomeOf()?.outcome, 'inviter_unknown');
    }
    // Known through the Entra directory: identified, and covered.
    const known = setup(martasChat({ directory: { 'oid-marta': 'marta@example.org' } }));
    await known.coInvite.onBotAdded(botAdded({ addedBy: ref('marta') }));
    assert.equal(known.outcomeOf()?.outcome, 'granted');
  });

  it('a kernel install gives the room the agent with the operator as giver, whatever person the channel names', async () => {
    const t = setup(
      martasChat({
        availability: new Map([['management', new Set([OLGA])]]),
        operatorInstalls: { 'management>19:chat@thread.v2': OLGA },
      }),
    );
    // The channel names Marta, who may not use management; the operator's install wins.
    await t.coInvite.onBotAdded(botAdded());
    assert.equal(t.outcomeOf()?.outcome, 'granted');
    assert.ok([...t.rows.values()].every((r) => r.givenBy === OLGA && r.how === 'invited'));
  });

  for (const [label, answer, detail] of [
    ['partial', { ...complete([MARTA_P, BOB_P]), partial: true, status: 'partial' as const }, /partial/],
    ['unknown', { ...complete([]), partial: true, status: 'unknown' as const }, /unknown/],
    ['missing', undefined, /no roster/],
    ['a throw', 'throws' as const, /could not be read/],
    ['a timeout', 'hangs' as const, /no answer within/],
  ] as const) {
    it(`a roster that is not complete covers nobody: ${label}`, async () => {
      const t = setup(martasChat({ rosters: new Map<string, RosterAnswer>([[CHAT, answer]]) }));
      await t.coInvite.onBotAdded(botAdded());
      assert.deepEqual(t.openPrincipals(), []);
      assert.equal(t.outcomeOf()?.outcome, 'roster_unavailable');
      assert.match(t.outcomeOf()?.detail ?? '', detail);
      assert.ok(!t.mayUse('management', BOB, ROOM));
    });
  }

  it('a person the roster names without an e-mail is not covered, and counted', async () => {
    const t = setup(martasChat({ rosters: new Map([[CHAT, complete([MARTA_P, BOB_P, person('dora')])]]) }));
    await t.coInvite.onBotAdded(botAdded());
    assert.deepEqual(t.openPrincipals(), [BOB, MARTA]);
    assert.equal(t.outcomeOf()?.notCovered, 1);
    assert.deepEqual(t.outcomeOf()?.uncovered, [{ principal: null, name: 'dora', reason: 'no_email' }]);
  });

  it('a user principal name counts as the address when the roster names no e-mail', async () => {
    const t = setup(
      martasChat({ rosters: new Map([[CHAT, complete([MARTA_P, { ...person('erik'), userPrincipalName: 'Erik@Example.org' }])]]) }),
    );
    await t.coInvite.onBotAdded(botAdded());
    assert.deepEqual(t.openPrincipals(), ['user:erik@example.org', MARTA]);
  });

  it('a large complete roster is covered without a limit, in one write', async () => {
    const many = Array.from({ length: 300 }, (_, i) => person(`p${String(i)}`, `p${String(i)}@example.org`));
    const t = setup(martasChat({ rosters: new Map([[CHAT, complete([MARTA_P, ...many])]]) }));
    await t.coInvite.onBotAdded(botAdded());
    assert.equal(t.openPrincipals().length, 301);
    assert.equal(t.coverCalls(), 1, 'one batch, not one write per person');
    assert.equal(t.outcomeOf()?.covered, 301);
    assert.ok(t.mayUse('management', 'user:p299@example.org', ROOM));
  });

  it('nothing in a person\'s own chat, on bot_present, or for a bot nobody owns', async () => {
    const t = setup(martasChat());
    await t.coInvite.onBotAdded(botAdded({ conversationType: 'direct' }));
    await t.coInvite.onBotAdded(botAdded({ botChannelKey: 'bot:default' }));
    // `bot_present` is not handled by the co-invitation at all.
    assert.deepEqual(t.openPrincipals(), []);
    assert.deepEqual(t.rosterAsks, []);
  });

  it('a member bot the kernel brought along gives nobody its agent', async () => {
    const t = setup(
      martasChat({
        teams: [['management', 'hr']],
        availability: new Map<string, Set<string> | 'everyone'>([
          ['management', new Set([MARTA])],
          ['hr', new Set([MARTA])],
        ]),
      }),
    );
    await t.coInvite.onBotAdded(botAdded());
    // HR's bot arrives as the answer to the kernel's own request.
    await t.coInvite.onBotAdded(botAdded({ botChannelKey: 'bot:hr' }));
    assert.deepEqual(t.openPrincipals('hr'), []);
    assert.ok(!t.mayUse('hr', BOB, ROOM));
  });

  it('no handing on: a person who has the agent only through a room gives it to no other room', async () => {
    const t = setup(
      martasChat({
        rosters: new Map<string, RosterAnswer>([
          [CHAT, complete([MARTA_P, BOB_P])],
          [OTHER_CHAT, complete([BOB_P, CARL_P])],
        ]),
      }),
    );
    await t.coInvite.onBotAdded(botAdded());
    await t.coInvite.onBotAdded(botAdded({ conversationId: OTHER_CHAT, addedBy: ref('bob', 'bob@example.org') }));
    assert.deepEqual(t.openPrincipals('management', OTHER_CHAT), []);
    assert.equal(t.outcomeOf('management', OTHER_CHAT)?.outcome, 'inviter_not_available');
    assert.ok(!t.mayUse('management', CARL, { conversationId: OTHER_CHAT }));
  });

  it('rests on the giver: closed while the giver lacks the agent, open again when it is back', async () => {
    const world = martasChat();
    const t = setup(world);
    await t.coInvite.onBotAdded(botAdded());
    assert.ok(t.mayUse('management', BOB, ROOM));
    world.availability.set('management', new Set([OLGA]));
    assert.ok(!t.mayUse('management', BOB, ROOM));
    world.availability.set('management', new Set([MARTA]));
    assert.ok(t.mayUse('management', BOB, ROOM));
    assert.deepEqual(t.openPrincipals(), [BOB, CARL, MARTA], 'nothing was rewritten');
  });
});

describe('room access: people who come and go (ADR-0389 items 5, 8)', () => {
  it('a latecomer added by nobody the channel named is not covered and is listed', async () => {
    const world = martasChat();
    const t = setup(world);
    await t.coInvite.onBotAdded(botAdded());
    world.rosters.set(CHAT, complete([MARTA_P, BOB_P, CARL_P, person('dora', 'dora@example.org'), MGMT_BOT_P]));
    await t.coInvite.onMembersAdded(membersAdded([ref('dora')]));
    assert.deepEqual(t.openPrincipals(), [BOB, CARL, MARTA]);
    assert.ok(!t.mayUse('management', 'user:dora@example.org', ROOM));
    assert.deepEqual(t.presences.get(`${CHAT}>management`)?.uncovered, [
      { principal: 'user:dora@example.org', name: 'dora', reason: 'joined_later' },
    ]);
    // The earlier people keep their access.
    assert.ok(t.mayUse('management', BOB, ROOM));
  });

  it('a latecomer added by somebody who may not give the agent is not covered', async () => {
    const world = martasChat();
    const t = setup(world);
    await t.coInvite.onBotAdded(botAdded());
    world.rosters.set(CHAT, complete([MARTA_P, BOB_P, CARL_P, person('dora', 'dora@example.org')]));
    // Bob has the agent only through this room.
    await t.coInvite.onMembersAdded(membersAdded([ref('dora')], ref('bob', 'bob@example.org')));
    assert.ok(!t.mayUse('management', 'user:dora@example.org', ROOM));
  });

  it('a latecomer added by a person entitled to it is covered, with that person as giver', async () => {
    const world = martasChat();
    const t = setup(world);
    await t.coInvite.onBotAdded(botAdded());
    world.rosters.set(CHAT, complete([MARTA_P, BOB_P, CARL_P, person('dora', 'dora@example.org')]));
    await t.coInvite.onMembersAdded(membersAdded([ref('dora')], ref('marta', 'marta@example.org')));
    assert.ok(t.mayUse('management', 'user:dora@example.org', ROOM));
    const dora = [...t.rows.values()].find((r) => r.principal === 'user:dora@example.org');
    assert.equal(dora?.how, 'joined');
    assert.equal(dora?.givenBy, MARTA);
  });

  it('a latecomer is covered only against a complete roster', async () => {
    const world = martasChat();
    const t = setup(world);
    await t.coInvite.onBotAdded(botAdded());
    world.rosters.set(CHAT, { ...complete([MARTA_P, person('dora', 'dora@example.org')]), partial: true, status: 'partial' });
    await t.coInvite.onMembersAdded(membersAdded([ref('dora')], ref('marta', 'marta@example.org')));
    assert.ok(!t.mayUse('management', 'user:dora@example.org', ROOM));
    assert.deepEqual(t.openPrincipals(), [BOB, CARL, MARTA], 'nothing ended on an incomplete roster');
  });

  it('a person who leaves loses the access; the others keep it', async () => {
    const world = martasChat();
    const t = setup(world);
    await t.coInvite.onBotAdded(botAdded());
    world.rosters.set(CHAT, complete([MARTA_P, BOB_P]));
    await t.coInvite.onMembersRemoved(membersRemoved([ref('carl')]));
    assert.deepEqual(t.openPrincipals(), [BOB, MARTA]);
    assert.ok(!t.mayUse('management', CARL, ROOM));
    assert.ok(t.audits.some((a) => (a.after as { event?: string }).event === 'person_left'));
  });

  it('the bot leaves the room: the access ends for everyone there', async () => {
    const t = setup(martasChat());
    await t.coInvite.onBotAdded(botAdded());
    await t.coInvite.onMembersRemoved(membersRemoved([{ kind: 'teams-aad', id: 'bot:mgmt' }], ['bot:mgmt']));
    assert.deepEqual(t.openPrincipals(), []);
    assert.ok(!t.mayUse('management', BOB, ROOM));
    assert.ok(t.audits.some((a) => (a.after as { event?: string; reason?: string }).reason === 'the bot left the room'));
  });

  it('the kernel removes the bot, or the agent is deleted: the access ends', async () => {
    const removed = setup(martasChat());
    await removed.coInvite.onBotAdded(botAdded());
    await removed.coInvite.agentLeftRoom(CHANNEL, 'management', [CHAT]);
    assert.deepEqual(removed.openPrincipals(), []);

    const deleted = setup(martasChat());
    await deleted.coInvite.onBotAdded(botAdded());
    await deleted.coInvite.agentLeavesService('management');
    assert.deepEqual(deleted.openPrincipals(), []);
  });
});

describe('room access: the operator (ADR-0389 item 10)', () => {
  it('takes it back for everyone in the room; it stays off until the next invitation', async () => {
    const t = setup(martasChat());
    await t.coInvite.onBotAdded(botAdded());
    await t.access.revoke({ channelType: CHANNEL, conversationId: CHAT }, { id: 'management', slug: 'management' }, { email: 'olga@example.org' });
    assert.deepEqual(t.openPrincipals(), []);
    assert.ok(!t.mayUse('management', BOB, ROOM));
    assert.ok(t.audits.some((a) => (a.after as { event?: string }).event === 'taken_back'));
    await t.coInvite.onBotAdded(botAdded());
    assert.deepEqual(t.openPrincipals(), [BOB, CARL, MARTA]);
  });

  it('refresh covers the roster of now with the operator as giver, resting on nobody', async () => {
    const world = martasChat({ availability: new Map([['management', new Set<string>()]]) });
    const t = setup(world);
    await t.coInvite.onBotAdded(botAdded());
    assert.equal(t.outcomeOf()?.outcome, 'inviter_not_available');
    const result = await t.access.refreshByOperator(
      { channelType: CHANNEL, conversationId: CHAT },
      { id: 'management', slug: 'management' },
      OLGA,
      { email: 'olga@example.org' },
    );
    assert.equal(result.outcome, 'granted');
    assert.ok([...t.rows.values()].every((r) => r.how === 'operator' && r.givenBy === OLGA));
    assert.ok(t.mayUse('management', BOB, ROOM), 'nobody\'s availability is asked');
  });

  it('refresh on an incomplete roster covers nobody and says why', async () => {
    const t = setup(martasChat({ rosters: new Map<string, RosterAnswer>([[CHAT, 'throws']]) }));
    const result = await t.access.refreshByOperator(
      { channelType: CHANNEL, conversationId: CHAT },
      { id: 'management', slug: 'management' },
      OLGA,
      {},
    );
    assert.equal(result.outcome, 'roster_unavailable');
    assert.deepEqual(t.openPrincipals(), []);
  });
});

describe('room access: binding a conversation (ADR-0389 item 12)', () => {
  const OP = { email: 'marta@example.org' };
  const MGMT = { id: 'management', slug: 'management' };
  const PLACE = { channelType: CHANNEL, conversationId: CHAT };

  /** Marta (the operator) may use management; the chat is bound to it; its bot is not in the chat. */
  function boundChat(over: Partial<World> = {}): World {
    return martasChat({
      bindings: new Map([[CHAT, 'management']]),
      botAbsentFrom: new Set([CHAT]),
      ...over,
    });
  }

  it('an operator without the agent\'s own availability gives nobody anything; the answer says why', async () => {
    const t = setup(boundChat({ availability: new Map([['management', new Set([OLGA])]]) }));
    const result = await t.access.onBound(PLACE, MGMT, MARTA, OP);
    assert.equal(result.status, 'inviter_not_available');
    assert.equal(result.covered, 0);
    assert.match(result.detail ?? '', /own availability/);
    assert.deepEqual(t.openPrincipals(), []);
    assert.equal(t.servedByBinding(CHAT, BOB), undefined);
  });

  it('an incomplete roster gives nobody anything', async () => {
    const t = setup(boundChat({ rosters: new Map<string, RosterAnswer>([[CHAT, { ...complete([BOB_P]), partial: true, status: 'partial' }]]) }));
    const result = await t.access.onBound(PLACE, MGMT, MARTA, OP);
    assert.equal(result.status, 'roster_unavailable');
    assert.deepEqual(t.openPrincipals(), []);
  });

  it('covers the roster, read through the default identity when the bot is not there; the binding serves them', async () => {
    const t = setup(boundChat());
    const result = await t.access.onBound(PLACE, MGMT, MARTA, OP);
    assert.deepEqual(result, { status: 'granted', covered: 3, notCovered: 0 });
    assert.deepEqual(t.rosterAsks, [
      { conversationId: CHAT, asChannelKey: 'bot:mgmt', fresh: true },
      { conversationId: CHAT, fresh: true },
    ]);
    assert.ok([...t.rows.values()].every((r) => r.how === 'bound' && r.givenBy === MARTA));
    assert.equal(t.servedByBinding(CHAT, BOB), 'management');
    assert.equal(t.servedByBinding(CHAT, 'user:dora@example.org'), undefined, 'not on the roster: not covered');
    assert.ok(t.audits.some((a) => (a.after as { event?: string; how?: string }).how === 'bound'));
  });

  it('the binding removed or pointed elsewhere: closed at once, and the rows end', async () => {
    const world = boundChat();
    const t = setup(world);
    await t.access.onBound(PLACE, MGMT, MARTA, OP);
    world.bindings!.set(CHAT, 'hr');
    assert.equal(t.servedByBinding(CHAT, BOB), undefined, 'the router checks the binding on every turn');
    await t.access.onUnbound(CHANNEL, CHAT, 'management', OP);
    assert.deepEqual(t.openPrincipals(), []);
  });

  it('both ways at once: each ends on its own, the other holds', async () => {
    const world = martasChat({ bindings: new Map([[CHAT, 'management']]) });
    const t = setup(world);
    await t.coInvite.onBotAdded(botAdded());
    await t.access.onBound(PLACE, MGMT, MARTA, OP);
    assert.equal(t.rows.size, 6, 'one row per person and way');
    // The bot leaves: the binding's access stays.
    await t.coInvite.onMembersRemoved(membersRemoved([{ kind: 'teams-aad', id: 'bot:mgmt' }], ['bot:mgmt']));
    assert.equal(t.servedByBinding(CHAT, BOB), 'management');
    // Invited again, then unbound: the invitation's access stays.
    await t.coInvite.onBotAdded(botAdded());
    await t.access.onUnbound(CHANNEL, CHAT, 'management', OP);
    world.bindings!.delete(CHAT);
    assert.ok(t.mayUse('management', BOB, ROOM));
    assert.deepEqual(t.openPrincipals(), [BOB, CARL, MARTA]);
  });

  it('people who come and go in a bound room are reconciled like an invited one', async () => {
    const world = boundChat();
    const t = setup(world);
    await t.access.onBound(PLACE, MGMT, MARTA, OP);
    world.rosters.set(CHAT, complete([MARTA_P, BOB_P, person('dora', 'dora@example.org')]));
    await t.coInvite.onMembersAdded(membersAdded([ref('dora')]));
    assert.equal(t.servedByBinding(CHAT, 'user:dora@example.org'), undefined, 'a latecomer nobody entitled added');
    await t.coInvite.onMembersRemoved(membersRemoved([ref('carl')]));
    assert.equal(t.servedByBinding(CHAT, CARL), undefined, 'carl left');
    assert.equal(t.servedByBinding(CHAT, BOB), 'management');
  });
});

