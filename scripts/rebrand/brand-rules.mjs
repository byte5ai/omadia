/**
 * Shared rules of the omadia -> idaria rebrand (ADR-0362).
 *
 * Used by `rebrand-idaria.mjs` (the codemod) and by
 * `middleware/scripts/check-no-old-brand.mjs` (the CI gate), so both agree on
 * what the old brand is, how it maps, and what is allowed to keep it.
 * Dependency-free on purpose: the codemod also runs against plugin repos that
 * have no node_modules.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const OLD_BRAND_RE = /omadia/i;
export const DEFAULT_EXCEPTIONS_FILE = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'rebrand-exceptions.json',
);

/** Extensions that are never treated as text, whatever their bytes look like. */
const BINARY_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.ico', '.icns', '.webp', '.bmp', '.tif', '.tiff',
  '.pdf', '.woff', '.woff2', '.ttf', '.otf', '.eot', '.zip', '.gz', '.tgz', '.bz2',
  '.xz', '.7z', '.mp3', '.mp4', '.mov', '.webm', '.wav', '.ogg', '.wasm', '.onnx',
  '.bin', '.db', '.sqlite', '.pyc', '.jar', '.dmg', '.exe', '.dll', '.so', '.dylib',
  '.node', '.der', '.p12', '.pfx', '.keystore',
]);

const IDENT_CHAR = /[A-Za-z0-9_]/;
const IDENT_CONTINUATION = /[A-Z0-9_]/;

/** Converts a glob (`**`, `*`, `?`, `{a,b}`) to an anchored RegExp over `/` paths. */
export function globToRegExp(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        const slash = glob[i + 2] === '/';
        re += slash ? '(?:.*/)?' : '.*';
        i += slash ? 2 : 1;
      } else {
        re += '[^/]*';
      }
    } else if (c === '?') re += '[^/]';
    else if (c === '{') {
      const end = glob.indexOf('}', i);
      re += `(?:${glob.slice(i + 1, end).split(',').map(escapeRe).join('|')})`;
      i = end;
    } else re += escapeRe(c);
  }
  return new RegExp(`^${re}$`);
}

function escapeRe(s) {
  return s.replace(/[.+^${}()|[\]\\]/g, '\\$&');
}

/** Loads and validates the exceptions file. Fails fast on a malformed entry. */
export function loadExceptions(file = DEFAULT_EXCEPTIONS_FILE) {
  const raw = JSON.parse(readFileSync(file, 'utf8'));
  const need = (cond, msg) => {
    if (!cond) throw new Error(`${file}: ${msg}`);
  };
  need(Array.isArray(raw.tokens) && Array.isArray(raw.paths), 'tokens and paths must be arrays');
  for (const e of [...raw.tokens, ...raw.paths, ...(raw.replacements ?? [])]) {
    need(typeof e.reason === 'string' && e.reason.length > 0, `entry without reason: ${JSON.stringify(e)}`);
  }
  for (const p of raw.paths) {
    need(['frozen', 'regenerated'].includes(p.scope), `bad scope in ${p.glob}`);
  }
  return {
    tokens: raw.tokens.map((t) => ({ ...t, re: new RegExp(t.pattern, 'gi') })),
    paths: raw.paths.map((p) => ({ ...p, re: globToRegExp(p.glob) })),
    replacements: raw.replacements ?? [],
    keepMarkers: raw.keepMarkers ?? null,
  };
}

/** The first path rule matching `relPath`, or null. */
export function matchPathRule(exceptions, relPath) {
  return exceptions.paths.find((p) => p.re.test(relPath)) ?? null;
}

/** Old -> new for one occurrence, following ADR-0362's casing rules. */
function mapOccurrence(match, offset, text) {
  if (match === 'OMADIA') return 'IDARIA';
  if (match === 'Omadia') {
    const before = offset > 0 ? text[offset - 1] : '';
    const after = text[offset + match.length] ?? '';
    const inIdentifier = IDENT_CHAR.test(before) || IDENT_CONTINUATION.test(after);
    return inIdentifier ? 'Idaria' : 'idaria';
  }
  // lowercase, and any odd mixed casing: the brand is lowercase.
  return 'idaria';
}

/**
 * Replaces exception tokens by placeholders, applies `fn` to the rest and
 * restores the tokens. Placeholders use U+E000 (private use), which no
 * tracked file is expected to contain; a file that does is refused.
 */
function withTokensMasked(text, exceptions, fn) {
  if (text.includes('')) throw new Error('text contains U+E000, cannot mask safely');
  const saved = [];
  let masked = text;
  for (const t of exceptions.tokens) {
    masked = masked.replace(t.re, (m) => {
      saved.push(m);
      return `${saved.length - 1}`;
    });
  }
  const out = fn(masked);
  return out.replace(/(\d+)/g, (_, i) => saved[Number(i)]);
}

/** Splits text into segments; `keep` segments lie inside keep markers. */
function splitKeepBlocks(text, markers) {
  if (!markers || !text.includes(markers.start)) return [{ keep: false, text }];
  const lines = text.split(/(?<=\n)/);
  const segments = [];
  let inside = false;
  for (const line of lines) {
    if (!inside && line.includes(markers.start)) inside = true;
    const last = segments[segments.length - 1];
    if (last && last.keep === inside) last.text += line;
    else segments.push({ keep: inside, text: line });
    if (inside && line.includes(markers.end)) inside = false;
  }
  return segments;
}

/** Rebrands one text (file content or path). Deterministic and idempotent. */
export function rebrandText(text, exceptions) {
  return splitKeepBlocks(text, exceptions.keepMarkers)
    .map((seg) => (seg.keep ? seg.text : rebrandSegment(seg.text, exceptions)))
    .join('');
}

function rebrandSegment(text, exceptions) {
  let out = text;
  for (const r of exceptions.replacements) out = out.split(r.from).join(r.to);
  return withTokensMasked(out, exceptions, (s) => s.replace(/omadia/gi, mapOccurrence));
}

/** Text with keep blocks and exception tokens removed, for the gate. */
export function stripAllowed(text, exceptions) {
  return splitKeepBlocks(text, exceptions.keepMarkers)
    .map((seg) => (seg.keep ? seg.text.replace(/[^\n]/g, '') : seg.text))
    .join('')
    .split('\n')
    .map((line) => exceptions.tokens.reduce((l, t) => l.replace(t.re, ''), line));
}

/** Decodes a buffer as UTF-8 text, or returns null when it is binary. */
export function decodeText(relPath, buf) {
  if (BINARY_EXTENSIONS.has(path.extname(relPath).toLowerCase())) return null;
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buf);
  } catch {
    return null;
  }
}

/** Tracked regular files (no symlinks, no submodules), sorted. */
export function trackedFiles(repoRoot) {
  const out = execFileSync('git', ['ls-files', '-s', '-z'], {
    cwd: repoRoot,
    maxBuffer: 256 * 1024 * 1024,
  }).toString('utf8');
  return out
    .split('\0')
    .filter(Boolean)
    .map((line) => {
      const [meta, file] = line.split('\t');
      return { mode: meta.split(' ')[0], file };
    })
    .filter((e) => e.mode === '100644' || e.mode === '100755')
    .map((e) => e.file)
    .sort();
}
