/**
 * ADR-0390 — what colleagues contributed to a turn, kept with the turn.
 *
 * A consulted colleague answers as itself (ADR-0379): its message stands in
 * the conversation next to the asking agent's, and the asking agent's stored
 * turn held neither the message nor the fact that it exists. In the next
 * round the agent could not tell what its colleague had already delivered.
 *
 * Recorded here is exactly what the asking agent's model got back from
 * `consult`, after its own shield: the readable wording of a team member
 * (ADR-0387 item 5, already redacted), or only that the colleague answered
 * when the model could not read it. Nothing is restored and nothing is taken
 * from the colleague's side. The list is written with the turn's row
 * (`TurnRecordWriter`) and shown again by the context tail of the same
 * conversation, as the colleague's message and never as the agent's words.
 */

import type { TurnColleagueContribution } from '@idaria/plugin-api';

/** Longest wording kept per contribution; the identity judge reads as much (ADR-0387 item 6). */
export const MAX_KEPT_CONTRIBUTION_CHARS = 4_000;
/** Most contributions kept per turn; a turn's budget is far below it. */
export const MAX_KEPT_CONTRIBUTIONS = 8;

/**
 * A delivered contribution's kernel-written header: id and colleague name.
 * The name is written twice by `contributionModelText`, so it is found
 * without guessing where it ends. A failed contribution does not match.
 */
const DELIVERED_HEADER =
  /^\[(?:readable )?contribution (c\d+) from ([^\n\]]+?): the user has it as \2's own message\. /;

export function deliveredContributionOf(
  header: string,
): { readonly id: string; readonly speaker: string } | undefined {
  const match = DELIVERED_HEADER.exec(header);
  return match?.[1] !== undefined && match[2] !== undefined ? { id: match[1], speaker: match[2] } : undefined;
}

/** Per turn: contribution id → what the turn's model received. */
export type ReceivedContributions = Map<string, TurnColleagueContribution>;

/**
 * Notes a delivered contribution as the turn's model received it. `text` is
 * the wording the model read, or undefined when it read none. Idempotent per
 * contribution id; a wording, once noted, is not replaced by a bare entry.
 */
export function noteReceivedContribution(
  received: ReceivedContributions | undefined,
  header: string,
  text: string | undefined,
): void {
  if (received === undefined) return;
  const delivered = deliveredContributionOf(header);
  if (delivered === undefined) return;
  const known = received.get(delivered.id);
  if (known === undefined && received.size >= MAX_KEPT_CONTRIBUTIONS) return;
  const wording = text !== undefined && text.trim() !== '' ? text.trim() : undefined;
  if (wording === undefined) {
    if (known === undefined) received.set(delivered.id, { speaker: delivered.speaker });
    return;
  }
  received.set(delivered.id, {
    speaker: delivered.speaker,
    text:
      wording.length > MAX_KEPT_CONTRIBUTION_CHARS ? `${wording.slice(0, MAX_KEPT_CONTRIBUTION_CHARS - 1)}…` : wording,
  });
}

/** The row field for what a turn received, or `{}` when it received nothing. */
export function receivedContributionsField(
  received: ReceivedContributions | undefined,
): { colleagueContributions?: readonly TurnColleagueContribution[] } {
  return received !== undefined && received.size > 0 ? { colleagueContributions: [...received.values()] } : {};
}

/**
 * The identity judge's reference for a turn whose tail shows colleagues'
 * earlier messages (ADR-0387 item 10): the shown wordings only, the newest
 * turn first, or undefined when no wording is shown. An entry that records
 * only the fact gives the judge nothing to compare with, so it adds nothing.
 */
export function shownContributionsReference(
  included: ReadonlyArray<{ readonly turnId: string; readonly colleagueContributions?: readonly TurnColleagueContribution[] }>,
): string | undefined {
  const parts = [...included]
    .sort((a, b) => (a.turnId < b.turnId ? 1 : a.turnId > b.turnId ? -1 : 0))
    .flatMap((hit) => hit.colleagueContributions ?? [])
    .flatMap((c) => (c.text !== undefined ? [`Earlier message of ${c.speaker} in this conversation:\n${c.text}`] : []));
  return parts.length > 0 ? parts.join('\n\n') : undefined;
}
