/** Backup and atomic replace for files under the data dir. */
import crypto from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';

/** Copies `file` (or directory) into the backup dir under its path relative to `dataDir`. */
export async function backupPath(dataDir, backupDir, absPath) {
  const rel = path.relative(dataDir, absPath);
  if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error(`refusing to back up ${absPath}: outside the data dir`);
  const target = path.join(backupDir, 'data', rel);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.cp(absPath, target, { recursive: true, errorOnExist: false, force: true, preserveTimestamps: true });
  return target;
}

/** Writes `content` to `file` through a temp file in the same directory and a rename. */
export async function atomicWrite(file, content, mode) {
  let fileMode = mode;
  if (fileMode === undefined) {
    try {
      fileMode = (await fs.stat(file)).mode & 0o777;
    } catch {
      fileMode = 0o600;
    }
  }
  const tmp = `${file}.tmp-rebrand-${process.pid}-${crypto.randomUUID()}`;
  await fs.writeFile(tmp, content, { mode: fileMode, encoding: 'utf8' });
  await fs.rename(tmp, file);
}

export async function readJsonIfExists(file) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch (err) {
    if (err && err.code === 'ENOENT') return undefined;
    throw new Error(`${file}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export async function exists(p) {
  try {
    await fs.lstat(p);
    return true;
  } catch {
    return false;
  }
}
