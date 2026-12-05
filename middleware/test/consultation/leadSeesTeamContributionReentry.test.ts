/**
 * ADR-0390 — a verifier re-entry replays `consult` without running it. The
 * pass that is delivered writes the turn's row: it must keep what the
 * colleague contributed and the labels the colleague's message rests on,
 * although the handler that added them ran in the first pass only.
 */

import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';

import { InMemoryGrantStore } from '@idaria/channel-sdk';
import { InMemoryKnowledgeGraph } from '@idaria/knowledge-graph-inmemory';
import { InMemoryMemoryStore } from '@idaria/memory';
import type { AgentSpeaker } from '@idaria/plugin-api';

import type { ConsultOutcome, ConsultationPort } from '../../packages/harness-orchestrator/src/consultation/consultTool.js';
import type { DiscretionPort } from '../../packages/harness-orchestrator/src/discretion/port.js';
import type { LabelSet } from '../../packages/harness-orchestrator/src/discretion/labels.js';
import { MemberBaselineGrantStore } from '../../packages/harness-orchestrator/src/memberBaselineGrantStore.js';
import { SessionLogger } from '../../packages/harness-orchestrator/src/sessionLogger.js';
import { text, toolCalls, verifiedTurn } from '../_helpers/replayTurnFixture.js';
import { approved, blocked } from '../_helpers/verifierVerdictFixtures.js';

const HR_SYSTEM = '@idaria/agent-odoo-hr';
const member: AgentSpeaker = { kind: 'agent', agentId: 'l', slug: 'lohnbert', displayName: 'Lohnbert' };
const WORDING = '12 Personen sind aktiv.';

describe('ADR-0390: the delivered pass of a re-entered request keeps the contribution and its labels', () => {
  beforeEach(() => {
    mock.method(console, 'warn', () => undefined);
    mock.method(console, 'log', () => undefined);
    mock.method(console, 'error', () => undefined);
  });
  afterEach(() => mock.restoreAll());

  it('writes one row, with the member\'s wording and the member\'s source label', async () => {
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
    let consulted = 0;
    const port: ConsultationPort = {
      targetsFor: () => [{ slug: 'lohnbert', displayName: 'Lohnbert', teamMember: true }],
      consult: async (request): Promise<ConsultOutcome> => {
        consulted += 1;
        return {
          kind: 'answered',
          contribution: { id: `c${String(request.sequence)}`, speaker: member, text: WORDING, status: 'delivered' },
          labels: { labels: [{ kind: 'source', system: HR_SYSTEM, restricted: true, viaTeam: true }] },
          modelView: { kind: 'readable', text: WORDING },
          via: 'own_message',
        };
      },
      reachableSystemsFor: async () => new Set([HR_SYSTEM]),
    };
    const graph = new InMemoryKnowledgeGraph();
    const ask = toolCalls(['consult', { agent: 'lohnbert', request: 'Wie viele sind aktiv?' }]);
    const { service, model } = verifiedTurn({
      // Pass 1: consult, then an answer the verifier contradicts. Pass 2 (the
      // correction retry): the model calls consult again, which is replayed.
      responses: [ask, text('Das sind 13.'), ask, text('Das sind 12.')],
      verdicts: [blocked(), approved()],
      orchestrator: {
        agentId: 'ceo',
        knowledgeGraph: graph,
        audienceGrants: new MemberBaselineGrantStore(new InMemoryGrantStore()),
        consultation: port,
        discretion,
        sessionLogger: new SessionLogger(new InMemoryMemoryStore(), graph, undefined, 'ceo'),
      } as never,
    });
    const result = await service.chat({ userMessage: 'Wie viele sind wir?', sessionScope: 'chat-r', userId: 'anna' });
    assert.equal(consulted, 1, 'the colleague ran once');
    assert.equal(model.requests.length, 4, 'the request was re-entered');
    assert.match(JSON.stringify(result), /Das sind 12/);

    const turns = (await graph.getSession('ceo::chat-r'))?.turns ?? [];
    assert.equal(turns.length, 1, 'one row for the request');
    assert.deepEqual(turns[0]?.turn.props['colleagueContributions'], [{ speaker: 'Lohnbert', text: WORDING }]);
    const labels = stored.get(`turn|${turns[0]!.turn.id}`)?.labels ?? [];
    assert.ok(
      labels.some((l) => l.kind === 'source' && l.system === HR_SYSTEM && l.viaTeam === true),
      'the replayed consult brought the member\'s label into the delivered pass',
    );
  });
});
