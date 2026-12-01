/**
 * Migration 0128 (ADR-0366) against a real Postgres: existing standard agents
 * keep the kernel capabilities they had, as visible `kernel:<capability>`
 * grant rows (also agents of plugin-provided archetypes); the instance
 * default, a facilitator and a deleted agent get none. Applied twice, like schema CI does.
 *
 * Own schema (search_path pinned) so parallel pg suites never collide.
 */

import { strict as assert } from 'node:assert';
import { readFile, readdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { Pool } from 'pg';

import { KERNEL_CAPABILITY_IDS, kernelCapabilityGrantId } from '../packages/harness-orchestrator/src/kernelCapabilities.js';
import { probePgTest } from './_helpers/pgTestDb.js';

const { url: PG_URL, reachable: pgAvailable } = await probePgTest({
  label: 'kernelCapabilityGrants',
  vars: ['GRAPH_PG_TEST_URL', 'MEMORY_PG_TEST_URL', 'DATABASE_URL'],
  timeoutMs: 1_500,
});

const MIGRATIONS = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'migrations');
const MIGRATION = '0128_kernel_capability_grants_for_existing_agents.sql';
const SCHEMA = `kernel_cap_grants_${String(process.pid)}`;

describe('migration 0128 — kernel capability grants for existing agents', { skip: !pgAvailable }, () => {
  let pool: Pool;
  const ids: Record<string, string> = {};

  async function grantsOf(slug: string): Promise<string[]> {
    const { rows } = await pool.query<{ plugin_id: string }>(
      `SELECT plugin_id FROM agent_plugins WHERE agent_id = $1 AND plugin_id LIKE 'kernel:%' ORDER BY plugin_id`,
      [ids[slug]],
    );
    return rows.map((r) => r.plugin_id);
  }

  before(async () => {
    const bootstrap = new Pool({ connectionString: PG_URL, max: 1 });
    await bootstrap.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await bootstrap.query(`CREATE SCHEMA ${SCHEMA}`);
    await bootstrap.end();
    pool = new Pool({ connectionString: PG_URL, max: 2, options: `-c search_path=${SCHEMA},public` });

    const earlier = (await readdir(MIGRATIONS)).filter((f) => f.endsWith('.sql') && f < MIGRATION).sort();
    for (const f of earlier) await pool.query(await readFile(resolve(MIGRATIONS, f), 'utf8'));

    await pool.query(`INSERT INTO agent_archetypes (id, source) VALUES ('consultant', '@acme/consultant') ON CONFLICT DO NOTHING`);
    for (const [slug, archetype] of [
      ['vertrieb', 'standard'],
      ['empfang', 'standard'],
      ['moderation', 'facilitator'],
      ['geloescht', 'standard'],
      ['berater', 'consultant'],
    ] as const) {
      const { rows } = await pool.query<{ id: string }>(
        `INSERT INTO agents (slug, name, archetype) VALUES ($1, $1, $2) RETURNING id`,
        [slug, archetype],
      );
      ids[slug] = rows[0]!.id;
    }
    await pool.query(`UPDATE agents SET deleted_at = now(), status = 'disabled' WHERE id = $1`, [ids['geloescht']]);
    await pool.query(
      `INSERT INTO agent_default_entries (principal, channel_type, agent_id) VALUES (NULL, NULL, $1)
       ON CONFLICT (COALESCE(principal, ''), COALESCE(channel_type, '')) DO UPDATE SET agent_id = EXCLUDED.agent_id`,
      [ids['empfang']],
    );
    // An operator had switched one capability off before: the row stays as it is.
    await pool.query(`INSERT INTO agent_plugins (agent_id, plugin_id, enabled) VALUES ($1, 'kernel:sandbox', false)`, [
      ids['vertrieb'],
    ]);

    const migration = await readFile(resolve(MIGRATIONS, MIGRATION), 'utf8');
    await pool.query(migration);
    await pool.query(migration);
  });

  after(async () => {
    await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await pool.end();
  });

  it('grants every kernel capability to an existing standard agent', async () => {
    const expected = KERNEL_CAPABILITY_IDS.map((c) => kernelCapabilityGrantId(c)).sort();
    assert.deepEqual(await grantsOf('vertrieb'), expected);
  });

  it('grants them to an agent of a plugin-provided archetype too', async () => {
    assert.equal((await grantsOf('berater')).length, KERNEL_CAPABILITY_IDS.length);
  });

  it('keeps a row the operator had switched off', async () => {
    const { rows } = await pool.query<{ enabled: boolean }>(
      `SELECT enabled FROM agent_plugins WHERE agent_id = $1 AND plugin_id = 'kernel:sandbox'`,
      [ids['vertrieb']],
    );
    assert.equal(rows[0]?.enabled, false);
  });

  it('gives the instance default, a facilitator and a deleted agent nothing', async () => {
    assert.deepEqual(await grantsOf('empfang'), []);
    assert.deepEqual(await grantsOf('moderation'), []);
    assert.deepEqual(await grantsOf('geloescht'), []);
  });
});
