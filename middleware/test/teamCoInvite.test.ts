/**
 * ADR-0386 — when a lead's own bot is added to a conversation, its direct
 * team members come along where the channel can do that, and every member
 * gets a recorded outcome. Availability decides first; a member without a bot
 * of its own is never replaced by another bot.
 */

import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';

import type {
  BotAddedEvent,
  CoInviteOutcome,
  CoInviteRemoval,
  CoInviteRemovalRequest,
  CoInviteRequest,
  ConversationMembershipEvent,
  MembersRemovedEvent,
} from '@idaria/channel-sdk';

import type { AuditEntryInput } from '../src/auth/adminAuditLog.js';
import type { AgentRoomPresence, TeamEdge, TeamInviteInput, TeamInviteRecord } from '../src/agentTeams/agentTeamStore.js';
import { TEAM_INVITE_ACTOR, TeamCoInvite, type TeamCoInviteDeps } from '../src/agentTeams/teamCoInvite.js';

const CHANNEL = 'testchat';
/** What an end closes, as the store does (`TEAM_INVITE_OPEN`). */
const OPEN: readonly string[] = ['invited', 'already_present', 'needs_human', 'failed'];
const CONVERSATION = 'room-1';

interface World {
  /** member → lead */
  readonly teams: ReadonlyArray<readonly [lead: string, member: string]>;
  /** agent → bot key on the test channel */
  readonly bots: Readonly<Record<string, string>>;
  /** agents nobody may address */
  readonly unavailable?: readonly string[];
  /** agents only this principal may address */
  readonly onlyFor?: Readonly<Record<string, string>>;
  readonly provider?: ((request: CoInviteRequest) => Promise<CoInviteOutcome>) | null;
  /** agents that are disabled */
  readonly disabled?: readonly string[];
  /** how the channel answers a removal; absent = it has no removal */
  readonly remove?: (request: CoInviteRemovalRequest) => Promise<CoInviteRemoval>;
  /** what the kernel knows about people: channel user id → e-mail */
  readonly directory?: Readonly<Record<string, string>> | 'down';
  /** agents that are deleted by now: the kernel no longer knows them or their bots */
  readonly gone?: ReadonlySet<string>;
  /** operators who asked the kernel for an install: `agent>room` → principal */
  readonly operatorInstalls?: Record<string, string>;
}

function setup(world: World) {
  const records = new Map<string, TeamInviteRecord>();
  const presences = new Map<string, AgentRoomPresence>();
  const clock = { now: 1_000_000 };
  const requests: CoInviteRequest[] = [];
  const removals: CoInviteRemovalRequest[] = [];
  let roomChanges = 0;
  const audits: AuditEntryInput[] = [];
  const keyOf = (r: Pick<TeamInviteRecord, 'leadAgentId' | 'memberAgentId'>): string =>
    `${r.leadAgentId}>${r.memberAgentId}`;
  const store: TeamCoInviteDeps['store'] = {
    membersOf: async (leadAgentId: string): Promise<readonly TeamEdge[]> =>
      world.teams
        .filter(([lead]) => lead === leadAgentId)
        .map(([lead, member]) => ({ leadAgentId: lead, memberAgentId: member, createdBy: 'op', createdAt: new Date(0) })),
    notePresence: async (presence) => {
      presences.set(`${presence.conversationId}>${presence.agentId}`, presence);
    },
    presenceOf: async (agentId) => [...presences.values()].filter((p) => p.agentId === agentId),
    endPresence: async (agentId, room) => {
      for (const [key, p] of presences) {
        if (p.agentId !== agentId) continue;
        if (room && !(room.rooms.includes(p.conversationId) || (p.scopeId !== null && room.rooms.includes(p.scopeId)))) continue;
        presences.delete(key);
      }
    },
    invitesIn: async () => [...records.values()],
    invitesOfLead: async (leadAgentId) =>
      [...records.values()].filter((record) => record.leadAgentId === leadAgentId).reverse(),
    endInRoom: async (_type, rooms, agentId, asLead, asMember) => {
      const ended: TeamInviteRecord[] = [];
      for (const [key, record] of records) {
        const inRoom = rooms.includes(record.conversationId) || (record.scopeId !== null && rooms.includes(record.scopeId));
        const settled = OPEN.includes(record.status);
        if (!inRoom || !settled || (record.leadAgentId !== agentId && record.memberAgentId !== agentId)) continue;
        const next = { ...record, status: 'ended' as const, detail: record.leadAgentId === agentId ? asLead : asMember };
        records.set(key, next);
        ended.push(next);
      }
      return ended;
    },
    endOfAgent: async (agentId, asLead, asMember) => {
      const ended: TeamInviteRecord[] = [];
      for (const [key, record] of records) {
        const settled = OPEN.includes(record.status);
        if (!settled || (record.leadAgentId !== agentId && record.memberAgentId !== agentId)) continue;
        const next = { ...record, status: 'ended' as const, detail: record.leadAgentId === agentId ? asLead : asMember };
        records.set(key, next);
        ended.push(next);
      }
      return ended;
    },
    endOfPair: async (leadAgentId, memberAgentId, detail) => {
      const key = `${leadAgentId}>${memberAgentId}`;
      const record = records.get(key);
      if (!record || !OPEN.includes(record.status)) return [];
      const next = { ...record, status: 'ended' as const, detail };
      records.set(key, next);
      return [next];
    },
    settledOfMember: async (_type, memberAgentId) =>
      [...records.values()].filter(
        (record) => record.memberAgentId === memberAgentId && (record.status === 'invited' || record.status === 'already_present'),
      ),
    noteOnInvite: async (record, detail, removalPending = false) => {
      const key = keyOf(record);
      const current = records.get(key);
      if (current) records.set(key, { ...current, detail, removalPending });
    },
    pendingRemovals: async () =>
      [...records.values()].filter((record) => record.status === 'ended' && record.removalPending === true),
    recordInvite: async (input: TeamInviteInput): Promise<TeamInviteRecord> => {
      const record: TeamInviteRecord = {
        channelType: input.channelType,
        conversationId: input.conversationId,
        scopeId: input.scopeId,
        broughtByKernel: input.broughtByKernel,
        // As the store: writing the row clears a pending removal.
        removalPending: false,
        leadAgentId: input.leadAgentId,
        memberAgentId: input.memberAgentId,
        status: input.status,
        detail: input.detail,
        inviteUrl: input.inviteUrl,
        invitedBy: input.invitedBy,
        createdAt: new Date(0),
        updatedAt: new Date(clock.now),
      };
      records.set(keyOf(record), record);
      return record;
    },
  };
  const provider =
    world.provider === null
      ? undefined
      : {
          channelType: CHANNEL,
          invite: async (request: CoInviteRequest): Promise<CoInviteOutcome> => {
            requests.push(request);
            return world.provider ? world.provider(request) : { status: 'invited' };
          },
          ...(world.remove
            ? {
                remove: async (request: CoInviteRemovalRequest): Promise<CoInviteRemoval> => {
                  removals.push(request);
                  return world.remove!(request);
                },
              }
            : {}),
        };
  const coInvite = new TeamCoInvite({
    store,
    identityOwnerFor: (_type, key) => Object.entries(world.bots).find(([, bot]) => bot === key)?.[0],
    agentById: (id) => (world.gone?.has(id) ? undefined : { id, slug: id }),
    ownChannelKey: (slug) => world.bots[slug],
    isAvailableTo: (agentId, sender) => {
      if (world.unavailable?.includes(agentId)) return false;
      const only = world.onlyFor?.[agentId];
      return only === undefined || only === sender.principal;
    },
    isInService: (agentId) => !world.disabled?.includes(agentId),
    onRoomsChanged: async () => {
      roomChanges += 1;
    },
    providerFor: (type) => (type === CHANNEL ? provider : undefined),
    emailOfChannelUser: async (_type, user) => {
      if (world.directory === 'down') throw new Error('directory down');
      return world.directory?.[user.id];
    },
    operatorWhoInstalled: (agentId, _type, rooms) => {
      for (const room of rooms) {
        const principal = world.operatorInstalls?.[`${agentId}>${room}`];
        if (principal === undefined) continue;
        delete world.operatorInstalls![`${agentId}>${room}`];
        return principal;
      }
      return undefined;
    },
    audit: async (entry) => {
      audits.push(entry);
    },
    inviteTimeoutMs: 50,
    removeRetryDelaysMs: [15, 15],
    now: () => clock.now,
  });
  const statusOf = (lead: string, member: string): string | undefined =>
    records.get(`${lead}>${member}`)?.status;
  return { coInvite, records, presences, requests, removals, audits, statusOf, clock, roomChanges: () => roomChanges };
}

function botAdded(botChannelKey: string | undefined, overrides: Partial<BotAddedEvent> = {}): BotAddedEvent {
  return {
    kind: 'bot_added',
    channelId: 'test.channel',
    channelType: CHANNEL,
    conversationId: CONVERSATION,
    conversationType: 'group',
    members: [],
    occurredAt: new Date(0).toISOString(),
    addedBy: { kind: 'custom', id: 'u1', email: 'marta@example.org' },
    ...(botChannelKey !== undefined ? { botChannelKey } : {}),
    ...overrides,
  };
}

const TEAM: World = {
  teams: [
    ['management', 'accounting'],
    ['management', 'hr'],
  ],
  bots: { management: 'bot:mgmt', accounting: 'bot:acc', hr: 'bot:hr' },
};

describe('team co-invitation', () => {
  it('brings every member of the lead that was added into the conversation', async () => {
    const t = setup(TEAM);
    const outcomes = await t.coInvite.onBotAdded(botAdded('bot:mgmt'));
    assert.deepEqual(outcomes.map((o) => [o.member.slug, o.record.status]), [
      ['accounting', 'invited'],
      ['hr', 'invited'],
    ]);
    assert.deepEqual(
      t.requests.map((r) => [r.conversationId, r.leadChannelKey, r.memberChannelKey]),
      [
        [CONVERSATION, 'bot:mgmt', 'bot:acc'],
        [CONVERSATION, 'bot:mgmt', 'bot:hr'],
      ],
    );
    assert.equal(t.records.get('management>hr')?.invitedBy, 'user:marta@example.org');
  });

  it('audits who invited, once per lead, as the system actor', async () => {
    const t = setup(TEAM);
    await t.coInvite.onBotAdded(botAdded('bot:mgmt'));
    assert.equal(t.audits.length, 1);
    const [entry] = t.audits;
    assert.equal(entry?.action, 'agent.team_invite');
    assert.equal(entry?.target, 'agent:management');
    // Never an id: `admin_audit.actor_id` is a uuid column and a label there loses the entry.
    assert.deepEqual(entry?.actor, { email: TEAM_INVITE_ACTOR });
    assert.deepEqual(entry?.after, {
      channel_type: CHANNEL,
      conversation_id: CONVERSATION,
      invited_by: 'user:marta@example.org',
      members: [
        { member: 'accounting', status: 'invited' },
        { member: 'hr', status: 'invited' },
      ],
    });
  });

  it('brings nobody into a person\'s own chat with the lead', async () => {
    const t = setup(TEAM);
    assert.deepEqual(await t.coInvite.onBotAdded(botAdded('bot:mgmt', { conversationType: 'direct' })), []);
    assert.equal(t.requests.length, 0);
    assert.equal(t.records.size, 0);
  });

  it('does nothing when the channel does not say which bot was added', async () => {
    const t = setup(TEAM);
    assert.deepEqual(await t.coInvite.onBotAdded(botAdded(undefined)), []);
    assert.equal(t.requests.length, 0);
    assert.equal(t.records.size, 0);
  });

  it('does nothing for a bot no agent owns, and for an agent without a team', async () => {
    const t = setup(TEAM);
    assert.deepEqual(await t.coInvite.onBotAdded(botAdded('bot:default')), []);
    assert.deepEqual(await t.coInvite.onBotAdded(botAdded('bot:hr')), []);
    assert.equal(t.requests.length, 0);
  });

  it('compares the bot key like every routing key', async () => {
    const t = setup(TEAM);
    const outcomes = await t.coInvite.onBotAdded(botAdded('  BOT:MGMT '));
    assert.equal(outcomes.length, 2);
  });

  it('the team hangs on its lead: a member comes along whatever its own availability', async () => {
    // HR is available to somebody else only; Marta may use management.
    const t = setup({ ...TEAM, onlyFor: { hr: 'user:someone-else@example.org' } });
    await t.coInvite.onBotAdded(botAdded('bot:mgmt'));
    assert.equal(t.statusOf('management', 'accounting'), 'invited');
    assert.equal(t.statusOf('management', 'hr'), 'invited');
  });

  it('brings nobody when the inviting person may not use the lead', async () => {
    const t = setup({ ...TEAM, onlyFor: { management: 'user:someone-else@example.org' } });
    await t.coInvite.onBotAdded(botAdded('bot:mgmt'));
    for (const member of ['accounting', 'hr']) {
      assert.equal(t.statusOf('management', member), 'not_available', member);
      assert.match(t.records.get(`management>${member}`)?.detail ?? '', /may not use it/);
    }
    assert.deepEqual(t.requests, [], 'the channel is never asked');
  });

  it('leaves a disabled member out', async () => {
    const t = setup({ ...TEAM, disabled: ['hr'] });
    await t.coInvite.onBotAdded(botAdded('bot:mgmt'));
    assert.equal(t.statusOf('management', 'accounting'), 'invited');
    assert.equal(t.statusOf('management', 'hr'), 'not_available');
    assert.equal(t.records.get('management>hr')?.detail, 'the agent is disabled');
    assert.deepEqual(t.requests.map((r) => r.memberChannelKey), ['bot:acc']);
  });

  it('without a named inviter only a lead available to everyone brings its team', async () => {
    const open = setup(TEAM);
    await open.coInvite.onBotAdded(botAdded('bot:mgmt', { addedBy: undefined }));
    assert.equal(open.statusOf('management', 'hr'), 'invited');
    assert.equal(open.records.get('management>hr')?.invitedBy, null);
    const named = setup({ ...TEAM, onlyFor: { management: 'user:marta@example.org' } });
    await named.coInvite.onBotAdded(botAdded('bot:mgmt', { addedBy: undefined }));
    assert.equal(named.statusOf('management', 'hr'), 'not_available');
    assert.match(named.records.get('management>hr')?.detail ?? '', /did not say who added/);
  });

  it('knows a person the channel named without an e-mail from the kernel\'s own directory', async () => {
    const t = setup({
      ...TEAM,
      onlyFor: { management: 'user:marta@example.org' },
      directory: { 'oid-marta': 'Marta@Example.org' },
    });
    await t.coInvite.onBotAdded(botAdded('bot:mgmt', { addedBy: { kind: 'teams-aad', id: 'oid-marta' } }));
    assert.equal(t.statusOf('management', 'hr'), 'invited');
    assert.equal(t.records.get('management>hr')?.invitedBy, 'user:marta@example.org');
  });

  it('fails closed for a person nobody can identify, and tells the operator why', async () => {
    for (const directory of [{}, 'down'] as const) {
      const t = setup({ ...TEAM, onlyFor: { management: 'user:marta@example.org' }, directory });
      await t.coInvite.onBotAdded(botAdded('bot:mgmt', { addedBy: { kind: 'teams-aad', id: 'oid-marta' } }));
      const hr = t.records.get('management>hr');
      assert.equal(hr?.status, 'not_available');
      assert.match(hr?.detail ?? '', /not known to this instance by e-mail/);
      assert.equal(hr?.invitedBy, 'user:teams-aad:oid-marta');
      assert.deepEqual(t.requests, []);
    }
  });


  it('an install the kernel did for an operator has that operator as its inviter', async () => {
    const restricted = { ...TEAM, onlyFor: { management: 'user:olga@example.org' } };
    // Teams reports the installing app, or nobody, for an operator install.
    for (const addedBy of [undefined, { kind: 'teams-aad', id: 'app-oid' }] as const) {
      const t = setup({ ...restricted, operatorInstalls: { 'management>team-1': 'user:olga@example.org' } });
      await t.coInvite.onBotAdded(botAdded('bot:mgmt', { addedBy, scopeId: 'team-1' }));
      assert.equal(t.statusOf('management', 'hr'), 'invited');
      assert.equal(t.records.get('management>hr')?.invitedBy, 'user:olga@example.org');
    }
    // An operator who may not use the lead brings nobody, like any person.
    const other = setup({ ...restricted, operatorInstalls: { 'management>team-1': 'user:peter@example.org' } });
    await other.coInvite.onBotAdded(botAdded('bot:mgmt', { addedBy: undefined, scopeId: 'team-1' }));
    assert.equal(other.statusOf('management', 'hr'), 'not_available');
    // The note is for that room only.
    const elsewhere = setup({ ...restricted, operatorInstalls: { 'management>team-2': 'user:olga@example.org' } });
    await elsewhere.coInvite.onBotAdded(botAdded('bot:mgmt', { addedBy: undefined, scopeId: 'team-1' }));
    assert.equal(elsewhere.statusOf('management', 'hr'), 'not_available');
  });

  it('an install the kernel did is the operator\'s, whatever person the channel names (ADR-0389 item 2)', async () => {
    // Teams may name a person for an app-only install through Graph.
    const installs: Record<string, string> = { 'management>team-1': 'user:olga@example.org' };
    const t = setup({ ...TEAM, onlyFor: { management: 'user:olga@example.org' }, operatorInstalls: installs });
    await t.coInvite.onBotAdded(botAdded('bot:mgmt', { scopeId: 'team-1' }));
    assert.equal(t.statusOf('management', 'hr'), 'invited');
    assert.equal(t.records.get('management>hr')?.invitedBy, 'user:olga@example.org');
    assert.equal(t.presences.get('room-1>management')?.addedBy, 'user:olga@example.org');
    assert.equal(installs['management>team-1'], undefined, 'the note is used up');
  });

  it('without an install of the kernel the person the channel named is the inviter', async () => {
    const t = setup({ ...TEAM, onlyFor: { management: 'user:olga@example.org' } });
    await t.coInvite.onBotAdded(botAdded('bot:mgmt', { scopeId: 'team-1' }));
    assert.equal(t.statusOf('management', 'hr'), 'not_available');
    assert.equal(t.records.get('management>hr')?.invitedBy, 'user:marta@example.org');
    // A note for another room is not this install.
    const elsewhere = setup({
      ...TEAM,
      onlyFor: { management: 'user:olga@example.org' },
      operatorInstalls: { 'management>team-2': 'user:olga@example.org' },
    });
    await elsewhere.coInvite.onBotAdded(botAdded('bot:mgmt', { scopeId: 'team-1' }));
    assert.equal(elsewhere.records.get('management>hr')?.invitedBy, 'user:marta@example.org');
  });

  it('never replaces a member that has no bot of its own', async () => {
    const t = setup({ ...TEAM, bots: { management: 'bot:mgmt', accounting: 'bot:acc' } });
    await t.coInvite.onBotAdded(botAdded('bot:mgmt'));
    assert.equal(t.statusOf('management', 'hr'), 'no_own_bot');
    assert.deepEqual(t.requests.map((r) => r.memberChannelKey), ['bot:acc']);
  });

  it('records `unsupported` on a channel without the capability', async () => {
    const t = setup({ ...TEAM, provider: null });
    await t.coInvite.onBotAdded(botAdded('bot:mgmt'));
    assert.equal(t.statusOf('management', 'accounting'), 'unsupported');
    assert.equal(t.statusOf('management', 'hr'), 'unsupported');
  });

  it('keeps what the platform said: a person has to add the bot, with the link', async () => {
    const t = setup({
      ...TEAM,
      provider: async (request) =>
        request.memberChannelKey === 'bot:hr'
          ? { status: 'needs_human', detail: 'only a member can add a bot', inviteUrl: 'https://chat.example/add/hr' }
          : { status: 'already_present' },
    });
    await t.coInvite.onBotAdded(botAdded('bot:mgmt'));
    assert.equal(t.statusOf('management', 'accounting'), 'already_present');
    const hr = t.records.get('management>hr');
    assert.equal(hr?.status, 'needs_human');
    assert.equal(hr?.detail, 'only a member can add a bot');
    assert.equal(hr?.inviteUrl, 'https://chat.example/add/hr');
  });

  it('drops an invite link that is not https', async () => {
    const t = setup({
      ...TEAM,
      provider: async () => ({ status: 'needs_human', inviteUrl: 'javascript:alert(1)' }),
    });
    await t.coInvite.onBotAdded(botAdded('bot:mgmt'));
    assert.equal(t.records.get('management>hr')?.inviteUrl, null);
  });

  it('records a failure when the channel throws or does not answer, and goes on', async () => {
    const t = setup({
      ...TEAM,
      provider: (request) =>
        request.memberChannelKey === 'bot:acc'
          ? Promise.reject(new Error('platform said no'))
          : new Promise<CoInviteOutcome>(() => undefined),
    });
    await t.coInvite.onBotAdded(botAdded('bot:mgmt'));
    assert.equal(t.statusOf('management', 'accounting'), 'failed');
    assert.equal(t.records.get('management>accounting')?.detail, 'platform said no');
    assert.equal(t.statusOf('management', 'hr'), 'failed');
    assert.match(t.records.get('management>hr')?.detail ?? '', /no answer within/);
  });

  it('follows one level: a member that came with its lead brings no team of its own', async () => {
    const t = setup({
      teams: [
        ['management', 'accounting'],
        ['accounting', 'clerk'],
      ],
      bots: { management: 'bot:mgmt', accounting: 'bot:acc', clerk: 'bot:clerk' },
    });
    await t.coInvite.onBotAdded(botAdded('bot:mgmt'));
    // The platform now reports the member's bot as added.
    assert.deepEqual(await t.coInvite.onBotAdded(botAdded('bot:acc', { addedBy: undefined })), []);
    assert.deepEqual(t.requests.map((r) => r.memberChannelKey), ['bot:acc']);
    assert.equal(t.statusOf('accounting', 'clerk'), undefined);
  });

  it('holds one level when the platform reports the member before the invite call returns', async () => {
    const world: World = {
      teams: [
        ['management', 'accounting'],
        ['accounting', 'clerk'],
      ],
      bots: { management: 'bot:mgmt', accounting: 'bot:acc', clerk: 'bot:clerk' },
    };
    let nested: Promise<readonly unknown[]> | undefined;
    const t = setup({
      ...world,
      provider: async () => {
        nested = t.coInvite.onBotAdded(botAdded('bot:acc', { addedBy: undefined }));
        await nested;
        return { status: 'invited' };
      },
    });
    await t.coInvite.onBotAdded(botAdded('bot:mgmt'));
    assert.deepEqual(await nested, []);
    assert.equal(t.statusOf('accounting', 'clerk'), undefined);
  });

  it('a person who adds a waiting member settles its record and brings that member\'s team', async () => {
    const t = setup({
      teams: [
        ['management', 'accounting'],
        ['accounting', 'clerk'],
      ],
      bots: { management: 'bot:mgmt', accounting: 'bot:acc', clerk: 'bot:clerk' },
      provider: async (request) =>
        request.memberChannelKey === 'bot:acc' ? { status: 'needs_human' } : { status: 'invited' },
    });
    await t.coInvite.onBotAdded(botAdded('bot:mgmt'));
    assert.equal(t.statusOf('management', 'accounting'), 'needs_human');
    await t.coInvite.onBotAdded(botAdded('bot:acc'));
    assert.equal(t.statusOf('management', 'accounting'), 'invited');
    assert.equal(t.statusOf('accounting', 'clerk'), 'invited');
  });

  it('a call that timed out here and completed on the platform is still the kernel\'s doing', async () => {
    const t = setup({
      teams: [
        ['management', 'accounting'],
        ['accounting', 'clerk'],
      ],
      bots: { management: 'bot:mgmt', accounting: 'bot:acc', clerk: 'bot:clerk' },
      provider: () => new Promise<CoInviteOutcome>(() => undefined),
    });
    await t.coInvite.onBotAdded(botAdded('bot:mgmt'));
    assert.equal(t.statusOf('management', 'accounting'), 'failed');
    // The platform reports the join a moment later.
    t.clock.now += 5_000;
    assert.deepEqual(await t.coInvite.onBotAdded(botAdded('bot:acc', { addedBy: undefined })), []);
    assert.equal(t.statusOf('management', 'accounting'), 'invited');
    assert.equal(t.statusOf('accounting', 'clerk'), undefined, 'one level holds');
  });

  it('a person who adds a member again later is inviting that member, with its team', async () => {
    const t = setup({
      teams: [
        ['management', 'accounting'],
        ['accounting', 'clerk'],
      ],
      bots: { management: 'bot:mgmt', accounting: 'bot:acc', clerk: 'bot:clerk' },
    });
    await t.coInvite.onBotAdded(botAdded('bot:mgmt'));
    assert.equal(t.statusOf('accounting', 'clerk'), undefined);
    // Removed, and a day later added by hand.
    t.clock.now += 24 * 60 * 60 * 1000;
    await t.coInvite.onBotAdded(botAdded('bot:acc'));
    assert.equal(t.statusOf('accounting', 'clerk'), 'invited');
  });

  it('a member the kernel refused keeps its row when a person adds its bot', async () => {
    const t = setup({ ...TEAM, disabled: ['hr'] });
    await t.coInvite.onBotAdded(botAdded('bot:mgmt'));
    assert.equal(t.statusOf('management', 'hr'), 'not_available');
    await t.coInvite.onBotAdded(botAdded('bot:hr'));
    assert.equal(t.statusOf('management', 'hr'), 'not_available');
  });

  it('records the room the platform named, and whether the kernel brought the bot in', async () => {
    const t = setup({
      ...TEAM,
      provider: async (request) =>
        request.memberChannelKey === 'bot:hr' ? { status: 'already_present' } : { status: 'invited' },
    });
    await t.coInvite.onBotAdded(botAdded('bot:mgmt', { scopeId: 'team-1' }));
    assert.equal(t.requests[0]?.scopeId, 'team-1');
    assert.deepEqual(
      ['accounting', 'hr'].map((m) => [t.records.get(`management>${m}`)?.scopeId, t.records.get(`management>${m}`)?.broughtByKernel]),
      [
        ['team-1', true],
        ['team-1', false],
      ],
    );
    assert.equal(t.roomChanges(), 1, 'the rooms index is reloaded');
  });

  it('a bot a person added after `needs_human` is not the kernel\'s to take out', async () => {
    const t = setup({ ...TEAM, provider: async () => ({ status: 'needs_human' }) });
    await t.coInvite.onBotAdded(botAdded('bot:mgmt'));
    await t.coInvite.onBotAdded(botAdded('bot:hr'));
    assert.equal(t.statusOf('management', 'hr'), 'invited');
    assert.equal(t.records.get('management>hr')?.broughtByKernel, false);
  });

  it('asks the channel again when the lead is reported again, and audits only a change', async () => {
    // Teams reports one join more than once, and a channel may never report
    // that a bot left: a settled row is no proof the bot is still there.
    let inRoom = new Set<string>();
    const t = setup({
      ...TEAM,
      provider: async (request) => {
        if (inRoom.has(request.memberChannelKey)) return { status: 'already_present' };
        inRoom.add(request.memberChannelKey);
        return { status: 'invited' };
      },
    });
    await t.coInvite.onBotAdded(botAdded('bot:mgmt'));
    await t.coInvite.onBotAdded(botAdded('bot:mgmt'));
    assert.equal(t.requests.length, 4, 'asked both times');
    assert.equal(t.statusOf('management', 'hr'), 'already_present');
    assert.equal(t.records.get('management>hr')?.broughtByKernel, true, 'still the bot the kernel brought in');
    assert.equal(t.audits.length, 2, 'invited, then already present');
    await t.coInvite.onBotAdded(botAdded('bot:mgmt'));
    assert.equal(t.audits.length, 2, 'nothing changed, nothing audited');
    // The members were taken out behind the kernel's back; the lead is added again.
    inRoom = new Set();
    await t.coInvite.onBotAdded(botAdded('bot:mgmt'));
    assert.equal(t.statusOf('management', 'hr'), 'invited');
    assert.equal(t.audits.length, 3);
  });

  describe('when a bot leaves the room', () => {
    function removed(keys: readonly string[], overrides: Partial<MembersRemovedEvent> = {}): MembersRemovedEvent {
      return {
        kind: 'members_removed',
        channelId: 'test.channel',
        channelType: CHANNEL,
        conversationId: CONVERSATION,
        conversationType: 'group',
        members: [],
        occurredAt: new Date(0).toISOString(),
        removedBotChannelKeys: keys,
        ...overrides,
      };
    }
    const MIXED: World = {
      ...TEAM,
      provider: async (request) =>
        request.memberChannelKey === 'bot:hr' ? { status: 'already_present' } : { status: 'invited' },
    };

    it('the lead leaves: the room ends for its members, and the kernel takes out what it brought in', async () => {
      const t = setup({ ...MIXED, remove: async () => ({ status: 'removed' }) });
      await t.coInvite.onBotAdded(botAdded('bot:mgmt', { scopeId: 'team-1' }));
      const ended = await t.coInvite.onMembersRemoved(removed(['BOT:MGMT'], { scopeId: 'team-1', conversationId: 'another-channel' }));
      assert.equal(ended.length, 2);
      assert.equal(t.statusOf('management', 'accounting'), 'ended');
      assert.equal(t.statusOf('management', 'hr'), 'ended');
      // Only the bot the kernel's own request brought in is taken out.
      assert.deepEqual(
        t.removals.map((r) => [r.memberChannelKey, r.leadChannelKey, r.scopeId, r.conversationId]),
        [['bot:acc', 'bot:mgmt', 'team-1', CONVERSATION]],
      );
      assert.match(t.records.get('management>accounting')?.detail ?? '', /taken out with it/);
      assert.equal(t.records.get('management>hr')?.detail, 'the lead left the room');
      const audit = t.audits.at(-1);
      assert.equal(audit?.target, 'agent:management');
      assert.deepEqual((audit?.after as { members: unknown }).members, [
        { member: 'accounting', status: 'ended' },
        { member: 'hr', status: 'ended' },
      ]);
    });

    it('an uninstall the kernel did itself ends the room like a reported leave', async () => {
      const t = setup({ ...MIXED, remove: async () => ({ status: 'removed' }) });
      await t.coInvite.onBotAdded(botAdded('bot:mgmt', { scopeId: 'team-1' }));
      const before = t.roomChanges();
      // The operator's uninstall names the team; the platform reports nothing.
      const ended = await t.coInvite.agentLeftRoom(CHANNEL, 'management', ['team-1']);
      assert.equal(ended.length, 2);
      assert.equal(t.statusOf('management', 'accounting'), 'ended');
      assert.equal(t.statusOf('management', 'hr'), 'ended');
      assert.equal(t.roomChanges(), before + 1, 'the room exception goes at once');
      assert.deepEqual(t.removals.map((r) => [r.memberChannelKey, r.scopeId]), [['bot:acc', 'team-1']]);
      assert.match(t.records.get('management>accounting')?.detail ?? '', /the lead left the room; the member was taken out/);
      assert.equal(t.audits.at(-1)?.target, 'agent:management');
      // Another room, or an agent that is in no coupled room: nothing happens.
      assert.deepEqual(await t.coInvite.agentLeftRoom(CHANNEL, 'management', ['team-1']), []);
      const other = setup({ ...MIXED, remove: async () => ({ status: 'removed' }) });
      await other.coInvite.onBotAdded(botAdded('bot:mgmt', { scopeId: 'team-1' }));
      assert.deepEqual(await other.coInvite.agentLeftRoom(CHANNEL, 'management', ['team-2']), []);
      assert.equal(other.statusOf('management', 'hr'), 'already_present');
    });

    it('an uninstall of a member ends that member only, and takes nobody out', async () => {
      const t = setup({ ...TEAM, remove: async () => ({ status: 'removed' }) });
      await t.coInvite.onBotAdded(botAdded('bot:mgmt', { scopeId: 'team-1' }));
      await t.coInvite.agentLeftRoom(CHANNEL, 'hr', ['team-1']);
      assert.equal(t.statusOf('management', 'hr'), 'ended');
      assert.equal(t.records.get('management>hr')?.detail, 'the member left the room');
      assert.equal(t.statusOf('management', 'accounting'), 'invited');
      assert.deepEqual(t.removals, []);
    });

    it('a member taken out of the team leaves the rooms it came along into', async () => {
      const t = setup({ ...MIXED, remove: async () => ({ status: 'removed' }) });
      await t.coInvite.onBotAdded(botAdded('bot:mgmt', { scopeId: 'team-1' }));
      await t.coInvite.memberLeftTeam('management', 'accounting');
      assert.equal(t.statusOf('management', 'accounting'), 'ended');
      assert.match(t.records.get('management>accounting')?.detail ?? '', /the member left the team; the member was taken out/);
      assert.deepEqual(t.removals.map((r) => r.memberChannelKey), ['bot:acc']);
      assert.equal(t.statusOf('management', 'hr'), 'already_present', 'the rest of the team stays');
      // A bot that was there before the lead came is not the kernel's to remove.
      await t.coInvite.memberLeftTeam('management', 'hr');
      assert.equal(t.statusOf('management', 'hr'), 'ended');
      assert.equal(t.records.get('management>hr')?.detail, 'the member left the team');
      assert.deepEqual(t.removals.map((r) => r.memberChannelKey), ['bot:acc']);
    });

    it('a deleted lead ends its rooms and the kernel takes its members out; a deleted member goes itself', async () => {
      const lead = setup({ ...MIXED, remove: async () => ({ status: 'removed' }) });
      await lead.coInvite.onBotAdded(botAdded('bot:mgmt', { scopeId: 'team-1' }));
      const ended = await lead.coInvite.agentLeavesService('management');
      assert.equal(ended.length, 2);
      assert.match(lead.records.get('management>accounting')?.detail ?? '', /the lead was deleted; the member was taken out/);
      assert.equal(lead.records.get('management>hr')?.detail, 'the lead was deleted');
      assert.deepEqual(lead.removals.map((r) => r.memberChannelKey), ['bot:acc']);
      assert.equal((lead.audits.at(-1)?.after as { reason: unknown }).reason, 'the lead was deleted');

      const member = setup({ ...MIXED, remove: async () => ({ status: 'removed' }) });
      await member.coInvite.onBotAdded(botAdded('bot:mgmt', { scopeId: 'team-1' }));
      await member.coInvite.agentLeavesService('accounting');
      assert.equal(member.statusOf('management', 'accounting'), 'ended');
      assert.match(member.records.get('management>accounting')?.detail ?? '', /the member was deleted; the member was taken out/);
      assert.equal(member.statusOf('management', 'hr'), 'already_present');
    });

    describe('a member with two leads in one room (ADR-0384: several leads)', () => {
      // accounting is led by management and by finance; both leads are bots.
      const TWO_LEADS: World = {
        teams: [
          ['management', 'accounting'],
          ['finance', 'accounting'],
        ],
        bots: { management: 'bot:mgmt', finance: 'bot:fin', accounting: 'bot:acc' },
      };
      /** The second lead finds the member there already. */
      const world = (): World => {
        let asked = 0;
        return {
          ...TWO_LEADS,
          provider: async () => ((asked += 1) === 1 ? { status: 'invited' } : { status: 'already_present' }),
          remove: async () => ({ status: 'removed' }),
        };
      };
      const bothIn = async () => {
        const t = setup(world());
        await t.coInvite.onBotAdded(botAdded('bot:mgmt', { scopeId: 'team-1' }));
        await t.coInvite.onBotAdded(botAdded('bot:fin', { scopeId: 'team-1' }));
        assert.equal(t.statusOf('management', 'accounting'), 'invited');
        assert.equal(t.statusOf('finance', 'accounting'), 'already_present');
        return t;
      };

      it('comes along with either lead', async () => {
        const t = setup(world());
        await t.coInvite.onBotAdded(botAdded('bot:fin', { scopeId: 'team-1' }));
        assert.equal(t.statusOf('finance', 'accounting'), 'invited');
        assert.equal(t.statusOf('management', 'accounting'), undefined);
      });

      it('stays while the other lead holds it, and goes when the last coupling ends', async () => {
        const t = await bothIn();
        // The lead whose request brought the bot in leaves first.
        await t.coInvite.onMembersRemoved(removed(['bot:mgmt'], { scopeId: 'team-1' }));
        assert.equal(t.statusOf('management', 'accounting'), 'ended');
        assert.equal(t.removals.length, 0, 'the member is still there for finance');
        assert.match(t.records.get('management>accounting')?.detail ?? '', /the member stays, finance still holds it/);
        assert.equal(t.statusOf('finance', 'accounting'), 'already_present');
        assert.equal(t.records.get('finance>accounting')?.broughtByKernel, true, 'the duty to take it out moved on');
        // The last lead leaves: now the kernel takes out what it brought in.
        await t.coInvite.onMembersRemoved(removed(['bot:fin'], { scopeId: 'team-1' }));
        assert.equal(t.statusOf('finance', 'accounting'), 'ended');
        assert.deepEqual(t.removals.map((r) => [r.memberChannelKey, r.leadChannelKey]), [['bot:acc', 'bot:fin']]);
      });

      it('the other order: the lead that found it there leaves, nothing is taken out', async () => {
        const t = await bothIn();
        await t.coInvite.onMembersRemoved(removed(['bot:fin'], { scopeId: 'team-1' }));
        assert.equal(t.statusOf('finance', 'accounting'), 'ended');
        assert.equal(t.removals.length, 0);
        assert.equal(t.records.get('management>accounting')?.broughtByKernel, true);
        await t.coInvite.onMembersRemoved(removed(['bot:mgmt'], { scopeId: 'team-1' }));
        assert.deepEqual(t.removals.map((r) => r.memberChannelKey), ['bot:acc']);
      });

      it('leaving one team keeps the member in the room for the other lead', async () => {
        const t = await bothIn();
        await t.coInvite.memberLeftTeam('management', 'accounting');
        assert.equal(t.statusOf('management', 'accounting'), 'ended');
        assert.equal(t.removals.length, 0);
        assert.equal(t.statusOf('finance', 'accounting'), 'already_present');
        await t.coInvite.memberLeftTeam('finance', 'accounting');
        assert.deepEqual(t.removals.map((r) => r.memberChannelKey), ['bot:acc']);
      });

      it('a lead in another room holds nothing here', async () => {
        const t = setup({ ...TWO_LEADS, remove: async () => ({ status: 'removed' }) });
        await t.coInvite.onBotAdded(botAdded('bot:mgmt', { scopeId: 'team-1' }));
        await t.coInvite.onBotAdded(botAdded('bot:fin', { scopeId: 'team-2', conversationId: 'room-2' }));
        await t.coInvite.onMembersRemoved(removed(['bot:mgmt'], { scopeId: 'team-1' }));
        assert.deepEqual(t.removals.map((r) => [r.memberChannelKey, r.scopeId]), [['bot:acc', 'team-1']]);
        assert.equal(t.statusOf('finance', 'accounting'), 'invited');
      });

      it('a person-added member is never taken out, whoever leaves', async () => {
        const t = setup({ ...TWO_LEADS, provider: async () => ({ status: 'already_present' }), remove: async () => ({ status: 'removed' }) });
        await t.coInvite.onBotAdded(botAdded('bot:mgmt', { scopeId: 'team-1' }));
        await t.coInvite.onBotAdded(botAdded('bot:fin', { scopeId: 'team-1' }));
        await t.coInvite.onMembersRemoved(removed(['bot:mgmt'], { scopeId: 'team-1' }));
        await t.coInvite.onMembersRemoved(removed(['bot:fin'], { scopeId: 'team-1' }));
        assert.equal(t.removals.length, 0);
      });
    });

    describe('review findings (L1, 2026-12-04)', () => {
      it('B1: a waiting row ends with its lead, so the member alone never couples the room', async () => {
        const t = setup({
          ...TEAM,
          provider: async (r) =>
            r.memberChannelKey === 'bot:hr' ? { status: 'needs_human', detail: 'private channel' } : { status: 'failed', detail: 'timeout' },
        });
        await t.coInvite.onBotAdded(botAdded('bot:mgmt', { scopeId: 'team-1' }));
        assert.equal(t.statusOf('management', 'hr'), 'needs_human');
        assert.equal(t.statusOf('management', 'accounting'), 'failed');
        await t.coInvite.onMembersRemoved(removed(['bot:mgmt'], { scopeId: 'team-1' }));
        assert.equal(t.statusOf('management', 'hr'), 'ended', 'the waiting row went with the lead');
        assert.equal(t.statusOf('management', 'accounting'), 'ended');
        // Weeks later somebody adds the member's bot on its own.
        t.clock.now += 30 * 24 * 60 * 60_000;
        await t.coInvite.onBotAdded(botAdded('bot:hr', { scopeId: 'team-1' }));
        assert.equal(t.statusOf('management', 'hr'), 'ended', 'no room is coupled without its lead');
      });

      it('B1: a waiting row written before that fix is not settled while its lead is gone', async () => {
        const t = setup({ ...TEAM, provider: async () => ({ status: 'needs_human' }) });
        await t.coInvite.onBotAdded(botAdded('bot:mgmt', { scopeId: 'team-1' }));
        // As an older kernel left it: the lead is gone, the row still waits.
        t.presences.clear();
        t.clock.now += 30 * 24 * 60 * 60_000;
        await t.coInvite.onBotAdded(botAdded('bot:hr', { scopeId: 'team-1' }));
        assert.equal(t.statusOf('management', 'hr'), 'needs_human');
        // With the lead there, a person who adds the member settles it, as before.
        const here = setup({ ...TEAM, provider: async () => ({ status: 'needs_human' }) });
        await here.coInvite.onBotAdded(botAdded('bot:mgmt', { scopeId: 'team-1' }));
        here.clock.now += 60 * 60_000;
        await here.coInvite.onBotAdded(botAdded('bot:hr', { scopeId: 'team-1' }));
        assert.equal(here.statusOf('management', 'hr'), 'invited');
      });

      it('B2: a lead that returns while the removal is still open keeps the bot the kernel\'s', async () => {
        let present = false;
        const t = setup({
          teams: [['management', 'accounting']],
          bots: { management: 'bot:mgmt', accounting: 'bot:acc' },
          provider: async () => (present ? { status: 'already_present' } : { status: 'invited' }),
          remove: async () => ({ status: 'failed', detail: 'not listed yet', retryable: true }),
        });
        await t.coInvite.onBotAdded(botAdded('bot:mgmt', { scopeId: 'team-1' }));
        present = true;
        await t.coInvite.onMembersRemoved(removed(['bot:mgmt'], { scopeId: 'team-1' }));
        const ended = t.records.get('management>accounting');
        assert.equal(ended?.status, 'ended');
        assert.equal(ended?.removalPending, true);
        // The lead comes back before the bot was taken out.
        await t.coInvite.onBotAdded(botAdded('bot:mgmt', { scopeId: 'team-1' }));
        const back = t.records.get('management>accounting');
        assert.equal(back?.status, 'already_present');
        assert.equal(back?.broughtByKernel, true, 'still the kernel\'s to take out next time');
      });

      it('B2: a bot that was taken out and is there again by a person is not the kernel\'s', async () => {
        let present = false;
        const t = setup({
          teams: [['management', 'accounting']],
          bots: { management: 'bot:mgmt', accounting: 'bot:acc' },
          provider: async () => (present ? { status: 'already_present' } : { status: 'invited' }),
          remove: async () => ({ status: 'removed' }),
        });
        await t.coInvite.onBotAdded(botAdded('bot:mgmt', { scopeId: 'team-1' }));
        await t.coInvite.onMembersRemoved(removed(['bot:mgmt'], { scopeId: 'team-1' }));
        assert.equal(t.records.get('management>accounting')?.broughtByKernel, false, 'out of the room');
        present = true; // a person added the member since
        await t.coInvite.onBotAdded(botAdded('bot:mgmt', { scopeId: 'team-1' }));
        assert.equal(t.records.get('management>accounting')?.broughtByKernel, false);
      });

      it('N1: a bot a person removed and added again is not the kernel\'s to take out', async () => {
        let present = false;
        const t = setup({
          teams: [['management', 'accounting']],
          bots: { management: 'bot:mgmt', accounting: 'bot:acc' },
          provider: async () => (present ? { status: 'already_present' } : { status: 'invited' }),
          remove: async () => ({ status: 'removed' }),
        });
        await t.coInvite.onBotAdded(botAdded('bot:mgmt', { scopeId: 'team-1' }));
        assert.equal(t.records.get('management>accounting')?.broughtByKernel, true);
        // A person takes the member's bot out of the room.
        await t.coInvite.onMembersRemoved(removed(['bot:acc'], { scopeId: 'team-1' }));
        const left = t.records.get('management>accounting');
        assert.equal(left?.status, 'ended');
        assert.equal(left?.detail, 'the member left the room');
        assert.equal(left?.broughtByKernel, false, 'the kernel has no bot there any more');
        assert.equal(t.removals.length, 0);
        // The person adds it again themselves; the platform then reports the lead once more.
        present = true;
        t.clock.now += 60 * 60_000;
        await t.coInvite.onBotAdded(botAdded('bot:acc', { scopeId: 'team-1' }));
        await t.coInvite.onBotAdded(botAdded('bot:mgmt', { scopeId: 'team-1' }));
        assert.equal(t.records.get('management>accounting')?.status, 'already_present');
        assert.equal(t.records.get('management>accounting')?.broughtByKernel, false);
        // The lead leaves: the person's bot stays.
        await t.coInvite.onMembersRemoved(removed(['bot:mgmt'], { scopeId: 'team-1' }));
        assert.equal(t.removals.length, 0, 'the kernel takes out only what it brought in');
        assert.equal(t.records.get('management>accounting')?.detail, 'the lead left the room');
      });

      it('B3: the sweep takes a member out though its lead is deleted, and keeps the mark while it cannot ask', async () => {
        let listed = false;
        const gone = new Set<string>();
        const t = setup({
          teams: [['management', 'accounting']],
          bots: { management: 'bot:mgmt', accounting: 'bot:acc' },
          remove: async () => (listed ? { status: 'removed' } : { status: 'failed', detail: 'not listed yet', retryable: true }),
          gone,
        });
        await t.coInvite.onBotAdded(botAdded('bot:mgmt', { scopeId: 'team-1' }));
        await t.coInvite.agentLeavesService('management');
        assert.equal(t.records.get('management>accounting')?.removalPending, true);
        gone.add('management'); // the delete has happened: its bot is unknown now
        await new Promise((resolve) => setTimeout(resolve, 60));
        listed = true;
        const asked = t.removals.length;
        await t.coInvite.retryPendingRemovals();
        const last = t.removals.at(-1);
        assert.equal(t.removals.length, asked + 1, 'asked without the lead');
        assert.equal(last?.memberChannelKey, 'bot:acc');
        assert.equal(last?.leadChannelKey, undefined);
        assert.equal(last?.scopeId, 'team-1');
        assert.equal(t.records.get('management>accounting')?.removalPending, false);
        assert.match(t.records.get('management>accounting')?.detail ?? '', /taken out with it/);

        // The member's own bot unknown for a moment: nothing is asked, the mark stays.
        const waiting = setup({
          teams: [['management', 'accounting']],
          bots: { management: 'bot:mgmt', accounting: 'bot:acc' },
          remove: async () => ({ status: 'failed', detail: 'not listed yet', retryable: true }),
          gone,
        });
        gone.clear();
        await waiting.coInvite.onBotAdded(botAdded('bot:mgmt', { scopeId: 'team-1' }));
        await waiting.coInvite.onMembersRemoved(removed(['bot:mgmt'], { scopeId: 'team-1' }));
        gone.add('accounting');
        await waiting.coInvite.retryPendingRemovals();
        assert.equal(waiting.records.get('management>accounting')?.removalPending, true);
        gone.clear();
      });
    });

    it('says so when the channel cannot take a member out, or fails to', async () => {
      const none = setup(TEAM);
      await none.coInvite.onBotAdded(botAdded('bot:mgmt'));
      await none.coInvite.onMembersRemoved(removed(['bot:mgmt']));
      assert.match(none.records.get('management>hr')?.detail ?? '', /cannot take the member out, it stays/);
      const failing = setup({ ...TEAM, remove: async () => ({ status: 'failed', detail: 'consent missing' }) });
      await failing.coInvite.onBotAdded(botAdded('bot:mgmt'));
      await failing.coInvite.onMembersRemoved(removed(['bot:mgmt']));
      assert.match(failing.records.get('management>hr')?.detail ?? '', /could not be taken out: consent missing/);
      assert.equal(failing.statusOf('management', 'hr'), 'ended', 'the room has ended either way');
    });

    it('asks again when the channel could not confirm a removal, until it is out', async () => {
      let calls = 0;
      const t = setup({
        ...TEAM,
        remove: async () => {
          calls += 1;
          return calls <= 2 ? { status: 'failed', detail: 'not listed yet', retryable: true } : { status: 'removed' };
        },
      });
      await t.coInvite.onBotAdded(botAdded('bot:mgmt'));
      await t.coInvite.onMembersRemoved(removed(['bot:mgmt']));
      assert.match(t.records.get('management>accounting')?.detail ?? '', /could not be taken out: not listed yet/);
      await new Promise((resolve) => setTimeout(resolve, 120));
      for (const member of ['accounting', 'hr']) {
        assert.match(t.records.get(`management>${member}`)?.detail ?? '', /taken out with it/, member);
      }
    });

    it('keeps a removal the timers gave up on, and the sweep finishes it', async () => {
      let listed = false;
      const t = setup({
        teams: [['management', 'accounting']],
        bots: { management: 'bot:mgmt', accounting: 'bot:acc' },
        // The platform does not list the install for longer than the timers wait.
        remove: async () => (listed ? { status: 'removed' } : { status: 'failed', detail: 'not listed yet', retryable: true }),
      });
      await t.coInvite.onBotAdded(botAdded('bot:mgmt'));
      await t.coInvite.onMembersRemoved(removed(['bot:mgmt']));
      await new Promise((resolve) => setTimeout(resolve, 120));
      const stuck = t.records.get('management>accounting');
      assert.equal(t.removals.length, 3, 'the first attempt and both timers');
      assert.equal(stuck?.removalPending, true, 'the operator sees that it is still open');
      assert.match(stuck?.detail ?? '', /^the lead left the room; the member could not be taken out: not listed yet$/);
      // A sweep (also the first one after a restart) asks again.
      assert.equal(await t.coInvite.retryPendingRemovals(), 1);
      assert.equal(t.records.get('management>accounting')?.removalPending, true);
      listed = true;
      await t.coInvite.retryPendingRemovals();
      const done = t.records.get('management>accounting');
      assert.equal(done?.removalPending, false);
      assert.equal(done?.detail, 'the lead left the room; the member was taken out with it');
      assert.equal(await t.coInvite.retryPendingRemovals(), 0, 'nothing is left to ask for');
    });

    it('the sweep leaves a member another lead brought in since, and a plain failure is not pending', async () => {
      const teams: [string, string][] = [['management', 'accounting'], ['finance', 'accounting']];
      const t = setup({
        teams,
        bots: { management: 'bot:mgmt', finance: 'bot:fin', accounting: 'bot:acc' },
        provider: async () => ({ status: 'already_present' }),
        remove: async () => ({ status: 'failed', detail: 'not listed yet', retryable: true }),
      });
      await t.coInvite.onBotAdded(botAdded('bot:mgmt', { scopeId: 'team-1' }));
      // The kernel brought it in for management.
      const mine = t.records.get('management>accounting');
      t.records.set('management>accounting', { ...mine!, status: 'invited', broughtByKernel: true });
      await t.coInvite.onMembersRemoved(removed(['bot:mgmt'], { scopeId: 'team-1' }));
      assert.equal(t.records.get('management>accounting')?.removalPending, true);
      await t.coInvite.onBotAdded(botAdded('bot:fin', { scopeId: 'team-1' }));
      const asked = t.removals.length;
      await t.coInvite.retryPendingRemovals();
      assert.equal(t.removals.length, asked, 'not asked for again');
      assert.equal(t.records.get('management>accounting')?.removalPending, false);
      assert.match(t.records.get('management>accounting')?.detail ?? '', /the member stays, finance still holds it/);

      const plain = setup({ ...TEAM, remove: async () => ({ status: 'failed', detail: 'consent missing' }) });
      await plain.coInvite.onBotAdded(botAdded('bot:mgmt'));
      await plain.coInvite.onMembersRemoved(removed(['bot:mgmt']));
      assert.equal(plain.records.get('management>hr')?.removalPending, false);
      assert.equal(await plain.coInvite.retryPendingRemovals(), 0);
    });

    it('stops asking when the lead came back, and never retries a plain failure', async () => {
      const back = setup({ ...TEAM, remove: async () => ({ status: 'failed', detail: 'x', retryable: true }) });
      await back.coInvite.onBotAdded(botAdded('bot:mgmt'));
      await back.coInvite.onMembersRemoved(removed(['bot:mgmt']));
      const afterFirst = back.removals.length;
      await back.coInvite.onBotAdded(botAdded('bot:mgmt'));
      await new Promise((resolve) => setTimeout(resolve, 80));
      assert.equal(back.removals.length, afterFirst, 'the room is open again: nothing more is taken out');
      const plain = setup({ ...TEAM, remove: async () => ({ status: 'failed', detail: 'consent missing' }) });
      await plain.coInvite.onBotAdded(botAdded('bot:mgmt'));
      await plain.coInvite.onMembersRemoved(removed(['bot:mgmt']));
      await new Promise((resolve) => setTimeout(resolve, 80));
      assert.equal(plain.removals.length, 2, 'one attempt per member');
    });

    it('a member leaves: only its own row ends, nothing is taken out', async () => {
      const t = setup({ ...TEAM, remove: async () => ({ status: 'removed' }) });
      await t.coInvite.onBotAdded(botAdded('bot:mgmt'));
      await t.coInvite.onMembersRemoved(removed(['bot:hr']));
      assert.equal(t.statusOf('management', 'hr'), 'ended');
      assert.equal(t.records.get('management>hr')?.detail, 'the member left the room');
      assert.equal(t.statusOf('management', 'accounting'), 'invited');
      assert.deepEqual(t.removals, []);
    });

    it('another room, a bot of nobody, or people leaving end nothing', async () => {
      const t = setup(TEAM);
      await t.coInvite.onBotAdded(botAdded('bot:mgmt'));
      assert.deepEqual(await t.coInvite.onMembersRemoved(removed(['bot:mgmt'], { conversationId: 'other-room' })), []);
      assert.deepEqual(await t.coInvite.onMembersRemoved(removed(['bot:stranger'])), []);
      assert.deepEqual(await t.coInvite.onMembersRemoved(removed([])), []);
      assert.equal(t.statusOf('management', 'hr'), 'invited');
    });

    it('the lead comes back: its team is asked for again', async () => {
      const t = setup(TEAM);
      await t.coInvite.onBotAdded(botAdded('bot:mgmt'));
      await t.coInvite.onMembersRemoved(removed(['bot:mgmt']));
      t.clock.now += 60 * 60 * 1000;
      await t.coInvite.onBotAdded(botAdded('bot:mgmt'));
      assert.equal(t.statusOf('management', 'hr'), 'invited');
      assert.equal(t.requests.length, 4);
    });
  });

  describe('an agent that joins a team whose lead is already in a room', () => {
    /** management leads accounting; hr joins later. */
    const start = async (extra: Partial<World> = {}) => {
      const teams: [string, string][] = [['management', 'accounting']];
      const t = setup({ ...TEAM, teams, ...extra });
      await t.coInvite.onBotAdded(botAdded('bot:mgmt', { scopeId: 'team-1' }));
      assert.equal(t.statusOf('management', 'hr'), undefined);
      teams.push(['management', 'hr']);
      return t;
    };

    it('follows its lead into the room, as the person who added the lead', async () => {
      const t = await start();
      const outcomes = await t.coInvite.memberJoinedTeam('management', 'hr');
      assert.deepEqual(outcomes.map((o) => [o.member.slug, o.record.status]), [['hr', 'invited']]);
      const hr = t.records.get('management>hr');
      assert.equal(hr?.invitedBy, 'user:marta@example.org', 'whoever coupled the room, not the operator');
      assert.equal(hr?.broughtByKernel, true);
      assert.equal(hr?.scopeId, 'team-1');
      assert.equal(hr?.conversationId, CONVERSATION);
      assert.deepEqual(t.requests.at(-1) && [t.requests.at(-1)?.memberChannelKey, t.requests.at(-1)?.leadChannelKey], ['bot:hr', 'bot:mgmt']);
      const audit = t.audits.at(-1);
      assert.equal(audit?.target, 'agent:management');
      assert.equal((audit?.after as { reason: unknown }).reason, 'joined the team');
      // Asked again for a member that is settled there: nothing happens.
      const asked = t.requests.length;
      assert.deepEqual(await t.coInvite.memberJoinedTeam('management', 'hr'), []);
      assert.equal(t.requests.length, asked);
    });

    it('records the same outcomes as the first co-invitation', async () => {
      const present = await start({ provider: async (r) => (r.memberChannelKey === 'bot:hr' ? { status: 'already_present' } : { status: 'invited' }) });
      await present.coInvite.memberJoinedTeam('management', 'hr');
      assert.equal(present.statusOf('management', 'hr'), 'already_present');
      assert.equal(present.records.get('management>hr')?.broughtByKernel, false);
      const noBot = await start({ bots: { management: 'bot:mgmt', accounting: 'bot:acc' } });
      await noBot.coInvite.memberJoinedTeam('management', 'hr');
      assert.equal(noBot.statusOf('management', 'hr'), 'no_own_bot');
    });

    it('does nothing when the person who coupled the room may no longer use the lead, and says why', async () => {
      const onlyFor: Record<string, string> = {};
      const t = await start({ onlyFor });
      onlyFor['management'] = 'user:someone-else@example.org';
      const asked = t.requests.length;
      await t.coInvite.memberJoinedTeam('management', 'hr');
      assert.equal(t.statusOf('management', 'hr'), 'not_available');
      assert.match(t.records.get('management>hr')?.detail ?? '', /may not use it/);
      assert.equal(t.requests.length, asked, 'the channel is not asked');
    });

    it('does not follow a lead that left the room, or one that only came along there', async () => {
      const gone = await start({ remove: async () => ({ status: 'removed' }) });
      await gone.coInvite.onMembersRemoved({
        kind: 'members_removed',
        channelId: 'test.channel',
        channelType: CHANNEL,
        conversationId: CONVERSATION,
        members: [],
        occurredAt: new Date(0).toISOString(),
        removedBotChannelKeys: ['bot:mgmt'],
        scopeId: 'team-1',
      });
      assert.deepEqual(await gone.coInvite.memberJoinedTeam('management', 'hr'), []);
      assert.equal(gone.statusOf('management', 'hr'), undefined);

      // accounting came along with management; clerk joins accounting's team.
      const teams: [string, string][] = [['management', 'accounting']];
      const chain = setup({ teams, bots: { management: 'bot:mgmt', accounting: 'bot:acc', clerk: 'bot:clerk' } });
      await chain.coInvite.onBotAdded(botAdded('bot:mgmt', { scopeId: 'team-1' }));
      teams.push(['accounting', 'clerk']);
      assert.deepEqual(await chain.coInvite.memberJoinedTeam('accounting', 'clerk'), []);
      assert.equal(chain.statusOf('accounting', 'clerk'), undefined, 'one level only');
    });

    it('follows a lead that had no member at all when it was added to the room', async () => {
      const teams: [string, string][] = [];
      const t = setup({ ...TEAM, teams });
      assert.deepEqual(await t.coInvite.onBotAdded(botAdded('bot:mgmt', { scopeId: 'team-1' })), []);
      assert.equal(t.records.size, 0, 'no member, no co-invitation record');
      assert.deepEqual([...t.presences.values()], [
        { channelType: CHANNEL, conversationId: CONVERSATION, scopeId: 'team-1', agentId: 'management', addedBy: 'user:marta@example.org' },
      ]);
      teams.push(['management', 'hr']);
      await t.coInvite.memberJoinedTeam('management', 'hr');
      const hr = t.records.get('management>hr');
      assert.equal(hr?.status, 'invited');
      assert.equal(hr?.invitedBy, 'user:marta@example.org');
      assert.equal(hr?.scopeId, 'team-1');
      assert.equal(hr?.broughtByKernel, true);
    });

    it('a lead without members: the person must still be allowed to use it, and a lead that left is followed nowhere', async () => {
      const onlyFor: Record<string, string> = {};
      const teams: [string, string][] = [];
      const refused = setup({ ...TEAM, teams, onlyFor });
      await refused.coInvite.onBotAdded(botAdded('bot:mgmt', { scopeId: 'team-1' }));
      onlyFor['management'] = 'user:someone-else@example.org';
      teams.push(['management', 'hr']);
      await refused.coInvite.memberJoinedTeam('management', 'hr');
      assert.equal(refused.statusOf('management', 'hr'), 'not_available');
      assert.deepEqual(refused.requests, []);

      for (const leave of ['event', 'uninstall', 'delete'] as const) {
        const gone: [string, string][] = [];
        const t = setup({ ...TEAM, teams: gone });
        await t.coInvite.onBotAdded(botAdded('bot:mgmt', { scopeId: 'team-1' }));
        if (leave === 'event') {
          await t.coInvite.onMembersRemoved({
            kind: 'members_removed',
            channelId: 'test.channel',
            channelType: CHANNEL,
            conversationId: 'another-channel',
            members: [],
            occurredAt: new Date(0).toISOString(),
            removedBotChannelKeys: ['bot:mgmt'],
            scopeId: 'team-1',
          });
        } else if (leave === 'uninstall') await t.coInvite.agentLeftRoom(CHANNEL, 'management', ['team-1']);
        else await t.coInvite.agentLeavesService('management');
        assert.equal(t.presences.size, 0, leave);
        gone.push(['management', 'hr']);
        assert.deepEqual(await t.coInvite.memberJoinedTeam('management', 'hr'), [], leave);
      }
    });

    it('a bot that came along with its lead holds no room of its own', async () => {
      const teams: [string, string][] = [['management', 'accounting']];
      const t = setup({ teams, bots: { management: 'bot:mgmt', accounting: 'bot:acc', clerk: 'bot:clerk' } });
      await t.coInvite.onBotAdded(botAdded('bot:mgmt', { scopeId: 'team-1' }));
      // The platform reports the member's bot the kernel just brought in.
      await t.coInvite.onBotAdded(botAdded('bot:acc', { scopeId: 'team-1', addedBy: undefined }));
      assert.deepEqual([...t.presences.values()].map((p) => p.agentId), ['management']);
      // A personal chat is no room either.
      await t.coInvite.onBotAdded(botAdded('bot:clerk', { conversationType: 'direct', conversationId: 'dm' }));
      assert.deepEqual([...t.presences.values()].map((p) => p.agentId), ['management']);
    });

    it('brings nobody into a person\'s own chat, however it got on record', async () => {
      const teams: [string, string][] = [['management', 'accounting']];
      const t = setup({ ...TEAM, teams });
      // Now: the chat is skipped when the lead is added there, and holds no room.
      await t.coInvite.onBotAdded(botAdded('bot:mgmt', { conversationType: 'direct', conversationId: 'a:dm' }));
      assert.equal(t.presences.size, 0);
      // Before: a kernel that did not skip it left a row that failed.
      await t.coInvite.onBotAdded(botAdded('bot:mgmt', { scopeId: 'team-1' }));
      const real = t.records.get('management>accounting')!;
      t.records.set('legacy', { ...real, conversationId: 'a:dm', scopeId: null, status: 'failed', detail: 'neither a team nor a chat', broughtByKernel: false });
      t.presences.clear(); // as on an instance coupled before the presence table
      teams.push(['management', 'hr']);
      const audits = t.audits.length;
      const outcomes = await t.coInvite.memberJoinedTeam('management', 'hr');
      assert.deepEqual(outcomes.map((o) => [o.record.conversationId, o.record.status]), [[CONVERSATION, 'invited']], 'the team, not the chat');
      assert.equal(t.audits.length, audits + 1, 'one audit, for the room');
      assert.deepEqual(t.requests.map((r) => r.conversationId).filter((id) => id === 'a:dm'), []);
    });

    it('comes back after it had left the team', async () => {
      const t = await start({ remove: async () => ({ status: 'removed' }) });
      await t.coInvite.memberLeftTeam('management', 'accounting');
      assert.equal(t.statusOf('management', 'accounting'), 'ended');
      await t.coInvite.memberJoinedTeam('management', 'accounting');
      assert.equal(t.statusOf('management', 'accounting'), 'invited', 'the room is still the lead\'s, though its only record had ended');
    });

    it('with several leads: once per lead and room', async () => {
      const teams: [string, string][] = [['management', 'hr'], ['finance', 'hr']];
      let asked = 0;
      const t = setup({
        teams,
        bots: { management: 'bot:mgmt', finance: 'bot:fin', hr: 'bot:hr', accounting: 'bot:acc' },
        provider: async (r) => (r.memberChannelKey === 'bot:acc' && (asked += 1) > 1 ? { status: 'already_present' } : { status: 'invited' }),
      });
      await t.coInvite.onBotAdded(botAdded('bot:mgmt', { scopeId: 'team-1' }));
      await t.coInvite.onBotAdded(botAdded('bot:fin', { scopeId: 'team-1' }));
      teams.push(['management', 'accounting'], ['finance', 'accounting']);
      await t.coInvite.memberJoinedTeam('management', 'accounting');
      await t.coInvite.memberJoinedTeam('finance', 'accounting');
      assert.equal(t.statusOf('management', 'accounting'), 'invited');
      assert.equal(t.statusOf('finance', 'accounting'), 'already_present');
    });
  });

  it('presence and member changes invite nobody', async () => {
    const t = setup(TEAM);
    let subscriber: ((event: ConversationMembershipEvent) => void) | undefined;
    t.coInvite.attach({
      subscribe: (fn) => {
        subscriber = fn;
        return () => undefined;
      },
    });
    const base = botAdded('bot:mgmt');
    subscriber?.({ ...base, kind: 'bot_present' });
    subscriber?.({ ...base, kind: 'members_added' });
    subscriber?.({ ...base, kind: 'members_removed', removedBotChannelKeys: ['bot:nobody'] });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(t.requests.length, 0);
    subscriber?.(base);
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(t.requests.length, 2);
  });
});
