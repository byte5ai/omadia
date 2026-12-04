/**
 * Per-turn privacy-guard handle — Privacy Shield v4 Data-Plane Boundary.
 *
 * The orchestrator creates one of these at the start of a turn (when a
 * `privacy.redact@1` provider is registered) and threads it through the
 * `turnContext` AsyncLocalStorage so every tool-dispatch site in the call
 * tree — main agent or sub-agent — can grab it without an explicit param.
 *
 * The handle bakes the per-turn scoping pair `(sessionId, turnId)` plus the
 * service reference into a closure so call sites only have to pass payloads.
 */

import type {
  PrivacyEgressStage,
  PrivacyPromptOrigin,
  PrivacyGuardService,
  PrivacyPromptMaskResult,
  PrivacyReceipt,
  PrivacyRenderedAnswer,
  PrivacyToolErrorRedactResult,
  PrivacyV4ToolResult,
  PrivacyDigestAudience,
  PrivacyV4ToolSpec,
  ToolPIIField,
  PromptMaskedSpanInfo,
  ToolErrorCarrier,
  ToolErrorOutcome,
  UnresolvedSurrogateCountOptions,
} from '@idaria/plugin-api';

/** Options for {@link PrivacyTurnHandle.maskUserPrompt}. */
export interface PromptMaskOptions {
  /** Egress the text is bound for; absent ⇒ the turn's own model calls. */
  readonly stage?: PrivacyEgressStage;
  /** Compute the outcome without extending the map or booking anything. */
  readonly preview?: boolean;
  /** #1541 — `context` for text from earlier conversations (a replayed user
   *  message); absent ⇒ the user's own text of this turn. */
  readonly origin?: PrivacyPromptOrigin;
}

export interface PrivacyTurnHandle {
  /**
   * Intern a raw tool result server-side; returns the identity-free digest
   * text to use as the `tool_result` block content. The real rows stay
   * server-side, addressable by the `datasetId` embedded in the digest.
   */
  internToolResultV4(input: {
    readonly toolName: string;
    readonly rawResult: string;
    /** the call input as dispatched — the dataset's provenance */
    readonly toolInput?: unknown;
    /** #1561 — who reads the digest text; absent ⇒ the chat model. */
    readonly audience?: PrivacyDigestAudience;
    /** Spec 2042 §5.10 — the tool's declared PII fields, always masked. */
    readonly piiFields?: readonly ToolPIIField[];
  }): Promise<{ readonly digestText: string; readonly datasetId: string }>;
  /**
   * Slice 2.5 — record that a tool's raw result was passed through
   * unmasked this turn (operator set the originating plugin's
   * `_privacy_mode` to `bypass`). Drained into the user-facing receipt
   * at turn end.
   */
  recordBypassedTool(input: {
    readonly toolName: string;
    readonly pluginId: string;
    readonly reason: 'operator_setting';
    readonly bytes: number;
  }): Promise<void>;
  /**
   * Slice 2.5 — synchronous decision: should this tool's result bypass
   * the data-plane boundary? Resolves the originating plugin's
   * `_privacy_mode` (and `_privacy_bypass_scopes` in per-tool mode),
   * honors the `IDARIA_PRIVACY_FORCE_GUARDED` org override. Returns the
   * plugin's agent-id when bypass fires (caller attributes the receipt
   * entry with it), `undefined` otherwise. Both the orchestrator's
   * `dispatchTool` and `LocalSubAgent.dispatchToolToTool` consult this
   * so a sub-agent's inner tool calls honor the same per-plugin setting.
   */
  checkBypass(toolName: string): { readonly pluginId: string } | undefined;
  /**
   * #1507 — did any tool of this turn bypass the shield (a `checkBypass` hit
   * or a recorded bypass)? Its answer then carries real values the model saw
   * raw, so the turn is logged `unprotected` and kept out of later recall.
   * Optional: a handle without it is read as "no bypass".
   */
  hasBypassed?(): boolean;
  /**
   * Record a tool error a dispatch seam withheld, redacted or passed this
   * turn; drained into the receipt's `toolErrors`. A no-op when the provider
   * predates the contract. PII-free input only.
   */
  recordToolError(input: {
    readonly toolName: string;
    readonly carrier: ToolErrorCarrier;
    readonly outcome: ToolErrorOutcome;
    readonly bytes: number;
    readonly redactedSpans?: readonly PromptMaskedSpanInfo[];
  }): Promise<void>;
  /**
   * Redact a returned `Error:` text (the part after the prefix) through the
   * provider's free-text detectors. `undefined` when the provider predates the
   * contract — the caller must then fail CLOSED (withhold), never forward the
   * text unchecked. See `toolErrorRedaction.ts`.
   */
  redactToolErrorText(input: {
    readonly toolName: string;
    readonly text: string;
  }): Promise<PrivacyToolErrorRedactResult | undefined>;
  /**
   * Run a v4 verb tool or the terminal render tool the LLM called; returns
   * the `tool_result` text and, for a table render, the user-destined canvas
   * snapshot (`canvasSentinel`, never LLM-bound — #1402).
   */
  runV4Tool(input: {
    readonly toolName: string;
    readonly input: unknown;
    /** #1559 — `create_xlsx` is offered this turn; absent ⇒ false. */
    readonly fileExportAvailable?: boolean;
  }): Promise<PrivacyV4ToolResult>;
  /**
   * Bridge a sub-agent's result across the data-plane boundary. Given the
   * `datasetId`s the sub-agent interned this dispatch, returns the
   * `tool_result` text for the parent agent — the sub-agent's narration plus
   * the digests of those REAL datasets — so the parent's `v4_render_answer`
   * resolves ground truth, not the sub-agent's `[masked]`-baked prose. Used
   * in place of `internToolResultV4` for a domain/sub-agent tool result.
   */
  subAgentResultV4(input: {
    readonly narration: string;
    readonly datasetIds: readonly string[];
  }): Promise<{ readonly resultText: string }>;
  /**
   * Take (and clear) the server-materialized final answer a
   * `v4_render_answer` call stashed this turn, if any — the rendered text
   * plus the `maskedValues` the LLM never saw.
   */
  takeRenderedAnswerV4(): Promise<PrivacyRenderedAnswer | undefined>;
  /** The verb + render tool specs to offer the LLM. */
  v4ToolSpecs(): ReadonlyArray<PrivacyV4ToolSpec>;
  /**
   * #361 — mask PII spans in a wire-bound prompt text (user message or
   * ingested attachment tail). `disabled` when the operator flag is off or
   * the provider predates the contract — the caller uses the original text
   * (byte-identical legacy behavior). `blocked` = failure-closed: the turn
   * MUST fail instead of sending the prompt. Repeated calls within the
   * turn share one server-held surrogate map. `opts.stage: 'verifier'` books
   * the call as an answer-verifier request; `opts.preview` asks whether the
   * text WOULD change without keeping anything.
   */
  maskUserPrompt(
    text: string,
    opts?: PromptMaskOptions,
  ): Promise<PrivacyPromptMaskResult>;
  /**
   * Project a verifier-composed text (claim + knowledge-graph evidence)
   * through this turn's surrogate map, independent of `mask_user_prompt`.
   * `blocked` when the provider cannot guarantee it — including a provider
   * that predates the contract: evidence is never sent unprojected.
   * Optional so hand-built handles (tests, wrappers) stay valid; absent ⇒
   * callers must treat it as blocked.
   */
  projectVerifierText?(
    text: string,
    identityValues: readonly string[],
  ): Promise<PrivacyPromptMaskResult>;
  /**
   * Mask an answer a channel replays as chat history (`priorTurns`) through
   * this turn's surrogate map, independent of `mask_user_prompt` (see
   * `PrivacyGuardService.maskReplayedAnswer`). `blocked` = the caller must not
   * send it. A provider that predates the member answers through
   * `maskUserPrompt` instead, as before it existed. Optional so hand-built
   * handles (tests, wrappers) stay valid; absent ⇒ callers mask through
   * `maskUserPrompt` themselves.
   *
   * `segments` — optional partition of `text` into whole stored units (the
   * recalled tail's turns), see `PrivacyReplayedAnswerRequest.segments`.
   */
  maskReplayedAnswer?(
    text: string,
    segments?: readonly string[],
  ): Promise<PrivacyPromptMaskResult>;
  /**
   * How many of this turn's surrogates still occur in `text` (see
   * `PrivacyGuardService.countUnresolvedSurrogates`). `0` when the provider
   * predates the contract. Optional like `projectVerifierText`.
   */
  countUnresolvedSurrogates?(
    text: string,
    options?: UnresolvedSurrogateCountOptions,
  ): Promise<number>;
  /**
   * ADR-0387 item 13 — true only when the shield itself vouches that `text`
   * holds none of its surrogates: restoring changes nothing and it counts no
   * surrogate left, reserved shapes included. A provider that cannot restore
   * or cannot count, or a count that is not a number, is no clear yes: false.
   * Unlike {@link countUnresolvedSurrogates}, which reads a missing counter
   * as `0`. Optional so hand-built handles need not have it (then: no).
   */
  surrogateFree?(text: string): Promise<boolean>;
  /**
   * #361 — invert this turn's prompt-surrogate map over the final answer.
   * Identity when nothing was masked. Must run BEFORE `finalize` (which
   * drops the map).
   */
  restorePromptPseudonyms(text: string): Promise<string>;
  /**
   * #361 — snapshot this turn's surrogate→real inversion as a synchronous
   * closure that stays valid after `finalize` dropped the live map. For the
   * fire-and-forget fact-extraction path, which must restore extracted
   * facts to real values before persisting them. `undefined` when nothing
   * was masked this turn (or the provider predates the contract).
   */
  snapshotPromptRestorer(): ((text: string) => string) | undefined;
  /**
   * #1544 — replace this turn's masked prompt values in `text` by their
   * surrogates again (see `PrivacyGuardService.remaskPromptValues`). Optional:
   * absent when the provider predates the contract.
   */
  remaskPromptValues?(text: string): string;
  /**
   * #1544 — restore this turn's surrogates in a tool input (see
   * `PrivacyGuardService.restoreToolInputValues`). Optional like
   * `remaskPromptValues`.
   */
  restoreToolInputValues?(text: string): string;
  /**
   * Drop the turn's Dataset Store and drain the user-facing receipt.
   * `turnInput` — the requester's own message text — lets the receipt
   * report identity values the user named themselves. Returns `undefined`
   * when the turn interned no tool results.
   */
  finalize(turnInput?: string): Promise<PrivacyReceipt | undefined>;
  /**
   * The handle for code running INSIDE a tool call this handle guards: a
   * domain tool's sub-agent model loop, a plugin tool that asks a sub-agent, a
   * dispatcher the handler calls. `ToolDispatchService` installs it as the
   * ambient `turnContext.privacyHandle` while the handler runs. Absent ⇒ the
   * handle itself. A wrapper that keeps per-result bookkeeping (the public MCP
   * gate's positive `masked()` signal) returns a variant that guards the same
   * way without counting toward the outer result.
   */
  forNestedCalls?(): PrivacyTurnHandle;
}

export function createPrivacyTurnHandle(deps: {
  readonly service: PrivacyGuardService;
  readonly sessionId: string;
  readonly turnId: string;
  /**
   * Slice 2.5 — synchronous resolver that maps a tool name to the
   * originating plugin's agent-id IF the operator selected `bypass` for
   * that plugin (or whitelisted the tool in per-tool mode). `undefined`
   * means "guard as usual". Wired by the orchestrator from
   * `pluginConfigGet` + `nativeToolRegistry.getAgentId` +
   * `resolveEffectivePrivacyMode`; absent in tests/legacy hosts ⇒ no
   * tool ever bypasses (byte-identical pre-Slice-2.5 behaviour).
   */
  readonly resolveBypass?: (toolName: string) => { pluginId: string } | undefined;
  /**
   * The speaking agent's own names (display name, slug and identity name),
   * handed to the provider with every user-message, recalled-context and
   * verifier mask so they are never masked in the agent's own turn.
   * Absent ⇒ nothing exempt.
   */
  readonly ownNames?: readonly string[];
}): PrivacyTurnHandle {
  const ownNames =
    deps.ownNames !== undefined && deps.ownNames.length > 0 ? { ownNames: deps.ownNames } : {};
  let bypassed = false;
  return {
    async internToolResultV4(input) {
      return deps.service.internToolResultV4({
        sessionId: deps.sessionId,
        turnId: deps.turnId,
        toolName: input.toolName,
        rawResult: input.rawResult,
        ...(input.toolInput !== undefined ? { toolInput: input.toolInput } : {}),
        ...(input.audience !== undefined ? { audience: input.audience } : {}),
        ...(input.piiFields !== undefined && input.piiFields.length > 0 ? { piiFields: input.piiFields } : {}),
      });
    },

    async recordBypassedTool(input) {
      bypassed = true;
      return deps.service.recordBypassedTool({
        turnId: deps.turnId,
        toolName: input.toolName,
        pluginId: input.pluginId,
        reason: input.reason,
        bytes: input.bytes,
      });
    },

    checkBypass(toolName) {
      const hit = deps.resolveBypass?.(toolName);
      if (hit !== undefined) bypassed = true;
      return hit;
    },

    hasBypassed() {
      return bypassed;
    },

    async recordToolError(input) {
      // Optional on the service contract — a provider that predates it simply
      // writes no receipt entry.
      if (deps.service.recordToolError === undefined) return;
      await deps.service.recordToolError({
        turnId: deps.turnId,
        toolName: input.toolName,
        carrier: input.carrier,
        outcome: input.outcome,
        bytes: input.bytes,
        ...(input.redactedSpans !== undefined ? { redactedSpans: input.redactedSpans } : {}),
      });
    },

    async redactToolErrorText(input) {
      // Optional on the service contract. `undefined` makes the caller
      // withhold — the failure-closed direction.
      if (deps.service.redactToolErrorText === undefined) return undefined;
      return deps.service.redactToolErrorText({
        turnId: deps.turnId,
        toolName: input.toolName,
        text: input.text,
      });
    },

    async runV4Tool(input) {
      return deps.service.runV4Tool({
        sessionId: deps.sessionId,
        turnId: deps.turnId,
        toolName: input.toolName,
        input: input.input,
        ...(input.fileExportAvailable === true ? { fileExportAvailable: true } : {}),
      });
    },

    async subAgentResultV4(input) {
      return deps.service.subAgentResultV4({
        turnId: deps.turnId,
        narration: input.narration,
        datasetIds: input.datasetIds,
      });
    },

    async takeRenderedAnswerV4() {
      return deps.service.takeRenderedAnswerV4(deps.turnId);
    },

    v4ToolSpecs() {
      return deps.service.v4ToolSpecs();
    },

    async maskUserPrompt(text, opts) {
      // Optional on the service contract — providers (and test stubs) that
      // predate #361 simply never mask.
      if (deps.service.maskUserPrompt === undefined) {
        return { outcome: 'disabled' };
      }
      return deps.service.maskUserPrompt({
        sessionId: deps.sessionId,
        turnId: deps.turnId,
        text,
        ...(opts?.stage !== undefined ? { stage: opts.stage } : {}),
        ...(opts?.preview === true ? { preview: true } : {}),
        ...(opts?.origin !== undefined ? { origin: opts.origin } : {}),
        ...ownNames,
      });
    },

    async projectVerifierText(text, identityValues) {
      if (deps.service.projectVerifierText === undefined) {
        return {
          outcome: 'blocked',
          reason: 'privacy provider cannot project verifier text',
        };
      }
      return deps.service.projectVerifierText({
        sessionId: deps.sessionId,
        turnId: deps.turnId,
        text,
        identityValues,
        ...ownNames,
      });
    },

    async maskReplayedAnswer(text, segments) {
      const request = { sessionId: deps.sessionId, turnId: deps.turnId, text, ...ownNames };
      // Optional on the service contract. A provider that predates it masks a
      // replayed answer like any prompt text: only while `mask_user_prompt`
      // is on, the behaviour before the member existed.
      if (deps.service.maskReplayedAnswer === undefined) {
        if (deps.service.maskUserPrompt === undefined) return { outcome: 'disabled' };
        return deps.service.maskUserPrompt(request);
      }
      return deps.service.maskReplayedAnswer(
        segments !== undefined ? { ...request, segments } : request,
      );
    },

    async countUnresolvedSurrogates(text, options) {
      return (await deps.service.countUnresolvedSurrogates?.(deps.turnId, text, options)) ?? 0;
    },

    async surrogateFree(text) {
      const { service } = deps;
      if (service.restorePromptPseudonyms === undefined || service.countUnresolvedSurrogates === undefined) return false;
      if ((await service.restorePromptPseudonyms(deps.turnId, text)) !== text) return false;
      const left: unknown = await service.countUnresolvedSurrogates(deps.turnId, text, {
        unreadableLiterals: false,
        reservedShapes: true,
      });
      return typeof left === 'number' && Number.isFinite(left) && left === 0;
    },

    async restorePromptPseudonyms(text) {
      if (deps.service.restorePromptPseudonyms === undefined) return text;
      return deps.service.restorePromptPseudonyms(deps.turnId, text);
    },

    snapshotPromptRestorer() {
      return deps.service.snapshotPromptRestorer?.(deps.turnId);
    },

    // Only on a provider that implements it: the kernel restores tool inputs
    // only where echoes can be masked again (`promptSurrogateToolInput.ts`).
    ...(deps.service.remaskPromptValues !== undefined &&
    deps.service.restoreToolInputValues !== undefined
      ? {
          remaskPromptValues(text: string): string {
            return deps.service.remaskPromptValues?.(deps.turnId, text) ?? text;
          },
          restoreToolInputValues(text: string): string {
            return deps.service.restoreToolInputValues?.(deps.turnId, text) ?? text;
          },
        }
      : {}),

    async finalize(turnInput) {
      const receipt = await deps.service.finalizeTurn(deps.turnId, turnInput);
      // #1557 — the turn's `unprotected` flag (#1507) rides on the receipt,
      // so its wording never claims a boundary a bypass went around.
      return receipt !== undefined && bypassed ? { ...receipt, unprotected: true } : receipt;
    },
  };
}

// ---------------------------------------------------------------------------
// Outbound surrogate hardening — last-resort guard before the API call.
//
// A JS string may legally hold a lone UTF-16 surrogate, but JSON cannot.
// The Anthropic SDK `JSON.stringify`s the request body, and the API
// rejects a lone surrogate with `400 invalid_request_error: invalid high
// surrogate in string`. Corrupt upstream data can carry one in directly —
// this guard repairs the payload so one bad character in a large tool
// result can't fail the whole turn. Orthogonal to v4 (PR #118).
// ---------------------------------------------------------------------------

const ANY_SURROGATE = /[\uD800-\uDFFF]/;
const LONE_SURROGATE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/**
 * Replace every lone UTF-16 surrogate in `value` with U+FFFD. Returns a
 * value-equal string when the input is already well-formed.
 */
function toWellFormed(value: string): string {
  if (!ANY_SURROGATE.test(value)) return value;
  return value.replace(LONE_SURROGATE, '�');
}

/**
 * Deep-walk an Anthropic-API-shape `params` object and repair every
 * reachable string so the serialised request body is valid JSON.
 * Structurally shares everything that needed no change — when the whole
 * payload is well-formed the original reference is returned untouched.
 */
export function ensureWellFormedParams<T>(value: T): T {
  if (typeof value === 'string') {
    return toWellFormed(value) as T;
  }
  if (Array.isArray(value)) {
    let changed = false;
    const out = value.map((item) => {
      const next = ensureWellFormedParams(item);
      if (next !== item) changed = true;
      return next;
    });
    return (changed ? out : value) as T;
  }
  if (value !== null && typeof value === 'object') {
    let changed = false;
    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
      const next = ensureWellFormedParams(v);
      if (next !== v) changed = true;
      out[key] = next;
    }
    return (changed ? out : value) as T;
  }
  return value;
}
