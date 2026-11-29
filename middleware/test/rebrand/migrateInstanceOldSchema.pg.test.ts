/**
 * ADR-0362 — the instance migration runs BEFORE the first idaria boot, i.e.
 * against the schema of the kernel version the instance last ran. An
 * instance a month behind (the Azure host was on v0.195.0) lacks newer
 * tables and columns: every location rule must skip them with a note, never
 * fail on "relation does not exist". Proven against a database that has only
 * the core migrations before 0100 and none of the subsystem series.
 */
import { strict as assert } from 'node:assert';
import { randomBytes } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, it } from 'node:test';

import { Pool } from 'pg';

import { probePgTest } from '../_helpers/pgTestDb.js';

import { runMultiOrchestratorMigrations } from '../../packages/harness-orchestrator/src/registry/migrator.js';

import { EXIT, runMigration } from '../../../scripts/rebrand/instance/index.mjs';

const { url: PG_URL, reachable: pgAvailable } = await probePgTest({
  label: 'rebrandInstanceMigrationOldSchema',
  vars: ['PLUGIN_SQL_PG_TEST_URL', 'GRAPH_PG_TEST_URL', 'DATABASE_URL'],
  timeoutMs: 1_500,
});

const CORE = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'migrations');
/** The cut: core migrations numbered below this exist, the rest do not yet. */
const CUT = 100;
const RUN = randomBytes(3).toString('hex');

function withUser(url: string, user: string, password: string, database?: string): string {
  const u = new URL(url);
  u.username = user;
  u.password = password;
  if (database) u.pathname = `/${database}`;
  return u.toString();
}

describe('ADR-0362 instance migration on an older schema', { skip: !pgAvailable }, () => {
  const adminRole = `rbt_old_admin_${RUN}`;
  const database = `rbt_old_db_${RUN}`;
  const password = randomBytes(18).toString('base64url');
  let superuser: Pool;
  let admin: Pool;
  let adminUrl: string;
  let root: string;
  const lines: string[] = [];

  before(async () => {
    superuser = new Pool({ connectionString: PG_URL, max: 1 });
    await superuser.query(`CREATE ROLE ${adminRole} LOGIN PASSWORD '${password}' CREATEROLE`);
    await superuser.query(`CREATE DATABASE ${database} OWNER ${adminRole}`);
    adminUrl = withUser(PG_URL as string, adminRole, password, database);
    admin = new Pool({ connectionString: adminUrl, max: 2 });
    root = await mkdtemp(join(tmpdir(), 'rebrand-old-'));
    const dir = join(root, 'migrations');
    await mkdir(dir);
    for (const f of (await readdir(CORE)).filter((n) => /^\d{4}_.*\.sql$/.test(n) && Number(n.slice(0, 4)) < CUT)) {
      await copyFile(join(CORE, f), join(dir, f));
    }
    await runMultiOrchestratorMigrations(admin, () => undefined, dir);
    const agent = (await admin.query<{ id: string }>(`INSERT INTO agents (slug, name) VALUES ('mira', 'Mira') RETURNING id`)).rows[0]!.id;
    await admin.query(`INSERT INTO agent_plugins (agent_id, plugin_id) VALUES ($1, '@omadia/x')`, [agent]);
    await admin.query(`INSERT INTO channel_bindings (channel_type, channel_key, agent_id) VALUES ('@omadia/channel-api', 'k', $1)`, [agent]);
    await mkdir(join(root, 'data'));
    await writeFile(join(root, 'data', 'installed.json'), JSON.stringify({ version: 1, agents: { '@omadia/x': { id: '@omadia/x', installed_version: '1', installed_at: 't', status: 'active', config: {} } } }));
  });

  after(async () => {
    await admin?.end();
    if (root) await rm(root, { recursive: true, force: true });
    await superuser.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
    await superuser.query(`DROP ROLE IF EXISTS ${adminRole}`);
    await superuser.end();
  });

  it('lacks the newer tables, so the test means something', async () => {
    const r = await admin.query(`SELECT to_regclass('public.graph_nodes') AS g, to_regclass('public.open_card_questions') AS o, to_regclass('public.agent_plugins') AS a`);
    assert.deepEqual(r.rows[0], { g: null, o: null, a: 'agent_plugins' });
  });

  it('plans and applies without failing on absent relations, and skips them with a note', async () => {
    const opts = {
      dataDir: join(root, 'data'), databaseUrl: adminUrl, backupDir: join(root, 'backup'), pluginPackages: [],
      skipLedgerChecksums: new Set<string>(), mapPairs: new Map<string, string>(), pluginIds: [], env: {}, out: (l: string) => void lines.push(l),
    };
    const dry = await runMigration({ ...opts, apply: false });
    assert.equal(dry.exitCode, EXIT.OK, lines.join('\n'));
    assert.ok(lines.some((l) => l.includes('skipped') && l.includes('graph_nodes (table absent)')), lines.join('\n'));
    const { exitCode, report } = await runMigration({ ...opts, apply: true });
    assert.equal(exitCode, EXIT.OK, lines.join('\n'));
    assert.equal(report.verification?.responsibleLeft, 0);
    assert.deepEqual((await admin.query(`SELECT plugin_id FROM agent_plugins`)).rows, [{ plugin_id: '@idaria/x' }]);
    assert.deepEqual((await admin.query(`SELECT channel_type FROM channel_bindings`)).rows, [{ channel_type: '@idaria/channel-api' }]);
  });
});
