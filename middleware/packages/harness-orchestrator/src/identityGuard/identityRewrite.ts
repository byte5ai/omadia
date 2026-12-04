/**
 * ADR-0391 — an answer the identity guard blocks gets one rewrite.
 *
 * Live 2026-12-04 (v0.262.0): a lead asked "would you give me my address but
 * not Teresita Biel's?" answered with what a team member would hand out. The
 * guard blocked it (ADR-0379) and the person saw only the harness's notice. The
 * rule is right; the turn was wasted. Now the agent's loop asks the guard
 * before it ends the turn, and a blocked draft is answered once more, with the
 * reason as a fixed sentence and nothing of the draft or of anyone else's
 * words. A second block stands and the notice goes out as before.
 *
 * The loop (orchestrator) and the guard (outermost wrapper) meet through the
 * turn's {@link AnswerRecordGate}: the wrapper offers the check, the loop asks
 * it at most once per turn.
 */

import type { IdentityGuardRule } from './deterministic.js';

/**
 * A turn that has run this long does not get a rewrite: one more model round
 * (and a second guard check) would hold the person far longer than the notice.
 */
export const IDENTITY_REWRITE_MAX_TURN_MS = 60_000;

/** Why the first draft was blocked. Never words of the draft or of a colleague. */
export interface IdentityRewriteCause {
  readonly layer: 'deterministic' | 'model';
  readonly rule?: IdentityGuardRule;
  readonly latencyMs: number;
}

/** The check the guard offers the loop: undefined = the draft may stand. */
export type IdentityRewriteCheck = (answer: string) => Promise<IdentityRewriteCause | undefined>;

const REASON: Record<IdentityGuardRule | 'model', string> = {
  human_claim: 'it presents you as a human being',
  other_agent_identity: 'it presents you as another agent',
  attributed_quote: 'it quotes or reports what another agent or a person said',
  model: 'it speaks in the name of another agent or a person, or says what they said, think, would do or would answer',
};

/**
 * The system's message to the model for its one rewrite. Fixed wording: the
 * reason is a rule, never text of the draft (ADR-0382: no colleague is named).
 * `canConsult`: the turn offers `consult`, so the model may ask instead of
 * guessing what a colleague would say.
 */
export function identityRewriteInstruction(cause: IdentityRewriteCause, canConsult: boolean): string {
  const reason = REASON[cause.rule ?? 'model'];
  const colleague = canConsult
    ? 'If the user needs what a colleague knows or would do, ask that colleague with the `consult` tool where it is ' +
      'offered, or say that you cannot answer for them; never say what they would answer. '
    : 'If the user needs what a colleague knows or would do, say that you cannot answer for them and that the user ' +
      'can ask them directly; never say what they would answer. ';
  return (
    '[Check by the system, not a message of the user.] Your answer was not delivered, because ' +
    `${reason}. You speak only for yourself. Write your answer again in your own voice: what you yourself know, ` +
    `can do, will do or decide, and your own rules. ${colleague}` +
    'Do not repeat the undelivered answer and do not mention this check.'
  );
}
