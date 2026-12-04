import { admitModelCall, ModelCallRefusedError } from '@idaria/llm-provider';
import { modelCallHaltFor } from '@idaria/usage-telemetry';
import { replayUserLine } from './recordingTranscript.js';

import { assertCliProfileClean } from './cliProfile.js';
import { ToolOutputHold } from './toolOutputHold.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { spawn as nodeSpawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import type { Contribution } from '@idaria/plugin-api';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  AiDisclosure,
  ChatAgent,
  ChatTurnInput,
  ChatStreamEvent,
  ChatStreamObserver,
  DiagramAttachment,
  FollowUpOption,
  OutgoingFileAttachment,
  PendingUserChoice,
  SemanticAnswer,
} from '@idaria/channel-sdk';
import { stripKnownAiDisclosureLines, toSemanticAnswer } from '@idaria/channel-sdk';
import type {
  DispatchableToolSpec,
  ToolDispatchService,
} from './toolDispatchService.js';
import type { PendingSlotCard } from './tools/findFreeSlotsTool.js';
import { noteLiveTurnEvent } from './liveTurns.js';
import { LoopbackMcpServer } from './loopbackMcpServer.js';
import {
  turnMemoryDispatch,
  withCliMemoryTool,
  type CliTurnMemory,
  type LoopbackDispatch,
} from './cliMemoryTool.js';
import {
  CliToolTrace,
  type CliCompletedTurn,
  type CliRecalledContext,
  type CliTurnRecord,
} from './cliTurnRecord.js';
// Aliased: `turnContext` is already a parameter name inside this module
// (the caller's captured async context), and the store is a different thing.
import { buildToolCallContext, runWithToolCallContext } from './toolCallContext.js';
import {
  buildDateHeader,
  resolveTurnTimeZone,
  turnClock,
  turnContext as turnContextStore,
  type TurnClock,
  type TurnContextValue,
} from './turnContext.js';
import { failedContributionsField } from './consultation/consultTool.js';
import { createDiscretionTurnState } from './discretion/turnLabels.js';
import { UNKNOWN_READERS, unionLabels } from './discretion/labels.js';
import type { PrivacyTurnHandle } from './privacyHandle.js';
import {
  StreamSurrogateRestorer,
  type CliPrivacyReceiptFields,
  type CliReleasedAnswer,
  type CliTurnPrivacy,
} from './cliTurnPrivacy.js';
import { isPrivacyForceGuarded } from './privacyPolicy.js';
import type { LoopbackMcpServerHandle } from './loopbackMcpServer.js';
import { CLI_CHAT_USAGE_SOURCE, normalizeUsage, recordUsage } from '@idaria/usage-telemetry';
import { TOOLS_OFF_DIRECTIVE, UNATTENDED_DIRECTIVE, UNATTENDED_DROPPED_TOOLS, isToolsOffTurn, isUnattendedTurn } from './toolsOffTurn.js';
import { fastLaneCliHint } from './fastLaneHandoff.js';
import {
  CALLER_PRIVACY_SUB_AGENT_DIRECTIVE,
  callerPrivacyTools,
  withCallerPrivacyDispatch,
} from './cliCallerPrivacy.js';
import { REPLAYED_ANSWER_MASKED_NOTE } from './replayedAnswerNote.js';
import {
  IDARIA_MCP_SERVER_NAME,
  IDARIA_MCP_TOOL_PREFIX,
  buildCliToolGateArgv,
  buildGatedCliEnv,
  classifyUnknownOptionFailure,
  resolveCliVersion,
} from './cliSpawnGate.js';

/**
 * The binary the CLI chat path spawns, and the name the kernel's
 * `resolveCliBin` is asked to resolve (#1085). Exported so `plugin.ts` asks
 * for THIS name rather than repeating the literal — the duplicate-constant
 * habit is what split the resolution rule in the first place.
 */
export const DEFAULT_CLI_BINARY = 'claude';
const DEFAULT_MODEL = 'sonnet';
/**
 * OM-104 — the wall-clock budget of one CLI-owned turn. It used to be a
 * hard-coded 120 s with no way to raise it, while a single call to idaria's
 * own `query_seo_analyst` sub-agent takes 69–75 s: two of those and the turn
 * was guaranteed dead, on an agent loop configured for up to 100 iterations.
 * 10 minutes is a budget the platform's own tools fit into; the idle timeout
 * below still catches a CLI that stopped producing output.
 */
const DEFAULT_SPAWN_TIMEOUT_MS = 600_000;
const DEFAULT_IDLE_TIMEOUT_MS = 60_000;
/** Environment override for {@link DEFAULT_SPAWN_TIMEOUT_MS}, in milliseconds. */
export const CLI_SPAWN_TIMEOUT_ENV_KEY = 'IDARIA_CLI_SPAWN_TIMEOUT_MS';

/**
 * The turn timeout to use: an explicit dependency wins, then a positive
 * integer in {@link CLI_SPAWN_TIMEOUT_ENV_KEY}, then the default. Anything
 * else in the variable (empty, `0`, `abc`) is ignored rather than turned
 * into a zero-second budget.
 */
export function resolveCliSpawnTimeoutMs(
  explicit: number | undefined,
  env: NodeJS.ProcessEnv = process.env,
): number {
  if (explicit !== undefined) {
    return explicit;
  }

  const raw = env[CLI_SPAWN_TIMEOUT_ENV_KEY];
  const parsed = raw === undefined ? Number.NaN : Number.parseInt(raw, 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : DEFAULT_SPAWN_TIMEOUT_MS;
}

/**
 * OM-94 — the sink for the three facts a failed turn used to keep to itself:
 * that a CLI was spawned (argv shape, never the prompt), how it exited, and
 * the first line it wrote to stderr. The reporter attached the log file the
 * update dialog asks for, and it contained none of them.
 */
export interface CliSpawnLogger {
  info(message: string, meta?: Readonly<Record<string, unknown>>): void;
  warn(message: string, meta?: Readonly<Record<string, unknown>>): void;
}

const consoleSpawnLogger: CliSpawnLogger = {
  info: (message, meta) =>
    console.info(`[cli-chat-agent] ${message}${meta ? ` ${JSON.stringify(meta)}` : ''}`),
  warn: (message, meta) =>
    console.warn(`[cli-chat-agent] ${message}${meta ? ` ${JSON.stringify(meta)}` : ''}`),
};

/** First non-empty stderr line, for a log entry that stays one line. */
function firstLine(text: string): string | undefined {
  return text
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line.length > 0);
}
const FORCE_KILL_DELAY_MS = 2_000;
const DEFAULT_MAX_CONCURRENT_TURNS = 3;

const EMPTY_USAGE: CliUsage = {
  inputTokens: 0,
  outputTokens: 0,
  cacheReadInputTokens: 0,
  cacheCreationInputTokens: 0,
  cacheCreation1hInputTokens: 0,
  costUsd: 0,
  numTurns: 0,
};

/**
 * The spawn gate now lives in `cliSpawnGate.ts` so both CLI spawn sites share
 * one definition (#1007). Re-exported here because `@idaria/orchestrator`
 * consumers and the platform's `scrubbedEnv()` already import these names
 * from this module.
 */
export {
  CLI_BUILTIN_TOOL_DENYLIST,
  CLI_ENV_ALLOWLIST_KEYS,
  CLI_ENV_SCRUB_KEYS,
  IDARIA_MCP_TOOL_PREFIX,
  buildCliToolGateArgv,
  buildGatedCliEnv,
} from './cliSpawnGate.js';

/**
 * OM-83 (#992) — the runtime context every CLI-backed turn carries in its
 * system prompt. Appended AFTER the caller's persona so identity stays with
 * idaria's text; it exists because `--system-prompt` drops the CLI's default
 * prompt entirely (intended: the CLI's self-description made the model believe
 * it was "Claude Code in the middleware repo" and route users out of idaria),
 * so the model has to be told here what runtime it is in and which tools it has.
 */
const CLI_RUNTIME_CONTEXT = [
  'You are running inside idaria, an enterprise agent platform, as the assistant of an idaria chat channel.',
  'You are not Claude Code and you are not in a terminal, repository or IDE; the person you talk to is already inside idaria.',
  `Your only tools are the idaria tools served over MCP (names starting with ${IDARIA_MCP_TOOL_PREFIX}).`,
  'You have no shell, file, web or scheduling tools of your own; never claim to run commands or to act in another system.',
].join(' ');

const DEFAULT_CLI_SYSTEM_PROMPT = 'You are a helpful, precise assistant.';

/**
 * Issue #1102 — the kernel-native capabilities that DON'T exist on the CLI
 * provider unless they are advertised over the loopback MCP server this turn.
 *
 * On the subscription-CLI path a kernel native that carries neither a spec nor
 * a handler never reaches the CLI (see `toolDispatchService.listDispatchable
 * ToolSpecs`), so the model is offered no tool AND no hint that the tool is
 * missing — and it answers as if the action had happened ("Gespeichert!" with
 * `tools=0`). This table drives an honesty sentence that names exactly the
 * capabilities the model does NOT have, keyed on the tool's wire name so the
 * sentence shrinks automatically as Stage 2 advertises more of them: a tool in
 * the advertised set is truthfully present and is dropped from the list.
 *
 * The phrases are infinitive so they slot into "you cannot <phrase>".
 */
const KERNEL_NATIVE_CAPABILITY_PHRASES: ReadonlyArray<
  readonly [toolName: string, phrase: string]
> = [
  ['memory', 'remember facts across turns (long-term memory)'],
  ['query_knowledge_graph', 'look things up in the knowledge graph'],
  ['ask_user_choice', 'offer interactive choice buttons'],
  ['suggest_follow_ups', 'offer follow-up suggestion buttons'],
  ['find_free_slots', 'check calendar availability'],
  ['book_meeting', 'book calendar meetings'],
  ['get_chat_participants', 'list the participants of this chat'],
];

/**
 * The capability phrases for every kernel-native tool NOT in `advertisedTool
 * Names`. Returns `[]` once all of them are advertised, which is the honest
 * end-state after Stage 2 parity (bar `get_chat_participants`, which stays
 * channel-bound). Names are compared verbatim — the advertised specs carry the
 * un-prefixed wire name (`ask_user_choice`, not `mcp__idaria__ask_user_choice`).
 */
export function absentKernelCapabilities(
  advertisedToolNames: Iterable<string>,
): string[] {
  const advertised = new Set(advertisedToolNames);
  return KERNEL_NATIVE_CAPABILITY_PHRASES.filter(
    ([name]) => !advertised.has(name),
  ).map(([, phrase]) => phrase);
}

/** Joins phrases into an English list: "a", "a and b", "a, b or c". */
function joinPhrases(phrases: readonly string[]): string {
  if (phrases.length <= 1) return phrases[0] ?? '';
  return `${phrases.slice(0, -1).join(', ')} or ${phrases[phrases.length - 1]}`;
}

/**
 * Issue #1087 — what to say when this turn was composed WITHOUT the chat's
 * earlier turns (no tail supplier wired, a scope the supplier cannot read, a
 * failed read, or a replay dropped because masking was blocked).
 *
 * The reported symptom was not only the missing memory: asked to summarize the
 * conversation, the model asserted that none had taken place ("dies ist Ihre
 * erste Nachricht an mich in diesem Chat"), which reads to a user like data
 * loss rather than a wiring gap. The model cannot distinguish "no history
 * exists" from "no history was handed to me" — so it has to be told which of
 * the two this turn is. Deliberately NOT emitted when the tail was read
 * successfully and came back empty: that IS a genuine first turn.
 */
/**
 * #1391 — heads the graph recall in the composed prompt. Same trust rules the
 * in-process prompt gives its prior-context block (`buildSystemBlocks`): the
 * chat's own latest turns are the agent's replies, everything from other
 * chats is a hypothesis.
 */
const RECALLED_CONTEXT_HEADING =
  'Context recalled from earlier conversations (idaria knowledge graph). ' +
  'Turns listed as the latest turns of this chat are your own earlier replies; ' +
  'build on them. Entities and similar turns from other chats are a working ' +
  'hypothesis: check concrete figures with a tool before relying on them.';

const NO_HISTORY_NOTE =
  'You were given no transcript of earlier turns in this chat, even if earlier ' +
  'turns exist. If the user refers to something said before, say plainly that ' +
  'the earlier messages were not provided to you for this turn; never claim ' +
  'that no conversation has taken place.';

/**
 * Compose the `--system-prompt` value: the caller's persona (or a neutral
 * default when none is configured), the idaria runtime context, an honesty
 * sentence naming the kernel-native capabilities that are absent this turn
 * (#1102), and — when this turn carries no conversation history (#1087) — the
 * note that says so instead of letting the model deny the conversation.
 */
export function composeCliSystemPrompt(
  persona: string | undefined,
  absentCapabilities?: readonly string[],
  options?: {
    readonly conversationHistoryAvailable?: boolean;
    /** #1102 — the memory rules of a turn that has the `memory` tool. */
    readonly memoryInstructions?: string;
  },
): string {
  const base = typeof persona === 'string' && persona.trim().length > 0
    ? persona.trimEnd()
    : DEFAULT_CLI_SYSTEM_PROMPT;
  const sections = [base, CLI_RUNTIME_CONTEXT];
  if (absentCapabilities !== undefined && absentCapabilities.length > 0) {
    sections.push(
      `In this mode you cannot ${joinPhrases(absentCapabilities)}. ` +
        'If the user asks for one of these, say plainly that it is not available ' +
        'in this mode; never claim to have done it.',
    );
  }
  if (options?.conversationHistoryAvailable === false) {
    sections.push(NO_HISTORY_NOTE);
  }
  const memoryInstructions = options?.memoryInstructions?.trim();
  if (memoryInstructions !== undefined && memoryInstructions.length > 0) {
    sections.push(memoryInstructions);
  }
  return sections.join('\n\n');
}

/**
 * Per-replayed-turn size budget, mirroring the in-process verbatim tail
 * (`contextRetriever.ts`: 600 chars per question, 1200 per answer). The turn
 * COUNT alone is not a budget — one long answer (a table, a document, a code
 * listing) would otherwise be prepended in full to every prompt for the length
 * of the replay window, inflating cost and eventually overflowing the model's
 * context.
 */
const REPLAY_USER_MAX_CHARS = 600;
const REPLAY_ASSISTANT_MAX_CHARS = 1200;

function truncateReplay(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/**
 * Neutralize forged turn boundaries in replayed content.
 *
 * The composed prompt separates turns by lines that START with `User:` /
 * `Assistant:` / `System Hint:`, and replayed turns are persisted chat content
 * — a user who pastes a transcript (or writes such a line deliberately) would
 * otherwise inject fabricated turns into the one region of the prompt the model
 * reads as established history. A single leading space keeps the text readable
 * while the line stops being a boundary.
 */
function neutralizeRoleMarkers(text: string): string {
  return text.replace(/^(User|Assistant|System Hint):/gm, ' $1:');
}

/**
 * Mask one replayed span through the turn's privacy handle. Returns the text
 * unchanged when the provider is disabled, and `undefined` when the provider
 * BLOCKED it — the caller then drops the whole replay (see `maskHistory`).
 * Mirrors `maskPromptForWire` in `orchestrator.ts`, minus the throw: a blocked
 * history is a degraded turn here, not a failed one.
 */
async function maskReplayedText(
  privacy: PrivacyTurnHandle,
  text: string,
): Promise<string | undefined> {
  // #1541 — replayed history is earlier context, not the user's message.
  const result = await privacy.maskUserPrompt(text, { origin: 'context' });
  if (result.outcome === 'blocked') return undefined;
  return result.outcome === 'masked' ? result.maskedText : text;
}

/**
 * ADR-0095 — a replayed ANSWER is masked whatever `mask_user_prompt` says:
 * after a rendered turn it carries real values the model never saw. A handle
 * without `maskReplayedAnswer` falls back to {@link maskReplayedText}.
 */
async function maskReplayedAnswerText(
  privacy: PrivacyTurnHandle,
  text: string,
): Promise<string | undefined> {
  if (privacy.maskReplayedAnswer === undefined) return maskReplayedText(privacy, text);
  const result = await privacy.maskReplayedAnswer(text);
  if (result.outcome === 'blocked') return undefined;
  return result.outcome === 'masked' ? result.maskedText : text;
}

/** ADR-0195 — a sub-agent's prompt the calling turn's handle could not mask. */
export class CliCallerMaskBlockedError extends Error {
  constructor(reason: string) {
    super(`[privacy] CLI sub-agent prompt masking failed (${reason}) — not sent`);
    this.name = 'CliCallerMaskBlockedError';
  }
}

/** The answer a sub-agent hands back to the calling model when its prompt
 *  could not be masked. Kernel-authored, values-free. */
export const CLI_CALLER_MASK_BLOCKED_ANSWER =
  'Error: the request was not sent: the Privacy Shield could not mask it.';

/** Mask a sub-agent's text through the calling turn's handle. */
async function maskCallerText(privacy: PrivacyTurnHandle, text: string): Promise<string> {
  if (text.length === 0) return text;
  const result = await privacy.maskUserPrompt(text);
  if (result.outcome === 'blocked') throw new CliCallerMaskBlockedError(result.reason);
  return result.outcome === 'masked' ? result.maskedText : text;
}

type JsonRecord = Record<string, unknown>;

export interface CliUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadInputTokens: number;
  readonly cacheCreationInputTokens: number;
  /** The part of {@link cacheCreationInputTokens} written with the 1-hour TTL
   *  (`usage.cache_creation.ephemeral_1h_input_tokens`), billed at 2x (#2236). */
  readonly cacheCreation1hInputTokens: number;
  readonly costUsd: number;
  readonly numTurns: number;
}

/**
 * #1072 — optional observers for {@link CliChatAgent.chat}. Both are
 * fire-and-forget: a throwing hook is logged and swallowed.
 */
export interface CliChatHooks {
  /** Every event the turn produces, in order (text, tool calls, `done`). */
  onEvent?(event: ChatStreamEvent): void;
  /** The CLI's terminal usage, once, after the turn succeeded. */
  onUsage?(usage: CliUsage): void;
}

/**
 * OM-103 — one subscription turn, in the ledger's vocabulary.
 *
 * `recordUsage` is fire-and-forget and no-ops until a pool is wired, so this
 * is safe on every host (in-memory KG boots, unit tests) and can never fail a
 * turn. Kept a free function so the parser stays a pure NDJSON reader.
 *
 * #1098 — `attribution` is passed explicitly because this runtime never opens
 * an orchestrator turn scope: the ambient scope here is the route's
 * placeholder, which the recorder's context provider reads as "no turn".
 */
function recordCliTurnUsage(
  model: string,
  usage: CliUsage,
  attribution: { readonly turnId: string; readonly sessionId: string },
): void {
  recordUsage({
    source: CLI_CHAT_USAGE_SOURCE,
    model,
    turnId: attribution.turnId,
    sessionId: attribution.sessionId,
    provider: 'claude-cli',
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    cacheReadTokens: usage.cacheReadInputTokens,
    cacheCreationTokens: usage.cacheCreationInputTokens,
    cacheCreation1hTokens: usage.cacheCreation1hInputTokens,
    // The subscription is a flat fee; nothing is billed per call.
    costUsd: 0,
    referenceCostUsd: usage.costUsd,
  });
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function formatUnknown(value: unknown): string {
  try {
    const serialized = JSON.stringify(value);
    return serialized ?? String(value);
  } catch {
    return String(value);
  }
}

function formatTerminalErrorMessage(subtype: string | undefined, result: string): string {
  return `${subtype ?? 'error'}: ${result}`;
}

/**
 * #1325 — the CLI's own wording for a turn that failed because the
 * subscription login is missing, revoked or expired. Same vocabulary the
 * completion adapter's `classifyError` (`claudeCliAdapter.ts`) matches.
 */
const CLI_AUTH_FAILURE_RE =
  /not logged in|logged out|\/login|invalid api key|oauth token (?:has )?expired|authentication[_ ]error|unauthori[sz]ed/i;

/** #1325 — a used-up subscription quota or a rate limit. */
const CLI_LIMIT_FAILURE_RE = /usage limit|limit reached|rate.?limit|too many requests|\b429\b/i;

/**
 * #1325 — the error a CLI turn fails with when the CLI ended it with a terminal
 * `is_error` result. Says what to do for the causes an operator can fix (login,
 * quota), and keeps the CLI's own text for everything else, so the client's
 * single `error` event names the cause rather than "CLI exited with code 1".
 */
export function describeCliTerminalError(rawMessage: string): string {
  if (CLI_AUTH_FAILURE_RE.test(rawMessage)) {
    return (
      'Claude subscription CLI is not logged in, or its login expired. ' +
      `Sign in again on the LLM access page, Subscriptions tab. (CLI: ${rawMessage})`
    );
  }
  if (CLI_LIMIT_FAILURE_RE.test(rawMessage)) {
    return (
      'Claude subscription usage limit reached. Wait for the limit to reset, ' +
      `or switch this agent to an API-key provider. (CLI: ${rawMessage})`
    );
  }
  return `Claude subscription CLI failed: ${rawMessage}`;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

export class TurnSemaphore {
  private readonly waiters: Array<() => void> = [];

  private availablePermits: number;

  public constructor(private readonly maxPermits: number) {
    if (!Number.isInteger(maxPermits) || maxPermits < 1) {
      throw new Error('TurnSemaphore: maxPermits must be an integer >= 1');
    }
    this.availablePermits = maxPermits;
  }

  public acquire(): Promise<void> {
    if (this.availablePermits > 0) {
      this.availablePermits -= 1;
      return Promise.resolve();
    }

    return new Promise((resolve) => {
      this.waiters.push(resolve);
    });
  }

  public release(): void {
    const next = this.waiters.shift();
    if (next !== undefined) {
      next();
      return;
    }

    if (this.availablePermits >= this.maxPermits) {
      throw new Error('TurnSemaphore: release called without a matching acquire');
    }
    this.availablePermits += 1;
  }
}

/**
 * #1581 — the CLI's own account of what it loaded, from its `system`/`init`
 * line. `idariaServerStatus` is the loopback server's MCP state as the CLI saw
 * it (`connected`, `pending`, `failed`, …; `absent` when it is not listed).
 */
export interface CliInitReport {
  readonly tools: readonly string[];
  readonly idariaServerStatus: string;
}

/** #2217 — the mcp-config of a tool-less turn: no server at all, the same
 *  shape the completion adapter spawns with. */
const EMPTY_MCP_CONFIG = JSON.stringify({ mcpServers: {} });

/** How often a running CLI turn checks the kill switches (spec 2042 §5.10). */
const CLI_HALT_POLL_MS = 1_000;

/**
 * #1581, spec 2042 §5.10 — the error that ends a turn whose CLI did not load
 * exactly the tools idaria offered, or `undefined` when the turn may go on.
 *
 * `run_loop` runs every tool call through the kernel's tool dispatch, with
 * the agent's grants and the privacy shield. That only holds when the CLI's
 * tool list IS the loopback server's list for this turn: so the loopback
 * server must be connected, every offered tool must be there, and nothing
 * else may be — no tool of the CLI's own, no idaria tool that was not
 * offered this turn. (#1581 began this: a CLI that sent its first model
 * request before the loopback handshake finished gave the model no tools,
 * and the model faked a `memory` call in its answer text.)
 *
 * `offered` are the names of the tools offered this turn, without the
 * loopback prefix; a number is read as "that many, names unknown" and only
 * checks that some idaria tool loaded (callers that predate the exact check).
 */
export function checkCliInit(
  init: CliInitReport,
  offered: number | readonly string[],
  locale?: string,
): Error | undefined {
  const offeredCount = typeof offered === 'number' ? offered : offered.length;
  // Same locale rule as every notice: `en*` → English, anything else → German.
  const en = locale !== undefined && /^en\b/i.test(locale);
  const loaded = init.tools.filter((t) => t.startsWith(IDARIA_MCP_TOOL_PREFIX));
  const foreign = init.tools.filter((t) => !t.startsWith(IDARIA_MCP_TOOL_PREFIX));
  if (foreign.length > 0) {
    return new Error(
      en
        ? `The Claude CLI started with tools idaria did not offer (${foreign.slice(0, 5).join(', ')}), so this turn was refused. Nothing was run.`
        : `Die Claude-CLI ist mit Werkzeugen gestartet, die idaria nicht angeboten hat (${foreign.slice(0, 5).join(', ')}). Der Turn wurde deshalb abgelehnt, es wurde nichts ausgeführt.`,
    );
  }
  if (offeredCount === 0) {
    return loaded.length === 0 ? undefined : unexpectedIdariaTools(loaded, en);
  }
  if (typeof offered !== 'number') {
    const expected = new Set(offered.map((name) => `${IDARIA_MCP_TOOL_PREFIX}${name}`));
    const extra = loaded.filter((t) => !expected.has(t));
    if (extra.length > 0) return unexpectedIdariaTools(extra, en);
    const complete = loaded.length === expected.size && init.idariaServerStatus === 'connected';
    if (complete) return undefined;
  } else if (loaded.length > 0) {
    return undefined;
  }
  return new Error(
    en
      ? `The Claude CLI started without idaria's tools (MCP server ${init.idariaServerStatus}), ` +
          'so this turn could not use memory or any other tool and nothing was saved. ' +
          'Please send the message again.'
      : `Die Claude-CLI ist ohne die Werkzeuge von idaria gestartet (MCP-Server ${init.idariaServerStatus}). ` +
          'Dieser Turn konnte deshalb weder das Gedächtnis noch ein anderes Werkzeug nutzen, und es wurde ' +
          'nichts gespeichert. Bitte sende die Nachricht noch einmal.',
  );
}

function unexpectedIdariaTools(tools: readonly string[], en: boolean): Error {
  const names = tools.slice(0, 5).join(', ');
  return new Error(
    en
      ? `The Claude CLI reported idaria tools that were not offered this turn (${names}), so this turn was refused. Nothing was run.`
      : `Die Claude-CLI meldete idaria-Werkzeuge, die in diesem Turn nicht angeboten waren (${names}). Der Turn wurde deshalb abgelehnt, es wurde nichts ausgeführt.`,
  );
}

// The CLI emits NDJSON, not SSE. We intentionally map only the empirically stable shapes:
// text deltas stream the answer, assistant snapshots are the only reliable full tool_use payloads,
// user snapshots carry the canonical tool_result content, and the terminal result line is the
// authoritative source for final text plus usage. Everything else is noise for this contract.
export class StreamJsonParser {
  private readonly now: () => number;

  private readonly textDeltas: string[] = [];

  private readonly seenToolUseIds = new Set<string>();

  private readonly toolUseSeenAt = new Map<string, number>();

  private usageSnapshot: CliUsage = EMPTY_USAGE;

  private messageStartCount = 0;

  private terminalAnswer = '';

  private terminalResultSeen = false;

  private terminalIterations = 0;

  private terminalIsError = false;

  private terminalError = '';

  private pendingInit: CliInitReport | undefined;

  public constructor(now: () => number = () => Date.now()) {
    this.now = now;
  }

  public push(line: string): ChatStreamEvent[] {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      return [];
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return [];
    }

    if (!isRecord(parsed)) {
      return [];
    }

    const topLevelType = asString(parsed.type);
    if (topLevelType === 'stream_event') {
      return this.handleStreamEvent(parsed);
    }
    if (topLevelType === 'assistant') {
      return this.handleAssistantSnapshot(parsed);
    }
    if (topLevelType === 'user') {
      return this.handleUserSnapshot(parsed);
    }
    if (topLevelType === 'result') {
      return this.handleTerminalResult(parsed);
    }
    if (topLevelType === 'system' && asString(parsed.subtype) === 'init') {
      this.handleInit(parsed);
    }

    return [];
  }

  /**
   * #1581 — what the CLI actually loaded, from its `system`/`init` line: the
   * tools it will send the model and the state of each MCP server. Read once
   * by the spawn loop through {@link takeInit}.
   */
  private handleInit(parsed: Record<string, unknown>): void {
    const tools = Array.isArray(parsed.tools)
      ? parsed.tools.filter((t): t is string => typeof t === 'string')
      : [];
    const servers = Array.isArray(parsed.mcp_servers) ? parsed.mcp_servers : [];
    const idaria = servers.find((s) => isRecord(s) && s.name === IDARIA_MCP_SERVER_NAME);
    this.pendingInit = {
      tools,
      idariaServerStatus: isRecord(idaria) ? (asString(idaria.status) ?? 'unknown') : 'absent',
    };
  }

  /** The `init` report, once; `undefined` before it arrived and after. */
  public takeInit(): CliInitReport | undefined {
    const init = this.pendingInit;
    this.pendingInit = undefined;
    return init;
  }

  public finalAnswer(): string {
    return this.terminalAnswer.length > 0 ? this.terminalAnswer : this.textDeltas.join('');
  }

  public toolCalls(): number {
    return this.seenToolUseIds.size;
  }

  public iterations(): number {
    return this.terminalIterations > 0 ? this.terminalIterations : this.messageStartCount;
  }

  public usage(): CliUsage {
    return { ...this.usageSnapshot };
  }

  public sawTerminalResult(): boolean {
    return this.terminalResultSeen;
  }

  public isError(): boolean {
    return this.terminalIsError;
  }

  public errorMessage(): string {
    return this.terminalError;
  }

  private handleStreamEvent(payload: JsonRecord): ChatStreamEvent[] {
    const event = payload.event;
    if (!isRecord(event)) {
      return [];
    }

    const eventType = asString(event.type);
    if (eventType === 'message_start') {
      this.messageStartCount += 1;
      return [];
    }

    if (eventType !== 'content_block_delta') {
      return [];
    }

    const delta = event.delta;
    if (!isRecord(delta) || asString(delta.type) !== 'text_delta') {
      return [];
    }

    const text = asString(delta.text);
    if (text === undefined) {
      return [];
    }

    this.textDeltas.push(text);
    return [{ type: 'text_delta', text }];
  }

  private handleAssistantSnapshot(payload: JsonRecord): ChatStreamEvent[] {
    const message = payload.message;
    if (!isRecord(message)) {
      return [];
    }

    const content = message.content;
    if (!Array.isArray(content)) {
      return [];
    }

    const events: ChatStreamEvent[] = [];
    for (const block of content) {
      if (!isRecord(block) || asString(block.type) !== 'tool_use') {
        continue;
      }

      const id = asString(block.id);
      const name = asString(block.name);
      if (id === undefined || name === undefined || this.seenToolUseIds.has(id)) {
        continue;
      }

      this.seenToolUseIds.add(id);
      this.toolUseSeenAt.set(id, this.now());
      events.push({
        type: 'tool_use',
        id,
        name,
        input: block.input,
        // OM-81 — a call that did not come through idaria's loopback server is
        // one of the CLI's own tools. They are removed at spawn time; if one
        // still shows up it must never read like an idaria tool in the trace.
        ...(name.startsWith(IDARIA_MCP_TOOL_PREFIX) ? {} : { foreign: true as const }),
      });
    }

    return events;
  }

  private handleUserSnapshot(payload: JsonRecord): ChatStreamEvent[] {
    const message = payload.message;
    if (!isRecord(message)) {
      return [];
    }

    const content = message.content;
    if (!Array.isArray(content)) {
      return [];
    }

    const events: ChatStreamEvent[] = [];
    for (const block of content) {
      if (!isRecord(block) || asString(block.type) !== 'tool_result') {
        continue;
      }

      const id = asString(block.tool_use_id);
      if (id === undefined) {
        continue;
      }

      const seenAt = this.toolUseSeenAt.get(id);
      const durationMs = seenAt === undefined ? 0 : Math.max(0, this.now() - seenAt);
      const output = this.flattenToolResultContent(block.content);
      const isError = block.is_error === true ? true : undefined;

      events.push({
        type: 'tool_result',
        id,
        output,
        durationMs,
        ...(isError === true ? { isError } : {}),
      });
    }

    return events;
  }

  private handleTerminalResult(payload: JsonRecord): ChatStreamEvent[] {
    const subtype = asString(payload.subtype);
    const terminalResult = asString(payload.result) ?? '';
    const usagePayload = isRecord(payload.usage) ? payload.usage : undefined;
    const numTurns = asNumber(payload.num_turns);

    this.terminalResultSeen = true;
    this.terminalAnswer = terminalResult.length > 0 ? terminalResult : this.textDeltas.join('');
    this.terminalIterations = numTurns ?? this.messageStartCount;
    this.terminalIsError = payload.is_error === true;
    this.terminalError = this.terminalIsError
      ? formatTerminalErrorMessage(subtype, terminalResult)
      : '';
    this.usageSnapshot = {
      inputTokens: usagePayload === undefined ? 0 : asNumber(usagePayload.input_tokens) ?? 0,
      outputTokens: usagePayload === undefined ? 0 : asNumber(usagePayload.output_tokens) ?? 0,
      cacheReadInputTokens:
        usagePayload === undefined ? 0 : asNumber(usagePayload.cache_read_input_tokens) ?? 0,
      cacheCreationInputTokens:
        usagePayload === undefined ? 0 : asNumber(usagePayload.cache_creation_input_tokens) ?? 0,
      // #2236 — the 1-hour write split, as the metered path records it.
      cacheCreation1hInputTokens: normalizeUsage(usagePayload).cacheCreation1hTokens ?? 0,
      costUsd: asNumber(payload.total_cost_usd) ?? 0,
      numTurns: numTurns ?? this.messageStartCount,
    };

    // #1325 — a failed turn has no answer. The `result` of an error line is the
    // CLI's error text ("Not logged in · Please run /login"), and a `done`
    // carrying it reached the client as an AI-generated bot reply. The
    // lifecycle turns `isError()` into the turn's one `error` event instead.
    if (this.terminalIsError) {
      return [];
    }

    return [
      {
        type: 'done',
        answer: this.finalAnswer(),
        toolCalls: this.toolCalls(),
        iterations: this.iterations(),
      },
    ];
  }

  private flattenToolResultContent(content: unknown): string {
    if (!Array.isArray(content)) {
      return content === undefined ? '' : formatUnknown(content);
    }

    return content
      .map((block) => {
        if (isRecord(block) && asString(block.type) === 'text') {
          return asString(block.text) ?? '';
        }
        return formatUnknown(block);
      })
      .join('');
  }
}

export interface CliChatAgentDeps {
  readonly dispatch: ToolDispatchService;
  readonly createLoopbackServer?: (deps: {
    readonly dispatch: LoopbackDispatch;
    readonly bearer: string;
    readonly tools: readonly DispatchableToolSpec[];
    readonly runInTurnContext?: <T>(fn: () => T) => T;
    readonly assertTurnOwner?: () => void;
  }) => LoopbackMcpServer;
  /**
   * #1016 — a guard that throws when the async context restored around a
   * loopback dispatch does not belong to this turn.
   *
   * The factory is called at `chat()`/`chatStream()` entry, so the guard it
   * returns can close over who the turn actually belongs to and compare that
   * against whatever the restored context reports at dispatch time. Returning
   * `undefined` means "no guard for this turn".
   *
   * Wired in production by `buildOrchestratorForAgent` from the kernel's
   * `routineTurnOwnerGuard` service — the implementation has to live in the
   * application layer because the store it reads (`routineTurnContext`) does,
   * which is why this stays a seam rather than a default. Left unset (unit
   * tests, hosts that publish no such service) the context is restored but not
   * cross-checked.
   */
  readonly turnOwnerGuard?: (input: ChatTurnInput) => (() => void) | undefined;

  /**
   * #1085 — resolves the `claude` binary this agent spawns, called ONCE PER
   * TURN.
   *
   * Everything the operator drives — the version badge, the login flow, the
   * "Install now" button — goes through `resolveCliBin()` in the kernel's
   * `cliBackendDetector`, which prefers `<cliToolsDir>/bin/claude` over PATH.
   * This path spawned the bare name, so an operator could install a newer CLI
   * through the UI, watch the badge update, and still have every turn run the
   * image binary — including the version probe below that decides whether
   * `--restricted` is passed, which is why the gate quietly dropped the flag
   * on a deployment the UI advertised as up to date.
   *
   * A function, not a string, because `resolveCliBin` evaluates `existsSync`
   * at call time and an install is expected to take effect on the next turn:
   * a string resolved at construction would miss exactly the install the
   * operator just performed. Wired by `buildOrchestratorForAgent` from the
   * kernel's `cliBinaryResolver` service (the rule has to live in the
   * application layer, which this package cannot import). Left unset (unit
   * tests, legacy hosts) the bare name is spawned, the pre-#1085 behaviour.
   */
  readonly resolveCliBinary?: () => string;
  readonly model?: string;
  readonly systemPrompt?: string;
  readonly buildEnv?: () => NodeJS.ProcessEnv;
  readonly spawnFn?: typeof nodeSpawn;
  /** Overrides {@link CLI_SPAWN_TIMEOUT_ENV_KEY} and the default (OM-104). */
  readonly spawnTimeoutMs?: number;
  readonly idleTimeoutMs?: number;
  readonly maxConcurrentTurns?: number;
  /**
   * OM-85 — resolves the installed CLI's version before each spawn so the
   * gate can leave `--restricted` off a CLI that would reject it. Defaults to
   * a cached `claude --version` probe; a test injects a constant.
   */
  readonly resolveCliVersion?: (binary: string) => Promise<string | undefined>;
  /** OM-94 — where spawn, exit code and first stderr line are recorded. */
  readonly logger?: CliSpawnLogger;
  /**
   * Issue #1102 — drain the interactive-card state a kernel-native tool left on
   * the orchestrator this turn (choice card, follow-up chips, calendar slot
   * picker, OAuth-consent flag), so it can be attached to the `done` event and
   * actually render in web chat and channels. The CLI owns its own loop, so it
   * calls this once after the subprocess terminates. Wired by
   * `buildOrchestratorForAgent` to `orchestrator.drainCliTurnCards()`; left
   * unset (unit tests, tool-less hosts) the CLI simply surfaces no cards, as
   * before.
   */
  readonly drainTurnCards?: () => CliTurnCards;
  /**
   * #2303 (ADR-0177) — drain the files and diagrams this turn's loopback tool
   * calls filed (Office, Diagrams). Called once, inside the turn's captured
   * context: the sinks key their buffers on the turn id the loopback calls ran
   * under. Wired to `orchestrator.drainCliTurnAttachments()`; unset → none.
   */
  readonly drainTurnAttachments?: () => CliTurnAttachments;
  /**
   * #1582 — the AI disclosure (AI Act Art. 50) for this turn's answer: the
   * marking line folded in on the conversation's first turn, and the
   * structured carrier for every turn. Wired by `buildOrchestratorForAgent`
   * to `orchestrator.discloseCliAnswer()`, so a CLI turn is marked exactly
   * like an API-key turn. Applied to the delivered answer only — the recorded
   * turn stays unmarked, as on the in-process path. Left unset (unit tests,
   * the sub-agent runtime, whose answer goes to an orchestrator rather than a
   * person) nothing is folded.
   */
  readonly discloseAnswer?: (
    answer: string,
    input: ChatTurnInput,
  ) => { readonly answer: string; readonly aiDisclosure?: AiDisclosure };
  /**
   * Issue #1087 — the chat's own recent turns, oldest first, for the session
   * this turn belongs to. The child process is stateless by design (one fully
   * composed prompt per spawn), so without this the agent has no memory at all
   * and every turn is a single shot.
   *
   * Consulted ONLY when the caller supplied no `priorTurns` of its own, so a
   * channel that assembles history itself stays authoritative. Wired by
   * `buildOrchestratorForAgent` to the `ChatSessionStore` — the RAW session
   * source, deliberately not the `ContextRetriever` verbatim tail: that one
   * reads knowledge-graph Session nodes, and although CLI turns reach the
   * graph since #1391 ({@link recordTurn}), the capture filter there drops
   * turns below its significance threshold — exactly the short turns a chat is
   * full of — so a KG-backed tail would be lossy.
   *
   * Left unset (unit tests, hosts with no chat store) the agent behaves as
   * before — and says so in its system prompt instead of denying the chat.
   * Implementations must resolve rather than reject; a failed read is caught
   * here and degrades the turn to "no history", it never fails the turn.
   *
   * `undefined` means "I cannot read this scope" (a channel or ad-hoc HTTP
   * scope the chat store was never keyed by) — distinct from `[]`, which means
   * "read it, the chat has no earlier turns". The two must not collapse: the
   * first is an undisclosed memory gap, the second is a genuine first turn.
   */
  readonly sessionTail?: (
    sessionScope: string,
    limit: number,
  ) => Promise<readonly CliPriorTurn[] | undefined>;
  /** How many prior turns {@link sessionTail} is asked for. Default
   *  {@link DEFAULT_CLI_SESSION_TAIL_SIZE} (10). */
  readonly sessionTailSize?: number;
  /**
   * Deadline for the {@link sessionTail} read, in ms (default 5000). The read
   * happens while this turn already holds one of the (3) concurrency permits
   * and an open loopback MCP server, and before the spawn timer is armed — a
   * store that hangs rather than rejects (stalled pg connection, socket with no
   * timeout) would otherwise wedge the permit forever. On the deadline the turn
   * proceeds without history, exactly as a failed read does.
   */
  readonly sessionTailTimeoutMs?: number;
  /**
   * #1391 — persist a turn that finished successfully: session-log row (and
   * with it the graph's `Session` / `Turn` / `Run` / `ToolCall` nodes and the
   * capture filter), fact extraction, the save-as-memory excerpt,
   * auto-promotion and the `onAfterTurn` hooks — what the in-process
   * orchestrator does for its own turns. Wired by `buildOrchestratorForAgent`
   * to `orchestrator.recordCliTurn()`.
   *
   * Called once per successful turn, after the exit checks and before `done`
   * goes out, so a turn that failed is never recorded. Must not reject; a
   * rejection is logged here and the answer is released without a record.
   * Left unset (unit tests, CLI sub-agents) nothing is persisted, as before.
   */
  readonly recordTurn?: (
    input: ChatTurnInput,
    turn: CliCompletedTurn,
  ) => Promise<CliTurnRecord>;
  /**
   * #1391 — the knowledge-graph recall the in-process turn runs before it calls
   * the model (earlier turns, entities, similar turns from other chats, the
   * session briefing). The text goes into the system prompt, the events
   * (`kg_recall` / `kg_graph` cards) out before the answer. Wired by
   * `buildOrchestratorForAgent` to `orchestrator.recallCliContext()`.
   *
   * Asked only on chat turns (a `sessionScope` is set). A rejection is logged
   * and the turn runs without recall. Left unset, nothing is recalled.
   */
  readonly recallContext?: (input: ChatTurnInput) => Promise<CliRecalledContext>;
  /**
   * Deadline for {@link recallContext}, in ms (default 15000 — the recall may
   * run an embedding call and an LLM relevance pass). Like the tail read it
   * runs while the turn holds a concurrency permit and before the spawn
   * timers are armed, so a stalled graph must not wedge the permit; on the
   * deadline the turn runs without recall.
   */
  readonly recallTimeoutMs?: number;
  /**
   * #1102 — the memory handler bound to this turn: the stack the in-process
   * loop would dispatch `memory` to for the same turn (`MemoryBinder`, or the
   * agent-scoped handler with context memory off — and, as in-process, the
   * agent-private stack when the binder throws for the origin). When it
   * resolves to a handler, the turn advertises `memory` over the loopback
   * server, serves it from that handler (never from the shared registry, see
   * `cliMemoryTool.ts`) and puts the memory rules into the system prompt.
   * `undefined`, a rejection, the deadline or no binder → no memory tool, and
   * the honesty sentence says so. Wired by
   * `buildOrchestratorForAgent` to `orchestrator.bindCliTurnMemory()`.
   */
  readonly bindTurnMemory?: (input: ChatTurnInput) => Promise<CliTurnMemory | undefined>;
  /**
   * Spec 2042 §5.11 / #2194 — the discretion state (and the audience floor
   * whose field rights bound it) of a CLI turn, built the way the in-process
   * turn builds its own (conversation key, readers, field rights, a trigger's
   * or a consultation's seed). Asked once per turn, in the context captured at
   * the public entry, before the memory binding and the recall; from then on
   * every call this turn makes (recall, memory, loopback tools, record, answer
   * guard) runs with it, so what the turn reads labels it. Wired by
   * `buildOrchestratorForAgent` to `orchestrator.cliDiscretionTurnFields()`.
   * Unset (unit tests, CLI sub-agents): the turn runs without discretion
   * state. A rejection fails closed: the turn runs with a label nobody is
   * known to read, so its answer is withheld wherever someone else reads it.
   */
  readonly discretionTurnFields?: (
    input: ChatTurnInput,
  ) => Promise<Pick<TurnContextValue, 'discretion' | 'audienceFloor' | 'consultation'>>;
  /**
   * #1960 (ADR-0178) — bind one adapter-stated upload to the conversation of
   * the turn context it runs in (`AttachmentReader.bindToCurrentConversation`).
   * Unset: stated uploads stay unbound and unreadable on this path.
   */
  readonly bindStatedUpload?: (storageKey: string) => Promise<void>;
  /**
   * Spec 2042 §5.11 / #2194 — the people-egress check of a CLI turn's answer,
   * as the in-process `done` gets it: `withheld` with the honest line as the
   * answer when a reader of the conversation may not know what the turn read.
   * Run in the turn's captured context. Wired by `buildOrchestratorForAgent`
   * to `orchestrator.guardCliAnswer()`; unset, the answer goes out unchanged.
   */
  readonly guardAnswer?: (
    answer: string,
    input: ChatTurnInput,
  ) => Promise<{ readonly answer: string; readonly withheld: boolean }>;
  // Must not reject: a check that fails withholds (the orchestrator's guard
  // decides that itself, it knows the withheld line's language).
  /**
   * #2342 / ADR-0316 — whether `guardAnswer` would refuse this turn's answer
   * with the labels collected so far; while it would, tool outputs are held
   * (`ToolOutputHold`). Run in the turn's captured context; must not reject.
   * Wired to `orchestrator.egressRefusesNow()`; unset, outputs stream live.
   */
  readonly egressRefusesNow?: () => Promise<boolean>;
  /**
   * #1535 — the environment the org policy `IDARIA_PRIVACY_FORCE_GUARDED` is
   * read from. Defaults to `process.env`; a seam for tests.
   */
  readonly policyEnv?: NodeJS.ProcessEnv;
  /**
   * ADR-0165 / ADR-0195 — whether a Privacy Shield guards this instance's
   * turns (a privacy guard service is installed). While it holds, a turn runs
   * only with a privacy handle — its own ({@link turnPrivacy}) or the one of
   * the turn that called it — and is refused otherwise (fail closed), exactly
   * as under the org policy. Absent → only the org policy decides (operator
   * tools, ADR-0196).
   */
  readonly privacyGuarded?: () => boolean;
  /**
   * ADR-0195 (#2239) — the Privacy Shield for one top-level CLI turn: masks,
   * tool-result interning, v4 tools, restore and receipt
   * (`Orchestrator.cliTurnPrivacy`). Called once per turn with the CLI turn
   * id, in the caller's context. `undefined` (or unset) → no handle of its
   * own: a sub-agent then uses the calling turn's handle if there is one.
   */
  readonly turnPrivacy?: (input: ChatTurnInput, turnId: string) => CliTurnPrivacy | undefined;
  /**
   * The language a notice to the user is written in, for `input`: the turn's
   * AI-disclosure locale, else the operator's configured one
   * (`Orchestrator.noticeLocale`). Absent or `undefined` → German.
   */
  readonly noticeLocale?: (input: ChatTurnInput) => string | undefined;
}

/**
 * One replayed turn of the active chat. Structurally the same pair
 * `ChatTurnInput.priorTurns` carries, so both sources compose into one list.
 */
export interface CliPriorTurn {
  readonly userMessage: string;
  readonly assistantAnswer: string;
}

/**
 * Default replay window, matching `ContextRetriever`'s default `tailSize` (10
 * since #1096 / #1171) so the subscription-CLI provider and the in-process one
 * give a chat the same depth of short-term memory. A shorter window brings the
 * #1096 symptom back on this provider — the model presents the last few turns
 * as the whole conversation, with no disclosure note, because the tail DID
 * read. The operator's `context_tail_size` overrides it: `buildOrchestratorForAgent`
 * passes the ContextRetriever's `tailSize` as `sessionTailSize` (#1087).
 */
export const DEFAULT_CLI_SESSION_TAIL_SIZE = 10;

/** Default deadline for {@link CliChatAgentDeps.sessionTailTimeoutMs}. */
const DEFAULT_SESSION_TAIL_TIMEOUT_MS = 5_000;

/** Race outcome meaning "the deadline won", distinct from any tail value. */
const TAIL_READ_TIMED_OUT = Symbol('cli-session-tail-timeout');

/** Default deadline for {@link CliChatAgentDeps.recallTimeoutMs}. */
const DEFAULT_RECALL_TIMEOUT_MS = 15_000;

/** Race outcome meaning "the recall deadline won". */
const RECALL_TIMED_OUT = Symbol('cli-recall-timeout');

/**
 * `work`, or {@link RECALL_TIMED_OUT} once `ms` passed. The deadline resolves
 * rather than rejects and is cleared as soon as the race settles, for the
 * reasons spelled out at the tail read in `resolveHistory`.
 */
async function raceRecallDeadline<T>(
  work: Promise<T>,
  ms: number,
): Promise<T | typeof RECALL_TIMED_OUT> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<typeof RECALL_TIMED_OUT>((resolve) => {
        timer = setTimeout(() => { resolve(RECALL_TIMED_OUT); }, ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** The history this turn will be composed with, and whether the runtime was
 *  able to establish it — `available: false` means "not handed to me", which is
 *  what the system prompt discloses on a chat turn (#1087). */
interface ResolvedCliHistory {
  readonly turns: readonly CliPriorTurn[];
  readonly available: boolean;
  /** #2341 — a replayed answer reaches the child with masked spans. */
  readonly answersMasked?: boolean;
}

/** #2303 — the outputs a CLI turn's tools produced, for the `done` event. */
export interface CliTurnAttachments {
  readonly attachments?: DiagramAttachment[];
  readonly fileAttachments?: OutgoingFileAttachment[];
}

/**
 * Issue #1102 — the per-turn interactive cards a subscription-CLI turn can
 * produce, mirrored onto the `done` event. All optional: a turn that scheduled
 * nothing drains an empty object.
 */
export interface CliTurnCards {
  readonly pendingUserChoice?: PendingUserChoice;
  readonly followUpOptions?: FollowUpOption[];
  readonly pendingSlotCard?: PendingSlotCard;
  readonly pendingOAuthConsent?: boolean;
  /** #2312 — servers this CLI turn's connect prompts named. */
  readonly mcpConnectRequired?: readonly { readonly serverId: string; readonly serverName: string }[];
}

/**
 * The caller's async context, captured at the public entry point of a turn,
 * plus the optional owner guard built for that same turn (#1016).
 */
interface CapturedTurnContext {
  readonly runInTurnContext: <T>(fn: () => T) => T;
  readonly assertTurnOwner?: () => void;
  /**
   * #2194 — the turn context with this turn's discretion state, set once by
   * `beginDiscretion`; from then on `runInTurnContext` runs every call in it.
   * One object for the whole turn, so a write onto the live store survives
   * from one call to the next.
   */
  readonly scope: { value?: TurnContextValue };
  /**
   * #2376 / ADR-0340 — the turn's frozen clock: the calling turn's when it
   * froze one (a CLI sub-agent inside a parent turn), else one reading taken
   * at capture. A turn without discretion or privacy never sets `scope`, so
   * the clock cannot live only there.
   */
  readonly clock: TurnClock;
  /** #1098 — the cost-ledger and receipt key of this turn. */
  readonly cliTurnId: string;
  /** ADR-0195 — the turn's own Privacy Shield ({@link CliChatAgentDeps.turnPrivacy}). */
  readonly privacy?: CliTurnPrivacy;
  /**
   * ADR-0195 — the calling turn's handle, for a CLI sub-agent asked from
   * inside a guarded turn: its prompt is masked through it, and its answer
   * goes back to the calling model unrestored.
   */
  readonly callerPrivacy?: PrivacyTurnHandle;
  /** A guarded turn with no handle at all: refused before anything runs. */
  readonly refused: boolean;
}

/** #1535 — the answer of a CLI turn refused by the org policy, in German. */
export const CLI_PRIVACY_SHIELD_REQUIRED_ANSWER_DE =
  'Diese Nachricht wurde nicht verarbeitet. Deine Organisation verlangt für ' +
  'jede Anfrage den Datenschutz-Schild, der personenbezogene Daten vor dem ' +
  'Sprachmodell maskiert. Dieser Agent läuft über das Claude-Abo (Claude ' +
  'Subscription CLI), und für diese Anfrage stand der Datenschutz-Schild ' +
  'nicht bereit. Deshalb ' +
  'wurde nichts an das Sprachmodell gesendet. Bitte wende dich an deinen ' +
  'Betreiber: Er kann dem Agenten unter LLM-Zugang einen Anbieter mit ' +
  'API-Schlüssel zuweisen.';
/** #1535 — the same answer in English. */
export const CLI_PRIVACY_SHIELD_REQUIRED_ANSWER_EN =
  'This message was not processed. Your organisation requires the Privacy ' +
  'Shield, which masks personal data before it reaches the language model, ' +
  'on every request. This agent runs on the Claude subscription CLI, and the ' +
  'Privacy Shield was not available for this request, so nothing was sent to ' +
  'the language model. ' +
  'Please contact your operator, who can assign this agent a provider with an ' +
  'API key under LLM access.';

/** #1535 — both languages, for a caller that has no turn locale. */
export const CLI_PRIVACY_SHIELD_REQUIRED_ANSWER = `${CLI_PRIVACY_SHIELD_REQUIRED_ANSWER_DE} / ${CLI_PRIVACY_SHIELD_REQUIRED_ANSWER_EN}`;

/**
 * #2241 — does `text` carry a CLI privacy refusal (either language, or the
 * sub-agent's mask-blocked answer)? For callers that get the answer as plain
 * text and must not treat it as a model reply (the conductor builder maps it
 * to `ConductorBuilderUnavailableError`). Containment, not equality: a
 * wrapper may have marked the answer (AI disclosure).
 */
export function isCliPrivacyRefusal(text: string): boolean {
  return (
    text.includes(CLI_PRIVACY_SHIELD_REQUIRED_ANSWER_DE) ||
    text.includes(CLI_PRIVACY_SHIELD_REQUIRED_ANSWER_EN) ||
    text.includes(CLI_CALLER_MASK_BLOCKED_ANSWER)
  );
}

/**
 * The refusal in the turn's language: `en*` → English, anything else
 * (unknown included) → German. Same rule as the in-process refusal notices
 * (`localizeRefusalNotice`) and the AI-Act marking.
 */
export function cliPrivacyShieldRequiredAnswer(locale: string | undefined): string {
  return locale !== undefined && /^en\b/i.test(locale)
    ? CLI_PRIVACY_SHIELD_REQUIRED_ANSWER_EN
    : CLI_PRIVACY_SHIELD_REQUIRED_ANSWER_DE;
}

/**
 * What the operator reads in the log for every refused turn: the cause and
 * both ways out. The user only sees "contact your operator", so this line is
 * where the operator learns which switch did it.
 */
export const CLI_PRIVACY_SHIELD_REQUIRED_LOG =
  'turn refused: IDARIA_PRIVACY_FORCE_GUARDED is set and this Claude subscription ' +
  'CLI (claude-cli) turn has no Privacy Shield handle (no privacy guard running, ' +
  'or a CLI sub-agent/operator tool outside a guarded turn). Install the privacy ' +
  'guard, assign this agent a provider with an API key under LLM access, or ' +
  'unset IDARIA_PRIVACY_FORCE_GUARDED.';

/** ADR-0195 — the same refusal when a privacy guard is installed but this
 *  turn got no handle from it (fail closed). */
export const CLI_PRIVACY_GUARD_ACTIVE_LOG =
  'turn refused: a Privacy Shield guards this instance and no privacy handle could ' +
  'be built for this Claude subscription CLI (claude-cli) turn, so it cannot be ' +
  'masked. Check the privacy guard plugin, or assign this agent a provider with an ' +
  'API key under LLM access.';

/**
 * #2376 — the clock a scope froze (`turnClock`), or a fresh one-reading clock
 * when it froze none: a date-only outer scope (a channel's) is not a clock.
 * #2379 / ADR-0350 — a fresh clock is read in the speaker's zone
 * (`userTimeZone`, else `TURN_TIME_ZONE`); a frozen one keeps its own zone.
 */
function frozenClockOf(value: TurnContextValue | undefined, userTimeZone?: string): TurnClock {
  return value?.turnStartedAt !== undefined
    ? {
        turnDate: value.turnDate,
        turnStartedAt: value.turnStartedAt,
        turnTimeZone: resolveTurnTimeZone(value.turnTimeZone),
      }
    : turnClock(new Date(), userTimeZone);
}

/**
 * #2374 — the connect requests this CLI turn's loopback calls recorded
 * (`notePendingMcpConnect`), drained so a later read sees none. `undefined`
 * when there are none.
 */
function drainTurnMcpConnects(
  turnContext: CapturedTurnContext,
): { readonly serverId: string; readonly serverName: string }[] | undefined {
  const requests = turnContext.runInTurnContext(() => turnContextStore.current()?.mcpConnectRequests);
  if (!requests || requests.size === 0) return undefined;
  const out = [...requests.values()];
  requests.clear();
  return out;
}

/** ADR-0379 — colleagues' contributions that travel with the answer, as `Orchestrator.contributionsField`. */
function turnContributions(
  turnContext: Pick<CapturedTurnContext, 'scope'>,
): { readonly contributions?: readonly Contribution[] } {
  const contributions = turnContext.scope.value?.consultation?.contributions;
  return contributions !== undefined && contributions.length > 0 ? { contributions: [...contributions] } : {};
}

/** The stream of a refused turn: one `done`, after clearing any card state a
 *  previous turn left behind (as `streamTurn` does). */
async function* refusedTurnStream(
  answer: string,
  drainTurnCards: (() => CliTurnCards) | undefined,
): AsyncGenerator<ChatStreamEvent> {
  drainTurnCards?.();
  yield { type: 'done', answer, toolCalls: 0, iterations: 0 };
}

// SEAM (M3): boot/resolveChatAgent/provider routing constructs + selects this agent.
export class CliChatAgent implements ChatAgent {
  private readonly turnSemaphore: TurnSemaphore;
  /** #2194 — the `done` events whose answer the egress check withheld. */
  private readonly withheldDones = new WeakSet<ChatStreamEvent>();

  public constructor(private readonly deps: CliChatAgentDeps) {
    this.turnSemaphore = new TurnSemaphore(
      deps.maxConcurrentTurns ?? DEFAULT_MAX_CONCURRENT_TURNS,
    );
  }

  /**
   * #1016 — capture the caller's async context HERE, at the public entry, not
   * inside `runLifecycle`.
   *
   * `runLifecycle` is an async generator: its body does not run when the
   * generator is created, it runs when someone calls the first `.next()`. A
   * snapshot taken in the body therefore freezes whatever context is ambient
   * at first iteration, which is not necessarily the context `chat()` was
   * called in. Taking it here binds the snapshot to the actual caller.
   */
  private captureTurnContext(input: ChatTurnInput): CapturedTurnContext {
    const snapshot = AsyncLocalStorage.snapshot();
    // #2043 — the tool call context is bound INSIDE the restored snapshot: the
    // snapshot predates it, so binding outside would be overwritten.
    const toolCall = buildToolCallContext(this.deps.dispatch.agentSlug ?? 'default', input);
    const scope: CapturedTurnContext['scope'] = {};
    const runInTurnContext = <T>(fn: () => T): T =>
      snapshot(() =>
        runWithToolCallContext(toolCall, () => {
          const value = scope.value;
          return value ? turnContextStore.runScoped(value, fn) : fn();
        }),
      );
    const guard = this.deps.turnOwnerGuard?.(input);
    const cliTurnId = randomUUID();
    // ADR-0195 — the turn's own shield first; a sub-agent falls back to the
    // handle of the turn that asked it. A shield that fails to build counts as
    // missing (fail closed below).
    const privacy = this.buildTurnPrivacy(input, cliTurnId, runInTurnContext);
    const callerPrivacy =
      privacy === undefined
        ? runInTurnContext(() => turnContextStore.current()?.privacyHandle)
        : undefined;
    const refused =
      privacy === undefined &&
      callerPrivacy === undefined &&
      (this.forceGuarded() || this.guardActive());
    const clock = runInTurnContext(() => frozenClockOf(turnContextStore.current(), input.userTimeZone));
    return {
      runInTurnContext,
      scope,
      clock,
      cliTurnId,
      refused,
      ...(guard ? { assertTurnOwner: guard } : {}),
      ...(privacy !== undefined ? { privacy } : {}),
      ...(callerPrivacy !== undefined ? { callerPrivacy } : {}),
    };
  }

  /** {@link CliChatAgentDeps.turnPrivacy}, `undefined` when it throws. */
  private buildTurnPrivacy(
    input: ChatTurnInput,
    cliTurnId: string,
    runInTurnContext: CapturedTurnContext['runInTurnContext'],
  ): CliTurnPrivacy | undefined {
    const build = this.deps.turnPrivacy;
    if (build === undefined) return undefined;
    try {
      return runInTurnContext(() => build(input, cliTurnId));
    } catch (error) {
      (this.deps.logger ?? consoleSpawnLogger).warn('CLI privacy handle failed (turn refused if guarded)', {
        error: error instanceof Error ? error.message : String(error),
      });
      return undefined;
    }
  }

  /**
   * #2194 — {@link CliChatAgentDeps.discretionTurnFields}: the turn's
   * discretion state goes onto the captured context (a copy of the caller's
   * turn context, or a fresh one under this CLI turn's id). One object for the
   * whole turn. A failure fails closed (see the dep).
   */
  private async beginDiscretion(
    input: ChatTurnInput,
    turnContext: CapturedTurnContext,
    cliTurnId: string,
  ): Promise<void> {
    const build = this.deps.discretionTurnFields;
    if (build === undefined) return;
    let fields: Pick<TurnContextValue, 'discretion' | 'audienceFloor' | 'consultation'>;
    try {
      fields = await turnContext.runInTurnContext(() => build(input));
    } catch (error) {
      (this.deps.logger ?? consoleSpawnLogger).warn('discretion state failed (turn labelled unreadable)', {
        error: error instanceof Error ? error.message : String(error),
      });
      fields = {
        discretion: createDiscretionTurnState({
          initial: unionLabels([{ kind: 'context', key: 'unreadable', readers: UNKNOWN_READERS }]),
        }),
      };
    }
    const parent = turnContext.runInTurnContext(() => turnContextStore.current());
    const agentSlug = this.deps.dispatch.agentSlug;
    turnContext.scope.value = {
      ...(parent ?? {
        ...(agentSlug !== undefined ? { agentSlug } : {}),
      }),
      // #2376 / ADR-0340 — the turn's frozen clock (see `CapturedTurnContext.clock`).
      ...turnContext.clock,
      // A channel's outer scope carries a placeholder id (`''`, or the web
      // chat's marked `http-chat-<scope>`, #1921); the audit rows of this turn
      // name the CLI turn instead.
      turnId: parent?.turnId && parent.turnIdIsPlaceholder !== true ? parent.turnId : cliTurnId,
      turnIdIsPlaceholder: false,
      // #1960 (ADR-0178) — the turn's room, as the in-process turn states it
      // (`input.sessionScope ?? turnId`). Attachment bindings are keyed on it:
      // without it a loopback `read_attachment` has no room and is refused.
      sessionScope: parent?.sessionScope ?? input.sessionScope ?? (parent?.turnId || cliTurnId),
      // ADR-0044 — the box the memory binding publishes this turn's graph read
      // boundary into, shared by reference with every loopback tool call.
      // Always a fresh one, as an in-process turn starts with: a caller's box
      // would get this turn's boundary written over its own. Without a box the
      // boundary had nowhere to go and every graph read of the turn failed
      // closed.
      graphReadScope: {},
      // #2374 — the connect prompts this turn's loopback calls mint, drained
      // onto `done` (`mcpConnectRequired`). Fresh per turn, as in-process.
      mcpConnectRequests: new Map(),
      ...fields,
    };
  }

  /**
   * ADR-0195 — put the turn's own privacy handle on the captured context, so
   * the loopback tool dispatch interns every result through it
   * (`ToolDispatchService`) and the history replay masks through it
   * (`maskHistory`). Runs after `beginDiscretion`, onto the same object.
   */
  private installPrivacy(turnContext: CapturedTurnContext): void {
    const privacy = turnContext.privacy;
    if (privacy === undefined) return;
    const current =
      turnContext.scope.value ?? turnContext.runInTurnContext(() => turnContextStore.current());
    const agentSlug = this.deps.dispatch.agentSlug;
    turnContext.scope.value = {
      ...(current ?? {
        ...(agentSlug !== undefined ? { agentSlug } : {}),
      }),
      // #2376 — the turn's frozen clock, as in `beginDiscretion`.
      ...turnContext.clock,
      turnId: current?.turnId || turnContext.cliTurnId,
      graphReadScope: current?.graphReadScope ?? {},
      privacyHandle: privacy.handle,
    };
  }

  /**
   * ADR-0195 — the user message (and steering hint) as the CLI child gets
   * it: masked through the turn's own shield, or through the calling turn's
   * handle for a sub-agent. Throws on a blocked mask (fail closed).
   */
  private async maskTurnInput(
    input: ChatTurnInput,
    turnContext: CapturedTurnContext,
  ): Promise<ChatTurnInput> {
    const privacy = turnContext.privacy;
    const caller = turnContext.callerPrivacy;
    if (privacy === undefined && caller === undefined) return input;
    const mask = (text: string): Promise<string> =>
      turnContext.runInTurnContext(() =>
        privacy !== undefined ? privacy.maskUserMessage(text) : maskCallerText(caller!, text),
      );
    const extra = input.extraSystemHint;
    const { conversationContextHint: context, ...rest } = input;
    return {
      ...rest,
      userMessage: await mask(input.userMessage),
      ...(typeof extra === 'string' && extra.trim().length > 0
        ? { extraSystemHint: await mask(extra) }
        : {}),
      // #2317 (ADR-0278) — the conversation's data block is dropped, not the
      // turn, when it cannot be masked.
      ...(await maskContextOrDrop(context, mask)),
    };
  }

  /**
   * ADR-0195 / ADR-0095 — the answer of a turn whose prompt could not be
   * masked, or `undefined` when `error` is something else. Logged without
   * the text.
   */
  private maskRefusal(
    error: unknown,
    turnContext: CapturedTurnContext,
    input: ChatTurnInput,
  ): string | undefined {
    const refusal =
      error instanceof CliCallerMaskBlockedError
        ? CLI_CALLER_MASK_BLOCKED_ANSWER
        : turnContext.privacy?.refusalFor(error);
    if (refusal !== undefined) {
      (this.deps.logger ?? consoleSpawnLogger).warn('CLI turn refused: prompt masking blocked', {
        ...(input.sessionScope !== undefined ? { sessionScope: input.sessionScope } : {}),
      });
    }
    return refusal;
  }

  /** #1960 — {@link CliChatAgentDeps.bindStatedUpload} for every stated upload. */
  private async bindStatedUploads(
    input: ChatTurnInput,
    turnContext: CapturedTurnContext,
  ): Promise<void> {
    const bind = this.deps.bindStatedUpload;
    if (bind === undefined) return;
    for (const upload of input.storedAttachments ?? []) {
      try {
        await turnContext.runInTurnContext(() => bind(upload.storageKey));
      } catch (error) {
        (this.deps.logger ?? consoleSpawnLogger).warn('attachment binding failed (upload stays unreadable)', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  /** #2342 — whether {@link guardTurnAnswer} would refuse this turn's answer now. */
  private async egressRefusesNow(turnContext: CapturedTurnContext): Promise<boolean> {
    const check = this.deps.egressRefusesNow;
    return check !== undefined && (await turnContext.runInTurnContext(check));
  }

  /** #2194 — {@link CliChatAgentDeps.guardAnswer} in the turn's context. */
  private async guardTurnAnswer(
    answer: string,
    input: ChatTurnInput,
    turnContext: CapturedTurnContext,
  ): Promise<{ readonly answer: string; readonly withheld: boolean }> {
    const guardAnswer = this.deps.guardAnswer;
    if (guardAnswer === undefined) return { answer, withheld: false };
    return await turnContext.runInTurnContext(() => guardAnswer(answer, input));
  }

  /**
   * Run one turn to completion and return its answer.
   *
   * #1072 — `hooks` lets a caller watch the turn without switching to
   * `chatStream()`: every lifecycle event goes to `onEvent`, and the terminal
   * usage goes to `onUsage` once the turn has succeeded. A terminal `is_error`
   * result throws (the lifecycle raises it, #1325), so `createCliSubAgent`
   * builds its observer bridge on this method. A throwing hook is logged and
   * ignored; it can never fail the turn.
   */
  public async chat(input: ChatTurnInput, hooks?: CliChatHooks): Promise<SemanticAnswer> {
    const turnContext = this.captureTurnContext(input);
    if (turnContext.refused) return { text: this.refusalAnswer(input) };
    // Spec 2042 §5.10 — the same gateway admission as `chatStream()`: one CLI
    // run is one `run_loop` call, only inside an execution context, never
    // with a kill switch on. Without it a turn through `chat()` (sub-agents,
    // helpers) bypassed the gate entirely.
    admitModelCall('run_loop');
    const lifecycle = this.runLifecycle(input, turnContext);
    // #2194 — the answer the lifecycle released (the withheld line when the
    // egress check refused it), not the CLI's raw result.
    let releasedAnswer: string | undefined;
    let releasedWithheld = false;
    let outputs: CliTurnAttachments = {};

    while (true) {
      const step = await lifecycle.next();
      if (step.done) {
        // chat() always drains to natural completion, which returns a real
        // parser; the `undefined` case only arises from chatStream's abort
        // `.return()`, never here. Guard defensively for the widened type.
        const parser = step.value;
        if (!parser) {
          throw new Error('claude-cli turn ended without a result');
        }
        if (hooks?.onUsage) {
          const onUsage = hooks.onUsage;
          const usage = parser.usage();
          this.runHook('onUsage', () => onUsage(usage));
        }
        const disclosed = this.disclose(releasedAnswer ?? parser.finalAnswer(), input);
        // #2303 — the turn's files and diagrams, in the channel-agnostic shape.
        const attachments = toSemanticAnswer({ answer: '', toolCalls: 0, iterations: 0, ...outputs }).attachments;
        // #2374 — the servers this turn asked the user to connect, for channels
        // that show no tool output (Teams), as the in-process `chat()` does.
        // Drained either way; a withheld answer carries none of its cards.
        const drainedConnects = drainTurnMcpConnects(turnContext);
        const mcpConnectRequired = releasedWithheld ? undefined : drainedConnects;
        return {
          text: disclosed.answer,
          ...(disclosed.aiDisclosure ? { aiDisclosure: disclosed.aiDisclosure } : {}),
          ...(releasedWithheld
            ? failedContributionsField(turnContributions(turnContext).contributions)
            : turnContributions(turnContext)),
          ...(attachments ? { attachments } : {}),
          ...(mcpConnectRequired ? { mcpConnectRequired } : {}),
        };
      }
      if (step.value.type === 'done') {
        releasedAnswer = step.value.answer;
        releasedWithheld = this.withheldDones.has(step.value);
        outputs = {
          ...(step.value.attachments ? { attachments: step.value.attachments } : {}),
          ...(step.value.fileAttachments ? { fileAttachments: step.value.fileAttachments } : {}),
        };
      }
      // ADR 0368: a non-streamed turn lists the tool calls its run reports.
      noteLiveTurnEvent(step.value);
      if (hooks?.onEvent) {
        const onEvent = hooks.onEvent;
        const event = step.value;
        this.runHook('onEvent', () => onEvent(event));
      }
    }
  }

  /** #2303 — {@link CliChatAgentDeps.drainTurnAttachments} in the turn's
   *  context; a failing drain delivers nothing and never breaks the turn. */
  private drainTurnOutputs(turnContext: CapturedTurnContext): CliTurnAttachments {
    const drain = this.deps.drainTurnAttachments;
    if (drain === undefined) return {};
    try {
      const drained = turnContext.runInTurnContext(() => drain());
      return {
        ...(drained.attachments?.length ? { attachments: drained.attachments } : {}),
        ...(drained.fileAttachments?.length ? { fileAttachments: drained.fileAttachments } : {}),
      };
    } catch (error) {
      (this.deps.logger ?? consoleSpawnLogger).warn('CLI turn attachment drain failed', {
        error: error instanceof Error ? error.message : String(error),
      });
      return {};
    }
  }

  /** #1582 — {@link CliChatAgentDeps.discloseAnswer}; the answer unchanged
   *  when unwired. */
  private disclose(
    answer: string,
    input: ChatTurnInput,
  ): { readonly answer: string; readonly aiDisclosure?: AiDisclosure } {
    return this.deps.discloseAnswer ? this.deps.discloseAnswer(answer, input) : { answer };
  }

  private runHook(name: string, fn: () => void): void {
    try {
      fn();
    } catch (error) {
      (this.deps.logger ?? consoleSpawnLogger).warn('chat hook threw', {
        hook: name,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * Deliberately NOT an async generator (#1016). An `async *` method's body
   * runs on the first `.next()`, so capturing the async context inside it
   * would snapshot whoever iterates rather than whoever called. This plain
   * method captures synchronously at call time and hands the result to the
   * generator below.
   */
  public chatStream(
    input: ChatTurnInput,
    observer?: ChatStreamObserver,
  ): AsyncGenerator<ChatStreamEvent> {
    const turnContext = this.captureTurnContext(input);
    if (turnContext.refused) {
      return refusedTurnStream(this.refusalAnswer(input), this.deps.drainTurnCards);
    }
    return this.streamTurn(input, turnContext, observer);
  }

  /**
   * #1535 / ADR-0195 — a turn that must be guarded (the org policy
   * `IDARIA_PRIVACY_FORCE_GUARDED`, or an installed guard) and has no privacy
   * handle is refused before anything is spawned (`CapturedTurnContext.refused`).
   * Read per turn, like the in-process check.
   */
  private forceGuarded(): boolean {
    return isPrivacyForceGuarded(this.deps.policyEnv ?? process.env);
  }

  /** ADR-0017 — a guard that fails to answer counts as active (fail closed). */
  private guardActive(): boolean {
    try {
      return this.deps.privacyGuarded?.() === true;
    } catch {
      return true;
    }
  }

  /** The refusal for `input`'s language, logged for the operator. */
  private refusalAnswer(input: ChatTurnInput): string {
    const cause = this.forceGuarded() ? CLI_PRIVACY_SHIELD_REQUIRED_LOG : CLI_PRIVACY_GUARD_ACTIVE_LOG;
    (this.deps.logger ?? consoleSpawnLogger).warn(cause, {
      ...(input.sessionScope !== undefined ? { sessionScope: input.sessionScope } : {}),
    });
    return cliPrivacyShieldRequiredAnswer(this.deps.noticeLocale?.(input));
  }

  private async *streamTurn(
    input: ChatTurnInput,
    turnContext: CapturedTurnContext,
    _observer?: ChatStreamObserver,
  ): AsyncGenerator<ChatStreamEvent> {
    // #2090 — one CLI run is one model call for the gate: the CLI owns its
    // loop, and the kernel cannot see inside it. Spec 2042 §5.10: the
    // gateway operation `run_loop`, only ever inside an agent turn.
    admitModelCall('run_loop');
    const lifecycle = this.runLifecycle(input, turnContext);
    let finished = false;
    // #1102 — the interactive cards are drained exactly once per turn: on the
    // `done` event when there is one, otherwise in `finally` (so an errored or
    // aborted turn still clears the tool state and cannot leak a stale card
    // into the next turn).
    let cardsDrained = false;

    try {
      while (true) {
        const step = await lifecycle.next();
        if (step.done) {
          finished = true;
          return;
        }

        if (step.value.type === 'done' && !cardsDrained) {
          cardsDrained = true;
          const disclosed = this.disclose(step.value.answer, input);
          // Drained either way (the tool state must not leak into the next
          // turn); a withheld answer carries none of its cards.
          // In the turn's context: the connect prompts live on it (#2374).
          const drainCards = this.deps.drainTurnCards;
          const cards = drainCards ? turnContext.runInTurnContext(() => drainCards()) : {};
          yield {
            ...step.value,
            ...(this.withheldDones.has(step.value) ? {} : cards),
            answer: disclosed.answer,
            ...(disclosed.aiDisclosure ? { aiDisclosure: disclosed.aiDisclosure } : {}),
          };
        } else {
          yield step.value;
        }
      }
    } catch (error) {
      yield {
        type: 'error',
        message: error instanceof Error ? error.message : String(error),
      };
    } finally {
      if (!cardsDrained) {
        // Clear any card state a failed turn left behind; the result is
        // discarded (there is no `done` event to carry it).
        this.deps.drainTurnCards?.();
      }
      if (!finished) {
        await lifecycle.return(undefined);
      }
    }
  }

  private composePrompt(
    input: ChatTurnInput,
    priorTurns: readonly CliPriorTurn[],
    recalledContext?: string,
    /** #2341 — a replayed answer or the recall was masked: say why its names look different. */
    replayMasked = false,
    /** #2376 — the turn's frozen date header (date, clock time, zone). */
    dateHeader?: string,
  ): string {
    const lines: string[] = [];

    // #2376 / ADR-0340 — the turn's date and clock time, as the in-process
    // turn gets them in its uncached date block. It rides stdin, not the
    // `--system-prompt`, so the CLI's cached system prompt stays the same
    // across turns.
    if (dateHeader !== undefined && dateHeader.length > 0) {
      lines.push(`System Hint: ${dateHeader}`);
    }

    // #1391 — the graph recall rides stdin like the replayed history, never
    // argv: it can hold other chats' content (in `members` mode other
    // people's knowledge), which `ps` / `/proc/<pid>/cmdline` would expose to
    // anything else in the container, and one argv string is capped at
    // 128 KiB on Linux (E2BIG fails the spawn).
    const recalled = recalledContext?.trim();
    if (recalled !== undefined && recalled.length > 0) {
      lines.push(`System Hint: ${RECALLED_CONTEXT_HEADING}`);
      lines.push(neutralizeRoleMarkers(recalled));
    }

    // The canvas protocol directive moved out of userMessage into
    // fixedSystemHint; without this line a canvas turn on the CLI backend
    // would lose its instructions.
    if (isToolsOffTurn(input)) {
      lines.push(`System Hint: ${neutralizeRoleMarkers(TOOLS_OFF_DIRECTIVE)}`);
    }
    // #1770 / ADR 0242 — nobody is present on a routine run or trigger firing.
    if (isUnattendedTurn(input)) {
      lines.push(`System Hint: ${neutralizeRoleMarkers(UNATTENDED_DIRECTIVE)}`);
    }

    if (typeof input.fixedSystemHint === 'string' && input.fixedSystemHint.trim().length > 0) {
      lines.push(`System Hint: ${neutralizeRoleMarkers(input.fixedSystemHint)}`);
    }

    if (typeof input.extraSystemHint === 'string' && input.extraSystemHint.trim().length > 0) {
      lines.push(`System Hint: ${neutralizeRoleMarkers(input.extraSystemHint)}`);
    }
    // #2300 / ADR-0265 — the CLI cannot take a replayed tool round: a
    // data-free note only, the fast lane's raw output stays out of the prompt.
    if (input.fastLaneCall !== undefined) {
      lines.push(`System Hint: ${neutralizeRoleMarkers(fastLaneCliHint(input.fastLaneCall))}`);
    }

    // #2341 — kernel prose, data-free (`replayedAnswerNote.ts`).
    if (replayMasked) {
      lines.push(`System Hint: ${neutralizeRoleMarkers(REPLAYED_ANSWER_MASKED_NOTE)}`);
    }

    // #2317 (ADR-0278) — the conversation's data block (routine deliveries).
    if (typeof input.conversationContextHint === 'string' && input.conversationContextHint.trim().length > 0) {
      lines.push(`System Hint: ${neutralizeRoleMarkers(input.conversationContextHint)}`);
    }

    for (const turn of priorTurns) {
      // #1983 — a stored transcript chunk replays as quoted recording content.
      lines.push(
        replayUserLine(truncateReplay(turn.userMessage, REPLAY_USER_MAX_CHARS), neutralizeRoleMarkers),
      );
      lines.push(
        `Assistant: ${neutralizeRoleMarkers(
          truncateReplay(turn.assistantAnswer, REPLAY_ASSISTANT_MAX_CHARS),
        )}`,
      );
    }

    // The live message rides the same newline-delimited transcript, so it gets
    // the same treatment — the boundaries in this prompt must come from the
    // agent, never from content.
    lines.push(`User: ${neutralizeRoleMarkers(input.userMessage)}`);
    return lines.join('\n');
  }

  /**
   * Issue #1087 — the turn's conversation history, and whether the runtime was
   * actually able to establish it.
   *
   * Precedence: a caller that assembled `priorTurns` itself wins; otherwise the
   * injected {@link CliChatAgentDeps.sessionTail} is read for this turn's
   * `sessionScope`. A missing supplier, a scope-less turn, a throwing read, or
   * a replay the privacy handle refuses all resolve to `available: false` — the
   * turn still runs, and the system prompt discloses the gap.
   */
  private async resolveHistory(
    input: ChatTurnInput,
    turnContext: CapturedTurnContext,
  ): Promise<ResolvedCliHistory> {
    const limit = Math.max(
      0,
      Math.trunc(this.deps.sessionTailSize ?? DEFAULT_CLI_SESSION_TAIL_SIZE),
    );

    const callerTurns = input.priorTurns ?? [];
    if (callerTurns.length > 0) {
      // A channel that assembles its own history owns its depth, exactly as on
      // the in-process path — `sessionTailSize` budgets the tail READ below,
      // not what a caller hands over. The per-turn size budget still applies.
      return this.maskHistory(callerTurns, turnContext);
    }

    if (
      limit === 0 ||
      this.deps.sessionTail === undefined ||
      input.sessionScope === undefined
    ) {
      // `limit === 0` is an operator who turned the tail read off; the model
      // still has to know it is answering without the chat's earlier turns.
      // Handled here rather than by `slice`, where `-0` returns the WHOLE array.
      return { turns: [], available: false };
    }

    const deadlineMs = this.deps.sessionTailTimeoutMs ?? DEFAULT_SESSION_TAIL_TIMEOUT_MS;
    let tail: readonly CliPriorTurn[] | undefined;
    let timer: NodeJS.Timeout | undefined;
    // The deadline RESOLVES with a sentinel rather than rejecting, and the
    // loser of the race is settled in `finally`. A racer that can never settle
    // (a rejection the timer clears, say) leaks a pending promise per turn —
    // node's test runner reports exactly that, and nothing collects it in
    // production either.
    let settleDeadline: ((outcome: typeof TAIL_READ_TIMED_OUT) => void) | undefined;
    try {
      const outcome = await Promise.race([
        this.deps.sessionTail(input.sessionScope, limit),
        new Promise<typeof TAIL_READ_TIMED_OUT>((resolve) => {
          settleDeadline = resolve;
          // Deliberately NOT unref'd: an unref'd deadline does not hold the
          // event loop, so a process with nothing else pending exits (or, under
          // the test runner, reports the awaited race as never settling) rather
          // than applying the deadline. It is cleared in `finally` the moment
          // the read settles, so it holds the loop only while a read is live.
          timer = setTimeout(() => { resolve(TAIL_READ_TIMED_OUT); }, deadlineMs);
        }),
      ]);
      if (outcome === TAIL_READ_TIMED_OUT) {
        (this.deps.logger ?? consoleSpawnLogger).warn('session tail read timed out', {
          sessionScope: input.sessionScope,
          deadlineMs,
        });
        return { turns: [], available: false };
      }
      tail = outcome;
    } catch (error) {
      // A history read is never worth a failed turn — degrade to a single shot
      // that SAYS it has no history rather than one that denies the chat.
      (this.deps.logger ?? consoleSpawnLogger).warn('session tail read failed', {
        sessionScope: input.sessionScope,
        error: error instanceof Error ? error.message : String(error),
      });
      return { turns: [], available: false };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      settleDeadline?.(TAIL_READ_TIMED_OUT);
    }

    // A scope the supplier cannot read is an undisclosed memory gap, not an
    // empty chat — it must not pass as a genuine first turn.
    if (tail === undefined) return { turns: [], available: false };

    // The window is this agent's contract, not the supplier's: a supplier that
    // over-delivers must not silently widen the replay.
    return this.maskHistory(tail.slice(-limit), turnContext);
  }

  /**
   * Mask replayed turns through this turn's privacy handle before they reach
   * the child, the way the in-process path does (`maskPriorTurnsForWire` in
   * `orchestrator.ts`): persisted turns hold RESTORED real values, so replaying
   * them raw would undo turn N's masking on turn N+1.
   *
   * Empty/whitespace pairs are dropped first, so a failed prior turn cannot
   * poison the context. A `blocked` masking outcome drops the whole replay
   * (and reports `available: false`) rather than failing the turn — history is
   * an enhancement, and a blocked history must not become raw history.
   *
   * ADR-0195 — the handle is the turn's own (`installPrivacy`) or, for a
   * sub-agent, the calling turn's. Without one (an unguarded instance) the
   * replay goes out as stored; a guarded turn without a handle never gets
   * here (`CapturedTurnContext.refused`).
   */
  private async maskHistory(
    turns: readonly CliPriorTurn[],
    turnContext: CapturedTurnContext,
  ): Promise<ResolvedCliHistory> {
    // #2003 — replayed answers lose the AI-disclosure line (the delivery
    // boundary's marking, not the agent's words) before anything else.
    const usable = turns
      .map((turn) => ({
        ...turn,
        assistantAnswer: stripKnownAiDisclosureLines(turn.assistantAnswer),
      }))
      .filter(
        (turn) =>
          turn.userMessage.trim().length > 0 && turn.assistantAnswer.trim().length > 0,
      );
    // Read through the context CAPTURED at the public entry point, never the
    // ambient one: this runs in the `runLifecycle` generator body, which is
    // resumed in the async context of whoever calls `.next()` (#1016, OM-82).
    // The HTTP route happens to wrap the iteration in `turnContext.runGenerator`,
    // but `createOrchestratorDispatcher` `yield*`s the stream with no wrapper at
    // all — so an ambient read would resolve `undefined` on channel turns and
    // replay restored real values raw, indistinguishably from "no provider
    // installed".
    // Turns that were supplied but all filtered away are a gap, not an empty
    // chat: something WAS there and none of it is replayable, so the model has
    // to be told rather than left to conclude the chat is new.
    const available = usable.length > 0 || turns.length === 0;
    const privacy = turnContext.runInTurnContext(
      () => turnContextStore.current()?.privacyHandle,
    );
    if (privacy === undefined || usable.length === 0) {
      return { turns: usable, available };
    }

    const masked: CliPriorTurn[] = [];
    let answersMasked = false;
    try {
      for (const turn of usable) {
        const userMessage = await maskReplayedText(privacy, turn.userMessage);
        const assistantAnswer = await maskReplayedAnswerText(privacy, turn.assistantAnswer);
        if (userMessage === undefined || assistantAnswer === undefined) {
          (this.deps.logger ?? consoleSpawnLogger).warn(
            'prior-turn masking blocked; replaying no history this turn',
          );
          return { turns: [], available: false };
        }
        if (assistantAnswer !== turn.assistantAnswer) answersMasked = true;
        masked.push({ userMessage, assistantAnswer });
      }
    } catch (error) {
      // A privacy provider that THROWS (service unreachable, adapter bug) must
      // degrade the same way a blocked one does: the turn runs without history
      // and says so. Raw history is never the fallback.
      (this.deps.logger ?? consoleSpawnLogger).warn('prior-turn masking failed', {
        error: error instanceof Error ? error.message : String(error),
      });
      return { turns: [], available: false };
    }
    return { turns: masked, available, answersMasked };
  }

  /**
   * #1391 — {@link CliChatAgentDeps.recallContext}, never failing the turn.
   * Run in the context captured at the public entry: the recall reads the
   * turn's audience and graph boundary from it, and this generator body is
   * resumed in whoever calls `.next()` (#1016).
   */
  private async recallTurnContext(
    input: ChatTurnInput,
    turnContext: CapturedTurnContext,
  ): Promise<CliRecalledContext> {
    const recallContext = this.deps.recallContext;
    if (recallContext === undefined || input.sessionScope === undefined) return {};
    const deadlineMs = this.deps.recallTimeoutMs ?? DEFAULT_RECALL_TIMEOUT_MS;
    try {
      const outcome = await raceRecallDeadline(
        turnContext.runInTurnContext(() => recallContext(input)),
        deadlineMs,
      );
      if (outcome === RECALL_TIMED_OUT) {
        (this.deps.logger ?? consoleSpawnLogger).warn('context recall timed out (turn runs without it)', {
          sessionScope: input.sessionScope,
          deadlineMs,
        });
        return {};
      }
      return outcome;
    } catch (error) {
      (this.deps.logger ?? consoleSpawnLogger).warn('context recall failed (turn runs without it)', {
        sessionScope: input.sessionScope,
        error: error instanceof Error ? error.message : String(error),
      });
      return {};
    }
  }

  /**
   * #1102 — {@link CliChatAgentDeps.bindTurnMemory}, in the context captured at
   * the public entry (the binder reads the turn's origin and graph boundary
   * from it). A failure denies the tool for this turn; it never widens it.
   */
  private async bindMemory(
    input: ChatTurnInput,
    turnContext: CapturedTurnContext,
  ): Promise<CliTurnMemory | undefined> {
    const bindTurnMemory = this.deps.bindTurnMemory;
    if (bindTurnMemory === undefined) return undefined;
    // Same budget as the recall: in `members` mode the binding awaits roster
    // and identity lookups while this turn holds a concurrency permit.
    const deadlineMs = this.deps.recallTimeoutMs ?? DEFAULT_RECALL_TIMEOUT_MS;
    try {
      const outcome = await raceRecallDeadline(
        turnContext.runInTurnContext(() => bindTurnMemory(input)),
        deadlineMs,
      );
      if (outcome === RECALL_TIMED_OUT) {
        (this.deps.logger ?? consoleSpawnLogger).warn('memory binding timed out (no memory tool this turn)', {
          deadlineMs,
        });
        return undefined;
      }
      return outcome;
    } catch (error) {
      (this.deps.logger ?? consoleSpawnLogger).warn('memory binding failed (no memory tool this turn)', {
        error: error instanceof Error ? error.message : String(error),
      });
      return undefined;
    }
  }

  /** #1391 — {@link CliChatAgentDeps.recordTurn}, never failing the turn. */
  private async recordCompletedTurn(
    input: ChatTurnInput,
    turnContext: CapturedTurnContext,
    turn: CliCompletedTurn,
  ): Promise<CliTurnRecord> {
    const recordTurn = this.deps.recordTurn;
    if (recordTurn === undefined) return {};
    try {
      return await turnContext.runInTurnContext(() => recordTurn(input, turn));
    } catch (error) {
      (this.deps.logger ?? consoleSpawnLogger).warn('turn record failed (answer released)', {
        sessionScope: input.sessionScope,
        error: error instanceof Error ? error.message : String(error),
      });
      return {};
    }
  }

  private buildMcpConfig(url: string, bearer: string): string {
    return JSON.stringify({
      mcpServers: {
        [IDARIA_MCP_SERVER_NAME]: {
          type: 'http',
          url,
          headers: {
            Authorization: `Bearer ${bearer}`,
          },
        },
      },
    });
  }

  private async *runLifecycle(
    input: ChatTurnInput,
    turnContext: CapturedTurnContext,
  ): AsyncGenerator<ChatStreamEvent, StreamJsonParser | undefined> {
    const parser = new StreamJsonParser();
    // #2217 — a tool-less turn offers the CLI nothing: no loopback server,
    // an mcp-config without servers, nothing pre-approved. The init check
    // below then expects exactly zero idaria tools.
    const toolsOff = isToolsOffTurn(input);
    let tools = toolsOff ? [] : this.deps.dispatch.listDispatchableToolSpecs();
    // #1770 / ADR 0242 — an unattended turn offers no interactive tool here either.
    if (isUnattendedTurn(input)) tools = tools.filter((t) => !UNATTENDED_DROPPED_TOOLS.has(t.name));
    const bearer = randomUUID();
    // #1098 — the cost-ledger turn key. Minted per turn (at the public entry,
    // ADR-0195: the privacy handle is keyed by it) so two turns of one session
    // stay separable; the session mirrors the orchestrator's
    // `sessionScope ?? turnId`.
    const cliTurnId = turnContext.cliTurnId;
    const privacy = turnContext.privacy;
    // ADR-0195 — the receipt is drained exactly once: onto the `done`, or in
    // `finally` for a turn that failed or was refused.
    let privacyFinalized = privacy === undefined;
    // ADR-0195 — streamed text is restored before the client sees it; set
    // once the prompt is masked (the map is complete then).
    let streamRestorer: StreamSurrogateRestorer | undefined;
    const createLoopbackServer =
      this.deps.createLoopbackServer ??
      ((serverDeps: {
        readonly dispatch: LoopbackDispatch;
        readonly bearer: string;
        readonly tools: readonly DispatchableToolSpec[];
        readonly runInTurnContext?: <T>(fn: () => T) => T;
        readonly assertTurnOwner?: () => void;
      }) => new LoopbackMcpServer(serverDeps));

    let server: LoopbackMcpServer | undefined;
    let handle: LoopbackMcpServerHandle | undefined;
    let tempDir: string | undefined;
    let child: ChildProcessWithoutNullStreams | undefined;
    let closePromise: Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }> | undefined;
    let overallTimer: NodeJS.Timeout | undefined;
    let idleTimer: NodeJS.Timeout | undefined;
    // Spec 2042 §5.10 — the kernel cannot see inside the CLI's loop, so a
    // running turn polls the kill switches and ends itself.
    let haltTimer: NodeJS.Timeout | undefined;
    let pendingFailure: Error | undefined;
    let stderr = '';
    let stdoutBuffer = '';
    let stdoutDone = false;
    let permitAcquired = false;
    let closeInfo: { readonly code: number | null; readonly signal: NodeJS.Signals | null } | undefined;
    const lineQueue: string[] = [];
    let lineWaiter: (() => void) | undefined;
    let terminalDone: Extract<ChatStreamEvent, { type: 'done' }> | undefined;
    // #2194 — what the client was shown before the `done`, to take back when
    // the answer is withheld.
    let streamedChars = 0;
    const toolTrace = new CliToolTrace();

    const wakeReader = (): void => {
      if (lineWaiter === undefined) {
        return;
      }

      const resolve = lineWaiter;
      lineWaiter = undefined;
      resolve();
    };

    const finishStdout = (): void => {
      if (stdoutDone) {
        return;
      }

      if (stdoutBuffer.length > 0) {
        lineQueue.push(stdoutBuffer);
        stdoutBuffer = '';
      }

      stdoutDone = true;
      wakeReader();
    };

    const resetIdleTimer = (): void => {
      if (idleTimer !== undefined) {
        clearTimeout(idleTimer);
      }

      idleTimer = setTimeout(() => {
        const timeoutError = new Error(
          `CLI idle timeout after ${this.deps.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS}ms`,
        );
        if (pendingFailure === undefined) {
          pendingFailure = timeoutError;
        }
        if (child !== undefined && child.exitCode === null && child.signalCode === null) {
          child.kill('SIGTERM');
        }
        wakeReader();
      }, this.deps.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS);
    };

    const failRuntime = (error: Error): void => {
      if (pendingFailure !== undefined) {
        return;
      }

      pendingFailure = error;
      if (child !== undefined && child.exitCode === null && child.signalCode === null) {
        child.kill('SIGTERM');
      }
      wakeReader();
    };

    try {
      await this.turnSemaphore.acquire();
      permitAcquired = true;

      // #2194 — the discretion state first: the memory binding, the recall
      // and every loopback tool call label the turn through it.
      await this.beginDiscretion(input, turnContext, cliTurnId);
      // ADR-0195 — the handle on the same context object, before the memory
      // binding, the recall and every loopback call read it.
      this.installPrivacy(turnContext);
      // #1960 (ADR-0178) — bind the adapter-stated uploads to this turn's room,
      // as the in-process ingest does, so the loopback `read_attachment` can
      // read them. A failure leaves them unreadable, never readable elsewhere.
      await this.bindStatedUploads(input, turnContext);

      // #1102 — `memory` only with a handler bound to THIS turn; refused
      // outright otherwise.
      // A tool-less turn binds no `memory` either: nothing could call it.
      const memory = toolsOff ? undefined : await this.bindMemory(input, turnContext);
      let callerTools: readonly DispatchableToolSpec[] = [];
      if (!toolsOff) {
        if (memory !== undefined) {
          tools = withCliMemoryTool(tools);
        }
        // ADR-0195 — the v4 verb + render tools over the same server, and
        // every call through the shield (inputs restored, results re-masked).
        if (privacy !== undefined && privacy.tools.length > 0) {
          tools = [...tools, ...privacy.tools];
        }
        // #2301 / ADR-0268 — a sub-agent asked inside a guarded turn works
        // under that turn's handle: v4 verb tools, restored inputs, re-masked
        // results (the render stays with the calling turn).
        callerTools =
          privacy === undefined && turnContext.callerPrivacy !== undefined
            ? callerPrivacyTools(turnContext.callerPrivacy)
            : [];
        if (callerTools.length > 0) tools = [...tools, ...callerTools];
        const memoryDispatch = turnMemoryDispatch(this.deps.dispatch, memory?.handler);
        const dispatch: LoopbackDispatch =
          privacy !== undefined
            ? privacy.wrapDispatch(memoryDispatch)
            : turnContext.callerPrivacy !== undefined
              ? withCallerPrivacyDispatch(turnContext.callerPrivacy, memoryDispatch)
              : memoryDispatch;

        server = createLoopbackServer({
          dispatch,
          bearer,
          tools,
          // #1016 — the context captured at the public entry, not whatever is
          // ambient here in the generator body.
          runInTurnContext: turnContext.runInTurnContext,
          ...(turnContext.assertTurnOwner
            ? { assertTurnOwner: turnContext.assertTurnOwner }
            : {}),
        });
        handle = await server.start();
      }

      tempDir = await mkdtemp(join(tmpdir(), 'idaria-cli-'));
      const configPath = join(tempDir, 'mcp-config.json');
      await writeFile(
        configPath,
        handle === undefined ? EMPTY_MCP_CONFIG : this.buildMcpConfig(handle.url, bearer),
        { mode: 0o600 },
      );

      // #1087 — resolved BEFORE argv: the system prompt has to disclose whether
      // this turn carries the chat's earlier turns, and the composed prompt
      // below is the only place they can be replayed.
      const history = await this.resolveHistory(input, turnContext);
      const recalled = await this.recallTurnContext(input, turnContext);
      for (const event of recalled.events ?? []) {
        yield event;
      }

      // ADR-0195 — nothing reaches the child unmasked under a guard: the
      // message, the steering hint and the recalled context go through the
      // turn's handle (the history did in `resolveHistory`). A blocked mask
      // ends the turn here with the privacy notice, before the spawn.
      let wireInput: ChatTurnInput;
      let wireRecalled = recalled.text;
      try {
        wireInput = await this.maskTurnInput(input, turnContext);
        if (privacy !== undefined && wireRecalled !== undefined && wireRecalled.trim().length > 0) {
          const text = wireRecalled;
          wireRecalled = await turnContext.runInTurnContext(() => privacy.maskRecalled(text));
        }
      } catch (error) {
        const refusal = this.maskRefusal(error, turnContext, input);
        if (refusal === undefined) throw error;
        yield { type: 'done', answer: refusal, toolCalls: 0, iterations: 0 };
        return parser;
      }
      if (privacy !== undefined) {
        const restore = await turnContext.runInTurnContext(() => privacy.streamRestorer());
        if (restore !== undefined) streamRestorer = new StreamSurrogateRestorer(restore);
      }

      const cliBinary = this.deps.resolveCliBinary?.() ?? DEFAULT_CLI_BINARY;
      // OM-85 — probe (cached) before building argv; unknown → no `--restricted`.
      const cliVersion = await (this.deps.resolveCliVersion ?? resolveCliVersion)(cliBinary);
      const spawnTimeoutMs = resolveCliSpawnTimeoutMs(this.deps.spawnTimeoutMs);
      const logger = this.deps.logger ?? consoleSpawnLogger;

      const argv = [
        '-p',
        '--output-format',
        'stream-json',
        '--include-partial-messages',
        '--verbose',
        // OM-81 (#991, #1007, #1014) — the permission boundary, defined once in
        // `cliSpawnGate.ts` and shared with the completion adapter so a spawn
        // site cannot carry half of it. See that module for what each flag is
        // for and for what these flags do NOT close.
        ...buildCliToolGateArgv({
          mcpConfigPath: configPath,
          ...(toolsOff ? {} : { allowedTools: `${IDARIA_MCP_TOOL_PREFIX}*` }),
          ...(cliVersion !== undefined ? { cliVersion } : {}),
        }),
        '--model',
        this.deps.model ?? DEFAULT_MODEL,
        // OM-83 (#992) — replace, do not append. With `--append-system-prompt`
        // the CLI's own identity stayed primary and the model told users it
        // was "Claude Code in the middleware repo", sending them out of the
        // idaria chat they were already in.
        '--system-prompt',
        composeCliSystemPrompt(
          // ADR-0195 — the data-plane contract, as the in-process prompt has it.
          privacy !== undefined && !toolsOff && privacy.tools.length > 0
            ? `${this.deps.systemPrompt ?? ''}\n${privacy.directive}`
            : !toolsOff && callerTools.length > 0
              ? `${this.deps.systemPrompt ?? ''}\n${CALLER_PRIVACY_SUB_AGENT_DIRECTIVE}`
              : this.deps.systemPrompt,
          // #1102 — derive the honesty sentence from what THIS turn actually
          // advertised, so it names only genuinely-absent capabilities.
          absentKernelCapabilities(tools.map((tool) => tool.name)),
          {
            // Disclose the gap on CHAT turns only. A CLI sub-agent
            // (`cliSubAgent.ts`) is a single-shot question answerer with no
            // chat and no `sessionScope`; telling it to report missing earlier
            // messages would put that disclaimer into the string its tool call
            // returns to the parent.
            conversationHistoryAvailable:
              input.sessionScope === undefined ? undefined : history.available,
            ...(memory !== undefined ? { memoryInstructions: memory.instructions } : {}),
          },
        ),
      ];

      // OM-94 — the argv shape without the prompt (which travels on stdin) and
      // without the deny list (104 names that never change between turns).
      logger.info('spawning claude CLI', {
        binary: cliBinary,
        cliVersion: cliVersion ?? 'unknown',
        restrictedFlag: argv.includes('--restricted'),
        model: this.deps.model ?? DEFAULT_MODEL,
        spawnTimeoutMs,
        idleTimeoutMs: this.deps.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS,
        tools: tools.length,
        // #1581 — the names, so a log shows whether `memory` was offered.
        toolNames: tools.map((tool) => tool.name),
      });

      // Spec 2042 §5.10 — the CLI runs in the kernel's profile, which holds
      // only the login; an instruction file in it refuses the spawn.
      assertCliProfileClean();
      child = (this.deps.spawnFn ?? nodeSpawn)(
        cliBinary,
        argv,
        {
          env: this.buildEnv(),
          // #1014 — the CLI hardcodes CLAUDE.md / AGENTS.md discovery and only
          // `--bare` skips it (and `--bare` never reads OAuth, so it would
          // break the subscription login). Without a cwd the child inherited
          // the middleware process's directory, so any CLAUDE.md at or above
          // it was injected into a turn that also carries end-user text. The
          // temp dir holds nothing but the mcp-config we just wrote.
          cwd: tempDir,
          stdio: ['pipe', 'pipe', 'pipe'],
        },
      ) as ChildProcessWithoutNullStreams;

      closePromise = new Promise((resolve) => {
        child!.once('close', (code, signal) => {
          closeInfo = { code, signal };
          finishStdout();
          resolve(closeInfo);
        });
      });

      child.once('error', (error) => {
        failRuntime(error instanceof Error ? error : new Error(String(error)));
      });
      child.stdin.on('error', (error) => {
        failRuntime(error instanceof Error ? error : new Error(String(error)));
      });
      child.stdout.on('error', (error) => {
        failRuntime(error instanceof Error ? error : new Error(String(error)));
      });
      child.stderr.on('error', (error) => {
        failRuntime(error instanceof Error ? error : new Error(String(error)));
      });

      child.stdout.on('data', (chunk: Buffer | string) => {
        resetIdleTimer();
        stdoutBuffer += chunk.toString();
        const lines = stdoutBuffer.split('\n');
        stdoutBuffer = lines.pop() ?? '';
        lineQueue.push(...lines);
        wakeReader();
      });

      child.stdout.on('end', () => {
        finishStdout();
      });

      child.stderr.on('data', (chunk: Buffer | string) => {
        stderr += chunk.toString();
      });

      overallTimer = setTimeout(() => {
        logger.warn('claude CLI turn timed out', { spawnTimeoutMs, stderr: firstLine(stderr) });
        failRuntime(
          new Error(
            // OM-100b — `lastTurnOutcome.classifyTurnError` matches this
            // wording to tell a budget overrun apart from a generic failure.
            // Changing "CLI timed out after <n>ms" degrades that card to a
            // nameless error; change both together.
            `CLI timed out after ${spawnTimeoutMs}ms ` +
              `(raise ${CLI_SPAWN_TIMEOUT_ENV_KEY} for turns that run several tools)`,
          ),
        );
      }, spawnTimeoutMs);

      // Spec 2042 §5.10 — runaway protection: an instance or agent kill switch
      // ends a running CLI turn, which the gate cannot do from inside.
      const haltedAgent = this.deps.dispatch.agentSlug;
      haltTimer = setInterval(() => {
        const halt = modelCallHaltFor(haltedAgent);
        if (halt === undefined) return;
        logger.warn('claude CLI turn stopped by a kill switch', { agent: haltedAgent ?? 'default' });
        failRuntime(new ModelCallRefusedError('kill_switch', `stopped by an operator (${halt})`));
      }, CLI_HALT_POLL_MS);
      haltTimer.unref();

      resetIdleTimer();

      // We send one fully composed plain-text prompt so the child process stays stateless and
      // deterministic for tests; replaying prior turns here mirrors the CLI's single-shot mode.
      // #2341 — a masked replayed answer or a masked recall block gets the note.
      const replayMasked = history.answersMasked === true || wireRecalled !== recalled.text;
      const { clock } = turnContext;
      const dateHeader = buildDateHeader(clock.turnDate, new Date(clock.turnStartedAt), clock.turnTimeZone);
      child.stdin.end(this.composePrompt(wireInput, history.turns, wireRecalled, replayMasked, dateHeader));

      // #2342 / ADR-0316 — tool outputs wait for the answer's egress check.
      const toolOutputs = new ToolOutputHold(() => this.egressRefusesNow(turnContext));
      while (true) {
        while (lineQueue.length > 0) {
          const line = lineQueue.shift();
          if (line === undefined) {
            continue;
          }

          for (const event of parser.push(line)) {
            if (event.type === 'done') {
              // #1325 — held back until the exit checks below have passed: a
              // `done` is the terminal SUCCESS event, and once it is out a
              // later failure can only add an `error` after it.
              terminalDone = event;
              continue;
            }
            toolTrace.observe(event);
            if (streamRestorer !== undefined) {
              // ADR-0195 — a surrogate split across chunks restores whole;
              // held-back text goes out before any other event, in order.
              const shown =
                event.type === 'text_delta' ? streamRestorer.push(event.text) : streamRestorer.flush();
              if (shown.length > 0) {
                streamedChars += shown.length;
                yield { type: 'text_delta', text: shown };
              }
              if (event.type === 'text_delta') continue;
            }
            if (event.type === 'text_delta') streamedChars += event.text.length;
            yield* await toolOutputs.pass(event);
          }
          // #1581 — the CLI reports what it actually loaded before the first
          // model request. Without idaria's tools the model writes tool calls
          // as text and claims a write that never happened, so the turn ends
          // here with an honest error instead.
          const init = parser.takeInit();
          if (init !== undefined) {
            const missing = checkCliInit(
              init,
              tools.map((tool) => tool.name),
              this.deps.noticeLocale?.(input),
            );
            logger.info('claude CLI loaded tools', {
              idariaServer: init.idariaServerStatus,
              idariaTools: init.tools.filter((t) => t.startsWith(IDARIA_MCP_TOOL_PREFIX)).length,
            });
            if (missing !== undefined) {
              logger.warn('claude CLI started without idaria tools', {
                idariaServer: init.idariaServerStatus,
                offered: tools.length,
                cliVersion: cliVersion ?? 'unknown',
              });
              failRuntime(missing);
            }
          }
        }

        if (pendingFailure !== undefined) {
          throw pendingFailure;
        }

        if (stdoutDone) {
          break;
        }

        await new Promise<void>((resolve) => {
          lineWaiter = resolve;
        });
      }

      if (closePromise !== undefined && closeInfo === undefined) {
        closeInfo = await closePromise;
      }

      // The child is gone: nothing left for the turn budget or the idle
      // watchdog to guard, and the record below must not trip either of them.
      if (overallTimer !== undefined) {
        clearTimeout(overallTimer);
        overallTimer = undefined;
      }
      if (haltTimer !== undefined) {
        clearInterval(haltTimer);
        haltTimer = undefined;
      }
      if (idleTimer !== undefined) {
        clearTimeout(idleTimer);
        idleTimer = undefined;
      }

      if (pendingFailure !== undefined) {
        throw pendingFailure;
      }

      if (closeInfo?.signal !== null && closeInfo?.signal !== undefined) {
        logger.warn('claude CLI exited with signal', {
          signal: closeInfo.signal,
          stderr: firstLine(stderr),
        });
        throw new Error(`CLI exited with signal ${closeInfo.signal}`);
      }

      // #1325 — a terminal `is_error` result decides the turn whatever the
      // exit code: with code 1 the client used to get the generic "CLI exited
      // with code 1", with code 0 no error at all. Checked before the exit
      // code so the error names the cause the CLI reported.
      if (parser.isError()) {
        const message = describeCliTerminalError(parser.errorMessage());
        logger.warn('claude CLI ended the turn with an error result', {
          code: closeInfo?.code,
          cliVersion: cliVersion ?? 'unknown',
          error: parser.errorMessage(),
        });
        throw new Error(message);
      }

      if ((closeInfo?.code ?? 0) !== 0) {
        // OM-94 — this is the line the log file never had.
        logger.warn('claude CLI exited with non-zero code', {
          code: closeInfo?.code,
          cliVersion: cliVersion ?? 'unknown',
          stderr: firstLine(stderr),
        });
        // OM-85 — say what to do, not just what happened.
        const incompatible = classifyUnknownOptionFailure(stderr, cliVersion);
        if (incompatible !== undefined) {
          throw incompatible;
        }
        const stderrSuffix = stderr.trim().length > 0 ? `: ${stderr.trim()}` : '';
        throw new Error(`CLI exited with code ${String(closeInfo?.code)}${stderrSuffix}`);
      }

      if (!parser.sawTerminalResult()) {
        throw new Error('claude-cli exited without a terminal result line');
      }

      // OM-103 — the CLI has reported its token usage on every terminal result
      // line since the parser was written, and nothing ever read it. That is
      // why ADMIN → Nutzung & Kosten showed "0 Calls" after a dozen
      // subscription turns: the ledger only had capture points on the metered
      // API path. `costUsd: 0` is not a placeholder — a subscription turn
      // genuinely costs nothing per call — and the CLI's own `total_cost_usd`
      // is kept beside it as the informational reference.
      recordCliTurnUsage(this.deps.model ?? DEFAULT_MODEL, parser.usage(), {
        turnId: cliTurnId,
        sessionId: input.sessionScope ?? cliTurnId,
      });

      if (terminalDone !== undefined) {
        // ADR-0195 — the rest of a split surrogate, then the answer the user
        // gets: the server-rendered one if a `v4_render_answer` ran, restored.
        if (streamRestorer !== undefined) {
          const rest = streamRestorer.flush();
          if (rest.length > 0) {
            streamedChars += rest.length;
            yield { type: 'text_delta', text: rest };
          }
        }
        const wireAnswer = terminalDone.answer;
        let released: CliReleasedAnswer = { answer: terminalDone.answer };
        if (privacy !== undefined) {
          const raw = terminalDone.answer;
          released = await turnContext.runInTurnContext(() => privacy.releaseAnswer(raw));
          terminalDone = { ...terminalDone, answer: released.answer };
        }
        // #1391 — persist the turn the way the in-process path does, then
        // release the answer with what the record produced.
        const record = await this.recordCompletedTurn(input, turnContext, {
          turnId: cliTurnId,
          answer: privacy !== undefined ? released.answer : parser.finalAnswer(),
          ...(privacy !== undefined
            ? { wireView: { userMessage: wireInput.userMessage, answer: wireAnswer } }
            : {}),
          toolCalls: parser.toolCalls(),
          iterations: parser.iterations(),
          runTrace: toolTrace.finish({
            scope: input.sessionScope ?? cliTurnId,
            ...(input.userId !== undefined ? { userId: input.userId } : {}),
            iterations: parser.iterations(),
            model: this.deps.model ?? DEFAULT_MODEL,
          }),
        });
        // #2194 — the people-egress check the in-process `done` gets. A
        // withheld answer goes out as the honest line alone, with the
        // streamed preview taken back first; nothing derived from it (the
        // record's annotations, cards, excerpt, promotion) goes with it.
        const guarded = await this.guardTurnAnswer(terminalDone.answer, input, turnContext);
        // #2303 — drained either way (the buffers must not wait for eviction);
        // a withheld answer carries none of them.
        const outputs = this.drainTurnOutputs(turnContext);
        // ADR-0195 — the receipt rides the `done`, withheld or not.
        let receipt: CliPrivacyReceiptFields = {};
        if (privacy !== undefined) {
          privacyFinalized = true;
          receipt = await turnContext.runInTurnContext(() => privacy.finalize(input.userMessage));
        }
        yield* toolOutputs.settle(guarded.withheld);
        if (!guarded.withheld) {
          for (const event of record.events ?? []) {
            yield event;
          }
        }
        if (guarded.withheld) {
          if (streamedChars > 0) yield { type: 'text_retract', chars: streamedChars };
          const withheld: Extract<ChatStreamEvent, { type: 'done' }> = {
            type: 'done',
            answer: guarded.answer,
            toolCalls: terminalDone.toolCalls,
            iterations: terminalDone.iterations,
            model: this.deps.model ?? DEFAULT_MODEL,
            ...(record.turnId !== undefined ? { turnId: record.turnId } : {}),
            ...failedContributionsField(turnContributions(turnContext).contributions),
            ...receipt,
          };
          this.withheldDones.add(withheld);
          yield withheld;
          return parser;
        }
        yield {
          ...terminalDone,
          model: this.deps.model ?? DEFAULT_MODEL,
          ...(record.turnId !== undefined ? { turnId: record.turnId } : {}),
          ...(record.captureDisclosure !== undefined
            ? { captureDisclosure: record.captureDisclosure }
            : {}),
          ...(record.palaiaExcerpt !== undefined ? { palaiaExcerpt: record.palaiaExcerpt } : {}),
          ...(record.autoPromotedMkId !== undefined
            ? { autoPromotedMkId: record.autoPromotedMkId }
            : {}),
          ...(released.answerSource !== undefined ? { answerSource: released.answerSource } : {}),
          ...(released.answerIsError === true ? { answerIsError: true } : {}),
          ...(released.maskedValues !== undefined ? { maskedValues: released.maskedValues } : {}),
          ...outputs,
          ...turnContributions(turnContext),
          ...receipt,
        };
      }

      return parser;
    } finally {
      // ADR-0195 — a failed or refused turn still drops its privacy state.
      if (!privacyFinalized && privacy !== undefined) {
        await turnContext.runInTurnContext(() => privacy.finalize(input.userMessage));
      }
      if (overallTimer !== undefined) {
        clearTimeout(overallTimer);
      }
      if (idleTimer !== undefined) {
        clearTimeout(idleTimer);
      }
      if (haltTimer !== undefined) {
        clearInterval(haltTimer);
      }
      // `permitAcquired` flips true only after a successful acquire, and this
      // finally runs exactly once per lifecycle, so the release happens once on
      // every path (success / error / abort) and never without a prior acquire.
      if (permitAcquired) {
        this.turnSemaphore.release();
      }

      // #1015 — kill the child BEFORE stopping the loopback server, not after.
      // `stop()` waits for live connections to end; on the timeout/abort path
      // the child is still running and may hold a keep-alive socket to that
      // server, so awaiting `stop()` first could block indefinitely and the
      // SIGTERM/SIGKILL escalation below would never run. The turn then hung
      // holding its semaphore permit while a bearer-gated server stayed
      // listening past its intended window.
      if (child !== undefined) {
        // Bind to a non-undefined local so the SIGKILL closure below keeps the
        // narrowed type — TS cannot prove the outer `let child` is still defined
        // across the setTimeout callback boundary.
        const liveChild = child;
        if (liveChild.exitCode === null && liveChild.signalCode === null) {
          liveChild.kill('SIGTERM');
        }

        let forceKillTimer: NodeJS.Timeout | undefined;
        if (liveChild.exitCode === null && liveChild.signalCode === null) {
          forceKillTimer = setTimeout(() => {
            if (liveChild.exitCode === null && liveChild.signalCode === null) {
              liveChild.kill('SIGKILL');
            }
          }, FORCE_KILL_DELAY_MS);
        }

        try {
          if (closePromise !== undefined) {
            await Promise.race([closePromise, delay(FORCE_KILL_DELAY_MS + 500)]);
          }
        } finally {
          if (forceKillTimer !== undefined) {
            clearTimeout(forceKillTimer);
          }
        }
      }

      if (server !== undefined) {
        try {
          await server.stop();
        } catch {
          // Stop errors are best-effort cleanup only; preserving the primary failure is more useful.
        }
      }

      if (tempDir !== undefined) {
        await rm(tempDir, { recursive: true, force: true });
      }
    }
  }

  private buildEnv(): NodeJS.ProcessEnv {
    // #1014 — allowlist, not scrub list. The scrub list removed credentials and
    // billing switches but passed everything else through, including
    // `NODE_OPTIONS` (which can `--require` arbitrary code into the child) and
    // the `CLAUDE_CODE_*` feature switches. The policy applies to an injected
    // `buildEnv` too, so a test cannot prove a laxer environment than
    // production runs with.
    return buildGatedCliEnv(this.deps.buildEnv?.() ?? process.env);
  }
}

/**
 * #2317 (ADR-0278) — mask the conversation's data block, or leave it out of
 * the turn when masking fails (logged without the text). Never fails the turn.
 */
async function maskContextOrDrop(
  context: string | undefined,
  mask: (text: string) => Promise<string>,
): Promise<{ conversationContextHint?: string }> {
  if (typeof context !== 'string' || context.trim().length === 0) return {};
  try {
    return { conversationContextHint: await mask(context) };
  } catch (err) {
    console.warn(
      `[cli-chat] conversation context left out of this turn: it could not be masked (${err instanceof Error ? err.name : 'error'})`,
    );
    return {};
  }
}
