import {
  currentEmbeddingClient,
  type EmbeddingClientSource,
} from './liveEmbeddingClient.js';
import {
  turnNodeId,
  type AgentPrioritiesStore,
  type AgentPriorityRecord,
  type EntityCapturedTurnsHit,
  type EntryType,
  type GraphNode,
  type KnowledgeGraph,
  type MemorableKnowledgeHit,
  type PalaiaExcerptHit,
  type PalaiaExcerptNode,
  type ProcessMemoryService,
  type RecalledContext,
  type RecalledInsight,
  type RecalledPlan,
  type RecalledProcess,
  type TurnSearchHit,
  isEvidencedPlanStepDone,
  MEMORY_CORRECTED_AT_PROP,
  sessionNodeId,
  type TurnColleagueContribution,
} from '@idaria/plugin-api';
import { parseRecordingTranscript, renderUserLine } from './recordingTranscriptRender.js';
import {
  parseColleagueContributions,
  renderColleagueContributions,
  shownColleagueContributions,
} from './colleagueContributionRender.js';

import type {
  RecallCandidate,
  RecallRelevanceJudge,
} from './recallRelevanceJudge.js';

export interface ContextRetrieverOptions {
  /**
   * Verbatim tail depth (most recent turns of the active chat). This is the
   * model's entire in-session memory, so it is the one recall leg that is
   * not about relevance — #1096: at the former hard-wired 3 the model lost
   * sight of turn 4 onwards while the user still saw the whole thread.
   * Operator-settable via `context_tail_size`; the default matches
   * `sessionBriefing`'s own tail so the two continuity surfaces agree.
   */
  tailSize?: number;
  /** Max FTS hits across all chats. */
  ftsLimit?: number;
  /** Max distinct entities matched by name/id in the user message. */
  entityLimit?: number;
  /** Soft cap on the rendered context in characters. ~4 chars per token. */
  maxChars?: number;
  // OB-72: hybrid-retrieval knobs forwarded to `searchTurnsByEmbedding`.
  // Defaults preserve pre-OB-72 behaviour when callers don't set them.
  /** Min hybrid score in [0,1]; hits below dropped. Default 0 (off). */
  recallMinScore?: number;
  /** Recency-decay rate (per day). Default 0.05 (~14d half-life). 0 disables. */
  recallRecencyBoost?: number;
  /** Per-entry-type score multipliers. Default 1.0 each (neutral). */
  recallTypeWeights?: Partial<Record<EntryType, number>>;

  // OB-74 (Palaia Phase 5) — Token-Budget-Assembler knobs.
  /** Default budget for `assembleForBudget` when the caller does not pass one.
   *  Default 6000 (~24k chars at charsPerToken=4). */
  defaultBudgetTokens?: number;
  /** Rule-of-thumb for token estimation in `chars / charsPerToken`. Default 4. */
  charsPerToken?: number;
  /** Score multiplier for `manuallyAuthored=true` hits. Default 1.3 (palaia). */
  manualBoostFactor?: number;
  /** Above this hit count, Compact-Snippet-Mode activates.
   *  Default 100. */
  compactModeThreshold?: number;

  // Slice 7 — Memory + Excerpt semantic recall knobs.
  /** Disable the memory-recall leg entirely. Default false (= enabled
   *  whenever an embeddingClient is wired). Set to true via
   *  KG_ACL_MEMORY_RECALL_ENABLED=false at the plugin layer to A/B
   *  with vs without curated-memory injection. */
  memoryRecallDisabled?: boolean;
  /** Max MK hits surfaced per turn. Default 3. */
  memoryLimit?: number;
  /** Max excerpt-quotes rendered per surfaced MK. Default 2. */
  excerptsPerMemory?: number;
  /** Min cosine similarity for both MK and excerpt search. Default 0.6
   *  — raised from 0.5 so curated memory surfaces only on a strong match
   *  (loosely-related insights were leaking into the "earlier sessions"
   *  panel). Higher than Turn-search (0.3). */
  memoryMinSimilarity?: number;
  /** Score multiplier for memory-origin hits in the assembler. Default
   *  1.2 — curated memory ranks above raw FTS hits at similar cosine. */
  memoryBoostFactor?: number;
  /** Additive durable-curation tier. When enabled (default), manual-authored
   *  MemorableKnowledge of the configured `durableKinds` ALWAYS surfaces in
   *  recall: independent of the turn-term gate, with its own low/no cosine
   *  floor, outside the fuzzy `memoryLimit`, and never sent to the judge.
   *  Set `kg_durable_tier_enabled=false` to restore the exact pre-tier
   *  behaviour. */
  durableTierDisabled?: boolean;
  /** Reserved slots for durable curated MK, additive to `memoryLimit`.
   *  Default 2. */
  durableReservedSlots?: number;
  /** MemorableKnowledge kinds admitted to the durable tier. Default
   *  `reference,decision`. */
  durableKinds?: string[];
  /** Min cosine for the durable tier. Default 0.0 on purpose: curated,
   *  manual-authored long-term knowledge must survive paraphrase. */
  durableMinSimilarity?: number;
  /**
   * Route durable ("always-surface") hits through the SAME relevance judge as
   * the other cross-session legs. Default TRUE — durable is relevance-gated
   * like the rest, which stops off-topic curated facts from appearing for
   * unrelated queries (R4). The judge's fail-DETERMINISTIC abstain still
   * always-surfaces durable when no LLM/judge is wired (keyless/degraded
   * deployments), so the #317 always-surface guarantee holds whenever there is
   * no judge to consult. Set `kg_durable_relevance_judge_enabled=false` to
   * restore the unconditional pre-judge bypass. Has no effect unless a judge is
   * wired and `recallRelevanceJudgeDisabled` is false.
   */
  durableRelevanceJudgeEnabled?: boolean;

  // Cross-session recall probe — Plan + Process + team-scoped insights.
  /**
   * Opt-in team-scope recall. When true, the curated-memory leg admits
   * `team`/`public` MemorableKnowledge across the tenant (not just rows the
   * viewer owns). `private` stays owner-only. Default false. Forwarded to
   * `searchMemorableKnowledgeByEmbedding` / `searchExcerptsByEmbedding`.
   */
  teamVisibility?: boolean;
  /** Disable the cross-session plan-recall leg. Default false. */
  planRecallDisabled?: boolean;
  /** Max prior-session plans surfaced per turn. Default 3. */
  planLimit?: number;
  /** Only surface plans with ≥1 pending/in_progress step. Default true. */
  planOpenOnly?: boolean;
  /** Disable the process-memory recall leg. Default false (= enabled
   *  whenever a ProcessMemoryService is wired). */
  processRecallDisabled?: boolean;
  /** Max stored processes surfaced per turn. Default 3. */
  processLimit?: number;
  /** Min hybrid score for a process to be surfaced. Default 0.45 —
   *  raised from 0.3 so weakly-related processes no longer surface in the
   *  "earlier sessions" panel. */
  processMinScore?: number;
  /**
   * Turn-level recall gate. When true (default), the three CROSS-SESSION
   * recall legs (plans / processes / insights) only run when the user
   * message yields at least one candidate term (`extractCandidateTerms`).
   * Greetings, acknowledgements and bare continuations ("ok", "weiter",
   * "danke") carry no term → the legs are skipped entirely and the panel
   * stays empty, instead of dumping the most-recent-N regardless of topic.
   * In-session tail / entity / FTS recall is unaffected. Disable with
   * `kg_recall_require_terms=false` to restore the always-on behaviour.
   */
  recallRequiresTerms?: boolean;
  /**
   * Disable the LLM relevance re-rank even when a judge is wired. Default
   * false (= judge runs whenever one is provided). The judge adds ONE cheap
   * fast-model call per turn that has cross-session candidates; set
   * `kg_recall_relevance_judge_enabled=false` to fall back to the cosine /
   * lexical floors only.
   */
  recallRelevanceJudgeDisabled?: boolean;
}

export interface ContextBuildInput {
  userMessage: string;
  sessionScope?: string;
  userId?: string;
  /**
   * #575 — curated-memory recall admits only SHARED knowledge (`team` /
   * `public`), never a row the recalling user merely owns. Set by the
   * assembler when the room is restricted; see the field of the same name on
   * {@link AssembleForBudgetInput}.
   */
  sharedRecallOnly?: boolean;
  /**
   * Member-scoped memory — see the field of the same name on
   * {@link AssembleForBudgetInput}. Forwarded to every turn and memory leg.
   */
  audienceOwners?: readonly string[];
  /**
   * #1507 — the recalling turn runs under a Privacy Shield: leave out turns
   * stored `unprotected` (answered without a shield, or with a bypassed
   * tool) from the cross-session turn legs (full-text, embedding, entity).
   * The same-chat tail keeps them for conversational continuity. #1536 —
   * likewise the memory, excerpt and durable legs (MK stamped `unprotected`
   * or derived from such a turn) and the plan leg (a plan of such a turn, or
   * of no known turn).
   */
  excludeUnprotected?: boolean;
  /** #2198 — see the field of the same name on {@link AssembleForBudgetInput}. */
  requireKnownPlanTurn?: boolean;
  /** See the field of the same name on {@link AssembleForBudgetInput}. */
  tailLimit?: number;
  /** External id of the turn currently being answered — excluded from hits. */
  currentTurnId?: string;
  /**
   * Per-orchestrator KG isolation — the `<agentSlug>::` prefix that selects
   * the recalling Agent's own turns/plans. Forwarded to every scope-filtered
   * KG read (`searchTurns`, `searchTurnsByEmbedding`, `findEntityCapturedTurns`,
   * `listRecentPlans`). Undefined → legacy cross-agent recall (no regression
   * for callers that don't set it).
   */
  agentScopePrefix?: string;
  /**
   * Per-orchestrator KG isolation — the recalling Agent's slug, forwarded to
   * curated-memory reads (`searchMemorableKnowledgeByEmbedding` /
   * `searchExcerptsByEmbedding`) as `viewerAgentSlug` so owner-gated MK is
   * constrained to this Agent's `origin_agent`. team/public-promoted MK still
   * crosses Agents. Undefined → no agent constraint.
   */
  agentSlug?: string;
}

export interface ContextBuildResult {
  /** Rendered context block. Empty string when nothing useful was found. */
  text: string;
  /** Structured trace of what went in — useful for logging and tests. */
  sources: {
    verbatimTurns: Array<{ time: string; userMessage: string; assistantAnswer: string }>;
    entityHits: EntityCapturedTurnsHit[];
    ftsHits: TurnSearchHit[];
    /**
     * Entities CAPTURED in the semantic-hit turns. Deduped across hits.
     * Gives the LLM a terse "these are the entities the related turns
     * touched" index without re-reading the full turn prose.
     */
    relatedEntities: GraphNode[];
    extractedTerms: string[];
    /** Slice 7 — curated-memory recall results. Empty when the leg
     *  was skipped (no embedding client, no userId, or
     *  memoryRecallDisabled). */
    memoryHits: MemoryRecallHit[];
  };
}

/**
 * Slice 7 — one curated-memory hit ready to render. Either the MK
 * itself matched semantically, or one or more of its excerpts did
 * (deduped: an excerpt-hit always resolves to its parent MK).
 */
export interface MemoryRecallHit {
  /** The MemorableKnowledge node (kind / summary / rationale / …). */
  mk: GraphNode;
  /** Excerpts under this MK that survived the cosine + per-MK cap.
   *  Empty array means "MK matched directly, no excerpt drove the hit". */
  excerpts: PalaiaExcerptNode[];
  /** Final score = max(MK cosine, best-excerpt cosine). Used to
   *  rank against other recall sources in the assembler. */
  score: number;
}

// ---------------------------------------------------------------------------
// OB-74 (Palaia Phase 5) — Token-Budget-Assembler.
//
// `assembleForBudget` augments `build` with a token-aware greedy-fill pipeline:
//   1. Tail turns (chronological, score=1.0 synthetic) go into the fill
//      FIRST — recency wins, even against higher-scored hybrid hits.
//   2. Remaining hits (entity-hits + hybrid-FTS) are sorted by score
//      DESC (ties broken by turnId ASC for determinism).
//   3. Score multipliers: `manuallyAuthored=true` → ×manualBoostFactor (1.3),
//      `agent_priorities[entry].action='boost'` → ×weight.
//   4. Filter: `agent_priorities[entry].action='block'` → drop.
//   5. Compact-Mode at >compactModeThreshold (100) candidates — only a
//      ~120-char snippet per hit instead of the full body, otherwise the
//      pool eats the budget.
//   6. Greedy fill until tokensUsed + hitTokens > budget → break.
// ---------------------------------------------------------------------------

export interface AssembleForBudgetInput {
  /**
   * The message every recall leg searches with: term extraction, the query
   * embedding and the full-text query. Must be the REAL message — stored
   * turns hold real values, so a pseudonymised query cannot match them
   * (#1869). The rendered block is masked by the caller before it reaches
   * the model.
   */
  userMessage: string;
  /**
   * #1869 — the variant the relevance judge (a model call) reads. Under
   * prompt masking the orchestrator passes the wire (pseudonymised) message
   * so the user's typed values never reach that model (ADR-0095). Defaults
   * to {@link userMessage}.
   */
  judgeMessage?: string;
  sessionScope?: string;
  userId?: string;
  /** External id of the turn currently being answered — excluded from hits. */
  currentTurnId?: string;
  /** Who is asking — driver for agent_priorities lookup. */
  agentId: string;
  /**
   * Per-orchestrator KG isolation (opt-in). When set (the orchestrator passes
   * `<agentSlug>::`), every recall leg is constrained to this Agent's own
   * turns/plans, and curated-memory recall is constrained to its `origin_agent`
   * (`agentId` becomes the `viewerAgentSlug`). The orchestrator also passes an
   * already-qualified `sessionScope`. Omitted → legacy cross-scope recall
   * (direct-retriever callers and sub-agents are unaffected).
   */
  agentScopePrefix?: string;
  /**
   * #575 — admit only turns from THIS conversation, dropping cross-session
   * hits before they are rendered.
   *
   * Set by the orchestrator when the audience floor is installed and the room
   * does not hold `memory:recall:cross_scope`. Recall is ACL-gated by the
   * RECALLING user (`viewerIdariaUserId`), so in a shared room a hit from that
   * person's other conversations lands in the one prompt everyone's answer is
   * derived from — the participant it belongs to is the only one entitled to
   * it, and the rest of the room never asked for it.
   *
   * It has to be applied HERE rather than by the caller: `build` returns
   * rendered text, so a consumer filtering `sources` afterwards would be
   * editing a trace, not the prompt.
   *
   * Undefined ⇒ unrestricted, which is every deployment that has not opted into
   * the floor and every 1:1 conversation.
   */
  restrictToScope?: string;
  /**
   * #575 — curated-memory recall admits only SHARED knowledge (`team` /
   * `public`), never a row the recalling user merely owns.
   *
   * Set alongside {@link restrictToScope}: a room that may not reach outside
   * itself is equally not entitled to one participant's private knowledge, and
   * recall is ACL-gated by that participant. Unlike the turn legs this does not
   * drop the leg — shared knowledge is shared by construction, so the room
   * keeps it.
   */
  sharedRecallOnly?: boolean;
  /**
   * Member-scoped memory (`members` context memory) — the room's audience as
   * canonical user ids. Every turn leg — the tail included — keeps only turns
   * all of these people own, from any conversation of the agent; curated
   * memory keeps rows they all own plus operator-authored ones. Plans and
   * processes carry no owners, so they are skipped. Replaces `userId`
   * filtering: the caller leaves `userId` out.
   */
  audienceOwners?: readonly string[];
  /** #1507 — see the field of the same name on {@link ContextBuildInput}. */
  excludeUnprotected?: boolean;
  /**
   * Spec 2042 §5.11 / #2198 — the plan leg leaves out a plan whose writing
   * turn is not known (`plan.props.turnId` missing): the turn's labels are
   * the plan's, so without one nothing says who may read it. Set by an
   * orchestrator that keeps discretion labels.
   */
  requireKnownPlanTurn?: boolean;
  /**
   * Per-call cap on the verbatim session tail: at most this many of the
   * newest tail turns, and never more than the configured `tailSize`
   * (`context_tail_size`). Set by the orchestrator for canvas turns, whose
   * context rides the skeleton. Undefined ⇒ the configured `tailSize`.
   */
  tailLimit?: number;
  /** Optional override; otherwise `defaultBudgetTokens` from ContextRetriever-Opts. */
  budget?: { tokens: number };
  /**
   * ADR-0387 item 9 — asked once with everything the legs found, before
   * anything is ranked or rendered: the subjects the caller's turn must not
   * reuse. A turn left out is recorded as excluded (`withheld`); a plan goes
   * with its writing turn. It has to be applied here for the reason
   * `restrictToScope` is: the result is rendered text. Absent = nothing is
   * left out.
   */
  leaveOut?: (subjects: RecallSubjects) => Promise<RecallSubjectsLeftOut>;
  /**
   * ADR-0390 — asked with the tail turns that keep a colleague's
   * contribution (and were not left out): those of them whose contributions
   * may be shown under the turn. The caller answers from the labels the turn
   * kept; a turn it does not name is rendered without them. Absent = no
   * contribution is ever shown.
   */
  colleagueContributionsOf?: (turnIds: readonly string[]) => Promise<ReadonlySet<string>>;
}

/** What one assembly would reuse, by the ids discretion labels are kept under. */
export interface RecallSubjects {
  readonly turnIds: readonly string[];
  readonly memorableIds: readonly string[];
  readonly processIds: readonly string[];
}

export interface RecallSubjectsLeftOut {
  readonly turnIds: ReadonlySet<string>;
  readonly memorableIds: ReadonlySet<string>;
  readonly processIds: ReadonlySet<string>;
}

export type AssembledHitReason =
  | 'tail'
  | 'entity'
  | 'fts'
  | 'manual-boost'
  | 'agent-boost';

/** The recall leg that produced a hit — never rewritten by a boost. */
export type AssembledHitOrigin = 'tail' | 'entity' | 'fts';

export interface AssembledHit {
  turnId: string;
  /** Final score after all multipliers (raw × manual × agent). */
  score: number;
  /** Char count of the rendered chunk (tail-block OR full OR snippet). */
  chars: number;
  /** Which recall path delivered this hit / which multiplier boosted it,
   *  if any. `manual-boost` / `agent-boost` only override `entity`/`fts`
   *  when relevant — the audit card shows the dominant reason.
   *
   *  PRESENTATIONAL. A boost overwrites the path that found the hit, so this
   *  cannot answer "where did this come from" — use {@link origin} for that. */
  reason: AssembledHitReason;
  /** Which leg actually delivered the hit, before any boost renamed it.
   *  `'tail'` is the verbatim window of the CURRENT conversation; `'entity'`
   *  and `'fts'` are topical recall the retriever went looking for. Unlike
   *  {@link reason} this is never overwritten, so it is the field to branch on
   *  when the distinction has to hold (e.g. the Fresh-Check gate, which must
   *  not treat a boosted tail turn as recall). */
  origin: AssembledHitOrigin;
  /** ADR-0390 — the colleagues' contributions the chunk shows, as shown (cut to the chunk's bound); absent = none. */
  colleagueContributions?: readonly TurnColleagueContribution[];
}

export interface AssembledExclusion {
  turnId: string;
  reason: 'budget-exceeded' | 'agent-blocked' | 'audience-scope' | 'withheld';
}

// Cross-session recall payload types (RecalledContext / RecalledPlan /
// RecalledProcess / RecalledInsight) live in @idaria/plugin-api so the
// channel-facing answer contract can reference them without a circular
// dependency. Imported at the top of this file and re-exported via index.ts.

export interface AssembledContext {
  /** Final-rendered prose, ≤ budget tokens (best-effort, based on
   *  `chars/charsPerToken`). Empty string when nothing fit. */
  text: string;
  /**
   * `text` partitioned into whole rendered units — the recall blocks, each
   * section header, and ONE segment per rendered turn (its leading newline
   * included, so a stored turn renders to the identical segment on every
   * later turn). `segments.join('') === text`. Lets the privacy mask scan a
   * stored turn once and serve it from a content-hash cache afterwards.
   * Optional so hand-built results (tests, wrappers) stay valid.
   */
  segments?: readonly string[];
  included: AssembledHit[];
  excluded: AssembledExclusion[];
  /** Cross-session probe payload — plans/processes/insights from prior
   *  sessions. Same content as the rendered recall blocks, structured for
   *  the visible recall card. */
  recalled: RecalledContext;
  stats: {
    /** Size of the candidate pool BEFORE the greedy-fill. */
    candidatePool: number;
    /** True when the pool was > compactModeThreshold. */
    compactMode: boolean;
    /** Actually consumed tokens (estimate via charsPerToken). */
    tokensUsed: number;
  };
}

interface CandidateHit {
  turnId: string;
  scope: string;
  time: string;
  userMessage: string;
  assistantAnswer: string;
  /** Score BEFORE multipliers (raw hybrid score or synthetic 1.0 for tail). */
  rawScore: number;
  /** Origin of the hit — merged with multiplier reason in the output. */
  origin: 'tail' | 'entity' | 'fts';
  manuallyAuthored: boolean;
  /** Incremental boost via `agent_priorities.action='boost'`. */
  agentBoosted: boolean;
  /** ADR-0390 — tail turns only; cleared unless the caller lets them be shown. */
  colleagueContributions?: readonly TurnColleagueContribution[];
}

const DEFAULTS: Required<
  Omit<ContextRetrieverOptions, 'recallTypeWeights'>
> & { recallTypeWeights: Partial<Record<EntryType, number>> } = {
  // #1096 — 10, aligned with `sessionBriefing`'s DEFAULTS.tailSize. Tail
  // turns fill the token budget first, so this trades recall slots for
  // in-session continuity on purpose; `context_tail_size` moves the line.
  tailSize: 10,
  ftsLimit: 5,
  entityLimit: 5,
  maxChars: 12_000,
  recallMinScore: 0,
  recallRecencyBoost: 0.05,
  recallTypeWeights: { memory: 1.0, process: 1.0, task: 1.0 },
  defaultBudgetTokens: 6_000,
  charsPerToken: 4,
  manualBoostFactor: 1.3,
  compactModeThreshold: 100,
  // Slice 7 defaults.
  memoryRecallDisabled: false,
  memoryLimit: 3,
  excerptsPerMemory: 2,
  memoryMinSimilarity: 0.6,
  memoryBoostFactor: 1.2,
  durableTierDisabled: false,
  durableReservedSlots: 2,
  durableKinds: ['reference', 'decision'],
  durableMinSimilarity: 0,
  durableRelevanceJudgeEnabled: true,
  // Cross-session recall probe defaults.
  teamVisibility: false,
  planRecallDisabled: false,
  planLimit: 3,
  planOpenOnly: true,
  processRecallDisabled: false,
  processLimit: 3,
  processMinScore: 0.45,
  recallRequiresTerms: true,
  recallRelevanceJudgeDisabled: false,
};

/**
 * #1856 — the section headings of the recalled-context block. The
 * orchestrator's trust rules name these, so they import them from here
 * instead of restating the strings: a rule must point at a heading the chat
 * path actually renders. The compact variant of the related-turns heading
 * appends ` (compact)`; rules match it by prefix.
 */
export const RECALL_HEADINGS = {
  /** The verbatim tail of the current chat. */
  tail: '## Letzte Turns in diesem Chat',
  /** Entity- and full-text hits from the user's OTHER chats. */
  relatedTurns: '## Inhaltlich verwandte Turns',
  /** Entity hits of the test-only `build` path, a sub-section of the above. */
  relatedEntityTurns: '## Inhaltlich verwandte Turns — besprochene Entitäten',
  plans: '## Aus früheren Sessions — offene Pläne',
  processes: '## Aus früheren Sessions — gespeicherte Prozesse',
  insights: '## Aus früheren Sessions — verwandte Erkenntnisse',
} as const;

/**
 * #1863 — the marker an insight a user corrected carries, followed by the
 * day (`vom Nutzer korrigiert am 2026-11-25`). The orchestrator's precedence
 * rule quotes it.
 */
export const USER_CORRECTED_MARKER = 'vom Nutzer korrigiert am';

// Tiny, language-agnostic stopword list. We keep it short because the real
// signal comes from proper nouns and IDs which survive any sensible filter.
// Mixing German + English entries since both show up in user queries.
const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'this', 'that', 'from', 'have', 'was', 'are',
  'der', 'die', 'das', 'und', 'ist', 'mit', 'für', 'von', 'zu', 'im', 'auf',
  'ich', 'du', 'er', 'sie', 'es', 'wir', 'ihr', 'was', 'wer', 'wie', 'warum',
  'nicht', 'kein', 'keine', 'noch', 'bei', 'dem', 'den', 'des', 'ein', 'eine',
  'wird', 'werden', 'wurde', 'sind', 'war', 'hat', 'habe', 'haben', 'auch',
  'bitte', 'danke', 'hallo', 'hi',
  // Common German imperatives that would otherwise slip through the 4+ filter
  // at the start of a request ("Zeig mir …", "Gibt es …").
  'zeig', 'zeige', 'gib', 'gibt', 'sag', 'sage', 'mach', 'mache', 'frag',
  'frage', 'hole', 'hol', 'finde', 'such', 'suche', 'liste', 'nenn', 'nenne',
  'erklär', 'erkläre', 'prüfe', 'prüf',
]);

/**
 * Extracts candidate terms for entity-anchoring from a free-text message.
 * Keeps tokens containing digits (likely ids), tokens with uppercase chars
 * (likely proper nouns / company names), and anything 4+ chars that isn't a
 * stopword. Deduped, capped at 10.
 */
export function extractCandidateTerms(message: string): string[] {
  const raw = message.split(/[\s,.;:!?()[\]{}'"<>]+/u).filter(Boolean);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const tok of raw) {
    const lower = tok.toLowerCase();
    const hasDigit = /\d/.test(tok);
    // "Interior" uppercase (anything past position 0) distinguishes "GmbH",
    // "macOS", "iPhone" from sentence-initial capitalisation like "Zeig".
    const hasInteriorUpper = /[A-ZÄÖÜ]/.test(tok.slice(1));
    const isAllUpper = tok.length >= 2 && tok === tok.toUpperCase() && /[A-ZÄÖÜ]/.test(tok);
    const keep =
      hasDigit ||
      isAllUpper ||
      hasInteriorUpper ||
      (tok.length >= 4 && !STOPWORDS.has(lower));
    if (!keep) continue;
    if (seen.has(lower)) continue;
    seen.add(lower);
    out.push(tok);
    if (out.length >= 10) break;
  }
  return out;
}

/**
 * Retrieves conversational context for the current turn from the knowledge
 * graph and renders it as a single text block ready to be injected as a
 * cacheable system block. Combines three signals with decreasing priority:
 *
 *  1. Verbatim tail — last N turns of the active chat (dialog coherence).
 *  2. Entity-anchored turns — turns that captured an entity node
 *     (OdooEntity / ConfluencePage / PluginEntity) whose label/id appears
 *     in the current user message.
 *  3. Full-text search hits — cross-chat, scoped to the same user.
 *
 * Dedupes by turn id. Honours a soft character budget: once the budget is
 * exhausted later signals are trimmed. Returns empty `text` when no signal
 * remains — callers should then skip the injection entirely.
 */
export class ContextRetriever {
  private readonly opts: Required<ContextRetrieverOptions>;

  constructor(
    private readonly graph: KnowledgeGraph,
    opts: ContextRetrieverOptions = {},
    /** Resolved per call (#1815, ADR-0194) — a fixed client or a resolver. */
    private readonly embeddingClient?: EmbeddingClientSource,
    /** OB-74 (Palaia Phase 5) — optional. When the KG provider does not
     *  publish the `agentPriorities@1` capability, the assembler runs
     *  without Block/Boost (manual_authored × 1.3 stays active). */
    private readonly agentPriorities?: AgentPrioritiesStore,
    /** Cross-session recall probe — optional. When wired, the assembler adds
     *  a stored-process recall leg (semantic query over the `processes`
     *  store). Absent → the leg is skipped, plan + memory legs still run. */
    private readonly processMemory?: ProcessMemoryService,
    /** Relevance re-rank — optional. When wired (and not disabled via
     *  `recallRelevanceJudgeDisabled`), the cross-session candidates
     *  (plans / processes / insights) are filtered by an LLM relevance pass
     *  against the current message before they surface. Absent → cosine /
     *  lexical floors are the only gate (prior behaviour). */
    private readonly relevanceJudge?: RecallRelevanceJudge,
  ) {
    this.opts = { ...DEFAULTS, ...opts };
  }

  /**
   * How many verbatim turns of the active chat this retriever replays — the
   * operator's `context_tail_size`, or the default. Read by the
   * subscription-CLI path (#1087), which replays the raw chat session itself
   * and must keep the same depth as this one.
   */
  get tailSize(): number {
    return this.opts.tailSize;
  }

  async build(input: ContextBuildInput): Promise<ContextBuildResult> {
    const extractedTerms = extractCandidateTerms(input.userMessage);

    const [tail, entityHits, ftsHits, memoryHits] = await Promise.all([
      this.loadTail(input),
      this.loadEntityHits(input, extractedTerms),
      this.loadFtsHits(input),
      this.loadMemoryHits(input),
    ]);

    const seenTurnIds = new Set<string>();
    for (const t of tail) seenTurnIds.add(`turn:${input.sessionScope ?? ''}:${t.time}`);

    const entityHitsFiltered: EntityCapturedTurnsHit[] = [];
    for (const hit of entityHits) {
      const filteredTurns = hit.turns.filter((t) => !seenTurnIds.has(t.turnId));
      for (const t of filteredTurns) seenTurnIds.add(t.turnId);
      if (filteredTurns.length > 0) {
        entityHitsFiltered.push({ entity: hit.entity, turns: filteredTurns });
      }
    }
    const ftsHitsFiltered = ftsHits.filter((h) => !seenTurnIds.has(h.turnId));

    // Aggregate entities captured by the semantic-hit turns. The text of
    // each turn already mentions these entities, but a deduped list helps
    // the model spot cross-turn entity reuse ("Lilium came up in three
    // past chats") which is hard to see from prose alone.
    const relatedEntities = await this.collectRelatedEntities(ftsHitsFiltered);

    const text = renderContext({
      verbatimTurns: tail,
      entityHits: entityHitsFiltered,
      ftsHits: ftsHitsFiltered,
      relatedEntities,
      memoryHits,
      maxChars: this.opts.maxChars,
    });

    // Structured one-liner so we can diagnose "follow-up forgot its context"
    // without adding verbose retrieval traces. stderr is used so Fly's log
    // aggregator reliably forwards it (we've seen stdout INFO lines dropped).
    const scope = input.sessionScope ?? '<no-scope>';
    // Only the term COUNT: the terms are the user's own words — under prompt
    // masking the real values (#1869) — and do not belong in server logs.
    console.error(
      `[context:inner] scope=${scope} tail=${String(tail.length)} entity-hits=${String(entityHitsFiltered.length)} fts=${String(ftsHitsFiltered.length)} memory=${String(memoryHits.length)} terms=${String(extractedTerms.length)} rendered=${String(text.length)}B`,
    );

    return {
      text,
      sources: {
        verbatimTurns: tail,
        entityHits: entityHitsFiltered,
        ftsHits: ftsHitsFiltered,
        relatedEntities,
        extractedTerms,
        memoryHits,
      },
    };
  }

  /**
   * OB-74 (Palaia Phase 5) — Token-Budget Greedy-Fill Assembler.
   *
   * Collects the same recall legs as `build()`, but sorts/filters the
   * hit list agent-specific (Block/Boost via `agent_priorities`),
   * applies `manuallyAuthored × manualBoostFactor`, and greedy-fills a
   * token budget by score. Tail turns go into the fill first —
   * recency wins against higher-scored hybrid.
   *
   * Side-effect-free relative to `build()`: calls the same graph methods,
   * does not mutate shared state.
   */
  async assembleForBudget(
    input: AssembleForBudgetInput,
  ): Promise<AssembledContext> {
    const charsPerToken = Math.max(1, this.opts.charsPerToken);
    const budgetTokens = Math.max(
      1,
      input.budget?.tokens ?? this.opts.defaultBudgetTokens,
    );
    const budgetChars = budgetTokens * charsPerToken;

    const extractedTerms = extractCandidateTerms(input.userMessage);
    const buildInput: ContextBuildInput = {
      userMessage: input.userMessage,
      ...(input.sessionScope ? { sessionScope: input.sessionScope } : {}),
      ...(input.userId ? { userId: input.userId } : {}),
      ...(input.currentTurnId ? { currentTurnId: input.currentTurnId } : {}),
      ...(input.audienceOwners ? { audienceOwners: input.audienceOwners } : {}),
      ...(input.excludeUnprotected ? { excludeUnprotected: true } : {}),
      ...(input.requireKnownPlanTurn ? { requireKnownPlanTurn: true } : {}),
      ...(input.tailLimit !== undefined ? { tailLimit: input.tailLimit } : {}),
      // Per-orchestrator KG isolation is OPT-IN: only when the caller (the
      // orchestrator) passes an agent prefix do we constrain recall to that
      // Agent. Its `sessionScope` then already arrives qualified, so
      // getSession / turnNodeId stay consistent with the ingest side.
      ...(input.agentScopePrefix
        ? {
            agentScopePrefix: input.agentScopePrefix,
            agentSlug: input.agentId,
          }
        : {}),
    };

    // Turn-level recall gate. The three CROSS-SESSION legs only fire when the
    // message carries a topical anchor; a term-less turn (greeting / ack / bare
    // continuation) would otherwise surface the most-recent-N plans/processes/
    // insights regardless of relevance — the "earlier sessions" panel showing
    // unrelated content. In-session recall (tail / entity / FTS) is unaffected.
    //
    // #575 adds a second, independent reason to skip them: a room restricted to
    // its own scope must not receive plans, processes or curated insights from
    // other sessions either. They bypass the candidate pool entirely and are
    // rendered as their own blocks, so the scope filter further down would never
    // see them — gating here is what makes that filter honest rather than
    // partial.
    const hasTopicalAnchor = !this.opts.recallRequiresTerms || extractedTerms.length > 0;
    // Member-scoped memory skips them as well: plans and processes carry no
    // owners, so nothing says whether the room may read them.
    const runCrossSessionRecall =
      input.restrictToScope === undefined && input.audienceOwners === undefined && hasTopicalAnchor;
    // #575 — curated memory is TIERED, unlike plans and processes: `team` /
    // `public` knowledge is shared by construction, and a restricted room is
    // entitled to it. So the memory leg narrows rather than dying with the
    // others — the same "narrow instead of skip" step this whole cluster is
    // built on, one level deeper.
    const runMemoryRecall = hasTopicalAnchor;
    const sharedRecallOnly = input.restrictToScope !== undefined;
    const emptyPlans: Promise<RecalledPlan[]> = Promise.resolve([]);
    const emptyProcesses: Promise<RecalledProcess[]> = Promise.resolve([]);
    const emptyMemory: Promise<MemoryRecallHit[]> = Promise.resolve([]);

    const [
      tail,
      entityHits,
      ftsHits,
      prioritiesIndex,
      foundPlans,
      foundProcesses,
      foundMemory,
      foundDurable,
    ] = await Promise.all([
      this.loadTail(buildInput),
      this.loadEntityHits(buildInput, extractedTerms),
      this.loadFtsHits(buildInput),
      this.loadAgentPriorities(input.agentId),
      runCrossSessionRecall ? this.loadPlanHits(buildInput) : emptyPlans,
      runCrossSessionRecall ? this.loadProcessHits(buildInput) : emptyProcesses,
      runMemoryRecall
        ? this.loadMemoryHits({ ...buildInput, ...(sharedRecallOnly ? { sharedRecallOnly } : {}) })
        : emptyMemory,
      // #2205 — durable knowledge is curated memory too: a restricted room gets
      // only its shared tier, never one participant's private notes.
      this.loadDurableHits({ ...buildInput, ...(sharedRecallOnly ? { sharedRecallOnly } : {}) }),
    ]);

    // Build candidate pool. Tail first (chronological → fills first).
    const seen = new Set<string>();
    const candidates: CandidateHit[] = [];

    if (input.sessionScope) {
      for (const t of tail) {
        const turnId = turnNodeId(input.sessionScope, t.time);
        if (seen.has(turnId)) continue;
        seen.add(turnId);
        candidates.push({
          turnId,
          scope: input.sessionScope,
          time: t.time,
          userMessage: t.userMessage,
          assistantAnswer: t.assistantAnswer,
          rawScore: 1.0, // synthetic — tail is always relevant for recency
          origin: 'tail',
          // Tail score is synthetic 1.0 → manual_boost is moot, leave false
          // so it doesn't show up as "manual-boost" reason in the audit.
          manuallyAuthored: false,
          agentBoosted: false,
          ...(t.colleagueContributions.length > 0 ? { colleagueContributions: t.colleagueContributions } : {}),
        });
      }
    }

    for (const hit of entityHits) {
      for (const t of hit.turns) {
        if (seen.has(t.turnId)) continue;
        seen.add(t.turnId);
        candidates.push({
          turnId: t.turnId,
          scope: t.scope,
          time: t.time,
          userMessage: t.userMessage,
          assistantAnswer: t.assistantAnswer,
          // Entity hits have no score → synthetic 0.7 (between tail
          // and unranked FTS; operator experience from OB-72 shows they
          // are highly relevant whenever the entity was hit).
          rawScore: 0.7,
          origin: 'entity',
          manuallyAuthored: false,
          agentBoosted: false,
        });
      }
    }

    for (const hit of ftsHits) {
      if (seen.has(hit.turnId)) continue;
      seen.add(hit.turnId);
      candidates.push({
        turnId: hit.turnId,
        scope: hit.scope,
        time: hit.time,
        userMessage: hit.userMessage,
        assistantAnswer: hit.assistantAnswer,
        rawScore: hit.rank,
        origin: 'fts',
        manuallyAuthored: hit.manuallyAuthored === true,
        agentBoosted: false,
      });
    }

    // ADR-0387 item 9 — what the caller's turn must not reuse leaves before
    // the judge sees it and before anything is rendered.
    const leftOut = await input.leaveOut?.({
      turnIds: [
        ...candidates.map((c) => c.turnId),
        ...foundPlans.flatMap((p) => (p.turnId !== undefined ? [p.turnId] : [])),
      ],
      memorableIds: [...foundMemory, ...foundDurable].map((h) => h.mk.id),
      processIds: foundProcesses.map((p) => p.id),
    });
    const planHits = leftOut
      ? foundPlans.filter((p) => p.turnId === undefined || !leftOut.turnIds.has(p.turnId))
      : foundPlans;
    const processHits = leftOut ? foundProcesses.filter((p) => !leftOut.processIds.has(p.id)) : foundProcesses;
    const memoryHits = leftOut ? foundMemory.filter((h) => !leftOut.memorableIds.has(h.mk.id)) : foundMemory;
    const durableHits = leftOut ? foundDurable.filter((h) => !leftOut.memorableIds.has(h.mk.id)) : foundDurable;

    // Apply agent block + boost.
    const excluded: AssembledExclusion[] = [];
    const filtered: CandidateHit[] = [];
    for (const c of candidates) {
      if (leftOut?.turnIds.has(c.turnId)) {
        excluded.push({ turnId: c.turnId, reason: 'withheld' });
        continue;
      }
      // #575 — drop hits from other conversations before ranking, so a
      // restricted room narrows its recall instead of losing it entirely.
      // Recorded as an exclusion rather than skipped silently: an operator
      // looking at a thin context block needs to see that the floor trimmed it.
      if (input.restrictToScope !== undefined && c.scope !== input.restrictToScope) {
        excluded.push({ turnId: c.turnId, reason: 'audience-scope' });
        continue;
      }
      // #1820 — a turn entry wins; a session entry applies to every turn of it.
      const pri = prioritiesIndex.get(c.turnId) ?? prioritiesIndex.get(sessionNodeId(c.scope));
      if (pri?.action === 'block') {
        excluded.push({ turnId: c.turnId, reason: 'agent-blocked' });
        continue;
      }
      if (pri?.action === 'boost') {
        c.agentBoosted = true;
        c.rawScore = c.rawScore * (Number.isFinite(pri.weight) ? pri.weight : 1);
      }
      filtered.push(c);
    }

    // ADR-0390 — a colleague's contribution is shown only under a turn the
    // caller vouches for; a failed lookup shows none (fail closed).
    const withContributions = filtered.filter((c) => c.colleagueContributions !== undefined);
    if (withContributions.length > 0) {
      let shown: ReadonlySet<string> = new Set<string>();
      try {
        shown = (await input.colleagueContributionsOf?.(withContributions.map((c) => c.turnId))) ?? shown;
      } catch (err) {
        console.error(
          '[context] colleague contributions not shown (lookup failed):',
          err instanceof Error ? err.message : err,
        );
      }
      for (const c of withContributions) {
        if (!shown.has(c.turnId)) delete c.colleagueContributions;
      }
    }

    // Apply manual_authored boost AFTER agent boost (independent multiplier).
    for (const c of filtered) {
      if (c.manuallyAuthored && c.origin !== 'tail') {
        c.rawScore = c.rawScore * this.opts.manualBoostFactor;
      }
    }

    const compactMode = filtered.length > this.opts.compactModeThreshold;

    // Tail-turns FIRST (chronological for RENDERING), then everything else
    // sorted by score DESC (ties → turnId ASC for determinism).
    const tailTurns = filtered.filter((c) => c.origin === 'tail');
    const nonTail = filtered
      .filter((c) => c.origin !== 'tail')
      .sort((a, b) => {
        if (b.rawScore !== a.rawScore) return b.rawScore - a.rawScore;
        return a.turnId.localeCompare(b.turnId);
      });
    const fillOrder = [...tailTurns, ...nonTail];
    // SELECTION order differs from render order on one axis: within the tail we
    // budget newest-first, so if anything has to drop it's the oldest tail turn
    // — never the immediately-preceding one a follow-up depends on. `tailTurns`
    // arrives chronological (oldest→newest); reverse for selection. Rendering
    // still uses `fillOrder` (chronological), so the prose reads in order.
    const tailNewestFirst = [...tailTurns].reverse();
    const selectionOrder = [...tailNewestFirst, ...nonTail];

    // Cross-session recall blocks (plans / processes / insights) are NOT
    // turn-shaped, so they render outside the turn greedy-fill as their own
    // prepended section. They are the headline of the recall probe → they get
    // first claim on up to half the budget. CONTINUITY GUARD: that half is
    // taken from the budget AFTER reserving the verbatim tail, so a fuller
    // insights leg (e.g. once auto-promotion is on) can never evict the recent
    // in-session turns and make a follow-up silently lose the latest state. The
    // tail reservation is capped so a pathological giant turn can't starve
    // recall entirely. When every recall leg is empty the blocks render to ''
    // and the turn budget is untouched (byte-identical to pre-probe behaviour).
    // Relevance re-rank — precision stage on top of the cheap recall legs.
    // Cosine / lexical overlap can let a generic note out-score a specific
    // on-topic fact, so a score threshold alone can't separate signal from
    // noise. The judge drops candidates that aren't actually useful for THIS
    // message. It FAILS OPEN (keeps everything on any error), so a degraded
    // judge never silently hides recall the cheaper legs already surfaced.
    let judgedPlans = planHits;
    let judgedProcesses = processHits;
    let judgedMemory = memoryHits;
    // R4 fix: durable ("always-surface") hits used to bypass the judge and
    // surface top-K for ANY query (minSimilarity 0) — the chief source of
    // irrelevant "earlier sessions" items. By DEFAULT they now route through
    // the SAME judge as the other legs (`durableRelevanceJudgeEnabled`, default
    // true). The judge is fail-DETERMINISTIC (it abstains → keep-all when no
    // LLM / on error, §recallRelevanceJudge), so durable still always-surfaces
    // in keyless/degraded deployments (#317 guarantee where there is no judge);
    // in LLM-enabled ones it is relevance-gated and predictable. Set the flag
    // false to restore the unconditional pre-judge bypass.
    // The term-gated legs (plan/process/memory) are judged only when the gate
    // is open. Durable judging (opt-in) runs INDEPENDENT of the gate: a
    // term-less message ("ok"/"danke") is exactly the off-topic case R4
    // targets, so the judge must still be able to drop an unrelated curated
    // fact there. (durableHits load unconditionally, above.)
    const judge = this.relevanceJudge;
    const judgeAvailable = !!judge && !this.opts.recallRelevanceJudgeDisabled;
    const judgeTermGated =
      runCrossSessionRecall &&
      (planHits.length > 0 || processHits.length > 0 || memoryHits.length > 0);
    const judgeDurable =
      !!this.opts.durableRelevanceJudgeEnabled && durableHits.length > 0;
    let judgedDurable = durableHits;
    if (judge && judgeAvailable && (judgeTermGated || judgeDurable)) {
      const candidates: RecallCandidate[] = [
        ...(judgeTermGated
          ? planHits.map((p) => ({
              id: p.planId,
              kind: 'plan' as const,
              text: `${p.strategy ?? ''} ${p.openStepGoals.join('; ')}`,
            }))
          : []),
        ...(judgeTermGated
          ? processHits.map((p) => ({
              id: p.id,
              kind: 'process' as const,
              text: p.title,
            }))
          : []),
        ...(judgeTermGated
          ? memoryHits.map((h) => ({
              id: h.mk.id,
              kind: 'insight' as const,
              text: String(h.mk.props['summary'] ?? ''),
            }))
          : []),
        ...(judgeDurable
          ? durableHits.map((h) => ({
              id: h.mk.id,
              kind: 'insight' as const,
              text: String(h.mk.props['summary'] ?? ''),
            }))
          : []),
      ];
      // De-dup by id so an mk present in BOTH the memory and durable legs is
      // listed to the judge once (the `keep` Set already dedups verdicts; this
      // saves tokens and stabilizes the verdict-cache key).
      const seenCand = new Set<string>();
      const deduped = candidates.filter((c) =>
        seenCand.has(c.id) ? false : (seenCand.add(c.id), true),
      );
      const keep = await judge.filterRelevant(input.judgeMessage ?? input.userMessage, deduped);
      if (judgeTermGated) {
        judgedPlans = planHits.filter((p) => keep.has(p.planId));
        judgedProcesses = processHits.filter((p) => keep.has(p.id));
        judgedMemory = memoryHits.filter((h) => keep.has(h.mk.id));
      }
      if (judgeDurable) {
        judgedDurable = durableHits.filter((h) => keep.has(h.mk.id));
      }
    }

    const seenInsightIds = new Set<string>();
    const insights: RecalledInsight[] = [];
    for (const hit of judgedDurable) {
      const insight = toRecalledInsight(hit, true);
      if (seenInsightIds.has(insight.mkId)) continue;
      seenInsightIds.add(insight.mkId);
      insights.push(insight);
    }
    for (const hit of judgedMemory) {
      const insight = toRecalledInsight(hit);
      if (seenInsightIds.has(insight.mkId)) continue;
      seenInsightIds.add(insight.mkId);
      insights.push(insight);
    }
    const recalled: RecalledContext = {
      plans: judgedPlans,
      processes: judgedProcesses,
      insights,
    };
    const tailReserveCapChars = Math.floor(budgetChars * 0.6);
    let tailReservedChars = 0;
    for (let i = 0; i < tailNewestFirst.length; i++) {
      const chars = renderHitChunk(
        tailNewestFirst[i] as CandidateHit,
        compactMode,
      ).length;
      // The single most-recent turn (i === 0) is ALWAYS reserved — it is the
      // one piece of state a follow-up cannot do without, even if it is large.
      // The 0.6 cap only limits the OLDER tail turns so they can't, together,
      // starve cross-session recall.
      if (i > 0 && tailReservedChars + chars > tailReserveCapChars) break;
      tailReservedChars += chars;
    }
    tailReservedChars = Math.min(tailReservedChars, budgetChars);
    const recallBudgetChars = Math.floor(
      Math.max(0, budgetChars - tailReservedChars) * 0.5,
    );
    const recallBlocksText = renderRecallBlocks(recalled, recallBudgetChars);
    const recallTokens =
      recallBlocksText.length > 0
        ? Math.ceil(recallBlocksText.length / charsPerToken)
        : 0;
    const turnBudgetTokens = Math.max(0, budgetTokens - recallTokens);
    const turnBudgetChars = turnBudgetTokens * charsPerToken;

    const included: AssembledHit[] = [];
    let turnTokensUsed = 0;
    for (const c of selectionOrder) {
      const chunk = renderHitChunk(c, compactMode);
      const chunkChars = chunk.length;
      const chunkTokens = Math.ceil(chunkChars / charsPerToken);
      if (turnTokensUsed + chunkTokens > turnBudgetTokens) {
        excluded.push({ turnId: c.turnId, reason: 'budget-exceeded' });
        continue;
      }
      turnTokensUsed += chunkTokens;
      included.push({
        turnId: c.turnId,
        score: c.rawScore,
        chars: chunkChars,
        reason: pickReason(c),
        origin: c.origin,
        ...(c.colleagueContributions !== undefined
          ? { colleagueContributions: shownColleagueContributions(c.colleagueContributions, compactMode) }
          : {}),
      });
      // Defensive: budget check on chars too (rounding can edge out the
      // token estimate by 1-2 tokens; chars cap is the hard ceiling).
      if (chunkChars > turnBudgetChars) break;
    }

    const turnSegments = renderAssembledSegments(fillOrder, included, compactMode);
    const turnText = turnSegments.join('');
    const text =
      recallBlocksText.length > 0
        ? turnText.length > 0
          ? `${recallBlocksText}\n\n${turnText}`
          : recallBlocksText
        : turnText;
    // The same composition, kept partitioned (see `AssembledContext.segments`).
    const segments: readonly string[] =
      recallBlocksText.length > 0
        ? turnText.length > 0
          ? [`${recallBlocksText}\n\n`, ...turnSegments]
          : [recallBlocksText]
        : turnSegments;
    const tokensUsed = turnTokensUsed + recallTokens;

    const scope = input.sessionScope ?? '<no-scope>';
    console.error(
      `[context:assembled] scope=${scope} agent=${input.agentId} pool=${String(filtered.length)} included=${String(included.length)} excluded=${String(excluded.length)} compact=${String(compactMode)} plans=${String(recalled.plans.length)} processes=${String(recalled.processes.length)} insights=${String(recalled.insights.length)} tokens=${String(tokensUsed)}/${String(budgetTokens)}`,
    );
    // Per-item recall trace — lets us see WHY something surfaced (and tune the
    // floors / judge empirically) instead of guessing from aggregate counts.
    // Emitted whenever the cheap legs fetched any candidate, so a judge that
    // dropped everything is still visible (pre→post counts).
    const preCount =
      planHits.length +
      processHits.length +
      memoryHits.length +
      durableHits.length;
    if (preCount > 0) {
      const judgeOn =
        !!this.relevanceJudge && !this.opts.recallRelevanceJudgeDisabled;
      const plansTrace = recalled.plans.map((p) => p.planId).join(',');
      const procTrace = recalled.processes
        .map((p) => `${p.id}:${p.score.toFixed(2)}`)
        .join(',');
      const insTrace = recalled.insights
        .map((i) => `${i.kind}:${i.score.toFixed(2)}`)
        .join(',');
      const pre = `${planHits.length}/${processHits.length}/${memoryHits.length}`;
      const post = `${recalled.plans.length}/${recalled.processes.length}/${recalled.insights.length}`;
      console.error(
        `[context:recall] scope=${scope} gate=${runCrossSessionRecall ? 'open' : 'closed'} judge=${judgeOn ? 'on' : 'off'} durableJudge=${this.opts.durableRelevanceJudgeEnabled ? 'on' : 'off'} durable=${String(durableHits.length)}→${String(judgedDurable.length)} pre(p/pr/i)=${pre} post=${post} terms=${String(extractedTerms.length)} plans=[${plansTrace}] processes=[${procTrace}] insights=[${insTrace}]`,
      );
    }

    return {
      text,
      segments,
      included,
      excluded,
      recalled,
      stats: {
        candidatePool: filtered.length,
        compactMode,
        tokensUsed,
      },
    };
  }

  /** Bulk-load and index the agent's block/boost-list. Empty Map when
   *  no service is wired or the agent has no entries. */
  private async loadAgentPriorities(
    agentId: string,
  ): Promise<Map<string, AgentPriorityRecord>> {
    if (!this.agentPriorities) return new Map();
    try {
      const records = await this.agentPriorities.listForAgent(agentId);
      const idx = new Map<string, AgentPriorityRecord>();
      for (const r of records) idx.set(r.entryExternalId, r);
      return idx;
    } catch (err) {
      console.error(
        '[context:assembled] agent-priorities lookup failed — proceeding without block/boost:',
        err instanceof Error ? err.message : err,
      );
      return new Map();
    }
  }

  /**
   * For each semantically-related turn we found, fetch its CAPTURED entity
   * neighbours and return the deduped union. Capped at 10 to keep the
   * rendered block short; the turns themselves still hold the full prose.
   * Failures log on stderr and return [] — a down graph call must not kill
   * the whole retrieval.
   */
  private async collectRelatedEntities(
    hits: readonly TurnSearchHit[],
  ): Promise<GraphNode[]> {
    if (hits.length === 0) return [];
    const seen = new Map<string, GraphNode>();
    for (const hit of hits) {
      try {
        // hit.turnId already uses the canonical scheme `turn:<scope>:<time>`.
        // Defensive: normalise via helper in case a backend returns a UUID.
        const externalId = hit.turnId.startsWith('turn:')
          ? hit.turnId
          : turnNodeId(hit.scope, hit.time);
        const neighbours = await this.graph.getNeighbors(externalId);
        for (const n of neighbours) {
          // Entity nodes the KG knows: the legacy Odoo/Confluence sync
          // targets PLUS the generic `PluginEntity` written by every other
          // integration plugin. Anything else (Turn/Session/Fact/…) is
          // skipped — keep this in sync with the KG's entity node types.
          if (
            n.type !== 'OdooEntity' &&
            n.type !== 'ConfluencePage' &&
            n.type !== 'PluginEntity'
          ) {
            continue;
          }
          if (seen.has(n.id)) continue;
          seen.set(n.id, n);
          if (seen.size >= 10) return [...seen.values()];
        }
      } catch (err) {
        console.error(
          '[context] related-entities lookup failed for turn',
          hit.turnId,
          err instanceof Error ? err.message : err,
        );
      }
    }
    return [...seen.values()];
  }

  private async loadTail(
    input: ContextBuildInput,
  ): Promise<
    Array<{
      time: string;
      userMessage: string;
      assistantAnswer: string;
      colleagueContributions: TurnColleagueContribution[];
    }>
  > {
    if (!input.sessionScope) return [];
    // Member-scoped memory: the tail too — a member who just joined does not
    // get the turns from before they were there.
    const session = await this.graph.getSession(
      input.sessionScope,
      input.audienceOwners ? { audienceOwners: input.audienceOwners } : undefined,
    );
    if (!session) return [];
    const turns = session.turns
      .map((t) => ({
        time: String(t.turn.props['time'] ?? ''),
        userMessage: String(t.turn.props['userMessage'] ?? ''),
        assistantAnswer: String(t.turn.props['assistantAnswer'] ?? ''),
        colleagueContributions: parseColleagueContributions(t.turn.props['colleagueContributions']),
      }))
      .filter(
        (t) =>
          t.time.length > 0 &&
          (t.userMessage.length > 0 || t.assistantAnswer.length > 0),
      );
    // `tailLimit` only ever narrows the configured window. Computed as a
    // start index: `slice(-0)` would return the whole list.
    const keep = Math.max(
      0,
      Math.min(
        this.opts.tailSize,
        input.tailLimit !== undefined ? Math.floor(input.tailLimit) : this.opts.tailSize,
      ),
    );
    return turns.slice(Math.max(0, turns.length - keep));
  }

  private async loadEntityHits(
    input: ContextBuildInput,
    terms: readonly string[],
  ): Promise<EntityCapturedTurnsHit[]> {
    if (terms.length === 0) return [];
    return this.graph.findEntityCapturedTurns({
      terms,
      ...(input.userId ? { userId: input.userId } : {}),
      ...(input.sessionScope ? { excludeScope: input.sessionScope } : {}),
      ...(input.agentScopePrefix
        ? { agentScopePrefix: input.agentScopePrefix }
        : {}),
      ...(input.audienceOwners ? { audienceOwners: input.audienceOwners } : {}),
      ...(input.excludeUnprotected ? { excludeUnprotected: true } : {}),
      perEntityLimit: 2,
      entityLimit: this.opts.entityLimit,
    });
  }

  /**
   * Cross-session recall probe — resumable plans from PRIOR sessions,
   * **relevance-filtered** against the current message. Tenant-wide (the team
   * scope); the current session's own plan is excluded (the tail covers it).
   *
   * Plans carry no embedding, so relevance is lexical: a plan only surfaces
   * when its text (strategy + step goals) shares a candidate term with the
   * user message — the same term extractor the entity leg uses. Recency alone
   * is wrong (a question about onboarding must not resurface last week's
   * diagram plan); ranked by term-overlap, recency as the tiebreak. When the
   * message yields no candidate terms (a bare "weiter") we fall back to
   * recency so a contentless continuation still resumes recent open work.
   * On any error returns [] — a degraded recall path must not kill the turn.
   */
  private async loadPlanHits(
    input: ContextBuildInput,
  ): Promise<RecalledPlan[]> {
    if (this.opts.planRecallDisabled) return [];
    const limit = Math.max(1, this.opts.planLimit);
    const terms = extractCandidateTerms(input.userMessage).map((t) =>
      t.toLowerCase(),
    );
    // Term-less turns (greeting / ack / bare continuation) get NO plan recall:
    // without a topical anchor the only ranking signal is recency, which dumps
    // the latest open plans regardless of topic — the reported "earlier
    // sessions" bug. The turn-level gate in `assembleForBudget` normally
    // prevents this path being reached; this is the defensive floor.
    if (terms.length === 0) return [];
    try {
      // Over-fetch a wider candidate window so the relevance filter has
      // something to choose from (recency-only would pick the latest N).
      const plans = await this.graph.listRecentPlans({
        limit: Math.max(limit * 4, 12),
        openOnly: this.opts.planOpenOnly,
        ...(input.agentScopePrefix
          ? { agentScopePrefix: input.agentScopePrefix }
          : {}),
        // #1536 — under a shield, no plan from an unprotected (or unknown) turn.
        ...(input.excludeUnprotected ? { excludeUnprotected: true } : {}),
      });
      // Cross-session only — drop same-session plans before fetching steps so
      // the batched read does no wasted work.
      const candidates = plans.filter(
        (p) =>
          p.props['scope'] !== input.sessionScope &&
          // #2198 — no known writing turn, no known readers: not recalled.
          (!input.requireKnownPlanTurn || typeof p.props['turnId'] === 'string'),
      );
      // One round-trip for every candidate's steps instead of a serial
      // getPlanSteps per plan (the old loop was up to ~24 sequential Neon
      // round-trips on the turn's context-build hot path).
      const stepsByPlan = await this.graph.getPlanStepsForPlans(
        candidates.map((p) => p.id),
      );
      const scored: Array<{ hit: RecalledPlan; score: number }> = [];
      for (const p of candidates) {
        const steps = stepsByPlan.get(p.id) ?? [];
        const openStepGoals: string[] = [];
        const completedStepGoals: string[] = [];
        const goalTexts: string[] = [];
        let doneCount = 0;
        // Safety signal for resume: capture whether the FIRST open step (the
        // resume-from point) was in_progress / sideEffecting, mirroring
        // buildResumePlan's ambiguous-side-effect guard. An in_progress step may
        // have partially applied its effect before the interruption.
        let resumeFromInProgress = false;
        let resumeFromSideEffecting = false;
        let firstOpenSeen = false;
        for (const s of steps) {
          const status = s.props['status'];
          const goal = String(s.props['goal'] ?? '');
          if (goal.length > 0) goalTexts.push(goal);
          if (status === 'done') {
            // #1502 — a pre-fix plan-runner closed steps no call worked on;
            // such a step is neither finished work nor open. A side-effecting
            // one stays done: never invite a second run of a write.
            if (!isEvidencedPlanStepDone(s.props) && s.props['sideEffecting'] !== true) continue;
            doneCount += 1;
            if (goal.length > 0) completedStepGoals.push(goal);
          } else if (status === 'pending' || status === 'in_progress') {
            if (goal.length > 0) openStepGoals.push(goal);
            if (!firstOpenSeen) {
              firstOpenSeen = true;
              resumeFromInProgress = status === 'in_progress';
              resumeFromSideEffecting = s.props['sideEffecting'] === true;
            }
          }
        }
        // Relevance = how many query terms appear in strategy + step goals.
        const haystack =
          `${String(p.props['strategy'] ?? '')} ${goalTexts.join(' ')}`.toLowerCase();
        const score = terms.filter((t) => haystack.includes(t)).length;
        // Drop topically-unrelated plans (no shared term). `terms` is
        // guaranteed non-empty here (early return above).
        if (score === 0) continue;
        scored.push({
          hit: {
            planId: p.id,
            scope: String(p.props['scope'] ?? ''),
            // #2194 — the writing turn, whose discretion labels the plan has.
            ...(typeof p.props['turnId'] === 'string' ? { turnId: p.props['turnId'] } : {}),
            ...(typeof p.props['strategy'] === 'string'
              ? { strategy: p.props['strategy'] }
              : {}),
            ...(typeof p.props['createdAt'] === 'string'
              ? { createdAt: p.props['createdAt'] }
              : {}),
            openStepGoals,
            completedStepGoals,
            resumeFromInProgress,
            resumeFromSideEffecting,
            doneCount,
            totalCount: steps.length,
          },
          score,
        });
      }
      // Rank by term-overlap DESC; `listRecentPlans` already returned
      // createdAt-desc, so a stable sort keeps recency as the tiebreak.
      scored.sort((a, b) => b.score - a.score);
      return scored.slice(0, limit).map((s) => s.hit);
    } catch (err) {
      console.error(
        '[context:plan] plan recall failed — continuing without:',
        err instanceof Error ? err.message : err,
      );
      return [];
    }
  }

  /**
   * Cross-session recall probe — stored processes semantically matching the
   * user message (`processMemory@1` hybrid query, tenant-wide = team). Skipped
   * when no ProcessMemoryService is wired or the leg is disabled. `private`
   * processes are dropped (the store does not filter visibility itself). On
   * any error returns [].
   */
  private async loadProcessHits(
    input: ContextBuildInput,
  ): Promise<RecalledProcess[]> {
    if (this.opts.processRecallDisabled || !this.processMemory) return [];
    try {
      const hits = await this.processMemory.query({
        query: input.userMessage,
        limit: this.opts.processLimit,
        // #1540 — under a shield, no process stored from an unprotected turn.
        ...(input.excludeUnprotected ? { excludeUnprotected: true } : {}),
      });
      return hits
        .filter((h) => h.score >= this.opts.processMinScore)
        .filter((h) => (h.record.visibility || 'team') !== 'private')
        .map((h) => ({
          id: h.record.id,
          title: h.record.title,
          scope: h.record.scope,
          stepCount: h.record.steps.length,
          score: h.score,
        }));
    } catch (err) {
      console.error(
        '[context:process] process recall failed — continuing without:',
        err instanceof Error ? err.message : err,
      );
      return [];
    }
  }

  /**
   * Slice 7 — semantic recall over curated memories + their verbatim
   * excerpts. Skipped when:
   *   - no embeddingClient is wired (the legs need a query vector)
   *   - no `userId` on the input (ACL gate is non-bypassable)
   *   - `memoryRecallDisabled` is true (operator A/B kill switch)
   *
   * Strategy: run MK-search and excerpt-search in parallel against
   * the same query embedding; dedupe on parent-MK external_id so a
   * single MK never fires twice (excerpt-hit takes priority — verbatim
   * matched, the user's question used wording close to the source);
   * fetch parent MKs for excerpt-only hits; pack the top
   * `memoryLimit` memories with up to `excerptsPerMemory` quotes
   * each; score = max(direct MK cosine, best excerpt cosine).
   *
   * On any error returns []: a degraded recall path must not kill the
   * whole turn.
   */
  private async loadMemoryHits(
    input: ContextBuildInput,
  ): Promise<MemoryRecallHit[]> {
    if (this.opts.memoryRecallDisabled) return [];
    const viewer = memoryViewer(input);
    const embeddingClient = currentEmbeddingClient(this.embeddingClient);
    if (!embeddingClient || !viewer) return [];
    const audience = input.audienceOwners ? { audienceOwners: input.audienceOwners } : {};
    // #1536 — under a shield, no memory that holds values no shield masked.
    const shielded = input.excludeUnprotected ? { excludeUnprotected: true } : {};

    let queryVector: number[];
    try {
      queryVector = await embeddingClient.embed(input.userMessage);
    } catch (err) {
      console.error(
        '[context:memory] query embed failed — skipping memory recall:',
        err instanceof Error ? err.message : err,
      );
      return [];
    }
    if (queryVector.length === 0) return [];

    const overshoot = Math.max(this.opts.memoryLimit * 2, 6);
    const excerptOvershoot = Math.max(
      this.opts.memoryLimit * this.opts.excerptsPerMemory * 2,
      10,
    );

    let mkHits: MemorableKnowledgeHit[];
    let excerptHits: PalaiaExcerptHit[];
    try {
      [mkHits, excerptHits] = await Promise.all([
        this.graph.searchMemorableKnowledgeByEmbedding({
          queryEmbedding: queryVector,
          viewerIdariaUserId: viewer,
          ...(input.sharedRecallOnly ? { sharedOnly: true } : {}),
          limit: overshoot,
          minSimilarity: this.opts.memoryMinSimilarity,
          teamVisibility: this.opts.teamVisibility,
          ...(input.agentSlug ? { viewerAgentSlug: input.agentSlug } : {}),
          ...audience,
          ...shielded,
        }),
        this.graph.searchExcerptsByEmbedding({
          queryEmbedding: queryVector,
          viewerIdariaUserId: viewer,
          ...(input.sharedRecallOnly ? { sharedOnly: true } : {}),
          limit: excerptOvershoot,
          minSimilarity: this.opts.memoryMinSimilarity,
          teamVisibility: this.opts.teamVisibility,
          ...(input.agentSlug ? { viewerAgentSlug: input.agentSlug } : {}),
          ...audience,
          ...shielded,
        }),
      ]);
    } catch (err) {
      console.error(
        '[context:memory] backend search failed — skipping memory recall:',
        err instanceof Error ? err.message : err,
      );
      return [];
    }

    // Group excerpt-hits by their parent MK so we can fold them into
    // the per-MK render. Sort each group desc so the strongest matches
    // surface first.
    const excerptsByMk = new Map<string, PalaiaExcerptHit[]>();
    for (const eh of excerptHits) {
      const list = excerptsByMk.get(eh.parentMkId) ?? [];
      list.push(eh);
      excerptsByMk.set(eh.parentMkId, list);
    }
    for (const list of excerptsByMk.values()) {
      list.sort((a, b) => b.cosineSim - a.cosineSim);
    }

    // Index MK-hits + collect parent-MK ids that only excerpts matched.
    const mkById = new Map<string, MemorableKnowledgeHit>();
    for (const mh of mkHits) mkById.set(mh.mk.id, mh);
    const parentsToFetch: string[] = [];
    for (const parentId of excerptsByMk.keys()) {
      if (!mkById.has(parentId)) parentsToFetch.push(parentId);
    }

    // Fetch missing parent MKs (excerpt-only matches). Done sequentially
    // to keep the path simple — count is bounded by excerptOvershoot.
    for (const parentId of parentsToFetch) {
      try {
        const node = await this.graph.getMemorableKnowledge(
          parentId,
          input.userId,
        );
        if (!node) continue; // ACL drop or already deleted
        // Synthetic MK-hit at score 0 — best excerpt drives the score below.
        mkById.set(node.id, { mk: node, cosineSim: 0 });
      } catch {
        // swallow — best-effort fetch
      }
    }

    const merged: MemoryRecallHit[] = [];
    for (const [mkId, mh] of mkById.entries()) {
      const excerpts = (excerptsByMk.get(mkId) ?? []).slice(
        0,
        this.opts.excerptsPerMemory,
      );
      const bestExcerpt = excerpts[0]?.cosineSim ?? 0;
      const score = Math.max(mh.cosineSim, bestExcerpt);
      merged.push({
        mk: mh.mk,
        excerpts: excerpts.map((e) => e.excerpt),
        score,
      });
    }
    merged.sort((a, b) => b.score - a.score);
    return merged.slice(0, this.opts.memoryLimit);
  }

  /**
   * Additive durable tier for manual-authored long-term knowledge.
   *
   * Deliberately separate from the fuzzy memory leg: it ignores the turn-term
   * gate, uses its own low/no cosine floor so paraphrases still hit, and
   * bypasses the fuzzy `memoryLimit`. By default these hits DO enter the
   * relevance judge's candidate set (`durableRelevanceJudgeEnabled`, default
   * true) so off-topic curated facts are dropped; set that flag false to
   * restore the unconditional bypass. Failures degrade to [] — same discipline
   * as `loadMemoryHits`.
   */
  private async loadDurableHits(
    input: ContextBuildInput,
  ): Promise<MemoryRecallHit[]> {
    if (this.opts.durableTierDisabled) return [];
    const viewer = memoryViewer(input);
    const embeddingClient = currentEmbeddingClient(this.embeddingClient);
    if (!embeddingClient || !viewer) return [];

    const reservedSlots = Math.max(0, this.opts.durableReservedSlots);
    if (reservedSlots === 0) return [];

    let queryVector: number[];
    try {
      queryVector = await embeddingClient.embed(input.userMessage);
    } catch (err) {
      console.error(
        '[context:durable] query embed failed — skipping durable recall:',
        err instanceof Error ? err.message : err,
      );
      return [];
    }
    if (queryVector.length === 0) return [];

    const durableKinds = new Set(
      this.opts.durableKinds.map((kind) => kind.toLowerCase()),
    );
    const overshoot = Math.max(reservedSlots * 4, 8);

    let mkHits: MemorableKnowledgeHit[];
    try {
      mkHits = await this.graph.searchMemorableKnowledgeByEmbedding({
        queryEmbedding: queryVector,
        viewerIdariaUserId: viewer,
        limit: overshoot,
        minSimilarity: this.opts.durableMinSimilarity,
        teamVisibility: this.opts.teamVisibility,
        // Rank durable MK among itself at the SQL level — otherwise higher-cosine
        // session noise crowds durable knowledge out of the over-fetch window.
        manuallyAuthoredOnly: true,
        ...(input.sharedRecallOnly ? { sharedOnly: true } : {}),
        ...(input.agentSlug ? { viewerAgentSlug: input.agentSlug } : {}),
        ...(input.audienceOwners ? { audienceOwners: input.audienceOwners } : {}),
        ...(input.excludeUnprotected ? { excludeUnprotected: true } : {}),
      });
    } catch (err) {
      console.error(
        '[context:durable] backend search failed — skipping durable recall:',
        err instanceof Error ? err.message : err,
      );
      return [];
    }

    const durableHits: MemoryRecallHit[] = [];
    for (const hit of mkHits) {
      const kind = String(hit.mk.props['kind'] ?? '').toLowerCase();
      // Durable marker lives on the GraphNode (column `manually_authored`),
      // hydrated by rowToNode — NOT in the `props` JSONB blob.
      if (hit.mk.manuallyAuthored !== true) continue;
      if (!durableKinds.has(kind)) continue;
      durableHits.push({
        mk: hit.mk,
        excerpts: [],
        score: hit.cosineSim,
      });
    }
    durableHits.sort((a, b) => b.score - a.score);
    return durableHits.slice(0, reservedSlots);
  }

  private async loadFtsHits(input: ContextBuildInput): Promise<TurnSearchHit[]> {
    // Vector search first when we have an embedding client + the backend
    // supports it. Semantic recall catches paraphrases ("kredite" ↔ "darlehen")
    // that the lexical query misses. Empty result → fall through to FTS as a
    // lexical safety net (good for specific ids / names).
    const embeddingClient = currentEmbeddingClient(this.embeddingClient);
    if (embeddingClient) {
      try {
        const vector = await embeddingClient.embed(input.userMessage);
        if (vector.length > 0) {
          const hits = await this.graph.searchTurnsByEmbedding({
            queryEmbedding: vector,
            // OB-72: pass the user message verbatim as the FTS leg. The
            // backend turns it into an OR query over its content terms
            // (buildRecallTsQuery, #1822); a message without one stays
            // pure cosine.
            ftsQuery: input.userMessage,
            ...(input.userId ? { userId: input.userId } : {}),
            ...(input.sessionScope ? { excludeScope: input.sessionScope } : {}),
            ...(input.currentTurnId
              ? { excludeTurnIds: [input.currentTurnId] }
              : {}),
            ...(input.agentScopePrefix
              ? { agentScopePrefix: input.agentScopePrefix }
              : {}),
            ...(input.audienceOwners ? { audienceOwners: input.audienceOwners } : {}),
            ...(input.excludeUnprotected ? { excludeUnprotected: true } : {}),
            limit: this.opts.ftsLimit,
            recallMinScore: this.opts.recallMinScore,
            recallRecencyBoost: this.opts.recallRecencyBoost,
            typeWeights: this.opts.recallTypeWeights,
          });
          if (hits.length > 0) return hits;
        }
      } catch (err) {
        console.error(
          '[context] vector search failed, falling back to FTS:',
          err instanceof Error ? err.message : err,
        );
      }
    }
    return this.graph.searchTurns({
      query: input.userMessage,
      ...(input.userId ? { userId: input.userId } : {}),
      ...(input.sessionScope ? { excludeScope: input.sessionScope } : {}),
      ...(input.currentTurnId ? { excludeTurnIds: [input.currentTurnId] } : {}),
      ...(input.agentScopePrefix
        ? { agentScopePrefix: input.agentScopePrefix }
        : {}),
      ...(input.audienceOwners ? { audienceOwners: input.audienceOwners } : {}),
      ...(input.excludeUnprotected ? { excludeUnprotected: true } : {}),
      limit: this.opts.ftsLimit,
    });
  }
}

/**
 * The `viewerIdariaUserId` a curated-memory search needs. Under member-scoped
 * memory the backend ignores it (`audienceOwners` replaces the viewer ACL),
 * so any audience member stands in when the caller left `userId` out.
 */
function memoryViewer(input: ContextBuildInput): string | undefined {
  return input.userId ?? input.audienceOwners?.[0];
}

interface RenderInput {
  verbatimTurns: Array<{ time: string; userMessage: string; assistantAnswer: string }>;
  entityHits: EntityCapturedTurnsHit[];
  ftsHits: TurnSearchHit[];
  relatedEntities: GraphNode[];
  /** Slice 7 — curated-memory hits to render in their own section. */
  memoryHits: MemoryRecallHit[];
  maxChars: number;
}

function renderContext(input: RenderInput): string {
  const parts: string[] = [];
  let budget = input.maxChars;

  const push = (s: string): boolean => {
    if (s.length + 1 > budget) return false;
    parts.push(s);
    budget -= s.length + 1;
    return true;
  };

  if (input.verbatimTurns.length > 0) {
    push(RECALL_HEADINGS.tail);
    for (const t of input.verbatimTurns) {
      const chunk = `- [${t.time}]\n  ${renderUserLine(t.userMessage, 600, 'Nutzer')}\n  Assistent: ${truncate(t.assistantAnswer, 1200)}`;
      if (!push(chunk)) break;
    }
  }

  if (input.entityHits.length > 0 && budget > 500) {
    push(`\n${RECALL_HEADINGS.relatedEntityTurns}`);
    for (const hit of input.entityHits) {
      const label =
        String(hit.entity.props['displayName'] ?? '') ||
        String(hit.entity.props['id'] ?? hit.entity.id);
      const system = String(hit.entity.props['system'] ?? '');
      const model = String(hit.entity.props['model'] ?? '');
      const header = `- ${label} (${system}:${model})`;
      if (!push(header)) break;
      for (const t of hit.turns) {
        const chunk = `  • [${t.time}] Frage: ${truncate(t.userMessage, 400)}\n    Antwort: ${truncate(t.assistantAnswer, 800)}`;
        if (!push(chunk)) break;
      }
    }
  }

  if (input.ftsHits.length > 0 && budget > 500) {
    push(`\n${RECALL_HEADINGS.relatedTurns}`);
    for (const h of input.ftsHits) {
      const chunk = `- [${h.time}] (rank ${h.rank.toFixed(2)})\n  Frage: ${truncate(h.userMessage, 400)}\n  Antwort: ${truncate(h.assistantAnswer, 800)}`;
      if (!push(chunk)) break;
    }
  }

  if (input.relatedEntities.length > 0 && budget > 200) {
    push('\n## Entitäten aus diesen semantisch verwandten Turns');
    for (const e of input.relatedEntities) {
      const label =
        String(e.props['displayName'] ?? '') ||
        String(e.props['id'] ?? e.id);
      const system = String(e.props['system'] ?? '');
      const model = String(e.props['model'] ?? '');
      const id = String(e.props['id'] ?? '');
      const modelOrType = model || e.type;
      const chunk = `- ${label} (${system || e.type}:${modelOrType}${id ? `:${id}` : ''})`;
      if (!push(chunk)) break;
    }
  }

  // Slice 7 — curated-memory section. Rendered LAST so it follows the
  // recall sources (tail / entity / FTS) the LLM already trusts; this
  // keeps the prompt-cache prefix stable when the memory leg returns
  // [] (frequent in cold-start), at the cost of placing the strongest
  // signal at the bottom (LLM still sees it within the same block).
  if (input.memoryHits.length > 0 && budget > 400) {
    push('\n## Verwandte Memories');
    for (const hit of input.memoryHits) {
      const chunk = renderMemoryChunk(hit);
      if (!push(chunk)) break;
    }
  }

  return parts.join('\n');
}

/**
 * Slice 7 — render a single memory-recall hit. One header line per
 * MK with kind + summary, optional truncated rationale, and up to N
 * verbatim excerpt blockquotes. Hard char-cap per render so a few
 * verbose memories don't blow the context budget.
 */
function renderMemoryChunk(hit: MemoryRecallHit): string {
  const kind = String(hit.mk.props['kind'] ?? 'memory');
  const summary = truncate(String(hit.mk.props['summary'] ?? ''), 400);
  const rationaleRaw = hit.mk.props['rationale'];
  const lines = [
    `### ${kind}: ${summary} (score=${hit.score.toFixed(2)})`,
  ];
  if (typeof rationaleRaw === 'string' && rationaleRaw.length > 0) {
    lines.push(truncate(rationaleRaw, 300));
  }
  for (const ex of hit.excerpts) {
    const quote = truncate(ex.props.text, 240);
    lines.push(`> "${quote}"`);
  }
  return lines.join('\n');
}

function truncate(s: string, max: number): string {
  if (s.length <= max) return s;
  return `${s.slice(0, max - 1)}…`;
}

/**
 * Cross-session recall probe — render the plan / process / insight blocks
 * that precede the turn context in the assembled prompt. Budget-aware via a
 * char cap; returns '' when nothing was recalled so the turn budget stays
 * untouched (byte-identical to pre-probe behaviour).
 */
function renderRecallBlocks(
  recalled: RecalledContext,
  maxChars: number,
): string {
  if (
    recalled.plans.length === 0 &&
    recalled.processes.length === 0 &&
    recalled.insights.length === 0
  ) {
    return '';
  }
  const parts: string[] = [];
  let budget = maxChars;
  const push = (s: string): boolean => {
    if (s.length + 1 > budget) return false;
    parts.push(s);
    budget -= s.length + 1;
    return true;
  };

  if (recalled.plans.length > 0) {
    push(RECALL_HEADINGS.plans);
    for (const p of recalled.plans) {
      const label = p.strategy ? truncate(p.strategy, 120) : 'Plan';
      const when = p.createdAt ? ` · ${p.createdAt}` : '';
      // An INTERRUPTED plan (some steps done AND some still open) is resumable:
      // surface the completed steps as "do NOT redo" + an explicit resume point
      // so the turn continues the plan instead of restarting it. This realizes
      // the resume DESCRIPTOR (buildResumePlan) through the one channel that
      // reaches the prompt — turn hooks are observer-only and cannot inject it.
      const interrupted =
        p.completedStepGoals.length > 0 && p.openStepGoals.length > 0;
      if (interrupted) {
        const done = truncate(p.completedStepGoals.join('; '), 240);
        const resumeFrom = truncate(p.openStepGoals[0] ?? '', 160);
        const rest =
          p.openStepGoals.length > 1
            ? ` (danach: ${truncate(p.openStepGoals.slice(1).join('; '), 160)})`
            : '';
        // Side-effect safety: an in_progress resume-from step may have already
        // (partially) applied its effect. Warn before re-running so a
        // side-effecting action isn't duplicated (mirrors buildResumePlan's
        // ambiguous-side-effect guard, which the recall channel would otherwise
        // drop).
        const caveat = p.resumeFromInProgress
          ? p.resumeFromSideEffecting
            ? ' ⚠ Dieser Schritt war IN ARBEIT und hat Seiteneffekte — vor erneutem Ausführen prüfen, ob der Effekt bereits eingetreten ist (nicht doppelt ausführen).'
            : ' (Hinweis: Schritt war IN ARBEIT — Status vor Fortsetzen prüfen.)'
          : '';
        const chunk = `- ${label} (${p.doneCount}/${p.totalCount} erledigt) — UNTERBROCHEN, fortsetzen statt neu beginnen. Bereits erledigt (NICHT wiederholen): ${done}. Fortsetzen bei: ${resumeFrom}${rest}${caveat}${when}`;
        if (!push(chunk)) break;
        continue;
      }
      const open =
        p.openStepGoals.length > 0
          ? ` · offen: ${truncate(p.openStepGoals.join('; '), 300)}`
          : '';
      const chunk = `- ${label} (${p.doneCount}/${p.totalCount} Schritte erledigt)${open}${when}`;
      if (!push(chunk)) break;
    }
  }

  if (recalled.processes.length > 0 && budget > 200) {
    push(`\n${RECALL_HEADINGS.processes}`);
    for (const pr of recalled.processes) {
      const chunk = `- ${truncate(pr.title, 160)} (${String(pr.stepCount)} Schritte, score ${pr.score.toFixed(2)})`;
      if (!push(chunk)) break;
    }
  }

  if (recalled.insights.length > 0 && budget > 200) {
    push(`\n${RECALL_HEADINGS.insights}`);
    for (const ins of recalled.insights) {
      // Durable (curated schema/reference) insights render in full so the
      // agent can rely on them instead of re-running discovery tools; fuzzy
      // insights stay capped. `ins.summary` is already bounded upstream by
      // toRecalledInsight (durable → 2000, fuzzy → 300).
      const rendered = ins.durable ? ins.summary : truncate(ins.summary, 300);
      const chunk = `- ${ins.kind}: ${rendered} (${insightProvenance(ins)}score ${ins.score.toFixed(2)})`;
      if (!push(chunk)) break;
    }
  }

  return parts.join('\n');
}

/** Full render length for DURABLE insights — curated schema/reference
 *  knowledge must reach the agent complete, or it re-discovers (e.g. re-runs
 *  `dynamics_describe`) what it already knows. Fuzzy insights stay capped. */
const DURABLE_SUMMARY_MAX_CHARS = 2000;
const FUZZY_SUMMARY_MAX_CHARS = 300;

function toRecalledInsight(
  hit: MemoryRecallHit,
  durable = false,
): RecalledInsight {
  const correctedAt = isoDay(hit.mk.props[MEMORY_CORRECTED_AT_PROP]);
  const asOf = correctedAt ?? isoDay(hit.mk.props['created_at']);
  return {
    mkId: hit.mk.id,
    kind: String(hit.mk.props['kind'] ?? 'memory'),
    summary: truncate(
      String(hit.mk.props['summary'] ?? ''),
      durable ? DURABLE_SUMMARY_MAX_CHARS : FUZZY_SUMMARY_MAX_CHARS,
    ),
    score: hit.score,
    ...(durable ? { durable: true } : {}),
    ...(asOf !== undefined ? { asOf } : {}),
    ...(correctedAt !== undefined ? { correctedByUser: true } : {}),
  };
}

/** The `YYYY-MM-DD` day of an ISO timestamp property, if it holds one. */
function isoDay(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const day = /^(\d{4}-\d{2}-\d{2})/.exec(value);
  return day?.[1];
}

/**
 * #1863 — the date marker in front of an insight's score: when a user
 * corrected it, or how old it is. The orchestrator's precedence rule refers
 * to the "vom Nutzer korrigiert" wording ({@link USER_CORRECTED_MARKER}).
 */
function insightProvenance(ins: RecalledInsight): string {
  if (ins.correctedByUser === true && ins.asOf !== undefined) {
    return `${USER_CORRECTED_MARKER} ${ins.asOf}; `;
  }
  return ins.asOf !== undefined ? `Stand ${ins.asOf}; ` : '';
}

// ---------------------------------------------------------------------------
// OB-74 (Palaia Phase 5) — Assembler render helpers.
// ---------------------------------------------------------------------------

const COMPACT_USER_CHARS = 80;
const COMPACT_ASSISTANT_CHARS = 40;

/**
 * Render a single hit as a context chunk. Compact-Mode-Snippet (~120 chars)
 * when the candidate pool > compactModeThreshold; otherwise the usual
 * tail format with a truncate cap at 600/1200 chars (analogous to `renderContext`).
 */
function renderHitChunk(hit: CandidateHit, compactMode: boolean): string {
  const time = hit.time;
  if (compactMode) {
    const recording = parseRecordingTranscript(hit.userMessage);
    const u =
      recording === undefined
        ? truncate(hit.userMessage, COMPACT_USER_CHARS)
        : `(Aufnahme) ${truncate(recording.text, COMPACT_USER_CHARS)}`;
    const a = truncate(hit.assistantAnswer, COMPACT_ASSISTANT_CHARS);
    return `- [${time}] ${u} … ${a}${renderColleagueContributions(hit.colleagueContributions, true)}`;
  }
  return `- [${time}]\n  ${renderUserLine(hit.userMessage, 600, 'Nutzer')}\n  Assistent: ${truncate(hit.assistantAnswer, 1200)}${renderColleagueContributions(hit.colleagueContributions, false)}`;
}



function pickReason(c: CandidateHit): AssembledHitReason {
  // Multiplier reasons override origin in the audit so the operator sees
  // what *changed* the ranking — the recall-leg origin is implied by score.
  if (c.agentBoosted) return 'agent-boost';
  if (c.manuallyAuthored && c.origin !== 'tail') return 'manual-boost';
  return c.origin;
}

interface AssembledHitLookup {
  candidate: CandidateHit;
  meta: AssembledHit;
}

/**
 * The assembled turn block as segments: each header and each rendered turn
 * is one segment, every segment after the first carrying the `\n` joiner as
 * its LEADING character. `segments.join('')` is the block `parts.join('\n')`
 * always produced, and a turn renders to the same segment wherever it sits
 * (the first part is always a header), so it stays cacheable across turns.
 */
function renderAssembledSegments(
  fillOrder: ReadonlyArray<CandidateHit>,
  included: ReadonlyArray<AssembledHit>,
  compactMode: boolean,
): string[] {
  return renderAssembledParts(fillOrder, included, compactMode).map((part, i) =>
    i === 0 ? part : `\n${part}`,
  );
}

function renderAssembledParts(
  fillOrder: ReadonlyArray<CandidateHit>,
  included: ReadonlyArray<AssembledHit>,
  compactMode: boolean,
): string[] {
  if (included.length === 0) return [];
  const includedIds = new Set(included.map((h) => h.turnId));
  const ordered: AssembledHitLookup[] = [];
  for (const c of fillOrder) {
    if (!includedIds.has(c.turnId)) continue;
    const meta = included.find((h) => h.turnId === c.turnId);
    if (meta) ordered.push({ candidate: c, meta });
  }

  const parts: string[] = [];
  const tail = ordered.filter((o) => o.candidate.origin === 'tail');
  const recall = ordered.filter((o) => o.candidate.origin !== 'tail');

  if (tail.length > 0) {
    parts.push(RECALL_HEADINGS.tail);
    for (const o of tail) {
      parts.push(renderHitChunk(o.candidate, compactMode));
    }
  }
  if (recall.length > 0) {
    parts.push(
      compactMode
        ? `\n${RECALL_HEADINGS.relatedTurns} (compact)`
        : `\n${RECALL_HEADINGS.relatedTurns}`,
    );
    for (const o of recall) {
      parts.push(renderHitChunk(o.candidate, compactMode));
    }
  }
  return parts;
}
