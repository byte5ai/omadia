// ADR-0377 — the area ("Bereich") of an agent: free text that groups the
// workforce in the operator UI's org chart. Ordering only: nothing at run
// time reads it (no routing, no rights, no prompt content, no availability).
//
// The one normalisation every writer applies before the value is stored; the
// column's CHECK (migration 0129) holds the same rules with Postgres' notion
// of whitespace.

import { z } from 'zod';

/** At most this many characters (code points), after trimming. */
export const AGENT_AREA_MAX_LENGTH = 60;

/** Longest raw input accepted before trimming, so whitespace padding never
 *  turns a valid value into a 400 while a pasted page still does. */
const RAW_MAX_LENGTH = 1_000;

const CONTROL_CHARACTER = /\p{Cc}/u;

/**
 * The stored form of an area: trimmed, inner whitespace collapsed to one
 * space; blank is `null` (no area). Throws on control characters or more
 * than {@link AGENT_AREA_MAX_LENGTH} characters.
 */
export function normalizeAgentArea(raw: string | null): string | null {
  if (raw === null) return null;
  const area = raw.trim().replace(/\s+/gu, ' ');
  if (area.length === 0) return null;
  if (CONTROL_CHARACTER.test(area)) throw new Error('area must not contain control characters');
  if ([...area].length > AGENT_AREA_MAX_LENGTH) {
    throw new Error(`area must be at most ${String(AGENT_AREA_MAX_LENGTH)} characters`);
  }
  return area;
}

/** `area` in a request body: a string or `null`, normalised; errors are a 400. */
export const AgentAreaField = z
  .string()
  .max(RAW_MAX_LENGTH)
  .nullable()
  .transform((raw, ctx) => {
    try {
      return normalizeAgentArea(raw);
    } catch (err) {
      ctx.addIssue({ code: 'custom', message: err instanceof Error ? err.message : String(err) });
      return z.NEVER;
    }
  });
