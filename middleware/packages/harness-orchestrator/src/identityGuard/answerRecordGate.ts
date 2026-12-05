/**
 * Spec 2042 follow-up — a withheld answer stays out of the agent's memory,
 * and the turn's record says what the identity guard decided.
 *
 * The orchestrator writes a turn's record (session-log row → Knowledge-Graph
 * turn → the next turns' recall) INSIDE its turn, before the answer reaches
 * the identity guard, which wraps it from outside and decides last (on the
 * stream's `done`, after the verifier and the privacy render). A withheld
 * draft was therefore recorded as if it had been said, and every later turn
 * read it back: live, Dark Clippy's blocked draft ("if I introduced myself as
 * … that was wrong") was repeated by every following "wer bist du" turn.
 *
 * The record gate closes that gap without moving the guard: the record writer
 * reports every row it writes to the gate of the running agent turn and holds
 * back what would learn from the answer (fact extraction). Once the guard has
 * decided, it resolves the gate: every recorded row gets the verdict, a
 * withheld answer's row loses its text (the user's message stays), and the
 * held work runs only for an answer that was kept.
 */

import { AsyncLocalStorage } from 'node:async_hooks';

import type { TurnIdentityGuardVerdict } from '@idaria/plugin-api';

import { runGeneratorInStore } from '../generatorInStore.js';
import type { SessionLogEntry } from '../sessionLogger.js';

import type { IdentityRewriteCause, IdentityRewriteCheck } from './identityRewrite.js';

/** What the guard decided about the turn's answer. */
export interface AnswerVerdict {
  readonly kept: boolean;
  /** Absent: the guard checked nothing (a system notice, the verifier's). */
  readonly guard?: TurnIdentityGuardVerdict;
}

/** Rewrites one recorded row with the verdict. Expected not to throw. */
export type RecordedRowAmend = (verdict: AnswerVerdict) => Promise<void>;

/** What a colleague wrote in the turn, in the wording its own model produced (masked). */
export interface ColleagueMessage {
  readonly name: string;
  readonly text: string;
}

export class AnswerRecordGate {
  readonly #rows: RecordedRowAmend[] = [];
  readonly #held: Array<() => void> = [];
  readonly #consulted = new Set<string>();
  readonly #messages: ColleagueMessage[] = [];
  readonly #teamKnowledge: string[] = [];
  #verdict: AnswerVerdict | undefined;
  #rewriteCheck: IdentityRewriteCheck | undefined;
  #rewriteAsked = false;

  /** ADR-0391 — the guard offers the loop a check of its draft (once per turn). */
  offerIdentityRewrite(check: IdentityRewriteCheck): void {
    this.#rewriteCheck = check;
  }

  /**
   * ADR-0391 — the loop's last step before it ends a turn: undefined when the
   * draft may stand (or the turn's one rewrite is used, or no guard offered a
   * check), else why the guard blocked it. A rewrite is granted once; a later
   * call, also from a verifier re-entry of the same turn, gets undefined.
   */
  async identityRewrite(answer: string): Promise<IdentityRewriteCause | undefined> {
    const check = this.#rewriteCheck;
    if (!check || this.#rewriteAsked || this.#verdict) return undefined;
    const cause = await check(answer);
    if (cause) this.#rewriteAsked = true;
    return cause;
  }

  /**
   * ADR-0379 — the agent asked this colleague in the turn. Its answer may talk
   * about the colleague without naming it, so the guard judges all of it.
   */
  noteConsulted(displayName: string): void {
    this.#consulted.add(displayName);
  }

  /**
   * ADR-0387 — a colleague's message the agent could read and may build on
   * (a member of its team). The guard judges the answer against it.
   */
  noteColleagueMessage(displayName: string, text: string): void {
    this.#messages.push({ name: displayName, text });
  }

  /**
   * ADR-0387 item 10 — something the agent kept from what its team read for
   * it and reused in this turn (a note, recalled context), while its basis
   * holds. The guard judges the answer against it: the agent may say what its
   * team reported, and nothing its memory does not hold.
   */
  noteTeamKnowledge(text: string): void {
    if (text.trim().length > 0 && !this.#teamKnowledge.includes(text)) this.#teamKnowledge.push(text);
  }

  /** What the agent reused of its team's earlier reports in this turn, in order. */
  get teamKnowledge(): readonly string[] {
    return [...this.#teamKnowledge];
  }

  /** The readable messages of colleagues in this turn, in order. */
  get colleagueMessages(): readonly ColleagueMessage[] {
    return [...this.#messages];
  }

  /** The colleagues asked so far, by display name. */
  get consulted(): readonly string[] {
    return [...this.#consulted];
  }

  /** A row of this turn was written; it is amended once the guard decides. */
  recorded(amend: RecordedRowAmend): void {
    if (this.#verdict) {
      void amend(this.#verdict);
      return;
    }
    this.#rows.push(amend);
  }

  /** Work that learns from the answer (fact extraction): runs once the answer
   *  is kept, never for a withheld one. */
  whenKept(work: () => void): void {
    if (this.#verdict) {
      if (this.#verdict.kept) work();
      return;
    }
    this.#held.push(work);
  }

  /** The guard's verdict, once: amends every recorded row, releases or drops
   *  the held work. */
  async resolve(verdict: AnswerVerdict): Promise<void> {
    if (this.#verdict) return;
    this.#verdict = verdict;
    const held = this.#held.splice(0);
    if (verdict.kept) for (const work of held) work();
    await Promise.all(this.#rows.splice(0).map((amend) => amend(verdict)));
  }
}

/** The row of a withheld answer: the user's message, no answer (nor its
 *  masked twin, nor a colleague's contribution) for the agent's memory. The notice the user saw is the
 *  channel's: only the user-visible web-chat mirror keeps it. */
export function withoutAnswer(entry: SessionLogEntry, notice?: string): SessionLogEntry {
  // ADR-0390 — what colleagues contributed goes with the answer: a turn whose
  // labels the room may not read keeps nothing a later turn could show.
  const { colleagueContributions: _dropped, ...rest } = entry;
  return {
    ...rest,
    assistantAnswer: '',
    ...(entry.maskedView !== undefined ? { maskedView: { ...entry.maskedView, assistantAnswer: '' } } : {}),
    ...(notice !== undefined ? { transcriptAnswer: notice } : {}),
  };
}

const storage = new AsyncLocalStorage<AnswerRecordGate>();

/** The record gate of the agent turn running here, if a guard opened one. */
export function currentAnswerRecordGate(): AnswerRecordGate | undefined {
  return storage.getStore();
}

/** Runs `fn` with `gate` as the turn's record gate. */
export function runWithAnswerRecordGate<T>(gate: AnswerRecordGate, fn: () => Promise<T>): Promise<T> {
  return storage.run(gate, fn);
}

/** The generator twin of {@link runWithAnswerRecordGate}: every step of the
 *  inner stream runs with `gate` (an async generator resumes in its caller's
 *  context otherwise). */
export function runGeneratorWithAnswerRecordGate<T>(
  gate: AnswerRecordGate,
  make: () => AsyncIterable<T>,
): AsyncGenerator<T> {
  return runGeneratorInStore(storage, gate, make);
}
