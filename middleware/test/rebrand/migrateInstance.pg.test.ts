/**
 * ADR-0362 — the one-time instance migration against a real Postgres.
 *
 * The "before" state cannot be produced by this branch's migrations (they
 * already use the new names), so it is built from them plus SQL fixtures:
 * rows under old ids, an archetype plugin's old-named schema, roles, ledger,
 * trigger and function, a plugin with its tables and ledger in `public`, and
 * an unchanged id whose roles still carry the old role stem.
 *
 * The kernel side connects as a role that is NOT a superuser (CREATEROLE,
 * owner of its database), as on a hosted Postgres: a superuser would pass
 * every privilege step whether or not the migration does it right.
 */
import { strict as assert } from 'node:assert';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, it } from 'node:test';

import { Pool } from 'pg';

import { probePgTest } from '../_helpers/pgTestDb.js';

import { runGraphMigrations } from '../../packages/harness-knowledge-graph-neon/src/migrator.js';
import { runMemoryMigrations } from '../../packages/harness-memory-postgres/src/migrator.js';
import { runMultiOrchestratorMigrations } from '../../packages/harness-orchestrator/src/registry/migrator.js';
import { runAuthMigrations } from '../../src/auth/migrator.js';
import { runConductorMigrations } from '../../src/conductor/migrator.js';
import { runRoutineMigrations } from '../../src/plugins/routines/migrator.js';
import { runProfileSnapshotMigrations } from '../../src/profileSnapshots/migrator.js';
import { runProfileStorageMigrations } from '../../src/profileStorage/migrator.js';
import { createArchetypeDatabase, type ArchetypeDatabase } from '../../src/platform/archetypeDatabase.js';
import { runPluginMigrations } from '../../src/platform/pluginMigrations.js';
import { PostgresPluginSqlGrantStore } from '../../src/platform/pluginSqlGrantStore.js';
import { PostgresPublicPathGrantStore } from '../../src/platform/publicPathGrantStore.js';
import { RECEIPT_STREAM_ID, genesisHash, verifyChainSegment } from '../../src/receipts/chain.js';
import { PgTurnReceiptStore, receiptChainPayload } from '../../src/receipts/store.js';
import { FileSecretVault } from '../../src/secrets/fileVault.js';

import { EXIT, runMigration, type MigrationOptions } from '../../../scripts/rebrand/instance/index.mjs';

const { url: PG_URL, reachable: pgAvailable } = await probePgTest({
  label: 'rebrandInstanceMigration',
  vars: ['PLUGIN_SQL_PG_TEST_URL', 'GRAPH_PG_TEST_URL', 'DATABASE_URL'],
  timeoutMs: 1_500,
});

const MIDDLEWARE = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const CORE_MIGRATIONS_DIR = join(MIDDLEWARE, 'migrations');

/** Every series through its real runner, in boot order (core before the knowledge graph). */
async function migrateLikeBoot(pool: Pool): Promise<void> {
  const quiet = (): void => undefined;
  await runMultiOrchestratorMigrations(pool, quiet, CORE_MIGRATIONS_DIR);
  await runGraphMigrations(pool, quiet);
  await runMemoryMigrations(pool, quiet);
  await runAuthMigrations(pool, quiet);
  await runProfileStorageMigrations(pool, quiet);
  await runProfileSnapshotMigrations(pool, quiet);
  await runConductorMigrations(pool, quiet);
  await runRoutineMigrations(pool, quiet);
}

const RUN = randomBytes(3).toString('hex');
const ARCH_OLD = `@omadia/rbt${RUN}-arch`;
const ARCH_NEW = `@idaria/rbt${RUN}-arch`;
const ARCH_FOLD_OLD = `omadia_rbt${RUN}_arch`;
const ARCH_FOLD_NEW = `idaria_rbt${RUN}_arch`;
const PUB_OLD = `@omadia/rbt${RUN}-pub`;
const KEEP_ID = `de.rbt${RUN}.keep`;
const KEEP_FOLD = `de_rbt${RUN}_keep`;
/** An id outside the old scope, renamed by an explicit --map pair (its prefix changes length). */
const GEO_OLD = `de.rbt${RUN}.geo`;
const GEO_NEW = `@idaria/rbt${RUN}-geo`;
const GEO_FOLD_OLD = `de_rbt${RUN}_geo`;
const GEO_FOLD_NEW = `idaria_rbt${RUN}_geo`;
const sha = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex');
const q = (s: string): string => `"${s}"`;

function migrationFile(fold: string): string {
  return `CREATE TABLE IF NOT EXISTS plg_${fold}_things (id serial PRIMARY KEY, label text NOT NULL UNIQUE);
CREATE TABLE IF NOT EXISTS plg_${fold}_events (id bigserial PRIMARY KEY, kind text NOT NULL CONSTRAINT plg_${fold}_events_kind_check CHECK (kind <> ''), channel_type text);
CREATE TABLE IF NOT EXISTS plg_${fold}_facilitations (id serial PRIMARY KEY, channel_type text NOT NULL, conversation_id text NOT NULL, UNIQUE (channel_type, conversation_id));
CREATE OR REPLACE FUNCTION plg_${fold}_events_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'plg_${fold}_events is append-only';
END;
$$;
CREATE TRIGGER plg_${fold}_events_no_update BEFORE UPDATE ON plg_${fold}_events FOR EACH ROW EXECUTE FUNCTION plg_${fold}_events_append_only();
CREATE OR REPLACE FUNCTION plg_${fold}_thing_count() RETURNS bigint LANGUAGE sql AS 'SELECT count(*) FROM plg_${fold}_things';
CREATE TABLE IF NOT EXISTS plg_${fold}_a_rather_long_table_name_for_truncation (
  id serial PRIMARY KEY,
  a_very_long_column_name_number_one text UNIQUE,
  a_very_long_column_name_number_two text CHECK (a_very_long_column_name_number_two <> ''),
  thing_id int REFERENCES plg_${fold}_things (id)
);
CREATE INDEX IF NOT EXISTS plg_${fold}_long_by_thing ON plg_${fold}_a_rather_long_table_name_for_truncation (thing_id);
`;
}

function withUser(url: string, user: string, password: string, database?: string): string {
  const u = new URL(url);
  u.username = user;
  u.password = password;
  if (database) u.pathname = `/${database}`;
  return u.toString();
}

async function endAndDisconnect(pool: Pool): Promise<void> {
  const open = pool.totalCount;
  let closed = 0;
  const gone = new Promise<void>((done) => {
    if (open === 0) done();
    pool.on('remove', () => {
      closed += 1;
      if (closed >= open) done();
    });
  });
  await pool.end();
  await gone;
}

describe('ADR-0362 instance migration on Postgres', { skip: !pgAvailable }, () => {
  const adminRole = `rbt_admin_${RUN}`;
  const database = `rbt_db_${RUN}`;
  const adminPassword = randomBytes(18).toString('base64url');
  const vaultKey = randomBytes(32);
  const oldRoles = [ARCH_FOLD_OLD, KEEP_FOLD, GEO_FOLD_OLD].flatMap((f) => [`omadia_plg_${f}_rt`, `omadia_plg_${f}_mig`]);
  const newRoles = [ARCH_FOLD_NEW, KEEP_FOLD, GEO_FOLD_NEW].flatMap((f) => [`idaria_plg_${f}_rt`, `idaria_plg_${f}_mig`]);
  let superuser: Pool;
  let admin: Pool;
  let adminUrl: string;
  let root: string;
  let dataDir: string;
  let packageDir: string;
  let agentId: string;
  let receiptsBefore: string;
  let db: ArchetypeDatabase | undefined;
  const lines: string[] = [];

  const options = (apply: boolean, extra: Partial<MigrationOptions> = {}): MigrationOptions => ({
    dataDir,
    databaseUrl: adminUrl,
    apply,
    backupDir: join(root, `backup-${String(Date.now())}`),
    pluginPackages: [packageDir],
    skipLedgerChecksums: new Set([PUB_OLD.replace('@omadia/', '@idaria/'), GEO_NEW]),
    mapPairs: new Map([[GEO_OLD, GEO_NEW]]),
    pluginIds: [],
    env: { VAULT_KEY: vaultKey.toString('base64') },
    out: (l) => void lines.push(l),
    ...extra,
  });

  /** An archetype plugin's database as the kernel created it BEFORE the rename. */
  async function createOldArchetype(fold: string, roleStem: string): Promise<void> {
    const rt = `${roleStem}${fold}_rt`;
    const mig = `${roleStem}${fold}_mig`;
    const schema = `plg_${fold}`;
    const c = await admin.connect();
    try {
      await c.query('BEGIN');
      for (const role of [mig, rt]) {
        await c.query(`CREATE ROLE ${q(role)} LOGIN PASSWORD 'old-${RUN}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT`);
        await c.query(`ALTER ROLE ${q(role)} SET search_path = ${q(schema)}`);
      }
      await c.query(`GRANT ${q(mig)} TO CURRENT_USER WITH SET TRUE, INHERIT FALSE`);
      await c.query(`CREATE SCHEMA ${q(schema)} AUTHORIZATION ${q(mig)}`);
      await c.query(`SET LOCAL ROLE ${q(mig)}`);
      await c.query(`GRANT USAGE, CREATE ON SCHEMA ${q(schema)} TO ${q(adminRole)}`);
      await c.query(`GRANT USAGE ON SCHEMA ${q(schema)} TO ${q(rt)}`);
      await c.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA ${q(schema)} GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${q(rt)}`);
      await c.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA ${q(schema)} GRANT USAGE, SELECT ON SEQUENCES TO ${q(rt)}`);
      await c.query(`SET LOCAL search_path = ${q(schema)}`);
      await c.query(`CREATE TABLE plg_${fold}_migrations (filename text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`);
      await c.query(migrationFile(fold));
      await c.query(`INSERT INTO plg_${fold}_migrations (filename, checksum) VALUES ('0001_init.sql', $1)`, [sha(migrationFile(fold))]);
      await c.query(`INSERT INTO plg_${fold}_things (label) VALUES ('kept-1'), ('kept-2')`);
      await c.query(`INSERT INTO plg_${fold}_events (kind, channel_type) VALUES ('created', '@omadia/channel-teams')`);
      await c.query(`INSERT INTO plg_${fold}_facilitations (channel_type, conversation_id) VALUES ('@omadia/channel-teams', 'c1'), ('slack', 'c2')`);
      await c.query(`REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON plg_${fold}_migrations FROM ${q(rt)}`);
      await c.query('RESET ROLE');
      await c.query('COMMIT');
    } catch (err) {
      await c.query('ROLLBACK');
      throw err;
    } finally {
      c.release();
    }
  }

  /** Catalog queries need no table rights. */
  async function readAsOwner(schema: string, sql: string): Promise<string[]> {
    return (await admin.query<{ n: string }>(sql, [schema])).rows.map((r) => r.n);
  }

  async function snapshotReceipts(): Promise<string> {
    const r = await admin.query<{ h: string }>(
      `SELECT md5(coalesce(string_agg(t::text, '|' ORDER BY seq), '')) || ':' ||
              (SELECT md5(coalesce(string_agg(h::text, '|'), '')) FROM audit_stream_heads h) AS h FROM turn_receipts t`,
    );
    return r.rows[0]?.h ?? '';
  }

  before(async () => {
    superuser = new Pool({ connectionString: PG_URL, max: 2 });
    await superuser.query(`CREATE ROLE ${adminRole} LOGIN PASSWORD '${adminPassword}' CREATEROLE`);
    await superuser.query(`CREATE DATABASE ${database} OWNER ${adminRole}`);
    const suDb = new Pool({ connectionString: withUser(PG_URL as string, new URL(PG_URL as string).username, decodeURIComponent(new URL(PG_URL as string).password), database), max: 1 });
    await suDb.query('CREATE EXTENSION IF NOT EXISTS vector; CREATE EXTENSION IF NOT EXISTS pg_trgm; CREATE EXTENSION IF NOT EXISTS pgcrypto;');
    await suDb.end();
    adminUrl = withUser(PG_URL as string, adminRole, adminPassword, database);
    admin = new Pool({ connectionString: adminUrl, max: 4 });
    // The suite's own database, migrated by the kernel's runners: no shared schema is touched.
    await migrateLikeBoot(admin);

    // ── rows under the old ids ──────────────────────────────────────────────
    agentId = (await admin.query<{ id: string }>(`INSERT INTO agents (slug, name) VALUES ('mira', 'Mira') RETURNING id`)).rows[0]!.id;
    const server = (await admin.query<{ id: string }>(`INSERT INTO mcp_servers (name, transport, endpoint) VALUES ('crm', 'http', 'https://mcp.example') RETURNING id`)).rows[0]!.id;
    await admin.query(
      `INSERT INTO agent_plugins (agent_id, plugin_id, config) VALUES ('${agentId}', '@omadia/x', '{"channel":"@omadia/channel-teams","note":"see @omadia/x"}');
       INSERT INTO plugin_sql_grants (plugin_id, ledger, granted_by) VALUES
         ('${ARCH_OLD}', 'plg_${ARCH_FOLD_OLD}_migrations', 'op'),
         ('${PUB_OLD}', 'plg_omadia_rbt${RUN}_pub_migrations', 'op'),
         ('${KEEP_ID}', 'plg_${KEEP_FOLD}_migrations', 'op'),
         ('${GEO_OLD}', 'plg_${GEO_FOLD_OLD}_migrations', 'op');
       INSERT INTO plugin_mcp_grants (plugin_id, mcp_server_id, granted_by) VALUES ('@omadia/x', '${server}', 'op');
       INSERT INTO plugin_public_path_grants (plugin_id, path_prefix, granted_by) VALUES ('@omadia/x', '/p/x/public', 'op');
       INSERT INTO channel_bindings (channel_type, channel_key, agent_id) VALUES ('@omadia/channel-api', 'k1', '${agentId}');
       INSERT INTO token_usage (source, model) VALUES ('plugin @omadia/x', 'm');
       INSERT INTO graph_nodes (external_id, type, scope, properties) VALUES
         ('session:@omadia/channel-api::c1', 'Session', '@omadia/channel-api::c1', '{"scope":"@omadia/channel-api::c1","omadiaUserId":"u1"}');
       INSERT INTO memory_files (virtual_path, content, size_bytes) VALUES
         ('/memories/orchestrators/mira/plugins/@omadia/x/n.md', 'hello', 5),
         ('/memories/agents/@omadia/x/legacy.md', 'old', 3),
         ('/memories/sessions/omadia-channel-api-c1/2026-11-01.md', 'transcript', 10),
         ('/memories/_plugin-trees/pairings.json', '{"pluginId":"@omadia/channel-telegram"}', 39);
       INSERT INTO discretion_labels (subject_kind, subject_id, agent_slug, labels) VALUES
         ('memory_file', '/memories/sessions/omadia-channel-api-c1/2026-11-01.md', 'mira', '[{"kind":"source","system":"@omadia/x"},{"kind":"classification","level":"confidential"}]'),
         ('memory_file', '/memories/agents/@omadia/x/legacy.md', 'mira', '[{"kind":"classification","level":"internal"}]'),
         ('turn', 'turn:mira::omadia-channel-api-c1:2026-11-01T10:00:00Z', 'mira', '[{"kind":"classification","level":"internal"}]');
       INSERT INTO discretion_flow_audit (egress, target, allowed) VALUES ('tool', '@omadia/x', true), ('tool', 'free text @omadia/x', false);
       INSERT INTO execution_scopes (agent_id, agent_slug, plugin_id, process_id, kind, deadline, absolute_limit, budget_actions, budget_model_calls)
         VALUES ('${agentId}', 'mira', '@omadia/x', 'p1', 'active', now() + interval '1 day', now() + interval '2 days', 1, 1);
       INSERT INTO execution_grants (scope_id, kind, expires_at) SELECT id, 'protocol_dispatch', now() + interval '1 day' FROM execution_scopes;
       INSERT INTO execution_grant_uses (grant_id, operation, asked_by, allowed) SELECT id, 'send', '@omadia/channel-teams', true FROM execution_grants;
       INSERT INTO tasks (kind, input) VALUES ('t', '{"__omadia_execution_context":{"pluginId":"@omadia/x"},"text":"hi"}');
       INSERT INTO platform_settings (key, value) VALUES ('registry.list', '[{"name":"omadia-public","url":"https://hub.omadia.ai","has_token":true}]');
       INSERT INTO admin_audit (action, target, before) VALUES ('plugin.install', 'plugin:@omadia/x', '{"id":"@omadia/x"}');
       INSERT INTO conductor_templates (id, created_by) VALUES ('plugin:@omadia/x:t1', 'op');
       INSERT INTO conductor_template_versions (template_id, version, manifest) VALUES ('plugin:@omadia/x:t1', 1, '{"id":"plugin:@omadia/x:t1"}');
       INSERT INTO conductor_workflows (slug, name, template_id) VALUES ('wf', 'wf', 'plugin:@omadia/x:t1');
       INSERT INTO mcp_oauth_clients (issuer, client_id, registered_via, client_metadata_url) VALUES
         ('https://as.example', 'https://kernel.example/.well-known/omadia-mcp-client', 'cimd', 'https://kernel.example/.well-known/omadia-mcp-client'),
         ('https://entra.example', 'manual-client', 'manual', NULL);
       INSERT INTO sandbox_registry (scope_key, backend, sandbox_ref, profile) VALUES ('@omadia/channel-api::c1', 'docker', 'omadia-sbx-abc', '{}');
       CREATE TABLE notion_pages (agent_id text NOT NULL, page_id text NOT NULL, title text, PRIMARY KEY (agent_id, page_id));
       CREATE TABLE notion_chunks (agent_id text NOT NULL, page_id text NOT NULL, chunk_no int NOT NULL, body text, PRIMARY KEY (agent_id, page_id, chunk_no));
       CREATE TABLE notion_index_meta (agent_id text PRIMARY KEY, last_sync text);
       INSERT INTO notion_pages VALUES ('@omadia/integration-notion', 'p1', 'about @omadia/integration-notion');
       INSERT INTO notion_chunks VALUES ('@omadia/integration-notion', 'p1', 0, 'b');
       INSERT INTO notion_index_meta VALUES ('@omadia/integration-notion', 't');
       INSERT INTO teams_conversation_refs (conversation_id, bot_app_id, ref) VALUES
         ('19:c1', 'bot', '{"conversation":{"id":"19:c1"},"omadiaTeamAadGroupId":"g-1"}');
       INSERT INTO mcp_oauth_tokens (server_id, user_key, access_token_ref, refresh_token_ref, issuer) VALUES
         ('${server}', 'u1', 'token/crm/u1/access', 'token/crm/u1/refresh', 'https://as.example');`,
    );


    // ── plugin objects ──────────────────────────────────────────────────────
    await createOldArchetype(ARCH_FOLD_OLD, 'omadia_plg_');
    await createOldArchetype(KEEP_FOLD, 'omadia_plg_');
    await createOldArchetype(GEO_FOLD_OLD, 'omadia_plg_');
    await admin.query(
      `CREATE TABLE plg_omadia_rbt${RUN}_pub_migrations (filename text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now());
       INSERT INTO plg_omadia_rbt${RUN}_pub_migrations (filename, checksum) VALUES ('0001.sql', 'abc');
       CREATE TABLE plg_omadia_rbt${RUN}_pub_items (id serial PRIMARY KEY, v text);
       INSERT INTO plg_omadia_rbt${RUN}_pub_items (v) VALUES ('p');`,
    );

    // ── receipts: written by the kernel's own chained store ────────────────
    const receipts = new PgTurnReceiptStore(admin);
    for (const n of [1, 2, 3]) {
      await receipts.record({ turnId: `turn-${String(n)}`, sessionScope: '@omadia/channel-api::c1', channel: '@omadia/channel-api', model: 'm', receipt: { n } } as never);
    }
    receiptsBefore = await snapshotReceipts();

    // ── data dir ────────────────────────────────────────────────────────────
    root = await mkdtemp(join(tmpdir(), 'rebrand-pg-'));
    dataDir = join(root, 'data');
    await mkdir(dataDir, { recursive: true });
    await writeFile(join(dataDir, 'installed.json'), JSON.stringify({
      version: 1,
      agents: {
        '@omadia/x': { id: '@omadia/x', installed_version: '1.0.0', installed_at: 't', status: 'active', config: {} },
        [ARCH_OLD]: { id: ARCH_OLD, installed_version: '1.0.0', installed_at: 't', status: 'active', config: {} },
      },
    }));
    const vault = new FileSecretVault(join(dataDir, 'vault.enc.json'), vaultKey);
    await vault.load();
    await vault.set('@omadia/x', 'api_key', 'never-printed');
    await vault.set('__registries__', 'omadia-public', 'hub-token');
    await vault.setMany('@omadia/mcp-oauth', { 'token/crm/u1/access': 'a', 'token/crm/u1/refresh': 'r', other: 'o' });

    // ── the renamed package of the archetype plugin ─────────────────────────
    packageDir = join(root, 'pkg');
    await mkdir(join(packageDir, 'migrations'), { recursive: true });
    await writeFile(join(packageDir, 'manifest.yaml'), `schema_version: "1"\nidentity:\n  id: "${ARCH_NEW}"\n  kind: "archetype"\n  version: "2.0.0"\npermissions:\n  sql:\n    ledger: "plg_${ARCH_FOLD_NEW}_migrations"\n    migrations: "migrations"\n`);
    await writeFile(join(packageDir, 'migrations', '0001_init.sql'), migrationFile(ARCH_FOLD_NEW));
  });

  after(async () => {
    await db?.closeAll();
    if (admin) await endAndDisconnect(admin);
    if (root) await rm(root, { recursive: true, force: true });
    await superuser.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
    for (const role of [...newRoles, ...oldRoles, adminRole]) {
      await superuser.query(`DROP ROLE IF EXISTS ${q(role)}`).catch(() => undefined);
    }
    await superuser.end();
  });

  it('dry run plans everything and writes nothing', async () => {
    const { exitCode, report } = await runMigration(options(false));
    assert.equal(exitCode, EXIT.OK, lines.join('\n'));
    assert.ok(report.changeCount > 10);
    const still = await admin.query(`SELECT 1 FROM pg_namespace WHERE nspname = $1`, [`plg_${ARCH_FOLD_OLD}`]);
    assert.equal(still.rowCount, 1);
    assert.ok(!lines.join('\n').includes('never-printed'));
  });

  it('refuses --apply without the package of a plugin with a ledger', async () => {
    await assert.rejects(() => runMigration(options(true, { pluginPackages: [] })), /--plugin-package/);
  });

  it('aborts on a key collision without any partial write', async () => {
    await admin.query(`INSERT INTO agent_plugins (agent_id, plugin_id) VALUES ($1, '@idaria/x')`, [agentId]);
    const vaultBefore = await readFile(join(dataDir, 'vault.enc.json'), 'utf8');
    try {
      await assert.rejects(() => runMigration(options(true)), /unique keys[\s\S]*agent_plugins/);
      const rows = await admin.query<{ plugin_id: string }>(`SELECT plugin_id FROM plugin_sql_grants WHERE plugin_id = $1`, [ARCH_OLD]);
      assert.equal(rows.rowCount, 1, 'no row was renamed');
      assert.equal((await admin.query(`SELECT 1 FROM pg_roles WHERE rolname = $1`, [oldRoles[0]])).rowCount, 1, 'no role was renamed');
      assert.equal(await readFile(join(dataDir, 'vault.enc.json'), 'utf8'), vaultBefore, 'no file was written');
      assert.ok(JSON.parse(await readFile(join(dataDir, 'installed.json'), 'utf8')).agents['@omadia/x']);
    } finally {
      await admin.query(`DELETE FROM agent_plugins WHERE plugin_id = '@idaria/x'`);
    }
  });

  it('aborts on a discretion_labels key collision before anything is written', async () => {
    await admin.query(`INSERT INTO discretion_labels (subject_kind, subject_id, labels) VALUES ('memory_file', '/memories/agents/@idaria/x/legacy.md', '[]')`);
    try {
      lines.length = 0;
      await assert.rejects(() => runMigration(options(true)), /unique keys[\s\S]*discretion_labels/);
      assert.equal((await admin.query(`SELECT 1 FROM discretion_labels WHERE subject_id = '/memories/agents/@omadia/x/legacy.md'`)).rowCount, 1, 'the old label row was not moved');
      assert.equal((await admin.query(`SELECT 1 FROM memory_files WHERE virtual_path = '/memories/agents/@omadia/x/legacy.md'`)).rowCount, 1, 'no file was renamed');
    } finally {
      await admin.query(`DELETE FROM discretion_labels WHERE subject_id = '/memories/agents/@idaria/x/legacy.md'`);
    }
  });

  it('aborts on a collision in a swept plugin table (no prefix, id in the primary key)', async () => {
    await admin.query(`INSERT INTO notion_index_meta VALUES ('@idaria/integration-notion', 'fresh')`);
    try {
      await assert.rejects(() => runMigration(options(true)), /notion_index_meta/);
      assert.deepEqual((await admin.query(`SELECT agent_id FROM notion_pages`)).rows, [{ agent_id: '@omadia/integration-notion' }]);
    } finally {
      await admin.query(`DELETE FROM notion_index_meta WHERE agent_id = '@idaria/integration-notion'`);
    }
  });

  it('applies: rows, objects, ledger, files; the kernel finds everything under the new ids', async () => {
    lines.length = 0;
    const { exitCode, report } = await runMigration(options(true));
    assert.equal(exitCode, EXIT.OK, lines.join('\n'));
    assert.equal(report.verification?.responsibleLeft, 0, lines.join('\n'));
    assert.ok(!lines.join('\n').includes('never-printed'));

    // Grants resolve through the kernel's own stores under the new id.
    const sqlGrants = new PostgresPluginSqlGrantStore(admin);
    assert.equal((await sqlGrants.get(ARCH_NEW))?.ledger, `plg_${ARCH_FOLD_NEW}_migrations`);
    assert.equal(await sqlGrants.get(ARCH_OLD), undefined);
    assert.equal((await sqlGrants.get(KEEP_ID))?.ledger, `plg_${KEEP_FOLD}_migrations`, 'an unchanged id keeps its grant');
    const paths = new PostgresPublicPathGrantStore(admin);
    assert.ok(JSON.stringify(await paths.listAll()).includes('@idaria/x'));
    const mcp = await admin.query(`SELECT plugin_id FROM plugin_mcp_grants`);
    assert.deepEqual(mcp.rows, [{ plugin_id: '@idaria/x' }]);

    const one = async (sql: string): Promise<unknown> => (await admin.query(sql)).rows[0];
    assert.deepEqual(await one(`SELECT plugin_id, config FROM agent_plugins`), { plugin_id: '@idaria/x', config: { channel: '@idaria/channel-teams', note: 'see @omadia/x' } });
    assert.deepEqual(await one(`SELECT channel_type FROM channel_bindings`), { channel_type: '@idaria/channel-api' });
    assert.deepEqual(await one(`SELECT source FROM token_usage`), { source: 'plugin @idaria/x' });
    assert.deepEqual(await one(`SELECT external_id, scope, properties FROM graph_nodes`), {
      external_id: 'session:@idaria/channel-api::c1',
      scope: '@idaria/channel-api::c1',
      properties: { scope: '@idaria/channel-api::c1', omadiaUserId: 'u1' },
    });
    assert.deepEqual(
      (await admin.query<{ virtual_path: string }>(`SELECT virtual_path FROM memory_files`)).rows.map((r) => r.virtual_path).sort(),
      ['/memories/_plugin-trees/pairings.json', '/memories/agents/@idaria/x/legacy.md', '/memories/orchestrators/mira/plugins/@idaria/x/n.md', '/memories/sessions/idaria-channel-api-c1/2026-11-01.md'].sort(),
    );
    assert.deepEqual(await one(`SELECT content FROM memory_files WHERE virtual_path LIKE '%pairings.json'`), { content: '{"pluginId":"@idaria/channel-telegram"}' });
    // Discretion: a memory file's labels follow it to the new path, turn keys stay, source labels name the new id.
    assert.deepEqual(
      (await admin.query(`SELECT subject_kind, subject_id, labels FROM discretion_labels ORDER BY subject_kind, subject_id`)).rows,
      [
        { subject_kind: 'memory_file', subject_id: '/memories/agents/@idaria/x/legacy.md', labels: [{ kind: 'classification', level: 'internal' }] },
        { subject_kind: 'memory_file', subject_id: '/memories/sessions/idaria-channel-api-c1/2026-11-01.md', labels: [{ kind: 'source', system: '@idaria/x' }, { kind: 'classification', level: 'confidential' }] },
        { subject_kind: 'turn', subject_id: 'turn:mira::omadia-channel-api-c1:2026-11-01T10:00:00Z', labels: [{ kind: 'classification', level: 'internal' }] },
      ],
    );
    assert.deepEqual((await admin.query(`SELECT target FROM discretion_flow_audit ORDER BY id`)).rows, [{ target: '@idaria/x' }, { target: 'free text @omadia/x' }]);
    assert.deepEqual(await one(`SELECT asked_by FROM execution_grant_uses`), { asked_by: '@idaria/channel-teams' });
    assert.deepEqual(await one(`SELECT input FROM tasks`), { input: { __idaria_execution_context: { pluginId: '@idaria/x' }, text: 'hi' } });
    assert.deepEqual(await one(`SELECT value FROM platform_settings WHERE key = 'registry.list'`), { value: [{ name: 'idaria-public', url: 'https://hub.idaria.ai', has_token: true }] });
    assert.deepEqual(await one(`SELECT target, before FROM admin_audit`), { target: 'plugin:@idaria/x', before: { id: '@idaria/x' } });
    assert.deepEqual(await one(`SELECT t.id, v.template_id, w.template_id AS wf FROM conductor_templates t JOIN conductor_template_versions v ON v.template_id = t.id, conductor_workflows w`), { id: 'plugin:@idaria/x:t1', template_id: 'plugin:@idaria/x:t1', wf: 'plugin:@idaria/x:t1' });
    assert.equal((await admin.query(`SELECT 1 FROM pg_constraint WHERE conname = 'conductor_template_versions_template_id_fkey'`)).rowCount, 1, 'the FK is back');
    // CIMD client and its tokens are gone; the manual client stays.
    assert.deepEqual((await admin.query(`SELECT issuer FROM mcp_oauth_clients`)).rows, [{ issuer: 'https://entra.example' }]);
    assert.equal((await admin.query(`SELECT 1 FROM mcp_oauth_tokens`)).rowCount, 0);
    assert.ok(report.operatorActions.some((a) => a.message.includes('crm')));

    // Receipt chain: byte-identical, and the kernel's verifier is still green.
    assert.equal(await snapshotReceipts(), receiptsBefore);
    const chain = await admin.query<{ seq: string; prev_hash: Buffer; entry_hash: Buffer; turn_id: string; session_scope: string; channel: string; model: string; receipt: unknown }>(
      'SELECT * FROM turn_receipts ORDER BY seq',
    );
    const verdict = verifyChainSegment(
      RECEIPT_STREAM_ID,
      chain.rows.map((r) => ({
        seq: Number(r.seq),
        prevHash: r.prev_hash,
        entryHash: r.entry_hash,
        payload: receiptChainPayload({ turnId: r.turn_id, sessionScope: r.session_scope, channel: r.channel, model: r.model, receipt: r.receipt } as never),
      })),
      genesisHash(RECEIPT_STREAM_ID),
    );
    assert.deepEqual(verdict, { ok: true, checkedEntries: 3 });
    assert.equal(chain.rows[0]?.session_scope, '@omadia/channel-api::c1', 'receipts keep the old id as data');

    // Objects: schema, roles, prefixed objects, function body, unchanged id's roles.
    const roles = (await admin.query<{ rolname: string }>(`SELECT rolname FROM pg_roles WHERE rolname = ANY($1::text[]) ORDER BY 1`, [[...oldRoles, ...newRoles]])).rows.map((r) => r.rolname);
    assert.deepEqual(roles, [...newRoles].sort());
    assert.equal((await admin.query(`SELECT 1 FROM pg_namespace WHERE nspname = $1`, [`plg_${KEEP_FOLD}`])).rowCount, 1);
    const pub = await admin.query<{ relname: string }>(`SELECT relname FROM pg_class WHERE relname LIKE $1 AND relkind = 'r' ORDER BY 1`, [`plg_idaria_rbt${RUN}_pub%`]);
    assert.deepEqual(pub.rows.map((r) => r.relname), [`plg_idaria_rbt${RUN}_pub_items`, `plg_idaria_rbt${RUN}_pub_migrations`]);
    assert.deepEqual(await one(`SELECT checksum FROM plg_idaria_rbt${RUN}_pub_migrations`), { checksum: 'abc' }, '--skip-ledger-checksums keeps them');

    // The kernel's own ensure() finds the renamed schema with its rows.
    db = createArchetypeDatabase({ adminPool: () => admin, connectionString: adminUrl, secret: randomBytes(32), log: () => undefined });
    const handle = await db.ensure(ARCH_NEW);
    assert.equal(handle.schema, `plg_${ARCH_FOLD_NEW}`);
    assert.deepEqual(handle.moved, []);
    const things = await handle.sql.query<{ label: string }>(`SELECT label FROM plg_${ARCH_FOLD_NEW}_things ORDER BY 1`);
    assert.deepEqual(things.rows, [{ label: 'kept-1' }, { label: 'kept-2' }]);
    const count = await handle.sql.query<{ n: string }>(`SELECT plg_${ARCH_FOLD_NEW}_thing_count() AS n`);
    assert.equal(count.rows[0]?.n, '2', 'the function body names the renamed table');
    await assert.rejects(() => handle.sql.query(`UPDATE plg_${ARCH_FOLD_NEW}_events SET kind = 'x'`), new RegExp(`plg_${ARCH_FOLD_NEW}_events is append-only`));
    // Plugin-owned rows: id columns rewritten; the append-only log is left and reported.
    const fac = await handle.sql.query<{ channel_type: string }>(`SELECT channel_type FROM plg_${ARCH_FOLD_NEW}_facilitations ORDER BY conversation_id`);
    assert.deepEqual(fac.rows, [{ channel_type: '@idaria/channel-teams' }, { channel_type: 'slack' }]);
    const ev = await handle.sql.query<{ channel_type: string }>(`SELECT channel_type FROM plg_${ARCH_FOLD_NEW}_events`);
    assert.deepEqual(ev.rows, [{ channel_type: '@omadia/channel-teams' }]);
    assert.ok(report.warnings.some((w) => w.message.includes('append-only')));
    const cons = await admin.query(`SELECT conname FROM pg_constraint WHERE conname LIKE 'plg_omadia_rbt${RUN}%'`);
    assert.equal(cons.rowCount, 0, 'no constraint keeps the old prefix');
    // The plugin's migration runner accepts the rewritten ledger: no drift, nothing to apply.
    const migrated = await handle.withMigrationPool((pool) =>
      runPluginMigrations({ pool, pluginId: ARCH_NEW, ledger: `plg_${ARCH_FOLD_NEW}_migrations`, dir: join(packageDir, 'migrations'), searchPath: handle.schema }),
    );
    assert.deepEqual(migrated.applied, []);
    // The unchanged id's database comes up under its renamed roles too.
    const keep = await db.ensure(KEEP_ID);
    assert.equal((await keep.sql.query<{ n: string }>(`SELECT count(*) AS n FROM plg_${KEEP_FOLD}_things`)).rows[0]?.n, '2');

    // The --map pair: schema, roles, objects and function body under the new, shorter prefix.
    const geo = await db.ensure(GEO_NEW);
    assert.equal(geo.schema, `plg_${GEO_FOLD_NEW}`);
    assert.deepEqual(geo.moved, []);
    assert.equal((await geo.sql.query<{ n: string }>(`SELECT plg_${GEO_FOLD_NEW}_thing_count() AS n`)).rows[0]?.n, '2');
    assert.equal((await sqlGrants.get(GEO_NEW))?.ledger, `plg_${GEO_FOLD_NEW}_migrations`);
    assert.equal((await admin.query(`SELECT 1 FROM pg_namespace WHERE nspname = $1`, [`plg_${GEO_FOLD_OLD}`])).rowCount, 0);

    // Swept tables without the plg_ prefix: exact ids only, never free text.
    assert.deepEqual((await admin.query(`SELECT agent_id, title FROM notion_pages`)).rows, [{ agent_id: '@idaria/integration-notion', title: 'about @omadia/integration-notion' }]);
    assert.deepEqual((await admin.query(`SELECT agent_id FROM notion_chunks`)).rows, [{ agent_id: '@idaria/integration-notion' }]);
    assert.deepEqual((await admin.query(`SELECT agent_id FROM notion_index_meta`)).rows, [{ agent_id: '@idaria/integration-notion' }]);
    assert.deepEqual(await one(`SELECT scope_key, sandbox_ref FROM sandbox_registry`), { scope_key: '@idaria/channel-api::c1', sandbox_ref: 'idaria-sbx-abc' });
    assert.deepEqual(await one(`SELECT ref FROM teams_conversation_refs`), { ref: { conversation: { id: '19:c1' }, idariaTeamAadGroupId: 'g-1' } });

    // Object names equal those of a fresh install of the renamed plugin, also where the
    // folded prefixes differ in length and Postgres cut the implicit names (geo).
    for (const [fold, schema] of [[GEO_FOLD_NEW, `plg_${GEO_FOLD_NEW}`], [ARCH_FOLD_NEW, `plg_${ARCH_FOLD_NEW}`]] as const) {
      const fresh = `rbt_fresh_${fold}`;
      await admin.query(`CREATE SCHEMA ${q(fresh)}`);
      const c = await admin.connect();
      try {
        await c.query('BEGIN');
        await c.query(`SET LOCAL search_path = ${q(fresh)}`);
        await c.query(migrationFile(fold));
        await c.query('COMMIT');
      } finally {
        c.release();
      }
      const names = async (nsp: string): Promise<string[]> => (await readAsOwner(nsp,
        `SELECT c.relkind::text || ':' || c.relname AS n FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = $1 AND c.relname NOT LIKE '%_migrations%'
         UNION ALL SELECT 'con:' || k.conname FROM pg_constraint k JOIN pg_namespace n ON n.oid = k.connamespace
          WHERE n.nspname = $1 AND k.conname NOT LIKE '%_migrations%'
         UNION ALL SELECT 'trg:' || t.tgname FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = $1 AND NOT t.tgisinternal
         UNION ALL SELECT 'fn:' || p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = $1`,
      )).sort();
      const migrated = await names(schema);
      assert.ok(migrated.some((n) => n.length > 60), 'the fixture reaches the 63-character limit');
      assert.deepEqual(migrated, await names(fresh), `object names of ${schema} vs a fresh install`);
      await admin.query(`DROP SCHEMA ${q(fresh)} CASCADE`);
    }

    // Files.
    const installed = JSON.parse(await readFile(join(dataDir, 'installed.json'), 'utf8'));
    assert.deepEqual(Object.keys(installed.agents).sort(), [ARCH_NEW, '@idaria/x'].sort());
    const vault = new FileSecretVault(join(dataDir, 'vault.enc.json'), vaultKey);
    await vault.load();
    assert.equal(await vault.get('@idaria/x', 'api_key'), 'never-printed');
    assert.equal(await vault.get('__registries__', 'idaria-public'), 'hub-token');
    assert.deepEqual(await vault.listKeys('@idaria/mcp-oauth'), ['other'], 'refs of the deleted tokens are gone');
  });

  it('a second --apply is a no-op and says so', async () => {
    lines.length = 0;
    const { exitCode, report } = await runMigration(options(true));
    assert.equal(exitCode, EXIT.OK, lines.join('\n'));
    assert.equal(report.changeCount, 0, lines.join('\n'));
    assert.ok(lines.some((l) => l.includes('already migrated')));
    assert.equal(await snapshotReceipts(), receiptsBefore);
  });

  it('--strict-residue turns an exact old id left in a non-forbidden table into exit 2', async () => {
    lines.length = 0;
    const { exitCode, report } = await runMigration(options(true, { strictResidue: true }));
    assert.equal(exitCode, EXIT.RESIDUE, lines.join('\n'));
    const exact = report.verification?.residue.filter((r) => r.exactIdRows > 0).map((r) => `${r.table}.${r.column}`) ?? [];
    assert.ok(exact.includes(`plg_${ARCH_FOLD_NEW}_events.channel_type`), exact.join(', '));
    assert.ok(lines.some((l) => l.includes('--strict-residue') && l.includes('events.channel_type')));
    assert.ok(!lines.some((l) => l.includes('--strict-residue') && l.includes('turn_receipts')), 'forbidden tables do not count');
  });

  it('stops for a 63-character name of a renamed table it cannot attribute, naming the object', async () => {
    const odd = `plg_de_rbt${RUN}_odd_t`;
    const index = `plg_${'z'.repeat(59)}`;
    await admin.query(`CREATE TABLE ${odd} (v text); CREATE INDEX ${index} ON ${odd} (v)`);
    try {
      lines.length = 0;
      const { exitCode, report } = await runMigration(options(false, { mapPairs: new Map([[GEO_OLD, GEO_NEW], [`de.rbt${RUN}.odd`, `@idaria/rbt${RUN}-odd`]]) }));
      assert.equal(exitCode, EXIT.BLOCKED, lines.join('\n'));
      assert.ok(report.blockers.some((b) => b.includes(index) && b.includes(odd)), report.blockers.join('\n'));
    } finally {
      await admin.query(`DROP TABLE ${odd}`);
    }
  });
});
