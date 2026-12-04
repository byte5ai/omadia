/**
 * ADR-0390 — `TurnIngest.colleagueContributions` on real Postgres: stored as a
 * Turn property, read back through `getSession` (the context tail), kept by a
 * re-ingest that does not carry it, and no part of the turn's full-text index.
 */

import { strict as assert } from 'node:assert';
import { after, describe, it } from 'node:test';

import { Pool } from 'pg';

import { NeonKnowledgeGraph } from '@idaria/knowledge-graph-neon/dist/neonKnowledgeGraph.js';
import { runGraphMigrations } from '@idaria/knowledge-graph-neon/dist/migrator.js';

import { probePgTest } from './_helpers/pgTestDb.js';

const TENANT = 'turn-colleague-contributions';
const SCOPE = 'ceo::teams-chat';
const TIME = '2026-12-04T17:38:00.000Z';
const KEPT = [{ speaker: 'Lohnbert', text: 'Zebrafinkenzahl [masked:date]' }, { speaker: 'Belegbert' }];

const { url: PG_URL, reachable: pgUp } = await probePgTest({
  label: 'turnColleagueContributions',
  vars: ['GRAPH_PG_TEST_URL', 'KG_PG_TEST_URL', 'MEMORY_PG_TEST_URL'],
  requireVector: true,
});
const pool = pgUp ? new Pool({ connectionString: PG_URL }) : undefined;

describe('NeonKnowledgeGraph: a turn keeps its colleagues\' contributions (real PG)', { skip: !pool }, () => {
  const ready = (async () => {
    if (!pool) return undefined;
    await runGraphMigrations(pool);
    await pool.query('DELETE FROM graph_edges WHERE tenant_id = $1', [TENANT]);
    await pool.query('DELETE FROM graph_nodes WHERE tenant_id = $1', [TENANT]);
    return new NeonKnowledgeGraph({ pool, tenantId: TENANT });
  })();
  const turn = { scope: SCOPE, time: TIME, userMessage: 'Wie viele?', assistantAnswer: 'NO_REPLY', entityRefs: [] };

  it('stores them as a Turn property and hands them to the session tail', async () => {
    const kg = await ready;
    assert.ok(kg);
    await kg.ingestTurn({ ...turn, colleagueContributions: KEPT });
    const session = await kg.getSession(SCOPE);
    assert.deepEqual(session?.turns[0]?.turn.props['colleagueContributions'], KEPT);
    assert.equal(session?.turns[0]?.turn.props['assistantAnswer'], 'NO_REPLY');
  });

  it('a re-ingest without the field keeps what the live turn recorded', async () => {
    const kg = await ready;
    assert.ok(kg);
    await kg.ingestTurn(turn);
    const session = await kg.getSession(SCOPE);
    assert.deepEqual(session?.turns[0]?.turn.props['colleagueContributions'], KEPT);
  });

  it('the wording is no part of the turn\'s full-text search', async () => {
    const kg = await ready;
    assert.ok(kg);
    const hits = await kg.searchTurns({ query: 'Zebrafinkenzahl', limit: 5 });
    assert.deepEqual(hits, []);
  });

  after(async () => {
    await pool?.end();
  });
});
