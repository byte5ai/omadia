#!/usr/bin/env node
/**
 * One-time instance migration for the rename omadia -> idaria (ADR-0362).
 * Runbook: docs/rebrand-instance-migration.md.
 *
 *   node scripts/rebrand/migrate-instance.mjs --data-dir /data            # dry run
 *   node scripts/rebrand/migrate-instance.mjs --data-dir /data --apply    # write
 *
 * Run once per instance, with the kernel stopped, before the first boot of
 * the idaria image. Needs the middleware of this checkout built.
 */
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

// The tool modules load the kernel at import, so --middleware-dir must be
// known first: everything else is imported dynamically in main().

const USAGE = `usage: node scripts/rebrand/migrate-instance.mjs [options]

  --data-dir <dir>              the instance's PLATFORM_DATA_DIR (or env PLATFORM_DATA_DIR)
  --database-url <url>          Postgres of the instance (or env DATABASE_URL)
  --no-database                 the instance has no Postgres; skip that part
  --uploaded-packages-dir <dir> default <data-dir>/.uploaded-packages (or env UPLOADED_PACKAGES_DIR)
  --apply                       write; without it nothing is written (dry run)
  --backup-dir <dir>            where originals go (default <data-dir>/rebrand-backup-<time>)
  --plugin-package <zip|dir>    renamed package of a plugin with a migration ledger (repeatable)
  --skip-ledger-checksums <id>  keep the stored checksums of this plugin's ledger (repeatable)
  --map <old>=<new>             extra id pair, e.g. de.byte5.agent.geo-analyst=@idaria/agent-geo-analyst (repeatable)
  --plugin-id <old id>          a plugin id the instance no longer lists anywhere (repeatable)
  --middleware-dir <dir>        built idaria middleware to take the kernel functions from
                                (default middleware/ of this checkout; /app inside the image)
  --docker                      also copy published-app volumes (compose host only)
  --strict-residue              exit 2 when any text column of a non-forbidden table still holds a value
                                that is exactly an old id (default: listed only)
  --report <file>               write the JSON report there
  The vault key is read from env VAULT_KEY (as the kernel does), never from the command line.
Exit codes: 0 ok, 1 failed / refused, 2 old ids left after --apply (or exact-id residue with --strict-residue), 3 dry run found blockers.`;

async function main() {
  const { values } = parseArgs({
    options: {
      'data-dir': { type: 'string' },
      'database-url': { type: 'string' },
      'no-database': { type: 'boolean', default: false },
      'uploaded-packages-dir': { type: 'string' },
      apply: { type: 'boolean', default: false },
      'dry-run': { type: 'boolean', default: false },
      'backup-dir': { type: 'string' },
      'plugin-package': { type: 'string', multiple: true, default: [] },
      'skip-ledger-checksums': { type: 'string', multiple: true, default: [] },
      map: { type: 'string', multiple: true, default: [] },
      'plugin-id': { type: 'string', multiple: true, default: [] },
      docker: { type: 'boolean', default: false },
      'middleware-dir': { type: 'string' },
      'strict-residue': { type: 'boolean', default: false },
      report: { type: 'string' },
      'vault-key': { type: 'string' },
      help: { type: 'boolean', default: false },
    },
    strict: true,
  });
  if (values['middleware-dir']) process.env.REBRAND_MIDDLEWARE_DIR = path.resolve(values['middleware-dir']);
  const { parseMapPairs } = await import('./instance/ids.mjs');
  const { EXIT, runMigration } = await import('./instance/migrate.mjs');
  const { PreconditionError } = await import('./instance/report.mjs');
  if (values.help) {
    console.log(USAGE);
    return 0;
  }
  if (values['vault-key'] !== undefined) {
    throw new PreconditionError('--vault-key is not accepted on the command line (it would land in the shell history and the process list); export VAULT_KEY instead');
  }
  if (values.apply && values['dry-run']) throw new PreconditionError('--apply and --dry-run exclude each other');
  const dataDir = values['data-dir'] ?? process.env.PLATFORM_DATA_DIR;
  if (!dataDir) throw new PreconditionError('--data-dir (or PLATFORM_DATA_DIR) is required');
  const databaseUrl = values['no-database'] ? undefined : (values['database-url'] ?? process.env.DATABASE_URL);
  if (!databaseUrl && !values['no-database']) {
    throw new PreconditionError('--database-url (or DATABASE_URL) is required; pass --no-database for an instance without Postgres');
  }
  const { exitCode, report } = await runMigration({
    dataDir,
    databaseUrl,
    uploadedPackagesDir: values['uploaded-packages-dir'] ?? process.env.UPLOADED_PACKAGES_DIR,
    apply: values.apply,
    backupDir: values['backup-dir'],
    pluginPackages: values['plugin-package'].map((p) => path.resolve(p)),
    skipLedgerChecksums: new Set(values['skip-ledger-checksums']),
    mapPairs: parseMapPairs(values.map),
    pluginIds: values['plugin-id'],
    docker: values.docker,
    strictResidue: values['strict-residue'],
    env: process.env,
  });
  if (values.report) writeFileSync(values.report, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
  return exitCode;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (err) => {
    const refused = err instanceof Error && err.name === 'PreconditionError';
    console.error(refused ? `refused: ${err.message}` : `failed: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
    process.exitCode = 1;
  },
);
