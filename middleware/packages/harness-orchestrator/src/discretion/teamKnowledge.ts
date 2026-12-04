/**
 * ADR-0387 item 9 — what a lead remembers of its team's figures lives only as
 * long as its basis: a source label marked `viaTeam` names a system the agent
 * did not hold when a member of its team read it. Reusing anything that keeps
 * such a label (a recalled turn, a memorable, a plan, a process, a note) needs
 * the agent to reach that system now, itself or through a direct member.
 *
 * Nothing is deleted and nothing is rewritten: the labels stay, the decision
 * is taken per reuse, so the knowledge is usable again when the basis returns.
 * The people egress (`flowRule.ts`) holds the same rule as the net for every
 * path that brings such a label into a turn without asking here first.
 */

import type { DiscretionLabel, LabelSet } from './labels.js';
import type { DiscretionPort, LabelSubjectKind } from './port.js';
import { currentDiscretion, type DiscretionTurnState } from './turnLabels.js';

/** The systems of `labels` that were read through a team and are not in `reachable`. */
export function unreachableTeamSources(
  labels: LabelSet | readonly DiscretionLabel[],
  reachable: ReadonlySet<string>,
): string[] {
  const list = Array.isArray(labels) ? (labels as readonly DiscretionLabel[]) : (labels as LabelSet).labels;
  return list.flatMap((label) =>
    label.kind === 'source' && label.viaTeam === true && !reachable.has(label.system) ? [label.system] : [],
  );
}

export function hasTeamSource(labels: LabelSet): boolean {
  return labels.labels.some((label) => label.kind === 'source' && label.viaTeam === true);
}

/**
 * Has the basis of `labels` gone for the turn's agent? The team is looked up
 * only when a label asks for it, and at most once per turn. A failed lookup
 * reaches nothing (fail closed).
 */
export async function teamBasisGone(state: DiscretionTurnState, labels: LabelSet): Promise<boolean> {
  if (!hasTeamSource(labels)) return false;
  const reachable = await state.resolveReachableSystems().catch((): ReadonlySet<string> => new Set<string>());
  return unreachableTeamSources(labels, reachable).length > 0;
}

/**
 * The subjects among `ids` the active turn must not reuse, because the basis
 * of what they keep is gone. Marks the turn (`teamKnowledgeLeftOut`) so its
 * model can be told. Outside a labelled turn: none. A failed label lookup
 * leaves out nothing here: `labelTurnWithSubjects` then labels the turn
 * unreadable, as before.
 */
export async function subjectsWithoutTeamBasis(
  port: DiscretionPort | undefined,
  kind: LabelSubjectKind,
  ids: readonly string[],
): Promise<ReadonlySet<string>> {
  const state = currentDiscretion();
  const out = new Set<string>();
  if (!port || !state || ids.length === 0) return out;
  let found: ReadonlyMap<string, LabelSet>;
  try {
    found = await port.labelsOf(kind, ids);
  } catch {
    return out;
  }
  for (const [id, labels] of found) {
    if (await teamBasisGone(state, labels)) out.add(id);
  }
  if (out.size > 0) state.teamKnowledgeLeftOut = true;
  return out;
}

/** What the model is told when something was left out; names no colleague and no system. */
export const TEAM_KNOWLEDGE_LEFT_OUT_NOTICE =
  'Note from the harness: something you remembered rests on what a colleague of your team looked up for you, ' +
  'and right now you cannot ask anyone in your team about it. It was left out of your context. If the user asks ' +
  'for it, say plainly that you cannot ask anyone in your team about this at the moment. Do not state or estimate ' +
  'the figures from memory, and do not say who would have known.';

/** Thrown by a note read whose basis is gone; the memory tool shows the message to the model. */
export class TeamKnowledgeUnavailableError extends Error {
  constructor() {
    super(
      'this note rests on what a colleague of your team looked up for you, and right now you cannot ask anyone in ' +
        'your team about it, so it cannot be read or edited at the moment. Tell the user so if they ask for it; do ' +
        'not state the figures from memory.',
    );
    this.name = 'TeamKnowledgeUnavailableError';
  }
}
