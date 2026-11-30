/**
 * ADR-0362 — the one-time instance migration (scripts/rebrand/migrate-instance.mjs):
 * id mapping, old/new database names, vault round trip through the kernel's
 * own FileSecretVault, JSON file rewrites, idempotency of a files-only run.
 * The Postgres half is migrateInstance.pg.test.ts.
 */
import { strict as assert } from 'node:assert';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import Database from 'better-sqlite3';

import { createFakeDockerCli } from './_fakeDockerCli.js';
import { FileSecretVault } from '../../src/secrets/fileVault.js';
import { archetypeDatabaseNames } from '../../src/platform/archetypeDatabase.js';

import {
  applyDocker,
  createIdMap,
  createReporter,
  decryptVault,
  EXIT,
  fitIdentifierOld,
  implicitTarget,
  makeObjectName,
  loadKernel,
  mapMemoryPath,
  mapObjectName,
  NEVER_WRITTEN_TABLES,
  newArchetypeDatabaseNames,
  oldArchetypeDatabaseNames,
  parseMapPairs,
  planDocker,
  planJsonFiles,
  planUploadedPackages,
  resolveInstancePaths,
  planVault,
  rewriteBody,
  ROW_LOCATIONS,
  runMigration,
  sanitizedSessionPrefix,
  scratchDirName,
  transformValue,
  type Kernel,
  type RowContext,
} from '../../../scripts/rebrand/instance/index.mjs';

const LONG_OLD = '@omadia/agent-with-a-really-quite-extraordinarily-long-plugin-name-x';
const LONG_NEW = '@idaria/agent-with-a-really-quite-extraordinarily-long-plugin-name-x';

let kernel: Kernel;
before(async () => {
  kernel = await loadKernel();
});

function ctx(extra = new Map<string, string>()): RowContext {
  return {
    idMap: createIdMap(extra),
    prefixPairs: [{ from: 'plg_omadia_', to: 'plg_idaria_' }],
    sessionPrefixPairs: [{ from: 'omadia-', to: 'idaria-' }],
  };
}

describe('rebrand id mapping', () => {
  const geo = parseMapPairs(['de.byte5.agent.geo-analyst=@idaria/agent-geo-analyst']);
  const m = createIdMap(geo);

  it('maps exactly the old ids and the explicit pairs', () => {
    assert.equal(m.mapId('@omadia/channel-api'), '@idaria/channel-api');
    assert.equal(m.mapId('de.byte5.agent.geo-analyst'), '@idaria/agent-geo-analyst');
    assert.equal(m.mapId('@idaria/channel-api'), undefined);
    assert.equal(m.mapId('@acme/omadia'), undefined);
    assert.equal(m.mapId('teams'), undefined);
    assert.equal(m.mapId('@omadia/'), undefined, 'a bare scope is not an id');
    assert.equal(m.mapId('@omadia/Upper'), undefined, 'ids are lowercase');
  });

  it('rewrites ids embedded in structured values, never a longer token', () => {
    assert.equal(m.mapTokens('@omadia/channel-api::c1'), '@idaria/channel-api::c1');
    assert.equal(m.mapTokens('plugin:@omadia/x:tpl'), 'plugin:@idaria/x:tpl');
    assert.equal(m.mapTokens('plugin @omadia/x'), 'plugin @idaria/x');
    assert.equal(m.mapTokens('/memories/orchestrators/a/plugins/@omadia/x/n.md'), '/memories/orchestrators/a/plugins/@idaria/x/n.md');
    assert.equal(m.mapTokens('mail@omadia/x'), 'mail@omadia/x');
    assert.equal(m.mapTokens('plugin:de.byte5.agent.geo-analyst:t'), 'plugin:@idaria/agent-geo-analyst:t');
    assert.equal(m.mapTokens('de.byte5.agent.geo-analyst-v2'), 'de.byte5.agent.geo-analyst-v2');
  });

  it('rewrites JSON ids and keys but leaves sentences alone', () => {
    const before = {
      pluginId: '@omadia/x',
      '@omadia/y': { channel: '@omadia/channel-teams' },
      note: 'install @omadia/x from the hub',
      list: ['@omadia/a', 3, null],
      __omadia_execution_context: { scope: '@omadia/channel-api::c' },
    };
    const after = m.rewriteJson(before, { __omadia_execution_context: '__idaria_execution_context' });
    assert.deepEqual(after, {
      pluginId: '@idaria/x',
      '@idaria/y': { channel: '@idaria/channel-teams' },
      note: 'install @omadia/x from the hub',
      list: ['@idaria/a', 3, null],
      __idaria_execution_context: { scope: '@idaria/channel-api::c' },
    });
    const same = { a: 'b', c: ['d'] };
    assert.equal(m.rewriteJson(same), same, 'unchanged JSON keeps its reference');
    assert.throws(() => m.rewriteJson({ '@omadia/x': 1, '@idaria/x': 2 }), /collide/);
  });

  it('refuses malformed --map pairs', () => {
    assert.throws(() => parseMapPairs(['nope']), /expected/);
    assert.throws(() => parseMapPairs(['a=a']), /same/);
    assert.throws(() => parseMapPairs(['@idaria/x=@idaria/y']), /already/);
  });

  it('maps memory paths incl. the sanitised session segment', () => {
    const c = ctx();
    assert.equal(sanitizedSessionPrefix('@omadia/channel-api'), 'omadia-channel-api-');
    assert.equal(mapMemoryPath('/memories/sessions/omadia-channel-api-c1/2026-11-01.md', c), '/memories/sessions/idaria-channel-api-c1/2026-11-01.md');
    assert.equal(mapMemoryPath('/memories/agents/@omadia/x/notes.md', c), '/memories/agents/@idaria/x/notes.md');
    assert.equal(mapMemoryPath('/memories/core/omadia-notes.md', c), '/memories/core/omadia-notes.md');
  });

  it('leaves discretion turn and process subject ids alone, moves memory-file ones', () => {
    const c = ctx();
    const subject = ROW_LOCATIONS.find((l) => l.table === 'discretion_labels')?.columns.find((col) => col.name === 'subject_id');
    assert.ok(subject, 'discretion_labels.subject_id is a row location');
    const turn = 'turn:mira::omadia-channel-api-c1:2026-11-01T10:00:00Z';
    const uuid = '3f2b8c1e-5d4a-4b7e-9c11-0a1b2c3d4e5f';
    assert.equal(transformValue(subject, turn, c), turn);
    assert.equal(transformValue(subject, uuid, c), uuid);
    assert.equal(transformValue(subject, '/memories/sessions/omadia-channel-api-c1/n.md', c), '/memories/sessions/idaria-channel-api-c1/n.md');
    assert.equal(transformValue(subject, '/memories/agents/@omadia/x/n.md', c), '/memories/agents/@idaria/x/n.md');
    const labels = ROW_LOCATIONS.find((l) => l.table === 'discretion_labels')?.columns.find((col) => col.name === 'labels');
    assert.ok(labels);
    assert.equal(
      transformValue(labels, '[{"kind":"source","system":"@omadia/x"},{"kind":"classification","level":"internal"}]', c),
      '[{"kind":"source","system":"@idaria/x"},{"kind":"classification","level":"internal"}]',
    );
    for (const [table, column] of [['discretion_flow_audit', 'target'], ['execution_grant_uses', 'asked_by']]) {
      const col = ROW_LOCATIONS.find((l) => l.table === table)?.columns.find((x) => x.name === column);
      assert.ok(col, `${table}.${column} is a row location`);
      assert.equal(transformValue(col, '@omadia/x', c), '@idaria/x');
    }
  });

  it('applies each column kind', () => {
    const c = ctx();
    assert.equal(transformValue({ name: 'c', kind: 'id' }, '@omadia/x', c), '@idaria/x');
    assert.equal(transformValue({ name: 'c', kind: 'id' }, 'plugin:@omadia/x', c), 'plugin:@omadia/x');
    assert.deepEqual(transformValue({ name: 'c', kind: 'idArray' }, ['@omadia/a', 'b'], c), ['@idaria/a', 'b']);
    assert.equal(transformValue({ name: 'c', kind: 'ledger' }, 'plg_omadia_x_migrations', c), 'plg_idaria_x_migrations');
    assert.equal(transformValue({ name: 'c', kind: 'exact', pairs: { 'omadia-public-mcp': 'idaria-public-mcp' } }, 'omadia-public-mcp', c), 'idaria-public-mcp');
    assert.equal(transformValue({ name: 'c', kind: 'json' }, '{"a":"@omadia/x"}', c), '{"a":"@idaria/x"}');
    assert.equal(mapObjectName('plg_idaria_x', c.prefixPairs), undefined);
  });

  it('never plans a write to the hash-chained or signed tables', () => {
    for (const t of ['turn_receipts', 'audit_checkpoints', 'audit_stream_heads', 'profile_snapshot']) {
      assert.ok(NEVER_WRITTEN_TABLES.includes(t));
      assert.ok(!ROW_LOCATIONS.some((l) => l.table === t), `${t} is not a row location`);
    }
  });
});

describe('rebrand database names (old rule vs the kernel rule)', () => {
  it('derives the pre-rename names exactly as the old kernel did (golden values from commit f35435669)', () => {
    assert.deepEqual(oldArchetypeDatabaseNames(kernel, '@omadia/agent-facilitator'), {
      schema: 'plg_omadia_agent_facilitator',
      runtimeRole: 'omadia_plg_omadia_agent_facilitator_rt',
      migrationRole: 'omadia_plg_omadia_agent_facilitator_mig',
      tablePrefix: 'plg_omadia_agent_facilitator_',
    });
    // Over 63 chars: cut + HMAC digest under the OLD key 'omadia-identifier'.
    assert.deepEqual(oldArchetypeDatabaseNames(kernel, LONG_OLD), {
      schema: 'plg_omadia_agent_with_a_really_quite_extraordinarily_l_366fe6e4',
      runtimeRole: 'omadia_plg_omadia_agent_with_a_really_quite_extraor_71ba8db4_rt',
      migrationRole: 'omadia_plg_omadia_agent_with_a_really_quite_extrao_71ba8db4_mig',
      tablePrefix: 'plg_omadia_agent_with_a_really_quite_extraordinarily_long_plugin_name_x_',
    });
    // An id outside the old scope keeps its schema but its roles change stem.
    const geo = oldArchetypeDatabaseNames(kernel, 'de.byte5.agent.geo-analyst');
    assert.equal(geo.schema, 'plg_de_byte5_agent_geo_analyst');
    assert.equal(geo.runtimeRole, 'omadia_plg_de_byte5_agent_geo_analyst_rt');
  });

  it('takes the new names from the kernel, incl. the new digest', () => {
    const fresh = newArchetypeDatabaseNames(kernel, LONG_NEW);
    assert.deepEqual(fresh, archetypeDatabaseNames(LONG_NEW));
    assert.equal(fresh.schema, 'plg_idaria_agent_with_a_really_quite_extraordinarily_l_f11d48a2');
    assert.equal(fresh.runtimeRole, 'idaria_plg_idaria_agent_with_a_really_quite_extraor_e9eee256_rt');
    assert.notEqual(fresh.schema.slice(-8), oldArchetypeDatabaseNames(kernel, LONG_OLD).schema.slice(-8), 'the digest differs, so a prefix swap would be wrong');
    assert.equal(newArchetypeDatabaseNames(kernel, '@idaria/agent-geo-analyst').runtimeRole, 'idaria_plg_idaria_agent_geo_analyst_rt');
  });

  it('keeps the short rule identical to a prefix swap and fits 63 chars', () => {
    assert.equal(fitIdentifierOld('plg_omadia_x', ''), 'plg_omadia_x');
    assert.equal(fitIdentifierOld('a'.repeat(70), '_rt').length, 63);
  });

  it('derives implicit names like Postgres makeObjectName, and the new one for a renamed table', () => {
    assert.equal(makeObjectName('plg_x_things', null, 'pkey'), 'plg_x_things_pkey');
    const table = 'plg_de_byte5_agent_geo_analyst_a_rather_long_table_name_x';
    const col = 'a_very_long_column_name_number_one';
    const old = makeObjectName(table, col, 'key');
    assert.equal(old.length, 63);
    assert.ok(!old.startsWith(table), 'Postgres cut the table part');
    const renamed = 'plg_idaria_agent_geo_analyst_a_rather_long_table_name_x';
    assert.equal(implicitTarget(old, table, renamed, [col]), makeObjectName(renamed, col, 'key'));
    assert.equal(implicitTarget(`${makeObjectName(table, col, 'key1')}`, table, renamed, [col]), makeObjectName(renamed, col, 'key1'));
    assert.equal(implicitTarget('plg_de_byte5_agent_geo_analyst_custom', table, renamed, [col]), undefined, 'an explicit name is not implicit');
  });

  it('moves a top-level JSON key and keeps its value (teams_conversation_refs)', () => {
    const rule = { name: 'ref', kind: 'jsonKey' as const, from: 'omadiaTeamAadGroupId', to: 'idariaTeamAadGroupId' };
    assert.equal(transformValue(rule, '{"a":1,"omadiaTeamAadGroupId":"g"}', ctx()), '{"a":1,"idariaTeamAadGroupId":"g"}');
    assert.equal(transformValue(rule, '{"a":{"omadiaTeamAadGroupId":"g"}}', ctx()), '{"a":{"omadiaTeamAadGroupId":"g"}}', 'only top level');
  });

  it('rewrites function bodies: exact schema names first, then prefixes', () => {
    const body = "RAISE EXCEPTION 'plg_omadia_x_events is append-only'; SELECT 1 FROM plg_omadia_long_366fe6e4.plg_omadia_long_t";
    assert.equal(
      rewriteBody(body, [{ from: 'plg_omadia_long_366fe6e4', to: 'plg_idaria_long_f11d48a2' }, { from: 'plg_omadia_', to: 'plg_idaria_' }]),
      "RAISE EXCEPTION 'plg_idaria_x_events is append-only'; SELECT 1 FROM plg_idaria_long_f11d48a2.plg_idaria_long_t",
    );
  });
});

describe('rebrand vault rewrite', () => {
  let dir: string;
  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'rebrand-vault-'));
  });
  after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('decrypts what the kernel wrote, renames namespaces and keys, and the kernel reads the result', async () => {
    const key = randomBytes(32);
    const file = join(dir, 'vault.enc.json');
    const kernelVault = new FileSecretVault(file, key);
    await kernelVault.load();
    await kernelVault.setMany('@omadia/orchestrator', { anthropic_api_key: 'sk-test-1' });
    await kernelVault.setMany('@omadia/mcp-oauth', { 'token/s1/u/access': 'a1', 'token/s1/u/refresh': 'r1', keep: 'k' });
    await kernelVault.set('__registries__', 'omadia-public', 'hub-token');
    await kernelVault.set('de.byte5.agent.x', 'k', 'v');

    const agents = decryptVault(await readFile(file, 'utf8'), key);
    const { agents: next, changes } = planVault(agents, createIdMap(), {
      keyRenames: { __registries__: { 'omadia-public': 'idaria-public' } },
      keyDeletes: { '@idaria/mcp-oauth': ['token/s1/u/access', 'token/s1/u/refresh'] },
    });
    assert.deepEqual(changes.map((c) => c.kind).sort(), ['delete', 'key', 'namespace', 'namespace']);
    const { encryptVault } = await import('../../../scripts/rebrand/instance/index.mjs');
    await writeFile(file, encryptVault(next, key));

    const reread = new FileSecretVault(file, key);
    await reread.load();
    assert.equal(await reread.get('@idaria/orchestrator', 'anthropic_api_key'), 'sk-test-1');
    assert.deepEqual(await reread.listKeys('@omadia/orchestrator'), []);
    assert.deepEqual(await reread.listKeys('@idaria/mcp-oauth'), ['keep']);
    assert.equal(await reread.get('__registries__', 'idaria-public'), 'hub-token');
    assert.equal(await reread.get('de.byte5.agent.x', 'k'), 'v');
  });

  it('refuses a wrong key and a namespace collision', () => {
    const key = randomBytes(32);
    assert.throws(() => decryptVault(JSON.stringify({ version: 1, iv: randomBytes(12).toString('base64'), tag: randomBytes(16).toString('base64'), ciphertext: 'AAAA' }), key), /does not decrypt/);
    assert.throws(
      () => planVault({ '@omadia/x': { a: '1' }, '@idaria/x': { b: '2' } }, createIdMap()),
      /already holds/,
    );
  });
});

describe('rebrand data-dir files (no database)', () => {
  let dataDir: string;
  const key = randomBytes(32);
  const env = { VAULT_KEY: key.toString('base64') };
  const lines: string[] = [];
  const run = (apply: boolean) =>
    runMigration({
      dataDir,
      apply,
      pluginPackages: [],
      skipLedgerChecksums: new Set(),
      mapPairs: new Map(),
      pluginIds: [],
      env,
      out: (l) => void lines.push(l),
      backupDir: join(dataDir, '..', 'backup'),
    });

  before(async () => {
    const root = await mkdtemp(join(tmpdir(), 'rebrand-files-'));
    dataDir = join(root, 'data');
    await mkdir(join(dataDir, 'scratch', '_omadia_x'), { recursive: true });
    await writeFile(join(dataDir, 'scratch', '_omadia_x', 'f.txt'), 'scratch');
    await writeFile(
      join(dataDir, 'installed.json'),
      JSON.stringify({
        version: 1,
        agents: {
          '@omadia/x': { id: '@omadia/x', installed_version: '1.0.0', installed_at: 't', status: 'active', config: { channel: '@omadia/channel-teams', label: 'see @omadia/x' } },
          'de.byte5.y': { id: 'de.byte5.y', installed_version: '1.0.0', installed_at: 't', status: 'active', config: {} },
        },
      }),
    );
    await writeFile(join(dataDir, 'builtin-uninstalls.json'), JSON.stringify({ version: 1, uninstalled: { '@omadia/agent-seo-analyst': 't' } }));
    await writeFile(join(dataDir, 'self-extensions.json'), JSON.stringify({ version: 1, byPlugin: { '@omadia/x': [{ templateId: 't', params: {} }] } }));
    const vault = new FileSecretVault(join(dataDir, 'vault.enc.json'), key);
    await vault.load();
    await vault.set('@omadia/x', 'token', 'secret-value-never-printed');
    // The builder's SQLite store, with the columns of draftStore.ts.
    await mkdir(join(dataDir, 'builder'));
    const drafts = new Database(join(dataDir, 'builder', 'drafts.db'));
    drafts.pragma('journal_mode = WAL');
    drafts.exec(`CREATE TABLE drafts (id TEXT PRIMARY KEY, published_agent_id TEXT, spec_json TEXT NOT NULL);
      CREATE TABLE agent_workaround_state (installed_agent_id TEXT NOT NULL, workaround_id TEXT NOT NULL, PRIMARY KEY (installed_agent_id, workaround_id));
      INSERT INTO drafts VALUES ('d1', '@omadia/agent-x', '{"id":"@omadia/agent-x","depends_on":["@omadia/integration-odoo"],"description":"uses @omadia/x"}');
      INSERT INTO agent_workaround_state VALUES ('@omadia/agent-x', 'w1');`);
    drafts.close();
    const up = join(dataDir, '.uploaded-packages');
    await mkdir(join(up, '@omadia', 'x', '1.0.0'), { recursive: true });
    await writeFile(join(up, '@omadia', 'x', '1.0.0', 'manifest.yaml'), 'identity:\n  id: "@omadia/x"\n');
    await writeFile(join(up, 'index.json'), JSON.stringify({ version: 1, packages: { '@omadia/x': { id: '@omadia/x', version: '1.0.0', path: join(up, '@omadia', 'x', '1.0.0') } } }));
  });
  after(async () => {
    await rm(join(dataDir, '..'), { recursive: true, force: true });
  });

  it('plans without writing in a dry run', async () => {
    const before = await readFile(join(dataDir, 'installed.json'), 'utf8');
    const { exitCode, report } = await run(false);
    assert.equal(exitCode, EXIT.OK);
    assert.equal(report.mode, 'dry-run');
    assert.ok(report.changeCount > 0);
    assert.equal(await readFile(join(dataDir, 'installed.json'), 'utf8'), before);
    assert.ok(!lines.join('\n').includes('secret-value-never-printed'));
  });

  it('rewrites every file, backs up the originals, and a second run is a no-op', async () => {
    const { exitCode, report } = await run(true);
    assert.equal(exitCode, EXIT.OK, lines.join('\n'));
    const installed = JSON.parse(await readFile(join(dataDir, 'installed.json'), 'utf8'));
    assert.deepEqual(Object.keys(installed.agents).sort(), ['@idaria/x', 'de.byte5.y']);
    assert.equal(installed.agents['@idaria/x'].id, '@idaria/x');
    assert.deepEqual(installed.agents['@idaria/x'].config, { channel: '@idaria/channel-teams', label: 'see @omadia/x' });
    assert.deepEqual(Object.keys(JSON.parse(await readFile(join(dataDir, 'builtin-uninstalls.json'), 'utf8')).uninstalled), ['@idaria/agent-seo-analyst']);
    assert.deepEqual(Object.keys(JSON.parse(await readFile(join(dataDir, 'self-extensions.json'), 'utf8')).byPlugin), ['@idaria/x']);
    assert.equal(await readFile(join(dataDir, 'scratch', '_idaria_x', 'f.txt'), 'utf8'), 'scratch');
    const vault = new FileSecretVault(join(dataDir, 'vault.enc.json'), key);
    await vault.load();
    assert.equal(await vault.get('@idaria/x', 'token'), 'secret-value-never-printed');
    const index = JSON.parse(await readFile(join(dataDir, '.uploaded-packages', 'index.json'), 'utf8'));
    assert.deepEqual(index.packages, {});
    assert.deepEqual(await readdir(join(dataDir, '.uploaded-packages')), ['index.json']);
    const backup = join(dataDir, '..', 'backup');
    assert.ok((await readFile(join(backup, 'data', 'installed.json'), 'utf8')).includes('@omadia/x'));
    assert.ok((await readdir(join(backup, 'uploaded-packages', '@omadia', 'x'))).includes('1.0.0'));
    assert.ok(report.operatorActions.some((a) => a.message.includes('@idaria/x') && a.message.includes('Do NOT uninstall')));
    const drafts = new Database(join(dataDir, 'builder', 'drafts.db'), { readonly: true });
    assert.deepEqual(drafts.prepare('SELECT published_agent_id, spec_json FROM drafts').get(), {
      published_agent_id: '@idaria/agent-x',
      spec_json: '{"id":"@idaria/agent-x","depends_on":["@idaria/integration-odoo"],"description":"uses @omadia/x"}',
    });
    assert.deepEqual(drafts.prepare('SELECT installed_agent_id FROM agent_workaround_state').get(), { installed_agent_id: '@idaria/agent-x' });
    drafts.close();
    const backedUp = new Database(join(backup, 'data', 'builder', 'drafts.db'), { readonly: true });
    assert.equal((backedUp.prepare('SELECT published_agent_id AS p FROM drafts').get() as { p: string }).p, '@omadia/agent-x');
    backedUp.close();
    assert.ok(!lines.join('\n').includes('secret-value-never-printed'));

    lines.length = 0;
    const second = await run(true);
    assert.equal(second.exitCode, EXIT.OK);
    assert.equal(second.report.changeCount, 0);
    assert.ok(lines.some((l) => l.includes('already migrated')));
  });

  it('refuses a collision without writing anything', async () => {
    const file = join(dataDir, 'installed.json');
    const json = JSON.parse(await readFile(file, 'utf8'));
    json.agents['@omadia/x'] = { ...json.agents['@idaria/x'], id: '@omadia/x' };
    await writeFile(file, JSON.stringify(json));
    await assert.rejects(() => planJsonFiles(dataDir, createIdMap()), /already exists/);
    const before = await readFile(file, 'utf8');
    await assert.rejects(() => run(true), /already exists/);
    assert.equal(await readFile(file, 'utf8'), before);
  });

  it('derives scratch directory names like the kernel', () => {
    assert.equal(scratchDirName('@idaria/foo'), '_idaria_foo');
  });
});

describe('rebrand docker host objects (fake docker CLI)', () => {
  const fixture = () =>
    createFakeDockerCli({
      containers: [
        { name: 'omadia-pub-aaa', state: 'running', volume: 'omadia-pub-data-app1' },
        { name: 'omadia-sbx-bbb', state: 'exited' },
        { name: 'omadia-sbx-zzz', state: 'running' },
        { name: 'idaria-sbx-zzz', state: 'running' },
        { name: 'idaria-pub-ccc', state: 'running' },
        { name: 'postgres-1', state: 'running' },
      ],
      volumes: { 'omadia-pub-data-app1': ['db.sqlite'], 'idaria-pub-data-app2': [], 'middleware-data': [] },
    });

  it('plans volume copies and container renames, never a removal', () => {
    const docker = fixture();
    const plan = planDocker(docker.exec);
    assert.deepEqual(plan.copies, [{ from: 'omadia-pub-data-app1', to: 'idaria-pub-data-app1', exists: false }]);
    assert.deepEqual(plan.renames, [
      { from: 'omadia-pub-aaa', to: 'idaria-pub-aaa', kind: 'published app', state: 'running', conflict: false },
      { from: 'omadia-sbx-bbb', to: 'idaria-sbx-bbb', kind: 'sandbox', state: 'exited', conflict: false },
      { from: 'omadia-sbx-zzz', to: 'idaria-sbx-zzz', kind: 'sandbox', state: 'running', conflict: true },
    ]);
    assert.ok(docker.calls.every((c) => ['version', 'volume', 'ps'].includes(c[0] as string) && c[1] !== 'create'), 'planning only reads');
  });

  it('applies copy-then-rename, keeps the source volume, skips a conflict, and is idempotent', () => {
    const docker = fixture();
    const lines: string[] = [];
    const reporter = createReporter({ apply: true, out: (l) => void lines.push(l) });
    applyDocker(planDocker(docker.exec), reporter, docker.exec);
    const mutating = docker.calls.filter((c) => !['version', 'ps'].includes(c[0] as string) && !(c[0] === 'volume' && c[1] === 'ls'));
    assert.deepEqual(mutating.map((c) => c.slice(0, 2).join(' ')), ['volume create', 'run --rm', 'rename omadia-pub-aaa', 'rename omadia-sbx-bbb']);
    assert.ok(!docker.calls.some((c) => ['rm', 'stop', 'kill'].includes(c[0] as string) || (c[0] === 'volume' && c[1] === 'rm')));
    assert.deepEqual(docker.volumes.get('idaria-pub-data-app1'), ['db.sqlite']);
    assert.ok(docker.volumes.has('omadia-pub-data-app1'), 'the source volume stays as a backup');
    assert.deepEqual([...docker.containers.keys()].sort(), ['idaria-pub-aaa', 'idaria-pub-ccc', 'idaria-sbx-bbb', 'idaria-sbx-zzz', 'omadia-sbx-zzz', 'postgres-1']);
    assert.ok(lines.some((l) => l.includes('idaria-sbx-zzz exists already')));
    const again = planDocker(docker.exec);
    assert.deepEqual(again.copies.filter((c) => !c.exists), []);
    assert.deepEqual(again.renames.filter((r) => !r.conflict), []);
  });

  it('reports an unreachable daemon instead of failing', () => {
    const plan = planDocker(createFakeDockerCli({ reachable: false }).exec);
    assert.equal(plan.reachable, false);
    assert.match(plan.reason ?? '', /Cannot connect/);
  });

  it('dry run through the CLI path reads only; the sandbox ref follows the rename', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'rebrand-docker-'));
    await writeFile(join(dataDir, 'installed.json'), JSON.stringify({ version: 1, agents: {} }));
    const docker = fixture();
    const lines: string[] = [];
    try {
      const { exitCode, report } = await runMigration({
        dataDir, apply: false, pluginPackages: [], skipLedgerChecksums: new Set(), mapPairs: new Map(), pluginIds: [],
        env: {}, out: (l) => void lines.push(l), docker: true, dockerExec: docker.exec,
      });
      assert.equal(exitCode, EXIT.OK);
      assert.equal(report.changeCount, 3);
      assert.ok(lines.some((l) => l.startsWith('[plan] docker: rename published app container omadia-pub-aaa -> idaria-pub-aaa')));
      assert.ok(!docker.calls.some((c) => c[0] === 'rename' || c[0] === 'run' || c[1] === 'create'));
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
    assert.equal(transformValue({ name: 'sandbox_ref', kind: 'prefix', from: 'omadia-sbx-', to: 'idaria-sbx-' }, 'omadia-sbx-bbb', ctx()), 'idaria-sbx-bbb');
  });
});

describe('rebrand instance paths and uploaded packages', () => {
  it('resolves data and package dirs like the kernel, flags first', () => {
    const mw = '/app';
    assert.deepEqual(
      resolveInstancePaths({ env: { PLATFORM_DATA_DIR: '/data/vault', UPLOADED_PACKAGES_DIR: '/data/uploaded-packages' }, middlewareDir: mw }),
      { dataDir: '/data/vault', uploadedDir: '/data/uploaded-packages', source: { dataDir: 'PLATFORM_DATA_DIR', uploadedDir: 'UPLOADED_PACKAGES_DIR' } },
    );
    assert.equal(resolveInstancePaths({ env: { PLATFORM_DATA_DIR: '/data' }, middlewareDir: mw }).uploadedDir, '/data/.uploaded-packages');
    assert.deepEqual(resolveInstancePaths({ env: {}, middlewareDir: mw }), {
      dataDir: '/app/data', uploadedDir: '/app/.uploaded-packages', source: { dataDir: 'default', uploadedDir: 'default' },
    });
    const flags = resolveInstancePaths({ dataDirFlag: '/x', uploadedDirFlag: 'up', env: { PLATFORM_DATA_DIR: '/data/vault' }, middlewareDir: mw });
    assert.deepEqual([flags.dataDir, flags.uploadedDir], ['/x', '/app/up']);
  });

  it('refuses a data dir without installed.json instead of reporting nothing to do', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'rebrand-empty-'));
    try {
      await assert.rejects(
        () => runMigration({ dataDir: dir, apply: false, pluginPackages: [], skipLedgerChecksums: new Set(), mapPairs: new Map(), pluginIds: [], env: {}, out: () => undefined }),
        /no installed\.json/,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('moves a package by what it imports, keeping the installed entry of an id that stays', async () => {
    const root = await mkdtemp(join(tmpdir(), 'rebrand-imports-'));
    const dataDir = join(root, 'data');
    const up = join(root, 'uploaded-packages');
    const lines: string[] = [];
    try {
      await mkdir(dataDir, { recursive: true });
      const entry = (id: string) => ({ id, installed_version: '1.0.0', installed_at: 't', status: 'active', config: { k: 'v' } });
      await writeFile(join(dataDir, 'installed.json'), JSON.stringify({ version: 1, agents: { 'de.byte5.agent.x': entry('de.byte5.agent.x'), 'de.byte5.agent.clean': entry('de.byte5.agent.clean'), 'de.byte5.agent.y': entry('de.byte5.agent.y') } }));
      const pkg = async (id: string, files: Record<string, string>) => {
        const dir = join(up, id, '1.0.0');
        await mkdir(join(dir, 'dist'), { recursive: true });
        for (const [f, c] of Object.entries(files)) await writeFile(join(dir, f), c);
        return { id, version: '1.0.0', path: dir };
      };
      const index = {
        version: 1,
        packages: {
          'de.byte5.agent.x': await pkg('de.byte5.agent.x', { 'package.json': JSON.stringify({ peerDependencies: { '@omadia/plugin-api': '^1' } }) }),
          'de.byte5.agent.y': await pkg('de.byte5.agent.y', { 'package.json': '{}', 'dist/plugin.js': "import { x } from '@omadia/plugin-api';" }),
          'de.byte5.agent.clean': await pkg('de.byte5.agent.clean', { 'package.json': JSON.stringify({ peerDependencies: { '@idaria/plugin-api': '^1' } }), 'dist/plugin.js': "import { x } from '@idaria/plugin-api';" }),
        },
      };
      await writeFile(join(up, 'index.json'), JSON.stringify(index));
      const planned = await planUploadedPackages(up, createIdMap());
      assert.deepEqual(planned.remove.map((r) => [r.id, r.keepsId]).sort(), [['de.byte5.agent.x', true], ['de.byte5.agent.y', true]]);
      const { exitCode, report } = await runMigration({
        dataDir, uploadedPackagesDir: up, apply: true, backupDir: join(root, 'backup'), pluginPackages: [], skipLedgerChecksums: new Set(),
        mapPairs: new Map(), pluginIds: [], env: {}, out: (l) => void lines.push(l),
      });
      assert.equal(exitCode, EXIT.OK, lines.join('\n'));
      assert.deepEqual(Object.keys(JSON.parse(await readFile(join(up, 'index.json'), 'utf8')).packages), ['de.byte5.agent.clean']);
      const installed = JSON.parse(await readFile(join(dataDir, 'installed.json'), 'utf8'));
      assert.deepEqual(Object.keys(installed.agents).sort(), ['de.byte5.agent.clean', 'de.byte5.agent.x', 'de.byte5.agent.y'], 'entries stay');
      assert.deepEqual(installed.agents['de.byte5.agent.x'].config, { k: 'v' });
      assert.ok((await readdir(join(root, 'backup', 'uploaded-packages'))).includes('de.byte5.agent.x'));
      assert.ok(report.operatorActions.some((a) => a.area === 'reinstall-rebuilt' && a.message.startsWith('de.byte5.agent.y@1.0.0')));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
