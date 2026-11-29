/**
 * Plugin-owned tables (`plg_<id>_*`, in `public` or a plugin schema). Their
 * data model belongs to the plugin, so only columns whose NAME says they hold
 * a plugin id are rewritten, and only values that ARE an old id. Example: the
 * facilitator's `facilitations.channel_type` (`@omadia/channel-teams`); left
 * alone, every facilitation would be orphaned under the new channel id.
 * Tables with a BEFORE UPDATE trigger (append-only logs) are not updated;
 * they are reported.
 */
import { readAs, q } from './rows.mjs';

export const PLUGIN_ID_COLUMNS = Object.freeze(['channel_type', 'plugin_id', 'channel_plugin_id', 'owner_plugin_id']);
const SCOPED_ID_SQL = `'^@omadia/[a-z0-9][a-z0-9._~-]*$'`;

function predicate(col) {
  return `(${q(col)} ~ ${SCOPED_ID_SQL} OR ${q(col)} = ANY($1::text[]))`;
}

/** Plans the rewrite; reads every candidate table through its owner when needed. */
export async function planPluginRows(client, idMap) {
  const cols = await client.query(
    `SELECT n.nspname AS schema, c.relname AS table, array_agg(a.attname::text ORDER BY a.attname) AS columns,
            EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = c.oid AND NOT t.tgisinternal
                     AND (t.tgtype::int & 2) <> 0 AND (t.tgtype::int & 16) <> 0) AS append_only
       FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r', 'p') AND left(c.relname, 4) = 'plg_' AND a.attnum > 0 AND NOT a.attisdropped
        AND a.attname = ANY($1::text[]) AND format_type(a.atttypid, NULL) IN ('text', 'character varying')
        AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname !~ '^pg_'
      GROUP BY 1, 2, c.oid ORDER BY 1, 2`,
    [PLUGIN_ID_COLUMNS],
  );
  const extras = idMap.extraOldIds();
  const out = [];
  for (const t of cols.rows) {
    const counts = {};
    for (const col of t.columns) {
      const r = await readAs(client, t.schema, t.table, () =>
        client.query(`SELECT count(*)::int AS n FROM ${q(t.schema)}.${q(t.table)} WHERE ${predicate(col)}`, [extras]),
      );
      const n = r ? r.rows[0].n : 0;
      if (n > 0) counts[col] = n;
    }
    if (Object.keys(counts).length > 0) out.push({ schema: t.schema, table: t.table, counts, appendOnly: t.append_only });
  }
  return out;
}

/** Writes the plan, as each table's owner. `targetOf(schema, table)` gives the post-rename names. */
export async function applyPluginRows(client, plan, idMap, priv, roleTo, targetOf, reporter) {
  const extra = [...idMap.extra.entries()];
  for (const t of plan) {
    if (t.appendOnly) {
      reporter.warn('db.plugin_rows', `${t.schema}.${t.table} is append-only (BEFORE UPDATE trigger): ${Object.entries(t.counts).map(([c, n]) => `${c} ${String(n)}`).join(', ')} old id value(s) left as they are`);
      continue;
    }
    const { schema, table } = targetOf(t.schema, t.table);
    const owner = roleTo((await client.query(
      `SELECT pg_get_userbyid(c.relowner) AS o FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relname = $2`,
      [schema, table],
    )).rows[0].o);
    reporter.change('db.plugin_rows', `update ${schema}.${table}: ${Object.entries(t.counts).map(([c, n]) => `${c} ${String(n)}`).join(', ')}`);
    const asOwner = !priv.superuser && owner !== priv.user;
    if (asOwner) await client.query(`SET LOCAL ROLE ${q(owner)}`);
    for (const col of Object.keys(t.counts)) {
      await client.query(
        `UPDATE ${q(schema)}.${q(table)}
            SET ${q(col)} = COALESCE((SELECT m.n FROM unnest($1::text[], $2::text[]) AS m(o, n) WHERE m.o = ${q(col)}),
                                     '@idaria/' || substr(${q(col)}, 9))
          WHERE ${q(col)} = ANY($1::text[]) OR ${q(col)} ~ ${SCOPED_ID_SQL}`,
        [extra.map(([o]) => o), extra.map(([, n]) => n)],
      );
    }
    if (asOwner) await client.query('RESET ROLE');
  }
}
