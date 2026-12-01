import { app } from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { detectSyncedLocation } from './syncedPaths';
import { log } from './log';

/**
 * Resolves every on-disk location the desktop app needs, transparently handling
 * the two layouts:
 *   - packaged:  idaria runtime lives under `process.resourcesPath/idaria/*`
 *                (placed there as extraResources by electron-builder).
 *   - dev:       idaria runtime is the sibling `middleware/` + `web-ui/` of this
 *                workspace in the repo checkout (`web-ui/` is the operator UI
 *                checked out by `node scripts/admin-ui-checkout.mjs`).
 *
 * All mutable state (vault, embedded DB, secrets, plugin uploads) lives under
 * Electron's per-user `userData` dir so uninstall is clean and nothing is
 * written inside the read-only app bundle.
 */

const isDev = process.env['IDARIA_DESKTOP_DEV'] === '1' || !app.isPackaged;

/** One notice per launch, not one per snapshot call. */
let syncedSnapshotNoticeLogged = false;

function runtimeRoot(): string {
  if (isDev) {
    // desktop/ is a sibling of middleware/ and web-ui/ in the repo.
    return path.resolve(__dirname, '..', '..');
  }
  return path.join(process.resourcesPath, 'idaria');
}

function devRuntimeRoot(): string {
  return path.resolve(__dirname, '..', '..');
}

/** True in the packaged app, false for `npm run dev` against the sibling builds. */
export function isPackagedRuntime(): boolean {
  return !isDev;
}

/** Entry script for the middleware kernel (`node dist/index.js`). */
export function kernelEntry(): string {
  const root = runtimeRoot();
  return isDev
    ? path.join(devRuntimeRoot(), 'middleware', 'dist', 'index.js')
    : path.join(root, 'middleware', 'dist', 'index.js');
}

/** Working directory for the kernel process (so relative asset/migration paths resolve). */
export function kernelCwd(): string {
  return isDev
    ? path.join(devRuntimeRoot(), 'middleware')
    : path.join(runtimeRoot(), 'middleware');
}

/** Entry script for the web-ui Next standalone server (`node server.js`). */
export function webUiEntry(): string {
  return isDev
    ? path.join(devRuntimeRoot(), 'web-ui', '.next', 'standalone', 'server.js')
    : path.join(runtimeRoot(), 'web-ui', 'server.js');
}

export function webUiCwd(): string {
  return isDev
    ? path.join(devRuntimeRoot(), 'web-ui', '.next', 'standalone')
    : path.join(runtimeRoot(), 'web-ui');
}

/** Root for all mutable per-user state. Honours a custom data dir chosen in the wizard. */
export function dataRoot(): string {
  const custom = readDataDirOverride();
  const root = custom ?? app.getPath('userData');
  ensureDir(root);
  return root;
}

/** PLATFORM_DATA_DIR for the kernel (vault, drafts.db, installed plugins). */
export function platformDataDir(): string {
  const dir = path.join(dataRoot(), 'platform-data');
  ensureDir(dir);
  return dir;
}

/** The embedded PostgreSQL 17 cluster's data directory (`initdb -D`). */
export function embeddedDbDir(): string {
  const dir = path.join(dataRoot(), 'pgdata');
  ensureDir(dir);
  return dir;
}

/**
 * Where the embedded Postgres' private socket directory goes (macOS/Linux,
 * see `embeddedDbEndpoint.ts`). `userData`, never the chosen data folder: that
 * one may be cloud-synced (#934), and a sync client has no business with a
 * socket (some cannot hold one at all).
 */
export function dbSocketParentDir(): string {
  return app.getPath('userData');
}

/**
 * Where the keyless embedding adapter keeps its model weights (OM-97).
 *
 * NOT under the middleware tree: the adapter's old default was
 * `<middleware>/var/embedding-models`, which in a packaged app is inside
 * `Resources/idaria/` — i.e. inside the SIGNED bundle. Writing ~129 MB of
 * weights there invalidates the macOS code signature and Gatekeeper then
 * refuses the next launch, with a reinstall as the only recovery.
 *
 * `userData` rather than `dataRoot()` on purpose, for the same reason
 * {@link snapshotDir} falls back to it: this is bulk, re-downloadable cache,
 * and an operator who parked their data dir in a cloud-synced folder should
 * not have a sync client carrying (or forking a conflict copy of) a model
 * they can re-fetch in a minute (#934).
 */
export function embeddingModelsDir(): string {
  const dir = path.join(app.getPath('userData'), 'embedding-models');
  ensureDir(dir);
  return dir;
}

/**
 * Where the kernel keeps attachments when the wizard's "Attachments" switch is
 * on (`ATTACHMENT_STORE_DIR`, see `capabilities.ts`).
 *
 * Under the chosen data folder, next to the database: these are the user's
 * files, not re-downloadable cache like {@link embeddingModelsDir}. Not created
 * here. The kernel creates it owner-only when it opens the store, so the store
 * it reports on `/health` is one that could actually create its directory.
 */
export function attachmentsDir(): string {
  return path.join(dataRoot(), 'attachments');
}

/** Encrypted secrets blob (vault master key + provider API keys). */
export function secretsFile(): string {
  return path.join(dataRoot(), 'secrets.enc');
}

/**
 * The secrets blob of the folder {@link setDataDirOverride} would make the data
 * root, without making it one. The wizard reads the recovery key from here
 * before setup binds the folder.
 */
export function secretsFileFor(dataDir: string): string {
  return path.join(normalizeDataDir(dataDir) ?? app.getPath('userData'), 'secrets.enc');
}

/** First-run setup state (non-secret config). */
export function setupFile(): string {
  return path.join(dataRoot(), 'setup.json');
}

/**
 * Where a pre-update DB snapshot is written.
 *
 * Normally next to the data it protects, under the chosen data dir. But when
 * that dir sits in a cloud-synced folder the snapshots are moved to `userData`
 * instead: a full copy of the cluster per update attempt is exactly the kind of
 * bulk a sync client should never be asked to carry, and a backup that a sync
 * client may evict or fork into a conflict copy is not a backup (#934).
 */
export function snapshotDir(): string {
  const root = dataRoot();
  const synced = detectSyncedLocation(root, os.homedir());
  const base = synced === null ? root : app.getPath('userData');
  if (synced !== null && !syncedSnapshotNoticeLogged) {
    syncedSnapshotNoticeLogged = true;
    log.info(`[paths] data dir is in ${synced}; keeping DB snapshots in userData instead`);
  }
  const dir = path.join(base, 'snapshots');
  ensureDir(dir);
  return dir;
}

/** Marker recording which version we last handed to the installer (#926). */
export function updateAttemptsFile(): string {
  return path.join(app.getPath('userData'), 'update-attempts.json');
}

/**
 * The language the web-ui last reported it is showing (#1074), so shell dialogs
 * that fire before the renderer is up still speak it.
 *
 * `userData` rather than `dataRoot()` for the same reasons as
 * {@link updateAttemptsFile}: it is a preference, it is read before a data-dir
 * override matters, and it has no business in a cloud-synced folder (#934). Its
 * own file rather than `setup.json`, which the wizard rewrites and which holds
 * setup state, not preferences.
 */
export function uiLocaleFile(): string {
  return path.join(app.getPath('userData'), 'ui-locale.json');
}

/** A file under userData recording an operator-chosen alternate data dir. */
function dataDirOverrideFile(): string {
  return path.join(app.getPath('userData'), 'datadir.txt');
}

export function setDataDirOverride(dir: string): void {
  fs.writeFileSync(dataDirOverrideFile(), dir, 'utf8');
}

function readDataDirOverride(): string | null {
  try {
    const p = dataDirOverrideFile();
    if (!fs.existsSync(p)) return null;
    return normalizeDataDir(fs.readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
}

/** An override as it is read back: trimmed, and an empty one is none. */
function normalizeDataDir(raw: string): string | null {
  const dir = raw.trim();
  return dir.length > 0 ? dir : null;
}

function ensureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
}

export const runtimeIsDev = isDev;
