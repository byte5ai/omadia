import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';

import type { ChannelResolveResult, ChatAgent, ChatStreamEvent, ChatTurnInput } from '@idaria/channel-sdk';
import { unionLabels, type ConsultOutcome, type ConsultTarget, type RoutedSender } from '@idaria/orchestrator';

import type { ChannelManifestBlock } from '../../src/api/admin-v1.js';
import { createOrchestratorDispatcher } from '../../src/channels/orchestratorDispatcher.js';
import { createConsultationBroker, type ConsultationBrokerStore } from '../../src/consultation/consultationBroker.js';
import { COLLEAGUE_HIDDEN_MESSAGE } from '../../src/consultation/contributionDelivery.js';
import { webPersonaDelivery } from '../_helpers/contributionDelivery.js';

/**
 * ADR-0382 — a canvas turn addressed to an agent is taken by the channel's
 * service (the canvas helper), not by the management layer's chat agent. The
 * agent's consultations inside it still see the sender: a colleague not
 * available to that person is neither listed nor consulted.
 */

const canvasBlock: ChannelManifestBlock = {
  transport: { kind: 'websocket', routes: [], verify_signature: false },
  capabilities: ['text', 'canvas'],
  adapters: ['text'],
  dispatch_service: 'canvasChatAgent',
};

const AVAILABLE_TO = 'user:anna@example.com';

function registryEntry(id: string, slug: string, ran: string[]) {
  return {
    agent: { id, slug, name: slug, identityLanguage: 'en' },
    plugins: [],
    built: {
      bundle: {
        agent: {
          chat: () => {
            ran.push(slug);
            return Promise.resolve({ text: 'Yes.' });
          },
        },
      },
    },
  };
}

function setup() {
  const ran: string[] = [];
  const store: ConsultationBrokerStore = {
    getSwitches: () => Promise.resolve({ consultable: true, mayConsult: true }),
    getGrant: () =>
      Promise.resolve({
        fromAgentId: 'a',
        toAgentId: 'b',
        channelScope: null,
        allowedCapabilities: [],
        memoryAccess: 'none',
        disclosure: {},
        maxCallsPerTurn: 2,
        maxCallsPerDay: 50,
        createdBy: 'op',
        createdAt: new Date(),
        updatedBy: null,
        updatedAt: new Date(),
      }),
    startCall: () => Promise.resolve(true),
    finishCall: () => Promise.resolve(),
    listActivePairs: () => Promise.resolve([{ fromSlug: 'anna', toSlug: 'ben' }]),
  };
  const registry = new Map([
    ['anna', registryEntry('a', 'anna', ran)],
    ['ben', registryEntry('b', 'ben', ran)],
  ]);
  const broker = createConsultationBroker({
    getDelivery: webPersonaDelivery,
    store,
    getRegistry: () => registry as never,
    isAvailableTo: (_agentId, sender: RoutedSender) => sender.principal === AVAILABLE_TO,
  });

  // The canvas helper: inside the agent's turn it lists and asks colleagues
  // the way the agent's `consult` tool does.
  const seen: Array<{ targets: readonly ConsultTarget[]; outcome: ConsultOutcome }> = [];
  const service: ChatAgent = {
    chat: () => Promise.resolve({ text: 'service' }),
    async *chatStream(_input: ChatTurnInput): AsyncGenerator<ChatStreamEvent> {
      const targets = broker.targetsFor('anna');
      const outcome = await broker.consult({
        fromAgentSlug: 'anna',
        fromTurnId: 'turn-1',
        toAgentSlug: 'ben',
        request: 'What do you think?',
        callsThisTurn: 0,
        sequence: 1,
        labels: unionLabels([]),
        readers: { kind: 'unknown' } as never,
      });
      seen.push({ targets, outcome });
      yield { type: 'done', answer: 'service', toolCalls: 0, iterations: 1 };
    },
  } as ChatAgent;
  const dispatcher = createOrchestratorDispatcher({
    getChannelBlock: () => canvasBlock,
    getAgentBundle: (name) => (name === 'canvasChatAgent' ? { agent: service } : undefined),
    channelTypeFor: () => 'canvas',
    resolveAgent: (): ChannelResolveResult => ({ decision: 'bound', chatAgent: service }),
  });
  return { broker, dispatcher, seen, ran };
}

async function canvasTurn(dispatcher: ReturnType<typeof setup>['dispatcher'], email: string): Promise<void> {
  for await (const event of dispatcher.streamTurn({
    scope: 'canvas::c1',
    channelId: 'de.byte5.channel.idaria-ui',
    channelKey: 'c1',
    userRef: { kind: 'custom', id: 'u1', email },
    text: 'Ask Ben',
    metadata: { agentId: 'a' },
  })) {
    void event;
  }
}

describe('ADR-0382: a canvas turn consults only colleagues available to its sender', () => {
  it('a person the colleague is not available to: not listed, refused hidden, never run', async () => {
    const h = setup();
    await h.broker.refresh();
    await canvasTurn(h.dispatcher, 'other@example.com');
    const [turn] = h.seen;
    assert.ok(turn);
    assert.deepEqual(turn.targets, []);
    assert.ok(turn.outcome.kind === 'refused');
    assert.equal(turn.outcome.reason, 'not_available');
    assert.equal(turn.outcome.message, COLLEAGUE_HIDDEN_MESSAGE);
    assert.deepEqual(h.ran, [], 'the colleague never ran');
  });

  it('the person it is available to sees it listed', async () => {
    const h = setup();
    await h.broker.refresh();
    await canvasTurn(h.dispatcher, 'anna@example.com');
    assert.deepEqual(h.seen[0]?.targets.map((t) => t.slug), ['ben']);
    assert.notEqual(h.seen[0]?.outcome.kind === 'refused' && h.seen[0].outcome.reason, 'not_available');
  });
});
