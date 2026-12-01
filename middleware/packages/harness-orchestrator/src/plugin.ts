import type { TurnIdentityDirectory } from './resolveTurnOwnerIdentity.js';
import type { ConsultationPort } from './consultation/consultTool.js';
import type { DiscretionPort } from './discretion/port.js';
import {
  InMemoryDisclosureMarkerStore,
  InMemoryDisclosureSeenStore,
  isAiDisclosureFrequency,
  POSTURE_ORDER,
  RoleSourceRegistry as RoleSourceRegistryImpl,
  type ChatAgent,
  type AiDisclosureLevel,
  type ChatTurnInput,
  type GrantStore,
  type SecurityPosture,
} from '@idaria/channel-sdk';
import { KernelAgentSelectionService } from './management/agentSelection.js';
import type { FacilitatorRuntimeLookup } from './facilitatorAgent.js';
import type { ConversationContextLookup } from './conversationContextAgent.js';
import type {
  SecurityPostureSetup,
  SecurityScreenMode,
} from './securityScreener.js';
import type { EmbeddingClient } from '@idaria/embeddings';
import {
  createLlmProviderPool,
  isClassRef,
  UnresolvedModelRefError,
  type LlmProviderCatalog,
  type LlmProviderPool,
} from '@idaria/llm-provider';
// Phase 5B: structural shim — `@idaria/integration-microsoft365` lives
// in the byte5-plugins backup repo. The orchestrator types against a
// narrow accessor shape that matches what the plugin publishes under
// `microsoft365.graph`.
import type { Microsoft365Accessor } from './microsoft365-shim.js';
import {
  AI_DISCLOSURE_CHANNEL_KINDS as AI_DISCLOSURE_CHANNEL_KIND_LIST,
  AI_DISCLOSURE_POSTURE_SERVICE,
  describeAiDisclosurePosture,
  formatDisclosureBootWarning,
} from './aiDisclosurePosture.js';
import { parseAnswerVerbosity } from './answerVerbosity.js';
import { parseAnswerLanguage } from './answerLanguage.js';
import type {
  EntityRefBus,
  KnowledgeGraph,
  NudgeProvider,
  NudgeStateStore,
  PalaiaExcerptExtractor,
  ProcessMemoryService,
  ResponseGuardService,
  SessionBriefingService,
} from '@idaria/plugin-api';
import {
  InMemoryNudgeRegistry,
  NUDGE_PROVIDERS_SERVICE_NAME,
  NUDGE_REGISTRY_SERVICE_NAME,
  NUDGE_STATE_SERVICE_NAME,
  PALAIA_EXCERPT_SERVICE_NAME,
  PROCESS_MEMORY_SERVICE_NAME,
} from '@idaria/plugin-api';
import type {
  ContextRetriever,
  FactExtractor,
} from '@idaria/orchestrator-extras';
import type { MemoryStore, PluginContext } from '@idaria/plugin-api';
import {
  PRIVACY_REDACT_SERVICE_NAME,
  RESPONSE_GUARD_SERVICE_NAME,
  TRANSCRIPTION_SERVICE_NAME,
  TURN_RECEIPT_STORE_SERVICE_NAME,
  type PrivacyGuardService,
  type TranscriptionService,
  type TurnReceiptStore,
} from '@idaria/plugin-api';
import type { VerifierBundle } from '@idaria/verifier';

import type { Pool } from 'pg';
import { initUsageRecorder, setAmbientExecutionContext, setUsageContextProvider } from '@idaria/usage-telemetry';
import { currentAgentTurnExecutionContext, currentUsageContext } from './turnContext.js';
import { turnMayCarryUploads } from './attachmentToolAvailability.js';

import {
  buildOrchestratorForAgent,
  type OrchestratorDeps,
} from './buildOrchestrator.js';
import type { ChatPeerAgentsProvider } from './chatParticipants.js';
// #1085 — the name the kernel's resolver is asked to resolve; one source.
import { DEFAULT_CLI_BINARY } from './cliChatAgent.js';
import { createScopedChatAgent } from './scopedChatAgent.js';
import {
  audienceGuardedAttachmentReader,
  createAttachmentReader,
  type AttachmentByteStore,
} from './attachmentReaderFactory.js';
import type { AttachmentBindingStore } from './attachmentBinding.js';
import type { TurnHookRunner } from './turnHooks.js';
import type { ChatSessionStore } from './chatSessionStore.js';
import type { NativeToolRegistry } from './nativeToolRegistry.js';
import type { Orchestrator, AiDisclosureSetup } from './orchestrator.js';
import {
  sharedMcpInputReplayer,
  sharedPendingMcpInputStore,
} from './mcp/pendingMcpInput.js';
import {
  DEFAULT_ORCHESTRATOR_MODEL,
  resolveConfiguredModel,
} from './registry/agentRuntime.js';
import { ConfigStore } from './registry/configStore.js';
import {
  OrchestratorRegistry,
  type PluginCapabilityLookup,
} from './registry/index.js';
import { runMultiOrchestratorMigrations } from './registry/migrator.js';
import { ReloadBus } from './registry/reloadBus.js';
import { ChannelResolver } from './routing/channelResolver.js';
import type { FastPathTriagePort } from './fastPathAgent.js';
import { SessionLogger } from './sessionLogger.js';
import {
  RunTraceOutcomeStats,
  RUN_TRACE_STATS_SERVICE,
} from './runTraceObservability.js';
import {
  TRANSCRIBE_RECORDING_TOOL_NAME,
  TRANSCRIPTION_PROVIDER_STATE_SERVICE,
  TranscribeRecordingTool,
  transcribeRecordingToolSpec,
  type TranscriptionProviderState,
} from './tools/transcribeRecordingTool.js';
import {
  EDIT_PROCESS_TOOL_NAME,
  PROCESS_MEMORY_SYSTEM_PROMPT_DOC,
  QUERY_PROCESSES_TOOL_NAME,
  RUN_STORED_PROCESS_TOOL_NAME,
  WRITE_PROCESS_TOOL_NAME,
  createEditProcessHandler,
  createQueryProcessesHandler,
  createRunStoredProcessHandler,
  createWriteProcessHandler,
  editProcessToolSpec,
  queryProcessesToolSpec,
  runStoredProcessToolSpec,
  writeProcessToolSpec,
} from './tools/processMemoryTool.js';
import {
  EXECUTE_SYSTEM_PROMPT_DOC,
  EXECUTE_TOOL_NAME,
  createExecuteHandler,
  executeToolSpec,
} from './tools/executeTool.js';
import {
  PUBLISH_SYSTEM_PROMPT_DOC,
  PUBLISH_TOOL_NAME,
  createPublishHandler,
  publishToolSpec,
} from './tools/publishTool.js';
import {
  PUBLISH_ROLLBACK_SYSTEM_PROMPT_DOC,
  PUBLISH_ROLLBACK_TOOL_NAME,
  createPublishRollbackHandler,
  publishRollbackToolSpec,
} from './tools/publishRollbackTool.js';
import {
  createGrantCheckedPublishHandler,
  createGrantCheckedPublishRollbackHandler,
} from './tools/publishGrantedTools.js';
import { DockerSandboxBackend, PostgresSandboxRegistry } from '@idaria/sandbox';
import { DockerPublishRuntime, InMemoryPublishStore, PostgresPublishStore, type PublishStore } from '@idaria/publish';
import { describeSandboxResourceLimits, readSandboxResourceLimits } from './sandboxLimitsConfig.js';
/**
 * @idaria/orchestrator — plugin entry point.
 *
 * **S+10-4a: capability lifetime flipped from kernel-bridge to
 * plugin-owned.** activate() reads its setup-fields, late-resolves the
 * service-stack (knowledgeGraph + memoryStore + entityRefBus hard;
 * embeddingClient + contextRetriever + factExtractor + verifier +
 * microsoft365.graph optional), constructs the Anthropic client, the
 * ChatSessionStore + SessionLogger pair, the five kernel-side native
 * tools (chatParticipants / askUserChoice / suggestFollowUps +
 * findFreeSlots/bookMeeting iff microsoft365.graph available), the
 * Orchestrator-Class itself, and an optional VerifierService wrapper
 * (when `verifier@1` is published), and publishes the bundle as
 * `chatAgent@1`:
 *
 *   {
 *     agent:            ChatAgent             // verifier-wrapped or bare
 *     raw:              Orchestrator          // for attachOrchestrator
 *     sessionLogger:    SessionLogger         // shared with graphBackfill + dev-route
 *     chatSessionStore: ChatSessionStore      // shared with /api/chat/sessions
 *   }
 *
 * **NativeToolRegistry**: the kernel still constructs the singleton
 * (because tool-runtime activation populates it BEFORE the orchestrator-
 * plugin activates, plus it's threaded through PluginContext for plugin
 * tool registration). Kernel publishes the instance via
 * `serviceRegistry.provide('nativeToolRegistry', ntr)` before
 * activateAllInstalled, and we late-resolve here.
 *
 * **DomainTools**: constructed empty here. The kernel registers each
 * Agent's DB-defined sub-agent tools on the registry's orchestrators via
 * `Orchestrator.registerDomainTool` once the registry exists. Plugins
 * contribute no domain tools (spec 2042 §5.10).
 *
 * **Always-Register-Bootstrap-Pattern (S+9.1 Rule #8)**: activate() is
 * tolerant of missing config. Without `anthropic_api_key`, the plugin
 * still activates but does NOT publish `chatAgent@1` — the kernel sees
 * no capability and channel-plugins (after S+10-4b declares
 * `requires: ["chatAgent@^1"]`) skip activation. This keeps the bot
 * boot-able in dev environments without Claude credentials.
 *
 * **S+10-4b** (next sub-commit): Teams + Telegram channel manifests
 * gain `requires: ["chatAgent@^1"]` and their plugin.ts files
 * late-resolve `chatAgent` from `ctx.services.get` instead of taking
 * it as a kernel-passed dep. Channels self-wire.
 */

const CHAT_AGENT_SERVICE = 'chatAgent';
/** `fastPath@1` (@idaria/fast-path) — bare registry key. */
const FAST_PATH_SERVICE_NAME = 'fastPath';
const NATIVE_TOOL_REGISTRY_SERVICE = 'nativeToolRegistry';
const ORCHESTRATOR_REGISTRY_SERVICE = 'orchestratorRegistry';
const CHANNEL_RESOLVER_SERVICE = 'channelResolver';
const CONFIG_STORE_SERVICE = 'configStore';
const GRAPH_POOL_SERVICE = 'graphPool';
const PLUGIN_CAPABILITIES_SERVICE = 'pluginCapabilities';

// Fallback when the operator has not set `orchestrator_model` in the install
// config. Shared with the registry's per-instance resolution (tier 3) so the
// install-config default and the per-Agent overlay fall back to the same id.
// Kept in sync with the kernel default `ORCHESTRATOR_MODEL` in
// middleware/src/config.ts.
const DEFAULT_MODEL = DEFAULT_ORCHESTRATOR_MODEL;

/**
 * #1016 — the kernel service carrying the per-turn owner guard.
 *
 * Duplicated rather than imported: the kernel exports
 * `ROUTINE_TURN_OWNER_GUARD_SERVICE_NAME` from
 * `middleware/src/plugins/routines/`, which this package cannot depend on
 * (the app layer imports packages, never the reverse). Exported so
 * `test/routineTurnOwnerGuardGrant.test.ts` can assert this literal equals the
 * kernel constant AND is declared in this plugin's manifest — a drift guard
 * standing in for the import that is not available.
 */
export const ROUTINE_TURN_OWNER_GUARD_SERVICE = 'routineTurnOwnerGuard';

/**
 * #1085 — the kernel service carrying the CLI binary resolution rule
 * (`resolveCliBin`: runtime install dir first, PATH second).
 *
 * Duplicated rather than imported, for the same reason as the guard above:
 * the rule lives in `middleware/src/platform/cliBackendDetector.ts`, which
 * this package cannot depend on. `test/cliBinaryResolverGrant.test.ts` pins
 * this literal against the kernel constant and against the manifest.
 */
export const CLI_BINARY_RESOLVER_SERVICE = 'cliBinaryResolver';

/**
 * #1018 — kernel-published resolver for the peer AGENTS the calling agent may
 * see in the current chat. Declared as `chatPeerAgents@1` in
 * `optional_requires` (the grant test pins the literal); resolved PER CALL,
 * not at activation, because the kernel provides it from inside the database
 * block, which may come up after this plugin.
 */
export const CHAT_PEER_AGENTS_SERVICE = 'chatPeerAgents';
/**
 * #2042 — kernel-published snapshot of the human names (display, first and
 * last name of every active user), `humanNames@1` in `optional_requires`.
 * Returns `null` while the kernel's directory is not loaded. Resolved PER
 * TURN: the kernel provides it from inside its database block, after this
 * plugin activated.
 */
export const HUMAN_NAMES_SERVICE = 'humanNames';
/** ADR-0300 / #2324 — kernel-published, see `TurnIdentityDirectory` (`optional_requires`). */
export const TURN_IDENTITY_DIRECTORY_SERVICE = 'turnIdentityDirectory';
export type HumanNamesProvider = () => readonly string[] | null;

/**
 * #2042 — the registry agents' `humanNames`: the kernel's `humanNames@1`
 * snapshot, looked up per turn. A service that is not published (yet) yields
 * `null` — unknown, so the turn exempts no own name (fail safe).
 */
export function kernelHumanNames(
  services: Pick<PluginContext['services'], 'getOptional'>,
): () => readonly string[] | null {
  return () => services.getOptional<HumanNamesProvider>(HUMAN_NAMES_SERVICE)?.() ?? null;
}
/** #2043 — kernel-published lookup, see `OrchestratorDeps.isEngineDrivenConversation`. */
export const FACILITATOR_CONVERSATIONS_SERVICE = 'facilitatorConversations';
/** #2316 (ADR-0279) — kernel-published, see `OrchestratorDeps.conversationContext`. */
export const CONVERSATION_CONTEXT_SERVICE = 'conversationContext';

/** #1033 W3 — the kernel's shared provider pool (see `optional_requires`). */
export const LLM_PROVIDER_POOL_SERVICE = 'llmProviderPool';
// Sized for THINKING PLUS the reply, not for the reply alone (#1210): the
// `class:frontier` default resolves to the vendor's newest Opus via live
// discovery, thinking is always on there and its tokens count toward
// `max_tokens`. A thinking-off budget therefore truncates the answer — or a
// large structured tool call (e.g. a multi-sheet create_xlsx with formulas)
// mid-tool-call, so the file is never built. 32_000 is the frontier class's own
// registry `maxTokens` (`platform/builtinLlmProviders.ts`). Also enforced as a
// floor below so an already-installed smaller config (4096, or 8192 from the
// thinking-off era) gets bumped without a reinstall — and clamped back DOWN to
// the resolved model's own ceiling in `toLlmRequest`, so picking a model with a
// smaller output cap (Haiku, Mistral, a local build) still sends a value its
// API accepts instead of 400-ing every turn.
// Exported so `test/orchestratorMaxTokenBudgets.test.ts` can pin it against the
// host's `ORCHESTRATOR_MAX_TOKENS` default: the two are the SAME budget written
// twice (the plugin cannot import the app layer — packages are imported BY it,
// never the reverse), and the copy the running orchestrator actually uses is
// this one.
export const DEFAULT_MAX_TOKENS = 32_000;
// Raised 25 → 100 so genuinely multi-step turns (e.g. a price-list comparison
// across many lookups) reach a final answer. The high cap is made safe by the
// orchestrator's round-loop guard (nudges then force-finalises a repeating
// tool batch ~iteration 5) and the best-effort finalize on exhaustion — so a
// runaway loop no longer burns the full budget, and the user never sees the
// raw "exceeded maxToolIterations" error. Also a floor (see below).
const DEFAULT_MAX_ITERATIONS = 100;
// Optional per-turn wall-clock budget, seconds. 0 = disabled (the default —
// the iteration cap + loop guard are the bounds; we do NOT truncate honest
// long turns by default). Operators can opt in via `max_turn_seconds`.
const DEFAULT_MAX_TURN_SECONDS = 0;

/**
 * Public shape of the `chatAgent@1` capability. Channel-plugins (Teams,
 * Telegram, the kernel-side HTTP /api/chat route) consume `agent` for
 * `chat()` / `chatStream()`. The kernel late-resolves `raw` for its own
 * wiring. `sessionLogger` and
 * `chatSessionStore` are exposed because the kernel still owns the
 * graphBackfill (sessionLogger) call and the `/api/chat/sessions` route
 * (chatSessionStore) — both consume the plugin-owned instances rather
 * than holding their own copies.
 */
export interface ChatAgentBundle {
  agent: ChatAgent;
  raw: Orchestrator;
  /**
   * #1763 — true when the agent's tool loop runs outside `raw` (the
   * subscription CLI owns it). `raw` then sits on a tool-less provider, so a
   * kernel caller that needs a full turn (a routine run) must go through
   * `agent.chat`, never `raw.runTurn`.
   */
  externalToolLoop?: boolean;
  sessionLogger: SessionLogger;
  chatSessionStore: ChatSessionStore;
}

export interface OrchestratorPluginHandle {
  close(): Promise<void>;
}

function parseNumberOrDefault(raw: unknown, fallback: number): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string' && raw.trim().length > 0) {
    const parsed = Number(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

/** AI-Act Art. 50 (#644) — the tokens the per-channel override map may key on:
 *  the full `ChannelKind` set from `@idaria/plugin-api`. An override for any
 *  other token is dropped with a warning so a typo never silently disables the
 *  marking. NOTE: today only `teams`/`slack`/`telegram`/`api` are ever produced
 *  as a per-turn `channelKind` (`orchestratorDispatcher.toChannelKind`); `email`
 *  and `web` are accepted here but currently resolve to the global level, same
 *  as the kind-less channels — see the `ai_disclosure_level_overrides` help text.
 *
 *  #648 — derived from the shared list rather than spelled again here. The
 *  posture view reports one row per accepted kind, so a second literal would
 *  let the parser accept a channel the dashboard never shows (or vice versa). */
const AI_DISCLOSURE_CHANNEL_KINDS = new Set<string>(
  AI_DISCLOSURE_CHANNEL_KIND_LIST,
);

const AI_DISCLOSURE_LEVELS = new Set<AiDisclosureLevel>([
  'standard',
  'concise',
  'off',
]);

function parseAiDisclosureLevel(raw: unknown): AiDisclosureLevel | undefined {
  if (typeof raw !== 'string') return undefined;
  const v = raw.trim().toLowerCase();
  return AI_DISCLOSURE_LEVELS.has(v as AiDisclosureLevel)
    ? (v as AiDisclosureLevel)
    : undefined;
}

/**
 * Parse the compact per-channel override field `"telegram=concise,web=off"`
 * into a `{ channelKind: level }` map. Whitespace-tolerant; unknown channel
 * tokens and unknown levels are dropped with a warning (a silent drop would
 * read as "marking configured" when it is not). Returns `undefined` when
 * nothing valid parsed, so the caller can treat it as "no overrides".
 */
function parseAiDisclosureOverrides(
  raw: unknown,
): Record<string, AiDisclosureLevel> | undefined {
  if (typeof raw !== 'string' || raw.trim().length === 0) return undefined;
  const out: Record<string, AiDisclosureLevel> = {};
  for (const pair of raw.split(',')) {
    // Empty segments (trailing or doubled commas) are formatting, not a typo —
    // skip them silently. Anything else missing its `=` falls through to the
    // warn branch below: dropping `"telegram"` without a word would read as
    // "override configured" when none was, the exact failure this warns about.
    if (pair.trim().length === 0) continue;
    const eq = pair.indexOf('=');
    const chan = eq < 0 ? '' : pair.slice(0, eq).trim().toLowerCase();
    const level = eq < 0 ? undefined : parseAiDisclosureLevel(pair.slice(eq + 1));
    if (!AI_DISCLOSURE_CHANNEL_KINDS.has(chan) || level === undefined) {
      console.warn(
        `[orchestrator] ai_disclosure_level_overrides: ignoring invalid entry "${pair.trim()}" ` +
          `(channel must be one of ${[...AI_DISCLOSURE_CHANNEL_KINDS].join('/')}, ` +
          `level one of standard/concise/off)`,
      );
      continue;
    }
    out[chan] = level;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Resolve the operator's AI-disclosure setup (#644) from the plugin config.
 * Returns `undefined` when the operator set NO disclosure field at all — the
 * signal the orchestrator reads as "shipping default (standard, active) on
 * every channel, `source: 'default'`" (AC1). As soon as ANY field is set the
 * whole config is operator-sourced, so an `'off'` level is honoured (a turn
 * cannot silence itself; only the operator can).
 */
function resolveAiDisclosureSetup(
  read: (key: string) => unknown,
): AiDisclosureSetup | undefined {
  const level = parseAiDisclosureLevel(read('ai_disclosure_level'));
  const overrides = parseAiDisclosureOverrides(
    read('ai_disclosure_level_overrides'),
  );
  const localeRaw = read('ai_disclosure_locale');
  const locale =
    typeof localeRaw === 'string' && localeRaw.trim().length > 0
      ? localeRaw.trim()
      : undefined;
  const nameRaw = read('ai_disclosure_assistant_name');
  const assistantName =
    typeof nameRaw === 'string' && nameRaw.trim().length > 0
      ? nameRaw.trim()
      : undefined;
  const frequencyRaw = read('ai_disclosure_frequency');
  const frequency = isAiDisclosureFrequency(frequencyRaw) ? frequencyRaw : undefined;
  const pauseRaw = read('ai_disclosure_pause_minutes');
  const pauseParsed = parseNumberOrDefault(pauseRaw, Number.NaN);
  const pauseMinutes =
    Number.isFinite(pauseParsed) && pauseParsed >= 1 ? Math.floor(pauseParsed) : undefined;
  const noteRaw = read('ai_disclosure_operator_note');
  const operatorNote =
    typeof noteRaw === 'string' && noteRaw.trim().length > 0
      ? noteRaw.trim()
      : undefined;

  if (
    level === undefined &&
    overrides === undefined &&
    locale === undefined &&
    assistantName === undefined &&
    operatorNote === undefined &&
    frequency === undefined &&
    pauseMinutes === undefined
  ) {
    return undefined;
  }
  return {
    // Level unset but other fields present → keep the shipping-default level;
    // `source: 'operator'` (implied by a non-undefined setup) still lets an
    // explicit `'off'` through when the operator DID set it.
    level: level ?? 'standard',
    ...(overrides ? { overrides } : {}),
    ...(locale ? { locale } : {}),
    ...(assistantName ? { assistantName } : {}),
    ...(operatorNote ? { operatorNote } : {}),
    ...(frequency ? { frequency } : {}),
    ...(pauseMinutes !== undefined ? { pauseMinutes } : {}),
  };
}

/** #579 — parse a security-posture enum value. Returns undefined for unset /
 *  unknown so the caller can fall back to the shipping floor. */
function parseSecurityPosture(raw: unknown): SecurityPosture | undefined {
  if (typeof raw !== 'string') return undefined;
  const v = raw.trim().toLowerCase();
  return (POSTURE_ORDER as readonly string[]).includes(v)
    ? (v as SecurityPosture)
    : undefined;
}

/** #579 — parse the screen mode. Default (unset/unknown) → `enforce`, the safe
 *  direction: an operator opts INTO shadow, never falls into it by a typo. */
function parseSecurityScreenMode(raw: unknown): SecurityScreenMode {
  if (typeof raw === 'string' && raw.trim().toLowerCase() === 'shadow') {
    return 'shadow';
  }
  return 'enforce';
}

/**
 * #579 — resolve the operator's security-posture setup from plugin config, the
 * same arrival pattern as {@link resolveAiDisclosureSetup}. Returns `undefined`
 * when the operator set NO security field at all — the signal the orchestrator
 * reads as "shipping default (`auto`, enforce)". `security_posture` is the org
 * FLOOR; `security_posture_override` may only TIGHTEN it (a looser value is
 * warned and dropped, so it clamps to the floor at resolution — never a silent
 * loosening). `security_screen_url` selects the external HTTP proxy;
 * `security_screen_mode` is shadow/enforce.
 *
 * NAMING (#575): this field was `security_posture_scope`. It is a single
 * deployment-wide posture VALUE with no identity, not a per-scope setting —
 * and since #713 landed `ScopeId`, "scope" in this tree means an identified
 * partition (`personal:` / `conversation:` / `group:` / `org:` / `system:`).
 * Keeping the old name would have read as "the posture for a given scope",
 * which is exactly what it is not. When the real per-scope posture arrives it
 * folds `tightenPosture` over a scope's ancestor chain; this override stays the
 * deployment-level knob.
 */
function resolveSecurityPostureSetup(
  read: (key: string) => unknown,
): SecurityPostureSetup | undefined {
  const floor = parseSecurityPosture(read('security_posture'));
  const overrideRaw = read('security_posture_override');
  let override = parseSecurityPosture(overrideRaw);
  const modeRaw = read('security_screen_mode');
  const urlRaw = read('security_screen_url');
  const screenUrl =
    typeof urlRaw === 'string' && urlRaw.trim().length > 0
      ? urlRaw.trim()
      : undefined;

  const anySet =
    floor !== undefined ||
    override !== undefined ||
    screenUrl !== undefined ||
    (typeof modeRaw === 'string' && modeRaw.trim().length > 0);
  if (!anySet) return undefined;

  const effectiveFloor = floor ?? 'auto';
  // A scope that tries to LOOSEN below the floor is refused here with a warning
  // (a silent drop would read as "floor honoured" when it was overridden). The
  // tighten-only math is enforced again at runtime in `resolveEffectivePosture`;
  // dropping it here keeps the setup itself honest.
  if (
    override !== undefined &&
    POSTURE_ORDER.indexOf(override) < POSTURE_ORDER.indexOf(effectiveFloor)
  ) {
    console.warn(
      `[orchestrator] security_posture_override="${String(overrideRaw)}" is looser than ` +
        `the org floor "${effectiveFloor}" — refused (scopes may only tighten). ` +
        `Falling back to the floor.`,
    );
    override = undefined;
  }

  return {
    floor: effectiveFloor,
    ...(override !== undefined ? { override } : {}),
    mode: parseSecurityScreenMode(modeRaw),
    ...(screenUrl ? { screenUrl } : {}),
  };
}

/** Truthy values: '1', 'true', 'yes', 'on' (case-insensitive). Everything
 *  else is false — including undefined/empty. */
function parseBooleanEnv(raw: string | undefined): boolean {
  if (!raw) return false;
  const v = raw.trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes' || v === 'on';
}

/**
 * A `boolean` setup field read through `ctx.config.get`. The stored value is a
 * real boolean (install, post-install edit, kernel read-side normalization —
 * #1464, #1958) or, from older seeding, the string `'true'` / `'false'`. Never
 * call `.trim()` on the raw value: `false` is not nullish, so `?? ''` does not
 * protect it, and the throw fails the whole activation.
 */
function readBooleanSetting(raw: unknown): boolean {
  return raw === true || (typeof raw === 'string' && raw.trim().toLowerCase() === 'true');
}

export async function activate(
  ctx: PluginContext,
): Promise<OrchestratorPluginHandle> {
  ctx.log('activating orchestrator plugin');

  // Build the configured LLM provider (default Anthropic) from the vault —
  // shared across every Agent built from this plugin. The factory reads the
  // provider-namespaced key (with the legacy fallback for Anthropic); undefined
  // means no key is configured for the chosen provider.
  //
  // maxRetries: 5 — the SDK auto-retries 408/409/429/500/529 with exponential
  // backoff (default 2); bumped to 5 so a transient overloaded_error (HTTP 529)
  // burst is far more likely to ride out inside the SDK than fail a turn.
  const providerId =
    (ctx.config.get<string>('llm_provider') ?? '').trim() || 'anthropic';
  // Plugin-contributed providers (e.g. MiniMax) supply their baseURL + quirks
  // via the kernel's LlmProviderCatalog; passing it lets the factory resolve a
  // provider id that isn't built in. Absent for the Anthropic/OpenAI defaults.
  // #1076 — `getOptional`, paired with `optional_requires:
  // ["llmProviderCatalog@1"]`: kernel-published at boot, absent only on legacy
  // hosts and in unit tests.
  const llmProviderCatalog = ctx.services.getOptional<LlmProviderCatalog>(
    'llmProviderCatalog',
  );
  // #1033 W1 — ONE pool, MANY providers. The configured provider is simply
  // the pool's first entry; a per-agent policy naming another provider
  // (primary or fallback) resolves through the same pool at turn time, with
  // the same credentials source and the same retry budget.
  //
  // #1033 W3 — prefer the KERNEL's pool when it publishes one (declared as
  // `llmProviderPool@1`, optional): the fallback breaker then has one state
  // for the turn loop and `/admin/providers` alike. Resolved eagerly, which
  // is safe here for the same reason as `routineTurnOwnerGuard`: the kernel
  // provides it at boot, before any plugin activates.
  const providerPool =
    ctx.services.getOptional<LlmProviderPool>(LLM_PROVIDER_POOL_SERVICE) ??
    createLlmProviderPool({
      getSecret: (k: string) => ctx.secrets.get(k),
      maxRetries: 5,
      ...(llmProviderCatalog !== undefined
        ? { catalog: llmProviderCatalog }
        : {}),
    });
  const provider = await providerPool.get(providerId);
  if (!provider) {
    ctx.log(
      `[harness-orchestrator] no API key for provider '${providerId}' — chatAgent@1 capability NOT published`,
    );
    return {
      async close(): Promise<void> {
        ctx.log('[harness-orchestrator] deactivating (no api key)');
      },
    };
  }

  // Hard-required services (declared in manifest.requires)
  const knowledgeGraph =
    ctx.services.get<KnowledgeGraph>('knowledgeGraph');
  if (!knowledgeGraph) {
    ctx.log(
      '[harness-orchestrator] knowledgeGraph capability missing — chatAgent@1 NOT published',
    );
    return {
      async close(): Promise<void> {
        ctx.log('[harness-orchestrator] deactivating (no knowledgeGraph)');
      },
    };
  }
  const memoryStore = ctx.services.get<MemoryStore>('memoryStore');
  if (!memoryStore) {
    ctx.log(
      '[harness-orchestrator] memoryStore capability missing — chatAgent@1 NOT published',
    );
    return {
      async close(): Promise<void> {
        ctx.log('[harness-orchestrator] deactivating (no memoryStore)');
      },
    };
  }
  const entityRefBus = ctx.services.get<EntityRefBus>('entityRefBus');
  if (!entityRefBus) {
    ctx.log(
      '[harness-orchestrator] entityRefBus capability missing — chatAgent@1 NOT published',
    );
    return {
      async close(): Promise<void> {
        ctx.log('[harness-orchestrator] deactivating (no entityRefBus)');
      },
    };
  }

  // Kernel-shared NativeToolRegistry (kernel publishes pre-activate)
  const nativeToolRegistry = ctx.services.get<NativeToolRegistry>(
    NATIVE_TOOL_REGISTRY_SERVICE,
  );
  if (!nativeToolRegistry) {
    ctx.log(
      '[harness-orchestrator] nativeToolRegistry not provided by kernel — chatAgent@1 NOT published',
    );
    return {
      async close(): Promise<void> {
        ctx.log(
          '[harness-orchestrator] deactivating (no nativeToolRegistry)',
        );
      },
    };
  }

  // OB-76 (Palaia Phase 7) — Process-Memory. Optional capability:
  // when the KG provider has no processes table (in-memory, no
  // database_url), the service is absent and the 4 tools are NOT
  // registered (no spec in the LLM tool list, no doc in the system prompt).
  // Live in the standard prod setup (Neon-KG + embedding sidecar).
  const processMemory = ctx.services.get<ProcessMemoryService>(
    PROCESS_MEMORY_SERVICE_NAME,
  );

  // Optional services — graceful degrade when absent.
  // #1815 / ADR-0194 — the embedding client is resolved on every use, never
  // captured here: the active `embeddingClient@1` provider can be
  // reactivated, switched or uninstalled while this plugin stays up, and a
  // captured reference would be the withdrawn one (the kernel refuses calls
  // through it) until the next restart.
  const resolveEmbeddingClient = (): EmbeddingClient | undefined =>
    ctx.services.get<EmbeddingClient>('embeddingClient');
  const contextRetriever =
    ctx.services.get<ContextRetriever>('contextRetriever');
  const factExtractor = ctx.services.get<FactExtractor>('factExtractor');
  // #133 E0 — kernel-owned turn-hook runner (optional; graceful degrade).
  const turnHookRegistry =
    ctx.services.get<TurnHookRunner>('turnHookRegistry');
  // KG-ACL Slice 4a — Palaia-Excerpt-Extractor. Published by
  // harness-orchestrator-extras when an Anthropic key is configured.
  // Absent → orchestrator's `done` event ships without `palaiaExcerpt`
  // and the chat-side save-as-memory modal falls back to its dumb
  // 240-char prefix.
  const excerptExtractor = ctx.services.get<PalaiaExcerptExtractor>(
    PALAIA_EXCERPT_SERVICE_NAME,
  );
  // OB-75 (Palaia Phase 6) — optional. Published by harness-orchestrator-extras
  // when an Anthropic key is configured. Absent → orchestrator skips the
  // briefing prepend, behaviour identical to pre-OB-75.
  const sessionBriefing =
    ctx.services.get<SessionBriefingService>('sessionBriefing');
  const verifierBundle = ctx.services.get<VerifierBundle>('verifier');
  const microsoft365 = ctx.services.get<Microsoft365Accessor>(
    'microsoft365.graph',
  );
  // #268 — attachment byte source. The kernel provides `tigrisStore` (the same
  // S3/Tigris bucket Teams uploads + brand:// logos use) when the bucket env
  // is configured. Absent → the reader's storage-key path is inert; URL reads
  // still work via fetch. The reader drives auto-ingest + the read_attachment
  // tool; harness-orchestrator stays free of any @aws-sdk dependency.
  const attachmentByteStore =
    ctx.services.get<AttachmentByteStore>('tigrisStore');
  // #575 — every attachment-handle redemption passes the audience floor. Wrapped
  // here, at the ONE construction site, so the check rides with the handle rather
  // than depending on each resolution site remembering to ask. Inert unless an
  // audience source is installed.
  // The binding store additionally pins each handle to the room that minted it
  // (#575). Published by the kernel only when the audience floor is enabled —
  // absent means that second check stands down, and the reader behaves exactly
  // as it did before.
  const attachmentBindings = ctx.services.get<AttachmentBindingStore>('attachmentBindings');
  const attachmentReader = audienceGuardedAttachmentReader(
    createAttachmentReader(attachmentByteStore),
    attachmentBindings,
  );
  // Phase-1 of the Kemia integration. Late-bound `responseGuard@1` getter —
  // the orchestrator generally activates BEFORE its tool plugins, so a
  // bind-at-activate lookup would always miss the responseGuard provider
  // installed alongside it. Wrapping the lookup in a thunk lets the
  // orchestrator re-resolve once per turn; install/uninstall takes effect
  // on the next turn without a host restart. Absent provider → empty
  // rules block + identical pre-plugin behaviour.
  const responseGuardGetter = (): ResponseGuardService | undefined =>
    ctx.services.get<ResponseGuardService>(RESPONSE_GUARD_SERVICE_NAME);

  // Privacy-Proxy Slice 2.1. Same late-bound pattern: install/uninstall
  // of the privacy-guard plugin takes effect on the next turn without a
  // host restart. Absent provider → byte-identical pre-plugin behaviour
  // (no tokenisation, no receipt).
  const privacyGuardGetter = (): PrivacyGuardService | undefined =>
    ctx.services.get<PrivacyGuardService>(PRIVACY_REDACT_SERVICE_NAME);

  // #757 — persistent per-turn receipt store, published by the kernel once
  // its pg pool resolves (in-memory backend: never provided, receipts stay
  // ephemeral). Same late-bound shape as the two getters above.
  const turnReceiptStoreGetter = (): TurnReceiptStore | undefined =>
    ctx.services.get<TurnReceiptStore>(TURN_RECEIPT_STORE_SERVICE_NAME);

  // Slice 2.5 — cross-plugin runtime-config reader for the privacy
  // bypass resolver. Published by the kernel at boot
  // (`middleware/src/index.ts:installedPluginConfigReader`). When absent
  // (legacy hosts, unit tests) the resolver falls back to kernel-tool
  // bypass only — domain and sub-agent inner tools then always run
  // guarded. #1076 — declared under `optional_requires`, hence `getOptional`.
  const pluginConfigGet = ctx.services.getOptional<
    (agentId: string, configKey: string) => unknown | undefined
  >('installedPluginConfigReader');

  // Issue #474 — per-plugin tool-readiness gate. Published by the kernel at
  // boot (`middleware/src/index.ts:installedPluginToolsReadyReader`), backed
  // by `PluginStatusRegistry`. Absent (legacy hosts, unit tests) → every
  // plugin's tools stay available exactly as before #474.
  const isPluginToolsReady = ctx.services.get<
    (agentId: string) => boolean
  >('installedPluginToolsReadyReader');

  // #1016 — per-turn owner guard for the subscription-CLI runtime. Published
  // by the kernel at boot (`middleware/src/index.ts:routineTurnOwnerGuard`)
  // because the store it reads (`routineTurnContext`) lives in the application
  // layer, not in this package. Absent (legacy hosts, unit tests) → the
  // restored context is not cross-checked, the pre-#1016 behaviour.
  //
  // `getOptional`, paired with `optional_requires: ["routineTurnOwnerGuard@1"]`
  // in the manifest, because absence is a supported steady state rather than a
  // misconfiguration. BOTH halves are load-bearing: the verb advertises the
  // contract, and the declaration is what makes the call legal at all — the
  // grant gate throws `ServiceNotDeclaredError` for an undeclared name, and
  // this call sits near the top of `activate()`, so an undeclared name takes
  // `chatAgent@1` down on every boot instead of degrading the guard.
  //
  // Resolved eagerly, which the `getOptional` docblock cautions against for
  // PLUGIN providers (an optional dependency contributes no activation edge).
  // Safe here because the provider is the kernel: `serviceRegistry.provide`
  // runs at boot, before any plugin activates — the same ordering the two
  // sibling readers above already rely on.
  const turnOwnerGuard = ctx.services.getOptional<
    (input: ChatTurnInput) => (() => void) | undefined
  >(ROUTINE_TURN_OWNER_GUARD_SERVICE);

  // #1085 — the kernel's CLI binary resolution rule. Same shape and the same
  // reasoning as the guard above: published by the kernel at boot
  // (`middleware/src/index.ts:cliBinaryResolver`) because the rule reads
  // `CLI_TOOLS_DIR` / `PLATFORM_DATA_DIR` and the install dir the admin UI
  // writes to, all of which live in the application layer. Absent (legacy
  // hosts, unit tests) → the CLI paths spawn the bare name from PATH, the
  // pre-#1085 behaviour.
  //
  // The service resolves a binary NAME to a path, so the wrapper below is
  // called per turn rather than resolved here: the whole point is that an
  // install performed after this plugin activated takes effect on the next
  // turn without a restart.
  const cliBinaryResolver = ctx.services.getOptional<(bin: string) => string>(
    CLI_BINARY_RESOLVER_SERVICE,
  );

  // Setup-field config (with defaults). `orchestrator_model` is a REF — a
  // class ref (`class:frontier`, the default), an alias or a vendor id — and
  // is resolved against the live catalog for the active provider here, at
  // build time, so the turn loop only ever sends a concrete vendor id.
  //
  // #1451 — the two tiers are unchanged; what is gone is the third,
  // `?? configuredModelRef`, which broke the promise above whenever the
  // provider served no model in the registry: the published `class:*` 404'd
  // every turn. Activation fails instead, leaving the plugin `errored` with a
  // message naming the setting to fix — the same trade the sub-agent host
  // (#1079) and the verifier already make.
  const configuredModelRef =
    (ctx.config.get<string>('orchestrator_model') ?? '').trim() ||
    DEFAULT_MODEL;
  const model =
    resolveConfiguredModel(configuredModelRef, providerId) ??
    resolveConfiguredModel(DEFAULT_MODEL, providerId);
  if (model === undefined || isClassRef(model)) {
    throw new UnresolvedModelRefError(
      configuredModelRef,
      providerId,
      'orchestrator_model (ORCHESTRATOR_MODEL)',
    );
  }
  // Operator persona. Empty → Orchestrator falls back to its generic,
  // integration-agnostic `DEFAULT_ASSISTANT_IDENTITY`. Lets a deployment
  // brand the bot without a hardcoded "byte5 / Odoo" identity in the harness.
  const assistantIdentity = (
    ctx.config.get<string>('assistant_identity') ?? ''
  ).trim();
  // Operator's target answer size (`answer_verbosity`). Undefined (unset or a
  // value the enum does not know) → the orchestrator's `standard`, which adds
  // no prompt block at all. See `answerVerbosity.ts`.
  const answerVerbosity = parseAnswerVerbosity(
    ctx.config.get<unknown>('answer_verbosity'),
  );
  // #1992 / ADR-0220 — fallback answer language (`answer_language`). The agent
  // mirrors the user's language; unset or unknown → German.
  const answerLanguage = parseAnswerLanguage(ctx.config.get<unknown>('answer_language'));
  // AI-Act Art. 50 (#644) — resolve the operator's disclosure setup once at
  // build time (same arrival pattern as `assistantIdentity`). Undefined → the
  // orchestrator applies the shipping default (standard, active) on every
  // channel; a set value flips the whole policy to operator-sourced.
  const aiDisclosure = resolveAiDisclosureSetup((key) =>
    ctx.config.get<unknown>(key),
  );
  // #579 — resolve the operator's security posture once at build time. Undefined
  // → the orchestrator applies the shipping default (`auto`, enforce). The
  // screener + audit sink are wired in `buildOrchestrator` (they need the
  // provider + session logger); only the posture setup is config-derived here.
  const securityPosture = resolveSecurityPostureSetup((key) =>
    ctx.config.get<unknown>(key),
  );
  // #575 — the audience floor's capability grants. Published by the kernel
  // BEFORE plugin activation (as a late-bound wrapper, because the Postgres
  // pool it needs is published by the knowledge-graph plugin during this same
  // pass) and ONLY when `AUDIENCE_FLOOR_ENABLED` is set. Undefined is the
  // ordinary case: the orchestrator then installs no audience provider at all
  // and every guard short-circuits, leaving behaviour unchanged.
  const audienceGrants = ctx.services.get<GrantStore>('audienceGrants');
  // Spec 2042 §5.4 / §5.11 — the consultation broker and the discretion
  // stores, published by the kernel before plugin activation (late-bound to
  // Postgres). Absent: no `consult` tool, labels live only for the turn.
  const consultation = ctx.services.getOptional<ConsultationPort>('consultation');
  const discretion = ctx.services.getOptional<DiscretionPort>('discretion');
  // #648 — publish the RESOLVED posture so `/health` and the operator
  // dashboard can read what this instance actually does, and warn once at boot
  // when it deviates from the delivered state. A reduced marking is a
  // legitimate operator decision; the failure mode #648 is about is that it was
  // previously invisible, so a copy-paste error in a config or a leftover from
  // a test setup was never noticed by anyone.
  //
  // A plain frozen snapshot, unlike the embedding gate's live getter object:
  // this posture is derived from setup fields read once at activation, and a
  // config change re-activates the plugin, which re-publishes. Nothing mutates
  // it underneath a reader.
  const disclosurePosture = describeAiDisclosurePosture(aiDisclosure);
  const disclosureWarning = formatDisclosureBootWarning(disclosurePosture);
  if (disclosureWarning) console.warn(disclosureWarning);
  const disposeDisclosurePosture = ctx.services.provide(
    AI_DISCLOSURE_POSTURE_SERVICE,
    disclosurePosture,
  );
  // Floor at DEFAULT_MAX_TOKENS: a stale installed config (older deployments
  // persisted 4096, then 8192) would otherwise truncate thinking plus a large
  // file-building tool call. The seam clamps this back down per model.
  const maxTokens = Math.max(
    parseNumberOrDefault(
      ctx.config.get<unknown>('orchestrator_max_tokens'),
      DEFAULT_MAX_TOKENS,
    ),
    DEFAULT_MAX_TOKENS,
  );
  // Floor at DEFAULT_MAX_ITERATIONS: a stale installed config (older
  // deployments persisted 12) would otherwise abort multi-step tasks early
  // with "exceeded maxToolIterations" before reaching a final answer.
  const maxIterations = Math.max(
    parseNumberOrDefault(
      ctx.config.get<unknown>('max_tool_iterations'),
      DEFAULT_MAX_ITERATIONS,
    ),
    DEFAULT_MAX_ITERATIONS,
  );
  // Optional per-turn wall-clock budget (seconds). Default 0 = off; a stale
  // config is not floored (operators may legitimately want no budget).
  const maxTurnSeconds = parseNumberOrDefault(
    ctx.config.get<unknown>('max_turn_seconds'),
    DEFAULT_MAX_TURN_SECONDS,
  );
  // OM-104 — operator-set wall-clock budget for one CLI-owned turn, in
  // seconds. `0` (the default) means "not set": the ENV override and then the
  // 600 s built-in stay in charge. Not floored — an operator on a slow box may
  // legitimately want a much larger budget, and a small one is their call too.
  const cliTurnSeconds = parseNumberOrDefault(
    ctx.config.get<unknown>('cli_turn_seconds'),
    0,
  );
  // Round-loop guard thresholds (omit → LoopGuard defaults 3 / 5). `0` or an
  // unparseable value falls back to the default rather than disabling the guard.
  const loopRepeatSoft = parseNumberOrDefault(
    ctx.config.get<unknown>('loop_repeat_soft'),
    0,
  );
  const loopRepeatHard = parseNumberOrDefault(
    ctx.config.get<unknown>('loop_repeat_hard'),
    0,
  );

  // KG-ACL Slice 4b — env-var opt-in for auto-promotion at
  // significance ≥ threshold. Read straight from process.env (these
  // are operator-level feature flags, not per-plugin setup fields).
  // Default ON — significant turns auto-promote to the Knowledge-Graph
  // out of the box. Still gated at runtime by the capture-filter scorer
  // (needs `capture_level >= normal`, now the default) and the presence of
  // a Postgres KG + Anthropic key; without those the promote is a no-op.
  // Set `KG_ACL_AUTO_PROMOTE=false` to opt out. NOTE: this means a Haiku
  // significance call per captured turn — real Anthropic spend + latency.
  const autoPromote =
    process.env['KG_ACL_AUTO_PROMOTE'] === undefined
      ? true
      : parseBooleanEnv(process.env['KG_ACL_AUTO_PROMOTE']);
  const autoPromoteThreshold = parseNumberOrDefault(
    process.env['KG_ACL_AUTO_PROMOTE_THRESHOLD'],
    0.7,
  );
  // Trigger T3 — durable auto-promotion: high-significance reference MK is
  // marked manuallyAuthored (always-surface durable tier). Default ON at 0.85;
  // set KG_DURABLE_AUTOPROMOTE=false to disable. Kinds default to ['reference']
  // inside promoteTurnIfSignificant.
  const durableAutoPromoteEnabled =
    process.env['KG_DURABLE_AUTOPROMOTE'] === undefined
      ? true
      : parseBooleanEnv(process.env['KG_DURABLE_AUTOPROMOTE']);
  const autoPromoteDurableMinSignificance = durableAutoPromoteEnabled
    ? parseNumberOrDefault(
        process.env['KG_DURABLE_AUTOPROMOTE_MIN_SIGNIFICANCE'],
        0.85,
      )
    : undefined;
  const graphPool = ctx.services.get<Pool>(GRAPH_POOL_SERVICE);
  const graphTenantId =
    process.env['GRAPH_TENANT_ID'] ??
    ctx.config.get<string>('graph_tenant_id') ??
    'default';

  // Cost telemetry: wire the usage recorder to the shared graph pool. The
  // orchestrator + sub-agent usage is captured inside streamMessageEvents;
  // this just ensures the recorder has a pool to flush to. Idempotent.
  if (graphPool) initUsageRecorder(graphPool);

  // #1098: teach the recorder to read turn attribution from the ambient turn
  // context, so a row picks up its turn_id/session without threading ids
  // through each call site. Only the orchestrator's own turn scope counts
  // (streaming iterations, model/persona routers, the extras hooks run inside
  // it); the placeholder scopes routes and adapters open around a turn read as
  // "no turn" → NULL — see `usageContextFromTurn`. NOT covered: the verifier
  // scorers run after the orchestrator's scope has closed, and the claude-cli
  // runtime never opens one (`CliChatAgent` passes its own ids explicitly).
  setUsageContextProvider(currentUsageContext);
  // Spec 2042 §5.10 — and the model gateway reads the same scope as the
  // agent turn every model call inside it belongs to.
  setAmbientExecutionContext(currentAgentTurnExecutionContext);

  // (LLM provider built above from the configured provider id.)

  // OB-77 (Palaia Phase 8) — Nudge-Pipeline. Publish a fresh in-memory
  // registry, then drain `nudgeProviders@1` (side-channel for plugins
  // that activate BEFORE the orchestrator and can't reach the registry
  // directly). Late-resolve `nudgeStateStore@1` so we tolerate KG-Provider
  // boots without a durable schema (in-memory KG → no store → no-op).
  const nudgeRegistry = new InMemoryNudgeRegistry();
  const disposeNudgeRegistry = ctx.services.provide(
    NUDGE_REGISTRY_SERVICE_NAME,
    nudgeRegistry,
  );
  const queuedNudgeProviders =
    ctx.services.get<readonly NudgeProvider[]>(NUDGE_PROVIDERS_SERVICE_NAME) ??
    [];
  for (const nudgeProvider of queuedNudgeProviders) {
    try {
      nudgeRegistry.register(nudgeProvider);
    } catch (err) {
      ctx.log(
        `[harness-orchestrator] failed to register queued nudge provider "${nudgeProvider.id}": ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  const nudgeStateStore = ctx.services.get<NudgeStateStore>(
    NUDGE_STATE_SERVICE_NAME,
  );
  ctx.log(
    `[harness-orchestrator] nudgeRegistry@1 published (stateStore=${nudgeStateStore ? 'on' : 'off'}, queuedProviders=${String(queuedNudgeProviders.length)})`,
  );

  // US3 — Orchestrator construction is the per-Agent factory
  // `buildOrchestratorForAgent`; invoked below, after the process-wide
  // ProcessMemory tool registration. main's main-line `new Orchestrator()`
  // call was replaced by the factory in US3; its new fields (autoPromote /
  // autoPromoteThreshold / graphPool / graphTenantId / excerptExtractor /
  // assistantIdentity) flow through via `OrchestratorDeps`.

  // OB-76: attach 4 ProcessMemory native tools via the nativeToolRegistry.
  // Full registration (handler + spec + promptDoc) — the
  // Orchestrator dispatcher routes automatically via
  // `this.nativeTools.get(name).handler` and the getTools() call picks
  // the spec live into the LLM-tool list. No orchestrator code touch.
  const disposeProcessMemoryTools: Array<() => void> = [];
  // Service-provider disposers, released on deactivate so a reactivate (e.g. a
  // provider switch via /admin/providers) can re-publish chatAgent@1 et al.
  // without a "duplicate provider" error. Without this, reactivating an already-
  // active orchestrator throws and leaves chat down.
  const disposeServices: Array<() => void> = [];
  if (processMemory) {
    disposeProcessMemoryTools.push(
      nativeToolRegistry.register(WRITE_PROCESS_TOOL_NAME, {
        handler: createWriteProcessHandler(processMemory),
        spec: writeProcessToolSpec,
        promptDoc: PROCESS_MEMORY_SYSTEM_PROMPT_DOC,
      }),
    );
    disposeProcessMemoryTools.push(
      nativeToolRegistry.register(EDIT_PROCESS_TOOL_NAME, {
        handler: createEditProcessHandler(processMemory),
        spec: editProcessToolSpec,
      }),
    );
    disposeProcessMemoryTools.push(
      nativeToolRegistry.register(QUERY_PROCESSES_TOOL_NAME, {
        handler: createQueryProcessesHandler(processMemory),
        spec: queryProcessesToolSpec,
      }),
    );
    disposeProcessMemoryTools.push(
      nativeToolRegistry.register(RUN_STORED_PROCESS_TOOL_NAME, {
        handler: createRunStoredProcessHandler(processMemory),
        spec: runStoredProcessToolSpec,
      }),
    );
    ctx.log(
      '[harness-orchestrator] processMemory@1 found — registered 4 native tools (write_process, edit_process, query_processes, run_stored_process)',
    );
  } else {
    ctx.log(
      '[harness-orchestrator] processMemory@1 not available — skipping 4 ProcessMemory tools',
    );
  }

  // #576 P2 — `execute` native tool: a shell command runner backed by a
  // durable per-scope sandbox (`@idaria/sandbox`). Off by default — same
  // honest-inert opt-in convention as the #575 audience floor and #580
  // command policy, and for the sharpest reason of all of them: this tool's
  // entire job is running arbitrary commands, so a deployment that hasn't
  // explicitly turned it on must not get it "for free" from a default.
  // `executeTool.ts`'s handler runs its OWN org-floor command-policy check
  // independently of the turn-context `commandPolicy` seam (see that
  // module's doc) — belt AND braces, not a replacement for the existing
  // `guardToolCommands` choke point in `orchestrator.ts`'s `dispatchTool`.
  //
  // Container ceilings for BOTH Docker paths below (execute + publish), read
  // once so they cannot drift: setup field > IDARIA_SANDBOX_* env > default
  // (see sandboxLimitsConfig.ts).
  const sandboxLimits = readSandboxResourceLimits((key) => ctx.config.get<unknown>(key));
  const sandboxLimitsSummary = describeSandboxResourceLimits(sandboxLimits);
  const logSandboxWarning = (msg: string): void => ctx.log(`[harness-orchestrator] ${msg}`);
  // #2320 — with the graph pool, both Docker paths record their scope
  // containers in `sandbox_registry` (migration 0044): last use for the
  // reaper and the admin view (`/admin/sandboxes`), which tears down idle or
  // single sandboxes. Without a pool there is no registry, as before.
  const sandboxRegistry = graphPool ? new PostgresSandboxRegistry(graphPool) : undefined;
  const disposeExecuteTool: Array<() => void> = [];
  const sandboxExecuteEnabled = ctx.config.get<boolean>('sandbox_execute_enabled') === true;
  if (sandboxExecuteEnabled) {
    const sandboxBackend = new DockerSandboxBackend({
      resourceLimits: sandboxLimits,
      log: logSandboxWarning,
      ...(sandboxRegistry ? { registry: sandboxRegistry } : {}),
    });
    // No `writeCapabilities` annotation: that contract is a `{dataClass,
    // operation}` pair for canvas inline-edit + idempotency dedupe of
    // STRUCTURED writes (an Odoo record, a Jira ticket) — `execute`'s
    // effects are arbitrary and untyped, so neither half of the contract
    // fits, and re-running the "same" shell command is not safely
    // deduplicable the way replaying a structured write is. Deliberately
    // absent, not an oversight.
    disposeExecuteTool.push(
      nativeToolRegistry.register(EXECUTE_TOOL_NAME, {
        handler: createExecuteHandler({ backend: sandboxBackend }),
        spec: executeToolSpec,
        promptDoc: EXECUTE_SYSTEM_PROMPT_DOC,
      }),
    );
    ctx.log(
      `[harness-orchestrator] sandbox_execute_enabled=true — registered execute native tool (Docker backend, ${sandboxLimitsSummary})`,
    );
  } else {
    ctx.log('[harness-orchestrator] sandbox_execute_enabled not set — skipping execute native tool');
  }

  // Issue #581 P2 — `publish`/`publish_rollback` native tools: turn a
  // directory in the scope sandbox into a running, immutably-versioned web
  // app. Same honest-inert opt-in convention as `execute` above, behind its
  // OWN flag (`sandbox_publish_enabled`, independent of
  // `sandbox_execute_enabled` — an operator may want one without the
  // other). `PublishStore` durability follows the shared graph pool when
  // one is configured; without it, versions are recorded in-memory only
  // (process-lifetime durability, same posture `InMemorySandboxRegistry`
  // documents for #576) — a deployment can still exercise the whole
  // publish/rollback loop with zero extra Postgres setup, just without
  // surviving a restart.
  //
  // #581 P3 — sharing. When `audienceGrants` (the same `GrantStore` #575
  // already publishes as a service — see `audienceGrants` above) is
  // configured, both handlers are wrapped with a grant check: the app's
  // OWNER (the scope that published its version 1) always passes, any
  // other scope needs a `publish:write:<appId>` grant. No `GrantStore`
  // configured ⇒ no sharing concept exists yet in this deployment, so the
  // raw P2 handlers run exactly as they did before P3 — never a behavior
  // change for a deployment that has not opted into grants at all.
  // `RoleSourceRegistryImpl` here is a fresh, empty registry (no role
  // sources registered): role-based publish grants therefore resolve to
  // nothing today — a known v1 gap, not a silent lie, since no role
  // source registry is published as a shared service ANYWHERE in this
  // codebase yet (`Orchestrator` builds its own private one the same way).
  // Direct grants (`grantToPrincipal`) work fully.
  const disposePublishTools: Array<() => void> = [];
  const sandboxPublishEnabled = ctx.config.get<boolean>('sandbox_publish_enabled') === true;
  if (sandboxPublishEnabled) {
    const publishSandboxBackend = new DockerSandboxBackend({
      resourceLimits: sandboxLimits,
      log: logSandboxWarning,
      ...(sandboxRegistry ? { registry: sandboxRegistry } : {}),
    });
    const publishRuntime = new DockerPublishRuntime({ resourceLimits: sandboxLimits });
    const publishStore: PublishStore = graphPool ? new PostgresPublishStore(graphPool) : new InMemoryPublishStore();
    const publishSharing = audienceGrants
      ? { grants: audienceGrants, roles: new RoleSourceRegistryImpl() }
      : undefined;
    const publishHandler = publishSharing
      ? createGrantCheckedPublishHandler({
          sandboxBackend: publishSandboxBackend,
          runtime: publishRuntime,
          store: publishStore,
          sharing: publishSharing,
        })
      : createPublishHandler({ sandboxBackend: publishSandboxBackend, runtime: publishRuntime, store: publishStore });
    const publishRollbackHandler = publishSharing
      ? createGrantCheckedPublishRollbackHandler({ store: publishStore, sharing: publishSharing })
      : createPublishRollbackHandler({ store: publishStore });
    disposePublishTools.push(
      nativeToolRegistry.register(PUBLISH_TOOL_NAME, {
        handler: publishHandler,
        spec: publishToolSpec,
        promptDoc: PUBLISH_SYSTEM_PROMPT_DOC,
      }),
    );
    disposePublishTools.push(
      nativeToolRegistry.register(PUBLISH_ROLLBACK_TOOL_NAME, {
        handler: publishRollbackHandler,
        spec: publishRollbackToolSpec,
        promptDoc: PUBLISH_ROLLBACK_SYSTEM_PROMPT_DOC,
      }),
    );
    ctx.log(
      `[harness-orchestrator] sandbox_publish_enabled=true — registered publish/publish_rollback native tools (${graphPool ? 'Postgres' : 'in-memory'} store, sharing ${publishSharing ? 'ON' : 'off (no GrantStore configured)'}, ${sandboxLimitsSummary})`,
    );
  } else {
    ctx.log('[harness-orchestrator] sandbox_publish_enabled not set — skipping publish/publish_rollback native tools');
  }

  // #1082 — ONE tally for every SessionLogger this plugin builds (the
  // per-call transcription loggers below and every Agent's logger via
  // `orchestratorDeps`), published as `RUN_TRACE_STATS_SERVICE` so the
  // operator route can read it.
  const runTraceStats = new RunTraceOutcomeStats();

  // #584 WS I — `transcribe_recording` native tool: batch ingestion of
  // recorded audio through the `transcription@1` capability. Registered
  // UNCONDITIONALLY with a late-bound service getter: the transcription
  // provider is an operator-installed plugin that may (de)activate any time
  // after this activate ran, so availability is decided per dispatch — an
  // install without a provider gets a clear, model-readable error string,
  // the same graceful-degrade posture read_attachment takes for a missing
  // byte store. The per-call SessionLogger factory keys the KG partition on
  // the CURRENT turn's agent slug (same qualification chat turns get); the
  // markdown transcript path is shared, exactly like `buildOrchestrator`'s
  // logger (decision A3a).
  const transcribeRecordingTool = new TranscribeRecordingTool({
    reader: attachmentReader,
    getTranscription: (): TranscriptionService | undefined =>
      ctx.services.get<TranscriptionService>(TRANSCRIPTION_SERVICE_NAME),
    getProviderState: () =>
      ctx.services.getOptional<() => TranscriptionProviderState>(
        TRANSCRIPTION_PROVIDER_STATE_SERVICE,
      )?.(),
    makeSessionLogger: (agentSlug): SessionLogger =>
      new SessionLogger(memoryStore, knowledgeGraph, undefined, agentSlug, runTraceStats),
  });
  const disposeTranscribeTool = nativeToolRegistry.register(
    TRANSCRIBE_RECORDING_TOOL_NAME,
    {
      handler: (input): Promise<string> => transcribeRecordingTool.handle(input),
      spec: transcribeRecordingToolSpec,
      // #1976 — offered only on a turn that can carry an uploaded recording.
      isAvailable: turnMayCarryUploads,
    },
  );
  ctx.log(
    '[harness-orchestrator] registered transcribe_recording native tool (transcription@1 resolved per dispatch)',
  );

  // US3 — per-Agent Orchestrator construction. The orchestrator plugin
  // builds the single "default" Agent; the multi-orchestrator registry
  // (US4) calls the same factory once per configured Agent against the
  // same `deps`.
  const orchestratorDeps: OrchestratorDeps = {
    // ADR-0300 / #2324 — published by the kernel inside its database block,
    // after this plugin activated: resolved per turn.
    identityDirectory: () => ctx.services.getOptional<TurnIdentityDirectory>(TURN_IDENTITY_DIRECTORY_SERVICE),
    provider,
    // #1033 W3 — the policy's other providers resolve through the same pool.
    providerPool,
    knowledgeGraph,
    memoryStore,
    entityRefBus,
    nativeToolRegistry,
    nudgeRegistry,
    responseGuard: responseGuardGetter,
    privacyGuard: privacyGuardGetter,
    turnReceiptStore: turnReceiptStoreGetter,
    ...(pluginConfigGet ? { pluginConfigGet } : {}),
    ...(isPluginToolsReady ? { isPluginToolsReady } : {}),
    // The deterministic fast path (@idaria/fast-path) — resolved PER TURN: an
    // optional plugin service that may activate after this plugin, or never.
    fastPath: () => ctx.services.getOptional<FastPathTriagePort>(FAST_PATH_SERVICE_NAME),
    ...(turnOwnerGuard ? { turnOwnerGuard } : {}),
    ...(cliBinaryResolver
      ? { resolveCliBinary: (): string => cliBinaryResolver(DEFAULT_CLI_BINARY) }
      : {}),
    // #1018 — resolved PER CALL (optional service, provided by the kernel from
    // inside its database block, possibly after this plugin activated).
    chatPeerAgents: async () =>
      (await ctx.services.getOptional<ChatPeerAgentsProvider>(CHAT_PEER_AGENTS_SERVICE)?.()) ?? [],
    // #2316 (ADR-0279) — resolved PER TURN (provided with the routines store,
    // after this plugin may have activated). Absent: no block.
    conversationContext: async (sessionScope, agentSlug) =>
      ctx.services.getOptional<ConversationContextLookup>(CONVERSATION_CONTEXT_SERVICE)?.(sessionScope, agentSlug),
    // #2043 — resolved PER TURN for the same reason. Absent (older kernel):
    // no conversation is engine-driven and no engine is usable.
    isEngineDrivenConversation: (agentSlug, channelType, conversationId) =>
      ctx.services
        .getOptional<FacilitatorRuntimeLookup>(FACILITATOR_CONVERSATIONS_SERVICE)
        ?.isEngineDriven(agentSlug, channelType, conversationId) ?? false,
    isFacilitationEngineUsable: (agentSlug) =>
      ctx.services
        .getOptional<FacilitatorRuntimeLookup>(FACILITATOR_CONVERSATIONS_SERVICE)
        ?.isEngineUsable(agentSlug) ?? false,
    facilitatorOwnPostCount: (agentSlug, channelType, conversationId) =>
      ctx.services
        .getOptional<FacilitatorRuntimeLookup>(FACILITATOR_CONVERSATIONS_SERVICE)
        ?.ownPostCount?.(agentSlug, channelType, conversationId) ?? 0,
    // #2089 — a participant's private message to a facilitator.
    facilitatorPrivateTurn: async (agentSlug, message) =>
      ctx.services
        .getOptional<FacilitatorRuntimeLookup>(FACILITATOR_CONVERSATIONS_SERVICE)
        ?.privateTurn?.(agentSlug, message),
    // #2089 — a mention in a conversation where a process listens for them.
    // #2089 — and a link request in a conversation no process reads yet: a
    // fixed answer may come back.
    facilitatorAddressedTurn: async (agentSlug, message) => {
      const taken = await ctx.services
        .getOptional<FacilitatorRuntimeLookup>(FACILITATOR_CONVERSATIONS_SERVICE)
        ?.addressedTurn?.(agentSlug, message);
      return typeof taken === 'object' && taken !== null ? taken : taken === true;
    },
    ...(contextRetriever ? { contextRetriever } : {}),
    ...(sessionBriefing ? { sessionBriefing } : {}),
    ...(factExtractor ? { factExtractor } : {}),
    ...(excerptExtractor ? { excerptExtractor } : {}),
    embeddingClient: resolveEmbeddingClient,
    ...(microsoft365 ? { microsoft365 } : {}),
    ...(verifierBundle ? { verifierBundle } : {}),
    ...(nudgeStateStore ? { nudgeStateStore } : {}),
    ...(processMemory ? { processMemory } : {}),
    autoPromote,
    autoPromoteThreshold,
    ...(autoPromoteDurableMinSignificance !== undefined
      ? { autoPromoteDurableMinSignificance }
      : {}),
    ...(graphPool ? { graphPool } : {}),
    graphTenantId,
    ...(assistantIdentity ? { assistantIdentity } : {}),
    ...(answerVerbosity ? { answerVerbosity } : {}),
    ...(answerLanguage ? { answerLanguage } : {}),
    ...(aiDisclosure ? { aiDisclosure } : {}),
    // #579 — org security posture (org floor + optional scope tighten + mode +
    // screen URL). Undefined → the orchestrator's shipping default (`auto`).
    ...(securityPosture ? { securityPosture } : {}),
    // #575 — the audience floor's grant store, published by the kernel only
    // when the operator enabled the floor. Absent is the normal case and means
    // the guards stay inert; see `OrchestratorDeps.audienceGrants`.
    ...(audienceGrants ? { audienceGrants } : {}),
    ...(consultation ? { consultation } : {}),
    ...(discretion ? { discretion } : {}),
    // #644 — one fold-dedup store for the whole process, shared by every Agent
    // the registry builds: a per-instance store would re-fold the marking into
    // a live conversation whenever an unrelated config tweak rebuilt the Agent.
    aiDisclosureSeenStore: new InMemoryDisclosureSeenStore(),
    // #2087 — likewise one marker store: a speaker change is only visible to a
    // store that sees every agent of the conversation.
    aiDisclosureMarkerStore: new InMemoryDisclosureMarkerStore(),
    ...(turnHookRegistry ? { turnHookRegistry } : {}),
    runTraceStats,
    // W2-1 (#544) — the SAME store instance the kernel's `McpManager` parks
    // into, plus the replayer the kernel registered once it had a manager and a
    // server registry. Unconditional store (empty until something parks);
    // `buildOrchestrator` only enables the path when BOTH are present, so a
    // deployment without the kernel wiring stays fully inert.
    pendingMcpInput: sharedPendingMcpInputStore(),
    ...(sharedMcpInputReplayer()
      ? { mcpInputReplay: sharedMcpInputReplayer()! }
      : {}),
    attachmentReader,
  };
  // Per-turn Sonnet/Opus routing (opt-in). When `orchestrator_model_routing`
  // is true, a Haiku classifier picks the model per turn: simple → Sonnet,
  // complex → Opus. Models default to the existing orchestrator/sub-agent/
  // classifier config so it works out of the box once the flag is set.
  //
  // Provider-gated: per-turn routing assumes a single provider serving the
  // Claude model family (its defaults/fallbacks are claude-* ids). It is only
  // valid for Anthropic — under any other provider the one configured provider
  // would receive Claude model ids. Cross-provider per-turn routing is future
  // work; until then routing is suppressed for non-Anthropic providers.
  const modelRoutingEnabled =
    providerId === 'anthropic' &&
    readBooleanSetting(ctx.config.get<unknown>('orchestrator_model_routing'));
  // Each routing slot is a REF resolved like `orchestrator_model` above; the
  // defaults are class refs so they follow the live catalog. A slot that
  // cannot be resolved for the active provider falls back to the main model.
  const resolveSlot = (ref: string | undefined, fallbackRef: string): string =>
    resolveConfiguredModel(ref, providerId) ??
    resolveConfiguredModel(fallbackRef, providerId) ??
    model;
  const modelRouting = modelRoutingEnabled
    ? {
        classifierModel: resolveSlot(
          ctx.config.get<string>('model_routing_classifier_model') ??
            ctx.config.get<string>('topic_classifier_model'),
          'class:fast',
        ),
        simpleModel: resolveSlot(
          ctx.config.get<string>('model_routing_simple_model') ??
            ctx.config.get<string>('sub_agent_model'),
          'class:balanced',
        ),
        complexModel: resolveSlot(
          ctx.config.get<string>('model_routing_complex_model'),
          model,
        ),
      }
    : undefined;
  if (modelRouting) {
    console.log(
      `[harness-orchestrator] per-turn model routing ON (classifier=${modelRouting.classifierModel}, simple=${modelRouting.simpleModel}, complex=${modelRouting.complexModel})`,
    );
  }

  const built = buildOrchestratorForAgent(
    {
      agentId: 'default',
      // ADR-0365 — without a registry this bundle is the instance default and
      // holds the base modules only; with one it runs no turn.
      baseModulesOnly: true,
      model,
      ...(modelRouting ? { modelRouting } : {}),
      maxTokens,
      maxToolIterations: maxIterations,
      ...(maxTurnSeconds > 0 ? { maxTurnSeconds } : {}),
      ...(cliTurnSeconds > 0 ? { cliTurnSeconds } : {}),
      ...(loopRepeatSoft > 0 ? { loopRepeatSoft } : {}),
      ...(loopRepeatHard > 0 ? { loopRepeatHard } : {}),
    },
    orchestratorDeps,
  );
  // #1598 — the published `chatAgent@1` is the shared entry point for every
  // consumer without an orchestrator of its own (canvas, channel plugins'
  // `defaultOrchestrator`, the shared dispatcher path). The bundle built above
  // carries no per-Agent plugin grants — it holds every plugin's tools — so it
  // only answers turns while there is no registry (Postgres-less boot, where it
  // IS the deployment's orchestrator). Once the registry runs, a turn goes to
  // the standard (fallback) orchestrator, which has grants; with no standard
  // orchestrator set, the turn is refused. `raw` and the stores stay the
  // legacy bundle's: sub-agents attach to it and nothing there runs a turn.
  let registry: OrchestratorRegistry | undefined;
  const scopedAgent = createScopedChatAgent(built.bundle.agent, () => registry);
  disposeServices.push(
    ctx.services.provide(CHAT_AGENT_SERVICE, { ...built.bundle, agent: scopedAgent }),
  );
  disposeServices.push(ctx.services.provide(RUN_TRACE_STATS_SERVICE, runTraceStats));

  // US4 — multi-orchestrator registry. Optional: only when a Postgres pool
  // is available (test/in-memory boots skip it). The registry runs its own
  // migration, loads the config snapshot, and publishes itself as
  // `orchestratorRegistry@1` for US7 (channel routing) and US9 (operator UI).
  // The legacy `chatAgent@1` keeps serving the default boot path — the
  // registry sits alongside it. `graphPool` is already late-resolved at
  // the top of activate() (merged from main 2026-05-26).
  let reloadBus: ReloadBus | undefined;
  if (graphPool) {
    try {
      // #796 — SECOND PASS, not the owner. `middleware/migrations/` is core's
      // directory and core now applies it at boot, before any plugin
      // activates and regardless of whether a provider key exists. This call
      // used to be its only production trigger, which made core's schema a
      // side effect of an LLM key being configured.
      //
      // It stays because it costs one SELECT against a current ledger (the
      // migrator takes no lock when nothing is pending) and it keeps this
      // plugin working when it is activated outside core's boot path — an
      // embedding host, a fixture harness. It must never be the only caller
      // again.
      await runMultiOrchestratorMigrations(graphPool, (m) =>
        ctx.log(`[harness-orchestrator] ${m}`),
      );
      const pluginLookup = ctx.services.get<PluginCapabilityLookup>(
        PLUGIN_CAPABILITIES_SERVICE,
      );
      const store = new ConfigStore(graphPool);
      // US9 / T037 — publish the configStore so the operator REST router
      // can perform writes without re-instantiating its own store
      // (singleton; cheaper than reconnecting, and write events flow
      // through the same trigger → reload-bus pipeline).
      disposeServices.push(ctx.services.provide(CONFIG_STORE_SERVICE, store));

      // SEAM (M3-followup): the `claude-cli` -> CliChatAgent swap lives in
      // buildOrchestratorForAgent (buildOrchestrator.ts), which both the
      // default `chatAgent@1` path and the US4 registry call via buildForAgent.
      // Registry-managed Agents are CLI-backed too; the remaining follow-up is
      // exposing sub-agent/kernel tools to the CLI dispatch (`domainTools: []`).
      registry = new OrchestratorRegistry(store, orchestratorDeps, {
        defaultRuntimeConfig: {
          model,
          ...(modelRouting ? { modelRouting } : {}),
          maxTokens,
          maxToolIterations: maxIterations,
          ...(maxTurnSeconds > 0 ? { maxTurnSeconds } : {}),
          ...(cliTurnSeconds > 0 ? { cliTurnSeconds } : {}),
          ...(loopRepeatSoft > 0 ? { loopRepeatSoft } : {}),
          ...(loopRepeatHard > 0 ? { loopRepeatHard } : {}),
          // #2042 — the registry runs only with a database, where the kernel
          // publishes `humanNames@1`; not published = unknown, so the turn
          // exempts no own name (fail safe).
          humanNames: kernelHumanNames(ctx.services),
        },
        ...(pluginLookup ? { pluginLookup } : {}),
        log: (msg, fields) =>
          ctx.log(
            `[harness-orchestrator] ${msg}${fields ? ' ' + JSON.stringify(fields) : ''}`,
          ),
      });
      await registry.start();
      disposeServices.push(
        ctx.services.provide(ORCHESTRATOR_REGISTRY_SERVICE, registry),
      );
      ctx.log(
        `[harness-orchestrator] orchestratorRegistry@1 published (agents=${String(registry.size())})`,
      );

      // US7 / T028 — publish the channel resolver so channel plugins can
      // route inbound webhooks per-binding. Opt-in: the legacy
      // `chatAgent@1` keeps serving anything that does not consume it.
      // #2055 — the resolver's ChatAgent handles `/agent` in every channel.
      const routedRegistry = registry;
      const resolver = new ChannelResolver({
        registry,
        selection: new KernelAgentSelectionService({ registry: routedRegistry, tables: store.routing }),
        log: (msg, fields) =>
          ctx.log(
            `[harness-orchestrator] ${msg}${fields ? ' ' + JSON.stringify(fields) : ''}`,
          ),
      });
      disposeServices.push(
        ctx.services.provide(CHANNEL_RESOLVER_SERVICE, resolver),
      );
      ctx.log('[harness-orchestrator] channelResolver@1 published');

      // US5 / T021 — LISTEN/NOTIFY hot-reload bus. Bound to the same pool
      // so the bus reserves one connection from the kg pool for the LISTEN
      // lifetime; no second connection string needed. Periodic reconcile
      // is the fallback for a dropped LISTEN connection (D3).
      reloadBus = new ReloadBus({
        pool: graphPool,
        reload: () => registry!.reload(),
        log: (msg, fields) =>
          ctx.log(
            `[harness-orchestrator] ${msg}${fields ? ' ' + JSON.stringify(fields) : ''}`,
          ),
      });
      await reloadBus.start();
    } catch (err) {
      ctx.log(
        `[harness-orchestrator] orchestratorRegistry NOT published — ${(err as Error).message}`,
      );
    }
  } else {
    ctx.log(
      '[harness-orchestrator] orchestratorRegistry SKIPPED — no graphPool (set DATABASE_URL to enable multi-orchestrator runtime)',
    );
  }

  ctx.log(
    `[harness-orchestrator] chatAgent@1 published (model=${model}, maxTokens=${String(maxTokens)}, maxIter=${String(maxIterations)}, verifier=${verifierBundle ? 'on' : 'off'}, calendar=${microsoft365 ? 'on' : 'off'}, contextRetriever=${contextRetriever ? 'on' : 'off'}, factExtractor=${factExtractor ? 'on' : 'off'}, palaiaExcerpt=${excerptExtractor ? 'on' : 'off'}, autoPromote=${autoPromote ? `on@${autoPromoteThreshold.toFixed(2)}` : 'off'}, durableAutoPromote=${autoPromoteDurableMinSignificance !== undefined ? `on@${autoPromoteDurableMinSignificance.toFixed(2)}` : 'off'}, embeddingClient=live, now ${resolveEmbeddingClient() ? 'on' : 'off'}, responseGuard=late-bound)`,
  );

  return {
    async close(): Promise<void> {
      ctx.log('[harness-orchestrator] deactivating');
      if (reloadBus) {
        try {
          await reloadBus.stop();
        } catch {
          // best-effort
        }
      }
      try {
        disposeNudgeRegistry();
      } catch {
        // best-effort
      }
      // #648 — released like every other published service, so a reactivate
      // (the path a disclosure config change takes) can re-publish the posture
      // instead of failing with "duplicate provider".
      try {
        disposeDisclosurePosture();
      } catch {
        // best-effort
      }
      for (const dispose of disposeProcessMemoryTools) {
        try {
          dispose();
        } catch {
          // best-effort
        }
      }
      for (const dispose of disposeExecuteTool) {
        try {
          dispose();
        } catch {
          // best-effort
        }
      }
      for (const dispose of disposePublishTools) {
        try {
          dispose();
        } catch {
          // best-effort
        }
      }
      try {
        disposeTranscribeTool();
      } catch {
        // best-effort
      }
      // Release published services (chatAgent@1, orchestratorRegistry@1,
      // configStore, channelResolver) so a subsequent reactivate can re-publish
      // them — otherwise the provider switch fails with "duplicate provider".
      for (const dispose of disposeServices) {
        try {
          dispose();
        } catch {
          // best-effort
        }
      }
    },
  };
}
