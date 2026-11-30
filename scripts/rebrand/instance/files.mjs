/**
 * Files under the data dir (middleware/src/platform/paths.ts) that are keyed
 * by plugin id. Every rewrite: original copied into the backup dir, then the
 * new content written atomically (temp file + rename).
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';

import { atomicWrite, backupPath, exists, readJsonIfExists } from './fsutil.mjs';
import { PreconditionError } from './report.mjs';
import { decryptVault, encryptVault, planVault, VAULT_FILE } from './vault.mjs';

export const INSTALLED_FILE = 'installed.json';
export const OPT_OUTS_FILE = 'builtin-uninstalls.json';
export const SELF_EXTENSIONS_FILE = 'self-extensions.json';
export const SCRATCH_DIR = 'scratch';

/** The scratch sanitiser of `createScratchAccessor` (src/platform/pluginContext.ts). */
export function scratchDirName(pluginId) {
  return pluginId.replace(/[^A-Za-z0-9._-]/g, '_');
}

/** Renames the keys of `obj` through `mapId`; throws on a collision. */
function renameKeys(obj, mapId, what) {
  const out = {};
  const renamed = [];
  for (const [k, v] of Object.entries(obj ?? {})) {
    const nk = mapId(k) ?? k;
    if (nk !== k) renamed.push({ from: k, to: nk });
    out[nk] = out[nk] === undefined ? v : collide(what, k, nk);
  }
  for (const k of Object.keys(obj ?? {})) {
    const nk = mapId(k) ?? k;
    if (nk !== k && Object.prototype.hasOwnProperty.call(obj, nk)) collide(what, k, nk);
  }
  return { out, renamed };
}

function collide(what, from, to) {
  throw new PreconditionError(`${what}: '${from}' would be renamed to '${to}', which already exists. An idaria kernel booted before the migration? Remove the '${to}' entry after checking it holds nothing you need, then run again`);
}

/** Plans the JSON registry files. Returns [{file, rel, content, renamed}] for files that change. */
export async function planJsonFiles(dataDir, idMap) {
  const out = [];
  const installedPath = path.join(dataDir, INSTALLED_FILE);
  const installed = await readJsonIfExists(installedPath);
  if (installed !== undefined) {
    if (installed.version !== 1 || typeof installed.agents !== 'object') {
      throw new PreconditionError(`${installedPath}: expected {"version":1,"agents":{…}}`);
    }
    const { out: agents, renamed } = renameKeys(installed.agents, idMap.mapId, INSTALLED_FILE);
    let configChanged = 0;
    for (const [k, entry] of Object.entries(agents)) {
      let next = entry;
      if (entry && typeof entry === 'object') {
        const id = idMap.mapId(entry.id) ?? entry.id;
        const config = entry.config === undefined ? undefined : idMap.rewriteJson(entry.config);
        if (config !== entry.config) configChanged += 1;
        if (id !== entry.id || config !== entry.config) next = { ...entry, id, ...(config === undefined ? {} : { config }) };
        if (next.id !== k) throw new PreconditionError(`${INSTALLED_FILE}: entry '${k}' carries id '${String(next.id)}'`);
      }
      agents[k] = next;
    }
    if (renamed.length > 0 || configChanged > 0) {
      out.push({ file: installedPath, rel: INSTALLED_FILE, content: `${JSON.stringify({ ...installed, agents }, null, 2)}\n`, renamed, configChanged });
    }
  }
  for (const [rel, field] of [[OPT_OUTS_FILE, 'uninstalled'], [SELF_EXTENSIONS_FILE, 'byPlugin']]) {
    const file = path.join(dataDir, rel);
    const json = await readJsonIfExists(file);
    if (json === undefined) continue;
    if (typeof json[field] !== 'object' || json[field] === null) throw new PreconditionError(`${file}: expected a '${field}' object`);
    const { out: map, renamed } = renameKeys(json[field], idMap.mapId, rel);
    if (renamed.length > 0) out.push({ file, rel, content: `${JSON.stringify({ ...json, [field]: map }, null, 2)}\n`, renamed });
  }
  return out;
}

/** Plans `scratch/<sanitised id>` renames. */
export async function planScratch(dataDir, idMap, knownIds) {
  const root = path.join(dataDir, SCRATCH_DIR);
  const entries = await fs.readdir(root, { withFileTypes: true }).catch(() => []);
  const byDir = new Map();
  for (const id of knownIds) {
    const to = idMap.mapId(id);
    if (to) byDir.set(scratchDirName(id), scratchDirName(to));
  }
  const out = [];
  const names = new Set(entries.map((e) => e.name));
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    let to = byDir.get(e.name);
    // A dir of an id no registry still names: map by the sanitised rule.
    if (!to && e.name.startsWith('_omadia_')) to = `_idaria_${e.name.slice('_omadia_'.length)}`;
    if (!to) continue;
    if (names.has(to)) {
      const content = await fs.readdir(path.join(root, to)).catch(() => []);
      if (content.length > 0) throw new PreconditionError(`scratch/${e.name} would be renamed to scratch/${to}, which exists and is not empty`);
    }
    out.push({ from: path.join(root, e.name), to: path.join(root, to), rel: `${SCRATCH_DIR}/${e.name} -> ${SCRATCH_DIR}/${to}` });
  }
  return out;
}

const CODE_EXT = /\.(c|m)?js$/;
const MAX_SCANNED_FILES = 5_000;
const MAX_SCANNED_BYTES = 4 * 1024 * 1024;

/** Whether an installed package was built against the old npm scope: its
 *  package.json depends on it, or its built JavaScript names it. */
export async function importsOldScope(pkgDir) {
  const pkgJson = await readJsonIfExists(path.join(pkgDir, 'package.json')).catch(() => undefined);
  const deps = { ...(pkgJson?.dependencies ?? {}), ...(pkgJson?.peerDependencies ?? {}), ...(pkgJson?.optionalDependencies ?? {}) };
  if (Object.keys(deps).some((d) => d.startsWith('@omadia/'))) return true;
  let scanned = 0;
  const walk = async (dir) => {
    for (const e of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) {
      if (scanned >= MAX_SCANNED_FILES) return false;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name !== 'node_modules' && (await walk(full))) return true;
      } else if (e.isFile() && CODE_EXT.test(e.name)) {
        scanned += 1;
        const st = await fs.stat(full);
        if (st.size > MAX_SCANNED_BYTES) continue;
        if ((await fs.readFile(full, 'utf8')).includes('@omadia/')) return true;
      }
    }
    return false;
  };
  return walk(pkgDir);
}

/**
 * Uploaded packages built against `@omadia/*` cannot load under the new
 * kernel, whatever their id. Decided by what a package IMPORTS, not by its
 * id: a package of an old id moves (its entries are renamed elsewhere), and
 * so does one whose id stays (`de.byte5.agent.x`) but whose package.json or
 * built files name the old scope. Its directory goes to the backup, its index
 * entry goes; installed.json entry, config, vault and grants stay. The
 * operator reinstalls each: from the hub under the new id, or a rebuild.
 */
export async function planUploadedPackages(uploadedDir, idMap) {
  const indexPath = path.join(uploadedDir, 'index.json');
  const index = await readJsonIfExists(indexPath);
  if (index === undefined) return { indexPath, remove: [] };
  if (index.version !== 1 || typeof index.packages !== 'object') throw new PreconditionError(`${indexPath}: expected {"version":1,"packages":{…}}`);
  const remove = [];
  for (const [id, pkg] of Object.entries(index.packages)) {
    const to = idMap.mapId(id);
    const dir = path.join(uploadedDir, id);
    if (to) {
      remove.push({ id, newId: to, version: pkg?.version, dir, keepsId: false });
      continue;
    }
    const pkgDir = typeof pkg?.path === 'string' ? pkg.path : path.join(dir, String(pkg?.version ?? ''));
    if (await importsOldScope(pkgDir)) remove.push({ id, newId: id, version: pkg?.version, dir, keepsId: true });
  }
  for (const r of remove) {
    if (!r.keepsId && index.packages[r.newId] !== undefined) {
      throw new PreconditionError(`${indexPath}: lists both '${r.id}' and '${r.newId}'; remove the stale '${r.newId}' entry and its directory first (a stale entry stops the hub reinstall from restoring the package)`);
    }
  }
  const packages = Object.fromEntries(Object.entries(index.packages).filter(([id]) => !remove.some((r) => r.id === id)));
  return { indexPath, index, content: `${JSON.stringify({ ...index, packages }, null, 2)}\n`, remove };
}

/** Plans the vault rewrite; decrypting is a precondition. */
export async function planVaultFile(dataDir, key, idMap, opts) {
  const file = path.join(dataDir, VAULT_FILE);
  if (!(await exists(file))) return { file, present: false, changes: [] };
  if (!key) throw new PreconditionError(`${file} exists but no vault key is set: export VAULT_KEY (the same value the instance runs with)`);
  const agents = decryptVault(await fs.readFile(file, 'utf8'), key);
  let planned;
  try {
    planned = planVault(agents, idMap, opts);
  } catch (err) {
    throw new PreconditionError(err instanceof Error ? err.message : String(err));
  }
  return { file, present: true, agents: planned.agents, changes: planned.changes };
}

export async function applyJsonFile(dataDir, backupDir, item, reporter) {
  reporter.change('file', `${item.rel}: ${item.renamed.map((r) => `${r.from} -> ${r.to}`).join(', ') || 'ids in config'}`);
  await backupPath(dataDir, backupDir, item.file);
  await atomicWrite(item.file, item.content);
}

export async function applyScratch(item, reporter) {
  reporter.change('file', `rename ${item.rel}`);
  if (await exists(item.to)) await fs.rmdir(item.to);
  await fs.rename(item.from, item.to);
}

export async function applyUploadedPackages(dataDir, backupDir, plan, reporter) {
  if (plan.remove.length === 0) return;
  reporter.change('file', `${path.relative(dataDir, plan.indexPath)}: drop ${plan.remove.map((r) => `${r.id}@${String(r.version)}`).join(', ')}`);
  await fs.mkdir(path.join(backupDir, 'uploaded-packages'), { recursive: true });
  await fs.copyFile(plan.indexPath, path.join(backupDir, 'uploaded-packages', 'index.json'));
  for (const r of plan.remove) {
    if (!(await exists(r.dir))) continue;
    const target = path.join(backupDir, 'uploaded-packages', r.id);
    reporter.change('file', `move package directory ${r.dir} -> ${target}`);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.cp(r.dir, target, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true });
    await fs.rm(r.dir, { recursive: true, force: true });
    // Leave no empty scope directory behind.
    await fs.rmdir(path.dirname(r.dir)).catch(() => undefined);
  }
  await atomicWrite(plan.indexPath, plan.content);
}

export async function applyVaultFile(dataDir, backupDir, plan, key, reporter) {
  const summary = plan.changes
    .map((c) => (c.kind === 'namespace' ? `${c.from} -> ${c.to} (${String(c.keys)} keys)` : c.kind === 'key' ? `key ${c.from} -> ${c.to} in ${c.namespace}` : `delete ${String(c.keys)} key(s) in ${c.namespace}`))
    .join(', ');
  reporter.change('file', `${VAULT_FILE}: ${summary}`);
  await backupPath(dataDir, backupDir, plan.file);
  await atomicWrite(plan.file, encryptVault(plan.agents, key), 0o600);
}
