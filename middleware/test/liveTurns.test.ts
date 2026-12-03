/**
 * ADR 0368 — the list of running turns. A turn is listed from its first step
 * to its end, whichever way it ends, and the list carries where it runs and
 * which tools it waits for, nothing of what is said.
 */

import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';

import type { ChatAgent, ChatStreamEvent, ChatTurnInput, SemanticAnswer } from '@idaria/channel-sdk';
import express from 'express';

import { withAgentTurnExecution } from '../packages/harness-orchestrator/src/agentTurnExecution.js';
import {
  runAsConsultation,
  type ConsultationRunScope,
} from '../packages/harness-orchestrator/src/consultation/consultationScope.js';
import {
  LIVE_TURN_LINGER_MS,
  LIVE_TURN_MAX_AGE_MS,
  LiveTurnRegistry,
  liveTurns,
  noteLiveTurnEvent,
  trackLiveTurnTool,
} from '../packages/harness-orchestrator/src/liveTurns.js';
import { NativeToolRegistry } from '../packages/harness-orchestrator/src/nativeToolRegistry.js';
import { Orchestrator, type OrchestratorOptions } from '../packages/harness-orchestrator/src/orchestrator.js';
import { createOperatorTurnsRouter } from '../src/routes/operatorTurns.js';
import { scriptedModel, text, toolCalls } from './_helpers/replayTurnFixture.js';

const ofAgent = (slug: string) => liveTurns().snapshot().running.filter((turn) => turn.agentSlug === slug);
const endedOf = (slug: string) => liveTurns().snapshot().recent.filter((turn) => turn.agentSlug === slug);

const teamsInput = (text: string): ChatTurnInput =>
  ({
    userMessage: text,
    sessionScope: 'teams-19:abc',
    origin: {
      channelType: 'teams',
      scope: { kind: 'conversation', conversationId: 'teams-19:abc' },
      channelConversationId: '19:abc',
    },
  }) as ChatTurnInput;

/** A chat agent whose stream reports a tool call and waits at `gate` while it runs. */
function toolAgent(gate: Promise<void>, fail = false): ChatAgent {
  return {
    async chat(): Promise<SemanticAnswer> {
      await gate;
      if (fail) throw new Error('model down');
      return { text: 'ok' } as SemanticAnswer;
    },
    async *chatStream(): AsyncGenerator<ChatStreamEvent> {
      yield { type: 'tool_use', id: 'c1', name: 'odoo_search', input: { secret: 'never listed' } };
      await gate;
      if (fail) throw new Error('model down');
      yield { type: 'tool_result', id: 'c1', output: 'rows', durationMs: 1 };
      yield { type: 'text_delta', text: 'done' };
    },
  } as unknown as ChatAgent;
}

function gate(): { promise: Promise<void>; open: () => void } {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

describe('live turns: registry', () => {
  it('lists a turn while it runs and keeps it as recent for the linger time', () => {
    let now = 1_000;
    const registry = new LiveTurnRegistry(() => now);
    const turn = registry.begin({ agentSlug: 'hr', channelType: 'teams', conversationId: '19:abc' });
    turn.toolStarted('c1', 'odoo_search');
    assert.deepEqual(registry.snapshot().running, [
      {
        id: 'turn-1',
        agentSlug: 'hr',
        channelType: 'teams',
        conversationId: '19:abc',
        startedAt: 1_000,
        tools: [{ name: 'odoo_search', startedAt: 1_000 }],
        toolsUsed: ['odoo_search'],
      },
    ]);
    turn.toolEnded('c1');
    assert.deepEqual(registry.snapshot().running[0]?.tools, []);

    now += 500;
    turn.end();
    turn.end();
    const after = registry.snapshot();
    assert.equal(after.running.length, 0);
    assert.equal(after.recent.length, 1);
    assert.equal(after.recent[0]?.endedAt, 1_500);
    assert.deepEqual(after.recent[0]?.toolsUsed, ['odoo_search']);

    now += LIVE_TURN_LINGER_MS + 1;
    assert.equal(registry.snapshot().recent.length, 0);
  });

  it('drops a running turn nobody ever ended', () => {
    let now = 0;
    const registry = new LiveTurnRegistry(() => now);
    const turn = registry.begin({ agentSlug: 'hr' });
    now = LIVE_TURN_MAX_AGE_MS + 1;
    // a later start drops it too, so the list stays bounded when nobody reads
    const later = registry.begin({ agentSlug: 'sales' });
    assert.deepEqual(registry.snapshot().running.map((entry) => entry.agentSlug), ['sales']);
    later.end();
    now += LIVE_TURN_LINGER_MS + 1;
    // ending it late neither throws nor lists it again
    turn.end();
    assert.deepEqual(registry.snapshot(), { running: [], recent: [] });
  });
});

describe('live turns: every agent turn is listed', () => {
  it('a stream is listed with its channel and the tool it waits for, and leaves when it ends', async () => {
    const slug = 'live-stream-agent';
    const wait = gate();
    const agent = withAgentTurnExecution(toolAgent(wait.promise), slug);
    const stream = agent.chatStream(teamsInput('hello'));
    assert.equal(ofAgent(slug).length, 0, 'not listed before the first step');

    await stream.next();
    const [running] = ofAgent(slug);
    assert.equal(running?.channelType, 'teams');
    assert.equal(running?.conversationId, '19:abc');
    assert.deepEqual(running?.tools.map((tool) => tool.name), ['odoo_search']);
    assert.ok(!JSON.stringify(running).includes('never listed'));
    assert.ok(!JSON.stringify(running).includes('hello'));

    wait.open();
    for await (const _event of stream) void _event;
    assert.equal(ofAgent(slug).length, 0);
    assert.equal(endedOf(slug).length, 1);
  });

  it('a stream that throws leaves the list', async () => {
    const slug = 'live-failing-agent';
    const wait = gate();
    const stream = withAgentTurnExecution(toolAgent(wait.promise, true), slug).chatStream(teamsInput('x'));
    await stream.next();
    assert.equal(ofAgent(slug).length, 1);
    wait.open();
    await assert.rejects(stream.next(), /model down/);
    assert.equal(ofAgent(slug).length, 0);
  });

  it('a stream the consumer hangs up on leaves the list', async () => {
    const slug = 'live-abandoned-agent';
    const stream = withAgentTurnExecution(toolAgent(new Promise<void>(() => {})), slug).chatStream(teamsInput('x'));
    await stream.next();
    assert.equal(ofAgent(slug).length, 1);
    await stream.return(undefined);
    assert.equal(ofAgent(slug).length, 0);
  });

  it('a non-streamed call is listed while it runs, also when it fails', async () => {
    const slug = 'live-call-agent';
    const wait = gate();
    const call = withAgentTurnExecution(toolAgent(wait.promise, true), slug).chat({ userMessage: 'x' } as ChatTurnInput);
    assert.equal(ofAgent(slug).length, 1);
    assert.equal(ofAgent(slug)[0]?.channelType, undefined);
    wait.open();
    await assert.rejects(call, /model down/);
    assert.equal(ofAgent(slug).length, 0);
  });

  it('a non-streamed call lists the tools its loop runs, and the ones it has called', async () => {
    const slug = 'live-call-tools-agent';
    const wait = gate();
    const agent = withAgentTurnExecution(
      {
        async chat(): Promise<SemanticAnswer> {
          await trackLiveTurnTool('c1', 'seo_check', () => wait.promise);
          assert.deepEqual(ofAgent(slug)[0]?.tools, [], 'a settled call is no longer waited for');
          return { text: 'ok' } as SemanticAnswer;
        },
      } as unknown as ChatAgent,
      slug,
    );
    const call = agent.chat(teamsInput('x'));
    assert.deepEqual(ofAgent(slug)[0]?.tools.map((tool) => tool.name), ['seo_check']);
    wait.open();
    await call;
    assert.deepEqual(endedOf(slug)[0]?.toolsUsed, ['seo_check']);
    assert.deepEqual(endedOf(slug)[0]?.tools, []);
  });

  it('a non-streamed call lists the tool calls its runtime reports as events', async () => {
    const slug = 'live-call-events-agent';
    const agent = withAgentTurnExecution(
      {
        async chat(): Promise<SemanticAnswer> {
          noteLiveTurnEvent({ type: 'tool_use', id: 'c1', name: 'seo_check', input: {} });
          assert.deepEqual(ofAgent(slug)[0]?.tools.map((tool) => tool.name), ['seo_check']);
          noteLiveTurnEvent({ type: 'tool_result', id: 'c1', output: 'ok', durationMs: 1 });
          return { text: 'ok' } as SemanticAnswer;
        },
      } as unknown as ChatAgent,
      slug,
    );
    await agent.chat(teamsInput('x'));
    assert.deepEqual(endedOf(slug)[0]?.toolsUsed, ['seo_check']);
  });

  it('a tool that fails is no longer waited for, and its error reaches the loop', async () => {
    const slug = 'live-call-failing-tool-agent';
    const agent = withAgentTurnExecution(
      {
        async chat(): Promise<SemanticAnswer> {
          await assert.rejects(
            trackLiveTurnTool('c1', 'seo_check', () => Promise.reject(new Error('tool down'))),
            /tool down/,
          );
          assert.deepEqual(ofAgent(slug)[0]?.tools, []);
          return { text: 'ok' } as SemanticAnswer;
        },
      } as unknown as ChatAgent,
      slug,
    );
    await agent.chat(teamsInput('x'));
    assert.deepEqual(endedOf(slug)[0]?.toolsUsed, ['seo_check']);
  });

  it('what a tool starts reports to its own turn, never to the turn around it', async () => {
    const outer = 'live-outer-agent';
    const inner = 'live-inner-agent';
    const helper = withAgentTurnExecution(
      {
        async chat(): Promise<SemanticAnswer> {
          await trackLiveTurnTool('h1', 'helper_tool', async () => undefined);
          return { text: 'ok' } as SemanticAnswer;
        },
      } as unknown as ChatAgent,
      inner,
    );
    const agent = withAgentTurnExecution(
      {
        async chat(): Promise<SemanticAnswer> {
          await trackLiveTurnTool('c1', 'ask_helper', async () => {
            // a loop without a turn of its own (an unlisted helper) reports nowhere
            await trackLiveTurnTool('u1', 'unlisted_tool', async () => undefined);
            noteLiveTurnEvent({ type: 'tool_use', id: 'u2', name: 'unlisted_event', input: {} });
            await helper.chat(teamsInput('y'));
            for await (const _event of withAgentTurnExecution(toolAgent(Promise.resolve()), inner).chatStream(
              teamsInput('z'),
            )) {
              noteLiveTurnEvent({ type: 'tool_use', id: 'u3', name: 'inside_stream', input: {} });
            }
          });
          return { text: 'ok' } as SemanticAnswer;
        },
      } as unknown as ChatAgent,
      outer,
    );
    await agent.chat(teamsInput('x'));
    assert.deepEqual(endedOf(outer)[0]?.toolsUsed, ['ask_helper']);
    assert.deepEqual(
      endedOf(inner).map((turn) => turn.toolsUsed).sort(),
      [['helper_tool'], ['odoo_search']],
    );
  });

  it('outside a listed turn a tool runs as it is', async () => {
    assert.equal(await trackLiveTurnTool('c1', 'seo_check', async () => 7), 7);
    noteLiveTurnEvent({ type: 'tool_use', id: 'c1', name: 'seo_check', input: {} });
  });

  it('the web chat is listed under the routing type web, and a consulted agent names who asked', async () => {
    const asked = 'live-asked-agent';
    const asking = 'live-asking-agent';
    const wait = gate();
    const inner = withAgentTurnExecution(toolAgent(wait.promise), asked);
    const consultation = { agentSlug: asked, fromAgentSlug: asking } as unknown as ConsultationRunScope;
    const outer = withAgentTurnExecution(
      {
        chat: (input: ChatTurnInput) => runAsConsultation(consultation, () => inner.chat(input)),
      } as unknown as ChatAgent,
      asking,
    );
    const call = outer.chat({
      userMessage: 'x',
      origin: { channelType: 'http', scope: { kind: 'personal', userId: 'u1' } },
    } as ChatTurnInput);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(ofAgent(asking)[0]?.channelType, 'web');
    assert.equal(ofAgent(asking)[0]?.askedBy, undefined);
    assert.equal(ofAgent(asked)[0]?.askedBy, asking);
    wait.open();
    await call;
  });

  it('a turn started inside another agent\'s turn without a consultation names nobody', async () => {
    const step = 'live-step-agent';
    const opener = 'live-opener-agent';
    const wait = gate();
    const inner = withAgentTurnExecution(toolAgent(wait.promise), step);
    const outer = withAgentTurnExecution(
      { chat: (input: ChatTurnInput) => inner.chat(input) } as unknown as ChatAgent,
      opener,
    );
    const call = outer.chat({ userMessage: 'x' } as ChatTurnInput);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(ofAgent(step).length, 1);
    assert.equal(ofAgent(step)[0]?.askedBy, undefined);
    wait.open();
    await call;
  });
});

describe('live turns: the orchestrator\'s non-streamed loop', () => {
  it('a turn asked through chat() lists the tool it waits for and the tools it called', async () => {
    const slug = 'live-orchestrator-agent';
    const wait = gate();
    const started = gate();
    const registry = new NativeToolRegistry();
    registry.register('seo_check', {
      handler: async () => {
        started.open();
        await wait.promise;
        return 'score 80';
      },
      spec: {
        name: 'seo_check',
        description: 'seo_check (test tool)',
        input_schema: { type: 'object' as const, properties: {}, required: [] },
      } as never,
      domain: 'test.seo',
    });
    const orchestrator = new Orchestrator({
      provider: scriptedModel([toolCalls(['seo_check', { url: 'never listed' }]), text('done')]).provider,
      model: 'test',
      maxTokens: 1024,
      maxToolIterations: 4,
      domainTools: [],
      nativeToolRegistry: registry,
    } as OrchestratorOptions);

    const call = withAgentTurnExecution(orchestrator, slug).chat(teamsInput('check the page'));
    await started.promise;
    const [running] = ofAgent(slug);
    assert.equal(running?.channelType, 'teams');
    assert.deepEqual(running?.tools.map((tool) => tool.name), ['seo_check']);
    assert.ok(!JSON.stringify(running).includes('never listed'));

    wait.open();
    assert.match((await call).text, /^done/);
    const [ended] = endedOf(slug);
    assert.deepEqual(ended?.toolsUsed, ['seo_check']);
    assert.deepEqual(ended?.tools, []);
  });
});

describe('GET /api/v1/operator/turns', () => {
  it('answers running and recent turns with the plugin of each tool', async () => {
    let now = Date.parse('2026-12-02T10:00:00.000Z');
    const registry = new LiveTurnRegistry(() => now);
    const turn = registry.begin({
      agentSlug: 'hr',
      channelType: 'teams',
      conversationId: '19:abc',
      origin: { kind: 'channel' },
    });
    turn.toolStarted('c1', 'mcp__idaria__odoo_search');
    const done = registry.begin({
      agentSlug: 'sales',
      askedBy: 'hr',
      askedByTurn: turn.id,
      origin: { kind: 'consultation' },
    });
    registry.begin({ agentSlug: 'ops', origin: { kind: 'trigger', ref: 't-1' } });
    registry.begin({ agentSlug: 'misc' });
    done.toolStarted('c2', 'remember');
    now += 1_000;
    done.end();

    const app = express();
    app.use(
      '/turns',
      createOperatorTurnsRouter({
        snapshot: () => registry.snapshot(),
        toolOwner: (name) => (name === 'odoo_search' ? 'de.byte5.integration.odoo' : undefined),
        now: () => now,
      }),
    );
    const server = app.listen(0);
    try {
      const address = server.address();
      assert.ok(address && typeof address === 'object');
      const res = await fetch(`http://127.0.0.1:${String(address.port)}/turns`);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('cache-control'), 'no-store');
      assert.deepEqual(await res.json(), {
        running: [
          {
            id: 'turn-1',
            agent_slug: 'hr',
            channel_type: 'teams',
            conversation_id: '19:abc',
            asked_by: null,
            asked_by_turn: null,
            origin: { kind: 'channel', ref: null },
            started_at: '2026-12-02T10:00:00.000Z',
            ended_at: null,
            tools: [
              { name: 'odoo_search', plugin_id: 'de.byte5.integration.odoo', started_at: '2026-12-02T10:00:00.000Z' },
            ],
            tools_used: [{ name: 'odoo_search', plugin_id: 'de.byte5.integration.odoo' }],
          },
          {
            id: 'turn-3',
            agent_slug: 'ops',
            channel_type: null,
            conversation_id: null,
            asked_by: null,
            asked_by_turn: null,
            origin: { kind: 'trigger', ref: 't-1' },
            started_at: '2026-12-02T10:00:00.000Z',
            ended_at: null,
            tools: [],
            tools_used: [],
          },
          {
            id: 'turn-4',
            agent_slug: 'misc',
            channel_type: null,
            conversation_id: null,
            asked_by: null,
            asked_by_turn: null,
            origin: null,
            started_at: '2026-12-02T10:00:00.000Z',
            ended_at: null,
            tools: [],
            tools_used: [],
          },
        ],
        recent: [
          {
            id: 'turn-2',
            agent_slug: 'sales',
            channel_type: null,
            conversation_id: null,
            asked_by: 'hr',
            asked_by_turn: 'turn-1',
            origin: { kind: 'consultation', ref: null },
            started_at: '2026-12-02T10:00:00.000Z',
            ended_at: '2026-12-02T10:00:01.000Z',
            tools: [],
            tools_used: [{ name: 'remember', plugin_id: null }],
          },
        ],
        linger_ms: LIVE_TURN_LINGER_MS,
        generated_at: '2026-12-02T10:00:01.000Z',
      });
    } finally {
      server.close();
    }
  });
});
