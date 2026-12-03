/**
 * Memory-ACL plan, step 5 — lifecycle invariants on Neon, auto-merge: the
 * merge-candidate detector retires machine-made copies (ADR-0190) and access
 * must not widen without an ACL audit row (`lifecycle.ts`). Its own file and
 * world because it takes about half a minute; inside
 * `lifecycleCleanup.pg.test.ts` it pushed that file to ~95 s of the 120 s
 * file-scoped `--test-timeout`, and a slow runner tipped it over.
 */
import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';

import { createMergeCandidateDetector } from '@idaria/orchestrator-extras';
import type { EmbeddingClient } from '@idaria/plugin-api';

import { canariesIn } from './aclContract.js';
import { guarded, pool, world } from './lifecycle.js';
import { axis, mkGroup } from './seed.js';

describe('memory lifecycle invariants on Neon: auto-merge (memory-ACL plan step 5)', () => {
  it('auto-merge removes duplicates without widening access', async (t) => {
    const n = world();
    if (!n) return t.skip('no test database');
    const mks = n.seeded.world.byStore['memorable-knowledge'].filter((x) => x.tenant === 'main');
    const byCanary = new Map(mks.map((x) => [x.canary, x]));
    // The world's embedding: one axis per (owners × visibility) group.
    const embeddingClient = {
      async embed(text: string) {
        const item = byCanary.get(canariesIn(text)[0] ?? '');
        return item ? axis(mkGroup(item)) : axis(599);
      },
    } as unknown as EmbeddingClient;
    const detector = createMergeCandidateDetector({
      graph: n.seeded.stores.main.graph,
      embeddingClient,
      autoMergeThreshold: 0.9,
      minSimilarity: 0.9,
      // The whole group shares one axis; scan all of it so the copy is seen.
      topK: 1000,
      log: () => undefined,
    });
    const count = async (): Promise<number> =>
      Number((await pool!.query<{ c: string }>(
        `SELECT count(*) AS c FROM graph_nodes WHERE tenant_id = $1 AND type = 'MemorableKnowledge'`,
        [n.tenants.main],
      )).rows[0]!.c);
    const sources = mks.filter((x) => x.authorship === 'conversation' && x.provenance === 'protected');
    // ADR-0190: only a machine-made copy with the same text is retired; the
    // world's group mates differ in their canary and stay open pairs. Give
    // each source such a copy (same owners, visibility and agent, same axis).
    const graph = n.seeded.stores.main.graph;
    for (const mk of sources) {
      const id = n.seeded.location.get(mk.canary)!;
      const row = (await pool!.query<{ properties: Record<string, unknown>; visibility: string | null }>(
        `SELECT properties, visibility FROM graph_nodes WHERE tenant_id = $1 AND external_id = $2`,
        [n.tenants.main, id],
      )).rows[0]!;
      const p = row.properties;
      const owners = Array.isArray(p['acl_owners']) ? (p['acl_owners'] as string[]) : [];
      const copy = await graph.createMemorableKnowledge({
        kind: p['kind'] as 'reference',
        summary: String(p['summary']),
        createdBy: String(p['created_by']),
        ...(owners.length > 0 ? { aclOwners: owners } : {}),
        ...(row.visibility ? { visibility: row.visibility as 'private' } : {}),
        ...(typeof p['origin_agent'] === 'string' ? { originAgent: p['origin_agent'] } : {}),
      });
      await pool!.query(
        `UPDATE graph_nodes SET embedding = $3::vector WHERE tenant_id = $1 AND external_id = $2`,
        [n.tenants.main, copy.memorableKnowledgeNodeId, `[${axis(mkGroup(mk)).join(',')}]`],
      );
    }
    const beforeCount = await count();
    await guarded(n, 'auto-merge', async () => {
      // Sources: one memory per owners × visibility × agent; their duplicates
      // are searched among all of them.
      for (const mk of sources) {
        const id = n.seeded.location.get(mk.canary)!;
        if (await graph.getMemorableKnowledge(id)) await detector.detectFor(id);
      }
    });
    // Positive control: duplicates were found and retired.
    assert.ok((await count()) < beforeCount, 'auto-merge retired nothing; the check proved nothing');
  });
});
