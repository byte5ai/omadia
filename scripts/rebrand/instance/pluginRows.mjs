/**
 * The sweep over tables the location list does not name: plugin-owned tables
 * (`plg_<id>_*`, the kernel-created tables of PLUGIN_OWNED_KERNEL_RELATIONS,
 * and tables a plugin created lazily in `public` without the prefix, like the
 * Notion plugin's `notion_pages` / `notion_chunks` / `notion_index_meta`),
 * and any other table with such a column.
 *
 * Conservative on purpose: only text columns whose NAME says they hold a
 * plugin id (`agent_id`, `plugin_id`, `*_plugin_id`, `channel_type`), and only
 * values that ARE an old id, never a substring. A unique key the rewrite
 * would violate stops the run before anything is written. Tables with a
 * BEFORE UPDATE trigger (append-only logs) are reported, not updated.
 */
import { NEVER_WRITTEN_TABLES, ROW_LOCATIONS } from './locations.mjs';
import { PreconditionError } from './report.mjs';
import { q, readAs } from './rows.mjs';

export const SWEPT_COLUMN_RE = '^(agent_id|plugin_id|channel_type|[a-z0-9_]+_plugin_id)$';
export const SCOPED_ID_SQL = `'^@omadia/[a-z0-9][a-z0-9._~-]*$'`;

/** SQL: is `col` an old id? `$1` = extra old ids. */
export const isOldIdSql = (col) => `(${col} ~ ${SCOPED_ID_SQL} OR ${col} = ANY($1::text[]))`;
/** SQL: the new id of `col` (unchanged when it is not an old id). `$1`/`$2` = extra pairs. */
export const mappedIdSql = (col) =>
  `CASE WHEN ${col} = ANY($1::text[]) THEN (SELECT m.n FROM unnest($1::text[], $2::text[]) AS m(o, n) WHERE m.o = ${col} LIMIT 1)
        WHEN ${col} ~ ${SCOPED_ID_SQL} THEN '@idaria/' || substr(${col}, 9) ELSE ${col} END`;

function locatedColumns() {
  const out = new Set();
  for (const l of ROW_LOCATIONS) for (const c of l.columns) out.add(`public.${l.table}.${c.name}`);
  return out;
}

/** Plans the sweep. Reads every candidate table through its owner when needed. */
export async function planPluginRows(client, idMap) {
  const cols = await client.query(
    `SELECT n.nspname AS schema, c.relname AS table, array_agg(a.attname::text ORDER BY a.attname) AS columns,
            EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = c.oid AND NOT t.tgisinternal
                     AND (t.tgtype::int & 2) <> 0 AND (t.tgtype::int & 16) <> 0) AS append_only
       FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r', 'p') AND NOT c.relispartition AND a.attnum > 0 AND NOT a.attisdropped
        AND a.attname ~ $1 AND format_type(a.atttypid, NULL) IN ('text', 'character varying')
        AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname !~ '^pg_'
        AND NOT (n.nspname = 'public' AND c.relname = ANY($2::text[]))
      GROUP BY 1, 2, c.oid ORDER BY 1, 2`,
    [SWEPT_COLUMN_RE, NEVER_WRITTEN_TABLES],
  );
  const located = locatedColumns();
  const extraOld = idMap.extraOldIds();
  const extraNew = extraOld.map((o) => idMap.extra.get(o));
  const out = [];
  for (const t of cols.rows) {
    const columns = t.columns.filter((c) => !located.has(`${t.schema}.${t.table}.${c}`));
    if (columns.length === 0) continue;
    const counts = {};
    for (const col of columns) {
      const r = await readAs(client, t.schema, t.table, () =>
        client.query(`SELECT count(*)::int AS n FROM ${q(t.schema)}.${q(t.table)} WHERE ${isOldIdSql(q(col))}`, [extraOld]),
      );
      if (!r) throw new PreconditionError(`${t.schema}.${t.table} is not readable by the migration's database user, nor through its owner role`);
      if (r.rows[0].n > 0) counts[col] = r.rows[0].n;
    }
    if (Object.keys(counts).length === 0) continue;
    const entry = { schema: t.schema, table: t.table, counts, appendOnly: t.append_only };
    if (!t.append_only) entry.collisions = await collisions(client, t.schema, t.table, Object.keys(counts), extraOld, extraNew);
    out.push(entry);
  }
  return out;
}

/** Unique keys the rewrite would violate, as messages. Read-only. */
async function collisions(client, schema, table, changed, extraOld, extraNew) {
  const idx = await client.query(
    `SELECT ic.relname AS name,
            ARRAY(SELECT a.attname::text FROM unnest(i.indkey::int2[]) WITH ORDINALITY k(n, o)
                    JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.n ORDER BY k.o) AS columns,
            0 = ANY(i.indkey::int2[]) AS has_expr
       FROM pg_index i JOIN pg_class ic ON ic.oid = i.indexrelid
       JOIN pg_class c ON c.oid = i.indrelid JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1 AND c.relname = $2 AND i.indisunique AND i.indpred IS NULL`,
    [schema, table],
  );
  const out = [];
  for (const ix of idx.rows) {
    if (ix.has_expr || !ix.columns.some((c) => changed.includes(c))) continue;
    const eq = ix.columns
      .map((c) => (changed.includes(c) ? `${mappedIdSql(`b.${q(c)}`)} = ${mappedIdSql(`a.${q(c)}`)}` : `b.${q(c)} IS NOT DISTINCT FROM a.${q(c)}`))
      .join(' AND ');
    const anyOld = changed.filter((c) => ix.columns.includes(c)).map((c) => isOldIdSql(`a.${q(c)}`)).join(' OR ');
    const r = await readAs(client, schema, table, () =>
      client.query(
        `SELECT ${ix.columns.map((c) => `a.${q(c)}::text AS ${q(c)}`).join(', ')} FROM ${q(schema)}.${q(table)} a
          WHERE (${anyOld}) AND EXISTS (SELECT 1 FROM ${q(schema)}.${q(table)} b WHERE b.ctid <> a.ctid AND ${eq})
          LIMIT 5`,
        [extraOld, extraNew],
      ),
    );
    for (const row of r?.rows ?? []) {
      out.push(`${schema}.${table} (${ix.name}): the old row ${ix.columns.map((c) => `${c} = ${String(row[c])}`).join(', ')} would collide with a row under the new id (if one of them is a stale leftover of a removed plugin, deleting it is your decision; this tool never deletes rows)`);
    }
  }
  return out;
}

/** Writes the plan, as each table's owner. `targetOf(schema, table)` gives the post-rename names. */
export async function applyPluginRows(client, plan, idMap, priv, roleTo, targetOf, reporter) {
  const extraOld = idMap.extraOldIds();
  const extraNew = extraOld.map((o) => idMap.extra.get(o));
  for (const t of plan) {
    const what = Object.entries(t.counts).map(([c, n]) => `${c} ${String(n)}`).join(', ');
    if (t.appendOnly) {
      reporter.warn('db.sweep', `${t.schema}.${t.table} is append-only (BEFORE UPDATE trigger): ${what} old id value(s) left as they are`);
      continue;
    }
    const { schema, table } = targetOf(t.schema, t.table);
    const owner = roleTo((await client.query(
      `SELECT pg_get_userbyid(c.relowner) AS o FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relname = $2`,
      [schema, table],
    )).rows[0].o);
    reporter.change('db.sweep', `update ${schema}.${table}: ${what}`);
    const asOwner = !priv.superuser && owner !== priv.user;
    if (asOwner) await client.query(`SET LOCAL ROLE ${q(owner)}`);
    const cols = Object.keys(t.counts);
    await client.query(
      `UPDATE ${q(schema)}.${q(table)} SET ${cols.map((c) => `${q(c)} = ${mappedIdSql(q(c))}`).join(', ')}
        WHERE ${cols.map((c) => isOldIdSql(q(c))).join(' OR ')}`,
      [extraOld, extraNew],
    );
    if (asOwner) await client.query('RESET ROLE');
  }
}
