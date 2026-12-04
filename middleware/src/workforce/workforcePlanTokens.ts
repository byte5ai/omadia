// What a confirmation of the operator is bound to. A plan a model wrote keeps
// the operator's confirmations of the draft (`sanitizeModelPlan`), so a
// confirmation must not be a bare name ("this step", "this field"): a later
// answer of the model could put something else under it. A token names the
// thing and a digest of exactly what the operator saw. Changed content has
// another token, and the confirmation no longer applies.

import { createHash } from 'node:crypto';

const DIGEST_CHARS = 24;

/** JSON with the keys of every object in order, so equal content is equal text. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (typeof value === 'object' && value !== null) {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonical(entry)}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

/** `<name>#<digest of content>`: the name says what, the digest says exactly which. */
export function confirmationToken(name: string, content: unknown): string {
  const digest = createHash('sha256').update(canonical(content)).digest('hex').slice(0, DIGEST_CHARS);
  return `${name}#${digest}`;
}
