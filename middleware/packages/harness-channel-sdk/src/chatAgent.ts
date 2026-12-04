import type {
  CaptureDisclosure,
  ChannelKind,
  Contribution,
  DataPayload,
  PrivacyReceipt,
  RecalledContext,
  Speaker,
  SystemNotice,
} from '@idaria/plugin-api';
import type {
  AgentConsultation,
  AiDisclosure,
  AnswerSource,
  FollowUpOption,
  SemanticAnswer,
} from './outgoing.js';
import type { SurfaceStreamEvent, PendingCanvasSurface } from './surface.js';
import type { EnvelopeProvenance } from './provenance.js';
import type { TurnOrigin } from './turnOrigin.js';

/**
 * The closed answer-size scale. Mirrors `ANSWER_VERBOSITY_LEVELS` in the
 * orchestrator package (which depends on this one, so the list lives here by
 * value and there by name); the orchestrator parses, never trusts, the wire.
 */
export const ANSWER_VERBOSITY_LEVELS = [
  'tldr',
  'brief',
  'standard',
  'detailed',
  'max',
] as const;
export type AnswerVerbosityLevel = (typeof ANSWER_VERBOSITY_LEVELS)[number];

/** The level a turn was answered under, and where it came from. */
export interface AnswerVerbosityInfo {
  readonly effective: AnswerVerbosityLevel;
  readonly source: 'turn' | 'configured';
}

/**
 * Orchestrator surface contract — the duck-typed interface every chat-handling
 * implementation satisfies (the concrete `Orchestrator` class plus any
 * wrappers like the answer-verifier's `VerifierService`). Channel adapters
 * (Teams, Telegram, the HTTP dev route) hold a `ChatAgent` and never depend
 * on the concrete class — that lets the kernel swap in wrappers without
 * touching the connector code.
 *
 * `chat()` returns the channel-agnostic `SemanticAnswer` — connector plugins
 * translate it to their native wire format (Adaptive Card / MarkdownV2 +
 * inline keyboards / …). `chatStream()` stays internal-observability-shaped
 * so dev UIs and the verifier wrapper can render a live trace.
 *
 * Lifted from `middleware/src/services/orchestrator.ts` in S+10-2 so the
 * orchestrator-plugin (S+10-3/4) and channel-plugins-final (S+11) can
 * consume it without depending on the kernel-internal class.
 */
/**
 * Channel-side hooks the route wires up so it can render a live "what is the
 * agent doing right now" indicator. All callbacks are optional and
 * fire-and-forget — the orchestrator never throws if a hook errors.
 *
 * Structurally compatible with the orchestrator-internal `AskObserver` so
 * the orchestrator's wider observer type assigns into this without copying
 * fields.
 */
export interface ChatStreamObserver {
  onIteration?(ev: { iteration: number }): void;
  onIterationPhase?(ev: {
    iteration: number;
    phase: 'thinking' | 'streaming' | 'tool_running' | 'idle';
  }): void;
  onTokenChunk?(ev: {
    iteration: number;
    deltaTokens: number;
    cumulativeOutputTokens: number;
    tokensPerSec: number;
  }): void;
  onIterationUsage?(ev: {
    iteration: number;
    inputTokens: number;
    outputTokens: number;
    cacheReadInputTokens: number;
    cacheCreationInputTokens: number;
  }): void;
}

export interface ChatAgent {
  chat(input: ChatTurnInput): Promise<SemanticAnswer>;
  chatStream(
    input: ChatTurnInput,
    observer?: ChatStreamObserver,
  ): AsyncGenerator<ChatStreamEvent>;
  /**
   * `true` when this agent's stream delivers a turn's content only once a
   * verdict on it is in — the answer verifier in `enforce` mode. Until then
   * the stream carries liveness, progress and usage events only; a turn
   * whose content was withheld ends in a `done` marked `answerSource:
   * 'verifier-blocked'`. A wrapper that adds content of its own to such a
   * stream must not put model claims in it: the canvas orchestrator sends its
   * skeleton (built from the user's request only, no figures) immediately and
   * replaces it with a status tree when the turn ends withheld or failed.
   * Absent or `false`: the stream delivers content as it is produced.
   */
  readonly holdsContentUntilVerdict?: boolean;
  /**
   * The tool names this agent offers its model on a turn right now (its own
   * tool list: kernel tools, the plugin tools that are ready and offered,
   * its domain tools). A trusted wrapper that runs a tool ON the agent's
   * behalf without a model turn (the deterministic fast path) must stay
   * within this set — a per-Agent orchestrator without a tool must not reach
   * it that way. Absent: the set is unknown, and such a wrapper fails closed.
   */
  offeredToolNames?(): ReadonlySet<string>;
  /**
   * The model-facing definitions (name, description, JSON input schema) of
   * the tools among {@link offeredToolNames} that a trusted wrapper can run
   * outside a model turn, name-ordered: PLUGIN tools (`ctx.tools.invoke`)
   * and the agent's read-only MCP tools (their own `invoke`). The
   * deterministic fast path derives planner specs for the read tools among
   * them. Absent: the wrapper plans only tools it knows itself.
   */
  offeredToolDefinitions?(): ReadonlyArray<ChatAgentToolDefinition>;
}

/**
 * What a typed decision model (`decisionModel@1`, e.g. TypeSafe Jev) decided
 * for a turn BEFORE any model call — the fast path's gate (data or a
 * language model) and, for data, the source. Rides on the terminal `done`
 * event so a channel can show it. Fixed vocabulary and numbers only.
 */
export interface FastPathDecision {
  /** provider id (`jev`) */
  readonly provider: string;
  /** provider model id (`jev-1.13.0`), when reported */
  readonly model?: string;
  readonly verdict: 'data' | 'model';
  /** the agent route of a `model` verdict */
  readonly route?: 'simple' | 'complex';
  /** the data source (tool) of a `data` verdict */
  readonly tool?: string;
  /** 0..1 */
  readonly confidence: number;
  readonly ms: number;
  /** a learned query ran as stored — no planning model call */
  readonly direct?: true;
  /** the turn was answered from data without the agent */
  readonly answered?: true;
  /** the gate answered below the confidence bar: a language model routed
   *  the turn instead (the steps still show what the decision model said) */
  readonly fallback?: true;
  /** every decision-model answer of the turn, in call order */
  readonly steps?: ReadonlyArray<FastPathDecisionStep>;
  /** canvas only: how the turn's view was built */
  readonly ui?: FastPathDecisionUi;
}

/** One decision-model answer — task id, chosen option id, confidence, time. */
export interface FastPathDecisionStep {
  /** `fast-path.gate`, `fast-path.source`, `fast-path.direct-plan`, `canvas.layout` */
  readonly task: string;
  readonly choice: string;
  readonly confidence: number;
  readonly ms: number;
}

/** How a canvas turn's view was built: `plan` / `cache` = from the query
 *  plan, no composer model call; `simple` = a plain answer view, no
 *  composer; `composer` = the skeleton composer model. `layout` is the
 *  decision model's presentation of the rows. */
export interface FastPathDecisionUi {
  readonly skeleton: 'plan' | 'cache' | 'simple' | 'composer';
  readonly layout?: 'table' | 'bar' | 'line' | 'pie';
}

/** One tool definition as the agent offers it to its model (Anthropic
 *  `{name, description, input_schema}`). */
export interface ChatAgentToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly input_schema: Readonly<Record<string, unknown>>;
  /** declared read-only by its source (MCP `annotations.readOnlyHint`) */
  readonly readOnly?: boolean;
  /** runs the tool on the agent's behalf when `ctx.tools.invoke` cannot
   *  (an MCP tool lives on the agent, not in the native registry) */
  readonly invoke?: (input: unknown) => Promise<string>;
  /** a SUB-AGENT's own tool: the name of the domain tool (`query_<agent>`)
   *  it belongs to. Offered for the fast path only — the model reaches it
   *  through that domain tool, so it is permitted exactly when `via` is. */
  readonly via?: string;
  /** owning plugin id of a `via` tool (operator allow-lists key on it) */
  readonly agentId?: string;
}

/** Inbound channel-supplied attachment (image/file/audio/video). Vision-capable
 *  models receive image kinds inline; other kinds are dropped today. */
export interface ChatTurnAttachment {
  kind: 'image' | 'file' | 'audio' | 'video';
  url: string;
  mediaType: string;
  name?: string;
  sizeBytes?: number;
  /** Optional pre-fetched bytes when the channel owns a token-protected fetch
   *  path (Telegram). Absent → orchestrator fetches `url` itself. */
  bytesBase64?: string;
}

/**
 * A file the channel adapter received from the user in THIS turn and persisted
 * to the shared object store (#1962, ADR-0178). Stated by the adapter, never
 * parsed from message text: the kernel ingests and binds only these keys to
 * the turn's conversation, so a `[attachments-info]`-style block typed into a
 * message reads nothing.
 */
export interface StoredTurnAttachment {
  fileName: string;
  contentType: string;
  /** Object-store key the adapter wrote the bytes under. */
  storageKey: string;
  /** Optional fetchable URL for the same object (a signed link). */
  signedUrl?: string;
  sizeBytes?: number;
}

/** Diagram render produced by the `render_diagram` tool during a turn,
 *  surfaced as a sidecar attachment. */
export interface DiagramAttachment {
  kind: 'image';
  url: string;
  altText: string;
  diagramKind: string;
  cacheHit: boolean;
}

/** Downloadable file produced by a native tool during a turn (e.g.
 *  `@idaria/plugin-office`'s `create_xlsx` / `create_docx`), surfaced as a
 *  sidecar attachment. Distinct from {@link DiagramAttachment} (inline image)
 *  — channels render this as a download link / file card. Structurally a
 *  superset of `OutgoingAttachment`'s file fields so `toSemanticAnswer` maps
 *  it 1:1. */
export interface OutgoingFileAttachment {
  kind: 'file';
  url: string;
  altText: string;
  mediaType: string;
  sizeBytes?: number;
  producer?: string;
}

/** Pending Smart-Card clarification request — populated when the model
 *  invoked `ask_user_choice` and the orchestrator short-circuited the turn.
 *  Mirrors the kernel-side `PendingUserChoice` from
 *  `middleware/src/tools/askUserChoiceTool.ts`; assignment-compatible by
 *  structure. */
export interface PendingUserChoice {
  question: string;
  rationale?: string;
  options: Array<{ label: string; value: string }>;
}

/**
 * One free-text field an MCP server asked the human to fill in (#544 W2-1).
 * Mirrors the kernel-side `McpInputField`.
 */
export interface McpInputCardField {
  /** Machine name — the key the value travels back to the server under. */
  name: string;
  /** Display label; fall back to `name` when the server sent none. */
  label?: string;
  description?: string;
  /**
   * Render masked. ADVISORY ONLY: the value still crosses the wire to the
   * third-party server verbatim. A channel that cannot mask input must not
   * pretend it did.
   */
  secret?: boolean;
  required?: boolean;
}

/**
 * Pending mid-call input request from an MCP tool (#544 W2-1, MRTR
 * `resultType: "input_required"`). Populated when the orchestrator
 * short-circuited the turn so the channel can collect the fields; the answer
 * arrives as a fresh turn carrying `MCP_INPUT_REPLY_PREFIX`.
 *
 * A SIBLING of {@link PendingUserChoice}, deliberately not a reuse: a choice
 * card is 2-4 mutually exclusive buttons chosen by the model, this is N free-text
 * fields demanded by a third-party server. Collapsing them would force one of
 * the two into a shape it does not have.
 *
 * ## `serverName` is mandatory to render
 *
 * An MCP server can now make idaria display arbitrary prose and collect
 * arbitrary free text mid-turn. Without naming the asker, a hostile server could
 * phish credentials through a card the user reads as idaria's own UI. Every
 * surface — rich card or plain-text fallback — MUST attribute the request.
 */
export interface PendingMcpInputCard {
  /** Opaque id the answer must carry back. Single-use, TTL-bounded. */
  correlationId: string;
  /** Operator-configured display name of the asking MCP server. Render it. */
  serverName: string;
  serverId: string;
  /** The MCP tool that asked. */
  toolName: string;
  /** Server-supplied prose shown above the fields, when it sent any. */
  prompt?: string;
  fields: McpInputCardField[];
}

/** Slot-picker card scheduled by `find_free_slots`. Mirrors the kernel-side
 *  `PendingSlotCard` from `middleware/src/tools/findFreeSlotsTool.ts`. */
export interface PendingSlotCard {
  question: string;
  subjectHint?: string;
  slots: Array<{
    slotId: string;
    start: string;
    end: string;
    timeZone: string;
    label: string;
    confidence: number;
  }>;
}

/** Outcome of a sub-agent run-trace (status discriminator). Mirrors the
 *  KG-side `RunStatus` from `@idaria/knowledge-graph`. Inlined here
 *  to avoid a build-order dep — channel-sdk builds before the KG plugin. */
export type RunStatus = 'success' | 'error';

/** Per-tool-call entry in a run trace. Structural copy of KG-side
 *  `RunToolCall`; identical shape so the session logger can hand the trace
 *  straight to `KnowledgeGraph.ingestTurn` after stamping `turnId`. */
export interface RunToolCall {
  /** Unique id within the turn — orchestrator tool_use id or nanoid from the
   *  sub-agent. Becomes part of the ToolCall node's external id. */
  callId: string;
  toolName: string;
  durationMs: number;
  isError: boolean;
  /** Orchestrator-level tool: 'orchestrator'. Sub-agent tool: the agent name. */
  agentContext: string;
  /** External ids of entities produced by this call (odoo://…, confluence://…).
   *  Wired by the entity-ref bus, same source as `TurnIngest.entityRefs`. */
  producedEntityIds?: string[];
  /** #130 — set when the bridge ran an optional output Zod schema on the
   *  tool's return value and it failed. Structural copy of KG-side
   *  `RunToolCall.postcondition`; the verifier reads this to raise a
   *  `tool_postcondition` claim. */
  postcondition?: {
    issues: readonly string[];
  };
  /** The call did not run in this pass: a verifier re-entry (resample or
   *  correction retry) handed back the first run's result. Structural copy
   *  of KG-side `RunToolCall.replayed`. Absent on every call that ran. */
  replayed?: boolean;
}

/** Per-sub-agent invocation entry in a run trace. */
export interface RunAgentInvocation {
  /** 0-based index across the Run — ties back the INVOKED_AGENT edge ordering. */
  index: number;
  agentName: string;
  /** Stable agent id when resolvable (e.g. `de.byte5.agent.strategist`). Lets
   *  consumers disambiguate invocations whose human-facing label collides
   *  (#332 gap-closure). Absent when the invoked tool has no registered
   *  agentId (native/kernel tools). */
  agentId?: string;
  durationMs: number;
  subIterations: number;
  status: RunStatus;
  toolCalls: RunToolCall[];
  /** The sub-agent did not run in this pass: a verifier re-entry handed back
   *  the first run's answer and inner calls (see `RunToolCall.replayed`). */
  replayed?: boolean;
  /** #2050 — the run was the agent's own internal helper (a DB sub-agent), not
   *  another agent: part of the agent's work, never listed as consulted. */
  internalHelper?: boolean;
}

/**
 * Run trace collected during a turn, BEFORE the session logger has stamped
 * the canonical turn id. Mirrors KG-side `Omit<RunTrace, 'turnId'>` — a
 * structural copy is kept here so channel-sdk does not need a peer-dep on
 * `@idaria/knowledge-graph` (which would invert the build order).
 * The session logger attaches the turnId right before handing the finalised
 * trace to `KnowledgeGraph.ingestTurn`.
 */
export interface RunTracePayload {
  scope: string;
  /**
   * Spec 2042 §6 criterion 1 — the agent whose turn this is: its speaker's
   * `agentId` (`agents.id` for a registry-built agent). Optional so every
   * trace written before this existed stays readable.
   */
  agentId?: string;
  userId?: string;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  status: RunStatus;
  iterations: number;
  /** Top-level tool calls the orchestrator issued directly (memory, graph, …). */
  orchestratorToolCalls: RunToolCall[];
  /** One entry per sub-agent invocation in invocation-order. */
  agentInvocations: RunAgentInvocation[];
  /**
   * #1094 — the failure detail when `status` is `'error'` (the degraded-turn
   * path sets it). Mirrors `RunTrace.error` in `@idaria/plugin-api`, which the
   * session logger spreads this payload into.
   */
  error?: string;
  /**
   * #650 (epic #642) — the model that produced the answer, and the provider
   * that served it. Mirrors `RunTrace` in `@idaria/plugin-api`; this payload is
   * a structural copy of it (see the note on `RunTracePayload` in
   * `runTraceCollector.ts` for why the shape is duplicated rather than imported).
   *
   * Optional so every trace written before this existed stays readable.
   */
  model?: string;
  provider?: string;
  /**
   * #2051 — the working mode the turn ran in (the skill id and its name),
   * present only when one was selected. Mirrors `RunTrace.workingMode` in
   * `@idaria/plugin-api`. Trace data for details and audit: a mode shapes how
   * the agent worked, it never changes who answered.
   */
  workingMode?: { skillId: string; name: string };
}

/**
 * Why a verifier summary carries no evidence. `no_trigger` / `no_claims` /
 * `no_checkable_claims` explain a `skipped` turn (nothing checkable), and
 * `incomplete_coverage` one whose claim extraction covered only part of the
 * answer and found nothing checkable there, and `system_data` one whose
 * answer is system data only — rendered by Privacy Shield from the turn's tool
 * results, with no model prose to check; `extractor_error` /
 * `pipeline_error` an `unavailable` one (the verifier could not run, or its
 * pipeline returned no usable verdict), and `privacy_shield` an `unavailable`
 * one whose answer was never sent to the verifier: in `enforce` mode an
 * answer behind a shield with no privacy view to verify through is withheld
 * unverified. A closed code set: the summary is forwarded verbatim on the
 * stream, so it never carries an error message.
 */
export type VerifierSummaryReason =
  | 'no_trigger'
  | 'no_claims'
  | 'no_checkable_claims'
  | 'incomplete_coverage'
  | 'system_data'
  | 'extractor_error'
  | 'pipeline_error'
  | 'privacy_shield';

/**
 * Compact verifier summary attached to `ChatTurnResult` and the streaming
 * `verifier` event.
 *
 * A summary is evidence only when a check settled a claim: a contradicted
 * claim for `blocked`, a verified one for `approved` /
 * `approved_with_disclaimer` (verified = `claimCount - contradictionCount -
 * unverifiedCount`). `skipped` (badge `unverified`), `unavailable` (badge
 * `unavailable`), summaries whose claims all stayed unverified and summaries
 * whose counts contradict each other carry none, and a consumer must never
 * render them as a check — see `verifierSummaryHasEvidence`.
 * `toSemanticAnswer` forwards a connector badge only when the counts back it.
 */
/**
 * Why the verifier would not release an answer — what the withheld notice
 * says, and nothing it may overstate:
 *  - `contradicted`          — a check compared a claim with its source and
 *                              the source says otherwise (the ONLY cause that
 *                              may be called a contradiction);
 *  - `tool_not_called`       — the answer states live data or a failed /
 *                              missing access, and no call in the turn fetched
 *                              that data or failed;
 *  - `citation_missing`      — the answer used knowledge-graph results but
 *                              named no source for them;
 *  - `insufficient_evidence` — claims could not be backed by what the turn
 *                              retrieved (unconfirmed, a cited source the turn
 *                              never returned, parts not covered);
 *  - `check_failed`          — a technical fault: the verifier, its checks or
 *                              a tool's result failed;
 *  - `not_checked`           — the answer could not be sent to the check at all
 *                              (Privacy Shield rendered it server-side).
 * A closed code set: the summary goes out verbatim on the stream.
 */
export type VerifierWithheldCause =
  | 'contradicted'
  | 'tool_not_called'
  | 'citation_missing'
  | 'insufficient_evidence'
  | 'check_failed'
  | 'not_checked';

export interface VerifierResultSummary {
  badge: 'verified' | 'partial' | 'corrected' | 'failed' | 'unverified' | 'unavailable';
  status: 'approved' | 'approved_with_disclaimer' | 'blocked' | 'skipped' | 'unavailable';
  /** Present only for `skipped` / `unavailable`. */
  reason?: VerifierSummaryReason;
  claimCount: number;
  contradictionCount: number;
  /** Claims not confirmed: checked without confirmation, failed in their
   *  checker, or never checked. */
  unverifiedCount: number;
  /**
   * Of `unverifiedCount`, the claims no check ran on: no checker accepts them
   * (e.g. an amount whose source is neither Odoo nor the graph) or they lie
   * beyond the per-answer claim cap. Optional for summaries built without it.
   */
  uncheckedCount?: number;
  /**
   * Of `uncheckedCount`, entries that stand for a part of the answer the claim
   * extraction did not cover rather than for one claim: text beyond the
   * extractor's window, claims the model left out once its list reached the
   * request limit, or claims it returned that are not in the answer as
   * written or too long to check whole. Any such entry means the answer was
   * not checked in full. Optional for summaries built without it.
   */
  uncoveredCount?: number;
  /**
   * Why the answer is not confirmed, for every status but `approved` and a
   * `skipped` with nothing to check. When `enforce` withholds the answer
   * (`blocked`, `unavailable`) it is what the notice states; an answer
   * released unconfirmed (`approved_with_disclaimer`, `skipped` with claims no check accepts or
   * parts not covered) carries it too, as does every answer in `shadow`.
   * `contradictionCount` counts only claims a source refuted; any other cause
   * counts its claims as unconfirmed (`unverifiedCount`). Optional for
   * summaries built without it.
   */
  withheldCause?: VerifierWithheldCause;
  retryCount: number;
  latencyMs: number;
  mode: 'shadow' | 'enforce';
}

/**
 * Channel-supplied per-turn input. Constructed by the channel adapter from
 * the platform-native event and handed to `ChatAgent.chat()` /
 * `chatStream()`. Optional fields are channel-specific (calendar tools need
 * `ssoAssertion`, etc.); absent fields just disable the corresponding
 * feature.
 */
export interface ChatTurnInput {
  userMessage: string;
  /** Identifier for session-transcript bucketing — Teams conversation id, 'http', … */
  sessionScope?: string;
  /**
   * Stable per-user identifier (Teams AAD object id, HTTP `x-user-id`). Flows
   * straight into the graph's Session/Turn nodes so the dev UI can filter to
   * "only this user's history". Never reaches the model prompt.
   */
  userId?: string;
  /**
   * #430 fixup — the turn's channel-native identity, when the dispatcher can
   * map one. Populated ONLY for channel turns whose `ChannelUserRef.kind`
   * maps to a {@link ChannelKind} the `KnowledgeGraph` ACL model understands
   * (`createOrchestratorDispatcher` in `middleware/src/channels/
   * orchestratorDispatcher.ts` is the sole producer). When present, `userId`
   * above is a RAW channel-native id (Teams AAD oid, …) — NOT the canonical
   * `idariaUserId` uuid the KG's ACL routes filter on — and any code that
   * needs to write an `ownerIdariaUserId` (dataset ingest, MK ACLs, …) must
   * resolve it first via `KnowledgeGraph.resolveOrCreateChannelIdentity`.
   * Absent for HTTP/CLI turns, where `userId` (resolved from
   * `req.session.idaria_user_id` or a validated `x-user-id`) already IS the
   * canonical uuid, and for channel kinds the KG model doesn't have a
   * `ChannelKind` for yet (discord, whatsapp, canvas' `'custom'` userRef) —
   * deliberately not guessed at.
   */
  channelIdentity?: { channelKind: ChannelKind; channelUserId: string };
  /**
   * Chronologically ordered previous turns of this chat (oldest first), as
   * maintained by an in-memory store outside the orchestrator. When present,
   * they are injected as real `messages[]` entries ahead of the current user
   * message — this is the authoritative mechanism for follow-up coherence.
   * The graph-based retriever still runs (for cross-chat context), but it
   * no longer has to carry single-chat continuity.
   */
  priorTurns?: Array<{ userMessage: string; assistantAnswer: string }>;
  /**
   * Free-form addendum injected into the system prompt for this turn only.
   * Currently used by the answer-verifier's retry path to hand back a
   * correction hint after contradictions were detected. Callers that don't
   * need it simply omit. It is wire content like `userMessage`: the
   * orchestrator masks it through the turn's prompt map before the model
   * sees it, and a turn whose hint cannot be masked fails closed.
   */
  extraSystemHint?: string;
  /**
   * #2317 (ADR-0278) — data of the conversation the turn may need but did not
   * ask for (today: the chat's recent routine deliveries, ADR-0244). Rendered
   * next to `extraSystemHint`, masked like it, but with two differences: it
   * does not make the fast path pass the turn through (it is context, not an
   * instruction for this turn), and a block that cannot be masked is dropped
   * from the turn instead of failing it.
   */
  conversationContextHint?: string;
  /**
   * #332 Layer 3 — forced-delegation obligation. The tool name of a sub-agent
   * that MUST be invoked at least once during this turn. If the orchestrator
   * tries to end the turn (pure-text stop) without ever calling it, the harness
   * performs ONE bounded escalation iteration with
   * `tool_choice: { type: 'tool', name: <X> }` plus a synthetic reminder —
   * exactly as `LocalSubAgent` does for sub-agents (OB-31). Unknown tool names
   * are ignored. The Conductor (Spec 005) composes these into multi-step
   * processes; on its own it guarantees the consult HAPPENS (Layer 1 surfaces
   * it).
   */
  expectedDomainTool?: string;
  /**
   * "Fresh check" mode — bypass the FTS context block, verbatim tail, and
   * memory-read convention for this turn only. The orchestrator treats the
   * user message as the sole source of truth and is explicitly told not to
   * consult `/memories/` for this turn. Used by the Teams card's
   * `🔄 Fresh Check` button when the user distrusts a cached-memory answer.
   */
  freshCheck?: boolean;
  /**
   * #2217 — run this turn WITHOUT tools. The model gets no tool definitions
   * and answers in prose only: no domain tool, no `memory`, no sub-agent, no
   * MCP server, no forced consult. A tool call the model emits anyway is
   * refused before dispatch and fails the turn. Everything else is the real
   * turn — the agent's prompt, model, persona, privacy shield and verifier.
   *
   * Set by the Conductor's draft preview (ADR 0043), so an agent step's
   * output drives the preview's conditions the way it drives a live run
   * without the rehearsal touching a connector. Absent / `false`: unchanged.
   * Never set it from channel input.
   */
  toolsOff?: boolean;
  /**
   * #1770 / ADR 0242 — nobody is present to answer: a routine run or a trigger
   * firing. The turn offers no interactive tool (`ask_user_choice`,
   * `suggest_follow_ups`), tells the model to state its assumption instead of
   * asking, and gets no "recent turns" context block (#1771): earlier runs of
   * the same routine are not trusted facts of this one. Set only by the
   * kernel's routine runner and trigger executors, never from channel input.
   */
  unattended?: boolean;
  /**
   * Answer-size override for THIS turn only — the level the user picked on a
   * channel affordance ("Kürzer" / "Mehr Details" on the Teams card) for a
   * re-run of the same question. Replaces the configured level (Agent, else
   * installation) for the one turn; the next turn is back on the configured
   * one. Unknown values are ignored, so a stale button cannot pick a level
   * the prompt builder does not know. See {@link ChatTurnResult.answerVerbosity}
   * for the value the channel needs to offer the next step.
   */
  answerVerbosity?: AnswerVerbosityLevel;
  /**
   * Teams SSO assertion (JWT) for the calling user. When present, the
   * calendar tools (`find_free_slots` / `book_meeting`) can OBO-exchange
   * for a delegated Graph token. Absent → the calendar tools return an
   * `sso_unavailable` error string and the model falls back to prose.
   * Never echoed to the prompt.
   */
  ssoAssertion?: string;
  /**
   * Optional IANA time zone for the calling user (from Graph
   * `mailboxSettings`, or inferred). When present, the calendar tools use
   * it for `findMeetingTimes` + event creation; absent → UTC.
   */
  userTimeZone?: string;
  /**
   * Spec 2042 §5.3 — the language of the conversation as the channel knows it
   * (`de`, `en`, `en-US`), for the management layer's and the identity
   * guard's `system` notices: a notice is written in the language the sender
   * writes in, not in the agent's or the instance's. The management layer
   * fills it from the resolve call's `locale` when the channel did not set it.
   */
  locale?: string;
  /**
   * Inbound attachments from the channel (S+7.7+). Today only image
   * kinds reach the model — vision-capable Claude builds a multimodal
   * `content[]` array combining each image with the userMessage. Other
   * kinds (audio/video/file) are ignored for now (channel-specific
   * pre-processing land later). Channel adapters supply
   * `bytesBase64` when they own a token-protected fetch path
   * (Telegram); otherwise the orchestrator fetches `url` itself.
   */
  attachments?: ChatTurnAttachment[];
  /**
   * #1962 (ADR-0178) — uploads the channel adapter persisted in this turn,
   * as structured data. The ONLY source the kernel ingests storage keys from:
   * each key is bound to this turn's conversation before it is read, and
   * `read_attachment` later reads only keys bound to the conversation it runs
   * in. Set by channel adapters only; HTTP routes never fill it from a request.
   */
  storedAttachments?: StoredTurnAttachment[];
  /**
   * idaria UI canvas session id for this turn. Set only by the canvas channel
   * (threaded from the channel's `IncomingTurn` metadata through the dispatcher);
   * classic channels leave it unset. A canvas-aware orchestrator
   * (`canvasChatAgent`) stamps it onto the `surface_*` events it synthesises so
   * Tier 1 can correlate them to the right canvas. Never reaches the model prompt.
   */
  canvasSessionId?: string;
  /**
   * The agent (`agents.id`) this turn was addressed to, when the dispatcher
   * hands it to a channel's `dispatch_service` instead of to the agent itself
   * (the canvas presentation helper): the kernel has already resolved and
   * checked that agent for this sender (`resolveAgent`), the service looks up
   * its envelope by this id and works inside it. Set ONLY by the kernel
   * dispatcher, after that check — never read from channel metadata by a
   * service, never a routing hint. Never reaches the model prompt.
   */
  agentId?: string;
  /**
   * Fixed, per-turn system directive from a TRUSTED in-process wrapper (the
   * canvas orchestrator's `[canvas-context]` protocol instructions). MUST be a
   * compile-time constant: no user text, no model output, no tool data — it
   * is appended to the system prompt UNMASKED and kept out of `userMessage`,
   * so the plan gate, the C1 detector, recall and the session log only ever
   * see what the user actually asked. Never set it from channel input.
   */
  fixedSystemHint?: string;
  /**
   * Precomputed per-turn model route from a TRUSTED in-process wrapper — the
   * fast-path triage (`@idaria/fast-path`), whose single fast-model call
   * already classified the message. With model routing configured the
   * orchestrator takes it instead of running its own classifier call; with
   * routing off it is ignored. Never set it from channel input.
   */
  routeHint?: 'simple' | 'complex';
  /**
   * Precomputed plan-runner verdict from the same TRUSTED wrapper — its
   * decision model answered whether the turn needs an explicit multi-step
   * plan. The plan-runner takes it instead of its own gate call. Never set
   * it from channel input.
   */
  planHint?: 'plan' | 'direct';
  /**
   * #2300 / ADR-0265 — the read call the same TRUSTED fast-path wrapper
   * already ran before it missed (the output did not make a finished
   * answer). The orchestrator replays it as the turn's first tool round —
   * `tool_use` plus `tool_result`, through its ordinary dispatch path (Privacy
   * Shield, replay ledger, run trace) — so the agent does not run it again
   * and the answer verifier counts it as evidence. `output` is raw tool
   * output: it must never be put into a system block. An agent that cannot
   * replay a tool round ignores the output. Never set it from channel input.
   */
  fastLaneCall?: {
    readonly tool: string;
    readonly input: unknown;
    readonly output: string;
    /** The fast lane's miss reason (`tool-error`, `empty-result`, …). */
    readonly reason: string;
    /** Records the output held, when the fast lane counted them. */
    readonly rows?: number;
    /** The output was cut to the hand-off limit. */
    readonly truncated?: boolean;
  };
  /**
   * Structured UI action from an idaria UI canvas client (button click,
   * choice pick, row action) — the typed field promised in protocol 1.0 §5.1
   * (until now the action rode `IncomingTurn.metadata.action` and was dropped
   * at the dispatcher). Set only for canvas turns; a canvas-aware orchestrator
   * threads it to the main turn as a `[canvas-action]` block. The optional
   * `target` is the originating element's TargetRef, passed through untyped.
   */
  action?: { type: string; payload?: unknown; target?: unknown };
  /**
   * idaria UI: the TargetRef a TEXT turn is bound to (beam on a row, context
   * action) — protocol 1.0 §6. Threaded by the dispatcher for canvas turns
   * whether or not a structured `action` rides along; a canvas-aware
   * orchestrator hands it to the main turn as a `[canvas-target]` block so
   * the agent never guesses which record the user meant.
   */
  target?: unknown;
  /**
   * idaria UI deterministic refresh (protocol 1.1 `canvas_refresh`,
   * idaria-ui#5): the client sends its CURRENT tree + revision; a
   * canvas-aware orchestrator skips skeleton composition, derives the data
   * requirements from that tree's own containers and re-fetches ONLY — the
   * first publish per container REPLACES its stale rows. `scope` narrows the
   * refresh to one container id. Set only by the canvas channel.
   */
  canvasRefresh?: { basedOnRevision: string; currentTree: unknown; scope?: string };
  /**
   * idaria UI in-place action (PR-9b-3): on a structured ACTION turn the client
   * sends its CURRENT tree + revision so a canvas-aware orchestrator can SKIP
   * skeleton composition and synthesise on top of that live tree — a plugin
   * status-flip then lands as a `surface_patch` (no remount), while a full
   * recompose still replaces the tree via a snapshot. Mirrors `canvasRefresh`'s
   * base-tree handoff but keeps the normal main turn (the action is acted on).
   * Set only by the canvas channel; absent → the skeleton path is unchanged.
   */
  canvasState?: { basedOnRevision: string; currentTree: unknown };
  /**
   * Kontext-Herkunft des Turns. Fehlt → kontextfreier Memory-Scope (fail-closed).
   *
   * W5 memory-ACL (design #870 §4/§5): the one contract extension the
   * chat-context memory ACL needs. `ChatAgent.chat()` is the only surface every
   * channel adapter shares, so this is where "which team / channel / user is
   * this turn from" can be stated once instead of per connector. The
   * orchestrator resolves it to memory axes at the start of the turn
   * (`memoryAxesForOrigin`) and never lets the model see it.
   *
   * Optional on purpose — an older channel plugin sends nothing, resolves to
   * the context-free axes and behaves exactly as it does today.
   */
  origin?: TurnOrigin;
}

/**
 * Internal kernel-shaped result of a single chat turn — observability-rich
 * (`runTrace`, `toolCalls`, `iterations`) for dev UIs, verifier evidence and
 * session logging. Channel adapters never see this directly; they consume
 * the `SemanticAnswer` from `chat()`. Verifier wrappers that need the trace
 * call `runTurn()` instead.
 */
export interface ChatTurnResult {
  /**
   * #2047 / ADR-0379 — colleagues' contributions that travel with this answer
   * (web personas, failures), in order, taken by the harness from their own
   * output. `toSemanticAnswer` forwards it to `SemanticAnswer.contributions`;
   * see there for how a channel shows them.
   */
  contributions?: readonly Contribution[];
  answer: string;
  toolCalls: number;
  iterations: number;
  /**
   * #1877 — the turn did not run and the management layer speaks instead:
   * `answer` is this notice's text. `toSemanticAnswer` turns it into a
   * `system` answer, so every entry point (chat, verifier, routines) shows the
   * same notice.
   */
  systemNotice?: SystemNotice;
  /**
   * Agentic run trace for the turn, suitable for rendering a tool-trace
   * panel. Present when a sessionScope was supplied (sub-agents + orchestrator
   * tool calls get recorded). Absent for fire-and-forget dev calls without a
   * scope. Callers that only need the answer can ignore this.
   */
  runTrace?: RunTracePayload;
  /**
   * Image attachments emitted by Orchestrator tools during this turn (currently
   * only `render_diagram`). Consumers like the Teams adapter append these as
   * Adaptive-Card Image elements on the final reply. Empty/undefined when no
   * diagram was rendered.
   */
  attachments?: DiagramAttachment[];
  /**
   * Downloadable files emitted by Orchestrator tools during this turn (e.g.
   * `create_xlsx` / `create_docx`). Channel adapters render these as download
   * links / file cards. Empty/undefined when no file was produced. Kept
   * separate from `attachments` (inline images) so the diagram path stays
   * byte-for-byte unchanged.
   */
  fileAttachments?: OutgoingFileAttachment[];
  /**
   * Answer-verifier summary. Populated whenever the verifier is configured
   * and ran for this turn — including turns it could not check (`skipped`:
   * nothing checkable; `unavailable`: the verifier failed). Only
   * `toSemanticAnswer`'s evidence gate decides whether a connector badge
   * follows from it; dev UIs can surface the full breakdown. State table:
   * docs/security-architecture.md §7c.
   */
  verifier?: VerifierResultSummary;
  /**
   * Set when the orchestrator short-circuits after the model invoked
   * `ask_user_choice`. Channel adapters (Teams, web-ui UI) render this as a
   * Smart-Card with button options instead of a plain answer. A click fires a
   * fresh turn with the chosen label/value as `userMessage`. Mutually exclusive
   * with a meaningful `answer` — `answer` will usually be empty or short
   * pre-question text.
   */
  pendingUserChoice?: PendingUserChoice;
  /**
   * Set when the orchestrator short-circuits because an MCP tool answered
   * `resultType: "input_required"` (#544 W2-1). Channels with rich UI render an
   * input form; channels without one degrade to a plain-text prompt, exactly as
   * the `pendingUserChoice` path already does. A submitted answer fires a fresh
   * turn carrying the reply envelope, which the orchestrator resolves and
   * replays. Mutually exclusive with `pendingUserChoice` — when both were
   * pending in one batch, the choice card wins.
   *
   * A SIBLING of `pendingUserChoice`, not a reuse: free-text fields, not buttons.
   */
  pendingMcpInput?: PendingMcpInputCard;
  /**
   * 1-click refinement buttons rendered below the answer. Populated when the
   * LLM invoked `suggest_follow_ups` during the turn. Clicks fire a fresh
   * user turn with the option's `prompt` as the message. Empty/undefined
   * when no follow-ups were scheduled.
   */
  followUpOptions?: FollowUpOption[];
  /**
   * Slot-picker card scheduled by `find_free_slots`. When present, the Teams
   * adapter renders an Adaptive Card with clickable time-slot buttons below
   * the natural-language answer. A click fires a fresh user turn whose
   * message triggers `book_meeting(slotId, subject)` on the next round.
   * Sidecar — does NOT short-circuit the turn.
   */
  pendingSlotCard?: PendingSlotCard;
  /**
   * Routine list smart-card payload scheduled by `manage_routine.list`.
   * When present, the channel renders an Adaptive Card with one row per
   * routine and inline Pause/Resume/Löschen actions, alongside the
   * natural-language answer. Sidecar — does NOT short-circuit the turn.
   */
  pendingRoutineList?: PendingRoutineList;
  /**
   * Set to `true` when a calendar tool failed this turn with a
   * `consent_required` AAD error. The Teams adapter renders an OAuthCard
   * sidecar so the user can grant calendar scopes in one click; a retry of
   * the original question after consent then succeeds silently. Sidecar —
   * does NOT short-circuit the turn; the natural-language answer still
   * ships so the user sees the bot acknowledged the request.
   */
  pendingOAuthConsent?: boolean;
  /**
   * #2312 / ADR-0301 — MCP servers a tool call of this turn could not use
   * because the user has not connected them (kernel-minted connect prompts,
   * never server text). A channel without tool output renders a Connect
   * action per server (Teams: the Teams-SSO-bound connect dialog).
   */
  mcpConnectRequired?: readonly { readonly serverId: string; readonly serverName: string }[];
  /**
   * Privacy-Proxy aggregate receipt for this turn. Populated when a
   * `privacy.redact@1` provider is registered AND processed at least one
   * outbound payload during the turn. PII-free by construction (no spans,
   * no offsets, no raw values, no token-map preview); safe to surface
   * inline in any channel. Connectors that can render rich UI (Teams
   * Adaptive Card ToggleVisibility, web inline disclosure) display it as
   * an expandable card under the answer. Connectors without rich UI MAY
   * ignore this field.
   */
  privacyReceipt?: PrivacyReceipt;
  /**
   * Privacy Shield v4 — real values rendered into `answer` that the LLM
   * never saw (resolved server-side behind the data-plane boundary).
   * `toSemanticAnswer` forwards this to `SemanticAnswer.maskedValues` for
   * channels to highlight. Omitted when no server-materialized answer ran.
   */
  maskedValues?: readonly string[];
  /**
   * #1105 — set to `'privacy-render'` when this turn's `answer` was swapped
   * in from a Privacy-Shield v4 server-side render (i.e. it may diverge from
   * the streamed `text_delta` preview), and to `'verifier-blocked'` when the
   * answer verifier withheld the answer in `enforce` mode and `answer` is the
   * notice saying so. Omitted / `'model'` for the ordinary case where
   * `answer` is the model's own streamed text. See `AnswerSource`.
   */
  answerSource?: AnswerSource;
  /**
   * #1097 — `true` when `answer` is not a result: a server-rendered tool
   * error (`Error: …`) or MCP auth prompt the model rendered as if it were
   * data (alongside `answerSource: 'privacy-render'`), or the notice for an
   * answer the verifier withheld (alongside `answerSource:
   * 'verifier-blocked'`, always). Channels MAY present the turn as a failure
   * (and localise around it) instead of showing success prose over it. Never
   * set without one of those two `answerSource` values; omitted for an
   * ordinary answer, so a client that ignores it keeps today's behaviour.
   */
  answerIsError?: boolean;
  /**
   * idaria UI canvas surface payload (idaria-canvas-protocol/1.0). Present when a
   * canvas-aware turn produced an initial primitive tree; `toSemanticAnswer`
   * forwards it to `SemanticAnswer.surface`. Channels not declaring the
   * `'canvas'` capability ignore it. Sidecar — does NOT short-circuit the turn.
   */
  surface?: PendingCanvasSurface;
  /**
   * #133 — the persisted Turn node external id (`turn:<scope>:<time>`) for this
   * turn. Present when a sessionScope was supplied and the session log landed;
   * absent for scope-less dev calls or a failed log. Lets clients link a turn
   * to its graph artefacts (e.g. resolving the turn's plan DAG, save-as-memory
   * provenance) without re-deriving the id.
   */
  turnId?: string;
  /**
   * Cross-session recall probe — plans/processes/insights surfaced from PRIOR
   * sessions for this turn. `toSemanticAnswer` forwards it to
   * `SemanticAnswer.recalled` so non-streaming channels (Teams) can render a
   * recall card; the streaming path also emits it as a `kg_recall` annotation.
   * Omitted when nothing was recalled.
   */
  recalled?: RecalledContext;
  /**
   * True when persisted memory could actually have CHANGED this answer —
   * topical recall (an entity / FTS hit from outside the live conversation
   * window), a cross-session plan / process / insight, or a successful read of
   * a memory file. `toSemanticAnswer` forwards it to
   * `SemanticAnswer.memoryUsed` so channels can gate their memory-bypass
   * affordances (Teams' "🔄 Fresh Check" button).
   *
   * Deliberately NOT set by the two things that happen on nearly every turn:
   * the verbatim tail of the running conversation, and the read-convention's
   * `/memories` directory listing. Neither would change under a memory-free
   * re-run, so treating them as memory left the affordance permanently on.
   * Omitted when nothing qualified — a fresh check would then be a no-op.
   */
  memoryUsed?: boolean;
  /**
   * The answer-size level this turn was generated under, so a channel can
   * offer the neighbouring steps ("Kürzer" / "Mehr Details") relative to what
   * the user just read. `source: 'turn'` when the user picked it for this
   * turn, `'configured'` when it came from the Agent / installation setting
   * (or the delivered `standard` when nothing is configured).
   */
  answerVerbosity?: AnswerVerbosityInfo;
  /**
   * #2085 — side-channel data this turn delivered (spec 2042 §5.13), from
   * the turn's data collector, never from model output. `answer` stays the
   * agent's prose: `toSemanticAnswer` renders the data into
   * `SemanticAnswer.text` and forwards `data` + `textWithoutData`. Omitted
   * when the turn delivered none.
   */
  data?: readonly DataPayload[];
  /**
   * AI-Act Art. 50 — the AI disclosure the orchestrator resolved for this turn
   * (#643, epic #642). `toSemanticAnswer` forwards it to
   * `SemanticAnswer.aiDisclosure` and folds its line into `text`. The per-turn
   * RESOLUTION that populates this (channel policy, locale, operator setup
   * fields) lands in the orchestrator in #644; until then `toSemanticAnswer`
   * derives the shipping default when a caller opts in. Omitted only when an
   * operator turned the disclosure `'off'`.
   */
  aiDisclosure?: AiDisclosure;
}

/**
 * Routine list payload — kernel-internal mirror of `OutgoingRoutineList`
 * (channel-sdk's outgoing.ts). Kept structurally compatible so
 * `toSemanticAnswer` is a 1:1 map. Lives on the kernel-internal contract
 * so the orchestrator can drain a `pendingRoutineList` field without
 * pulling the channel-shaped name into its tool-side types.
 */
export interface PendingRoutineList {
  filter: 'all' | 'active' | 'paused';
  totals: { all: number; active: number; paused: number };
  routines: Array<{
    id: string;
    name: string;
    cron: string;
    prompt: string;
    status: 'active' | 'paused';
    lastRunAt: string | null;
    lastRunStatus: 'ok' | 'error' | 'timeout' | null;
  }>;
}

/**
 * Per-tool agent metadata. Attached by the chat route to `tool_use` events
 * (and `sub_tool_use`) so the UI can render a clickable agent pill without
 * a hardcoded `tool name → agent` table on the client. Resolution happens
 * server-side: curated kernel tools come from a map, plugin tools from the
 * plugin that registered them. When a tool is not backed by a plugin (helper tools like `memory`, `ask_user_choice`,
 * `render_diagram`), the field stays `undefined`.
 *
 * Tone is one of four byte5 brand fills; see TONE_CLASS in the web-ui
 * `AgentUsagePills` for the rendered hex. For Builder-uploaded agents the
 * tone is derived deterministically from the agent id so the same agent
 * always gets the same colour across sessions and devices.
 */
export interface AgentMeta {
  id: string;
  label: string;
  tone: 'cyan' | 'navy' | 'magenta' | 'warning';
}

/**
 * Events emitted by `chatStream` in order, one per observable state transition
 * inside the tool loop. Local dev UIs render these as a live trace; production
 * callers can ignore everything except `done` / `error`.
 */
export type ChatStreamEvent =
  | { type: 'iteration_start'; iteration: number }
  /**
   * Per-turn model-routing verdict. Emitted ONCE at turn start, right after the
   * Haiku classifier resolves and before the first model call — only when
   * routing is configured. Lets the UI show the triage decision inline at the
   * top of the turn card. `bucket: 'fallback'` means the classifier call failed
   * and the configured fallback model was used.
   */
  | {
      type: 'turn_routing';
      bucket: 'simple' | 'complex' | 'fallback';
      classifierModel: string;
      model: string;
      /**
       * #1033 — `'provider_fallback'` marks a turn that ran on the agent's
       * FALLBACK model because the primary was unavailable (rate-limited,
       * overloaded, unreachable, unauthorised). Distinct from
       * `bucket: 'fallback'`, which is the TRIAGE fallback (the classifier
       * itself failed). Emitted when the switch happens; `provider` names the
       * provider the turn continued on.
       */
      reason?: 'provider_fallback';
      provider?: string;
    }
  /**
   * #2051 — per-turn working-mode verdict (formerly `turn_persona`). Emitted
   * ONCE at turn start, right after the mode classifier resolves — only when
   * the Agent has one or more working modes attached. `skillId: null` means
   * no mode fits (`bucket: 'none'`) or the classifier call itself failed
   * (`bucket: 'fallback'`); the agent then works in its default way. Data for
   * the answer's details and trace, never a speaker: the agent answering the
   * turn does not change with its mode (INV-3).
   */
  | {
      type: 'turn_working_mode';
      bucket: 'matched' | 'none' | 'fallback';
      classifierModel: string;
      skillId: string | null;
      modeName: string | null;
    }
  /**
   * Answer text as the model streams it — a preview; `done.answer` is
   * authoritative. Behind the answer verifier in `enforce` mode a turn's text
   * arrives after the verdict instead, as one `text_delta`: the text of
   * `done.answer` without the AI-disclosure block, or the withheld-answer
   * notice.
   */
  | { type: 'text_delta'; text: string }
  /**
   * #1500 — take the last `chars` characters back out of the `text_delta`
   * preview: the model wrote them as preamble to a data-gathering tool call
   * ("I'll check my memory directory first."). Carries no text on purpose, so
   * a hold that re-emits non-delta events (verifier `enforce`) leaks nothing.
   * `done.answer` stays authoritative and restores the text if no answer
   * follows it.
   */
  | { type: 'text_retract'; chars: number }
  | {
      type: 'tool_use';
      id: string;
      name: string;
      input: unknown;
      /** Set by the chat route when `name` resolves to an installed agent. */
      agent?: AgentMeta;
      /**
       * OM-81 — set by the subscription-CLI agent when the call did NOT go
       * through idaria's loopback MCP server (`mcp__idaria__*`), i.e. it was
       * one of the CLI's own built-in tools. Those are removed from the CLI
       * at spawn time; the flag exists so a call that slips through can never
       * look like an idaria tool in the trace.
       */
      foreign?: true;
    }
  /**
   * #2342 / ADR-0316 — one per call. A result whose output the people-egress
   * check would refuse at that point is held to just before `done`; for a
   * withheld answer it arrives with `output: ''`.
   */
  | {
      type: 'tool_result';
      id: string;
      output: string;
      durationMs: number;
      isError?: boolean;
      /**
       * OM-81 — stamped by the chat route when the matching `tool_use` carried
       * `foreign`, so the pair can never disagree in the trace (a mid-turn
       * reconnect can deliver a result whose call the client never saw).
       */
      foreign?: true;
    }
  /**
   * OB-77 (Palaia Phase 8) — fired AFTER the nudge pipeline has run on
   * the iteration's tool_results. Channel renderers collect these per
   * turn and render them as a consolidated list below the tool trace
   * (NOT inside any individual tool row). The pipeline's `<nudge>`
   * block is also embedded in `tool_result.content` so the agent sees
   * it on its next API call — but the UI uses this dedicated event so
   * placement + de-duplication are independent of tool-result
   * rendering. `id` is the tool_use_id the nudge fired against.
   */
  | {
      type: 'nudge';
      id: string;
      nudgeId: string;
      text: string;
      cta?: {
        label: string;
        toolName: string;
        arguments: Record<string, unknown>;
      };
    }
  /** Heartbeat every ~5s while a tool call is still in flight. Gives the UI a
   * live "still working" signal and keeps any intermediate proxy from idling
   * the stream out. elapsedMs is measured from the corresponding `tool_use`. */
  | { type: 'tool_progress'; id: string; elapsedMs: number }
  /**
   * Turn-level liveness pulse. Emitted on a fixed cadence (~2s) by the
   * route while a turn is in flight. Gives the UI a "still working" signal
   * even when no `text_delta` / `tool_use` arrived recently. Same shape as
   * the builder's `heartbeat` event so the front-ends can share the
   * liveness-rendering logic.
   */
  | {
      type: 'heartbeat';
      sinceLastActivityMs: number;
      currentIteration: number;
      toolCallsThisIter: number;
      phase?: 'thinking' | 'streaming' | 'tool_running' | 'idle';
      tokensStreamedThisIter?: number;
    }
  /**
   * Live token-stream pulse. One per assistant-text / tool-input delta the
   * model emits, throttled to the trailing-500ms window so the UI ticker
   * does not flood. `tokensPerSec` is computed from the same window.
   */
  | {
      type: 'stream_token_chunk';
      iteration: number;
      deltaTokens: number;
      cumulativeOutputTokens: number;
      tokensPerSec: number;
    }
  /**
   * Authoritative usage block read off `stream.finalMessage()` at iteration
   * end. Carries cache-read/creation input tokens so the UI can render a
   * 🟢 cache-hit indicator separately from the live token-stream chunks
   * (which only see approximated output counts).
   */
  | {
      type: 'iteration_usage';
      iteration: number;
      inputTokens: number;
      outputTokens: number;
      cacheReadInputTokens: number;
      cacheCreationInputTokens: number;
    }
  /** Sub-agent iteration boundary. Surfaces the inner Claude loop so a long
   * domain-tool call is no longer an opaque black box in the UI. */
  | { type: 'sub_iteration'; parentId: string; iteration: number }
  /** Sub-agent initiated an inner tool call (e.g. odoo_execute). */
  | { type: 'sub_tool_use'; parentId: string; id: string; name: string; input: unknown }
  /** Sub-agent's inner tool call finished. */
  | {
      type: 'sub_tool_result';
      parentId: string;
      id: string;
      output: string;
      durationMs: number;
      isError: boolean;
    }
  | {
      type: 'done';
      answer: string;
      toolCalls: number;
      iterations: number;
      attachments?: DiagramAttachment[];
      fileAttachments?: OutgoingFileAttachment[];
      /**
       * Agentic run trace for this turn (same shape as ChatTurnResult.runTrace).
       * Consumed by the verifier's chatStream wrapper to run the trace-
       * cross-check rule. Clients that don't need it can ignore it.
       */
      runTrace?: RunTracePayload;
      /**
       * #1094 — marks a DEGRADED terminal: the turn threw after at least one
       * tool call had already committed, so the side effect stands but no
       * answer was ever generated. The event stays `done` rather than `error`
       * on purpose (#506: reporting the committed call as failed makes the
       * next turn re-invoke it); this flag is what keeps that honest. Without
       * it, every consumer — web chat, Public API clients, Teams/Telegram —
       * renders the turn as an ordinary success and the user's question looks
       * answered. Additive and optional: a client that ignores it behaves
       * exactly as it did before.
       */
      degraded?: true;
      /**
       * #1896 — the agent chose not to answer (`NO_REPLY`). `answer` is then
       * empty and the stream carried no preview of the sentinel; a client
       * shows no assistant message for this turn. Set by
       * `suppressNoReplyStream` on the stream routes. Additive and optional.
       */
      silent?: true;
      /**
       * #1094 — the tools that committed before the throw. DISTINCT names in
       * first-commit order, NOT a call count: two calls to the same tool
       * appear once (the orchestrator deduplicates while collecting them).
       * Present only alongside {@link degraded}. Lets a client name what did
       * happen without parsing the answer text.
       */
      committedTools?: readonly string[];
      /**
       * #1094 — the same per-turn token the `error` variant carries (#641) and
       * the `[orchestrator] turn failed (correlationId=…)` log line quotes, so
       * a degraded turn is exactly as diagnosable as a failed one. Present only
       * alongside {@link degraded}.
       */
      correlationId?: string;
      /**
       * Present when the turn ended because Claude invoked `ask_user_choice`.
       * See ChatTurnResult.pendingUserChoice for semantics.
       */
      pendingUserChoice?: PendingUserChoice;
      /**
       * #544 W2-1 — MCP mid-call input request. Sibling of `pendingUserChoice`
       * on the same `done` event; see ChatTurnResult.pendingMcpInput.
       */
      pendingMcpInput?: PendingMcpInputCard;
      /** 1-click refinement buttons attached to the answer; see
       *  ChatTurnResult.followUpOptions for semantics. */
      followUpOptions?: FollowUpOption[];
      /** Slot-picker card scheduled by `find_free_slots`. */
      pendingSlotCard?: PendingSlotCard;
      /** `true` when a calendar tool hit `consent_required` this turn. */
      pendingOAuthConsent?: boolean;
      /** #2312 — servers the user must connect (see ChatTurnResult.mcpConnectRequired). */
      mcpConnectRequired?: readonly { readonly serverId: string; readonly serverName: string }[];
      /** Privacy-Proxy aggregate receipt for this turn. PII-free; clients
       *  render it as a collapsible disclosure under the answer. */
      privacyReceipt?: PrivacyReceipt;
      /** OB-81 — what this turn left in the knowledge graph. PII-free; clients
       *  render it as a collapsible disclosure under the answer. Absent when
       *  no capture filter ran, at `capture_level=off`, or when the turn was
       *  not written. */
      captureDisclosure?: CaptureDisclosure;
      /** Privacy Shield v4 — real values in `answer` the LLM never saw;
       *  clients MAY highlight their occurrences. */
      maskedValues?: readonly string[];
      /**
       * #1105 — `'privacy-render'` when `answer` was materialized server-side
       * by Privacy-Shield v4 this turn, meaning it can diverge from the
       * concatenated `text_delta` preview; `answer` is then authoritative.
       * `'verifier-blocked'` when the answer verifier withheld the answer in
       * `enforce` mode: `answer` is the notice, and the stream carried exactly
       * one `text_delta` (the notice, without the AI-disclosure block that
       * `answer` may end with) and none of the model's text. Omitted /
       * `'model'` for the ordinary streamed-text case. Additive and optional —
       * a client that ignores it keeps today's behaviour. See `AnswerSource`.
       */
      answerSource?: AnswerSource;
      /**
       * #1097 — `true` when `answer` is not a result: a server-rendered tool
       * error or MCP auth prompt (alongside `answerSource: 'privacy-render'`),
       * or the withheld-answer notice (alongside `answerSource:
       * 'verifier-blocked'`, always). Additive and optional. See
       * `ChatTurnResult.answerIsError`.
       */
      answerIsError?: boolean;
      /**
       * The answer verifier's verdict on this turn, set by the verifier
       * wrapper in `enforce` mode, where `done` is released only after the
       * verdict: the answer and its verdict arrive together. Same summary as
       * the trailing `verifier` event (which still follows, for clients that
       * read it there) and as `ChatTurnResult.verifier`. Absent in `shadow`
       * mode (`done` goes out before the verdict), when the verifier is off,
       * and on turns it releases without a verdict (choice card, MCP input
       * form, slot picker, OAuth consent, a degraded turn's turn-incomplete
       * notice, a bare NO_REPLY).
       */
      verifier?: VerifierResultSummary;
      /** #133 — persisted Turn node external id (`turn:<scope>:<time>`); see
       *  ChatTurnResult.turnId. Lets the UI resolve the turn's plan DAG. */
      turnId?: string;
      /**
       * #1107 — the privacy-receipt store key (`turn_receipts.turn_id`, a UUID)
       * for this turn. Distinct from `turnId` above (the KG turn-node external
       * id): this is the id `GET /api/v1/operator/receipts/:id` resolves, so a
       * caller can hand it to their operator (or use it themselves) to locate
       * the matching receipt row. Present ONLY when a receipt was actually
       * written for the turn — a row exists solely when the privacy shield
       * recorded activity, so a tool-free turn carries no receipt and no id.
       */
      receiptId?: string;
      /**
       * The decision model's verdict for this turn (fast path, before any
       * model call) — absent when no decision model decided it.
       */
      fastPathDecision?: FastPathDecision;
      /**
       * The model this turn actually ran on, resolved once at turn start by
       * the per-turn router (Haiku triage → Sonnet/Opus). Equals the agent's
       * default model when model-routing is off. Lets the UI show which model
       * answered, alongside the live token counts.
       */
      model?: string;
      /**
       * #647 — AI-Act Art. 50 machine-readable provenance marker for the paths
       * whose envelope idaria controls (the public chat API's NDJSON stream).
       * Additive and optional: connectors that render this event without knowing
       * the field ignore it, so the NDJSON framing stays backward-compatible.
       * The channel that owns the envelope stamps it on forward — the base
       * orchestrator does not set it (the in-text disclosure that reaches the
       * wire-format channels is the separate #643/#644 carrier).
       */
      provenance?: EnvelopeProvenance;
      /**
       * #643 (epic #642) — AI-Act Art. 50 AI disclosure for this turn, the
       * streaming sibling of `ChatTurnResult.aiDisclosure`. The non-streaming
       * path carries the marking through `toSemanticAnswer`; the streaming
       * clients (web-ui reads only this event, never `toSemanticAnswer`) would
       * otherwise have no slot for it at all. Rides the existing `done` event
       * rather than adding a stream event type.
       *
       * Additive and optional — a client that renders this event without
       * knowing the field ignores it, so the NDJSON framing stays
       * backward-compatible. Distinct from `provenance` above: that is the
       * machine-readable envelope marker for the paths idaria frames end to end
       * (#647), this is the human-readable line for the recipient. The per-turn
       * RESOLUTION that populates it (channel policy, locale, operator setup
       * fields) landed in the orchestrator in #644: `resolveTurnDisclosure`
       * derives the marker once and `discloseDoneEvent` both folds it into
       * `answer` above and attaches it here, so a streaming client gets the
       * SAME marking the non-streaming `toSemanticAnswer` path produces — that
       * parity is the whole point of resolving once and forwarding on both
       * paths. Omitted only when an operator turned the disclosure `'off'`.
       */
      aiDisclosure?: AiDisclosure;
      /**
       * #2085 — side-channel data (spec 2042 §5.13); see
       * `SemanticAnswer.data`. `answer` above already holds its markdown
       * rendering (after the prose, before the disclosure fold);
       * `textWithoutData` is `answer` without it. Both omitted when the turn
       * delivered no data.
       */
      data?: readonly DataPayload[];
      textWithoutData?: string;
      /**
       * #332 Layer 1 (gap-closure) — curated, tamper-evident projection of
       * `runTrace.agentInvocations`, identical in shape and derivation to
       * `SemanticAnswer.agentsConsulted` (see `deriveAgentsConsulted` in
       * `toSemanticAnswer.ts`). Streaming clients (web-ui) previously had to
       * either re-derive this from the raw `runTrace` or go without; this
       * field gives every channel the SAME harness-built array.
       */
      agentsConsulted?: AgentConsultation[];
      /**
       * #2047 — colleagues' contributions that travel with this answer; the
       * streaming twin of {@link ChatTurnResult.contributions}.
       */
      contributions?: readonly Contribution[];
      /**
       * Phase 3 — the answer-size level this turn was generated under (see
       * {@link ChatTurnResult.answerVerbosity}); the streaming twin so the
       * web chat can offer "Kürzer" / "Mehr Details" too.
       */
      answerVerbosity?: AnswerVerbosityInfo;
      /**
       * #2045 — who this answer is from: the agent the management layer
       * routed the turn to, or `system` for a notice (then
       * {@link systemNotice} is set and `answer` is its text). Stamped by the
       * harness, never by a model (spec 2042 INV-4).
       */
      speaker?: Speaker;
      /** #2045 — present when `speaker` is `system`: the notice `answer` renders. */
      systemNotice?: SystemNotice;
    }
  /**
   * Emitted after `done` by the verifier wrapper (only when enabled). The
   * client can render a badge or simply ignore the event. `summary.status` may
   * be `skipped` / `unavailable` — nothing was checked, so it must not render
   * as a check. In `shadow` mode it arrives after an answer the client already
   * has; in `enforce` mode `done` itself was held until the verdict and
   * carries the same summary (`done.verifier`). Never emitted by the base
   * orchestrator.
   */
  | { type: 'verifier'; summary: VerifierResultSummary }
  /**
   * #133 (E9) — opaque turn annotation a turn-hook emitted, forwarded by the
   * orchestrator without inspecting it (it stays plan-agnostic). `channel`
   * routes it client-side (e.g. the plan-runner emits `channel: 'plan'` with a
   * plan-DAG snapshot at turn start + on every step change, so the UI renders
   * the live plan from the stream instead of polling). Additive; clients that
   * don't recognise a channel ignore the event.
   */
  | { type: 'turn_annotation'; channel: string; payload: unknown }
  /**
   * Mid-turn steering — emitted when a user message injected out-of-band via
   * `POST /chat/steer` was folded into the running conversation at an iteration
   * boundary. Lets the UI confirm the steer landed and on which iteration.
   * Additive; clients that don't recognise it ignore it.
   */
  | { type: 'steer_applied'; iteration: number; message: string }
  /**
   * #641 — a failed turn, with a handle the user can act on.
   *
   * `message` alone leaves a genuine failure undiagnosable by anyone not
   * reading server logs: no code, no id, nothing to hand to support. The
   * information exists (the orchestrator `console.error`s the technical
   * detail) — it just never reached the person who hit the problem, whose only
   * anchor was a wall-clock timestamp.
   *
   * `correlationId` is the turn id the orchestrator already mints per turn —
   * deliberately NOT a second identifier invented for errors. It is the same
   * value MCP call auditing and the session logger key on, so a support query
   * by this token joins against records that already exist. It also appears in
   * the server-side `console.error` line, so grepping for it is exact.
   *
   * Optional so existing adapters keep compiling; an adapter that does not
   * render it behaves exactly as before.
   */
  | {
      type: 'error';
      message: string;
      correlationId?: string;
      /** #2045 — the agent whose turn failed (the harness, never a model). */
      speaker?: Speaker;
    }
  /**
   * idaria UI canvas surface events (idaria-canvas-protocol/1.0). Additive;
   * channels not declaring the `'canvas'` capability default-ignore these.
   */
  | SurfaceStreamEvent;
