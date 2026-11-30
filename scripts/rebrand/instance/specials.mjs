/**
 * Postgres locations that need more than a column rule: the registry list,
 * the plugin-tree owner records in memory, OAuth clients bound to the old
 * client-metadata URL, and the rows this tool reports but never writes.
 */
import { q, readAs } from './rows.mjs';
import { isOldIdSql } from './pluginRows.mjs';

export const OLD_REGISTRY_NAME = 'omadia-public';
export const NEW_REGISTRY_NAME = 'idaria-public';
const OLD_HUB = /^https:\/\/hub\.omadia\.ai(\/?)$/;
const NEW_HUB = 'https://hub.idaria.ai';
export const OLD_CIMD_PATH = '/.well-known/omadia-mcp-client';
const PLUGIN_TREES_PREFIX = '/memories/_plugin-trees/';
export const MCP_OAUTH_NAMESPACES = ['@omadia/mcp-oauth', '@idaria/mcp-oauth'];

async function hasTable(client, table) {
  const r = await client.query('SELECT to_regclass($1) IS NOT NULL AS present', [`public.${table}`]);
  return r.rows[0]?.present === true;
}

async function hasColumn(client, table, column) {
  const r = await client.query(
    'SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass($1) AND attname = $2 AND attnum > 0 AND NOT attisdropped',
    [`public.${table}`, column],
  );
  return (r.rowCount ?? 0) > 0;
}

/** `registry.list`: name `omadia-public` -> `idaria-public`, hub URL to the new domain. */
export async function planRegistryList(client) {
  if (!(await hasTable(client, 'platform_settings'))) return undefined;
  const r = await client.query(`SELECT value::text AS value FROM platform_settings WHERE key = 'registry.list'`);
  if (r.rowCount === 0) return undefined;
  const list = JSON.parse(r.rows[0].value);
  if (!Array.isArray(list)) return undefined;
  let changed = false;
  const renamedTokens = [];
  const names = new Set(list.map((e) => e?.name));
  const next = list.map((entry) => {
    if (!entry || typeof entry !== 'object') return entry;
    let out = entry;
    if (entry.name === OLD_REGISTRY_NAME) {
      if (names.has(NEW_REGISTRY_NAME)) {
        throw new Error(`registry.list holds both '${OLD_REGISTRY_NAME}' and '${NEW_REGISTRY_NAME}'; remove one in the admin UI first`);
      }
      out = { ...out, name: NEW_REGISTRY_NAME };
      if (entry.has_token) renamedTokens.push(OLD_REGISTRY_NAME);
    }
    if (typeof entry.url === 'string' && OLD_HUB.test(entry.url)) out = { ...out, url: NEW_HUB };
    if (out !== entry) changed = true;
    return out;
  });
  return changed ? { value: JSON.stringify(next), renamedTokens } : undefined;
}

export async function applyRegistryList(client, plan, reporter) {
  reporter.change('db.platform_settings', `registry.list: '${OLD_REGISTRY_NAME}' -> '${NEW_REGISTRY_NAME}', hub URL -> ${NEW_HUB}`);
  await client.query(`UPDATE platform_settings SET value = $1::jsonb, updated_at = now() WHERE key = 'registry.list'`, [plan.value]);
}

/** `/memories/_plugin-trees/<tree>.json` content carries `pluginId`. */
export async function planPluginTrees(client, idMap) {
  if (!(await hasTable(client, 'memory_files'))) return [];
  const r = await client.query(
    `SELECT ctid::text AS ctid, virtual_path, content FROM memory_files WHERE left(virtual_path, $2) = $1`,
    [PLUGIN_TREES_PREFIX, PLUGIN_TREES_PREFIX.length],
  );
  const out = [];
  for (const row of r.rows) {
    let parsed;
    try {
      parsed = JSON.parse(row.content);
    } catch {
      continue;
    }
    const next = idMap.rewriteJson(parsed);
    if (next !== parsed) {
      const content = JSON.stringify(next);
      out.push({ ctid: row.ctid, path: row.virtual_path, content, size: Buffer.byteLength(content, 'utf8') });
    }
  }
  return out;
}

export async function applyPluginTrees(client, rows, reporter) {
  for (const row of rows) {
    reporter.change('db.memory_files', `plugin-tree owner record ${row.path}: pluginId renamed`);
    // By path, not ctid: the row pass may already have updated this row.
    const res = await client.query(
      'UPDATE memory_files SET content = $2, size_bytes = $3, updated_at = now() WHERE virtual_path = $1',
      [row.path, row.content, row.size],
    );
    if (res.rowCount !== 1) throw new Error(`memory_files ${row.path}: expected one row, updated ${String(res.rowCount)}`);
  }
}

/**
 * OAuth clients acquired through a Client ID Metadata Document: their
 * client_id IS the old URL (`…/.well-known/omadia-mcp-client`), which the new
 * kernel no longer serves. Tokens issued to that client cannot be refreshed
 * under another client id, so client and tokens go; the operator re-consents.
 */
export async function planCimdClients(client) {
  // CIMD clients exist from core 0032 on (registered_via, client_metadata_url);
  // token issuers from 0031. An older schema has none of them.
  if (!(await hasTable(client, 'mcp_oauth_clients')) || !(await hasColumn(client, 'mcp_oauth_clients', 'client_metadata_url'))) {
    return { clients: [], tokens: [], servers: [] };
  }
  const clients = (
    await client.query(
      `SELECT issuer FROM mcp_oauth_clients
        WHERE registered_via = 'cimd' AND (strpos(client_id, $1) > 0 OR strpos(coalesce(client_metadata_url, ''), $1) > 0)`,
      [OLD_CIMD_PATH],
    )
  ).rows.map((r) => r.issuer);
  if (clients.length === 0 || !(await hasTable(client, 'mcp_oauth_tokens')) || !(await hasColumn(client, 'mcp_oauth_tokens', 'issuer'))) {
    return { clients, tokens: [], servers: [] };
  }
  const tok = await client.query(
    `SELECT t.server_id::text AS server_id, t.user_key, t.access_token_ref, t.refresh_token_ref, s.name AS server_name
       FROM mcp_oauth_tokens t LEFT JOIN mcp_servers s ON s.id = t.server_id
      WHERE t.issuer = ANY($1::text[])`,
    [clients],
  );
  const servers = [...new Set(tok.rows.map((r) => r.server_name ?? r.server_id))].sort();
  return { clients, tokens: tok.rows, servers };
}

export async function applyCimdClients(client, plan, reporter) {
  if (plan.clients.length === 0) return;
  reporter.change(
    'db.mcp_oauth',
    `delete ${String(plan.clients.length)} CIMD client(s) bound to ${OLD_CIMD_PATH} and ${String(plan.tokens.length)} token row(s); servers to re-consent: ${plan.servers.join(', ') || '(none)'}`,
  );
  await client.query('DELETE FROM mcp_oauth_tokens WHERE issuer = ANY($1::text[])', [plan.clients]);
  await client.query(`DELETE FROM mcp_oauth_clients WHERE registered_via = 'cimd' AND issuer = ANY($1::text[])`, [plan.clients]);
}

/** Vault refs of the deleted tokens (names only). */
export function cimdVaultRefs(plan) {
  return plan.tokens.flatMap((t) => [t.access_token_ref, t.refresh_token_ref]).filter((r) => typeof r === 'string' && r.length > 0);
}

/** Rows this tool leaves alone on purpose, with counts for the report. */
export async function reportOnlyRows(client) {
  const out = {};
  if (await hasTable(client, 'dev_repos')) {
    out.devReposOldTriggerLabel = Number(
      (await client.query(`SELECT count(*)::int AS n FROM dev_repos WHERE trigger_label = 'omadia-dev'`)).rows[0].n,
    );
  }
  if (await hasTable(client, 'profile_snapshot')) {
    out.profileSnapshotsWithOldIds = Number(
      (await client.query(`SELECT count(*)::int AS n FROM profile_snapshot WHERE strpos(manifest_yaml, '@omadia/') > 0`)).rows[0].n,
    );
  }
  if (await hasTable(client, 'turn_receipts')) {
    out.turnReceiptsWithOldIds = Number(
      (await client.query(`SELECT count(*)::int AS n FROM turn_receipts WHERE strpos(receipt::text, '@omadia/') > 0 OR strpos(coalesce(session_scope, ''), '@omadia/') > 0 OR strpos(coalesce(channel, ''), '@omadia/') > 0`)).rows[0].n,
    );
  }
  return out;
}

/**
 * Read-only sweep over every text-like column of every non-system schema:
 * where does the old name still occur? One pass per table.
 */
export async function residueScan(client, extraOldIds = []) {
  const cols = await client.query(
    `SELECT n.nspname AS schema, c.relname AS table, a.attname AS column,
            format_type(a.atttypid, NULL) IN ('text', 'character varying') AS scalar
       FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r', 'p') AND a.attnum > 0 AND NOT a.attisdropped
        AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname !~ '^pg_'
        AND (format_type(a.atttypid, NULL) IN ('text', 'character varying', 'jsonb', 'json', 'text[]', 'character varying[]'))
      ORDER BY 1, 2, 3`,
  );
  const byTable = new Map();
  for (const r of cols.rows) {
    const k = `${r.schema}.${r.table}`;
    if (!byTable.has(k)) byTable.set(k, { schema: r.schema, table: r.table, columns: [] });
    byTable.get(k).columns.push(r.column);
    byTable.get(k).scalar = { ...(byTable.get(k).scalar ?? {}), [r.column]: r.scalar };
  }
  const hits = [];
  for (const t of byTable.values()) {
    const exprs = t.columns.flatMap((c, i) => [
      `count(*) FILTER (WHERE strpos(${q(c)}::text, '@omadia/') > 0)::int AS s${String(i)}`,
      `count(*) FILTER (WHERE strpos(lower(${q(c)}::text), 'omadia') > 0)::int AS b${String(i)}`,
      t.scalar[c] ? `count(*) FILTER (WHERE ${isOldIdSql(q(c))})::int AS e${String(i)}` : `0 AS e${String(i)}`,
    ]);
    const res = await readAs(client, t.schema, t.table, () => client.query(`SELECT ${exprs.join(', ')} FROM ${q(t.schema)}.${q(t.table)}`, Object.values(t.scalar).some(Boolean) ? [extraOldIds] : []));
    if (!res) {
      hits.push({ schema: t.schema, table: t.table, column: '*', scopedIdRows: 0, brandRows: 0, unreadable: true });
      continue;
    }
    const row = res.rows[0];
    t.columns.forEach((c, i) => {
      const scoped = row[`s${String(i)}`];
      const brand = row[`b${String(i)}`];
      const exact = row[`e${String(i)}`];
      if (brand > 0 || exact > 0) hits.push({ schema: t.schema, table: t.table, column: c, scopedIdRows: scoped, brandRows: brand, exactIdRows: exact });
    });
  }
  return hits;
}
