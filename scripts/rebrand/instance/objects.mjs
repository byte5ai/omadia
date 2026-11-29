/**
 * Postgres objects named after a plugin id: the schema and the two login
 * roles of an archetype plugin, and every object under the reserved prefix
 * `plg_<sanitised id>_` (tables, indexes, sequences, views, constraints,
 * triggers, functions, types), in `public` and in the plugin's schema.
 *
 * All statements are transactional DDL and run in the caller's single
 * transaction, which works behind a transaction pooler: no session state,
 * only `SET LOCAL ROLE` to act as an object's owner.
 */
import {
  IMPLICIT_LABELS, looksDigestShortened, makeObjectName, MAX_IDENTIFIER_LENGTH, newArchetypeDatabaseNames, oldArchetypeDatabaseNames,
} from './names.mjs';
import { PreconditionError } from './report.mjs';
import { mapObjectName, q } from './rows.mjs';

const OLD_ROLE_STEM = 'omadia_plg_';
const NEW_ROLE_STEM = 'idaria_plg_';
const SYSTEM_SCHEMA = `n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast') AND n.nspname !~ '^pg_'`;

/**
 * Derives the role and schema renames. `allIds` is every plugin id the
 * instance knows (also ids that do not change: the role stem changed for
 * every plugin), `mapId(old)` returns the new id or the same.
 */
export async function planSchemasAndRoles(client, kernel, { allIds, mapId }) {
  const schemas = [];
  const roles = [];
  const problems = [];
  const existingRoles = new Set((await client.query(`SELECT rolname FROM pg_roles WHERE rolname LIKE 'omadia\\_plg\\_%' OR rolname LIKE 'idaria\\_plg\\_%'`)).rows.map((r) => r.rolname));
  const plgSchemas = new Set((await client.query(`SELECT nspname FROM pg_namespace WHERE nspname LIKE 'plg\\_%'`)).rows.map((r) => r.nspname));
  const claimedRoles = new Set();
  const claimedSchemas = new Set();

  for (const oldId of [...allIds].sort()) {
    const newId = mapId(oldId);
    const before = oldArchetypeDatabaseNames(kernel, oldId);
    const after = newArchetypeDatabaseNames(kernel, newId);
    if (before.schema !== after.schema && plgSchemas.has(before.schema)) {
      schemas.push({ pluginId: oldId, newPluginId: newId, from: before.schema, to: after.schema });
      claimedSchemas.add(before.schema);
    }
    for (const key of ['runtimeRole', 'migrationRole']) {
      if (existingRoles.has(before[key])) {
        roles.push({ pluginId: oldId, newPluginId: newId, from: before[key], to: after[key] });
        claimedRoles.add(before[key]);
      }
    }
  }
  // Leftovers no known id derives: rename by rule when the name was not
  // shortened with a digest, otherwise the id is needed.
  for (const name of existingRoles) {
    if (!name.startsWith(OLD_ROLE_STEM) || claimedRoles.has(name)) continue;
    const suffix = name.endsWith('_mig') ? '_mig' : name.endsWith('_rt') ? '_rt' : '';
    if (!suffix || looksDigestShortened(name, suffix)) {
      problems.push(`role ${name}: no known plugin id derives it and the name cannot be mapped by rule; pass the plugin id with --plugin-id or --map`);
      continue;
    }
    let rest = name.slice(OLD_ROLE_STEM.length);
    if (rest.startsWith('omadia_')) rest = `idaria_${rest.slice('omadia_'.length)}`;
    roles.push({ pluginId: undefined, from: name, to: `${NEW_ROLE_STEM}${rest}` });
  }
  for (const name of plgSchemas) {
    if (!name.startsWith('plg_omadia_') || claimedSchemas.has(name)) continue;
    if (looksDigestShortened(name)) {
      problems.push(`schema ${name}: no known plugin id derives it and the name was shortened with a digest; pass the plugin id with --plugin-id`);
      continue;
    }
    schemas.push({ pluginId: undefined, from: name, to: `plg_idaria_${name.slice('plg_omadia_'.length)}` });
  }
  for (const r of roles) {
    if (existingRoles.has(r.to)) problems.push(`role ${r.to} already exists; it would be the new name of ${r.from}. If it is a leftover of an idaria boot before the migration and owns nothing: DROP OWNED BY ${q(r.to)}; DROP ROLE ${q(r.to)};`);
  }
  for (const s of schemas) {
    if (plgSchemas.has(s.to)) {
      const n = Number((await client.query(
        `SELECT (SELECT count(*) FROM pg_class c WHERE c.relnamespace = n.oid) + (SELECT count(*) FROM pg_proc p WHERE p.pronamespace = n.oid) AS n
           FROM pg_namespace n WHERE n.nspname = $1`, [s.to])).rows[0].n);
      problems.push(`schema ${s.to} already exists with ${String(n)} object(s); it would be the new name of ${s.from}.${n === 0 ? ` It is empty: DROP SCHEMA ${q(s.to)};` : ' Move or drop its content first.'}`);
    }
  }
  return { schemas, roles, problems };
}

/** Every object under one of the old prefixes, in every non-system schema. */
export async function planPrefixedObjects(client, prefixPairs, schemaRenames) {
  const froms = prefixPairs.map((p) => p.from);
  const renamedSchema = (s) => schemaRenames.find((r) => r.from === s)?.to ?? s;
  const like = `EXISTS (SELECT 1 FROM unnest($1::text[]) pfx WHERE left(NAME, length(pfx)) = pfx)`;
  const rel = await client.query(
    `SELECT n.nspname AS schema, c.relname AS name, c.relkind AS kind, pg_get_userbyid(c.relowner) AS owner
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE ${SYSTEM_SCHEMA} AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f', 'c', 'i', 'I')
        AND ${like.replace('NAME', 'c.relname')}
        AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e')
      ORDER BY 1, 2`,
    [froms],
  );
  const types = await client.query(
    `SELECT n.nspname AS schema, t.typname AS name, t.typtype AS kind, pg_get_userbyid(t.typowner) AS owner
       FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
      WHERE ${SYSTEM_SCHEMA} AND t.typtype IN ('e', 'd', 'r', 'm') AND ${like.replace('NAME', 't.typname')}
      ORDER BY 1, 2`,
    [froms],
  );
  const routines = await client.query(
    `SELECT n.nspname AS schema, p.proname AS name, pg_get_function_identity_arguments(p.oid) AS args,
            p.prokind AS kind, pg_get_userbyid(p.proowner) AS owner
       FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE ${SYSTEM_SCHEMA} AND ${like.replace('NAME', 'p.proname')}
        AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
      ORDER BY 1, 2`,
    [froms],
  );
  const triggers = await client.query(
    `SELECT n.nspname AS schema, c.relname AS table, t.tgname AS name, pg_get_userbyid(c.relowner) AS owner
       FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE ${SYSTEM_SCHEMA} AND NOT t.tgisinternal AND ${like.replace('NAME', 't.tgname')} ORDER BY 1, 2, 3`,
    [froms],
  );
  const constraints = await client.query(
    `SELECT n.nspname AS schema, c.relname AS table, k.conname AS name, k.contype AS kind, pg_get_userbyid(c.relowner) AS owner,
            k.conindid <> 0 AND k.contype IN ('p', 'u', 'x') AS via_index
       FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE ${SYSTEM_SCHEMA} AND ${like.replace('NAME', 'k.conname')} ORDER BY 1, 2, 3`,
    [froms],
  );
  const item = (row, extra = {}) => {
    const to = mapObjectName(row.name, prefixPairs);
    return { ...row, ...extra, schema: renamedSchema(row.schema), to };
  };
  const plan = {
    relations: rel.rows.map((r) => item(r)),
    types: types.rows.map((r) => item(r)),
    routines: routines.rows.map((r) => item(r)),
    triggers: triggers.rows.map((r) => item(r)),
    // A constraint backed by an index is renamed with its index.
    constraints: constraints.rows.filter((r) => !r.via_index).map((r) => item(r)),
  };
  plan.problems = [];
  await applyImplicitNames(client, plan, rel.rows, prefixPairs, renamedSchema);
  plan.relations = plan.relations.filter((r) => r.to !== r.name);
  plan.constraints = plan.constraints.filter((c) => c.to !== c.name);
  const relNames = new Set((await client.query(
    `SELECT n.nspname || '.' || c.relname AS k FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE ${SYSTEM_SCHEMA}`,
  )).rows.map((r) => r.k));
  for (const r of plan.relations) {
    const fromSchema = schemaRenames.find((s) => s.to === r.schema)?.from ?? r.schema;
    if (relNames.has(`${fromSchema}.${r.to}`)) plan.problems.push(`${r.schema}.${r.to} already exists; ${r.name} cannot be renamed onto it`);
  }
  return plan;
}

/**
 * The new name of an IMPLICIT name (one Postgres generated from table,
 * columns and a label), or undefined when `name` is not one. A fresh install
 * of the renamed plugin gets `makeObjectName(<new table>, …)`, which is NOT
 * the old name with its prefix swapped once the table part had to be
 * shortened: Postgres cuts the table and column parts, not the end.
 */
export function implicitTarget(name, oldTable, newTable, columns) {
  const joined = columns.length > 0 ? columns.join('_').slice(0, MAX_IDENTIFIER_LENGTH) : null;
  const name2s = [...new Set([joined, columns[0] ?? null, null])];
  for (const label of IMPLICIT_LABELS) {
    for (const n of ['', '1', '2', '3', '4', '5', '6', '7', '8', '9']) {
      for (const name2 of name2s) {
        if (makeObjectName(oldTable, name2, label + n) === name) return makeObjectName(newTable, name2, label + n);
      }
    }
  }
  return undefined;
}

/**
 * Indexes, constraints and owned sequences of every renamed table: an
 * implicit name gets the name a fresh install would get; an explicit one
 * keeps the prefix rule. A name that is neither (cut to 63 characters inside
 * the old prefix) cannot be decided and stops the run for that plugin.
 */
async function applyImplicitNames(client, plan, relRows, prefixPairs, renamedSchema) {
  const tables = relRows.filter((r) => r.kind === 'r' || r.kind === 'p');
  for (const t of tables) {
    const newTable = mapObjectName(t.name, prefixPairs);
    const deps = await client.query(
      `WITH t AS (SELECT c.oid FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relname = $2)
       SELECT 'i' AS what, ic.relname::text AS name, ic.relkind::text AS kind, pg_get_userbyid(ic.relowner) AS owner,
              ARRAY(SELECT CASE WHEN k.n = 0 THEN 'expr' ELSE a.attname::text END
                      FROM unnest(i.indkey::int2[]) WITH ORDINALITY k(n, o)
                      LEFT JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.n ORDER BY k.o) AS columns
         FROM pg_index i JOIN pg_class ic ON ic.oid = i.indexrelid WHERE i.indrelid = (SELECT oid FROM t)
       UNION ALL
       SELECT 'c', k.conname::text, k.contype::text, pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid = k.conrelid)),
              ARRAY(SELECT a.attname::text FROM unnest(k.conkey) WITH ORDINALITY x(n, o)
                      JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = x.n ORDER BY x.o)
         FROM pg_constraint k WHERE k.conrelid = (SELECT oid FROM t) AND NOT (k.contype IN ('p', 'u', 'x') AND k.conindid <> 0)
       UNION ALL
       SELECT 's', s.relname::text, 'S', pg_get_userbyid(s.relowner), ARRAY[a.attname::text]
         FROM pg_depend d JOIN pg_class s ON s.oid = d.objid AND s.relkind = 'S'
         JOIN pg_attribute a ON a.attrelid = d.refobjid AND a.attnum = d.refobjsubid
        WHERE d.classid = 'pg_class'::regclass AND d.refobjid = (SELECT oid FROM t) AND d.deptype IN ('a', 'i')`,
      [t.schema, t.name],
    );
    const schema = renamedSchema(t.schema);
    for (const d of deps.rows) {
      const implicit = implicitTarget(d.name, t.name, newTable, d.columns);
      const explicit = mapObjectName(d.name, prefixPairs);
      if (implicit === undefined && explicit === undefined) {
        if (d.name.length === MAX_IDENTIFIER_LENGTH && d.name.startsWith('plg_')) {
          plan.problems.push(`${t.schema}.${d.name} (of table ${t.name}): a 63-character name that is neither Postgres' implicit name for its columns nor under the old prefix; cannot tell what a fresh install would call it. Rename it by hand (ALTER INDEX/TABLE … RENAME) and run again`);
        }
        continue;
      }
      const to = implicit ?? explicit;
      const list = d.what === 'c' ? plan.constraints : plan.relations;
      const existing = list.find((o) => o.name === d.name && o.schema === schema);
      if (existing) existing.to = to;
      else if (d.what === 'c') list.push({ schema, table: t.name, name: d.name, kind: d.kind, owner: d.owner, to });
      else list.push({ schema, name: d.name, kind: d.kind, owner: d.owner, to });
    }
  }
}

/** Old -> new spellings for function bodies: exact schema names first, then prefixes. */
export function bodyReplacements(schemaRenames, prefixPairs) {
  return [
    ...schemaRenames.map((s) => ({ from: s.from, to: s.to })).sort((a, b) => b.from.length - a.from.length),
    ...prefixPairs,
  ];
}

export function rewriteBody(text, replacements) {
  let out = text;
  for (const { from, to } of replacements) {
    if (!out.includes(from)) continue;
    // Do not touch a spelling that an earlier (exact) replacement produced.
    out = out.split(from).join(to);
  }
  return out;
}

/** Functions whose body or settings name an old schema or prefix. */
export async function planFunctionBodies(client, replacements) {
  const froms = replacements.map((r) => r.from);
  const res = await client.query(
    `SELECT p.oid::int AS oid, n.nspname AS schema, p.proname AS name, pg_get_userbyid(p.proowner) AS owner
       FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE ${SYSTEM_SCHEMA} AND p.prokind IN ('f', 'p')
        AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
        AND EXISTS (SELECT 1 FROM unnest($1::text[]) f
                     WHERE strpos(p.prosrc, f) > 0 OR strpos(coalesce(array_to_string(p.proconfig, ' '), ''), f) > 0)`,
    [froms],
  );
  return res.rows;
}

/** Privileges the run needs; fails closed with the statement that fixes each. */
export async function assertObjectPrivileges(client, plan) {
  const me = (await client.query(
    `SELECT current_user AS u, current_database() AS db, r.rolsuper AS su, r.rolcreaterole AS cr
       FROM pg_roles r WHERE r.rolname = current_user`,
  )).rows[0];
  if (me.su) return { superuser: true, user: me.u, database: me.db, needsDbCreateGrant: [] };
  const problems = [];
  for (const r of plan.roles) {
    const ok = (await client.query(
      `SELECT $2::bool AND EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.roleid = (SELECT oid FROM pg_roles WHERE rolname = $1)
                AND m.member = (SELECT oid FROM pg_roles WHERE rolname = current_user) AND m.admin_option) AS ok`,
      [r.from, me.cr],
    )).rows[0].ok;
    if (!ok) problems.push(`renaming role ${r.from} needs CREATEROLE and ADMIN OPTION on it for ${me.u}. As a superuser or the role's creator: GRANT ${q(r.from)} TO ${q(me.u)} WITH ADMIN OPTION;`);
  }
  const owners = new Set([
    ...plan.objects.relations, ...plan.objects.types, ...plan.objects.routines, ...plan.objects.triggers,
    ...plan.objects.constraints, ...plan.functions,
  ].map((o) => o.owner));
  const schemaOwners = await client.query(
    `SELECT n.nspname, pg_get_userbyid(n.nspowner) AS owner FROM pg_namespace n WHERE n.nspname = ANY($1::text[])`,
    [plan.schemas.map((s) => s.from)],
  );
  for (const s of schemaOwners.rows) owners.add(s.owner);
  for (const owner of owners) {
    if (owner === me.u) continue;
    const ok = (await client.query(`SELECT pg_has_role(current_user, $1, 'SET') AS ok`, [owner])).rows[0].ok;
    if (!ok) problems.push(`objects owned by ${owner} are renamed as that role; ${me.u} may not SET ROLE to it. GRANT ${q(owner)} TO ${q(me.u)} WITH SET TRUE, INHERIT FALSE;`);
  }
  const needsDbCreateGrant = [];
  for (const s of schemaOwners.rows) {
    if (s.owner === me.u) continue;
    const has = (await client.query(`SELECT has_database_privilege($1, current_database(), 'CREATE') AS ok`, [s.owner])).rows[0].ok;
    if (has) continue;
    needsDbCreateGrant.push(s.owner);
  }
  if (needsDbCreateGrant.length > 0) {
    const grantable = (await client.query(`SELECT has_database_privilege(current_user, current_database(), 'CREATE WITH GRANT OPTION') AS ok`)).rows[0].ok;
    if (!grantable) problems.push(`renaming a schema needs CREATE on database ${me.db} for its owner (${needsDbCreateGrant.join(', ')}); ${me.u} cannot grant it for the transaction. Run the migration as the database owner or a superuser.`);
  }
  if (problems.length > 0) throw new PreconditionError(`missing database privileges; nothing was changed:\n  - ${problems.join('\n  - ')}`);
  return { superuser: false, user: me.u, database: me.db, needsDbCreateGrant };
}

async function asOwner(client, priv, owner, work) {
  if (priv.superuser || owner === priv.user) return work();
  await client.query(`SET LOCAL ROLE ${q(owner)}`);
  const out = await work();
  await client.query('RESET ROLE');
  return out;
}

const REL_KEYWORD = { r: 'TABLE', p: 'TABLE', v: 'VIEW', m: 'MATERIALIZED VIEW', S: 'SEQUENCE', f: 'FOREIGN TABLE', c: 'TYPE', i: 'INDEX', I: 'INDEX' };

/** Executes the object plan. Caller holds the transaction. */
export async function applyObjects(client, plan, priv, reporter) {
  for (const r of plan.roles) {
    reporter.change('db.role', `rename role ${r.from} -> ${r.to}`);
    await client.query(`ALTER ROLE ${q(r.from)} RENAME TO ${q(r.to)}`);
  }
  const roleTo = (name) => plan.roles.find((r) => r.from === name)?.to ?? name;
  for (const s of plan.schemas) {
    const owner = roleTo((await client.query(`SELECT pg_get_userbyid(nspowner) AS o FROM pg_namespace WHERE nspname = $1`, [s.from])).rows[0].o);
    reporter.change('db.schema', `rename schema ${s.from} -> ${s.to}`);
    const grant = !priv.superuser && owner !== priv.user && priv.needsDbCreateGrant.map(roleTo).includes(owner);
    if (grant) await client.query(`GRANT CREATE ON DATABASE ${q(priv.database)} TO ${q(owner)}`);
    await asOwner(client, priv, owner, () => client.query(`ALTER SCHEMA ${q(s.from)} RENAME TO ${q(s.to)}`));
    if (grant) await client.query(`REVOKE CREATE ON DATABASE ${q(priv.database)} FROM ${q(owner)}`);
  }
  const o = plan.objects;
  // Relations first (an index carries its constraint along), then the rest.
  for (const r of o.relations) {
    reporter.change('db.object', `rename ${REL_KEYWORD[r.kind].toLowerCase()} ${r.schema}.${r.name} -> ${r.to}`);
    await asOwner(client, priv, roleTo(r.owner), () =>
      client.query(`ALTER ${REL_KEYWORD[r.kind]} ${q(r.schema)}.${q(r.name)} RENAME TO ${q(r.to)}`),
    );
  }
  const tableTo = (schema, table) => o.relations.find((r) => r.schema === schema && r.name === table)?.to ?? table;
  for (const c of o.constraints) {
    reporter.change('db.object', `rename constraint ${c.name} on ${c.schema}.${tableTo(c.schema, c.table)} -> ${c.to}`);
    await asOwner(client, priv, roleTo(c.owner), () =>
      client.query(`ALTER TABLE ${q(c.schema)}.${q(tableTo(c.schema, c.table))} RENAME CONSTRAINT ${q(c.name)} TO ${q(c.to)}`),
    );
  }
  for (const t of o.triggers) {
    reporter.change('db.object', `rename trigger ${t.name} on ${t.schema}.${tableTo(t.schema, t.table)} -> ${t.to}`);
    await asOwner(client, priv, roleTo(t.owner), () =>
      client.query(`ALTER TRIGGER ${q(t.name)} ON ${q(t.schema)}.${q(tableTo(t.schema, t.table))} RENAME TO ${q(t.to)}`),
    );
  }
  for (const t of o.types) {
    reporter.change('db.object', `rename type ${t.schema}.${t.name} -> ${t.to}`);
    await asOwner(client, priv, roleTo(t.owner), () =>
      client.query(`ALTER ${t.kind === 'd' ? 'DOMAIN' : 'TYPE'} ${q(t.schema)}.${q(t.name)} RENAME TO ${q(t.to)}`),
    );
  }
  for (const f of o.routines) {
    reporter.change('db.object', `rename ${f.kind === 'a' ? 'aggregate' : 'function'} ${f.schema}.${f.name}(${f.args}) -> ${f.to}`);
    await asOwner(client, priv, roleTo(f.owner), () =>
      client.query(`ALTER ${f.kind === 'a' ? 'AGGREGATE' : 'ROUTINE'} ${q(f.schema)}.${q(f.name)}(${f.args}) RENAME TO ${q(f.to)}`),
    );
  }
  // Bodies are text: a body that names an old table would fail at its next call.
  const replacements = bodyReplacements(plan.schemas, plan.prefixPairs);
  const bodies = await planFunctionBodies(client, replacements);
  // A body is validated against the search path of THIS session, not the
  // plugin's; pg_dump restores functions the same way.
  if (bodies.length > 0) await client.query('SET LOCAL check_function_bodies = off');
  for (const fn of bodies) {
    const def = (await client.query('SELECT pg_get_functiondef($1::oid) AS d', [fn.oid])).rows[0].d;
    const next = rewriteBody(def, replacements);
    if (next === def) continue;
    reporter.change('db.function', `recreate ${fn.schema}.${fn.name} with the renamed object names in its body`);
    await asOwner(client, priv, fn.owner, () => client.query(next));
  }
  // The kernel sets the path at boot as well (ensureRole); setting it here
  // means a renamed role's very first session already has it.
  for (const r of plan.roles) {
    const s = r.newPluginId ? plan.schemaOfNewId(r.newPluginId) : undefined;
    if (!s) continue;
    reporter.change('db.role', `set search_path of ${r.to} to ${s}`);
    await client.query(`ALTER ROLE ${q(r.to)} SET search_path = ${q(s)}`);
  }
}

export { MAX_IDENTIFIER_LENGTH };
