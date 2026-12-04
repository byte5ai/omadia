/**
 * ADR-0379 — where a colleague is connected under an identity of its own, and
 * how its contribution goes out as its own message.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  InMemoryDisclosureSeenStore,
  type ConversationRoster,
  type ConversationSendProvider,
  type TargetedMessage,
  type TurnOrigin,
} from '@idaria/channel-sdk';
import { webAccountOrigin } from '@idaria/orchestrator';

import {
  createContributionDelivery,
  notConnectedMessage,
  type ContributionDeliveryDeps,
} from '../../src/consultation/contributionDelivery.js';

const BEN_APP = 'aaaa-ben';
const CHAT = '19:sales@thread.v2';
const ben = { kind: 'agent', agentId: 'b', slug: 'ben', displayName: 'Ben' } as const;

interface Sent {
  readonly conversationId: string;
  readonly message: TargetedMessage;
  readonly asChannelKey: string | undefined;
}

function provider(over: Partial<ConversationSendProvider> = {}) {
  const sent: Sent[] = [];
  const value: ConversationSendProvider = {
    channelType: 'teams',
    supports: { asChannelKey: true, aiLabel: true },
    sendToConversation: async (conversationId, message, opts) => {
      sent.push({ conversationId, message, asChannelKey: opts?.asChannelKey });
      return { outcome: 'delivered' };
    },
    ...over,
  };
  return { value, sent };
}

function delivery(over: Partial<ContributionDeliveryDeps> = {}, send = provider().value) {
  return createContributionDelivery({
    providers: { get: () => send },
    identityFor: (slug) => (slug === 'ben' ? { channelKey: `28:${BEN_APP}` } : undefined),
    botPresence: { botAppIdsIn: async (id) => (id === CHAT ? ['aaaa-anna', BEN_APP] : ['aaaa-anna']) },
    getRoster: async () => undefined,
    ...over,
  });
}

const group = (over: Partial<TurnOrigin> = {}): TurnOrigin => ({
  channelType: 'teams',
  scope: { kind: 'conversation', conversationId: CHAT },
  conversationType: 'group',
  channelConversationId: CHAT,
  ...over,
});

const connect = (d: ReturnType<typeof delivery>, origin: TurnOrigin | undefined, over: { userId?: string; unattended?: boolean; slug?: string } = {}) =>
  d.connect({
    agentSlug: over.slug ?? 'ben',
    ...(origin ? { origin } : {}),
    ...(over.userId !== undefined ? { userId: over.userId } : {}),
    unattended: over.unattended ?? false,
  });

describe('where a colleague is connected (ADR-0379)', () => {
  it('a Teams group with its own bot in it', async () => {
    assert.deepEqual(await connect(delivery(), group()), {
      connected: true,
      identity: { kind: 'channel', channelType: 'teams', conversationId: CHAT, channelKey: `28:${BEN_APP}` },
    });
  });

  it('not without its own bot: the shared default bot is nobody\'s identity', async () => {
    assert.deepEqual(await connect(delivery(), group(), { slug: 'default-agent' }), {
      connected: false,
      cause: 'no_own_identity',
    });
  });

  it('in a thread of a channel its bot is in (ADR-0386: a team that came along is there)', async () => {
    const CHANNEL = '19:general@thread.tacv2';
    const THREAD = `${CHANNEL};messageid=1796375021431`;
    const inChannel = delivery({
      botPresence: { botAppIdsIn: async (id) => (id === CHANNEL ? [BEN_APP] : []) },
    });
    assert.deepEqual(await connect(inChannel, group({ channelConversationId: THREAD })), {
      connected: true,
      identity: { kind: 'channel', channelType: 'teams', conversationId: THREAD, channelKey: `28:${BEN_APP}` },
    });
    // Another channel's thread, and a chat that only looks similar, stay closed.
    assert.deepEqual(
      await connect(inChannel, group({ channelConversationId: '19:other@thread.tacv2;messageid=1' })),
      { connected: false, cause: 'not_in_conversation' },
    );
    assert.deepEqual(await connect(inChannel, group({ channelConversationId: ';messageid=1' })), {
      connected: false,
      cause: 'not_in_conversation',
    });
  });

  it('not where its bot is not a member, nor when the presence lookup fails', async () => {
    const elsewhere = group({ channelConversationId: '19:other@thread.v2' });
    assert.deepEqual(await connect(delivery(), elsewhere), { connected: false, cause: 'not_in_conversation' });
    const broken = delivery({ botPresence: { botAppIdsIn: () => Promise.reject(new Error('db down')) } });
    assert.deepEqual(await connect(broken, group()), { connected: false, cause: 'not_in_conversation' });
  });

  it('not in a one-to-one chat, also when the channel does not say what it is', async () => {
    const d = delivery();
    assert.deepEqual(await connect(d, group({ conversationType: 'direct' })), {
      connected: false,
      cause: 'direct_conversation',
    });
    const { conversationType: _unknown, ...unstated } = group();
    assert.deepEqual(await connect(d, unstated), { connected: false, cause: 'direct_conversation' });
  });

  it('not on a channel that cannot post as a named identity', async () => {
    const plain = provider({ channelType: 'whatsapp', supports: {} }).value;
    assert.deepEqual(await connect(delivery({}, plain), group({ channelType: 'whatsapp' })), {
      connected: false,
      cause: 'channel_without_identities',
    });
  });

  it('on other channels the group roster as read by its own bot decides', async () => {
    const asked: string[] = [];
    const roster = { conversationType: 'group', participants: [] } as unknown as ConversationRoster;
    const inGroup = delivery({
      getRoster: async (_type, _id, opts) => {
        asked.push(opts.asChannelKey);
        return roster;
      },
    });
    const origin = group({ channelType: 'telegram', channelConversationId: '-100' });
    const connected = await connect(inGroup, origin);
    assert.equal(connected.connected, true);
    assert.deepEqual(asked, [`28:${BEN_APP}`]);
    assert.deepEqual(await connect(delivery(), origin), { connected: false, cause: 'not_in_conversation' });
  });

  it('in the web chat of a signed-in account, but not in a routine that delivers there', async () => {
    const id = '00000000-0000-4000-8000-000000000001';
    const web = webAccountOrigin(id);
    assert.deepEqual(await connect(delivery(), web, { userId: id }), { connected: true, identity: { kind: 'web' } });
    assert.deepEqual(await connect(delivery(), web, { userId: id, unattended: true }), {
      connected: false,
      cause: 'no_conversation',
    });
    assert.deepEqual(await connect(delivery(), undefined), { connected: false, cause: 'no_conversation' });
  });

  it('every refusal says what the person can do', () => {
    assert.match(notConnectedMessage('direct_conversation', 'Paul'), /one-to-one chat.*write to Paul directly/s);
    assert.match(notConnectedMessage('no_own_identity', 'Paul'), /no bot of its own/);
    assert.match(notConnectedMessage('not_in_conversation', 'Paul'), /add Paul to this conversation/);
    assert.match(notConnectedMessage('channel_without_identities', 'Paul'), /web chat/);
  });
});

describe('posting a contribution as the colleague\'s own message', () => {
  const identity = { kind: 'channel', channelType: 'teams', conversationId: CHAT, channelKey: `28:${BEN_APP}` } as const;

  it('goes out through its own bot with nothing but its words', async () => {
    const send = provider();
    assert.equal(await delivery({}, send.value).post(identity, ben, 'Das Budget reicht.'), 'delivered');
    assert.deepEqual(send.sent, [
      { conversationId: CHAT, message: { text: 'Das Budget reicht.', speaker: ben }, asChannelKey: `28:${BEN_APP}` },
    ]);
  });

  it('carries the AI line once where the channel has no label of its own', async () => {
    const send = provider({ supports: { asChannelKey: true } });
    const d = delivery(
      {
        disclosure: {
          disclosureFor: () => ({ text: 'Ben is an AI.' }) as never,
          seen: new InMemoryDisclosureSeenStore(),
        },
      },
      send.value,
    );
    await d.post(identity, ben, 'one');
    await d.post(identity, ben, 'two');
    assert.match(send.sent[0]!.message.text, /Ben is an AI\./);
    assert.equal(send.sent[1]!.message.text, 'two');
  });

  it('an unreachable or throwing provider, or one without named identities, is a failed post', async () => {
    const unreachable = provider({
      sendToConversation: async () => ({ outcome: 'unreachable', code: 'no_binding', message: 'gone' }),
    });
    assert.equal(await delivery({}, unreachable.value).post(identity, ben, 'x'), 'failed');
    const half = provider({
      sendToConversation: async () =>
        ({ outcome: 'unreachable', code: 'channel_error', message: 'part two', messageId: 'm1' }) as never,
    });
    assert.equal(await delivery({}, half.value).post(identity, ben, 'x'), 'partial');
    const throwing = provider({ sendToConversation: () => Promise.reject(new Error('boom')) });
    assert.equal(await delivery({}, throwing.value).post(identity, ben, 'x'), 'failed');
    const shared = provider({ supports: {} });
    assert.equal(await delivery({}, shared.value).post(identity, ben, 'x'), 'failed');
    assert.equal(shared.sent.length, 0, 'never through a shared bot');
  });
});
