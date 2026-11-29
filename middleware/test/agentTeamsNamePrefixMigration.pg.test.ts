/**
 * Migration 0127 (`name_prefix`, ADR-0362) against a real Postgres, with a
 * Teams identity that exists before it runs.
 *
 * The runner finds an agent's Entra app (Graph `uniqueName`) and Azure bot
 * (ARM handle) by name, and both names are immutable. An identity created
 * before the rename to idaria must therefore keep its legacy prefix, a new
 * one gets the current prefix, and a reset (which removed the old objects)
 * moves the row to the current prefix. Applied twice, like schema CI does.
 *
 * Own schema (search_path pinned) so parallel pg suites never collide.
 */

import { strict as assert } from 'node:assert';
import { readFile, readdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { Pool } from 'pg';

import { AgentTeamsIdentityStore, TEAMS_NAME_PREFIX } from '../src/platform/agentTeamsIdentityStore.js';
import { LEGACY_TEAMS_NAME_PREFIX } from './_helpers/legacyTeamsNamePrefix.js';
import { probePgTest } from './_helpers/pgTestDb.js';

const { url: PG_URL, reachable: pgAvailable } = await probePgTest({
  label: 'agentTeamsNamePrefix',
  vars: ['GRAPH_PG_TEST_URL', 'MEMORY_PG_TEST_URL', 'DATABASE_URL'],
  timeoutMs: 1_500,
});

const MIGRATIONS = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'migrations');
const MIGRATION = '0127_agent_teams_name_prefix.sql';
const SCHEMA = `teams_name_prefix_${String(process.pid)}`;

describe('migration 0127 — name_prefix', { skip: !pgAvailable }, () => {
  let pool: Pool;
  let store: AgentTeamsIdentityStore;

  before(async () => {
    const bootstrap = new Pool({ connectionString: PG_URL, max: 1 });
    await bootstrap.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await bootstrap.query(`CREATE SCHEMA ${SCHEMA}`);
    await bootstrap.end();
    pool = new Pool({ connectionString: PG_URL, max: 2, options: `-c search_path=${SCHEMA},public` });

    // The world before 0127: every earlier core migration, then a row.
    const before0127 = (await readdir(MIGRATIONS)).filter((f) => f.endsWith('.sql') && f < MIGRATION).sort();
    for (const f of before0127) await pool.query(await readFile(resolve(MIGRATIONS, f), 'utf8'));
    await pool.query(
      `INSERT INTO agent_teams_identities (agent_id, bot_slug, display_name, state, app_id, tenant_id)
       VALUES ('legacy-agent', 'legacy-bot', 'Legacy Bot', 'installed', 'aaaaaaaa-1111', 't-1')`,
    );

    const migration = await readFile(resolve(MIGRATIONS, MIGRATION), 'utf8');
    await pool.query(migration);
    await pool.query(migration);
    store = new AgentTeamsIdentityStore(pool);
  });

  after(async () => {
    await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await pool.end();
  });

  it('keeps the legacy prefix on an identity provisioned before the rename', async () => {
    const row = await store.getByAgentId('legacy-agent');
    assert.equal(row?.namePrefix, LEGACY_TEAMS_NAME_PREFIX);
    assert.notEqual(LEGACY_TEAMS_NAME_PREFIX, TEAMS_NAME_PREFIX);
  });

  it('gives a new identity the current prefix, also after the second apply', async () => {
    const row = await store.ensureForAgent({ agentId: 'new-agent', botSlug: 'new-bot', displayName: 'New Bot' });
    assert.equal(row.namePrefix, TEAMS_NAME_PREFIX);
  });

  it('moves a reset identity to the current prefix together with the cleared Azure ids', async () => {
    const row = await store.resetForRetry('legacy-agent');
    assert.equal(row.namePrefix, TEAMS_NAME_PREFIX);
    assert.equal(row.appId, null);
  });
});
