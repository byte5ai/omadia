/**
 * ADR-0386 — when a lead's own bot is added to a conversation, its direct
 * team members come along where the channel can do that, and every member
 * gets a recorded outcome. Availability decides first; a member without a bot
 * of its own is never replaced by another bot.
 */

import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';

import type { BotAddedEvent, CoInviteOutcome, CoInviteRequest, ConversationMembershipEvent } from '@idaria/channel-sdk';

import type { AuditEntryInput } from '../src/auth/adminAuditLog.js';
import type { TeamEdge, TeamInviteInput, TeamInviteRecord } from '../src/agentTeams/agentTeamStore.js';
import { TEAM_INVITE_ACTOR, TeamCoInvite, type TeamCoInviteDeps } from '../src/agentTeams/teamCoInvite.js';

const CHANNEL = 'testchat';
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
  /** what the kernel knows about people: channel user id → e-mail */
  readonly directory?: Readonly<Record<string, string>> | 'down';
}

function setup(world: World) {
  const records = new Map<string, TeamInviteRecord>();
  const clock = { now: 1_000_000 };
  const requests: CoInviteRequest[] = [];
  const audits: AuditEntryInput[] = [];
  const keyOf = (r: Pick<TeamInviteRecord, 'leadAgentId' | 'memberAgentId'>): string =>
    `${r.leadAgentId}>${r.memberAgentId}`;
  const store: TeamCoInviteDeps['store'] = {
    membersOf: async (leadAgentId: string): Promise<readonly TeamEdge[]> =>
      world.teams
        .filter(([lead]) => lead === leadAgentId)
        .map(([lead, member]) => ({ leadAgentId: lead, memberAgentId: member, createdBy: 'op', createdAt: new Date(0) })),
    invitesIn: async () => [...records.values()],
    recordInvite: async (input: TeamInviteInput): Promise<TeamInviteRecord> => {
      const record: TeamInviteRecord = {
        channelType: input.channelType,
        conversationId: input.conversationId,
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
        };
  const coInvite = new TeamCoInvite({
    store,
    identityOwnerFor: (_type, key) => Object.entries(world.bots).find(([, bot]) => bot === key)?.[0],
    agentById: (id) => ({ id, slug: id }),
    ownChannelKey: (slug) => world.bots[slug],
    isAvailableTo: (agentId, sender) => {
      if (world.unavailable?.includes(agentId)) return false;
      const only = world.onlyFor?.[agentId];
      return only === undefined || only === sender.principal;
    },
    providerFor: (type) => (type === CHANNEL ? provider : undefined),
    emailOfChannelUser: async (_type, user) => {
      if (world.directory === 'down') throw new Error('directory down');
      return world.directory?.[user.id];
    },
    audit: async (entry) => {
      audits.push(entry);
    },
    inviteTimeoutMs: 50,
    now: () => clock.now,
  });
  const statusOf = (lead: string, member: string): string | undefined =>
    records.get(`${lead}>${member}`)?.status;
  return { coInvite, records, requests, audits, statusOf, clock };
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
    assert.deepEqual(entry?.actor, { id: TEAM_INVITE_ACTOR });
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

  it('leaves out a member the inviting person may not address', async () => {
    const t = setup({ ...TEAM, onlyFor: { hr: 'user:someone-else@example.org' } });
    await t.coInvite.onBotAdded(botAdded('bot:mgmt'));
    assert.equal(t.statusOf('management', 'accounting'), 'invited');
    assert.equal(t.statusOf('management', 'hr'), 'not_available');
    assert.deepEqual(t.requests.map((r) => r.memberChannelKey), ['bot:acc'], 'the channel is never asked for it');
  });

  it('checks availability without a person when the channel names no inviter', async () => {
    const t = setup({ ...TEAM, onlyFor: { hr: 'user:marta@example.org' } });
    await t.coInvite.onBotAdded(botAdded('bot:mgmt', { addedBy: undefined }));
    assert.equal(t.statusOf('management', 'accounting'), 'invited', 'available to everyone');
    assert.equal(t.statusOf('management', 'hr'), 'not_available', 'named people only, and nobody is named');
    assert.equal(t.records.get('management>accounting')?.invitedBy, null);
  });

  it('knows a person the channel named without an e-mail from the kernel\'s own directory', async () => {
    const t = setup({
      ...TEAM,
      onlyFor: { hr: 'user:marta@example.org' },
      directory: { 'oid-marta': 'Marta@Example.org' },
    });
    await t.coInvite.onBotAdded(botAdded('bot:mgmt', { addedBy: { kind: 'teams-aad', id: 'oid-marta' } }));
    assert.equal(t.statusOf('management', 'hr'), 'invited');
    assert.equal(t.records.get('management>hr')?.invitedBy, 'user:marta@example.org');
  });

  it('fails closed for a person nobody can identify, and tells the operator why', async () => {
    for (const directory of [{}, 'down'] as const) {
      const t = setup({ ...TEAM, onlyFor: { hr: 'user:marta@example.org' }, directory });
      await t.coInvite.onBotAdded(botAdded('bot:mgmt', { addedBy: { kind: 'teams-aad', id: 'oid-marta' } }));
      assert.equal(t.statusOf('management', 'accounting'), 'invited', 'available to everyone');
      const hr = t.records.get('management>hr');
      assert.equal(hr?.status, 'not_available');
      assert.match(hr?.detail ?? '', /not known to this instance by e-mail/);
      assert.equal(hr?.invitedBy, 'user:teams-aad:oid-marta');
      assert.deepEqual(t.requests.map((r) => r.memberChannelKey), ['bot:acc']);
    }
  });

  it('gives no reason beyond the rule when the person is known and simply may not address the member', async () => {
    const t = setup({ ...TEAM, onlyFor: { hr: 'user:someone-else@example.org' } });
    await t.coInvite.onBotAdded(botAdded('bot:mgmt'));
    assert.equal(t.records.get('management>hr')?.detail, null);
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
    const t = setup({ ...TEAM, unavailable: ['hr'] });
    await t.coInvite.onBotAdded(botAdded('bot:mgmt'));
    assert.equal(t.statusOf('management', 'hr'), 'not_available');
    await t.coInvite.onBotAdded(botAdded('bot:hr'));
    assert.equal(t.statusOf('management', 'hr'), 'not_available');
  });

  it('does not ask again for a member that is in the conversation', async () => {
    const t = setup(TEAM);
    await t.coInvite.onBotAdded(botAdded('bot:mgmt'));
    assert.deepEqual(await t.coInvite.onBotAdded(botAdded('bot:mgmt')), []);
    assert.equal(t.requests.length, 2);
    assert.equal(t.audits.length, 1);
  });

  it('listens to `bot_added` only; presence and member changes invite nobody', async () => {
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
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(t.requests.length, 0);
    subscriber?.(base);
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(t.requests.length, 2);
  });
});
