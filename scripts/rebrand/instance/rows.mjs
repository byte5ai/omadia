/**
 * Row rewrites in Postgres. The plan is computed by reading; `applyRows`
 * writes it inside the caller's transaction. Rows are addressed by ctid,
 * which is stable inside one transaction for a row that is updated once.
 */
import { OLD_SCOPE } from './ids.mjs';
import { NEVER_WRITTEN_TABLES, ROW_LOCATIONS } from './locations.mjs';
import { NEW_OBJECT_PREFIX, OLD_OBJECT_PREFIX } from './names.mjs';
import { PreconditionError } from './report.mjs';

export const q = (ident) => `"${String(ident).replace(/"/g, '""')}"`;

/**
 * Runs a read on a table the current user may not read itself (a plugin's
 * tables belong to its migration role; the kernel holds that role WITH SET,
 * without INHERIT). Must run inside a transaction: the role is SET LOCAL.
 * Returns undefined when the table cannot be read at all.
 */
export async function readAs(client, schema, table, work) {
  const r = (await client.query(
    `SELECT has_table_privilege(c.oid, 'SELECT') AS can, pg_get_userbyid(c.relowner) AS owner,
            pg_has_role(current_user, c.relowner, 'SET') AS can_set
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relname = $2`,
    [schema, table],
  )).rows[0];
  if (!r) return undefined;
  if (r.can) return work();
  if (!r.can_set) return undefined;
  await client.query(`SET LOCAL ROLE ${q(r.owner)}`);
  const out = await work();
  await client.query('RESET ROLE');
  return out;
}
const BATCH = 500;
const SESSION_ROOT = '/memories/sessions/';

/** The value transform of one column kind. Returns the new value (same reference if unchanged). */
export function transformValue(col, value, ctx) {
  if (value === null || value === undefined) return value;
  const { idMap } = ctx;
  switch (col.kind) {
    case 'id':
      return idMap.mapId(value) ?? value;
    case 'exact':
      return idMap.mapId(value) ?? col.pairs[value] ?? value;
    case 'token':
      return idMap.mapTokens(value);
    case 'idArray': {
      const out = value.map((v) => idMap.mapId(v) ?? v);
      return out.some((v, i) => v !== value[i]) ? out : value;
    }
    case 'json': {
      const parsed = JSON.parse(value);
      const next = idMap.rewriteJson(parsed, col.renameKeys);
      return next === parsed ? value : JSON.stringify(next);
    }
    case 'path':
      return mapMemoryPath(value, ctx);
    case 'prefix':
      return value.startsWith(col.from) ? col.to + value.slice(col.from.length) : value;
    case 'jsonKey': {
      // Top-level key move, as `(v - from) || jsonb_build_object(to, v -> from)`:
      // the old key's value wins, so a second run finds nothing to move.
      const parsed = JSON.parse(value);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !Object.prototype.hasOwnProperty.call(parsed, col.from)) return value;
      const { [col.from]: moved, ...rest } = parsed;
      return JSON.stringify({ ...rest, [col.to]: moved });
    }
    case 'ledger':
      return mapObjectName(value, ctx.prefixPairs) ?? value;
    default:
      throw new Error(`unknown column kind ${col.kind}`);
  }
}

/** Memory virtual path: embedded ids, then the sanitised session segment. */
export function mapMemoryPath(p, ctx) {
  let out = ctx.idMap.mapTokens(p);
  if (out.startsWith(SESSION_ROOT)) {
    const rest = out.slice(SESSION_ROOT.length);
    for (const { from, to } of ctx.sessionPrefixPairs) {
      if (rest.startsWith(from)) {
        out = SESSION_ROOT + to + rest.slice(from.length);
        break;
      }
    }
  }
  return out;
}

/**
 * `plg_<old>_rest` -> `plg_<new>_rest` for the longest matching old prefix.
 * A longer new prefix (an explicit --map pair) can push a name past 63
 * characters; it is cut to 63, which is what Postgres does with the same
 * identifier in the renamed plugin's own DDL. A clash this produces fails
 * the transaction.
 */
export function mapObjectName(name, prefixPairs) {
  const pair = prefixPairs.find((p) => name.startsWith(p.from));
  if (!pair) return undefined;
  return (pair.to + name.slice(pair.from.length)).slice(0, 63);
}

/** Substrings a candidate row must contain (a superset filter; JS decides). */
function needlesFor(col, ctx) {
  const base = [OLD_SCOPE, ...ctx.idMap.extraOldIds()];
  if (col.kind === 'exact') return [...base, ...Object.keys(col.pairs)];
  if (col.kind === 'json' && col.renameKeys) return [...base, ...Object.keys(col.renameKeys)];
  if (col.kind === 'jsonKey' || col.kind === 'prefix') return [col.from];
  if (col.kind === 'path') return [...base, ...ctx.sessionPrefixPairs.map((p) => SESSION_ROOT + p.from)];
  if (col.kind === 'ledger') return ctx.prefixPairs.map((p) => p.from);
  return base;
}

async function columnsOf(client, table) {
  const res = await client.query(
    `SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type
       FROM pg_attribute a WHERE a.attrelid = to_regclass($1) AND a.attnum > 0 AND NOT a.attisdropped`,
    [`public.${table}`],
  );
  return new Map(res.rows.map((r) => [r.name, r.type]));
}

/** Unique indexes of a table over plain columns: [{name, columns, predicate}]. */
async function uniqueIndexes(client, table) {
  const res = await client.query(
    `SELECT ic.relname AS name, i.indkey::int2[] AS keys, pg_get_expr(i.indpred, i.indrelid) AS predicate,
            ARRAY(SELECT a.attname::text FROM unnest(i.indkey) WITH ORDINALITY k(n, o)
                    JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.n ORDER BY k.o) AS columns
       FROM pg_index i JOIN pg_class ic ON ic.oid = i.indexrelid
      WHERE i.indrelid = to_regclass($1) AND i.indisunique AND i.indexprs IS NULL`,
    [`public.${table}`],
  );
  return res.rows.filter((r) => !r.keys.includes(0));
}

/**
 * Plans the rewrite of every covered table. Returns
 * [{table, columns, rows: [{ctid, values}], counts, uniques}] for tables with changes,
 * plus the list of skipped locations.
 */
export async function planRows(client, ctx, { locations = ROW_LOCATIONS } = {}) {
  const tables = [];
  const skipped = [];
  for (const loc of locations) {
    if (NEVER_WRITTEN_TABLES.includes(loc.table)) throw new Error(`refusing to plan writes to ${loc.table}`);
    const present = await columnsOf(client, loc.table);
    if (present.size === 0) {
      skipped.push(`${loc.table} (table absent)`);
      continue;
    }
    const cols = loc.columns.filter((c) => {
      if (present.has(c.name)) return true;
      skipped.push(`${loc.table}.${c.name} (column absent)`);
      return false;
    });
    if (cols.length === 0) continue;
    const select = cols
      .map((c) => (c.kind === 'json' || c.kind === 'jsonKey' ? `${q(c.name)}::text AS ${q(c.name)}` : q(c.name)))
      .join(', ');
    const where = cols
      .map((c, i) => `EXISTS (SELECT 1 FROM unnest($${String(i + 1)}::text[]) n WHERE strpos(${q(c.name)}::text, n) > 0)`)
      .join(' OR ');
    const res = await client.query(
      `SELECT ctid::text AS __ctid, ${select} FROM public.${q(loc.table)} WHERE ${where}`,
      cols.map((c) => needlesFor(c, ctx)),
    );
    const rows = [];
    const counts = Object.fromEntries(cols.map((c) => [c.name, 0]));
    for (const row of res.rows) {
      const values = {};
      let changed = false;
      for (const c of cols) {
        const before = row[c.name];
        let after;
        try {
          after = transformValue(c, before, ctx);
        } catch (err) {
          if (err instanceof PreconditionError) throw err;
          throw new PreconditionError(`${loc.table}.${c.name}: ${err instanceof Error ? err.message : String(err)}`);
        }
        values[c.name] = after;
        if (after !== before) {
          changed = true;
          counts[c.name] += 1;
        }
      }
      if (changed) rows.push({ ctid: row.__ctid, values });
    }
    if (rows.length === 0) continue;
    tables.push({ table: loc.table, columns: cols, types: present, rows, counts });
  }
  return { tables, skipped };
}

/** Fails when a rewrite would collide with a unique index. Read-only. */
export async function assertNoUniqueCollisions(client, plan) {
  const problems = [];
  for (const t of plan.tables) {
    const changedCols = new Set(t.columns.filter((c) => t.counts[c.name] > 0).map((c) => c.name));
    for (const idx of await uniqueIndexes(client, t.table)) {
      if (!idx.columns.some((c) => changedCols.has(c))) continue;
      const covered = new Map(t.columns.map((c) => [c.name, c]));
      // The new key of every changed row, as text, read with the unchanged key columns.
      const keyRes = await client.query(
        `SELECT ctid::text AS __ctid, ${idx.columns.map((c, i) => `${q(c)}::text AS k${String(i)}`).join(', ')}
           FROM public.${q(t.table)} WHERE ctid = ANY($1::tid[])`,
        [t.rows.map((r) => r.ctid)],
      );
      const byCtid = new Map(t.rows.map((r) => [r.ctid, r]));
      const newKeys = keyRes.rows.map((kr) =>
        idx.columns.map((c, i) => (covered.has(c) ? byCtid.get(kr.__ctid).values[c] : kr[`k${String(i)}`])),
      );
      const seen = new Map();
      for (const key of newKeys) {
        if (key.some((v) => v === null)) continue;
        const k = JSON.stringify(key);
        if (seen.has(k)) problems.push(`${t.table} (${idx.name}): two rows would both become ${idx.columns.join(', ')} = ${key.join(', ')}`);
        seen.set(k, true);
      }
      const cols = idx.columns.map((_, i) => `$${String(i + 2)}::text[]`).join(', ');
      const match = idx.columns.map((c, i) => `t.${q(c)}::text = v.__n${String(i)}`).join(' AND ');
      const alias = idx.columns.map((_, i) => `__n${String(i)}`).join(', ');
      const pred = idx.predicate ? ` AND (${idx.predicate})` : '';
      const clash = await client.query(
        `SELECT ${idx.columns.map((c) => `t.${q(c)}::text AS ${q(c)}`).join(', ')}
           FROM public.${q(t.table)} t JOIN unnest(${cols}) AS v(${alias}) ON ${match}
          WHERE t.ctid <> ALL($1::tid[])${pred} LIMIT 3`,
        [t.rows.map((r) => r.ctid), ...idx.columns.map((_, i) => newKeys.map((k) => k[i]))],
      );
      for (const row of clash.rows) {
        problems.push(
          `${t.table} (${idx.name}): a row with ${idx.columns.map((c) => `${c} = ${row[c]}`).join(', ')} already exists, so the old-id row cannot be renamed onto it`,
        );
      }
    }
  }
  if (problems.length > 0) {
    throw new PreconditionError(
      `the rename would violate unique keys; nothing was changed. Each line names the table, the key and the colliding values. Rows under the new id exist (an idaria kernel booted before the migration?), or two old rows map to the same new key. Old rows may be stale leftovers of removed plugins: whether to delete them is your decision, this tool never deletes rows. Resolve each, then run again:\n  - ${problems.join('\n  - ')}`,
    );
  }
}

/** Foreign keys that point AT a column this plan changes. */
export async function referencingForeignKeys(client, plan) {
  const out = [];
  for (const t of plan.tables) {
    const changed = t.columns.filter((c) => t.counts[c.name] > 0).map((c) => c.name);
    const res = await client.query(
      `SELECT c.conname, c.conrelid::regclass::text AS child, pg_get_constraintdef(c.oid) AS def, c.confupdtype
         FROM pg_constraint c
        WHERE c.contype = 'f' AND c.confrelid = to_regclass($1)
          AND EXISTS (SELECT 1 FROM unnest(c.confkey) k JOIN pg_attribute a
                        ON a.attrelid = c.confrelid AND a.attnum = k WHERE a.attname = ANY($2::text[]))`,
      [`public.${t.table}`, changed],
    );
    for (const r of res.rows) if (r.confupdtype !== 'c') out.push({ ...r, parent: t.table });
  }
  return out;
}

function castFor(type) {
  if (type === 'jsonb' || type === 'json') return `::${type}`;
  if (type.endsWith('[]')) return null;
  return `::${type}`;
}

/** Writes the plan. Caller holds the transaction. */
export async function applyRows(client, plan, reporter) {
  const fks = await referencingForeignKeys(client, plan);
  for (const fk of fks) {
    reporter.change('db.constraint', `drop ${fk.conname} on ${fk.child} for the duration of the transaction (re-added and validated below)`);
    await client.query(`ALTER TABLE ${fk.child} DROP CONSTRAINT ${q(fk.conname)}`);
  }
  for (const t of plan.tables) {
    const summary = Object.entries(t.counts).filter(([, n]) => n > 0).map(([c, n]) => `${c} ${String(n)}`).join(', ');
    reporter.change('db.rows', `update ${t.table}: ${summary}`);
    for (let i = 0; i < t.rows.length; i += BATCH) {
      const batch = t.rows.slice(i, i + BATCH);
      const sets = t.columns.map((c, ci) => {
        const type = t.types.get(c.name);
        const cast = castFor(type);
        const v = `v.__c${String(ci)}`;
        return cast === null
          ? `${q(c.name)} = CASE WHEN ${v} IS NULL THEN NULL ELSE ARRAY(SELECT jsonb_array_elements_text(${v}::jsonb))::${type} END`
          : `${q(c.name)} = ${v}${cast}`;
      });
      const arrays = t.columns.map((c, ci) => `$${String(ci + 2)}::text[]`).join(', ');
      const alias = ['__ctid', ...t.columns.map((_, ci) => `__c${String(ci)}`)].join(', ');
      const params = [
        batch.map((r) => r.ctid),
        ...t.columns.map((c) =>
          batch.map((r) => {
            const v = r.values[c.name];
            if (v === null || v === undefined) return null;
            return Array.isArray(v) ? JSON.stringify(v) : v;
          }),
        ),
      ];
      const res = await client.query(
        `UPDATE public.${q(t.table)} AS t SET ${sets.join(', ')}
           FROM unnest($1::tid[], ${arrays}) AS v(${alias}) WHERE t.ctid = v.__ctid`,
        params,
      );
      if (res.rowCount !== batch.length) {
        throw new Error(`${t.table}: expected to update ${String(batch.length)} rows, updated ${String(res.rowCount)}`);
      }
    }
  }
  for (const fk of fks) {
    reporter.change('db.constraint', `re-add ${fk.conname} on ${fk.child} (validates every row)`);
    await client.query(`ALTER TABLE ${fk.child} ADD CONSTRAINT ${q(fk.conname)} ${fk.def}`);
  }
}

/** Human summary of a row plan. */
export function describeRowPlan(plan) {
  return plan.tables.map((t) => ({
    table: t.table,
    rows: t.rows.length,
    columns: Object.fromEntries(Object.entries(t.counts).filter(([, n]) => n > 0)),
  }));
}

export { OLD_OBJECT_PREFIX, NEW_OBJECT_PREFIX };
