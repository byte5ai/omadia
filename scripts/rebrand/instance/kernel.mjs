/**
 * Loads the kernel's own functions from the BUILT middleware, so the
 * migration derives names, checksums and archives exactly as the kernel that
 * will boot afterwards does. Dependencies (pg, better-sqlite3, yaml) are
 * resolved from `middleware/node_modules` as well: this directory has none.
 */
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
export const MIDDLEWARE_DIR = path.join(REPO_ROOT, 'middleware');
const DIST = path.join(MIDDLEWARE_DIR, 'dist');

const requireFromMiddleware = createRequire(path.join(MIDDLEWARE_DIR, 'package.json'));

/** A dependency of the middleware (`pg`, `better-sqlite3`, `yaml`). */
export function middlewareDependency(name) {
  return requireFromMiddleware(name);
}

async function distModule(relative) {
  const file = path.join(DIST, relative);
  if (!existsSync(file)) {
    throw new Error(
      `kernel module ${relative} not found under ${DIST}. Build the middleware of the idaria checkout first: cd middleware && npm install && npm run build`,
    );
  }
  return import(pathToFileURL(file).href);
}

let cached;

/** The kernel functions this tool uses, loaded once. */
export async function loadKernel() {
  if (cached) return cached;
  const [grants, archetype, migrations, zip] = await Promise.all([
    distModule('platform/pluginSqlGrants.js'),
    distModule('platform/archetypeDatabase.js'),
    distModule('platform/pluginMigrations.js'),
    distModule('plugins/zipExtractor.js'),
  ]);
  cached = {
    sanitizedPluginPrefix: grants.sanitizedPluginPrefix,
    PLUGIN_LEDGER_NAMESPACE: grants.PLUGIN_LEDGER_NAMESPACE,
    archetypeDatabaseNames: archetype.archetypeDatabaseNames,
    migrationChecksum: migrations.migrationChecksum,
    listMigrationFiles: migrations.listMigrationFiles,
    extractZipToDir: zip.extractZipToDir,
  };
  return cached;
}
