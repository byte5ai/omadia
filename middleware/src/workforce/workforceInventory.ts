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

import type { Plugin } from '../api/admin-v1.js';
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
  /** A tool of the plugin declares a write in a connected system. */
  readonly writes: boolean;
  readonly networkOutbound: readonly string[];
}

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
  /** Slugs no agent may take (static routes of the agents router). */
  readonly reservedSlugs: readonly string[];
}

/** The team relation, when the kernel has one. */
export interface WorkforceTeamSource {
  list(): Promise<readonly InventoryTeamMembership[]>;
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

function capabilityOf(plugin: Plugin, status: 'active' | 'inactive' | 'errored'): InventoryCapability {
  return {
    id: plugin.id,
    name: plugin.name,
    description: plugin.description,
    kind: plugin.kind,
    unavailable: status !== 'active',
    writes: Object.values(plugin.tool_side_effects ?? {}).includes('write'),
    networkOutbound: plugin.permissions_summary?.network_outbound ?? [],
  };
}

function listCapabilities(deps: WorkforceInventoryDeps): InventoryCapability[] {
  const plugins = deps.listPlugins().flatMap((plugin) => {
    const status = deps.installedStatus(plugin.id);
    return status !== undefined && isCapabilityPlugin(plugin) ? [capabilityOf(plugin, status)] : [];
  });
  const kernel = kernelCapabilityEntries().map((entry) => ({
    id: entry.id,
    name: entry.name,
    description: '',
    kind: 'kernel',
    unavailable: false,
    writes: false,
    networkOutbound: [],
  }));
  return [...plugins, ...kernel];
}

export async function readWorkforceInventory(deps: WorkforceInventoryDeps): Promise<WorkforceInventory> {
  const rows: readonly AgentRow[] = (await deps.store.listAgents()).filter(
    (agent) => !isPreviewDraftAgentSlug(agent.slug),
  );
  const [grants, principals, identities, teams] = await Promise.all([
    deps.store.listAllAgentPlugins(),
    deps.store.routing.listAvailabilityPrincipals(),
    deps.identities.listAll(),
    deps.teams ? deps.teams.list() : Promise.resolve(null),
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
    capabilities: listCapabilities(deps),
    consultations: [...pairs.values()],
    teams,
    reservedSlugs: deps.reservedSlugs,
  };
}
