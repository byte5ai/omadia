// What a workforce plan is checked and compiled against (ADR-0385): the
// agents the instance has, what they are granted, how they relate, and the
// capabilities an operator can grant. Read once per request; the check and
// the compile are pure functions of a plan and this.

import {
  archetypeOf,
  kernelCapabilityEntries,
  type AgentRow,
  type ConfigStore,
} from '@idaria/orchestrator';

import type { Plugin, PluginReadiness } from '../api/admin-v1.js';
import type { ConsultationStore } from '../consultation/consultationStore.js';
import type { AgentIdentityRecord } from '../platform/agentIdentityStore.js';
import { isPreviewDraftAgentSlug } from '../plugins/builder/previewDraftAgents.js';
import { isCapabilityPlugin } from '../plugins/capabilityPlugins.js';

/** The authored identity of an agent, in the identity route's field names. */
export interface InventoryIdentity {
  readonly display_name: string | null;
  readonly short_description: string | null;
  readonly long_description: string | null;
  readonly instructions: string | null;
  readonly accent_color: string | null;
  readonly verbosity: string | null;
  readonly language: string | null;
  readonly persona: Record<string, unknown> | null;
  readonly quality: Record<string, unknown> | null;
}

export interface InventoryAgent {
  readonly slug: string;
  readonly name: string;
  readonly description: string | null;
  readonly archetype: string;
  readonly area: string | null;
  readonly isInstanceDefault: boolean;
  readonly availableToEveryone: boolean;
  /** The rest of the availability, kept as it is by an availability step. */
  readonly availableChannels: readonly string[] | null;
  readonly availablePrincipals: readonly string[];
  readonly mayConsult: boolean;
  readonly consultable: boolean;
  /** Ids of the grants the agent holds, enabled ones only. */
  readonly capabilities: readonly string[];
  readonly identity: InventoryIdentity | null;
  /** `agent_identities.revision`; 0 while the agent has no identity (ADR-0216). */
  readonly identityRevision: number;
}

export interface InventoryCapability {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  /** `kernel` for a kernel capability (ADR-0366), else the plugin's kind. */
  readonly kind: string;
  /** The plugin is installed but errored or switched off. */
  readonly unavailable: boolean;
  /**
   * How far the system is connected: `not_installed` for a package the store
   * offers, `config_required` and the like for an installed plugin that still
   * needs its setup. Never a setup value: a plan and a model see states only.
   */
  readonly state: InventoryCapabilityState;
  /** A tool of the plugin declares a write in a connected system. */
  readonly writes: boolean;
  readonly networkOutbound: readonly string[];
  /** The agent templates the plugin's manifest ships, for standard agents. */
  readonly templates: readonly InventoryTemplate[];
}

/** An agent template of a capability plugin: a starting point for role and persona. */
export interface InventoryTemplate {
  readonly id: string;
  readonly name: string;
  readonly role: string | null;
  readonly instructions: string | null;
  readonly persona: Readonly<Record<string, unknown>> | null;
}

export type InventoryCapabilityState = PluginReadiness['state'];

export interface InventoryTeamMembership {
  readonly lead: string;
  readonly member: string;
}

export interface WorkforceInventory {
  readonly agents: readonly InventoryAgent[];
  readonly capabilities: readonly InventoryCapability[];
  readonly consultations: readonly { readonly from: string; readonly to: string }[];
  /** `null`: this instance has no team relation, so team steps cannot run. */
  readonly teams: readonly InventoryTeamMembership[] | null;
  /**
   * ADR-0387 — a lead may ask a direct member of its team without switches or
   * a grant, and the member answers with its own capabilities. `false` on a
   * kernel whose team relation has no such effect.
   */
  readonly teamConsultation: boolean;
  /** Slugs no agent may take (static routes of the agents router). */
  readonly reservedSlugs: readonly string[];
}

/** The team relation, when the kernel has one. */
export interface WorkforceTeamSource {
  list(): Promise<readonly InventoryTeamMembership[]>;
  /** The kernel's consultation broker treats a team edge as the permission (ADR-0387). */
  readonly consultationByTeam?: boolean;
}

export interface WorkforceInventoryDeps {
  readonly store: Pick<ConfigStore, 'listAgents' | 'listAllAgentPlugins'> & {
    readonly routing: Pick<ConfigStore['routing'], 'listAvailabilityPrincipals'>;
  };
  readonly identities: { listAll(): Promise<readonly AgentIdentityRecord[]> };
  readonly consultation: Pick<ConsultationStore, 'getSwitches' | 'listGrantsOf'>;
  readonly listPlugins: () => readonly Plugin[];
  /** `undefined` for a plugin that is not installed. */
  readonly installedStatus: (pluginId: string) => 'active' | 'inactive' | 'errored' | undefined;
  /** The store's readiness of an installed plugin; without it, the status decides. */
  readonly readinessOf?: (plugin: Plugin) => Promise<InventoryCapabilityState>;
  /** Packages the store's registries offer. A registry that fails offers nothing. */
  readonly listOfferedPlugins?: () => Promise<readonly Plugin[]>;
  readonly instanceDefaultSlug: () => string | undefined;
  readonly reservedSlugs: readonly string[];
  readonly teams?: WorkforceTeamSource;
}

function identityOf(record: AgentIdentityRecord | undefined): InventoryIdentity | null {
  if (!record) return null;
  return {
    display_name: record.displayName,
    short_description: record.shortDescription,
    long_description: record.longDescription,
    instructions: record.instructions,
    accent_color: record.accentColor,
    verbosity: record.verbosity ?? null,
    language: record.language ?? null,
    persona: (record.persona ?? null) as Record<string, unknown> | null,
    quality: (record.quality ?? null) as Record<string, unknown> | null,
  };
}

function capabilityOf(plugin: Plugin, status: InstalledStatus | undefined, state: InventoryCapabilityState): InventoryCapability {
  return {
    id: plugin.id,
    name: plugin.name,
    description: plugin.description,
    kind: plugin.kind,
    unavailable: status !== undefined && status !== 'active',
    state,
    writes: Object.values(plugin.tool_side_effects ?? {}).includes('write'),
    networkOutbound: plugin.permissions_summary?.network_outbound ?? [],
    templates: (plugin.agent_templates ?? [])
      .filter((template) => template.archetype === 'standard')
      .map((template) => ({
        id: template.id,
        name: template.name,
        role: template.short_description ?? null,
        instructions: template.instructions ?? null,
        persona: template.persona ?? null,
      })),
  };
}

type InstalledStatus = 'active' | 'inactive' | 'errored';

async function stateOf(
  deps: WorkforceInventoryDeps,
  plugin: Plugin,
  status: InstalledStatus | undefined,
): Promise<InventoryCapabilityState> {
  if (status === undefined) return 'not_installed';
  const fallback: InventoryCapabilityState = status === 'errored' ? 'errored' : 'ready';
  if (!deps.readinessOf) return fallback;
  return deps.readinessOf(plugin).catch(() => fallback);
}

async function offeredPlugins(deps: WorkforceInventoryDeps): Promise<readonly Plugin[]> {
  if (!deps.listOfferedPlugins) return [];
  return deps.listOfferedPlugins().catch((err: unknown) => {
    console.warn('[workforce] store registries not read for the inventory:', err instanceof Error ? err.message : err);
    return [];
  });
}

/**
 * Everything an agent can be granted or a wizard can connect first: installed
 * capability plugins, packages the store offers, and kernel capabilities.
 */
async function listCapabilities(deps: WorkforceInventoryDeps): Promise<InventoryCapability[]> {
  const local = deps.listPlugins();
  const localIds = new Set(local.map((plugin) => plugin.id));
  const offered = (await offeredPlugins(deps)).filter((plugin) => !localIds.has(plugin.id));
  const plugins = await Promise.all(
    [...local, ...offered].filter(isCapabilityPlugin).map(async (plugin) => {
      const status = deps.installedStatus(plugin.id);
      return capabilityOf(plugin, status, await stateOf(deps, plugin, status));
    }),
  );
  const kernel = kernelCapabilityEntries().map(
    (entry): InventoryCapability => ({
      id: entry.id,
      name: entry.name,
      description: '',
      kind: 'kernel',
      unavailable: false,
      state: 'ready',
      writes: false,
      networkOutbound: [],
      templates: [],
    }),
  );
  return [...plugins, ...kernel];
}

export async function readWorkforceInventory(deps: WorkforceInventoryDeps): Promise<WorkforceInventory> {
  const rows: readonly AgentRow[] = (await deps.store.listAgents()).filter(
    (agent) => !isPreviewDraftAgentSlug(agent.slug),
  );
  const [grants, principals, identities, teams, capabilities] = await Promise.all([
    deps.store.listAllAgentPlugins(),
    deps.store.routing.listAvailabilityPrincipals(),
    deps.identities.listAll(),
    deps.teams ? deps.teams.list() : Promise.resolve(null),
    listCapabilities(deps),
  ]);
  const slugById = new Map(rows.map((agent) => [agent.id, agent.slug]));
  const identityById = new Map(identities.map((identity) => [identity.agentId, identity]));
  const defaultSlug = deps.instanceDefaultSlug();

  const agents = await Promise.all(
    rows.map(async (agent): Promise<InventoryAgent> => {
      const switches = await deps.consultation.getSwitches(agent.id);
      return {
        slug: agent.slug,
        name: agent.name,
        description: agent.description,
        archetype: archetypeOf(agent),
        area: agent.area ?? null,
        isInstanceDefault: agent.slug === defaultSlug,
        availableToEveryone: agent.availableToEveryone === true,
        availableChannels: agent.availableChannels ?? null,
        availablePrincipals: principals.filter((row) => row.agentId === agent.id).map((row) => row.principal),
        mayConsult: switches?.mayConsult ?? false,
        consultable: switches?.consultable ?? false,
        capabilities: grants
          .filter((grant) => grant.agentId === agent.id && grant.enabled)
          .map((grant) => grant.pluginId),
        identity: identityOf(identityById.get(agent.id)),
        identityRevision: identityById.get(agent.id)?.revision ?? 0,
      };
    }),
  );

  const pairs = new Map<string, { from: string; to: string }>();
  for (const agent of rows) {
    for (const grant of await deps.consultation.listGrantsOf(agent.id)) {
      const from = slugById.get(grant.fromAgentId);
      const to = slugById.get(grant.toAgentId);
      if (from && to) pairs.set(`${from}\u0000${to}`, { from, to });
    }
  }

  return {
    agents,
    capabilities,
    consultations: [...pairs.values()],
    teams,
    teamConsultation: deps.teams?.consultationByTeam === true,
    reservedSlugs: deps.reservedSlugs,
  };
}

const pairKey = (from: string, to: string): string => `${from}\u0000${to}`;

/** The slug of the instance default agent, or null when the instance names none. */
export function instanceDefaultSlug(inventory: WorkforceInventory): string | null {
  return inventory.agents.find((agent) => agent.isInstanceDefault)?.slug ?? null;
}

/**
 * The pairs lead → direct member, of the instance and of a plan, for which the
 * team is the permission to ask (ADR-0387). Empty on a kernel without it. The
 * instance default agent stays on the base modules (ADR-0366) and asks nobody
 * through a team it leads, so its pairs are not in the set.
 */
export function teamConsultationPairs(
  inventory: WorkforceInventory,
  planTeams: readonly { readonly lead: string; readonly members: readonly string[] }[],
): { has(from: string, to: string): boolean } {
  const defaultLead = instanceDefaultSlug(inventory);
  const keys = new Set<string>(
    inventory.teamConsultation
      ? [
          ...(inventory.teams ?? []).filter((team) => team.lead !== defaultLead).map((team) => pairKey(team.lead, team.member)),
          ...planTeams
            .filter((team) => team.lead !== defaultLead)
            .flatMap((team) => team.members.map((member) => pairKey(team.lead, member))),
        ]
      : [],
  );
  return { has: (from, to) => keys.has(pairKey(from, to)) };
}
