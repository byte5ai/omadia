/**
 * US9 / T042 — operator Agents REST router tests.
 *
 *  1. GET / returns the agent list + memory_scope + active flag from the
 *     fake registry.
 *  2. POST / creates an agent; PATCH /:slug updates name/status/privacy;
 *     DELETE /:slug removes it.
 *  3. PUT /:slug/plugins replaces the plugin set; PUT /:slug/bindings
 *     replaces the channel bindings (both call reload() afterwards).
 *  4. #2055: there is no fallback agent — no `PUT /fallback`; the default
 *     agent may be disabled and deleted; `GET /enabled` names the instance
 *     default; `PUT /:slug/availability` sets who may use an agent.
 *  5. POST /:slug/drain and /:slug/kill call registry.forceInvalidate.
 *  6. ConfigValidationError surfaces as HTTP 409.
 *  7. Zod errors surface as HTTP 400 with a structured `issues` array.
 *  8. 503 when no orchestratorRegistry is published.
 *  9. W0c (#861): GET /:slug/plugins reads the assignment; PATCH
 *     /:slug/plugins flips ONE plugin (config preserved, also for the default
 *     agent, unassigned+disable → 404); GET /:slug/grants returns
 *     the agent's tool grants (grant epoch included) + the plugin MCP
 *     grants of its assigned plugins, and 503s without a graph store.
 * 10. W1a (#860): POST /:slug/teams-identity ensures the identity row (one
 *     per agent) and enqueues the provisioning job WITHOUT awaiting it;
 *     GET /:slug/teams-identity projects the row incl. the teams_bots[]
 *     entry with a secret REF (never secret material); both 503 when the
 *     deps are unwired, POST 503s when teamsProvisioner@1 is missing.
 * 11. W2a (#860): projectTeamsBotConfig is the router's SINGLE teams_bot
 *     projection (GET must emit exactly its output), and the GET adds
 *     `last_error_detail` — the runner's own classifier decoding the
 *     last_error sentence, so the UI never parses English.
 * 12. W2a (#860): GET /:slug/teams is the DERIVED team↔agent read model —
 *     an install is reported only once the row says 'installed', consent
 *     comes from the runner's recorded failure, and the response advertises
 *     what the platform cannot do (uninstall / enumerate / multi-team).
 *     POST /:slug/teams records the target and resumes the chain (idempotent
 *     for the same team, 409 for a second one), DELETE answers 501.
 */

import { strict as assert } from 'node:assert';
import { readdir, readFile } from 'node:fs/promises';
import { after, afterEach, before, describe, it } from 'node:test';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';

import express from 'express';
import type { ModelInfo } from '@idaria/llm-provider';

import {
  ConfigValidationError,
  type AgentGraphStore,
  type ChatSessionStore,
  type ConfigStore,
  type OrchestratorRegistry,
} from '@idaria/orchestrator';
import {
  CONTEXT_MEMORY_MODES,
  chatLabelFromMembers,
  createOperatorAgentsRouter,
  defaultTeamsBotSecretRef,
  projectInstalledTeams,
  projectTeamsBotConfig,
  projectTeamsConsent,
  TEAMS_ASSIGNMENT_CAPABILITIES,
  TEAMS_UNINSTALL_MIN_CONNECTOR_VERSION,
  teamsAssignmentCapabilities,
  type OperatorTeamsIdentityRecord,
  type OperatorTeamsInstallRecord,
  projectAgentCardIdentity,
} from '../src/routes/operatorAgents.js';
import type { TeamEdge } from '../src/agentTeams/agentTeamStore.js';
import type { TeamsProvisionerAccessor } from '../src/platform/teamsProvisionerService.js';
import type { BotPresenceStore } from '../src/conductor/botPresenceStore.js';
import type { ChannelDirectoryRegistry } from '../src/channels/channelDirectoryRegistry.js';
import type { ConversationRosterRegistry } from '../src/channels/rosterRegistry.js';
import type { ConversationParticipant, ConversationRoster } from '@idaria/channel-sdk';
import type { TeamsTargetKind } from '../src/platform/teamsInstallTarget.js';
import { sealTeamsErrorDetail } from '../src/platform/teamsProvisioningErrorSeal.js';
import {
  armNotConfiguredDetail,
  consentMissingDetail,
  throttledDetail,
} from '../src/services/teamsProvisioningJob.js';
import {
  InMemoryInstalledRegistry,
  type InstalledRegistry,
} from '../src/plugins/installedRegistry.js';
import {
  CHANNEL_TEAMS_PLUGIN_ID,
  TEAMS_BOTS_CONFIG_KEY,
} from '../src/services/teamsBotsConfigSync.js';
import { listenLoopback } from './_helpers/listenLoopback.js';
import type { PluginCatalog } from '../src/plugins/manifestLoader.js';
import { TWO_SYSTEMS, twoSystems } from './_helpers/twoConnectedSystems.js';
import { FakeConfigRevisions } from './_helpers/fakeConfigRevisions.js';

/** #1033 — the model catalogue the policy routes validate against. */
const POLICY_CATALOG: Record<string, ModelInfo | undefined> = {
  'anthropic:claude-opus-4-8': {
    id: 'anthropic:claude-opus-4-8',
    provider: 'anthropic',
    modelId: 'claude-opus-4-8',
    label: 'Opus',
    class: 'frontier',
    maxTokens: 1,
    contextWindow: 1,
    vision: true,
    effortLevels: ['low', 'medium', 'high', 'xhigh'],
  },
  'openai:gpt-5.5': {
    id: 'openai:gpt-5.5',
    provider: 'openai',
    modelId: 'gpt-5.5',
    label: 'GPT',
    class: 'frontier',
    maxTokens: 1,
    contextWindow: 1,
    vision: false,
  },
  'claude-cli:sonnet-cli': {
    id: 'claude-cli:sonnet-cli',
    provider: 'claude-cli',
    modelId: 'sonnet-cli',
    label: 'Sonnet (CLI)',
    class: 'balanced',
    maxTokens: 1,
    contextWindow: 1,
    vision: false,
  },
};

interface AgentMem {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  privacyProfile: 'strict' | 'default';
  status: 'enabled' | 'disabled';
  /** W5 memory-ACL rollout mode (#899). Optional exactly like the real
   *  `AgentRow`, so a row seeded without it models a pre-0050 agent. */
  contextMemory?: 'off' | 'enforce' | 'enforce-strict' | 'members';
  /** #2290 — optional like the real row; absent models a pre-0122 agent. */
  contextMemorySwitchedAt?: string | null;
  /** #1018 — optional like the real row; absent models a pre-0058 agent. */
  agentToAgent?: 'off' | 'on';
  /** #1033 — optional like the real row; absent models a pre-0059 agent. */
  modelPolicy?: Record<string, unknown>;
  /** #2055 — optional like the real row; absent = available to nobody. */
  availableToEveryone?: boolean;
  availableChannels?: string[] | null;
  /** ADR-0377 — optional like the real row; absent models a pre-0129 agent. */
  area?: string | null;
  createdAt: Date;
  updatedAt: Date;
}
interface PeerPolicyMem {
  channelType: string;
  channelKey: string;
  agentId: string;
  agentToAgent: boolean;
  createdAt: Date;
  updatedAt: Date;
}
interface PluginMem {
  agentId: string;
  pluginId: string;
  config: Record<string, unknown>;
  enabled: boolean;
  createdAt: Date;
}
interface BindingMem {
  channelType: string;
  channelKey: string;
  agentId: string;
  createdAt: Date;
}

let idCounter = 0;
function newId(): string {
  // Monotonic, not time-based: two agents created in the same millisecond
  // must still get distinct ids (the W0c grants test creates two).
  idCounter += 1;
  return `00000000-0000-0000-0000-${String(idCounter).padStart(12, '0')}`;
}

/**
 * Hand-rolled fake ConfigStore. Reuses the production ConfigStore's method
 * names so the type narrows when handed to the router; only the methods
 * the router calls are implemented.
 */
class FakeConfigStore {
  /** #2315 — per-resource config revisions. */
  private readonly revisionTwin = new FakeConfigRevisions();
  configRevisions = this.revisionTwin.configRevisions;
  claimConfigRevision = this.revisionTwin.claimConfigRevision;
  agents = new Map<string, AgentMem>();
  plugins = new Map<string, PluginMem>(); // key: agentId|pluginId
  bindings = new Map<string, BindingMem>(); // key: type|key
  /** #2055 — named people and groups per agent (migration 0083). */
  availabilityPrincipals: Array<{ agentId: string; principal: string }> = [];
  /** #2055 — the slice of `RoutingTables` the router uses. */
  /** #2055 — the instance entry's agent (`null` = off). */
  instanceDefaultAgentId: string | null = null;
  readonly routing = {
    listDefaultEntries: (): Promise<Array<{ principal: null; channelType: null; agentId: string | null }>> =>
      Promise.resolve([{ principal: null, channelType: null, agentId: this.instanceDefaultAgentId }]),
    listAvailabilityPrincipals: (): Promise<Array<{ agentId: string; principal: string }>> =>
      Promise.resolve(this.availabilityPrincipals.slice()),
    setAvailability: (
      agentId: string,
      availability: { everyone: boolean; channels: readonly string[] | null; principals: readonly string[] },
    ): Promise<void> => {
      const agent = this.agents.get(agentId);
      if (agent) {
        this.agents.set(agentId, {
          ...agent,
          availableToEveryone: availability.everyone,
          availableChannels: availability.channels ? [...availability.channels] : null,
        });
      }
      this.availabilityPrincipals = [
        ...this.availabilityPrincipals.filter((p) => p.agentId !== agentId),
        ...[...new Set(availability.principals)].map((principal) => ({ agentId, principal })),
      ];
      return Promise.resolve();
    },
  };
  /** Provisioned bot identities (`28:<app id>` per agent) — what the
   *  peer-chat picker derives its candidates from. */
  identities: Array<{ channelType: string; channelKey: string; agentId: string }> = [];

  listAgents(): Promise<AgentMem[]> {
    return Promise.resolve(Array.from(this.agents.values()));
  }
  listChannelIdentities(): Promise<Array<{ channelType: string; channelKey: string; agentId: string }>> {
    return Promise.resolve(this.identities.slice());
  }
  listAllAgentPlugins(): Promise<PluginMem[]> {
    return Promise.resolve(Array.from(this.plugins.values()));
  }
  listChannelBindings(): Promise<BindingMem[]> {
    return Promise.resolve(Array.from(this.bindings.values()));
  }
  listAgentPlugins(agentId: string): Promise<PluginMem[]> {
    return Promise.resolve(
      Array.from(this.plugins.values()).filter((p) => p.agentId === agentId),
    );
  }
  listChannelBindingsForAgent(agentId: string): Promise<BindingMem[]> {
    return Promise.resolve(
      Array.from(this.bindings.values()).filter((b) => b.agentId === agentId),
    );
  }
  getAgentBySlug(slug: string): Promise<AgentMem | undefined> {
    for (const a of this.agents.values()) if (a.slug === slug) return Promise.resolve(a);
    return Promise.resolve(undefined);
  }
  createAgent(input: {
    slug: string;
    name: string;
    description?: string | null;
    privacyProfile?: 'strict' | 'default';
    status?: 'enabled' | 'disabled';
    area?: string | null;
  }): Promise<AgentMem> {
    for (const a of this.agents.values()) {
      if (a.slug === input.slug) {
        return Promise.reject(new ConfigValidationError(`slug "${input.slug}" exists`));
      }
    }
    const row: AgentMem = {
      id: newId(),
      slug: input.slug,
      name: input.name,
      description: input.description ?? null,
      privacyProfile: input.privacyProfile ?? 'default',
      status: input.status ?? 'enabled',
      ...(input.area !== undefined ? { area: input.area } : {}),
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    this.agents.set(row.id, row);
    return Promise.resolve(row);
  }
  /** ADR-0377 — like the SQL store: a plain column write. */
  setAgentArea(id: string, area: string | null): Promise<AgentMem> {
    const row = this.agents.get(id);
    if (!row) return Promise.reject(new ConfigValidationError(`not found`));
    const updated: AgentMem = { ...row, area, updatedAt: new Date() };
    this.agents.set(id, updated);
    return Promise.resolve(updated);
  }
  updateAgent(
    id: string,
    patch: Partial<{
      name: string;
      description: string | null;
      privacyProfile: 'strict' | 'default';
      status: 'enabled' | 'disabled';
      contextMemory: 'off' | 'enforce' | 'enforce-strict' | 'members';
      agentToAgent: 'off' | 'on';
      modelPolicy: Record<string, unknown>;
    }>,
  ): Promise<AgentMem> {
    const row = this.agents.get(id);
    if (!row) return Promise.reject(new ConfigValidationError(`not found`));
    const updated: AgentMem = {
      ...row,
      ...patch,
      // #2290 — like the SQL store: an explicit mode write ends the notice.
      ...(patch.contextMemory !== undefined ? { contextMemorySwitchedAt: null } : {}),
      updatedAt: new Date(),
    };
    this.agents.set(id, updated);
    return Promise.resolve(updated);
  }
  // #1018 — per-(channel, agent) peer policies. key: type|key|agentId
  peerPolicies = new Map<string, PeerPolicyMem>();
  listAgentChannelPolicies(agentId: string): Promise<PeerPolicyMem[]> {
    return Promise.resolve(
      Array.from(this.peerPolicies.values()).filter((p) => p.agentId === agentId),
    );
  }
  getAgentChannelPolicy(
    channelType: string,
    channelKey: string,
    agentId: string,
  ): Promise<PeerPolicyMem | undefined> {
    return Promise.resolve(this.peerPolicies.get(`${channelType}|${channelKey}|${agentId}`));
  }
  upsertAgentChannelPolicy(input: {
    channelType: string;
    channelKey: string;
    agentId: string;
    agentToAgent: boolean;
  }): Promise<PeerPolicyMem> {
    const key = `${input.channelType}|${input.channelKey}|${input.agentId}`;
    const prev = this.peerPolicies.get(key);
    const row: PeerPolicyMem = {
      ...input,
      createdAt: prev?.createdAt ?? new Date(),
      updatedAt: new Date(),
    };
    this.peerPolicies.set(key, row);
    return Promise.resolve(row);
  }
  deleteAgentChannelPolicy(
    channelType: string,
    channelKey: string,
    agentId: string,
  ): Promise<boolean> {
    return Promise.resolve(this.peerPolicies.delete(`${channelType}|${channelKey}|${agentId}`));
  }
  deleteAgent(id: string): Promise<void> {
    this.agents.delete(id);
    return Promise.resolve();
  }
  getAgentById(id: string): Promise<AgentMem | undefined> {
    return Promise.resolve(this.agents.get(id));
  }
  upsertAgentPlugin(
    agentId: string,
    input: { pluginId: string; config?: Record<string, unknown>; enabled?: boolean },
  ): Promise<PluginMem> {
    const row: PluginMem = {
      agentId,
      pluginId: input.pluginId,
      config: input.config ?? {},
      enabled: input.enabled ?? true,
      createdAt: new Date(),
    };
    this.plugins.set(`${agentId}|${input.pluginId}`, row);
    return Promise.resolve(row);
  }
  removeAgentPlugin(agentId: string, pluginId: string): Promise<void> {
    this.plugins.delete(`${agentId}|${pluginId}`);
    return Promise.resolve();
  }
  createChannelBinding(
    agentId: string,
    input: { channelType: string; channelKey: string },
  ): Promise<BindingMem> {
    const key = `${input.channelType}|${input.channelKey}`;
    const existing = this.bindings.get(key);
    if (existing && existing.agentId !== agentId) {
      return Promise.reject(
        new ConfigValidationError(`binding (${key}) already bound to another agent`),
      );
    }
    const row: BindingMem = { ...input, agentId, createdAt: new Date() };
    this.bindings.set(key, row);
    return Promise.resolve(row);
  }
  removeChannelBinding(channelType: string, channelKey: string): Promise<void> {
    this.bindings.delete(`${channelType}|${channelKey}`);
    return Promise.resolve();
  }
  resolveBinding(channelType: string, channelKey: string): Promise<BindingMem | undefined> {
    return Promise.resolve(this.bindings.get(`${channelType}|${channelKey}`));
  }
}

interface ToolGrantMem {
  id: string;
  agentId: string | null;
  subAgentId: string | null;
  toolKind: string;
  toolRef: string;
  mcpServerId: string | null;
  config: Record<string, unknown>;
  createdAt: Date;
  grantEpoch: string | null;
}
interface PluginMcpGrantMem {
  pluginId: string;
  mcpServerId: string;
  grantedBy: string;
  grantedAt: Date;
}

/** Fake AgentGraphStore — only the three reads GET /:slug/grants uses. */
class FakeGraphStore {
  toolGrants: ToolGrantMem[] = [];
  pluginGrants: PluginMcpGrantMem[] = [];
  servers: Array<{ id: string; name: string }> = [];
  /** agentId → its sub-agent ids, mirroring agent_subagents. */
  subAgentsOf: Record<string, readonly string[]> = {};

  listToolGrantsForAgent(agentId: string): Promise<ToolGrantMem[]> {
    // Mirrors the real store's contract (W0c): rows held directly by the
    // agent PLUS rows held by one of ITS sub-agents (agent_id NULL there).
    const subs = new Set(this.subAgentsOf[agentId] ?? []);
    return Promise.resolve(
      this.toolGrants.filter(
        (g) => g.agentId === agentId || (g.subAgentId !== null && subs.has(g.subAgentId)),
      ),
    );
  }
  listPluginMcpGrantsForPlugins(
    pluginIds: readonly string[],
  ): Promise<PluginMcpGrantMem[]> {
    const wanted = new Set(pluginIds);
    return Promise.resolve(this.pluginGrants.filter((g) => wanted.has(g.pluginId)));
  }
  listMcpServers(): Promise<Array<{ id: string; name: string }>> {
    return Promise.resolve(this.servers);
  }
}

/** W1a (#860) — in-memory `agent_teams_identities` store stub. */
interface TeamsIdentityMem {
  agentId: string;
  botSlug: string;
  displayName: string;
  state: string;
  teamId: string | null;
  appId: string | null;
  tenantId: string | null;
  teamsAppId: string | null;
  teamsAppExternalId: string | null;
  /** Migration 0054 — what `teamId` actually addresses. Optional, exactly
   *  like the router's port, so a row seeded without it still reads as the
   *  historical `'team'`. */
  targetKind?: TeamsTargetKind;
  lastError: string | null;
  /** Migration 0060 (#897) — the persisted structured form of `lastError`.
   *  Optional like the router's port: a row seeded without them is a
   *  pre-0060 row, classified from its sentence. */
  errorCode?: string | null;
  errorDetail?: unknown;
  /** Optional exactly like the router's port — a row seeded without
   *  timestamps must stay assignable to `OperatorTeamsIdentityRecord`. */
  createdAt?: Date;
  updatedAt?: Date;
}

class FakeTeamsIdentityStore {
  rows = new Map<string, TeamsIdentityMem>();
  ensureCalls: Array<{
    agentId: string;
    botSlug: string;
    displayName: string;
    teamId?: string;
  }> = [];
  enqueueFailures: Array<{ agentId: string; message: string }> = [];
  /** When set, ensureForAgent throws it (bot_slug_taken shape). */
  ensureError: Error | undefined;

  getByAgentId(agentId: string): Promise<OperatorTeamsIdentityRecord | undefined> {
    return Promise.resolve(this.rows.get(agentId));
  }
  ensureForAgent(input: {
    agentId: string;
    botSlug: string;
    displayName: string;
    teamId?: string;
  }): Promise<OperatorTeamsIdentityRecord> {
    this.ensureCalls.push({ ...input });
    if (this.ensureError) return Promise.reject(this.ensureError);
    const existing = this.rows.get(input.agentId);
    if (existing) {
      // Mirrors the real store's `team_id = COALESCE(EXCLUDED.team_id, …)`:
      // an ensure re-targets the install, never the identity itself.
      if (input.teamId !== undefined) existing.teamId = input.teamId;
      return Promise.resolve(existing);
    }
    const row: TeamsIdentityMem = {
      ...input,
      teamId: input.teamId ?? null,
      state: 'pending',
      appId: null,
      tenantId: null,
      teamsAppId: null,
      teamsAppExternalId: null,
      lastError: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    this.rows.set(input.agentId, row);
    return Promise.resolve(row);
  }
  recordEnqueueFailure(agentId: string, message: string): Promise<void> {
    this.enqueueFailures.push({ agentId, message });
    const row = this.rows.get(agentId);
    if (row) {
      // As the real store (#897): coded `unknown` and sealed to the sentence.
      row.lastError = `enqueue_failed: ${message}`;
      row.errorCode = 'unknown';
      row.errorDetail = sealTeamsErrorDetail(row.lastError, null);
    }
    return Promise.resolve();
  }
  /** #900 — mirrors AgentTeamsIdentityStore.clearTeamInstall. */
  clearTeamInstalls: string[] = [];
  clearTeamInstall(agentId: string): Promise<OperatorTeamsIdentityRecord> {
    this.clearTeamInstalls.push(agentId);
    const row = this.rows.get(agentId);
    if (!row) return Promise.reject(new Error(`no identity row for ${agentId}`));
    row.state = 'catalog_uploaded';
    row.teamId = null;
    row.lastError = null;
    row.errorCode = null;
    row.errorDetail = null;
    return Promise.resolve(row);
  }
}

/**
 * #900 — the connector's `uninstallFromTeam`, and the ability to LEAVE IT
 * OUT. A connector < 0.4.0 publishes an accessor without the method at all,
 * which is exactly what the route has to feature-detect, so the fake models
 * absence as a missing property rather than a method that throws.
 */
class FakeTeamsProvisioner {
  calls: Array<{ teamId: string; teamsAppId: string }> = [];
  outcome: 'uninstalled' | 'already-absent' = 'uninstalled';
  /** When set, uninstallFromTeam rejects with it (e.g. ConsentMissingError). */
  error: Error | undefined;

  uninstallFromTeam(input: {
    readonly teamId: string;
    readonly teamsAppId: string;
  }): Promise<{
    readonly outcome: 'uninstalled' | 'already-absent';
    readonly value: { readonly teamId: string; readonly teamsAppId: string };
  }> {
    this.calls.push({ ...input });
    if (this.error) return Promise.reject(this.error);
    return Promise.resolve({ outcome: this.outcome, value: { ...input } });
  }
}

/**
 * A connector that can remove a CHAT install too — `uninstallFromChat`, a
 * different Graph endpoint from `uninstallFromTeam` (`/chats/{id}` versus
 * `/teams/{id}`).
 *
 * A SUBCLASS rather than a flag on the base, so the base keeps modelling the
 * connector that installs into chats but cannot remove from them — the exact
 * skew the route has to feature-detect, and the state in which handing a chat
 * id to `uninstallFromTeam` produced a 400 from Graph.
 */
class FakeTeamsChatProvisioner extends FakeTeamsProvisioner {
  chatCalls: Array<{ chatId: string; teamsAppId: string }> = [];

  uninstallFromChat(input: {
    readonly chatId: string;
    readonly teamsAppId: string;
  }): Promise<{
    readonly outcome: 'uninstalled' | 'already-absent';
    readonly value: { readonly chatId: string; readonly teamsAppId: string };
  }> {
    this.chatCalls.push({ ...input });
    if (this.error) return Promise.reject(this.error);
    return Promise.resolve({ outcome: this.outcome, value: { ...input } });
  }
}

/** A connector too old to know about uninstalls: no method, not a stub. */
class LegacyTeamsProvisioner {}

/** Migration 0051 — the persisted team↔agent bindings, in memory. Bound only
 *  by the multi-team cases below, so every pre-existing test keeps running
 *  against the single-column read model it was written for. */
class FakeTeamsInstallStore {
  rows: OperatorTeamsInstallRecord[] = [];
  nameWrites: Array<{ teamId: string; displayName: string }> = [];
  removeCalls: Array<{ agentId: string; teamId: string }> = [];

  listForAgent(agentId: string): Promise<readonly OperatorTeamsInstallRecord[]> {
    return Promise.resolve(this.rows.filter((row) => row.agentId === agentId));
  }

  setDisplayName(
    agentId: string,
    teamId: string,
    displayName: string,
  ): Promise<boolean> {
    this.nameWrites.push({ teamId, displayName });
    const row = this.rows.find(
      (entry) => entry.agentId === agentId && entry.teamId === teamId,
    );
    if (!row) return Promise.resolve(false);
    this.rows = this.rows.map((entry) =>
      entry === row
        ? { ...entry, teamDisplayName: displayName, displayNameSyncedAt: new Date() }
        : entry,
    );
    return Promise.resolve(true);
  }

  remove(agentId: string, teamId: string): Promise<boolean> {
    this.removeCalls.push({ agentId, teamId });
    const before = this.rows.length;
    this.rows = this.rows.filter(
      (entry) => !(entry.agentId === agentId && entry.teamId === teamId),
    );
    return Promise.resolve(this.rows.length < before);
  }
}

/** Migration 0053 (#915) — the provisioning progress log, in memory. Bound
 *  only by the timeline cases below, so every pre-existing test keeps running
 *  against the pre-0053 response shape it was written for. */
class FakeTeamsEventStore {
  rows: Array<{
    id: string;
    agentId: string;
    at: Date;
    step: string;
    status: string;
    attempt: number | null;
    detail: string | null;
  }> = [];
  /** When set, `listRecent` rejects with it — the "table is unreadable"
   *  fixture. A status response must survive that. */
  readError: Error | undefined;
  lastLimit: number | undefined;

  listRecent(agentId: string, limit?: number): Promise<typeof this.rows> {
    this.lastLimit = limit;
    if (this.readError) return Promise.reject(this.readError);
    return Promise.resolve(
      this.rows.filter((row) => row.agentId === agentId).slice(0, limit ?? 30),
    );
  }
}

/** W1a (#860) — stubbed provisioning job runner. `enqueue` returns a promise
 *  that NEVER settles: if the POST handler awaited the run, its test would
 *  hang into the suite timeout, so a green run proves the async contract. */
class FakeTeamsRunner {
  enqueueCalls: Array<{ agentId: string; teamId: string }> = [];
  /** agentId -> in-flight teamId, mirroring the real runner's `inFlight` map. */
  running = new Map<string, string>();
  /** When set, enqueue rejects with it (and registers nothing in-flight). */
  enqueueError: Error | undefined;
  /** When set, enqueue RESOLVES with it instead of staying pending. Models
   *  the real runner's refusal, which is a resolved `{status:'rejected'}`
   *  value and NOT a rejected promise — the shape a `.catch()`-only caller
   *  silently drops. */
  enqueueResult: unknown | undefined;

  enqueue(request: { agentId: string; teamId: string }): Promise<unknown> {
    this.enqueueCalls.push({ ...request });
    if (this.enqueueError) return Promise.reject(this.enqueueError);
    if (this.enqueueResult !== undefined) {
      return Promise.resolve(this.enqueueResult);
    }
    // Mirrors the real runner: a successful enqueue synchronously holds an
    // in-flight run, so the POST's `running` flag reads true.
    this.running.set(request.agentId, request.teamId);
    return new Promise<unknown>(() => {});
  }
  isRunning(agentId: string): boolean {
    return this.running.has(agentId);
  }
  runningTeamId(agentId: string): string | null {
    return this.running.get(agentId) ?? null;
  }
}

/** Poll a predicate until it holds. The routes start a provisioning run
 *  WITHOUT awaiting it, so anything the outcome handler records lands a
 *  microtask (or more) after the response. */
async function waitFor(predicate: () => boolean, timeoutMs = 1000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("waitFor: predicate never became true");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

class FakeRegistry {
  reloadCalls = 0;
  invalidateCalls: Array<{ slug: string; mode: 'drain' | 'kill' }> = [];
  /** Live owners of bot keys — the partner names the peer-chat picker shows. */
  owners = new Map<string, { id: string; slug: string; name: string }>();
  /** #2055 — the instance entry's agent, when it serves. */
  instanceDefault: string | undefined;

  instanceDefaultSlug(): string | undefined {
    return this.instanceDefault;
  }
  list() {
    return [];
  }
  identityForChannel(channelType: string, channelKey: string) {
    const agent = this.owners.get(`${channelType}|${channelKey}`);
    return agent ? { agent } : undefined;
  }
  get(slug: string) {
    return { memoryScope: [`agent:fake:${slug}:*`, 'core'] };
  }
  reload(): Promise<{ actions: unknown[] }> {
    this.reloadCalls += 1;
    return Promise.resolve({ actions: [] });
  }
  forceInvalidate(slug: string, mode: 'drain' | 'kill'): Promise<number> {
    this.invalidateCalls.push({ slug, mode });
    return Promise.resolve(2);
  }
}

describe('createOperatorAgentsRouter', () => {
  let server: Server;
  let baseUrl: string;
  let store: FakeConfigStore;
  let registry: FakeRegistry;
  let graph: FakeGraphStore;
  let sessionStore: { list: () => Promise<unknown[]> };
  /** ADR-0386 — what the routes told the coupling, and whether the agent still existed then. */
  let couplingCalls: string[] = [];
  let teamsStore: FakeTeamsIdentityStore;
  let teamsRunner: FakeTeamsRunner;
  let provisionerInstalled: boolean;
  /** #900 — the accessor the route feature-detects on. `undefined` models a
   *  connector that is not installed at all. */
  let provisioner: FakeTeamsProvisioner | LegacyTeamsProvisioner | undefined;
  /** #910 — the installed registry the `teams_bots_sync` projection reads.
   *  `undefined` by default so every pre-existing test keeps the exact mount
   *  it was written against; the sync tests below bind it per case. */
  let installedPlugins: InstalledRegistry | undefined;
  let reachCatalog: PluginCatalog | undefined;
  /** Migration 0051 — `undefined` keeps the pre-0051 contract every existing
   *  case pins; the multi-team cases bind it per test. */
  let teamsInstalls: FakeTeamsInstallStore | undefined;
  /** Team-name resolver the route backfills from. `undefined` models a
   *  connector below 0.5.0, which has no `getTeam`. */
  let resolveTeamName: ((teamId: string) => Promise<string | null>) | undefined;
  /** Migration 0053 — `undefined` keeps the pre-0053 response shape every
   *  existing case pins; the timeline cases bind it per test. */
  let teamsEvents: FakeTeamsEventStore | undefined;
  /** #1018 — the presence directory the peer-chat picker reads. `undefined`
   *  models no DATABASE_URL: the list then carries no candidates. */
  let peerChats: BotPresenceStore | undefined;
  /** ADR-0384 — the team edges the router sees; per test. */
  let teamEdges: TeamEdge[] = [];
  /** Chat names: what the channel directory lists, and what the live roster
   *  answers per `channelType|conversationId`. `undefined` = source absent. */
  let chatDirectory: Array<{ channelType: string; key: string; label: string; members?: string[] }> | undefined;
  let chatRosters: Record<string, ConversationRoster | undefined> | undefined;
  let rosterRequests: { channelType: string; id: string; asChannelKey?: string }[] = [];

  before(async () => {
    store = new FakeConfigStore();
    registry = new FakeRegistry();
    graph = new FakeGraphStore();
    sessionStore = { list: () => Promise.resolve([]) };
    couplingCalls = [];
    teamsStore = new FakeTeamsIdentityStore();
    teamsRunner = new FakeTeamsRunner();
    provisionerInstalled = true;
    provisioner = new FakeTeamsProvisioner();
    installedPlugins = undefined;
    const app = express();
    app.use(express.json());
    app.use(
      '/api/v1/operator/agents',
      createOperatorAgentsRouter({
        getConfigStore: () => store as unknown as ConfigStore,
        onTeamChanged: () => {
          couplingCalls.push('team changed');
        },
        onOperatorTeamsInstallVoid: (agentId: string, targetId: string) => {
          couplingCalls.push(`install void:${agentId}:${targetId}`);
        },
        teamCoupling: {
          agentLeftRoom: async (channelType: string, agentId: string, rooms: readonly string[]) => {
            couplingCalls.push(`left:${channelType}:${agentId}:${rooms.join(',')}`);
            return [];
          },
          agentLeavesService: async (agentId: string) => {
            const alive = (await store.getAgentById(agentId)) !== undefined;
            couplingCalls.push(`service:${agentId}:${alive ? 'before' : 'after'} the delete`);
            return [];
          },
        },
        agentTeams: {
          listEdges: async () => teamEdges,
          removeAgent: async (agentId: string) => {
            const removed = teamEdges.filter((e) => e.leadAgentId === agentId || e.memberAgentId === agentId);
            teamEdges = teamEdges.filter((e) => !removed.includes(e));
            return removed;
          },
        },
        getRegistry: () => registry as unknown as OrchestratorRegistry,
        getChatSessionStore: () => sessionStore as unknown as ChatSessionStore,
        getAgentGraphStore: () => graph as unknown as AgentGraphStore,
        // #910 — read live, like every other getter here.
        getInstalledRegistry: () => installedPlugins,
        // #2054 — the reach reads the catalog; per-test fixture, undefined = nothing classified.
        getPluginCatalog: () => reachCatalog,
        // #1018 — the chats each bot is in; per-test fixture, undefined = no DB.
        getPeerChatDirectory: () => peerChats,
        // …and their names: directory entries + live rosters, both per test.
        getChannelDirectory: () =>
          chatDirectory ? ({ listAll: async () => chatDirectory } as unknown as ChannelDirectoryRegistry) : undefined,
        getConversationRosters: () =>
          chatRosters
            ? ({
                getRoster: async (channelType: string, id: string, opts?: { asChannelKey?: string }) => {
                  rosterRequests.push({ channelType, id, asChannelKey: opts?.asChannelKey });
                  return chatRosters?.[`${channelType}|${id}`];
                },
              } as unknown as ConversationRosterRegistry)
            : undefined,
        // #1033 — a two-provider catalogue; only anthropic holds a key.
        getModelPolicyContext: () => ({
          resolveModel: (provider: string, model: string) => POLICY_CATALOG[`${provider}:${model}`],
          usable: async (provider: string) => provider === 'anthropic' || provider === 'claude-cli',
          runsToolTurns: (provider: string) => provider !== 'claude-cli',
          switchesProviders: true,
          activeProvider: 'anthropic',
        }),
        // W1a (#860) — getters read the CURRENT fakes so afterEach resets apply.
        getTeamsIdentity: () => ({
          store: teamsStore,
          runner: teamsRunner,
          isProvisionerInstalled: () => provisionerInstalled,
          getProvisioner: () =>
            provisioner as unknown as TeamsProvisionerAccessor | undefined,
          ...(teamsInstalls === undefined ? {} : { installs: teamsInstalls }),
          ...(resolveTeamName === undefined ? {} : { resolveTeamName }),
          ...(teamsEvents === undefined ? {} : { events: teamsEvents }),
        }),
      }),
    );
    server = await listenLoopback(app);
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${String(addr.port)}/api/v1/operator/agents`;
  });

  after(async () => {
    await new Promise<void>((r) => server.close(() => r()));
  });

  afterEach(() => {
    couplingCalls = [];
    reachCatalog = undefined;
    store = new FakeConfigStore();
    graph = new FakeGraphStore();
    registry.reloadCalls = 0;
    registry.invalidateCalls = [];
    registry.owners = new Map();
    registry.instanceDefault = undefined;
    peerChats = undefined;
    teamEdges = [];
    chatDirectory = undefined;
    chatRosters = undefined;
    rosterRequests = [];
    teamsStore = new FakeTeamsIdentityStore();
    teamsRunner = new FakeTeamsRunner();
    provisionerInstalled = true;
    provisioner = new FakeTeamsProvisioner();
    installedPlugins = undefined;
    teamsInstalls = undefined;
    resolveTeamName = undefined;
    teamsEvents = undefined;
  });

  // ── Plugin Builder preview drafts (#2049) ────────────────────────────
  describe('Plugin Builder preview draft agents (#2049)', () => {
    it('refuses an operator agent in the preview slug space', async () => {
      const res = await fetch(baseUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ slug: 'builder-preview-d1', name: 'Sneaky' }),
      });
      assert.equal(res.status, 409);
      assert.equal(await store.getAgentBySlug('builder-preview-d1'), undefined);
    });

    it('never enables a preview draft agent', async () => {
      await store.createAgent({ slug: 'builder-preview-d1', name: 'Preview: Weather', status: 'draft' as never });
      const res = await fetch(`${baseUrl}/builder-preview-d1`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ status: 'enabled' }),
      });
      assert.equal(res.status, 409);
      assert.equal((await store.getAgentBySlug('builder-preview-d1'))?.status, 'draft');
    });

    it('is not in the directory and gets no grant', async () => {
      await store.createAgent({ slug: 'builder-preview-d1', name: 'Preview: Weather', status: 'draft' as never });
      await store.createAgent({ slug: 'mira', name: 'Mira' });
      const list = (await (await fetch(baseUrl)).json()) as { agents: Array<{ slug: string }> };
      const slugs = list.agents.map((a) => a.slug);
      assert.ok(slugs.includes('mira'));
      assert.equal(slugs.includes('builder-preview-d1'), false);

      const grant = await fetch(`${baseUrl}/builder-preview-d1/plugins`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ plugins: [] }),
      });
      assert.equal(grant.status, 409);
      const read = await fetch(`${baseUrl}/builder-preview-d1`);
      assert.notEqual(read.status, 409, 'reading stays possible');
    });
  });

  // ── model policy (#1033) ─────────────────────────────────────────────
  describe('model policy (#1033)', () => {
    it('GET /:slug/model-policy defaults to auto/none with the active provider', async () => {
      await store.createAgent({ slug: 'public', name: 'Public' });
      const res = await fetch(`${baseUrl}/public/model-policy`);
      assert.equal(res.status, 200);
      const body = (await res.json()) as { policy: unknown; activeProvider: string; vision: unknown };
      assert.deepEqual(body.policy, { primary: 'auto', fallback: 'none' });
      assert.equal(body.activeProvider, 'anthropic');
      assert.deepEqual(body.vision, {});
    });

    it('PUT /:slug/model-policy persists a validated policy, reports vision, reloads', async () => {
      await store.createAgent({ slug: 'public', name: 'Public' });
      const res = await fetch(`${baseUrl}/public/model-policy`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          primary: { provider: 'anthropic', model: 'claude-opus-4-8', effort: 'xhigh' },
          fallback: 'auto',
        }),
      });
      assert.equal(res.status, 200);
      const body = (await res.json()) as { ok: boolean; vision: { primary?: boolean } };
      assert.equal(body.ok, true);
      assert.equal(body.vision.primary, true);
      assert.deepEqual((await store.getAgentBySlug('public'))?.modelPolicy, {
        primary: { provider: 'anthropic', model: 'claude-opus-4-8', effort: 'xhigh' },
        fallback: 'auto',
      });
      assert.equal(registry.reloadCalls, 1);
    });

    it('PUT /:slug/model-policy rejects an unkeyed provider (409, like every config validation) and persists nothing', async () => {
      await store.createAgent({ slug: 'public', name: 'Public' });
      const res = await fetch(`${baseUrl}/public/model-policy`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ primary: { provider: 'openai', model: 'gpt-5.5' }, fallback: 'none' }),
      });
      // ConfigValidationError → 409 on this router (the same code a duplicate
      // slug or a cross-provider routing pick gets); a malformed BODY is 400.
      assert.equal(res.status, 409);
      assert.equal((await store.getAgentBySlug('public'))?.modelPolicy, undefined);
      assert.equal(registry.reloadCalls, 0);
    });

    it('PUT /:slug/model-policy rejects an effort the model does not declare and a malformed body', async () => {
      await store.createAgent({ slug: 'public', name: 'Public' });
      const undeclared = await fetch(`${baseUrl}/public/model-policy`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ primary: 'auto', fallback: { provider: 'anthropic', model: 'claude-opus-4-8', effort: 'max' } }),
      });
      // `max` is outside the contract vocabulary → the zod shape check (400).
      assert.equal(undeclared.status, 400);
      const outsideDeclared = await fetch(`${baseUrl}/public/model-policy`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ primary: 'auto', fallback: { provider: 'openai', model: 'gpt-5.5', effort: 'high' } }),
      });
      // In the vocabulary, but the model declares no levels → validation (409).
      assert.equal(outsideDeclared.status, 409);
      const malformed = await fetch(`${baseUrl}/public/model-policy`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ primary: 'sometimes' }),
      });
      assert.equal(malformed.status, 400);
    });

    it('#1871 — PUT refuses the subscription CLI with 400 and a code, persists nothing', async () => {
      await store.createAgent({ slug: 'public', name: 'Public' });
      const res = await fetch(`${baseUrl}/public/model-policy`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ primary: { provider: 'claude-cli', model: 'sonnet-cli' }, fallback: 'auto' }),
      });
      assert.equal(res.status, 400);
      const body = (await res.json()) as { error: string; message: string };
      assert.equal(body.error, 'model_policy_tool_incompatible');
      assert.match(body.message, /claude-cli/);
      assert.equal((await store.getAgentBySlug('public'))?.modelPolicy, undefined);
      assert.equal(registry.reloadCalls, 0);
    });

    it('#1877 — GET reports a primary whose provider has no key as unavailable, never deferred', async () => {
      const agent = await store.createAgent({ slug: 'public', name: 'Public' });
      store.agents.set(agent.id, {
        ...agent,
        modelPolicy: { primary: { provider: 'openai', model: 'gpt-5.5' }, fallback: 'none' },
      });
      const body = (await (await fetch(`${baseUrl}/public/model-policy`)).json()) as Record<string, unknown>;
      assert.equal(body['primaryUnavailable'], 'openai');
      assert.equal(body['deferredProvider'], undefined);
    });

    it('GET /:slug/model-policy reads an unrecognised stored shape as the default', async () => {
      const agent = await store.createAgent({ slug: 'public', name: 'Public' });
      store.agents.set(agent.id, { ...agent, modelPolicy: { primary: 'best', fallback: 'none' } });
      const res = await fetch(`${baseUrl}/public/model-policy`);
      assert.deepEqual(((await res.json()) as { policy: unknown }).policy, { primary: 'auto', fallback: 'none' });
    });
  });

  // ── agent-to-agent switches (#1018) ─────────────────────────────────
  describe('agent-to-agent switches (#1018)', () => {
    it('GET /:slug/agent-to-agent defaults to off and advertises the union', async () => {
      await store.createAgent({ slug: 'public', name: 'Public' });
      const res = await fetch(`${baseUrl}/public/agent-to-agent`);
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { slug: 'public', mode: 'off', modes: ['off', 'on'], revision: 0 });
    });

    it('GET /:slug/agent-to-agent reads an unknown persisted value as off', async () => {
      const agent = await store.createAgent({ slug: 'public', name: 'Public' });
      store.agents.set(agent.id, { ...agent, agentToAgent: 'maybe' as never });
      const res = await fetch(`${baseUrl}/public/agent-to-agent`);
      assert.equal(((await res.json()) as { mode: string }).mode, 'off');
    });

    it('PUT /:slug/agent-to-agent persists the mode and reloads the registry', async () => {
      await store.createAgent({ slug: 'public', name: 'Public' });
      const res = await fetch(`${baseUrl}/public/agent-to-agent`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mode: 'on' }),
      });
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { ok: true, mode: 'on', revision: 1 });
      assert.equal((await store.getAgentBySlug('public'))?.agentToAgent, 'on');
      assert.equal(registry.reloadCalls, 1);
    });

    it('#2315 (ADR-0277): a stale expected_revision is refused with 409 and nothing is written; the current one passes', async () => {
      await store.createAgent({ slug: 'public', name: 'Public' });
      const put = (body: unknown): Promise<Response> =>
        fetch(`${baseUrl}/public/agent-to-agent`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
      // Tab A and tab B both read revision 0; A saves first.
      assert.equal((await put({ mode: 'on', expected_revision: 0 })).status, 200);
      const stale = await put({ mode: 'off', expected_revision: 0 });
      assert.equal(stale.status, 409);
      assert.deepEqual(await stale.json(), {
        error: 'config_revision_conflict',
        code: 'operator_agents.config_revision_conflict',
        message: "the agent's agent_to_agent is at revision 1, not the expected 0",
        resource: 'agent_to_agent',
        expected_revision: 0,
        current_revision: 1,
      });
      assert.equal((await store.getAgentBySlug('public'))?.agentToAgent, 'on');
      // The current revision passes; a client without the field is unchecked.
      assert.equal((await put({ mode: 'off', expected_revision: 1 })).status, 200);
      assert.equal((await put({ mode: 'on' })).status, 200);
      const read = (await (await fetch(`${baseUrl}/public/agent-to-agent`)).json()) as { revision: number };
      assert.equal(read.revision, 3);
      // A malformed revision is a 400, not an unchecked write.
      assert.equal((await put({ mode: 'off', expected_revision: 'x' })).status, 400);
    });

    it('#2315: the other config writes carry the same check (fast lane, context memory, plugins, bindings, availability)', async () => {
      await store.createAgent({ slug: 'public', name: 'Public' });
      const cases: Array<{ path: string; body: Record<string, unknown> }> = [
        { path: 'fast-lane', body: { enabled: false } },
        { path: 'context-memory', body: { mode: 'members' } },
        { path: 'plugins', body: { plugins: [] } },
        { path: 'bindings', body: { bindings: [] } },
        { path: 'availability', body: { everyone: true, channels: null, principals: [] } },
      ];
      for (const c of cases) {
        const send = (expected: number): Promise<Response> =>
          fetch(`${baseUrl}/public/${c.path}`, {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ ...c.body, expected_revision: expected }),
          });
        const first = await send(0);
        assert.equal(first.status, 200, `${c.path}: ${await first.clone().text()}`);
        assert.equal(((await first.json()) as { revision: number }).revision, 1, c.path);
        const stale = await send(0);
        assert.equal(stale.status, 409, c.path);
        assert.equal(((await stale.json()) as { error: string }).error, 'config_revision_conflict', c.path);
      }
      const all = (await (await fetch(`${baseUrl}/public/config-revisions`)).json()) as { revisions: Record<string, number> };
      assert.equal(all.revisions['bindings'], 1);
      assert.equal(all.revisions['availability'], 1);
      assert.equal(all.revisions['model_policy'], 0);
    });

    it('ADR-0384: the list names the lead and the members of every agent; deleting an agent ends its teams', async () => {
      const create = async (slug: string): Promise<string> => {
        const res = await fetch(`${baseUrl}/`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ slug, name: slug }),
        });
        assert.equal(res.status, 201);
        return (await store.getAgentBySlug(slug))?.id ?? '';
      };
      const [management, hr, accounting] = [await create('management'), await create('hr'), await create('accounting')];
      const at = new Date(0);
      teamEdges = [
        { leadAgentId: management, memberAgentId: hr, createdBy: 'op', createdAt: at },
        { leadAgentId: management, memberAgentId: accounting, createdBy: 'op', createdAt: at },
      ];
      const teams = async (): Promise<Record<string, unknown>> => {
        const list = (await (await fetch(`${baseUrl}/`)).json()) as { agents: Array<{ slug: string; team: unknown }> };
        return Object.fromEntries(list.agents.map((a) => [a.slug, a.team]));
      };
      // The card of each agent comes with the list (no request per agent).
      const listed = (await (await fetch(`${baseUrl}/`)).json()) as { agents: Array<{ slug: string; identity: unknown }> };
      assert.deepEqual(listed.agents.find((a) => a.slug === 'hr')?.identity, {
        display_name: 'hr',
        short_description: null,
        accent_color: null,
        avatar: null,
      });
      assert.deepEqual(
        projectAgentCardIdentity({ slug: 'hr', name: 'hr', description: null }, {
          agentId: 'x',
          displayName: 'Hanna',
          shortDescription: 'HR-Mitarbeiterin',
          accentColor: '#336699',
          avatar: { etag: 'abc' },
        } as never),
        {
          display_name: 'Hanna',
          short_description: 'HR-Mitarbeiterin',
          accent_color: '#336699',
          avatar: { etag: 'abc', url: '/api/v1/operator/agents/hr/identity/avatar' },
        },
      );
      const before = await teams();
      assert.deepEqual(before['management'], { lead: null, leads: [], members: ['accounting', 'hr'] });
      assert.deepEqual(before['hr'], { lead: 'management', leads: ['management'], members: [] });

      assert.equal((await fetch(`${baseUrl}/management`, { method: 'DELETE' })).status, 200);
      assert.deepEqual(teamEdges, [], 'the edges of the deleted lead are gone');
      assert.equal(couplingCalls.filter((c) => c === 'team changed').length, 1, 'the broker and the rooms are told');
      const afterDelete = await teams();
      assert.deepEqual(afterDelete['hr'], { lead: null, leads: [], members: [] });
      assert.equal(afterDelete['management'], undefined);
    });

    it('ADR-0377: PUT /:slug/area sets, clears and checks the area revision; the list and create carry it', async () => {
      await store.createAgent({ slug: 'public', name: 'Public' });
      const put = (body: Record<string, unknown>): Promise<Response> =>
        fetch(`${baseUrl}/public/area`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
      const listed = async (slug: string): Promise<unknown> => {
        const list = (await (await fetch(`${baseUrl}/`)).json()) as { agents: Array<{ slug: string; area: unknown }> };
        return list.agents.find((a) => a.slug === slug)?.area;
      };
      assert.equal(await listed('public'), null);

      const first = await put({ area: '  Vertrieb ', expected_revision: 0 });
      assert.equal(first.status, 200);
      assert.deepEqual(await first.json(), { ok: true, area: 'Vertrieb', revision: 1 });
      assert.equal(await listed('public'), 'Vertrieb');

      // A drag based on the old state conflicts instead of overwriting.
      const stale = await put({ area: 'Service', expected_revision: 0 });
      assert.equal(stale.status, 409);
      assert.deepEqual(
        { ...((await stale.json()) as Record<string, unknown>), message: undefined },
        {
          error: 'config_revision_conflict',
          code: 'operator_agents.config_revision_conflict',
          message: undefined,
          resource: 'area',
          expected_revision: 0,
          current_revision: 1,
        },
      );
      assert.equal(await listed('public'), 'Vertrieb');

      // Blank clears; too long and a missing field are 400s that write nothing.
      assert.equal((await put({ area: 'x'.repeat(61) })).status, 400);
      assert.equal((await put({})).status, 400);
      const cleared = await put({ area: ' ', expected_revision: 1 });
      assert.deepEqual(await cleared.json(), { ok: true, area: null, revision: 2 });
      assert.equal(await listed('public'), null);
      const revisions = (await (await fetch(`${baseUrl}/public/config-revisions`)).json()) as {
        revisions: Record<string, number>;
      };
      assert.equal(revisions.revisions['area'], 2);
      const ghost = await fetch(`${baseUrl}/ghost/area`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ area: 'x' }),
      });
      assert.equal(ghost.status, 404);

      const created = await fetch(`${baseUrl}/`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ slug: 'service-desk', name: 'Service Desk', area: ' Service ' }),
      });
      assert.equal(created.status, 201);
      assert.equal(await listed('service-desk'), 'Service');
    });

    it('PUT /:slug/agent-to-agent rejects a mode outside the union with 400', async () => {
      await store.createAgent({ slug: 'public', name: 'Public' });
      const res = await fetch(`${baseUrl}/public/agent-to-agent`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mode: 'always' }),
      });
      assert.equal(res.status, 400);
    });

    it('peer-channels: PUT upserts, GET lists, DELETE removes; 404 for unknown pair', async () => {
      await store.createAgent({ slug: 'public', name: 'Public' });
      // Teams group-chat keys carry `:` and `@` — they must survive the path.
      const key = encodeURIComponent('19:9cdb0cd5@thread.skype');
      const put = await fetch(`${baseUrl}/public/peer-channels/teams/${key}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: true }),
      });
      assert.equal(put.status, 200);
      assert.deepEqual(await put.json(), {
        ok: true,
        channelType: 'teams',
        channelKey: '19:9cdb0cd5@thread.skype',
        enabled: true,
      });

      const list = await fetch(`${baseUrl}/public/peer-channels`);
      const body = (await list.json()) as {
        mode: string;
        channels: Array<{ channelType: string; channelKey: string; enabled: boolean }>;
      };
      assert.equal(body.mode, 'off');
      assert.equal(body.channels.length, 1);
      assert.equal(body.channels[0]?.channelKey, '19:9cdb0cd5@thread.skype');
      assert.equal(body.channels[0]?.enabled, true);

      const off = await fetch(`${baseUrl}/public/peer-channels/teams/${key}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: false }),
      });
      assert.equal(((await off.json()) as { enabled: boolean }).enabled, false);

      const del = await fetch(`${baseUrl}/public/peer-channels/teams/${key}`, { method: 'DELETE' });
      assert.equal(del.status, 200);
      const gone = await fetch(`${baseUrl}/public/peer-channels/teams/${key}`, { method: 'DELETE' });
      assert.equal(gone.status, 404);
    });

    it('peer-channels: a non-boolean body is 400, an unknown agent is 404', async () => {
      await store.createAgent({ slug: 'public', name: 'Public' });
      const bad = await fetch(`${baseUrl}/public/peer-channels/teams/x`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: 'yes' }),
      });
      assert.equal(bad.status, 400);
      const missing = await fetch(`${baseUrl}/nope/peer-channels`);
      assert.equal(missing.status, 404);
    });

    it('peer-channels: GET offers only the chats the agent\'s own bot is in, with the partners present', async () => {
      // Two provisioned agents. `hr` is in a group chat with `messias`, in a
      // channel alone, and in a personal chat — the operator must be able to
      // pick the first two and never see the third (no second bot can ever
      // be there). A chat `hr` was never added to is not a candidate at all.
      const hr = await store.createAgent({ slug: 'hr', name: 'Karen' });
      const messias = await store.createAgent({ slug: 'messias', name: 'Messias' });
      store.identities = [
        { channelType: 'teams', channelKey: '28:aaaa', agentId: hr.id },
        { channelType: 'teams', channelKey: '28:bbbb', agentId: messias.id },
      ];
      registry.owners.set('teams|28:aaaa', { id: hr.id, slug: 'hr', name: 'Karen' });
      registry.owners.set('teams|28:bbbb', { id: messias.id, slug: 'messias', name: 'Messias' });
      const asked: string[] = [];
      peerChats = {
        botAppIdsIn: async () => [],
        recentConversations: async () => [],
        conversationsOf: async (appId) => {
          asked.push(appId);
          if (appId !== 'aaaa') return [];
          const at = new Date('2026-09-07T10:00:00Z');
          return [
            { conversationId: '19:sales@thread.skype', teamsType: 'groupChat', name: 'Sales sync', updatedAt: at, botAppIds: ['aaaa', 'bbbb', 'cccc'] },
            { conversationId: '19:ops@thread.tacv2', teamsType: 'channel', name: null, updatedAt: at, botAppIds: ['aaaa'] },
            { conversationId: 'a:1', teamsType: 'personal', name: null, updatedAt: at, botAppIds: ['aaaa'] },
          ];
        },
      };

      const res = await fetch(`${baseUrl}/hr/peer-channels`);
      assert.equal(res.status, 200);
      const body = (await res.json()) as {
        channel_types: string[];
        available: Array<{ channelType: string; channelKey: string; label: string | null; kind: string | null; members: string[]; partners: Array<{ slug: string; name: string }> }>;
      };
      assert.deepEqual(asked, ['aaaa'], 'only the agent\'s own bot is looked up');
      assert.deepEqual(body.channel_types, ['teams']);
      assert.deepEqual(body.available, [
        // `cccc` has no live owner — an unowned bot is not a partner anyone can name.
        { channelType: 'teams', channelKey: '19:sales@thread.skype', label: 'Sales sync', kind: 'groupChat', members: [], partners: [{ slug: 'messias', name: 'Messias' }] },
        { channelType: 'teams', channelKey: '19:ops@thread.tacv2', label: null, kind: 'channel', members: [], partners: [] },
      ]);

      // No bot of its own → no channel kind, no candidate: the UI says so
      // instead of offering an empty picker.
      const none = await fetch(`${baseUrl}/messias/peer-channels`);
      const noneBody = (await none.json()) as { channel_types: string[]; available: unknown[] };
      assert.deepEqual(noneBody.channel_types, ['teams']);
      assert.deepEqual(noneBody.available, []);
      store.identities = [];
      const noBot = (await (await fetch(`${baseUrl}/hr/peer-channels`)).json()) as { channel_types: string[]; available: unknown[] };
      assert.deepEqual(noBot, { ...noBot, channel_types: [], available: [] });
    });

    it('peer-channels: an untitled chat is named from the directory, else from the live roster — never left as an id when a name exists', async () => {
      // Marcel's field test: the picker showed `19:9cdb0cd5…@thread.skype`
      // although /operator/channels names that chat. The name lives with
      // the channel plugin; the picker must ask it — directory first (same
      // label the channels page shows), roster as the post-restart fallback.
      const hr = await store.createAgent({ slug: 'hr', name: 'Karen' });
      store.identities = [{ channelType: 'teams', channelKey: '28:aaaa', agentId: hr.id }];
      const at = new Date('2026-09-07T10:00:00Z');
      peerChats = {
        botAppIdsIn: async () => [],
        recentConversations: async () => [],
        conversationsOf: async () => [
          { conversationId: '19:dir@thread.skype', teamsType: 'groupChat', name: null, updatedAt: at, botAppIds: ['aaaa'] },
          { conversationId: '19:roster@thread.skype', teamsType: 'groupChat', name: null, updatedAt: at, botAppIds: ['aaaa'] },
          { conversationId: '19:titled@thread.skype', teamsType: 'groupChat', name: 'Budget 2027', updatedAt: at, botAppIds: ['aaaa'] },
          { conversationId: '19:unknown@thread.skype', teamsType: 'groupChat', name: null, updatedAt: at, botAppIds: ['aaaa'] },
        ],
      };
      chatDirectory = [
        { channelType: 'teams', key: '19:dir@thread.skype', label: 'Teams · Sales sync', members: ['Anna Meier', 'Ben Ott'] },
        // Same key on another channel type must not leak across.
        { channelType: 'telegram', key: '19:roster@thread.skype', label: 'wrong channel' },
      ];
      const person = (id: string, displayName: string, isBot = false): ConversationParticipant => ({
        userRef: { kind: 'teams' as ConversationParticipant['userRef']['kind'], id, displayName },
        isBot,
      });
      chatRosters = {
        'teams|19:roster@thread.skype': {
          conversationType: 'group',
          partial: false,
          participants: [person('u1', 'Carla Diaz'), person('u2', 'Dieter Fink'), person('b1', 'Karen', true), person('u3', 'Eva Gross'), person('u4', 'Finn Hahn')],
        },
      };

      const body = (await (await fetch(`${baseUrl}/hr/peer-channels`)).json()) as {
        available: Array<{ channelKey: string; label: string | null; members: string[] }>;
      };
      const byKey = new Map(body.available.map((c) => [c.channelKey, c]));
      // Directory wins and carries its members verbatim.
      assert.deepEqual(byKey.get('19:dir@thread.skype'), { ...byKey.get('19:dir@thread.skype'), label: 'Teams · Sales sync', members: ['Anna Meier', 'Ben Ott'] });
      // Roster fallback: humans only (the bot is a partner, not a member),
      // Teams-style "first three, +rest" label.
      assert.deepEqual(byKey.get('19:roster@thread.skype'), {
        ...byKey.get('19:roster@thread.skype'),
        label: 'Carla Diaz, Dieter Fink, Eva Gross, +1',
        members: ['Carla Diaz', 'Dieter Fink', 'Eva Gross', 'Finn Hahn'],
      });
      // #2043 — the roster is read as the agent's own bot, the one that is
      // in the chat; the default bot would name nobody.
      assert.ok(rosterRequests.length > 0);
      assert.ok(rosterRequests.every((r) => r.asChannelKey === '28:aaaa'), JSON.stringify(rosterRequests));
      // A titled chat keeps its own title.
      assert.equal(byKey.get('19:titled@thread.skype')?.label, 'Budget 2027');
      // Nothing knows this one: id it is, and the UI says so.
      assert.deepEqual(byKey.get('19:unknown@thread.skype'), { ...byKey.get('19:unknown@thread.skype'), label: null, members: [] });
    });

    it('chatLabelFromMembers mirrors how Teams names an untitled group chat', () => {
      assert.equal(chatLabelFromMembers([]), null);
      assert.equal(chatLabelFromMembers(['  ']), null);
      assert.equal(chatLabelFromMembers(['Anna']), 'Anna');
      assert.equal(chatLabelFromMembers(['Anna', 'Ben', 'Cid']), 'Anna, Ben, Cid');
      assert.equal(chatLabelFromMembers(['Anna', 'Ben', 'Cid', 'Dan', 'Eve']), 'Anna, Ben, Cid, +2');
    });

    it('peer-channels: GET without a presence directory still lists the enabled rows, just no candidates', async () => {
      const hr = await store.createAgent({ slug: 'hr', name: 'Karen' });
      store.identities = [{ channelType: 'teams', channelKey: '28:aaaa', agentId: hr.id }];
      const key = encodeURIComponent('19:x@thread.skype');
      await fetch(`${baseUrl}/hr/peer-channels/teams/${key}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: true }),
      });
      const body = (await (await fetch(`${baseUrl}/hr/peer-channels`)).json()) as {
        channels: unknown[];
        channel_types: string[];
        available: unknown[];
      };
      assert.equal(body.channels.length, 1);
      assert.deepEqual(body.channel_types, ['teams']);
      assert.deepEqual(body.available, []);
    });
  });

  // ── W5 memory-ACL rollout switch (#899) ─────────────────────────────
  describe('context-memory rollout switch (#899)', () => {
    it('GET /:slug/context-memory defaults to off and advertises the union', async () => {
      await store.createAgent({ slug: 'public', name: 'Public' });
      const res = await fetch(`${baseUrl}/public/context-memory`);
      assert.equal(res.status, 200);
      const body = (await res.json()) as {
        slug: string;
        mode: string;
        modes: string[];
      };
      assert.equal(body.slug, 'public');
      assert.equal(body.mode, 'off');
      // The UI renders its radio group from this list, so the route owns the
      // union. A drift here would silently drop a mode from the operator's
      // choices while the runtime still honours it.
      assert.deepEqual(body.modes, ['off', 'enforce', 'enforce-strict', 'members']);
    });

    it('GET /:slug/context-memory reads an unknown persisted value as off', async () => {
      const agent = await store.createAgent({ slug: 'public', name: 'Public' });
      // A value written by a NEWER middleware during a rolling deploy, or by
      // hand. Deny-default: the operator must not see "on" for a mode this
      // process would route as off.
      store.agents.set(agent.id, {
        ...agent,
        contextMemory: 'enforce-super-strict' as never,
      });
      const res = await fetch(`${baseUrl}/public/context-memory`);
      assert.equal(res.status, 200);
      assert.equal(((await res.json()) as { mode: string }).mode, 'off');
    });

    it('GET /:slug/context-memory 404s for an unknown agent', async () => {
      const res = await fetch(`${baseUrl}/nope/context-memory`);
      assert.equal(res.status, 404);
      assert.equal(((await res.json()) as { error: string }).error, 'not_found');
    });

    it('PUT /:slug/context-memory persists the mode and triggers a reload', async () => {
      await store.createAgent({ slug: 'public', name: 'Public' });
      const res = await fetch(`${baseUrl}/public/context-memory`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mode: 'enforce' }),
      });
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { ok: true, mode: 'enforce', revision: 1 });
      assert.equal((await store.getAgentBySlug('public'))?.contextMemory, 'enforce');
      // Without the reload the switch would only take effect on the next
      // process restart, which is the shape of bug that reads as "it did
      // nothing" in production.
      assert.equal(registry.reloadCalls, 1);
    });

    it('PUT /:slug/context-memory accepts enforce-strict and switches back to off', async () => {
      await store.createAgent({ slug: 'public', name: 'Public' });
      for (const mode of ['enforce-strict', 'off'] as const) {
        const res = await fetch(`${baseUrl}/public/context-memory`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(mode === 'off' ? { mode, shared: true } : { mode }),
        });
        assert.equal(res.status, 200);
        assert.equal((await store.getAgentBySlug('public'))?.contextMemory, mode);
      }
    });

    it('PUT /:slug/context-memory refuses off without shared: true (#2290)', async () => {
      const agent = await store.createAgent({ slug: 'public', name: 'Public' });
      store.agents.set(agent.id, { ...agent, contextMemory: 'members' });
      const res = await fetch(`${baseUrl}/public/context-memory`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mode: 'off' }),
      });
      assert.equal(res.status, 409);
      assert.equal(
        ((await res.json()) as { error: string }).error,
        'context_memory_shared_required',
      );
      assert.equal((await store.getAgentBySlug('public'))?.contextMemory, 'members');
      assert.equal(registry.reloadCalls, 0);
    });

    it('GET reports the 0122 switch until an operator sets a mode (#2290)', async () => {
      const agent = await store.createAgent({ slug: 'public', name: 'Public' });
      const at = '2026-11-27T08:00:00.000Z';
      store.agents.set(agent.id, { ...agent, contextMemory: 'members', contextMemorySwitchedAt: at });
      const before = (await (await fetch(`${baseUrl}/public/context-memory`)).json()) as {
        switchedFromOffAt: string | null;
      };
      assert.equal(before.switchedFromOffAt, at);
      const put = await fetch(`${baseUrl}/public/context-memory`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mode: 'members' }),
      });
      assert.equal(put.status, 200);
      const after = (await (await fetch(`${baseUrl}/public/context-memory`)).json()) as {
        switchedFromOffAt: string | null;
      };
      assert.equal(after.switchedFromOffAt, null);
    });

    it('PUT /:slug/context-memory rejects a mode outside the union with 400', async () => {
      await store.createAgent({ slug: 'public', name: 'Public' });
      const res = await fetch(`${baseUrl}/public/context-memory`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mode: 'enforce-ish' }),
      });
      assert.equal(res.status, 400);
      assert.equal(((await res.json()) as { error: string }).error, 'invalid_body');
      // Rejected, not coerced: an agent left untouched is auditable, an agent
      // silently reset to `off` while the UI shows `enforce` is not.
      assert.equal((await store.getAgentBySlug('public'))?.contextMemory, undefined);
      assert.equal(registry.reloadCalls, 0);
    });

    it('PUT /:slug/context-memory 404s for an unknown agent and writes nothing', async () => {
      const res = await fetch(`${baseUrl}/nope/context-memory`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mode: 'enforce' }),
      });
      assert.equal(res.status, 404);
      assert.equal(registry.reloadCalls, 0);
    });

    it('PATCH /:slug leaves an enforcing agent enforcing', async () => {
      // The dashboard's rename/enable form sends whatever it holds. It must
      // not be able to carry a memory-scope change along with a rename.
      const agent = await store.createAgent({ slug: 'public', name: 'Public' });
      store.agents.set(agent.id, { ...agent, contextMemory: 'enforce' });
      const res = await fetch(`${baseUrl}/public`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Renamed' }),
      });
      assert.equal(res.status, 200);
      const after = await store.getAgentBySlug('public');
      assert.equal(after?.name, 'Renamed');
      assert.equal(after?.contextMemory, 'enforce');
    });

    it('the advertised union matches the latest CHECK constraint on context_memory', async () => {
      // The column's CHECK is the last line of defence. If the route offered a
      // mode the constraint lacks, the write would fail at the database with a
      // 500 instead of a validation error — so the two unions are pinned to
      // each other. The constraint in force is the one the highest-numbered
      // migration writes (0050 created it, 0062 added 'members').
      const dir = new URL('../migrations/', import.meta.url);
      const files = (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort();
      let sql = '';
      for (const file of files) {
        const text = await readFile(new URL(file, dir), 'utf8');
        if (/agents_context_memory_check[\s\S]*context_memory\s+IN\s*\(/.test(text)) sql = text;
      }
      const match = /context_memory\s+IN\s*\(([^)]*)\)/.exec(sql);
      assert.ok(match, 'a migration must CHECK context_memory against a value list');
      const fromSql = [...match[1]!.matchAll(/'([^']+)'/g)].map((m) => m[1]);
      assert.deepEqual(fromSql, [...CONTEXT_MEMORY_MODES]);
    });
  });

  it('POST / creates an agent and triggers a reload', async () => {
    const res = await fetch(baseUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ slug: 'public', name: 'Public Agent' }),
    });
    assert.equal(res.status, 201);
    const body = (await res.json()) as { slug: string };
    assert.equal(body.slug, 'public');
    assert.equal(registry.reloadCalls, 1);
  });

  it('POST / surfaces a Zod validation error as HTTP 400', async () => {
    const res = await fetch(baseUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ slug: '', name: 'x' }),
    });
    assert.equal(res.status, 400);
    const body = (await res.json()) as { error: string; issues: unknown[] };
    assert.equal(body.error, 'invalid_body');
    assert.ok(Array.isArray(body.issues));
  });

  it('POST / surfaces a ConfigValidationError as HTTP 409', async () => {
    const res = await fetch(baseUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ slug: 'deleted', name: 'Reserved' }),
    });
    assert.equal(res.status, 409);
    const body = (await res.json()) as { error: string };
    assert.equal(body.error, 'config_validation');
  });

  it('#1885: POST / answers a taken slug with 409 slug_taken', async () => {
    await store.createAgent({ slug: 'pub', name: 'Pub' });
    const res = await fetch(baseUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ slug: 'pub', name: 'Dup' }),
    });
    assert.equal(res.status, 409);
    assert.deepEqual(await res.json(), { error: 'slug_taken', slug: 'pub', message: 'agent slug "pub" already exists' });
  });

  it('#1885: POST / answers a malformed slug with 400 on the slug field', async () => {
    for (const slug of ['p07-x-', '-p07', 'Test X', 'a'.repeat(65)]) {
      const res = await fetch(baseUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ slug, name: 'x' }),
      });
      assert.equal(res.status, 400, slug);
      const body = (await res.json()) as { error: string; issues: Array<{ path: string }> };
      assert.equal(body.error, 'invalid_body');
      assert.deepEqual([...new Set(body.issues.map((i) => i.path))], ['slug']);
    }
  });

  it('GET / returns the agent list with runtime memory_scope', async () => {
    await store.createAgent({ slug: 'public', name: 'Public' });
    const res = await fetch(baseUrl);
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      agents: Array<{ slug: string; memory_scope: string[] }>;
    };
    assert.equal(body.agents.length, 1);
    assert.equal(body.agents[0]!.slug, 'public');
    assert.deepEqual(body.agents[0]!.memory_scope, [
      'agent:fake:public:*',
      'core',
    ]);
  });

  it('PATCH /:slug updates status and triggers a reload', async () => {
    await store.createAgent({ slug: 'public', name: 'Public' });
    const res = await fetch(`${baseUrl}/public`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'disabled' }),
    });
    assert.equal(res.status, 200);
    const agent = await store.getAgentBySlug('public');
    assert.equal(agent?.status, 'disabled');
    assert.equal(registry.reloadCalls, 1);
  });

  it('DELETE /:slug removes the agent', async () => {
    await store.createAgent({ slug: 'public', name: 'Public' });
    const res = await fetch(`${baseUrl}/public`, { method: 'DELETE' });
    assert.equal(res.status, 200);
    assert.equal(await store.getAgentBySlug('public'), undefined);
  });

  it('#2055: PATCH /:slug may DISABLE the instance default agent (no fallback_protected)', async () => {
    await store.createAgent({ slug: 'standard', name: 'Standard' });
    registry.instanceDefault = 'standard';
    const res = await fetch(`${baseUrl}/standard`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'disabled' }),
    });
    assert.equal(res.status, 200, 'its conversations get a notice naming it, not another agent');
    assert.equal((await store.getAgentBySlug('standard'))?.status, 'disabled');
  });

  it('PATCH /:slug allows ENABLING / renaming the default agent', async () => {
    await store.createAgent({ slug: 'standard', name: 'Standard' });
    registry.instanceDefault = 'standard';
    const res = await fetch(`${baseUrl}/standard`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'enabled', name: 'Renamed' }),
    });
    assert.equal(res.status, 200);
  });

  it('#2055: DELETE /:slug may delete the instance default agent (no fallback_protected)', async () => {
    await store.createAgent({ slug: 'standard', name: 'Standard' });
    registry.instanceDefault = 'standard';
    const res = await fetch(`${baseUrl}/standard`, { method: 'DELETE' });
    assert.equal(res.status, 200);
    assert.equal(await store.getAgentBySlug('standard'), undefined);
  });

  it('E2 (#2054, ADR-0384): a lead with a member that holds something becomes available to everyone only with confirmBroadReach', async () => {
    const lead = await store.createAgent({ slug: 'management', name: 'Management' });
    const member = await store.createAgent({ slug: 'accounting', name: 'Accounting' });
    const systems = twoSystems();
    reachCatalog = systems.catalog;
    installedPlugins = systems.installed;
    // One system of two is enough: it is what everyone would reach.
    await store.upsertAgentPlugin(member.id, { pluginId: TWO_SYSTEMS[0] });
    teamEdges = [{ leadAgentId: lead.id, memberAgentId: member.id, createdBy: 'op', createdAt: new Date(0) }];
    const put = (body: Record<string, unknown>): Promise<Response> =>
      fetch(`${baseUrl}/management/availability`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    // Named people only: nobody is asked.
    assert.equal((await put({ everyone: false, channels: null, principals: ['user:marta@example.org'] })).status, 200);
    const refused = await put({ everyone: true, channels: null, principals: [] });
    assert.equal(refused.status, 409);
    const body = (await refused.json()) as Record<string, unknown>;
    assert.equal(body['error'], 'broad_reach_confirmation_required');
    assert.equal(body['change'], 'lead_available_to_everyone');
    assert.deepEqual((body['changes'] as { change: string }[]).map((c) => c.change), ['lead_available_to_everyone']);
    assert.equal(body['lead'], 'management');
    assert.deepEqual(body['members'], ['accounting']);
    assert.notEqual((await store.getAgentBySlug('management'))?.availableToEveryone, true, 'nothing was written');
    assert.equal((await put({ everyone: true, channels: null, principals: [], confirmBroadReach: true })).status, 200);
    assert.equal((await store.getAgentBySlug('management'))?.availableToEveryone, true);
    // Already for everyone: saving it again widens nothing and asks nobody.
    assert.equal((await put({ everyone: true, channels: ['teams'], principals: [] })).status, 200);

    // A grant to a member afterwards asks too: assigning first and granting
    // later is no way around the confirmation.
    const late = await store.createAgent({ slug: 'hr', name: 'HR' });
    teamEdges = [...teamEdges, { leadAgentId: lead.id, memberAgentId: late.id, createdBy: 'op', createdAt: new Date(1) }];
    const grant = (payload: Record<string, unknown>): Promise<Response> =>
      fetch(`${baseUrl}/hr/plugins`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
    const one = [{ id: TWO_SYSTEMS[1], enabled: true }];
    const asked = await grant({ plugins: one });
    assert.equal(asked.status, 409);
    const askedBody = (await asked.json()) as Record<string, unknown>;
    assert.equal(askedBody['error'], 'broad_reach_confirmation_required');
    assert.equal(askedBody['change'], 'member_grant');
    assert.deepEqual(askedBody['leads'], ['management']);
    assert.deepEqual(askedBody['exposed'], [
      { member: 'hr', grants: [`plugin:${TWO_SYSTEMS[1]}`], systems: [{ key: `plugin:${TWO_SYSTEMS[1]}`, name: 'Web search' }] },
    ]);
    assert.equal((await store.listAgentPlugins(late.id)).length, 0, 'nothing was written');
    assert.deepEqual((askedBody['changes'] as { change: string }[]).map((c) => c.change), ['member_grant']);
    assert.equal((await grant({ plugins: one, confirmBroadReach: true })).status, 200);
    assert.equal((await store.listAgentPlugins(late.id)).length, 1);

    // Both checks at once: the second system makes the member reach every
    // connected system AND opens it to everyone through the lead. The
    // refusal names both, so one confirmation covers nothing unseen.
    const all = TWO_SYSTEMS.map((id) => ({ id, enabled: true }));
    const twice = await grant({ plugins: all });
    assert.equal(twice.status, 409);
    const twiceBody = (await twice.json()) as { change: string; changes: { change: string; leads?: string[]; exposed?: { grants: string[] }[] }[] };
    assert.equal(twiceBody.change, 'grant', 'the first check stays flat, as older clients read it');
    assert.deepEqual(twiceBody.changes.map((c) => c.change), ['grant', 'member_grant']);
    assert.deepEqual(twiceBody.changes[1]?.leads, ['management']);
    assert.deepEqual(twiceBody.changes[1]?.exposed?.[0]?.grants, [`plugin:${TWO_SYSTEMS[0]}`]);
    assert.equal((await store.listAgentPlugins(late.id)).length, 1, 'nothing was written');
    // ADR-0388 — the token of the EARLIER refusal (one check) does not confirm
    // this one (two checks): held again, nothing written.
    const earlier = askedBody['confirmToken'] as string;
    const current = (twiceBody as unknown as { confirmToken: string }).confirmToken;
    assert.notEqual(earlier, current);
    const stale = await grant({ plugins: all, confirmBroadReach: true, confirmToken: earlier });
    assert.equal(stale.status, 409);
    const staleBody = (await stale.json()) as { staleConfirmation: boolean; confirmToken: string; changes: unknown[] };
    assert.equal(staleBody.staleConfirmation, true);
    assert.equal(staleBody.confirmToken, current);
    assert.equal(staleBody.changes.length, 2);
    assert.equal((await store.listAgentPlugins(late.id)).length, 1, 'nothing was written');
    assert.equal((await grant({ plugins: all, confirmBroadReach: true, confirmToken: current })).status, 200);
    assert.equal((await store.listAgentPlugins(late.id)).length, 2);
    teamEdges = [];
  });

  it('ADR-0386: DELETE /:slug ends the coupled rooms of the agent while its bots are still known', async () => {
    const agent = await store.createAgent({ slug: 'management', name: 'Management' });
    const res = await fetch(`${baseUrl}/management`, { method: 'DELETE' });
    assert.equal(res.status, 200);
    // No team edge went with it, so nobody is told that a team changed.
    assert.deepEqual(couplingCalls, [`service:${agent.id}:before the delete`]);
  });

  it('PUT /:slug/plugins replaces the plugin set', async () => {
    const agent = await store.createAgent({ slug: 'public', name: 'Public' });
    await store.upsertAgentPlugin(agent.id, { pluginId: '@idaria/old' });
    const res = await fetch(`${baseUrl}/public/plugins`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        plugins: [
          { id: '@idaria/a', enabled: true },
          { id: '@idaria/b', enabled: false },
        ],
      }),
    });
    assert.equal(res.status, 200);
    const remaining = await store.listAgentPlugins(agent.id);
    const ids = remaining.map((p) => p.pluginId).sort();
    assert.deepEqual(ids, ['@idaria/a', '@idaria/b']);
    // #1873 — the answer carries the stored set, so the editor reseeds from
    // it instead of from page props a refresh has not replaced yet.
    const body = (await res.json()) as {
      plugins: Array<{ id: string; enabled: boolean }>;
    };
    assert.deepEqual(
      body.plugins.map((p) => [p.id, p.enabled]).sort(),
      [
        ['@idaria/a', true],
        ['@idaria/b', false],
      ],
    );
  });

  it('GET /:slug/plugins reads the assignment (W0c #861)', async () => {
    const agent = await store.createAgent({ slug: 'public', name: 'Public' });
    await store.upsertAgentPlugin(agent.id, {
      pluginId: '@idaria/odoo',
      config: { url: 'https://odoo.example' },
      enabled: true,
    });
    await store.upsertAgentPlugin(agent.id, {
      pluginId: '@idaria/confluence',
      enabled: false,
    });
    const res = await fetch(`${baseUrl}/public/plugins`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      slug: string;
      plugins: Array<{ id: string; config: Record<string, unknown>; enabled: boolean }>;
    };
    assert.equal(body.slug, 'public');
    assert.equal('fallback' in body, false, '#2055: no fallback flag any more');
    const byId = new Map(body.plugins.map((p) => [p.id, p]));
    assert.equal(byId.size, 2);
    assert.deepEqual(byId.get('@idaria/odoo')?.config, { url: 'https://odoo.example' });
    assert.equal(byId.get('@idaria/odoo')?.enabled, true);
    assert.equal(byId.get('@idaria/confluence')?.enabled, false);
  });

  it('GET /:slug/plugins 404s for an unknown agent', async () => {
    const res = await fetch(`${baseUrl}/ghost/plugins`);
    assert.equal(res.status, 404);
    assert.equal(((await res.json()) as { error: string }).error, 'not_found');
  });

  it('PATCH /:slug/plugins disables ONE plugin, preserves its config, reloads', async () => {
    const agent = await store.createAgent({ slug: 'public', name: 'Public' });
    await store.upsertAgentPlugin(agent.id, {
      pluginId: '@idaria/odoo',
      config: { url: 'https://odoo.example' },
      enabled: true,
    });
    const res = await fetch(`${baseUrl}/public/plugins`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: '@idaria/odoo', enabled: false }),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      ok: boolean;
      plugin: { id: string; enabled: boolean };
    };
    assert.equal(body.ok, true);
    assert.deepEqual(body.plugin, { id: '@idaria/odoo', enabled: false });
    const rows = await store.listAgentPlugins(agent.id);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.enabled, false);
    assert.deepEqual(
      rows[0]!.config,
      { url: 'https://odoo.example' },
      'toggle must not wipe the per-agent config',
    );
    assert.equal(registry.reloadCalls, 1);
  });

  it('PATCH /:slug/plugins with enabled=true assigns a not-yet-assigned plugin', async () => {
    const agent = await store.createAgent({ slug: 'public', name: 'Public' });
    const res = await fetch(`${baseUrl}/public/plugins`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: '@idaria/fresh', enabled: true }),
    });
    assert.equal(res.status, 200);
    const rows = await store.listAgentPlugins(agent.id);
    assert.deepEqual(
      rows.map((p) => ({ id: p.pluginId, enabled: p.enabled })),
      [{ id: '@idaria/fresh', enabled: true }],
    );
  });

  it('PATCH /:slug/plugins with enabled=false on an unassigned plugin → 404 plugin_not_assigned', async () => {
    await store.createAgent({ slug: 'public', name: 'Public' });
    const res = await fetch(`${baseUrl}/public/plugins`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: '@idaria/ghost', enabled: false }),
    });
    assert.equal(res.status, 404);
    assert.equal(
      ((await res.json()) as { error: string }).error,
      'plugin_not_assigned',
    );
    assert.equal(registry.reloadCalls, 0, 'no reload on a rejected toggle');
  });

  it('#2055: PATCH /:slug/plugins keeps the default agent\'s per-agent config (no global-config special case)', async () => {
    const agent = await store.createAgent({ slug: 'special', name: 'Special' });
    registry.instanceDefault = 'special';
    await store.upsertAgentPlugin(agent.id, {
      pluginId: '@idaria/odoo',
      config: { url: 'https://odoo.example' },
      enabled: true,
    });
    const res = await fetch(`${baseUrl}/special/plugins`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: '@idaria/odoo', enabled: false }),
    });
    assert.equal(res.status, 200);
    assert.equal('fallback' in ((await res.json()) as object), false);
    const rows = await store.listAgentPlugins(agent.id);
    assert.deepEqual(rows[0]!.config, { url: 'https://odoo.example' });
  });

  it('GET /:slug/grants returns tool grants + plugin MCP grants + grant epoch (W0c #861)', async () => {
    const agent = await store.createAgent({ slug: 'public', name: 'Public' });
    const other = await store.createAgent({ slug: 'other', name: 'Other' });
    await store.upsertAgentPlugin(agent.id, { pluginId: '@idaria/odoo' });
    graph.servers = [{ id: 'srv-1', name: 'odoo-mcp' }];
    graph.toolGrants = [
      {
        id: 'g-1',
        agentId: agent.id,
        subAgentId: null,
        toolKind: 'mcp',
        toolRef: 'mcp:odoo-mcp:search',
        mcpServerId: 'srv-1',
        config: {},
        createdAt: new Date('2026-08-01T00:00:00Z'),
        grantEpoch: '2026-08-20 10:00:00+00',
      },
      {
        id: 'g-2',
        agentId: agent.id,
        subAgentId: null,
        toolKind: 'builtin',
        toolRef: 'web_search',
        mcpServerId: null,
        config: {},
        createdAt: new Date('2026-08-02T00:00:00Z'),
        grantEpoch: '2026-08-21 09:30:00+00',
      },
      {
        id: 'g-3',
        agentId: other.id,
        subAgentId: null,
        toolKind: 'mcp',
        toolRef: 'mcp:odoo-mcp:write',
        mcpServerId: 'srv-1',
        config: {},
        createdAt: new Date('2026-08-03T00:00:00Z'),
        grantEpoch: null,
      },
    ];
    graph.pluginGrants = [
      {
        pluginId: '@idaria/odoo',
        mcpServerId: 'srv-1',
        grantedBy: 'operator',
        grantedAt: new Date('2026-08-10T00:00:00Z'),
      },
      {
        pluginId: '@idaria/unassigned',
        mcpServerId: 'srv-1',
        grantedBy: 'operator',
        grantedAt: new Date('2026-08-11T00:00:00Z'),
      },
    ];
    const res = await fetch(`${baseUrl}/public/grants`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      slug: string;
      grant_epoch: string | null;
      tool_grants: Array<{
        id: string;
        server_name: string | null;
        grant_epoch: string | null;
      }>;
      plugin_mcp_grants: Array<{ plugin_id: string; server_name: string | null }>;
    };
    assert.equal(body.slug, 'public');
    assert.equal(body.grant_epoch, '2026-08-21 09:30:00+00', 'latest bump wins');
    assert.deepEqual(
      body.tool_grants.map((g) => g.id),
      ['g-1', 'g-2'],
      'only the agent\'s own grants',
    );
    assert.equal(body.tool_grants[0]!.server_name, 'odoo-mcp');
    assert.equal(body.tool_grants[0]!.grant_epoch, '2026-08-20 10:00:00+00');
    assert.deepEqual(
      body.plugin_mcp_grants.map((g) => g.plugin_id),
      ['@idaria/odoo'],
      'plugin grants scoped to the plugins assigned to THIS agent',
    );
    assert.equal(body.plugin_mcp_grants[0]!.server_name, 'odoo-mcp');
  });

  it('GET /:slug/grants includes grants held by the agent\'s SUB-agents, attributed via sub_agent_id (W0c)', async () => {
    // agent_tool_grants is a XOR table: a sub-agent-held grant has agent_id
    // NULL. Hiding those rows made the detail page claim "no grants" while
    // the sub-agent could reach the server (the W0c review's failing state).
    const agent = await store.createAgent({ slug: 'public', name: 'Public' });
    const other = await store.createAgent({ slug: 'other', name: 'Other' });
    graph.servers = [{ id: 'srv-1', name: 'odoo-mcp' }];
    graph.subAgentsOf = { [agent.id]: ['sa-researcher'], [other.id]: ['sa-foreign'] };
    graph.toolGrants = [
      {
        id: 'g-sub',
        agentId: null,
        subAgentId: 'sa-researcher',
        toolKind: 'mcp',
        toolRef: 'odoo-mcp:search',
        mcpServerId: 'srv-1',
        config: {},
        createdAt: new Date('2026-08-01T00:00:00Z'),
        grantEpoch: '2026-08-22 08:00:00+00',
      },
      {
        id: 'g-foreign',
        agentId: null,
        subAgentId: 'sa-foreign',
        toolKind: 'mcp',
        toolRef: 'odoo-mcp:write',
        mcpServerId: 'srv-1',
        config: {},
        createdAt: new Date('2026-08-02T00:00:00Z'),
        grantEpoch: null,
      },
    ];
    const res = await fetch(`${baseUrl}/public/grants`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      grant_epoch: string | null;
      tool_grants: Array<{ id: string; sub_agent_id: string | null; tool_ref: string }>;
    };
    assert.deepEqual(
      body.tool_grants.map((g) => g.id),
      ['g-sub'],
      "own sub-agents' grants in, other agents' sub-agents out",
    );
    assert.equal(body.tool_grants[0]!.sub_agent_id, 'sa-researcher');
    assert.equal(
      body.grant_epoch,
      '2026-08-22 08:00:00+00',
      'a sub-agent grant epoch counts toward the agent-level max',
    );
  });

  it('GET /:slug/grants normalizes a serverName-prefixed mcp tool_ref to the bare tool name (W0c)', async () => {
    // Stored refs may carry the '<serverName>:' prefix (canvas edges persist
    // the caller's raw ref). Every other reader normalizes via
    // mcpToolNameFromRef; the read model must too, so the UI can compare
    // tool_ref against discoveredTools[].name verbatim.
    const agent = await store.createAgent({ slug: 'public', name: 'Public' });
    graph.servers = [{ id: 'srv-1', name: 'odoo-mcp' }];
    graph.toolGrants = [
      {
        id: 'g-prefixed',
        agentId: agent.id,
        subAgentId: null,
        toolKind: 'mcp',
        toolRef: 'odoo-mcp:search_partners',
        mcpServerId: 'srv-1',
        config: {},
        createdAt: new Date('2026-08-01T00:00:00Z'),
        grantEpoch: null,
      },
      {
        id: 'g-native',
        agentId: agent.id,
        subAgentId: null,
        toolKind: 'native',
        toolRef: 'memory:search', // native refs are NOT server-prefixed — stay verbatim
        mcpServerId: null,
        config: {},
        createdAt: new Date('2026-08-02T00:00:00Z'),
        grantEpoch: null,
      },
    ];
    const res = await fetch(`${baseUrl}/public/grants`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { tool_grants: Array<{ id: string; tool_ref: string }> };
    assert.equal(body.tool_grants[0]!.tool_ref, 'search_partners');
    assert.equal(body.tool_grants[1]!.tool_ref, 'memory:search');
  });

  it('index.ts supplies getAgentGraphStore to the operator-agents mount (wiring pin, W0c)', async () => {
    // The route tests above inject their own store; they cannot see a missing
    // option at the REAL mount. That exact gap shipped once: index.ts called
    // createOperatorAgentsRouter without getAgentGraphStore and every
    // /grants request 503ed in every environment (W0c review blocker). Pin
    // the wiring statically so the option cannot silently disappear again.
    const indexSource = await readFile(new URL('../src/index.ts', import.meta.url), 'utf8');
    const mount = /createOperatorAgentsRouter\(\{([\s\S]*?)\}\)/.exec(indexSource)?.[1];
    assert.ok(mount, 'index.ts no longer mounts createOperatorAgentsRouter — update this pin');
    assert.match(
      mount,
      /getAgentGraphStore:/,
      'index.ts must pass getAgentGraphStore to createOperatorAgentsRouter — without it every GET /:slug/grants 503s',
    );
    assert.match(mount, /new AgentGraphStore\(graphPool\)/, 'the option must construct the real store from graphPool');
    // OM-75 / OM-78 (#1000, #1001) — without this the readiness banner never
    // learns WHY the runtime is down and falls back to the no-access copy.
    assert.match(
      mount,
      /getReadinessCause:/,
      'index.ts must pass getReadinessCause to createOperatorAgentsRouter — without it the 503 carries no cause',
    );
    // #1018 — without this the peer-chat picker has nothing to offer and the
    // operator is back to typing conversation ids.
    assert.match(
      mount,
      /getPeerChatDirectory:/,
      'index.ts must pass getPeerChatDirectory to createOperatorAgentsRouter — without it GET /:slug/peer-channels lists no candidate chats',
    );
    assert.match(
      indexSource,
      /createBotPresenceStore\(graphPool/,
      'the peer-chat directory must be the real presence store over graphPool',
    );
    // Without these the picker names chats by id — the very thing the field
    // test rejected — because the names live with the channel plugin.
    assert.match(mount, /getChannelDirectory:\s*\(\)\s*=>\s*channelDirectoryRegistry/, 'index.ts must hand the channel directory to the peer-chat picker');
    assert.match(mount, /getConversationRosters:\s*\(\)\s*=>\s*conversationRosterRegistry/, 'index.ts must hand the roster registry to the peer-chat picker');
  });

  it('index.ts wires syncBotConfig into the provisioning runner (wiring pin, #910)', async () => {
    // The runner treats a missing sync port as "the operator configures
    // channel-teams by hand" — exactly the pre-#910 behaviour, and exactly the
    // regression a unit test with an injected port cannot see. Pin the real
    // boot wiring instead.
    const indexSource = await readFile(new URL('../src/index.ts', import.meta.url), 'utf8');
    const runner = /new TeamsProvisioningJobRunner\(\{([\s\S]*?)\n    \}\)/.exec(
      indexSource,
    )?.[1];
    assert.ok(
      runner,
      'index.ts no longer constructs TeamsProvisioningJobRunner — update this pin',
    );
    assert.match(
      runner,
      /syncBotConfig:/,
      'index.ts must pass syncBotConfig to TeamsProvisioningJobRunner — without it a provisioned bot stays unconfigured until an operator pastes the block by hand',
    );
    assert.match(
      runner,
      /syncTeamsBotConfig\(/,
      'the port must delegate to services/teamsBotsConfigSync.ts, not re-implement the write',
    );
    assert.match(
      runner,
      /reactivate: reactivateAgent/,
      'the sync must reload the plugin through the same funnel every other live config change uses',
    );
  });

  it('index.ts supplies getTeamsIdentity to the operator-agents mount (wiring pin, W1a #860)', async () => {
    // Same rationale as the getAgentGraphStore pin above: the route tests
    // inject their own deps and cannot see a missing option at the REAL
    // mount. Pin the wiring statically so the teams-identity routes cannot
    // silently degrade to a permanent 503.
    const indexSource = await readFile(new URL('../src/index.ts', import.meta.url), 'utf8');
    const mount = /createOperatorAgentsRouter\(\{([\s\S]*?)\}\)/.exec(indexSource)?.[1];
    assert.ok(mount, 'index.ts no longer mounts createOperatorAgentsRouter — update this pin');
    assert.match(
      mount,
      /getTeamsIdentity:/,
      'index.ts must pass getTeamsIdentity to createOperatorAgentsRouter — without it every /:slug/teams-identity request 503s',
    );
    assert.match(
      mount,
      /'agentTeamsIdentityStore'/,
      'the option must resolve the identity store through the service registry',
    );
    assert.match(
      mount,
      /'teamsProvisioningJobRunner'/,
      'the option must resolve the provisioning job runner through the service registry',
    );
    assert.match(
      mount,
      /serviceRegistry\.has\('teamsProvisioner'\)/,
      'provisioner availability must come live from the service registry',
    );
  });

  it('GET /:slug/grants → grant_epoch null when no grant was ever bumped', async () => {
    const agent = await store.createAgent({ slug: 'public', name: 'Public' });
    graph.toolGrants = [
      {
        id: 'g-1',
        agentId: agent.id,
        subAgentId: null,
        toolKind: 'builtin',
        toolRef: 'web_search',
        mcpServerId: null,
        config: {},
        createdAt: new Date(),
        grantEpoch: null,
      },
    ];
    const res = await fetch(`${baseUrl}/public/grants`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { grant_epoch: string | null };
    assert.equal(body.grant_epoch, null);
  });

  it('GET /:slug/grants 503s when no agent graph store is wired', async () => {
    const app = express();
    app.use(express.json());
    app.use(
      '/api/v1/operator/agents',
      createOperatorAgentsRouter({
        getConfigStore: () => store as unknown as ConfigStore,
        getRegistry: () => registry as unknown as OrchestratorRegistry,
        getChatSessionStore: () => sessionStore as unknown as ChatSessionStore,
      }),
    );
    const s = await listenLoopback(app);
    try {
      await store.createAgent({ slug: 'public', name: 'Public' });
      const addr = s.address() as AddressInfo;
      const res = await fetch(
        `http://127.0.0.1:${String(addr.port)}/api/v1/operator/agents/public/grants`,
      );
      assert.equal(res.status, 503);
      assert.equal(
        ((await res.json()) as { error: string }).error,
        'agent_graph_store_unavailable',
      );
    } finally {
      await new Promise<void>((r) => s.close(() => r()));
    }
  });

  // ── #915: the provisioning timeline on the status endpoint ──────────
  //
  // The five persisted chain states say WHERE a run is; these events say what
  // it has been doing between them, which is where the minutes go. The field
  // is ADDITIVE — every assertion below also has to leave the rest of the
  // envelope exactly as the pre-0053 cases above pin it.

  describe('provisioning timeline (#915)', () => {
    function event(overrides: Record<string, unknown> = {}): {
      id: string;
      agentId: string;
      at: Date;
      step: string;
      status: string;
      attempt: number | null;
      detail: string | null;
    } {
      return {
        id: '1',
        agentId: 'agent-id',
        at: new Date('2026-08-28T10:00:00.000Z'),
        step: 'app_registered',
        status: 'started',
        attempt: null,
        detail: null,
        ...overrides,
      } as ReturnType<typeof event>;
    }

    it('GET /:slug/teams-identity publishes the run timeline, newest first', async () => {
      const agent = await store.createAgent({ slug: 'sales', name: 'Sales' });
      teamsStore.rows.set(agent.id, {
        agentId: agent.id,
        botSlug: 'sales',
        displayName: 'Sales',
        state: 'bot_created',
        teamId: 'aaaaaaaa-0000-4000-8000-000000000001',
        appId: 'app-1',
        tenantId: 'tenant-1',
        teamsAppId: null,
        teamsAppExternalId: null,
        lastError: null,
      });
      const events = new FakeTeamsEventStore();
      // Newest first, as the store returns them (ORDER BY id DESC).
      events.rows = [
        event({
          id: '3',
          agentId: agent.id,
          step: 'bot_created',
          status: 'retrying',
          attempt: 2,
          detail: 'retry_in_ms=2000;max_attempts=5',
        }),
        event({ id: '2', agentId: agent.id, step: 'bot_created' }),
        event({ id: '1', agentId: agent.id, status: 'succeeded' }),
      ];
      teamsEvents = events;

      const res = await fetch(`${baseUrl}/sales/teams-identity`);
      assert.equal(res.status, 200);
      const body = (await res.json()) as {
        state: string;
        provisioning_events: Array<{
          id: string;
          at: string;
          step: string;
          status: string;
          attempt: number | null;
          detail: string | null;
        }>;
        identity: { bot_slug: string };
      };

      assert.deepEqual(
        body.provisioning_events.map((e) => `${e.step}/${e.status}`),
        ['bot_created/retrying', 'bot_created/started', 'app_registered/succeeded'],
      );
      // The two numbers the operator copy is built from have to survive the
      // wire as structured values, not as an English sentence.
      assert.equal(body.provisioning_events[0]?.attempt, 2);
      assert.equal(
        body.provisioning_events[0]?.detail,
        'retry_in_ms=2000;max_attempts=5',
      );
      // `at` is an ISO string, like every other timestamp in this envelope.
      assert.equal(
        body.provisioning_events[0]?.at,
        '2026-08-28T10:00:00.000Z',
      );
      // Additive: the pre-0053 payload is untouched.
      assert.equal(body.state, 'bot_created');
      assert.equal(body.identity.bot_slug, 'sales');
      // The endpoint bounds what it publishes — a status poll every 3s per
      // open panel must not turn into a page of JSON.
      assert.equal(events.lastLimit, 30);
    });

    it('reports an empty timeline on a mount without the events store (pre-0053)', async () => {
      const agent = await store.createAgent({ slug: 'sales', name: 'Sales' });
      teamsStore.rows.set(agent.id, {
        agentId: agent.id,
        botSlug: 'sales',
        displayName: 'Sales',
        state: 'pending',
        teamId: null,
        appId: null,
        tenantId: null,
        teamsAppId: null,
        teamsAppExternalId: null,
        lastError: null,
      });

      const res = await fetch(`${baseUrl}/sales/teams-identity`);
      assert.equal(res.status, 200);
      const body = (await res.json()) as { provisioning_events: unknown[] };
      assert.deepEqual(body.provisioning_events, []);
    });

    it('still answers the identity when the timeline cannot be read', async () => {
      // The timeline is decoration on a response whose real payload is the
      // identity row. A middleware below migration 0053, an unreadable table,
      // a query that timed out — none of them are a reason to deny an
      // operator the state of their agent.
      const agent = await store.createAgent({ slug: 'sales', name: 'Sales' });
      teamsStore.rows.set(agent.id, {
        agentId: agent.id,
        botSlug: 'sales',
        displayName: 'Sales',
        state: 'installed',
        teamId: 'aaaaaaaa-0000-4000-8000-000000000001',
        appId: 'app-1',
        tenantId: 'tenant-1',
        teamsAppId: 'catalog-1',
        teamsAppExternalId: 'ext-1',
        lastError: null,
      });
      const events = new FakeTeamsEventStore();
      events.readError = new Error('relation does not exist');
      teamsEvents = events;

      const res = await fetch(`${baseUrl}/sales/teams-identity`);
      assert.equal(res.status, 200, 'a broken timeline must not 500 the status');
      const body = (await res.json()) as {
        state: string;
        provisioning_events: unknown[];
      };
      assert.equal(body.state, 'installed');
      assert.deepEqual(body.provisioning_events, []);
    });

    it('never reports a terminally failed identity as still running (#915)', async () => {
      // The route publishes the RUNNER's answer verbatim — the honest-running
      // fix lives in `TeamsProvisioningJobRunner.isRunning`, and is pinned
      // there. What this pins is the half the route owns: it must not
      // manufacture a `true` of its own, and it must not paper over a `true`
      // either (see the next case).
      const agent = await store.createAgent({ slug: 'sales', name: 'Sales' });
      teamsStore.rows.set(agent.id, {
        agentId: agent.id,
        botSlug: 'sales',
        displayName: 'Sales',
        state: 'failed',
        teamId: 'aaaaaaaa-0000-4000-8000-000000000001',
        appId: 'app-1',
        tenantId: 'tenant-1',
        teamsAppId: null,
        teamsAppExternalId: null,
        lastError: 'consent_missing: admin consent required for scopes []',
      });
      // Nothing in flight — the runner has settled and released the run.
      teamsRunner.running.clear();

      const res = await fetch(`${baseUrl}/sales/teams-identity`);
      const body = (await res.json()) as { state: string; running: boolean };
      assert.equal(body.state, 'failed');
      assert.equal(
        body.running,
        false,
        'a terminal verdict must never be presented as work in progress',
      );
    });

    it('keeps reporting a genuine re-run of a failed row as running', async () => {
      // The tempting "fix" for #915 is to suppress `running` whenever the row
      // is terminal. It is wrong, and this is why: a re-run IS running before
      // it writes its first state, and since migration 0051 an `installed`
      // agent can legitimately be provisioning into a second team. Both would
      // read as idle, and the panel would stop polling a live run.
      const agent = await store.createAgent({ slug: 'sales', name: 'Sales' });
      teamsStore.rows.set(agent.id, {
        agentId: agent.id,
        botSlug: 'sales',
        displayName: 'Sales',
        state: 'failed',
        teamId: 'aaaaaaaa-0000-4000-8000-000000000001',
        appId: 'app-1',
        tenantId: 'tenant-1',
        teamsAppId: null,
        teamsAppExternalId: null,
        lastError: 'consent_missing: admin consent required for scopes []',
      });
      teamsRunner.running.set(agent.id, 'aaaaaaaa-0000-4000-8000-000000000001');

      const res = await fetch(`${baseUrl}/sales/teams-identity`);
      const body = (await res.json()) as { state: string; running: boolean };
      assert.equal(body.state, 'failed');
      assert.equal(
        body.running,
        true,
        'a run the runner actually holds must be reported, terminal row or not',
      );
    });
  });

  // ── W1a (#860): Teams identity provisioning endpoints ───────────────

  it('POST /:slug/teams-identity ensures the row, enqueues, and answers 202 without awaiting the run', async () => {
    const agent = await store.createAgent({ slug: 'sales', name: 'Sales Agent' });
    const res = await fetch(`${baseUrl}/sales/teams-identity`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ team_id: 'abcabcab-0000-4000-8000-000000000003' }),
    });
    // FakeTeamsRunner.enqueue never settles — reaching these assertions at
    // all proves the handler returned without awaiting the provisioning run.
    assert.equal(res.status, 202);
    const body = (await res.json()) as {
      ok: boolean;
      agent: string;
      bot_slug: string;
      state: string;
      running: boolean;
    };
    assert.equal(body.ok, true);
    assert.equal(body.agent, 'sales');
    assert.equal(body.bot_slug, 'sales');
    assert.equal(body.state, 'pending');
    assert.equal(body.running, true);
    assert.deepEqual(teamsRunner.enqueueCalls, [
      {
        agentId: agent.id,
        teamId: 'abcabcab-0000-4000-8000-000000000003',
        targetKind: 'team',
      },
    ]);
    assert.equal(teamsStore.rows.size, 1);
    assert.deepEqual(teamsStore.ensureCalls, [
      {
        agentId: agent.id,
        botSlug: 'sales',
        displayName: 'Sales Agent',
        teamId: 'abcabcab-0000-4000-8000-000000000003',
        targetKind: 'team',
      },
    ]);
  });

  it('POST /:slug/teams-identity derives a URL-safe bot slug and honors overrides on first creation', async () => {
    await store.createAgent({ slug: 'My_Sales.Agent', name: 'Sales' });
    const res = await fetch(
      `${baseUrl}/${encodeURIComponent('My_Sales.Agent')}/teams-identity`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          team_id: '11111111-0000-4000-8000-000000000004',
          display_name: 'Sales Bot',
        }),
      },
    );
    assert.equal(res.status, 202);
    const body = (await res.json()) as { bot_slug: string };
    assert.equal(body.bot_slug, 'my-sales-agent', 'sanitized from the agent slug');
    assert.equal(teamsStore.ensureCalls[0]!.displayName, 'Sales Bot');
  });

  it('POST /:slug/teams-identity is create-or-provision: one identity per agent, a re-POST reuses the row', async () => {
    const agent = await store.createAgent({ slug: 'sales', name: 'Sales' });
    const first = await fetch(`${baseUrl}/sales/teams-identity`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ team_id: '11111111-0000-4000-8000-000000000004', bot_slug: 'sales-bot' }),
    });
    assert.equal(first.status, 202);
    const second = await fetch(`${baseUrl}/sales/teams-identity`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ team_id: '11111111-0000-4000-8000-000000000004', bot_slug: 'other-bot' }),
    });
    assert.equal(second.status, 202);
    const body = (await second.json()) as { bot_slug: string };
    assert.equal(body.bot_slug, 'sales-bot', 'existing row wins over the re-POST');
    assert.equal(teamsStore.rows.size, 1, 'unique agent_id — no second row');
    assert.equal(teamsRunner.enqueueCalls.length, 2, 're-POST re-runs provisioning');
    assert.equal(teamsRunner.enqueueCalls[1]!.agentId, agent.id);
  });

  it('POST /:slug/teams-identity → 404 for an unknown agent, 400 without team_id', async () => {
    let res = await fetch(`${baseUrl}/ghost/teams-identity`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ team_id: '11111111-0000-4000-8000-000000000004' }),
    });
    assert.equal(res.status, 404);

    await store.createAgent({ slug: 'sales', name: 'Sales' });
    res = await fetch(`${baseUrl}/sales/teams-identity`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(res.status, 400);
    assert.equal(((await res.json()) as { error: string }).error, 'invalid_body');
    assert.equal(teamsRunner.enqueueCalls.length, 0, 'nothing enqueued');
  });

  it('POST /:slug/teams-identity 503s when teamsProvisioner@1 is not installed', async () => {
    provisionerInstalled = false;
    await store.createAgent({ slug: 'sales', name: 'Sales' });
    const res = await fetch(`${baseUrl}/sales/teams-identity`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ team_id: '11111111-0000-4000-8000-000000000004' }),
    });
    assert.equal(res.status, 503);
    assert.equal(
      ((await res.json()) as { error: string }).error,
      'teams_provisioner_unavailable',
    );
    assert.equal(teamsStore.rows.size, 0, 'no row created');
    assert.equal(teamsRunner.enqueueCalls.length, 0, 'nothing enqueued');
  });

  it('POST /:slug/teams-identity: client errors win over the provisioner 503 (404/400 first)', async () => {
    provisionerInstalled = false;
    // Unknown agent → 404, not 503: the operator's mistake is named even
    // while the connector is inactive.
    let res = await fetch(`${baseUrl}/ghost/teams-identity`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ team_id: '11111111-0000-4000-8000-000000000004' }),
    });
    assert.equal(res.status, 404);
    // Malformed body → 400, not 503.
    await store.createAgent({ slug: 'sales', name: 'Sales' });
    res = await fetch(`${baseUrl}/sales/teams-identity`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(res.status, 400);
    assert.equal(((await res.json()) as { error: string }).error, 'invalid_body');
  });

  it('POST /:slug/teams-identity rejects a bot_slug longer than 63 chars (channel-teams bound)', async () => {
    await store.createAgent({ slug: 'sales', name: 'Sales' });
    const res = await fetch(`${baseUrl}/sales/teams-identity`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ team_id: '11111111-0000-4000-8000-000000000004', bot_slug: 'a'.repeat(64) }),
    });
    assert.equal(res.status, 400, 'BOT_SLUG_PATTERN allows at most 63 chars');
    const ok = await fetch(`${baseUrl}/sales/teams-identity`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ team_id: '11111111-0000-4000-8000-000000000004', bot_slug: 'a'.repeat(63) }),
    });
    assert.equal(ok.status, 202);
  });

  it('POST /:slug/teams-identity → 409 when the bot slug is taken by another agent', async () => {
    await store.createAgent({ slug: 'sales', name: 'Sales' });
    const err = new Error("bot slug 'sales-bot' is already used by another agent");
    (err as Error & { code?: string }).code = 'bot_slug_taken';
    teamsStore.ensureError = err;
    const res = await fetch(`${baseUrl}/sales/teams-identity`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ team_id: '11111111-0000-4000-8000-000000000004', bot_slug: 'sales-bot' }),
    });
    assert.equal(res.status, 409);
    assert.equal(((await res.json()) as { error: string }).error, 'bot_slug_taken');
    assert.equal(teamsRunner.enqueueCalls.length, 0, 'nothing enqueued');
  });

  it('POST /:slug/teams-identity reports running honestly and persists a failed enqueue', async () => {
    const agent = await store.createAgent({ slug: 'sales', name: 'Sales' });
    teamsRunner.enqueueError = new Error('queue down');
    const res = await fetch(`${baseUrl}/sales/teams-identity`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ team_id: '11111111-0000-4000-8000-000000000004' }),
    });
    assert.equal(res.status, 202);
    const body = (await res.json()) as { running: boolean };
    assert.equal(
      body.running,
      false,
      'a rejected enqueue must not be reported as a started run',
    );
    // The fire-and-forget catch persists the failure so GET can surface it.
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(teamsStore.enqueueFailures, [
      { agentId: agent.id, message: 'queue down' },
    ]);
    const status = await fetch(`${baseUrl}/sales/teams-identity`);
    const statusBody = (await status.json()) as {
      identity: { last_error: string | null };
    };
    assert.equal(statusBody.identity.last_error, 'enqueue_failed: queue down');
  });

  it('GET /:slug/teams-identity projects the row incl. the teams_bots[] entry with a secret ref', async () => {
    const agent = await store.createAgent({ slug: 'sales', name: 'Sales' });
    teamsStore.rows.set(agent.id, {
      agentId: agent.id,
      botSlug: 'sales-bot',
      displayName: 'Sales Bot',
      state: 'installed',
      teamId: 'aaaaaaaa-0000-4000-8000-000000000001',
      appId: 'app-123',
      tenantId: 'tenant-456',
      teamsAppId: 'teams-app-789',
      teamsAppExternalId: 'ext-000',
      lastError: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    teamsRunner.running.set(agent.id, 'aaaaaaaa-0000-4000-8000-000000000001');
    const res = await fetch(`${baseUrl}/sales/teams-identity`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      ok: boolean;
      state: string;
      running: boolean;
      provisioner_installed: boolean;
      identity: Record<string, unknown>;
      teams_bot: Record<string, unknown>;
    };
    assert.equal(body.ok, true);
    assert.equal(body.state, 'installed');
    assert.equal(body.running, true);
    assert.equal(body.provisioner_installed, true);
    assert.equal(body.identity['teams_app_id'], 'teams-app-789');
    assert.equal(body.identity['teams_app_external_id'], 'ext-000');
    // Everything channel-teams' teams_bots[] needs — shaped exactly like a
    // parseTeamsBotsConfig entry (camelCase), with the app password as the
    // connector's opaque vault REF, never as secret material.
    assert.deepEqual(body.teams_bot, {
      botSlug: 'sales-bot',
      displayName: 'Sales Bot',
      appId: 'app-123',
      appType: 'SingleTenant',
      tenantId: 'tenant-456',
      appPasswordSecretRef: defaultTeamsBotSecretRef({ appId: 'app-123' }),
    });
    assert.equal(
      defaultTeamsBotSecretRef({ appId: 'app-123' }),
      'teams_bot_password:app-123',
      'the connector-vault ref is derived from the appId, not the bot slug',
    );
  });

  it('GET /:slug/teams-identity: teams_bot stays null before the app registration exists; 404 without a row', async () => {
    const agent = await store.createAgent({ slug: 'sales', name: 'Sales' });
    let res = await fetch(`${baseUrl}/sales/teams-identity`);
    assert.equal(res.status, 404);
    assert.equal(
      ((await res.json()) as { error: string }).error,
      'teams_identity_not_found',
    );

    provisionerInstalled = false; // status stays readable without the connector
    teamsStore.rows.set(agent.id, {
      agentId: agent.id,
      botSlug: 'sales-bot',
      displayName: 'Sales Bot',
      state: 'pending',
      teamId: 'aaaaaaaa-0000-4000-8000-000000000001',
      appId: null,
      tenantId: null,
      teamsAppId: null,
      teamsAppExternalId: null,
      lastError: 'consent_missing: admin consent required',
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    res = await fetch(`${baseUrl}/sales/teams-identity`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      provisioner_installed: boolean;
      running: boolean;
      identity: { last_error: string };
      teams_bot: unknown;
    };
    assert.equal(body.teams_bot, null);
    assert.equal(body.provisioner_installed, false);
    assert.equal(body.running, false);
    assert.equal(body.identity.last_error, 'consent_missing: admin consent required');
  });

  // ── W2a (#860): the single teams_bot projection choke point ─────────

  it('projectTeamsBotConfig is the ONE teams_bot projection — GET emits exactly its output', async () => {
    const agent = await store.createAgent({ slug: 'sales', name: 'Sales' });
    const row: OperatorTeamsIdentityRecord = {
      agentId: agent.id,
      botSlug: 'sales-bot',
      displayName: 'Sales Bot',
      state: 'installed',
      teamId: 'aaaaaaaa-0000-4000-8000-000000000001',
      appId: 'app-123',
      tenantId: 'tenant-456',
      teamsAppId: 'teams-app-789',
      teamsAppExternalId: 'ext-000',
      lastError: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    teamsStore.rows.set(agent.id, row);
    const res = await fetch(`${baseUrl}/sales/teams-identity`);
    const body = (await res.json()) as { teams_bot: unknown };
    // Any future team↔agent route must project through the same helper —
    // a second, drifting copy would hand operators a config channel-teams
    // silently refuses to parse.
    assert.deepEqual(body.teams_bot, projectTeamsBotConfig(row));
  });

  // ── #910: the teams_bots sync signal on the status route ────────────

  it('GET /:slug/teams-identity reports the LIVE teams_bots sync state', async () => {
    const agent = await store.createAgent({ slug: 'sales', name: 'Sales' });
    const row: OperatorTeamsIdentityRecord = {
      agentId: agent.id,
      botSlug: 'sales-bot',
      displayName: 'Sales Bot',
      state: 'installed',
      teamId: 'aaaaaaaa-0000-4000-8000-000000000001',
      appId: 'app-123',
      tenantId: 'tenant-456',
      teamsAppId: 'teams-app-789',
      teamsAppExternalId: 'ext-000',
      lastError: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    teamsStore.rows.set(agent.id, row);

    const read = async (): Promise<{
      state: string;
      plugin_id: string;
      config_key: string;
    }> => {
      const res = await fetch(`${baseUrl}/sales/teams-identity`);
      const body = (await res.json()) as {
        teams_bots_sync: { state: string; plugin_id: string; config_key: string };
      };
      return body.teams_bots_sync;
    };

    // No registry bound at all — the status is genuinely unknown, and the
    // route says so instead of guessing "not synced".
    assert.equal((await read()).state, 'unknown');

    const plugins = new InMemoryInstalledRegistry();
    installedPlugins = plugins;
    assert.equal((await read()).state, 'plugin_not_installed');

    await plugins.register({
      id: CHANNEL_TEAMS_PLUGIN_ID,
      installed_version: '0.21.0',
      installed_at: new Date(0).toISOString(),
      status: 'active',
      config: {},
    });
    assert.equal((await read()).state, 'missing');

    // The very block the UI offers for pasting, now actually configured.
    await plugins.updateConfig(CHANNEL_TEAMS_PLUGIN_ID, {
      [TEAMS_BOTS_CONFIG_KEY]: JSON.stringify([projectTeamsBotConfig(row)]),
    });
    const synced = await read();
    assert.equal(synced.state, 'synced');
    // The UI names both in its copy, so both are part of the contract.
    assert.equal(synced.plugin_id, CHANNEL_TEAMS_PLUGIN_ID);
    assert.equal(synced.config_key, 'teams_bots');

    // A hand edit is visible immediately — the signal is derived by LOOKING,
    // never from a stored "we synced it once" flag.
    await plugins.updateConfig(CHANNEL_TEAMS_PLUGIN_ID, {
      [TEAMS_BOTS_CONFIG_KEY]: JSON.stringify([
        { ...projectTeamsBotConfig(row), displayName: 'edited by hand' },
      ]),
    });
    assert.equal((await read()).state, 'out_of_sync');
  });

  it('GET /:slug/teams-identity: an unreadable teams_bots value is reported, not hidden', async () => {
    const agent = await store.createAgent({ slug: 'sales', name: 'Sales' });
    teamsStore.rows.set(agent.id, {
      agentId: agent.id,
      botSlug: 'sales-bot',
      displayName: 'Sales Bot',
      state: 'installed',
      teamId: 'aaaaaaaa-0000-4000-8000-000000000001',
      appId: 'app-123',
      tenantId: 'tenant-456',
      teamsAppId: 'teams-app-789',
      teamsAppExternalId: 'ext-000',
      lastError: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const plugins = new InMemoryInstalledRegistry();
    await plugins.register({
      id: CHANNEL_TEAMS_PLUGIN_ID,
      installed_version: '0.21.0',
      installed_at: new Date(0).toISOString(),
      status: 'active',
      config: { [TEAMS_BOTS_CONFIG_KEY]: '{ not json' },
    });
    installedPlugins = plugins;
    const res = await fetch(`${baseUrl}/sales/teams-identity`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { teams_bots_sync: { state: string } };
    assert.equal(body.teams_bots_sync.state, 'unreadable');
  });

  it('GET /:slug/teams-identity: sync is not_applicable before the app registration exists', async () => {
    const agent = await store.createAgent({ slug: 'sales', name: 'Sales' });
    teamsStore.rows.set(agent.id, {
      agentId: agent.id,
      botSlug: 'sales-bot',
      displayName: 'Sales Bot',
      state: 'pending',
      teamId: 'aaaaaaaa-0000-4000-8000-000000000001',
      appId: null,
      tenantId: null,
      teamsAppId: null,
      teamsAppExternalId: null,
      lastError: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    installedPlugins = new InMemoryInstalledRegistry();
    const res = await fetch(`${baseUrl}/sales/teams-identity`);
    const body = (await res.json()) as {
      teams_bot: unknown;
      teams_bots_sync: { state: string };
    };
    assert.equal(body.teams_bot, null);
    assert.equal(body.teams_bots_sync.state, 'not_applicable');
  });

  it('the GET projects through deps.clientSecretRef — not just through the default', async () => {
    // The pin above deep-equals `projectTeamsBotConfig(row)` (one argument)
    // against a router built WITHOUT a clientSecretRef, so both sides collapse
    // to the default ref and agree no matter what the route passes. Dropping
    // the second argument at the call site would therefore stay green while
    // the operator pastes a config pointing at a vault key that does not
    // exist and channel-teams fails bot auth at runtime. This test mounts a
    // router that DOES override the ref, so the seam is actually held.
    const overrideStore = new FakeTeamsIdentityStore();
    const overrideRunner = new FakeTeamsRunner();
    const overrideConfig = new FakeConfigStore();
    const agent = await overrideConfig.createAgent({ slug: 'sales', name: 'Sales' });
    const row: OperatorTeamsIdentityRecord = {
      agentId: agent.id,
      botSlug: 'sales-bot',
      displayName: 'Sales Bot',
      state: 'installed',
      teamId: 'aaaaaaaa-0000-4000-8000-000000000001',
      appId: 'app-123',
      tenantId: 'tenant-456',
      teamsAppId: 'teams-app-789',
      teamsAppExternalId: 'ext-000',
      lastError: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    overrideStore.rows.set(agent.id, row);
    const clientSecretRef = (r: OperatorTeamsIdentityRecord): string =>
      `vault://kv/teams/${r.botSlug}`;

    const app = express();
    app.use(express.json());
    app.use(
      '/api/v1/operator/agents',
      createOperatorAgentsRouter({
        getConfigStore: () => overrideConfig as unknown as ConfigStore,
        getRegistry: () => registry as unknown as OrchestratorRegistry,
        getChatSessionStore: () => sessionStore as unknown as ChatSessionStore,
        getAgentGraphStore: () => graph as unknown as AgentGraphStore,
        getTeamsIdentity: () => ({
          store: overrideStore,
          runner: overrideRunner,
          isProvisionerInstalled: () => true,
          clientSecretRef,
        }),
      }),
    );
    const overrideServer = await listenLoopback(app);
    try {
      const addr = overrideServer.address() as AddressInfo;
      const res = await fetch(
        `http://127.0.0.1:${String(addr.port)}/api/v1/operator/agents/sales/teams-identity`,
      );
      const body = (await res.json()) as {
        teams_bot: { appPasswordSecretRef: string };
      };
      assert.equal(body.teams_bot.appPasswordSecretRef, 'vault://kv/teams/sales-bot');
      assert.deepEqual(body.teams_bot, projectTeamsBotConfig(row, clientSecretRef));
    } finally {
      await new Promise<void>((r) => overrideServer.close(() => r()));
    }
  });

  // ── W2a (#860): the team_id column has exactly one honest writer ────

  it('GET /:slug/teams-identity exposes the recorded team_id so a re-run can resend it', async () => {
    const agent = await store.createAgent({ slug: 'sales', name: 'Sales' });
    teamsStore.rows.set(agent.id, {
      agentId: agent.id,
      botSlug: 'sales-bot',
      displayName: 'Sales Bot',
      state: 'app_registered',
      teamId: 'aaaaaaaa-0000-4000-8000-000000000001',
      appId: 'app-123',
      tenantId: 'tenant-456',
      teamsAppId: null,
      teamsAppExternalId: null,
      lastError: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const res = await fetch(`${baseUrl}/sales/teams-identity`);
    const body = (await res.json()) as { identity: { team_id: string | null } };
    // POST requires `team_id` and has no fall-back-to-stored path, so without
    // this field the UI's "Re-run provisioning" button could only ever 400.
    assert.equal(body.identity.team_id, 'aaaaaaaa-0000-4000-8000-000000000001');
  });

  it('POST /:slug/teams-identity refuses to retarget an installed row instead of rewriting team_id', async () => {
    const agent = await store.createAgent({ slug: 'sales', name: 'Sales' });
    teamsStore.rows.set(agent.id, {
      agentId: agent.id,
      botSlug: 'sales-bot',
      displayName: 'Sales Bot',
      state: 'installed',
      teamId: 'aaaaaaaa-0000-4000-8000-000000000001',
      appId: 'app-123',
      tenantId: 'tenant-456',
      teamsAppId: 'teams-app-789',
      teamsAppExternalId: 'ext-000',
      lastError: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const res = await fetch(`${baseUrl}/sales/teams-identity`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ team_id: 'bbbbbbbb-0000-4000-8000-000000000002' }),
    });
    assert.equal(res.status, 409);
    const body = (await res.json()) as { error: string; installed_team_id: string };
    assert.equal(body.error, 'team_install_conflict');
    assert.equal(body.installed_team_id, 'aaaaaaaa-0000-4000-8000-000000000001');
    // The runner returns early on an 'installed' row, so an accepted retarget
    // would rewrite team_id with NO install ever happening — and the team read
    // model would then publish team-b as installed on that column alone.
    assert.equal(teamsStore.rows.get(agent.id)?.teamId, 'aaaaaaaa-0000-4000-8000-000000000001');
    assert.deepEqual(teamsStore.ensureCalls, []);
    assert.deepEqual(teamsRunner.enqueueCalls, []);
  });

  it('POST /:slug/teams refuses a retarget while a run toward another team is in flight', async () => {
    const agent = await store.createAgent({ slug: 'sales', name: 'Sales' });
    teamsStore.rows.set(agent.id, {
      agentId: agent.id,
      botSlug: 'sales-bot',
      displayName: 'Sales Bot',
      state: 'catalog_uploaded',
      teamId: 'aaaaaaaa-0000-4000-8000-000000000001',
      appId: 'app-123',
      tenantId: 'tenant-456',
      teamsAppId: 'teams-app-789',
      teamsAppExternalId: 'ext-000',
      lastError: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    teamsRunner.running.set(agent.id, 'aaaaaaaa-0000-4000-8000-000000000001');

    const res = await fetch(`${baseUrl}/sales/teams`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ team_id: 'bbbbbbbb-0000-4000-8000-000000000002' }),
    });

    assert.equal(res.status, 409);
    const body = (await res.json()) as { error: string; pending_team_id: string };
    assert.equal(body.error, 'team_install_conflict');
    assert.equal(body.pending_team_id, 'aaaaaaaa-0000-4000-8000-000000000001');
    // The in-flight run installs into team-a (installToTeam uses the teamId
    // captured at enqueue) while the runner refuses the second enqueue with a
    // RESOLVED 'rejected' result the route cannot see. Writing team-b first
    // would leave the row claiming an install that never happened.
    assert.equal(teamsStore.rows.get(agent.id)?.teamId, 'aaaaaaaa-0000-4000-8000-000000000001');
    assert.deepEqual(teamsStore.ensureCalls, []);
    assert.deepEqual(teamsRunner.enqueueCalls, []);
  });

  it("records a RESOLVED { status: 'rejected' } enqueue result instead of dropping it", async () => {
    const agent = await store.createAgent({ slug: 'sales', name: 'Sales' });
    teamsStore.rows.set(agent.id, {
      agentId: agent.id,
      botSlug: 'sales-bot',
      displayName: 'Sales Bot',
      state: 'app_registered',
      teamId: 'aaaaaaaa-0000-4000-8000-000000000001',
      appId: 'app-123',
      tenantId: 'tenant-456',
      teamsAppId: null,
      teamsAppExternalId: null,
      lastError: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    // The real runner refuses with a resolved value, never a rejection — a
    // `.catch()`-only caller records nothing and the row keeps looking healthy.
    teamsRunner.enqueueResult = {
      status: 'rejected',
      agentId: agent.id,
      reason: 'team_conflict',
      detail: 'a provisioning run targeting team aaaaaaaa-0000-4000-8000-000000000001 is already in flight',
    };

    const res = await fetch(`${baseUrl}/sales/teams-identity`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ team_id: 'aaaaaaaa-0000-4000-8000-000000000001' }),
    });
    assert.equal(res.status, 202);

    await waitFor(() => teamsStore.enqueueFailures.length > 0);
    assert.match(
      teamsStore.enqueueFailures[0]?.message ?? '',
      /already in flight/,
    );
  });

  it('projectTeamsBotConfig: null unless BOTH appId and tenantId are set', () => {
    const base: OperatorTeamsIdentityRecord = {
      agentId: 'a-1',
      botSlug: 'sales-bot',
      displayName: 'Sales Bot',
      state: 'app_registered',
      teamId: null,
      appId: null,
      tenantId: null,
      teamsAppId: null,
      teamsAppExternalId: null,
      lastError: null,
    };
    assert.equal(projectTeamsBotConfig(base), null);
    assert.equal(projectTeamsBotConfig({ ...base, appId: 'app-123' }), null);
    assert.equal(projectTeamsBotConfig({ ...base, tenantId: 'tenant-456' }), null);
    const complete = { ...base, appId: 'app-123', tenantId: 'tenant-456' };
    assert.deepEqual(projectTeamsBotConfig(complete), {
      botSlug: 'sales-bot',
      displayName: 'Sales Bot',
      appId: 'app-123',
      appType: 'SingleTenant',
      tenantId: 'tenant-456',
      appPasswordSecretRef: 'teams_bot_password:app-123',
    });
    // The password NEVER leaves the connector vault — only its opaque ref.
    assert.equal(
      JSON.stringify(projectTeamsBotConfig(complete)).includes('password:app-123'),
      true,
      'the ref is surfaced',
    );
    // An injected ref overrides the default derivation (deps.clientSecretRef).
    assert.equal(
      projectTeamsBotConfig(complete, () => 'vault://custom')?.appPasswordSecretRef,
      'vault://custom',
    );
  });

  it('GET /:slug/teams-identity decodes last_error into last_error_detail', async () => {
    const agent = await store.createAgent({ slug: 'sales', name: 'Sales' });
    const scopes = ['Application.ReadWrite.All', 'AppCatalog.ReadWrite.All'];
    const raw = consentMissingDetail(scopes);
    teamsStore.rows.set(agent.id, {
      agentId: agent.id,
      botSlug: 'sales-bot',
      displayName: 'Sales Bot',
      state: 'failed',
      teamId: 'aaaaaaaa-0000-4000-8000-000000000001',
      appId: null,
      tenantId: null,
      teamsAppId: null,
      teamsAppExternalId: null,
      lastError: raw,
    });
    const res = await fetch(`${baseUrl}/sales/teams-identity`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      identity: { last_error: string; last_error_detail: unknown };
    };
    // Additive: the raw sentence stays byte-identical for existing clients.
    assert.equal(body.identity.last_error, raw);
    assert.deepEqual(body.identity.last_error_detail, {
      code: 'consent_missing',
      scopes,
      raw,
    });
  });

  it('GET /:slug/teams-identity reads last_error_detail from the persisted code (#897)', async () => {
    const agent = await store.createAgent({ slug: 'sales', name: 'Sales' });
    // Reworded: no `consent_missing:` prefix, no brackets. The classifier
    // would call this `unknown`; the persisted columns say what it is.
    const raw = 'Admin consent is missing';
    teamsStore.rows.set(agent.id, {
      agentId: agent.id,
      botSlug: 'sales-bot',
      displayName: 'Sales Bot',
      state: 'failed',
      teamId: 'aaaaaaaa-0000-4000-8000-000000000001',
      appId: null,
      tenantId: null,
      teamsAppId: null,
      teamsAppExternalId: null,
      lastError: raw,
      errorCode: 'consent_missing',
      errorDetail: sealTeamsErrorDetail(raw, { scopes: ['A', 'B'] }),
    });
    const res = await fetch(`${baseUrl}/sales/teams-identity`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      identity: { last_error: string; last_error_detail: unknown };
    };
    assert.equal(body.identity.last_error, raw);
    assert.deepEqual(body.identity.last_error_detail, {
      code: 'consent_missing',
      scopes: ['A', 'B'],
      raw,
    });
    // The raw columns are never part of the payload — only their validated
    // projection is.
    assert.ok(!('error_code' in body.identity));
    assert.ok(!('error_detail' in body.identity));
  });

  it('GET /:slug/teams-identity ignores a STALE code an older build left next to its sentence (#897)', async () => {
    const agent = await store.createAgent({ slug: 'sales', name: 'Sales' });
    // A pre-0060 build (rollback) wrote this sentence with `last_error` alone;
    // the code + seal still belong to the consent failure before it.
    const oldBuildSentence = 'enqueue_failed: queue down';
    teamsStore.rows.set(agent.id, {
      agentId: agent.id,
      botSlug: 'sales-bot',
      displayName: 'Sales Bot',
      state: 'failed',
      teamId: 'aaaaaaaa-0000-4000-8000-000000000001',
      appId: null,
      tenantId: null,
      teamsAppId: null,
      teamsAppExternalId: null,
      lastError: oldBuildSentence,
      errorCode: 'consent_missing',
      errorDetail: sealTeamsErrorDetail(consentMissingDetail(['A']), { scopes: ['A'] }),
    });
    const res = await fetch(`${baseUrl}/sales/teams-identity`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { identity: { last_error_detail: unknown } };
    assert.deepEqual(body.identity.last_error_detail, {
      code: 'unknown',
      raw: oldBuildSentence,
    });
  });

  it('GET /:slug/teams-identity: last_error_detail covers arm/throttled/unknown, null when clean', async () => {
    const agent = await store.createAgent({ slug: 'sales', name: 'Sales' });
    const base: OperatorTeamsIdentityRecord = {
      agentId: agent.id,
      botSlug: 'sales-bot',
      displayName: 'Sales Bot',
      state: 'app_registered',
      teamId: 'aaaaaaaa-0000-4000-8000-000000000001',
      appId: null,
      tenantId: null,
      teamsAppId: null,
      teamsAppExternalId: null,
      lastError: null,
    };
    const cases: ReadonlyArray<{ lastError: string | null; expected: unknown }> = [
      {
        lastError: armNotConfiguredDetail(['azureSubscriptionId', 'azureResourceGroup']),
        expected: {
          code: 'arm_not_configured',
          fields: ['azureSubscriptionId', 'azureResourceGroup'],
          raw: armNotConfiguredDetail(['azureSubscriptionId', 'azureResourceGroup']),
        },
      },
      {
        lastError: throttledDetail('429 from Graph', 3, 42),
        expected: {
          code: 'throttled',
          retryAfterSeconds: 42,
          raw: throttledDetail('429 from Graph', 3, 42),
        },
      },
      {
        // A store-level write the runner does not own → unknown, raw kept.
        lastError: 'enqueue_failed: queue down',
        expected: { code: 'unknown', raw: 'enqueue_failed: queue down' },
      },
      { lastError: null, expected: null },
    ];
    for (const { lastError, expected } of cases) {
      teamsStore.rows.set(agent.id, { ...base, lastError });
      const res = await fetch(`${baseUrl}/sales/teams-identity`);
      const body = (await res.json()) as {
        identity: { last_error_detail: unknown };
      };
      assert.deepEqual(body.identity.last_error_detail, expected);
    }
  });

  it('teams-identity routes 503 when the deps are not wired', async () => {
    const app = express();
    app.use(express.json());
    app.use(
      '/api/v1/operator/agents',
      createOperatorAgentsRouter({
        getConfigStore: () => store as unknown as ConfigStore,
        getRegistry: () => registry as unknown as OrchestratorRegistry,
        getChatSessionStore: () => sessionStore as unknown as ChatSessionStore,
      }),
    );
    const s = await listenLoopback(app);
    try {
      await store.createAgent({ slug: 'sales', name: 'Sales' });
      const addr = s.address() as AddressInfo;
      const local = `http://127.0.0.1:${String(addr.port)}/api/v1/operator/agents`;
      const post = await fetch(`${local}/sales/teams-identity`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ team_id: '11111111-0000-4000-8000-000000000004' }),
      });
      assert.equal(post.status, 503);
      assert.equal(
        ((await post.json()) as { error: string }).error,
        'teams_identity_unavailable',
      );
      const get = await fetch(`${local}/sales/teams-identity`);
      assert.equal(get.status, 503);
      assert.equal(
        ((await get.json()) as { error: string }).error,
        'teams_identity_unavailable',
      );
    } finally {
      await new Promise<void>((r) => s.close(() => r()));
    }
  });

  // ── W2a (#860): team ↔ agent assignment ─────────────────────────────
  //
  // The read model is DERIVED (one nullable team_id in migration 0049, no
  // installation listing on teamsProvisioner@1), so these tests pin exactly
  // what the middleware may claim: an install only on the row's own
  // evidence, the platform's limits as data, and no route that pretends to
  // uninstall.

  function seedIdentity(
    agentId: string,
    patch: Partial<TeamsIdentityMem> = {},
  ): TeamsIdentityMem {
    const row: TeamsIdentityMem = {
      agentId,
      botSlug: 'sales-bot',
      displayName: 'Sales Bot',
      state: 'installed',
      teamId: 'aaaaaaaa-0000-4000-8000-000000000001',
      appId: 'app-123',
      tenantId: 'tenant-456',
      teamsAppId: 'teams-app-789',
      teamsAppExternalId: 'ext-000',
      lastError: null,
      createdAt: new Date('2026-08-01T10:00:00.000Z'),
      updatedAt: new Date('2026-08-02T11:00:00.000Z'),
      ...patch,
    };
    teamsStore.rows.set(agentId, row);
    return row;
  }

  it('GET /:slug/teams derives the install from the identity row and advertises the limits', async () => {
    const agent = await store.createAgent({ slug: 'sales', name: 'Sales' });
    const row = seedIdentity(agent.id);
    const res = await fetch(`${baseUrl}/sales/teams`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      ok: boolean;
      agent: string;
      state: string;
      teams: Array<Record<string, unknown>>;
      pending_team_id: string | null;
      consent: { status: string; missing_scopes: string[]; source: string };
      capabilities: typeof TEAMS_ASSIGNMENT_CAPABILITIES;
      teams_bot: unknown;
    };
    assert.equal(body.ok, true);
    assert.equal(body.agent, 'sales');
    assert.deepEqual(body.teams, [
      {
        team_id: 'aaaaaaaa-0000-4000-8000-000000000001',
        target_kind: 'team',
        // No installs store is bound in this suite, so nothing ever resolved
        // a name — the UI shows the bare id rather than inventing one.
        team_display_name: null,
        display_name_synced_at: null,
        teams_app_id: 'teams-app-789',
        installed_at: '2026-08-02T11:00:00.000Z',
        // The entry says where it comes from: the row, never a Graph listing.
        evidence: 'identity_row',
      },
    ]);
    assert.equal(body.pending_team_id, null);
    // Consent is claimed only on evidence — 'installed' is past the Graph
    // calls that need consented application permissions.
    assert.deepEqual(body.consent, {
      status: 'granted',
      missing_scopes: [],
      source: 'provisioning_state',
    });
    // The UI must not have to discover the platform's limits by failing.
    assert.equal(body.capabilities.install, true);
    // #900 — the seeded provisioner publishes uninstallFromTeam, so the
    // capability is ON and ships no reason for it.
    assert.equal(body.capabilities.uninstall, true);
    assert.equal(body.capabilities.unsupported_reason['uninstall'], undefined);
    assert.equal(body.capabilities.enumerate, false);
    assert.equal(body.capabilities.multi_team, false);
    // Same choke point as GET /:slug/teams-identity — byte-identical entry.
    assert.deepEqual(body.teams_bot, projectTeamsBotConfig(row));
  });

  it('GET /:slug/teams reports NO install while the chain is still running', async () => {
    const agent = await store.createAgent({ slug: 'sales', name: 'Sales' });
    seedIdentity(agent.id, { state: 'catalog_uploaded', teamId: 'aaaaaaaa-0000-4000-8000-000000000001' });
    const res = await fetch(`${baseUrl}/sales/teams`);
    const body = (await res.json()) as {
      teams: unknown[];
      pending_team_id: string | null;
      consent: { status: string };
    };
    // A recorded team_id below 'installed' is the TARGET of a run, not an
    // install — claiming otherwise would invent a Teams state.
    assert.deepEqual(body.teams, []);
    assert.equal(body.pending_team_id, 'aaaaaaaa-0000-4000-8000-000000000001');
    // catalog_uploaded already required a consented Graph call.
    assert.equal(body.consent.status, 'granted');
  });

  it('GET /:slug/teams surfaces missing consent with the scopes the runner recorded', async () => {
    const agent = await store.createAgent({ slug: 'sales', name: 'Sales' });
    const scopes = ['Application.ReadWrite.All', 'AppCatalog.ReadWrite.All'];
    seedIdentity(agent.id, {
      state: 'failed',
      teamId: 'aaaaaaaa-0000-4000-8000-000000000001',
      lastError: consentMissingDetail(scopes),
    });
    const res = await fetch(`${baseUrl}/sales/teams`);
    const body = (await res.json()) as {
      teams: unknown[];
      consent: { status: string; missing_scopes: string[]; source: string };
      last_error_detail: { code: string; scopes: string[] };
    };
    assert.deepEqual(body.teams, []);
    assert.deepEqual(body.consent, {
      status: 'missing',
      missing_scopes: scopes,
      source: 'last_error',
    });
    // Structured, so the UI renders from a code + arguments, never English.
    assert.equal(body.last_error_detail.code, 'consent_missing');
    assert.deepEqual(body.last_error_detail.scopes, scopes);
  });

  it('GET /:slug/teams → 404 for an unknown agent and for an agent without an identity', async () => {
    await store.createAgent({ slug: 'sales', name: 'Sales' });
    let res = await fetch(`${baseUrl}/ghost/teams`);
    assert.equal(res.status, 404);
    assert.equal(((await res.json()) as { error: string }).error, 'not_found');
    res = await fetch(`${baseUrl}/sales/teams`);
    assert.equal(res.status, 404);
    assert.equal(
      ((await res.json()) as { error: string }).error,
      'teams_identity_not_found',
    );
  });

  it('POST /:slug/teams records the target and resumes the chain without awaiting it', async () => {
    const agent = await store.createAgent({ slug: 'sales', name: 'Sales' });
    seedIdentity(agent.id, { state: 'catalog_uploaded', teamId: null });
    const res = await fetch(`${baseUrl}/sales/teams`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ team_id: 'bbbbbbbb-0000-4000-8000-000000000002' }),
    });
    assert.equal(res.status, 202);
    const body = (await res.json()) as {
      ok: boolean;
      team_id: string;
      bot_slug: string;
      already_installed: boolean;
      running: boolean;
    };
    assert.equal(body.ok, true);
    assert.equal(body.team_id, 'bbbbbbbb-0000-4000-8000-000000000002');
    assert.equal(body.bot_slug, 'sales-bot');
    assert.equal(body.already_installed, false);
    assert.equal(body.running, true);
    // The target is written through the store's own gate (single writer),
    // reusing the row's identity — a team install never renames the bot.
    assert.deepEqual(teamsStore.ensureCalls, [
      {
        agentId: agent.id,
        botSlug: 'sales-bot',
        displayName: 'Sales Bot',
        teamId: 'bbbbbbbb-0000-4000-8000-000000000002',
        targetKind: 'team',
      },
    ]);
    assert.deepEqual(teamsStore.rows.get(agent.id)?.teamId, 'bbbbbbbb-0000-4000-8000-000000000002');
    // Installing goes through the provisioning runner — the router never
    // calls the connector itself.
    assert.deepEqual(teamsRunner.enqueueCalls, [
      {
        agentId: agent.id,
        teamId: 'bbbbbbbb-0000-4000-8000-000000000002',
        targetKind: 'team',
      },
    ]);
    assert.deepEqual(couplingCalls, [], 'the install started: the note of who asked for it stands');
  });

  it('B9: POST /:slug/teams voids the note of who asked when the install does not start', async () => {
    const agent = await store.createAgent({ slug: 'sales', name: 'Sales' });
    seedIdentity(agent.id, { state: 'catalog_uploaded', teamId: null });
    teamsRunner.enqueueError = new Error('queue down');
    const res = await fetch(`${baseUrl}/sales/teams`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ team_id: 'bbbbbbbb-0000-4000-8000-000000000002' }),
    });
    assert.equal(res.status, 202);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(couplingCalls, [`install void:${agent.id}:bbbbbbbb-0000-4000-8000-000000000002`]);
  });

  it('POST /:slug/teams is idempotent for the team the agent is already installed in', async () => {
    const agent = await store.createAgent({ slug: 'sales', name: 'Sales' });
    seedIdentity(agent.id, { state: 'installed', teamId: 'aaaaaaaa-0000-4000-8000-000000000001' });
    const res = await fetch(`${baseUrl}/sales/teams`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ team_id: 'aaaaaaaa-0000-4000-8000-000000000001' }),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { already_installed: boolean; running: boolean };
    assert.equal(body.already_installed, true);
    // Nothing was started, and the runner holds no run for this agent.
    assert.equal(body.running, false);
    // Nothing re-enqueued: the runner short-circuits an 'installed' row, so
    // an enqueue here would only fake progress.
    assert.deepEqual(teamsRunner.enqueueCalls, []);
    assert.deepEqual(teamsStore.ensureCalls, []);
  });

  // Without an installs store bound (migration 0051), a second team is still
  // refused: `agent_teams_identities.team_id` is the only slot there is, and
  // accepting would overwrite the record of an install that stays live in
  // Graph. The multi-team case is covered by its own suite below, which binds
  // the store.
  it('POST /:slug/teams → 409 for a SECOND team without an installs store, writing nothing', async () => {
    const agent = await store.createAgent({ slug: 'sales', name: 'Sales' });
    seedIdentity(agent.id, { state: 'installed', teamId: 'aaaaaaaa-0000-4000-8000-000000000001' });
    const res = await fetch(`${baseUrl}/sales/teams`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ team_id: 'bbbbbbbb-0000-4000-8000-000000000002' }),
    });
    assert.equal(res.status, 409);
    const body = (await res.json()) as {
      error: string;
      installed_team_id: string;
      requested_team_id: string;
      message: string;
    };
    assert.equal(body.error, 'team_install_conflict');
    assert.equal(body.installed_team_id, 'aaaaaaaa-0000-4000-8000-000000000001');
    assert.equal(body.requested_team_id, 'bbbbbbbb-0000-4000-8000-000000000002');
    assert.match(body.message, /agent_teams_installs/);
    // The tracked install must survive a refused re-target: overwriting the
    // single team_id would leave the team-a install with nothing recording it.
    assert.equal(teamsStore.rows.get(agent.id)?.teamId, 'aaaaaaaa-0000-4000-8000-000000000001');
    assert.deepEqual(teamsStore.ensureCalls, []);
    assert.deepEqual(teamsRunner.enqueueCalls, []);
  });

  // ── migration 0051: persisted bindings, several teams, resolved names ──
  //
  // The symptom this closes: before the installs table the "binding" was the
  // identity row's single `team_id`, so a second team could only be recorded
  // by destroying the first — which is why bindings looked like they did not
  // persist. These cases bind the store and pin the contract that replaces it.

  function seedInstall(
    agentId: string,
    teamId: string,
    patch: Partial<OperatorTeamsInstallRecord> = {},
  ): void {
    teamsInstalls ??= new FakeTeamsInstallStore();
    teamsInstalls.rows.push({
      agentId,
      teamId,
      teamsAppId: 'teams-app-789',
      teamDisplayName: null,
      displayNameSyncedAt: null,
      installedAt: new Date('2026-08-02T11:00:00.000Z'),
      ...patch,
    });
  }

  it('GET /:slug/teams lists EVERY persisted binding and reports multi_team', async () => {
    const agent = await store.createAgent({ slug: 'sales', name: 'Sales' });
    seedIdentity(agent.id);
    seedInstall(agent.id, 'aaaaaaaa-0000-4000-8000-000000000001', { teamDisplayName: 'Marketing' });
    seedInstall(agent.id, 'bbbbbbbb-0000-4000-8000-000000000002', {
      installedAt: new Date('2026-08-03T09:00:00.000Z'),
    });
    const res = await fetch(`${baseUrl}/sales/teams`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      teams: Array<Record<string, unknown>>;
      capabilities: typeof TEAMS_ASSIGNMENT_CAPABILITIES;
    };
    assert.deepEqual(
      body.teams.map((team) => [team['team_id'], team['team_display_name']]),
      [
        ['aaaaaaaa-0000-4000-8000-000000000001', 'Marketing'],
        // Never resolved — the UI shows the id, it does not invent a label.
        ['bbbbbbbb-0000-4000-8000-000000000002', null],
      ],
    );
    // Both entries say they came from a recorded install, not a Graph listing.
    assert.deepEqual(
      body.teams.map((team) => team['evidence']),
      ['install_row', 'install_row'],
    );
    assert.equal(body.capabilities.multi_team, true);
    assert.equal(body.capabilities.unsupported_reason['multi_team'], undefined);
    // Still not enumerable — the connector publishes no listing method, and
    // saying otherwise would claim knowledge of installs made outside idaria.
    assert.equal(body.capabilities.enumerate, false);
  });

  it('GET /:slug/teams backfills a missing team name and PERSISTS it', async () => {
    const agent = await store.createAgent({ slug: 'sales', name: 'Sales' });
    seedIdentity(agent.id);
    seedInstall(agent.id, 'aaaaaaaa-0000-4000-8000-000000000001');
    const lookups: string[] = [];
    resolveTeamName = (teamId) => {
      lookups.push(teamId);
      return Promise.resolve('Marketing');
    };
    const res = await fetch(`${baseUrl}/sales/teams`);
    const body = (await res.json()) as { teams: Array<Record<string, unknown>> };
    assert.equal(body.teams[0]?.['team_display_name'], 'Marketing');
    assert.deepEqual(lookups, ['aaaaaaaa-0000-4000-8000-000000000001']);
    // Written through, so the next read needs no lookup — and so the name
    // survives a connector that is later removed or downgraded.
    assert.deepEqual(teamsInstalls?.nameWrites, [
      { teamId: 'aaaaaaaa-0000-4000-8000-000000000001', displayName: 'Marketing' },
    ]);
  });

  it('GET /:slug/teams survives a failing name lookup — ids, never a 500', async () => {
    const agent = await store.createAgent({ slug: 'sales', name: 'Sales' });
    seedIdentity(agent.id);
    seedInstall(agent.id, 'aaaaaaaa-0000-4000-8000-000000000001');
    resolveTeamName = () => Promise.reject(new Error('graph down'));
    const res = await fetch(`${baseUrl}/sales/teams`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { teams: Array<Record<string, unknown>> };
    assert.equal(body.teams[0]?.['team_id'], 'aaaaaaaa-0000-4000-8000-000000000001');
    assert.equal(body.teams[0]?.['team_display_name'], null);
  });

  it('POST /:slug/teams accepts an ADDITIONAL team once bindings persist', async () => {
    const agent = await store.createAgent({ slug: 'sales', name: 'Sales' });
    seedIdentity(agent.id, { state: 'installed', teamId: 'aaaaaaaa-0000-4000-8000-000000000001' });
    seedInstall(agent.id, 'aaaaaaaa-0000-4000-8000-000000000001');
    const res = await fetch(`${baseUrl}/sales/teams`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ team_id: 'bbbbbbbb-0000-4000-8000-000000000002' }),
    });
    assert.equal(res.status, 202);
    const body = (await res.json()) as { team_id: string; already_installed: boolean };
    assert.equal(body.team_id, 'bbbbbbbb-0000-4000-8000-000000000002');
    assert.equal(body.already_installed, false);
    // The chain is resumed for the NEW team; the existing binding is untouched.
    assert.deepEqual(teamsRunner.enqueueCalls, [
      {
        agentId: agent.id,
        teamId: 'bbbbbbbb-0000-4000-8000-000000000002',
        targetKind: 'team',
      },
    ]);
    assert.deepEqual(
      teamsInstalls?.rows.map((row) => row.teamId),
      ['aaaaaaaa-0000-4000-8000-000000000001'],
    );
  });

  it('POST /:slug/teams is idempotent per BINDING, not per identity row', async () => {
    const agent = await store.createAgent({ slug: 'sales', name: 'Sales' });
    // The identity's scratch `team_id` points elsewhere on purpose: the answer
    // must come from the bindings table, which is the record of what happened.
    seedIdentity(agent.id, { state: 'installed', teamId: 'bbbbbbbb-0000-4000-8000-000000000002' });
    seedInstall(agent.id, 'aaaaaaaa-0000-4000-8000-000000000001');
    const res = await fetch(`${baseUrl}/sales/teams`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ team_id: 'aaaaaaaa-0000-4000-8000-000000000001' }),
    });
    assert.equal(res.status, 200);
    assert.equal(((await res.json()) as { already_installed: boolean }).already_installed, true);
    assert.deepEqual(teamsRunner.enqueueCalls, []);
  });

  it('DELETE /:slug/teams/:teamId drops ONE binding and leaves the rest installed', async () => {
    const agent = await store.createAgent({ slug: 'sales', name: 'Sales' });
    seedIdentity(agent.id, { state: 'installed', teamId: 'aaaaaaaa-0000-4000-8000-000000000001' });
    seedInstall(agent.id, 'aaaaaaaa-0000-4000-8000-000000000001');
    seedInstall(agent.id, 'bbbbbbbb-0000-4000-8000-000000000002');
    const res = await fetch(`${baseUrl}/sales/teams/aaaaaaaa-0000-4000-8000-000000000001`, { method: 'DELETE' });
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      team_id: string;
      state: string;
      remaining_team_ids: string[];
    };
    assert.equal(body.team_id, 'aaaaaaaa-0000-4000-8000-000000000001');
    assert.deepEqual(body.remaining_team_ids, ['bbbbbbbb-0000-4000-8000-000000000002']);
    // An agent still installed somewhere is still installed — walking the
    // identity back to catalog_uploaded would report team-b as pending.
    assert.equal(body.state, 'installed');
    assert.equal(teamsStore.rows.get(agent.id)?.state, 'installed');
    assert.deepEqual(
      teamsInstalls?.rows.map((row) => row.teamId),
      ['bbbbbbbb-0000-4000-8000-000000000002'],
    );
    // ADR-0386 — Teams reports no leave for this, so the route says it.
    assert.deepEqual(couplingCalls, [
      // …and an install that was undone is nobody's invitation any more (B9).
      `install void:${agent.id}:aaaaaaaa-0000-4000-8000-000000000001`,
      `left:teams:${agent.id}:aaaaaaaa-0000-4000-8000-000000000001`,
    ]);
  });

  it('DELETE /:slug/teams/:teamId → 404 for a team this agent is not bound to', async () => {
    const agent = await store.createAgent({ slug: 'sales', name: 'Sales' });
    seedIdentity(agent.id, { state: 'installed', teamId: 'aaaaaaaa-0000-4000-8000-000000000001' });
    seedInstall(agent.id, 'aaaaaaaa-0000-4000-8000-000000000001');
    const res = await fetch(`${baseUrl}/sales/teams/19%3Aghost`, { method: 'DELETE' });
    assert.equal(res.status, 404);
    assert.equal(
      ((await res.json()) as { error: string }).error,
      'team_install_not_found',
    );
    assert.deepEqual(teamsInstalls?.removeCalls, []);
    assert.deepEqual(couplingCalls, [], 'nothing was removed, nothing ended');
  });

  it('POST /:slug/teams: 400 without team_id, 404 unknown agent, 503 without the provisioner', async () => {
    const agent = await store.createAgent({ slug: 'sales', name: 'Sales' });
    seedIdentity(agent.id, { state: 'catalog_uploaded', teamId: null });
    let res = await fetch(`${baseUrl}/sales/teams`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(res.status, 400);
    assert.equal(((await res.json()) as { error: string }).error, 'invalid_body');
    res = await fetch(`${baseUrl}/ghost/teams`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ team_id: 'bbbbbbbb-0000-4000-8000-000000000002' }),
    });
    assert.equal(res.status, 404);
    assert.equal(((await res.json()) as { error: string }).error, 'not_found');
    provisionerInstalled = false;
    try {
      res = await fetch(`${baseUrl}/sales/teams`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ team_id: 'bbbbbbbb-0000-4000-8000-000000000002' }),
      });
      assert.equal(res.status, 503);
      assert.equal(
        ((await res.json()) as { error: string }).error,
        'teams_provisioner_unavailable',
      );
    } finally {
      provisionerInstalled = true;
    }
    // No 4xx/503 path may have written or enqueued anything.
    assert.deepEqual(teamsStore.ensureCalls, []);
    assert.deepEqual(teamsRunner.enqueueCalls, []);
  });

  // ── DELETE /:slug/teams/:teamId (#900) ──────────────────────────────
  // The route removes the app through the connector's uninstallFromTeam
  // (>= 0.4.0) and only then forgets the install. A connector without the
  // method keeps the historical 501 — that is the whole feature-detection
  // contract, and both halves are pinned below.

  const deleteTeam = (slug: string, teamId: string): Promise<globalThis.Response> =>
    fetch(`${baseUrl}/${slug}/teams/${encodeURIComponent(teamId)}`, {
      method: 'DELETE',
    });

  it('DELETE /:slug/teams/:teamId removes the install and clears the row', async () => {
    const agent = await store.createAgent({ slug: 'sales', name: 'Sales' });
    seedIdentity(agent.id, { state: 'installed', teamId: 'aaaaaaaa-0000-4000-8000-000000000001' });
    const fake = provisioner as FakeTeamsProvisioner;

    const res = await deleteTeam('sales', 'aaaaaaaa-0000-4000-8000-000000000001');
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      ok: boolean;
      agent: string;
      team_id: string;
      outcome: string;
      already_absent: boolean;
      state: string;
    };
    assert.equal(body.ok, true);
    assert.equal(body.agent, 'sales');
    assert.equal(body.team_id, 'aaaaaaaa-0000-4000-8000-000000000001');
    assert.equal(body.outcome, 'uninstalled');
    assert.equal(body.already_absent, false);

    // Graph got the CATALOG app id, not the installation id — resolving the
    // latter is the connector's job.
    assert.deepEqual(fake.calls, [
      { teamId: 'aaaaaaaa-0000-4000-8000-000000000001', teamsAppId: 'teams-app-789' },
    ]);
    // The row drops back to catalog_uploaded with no team — the app, bot and
    // catalog entry all still exist, only the install is gone.
    assert.deepEqual(teamsStore.clearTeamInstalls, [agent.id]);
    assert.equal(teamsStore.rows.get(agent.id)?.teamId, null);
    assert.equal(teamsStore.rows.get(agent.id)?.state, 'catalog_uploaded');
    assert.equal(body.state, 'catalog_uploaded');
  });

  it('DELETE /:slug/teams/:teamId reports the idempotent already-absent outcome', async () => {
    const agent = await store.createAgent({ slug: 'sales', name: 'Sales' });
    seedIdentity(agent.id, { state: 'installed', teamId: 'aaaaaaaa-0000-4000-8000-000000000001' });
    const fake = provisioner as FakeTeamsProvisioner;
    fake.outcome = 'already-absent';

    const res = await deleteTeam('sales', 'aaaaaaaa-0000-4000-8000-000000000001');
    assert.equal(res.status, 200, 'not installed is success, not a failure');
    const body = (await res.json()) as { outcome: string; already_absent: boolean };
    assert.equal(body.outcome, 'already-absent');
    assert.equal(body.already_absent, true);
    // The row is cleared either way — that is what makes the remove converge.
    assert.deepEqual(teamsStore.clearTeamInstalls, [agent.id]);
    assert.equal(teamsStore.rows.get(agent.id)?.teamId, null);
  });

  it('DELETE /:slug/teams/:teamId → 501 when the connector is too old (no uninstallFromTeam)', async () => {
    const agent = await store.createAgent({ slug: 'sales', name: 'Sales' });
    seedIdentity(agent.id, { state: 'installed', teamId: 'aaaaaaaa-0000-4000-8000-000000000001' });
    // A connector < 0.4.0: the accessor simply has no such method.
    provisioner = new LegacyTeamsProvisioner();

    const res = await deleteTeam('sales', 'aaaaaaaa-0000-4000-8000-000000000001');
    assert.equal(res.status, 501);
    const body = (await res.json()) as {
      error: string;
      message: string;
      min_connector_version: string;
      team_id: string;
    };
    assert.equal(body.error, 'teams_uninstall_unsupported');
    assert.equal(body.team_id, 'aaaaaaaa-0000-4000-8000-000000000001');
    assert.equal(body.min_connector_version, TEAMS_UNINSTALL_MIN_CONNECTOR_VERSION);
    // The reason names the fix, not just the refusal.
    assert.match(body.message, /upgrade @idaria\/integration-microsoft365/);
    // Above all: the row is untouched. "Forgetting" the install would leave
    // the app live in Teams with nothing recording it.
    assert.equal(teamsStore.rows.get(agent.id)?.teamId, 'aaaaaaaa-0000-4000-8000-000000000001');
    assert.equal(teamsStore.rows.get(agent.id)?.state, 'installed');
    assert.deepEqual(teamsStore.clearTeamInstalls, []);
  });

  // ── DELETE for a CHAT install ───────────────────────────────────────
  // The route used to hand every recorded id to `uninstallFromTeam`, so a
  // chat install was addressed as `/teams/19:…@thread.v2/installedApps` —
  // a shape Graph rejects. Group chats are a primary use case, which made
  // this "installed and unremovable".

  const CHAT_ID = '19:aaaaaaaabbbbccccddddeeeeffff0000@thread.v2';

  it('DELETE /:slug/teams/:teamId uses uninstallFromChat for a chat install', async () => {
    const agent = await store.createAgent({ slug: 'sales', name: 'Sales' });
    seedIdentity(agent.id, {
      state: 'installed',
      teamId: CHAT_ID,
      targetKind: 'group-chat',
    });
    const fake = new FakeTeamsChatProvisioner();
    provisioner = fake;

    const res = await deleteTeam('sales', CHAT_ID);
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      ok: boolean;
      team_id: string;
      target_kind: string;
      outcome: string;
    };
    assert.equal(body.ok, true);
    assert.equal(body.team_id, CHAT_ID);
    // The response names the direction that ran — a team removal and a chat
    // removal are different calls and must not read the same.
    assert.equal(body.target_kind, 'group-chat');
    assert.equal(body.outcome, 'uninstalled');

    // THE POINT: the chat endpoint, keyed `chatId`, and the team endpoint
    // never touched.
    assert.deepEqual(fake.chatCalls, [
      { chatId: CHAT_ID, teamsAppId: 'teams-app-789' },
    ]);
    assert.deepEqual(fake.calls, []);
    assert.deepEqual(teamsStore.clearTeamInstalls, [agent.id]);
  });

  it('DELETE /:slug/teams/:teamId still uses uninstallFromTeam for a team install', async () => {
    // The other half of the branch: a connector that CAN do both must not
    // start routing team removals through the chat endpoint.
    const agent = await store.createAgent({ slug: 'sales', name: 'Sales' });
    seedIdentity(agent.id, {
      state: 'installed',
      teamId: 'aaaaaaaa-0000-4000-8000-000000000001',
      targetKind: 'team',
    });
    const fake = new FakeTeamsChatProvisioner();
    provisioner = fake;

    const res = await deleteTeam('sales', 'aaaaaaaa-0000-4000-8000-000000000001');
    assert.equal(res.status, 200);
    const body = (await res.json()) as { target_kind: string };
    assert.equal(body.target_kind, 'team');
    assert.deepEqual(fake.chatCalls, []);
    assert.deepEqual(fake.calls, [
      { teamId: 'aaaaaaaa-0000-4000-8000-000000000001', teamsAppId: 'teams-app-789' },
    ]);
  });

  it('DELETE /:slug/teams/:teamId → 501 for a chat when the connector has no uninstallFromChat', async () => {
    const agent = await store.createAgent({ slug: 'sales', name: 'Sales' });
    seedIdentity(agent.id, {
      state: 'installed',
      teamId: CHAT_ID,
      targetKind: 'group-chat',
    });
    // The seeded FakeTeamsProvisioner publishes only the TEAM method.
    const fake = provisioner as FakeTeamsProvisioner;

    const res = await deleteTeam('sales', CHAT_ID);
    assert.equal(res.status, 501);
    const body = (await res.json()) as {
      error: string;
      message: string;
      target_kind: string;
    };
    assert.equal(body.error, 'teams_chat_uninstall_unsupported');
    assert.equal(body.target_kind, 'group-chat');
    assert.match(body.message, /uninstallFromChat/);
    // Refused, never approximated: handing the chat id to the team endpoint
    // is exactly the bug, so nothing may have been called and the row stands.
    assert.deepEqual(fake.calls, []);
    assert.deepEqual(teamsStore.clearTeamInstalls, []);
    assert.equal(teamsStore.rows.get(agent.id)?.teamId, CHAT_ID);
    assert.equal(teamsStore.rows.get(agent.id)?.state, 'installed');
  });

  it('GET /:slug/teams reports chat_uninstall separately from uninstall', async () => {
    const agent = await store.createAgent({ slug: 'sales', name: 'Sales' });
    seedIdentity(agent.id);

    // Team-only connector: one direction true, the other false with a reason.
    const teamOnly = (await (await fetch(`${baseUrl}/sales/teams`)).json()) as {
      capabilities: Record<string, unknown> & {
        unsupported_reason: Record<string, string>;
      };
    };
    assert.equal(teamOnly.capabilities['uninstall'], true);
    assert.equal(teamOnly.capabilities['chat_uninstall'], false);
    assert.match(
      teamOnly.capabilities.unsupported_reason['chat_uninstall'] ?? '',
      /uninstallFromChat/,
    );

    provisioner = new FakeTeamsChatProvisioner();
    const both = (await (await fetch(`${baseUrl}/sales/teams`)).json()) as {
      capabilities: Record<string, unknown> & {
        unsupported_reason: Record<string, string>;
      };
    };
    assert.equal(both.capabilities['chat_uninstall'], true);
    assert.equal(both.capabilities.unsupported_reason['chat_uninstall'], undefined);
    assert.equal(agent.slug, 'sales');
  });

  it('GET /:slug/teams reports uninstall: false against a connector that is too old', async () => {
    const agent = await store.createAgent({ slug: 'sales', name: 'Sales' });
    seedIdentity(agent.id);
    provisioner = new LegacyTeamsProvisioner();

    const res = await fetch(`${baseUrl}/sales/teams`);
    const body = (await res.json()) as {
      capabilities: typeof TEAMS_ASSIGNMENT_CAPABILITIES;
    };
    // Same verdict the DELETE would give — the UI disables the control
    // instead of discovering the 501 by pressing it.
    assert.equal(body.capabilities.uninstall, false);
    assert.match(
      body.capabilities.unsupported_reason['uninstall'] ?? '',
      /upgrade @idaria\/integration-microsoft365/,
    );
    // The structural gaps are unaffected by the connector version.
    assert.equal(body.capabilities.enumerate, false);
    assert.equal(body.capabilities.multi_team, false);
    assert.deepEqual(body.capabilities, TEAMS_ASSIGNMENT_CAPABILITIES);
  });

  it('teamsAssignmentCapabilities ships a reason for every false', () => {
    for (const canUninstall of [true, false]) {
      const caps = teamsAssignmentCapabilities(canUninstall);
      for (const key of ['install', 'uninstall', 'enumerate', 'multi_team'] as const) {
        if (caps[key]) {
          assert.equal(
            caps.unsupported_reason[key],
            undefined,
            `${key} is true — it must not carry an unsupported reason`,
          );
        } else {
          assert.ok(
            (caps.unsupported_reason[key] ?? '').length > 0,
            `${key} is false — it must ship a reason`,
          );
        }
      }
    }
  });

  it('DELETE /:slug/teams/:teamId → 404 for a team the middleware has no install for', async () => {
    const agent = await store.createAgent({ slug: 'sales', name: 'Sales' });
    seedIdentity(agent.id, { state: 'installed', teamId: 'aaaaaaaa-0000-4000-8000-000000000001' });
    const fake = provisioner as FakeTeamsProvisioner;

    const res = await deleteTeam('sales', 'bbbbbbbb-0000-4000-8000-000000000002');
    assert.equal(res.status, 404);
    const body = (await res.json()) as { error: string };
    assert.equal(body.error, 'team_install_not_found');
    // No Graph call for an install we never recorded.
    assert.deepEqual(fake.calls, []);
    assert.equal(teamsStore.rows.get(agent.id)?.teamId, 'aaaaaaaa-0000-4000-8000-000000000001');
  });

  it('DELETE /:slug/teams/:teamId → 404 while the chain has not reached installed', async () => {
    const agent = await store.createAgent({ slug: 'sales', name: 'Sales' });
    seedIdentity(agent.id, { state: 'catalog_uploaded', teamId: 'aaaaaaaa-0000-4000-8000-000000000001' });
    const fake = provisioner as FakeTeamsProvisioner;

    const res = await deleteTeam('sales', 'aaaaaaaa-0000-4000-8000-000000000001');
    assert.equal(res.status, 404);
    // A recorded team below 'installed' is a TARGET, not an install — the
    // read model does not list it, so the route must not remove it either.
    assert.deepEqual(fake.calls, []);
    assert.deepEqual(teamsStore.clearTeamInstalls, []);
  });

  it('DELETE /:slug/teams/:teamId → 409 while a provisioning run is in flight', async () => {
    const agent = await store.createAgent({ slug: 'sales', name: 'Sales' });
    seedIdentity(agent.id, { state: 'installed', teamId: 'aaaaaaaa-0000-4000-8000-000000000001' });
    teamsRunner.running.set(agent.id, 'aaaaaaaa-0000-4000-8000-000000000001');
    const fake = provisioner as FakeTeamsProvisioner;

    const res = await deleteTeam('sales', 'aaaaaaaa-0000-4000-8000-000000000001');
    assert.equal(res.status, 409);
    const body = (await res.json()) as { error: string };
    assert.equal(body.error, 'teams_provisioning_running');
    // Racing the runner would let it re-install right behind the removal.
    assert.deepEqual(fake.calls, []);
    assert.deepEqual(teamsStore.clearTeamInstalls, []);
    teamsRunner.running.delete(agent.id);
  });

  it('DELETE /:slug/teams/:teamId → 503 when the connector is not installed at all', async () => {
    const agent = await store.createAgent({ slug: 'sales', name: 'Sales' });
    seedIdentity(agent.id, { state: 'installed', teamId: 'aaaaaaaa-0000-4000-8000-000000000001' });
    provisionerInstalled = false;
    provisioner = undefined;
    try {
      const res = await deleteTeam('sales', 'aaaaaaaa-0000-4000-8000-000000000001');
      assert.equal(res.status, 503);
      const body = (await res.json()) as { error: string };
      assert.equal(body.error, 'teams_provisioner_unavailable');
    } finally {
      provisionerInstalled = true;
    }
    assert.equal(teamsStore.rows.get(agent.id)?.teamId, 'aaaaaaaa-0000-4000-8000-000000000001');
    assert.deepEqual(teamsStore.clearTeamInstalls, []);
  });

  it('DELETE /:slug/teams/:teamId keeps the row when the connector call fails', async () => {
    const agent = await store.createAgent({ slug: 'sales', name: 'Sales' });
    seedIdentity(agent.id, { state: 'installed', teamId: 'aaaaaaaa-0000-4000-8000-000000000001' });
    const fake = provisioner as FakeTeamsProvisioner;
    const consent = new Error('403 from graph');
    consent.name = 'ConsentMissingError';
    fake.error = consent;

    const res = await deleteTeam('sales', 'aaaaaaaa-0000-4000-8000-000000000001');
    assert.notEqual(res.status, 200);
    // Graph first, row second: a failed removal must not make the middleware
    // forget an install that is still live in Teams.
    assert.deepEqual(teamsStore.clearTeamInstalls, []);
    assert.equal(teamsStore.rows.get(agent.id)?.teamId, 'aaaaaaaa-0000-4000-8000-000000000001');
    assert.equal(teamsStore.rows.get(agent.id)?.state, 'installed');
  });

  it('projectInstalledTeams / projectTeamsConsent are pure and evidence-bound', () => {
    const base: OperatorTeamsIdentityRecord = {
      agentId: 'a-1',
      botSlug: 'sales-bot',
      displayName: 'Sales Bot',
      state: 'installed',
      teamId: 'aaaaaaaa-0000-4000-8000-000000000001',
      appId: 'app-123',
      tenantId: 'tenant-456',
      teamsAppId: 'teams-app-789',
      teamsAppExternalId: 'ext-000',
      lastError: null,
    };
    // At most ONE team — the schema records exactly one install target.
    assert.equal(projectInstalledTeams(base).length, 1);
    assert.equal(projectInstalledTeams(base)[0]?.installed_at, null);
    // No team, or a state short of 'installed' → nothing to report.
    assert.deepEqual(projectInstalledTeams({ ...base, teamId: null }), []);
    assert.deepEqual(projectInstalledTeams({ ...base, state: 'bot_created' }), []);
    // Consent: unknown before the first consented Graph call succeeded.
    assert.equal(projectTeamsConsent({ ...base, state: 'app_registered' }).status, 'unknown');
    // An ARM failure is not a consent verdict.
    assert.equal(
      projectTeamsConsent({
        ...base,
        state: 'app_registered',
        lastError: armNotConfiguredDetail(['ARM_SUBSCRIPTION_ID']),
      }).status,
      'unknown',
    );
    // A recorded consent failure wins over the state.
    assert.deepEqual(
      projectTeamsConsent({ ...base, lastError: consentMissingDetail(['Group.Read.All']) }),
      { status: 'missing', missing_scopes: ['Group.Read.All'], source: 'last_error' },
    );
    // #897 — the verdict rides on the persisted code, not on the sentence's
    // wording: a reworded message without the prefix is still `missing`.
    assert.deepEqual(
      projectTeamsConsent({
        ...base,
        lastError: 'Admin consent is missing',
        errorCode: 'consent_missing',
        errorDetail: sealTeamsErrorDetail('Admin consent is missing', {
          scopes: ['Group.Read.All'],
        }),
      }),
      { status: 'missing', missing_scopes: ['Group.Read.All'], source: 'last_error' },
    );
    // …but only for the sentence it was sealed with: an older build (a
    // rollback across 0060) that rewrote `last_error` alone leaves a STALE
    // consent code behind, and that must not pull an installed identity back
    // to `missing`.
    assert.deepEqual(
      projectTeamsConsent({
        ...base,
        lastError: 'config_sync_failed: [x] — the Teams identity is provisioned and installed',
        errorCode: 'consent_missing',
        errorDetail: sealTeamsErrorDetail(consentMissingDetail(['Group.Read.All']), {
          scopes: ['Group.Read.All'],
        }),
      }),
      { status: 'granted', missing_scopes: [], source: 'provisioning_state' },
    );
  });

  it('the team routes 503 when the teams deps are not wired', async () => {
    const app = express();
    app.use(express.json());
    app.use(
      '/api/v1/operator/agents',
      createOperatorAgentsRouter({
        getConfigStore: () => store as unknown as ConfigStore,
        getRegistry: () => registry as unknown as OrchestratorRegistry,
        getChatSessionStore: () => sessionStore as unknown as ChatSessionStore,
      }),
    );
    const s = await listenLoopback(app);
    try {
      await store.createAgent({ slug: 'sales', name: 'Sales' });
      const addr = s.address() as AddressInfo;
      const local = `http://127.0.0.1:${String(addr.port)}/api/v1/operator/agents`;
      for (const res of [
        await fetch(`${local}/sales/teams`),
        await fetch(`${local}/sales/teams`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ team_id: '11111111-0000-4000-8000-000000000004' }),
        }),
        await fetch(`${local}/sales/teams/19:t`, { method: 'DELETE' }),
      ]) {
        assert.equal(res.status, 503);
        assert.equal(
          ((await res.json()) as { error: string }).error,
          'teams_identity_unavailable',
        );
      }
    } finally {
      await new Promise<void>((r) => s.close(() => r()));
    }
  });

  it('PUT /:slug/bindings replaces the channel bindings', async () => {
    const agent = await store.createAgent({ slug: 'public', name: 'Public' });
    const res = await fetch(`${baseUrl}/public/bindings`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        bindings: [
          { channel_type: 'teams', channel_key: '28:abc' },
          { channel_type: 'telegram', channel_key: '@bot' },
        ],
      }),
    });
    assert.equal(res.status, 200);
    const bindings = await store.listChannelBindingsForAgent(agent.id);
    assert.equal(bindings.length, 2);
  });

  it('#2055: GET /enabled names the instance default agent instead of a fallback', async () => {
    await store.createAgent({ slug: 'pub', name: 'Pub' });
    await store.createAgent({ slug: 'off', name: 'Off', status: 'disabled' });
    registry.instanceDefault = 'pub';
    const res = await fetch(`${baseUrl}/enabled`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      agents: Array<Record<string, unknown>>;
      default_slug: string | null;
    };
    assert.deepEqual(body.agents.map((a) => a['slug']), ['pub']);
    assert.equal(body.default_slug, 'pub');
    assert.equal('fallback_slug' in body, false);
    assert.equal('is_fallback' in body.agents[0]!, false);
  });

  it('#2055: PUT /:slug/availability sets who may use the agent; GET / shows it', async () => {
    await store.createAgent({ slug: 'pub', name: 'Pub' });
    const res = await fetch(`${baseUrl}/pub/availability`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        everyone: false,
        channels: ['teams'],
        principals: ['user:Anna@Example.com'],
      }),
    });
    assert.equal(res.status, 200);
    const expected = { everyone: false, channels: ['teams'], principals: ['user:anna@example.com'] };
    assert.deepEqual(((await res.json()) as { availability: unknown }).availability, expected);
    assert.equal(registry.reloadCalls, 1);

    const list = (await (await fetch(baseUrl)).json()) as {
      agents: Array<{ slug: string; availability: unknown }>;
      fallback_agent_id?: unknown;
    };
    assert.deepEqual(list.agents.find((a) => a.slug === 'pub')?.availability, expected);
    assert.equal('fallback_agent_id' in list, false);

    // Groups are Conductor roles (spec §5.3): accepted, the role key keeps
    // its case; anything that is neither a user nor a role is refused.
    const group = await fetch(`${baseUrl}/pub/availability`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ everyone: false, channels: null, principals: ['role:Sales-Team', 'user:Ben@Example.com'] }),
    });
    assert.equal(group.status, 200);
    assert.deepEqual(((await group.json()) as { availability: { principals: string[] } }).availability.principals.sort(), [
      'role:Sales-Team',
      'user:ben@example.com',
    ]);
    const bogus = await fetch(`${baseUrl}/pub/availability`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ everyone: false, channels: null, principals: ['team:sales'] }),
    });
    assert.equal(bogus.status, 400);
  });

  it('POST /:slug/drain calls forceInvalidate(drain)', async () => {
    await store.createAgent({ slug: 'public', name: 'Public' });
    const res = await fetch(`${baseUrl}/public/drain`, { method: 'POST' });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { affected: number };
    assert.equal(body.affected, 2);
    assert.deepEqual(registry.invalidateCalls, [
      { slug: 'public', mode: 'drain' },
    ]);
  });

  it('POST /:slug/kill calls forceInvalidate(kill)', async () => {
    await store.createAgent({ slug: 'public', name: 'Public' });
    const res = await fetch(`${baseUrl}/public/kill`, { method: 'POST' });
    assert.equal(res.status, 200);
    assert.deepEqual(registry.invalidateCalls, [
      { slug: 'public', mode: 'kill' },
    ]);
  });

  it('#1884: POST /:slug/drain and /kill answer 404 for an unknown agent', async () => {
    for (const mode of ['drain', 'kill']) {
      const res = await fetch(`${baseUrl}/does-not-exist/${mode}`, { method: 'POST' });
      assert.equal(res.status, 404);
      assert.equal(((await res.json()) as { error: string }).error, 'not_found');
    }
    assert.deepEqual(registry.invalidateCalls, []);
  });

  it('POST /reload triggers a manual registry reload', async () => {
    const res = await fetch(`${baseUrl}/reload`, { method: 'POST' });
    assert.equal(res.status, 200);
    assert.equal(registry.reloadCalls, 1);
  });

  it('503 when the orchestratorRegistry is not published', async () => {
    const app = express();
    app.use(express.json());
    app.use(
      '/api/v1/operator/agents',
      createOperatorAgentsRouter({
        getConfigStore: () => undefined,
        getRegistry: () => undefined,
        getChatSessionStore: () => undefined,
      }),
    );
    const s = await listenLoopback(app);
    try {
      const addr = s.address() as AddressInfo;
      const res = await fetch(
        `http://127.0.0.1:${String(addr.port)}/api/v1/operator/agents`,
      );
      assert.equal(res.status, 503);
      // Without a cause resolver the payload is exactly what it always was.
      const body = (await res.json()) as Record<string, unknown>;
      assert.equal(body['error'], 'multi_orchestrator_unavailable');
      assert.equal('cause' in body, false);
    } finally {
      await new Promise<void>((r) => s.close(() => r()));
    }
  });

  // OM-75 / OM-78 (#1000, #1001) — the readiness banner reads `cause` off this
  // 503 to tell "no access at all" from "access exists, orchestrator not
  // assigned to it". A failing resolver must degrade, never hang or 500.
  it('503 carries the readiness cause when a resolver is wired', async () => {
    const app = express();
    app.use(express.json());
    app.use(
      '/api/v1/operator/agents',
      createOperatorAgentsRouter({
        getConfigStore: () => undefined,
        getRegistry: () => undefined,
        getChatSessionStore: () => undefined,
        getReadinessCause: async () => 'no_assignment',
      }),
    );
    const s = await listenLoopback(app);
    try {
      const addr = s.address() as AddressInfo;
      const res = await fetch(
        `http://127.0.0.1:${String(addr.port)}/api/v1/operator/agents`,
      );
      assert.equal(res.status, 503);
      const body = (await res.json()) as Record<string, unknown>;
      assert.equal(body['error'], 'multi_orchestrator_unavailable');
      assert.equal(body['cause'], 'no_assignment');
    } finally {
      await new Promise<void>((r) => s.close(() => r()));
    }
  });

  it('503 degrades the cause to unknown when the resolver rejects', async () => {
    const app = express();
    app.use(express.json());
    app.use(
      '/api/v1/operator/agents',
      createOperatorAgentsRouter({
        getConfigStore: () => undefined,
        getRegistry: () => undefined,
        getChatSessionStore: () => undefined,
        getReadinessCause: async () => {
          throw new Error('vault exploded');
        },
      }),
    );
    const s = await listenLoopback(app);
    try {
      const addr = s.address() as AddressInfo;
      const res = await fetch(
        `http://127.0.0.1:${String(addr.port)}/api/v1/operator/agents`,
      );
      assert.equal(res.status, 503);
      const body = (await res.json()) as Record<string, unknown>;
      assert.equal(body['cause'], 'unknown');
    } finally {
      await new Promise<void>((r) => s.close(() => r()));
    }
  });
});
