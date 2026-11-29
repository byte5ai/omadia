/**
 * Builder drafts (`builder/drafts.db`, better-sqlite3, WAL mode;
 * middleware/src/plugins/builder/draftStore.ts). One SQLite transaction; the
 * original is copied first with SQLite's online backup (which includes the
 * WAL content).
 */
import path from 'node:path';

import { exists } from './fsutil.mjs';
import { middlewareDependency } from './kernel.mjs';
import { PreconditionError } from './report.mjs';

export const DRAFTS_DB = path.join('builder', 'drafts.db');

const LOCATIONS = [
  { table: 'drafts', column: 'published_agent_id', kind: 'id' },
  { table: 'drafts', column: 'spec_json', kind: 'json' },
  { table: 'agent_workaround_state', column: 'installed_agent_id', kind: 'id' },
  { table: 'builder_audit', column: 'details_json', kind: 'json' },
];

function open(file, readonly) {
  const Database = middlewareDependency('better-sqlite3');
  return new Database(file, { readonly, fileMustExist: true });
}

function columnsOf(db, table) {
  return new Set(db.prepare(`SELECT name FROM pragma_table_info(?)`).all(table).map((r) => r.name));
}

export async function planDrafts(dataDir, idMap) {
  const file = path.join(dataDir, DRAFTS_DB);
  if (!(await exists(file))) return { file, present: false, updates: [] };
  const db = open(file, true);
  try {
    const updates = [];
    for (const loc of LOCATIONS) {
      if (!columnsOf(db, loc.table).has(loc.column)) continue;
      for (const row of db.prepare(`SELECT rowid AS rid, "${loc.column}" AS v FROM "${loc.table}" WHERE "${loc.column}" LIKE '%' || ? || '%'`).all('@')) {
        if (typeof row.v !== 'string') continue;
        let next = row.v;
        if (loc.kind === 'id') next = idMap.mapId(row.v) ?? row.v;
        else {
          try {
            const parsed = JSON.parse(row.v);
            const rewritten = idMap.rewriteJson(parsed);
            if (rewritten !== parsed) next = JSON.stringify(rewritten);
          } catch {
            continue;
          }
        }
        if (next !== row.v) updates.push({ ...loc, rowid: row.rid, value: next });
      }
    }
    // agent_workaround_state is keyed (installed_agent_id, workaround_id).
    const ws = updates.filter((u) => u.table === 'agent_workaround_state');
    if (ws.length > 0) {
      const stmt = db.prepare('SELECT workaround_id FROM agent_workaround_state WHERE rowid = ?');
      const clash = db.prepare('SELECT 1 FROM agent_workaround_state WHERE installed_agent_id = ? AND workaround_id = ?');
      for (const u of ws) {
        const w = stmt.get(u.rowid)?.workaround_id;
        if (clash.get(u.value, w)) throw new PreconditionError(`${DRAFTS_DB}: agent_workaround_state already has (${u.value}, ${String(w)})`);
      }
    }
    return { file, present: true, updates };
  } finally {
    db.close();
  }
}

export async function applyDrafts(backupDir, plan, reporter) {
  if (plan.updates.length === 0) return;
  const counts = {};
  for (const u of plan.updates) counts[`${u.table}.${u.column}`] = (counts[`${u.table}.${u.column}`] ?? 0) + 1;
  reporter.change('file', `${DRAFTS_DB}: ${Object.entries(counts).map(([k, n]) => `${k} ${String(n)}`).join(', ')}`);
  const db = open(plan.file, false);
  try {
    const target = path.join(backupDir, 'data', DRAFTS_DB);
    await (await import('node:fs/promises')).mkdir(path.dirname(target), { recursive: true });
    await db.backup(target);
    db.transaction(() => {
      for (const u of plan.updates) {
        db.prepare(`UPDATE "${u.table}" SET "${u.column}" = ? WHERE rowid = ?`).run(u.value, u.rowid);
      }
    })();
  } finally {
    db.close();
  }
}
