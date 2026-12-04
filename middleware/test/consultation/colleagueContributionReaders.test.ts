/**
 * ADR-0390 — who else touches a turn's `colleagueContributions`:
 *  - a plugin's bounded graph read never hands them out (their reuse is
 *    decided by the turn's labels and team basis, which only the context
 *    tail checks);
 *  - the capture filter strips `<private>` blocks from a kept wording as it
 *    does from the two messages, for a knowledge turn and a tail-only one.
 */

import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';

import { InMemoryKnowledgeGraph } from '@idaria/knowledge-graph-inmemory';
import { turnContext, type GraphReadScope } from '@idaria/orchestrator';
import { CaptureFilter, CaptureFilteringKnowledgeGraph } from '@idaria/orchestrator-extras';
import type { GraphNode, TurnIngest } from '@idaria/plugin-api';

import { boundKnowledgeGraph, withoutColleagueContributions } from '../../src/platform/boundedGraphServices.js';

const SCOPE = 'atlas::web-1';
const KEPT = [{ speaker: 'Lohnbert', text: '12 Personen sind aktiv.' }];
const turn = (minute: number, extra: Partial<TurnIngest> = {}): TurnIngest => ({
  scope: SCOPE,
  time: `2026-12-04T17:${String(minute).padStart(2, '0')}:00.000Z`,
  userMessage: 'Wie viele sind wir?',
  assistantAnswer: 'Siehe Lohnberts Nachricht.',
  entityRefs: [],
  userId: 'u-a',
  ...extra,
});

describe('ADR-0390: a plugin read of a turn carries no colleague contribution', () => {
  it('withoutColleagueContributions drops the property from a Turn and leaves everything else', () => {
    const node = { id: 't', type: 'Turn', props: { userMessage: 'q', colleagueContributions: KEPT } } as unknown as GraphNode;
    assert.deepEqual(withoutColleagueContributions(node).props, { userMessage: 'q' });
    assert.deepEqual(node.props['colleagueContributions'], KEPT, 'the stored node is not changed');
    const plain = { id: 'e', type: 'OdooEntity', props: { colleagueContributions: 'x' } } as unknown as GraphNode;
    assert.equal(withoutColleagueContributions(plain), plain);
  });

  it('getSession and getNeighbors of the bounded graph strip it', async () => {
    const graph = new InMemoryKnowledgeGraph();
    const { turnId, sessionId } = await graph.ingestTurn(turn(38, { colleagueContributions: KEPT }));
    assert.deepEqual((await graph.getSession(SCOPE))?.turns[0]?.turn.props['colleagueContributions'], KEPT);

    const bound: GraphReadScope = { kind: 'user', userId: 'u-a', agentScopePrefix: 'atlas::', ownScope: SCOPE };
    const bounded = boundKnowledgeGraph(graph, '@test/plugin');
    const inTurn = <T>(fn: () => Promise<T>): Promise<T> =>
      turnContext.run(
        { turnId: 't-1', turnDate: '2026-12-04', agentSlug: 'atlas', graphReadScope: { value: bound } } as never,
        fn,
      );
    const session = await inTurn(() => bounded.getSession(SCOPE));
    assert.equal(session?.turns.length, 1);
    assert.equal(session?.turns[0]?.turn.props['assistantAnswer'], 'Siehe Lohnberts Nachricht.');
    assert.equal('colleagueContributions' in (session?.turns[0]?.turn.props ?? {}), false);

    const neighbours = await inTurn(() => bounded.getNeighbors(sessionId));
    const seen = neighbours.find((n) => n.id === turnId);
    if (seen) assert.equal('colleagueContributions' in seen.props, false);
    assert.ok(!JSON.stringify([session, neighbours]).includes('12 Personen'));
  });
});

describe('ADR-0390: the capture filter cleans a kept wording like the messages', () => {
  const filter = (score: number) =>
    new CaptureFilter({
      captureLevel: 'normal',
      defaultVisibility: 'team',
      significanceThreshold: 0.2,
      significanceScorer: { score: async () => ({ score }) },
      log: () => {},
    });
  const secret = [{ speaker: 'Lohnbert', text: 'Aktiv: 12. <private>Gehalt 5000</private> Stand heute.' }, { speaker: 'Belegbert' }];

  for (const [label, score] of [['a knowledge turn', 0.9], ['a tail-only turn', 0.0]] as const) {
    it(`strips <private> blocks for ${label} and keeps the rest`, async () => {
      const inner = new InMemoryKnowledgeGraph();
      const wrapped = new CaptureFilteringKnowledgeGraph({ inner, filter: filter(score), log: () => {} });
      await wrapped.ingestTurn(turn(40, { colleagueContributions: secret }));
      const kept = (await inner.getSession(SCOPE))?.turns[0]?.turn.props['colleagueContributions'];
      assert.deepEqual(kept, [{ speaker: 'Lohnbert', text: 'Aktiv: 12.  Stand heute.' }, { speaker: 'Belegbert' }]);
    });
  }
});
