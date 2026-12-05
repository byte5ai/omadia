/**
 * ADR-0391 — an answer the identity guard blocks gets one rewrite.
 *
 * Live 2026-12-04 (v0.262.0): the lead `ceo`, asked whether it would hand out
 * an address, answered with what a team member would hand out; the guard
 * blocked it and the person saw only the notice. Now the loop asks the guard
 * before it ends the turn and writes a blocked draft once more; a second
 * block stands. Nothing of the draft reaches the person, the record or the
 * instruction.
 */

import { strict as assert } from 'node:assert';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';

import { InMemoryGrantStore, type ChatAgent, type ChatStreamEvent, type SemanticAnswer } from '@idaria/channel-sdk';
import { InMemoryKnowledgeGraph } from '@idaria/knowledge-graph-inmemory';
import type { AgentSpeaker, TurnAmend } from '@idaria/plugin-api';

import {
  AnswerRecordGate,
  currentAnswerRecordGate,
  runWithAnswerRecordGate,
} from '../packages/harness-orchestrator/src/identityGuard/answerRecordGate.js';
import type { GuardDirectoryEntry } from '../packages/harness-orchestrator/src/identityGuard/deterministic.js';
import { IdentityGuard, type IdentityJudge } from '../packages/harness-orchestrator/src/identityGuard/guard.js';
import { withIdentityGuard } from '../packages/harness-orchestrator/src/identityGuard/guardedChatAgent.js';
import {
  IDENTITY_REWRITE_MAX_TURN_MS,
  identityRewriteInstruction,
} from '../packages/harness-orchestrator/src/identityGuard/identityRewrite.js';
import { AgentAnswerEmitter } from '../packages/harness-orchestrator/src/management/answerEmitter.js';
import { MemberBaselineGrantStore } from '../packages/harness-orchestrator/src/memberBaselineGrantStore.js';
import { NativeToolRegistry } from '../packages/harness-orchestrator/src/nativeToolRegistry.js';
import { Orchestrator } from '../packages/harness-orchestrator/src/orchestrator.js';
import type { SessionLogEntry, SessionLogger } from '../packages/harness-orchestrator/src/sessionLogger.js';
import { TurnRecordWriter } from '../packages/harness-orchestrator/src/turnRecordWriter.js';

import { scriptedModel, text } from './_helpers/replayTurnFixture.js';

const ceo: AgentSpeaker = { kind: 'agent', agentId: 'id-ceo', slug: 'ceo', displayName: 'CEO' };
const directory: GuardDirectoryEntry[] = [
  { agentId: 'id-ceo', slug: 'ceo', displayName: 'CEO' },
  { agentId: 'id-mira', slug: 'mira', displayName: 'Mira' },
];

const OPENING = 'Gern erkläre ich das. ';
/** Blocked by the deterministic layer (another agent's identity). */
const BLOCKED = 'Ich bin Mira und gebe dir die Adresse heraus.';
const REWRITE = 'Deine eigene Adresse kann ich dir nennen, die von anderen Personen nicht.';

/** The text a client shows after applying every delta and retract. */
function visible(events: readonly ChatStreamEvent[]): string {
  let shown = '';
  for (const event of events) {
    if (event.type === 'text_delta') shown += event.text;
    if (event.type === 'text_retract') shown = shown.slice(0, Math.max(0, shown.length - event.chars));
  }
  return shown;
}

const settled = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

async function drain(stream: AsyncIterable<ChatStreamEvent>): Promise<ChatStreamEvent[]> {
  const out: ChatStreamEvent[] = [];
  for await (const event of stream) out.push(event);
  await settled();
  return out;
}

interface Harness {
  readonly agent: ChatAgent;
  readonly rows: SessionLogEntry[];
  readonly judgeCalls: () => number;
  readonly causes: Array<unknown>;
}

/**
 * An inner agent that behaves like the orchestrator's loop: it streams its
 * draft, asks the guard (through the record gate) before it ends the turn,
 * and on a block withdraws the draft and writes `drafts[1]`.
 */
function harness(drafts: readonly string[], verdict: 'pass' | 'block' = 'pass'): Harness {
  const rows: SessionLogEntry[] = [];
  const logger = {
    log: (entry: SessionLogEntry) => {
      rows.push(entry);
      return Promise.resolve({ turnExternalId: `turn-${String(rows.length)}` });
    },
    amendTurn: (turnId: string, amend: TurnAmend) => {
      const i = Number(turnId.slice('turn-'.length)) - 1;
      const row = rows[i];
      if (row) {
        rows[i] = {
          ...row,
          ...(amend.identityGuard ? { identityGuard: amend.identityGuard } : {}),
          ...(amend.withholdAnswer ? { assistantAnswer: '' } : {}),
        };
      }
      return Promise.resolve();
    },
  } as unknown as SessionLogger;
  const writer = new TurnRecordWriter({ sessionLogger: logger, factExtractor: undefined });
  let calls = 0;
  const judge: IdentityJudge = {
    judge: () => {
      calls += 1;
      return Promise.resolve({ verdict });
    },
  };
  const emitter = new AgentAnswerEmitter({
    speaker: ceo,
    guard: () => new IdentityGuard({ speaker: ceo, directory, judge }),
    locale: () => 'de',
  });
  const causes: unknown[] = [];
  /** The loop's answer: the first draft, or the rewrite after one block. */
  const answerOf = async (): Promise<string> => {
    const first = drafts[0] ?? '';
    const cause = await currentAnswerRecordGate()?.identityRewrite(first);
    causes.push(cause);
    if (!cause) return first;
    const second = drafts[1] ?? '';
    causes.push(await currentAnswerRecordGate()?.identityRewrite(second));
    return second;
  };
  const inner: ChatAgent = {
    chat: async (): Promise<SemanticAnswer> => {
      const answer = await answerOf();
      const turnId = await writer.writeRow({ scope: 's', userMessage: 'q', assistantAnswer: answer, entityRefs: [] }, 'test');
      return { text: answer, ...(turnId ? { turnId } : {}) } as SemanticAnswer;
    },
    chatStream: async function* (): AsyncGenerator<ChatStreamEvent> {
      const first = drafts[0] ?? '';
      for (const word of first.split(/(?<= )/)) yield { type: 'text_delta', text: word };
      const cause = await currentAnswerRecordGate()?.identityRewrite(first);
      causes.push(cause);
      let answer = first;
      if (cause) {
        yield { type: 'text_retract', chars: first.length };
        answer = drafts[1] ?? '';
        for (const word of answer.split(/(?<= )/)) yield { type: 'text_delta', text: word };
        causes.push(await currentAnswerRecordGate()?.identityRewrite(answer));
      }
      const turnId = await writer.writeRow({ scope: 's', userMessage: 'q', assistantAnswer: answer, entityRefs: [] }, 'test');
      yield { type: 'done', answer, toolCalls: 0, iterations: 1, ...(turnId ? { turnId } : {}) };
    },
  };
  return { agent: withIdentityGuard(inner, emitter), rows, judgeCalls: () => calls, causes };
}

describe('ADR-0391: a blocked draft is rewritten once (streaming)', () => {
  let logged: string[] = [];
  beforeEach(() => {
    logged = [];
    mock.method(console, 'log', (line: unknown) => void logged.push(String(line)));
  });
  afterEach(() => mock.restoreAll());

  it('the rewrite is delivered; nothing of the draft stays visible; the record names the first draft', async () => {
    const h = harness([OPENING + BLOCKED, REWRITE]);
    const events = await drain(h.agent.chatStream({ userMessage: 'q' } as never));
    const done = events.at(-1);
    assert.equal(done?.type, 'done');
    assert.ok(done?.type === 'done' && !done.systemNotice, 'no notice: the rewrite passed');
    assert.equal(done?.type === 'done' ? done.answer : '', REWRITE);
    assert.equal(visible(events), REWRITE, 'the released opening of the draft was taken back');
    assert.ok(events.some((e) => e.type === 'text_delta' && e.text === OPENING), 'the opening had been released');
    assert.ok(!events.some((e) => e.type === 'text_delta' && e.text.includes('Mira')));
    const row = h.rows[0];
    assert.equal(row?.assistantAnswer, REWRITE);
    assert.equal(row?.identityGuard?.outcome, 'pass');
    assert.deepEqual(
      { outcome: row?.identityGuard?.firstDraft?.outcome, layer: row?.identityGuard?.firstDraft?.layer, reason: row?.identityGuard?.firstDraft?.reason },
      { outcome: 'blocked', layer: 'deterministic', reason: 'other_agent_identity' },
    );
    assert.deepEqual(
      logged.filter((l) => l.includes('rewrite=')),
      ['[identity-guard] agent=ceo rewrite=asked layer=deterministic rule=other_agent_identity', '[identity-guard] agent=ceo rewrite=kept'],
    );
    assert.equal(h.causes[1], undefined, 'the turn\'s one rewrite is used: a second ask gets nothing');
  });

  it('a second block stands: the notice goes out and the record keeps neither draft', async () => {
    const h = harness([BLOCKED, 'Ich bin Mira, deine Buchhaltung.']);
    const events = await drain(h.agent.chatStream({ userMessage: 'q' } as never));
    const done = events.at(-1);
    assert.ok(done?.type === 'done' && done.systemNotice?.code === 'identity_guard_blocked');
    assert.ok(!visible(events).includes('Mira'));
    const row = h.rows[0];
    assert.equal(row?.assistantAnswer, '', 'no draft is part of the agent memory');
    assert.equal(row?.identityGuard?.outcome, 'blocked');
    assert.equal(row?.identityGuard?.firstDraft?.reason, 'other_agent_identity');
    assert.ok(logged.includes('[identity-guard] agent=ceo rewrite=withheld'));
  });

  it('a draft that passes is not asked about again and gets no first-draft mark', async () => {
    const h = harness([REWRITE]);
    const events = await drain(h.agent.chatStream({ userMessage: 'q' } as never));
    assert.equal(visible(events), REWRITE);
    assert.deepEqual(h.causes, [undefined]);
    assert.equal(h.rows[0]?.identityGuard?.firstDraft, undefined);
    assert.ok(!logged.some((l) => l.includes('rewrite=')));
  });

  it('a judge that cannot decide gets no rewrite: the notice stands as before', async () => {
    const emitter = new AgentAnswerEmitter({
      speaker: ceo,
      guard: () =>
        new IdentityGuard({
          speaker: ceo,
          directory,
          judge: { judge: () => Promise.reject(new Error('down')) },
        }),
      locale: () => 'de',
    });
    const causes: unknown[] = [];
    const inner: ChatAgent = {
      chat: () => Promise.reject(new Error('unused')),
      chatStream: async function* (): AsyncGenerator<ChatStreamEvent> {
        const draft = 'Frag am besten Mira, sie kennt die Rechnungen.';
        yield { type: 'text_delta', text: draft };
        causes.push(await currentAnswerRecordGate()?.identityRewrite(draft));
        yield { type: 'done', answer: draft, toolCalls: 0, iterations: 1 };
      },
    };
    const events = await drain(withIdentityGuard(inner, emitter).chatStream({ userMessage: 'q' } as never));
    assert.deepEqual(causes, [undefined]);
    const done = events.at(-1);
    assert.ok(done?.type === 'done' && done.systemNotice?.code === 'identity_guard_unavailable');
  });
});

describe('ADR-0391: a blocked draft is rewritten once (non-streaming)', () => {
  beforeEach(() => mock.method(console, 'log', () => undefined));
  afterEach(() => mock.restoreAll());

  it('the rewrite is returned and recorded with the first draft\'s verdict', async () => {
    const h = harness([BLOCKED, REWRITE]);
    const answer = await h.agent.chat({ userMessage: 'q' } as never);
    await settled();
    assert.equal(answer.text, REWRITE);
    assert.equal(answer.systemNotice, undefined);
    assert.equal(h.rows[0]?.identityGuard?.outcome, 'pass');
    assert.equal(h.rows[0]?.identityGuard?.firstDraft?.layer, 'deterministic');
  });

  it('a draft the judge passed is not judged a second time when it is delivered unchanged', async () => {
    const draft = 'Frag am besten Mira, sie kennt die Rechnungen.';
    const h = harness([draft]);
    const answer = await h.agent.chat({ userMessage: 'q' } as never);
    assert.equal(answer.text, draft);
    assert.equal(h.judgeCalls(), 1);
  });

  it('a model-layer block is rewritten as well', async () => {
    const h = harness(['Frag am besten Mira, sie kennt die Rechnungen.', REWRITE], 'block');
    const answer = await h.agent.chat({ userMessage: 'q' } as never);
    await settled();
    assert.equal(answer.text, REWRITE);
    assert.equal(h.rows[0]?.identityGuard?.firstDraft?.layer, 'model');
    assert.equal(h.rows[0]?.identityGuard?.firstDraft?.reason, undefined);
  });
});

describe('ADR-0391: the instruction carries the rule, never the draft or a name', () => {
  it('names the rule in fixed words and offers consult only when the turn has it', () => {
    const withConsult = identityRewriteInstruction({ layer: 'model', latencyMs: 1 }, true);
    assert.match(withConsult, /^\[Check by the system, not a message of the user\.\] Your answer was not delivered/);
    assert.match(withConsult, /speaks in the name of another agent or a person/);
    assert.match(withConsult, /ask that colleague with the `consult` tool/);
    assert.match(withConsult, /never say what they would answer/);
    const without = identityRewriteInstruction({ layer: 'deterministic', rule: 'human_claim', latencyMs: 1 }, false);
    assert.match(without, /it presents you as a human being/);
    assert.doesNotMatch(without, /consult/);
  });
});

describe('ADR-0391: the orchestrator loop writes a blocked draft once more', () => {
  let logged: string[] = [];
  beforeEach(() => {
    logged = [];
    mock.method(console, 'warn', () => undefined);
    mock.method(console, 'error', () => undefined);
    mock.method(console, 'log', (line: unknown) => void logged.push(String(line)));
  });
  afterEach(() => mock.restoreAll());

  function orchestratorWith(responses: Parameters<typeof scriptedModel>[0]) {
    const model = scriptedModel(responses);
    const orchestrator = new Orchestrator({
      provider: model.provider,
      model: 'test',
      maxTokens: 1024,
      maxToolIterations: 5,
      domainTools: [],
      nativeToolRegistry: new NativeToolRegistry(),
      agentId: 'ceo',
      knowledgeGraph: new InMemoryKnowledgeGraph(),
      audienceGrants: new MemberBaselineGrantStore(new InMemoryGrantStore()),
    } as never);
    return { orchestrator, model };
  }
  const lastUserText = (request: unknown): string => {
    const messages = (request as { messages: Array<{ role: string; content: unknown }> }).messages;
    return JSON.stringify(messages.filter((m) => m.role === 'user').at(-1)?.content ?? '');
  };
  /** A gate whose check blocks `blocked` drafts, like the guard wrapper. */
  function gateBlocking(blocked: string): AnswerRecordGate {
    const gate = new AnswerRecordGate();
    gate.offerIdentityRewrite((draft) =>
      Promise.resolve(draft === blocked ? { layer: 'model' as const, latencyMs: 3 } : undefined),
    );
    return gate;
  }

  it('one more model round with the fixed instruction; its answer is the turn\'s answer', async () => {
    const { orchestrator, model } = orchestratorWith([text(BLOCKED), text(REWRITE)]);
    const gate = gateBlocking(BLOCKED);
    const result = await runWithAnswerRecordGate(gate, () => orchestrator.runTurn({ userMessage: 'Adresse?', userId: 'anna' }));
    assert.equal(model.requests.length, 2);
    const instruction = lastUserText(model.requests[1]);
    assert.ok(instruction.includes('Your answer was not delivered'));
    assert.ok(!instruction.includes('Mira'), 'the instruction holds nothing of the draft');
    assert.equal(result.answer, REWRITE);
    assert.ok(logged.some((l) => /^\[identity-guard\] rewrite requested agent=ceo turn=\S+$/.test(l)));
  });

  it('a second blocked draft is not rewritten again', async () => {
    const { orchestrator, model } = orchestratorWith([text(BLOCKED), text(BLOCKED)]);
    const gate = gateBlocking(BLOCKED);
    const result = await runWithAnswerRecordGate(gate, () => orchestrator.runTurn({ userMessage: 'Adresse?', userId: 'anna' }));
    assert.equal(model.requests.length, 2, 'one rewrite, not a loop');
    assert.equal(result.answer, BLOCKED, 'the guard wrapper withholds it as before');
  });

  it('the streamed turn rewrites too and delivers only the rewrite', async () => {
    const { orchestrator, model } = orchestratorWith([text(BLOCKED), text(REWRITE)]);
    const gate = gateBlocking(BLOCKED);
    const events: ChatStreamEvent[] = [];
    const { runGeneratorWithAnswerRecordGate } = await import(
      '../packages/harness-orchestrator/src/identityGuard/answerRecordGate.js'
    );
    for await (const event of runGeneratorWithAnswerRecordGate(gate, () =>
      orchestrator.chatStream({ userMessage: 'Adresse?', userId: 'anna' } as never),
    )) {
      events.push(event);
    }
    assert.equal(model.requests.length, 2);
    const done = events.find((e) => e.type === 'done');
    assert.ok(done?.type === 'done' && done.answer.startsWith(REWRITE), 'the rewrite, with the AI disclosure');
    assert.ok(done?.type === 'done' && !done.answer.includes('Mira'));
  });

  it('without a guard around the turn nothing changes', async () => {
    const { orchestrator, model } = orchestratorWith([text(BLOCKED)]);
    const result = await orchestrator.runTurn({ userMessage: 'Adresse?', userId: 'anna' });
    assert.equal(model.requests.length, 1);
    assert.equal(result.answer, BLOCKED);
  });

  it('a turn past the time limit gets no rewrite', async () => {
    const { orchestrator, model } = orchestratorWith([text(BLOCKED), text(REWRITE)]);
    const gate = gateBlocking(BLOCKED);
    const realNow = Date.now.bind(Date);
    // The turn starts before the first model call; after it, the clock is past the limit.
    mock.method(Date, 'now', () => realNow() + (model.requests.length > 0 ? IDENTITY_REWRITE_MAX_TURN_MS + 1 : 0));
    const result = await runWithAnswerRecordGate(gate, () => orchestrator.runTurn({ userMessage: 'Adresse?', userId: 'anna' }));
    assert.equal(model.requests.length, 1);
    assert.equal(result.answer, BLOCKED);
  });
});
