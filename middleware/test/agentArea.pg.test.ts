/**
 * ADR-0377 — `agents.area` against a real Postgres: migration 0129 applies
 * twice, the store writes and reads the area, and the column's CHECK holds
 * the route's rules for every other writer (1 to 60 characters, no edge or
 * doubled whitespace, no control characters). A second schema that already
 * has the constraint does not stop this table from getting it (0056).
 *
 * Applies the ACTUAL migration on a minimal `agents` table in its own schema;
 * skips cleanly when no test Postgres is reachable.
 */
import { strict as assert } from 'node:assert';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { Pool } from 'pg';

import { probePgTest } from './_helpers/pgTestDb.js';

import { ConfigStore } from '../packages/harness-orchestrator/src/registry/configStore.js';

const { url: PG_URL, reachable: pgAvailable } = await probePgTest({
  label: 'agentArea',
  vars: ['GRAPH_PG_TEST_URL', 'MEMORY_PG_TEST_URL', 'DATABASE_URL'],
  timeoutMs: 1_500,
});

const MIGRATION = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'migrations', '0129_agent_area.sql');
const SCHEMA = `agentarea_${String(process.pid)}`;
/** Another schema whose `agents` already has a constraint of the same name. */
const DECOY = `${SCHEMA}_decoy`;

describe('agents.area (pg, ADR-0377)', { skip: !pgAvailable }, () => {
  let pool: Pool;
  let store: ConfigStore;

  before(async () => {
    pool = new Pool({ connectionString: PG_URL, max: 2 });
    pool.on('connect', (client) => {
      void client.query(`SET search_path TO ${SCHEMA}`);
    });
    await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await pool.query(`DROP SCHEMA IF EXISTS ${DECOY} CASCADE`);
    await pool.query(`CREATE SCHEMA ${DECOY}`);
    await pool.query(
      `CREATE TABLE ${DECOY}.agents (area text CONSTRAINT agents_area_shape CHECK (area IS NULL OR area <> ''))`,
    );
    await pool.query(`CREATE SCHEMA ${SCHEMA}`);
    // The columns `createAgent` writes and `mapAgent` reads; everything else
    // is absent, as on a database that predates those migrations.
    await pool.query(`
      CREATE TABLE ${SCHEMA}.agents (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        slug text NOT NULL UNIQUE,
        name text NOT NULL,
        description text,
        privacy_profile text NOT NULL DEFAULT 'default',
        status text NOT NULL DEFAULT 'enabled',
        archetype text NOT NULL DEFAULT 'standard',
        model_routing jsonb,
        canvas_position jsonb,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      )`);
    const sql = await readFile(MIGRATION, 'utf8');
    await pool.query(`SET search_path TO ${SCHEMA}; ${sql}`);
    await pool.query(`SET search_path TO ${SCHEMA}; ${sql}`);
    store = new ConfigStore(pool);
  });

  after(async () => {
    await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await pool.query(`DROP SCHEMA IF EXISTS ${DECOY} CASCADE`);
    await pool.end();
  });

  it('an agent starts without an area, takes one on create, and the store sets and clears it', async () => {
    const plain = await store.createAgent({ slug: 'plain', name: 'Plain' });
    assert.equal(plain.area, null);
    const filed = await store.createAgent({ slug: 'filed', name: 'Filed', area: 'Vertrieb' });
    assert.equal(filed.area, 'Vertrieb');

    assert.equal((await store.setAgentArea(plain.id, 'Service')).area, 'Service');
    const { rows } = await pool.query<{ area: string | null }>(`SELECT area FROM ${SCHEMA}.agents WHERE id = $1`, [
      plain.id,
    ]);
    assert.equal(rows[0]?.area, 'Service');
    assert.equal((await store.setAgentArea(plain.id, null)).area, null);
  });

  it('the CHECK refuses what the route would never store', async () => {
    const agent = await store.createAgent({ slug: 'checked', name: 'Checked' });
    const bad = ['', ' Vertrieb', 'Vertrieb ', '\tVertrieb', 'Sales  Team', 'Sales\t\tTeam', 'Sa\u0007les', 'x'.repeat(61)];
    for (const value of bad) {
      await assert.rejects(
        pool.query(`UPDATE ${SCHEMA}.agents SET area = $2 WHERE id = $1`, [agent.id, value]),
        /agents_area_shape/,
        JSON.stringify(value),
      );
    }
    for (const good of ['🧭'.repeat(60), 'Customer Service', 'Vertrieb & Marketing']) {
      await pool.query(`UPDATE ${SCHEMA}.agents SET area = $2 WHERE id = $1`, [agent.id, good]);
    }
  });
});
