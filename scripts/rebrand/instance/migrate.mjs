/**
 * The one-time instance migration of ADR-0362 (omadia -> idaria).
 *
 * Order, and why:
 *   1. Read everything and plan. In a dry run the database work runs in a
 *      READ ONLY transaction, so nothing can be written by accident.
 *   2. Fail closed on any precondition (collisions, privileges, ledgers
 *      without a package, a vault that does not decrypt) before writing.
 *   3. Back up the files.
 *   4. ONE database transaction: rows, objects, ledgers; then the plan is
 *      computed again inside it and must be empty, else ROLLBACK.
 *   5. Files, each atomically. A failure here leaves the database migrated
 *      and the files partly: running the tool again finishes the files
 *      (every step is idempotent).
 *   6. Verify from scratch and exit non-zero on anything left.
 */
import path from 'node:path';

import { applyDocker, planDocker } from './docker.mjs';
import {
  applyJsonFile, applyScratch, applyUploadedPackages, applyVaultFile,
  planJsonFiles, planScratch, planUploadedPackages, planVaultFile,
} from './files.mjs';
import { readJsonIfExists } from './fsutil.mjs';
import { createIdMap, OLD_SCOPE, sanitizedSessionPrefix } from './ids.mjs';
import { NEVER_WRITTEN_TABLES } from './locations.mjs';
import { loadKernel, middlewareDependency, MIDDLEWARE_DIR } from './kernel.mjs';
import { resolveInstancePaths } from './paths.mjs';
import { applyLedgers, findLedgers, ledgerBlocker, planLedgers, readBundledPackages, readPluginPackage } from './ledgers.mjs';
import { newArchetypeDatabaseNames, NEW_OBJECT_PREFIX, OLD_OBJECT_PREFIX, tablePrefixPair } from './names.mjs';
import {
  applyObjects, assertObjectPrivileges, bodyReplacements, planFunctionBodies, planPrefixedObjects, planSchemasAndRoles,
} from './objects.mjs';
import { applyPluginRows, planPluginRows } from './pluginRows.mjs';
import { createReporter, PreconditionError } from './report.mjs';
import { applyRows, assertNoUniqueCollisions, describeRowPlan, mapObjectName, planRows } from './rows.mjs';
import {
  applyCimdClients, applyPluginTrees, applyRegistryList, cimdVaultRefs, MCP_OAUTH_NAMESPACES,
  NEW_REGISTRY_NAME, OLD_REGISTRY_NAME, planCimdClients, planPluginTrees, planRegistryList, reportOnlyRows, residueScan,
} from './specials.mjs';
import { applyDrafts, planDrafts } from './sqlite.mjs';
import { resolveVaultKey } from './vault.mjs';

export const EXIT = Object.freeze({ OK: 0, FAILED: 1, RESIDUE: 2, BLOCKED: 3 });
const LOCK_NS = 4_430;
const LOCK_WAIT_MS = 5_000;

/** Every plugin id the instance knows, from the files and the database. */
async function knownPluginIds(client, installed, extraIds) {
  const ids = new Set([...Object.keys(installed?.agents ?? {}), ...extraIds]);
  if (!client) return ids;
  for (const [table, col] of [['plugin_sql_grants', 'plugin_id'], ['agent_plugins', 'plugin_id'], ['agent_archetypes', 'source'], ['plugin_mcp_grants', 'plugin_id']]) {
    const present = (await client.query('SELECT to_regclass($1) IS NOT NULL AS p', [`public.${table}`])).rows[0].p;
    if (!present) continue;
    for (const r of (await client.query(`SELECT DISTINCT "${col}" AS v FROM public."${table}" WHERE "${col}" IS NOT NULL`)).rows) ids.add(r.v);
  }
  return ids;
}

function buildContext(kernel, idMap) {
  const prefixPairs = [{ from: OLD_OBJECT_PREFIX, to: NEW_OBJECT_PREFIX }];
  const sessionPrefixPairs = [{ from: 'omadia-', to: 'idaria-' }];
  for (const [from, to] of idMap.extra) {
    prefixPairs.push(tablePrefixPair(kernel, from, to));
    sessionPrefixPairs.push({ from: sanitizedSessionPrefix(from), to: sanitizedSessionPrefix(to) });
  }
  prefixPairs.sort((a, b) => b.from.length - a.from.length);
  sessionPrefixPairs.sort((a, b) => b.from.length - a.from.length);
  return { idMap, prefixPairs, sessionPrefixPairs };
}

/** A plugin id that is not `@omadia/…` but folds into the `plg_omadia_` namespace would be renamed by mistake. */
function assertNoAmbiguousIds(kernel, ids, idMap) {
  const bad = [...ids].filter((id) => !idMap.mapId(id) && kernel.sanitizedPluginPrefix(id).startsWith('omadia_'));
  if (bad.length > 0) {
    throw new PreconditionError(`plugin id(s) ${bad.join(', ')} fold into the old 'plg_omadia_' namespace without being ${OLD_SCOPE} ids; map each explicitly with --map <old>=<new>`);
  }
}

async function planDatabase(client, kernel, ctx, opts, reporter, { allIds, packages }) {
  const { idMap } = ctx;
  const rows = await planRows(client, ctx);
  const registry = await planRegistryList(client).catch((err) => {
    throw new PreconditionError(err instanceof Error ? err.message : String(err));
  });
  const trees = await planPluginTrees(client, idMap);
  const cimd = await planCimdClients(client);
  const sr = await planSchemasAndRoles(client, kernel, { allIds, mapId: (id) => idMap.mapId(id) ?? id });
  const objects = await planPrefixedObjects(client, ctx.prefixPairs, sr.schemas);
  const functions = await planFunctionBodies(client, bodyReplacements(sr.schemas, ctx.prefixPairs));
  const ledgers = await planLedgers(client, {
    ledgers: await findLedgers(client, ctx.prefixPairs),
    renameOf: (name) => mapObjectName(name, ctx.prefixPairs) ?? name,
    schemaRenameOf: (s) => sr.schemas.find((x) => x.from === s)?.to ?? s,
    packages,
    skip: opts.skipLedgerChecksums,
    ownerOfLedger: (name) => {
      for (const oldId of allIds) {
        const newId = idMap.mapId(oldId);
        if (!newId) continue;
        const pair = tablePrefixPair(kernel, oldId, newId);
        if (name.startsWith(pair.from)) return { oldId, newId };
      }
      return undefined;
    },
  });
  const pluginRows = await planPluginRows(client, idMap);
  const schemaOfNewId = (newId) => newArchetypeDatabaseNames(kernel, newId).schema;
  const plan = { rows, registry, trees, cimd, schemas: sr.schemas, roles: sr.roles, objects, functions, ledgers, pluginRows, prefixPairs: ctx.prefixPairs, schemaOfNewId };
  const problems = [...sr.problems, ...objects.problems, ...pluginRows.flatMap((t) => t.collisions ?? [])];
  return { plan, problems };
}

function countDbChanges(plan) {
  const o = plan.objects;
  return (
    plan.rows.tables.length + (plan.registry ? 1 : 0) + plan.trees.length + plan.cimd.clients.length +
    plan.schemas.length + plan.roles.length + o.relations.length + o.types.length + o.routines.length +
    o.triggers.length + o.constraints.length + plan.functions.length +
    plan.ledgers.reduce((n, l) => n + l.updates.length, 0) + plan.pluginRows.filter((t) => !t.appendOnly).length
  );
}

function reportDbPlan(plan, reporter) {
  for (const t of describeRowPlan(plan.rows)) {
    reporter.plan('db.rows', `${t.table}: ${String(t.rows)} row(s) (${Object.entries(t.columns).map(([c, n]) => `${c} ${String(n)}`).join(', ')})`);
  }
  if (plan.registry) reporter.plan('db.platform_settings', `registry.list: '${OLD_REGISTRY_NAME}' -> '${NEW_REGISTRY_NAME}', hub URL`);
  for (const t of plan.trees) reporter.plan('db.memory_files', `plugin-tree owner record ${t.path}`);
  if (plan.cimd.clients.length > 0) {
    reporter.plan('db.mcp_oauth', `delete ${String(plan.cimd.clients.length)} CIMD client(s) and ${String(plan.cimd.tokens.length)} token(s)`);
  }
  for (const r of plan.roles) reporter.plan('db.role', `${r.from} -> ${r.to}`);
  for (const s of plan.schemas) reporter.plan('db.schema', `${s.from} -> ${s.to}`);
  const o = plan.objects;
  const n = o.relations.length + o.types.length + o.routines.length + o.triggers.length + o.constraints.length;
  if (n > 0) reporter.plan('db.object', `${String(n)} object(s) under the old prefix renamed (${String(o.relations.length)} relations, ${String(o.constraints.length)} constraints, ${String(o.triggers.length)} triggers, ${String(o.routines.length)} functions, ${String(o.types.length)} types)`);
  for (const t of plan.pluginRows) {
    const what = Object.entries(t.counts).map(([c, n]) => `${c} ${String(n)}`).join(', ');
    if (t.appendOnly) reporter.warn('db.sweep', `${t.schema}.${t.table}: ${what} old id value(s) in an append-only table stay as they are`);
    else reporter.plan('db.sweep', `${t.schema}.${t.table}: ${what}`);
  }
  for (const f of plan.functions) reporter.plan('db.function', `${f.schema}.${f.name}: body names an old object, recreated`);
  for (const l of plan.ledgers) {
    if (l.status === 'ok' && l.updates.length > 0) reporter.plan('db.ledger', `${l.newSchema}.${l.newName}: ${String(l.updates.length)} checksum(s) from ${l.package}${l.pending.length > 0 ? `; pending at boot: ${l.pending.join(', ')}` : ''}`);
    if (l.status === 'skipped') reporter.warn('db.ledger', `${l.schema}.${l.name}: checksums kept (--skip-ledger-checksums); the kernel refuses the plugin if its renamed files differ`);
  }
}

/** Runs the migration. Returns { exitCode, report }. */
export async function runMigration(opts) {
  const reporter = opts.reporter ?? createReporter({ apply: opts.apply, out: opts.out });
  const kernel = await loadKernel();
  const idMap = createIdMap(opts.mapPairs);
  const ctx = buildContext(kernel, idMap);
  const resolved = resolveInstancePaths({
    dataDirFlag: opts.dataDir,
    uploadedDirFlag: opts.uploadedPackagesDir,
    env: opts.env ?? process.env,
    middlewareDir: MIDDLEWARE_DIR,
  });
  const { dataDir, uploadedDir } = resolved;
  const backupDir = path.resolve(opts.backupDir ?? path.join(dataDir, `rebrand-backup-${new Date().toISOString().replace(/[:.]/g, '-')}`));
  const result = { dataDir, backupDir: opts.apply ? backupDir : undefined, database: Boolean(opts.databaseUrl) };
  reporter.info('run', opts.apply ? 'APPLY' : 'DRY RUN (nothing is written; pass --apply to write)');
  reporter.info('run', `data dir ${dataDir} (from ${resolved.source.dataDir}); uploaded packages ${uploadedDir} (from ${resolved.source.uploadedDir}); backup dir ${backupDir}`);
  reporter.info('run', 'precondition the tool cannot check: the kernel must be stopped (no replica running, no machine restarting). Stop it before --apply.');

  // ── files: read and plan ────────────────────────────────────────────────
  const installed = await readJsonIfExists(path.join(dataDir, 'installed.json'));
  // A wrong data dir must not read as "nothing to do".
  if (installed === undefined) {
    throw new PreconditionError(`no installed.json in ${dataDir}: this is not the instance's data dir. Pass --data-dir with the value of the instance's PLATFORM_DATA_DIR (Fly: /data/vault)`);
  }
  const vaultKey = resolveVaultKey(opts.env ?? process.env, dataDir);
  const packages = [...(await readBundledPackages(kernel))];
  for (const p of opts.pluginPackages) packages.push(await readPluginPackage(kernel, p));
  for (const p of packages.filter((x) => opts.pluginPackages.includes(x.source))) reporter.info('package', `${p.id}@${String(p.version)}: ledger ${p.ledger ?? '(none)'}, ${String(p.files.size)} migration file(s)`);

  let pg;
  let client;
  if (opts.databaseUrl) {
    pg = middlewareDependency('pg');
    client = new pg.Client({ connectionString: opts.databaseUrl, application_name: 'idaria-rebrand-migration' });
    await client.connect();
    const host = (() => { try { return new URL(opts.databaseUrl).hostname; } catch { return ''; } })();
    if (host.includes('-pooler')) reporter.info('db', `connected through a pooler (${host}); everything runs in one transaction with SET LOCAL only. If a role rename is refused there, run again on the direct (non-pooler) host.`);
  } else {
    reporter.warn('db', '--no-database: the Postgres part is skipped');
  }

  try {
    const allIds = await knownPluginIds(client, installed, [...idMap.extra.keys(), ...opts.pluginIds]);
    assertNoAmbiguousIds(kernel, allIds, idMap);
    const jsonFiles = await planJsonFiles(dataDir, idMap);
    const scratch = await planScratch(dataDir, idMap, allIds);
    const uploads = await planUploadedPackages(uploadedDir, idMap);
    const drafts = await planDrafts(dataDir, idMap);
    const docker = opts.docker ? planDocker(opts.dockerExec) : undefined;

    let dbPlan;
    let problems = [];
    let other = {};
    if (client) {
      await client.query(opts.apply ? 'BEGIN' : 'BEGIN READ ONLY');
      await client.query(`SET LOCAL lock_timeout = '${String(LOCK_WAIT_MS)}ms'`);
      const locked = (await client.query('SELECT pg_try_advisory_xact_lock($1::int, hashtext($2)::int) AS ok', [LOCK_NS, 'idaria-rebrand'])).rows[0].ok;
      if (!locked) throw new PreconditionError('another run of this migration holds its lock');
      const others = (await client.query(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid() AND backend_type = 'client backend'`)).rows[0].n;
      if (others > 0) reporter.warn('db', `${String(others)} other session(s) are connected to this database (may be the pooler or a running kernel; through a pooler this cannot be told apart). The kernel must be stopped.`);
      ({ plan: dbPlan, problems } = await planDatabase(client, kernel, ctx, opts, reporter, { allIds, packages }));
      if (dbPlan.rows.skipped.length > 0) {
        reporter.info('db', `skipped, not in this schema (an older kernel version; the first idaria boot creates them): ${dbPlan.rows.skipped.join(', ')}`);
      }
      other = await reportOnlyRows(client);
    }

    // The vault plan depends on the DB plan (registry token, CIMD refs).
    const keyRenames = dbPlan?.registry?.renamedTokens.length ? { __registries__: { [OLD_REGISTRY_NAME]: NEW_REGISTRY_NAME } } : {};
    const refs = dbPlan ? cimdVaultRefs(dbPlan.cimd) : [];
    const keyDeletes = refs.length > 0 ? { [MCP_OAUTH_NAMESPACES[1]]: refs } : {};
    const vault = await planVaultFile(dataDir, vaultKey?.key, idMap, { keyRenames, keyDeletes });
    if (vaultKey) reporter.info('vault', `key from ${vaultKey.source}; the vault decrypts`);

    // ── report the plan ─────────────────────────────────────────────────────
    if (dbPlan) reportDbPlan(dbPlan, reporter);
    for (const f of jsonFiles) reporter.plan('file', `${f.rel}: ${f.renamed.length} key(s) renamed${f.configChanged ? `, ids in ${String(f.configChanged)} config(s)` : ''}`);
    for (const s of scratch) reporter.plan('file', `rename ${s.rel}`);
    for (const c of vault.changes) reporter.plan('vault', c.kind === 'namespace' ? `namespace ${c.from} -> ${c.to} (${String(c.keys)} keys)` : c.kind === 'key' ? `key ${c.from} -> ${c.to} in ${c.namespace}` : `delete ${String(c.keys)} token ref(s) in ${c.namespace}`);
    for (const r of uploads.remove) reporter.plan('file', `uploaded package ${r.id}@${String(r.version)}${r.keepsId ? ' (id stays, imports the old npm scope)' : ''}: moved to the backup, index entry dropped`);
    for (const u of drafts.updates) reporter.plan('file', `builder/drafts.db ${u.table}.${u.column} row ${String(u.rowid)}`);
    if (docker && !docker.reachable) reporter.warn('docker', `docker not reachable (${docker.reason}); volumes omadia-pub-data-* need copying to idaria-pub-data-* and containers omadia-pub-* / omadia-sbx-* renaming to idaria-* on the docker host (runbook)`);
    for (const c of docker?.copies ?? []) reporter.plan('docker', `copy ${c.from} -> ${c.to}${c.exists ? ' (target exists, skipped)' : ''}`);
    for (const r of docker?.renames ?? []) {
      if (r.conflict) reporter.warn('docker', `${r.kind} container ${r.from}: ${r.to} exists already; not renamed`);
      else reporter.plan('docker', `rename ${r.kind} container ${r.from} -> ${r.to} (${r.state})`);
    }
    if (!opts.docker) reporter.info('docker', 'published-app volumes not checked (pass --docker on a compose host)');

    const blockers = [...problems, ...(dbPlan?.ledgers.map(ledgerBlocker).filter(Boolean) ?? [])];
    const changeCount = (dbPlan ? countDbChanges(dbPlan) : 0) + jsonFiles.length + scratch.length + vault.changes.length + uploads.remove.length + drafts.updates.length + (docker?.copies.filter((c) => !c.exists).length ?? 0) + (docker?.renames.filter((r) => !r.conflict).length ?? 0);

    // Collisions are checked in a dry run too: a dry run shows every blocker.
    if (client && dbPlan) {
      try {
        await assertNoUniqueCollisions(client, dbPlan.rows);
      } catch (err) {
        if (!(err instanceof PreconditionError)) throw err;
        blockers.push(err.message);
      }
      if (blockers.length === 0) {
        try {
          await assertObjectPrivileges(client, dbPlan);
        } catch (err) {
          if (!(err instanceof PreconditionError)) throw err;
          blockers.push(err.message);
        }
      }
    }
    for (const b of blockers) reporter.warn('blocker', b);

    if (changeCount === 0 && blockers.length === 0) {
      reporter.info('run', 'nothing to do: this instance is already migrated (a second run is a no-op)');
      if (client) await client.query('ROLLBACK');
    } else if (!opts.apply) {
      if (client) await client.query('ROLLBACK');
      reporter.info('run', `dry run: ${String(changeCount)} change(s) planned${blockers.length ? `, ${String(blockers.length)} blocker(s)` : ''}; nothing written`);
    } else {
      if (blockers.length > 0) {
        if (client) await client.query('ROLLBACK');
        throw new PreconditionError(`refusing to apply; nothing was changed:\n  - ${blockers.join('\n  - ')}`);
      }
      reporter.info('run', `backup dir ${backupDir}`);
      // ── database: one transaction ─────────────────────────────────────────
      if (client && dbPlan && countDbChanges(dbPlan) > 0) {
        try {
          const priv = await assertObjectPrivileges(client, dbPlan);
          await applyRows(client, dbPlan.rows, reporter);
          if (dbPlan.registry) await applyRegistryList(client, dbPlan.registry, reporter);
          await applyPluginTrees(client, dbPlan.trees, reporter);
          await applyCimdClients(client, dbPlan.cimd, reporter);
          await applyObjects(client, dbPlan, priv, reporter);
          const roleTo = (name) => dbPlan.roles.find((r) => r.from === name)?.to ?? name;
          await applyLedgers(client, dbPlan.ledgers, priv, reporter, roleTo);
          const targetOf = (schema, table) => ({
            schema: dbPlan.schemas.find((x) => x.from === schema)?.to ?? schema,
            table: mapObjectName(table, ctx.prefixPairs) ?? table,
          });
          await applyPluginRows(client, dbPlan.pluginRows, idMap, priv, roleTo, targetOf, reporter);
          const again = await planDatabase(client, kernel, ctx, opts, reporter, { allIds: await knownPluginIds(client, installed, [...idMap.extra.keys(), ...opts.pluginIds]), packages });
          const left = countDbChanges(again.plan) - again.plan.ledgers.reduce((n, l) => n + l.updates.length, 0);
          if (left > 0) {
            reportDbPlan(again.plan, createReporter({ out: (l) => reporter.warn('verify', `left after the rewrite: ${l}`) }));
            throw new Error(`the database still has ${String(left)} pending change(s) after the rewrite; rolled back`);
          }
          reporter.info('db', 'commit');
          await client.query('COMMIT');
        } catch (err) {
          await client.query('ROLLBACK').catch(() => undefined);
          throw err;
        }
      } else if (client) {
        await client.query('ROLLBACK');
      }
      // ── files ───────────────────────────────────────────────────────────────
      for (const f of jsonFiles) await applyJsonFile(dataDir, backupDir, f, reporter);
      if (vault.changes.length > 0) await applyVaultFile(dataDir, backupDir, vault, vaultKey.key, reporter);
      await applyUploadedPackages(dataDir, backupDir, uploads, reporter);
      for (const s of scratch) await applyScratch(s, reporter);
      await applyDrafts(backupDir, drafts, reporter);
      if (docker?.reachable) applyDocker(docker, reporter, opts.dockerExec);
    }

    // ── operator follow-ups ─────────────────────────────────────────────────
    for (const r of uploads.remove.filter((x) => !x.keepsId)) reporter.action('reinstall', `${r.newId} (was ${r.id}@${String(r.version)}): POST /api/v1/install/registry/${encodeURIComponent(r.newId)} — config, secrets and grants are already under the new id. Do NOT uninstall it (uninstall purges vault and grants).`);
    for (const r of uploads.remove.filter((x) => x.keepsId)) reporter.action('reinstall-rebuilt', `${r.id}@${String(r.version)}: keeps its id, was built against ${OLD_SCOPE}*; upload a package rebuilt against @idaria/* (POST /api/v1/install/packages/upload). Its installed.json entry, config, vault and grants stay as they are. Do NOT uninstall it.`);
    if (dbPlan?.cimd.servers.length) reporter.action('mcp', `re-consent OAuth for MCP server(s): ${dbPlan.cimd.servers.join(', ')}`);
    if (other.devReposOldTriggerLabel) reporter.info('dev_repos', `${String(other.devReposOldTriggerLabel)} repo(s) keep trigger_label 'omadia-dev' (it is also their GitHub label; change both together if wanted)`);
    if (other.profileSnapshotsWithOldIds) reporter.info('profile_snapshot', `${String(other.profileSnapshotsWithOldIds)} snapshot(s) name old ids and cannot be imported into the new kernel (bundle hash; not rewritten)`);
    if (other.turnReceiptsWithOldIds) reporter.info('turn_receipts', `${String(other.turnReceiptsWithOldIds)} receipt(s) keep the old ids (hash-chained and signed; not rewritten)`);

    // ── verify ──────────────────────────────────────────────────────────────
    const verification = await verify({ opts, kernel, ctx, dataDir, uploadedDir, vaultKey, installed, packages, pg, reporter, applied: opts.apply });
    result.verification = verification;
    const strictLeft = opts.strictResidue && verification.exactIdResidue > 0 && (opts.apply || changeCount === 0);
    const exitCode = (verification.responsibleLeft > 0 && (opts.apply || changeCount === 0)) || strictLeft
      ? EXIT.RESIDUE
      : !opts.apply && blockers.length > 0 ? EXIT.BLOCKED : EXIT.OK;
    return { exitCode, report: reporter.toJSON({ ...result, changeCount, blockers }) };
  } finally {
    await client?.end().catch(() => undefined);
  }
}

/** Re-plans from scratch (read only) and scans for the old name anywhere. */
async function verify({ opts, kernel, ctx, dataDir, uploadedDir, vaultKey, installed, packages, pg, reporter, applied }) {
  const left = [];
  const jsonFiles = await planJsonFiles(dataDir, ctx.idMap);
  const fresh = await readJsonIfExists(path.join(dataDir, 'installed.json'));
  left.push(...jsonFiles.map((f) => `file ${f.rel}`));
  left.push(...(await planUploadedPackages(uploadedDir, ctx.idMap)).remove.map((r) => `uploaded package ${r.id}`));
  left.push(...(await planDrafts(dataDir, ctx.idMap)).updates.map((u) => `builder/drafts.db ${u.table}.${u.column}`));
  const vault = await planVaultFile(dataDir, vaultKey?.key, ctx.idMap, {});
  left.push(...vault.changes.map((c) => `vault ${c.from ?? c.namespace}`));
  let residue = [];
  if (opts.databaseUrl) {
    const client = new pg.Client({ connectionString: opts.databaseUrl, application_name: 'idaria-rebrand-verify' });
    await client.connect();
    try {
      await client.query('BEGIN READ ONLY');
      const allIds = await knownPluginIds(client, fresh ?? installed, [...ctx.idMap.extra.keys(), ...opts.pluginIds]);
      const { plan } = await planDatabase(client, kernel, ctx, opts, reporter, { allIds, packages });
      for (const t of plan.rows.tables) left.push(`db ${t.table} (${String(t.rows.length)} row(s))`);
      if (plan.registry) left.push('db platform_settings registry.list');
      left.push(...plan.trees.map((t) => `db memory_files ${t.path}`));
      left.push(...plan.cimd.clients.map((c) => `db mcp_oauth_clients ${c}`));
      left.push(...plan.roles.map((r) => `db role ${r.from}`), ...plan.schemas.map((s) => `db schema ${s.from}`));
      const o = plan.objects;
      left.push(...[...o.relations, ...o.types, ...o.routines, ...o.triggers, ...o.constraints].map((x) => `db object ${x.name}`));
      left.push(...plan.functions.map((f) => `db function body ${f.schema}.${f.name}`));
      left.push(...plan.ledgers.filter((l) => l.status === 'ok' && l.updates.length > 0).map((l) => `db ledger ${l.name}`));
      left.push(...plan.pluginRows.filter((t) => !t.appendOnly).map((t) => `db swept table ${t.schema}.${t.table}`));
      residue = await residueScan(client, ctx.idMap.extraOldIds());
      await client.query('ROLLBACK');
    } finally {
      await client.end().catch(() => undefined);
    }
  }
  if (applied || left.length === 0) {
    for (const l of left) reporter.warn('verify', `still old: ${l}`);
  }
  for (const r of residue) {
    if (r.unreadable) {
      reporter.info('residue', `${r.schema}.${r.table}: not readable, not scanned`);
      continue;
    }
    reporter.info('residue', `${r.schema}.${r.table}.${r.column}: ${String(r.brandRows)} row(s) mention the old name${r.scopedIdRows ? `, ${String(r.scopedIdRows)} with an ${OLD_SCOPE} id` : ''}${r.exactIdRows ? `, ${String(r.exactIdRows)} ARE an old id` : ''}`);
  }
  const exactIds = residue.filter((r) => r.exactIdRows > 0 && !NEVER_WRITTEN_TABLES.includes(r.table));
  for (const r of exactIds) {
    const line = `${r.schema}.${r.table}.${r.column}: ${String(r.exactIdRows)} value(s) are exactly an old id`;
    if (opts.strictResidue) reporter.warn('residue', `${line} (--strict-residue)`);
  }
  if (left.length === 0) reporter.info('verify', 'no old id left in any location this tool is responsible for');
  return { responsibleLeft: left.length, left, residue, exactIdResidue: exactIds.length };
}
