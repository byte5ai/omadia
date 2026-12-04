/**
 * ADR-0387 item 9, end to end through a REAL orchestrator: a lead's earlier
 * turn holds figures a member of its team read for it.
 *
 *  - while a direct member holds that system, the turn is recalled and the
 *    answer goes out;
 *  - once nobody in the team holds it, the recall leaves the turn out, the
 *    model is told that it cannot ask anyone in its team, and its honest
 *    answer goes out;
 *  - a recall that brings the turn in all the same is caught at the people
 *    egress: the answer is withheld with a line that says so and names nobody.
 *
 * Every runtime symbol comes from the built `@idaria/orchestrator`.
 */

import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';

import type { LlmProvider, LlmRequest, LlmResponse } from '@idaria/llm-provider';
import { InMemoryGrantStore, type ChatTurnInput } from '@idaria/channel-sdk';
import type { KnowledgeGraph } from '@idaria/plugin-api';
import type { AssembleForBudgetInput } from '@idaria/orchestrator-extras';
import {
  MemberBaselineGrantStore,
  NativeToolRegistry,
  AnswerRecordGate,
  Orchestrator,
  TEAM_KNOWLEDGE_LEFT_OUT_NOTICE,
  runWithAnswerRecordGate,
  answerWithheldText,
  isAnswerWithheldText,
  readersOf,
  unionLabels,
  type DiscretionAuditEntry,
  type DiscretionPort,
  type LabelSet,
} from '@idaria/orchestrator';

import { textResponse } from '../_helpers/privacyEgressHarness.js';

const LEDGER = '@idaria/agent-odoo-accounting';
const TEAM_TURN = 'turn:board:2026-12-01';
const FIGURES = '[Earlier] Accounting reports 68 open invoices.';
const OTHER = '[Earlier] The board meets on Thursday.';

const capabilities = {
  tools: true,
  vision: true,
  streaming: true,
  promptCaching: true,
  forcedToolChoice: true,
  parallelToolCalls: true,
} as const;

function scripted(responses: LlmResponse[], requests: LlmRequest[]): LlmProvider {
  return {
    id: 'anthropic',
    capabilities,
    complete: async (req: LlmRequest) => {
      requests.push(req);
      const next = responses.shift();
      if (!next) throw new Error('no scripted response left');
      return next;
    },
    stream: () => {
      throw new Error('not streamed');
    },
    classifyError: () => ({ retryable: false, kind: 'other' as const }),
  } as unknown as LlmProvider;
}

const knowledgeGraph = new Proxy(
  {},
  {
    get(_target, prop) {
      if (prop === 'resolveOrCreateChannelIdentity') {
        return async (input: { channelUserId: string }) => ({ idariaUserId: input.channelUserId });
      }
      return undefined;
    },
  },
) as unknown as KnowledgeGraph;

/** The lead, with one earlier turn that kept the member's source. */
function management(opts: { reachable: () => string[]; retrieverAsks: boolean; answer: string }) {
  const stored = new Map<string, LabelSet>([
    [
      `turn|${TEAM_TURN}`,
      unionLabels([
        { kind: 'context', key: 'owner:u-board', readers: readersOf(['u-board']) },
        { kind: 'source', system: LEDGER, restricted: true, viaTeam: true },
      ]),
    ],
  ]);
  const audits: DiscretionAuditEntry[] = [];
  const discretion: DiscretionPort = {
    declarationOf: async () => undefined,
    labelsOf: async (kind, ids) =>
      new Map(ids.flatMap((id) => (stored.has(`${kind}|${id}`) ? [[id, stored.get(`${kind}|${id}`)!]] : []))),
    persistLabels: async (kind, id, _agent, labels) => {
      stored.set(`${kind}|${id}`, labels);
    },
    audit: (entry) => audits.push(entry),
  };
  const requests: LlmRequest[] = [];
  let teamLookups = 0;
  const agent = new Orchestrator({
    provider: scripted([textResponse(opts.answer)], requests),
    model: 'test',
    maxTokens: 1024,
    maxToolIterations: 2,
    domainTools: [],
    nativeToolRegistry: new NativeToolRegistry(),
    agentId: 'management',
    knowledgeGraph,
    discretion,
    audienceGrants: new MemberBaselineGrantStore(new InMemoryGrantStore()),
    consultation: {
      targetsFor: () => [],
      consult: async () => {
        throw new Error('not consulted');
      },
      reachableSystemsFor: async () => {
        teamLookups += 1;
        return new Set(opts.reachable());
      },
    },
    sessionLogger: { log: async () => ({ turnExternalId: 'turn:board:now' }) },
    contextRetriever: {
      assembleForBudget: async (input: AssembleForBudgetInput) => {
        const out = opts.retrieverAsks
          ? await input.leaveOut?.({ turnIds: [TEAM_TURN], memorableIds: [], processIds: [] })
          : undefined;
        const kept = !out?.turnIds.has(TEAM_TURN);
        return {
          text: kept ? `${FIGURES}\n${OTHER}` : OTHER,
          included: kept ? [{ turnId: TEAM_TURN, score: 1, chars: 10, reason: 'tail', origin: 'tail' }] : [],
          excluded: [],
          recalled: { plans: [], processes: [], insights: [] },
          stats: { candidatePool: 1, compactMode: false, tokensUsed: 10 },
        };
      },
    },
  } as never);
  // The identity guard wraps a turn from outside and opens its record gate.
  const gate = new AnswerRecordGate();
  const ask = () =>
    runWithAnswerRecordGate(gate, () =>
      agent.chat({ userMessage: 'How many invoices are open?', sessionScope: 'board', userId: 'u-board' } as ChatTurnInput),
    );
  return { ask, requests, audits, teamLookups: () => teamLookups, judgeReference: () => gate.teamKnowledge };
}

const promptOf = (requests: LlmRequest[]) => JSON.stringify(requests[0]);

describe('ADR-0387 item 9, end to end: remembered team figures and their basis', () => {
  beforeEach(() => {
    mock.method(console, 'error', () => undefined);
    mock.method(console, 'warn', () => undefined);
  });
  afterEach(() => mock.restoreAll());

  it('a direct member holds the system: the earlier turn is recalled and the answer goes out', async () => {
    const lead = management({ reachable: () => [LEDGER], retrieverAsks: true, answer: 'Still 68 open invoices.' });
    const result = await lead.ask();
    assert.match(promptOf(lead.requests), /68 open invoices/);
    assert.ok(!promptOf(lead.requests).includes('cannot ask anyone in your team'));
    assert.equal(result.text.includes('68 open invoices'), true);
    assert.equal(lead.teamLookups(), 1, 'the team is looked up once per turn, for recall and egress together');
    // ADR-0387 item 10 — what it recalled of its team is the identity judge's reference.
    assert.deepEqual(lead.judgeReference(), [`${FIGURES}\n${OTHER}`]);
  });

  it('nobody in the team holds it: the turn is left out, the model is told, its honest answer goes out', async () => {
    const lead = management({
      reachable: () => [],
      retrieverAsks: true,
      answer: 'I cannot ask anyone in my team about this at the moment.',
    });
    const result = await lead.ask();
    const prompt = promptOf(lead.requests);
    assert.ok(!prompt.includes('68'), 'the figures never reach the model');
    assert.ok(prompt.includes(TEAM_KNOWLEDGE_LEFT_OUT_NOTICE.slice(0, 60)), 'the model knows something is missing');
    assert.match(prompt, /Thursday/, 'the rest of what it remembers stays');
    assert.match(result.text, /cannot ask anyone in my team/);
    assert.equal(isAnswerWithheldText(result.text), false, 'nothing had to be withheld');
    assert.deepEqual(lead.judgeReference(), [], 'and the judge gets no figures either');
    assert.equal(lead.teamLookups(), 1, 'the team is looked up once per turn');
  });

  it('the net: a recall that brings the turn in all the same is withheld, honestly and without a name', async () => {
    const lead = management({ reachable: () => [], retrieverAsks: false, answer: 'Accounting said 68 open invoices.' });
    const result = await lead.ask();
    assert.equal(result.text.includes('68'), false);
    assert.ok(result.text.includes(answerWithheldText('en', 'team')) || result.text.includes(answerWithheldText('de', 'team')));
    assert.doesNotMatch(result.text, /accounting|odoo/i);
    const refusal = lead.audits.find((a) => a.egress === 'people' && !a.allowed);
    assert.deepEqual(refusal?.violations, [`source:${LEDGER}:team_source_unreachable`]);
  });
});
