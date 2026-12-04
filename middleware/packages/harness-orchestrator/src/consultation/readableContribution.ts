/**
 * ADR-0387 — a team member's answer on its way to the lead's model.
 *
 * The text is the member's answer as the member's own model wrote it, so it
 * never held a value the member's shield kept from that model. The lead's
 * shield still runs its free-text detectors over it (`redactToolErrorText`:
 * the identity types of the regex baseline, the operator deny-list, the
 * optional name detector) and replaces every span irreversibly with
 * `[masked:<type>]`: figures and statements stay readable, and no pseudonym
 * of the member's turn can come back out of the lead's answer as if it were a
 * real value.
 *
 * Fail closed: `undefined` whenever the shield cannot vouch for the text (too
 * long to check, a provider without the redactor, a check that ran degraded,
 * a failed or malformed answer). The caller then interns the text whole, as for any contribution.
 */

import type { PrivacyTurnHandle } from '../privacyHandle.js';

/**
 * Longest contribution that is redacted. The regex baseline is superlinear on
 * long unbroken runs (see `MAX_REDACTABLE_TOOL_ERROR_CHARS`); an answer worth
 * building on fits well below this.
 */
export const MAX_READABLE_CONTRIBUTION_CHARS = 12_000;

export async function redactReadableContribution(
  privacy: Pick<PrivacyTurnHandle, 'redactToolErrorText'>,
  toolName: string,
  text: string,
): Promise<string | undefined> {
  if (text.length > MAX_READABLE_CONTRIBUTION_CHARS) return undefined;
  if (typeof privacy.redactToolErrorText !== 'function') return undefined;
  try {
    const redacted = await privacy.redactToolErrorText({ toolName, text });
    if (redacted?.outcome !== 'redacted') return undefined;
    // A check that ran without one of its detectors vouches for nothing.
    if (redacted.degraded !== false) return undefined;
    const body = (redacted as { readonly text: unknown }).text;
    return typeof body === 'string' && body.trim() !== '' ? body : undefined;
  } catch (err) {
    console.warn(
      `[orchestrator.dispatchTool:${toolName}] readable contribution could not be redacted (${err instanceof Error ? err.name : 'unknown'}) — interned whole instead`,
    );
    return undefined;
  }
}
