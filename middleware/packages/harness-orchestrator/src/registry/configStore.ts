import type { Pool } from 'pg';

import { resolveModelRef } from '@idaria/llm-provider';
import type { ProfileQualityConfig } from '@idaria/plugin-api';

import { parseAgentQuality } from '../agentQuality.js';
import type { ContextMemoryMode } from '../memoryBinder.js';
import { parseAnswerVerbosity, type AnswerVerbosity } from '../answerVerbosity.js';
import {
  parseAgentToAgentMode,
  type AgentChannelPolicyInput,
  type AgentChannelPolicyRow,
  type AgentToAgentMode,
} from './agentToAgent.js';
import { parseArchetype, type ArchetypeId } from './archetype.js';
import { liveAgentRow, ofLiveAgent, tombstoneSlug, type AgentTombstone } from './tombstones.js';
import {
  RoutingTables,
  type AgentSelectionRow,
  type AvailabilityPrincipalRow,
  type DefaultAgentEntryRow,
} from './routingTables.js';
import { parseModelPolicy } from './modelPolicy.js';
import type { ModelPolicy } from '@idaria/plugin-api';

import {
  AgentGraphStore,
  type PersonaSkillRow,
  type ScheduleRow,
  type SkillRow,
  type SkillToolBindingRow,
  type SubAgentRow,
  type McpServerRow,
  type ToolGrantRow,
} from './agentGraphStore.js';

/**
 * Multi-orchestrator config store (US4 / T014).
 *
 * Pure CRUD against the four config tables introduced by
 * `0001_multi_orchestrator.sql`. The OrchestratorRegistry (T015) reads from
 * this store on boot; the `agents:apply` CLI (T017), the US7 channel
 * resolver, and the US9 REST surface all write through it.
 *
 * Validation that requires looking at runtime state (multi_instance:false on
 * a second Agent, unsatisfiable permissions) lives in T016 / the registry —
 * this store enforces only what the DB itself can enforce (composite PK
 * uniqueness, FK cascades, CHECK constraints).
 */

/**
 * Reserved, not enforced (#978). Persisted in `agents.privacy_profile`,
 * returned by the operator API and shown in the UI, but read by no runtime
 * path: `AgentRuntimeConfig` carries no posture and nothing branches on
 * `'strict'`. A change refreshes registry metadata (`update`) and does NOT
 * rebuild the agent. What `strict` should enforce is an open product decision
 * (see docs/middleware-agent-handoff.md §13).
 */
export type PrivacyProfile = 'strict' | 'default';
/**
 * `draft` (#2049): a preview agent of the Agent Builder or the Plugin Builder.
 * Never built into the registry and never addressable; only `enabled` is.
 */
export type AgentStatus = 'enabled' | 'disabled' | 'draft';

export interface CanvasPosition {
  readonly x: number;
  readonly y: number;
}

export interface AgentRow {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly description: string | null;
  /** Reserved, not enforced (#978) — see {@link PrivacyProfile}. */
  readonly privacyProfile: PrivacyProfile;
  readonly status: AgentStatus;
  /**
   * #2088 — `agents.archetype` (migration 0070), fixed at creation. Optional
   * on the row type for fixtures; read it through `archetypeOf(agent)`,
   * which reads an absent one as `'standard'`.
   */
  readonly archetype?: ArchetypeId;
  /** Per-agent model routing (Agent Builder P0). Raw JSONB; shaped to
   *  `ModelRoutingConfig` at the API boundary. `null`/absent = inherit
   *  platform default. Optional so pre-existing AgentRow fixtures stay valid. */
  readonly modelRouting?: Record<string, unknown> | null;
  /** Cosmetic canvas coordinate; `null`/absent until first laid out. */
  readonly canvasPosition?: CanvasPosition | null;
  /**
   * ADR-0377 — the area ("Bereich") the operator files the agent under, for
   * grouping the workforce (`agents.area`, migration 0129); `null`/absent =
   * none. Ordering only: no runtime path reads it — not routing, rights,
   * prompts or availability. Not a team, not a role, not a supervisor.
   */
  readonly area?: string | null;
  /**
   * W5 memory-ACL — per-agent rollout switch for chat-context-scoped memory
   * (`agents.context_memory`, migration 0050). Lifted into
   * `AgentRuntimeConfig.contextMemory`, where the `MemoryBinder` consumes it.
   *
   * Optional on the row type so pre-existing `AgentRow` fixtures stay valid;
   * absent and every unrecognised value both resolve to `'off'` — today's
   * behaviour — in {@link parseContextMemoryMode}. Fail-closed applies to the
   * flag itself, not just to the scope it controls.
   */
  readonly contextMemory?: ContextMemoryMode;
  /**
   * #2290 / ADR-0261 — when migration 0122 moved this agent from `off` to
   * `members` (ISO string); `null`/absent when it did not or an operator has
   * set a mode since. Drives the memory tab's notice that notes written under
   * `off` sit in the agent tier, which `members` turns do not read.
   */
  readonly contextMemorySwitchedAt?: string | null;
  /**
   * #1018 — the agent's own agent-to-agent switch (`agents.agent_to_agent`,
   * migration 0058). One half of the AND rule; the other half is the
   * `(channel, agent)` policy row. Optional and deny-default for the same
   * reasons as `contextMemory` (see {@link parseAgentToAgentMode}).
   */
  readonly agentToAgent?: AgentToAgentMode;
  /**
   * #1876 — the agent's fast lane switch (`agents.fast_lane`, 0096): may the
   * fast path answer simple data questions for it? Absent on a DB that
   * predates 0096, which reads as on (today's behaviour).
   */
  readonly fastLane?: boolean;
  /**
   * #1033 — the agent's model policy (`agents.model_policy`, migration 0059),
   * narrowed deny-default by {@link parseModelPolicy}: absent column or an
   * unrecognised shape both read as `{primary: auto, fallback: none}`, which
   * is today's behaviour.
   */
  readonly modelPolicy?: ModelPolicy;
  /**
   * #1033 — the compiled identity prompt PER MODEL FAMILY
   * (`agent_identities.composed_prompts`), for every family the policy names.
   * `instructions` stays the primary family's text; this map is what the
   * fallback path picks from so a cross-family fallback never speaks a prompt
   * composed for the other family.
   */
  readonly instructionsByFamily?: Readonly<Record<string, string>>;
  /**
   * #914 — the agent's authored behaviour text (`agent_identities.
   * instructions`). Read-only here: the identity is written through
   * `platform/agentIdentityStore.ts`, and this column is joined in so the
   * registry can build the Agent's system prompt from it without a second
   * round trip per Agent.
   *
   * `null`/absent means "not authored" — the platform-wide assistant identity
   * applies, exactly as before this column existed.
   */
  readonly instructions?: string | null;
  /**
   * #1878 — whether the operator authored behaviour text
   * (`agent_identities.instructions` not blank). {@link instructions} is
   * `COALESCE(composed_prompt, instructions)`, so without authored text it
   * holds only the compiled character/limits sections, which are appended to
   * the platform identity instead of replacing it. Absent (write paths that do
   * not join, older fixtures) = treat {@link instructions} as authored.
   */
  readonly identityHasOwnInstructions?: boolean;
  /**
   * #967 — the agent's authored NAME (`agent_identities.display_name`), joined
   * in beside {@link instructions} and read the same way: read-only here,
   * written through `platform/agentIdentityStore.ts`.
   *
   * Distinct from {@link name}, which is the registry label an operator gave
   * the agent row (`hr`, `Sales Agent`). This one is the name the bot WEARS —
   * the Teams manifest name, and the name it must introduce itself with. It
   * is deliberately NOT resolved against `name` here: falling back would put
   * a registry label into the system prompt of every agent that never
   * authored an identity, changing prompts that are correct today.
   *
   * `null`/absent means "no authored name" — the assistant identity is used
   * verbatim, exactly as before this column was joined.
   */
  readonly identityName?: string | null;
  /**
   * #967 follow-up — the agent's authored SELF-DESCRIPTION
   * (`agent_identities.short_description` / `.long_description`, the operator's
   * "Steckbrief" tab), joined in beside {@link identityName} and read the same
   * way: read-only here, written through `platform/agentIdentityStore.ts`.
   *
   * These reached the Teams app package and nothing else, so an operator who
   * filled in what the agent IS got a store listing that said one thing and a
   * bot that could not say it. They describe the agent rather than instruct it,
   * which is why they are LAYERED onto the identity text rather than replacing
   * it — see `withAgentSelfDescription`.
   *
   * `null`/absent means "not authored": nothing is added, and the prompt is
   * byte-identical to one built before these were joined.
   */
  readonly identityShortDescription?: string | null;
  readonly identityLongDescription?: string | null;
  /**
   * The agent's own answer-size level (`agent_identities.verbosity`,
   * migration 0063), joined in like the other identity columns. A SLOT over
   * the installation-wide `answer_verbosity` setup field: when set it replaces
   * that default for this Agent. `null`/absent = inherit.
   */
  readonly answerVerbosity?: AnswerVerbosity | null;
  /**
   * #2043 — the language the agent speaks (`agent_identities.language`,
   * migration 0069), a BCP 47 tag. `null`/absent = the installation's.
   */
  readonly identityLanguage?: string | null;
  /**
   * #1569 — the agent's own response-quality settings
   * (`agent_identities.quality`, migration 0053), joined in like the other
   * identity columns and narrowed by `parseAgentQuality`. `null`/absent = the
   * agent set none.
   */
  readonly quality?: ProfileQualityConfig | null;
  /**
   * #2055 — availability (migration 0083, spec 2042 §5.3): everyone in the
   * tenant may use the agent. Optional for fixtures; absent reads as `false`
   * (a fresh agent is available to nobody), see `isAvailableTo`.
   */
  readonly availableToEveryone?: boolean;
  /** #2055 — the channel types the agent serves; `null`/absent = all. */
  readonly availableChannels?: readonly string[] | null;
  /** #2045 — `agent_identities.avatar_etag`: the agent has an avatar; `null`/absent = none. */
  readonly avatarEtag?: string | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface AgentPluginRow {
  readonly agentId: string;
  readonly pluginId: string;
  readonly config: Record<string, unknown>;
  readonly enabled: boolean;
  readonly createdAt: Date;
}

export interface ChannelBindingRow {
  readonly channelType: string;
  readonly channelKey: string;
  readonly agentId: string;
  readonly createdAt: Date;
}

/**
 * A channel key that IS an agent's own provisioned identity — not an
 * operator's routing preference.
 *
 * WHY THIS IS NOT A `channel_bindings` ROW
 * ----------------------------------------
 * `channel_bindings` is the operator's table: one flat (type, key) namespace
 * they fill in by hand or that the auto-bind sweep fills in for an observed
 * conversation. An identity is a different kind of fact. Provisioning an
 * agent's own Microsoft Teams bot registers an Entra app, an Azure bot and an
 * app package that exist SOLELY to be that agent's face — the mapping is
 * already persisted (`agent_teams_identities.app_id`) and it is not a
 * preference anyone may override.
 *
 * Copying it into `channel_bindings` would create a second copy of a mapping
 * that already exists, and the two would drift the first time an identity is
 * reset, re-provisioned or hand-edited. So routing READS the identity table
 * instead: one source of truth, no backfill, and deleting the identity
 * un-routes the bot for free.
 *
 * Exclusivity is the other half. Several provisioned bots share one group
 * chat, so a binding on that CONVERSATION cannot say which bot a turn is for;
 * only the bot key can. An identity therefore outranks every binding — see
 * `OrchestratorRegistry.identityForChannel`.
 */
export interface ChannelIdentityRow {
  readonly channelType: string;
  readonly channelKey: string;
  readonly agentId: string;
}

export interface AgentInput {
  readonly slug: string;
  readonly name: string;
  readonly description?: string | null;
  /** Reserved, not enforced (#978) — see {@link PrivacyProfile}. */
  readonly privacyProfile?: PrivacyProfile;
  readonly status?: AgentStatus;
  /** #2088 — only settable here: the archetype is fixed at creation. */
  readonly archetype?: ArchetypeId;
  /** ADR-0377 — normalised by the caller (`normalizeAgentArea`). */
  readonly area?: string | null;
}

export interface AgentPatch {
  readonly name?: string;
  readonly description?: string | null;
  /** Reserved, not enforced (#978) — see {@link PrivacyProfile}. */
  readonly privacyProfile?: PrivacyProfile;
  readonly status?: AgentStatus;
  readonly modelRouting?: Record<string, unknown> | null;
  readonly canvasPosition?: CanvasPosition | null;
  /**
   * W5 memory-ACL rollout switch (#899). Absent leaves the stored value
   * untouched: the UPDATE below uses `COALESCE`, so a patch that does not
   * mention the flag can never silently reset an enforcing agent back to
   * `'off'`. The column's CHECK constraint (migration 0050) covers the same
   * three values, so a widened union cannot reach the database either.
   */
  readonly contextMemory?: ContextMemoryMode;
  /** #1018 — same COALESCE contract as `contextMemory`: absent leaves it. */
  readonly agentToAgent?: AgentToAgentMode;
  /** #1876 — same COALESCE contract: absent leaves the fast lane switch. */
  readonly fastLane?: boolean;
  /** #1033 — validated by the caller ({@link validateModelPolicy}); absent leaves it. */
  readonly modelPolicy?: ModelPolicy;
}

export interface AgentPluginInput {
  readonly pluginId: string;
  readonly config?: Record<string, unknown>;
  readonly enabled?: boolean;
}

export interface ChannelBindingInput {
  readonly channelType: string;
  readonly channelKey: string;
}

/**
 * #2315 (ADR-0277) — the replace-style agent config writes that carry an
 * `expected_revision`, each with its own counter (`agents.config_revisions`,
 * migration 0121). `identity` keeps its own revision (ADR-0216).
 */
export const AGENT_CONFIG_RESOURCES = [
  'plugins',
  'bindings',
  'model_policy',
  'context_memory',
  'fast_lane',
  'agent_to_agent',
  'availability',
  // ADR-0377 — `PUT /:slug/area`.
  'area',
  // ADR-0384 — the members of the team this agent leads.
  'team',
] as const;
export type AgentConfigResource = (typeof AGENT_CONFIG_RESOURCES)[number];

/** #2315 — a write named a revision the resource has moved past. */
export class AgentConfigRevisionConflictError extends Error {
  constructor(
    readonly resource: AgentConfigResource,
    readonly expectedRevision: number,
    readonly currentRevision: number,
  ) {
    super(
      `the agent's ${resource} is at revision ${String(currentRevision)}, not the expected ${String(expectedRevision)}`,
    );
    this.name = 'AgentConfigRevisionConflictError';
  }
}

/**
 * Surfaced when a write violates a domain rule (validation rules in T016).
 * Distinct class so callers (CLI, REST handlers) can map to a 4xx instead of
 * leaking the raw `pg` error.
 */
export class ConfigValidationError extends Error {
  constructor(
    message: string,
    readonly reason?: string,
    readonly params?: Record<string, string>,
  ) {
    super(message);
    this.name = 'ConfigValidationError';
  }
}

/** An agent slug: URL-safe, 1..64 chars, no hyphen at either end. */
export const AGENT_SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const SLUG_RE = AGENT_SLUG_RE;

/**
 * Validate persisted `model_routing` JSON before write. Shape:
 *   { mode: 'single'|'triage', main: <ref>, triage?: <ref>, simple?: <ref> }
 * Each `<ref>` must resolve via `resolveModelRef` (provider-qualified id,
 * legacy alias, bare vendor id, or `class:*`). An empty `main` is illegal —
 * use `null` to clear. Optional fields may be absent or empty-string (latter
 * treated as absent so a UI dropdown's "(default)" choice round-trips cleanly).
 */
export function validateModelRoutingShape(
  routing: Record<string, unknown>,
  activeProvider?: string,
): void {
  const mode = routing['mode'];
  if (mode !== 'single' && mode !== 'triage') {
    throw new ConfigValidationError(
      `modelRouting.mode must be 'single' or 'triage' (got ${JSON.stringify(mode)})`,
    );
  }
  const main = routing['main'];
  if (typeof main !== 'string' || main.trim() === '') {
    throw new ConfigValidationError(
      `modelRouting.main is required (clear routing by passing null instead)`,
    );
  }
  validateModelRef(`modelRouting.main`, main.trim(), activeProvider);
  if (mode === 'triage') {
    for (const key of ['triage', 'simple'] as const) {
      const raw = routing[key];
      if (raw === undefined || raw === null) continue;
      if (typeof raw !== 'string') {
        throw new ConfigValidationError(
          `modelRouting.${key} must be a string (got ${typeof raw})`,
        );
      }
      const trimmed = raw.trim();
      if (trimmed === '') continue;
      validateModelRef(`modelRouting.${key}`, trimmed, activeProvider);
    }
  }
}

/**
 * Throw `ConfigValidationError` when `ref` is non-empty and does not resolve
 * to any model registered with `@idaria/llm-provider`. Used by every persisted
 * model-id surface (orchestrator routing, sub-agent overrides) so the operator
 * cannot pin runtime to an id the live provider set does not serve — an
 * unknown id would 404 at every turn. Empty / whitespace `ref` is rejected —
 * callers should skip the validator when clearing the field instead.
 *
 * When `activeProvider` is given (the orchestrator's single configured
 * provider), the ref is resolved in that provider's context AND a ref that
 * resolves to a DIFFERENT provider is rejected: cross-provider routing is out
 * of scope (issue #296) and would be silently dropped to the platform default
 * at build, so the picker must not be able to persist a model the Agent never
 * actually runs on. Without it the check is provider-agnostic (legacy).
 */
export function validateModelRef(
  field: string,
  ref: string,
  activeProvider?: string,
): void {
  if (typeof ref !== 'string' || ref.trim() === '') {
    throw new ConfigValidationError(
      `${field} must be a non-empty model ref (clear with null instead)`,
    );
  }
  const info = resolveModelRef(
    ref.trim(),
    activeProvider ? { defaultProvider: activeProvider } : {},
  );
  if (info === undefined) {
    throw new ConfigValidationError(
      `${field} '${ref}' is not registered with any installed LLM provider`,
    );
  }
  if (activeProvider && info.provider !== activeProvider) {
    throw new ConfigValidationError(
      `${field} '${ref}' resolves to provider '${info.provider}', but the ` +
        `orchestrator runs on '${activeProvider}' — cross-provider model ` +
        `selection is not supported; pick a '${activeProvider}' model`,
    );
  }
}

interface AgentDbRow {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  privacy_profile: PrivacyProfile;
  status: AgentStatus;
  /** #2088 — `agents.archetype`; absent on a DB that predates migration 0070. */
  archetype?: string | null;
  model_routing: Record<string, unknown> | null;
  canvas_position: CanvasPosition | null;
  /** ADR-0377 — `agents.area`; absent on a DB that predates migration 0129. */
  area?: string | null;
  /** W5 — `agents.context_memory`; absent on a DB that predates migration 0050. */
  context_memory?: string | null;
  /** #2290 — `agents.context_memory_switched_at`; absent before migration 0122. */
  context_memory_switched_at?: Date | null;
  /** #1018 — `agents.agent_to_agent`; absent on a DB that predates 0058. */
  agent_to_agent?: string | null;
  /** #1876 — `agents.fast_lane`; absent on a DB that predates 0096. */
  fast_lane?: boolean | null;
  /** #1033 — `agents.model_policy`; absent on a DB that predates 0059. */
  model_policy?: unknown;
  /** #1033 — `agent_identities.composed_prompts`, joined by the read queries. */
  identity_composed_prompts?: Record<string, unknown> | null;
  /** #914 — `agent_identities.instructions`, joined in by the three read
   *  queries below. Absent on the RETURNING rows of the write paths, which do
   *  not join: a write never changes the identity, and a caller that needs it
   *  re-reads. */
  identity_instructions?: string | null;
  /** #1878 — `agent_identities.instructions` is not blank; same join / same absence. */
  identity_has_own_instructions?: boolean | null;
  /** #967 — `agent_identities.display_name`, joined in by the same three read
   *  queries and absent on the same write paths as `identity_instructions`. */
  identity_display_name?: string | null;
  /** #967 follow-up — `agent_identities.short_description` / `.long_description`,
   *  joined in by the same three read queries and absent on the same write
   *  paths as `identity_instructions`. */
  identity_short_description?: string | null;
  identity_long_description?: string | null;
  /** `agent_identities.verbosity` (0063), same join / same absence on writes. */
  identity_verbosity?: string | null;
  /** #2043 — `agent_identities.language` (0069), same join / same absence. */
  identity_language?: string | null;
  /** #1569 — `agent_identities.quality` (JSONB), same join / same absence on writes. */
  identity_quality?: unknown;
  /** #2055 — absent on a DB that predates migration 0083. */
  available_to_everyone?: boolean | null;
  available_channels?: string[] | null;
  identity_avatar_etag?: string | null;
  created_at: Date;
  updated_at: Date;
}

/**
 * Narrow the persisted `context_memory` text to the typed rollout mode.
 *
 * Deny-default: anything the running code does not recognise — a NULL from a
 * pre-0050 database, a value written by a NEWER middleware during a rolling
 * deploy, a hand-edited row — resolves to `'off'`, which is today's
 * agent-global behaviour. The alternative failure direction (treating an
 * unknown value as `'enforce'`) would change memory routing on a rollback, and
 * the safe direction here is the one that changes nothing.
 */
function parseContextMemoryMode(raw: unknown): ContextMemoryMode {
  return raw === 'enforce' || raw === 'enforce-strict' || raw === 'members' ? raw : 'off';
}

interface AgentPluginDbRow {
  agent_id: string;
  plugin_id: string;
  config: Record<string, unknown>;
  enabled: boolean;
  created_at: Date;
}

interface ChannelBindingDbRow {
  channel_type: string;
  channel_key: string;
  agent_id: string;
  created_at: Date;
}

interface AgentChannelPolicyDbRow {
  channel_type: string;
  channel_key: string;
  agent_id: string;
  agent_to_agent: boolean;
  created_at: Date;
  updated_at: Date;
}

function mapAgentChannelPolicy(row: AgentChannelPolicyDbRow): AgentChannelPolicyRow {
  return {
    channelType: row.channel_type,
    channelKey: row.channel_key,
    agentId: row.agent_id,
    agentToAgent: row.agent_to_agent === true,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

interface TombstoneDbRow {
  id: string;
  deleted_slug: string | null;
  name: string;
  archetype: string | null;
  deleted_at: Date;
  deleted_by: string | null;
}

function mapTombstone(row: TombstoneDbRow): AgentTombstone {
  return {
    id: row.id,
    slug: row.deleted_slug ?? '',
    name: row.name,
    archetype: parseArchetype(row.archetype),
    deletedAt: row.deleted_at.toISOString(),
    deletedBy: row.deleted_by,
  };
}

function mapAgent(row: AgentDbRow): AgentRow {
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    description: row.description,
    privacyProfile: row.privacy_profile,
    status: row.status,
    archetype: parseArchetype(row.archetype),
    modelRouting: row.model_routing ?? null,
    canvasPosition: row.canvas_position ?? null,
    area: row.area ?? null,
    contextMemory: parseContextMemoryMode(row.context_memory),
    contextMemorySwitchedAt: row.context_memory_switched_at
      ? row.context_memory_switched_at.toISOString()
      : null,
    agentToAgent: parseAgentToAgentMode(row.agent_to_agent),
    fastLane: row.fast_lane !== false,
    modelPolicy: parseModelPolicy(row.model_policy),
    ...(row.identity_composed_prompts && typeof row.identity_composed_prompts === 'object'
      ? {
          instructionsByFamily: Object.fromEntries(
            Object.entries(row.identity_composed_prompts).filter(
              (e): e is [string, string] => typeof e[1] === 'string' && e[1].trim().length > 0,
            ),
          ),
        }
      : {}),
    instructions: row.identity_instructions ?? null,
    ...(typeof row.identity_has_own_instructions === 'boolean'
      ? { identityHasOwnInstructions: row.identity_has_own_instructions }
      : {}),
    identityName: row.identity_display_name ?? null,
    identityShortDescription: row.identity_short_description ?? null,
    identityLongDescription: row.identity_long_description ?? null,
    // Parsed, not cast: the CHECK keeps the column honest, but a DB that
    // predates 0063 has no column at all and a hand edit must never become
    // a level the prompt builder does not know.
    answerVerbosity: parseAnswerVerbosity(row.identity_verbosity) ?? null,
    identityLanguage: row.identity_language?.trim() || null,
    quality: parseAgentQuality(row.identity_quality) ?? null,
    // Deny-default: an absent column (pre-0083) is "nobody", never "everyone".
    availableToEveryone: row.available_to_everyone === true,
    availableChannels: Array.isArray(row.available_channels) ? row.available_channels : null,
    avatarEtag: row.identity_avatar_etag ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapAgentPlugin(row: AgentPluginDbRow): AgentPluginRow {
  return {
    agentId: row.agent_id,
    pluginId: row.plugin_id,
    config: row.config,
    enabled: row.enabled,
    createdAt: row.created_at,
  };
}

function mapBinding(row: ChannelBindingDbRow): ChannelBindingRow {
  return {
    channelType: row.channel_type,
    channelKey: row.channel_key,
    agentId: row.agent_id,
    createdAt: row.created_at,
  };
}

/**
 * #914 — every agent read joins the agent's authored identity, so the
 * registry can build an Agent's system prompt from it without a per-Agent
 * second query. `a.*` keeps the row shape every existing caller already gets;
 * the LEFT JOIN keeps an agent without an identity intact.
 *
 * COALESCE, not a raw column: `composed_prompt` is the identity's authored
 * text WITH its persona, boundaries and sycophancy sections compiled in
 * (migration 0053), and it is what the agent should actually speak with. It
 * is NULL for a row written before those existed, or for one whose settings
 * compile to nothing — and then the raw `instructions` is exactly right. The
 * compilers live in the middleware, which this package cannot import; that
 * is why the composition is stored rather than done here.
 *
 * The two description columns (#967 follow-up) ride along because they are the
 * other half of what the operator authored about this agent: `composed_prompt`
 * says how it behaves, they say what it IS. Joining them here rather than in a
 * per-Agent second query keeps the cost of a rebuild at one round trip.
 *
 * Only text is joined. The identity's avatar columns are BYTEA and this query
 * runs on every dashboard load and every registry rebuild — and `accent_color`
 * is left out for the same reason it never reaches a prompt: it is a rendering
 * decision, not something an agent can act on.
 */
const AGENT_SELECT =
  'SELECT a.*, COALESCE(i.composed_prompt, i.instructions) AS identity_instructions, ' +
  'i.composed_prompts AS identity_composed_prompts, ' +
  // #1878 — only authored behaviour text replaces the platform identity.
  "(NULLIF(btrim(i.instructions), '') IS NOT NULL) AS identity_has_own_instructions, " +
  'i.display_name AS identity_display_name, ' +
  'i.short_description AS identity_short_description, ' +
  'i.long_description AS identity_long_description, ' +
  'i.verbosity AS identity_verbosity, ' +
  // to_jsonb, not the bare column: a database that predates migration 0069
  // has no `language`, and this SELECT runs before any migration check.
  "to_jsonb(i) ->> 'language' AS identity_language, " +
  'i.quality AS identity_quality, ' +
  // #2045 — the etag only (text), so a speaker can name its avatar URL.
  'i.avatar_etag AS identity_avatar_etag ' +
  'FROM agents a LEFT JOIN agent_identities i ON i.agent_id = a.id ' +
  // #2088 — LIVE agents only. This is the one read of `agents`; a deleted
  // agent (tombstone, migration 0072) is reached through `listTombstones`.
  `WHERE ${liveAgentRow('a')}`;

export class ConfigStore {
  /** #2055 — default-agent entries, selections, availability. */
  readonly routing: RoutingTables;

  constructor(private readonly pool: Pool) {
    this.routing = new RoutingTables(pool);
  }

  // ── agents ────────────────────────────────────────────────────────────
  async listAgents(): Promise<readonly AgentRow[]> {
    const { rows } = await this.pool.query<AgentDbRow>(
      `${AGENT_SELECT} ORDER BY a.slug`,
    );
    return rows.map(mapAgent);
  }

  async getAgentBySlug(slug: string): Promise<AgentRow | undefined> {
    const { rows } = await this.pool.query<AgentDbRow>(
      `${AGENT_SELECT} AND a.slug = $1`,
      [slug],
    );
    return rows[0] ? mapAgent(rows[0]) : undefined;
  }

  async getAgentById(id: string): Promise<AgentRow | undefined> {
    const { rows } = await this.pool.query<AgentDbRow>(
      `${AGENT_SELECT} AND a.id = $1`,
      [id],
    );
    return rows[0] ? mapAgent(rows[0]) : undefined;
  }

  async createAgent(input: AgentInput): Promise<AgentRow> {
    if (!SLUG_RE.test(input.slug)) {
      throw new ConfigValidationError(
        `agent slug "${input.slug}" is not URL-safe (lowercase, digits, hyphens; 1..64 chars)`,
      );
    }
    try {
      // ADR-0377 — `area` is named only when set, so an insert without one
      // runs on a table that predates migration 0129 as it did before.
      const area = input.area ?? null;
      const { rows } = await this.pool.query<AgentDbRow>(
        `INSERT INTO agents (slug, name, description, privacy_profile, status, archetype${area !== null ? ', area' : ''})
         VALUES ($1, $2, $3, COALESCE($4, 'default'), COALESCE($5, 'enabled'), COALESCE($6, 'standard')${area !== null ? ', $7' : ''})
         RETURNING *`,
        [
          input.slug,
          input.name,
          input.description ?? null,
          input.privacyProfile ?? null,
          input.status ?? null,
          input.archetype ?? null,
          ...(area !== null ? [area] : []),
        ],
      );
      // INSERT ... RETURNING with non-zero rowcount always yields exactly
      // one row; the assertion is here for the type narrowing.
      const row = rows[0];
      if (!row) {
        throw new Error('createAgent: INSERT RETURNING produced no row');
      }
      return mapAgent(row);
    } catch (err) {
      if (isUniqueViolation(err, 'agents_slug_key')) {
        throw new ConfigValidationError(
          `agent slug "${input.slug}" already exists`,
        );
      }
      throw err;
    }
  }

  async updateAgent(id: string, patch: AgentPatch): Promise<AgentRow> {
    const { rows } = await this.pool.query<AgentDbRow>(
      `UPDATE agents SET
         name            = COALESCE($2, name),
         description     = COALESCE($3, description),
         privacy_profile = COALESCE($4, privacy_profile),
         status          = COALESCE($5, status),
         model_routing   = COALESCE($6::jsonb, model_routing),
         canvas_position = COALESCE($7::jsonb, canvas_position),
         context_memory  = COALESCE($8, context_memory),
         -- #2290: any explicit mode write ends the migration notice.
         context_memory_switched_at = CASE WHEN $8::text IS NULL
                                           THEN context_memory_switched_at
                                           ELSE NULL END,
         agent_to_agent  = COALESCE($9, agent_to_agent),
         model_policy    = COALESCE($10::jsonb, model_policy),
         fast_lane       = COALESCE($11, fast_lane),
         updated_at      = now()
       WHERE id = $1
       RETURNING *`,
      [
        id,
        patch.name ?? null,
        patch.description ?? null,
        patch.privacyProfile ?? null,
        patch.status ?? null,
        patch.modelRouting ? JSON.stringify(patch.modelRouting) : null,
        patch.canvasPosition ? JSON.stringify(patch.canvasPosition) : null,
        patch.contextMemory ?? null,
        patch.agentToAgent ?? null,
        patch.modelPolicy ? JSON.stringify(patch.modelPolicy) : null,
        patch.fastLane ?? null,
      ],
    );
    const row = rows[0];
    if (!row) {
      throw new ConfigValidationError(`agent ${id} not found`);
    }
    return mapAgent(row);
  }

  /**
   * ADR-0377 — set or clear the agent's area. A plain column write: the
   * caller normalised the value and claimed the `area` revision. Nothing at
   * run time reads the column, so no registry reload follows.
   */
  async setAgentArea(id: string, area: string | null): Promise<AgentRow> {
    const { rows } = await this.pool.query<AgentDbRow>(
      `UPDATE agents SET area = $2, updated_at = now() WHERE id = $1 RETURNING *`,
      [id, area],
    );
    const row = rows[0];
    if (!row) {
      throw new ConfigValidationError(`agent ${id} not found`);
    }
    return mapAgent(row);
  }

  // ── #2315 (ADR-0277) — config revisions per resource ─────────────────

  /** The agent's revision of every config resource (0 = never written). */
  async configRevisions(agentId: string): Promise<Record<AgentConfigResource, number>> {
    const { rows } = await this.pool.query<{ revisions: Record<string, unknown> | null }>(
      `SELECT to_jsonb(a) -> 'config_revisions' AS revisions FROM agents a WHERE a.id = $1`,
      [agentId],
    );
    const stored = rows[0]?.revisions ?? {};
    const out = {} as Record<AgentConfigResource, number>;
    for (const resource of AGENT_CONFIG_RESOURCES) {
      const n = Number(stored[resource] ?? 0);
      out[resource] = Number.isInteger(n) && n >= 0 ? n : 0;
    }
    return out;
  }

  /**
   * Move `resource` to its next revision, but only from `expected` when one is
   * given — one statement, so of two writes based on the same revision only
   * the first passes. Called right before the write it guards. Throws
   * {@link AgentConfigRevisionConflictError} on a mismatch; returns the new
   * revision. `expected` absent = unchecked (ADR-0216: older API clients).
   */
  async claimConfigRevision(
    agentId: string,
    resource: AgentConfigResource,
    expected?: number,
  ): Promise<number> {
    const { rows } = await this.pool.query<{ revision: number }>(
      `UPDATE agents
          SET config_revisions = jsonb_set(
                config_revisions, ARRAY[$2::text],
                to_jsonb(COALESCE((config_revisions ->> $2)::int, 0) + 1))
        WHERE id = $1
          AND ($3::int IS NULL OR COALESCE((config_revisions ->> $2)::int, 0) = $3::int)
        RETURNING (config_revisions ->> $2)::int AS revision`,
      [agentId, resource, expected ?? null],
    );
    const row = rows[0];
    if (row) return row.revision;
    const current = (await this.configRevisions(agentId))[resource];
    if (expected === undefined) throw new ConfigValidationError(`agent ${agentId} not found`);
    throw new AgentConfigRevisionConflictError(resource, expected, current);
  }

  // ── #1018 — per-(channel, agent) peer policies (migration 0058) ──────

  async listAgentChannelPolicies(agentId: string): Promise<AgentChannelPolicyRow[]> {
    const { rows } = await this.pool.query<AgentChannelPolicyDbRow>(
      `SELECT channel_type, channel_key, agent_id, agent_to_agent, created_at, updated_at
         FROM agent_channel_policies
        WHERE agent_id = $1
        ORDER BY channel_type, channel_key`,
      [agentId],
    );
    return rows.map(mapAgentChannelPolicy);
  }

  /** All policies for one chat — what the relay needs to filter partners. */
  async listChannelPeerPolicies(
    channelType: string,
    channelKey: string,
  ): Promise<AgentChannelPolicyRow[]> {
    const { rows } = await this.pool.query<AgentChannelPolicyDbRow>(
      `SELECT channel_type, channel_key, agent_id, agent_to_agent, created_at, updated_at
         FROM agent_channel_policies
        WHERE channel_type = $1 AND channel_key = $2 AND ${ofLiveAgent('agent_id')}`,
      [channelType, channelKey],
    );
    return rows.map(mapAgentChannelPolicy);
  }

  async getAgentChannelPolicy(
    channelType: string,
    channelKey: string,
    agentId: string,
  ): Promise<AgentChannelPolicyRow | undefined> {
    const { rows } = await this.pool.query<AgentChannelPolicyDbRow>(
      `SELECT channel_type, channel_key, agent_id, agent_to_agent, created_at, updated_at
         FROM agent_channel_policies
        WHERE channel_type = $1 AND channel_key = $2 AND agent_id = $3`,
      [channelType, channelKey, agentId],
    );
    const row = rows[0];
    return row ? mapAgentChannelPolicy(row) : undefined;
  }

  async upsertAgentChannelPolicy(
    input: AgentChannelPolicyInput,
  ): Promise<AgentChannelPolicyRow> {
    const { rows } = await this.pool.query<AgentChannelPolicyDbRow>(
      `INSERT INTO agent_channel_policies
         (channel_type, channel_key, agent_id, agent_to_agent)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (channel_type, channel_key, agent_id)
       DO UPDATE SET agent_to_agent = EXCLUDED.agent_to_agent, updated_at = now()
       RETURNING channel_type, channel_key, agent_id, agent_to_agent, created_at, updated_at`,
      [input.channelType, input.channelKey, input.agentId, input.agentToAgent],
    );
    const row = rows[0];
    if (!row) {
      throw new Error('upsertAgentChannelPolicy: INSERT RETURNING produced no row');
    }
    return mapAgentChannelPolicy(row);
  }

  async deleteAgentChannelPolicy(
    channelType: string,
    channelKey: string,
    agentId: string,
  ): Promise<boolean> {
    const result = await this.pool.query(
      `DELETE FROM agent_channel_policies
        WHERE channel_type = $1 AND channel_key = $2 AND agent_id = $3`,
      [channelType, channelKey, agentId],
    );
    return (result.rowCount ?? 0) > 0;
  }

  /**
   * #2088 — delete an agent: the row becomes a TOMBSTONE (migration 0072).
   * Nothing that references it is dropped; its slug is replaced by a
   * placeholder so the name is free for a new agent. Returns the tombstone,
   * or `undefined` when there is no live agent with that id.
   *
   * Ending what the agent was doing (subscriptions, processes of its
   * archetype) is the caller's job and comes BEFORE this: see
   * `platform/agentEndOfService.ts`.
   */
  async deleteAgent(id: string, deletedBy?: string): Promise<AgentTombstone | undefined> {
    const { rows } = await this.pool.query<TombstoneDbRow>(
      `UPDATE agents
          SET deleted_at = now(), deleted_by = $2, deleted_slug = slug, slug = $3,
              status = 'disabled', updated_at = now()
        WHERE id = $1 AND deleted_at IS NULL
        RETURNING id, deleted_slug, name, archetype, deleted_at, deleted_by`,
      [id, deletedBy ?? null, tombstoneSlug(id)],
    );
    return rows[0] ? mapTombstone(rows[0]) : undefined;
  }

  /** The deleted agents, newest first. */
  async listTombstones(): Promise<readonly AgentTombstone[]> {
    const { rows } = await this.pool.query<TombstoneDbRow>(
      `SELECT a.id, a.deleted_slug, COALESCE(NULLIF(i.display_name, ''), a.name) AS name, a.archetype,
              a.deleted_at, a.deleted_by
         FROM agents a LEFT JOIN agent_identities i ON i.agent_id = a.id
        WHERE a.deleted_at IS NOT NULL
        ORDER BY a.deleted_at DESC`,
    );
    return rows.map(mapTombstone);
  }

  /**
   * The hard delete of a TOMBSTONE: the row goes, and with it everything
   * that references it (ON DELETE CASCADE). Only a tombstone can be purged;
   * a live agent is deleted first. Returns whether a row was removed.
   */
  async purgeAgent(id: string): Promise<boolean> {
    try {
      const result = await this.pool.query('DELETE FROM agents WHERE id = $1 AND deleted_at IS NOT NULL', [id]);
      return (result.rowCount ?? 0) > 0;
    } catch (err) {
      // #2055 — a default-agent entry or a user's selection still names the
      // tombstone (ON DELETE RESTRICT): purged only when nothing refers to it.
      if ((err as { code?: unknown } | null)?.code === '23503') {
        throw new ConfigValidationError(
          'the deleted agent is still named by a default-agent entry; change the entry first',
        );
      }
      throw err;
    }
  }

  /** Agent Builder — set (or clear, with null) the per-agent model routing.
   *  Direct write (not COALESCE) so the operator can disable routing.
   *
   *  Validates `main`/`triage`/`simple` against `@idaria/llm-provider` so an
   *  operator (or a stale REST client) cannot pin an agent to a model id that
   *  no installed provider serves — that would crash every turn at runtime
   *  with `404 not_found_error`. `null` clears routing back to the platform
   *  default and skips validation. */
  async setModelRouting(
    id: string,
    routing: Record<string, unknown> | null,
    activeProvider?: string,
  ): Promise<AgentRow> {
    if (routing) validateModelRoutingShape(routing, activeProvider);
    const { rows } = await this.pool.query<AgentDbRow>(
      `UPDATE agents SET model_routing = $2::jsonb, updated_at = now()
       WHERE id = $1 RETURNING *`,
      [id, routing ? JSON.stringify(routing) : null],
    );
    const row = rows[0];
    if (!row) throw new ConfigValidationError(`agent ${id} not found`);
    return mapAgent(row);
  }

  /** Agent Builder — persist an agent's cosmetic canvas coordinate. */
  async setCanvasPosition(
    id: string,
    pos: CanvasPosition | null,
  ): Promise<void> {
    await this.pool.query(
      `UPDATE agents SET canvas_position = $2::jsonb WHERE id = $1`,
      [id, pos ? JSON.stringify(pos) : null],
    );
  }

  /** Agent Builder — persist a channel binding's cosmetic canvas coordinate. */
  async setChannelBindingPosition(
    channelType: string,
    channelKey: string,
    pos: CanvasPosition | null,
  ): Promise<void> {
    await this.pool.query(
      `UPDATE channel_bindings SET canvas_position = $3::jsonb
       WHERE channel_type = $1 AND channel_key = $2`,
      [channelType, channelKey, pos ? JSON.stringify(pos) : null],
    );
  }

  // ── agent_plugins ─────────────────────────────────────────────────────
  async listAgentPlugins(
    agentId: string,
  ): Promise<readonly AgentPluginRow[]> {
    const { rows } = await this.pool.query<AgentPluginDbRow>(
      'SELECT * FROM agent_plugins WHERE agent_id = $1 ORDER BY plugin_id',
      [agentId],
    );
    return rows.map(mapAgentPlugin);
  }

  async listAllAgentPlugins(): Promise<readonly AgentPluginRow[]> {
    const { rows } = await this.pool.query<AgentPluginDbRow>(
      `SELECT * FROM agent_plugins WHERE ${ofLiveAgent('agent_id')} ORDER BY agent_id, plugin_id`,
    );
    return rows.map(mapAgentPlugin);
  }

  async upsertAgentPlugin(
    agentId: string,
    input: AgentPluginInput,
  ): Promise<AgentPluginRow> {
    const { rows } = await this.pool.query<AgentPluginDbRow>(
      `INSERT INTO agent_plugins (agent_id, plugin_id, config, enabled)
       VALUES ($1, $2, COALESCE($3::jsonb, '{}'::jsonb), COALESCE($4, true))
       ON CONFLICT (agent_id, plugin_id) DO UPDATE SET
         config  = EXCLUDED.config,
         enabled = EXCLUDED.enabled
       RETURNING *`,
      [
        agentId,
        input.pluginId,
        input.config ? JSON.stringify(input.config) : null,
        input.enabled ?? null,
      ],
    );
    const row = rows[0];
    if (!row) {
      throw new Error('upsertAgentPlugin: RETURNING produced no row');
    }
    return mapAgentPlugin(row);
  }

  async removeAgentPlugin(agentId: string, pluginId: string): Promise<void> {
    await this.pool.query(
      'DELETE FROM agent_plugins WHERE agent_id = $1 AND plugin_id = $2',
      [agentId, pluginId],
    );
  }

  /**
   * Uninstall revokes the plugin's bindings across every agent, including
   * disabled grants. Reinstalling the same id must require fresh consent.
   */
  async deleteAgentPluginsForPlugin(pluginId: string): Promise<number> {
    const result = await this.pool.query(
      'DELETE FROM agent_plugins WHERE plugin_id = $1',
      [pluginId],
    );
    return result.rowCount ?? 0;
  }

  // ── channel_bindings ──────────────────────────────────────────────────
  async listChannelBindings(): Promise<readonly ChannelBindingRow[]> {
    const { rows } = await this.pool.query<ChannelBindingDbRow>(
      'SELECT * FROM channel_bindings ORDER BY channel_type, channel_key',
    );
    return rows.map(mapBinding);
  }

  async listChannelBindingsForAgent(
    agentId: string,
  ): Promise<readonly ChannelBindingRow[]> {
    const { rows } = await this.pool.query<ChannelBindingDbRow>(
      `SELECT * FROM channel_bindings
       WHERE agent_id = $1
       ORDER BY channel_type, channel_key`,
      [agentId],
    );
    return rows.map(mapBinding);
  }

  async resolveBinding(
    channelType: string,
    channelKey: string,
  ): Promise<ChannelBindingRow | undefined> {
    const { rows } = await this.pool.query<ChannelBindingDbRow>(
      `SELECT * FROM channel_bindings
       WHERE channel_type = $1 AND channel_key = $2`,
      [channelType, channelKey],
    );
    return rows[0] ? mapBinding(rows[0]) : undefined;
  }

  async createChannelBinding(
    agentId: string,
    input: ChannelBindingInput,
  ): Promise<ChannelBindingRow> {
    try {
      const { rows } = await this.pool.query<ChannelBindingDbRow>(
        `INSERT INTO channel_bindings (channel_type, channel_key, agent_id)
         VALUES ($1, $2, $3)
         RETURNING *`,
        [input.channelType, input.channelKey, agentId],
      );
      const row = rows[0];
      if (!row) {
        throw new Error('createChannelBinding: RETURNING produced no row');
      }
      return mapBinding(row);
    } catch (err) {
      if (isUniqueViolation(err, 'channel_bindings_pkey')) {
        throw new ConfigValidationError(
          `channel binding (${input.channelType}, ${input.channelKey}) already bound to another agent`,
        );
      }
      throw err;
    }
  }

  async removeChannelBinding(
    channelType: string,
    channelKey: string,
  ): Promise<void> {
    await this.pool.query(
      `DELETE FROM channel_bindings
       WHERE channel_type = $1 AND channel_key = $2`,
      [channelType, channelKey],
    );
  }

  // ── channel identities (provisioned bots) ─────────────────────────────
  /**
   * Every agent's own bot as a routing key: the provisioned Microsoft Teams
   * bots below, plus the bots of other channels (`agent_channel_identities`).
   *
   * Teams:
   *
   * `agent_teams_identities` already holds the only mapping that matters —
   * `app_id` (the bot's Entra application id) against the agent it was
   * provisioned for. The Bot-Framework identity the middleware sees on an
   * inbound activity is `activity.recipient.id`, i.e. `28:<appId>`
   * lowercased; the Teams plugin builds the same string with its
   * `teamsBotKey()` helper and exact string equality is what routes, so the
   * projection is done here in SQL rather than anywhere a second spelling
   * could creep in.
   *
   * Rows without an `app_id` are provisioning runs that have not reached the
   * app-registration step — there is no bot to route to yet, so they are
   * skipped rather than projected to a `28:null` key.
   *
   * MISSING TABLE IS NOT AN ERROR. This package is embeddable without the
   * platform's migration series (`agent_teams_identities` arrives in
   * middleware/migrations/0049). "No identity table" means "no provisioned
   * bots", which is exactly the pre-existing behaviour — so an
   * undefined_table degrades to an empty list instead of taking the whole
   * snapshot load, and with it the registry boot, down with it.
   */
  async listChannelIdentities(): Promise<readonly ChannelIdentityRow[]> {
    const [teams, others] = await Promise.all([
      this.listTeamsIdentities(),
      this.listOtherChannelIdentities(),
    ]);
    return [...teams, ...others];
  }

  private async listTeamsIdentities(): Promise<readonly ChannelIdentityRow[]> {
    try {
      const { rows } = await this.pool.query<{
        agent_id: string;
        channel_key: string;
      }>(
        `SELECT agent_id, '28:' || lower(app_id) AS channel_key
           FROM agent_teams_identities
          WHERE app_id IS NOT NULL AND app_id <> ''
          ORDER BY channel_key`,
      );
      return rows.map((r) => ({
        channelType: 'teams',
        channelKey: r.channel_key,
        agentId: r.agent_id,
      }));
    } catch (err) {
      if (isUndefinedTable(err)) return [];
      throw err;
    }
  }

  /**
   * Spec 2042 §5.3 — an agent's own bot on every other channel (Telegram,
   * Discord, Slack; migration 0105). The channel plugin that runs the bot
   * chose the key when it was registered, so it is read as stored. Same
   * missing-table tolerance as the Teams source.
   */
  private async listOtherChannelIdentities(): Promise<readonly ChannelIdentityRow[]> {
    try {
      const { rows } = await this.pool.query<{
        agent_id: string;
        channel_type: string;
        channel_key: string;
      }>(
        `SELECT agent_id::text AS agent_id, channel_type, channel_key
           FROM agent_channel_identities
          ORDER BY channel_type, channel_key`,
      );
      return rows.map((r) => ({
        channelType: r.channel_type,
        channelKey: r.channel_key,
        agentId: r.agent_id,
      }));
    } catch (err) {
      if (isUndefinedTable(err)) return [];
      throw err;
    }
  }

  // ── aggregate read for the registry ───────────────────────────────────
  /**
   * Single-snapshot read of every config table. The registry calls this on
   * boot (and again on each `agents_changed` notification in US5) so the
   * registry sees a consistent view across all four tables without holding a
   * cross-table transaction.
   *
   * NOT transactional — concurrent writes during the call may produce a
   * mildly-stale snapshot. The US5 reload bus catches up on the next NOTIFY.
   */
  async loadSnapshot(): Promise<ConfigSnapshot> {
    const graph = new AgentGraphStore(this.pool);
    const [
      agents,
      plugins,
      bindings,
      identities,
      defaultEntries,
      subAgents,
      toolGrants,
      schedules,
      skills,
      mcpServers,
      personaSkillLinks,
      skillToolBindings,
      selections,
      availabilityPrincipals,
      consultationPairs,
    ] = await Promise.all([
      this.listAgents(),
      this.listAllAgentPlugins(),
      this.listChannelBindings(),
      this.listChannelIdentities(),
      this.routing.listDefaultEntries(),
      graph.listAllSubAgents(),
      graph.listAllToolGrants(),
      graph.listAllSchedules(),
      graph.listSkills(),
      graph.listMcpServers(),
      graph.listAllPersonaSkillLinks(),
      graph.listAllSkillToolBindings(),
      this.routing.listSelections(),
      this.routing.listAvailabilityPrincipals(),
      this.listConsultationPairs(),
    ]);
    // #2088 — the deleted agents, so routing can tell "bound to a deleted
    // agent" from "bound to nobody". A database before migration 0072 has no
    // tombstones.
    const tombstones = await this.listTombstones().catch((err: unknown) => {
      if ((err as { code?: unknown } | null)?.code === '42703') return [];
      throw err;
    });
    return {
      agents,
      agentPlugins: plugins,
      channelBindings: bindings,
      channelIdentities: identities,
      defaultEntries,
      subAgents,
      toolGrants,
      schedules,
      skills,
      mcpServers,
      personaSkillLinks,
      skillToolBindings,
      tombstones,
      selections,
      availabilityPrincipals,
      consultationPairs,
    };
  }

  /**
   * #2047 — every active consultation pair between live agents. A database
   * before migration 0097 (no table, no switch columns) has none.
   */
  async listConsultationPairs(): Promise<ConsultationPairRow[]> {
    try {
      const { rows } = await this.pool.query<{ from_agent_id: string; to_agent_id: string }>(
        `SELECT g.from_agent_id, g.to_agent_id
           FROM agent_consultation_grants g
           JOIN agents f ON f.id = g.from_agent_id AND ${liveAgentRow('f')} AND f.may_consult
           JOIN agents t ON t.id = g.to_agent_id AND ${liveAgentRow('t')} AND t.consultable
          ORDER BY g.from_agent_id, g.to_agent_id`,
      );
      return rows.map((r) => ({ fromAgentId: r.from_agent_id, toAgentId: r.to_agent_id }));
    } catch (err) {
      const code = (err as { code?: unknown } | null)?.code;
      if (isUndefinedTable(err) || code === '42703') return [];
      throw err;
    }
  }
}

/** #2047 — one active consultation pair: `fromAgentId` may consult `toAgentId`. */
export interface ConsultationPairRow {
  readonly fromAgentId: string;
  readonly toAgentId: string;
}

export interface ConfigSnapshot {
  /** LIVE agents. A deleted agent is in {@link tombstones}, never here. */
  readonly agents: readonly AgentRow[];
  /**
   * #2088 — deleted agents (migration 0072). Their `channelBindings` and
   * `channelIdentities` rows are still in this snapshot, on purpose: a
   * conversation bound to a deleted agent is refused by routing instead of
   * falling to the default agent. Optional for snapshot literals in tests.
   */
  readonly tombstones?: readonly AgentTombstone[];
  readonly agentPlugins: readonly AgentPluginRow[];
  readonly channelBindings: readonly ChannelBindingRow[];
  /**
   * Provisioned channel identities (see {@link ChannelIdentityRow}). Optional
   * so snapshot literals written before this existed — tests, fixtures, an
   * embedding host — stay valid and keep their pre-existing routing; a
   * deployment with no provisioned bots is indistinguishable from one that
   * never had the field.
   */
  readonly channelIdentities?: readonly ChannelIdentityRow[];
  /** #2055 — default-agent entries (migration 0081). Optional for fixtures. */
  readonly defaultEntries?: readonly DefaultAgentEntryRow[];
  /** #2055 — users' agent selections per conversation (migration 0082). */
  readonly selections?: readonly AgentSelectionRow[];
  /** #2055 — named people and groups per agent (migration 0083). */
  readonly availabilityPrincipals?: readonly AvailabilityPrincipalRow[];
  /**
   * #2047 — active consultation pairs (migration 0097): a directed grant
   * between two live agents whose switches are both on. Feeds each agent's
   * `consultableColleagues`. Optional for fixtures.
   */
  readonly consultationPairs?: readonly ConsultationPairRow[];
  // Agent Builder graph (P0). Optional so pre-existing snapshot literals
  // (tests, fixtures) stay valid; `loadSnapshot` always populates them.
  readonly subAgents?: readonly SubAgentRow[];
  readonly toolGrants?: readonly ToolGrantRow[];
  readonly schedules?: readonly ScheduleRow[];
  readonly skills?: readonly SkillRow[];
  /** Wave 8 — Agent → direct-answer persona-skill links. */
  readonly personaSkillLinks?: readonly PersonaSkillRow[];
  readonly mcpServers?: readonly McpServerRow[];
  /** Epic #459 W4 — operator bindings of skill capability contracts. */
  readonly skillToolBindings?: readonly SkillToolBindingRow[];
}

/** Postgres `undefined_table` (42P01) — the relation does not exist. */
function isUndefinedTable(err: unknown): boolean {
  return (
    !!err &&
    typeof err === 'object' &&
    (err as { code?: string }).code === '42P01'
  );
}

function isUniqueViolation(err: unknown, constraint?: string): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as { code?: string }).code;
  if (code !== '23505') return false;
  if (!constraint) return true;
  const c = (err as { constraint?: string }).constraint;
  return c === constraint;
}
