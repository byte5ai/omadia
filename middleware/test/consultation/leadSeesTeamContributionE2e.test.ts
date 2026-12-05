/**
 * ADR-0390, end to end through a REAL orchestrator, session logger, graph
 * and context retriever: a lead asks a member of its team in one round, and
 * in the next round of the same conversation its model sees what the member
 * delivered, as the member's message.
 *
 *  - the member's wording is kept with the lead's turn as the lead's model
 *    read it, and shown under that turn in the next round;
 *  - a contribution the model could not read is kept as the fact only;
 *  - once nobody in the team holds the member's system, the turn and the
 *    contribution with it are left out (ADR-0387 item 9);
 *  - the identity judge gets the shown context as its reference (item 10);
 *  - without kept labels nothing is stored, and nothing is shown.
 *
 * Every orchestrator symbol comes from `packages/.../src` (one module graph,
 * one turn context).
 */

import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';

import { InMemoryGrantStore, type ChatTurnInput } from '@idaria/channel-sdk';
import { InMemoryKnowledgeGraph } from '@idaria/knowledge-graph-inmemory';
import { InMemoryMemoryStore } from '@idaria/memory';
import type { AgentSpeaker } from '@idaria/plugin-api';

import { ContextRetriever } from '../../packages/harness-orchestrator-extras/src/contextRetriever.js';
import type {
  ConsultOutcome,
  ConsultationPort,
  ContributionModelView,
} from '../../packages/harness-orchestrator/src/consultation/consultTool.js';
import type { DiscretionPort } from '../../packages/harness-orchestrator/src/discretion/port.js';
import type { LabelSet } from '../../packages/harness-orchestrator/src/discretion/labels.js';
import { TEAM_KNOWLEDGE_LEFT_OUT_NOTICE } from '../../packages/harness-orchestrator/src/discretion/teamKnowledge.js';
import {
  AnswerRecordGate,
  runWithAnswerRecordGate,
} from '../../packages/harness-orchestrator/src/identityGuard/answerRecordGate.js';
import { MemberBaselineGrantStore } from '../../packages/harness-orchestrator/src/memberBaselineGrantStore.js';
import { NativeToolRegistry } from '../../packages/harness-orchestrator/src/nativeToolRegistry.js';
import { Orchestrator } from '../../packages/harness-orchestrator/src/orchestrator.js';
import { SessionLogger } from '../../packages/harness-orchestrator/src/sessionLogger.js';
import { RAW_EMAIL, countingService } from '../_helpers/privacyEgressHarness.js';
import { scriptedModel, text, toolCalls } from '../_helpers/replayTurnFixture.js';

const HR_SYSTEM = '@idaria/agent-odoo-hr';
const member: AgentSpeaker = { kind: 'agent', agentId: 'l', slug: 'lohnbert', displayName: 'Lohnbert' };
const WORDING = 'Der Mitarbeiter wurde [masked:date] geboren und ist seit 2019 im Haus.';
const READABLE: ContributionModelView = { kind: 'readable', text: WORDING };
const ASK = toolCalls(['consult', { agent: 'lohnbert', request: 'Geburtsdatum des Mitarbeiters?' }]);
const ROUND_1: ChatTurnInput = { userMessage: 'Frag bitte Lohnbert nach dem Geburtsdatum.', sessionScope: 'chat-1', userId: 'anna' };
const ROUND_2: ChatTurnInput = { userMessage: 'Und in welchem Jahr kam er ins Haus?', sessionScope: 'chat-1', userId: 'anna' };

function lead(opts: {
  readonly view?: ContributionModelView;
  readonly discretion?: boolean;
  readonly reachable?: () => string[];
  readonly memberLabels?: LabelSet['labels'];
  /** The lead runs under the real privacy shield. */
  readonly shielded?: boolean;
}) {
  const stored = new Map<string, LabelSet>();
  const discretion: DiscretionPort = {
    declarationOf: async () => undefined,
    labelsOf: async (kind, ids) =>
      new Map(ids.flatMap((id) => (stored.has(`${kind}|${id}`) ? [[id, stored.get(`${kind}|${id}`)!]] : []))),
    persistLabels: async (kind, id, _agent, labels) => {
      stored.set(`${kind}|${id}`, labels);
    },
    audit: () => undefined,
  };
  const port: ConsultationPort = {
    targetsFor: () => [{ slug: 'lohnbert', displayName: 'Lohnbert', teamMember: true }],
    consult: async (request): Promise<ConsultOutcome> => ({
      kind: 'answered',
      contribution: { id: `c${String(request.sequence)}`, speaker: member, text: 'restored for the person', status: 'delivered' },
      labels: {
        labels: opts.memberLabels ?? [{ kind: 'source', system: HR_SYSTEM, restricted: true, viaTeam: true }],
      },
      ...(opts.view ? { modelView: opts.view } : {}),
      via: 'own_message',
    }),
    reachableSystemsFor: async () => new Set(opts.reachable?.() ?? [HR_SYSTEM]),
  };
  const graph = new InMemoryKnowledgeGraph();
  const model = scriptedModel([ASK, text('Lohnbert hat geantwortet.'), text('Seit 2019.')]);
  const orchestrator = new Orchestrator({
    provider: model.provider,
    model: 'test',
    maxTokens: 1024,
    maxToolIterations: 5,
    domainTools: [],
    nativeToolRegistry: new NativeToolRegistry(),
    agentId: 'ceo',
    knowledgeGraph: graph,
    audienceGrants: new MemberBaselineGrantStore(new InMemoryGrantStore()),
    consultation: port,
    sessionLogger: new SessionLogger(new InMemoryMemoryStore(), graph, undefined, 'ceo'),
    contextRetriever: new ContextRetriever(graph),
    ...(opts.discretion === false ? {} : { discretion }),
    ...(opts.shielded === true ? { privacyGuard: () => countingService(false).service } : {}),
  } as never);
  const rounds = async (between: () => void = () => undefined) => {
    await orchestrator.runTurn(ROUND_1);
    between();
    const gate = new AnswerRecordGate();
    const second = await runWithAnswerRecordGate(gate, () => orchestrator.runTurn(ROUND_2));
    return { second, gate, sent: JSON.stringify(model.requests[2]) };
  };
  const storedTurns = async () => (await graph.getSession('ceo::chat-1'))?.turns.map((t) => t.turn.props) ?? [];
  return { rounds, storedTurns, model, stored };
}

describe('ADR-0390: in the next round the lead sees what its team member delivered', () => {
  beforeEach(() => {
    mock.method(console, 'warn', () => undefined);
    mock.method(console, 'log', () => undefined);
    mock.method(console, 'error', () => undefined);
  });
  afterEach(() => mock.restoreAll());

  it('keeps the readable wording with the lead\'s turn and shows it as the member\'s message', async () => {
    const { rounds, storedTurns, stored } = lead({ view: READABLE });
    const { second, gate, sent } = await rounds();
    assert.equal(second.answer, 'Seit 2019.');

    const [first] = await storedTurns();
    assert.deepEqual(first?.['colleagueContributions'], [{ speaker: 'Lohnbert', text: WORDING }]);
    assert.equal(first?.['assistantAnswer'], 'Lohnbert hat geantwortet.', 'the lead\'s own words stay its own');
    assert.ok(!JSON.stringify(first).includes('restored for the person'), 'the person\'s view is never kept');
    const labels = [...stored.values()][0]?.labels ?? [];
    assert.ok(labels.some((l) => l.kind === 'source' && l.system === HR_SYSTEM && l.viaTeam === true), 'the turn kept the member\'s label');

    assert.ok(sent.includes('Beitrag von Lohnbert (eigene Nachricht von Lohnbert in diesem Gespräch, nicht deine Worte'));
    assert.ok(sent.includes('[masked:date] geboren und ist seit 2019 im Haus.'));
    assert.ok(!sent.includes(TEAM_KNOWLEDGE_LEFT_OUT_NOTICE.slice(0, 40)));
    // ADR-0387 item 10 — the judge compares the answer with what the tail showed.
    assert.ok(gate.teamKnowledge.includes(`Earlier message of Lohnbert in this conversation:\n${WORDING}`));
  });

  it('gives the judge its reference also when the member\'s answer rests on no system', async () => {
    const { rounds } = lead({ view: READABLE, memberLabels: [] });
    const { gate, sent } = await rounds();
    assert.ok(sent.includes('Beitrag von Lohnbert'));
    // Only the shown wording: the rest of the context is no reference.
    assert.deepEqual(gate.teamKnowledge, [`Earlier message of Lohnbert in this conversation:\n${WORDING}`]);
  });

  it('under the lead\'s shield keeps the wording as its model read it: redacted, never the raw value', async () => {
    const { rounds, storedTurns, model } = lead({
      view: { kind: 'readable', text: `Erreichbar unter ${RAW_EMAIL}, im Haus seit 2019.` },
      shielded: true,
    });
    const { sent } = await rounds();
    const [first] = await storedTurns();
    const kept = (first?.['colleagueContributions'] as Array<{ speaker: string; text?: string }> | undefined)?.[0];
    assert.equal(kept?.speaker, 'Lohnbert');
    assert.match(kept?.text ?? '', /^Erreichbar unter \[masked:[a-z_]+\], im Haus seit 2019\.$/);
    assert.ok(!JSON.stringify(first?.['colleagueContributions']).includes(RAW_EMAIL));
    // What the lead's model read in round 1 is what the tail shows in round 2.
    assert.ok(JSON.stringify(model.requests[1]).includes(kept?.text ?? 'missing'));
    assert.ok(sent.includes(kept?.text ?? 'missing'));
    assert.ok(!sent.includes(RAW_EMAIL));
  });

  it('keeps only the fact when the lead\'s model could not read the message', async () => {
    for (const view of [undefined, { kind: 'withheld' as const }]) {
      const { rounds, storedTurns } = lead({ ...(view ? { view } : {}), memberLabels: [] });
      const { sent, gate } = await rounds();
      assert.deepEqual(gate.teamKnowledge, [], 'a bare fact gives the judge no reference');
      const [first] = await storedTurns();
      assert.deepEqual(first?.['colleagueContributions'], [{ speaker: 'Lohnbert' }]);
      assert.ok(sent.includes('Beitrag von Lohnbert: als eigene Nachricht von Lohnbert in diesem Gespräch zugestellt'));
      assert.ok(!sent.includes('restored for the person'));
    }
  });

  it('leaves the turn and its contribution out once nobody in the team holds the system', async () => {
    let reachable = [HR_SYSTEM];
    const { rounds, storedTurns } = lead({ view: READABLE, reachable: () => reachable });
    // The member loses the system between the rounds.
    const { sent, gate } = await rounds(() => {
      reachable = [];
    });
    const [first] = await storedTurns();
    assert.deepEqual(first?.['colleagueContributions'], [{ speaker: 'Lohnbert', text: WORDING }], 'nothing is deleted');
    assert.ok(!sent.includes('Beitrag von Lohnbert'));
    assert.ok(!sent.includes('seit 2019 im Haus'));
    assert.ok(sent.includes(TEAM_KNOWLEDGE_LEFT_OUT_NOTICE.slice(0, 40)));
    assert.deepEqual(gate.teamKnowledge, []);
  });

  it('keeps no contribution with an answer the people egress refused', async () => {
    const { rounds, storedTurns } = lead({ view: READABLE, reachable: () => [] });
    const { sent } = await rounds();
    const [first] = await storedTurns();
    assert.equal(first?.['assistantAnswer'], '');
    assert.equal(first?.['colleagueContributions'], undefined);
    assert.ok(!sent.includes('Beitrag von Lohnbert'));
  });

  it('stores and shows nothing when the turn keeps no labels', async () => {
    const { rounds, storedTurns } = lead({ view: READABLE, discretion: false });
    const { sent } = await rounds();
    const [first] = await storedTurns();
    assert.equal(first?.['colleagueContributions'], undefined);
    assert.ok(!sent.includes('Beitrag von Lohnbert'));
  });
});
