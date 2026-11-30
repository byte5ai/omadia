/**
 * The id mapping of the rename (ADR-0362): every `@omadia/<name>` becomes
 * `@idaria/<name>`, plus explicit pairs from `--map old=new`.
 *
 * Only ids are rewritten, never free text:
 *  - `mapId` rewrites a value that IS an id, nothing else;
 *  - `mapTokens` rewrites ids embedded in a structured value (a scope
 *    `@omadia/channel-api::c1`, a template id `plugin:@omadia/x:t`, a path);
 *  - `rewriteJson` applies `mapTokens` to JSON keys and string values that
 *    are identifier-shaped (no whitespace). A sentence that mentions an id
 *    has whitespace and is left alone.
 */

export const OLD_SCOPE = '@omadia/';
export const NEW_SCOPE = '@idaria/';
const ID_BODY = '[a-z0-9][a-z0-9._~-]*';
const SCOPED_ID_RE = new RegExp(`^@omadia/${ID_BODY}$`);
const PLAIN_ID_RE = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/;
/** An id char: what may stand right before or after an embedded id without
 *  making it part of a longer token. */
const ID_CHAR = '[A-Za-z0-9._~@-]';

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
}

/** Parses `--map old=new` values. Both sides must be plugin ids. */
export function parseMapPairs(values) {
  const pairs = new Map();
  for (const raw of values) {
    const at = raw.indexOf('=');
    const from = at > 0 ? raw.slice(0, at).trim() : '';
    const to = at > 0 ? raw.slice(at + 1).trim() : '';
    if (!PLAIN_ID_RE.test(from) || !PLAIN_ID_RE.test(to)) {
      throw new Error(`--map '${raw}': expected <old plugin id>=<new plugin id>, both lowercase ids`);
    }
    if (from === to) throw new Error(`--map '${raw}': old and new id are the same`);
    if (from.startsWith(NEW_SCOPE)) throw new Error(`--map '${raw}': the old id is already an ${NEW_SCOPE} id`);
    if (pairs.has(from) && pairs.get(from) !== to) throw new Error(`--map '${raw}': '${from}' is mapped twice`);
    pairs.set(from, to);
  }
  return pairs;
}

/**
 * Builds the mapper. `extra` is the Map from {@link parseMapPairs}; an extra
 * pair wins over the scope rule for the same old id.
 */
export function createIdMap(extra = new Map()) {
  const extraRes = [...extra.entries()]
    .sort((a, b) => b[0].length - a[0].length)
    .map(([from, to]) => ({
      from,
      to,
      re: new RegExp(`(?<!${ID_CHAR})${escapeRe(from)}(?!${ID_CHAR})`, 'g'),
    }));
  const scopedRe = new RegExp(`(?<![A-Za-z0-9_@-])@omadia/(?=[a-z0-9])`, 'g');

  /** The new id for a value that is an old id; undefined when it is not one. */
  function mapId(value) {
    if (typeof value !== 'string') return undefined;
    if (extra.has(value)) return extra.get(value);
    if (SCOPED_ID_RE.test(value)) return NEW_SCOPE + value.slice(OLD_SCOPE.length);
    return undefined;
  }

  /** The value with every embedded old id replaced. */
  function mapTokens(value) {
    if (typeof value !== 'string') return value;
    let out = value;
    for (const { re, from, to } of extraRes) {
      if (out.includes(from)) out = out.replace(re, to);
    }
    if (out.includes(OLD_SCOPE)) out = out.replace(scopedRe, NEW_SCOPE);
    return out;
  }

  /** Whether a JSON string may carry an id: no whitespace (ids, keys, paths). */
  function isIdentifierShaped(s) {
    return s.length > 0 && !/\s/.test(s);
  }

  /**
   * Rewrites a parsed JSON value. `renameKeys` maps exact key names to new
   * ones (e.g. a brand-named key). Returns the same reference when nothing
   * changed, so callers can compare cheaply.
   */
  function rewriteJson(value, renameKeys = {}) {
    if (typeof value === 'string') {
      return isIdentifierShaped(value) ? mapTokens(value) : value;
    }
    if (Array.isArray(value)) {
      let changed = false;
      const out = value.map((v) => {
        const n = rewriteJson(v, renameKeys);
        if (n !== v) changed = true;
        return n;
      });
      return changed ? out : value;
    }
    if (value && typeof value === 'object') {
      let changed = false;
      const out = {};
      for (const [k, v] of Object.entries(value)) {
        const renamed = Object.prototype.hasOwnProperty.call(renameKeys, k) ? renameKeys[k] : k;
        const nk = isIdentifierShaped(renamed) ? mapTokens(renamed) : renamed;
        const nv = rewriteJson(v, renameKeys);
        if (nk !== k || nv !== v) changed = true;
        if (Object.prototype.hasOwnProperty.call(out, nk)) {
          throw new Error(`JSON key '${k}' would collide with existing key '${nk}' after the rename`);
        }
        out[nk] = nv;
      }
      return changed ? out : value;
    }
    return value;
  }

  /** Every old id the mapper knows explicitly (extra pairs). */
  function extraOldIds() {
    return [...extra.keys()];
  }

  /** Whether any embedded old id is left in `value` (verification). */
  function hasOldToken(value) {
    return typeof value === 'string' && mapTokens(value) !== value;
  }

  return { mapId, mapTokens, rewriteJson, extraOldIds, hasOldToken, extra };
}

/**
 * The scope sanitiser of the session logger (`sanitizeScope` in
 * harness-orchestrator/src/sessionLogger.ts, not exported there): the first
 * path segment of `/memories/sessions/<scope>/`. Only the leading part that
 * comes from the plugin id matters here, and the rule maps an id prefix
 * `@omadia/x::` to `omadia-x-`.
 */
export function sanitizedSessionPrefix(pluginId) {
  return `${pluginId}::`
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .replace(/^-+/g, '')
    .toLowerCase();
}
