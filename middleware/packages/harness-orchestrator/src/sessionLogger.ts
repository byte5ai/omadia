import type {
  CaptureDisclosure,
  MemoryStore,
  TurnAmend,
  TurnColleagueContribution,
  TurnIdentityGuardVerdict,
  TurnIngest,
} from '@idaria/plugin-api';
import { isNoReply, scopeGraphKey } from '@idaria/channel-sdk';
import {
  appendToMemoryFile,
  qualifyScope,
  turnNodeId,
  type EntityRef,
  type KnowledgeGraph,
  type TurnMaskedView,
} from '@idaria/plugin-api';
import { isValidSessionId, type ChatSessionStore } from './chatSessionStore.js';
import { stripOrchestratorNotes } from './userFacingAnswer.js';
import type { RunTracePayload } from './runTraceCollector.js';
import {
  recordRunTraceOutcome,
  RunTraceOutcomeStats,
} from './runTraceObservability.js';

export interface SessionLogEntry {
  /** Scope identifier — Teams conversation id, 'http', etc. Becomes a safe dir name. */
  scope: string;
  userMessage: string;
  assistantAnswer: string;
  toolCalls?: number;
  iterations?: number;
  /**
   * Structured anchors for entities touched during this turn, captured by the
   * middleware proxies before response summarisation. Serialised as an HTML
   * comment inside the turn block so the Markdown stays human-readable while
   * a downstream graph-ingest has a deterministic JSON payload to parse.
   */
  entityRefs?: EntityRef[];
  /**
   * Stable identity of the human behind the turn — Teams AAD object id or the
   * HTTP `x-user-id` header. Propagated to the graph for per-user filtering.
   * Not written into the markdown transcript (privacy/readability).
   */
  userId?: string;
  /**
   * Member-scoped memory — the canonical user ids that own this turn (see
   * `TurnIngest.owners`). Forwarded to the graph; never written into the
   * markdown transcript.
   */
  owners?: readonly string[];
  /**
   * Agentic run-graph payload collected by the orchestrator. When present
   * (and a graph sink is configured) the logger fills in the canonical
   * turn id and calls ingestRun alongside ingestTurn.
   */
  runTrace?: RunTracePayload;
  /**
   * #584 WS I — human speaker of `userMessage` for transcript-ingest turns
   * (one entry per attributed utterance). Rendered as the markdown speaker
   * label in place of the literal `**User:**` and passed through to the graph
   * turn as a queryable property. Absent for ordinary Q&A turns — every
   * existing caller renders byte-identically.
   */
  speaker?: string;
  /**
   * #1983 — `recording`: `userMessage` is a chunk of a transcript
   * (`transcribe_recording`), not something the user said. The markdown
   * labels it `**Recording:**` (with the speaker when known) instead of
   * `**User:**`; the stored text carries the marker line
   * (`recordingTranscript.ts`) that the context builder reads.
   */
  source?: 'recording';
  /**
   * #584 WS I — override for the turn timestamp (ISO). Batch transcript
   * ingestion writes many entries in one tick; `turnNodeId(scope, time)` is
   * millisecond-keyed, so same-ms entries would silently upsert into ONE
   * graph turn. Callers ingesting a recording derive per-utterance times from
   * the segment offsets instead. Absent → `new Date()` exactly as before.
   */
  time?: string;
  /**
   * The turn's masked wire texts, for a turn that ran under a privacy handle
   * (`TurnIngest.maskedView`). Handed to the graph only, for a capture
   * decorator that scores the turn with a model of its own; the transcript
   * and the stored turn keep `userMessage` / `assistantAnswer`.
   */
  maskedView?: TurnMaskedView;
  /** #1507 — see `TurnIngest.unprotected`. Handed to the graph only. */
  unprotected?: boolean;
  /** Spec 2042 — see `TurnIngest.identityGuard`. Handed to the graph only. */
  identityGuard?: TurnIdentityGuardVerdict;
  /**
   * Spec 2042 — what the user saw when it differs from what the agent said:
   * a withheld answer is recorded without text (`assistantAnswer: ''`), and
   * the user-visible web-chat mirror keeps the notice instead.
   */
  transcriptAnswer?: string;
  /**
   * ADR-0390 — see `TurnIngest.colleagueContributions`. Handed to the graph
   * only: the markdown transcript and the chat mirror keep what the agent
   * itself said.
   */
  colleagueContributions?: readonly TurnColleagueContribution[];
}

const USER_MSG_MAX = 1_500;
const ASSISTANT_MSG_MAX = 6_000;
const SCOPE_MAX_LEN = 80;

/**
 * Appends chronological Q&A transcripts to the memory store so future turns can
 * look up "what did we discuss before?". The middleware writes these itself — not
 * Claude — so the record survives mid-turn crashes and doesn't cost orchestrator
 * tokens. Claude reads them when a follow-up references prior discussion.
 *
 * Layout: /memories/sessions/<scope>/YYYY-MM-DD.md
 * One file per scope per day; turns are appended chronologically.
 */
export class SessionLogger {
  constructor(
    private readonly store: MemoryStore,
    /** Optional graph sink — when present, each successful log also ingests
     * Session / Turn / Entity nodes. Failures are swallowed so the markdown
     * transcript remains the guaranteed source of truth. */
    private readonly graph?: KnowledgeGraph,
    /** Optional chat-session store. When the scope looks like a chat-tab id
     * (ID_RE-valid, not prefixed with 'http-'/'teams-'), each completed turn
     * is mirrored into the store so a mid-stream reload still recovers the
     * assistant answer without needing the client to PUT. */
    private readonly chatSessionStore?: ChatSessionStore,
    /**
     * Per-orchestrator KG isolation — the Agent (orchestrator) slug owning
     * this logger (= `config.agentId`). When set, every Turn is ingested
     * under the qualified graph scope `<agentSlug>::<scope>` so recall can
     * constrain to this Agent's own turns. The MARKDOWN transcript path is
     * left on the raw (sanitized) scope — it is a shared, conversation-keyed
     * human/recovery artifact (decision A3a). When undefined (legacy
     * single-agent boot / tests), the graph scope stays unqualified exactly
     * as before. MUST match the qualification the orchestrator applies to the
     * retriever's `sessionScope` (same `qualifyScope(agentSlug, rawScope)`),
     * so `turnNodeId` agrees on both the write and the recall side.
     */
    private readonly agentSlug?: string,
    /**
     * #684 — run-trace outcome tallies (in production one instance shared by
     * every logger the orchestrator plugin builds, #1082). Public so an operator
     * surface can read the drop counts without this class growing a reporting
     * responsibility; injectable so two tests in one process cannot read each
     * other's turns. The trace OUTCOMES are only ever written for a turn that
     * actually CARRIED a trace: a turn with no `runTrace` is not a drop, it is
     * a turn the orchestrator collected nothing for. The #1082 tail-only
     * counter is the exception on purpose — it counts turns the capture
     * filter wrote for continuity only, whether or not they carried a trace.
     */
    readonly runTraceStats: RunTraceOutcomeStats = new RunTraceOutcomeStats(),
  ) {}

  async log(
    entry: SessionLogEntry,
  ): Promise<{ turnExternalId: string; captureDisclosure?: CaptureDisclosure }> {
    // An unparseable `time` override falls back to the clock rather than
    // throwing out of `toISOString()` — this field is public plugin-api
    // surface now, and a bad timestamp must not lose the turn.
    const override = entry.time !== undefined ? new Date(entry.time) : undefined;
    const now =
      override !== undefined && !Number.isNaN(override.getTime())
        ? override
        : new Date();
    const iso = now.toISOString();
    const day = iso.slice(0, 10);
    // Millisecond-precision time so back-to-back turns have unique ids. Trade
    // a few characters of header noise for collision-free graph backfill.
    const time = iso.slice(11, 23);
    // Markdown path: raw (sanitized) conversation scope — shared, human/
    // recovery artifact (decision A3a). Graph: agent-qualified so recall is
    // per-orchestrator. `graphScopeFor` is the single source of truth the
    // orchestrator also uses for the retriever's sessionScope/excludeScope.
    const scope = sanitizeScope(entry.scope);
    const gScope = graphScopeFor(this.agentSlug, entry.scope);
    const entityRefs = dedupeEntityRefs(entry.entityRefs ?? []);
    const earlyTurnId = turnNodeId(gScope, iso);

    const startedAt = now.getTime();

    try {
      const virtualPath = `/memories/sessions/${scope}/${day}.md`;
      const turn = renderTurn({
        time,
        userMessage: truncate(entry.userMessage, USER_MSG_MAX),
        assistantAnswer: truncate(entry.assistantAnswer, ASSISTANT_MSG_MAX),
        toolCalls: entry.toolCalls,
        iterations: entry.iterations,
        entityRefs,
        ...(entry.speaker !== undefined ? { speaker: entry.speaker } : {}),
        ...(entry.source !== undefined ? { source: entry.source } : {}),
      });

      // #1753 (ADR-0322) — append, never read the day's file back: a routine
      // that runs every few minutes made every turn re-read and re-write the
      // whole growing file.
      const block = (await this.store.fileExists(virtualPath))
        ? turn
        : renderHeader(scope, day) + turn;
      await appendToMemoryFile(this.store, virtualPath, block);
    } catch (err) {
      console.error(
        '[session-log] markdown write failed:',
        err instanceof Error ? err.message : err,
      );
      // Don't try graph ingest if the markdown write fell over — keeps the
      // two surfaces consistent (either both recorded the turn, or neither).
      if (entry.runTrace) {
        recordRunTraceOutcome(this.runTraceStats, 'transcript-failed', err);
      }
      return { turnExternalId: earlyTurnId };
    }

    // Server-side chat-session mirror. Silently skipped for non-chat scopes
    // (http-*, teams-*, and anything that is not a web session id as the
    // client sent it — `routine:<id>`, `@idaria/ui-channel::<user>::<id>`;
    // the RAW scope is checked, since sanitizing would turn those into valid
    // ids) or if no chat store is wired. This is the recovery path for
    // mid-stream reloads — the client's own PUT idempotency dedupes when both
    // paths land; the store appends only to a session the client created.
    if (this.chatSessionStore && isChatSessionScope(entry.scope)) {
      try {
        // #1956 — the user-facing answer: no orchestrator notes, so the
        // client's PUT of the same turn matches and a reload shows no
        // `<!-- orchestrator:… -->` text. #1896 — a NO_REPLY turn is mirrored
        // as silent and empty, like the stream's `done`.
        const shown = stripOrchestratorNotes(entry.transcriptAnswer ?? entry.assistantAnswer);
        const silent = isNoReply({ text: shown });
        await this.chatSessionStore.appendTurnFromServer(entry.scope, {
          userMessage: entry.userMessage,
          assistantMessage: silent ? '' : shown,
          ...(silent ? { silent: true as const } : {}),
          ...(entry.toolCalls !== undefined && entry.iterations !== undefined
            ? {
                telemetry: {
                  tool_calls: entry.toolCalls,
                  iterations: entry.iterations,
                },
              }
            : {}),
          startedAt,
          finishedAt: Date.now(),
        });
      } catch (err) {
        console.error(
          '[session-log] chat-session mirror failed:',
          err instanceof Error ? err.message : err,
        );
      }
    }

    if (this.graph) {
      const turnExternalId = turnNodeId(gScope, iso);
      let captureDisclosure: CaptureDisclosure | undefined;
      try {
        const ingested = await this.graph.ingestTurn(turnIngestOf(entry, gScope, iso, entityRefs));
        // #1082 — the capture filter wrote this turn for session continuity
        // only. Counted per TURN, with or without a trace: the number of
        // filtered turns is the metric, not a trace outcome. Optional chaining
        // because a graph double may resolve nothing.
        if (ingested?.tailOnly === true) {
          this.runTraceStats.recordCaptureTailOnly();
        }
        captureDisclosure = ingested?.captureDisclosure;
      } catch (err) {
        console.error(
          '[session-log] graph ingest failed:',
          err instanceof Error ? err.message : err,
        );
        // Skip run-trace ingest if the turn write failed — keeps the graph
        // internally consistent (no Run pointing at a missing Turn).
        if (entry.runTrace) {
          recordRunTraceOutcome(this.runTraceStats, 'turn-ingest-failed', err);
        }
        return { turnExternalId };
      }

      if (entry.runTrace) {
        try {
          await this.graph.ingestRun({
            ...entry.runTrace,
            turnId: turnExternalId,
          });
          recordRunTraceOutcome(this.runTraceStats, 'recorded');
        } catch (err) {
          // #684 / #1082 — `ingestRun` can throw for more than one reason: a
          // node it links to is missing (the user's User-Cluster, #684, or the
          // Turn itself), or the pool, connection or an insert failed. The
          // cause is in the error message, and the drop text defers to it
          // rather than guessing. The turn still succeeded and the transcript still
          // holds it; only the trace is missing. Recorded as telemetry loss,
          // not as a turn error.
          recordRunTraceOutcome(this.runTraceStats, 'run-ingest-failed', err);
        }
      }
      return { turnExternalId, ...(captureDisclosure ? { captureDisclosure } : {}) };
    }
    // No graph sink at all. Before #684 this returned in silence, which made a
    // permanently trace-less deployment indistinguishable from a healthy one.
    if (entry.runTrace) {
      recordRunTraceOutcome(this.runTraceStats, 'no-graph-sink');
    }
    return { turnExternalId: turnNodeId(gScope, iso) };
  }

  /**
   * Spec 2042 — patches a turn {@link log} wrote (`KnowledgeGraph.amendTurn`):
   * the identity guard's verdict, and a withheld answer's removal. No new
   * classification; the markdown transcript and the chat mirror are not
   * touched. Best-effort: a graph without `amendTurn` keeps the turn as written.
   */
  async amendTurn(turnExternalId: string, amend: TurnAmend): Promise<void> {
    if (!this.graph?.amendTurn) return;
    try {
      await this.graph.amendTurn(turnExternalId, amend);
    } catch (err) {
      console.error('[session-log] turn amend failed:', err instanceof Error ? err.message : err);
    }
  }
}

/** The graph turn of one session-log row. */
function turnIngestOf(entry: SessionLogEntry, gScope: string, iso: string, entityRefs: EntityRef[]): TurnIngest {
  return {
    scope: gScope,
    time: iso,
    userMessage: entry.userMessage,
    assistantAnswer: entry.assistantAnswer,
    toolCalls: entry.toolCalls,
    iterations: entry.iterations,
    entityRefs,
    ...(entry.userId ? { userId: entry.userId } : {}),
    ...(entry.owners !== undefined ? { owners: entry.owners } : {}),
    ...(entry.speaker !== undefined ? { speaker: entry.speaker } : {}),
    ...(entry.maskedView !== undefined ? { maskedView: entry.maskedView } : {}),
    ...(entry.unprotected !== undefined ? { unprotected: entry.unprotected } : {}),
    ...(entry.identityGuard !== undefined ? { identityGuard: entry.identityGuard } : {}),
    ...(entry.colleagueContributions !== undefined && entry.colleagueContributions.length > 0
      ? { colleagueContributions: entry.colleagueContributions }
      : {}),
  };
}

/**
 * The canonical graph scope for a turn — `sanitizeScope`d conversation id,
 * agent-qualified when an Agent slug is supplied. Exported so the orchestrator
 * computes the retriever's `sessionScope`/`excludeScope` with the EXACT same
 * formula the logger writes, keeping `turnNodeId` consistent across the
 * write (ingest) and read (recall) sides. `undefined` slug = legacy
 * unqualified scope (single-agent boot / tests), byte-identical to pre-isolation.
 */
export function graphScopeFor(
  agentSlug: string | undefined,
  rawScope: string,
): string {
  const base = injectiveScopeKeysEnabled() ? scopeGraphKey(rawScope) : sanitizeScope(rawScope);
  return agentSlug !== undefined ? qualifyScope(agentSlug, base) : base;
}

/**
 * #575 D3 — opt-in switch for the injective graph key.
 *
 * `sanitizeScope` is not injective (spec §2.3): `teams::c1`, `teams:c1` and
 * `teams-c1` share one partition, as do scopes differing only in case or beyond
 * 80 characters. `scopeGraphKey` fixes that — but for any scope that WAS lossy
 * it necessarily produces a different key, which orphans that scope's existing
 * graph partition. In practice that is every `teams-<conv>`, `telegram:<id>`,
 * `routine:<id>`, `conductor:<run>:<step>` and `channelId::conversationId` in a
 * live deployment: their accumulated memory would stop being recalled.
 *
 * So the fix ships DISABLED and a deployment opts in deliberately, rather than
 * discovering the discontinuity after an upgrade. Scopes that were already
 * lossless keep a byte-identical key either way, so enabling it is a no-op for
 * plain chat-tab ids, `'http-default'` and `'teams-unknown'`.
 *
 * Flipping this default to on is a migration, not a patch — it needs a
 * partition rewrite or an accepted recall reset, and that decision is #575
 * Phase 2's, not this PR's.
 */
function injectiveScopeKeysEnabled(): boolean {
  return process.env['IDARIA_INJECTIVE_SCOPE_KEYS'] === '1';
}

/**
 * #1753 — the directory a conversation scope's markdown transcripts live in
 * (`/memories/sessions/<sanitized scope>/<day>.md`), so a delete can remove
 * them with the conversation. Undefined for a blank scope (never a shared dir).
 */
/**
 * #1753 (ADR-0323) — every unqualified graph key a conversation's nodes may
 * carry: the sanitized key and the injective one (`graphScopeFor` picks one
 * per process by flag, and the flag may have changed since the turns were
 * written). For `KnowledgeGraph.purgeConversationHistory({ conversationScopes })`.
 */
export function graphScopeKeysFor(rawScope: string): string[] {
  if (!rawScope || rawScope.trim().length === 0) return [];
  return [...new Set([sanitizeScope(rawScope), scopeGraphKey(rawScope)])];
}

export function sessionTranscriptDir(scope: string): string | undefined {
  if (!scope || scope.trim().length === 0) return undefined;
  return `/memories/sessions/${sanitizeScope(scope)}`;
}

function sanitizeScope(scope: string): string {
  if (!scope || scope.trim().length === 0) return 'unscoped';
  return scope
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, SCOPE_MAX_LEN)
    .toLowerCase();
}

function truncate(value: string, max: number): string {
  const normalised = value.replace(/\r\n/g, '\n');
  if (normalised.length <= max) return normalised;
  return `${normalised.slice(0, max)}\n\n…[gekürzt, Original ${normalised.length} Zeichen]`;
}

function renderHeader(scope: string, day: string): string {
  return [
    `# Session-Transkript — ${scope} — ${day}`,
    '',
    'Chronologisches Protokoll der Q&A-Turns in diesem Scope. Wird von der',
    'Middleware geschrieben, nicht von Claude. Bei wiederkehrenden Themen oder',
    'Rückbezügen auf frühere Gespräche gezielt hier nachschlagen, statt den',
    'gesamten Fach-Werkzeug-Roundtrip zu wiederholen.',
    '',
    '---',
    '',
    '',
  ].join('\n');
}

/** The markdown label of a turn's first half (#1983). */
function speakerLabel(speaker: string | undefined, source: 'recording' | undefined): string {
  if (source === 'recording') return speaker ? `Recording — ${speaker}` : 'Recording';
  return speaker ?? 'User';
}

function renderTurn(args: {
  time: string;
  userMessage: string;
  assistantAnswer: string;
  toolCalls?: number;
  iterations?: number;
  entityRefs: EntityRef[];
  speaker?: string;
  source?: 'recording';
}): string {
  const telemetry =
    args.toolCalls !== undefined || args.iterations !== undefined
      ? `\n*Telemetrie: tools=${args.toolCalls ?? '?'}, iterations=${args.iterations ?? '?'}*\n`
      : '';
  // Entity anchors ride as an HTML comment so humans reading the .md see a
  // clean transcript while a graph-ingest parser picks them up deterministically.
  // Shape: <!-- entities: [{"s":"odoo","m":"hr.employee","id":42,"n":"Müller"}, …] -->
  const entitiesComment =
    args.entityRefs.length > 0
      ? `\n<!-- entities: ${JSON.stringify(args.entityRefs.map(serialiseRef))} -->\n`
      : '';
  return [
    `### ${args.time}Z`,
    '',
    `**${speakerLabel(args.speaker, args.source)}:**`,
    '',
    args.userMessage,
    '',
    '**Assistant:**',
    '',
    args.assistantAnswer,
    telemetry,
    entitiesComment,
    '',
    '---',
    '',
    '',
  ].join('\n');
}

function serialiseRef(ref: EntityRef): Record<string, unknown> {
  // Short keys to keep the inline comment compact; the ingest-side parser
  // maps them back onto the full EntityRef shape.
  const out: Record<string, unknown> = {
    s: ref.system,
    m: ref.model,
    id: ref.id,
  };
  if (ref.displayName) out['n'] = ref.displayName;
  return out;
}

/**
 * A scope is a chat-session id when it's ID_RE-valid and NOT one of the
 * reserved prefixes used by other surfaces (http-*, teams-*). This keeps
 * the server-side chat-session mirror from accidentally creating entries
 * for HTTP smoke tests or Teams conversations.
 */
/** Is this scope a persisted chat session (as opposed to an HTTP/channel
 *  transcript scope)? The `ChatSessionStore` is keyed by exactly these ids. */
export function isChatSessionScope(scope: string): boolean {
  if (scope.startsWith('http-') || scope.startsWith('teams-')) return false;
  return isValidSessionId(scope);
}

function dedupeEntityRefs(refs: EntityRef[]): EntityRef[] {
  const seen = new Map<string, EntityRef>();
  for (const ref of refs) {
    const key = `${ref.system}|${ref.model}|${ref.id}`;
    const existing = seen.get(key);
    // Keep the first one that carries a displayName; otherwise whichever came first.
    if (!existing) {
      seen.set(key, ref);
    } else if (!existing.displayName && ref.displayName) {
      seen.set(key, ref);
    }
  }
  return [...seen.values()];
}
