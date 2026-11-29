/**
 * Database names of a plugin, under the OLD and the NEW rule.
 *
 * New names come from the kernel itself (`archetypeDatabaseNames`,
 * middleware/src/platform/archetypeDatabase.ts). Old names cannot: the rename
 * changed the role stem (`omadia_plg_` -> `idaria_plg_`) and the HMAC key that
 * shortens names longer than 63 characters (`omadia-identifier` ->
 * `idaria-identifier`). The old rule is therefore spelled out here, copied
 * from the kernel as it was before the rename (commit f35435669,
 * archetypeDatabase.ts lines 157-175). `sanitizedPluginPrefix` did not change
 * and is the kernel's.
 */
import { createHmac } from 'node:crypto';

const MAX_IDENTIFIER_LENGTH = 63;
const OLD_ROLE_STEM = 'omadia_plg_';
const OLD_DIGEST_KEY = 'omadia-identifier';

/** The pre-rename `fitIdentifier`. */
export function fitIdentifierOld(stem, suffix) {
  if (stem.length + suffix.length <= MAX_IDENTIFIER_LENGTH) return `${stem}${suffix}`;
  const digest = createHmac('sha256', OLD_DIGEST_KEY).update(stem).digest('hex').slice(0, 8);
  const room = MAX_IDENTIFIER_LENGTH - suffix.length - digest.length - 1;
  return `${stem.slice(0, room)}_${digest}${suffix}`;
}

/** The pre-rename `archetypeDatabaseNames`, for an old plugin id. */
export function oldArchetypeDatabaseNames(kernel, pluginId) {
  const folded = kernel.sanitizedPluginPrefix(pluginId);
  const ns = kernel.PLUGIN_LEDGER_NAMESPACE;
  return {
    schema: fitIdentifierOld(`${ns}${folded}`, ''),
    runtimeRole: fitIdentifierOld(`${OLD_ROLE_STEM}${folded}`, '_rt'),
    migrationRole: fitIdentifierOld(`${OLD_ROLE_STEM}${folded}`, '_mig'),
    tablePrefix: `${ns}${folded}_`,
  };
}

/** The kernel's names for a new plugin id. */
export function newArchetypeDatabaseNames(kernel, pluginId) {
  return kernel.archetypeDatabaseNames(pluginId);
}

/** Old -> new object-name prefix for one id pair (`plg_omadia_x_` -> `plg_idaria_x_`). */
export function tablePrefixPair(kernel, oldId, newId) {
  return {
    from: oldArchetypeDatabaseNames(kernel, oldId).tablePrefix,
    to: newArchetypeDatabaseNames(kernel, newId).tablePrefix,
  };
}

/** A name the old rule shortened with a digest: exactly 63 chars, `_<8 hex>` before the suffix. */
export function looksDigestShortened(name, suffix = '') {
  if (name.length !== MAX_IDENTIFIER_LENGTH) return false;
  const body = suffix ? name.slice(0, -suffix.length) : name;
  return /_[0-9a-f]{8}$/.test(body);
}

export const OLD_OBJECT_PREFIX = 'plg_omadia_';
export const NEW_OBJECT_PREFIX = 'plg_idaria_';
export const OLD_ROLE_PREFIX = `${OLD_ROLE_STEM}omadia_`;
export { MAX_IDENTIFIER_LENGTH };

/**
 * Postgres' `makeObjectName` (src/backend/commands/indexcmds.c): the name it
 * generates for an implicit index, constraint or sequence, `name1_name2_label`,
 * shortening the longer of name1/name2 one character at a time until the
 * result fits 63 bytes. Object names here are ASCII, so bytes = characters.
 */
export function makeObjectName(name1, name2, label) {
  let n1 = name1.length;
  let n2 = name2 ? name2.length : 0;
  let overhead = 0;
  if (label) overhead += label.length + 1;
  if (name2) overhead += 1;
  const avail = MAX_IDENTIFIER_LENGTH - overhead;
  while (n1 + n2 > avail) {
    if (n1 > n2) n1 -= 1;
    else n2 -= 1;
  }
  return `${name1.slice(0, n1)}${name2 ? `_${name2.slice(0, n2)}` : ''}${label ? `_${label}` : ''}`;
}

/** Labels Postgres appends to implicit names (index, constraint, sequence). */
export const IMPLICIT_LABELS = Object.freeze(['pkey', 'key', 'fkey', 'check', 'excl', 'idx', 'seq']);
