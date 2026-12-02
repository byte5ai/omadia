/**
 * ADR 0367 — the list of running turns. A turn is listed from its first step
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
} from '../packages/harness-orchestrator/src/liveTurns.js';
import { createOperatorTurnsRouter } from '../src/routes/operatorTurns.js';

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

describe('GET /api/v1/operator/turns', () => {
  it('answers running and recent turns with the plugin of each tool', async () => {
    let now = Date.parse('2026-12-02T10:00:00.000Z');
    const registry = new LiveTurnRegistry(() => now);
    const turn = registry.begin({ agentSlug: 'hr', channelType: 'teams', conversationId: '19:abc' });
    turn.toolStarted('c1', 'mcp__idaria__odoo_search');
    const done = registry.begin({ agentSlug: 'sales', askedBy: 'hr' });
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
            started_at: '2026-12-02T10:00:00.000Z',
            ended_at: null,
            tools: [
              { name: 'odoo_search', plugin_id: 'de.byte5.integration.odoo', started_at: '2026-12-02T10:00:00.000Z' },
            ],
            tools_used: [{ name: 'odoo_search', plugin_id: 'de.byte5.integration.odoo' }],
          },
        ],
        recent: [
          {
            id: 'turn-2',
            agent_slug: 'sales',
            channel_type: null,
            conversation_id: null,
            asked_by: 'hr',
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
