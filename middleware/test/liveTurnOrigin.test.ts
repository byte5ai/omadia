/**
 * ADR 0376 — a running turn names what started it (`origin`) and, for a
 * consultation, the turn that asked (`asked_by_turn`). Every start path states
 * its origin itself; nothing is inferred afterwards, and a turn started inside
 * another turn does not inherit the outer turn's origin.
 *
 * The routine path is pinned in `routineRunner.test.ts`, the facilitation
 * engine's turn in `agentTurnService.test.ts`.
 */

import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';

import type { ChatAgent, ChatStreamEvent, ChatTurnInput, SemanticAnswer } from '@idaria/channel-sdk';
import type { Step } from '@idaria/conductor-core';
import {
  currentConsultation,
  readersOf,
  turnContext,
  unionLabels,
  type ConsultRequest,
  type OrchestratorRegistry,
} from '@idaria/orchestrator';

import { withAgentTurnExecution } from '../packages/harness-orchestrator/src/agentTurnExecution.js';
import {
  currentLiveTurnId,
  liveTurnStartOf,
  liveTurns,
  runWithLiveTurnOrigin,
  type LiveTurn,
  type LiveTurnOrigin,
} from '../packages/harness-orchestrator/src/liveTurns.js';
import { DISCUSSION_AUTHORIZATION } from '../src/conductor/discussionService.js';
import { RealStepEffects } from '../src/conductor/realStepEffects.js';
import {
  createConsultationBroker,
  type ConsultRegistryEntry,
  type ConsultationBrokerStore,
} from '../src/consultation/consultationBroker.js';
import type { ConsultationGrant } from '../src/consultation/consultationStore.js';
import { createDataActionRunner } from '../src/triggers/dataActions.js';
import { createKernelExecutors } from '../src/triggers/kernelExecutors.js';
import type { TriggerStore } from '../src/triggers/triggerStore.js';
import type { Trigger } from '../src/triggers/types.js';
import { webPersonaDelivery } from './_helpers/contributionDelivery.js';

const runningOf = (slug: string): LiveTurn[] =>
  liveTurns().snapshot().running.filter((turn) => turn.agentSlug === slug);

/** A chat agent, listed like every agent's, that records its own listed turn. */
function recordingAgent(slug: string, seen: LiveTurn[]): ChatAgent {
  return withAgentTurnExecution(
    {
      async chat(): Promise<SemanticAnswer> {
        const id = currentLiveTurnId();
        const own = runningOf(slug).find((turn) => turn.id === id);
        assert.ok(own, 'the turn is listed while it runs');
        seen.push(own);
        return { text: 'ok' } as SemanticAnswer;
      },
      async *chatStream(): AsyncGenerator<ChatStreamEvent> {
        const id = currentLiveTurnId();
        const own = runningOf(slug).find((turn) => turn.id === id);
        assert.ok(own, 'the stream is listed while it runs');
        seen.push(own);
        yield { type: 'text_delta', text: 'ok' };
      },
    } as unknown as ChatAgent,
    slug,
  );
}

async function drain(stream: AsyncGenerator<ChatStreamEvent>): Promise<void> {
  for await (const _event of stream) void _event;
}

describe('live turn origin: channel and web chat', () => {
  it('a channel turn is `channel`, without a ref: channel type and conversation name it', async () => {
    const seen: LiveTurn[] = [];
    await recordingAgent('origin-teams', seen).chat({
      userMessage: 'x',
      origin: {
        channelType: 'teams',
        scope: { kind: 'conversation', conversationId: 'teams-19:abc' },
        channelConversationId: '19:abc',
      },
    } as ChatTurnInput);
    assert.deepEqual(seen[0]?.origin, { kind: 'channel' });
    assert.equal(seen[0]?.channelType, 'teams');
    assert.equal(seen[0]?.askedByTurn, undefined);
  });

  it('a web chat turn is `web`', async () => {
    const seen: LiveTurn[] = [];
    await drain(
      recordingAgent('origin-web', seen).chatStream({
        userMessage: 'x',
        origin: { channelType: 'http', scope: { kind: 'personal', userId: 'u1' } },
      } as ChatTurnInput),
    );
    assert.deepEqual(seen[0]?.origin, { kind: 'web' });
  });

  it('a turn nothing states and no channel names has no origin', async () => {
    const seen: LiveTurn[] = [];
    await recordingAgent('origin-none', seen).chat({ userMessage: 'x' } as ChatTurnInput);
    assert.equal(seen[0]?.origin, undefined);
  });

  it('a stated origin wins over the channel the turn runs in', async () => {
    const seen: LiveTurn[] = [];
    const agent = recordingAgent('origin-stated', seen);
    await runWithLiveTurnOrigin({ kind: 'routine', ref: 'r-1' }, () =>
      agent.chat({
        userMessage: 'x',
        origin: { channelType: 'http', scope: { kind: 'personal', userId: 'u1' } },
      } as ChatTurnInput),
    );
    assert.deepEqual(seen[0]?.origin, { kind: 'routine', ref: 'r-1' });
    assert.equal(seen[0]?.channelType, 'web');
  });

  it('a turn started inside another turn does not inherit the outer origin', async () => {
    const seen: LiveTurn[] = [];
    const inner = recordingAgent('origin-inner', seen);
    const outer = withAgentTurnExecution(
      { chat: (input: ChatTurnInput) => inner.chat(input) } as unknown as ChatAgent,
      'origin-outer',
    );
    await runWithLiveTurnOrigin({ kind: 'trigger', ref: 't-1' }, () =>
      outer.chat({ userMessage: 'x' } as ChatTurnInput),
    );
    assert.equal(seen[0]?.origin, undefined);
  });

  it('a stream takes the stated origin; a turn started inside one of its steps does not', async () => {
    const seen: LiveTurn[] = [];
    const inner = recordingAgent('origin-stream-inner', seen);
    let outerId: string | undefined;
    let idInStep: string | undefined;
    const outer = withAgentTurnExecution(
      {
        async *chatStream(input: ChatTurnInput): AsyncGenerator<ChatStreamEvent> {
          outerId = runningOf('origin-stream-outer')[0]?.id;
          yield { type: 'text_delta', text: 'a' };
          idInStep = currentLiveTurnId();
          await inner.chat(input);
          yield { type: 'text_delta', text: 'b' };
        },
      } as unknown as ChatAgent,
      'origin-stream-outer',
    );
    await runWithLiveTurnOrigin({ kind: 'workflow', ref: 'wf-9' }, async () => {
      const stream = outer.chatStream({ userMessage: 'x' } as ChatTurnInput);
      assert.deepEqual(runningOf('origin-stream-outer'), [], 'not listed before the first step');
      await stream.next();
      assert.deepEqual(runningOf('origin-stream-outer')[0]?.origin, { kind: 'workflow', ref: 'wf-9' });
      await drain(stream);
    });
    assert.ok(outerId);
    assert.equal(idInStep, outerId, 'a later step still runs as the stream\'s turn');
    assert.equal(seen[0]?.origin, undefined);
  });

  it('the origin and the asking turn are what the route answers, ids only', () => {
    const origin: LiveTurnOrigin = { kind: 'workflow', ref: 'wf-1' };
    const start = runWithLiveTurnOrigin(origin, () => liveTurnStartOf('origin-start', { userMessage: 'secret' } as ChatTurnInput));
    assert.deepEqual(start, { agentSlug: 'origin-start', origin });
  });
});

describe('live turn origin: consultation', () => {
  const SALES_CHAT = 'teams:19:sales@thread.v2';
  const salesReaders = readersOf(['u-sales-1']);

  function store(): ConsultationBrokerStore {
    const grant: ConsultationGrant = {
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
    };
    return {
      getSwitches: async () => ({ consultable: true, mayConsult: true }),
      getGrant: async () => grant,
      startCall: async () => true,
      finishCall: async () => undefined,
      listActivePairs: async () => [{ fromSlug: 'origin-anna', toSlug: 'origin-ben' }],
    };
  }

  it('the broker states the asking turn; the asked turn is `consultation`', async () => {
    const seen: LiveTurn[] = [];
    const ben = withAgentTurnExecution(
      {
        async chat(): Promise<SemanticAnswer> {
          const scope = currentConsultation();
          assert.ok(scope);
          const id = currentLiveTurnId();
          const own = runningOf('origin-ben').find((turn) => turn.id === id);
          assert.ok(own);
          seen.push(own);
          scope.result.labels = unionLabels([{ kind: 'context', key: SALES_CHAT, readers: salesReaders }]);
          scope.result.wireAnswer = 'view';
          scope.result.shielded = true;
          return { text: 'answer' } as SemanticAnswer;
        },
      } as unknown as ChatAgent,
      'origin-ben',
    );
    const entry = (id: string, slug: string, agent: ChatAgent): ConsultRegistryEntry => ({
      agent: { id, slug, name: slug, identityLanguage: 'en' },
      plugins: [],
      built: { bundle: { agent } },
    });
    const registry = new Map([
      ['origin-anna', entry('a', 'origin-anna', {} as ChatAgent)],
      ['origin-ben', entry('b', 'origin-ben', ben)],
    ]);
    const broker = createConsultationBroker({ getDelivery: webPersonaDelivery, store: store(), getRegistry: () => registry });
    const teams = {
      channelType: 'teams',
      scope: { kind: 'conversation', conversationId: '19:sales@thread.v2' },
    } as const;
    const request: ConsultRequest = {
      fromAgentSlug: 'origin-anna',
      fromTurnId: 'orchestrator-turn-1',
      toAgentSlug: 'origin-ben',
      request: 'What do you think?',
      callsThisTurn: 0,
      sequence: 1,
      origin: teams,
      labels: unionLabels([{ kind: 'context', key: SALES_CHAT, readers: salesReaders }]),
      contextKey: SALES_CHAT,
      readers: salesReaders,
    };

    let annaTurn: string | undefined;
    const anna = withAgentTurnExecution(
      {
        chat: () => {
          annaTurn = currentLiveTurnId();
          return turnContext.run(
            {
              turnId: 'orchestrator-turn-1',
              turnDate: '2026-12-03',
              audienceFloor: async () => ({ capabilities: new Set<string>() }) as never,
            },
            async () => {
              const outcome = await broker.consult(request);
              assert.equal(outcome.kind, 'answered');
              return { text: 'done' } as SemanticAnswer;
            },
          );
        },
      } as unknown as ChatAgent,
      'origin-anna',
    );
    await anna.chat({ userMessage: 'x', origin: teams } as ChatTurnInput);

    assert.ok(annaTurn);
    assert.deepEqual(seen[0]?.origin, { kind: 'consultation' });
    assert.equal(seen[0]?.askedBy, 'origin-anna');
    assert.equal(seen[0]?.askedByTurn, annaTurn);
    assert.equal(seen[0]?.channelType, 'teams');
  });
});

describe('live turn origin: trigger firing', () => {
  it('a firing\'s turn is `trigger`, named by the trigger id', async () => {
    const seen: LiveTurn[] = [];
    const agent = recordingAgent('origin-erika', seen);
    const trigger = {
      id: '11111111-1111-1111-1111-111111111111',
      agentSlug: 'origin-erika',
      origin: 'agent',
      contextKind: 'conversation',
      contextId: 'teams:19:abc',
      deliveryChannel: 'teams',
      deliveryRef: { conversationId: '19:abc' },
      target: null,
      discretion: null,
      purpose: 'Überfällige Rechnungen',
      until: new Date('2026-12-31T00:00:00Z'),
      maxRuns: 10,
      runs: 0,
      modelCallsPerFiring: 4,
    } as unknown as Trigger;
    const exec = createKernelExecutors({
      store: {} as TriggerStore,
      dataActions: createDataActionRunner(() => new Map()),
      gate: {
        sendWindow: async () => ({ ok: true as const }),
        send: async () => ({ delivered: true as const }),
      },
      agentChat: () => agent,
    });
    await exec.turn(trigger, 'go', {
      purpose: 'Überfällige Rechnungen',
      occurrence: { dueAt: '2026-12-03T10:00:00.000Z' },
      checks: [],
      delivered: [],
    });
    assert.deepEqual(seen[0]?.origin, { kind: 'trigger', ref: trigger.id });
  });
});

describe('live turn origin: Conductor step', () => {
  function effects(slug: string, seen: LiveTurn[]): RealStepEffects {
    const agent = recordingAgent(slug, seen);
    const registry = {
      get: (s: string) => (s === slug ? { agent: { slug, id: `id-${slug}` }, built: { bundle: { agent } } } : undefined),
    } as unknown as OrchestratorRegistry;
    return new RealStepEffects({ getRegistry: () => registry });
  }
  const step = (agentId: string): Step => ({ id: 'ask', kind: 'agent', agentId, prompt: 'do it' }) as unknown as Step;

  it('a workflow step\'s turn is `workflow`, named by the workflow id', async () => {
    const seen: LiveTurn[] = [];
    await effects('origin-lena', seen).runAgentStep(step('origin-lena'), {}, { runId: 'run-1', workflowId: 'wf-1' });
    assert.deepEqual(seen[0]?.origin, { kind: 'workflow', ref: 'wf-1' });
  });

  it('a step of an agent discussion is `discussion`, named by its workflow id', async () => {
    const seen: LiveTurn[] = [];
    await effects('origin-max', seen).runAgentStep(
      step('origin-max'),
      { authorization: DISCUSSION_AUTHORIZATION, participants: ['origin-max', 'origin-lena'] },
      { runId: 'run-2', workflowId: 'wf-discussion' },
    );
    assert.deepEqual(seen[0]?.origin, { kind: 'discussion', ref: 'wf-discussion' });
  });

  it('a preview without a workflow row is `workflow` without a ref', async () => {
    const seen: LiveTurn[] = [];
    await effects('origin-pia', seen).runAgentStep(step('origin-pia'), {}, { runId: 'run-3', preview: true });
    assert.deepEqual(seen[0]?.origin, { kind: 'workflow' });
  });
});
