/**
 * Plugin migration ledgers (`<ledger>(filename PK, checksum, applied_at)`,
 * middleware/src/platform/pluginMigrations.ts). The runner refuses to boot a
 * plugin whose applied files changed (sha256 per file). The renamed plugin
 * ships the same files with the new table names, so every checksum changes:
 * they are recomputed from the new package with the kernel's own
 * `migrationChecksum`, after proving the applied files are all in it.
 */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { middlewareDependency, MIDDLEWARE_DIR } from './kernel.mjs';
import { PreconditionError } from './report.mjs';
import { q, readAs } from './rows.mjs';

const ZIP_LIMITS = { maxEntries: 20_000, maxExtractedBytes: 512 * 1024 * 1024 };

async function findManifest(root, depth = 2) {
  const direct = path.join(root, 'manifest.yaml');
  try {
    await fs.access(direct);
    return direct;
  } catch {
    /* look one level down */
  }
  if (depth === 0) return undefined;
  for (const entry of await fs.readdir(root, { withFileTypes: true })) {
    if (entry.isDirectory() && entry.name !== 'node_modules') {
      const found = await findManifest(path.join(root, entry.name), depth - 1);
      if (found) return found;
    }
  }
  return undefined;
}

/** Reads one package (directory or zip): id, ledger, and the migration files with checksums. */
export async function readPluginPackage(kernel, source) {
  const stat = await fs.stat(source).catch(() => undefined);
  if (!stat) throw new PreconditionError(`--plugin-package ${source}: not found`);
  let root = source;
  let cleanup;
  if (!stat.isDirectory()) {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'idaria-rebrand-pkg-'));
    cleanup = root;
    await kernel.extractZipToDir(source, root, ZIP_LIMITS);
  }
  try {
    const manifestPath = await findManifest(root);
    if (!manifestPath) throw new PreconditionError(`--plugin-package ${source}: no manifest.yaml in it`);
    const yaml = middlewareDependency('yaml');
    const manifest = yaml.parse(await fs.readFile(manifestPath, 'utf8'));
    const id = manifest?.identity?.id;
    const sql = manifest?.permissions?.sql;
    if (typeof id !== 'string') throw new PreconditionError(`--plugin-package ${source}: manifest has no identity.id`);
    const pkg = { id, version: manifest?.identity?.version, source, ledger: undefined, files: new Map() };
    if (sql && typeof sql.ledger === 'string') {
      pkg.ledger = sql.ledger;
      const dir = path.join(path.dirname(manifestPath), typeof sql.migrations === 'string' ? sql.migrations : 'migrations');
      const names = await kernel.listMigrationFiles(dir, id, sql.ledger).catch(() => []);
      for (const name of names) {
        pkg.files.set(name, kernel.migrationChecksum(await fs.readFile(path.join(dir, name), 'utf8')));
      }
    }
    return pkg;
  } finally {
    if (cleanup) await fs.rm(cleanup, { recursive: true, force: true });
  }
}

/** The bundled packages of this checkout (`middleware/packages/*`): they ship in the image. */
export async function readBundledPackages(kernel) {
  const dir = path.join(MIDDLEWARE_DIR, 'packages');
  const out = [];
  for (const entry of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) {
    if (!entry.isDirectory()) continue;
    const manifest = path.join(dir, entry.name, 'manifest.yaml');
    try {
      await fs.access(manifest);
    } catch {
      continue;
    }
    out.push(await readPluginPackage(kernel, path.join(dir, entry.name)));
  }
  return out;
}

/** Ledger tables (by shape) whose name starts with an old prefix: [{schema, name}]. */
export async function findLedgers(client, prefixPairs) {
  const res = await client.query(
    `SELECT n.nspname AS schema, c.relname AS name
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind = 'r' AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname !~ '^pg_'
        AND EXISTS (SELECT 1 FROM unnest($1::text[]) p WHERE left(c.relname, length(p)) = p)
        AND (SELECT array_agg(a.attname::text ORDER BY a.attname) FROM pg_attribute a
              WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped) @> ARRAY['applied_at', 'checksum', 'filename']`,
    [prefixPairs.map((p) => p.from)],
  );
  return res.rows;
}

/**
 * Plans the checksum rewrite of every old-named ledger. `packages` are the
 * read packages (new ids); `skip` the ids of `--skip-ledger-checksums`.
 * Read before any rename, so it reads the old names.
 */
export async function planLedgers(client, { ledgers, renameOf, schemaRenameOf, packages, skip, ownerOfLedger }) {
  const plans = [];
  for (const l of ledgers) {
    const newName = renameOf(l.name);
    const newSchema = schemaRenameOf(l.schema);
    const read = await readAs(client, l.schema, l.name, () =>
      client.query(`SELECT filename, checksum FROM ${q(l.schema)}.${q(l.name)} ORDER BY filename`));
    if (!read) throw new PreconditionError(`ledger ${l.schema}.${l.name} is not readable by the migration's database user, nor through its owner role`);
    const applied = read.rows;
    const pkg = packages.find((p) => p.ledger === newName);
    const owner = ownerOfLedger(l.name);
    const base = { schema: l.schema, name: l.name, newSchema, newName, pluginId: owner?.newId ?? pkg?.id, applied: applied.length };
    if (applied.length === 0) {
      plans.push({ ...base, status: 'empty', updates: [] });
      continue;
    }
    if (!pkg) {
      const skipped = owner && (skip.has(owner.newId) || skip.has(owner.oldId));
      plans.push({ ...base, status: skipped ? 'skipped' : 'needs-package', updates: [] });
      continue;
    }
    const missing = applied.filter((r) => !pkg.files.has(r.filename)).map((r) => r.filename);
    if (missing.length > 0) {
      plans.push({ ...base, status: 'mismatch', package: pkg.source, missing, updates: [] });
      continue;
    }
    const pending = [...pkg.files.keys()].filter((f) => !applied.some((r) => r.filename === f));
    const updates = applied
      .filter((r) => r.checksum !== pkg.files.get(r.filename))
      .map((r) => ({ filename: r.filename, checksum: pkg.files.get(r.filename) }));
    plans.push({ ...base, status: 'ok', package: pkg.source, version: pkg.version, pending, updates });
  }
  return plans;
}

/** Why a ledger plan blocks `--apply`, or undefined. */
export function ledgerBlocker(p) {
  if (p.status === 'needs-package') {
    return `ledger ${p.schema}.${p.name} (${p.pluginId ?? 'plugin unknown'}) records ${String(p.applied)} applied migration(s); pass the renamed package with --plugin-package <zip-or-dir> so the checksums can be rewritten, or --skip-ledger-checksums ${p.pluginId ?? '<id>'} to keep them (the kernel then refuses the plugin on checksum drift)`;
  }
  if (p.status === 'mismatch') {
    return `ledger ${p.schema}.${p.name}: package ${p.package} does not ship applied migration(s) ${p.missing.join(', ')}; it is not the package this instance ran. Use the renamed package of the installed version`;
  }
  return undefined;
}

export async function applyLedgers(client, plans, priv, reporter, roleTo) {
  for (const p of plans) {
    if (p.updates.length === 0) continue;
    const owner = roleTo((await client.query(
      `SELECT pg_get_userbyid(c.relowner) AS o FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relname = $2`,
      [p.newSchema, p.newName],
    )).rows[0].o);
    reporter.change('db.ledger', `${p.newSchema}.${p.newName}: rewrite ${String(p.updates.length)} checksum(s) from ${p.package}`);
    const run = () => client.query(
      `UPDATE ${q(p.newSchema)}.${q(p.newName)} AS l SET checksum = v.checksum
         FROM unnest($1::text[], $2::text[]) AS v(filename, checksum) WHERE l.filename = v.filename`,
      [p.updates.map((u) => u.filename), p.updates.map((u) => u.checksum)],
    );
    if (priv.superuser || owner === priv.user) {
      await run();
    } else {
      await client.query(`SET LOCAL ROLE ${q(owner)}`);
      await run();
      await client.query('RESET ROLE');
    }
  }
}
