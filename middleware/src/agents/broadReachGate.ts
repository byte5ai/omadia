import type { AuditActor, AuditEntryInput } from '../auth/adminAuditLog.js';
import {
  computeAgentReach,
  requiresBroadReachConfirmation,
  type AgentReach,
  type ReachGrants,
} from './agentReach.js';
import {
  defaultAgentBaseOnlyRefusal,
  grantsAddedBy,
  grantsHeld,
  type DefaultAgentBaseOnlyBody,
} from './defaultAgentBaseOnly.js';
import {
  loadReachEnvironment,
  loadReachGrants,
  reachDto,
  type ReachPluginRow,
  type ReachSources,
} from './agentReachSources.js';

/**
 * #2054 — spec 2042 §5.7: granting a capability that gives an agent access to
 * every connected system, or designating such an agent as the default agent,
 * needs an explicit operator confirmation and is audited.
 *
 * {@link requireBroadReachConfirmation} is the one check every such write
 * calls BEFORE it writes: the plugin grant routes
 * (`PATCH|PUT /api/v1/operator/agents/:slug/plugins`), the MCP tool grant
 * routes (`PUT /api/v1/operator/mcp-grants`, Agent Builder `tool_grant`
 * edges), the plugin MCP grant (`PUT /plugin-mcp-grants`, checked for every
 * agent holding the plugin), the first-run flow, and the default-agent table
 * (`PUT /api/v1/operator/default-agents`, change `default_agent`). A refusal
 * is HTTP 409
 * with the typed error {@link BROAD_REACH_CONFIRMATION_REQUIRED}; the request
 * passes when it carries `confirmBroadReach: true`. A confirmed change comes
 * back with the admin audit entry the caller records AFTER its write
 * succeeded (`agent.broad_reach_grant` / `agent.broad_reach_default`), so a
 * failed write leaves no row claiming a change that did not happen.
 */
export const BROAD_REACH_CONFIRMATION_REQUIRED = 'broad_reach_confirmation_required';

/**
 * `grant`: a grant change. `default_agent`: the agent becomes a default agent.
 * ADR-0384 — `team_member`: an agent with broad reach joins the team of a lead
 * that is available to everyone. `lead_available_to_everyone`: a lead with
 * such a member becomes available to everyone. Either way everyone then gets
 * what that member delivers with its own rights (ADR-0387).
 */
export type BroadReachChange = 'grant' | 'default_agent' | 'team_member' | 'lead_available_to_everyone';

/** What a grant change adds to the agent's current grants. */
export interface ProposedGrants {
  /** Replaces the agent's `agent_plugins` rows. */
  readonly plugins?: readonly ReachPluginRow[];
  /** MCP tool grants added to the agent's own. Revokes are not modelled: a
   *  revoke never widens a reach, so leaving it out can only over-ask. */
  readonly addMcpToolGrants?: readonly { readonly mcpServerId: string; readonly toolName: string }[];
  /** MCP servers granted to a plugin (`plugin_mcp_grants`): every agent that
   *  holds the plugin reaches them. */
  readonly addPluginMcpGrants?: readonly { readonly pluginId: string; readonly mcpServerId: string }[];
}

export interface BroadReachConfirmationInput {
  readonly sources: ReachSources;
  /** `id` `undefined`: the agent is about to be created (no grants yet); the
   *  caller sets the audit target once it exists. */
  readonly agent: { readonly id: string | undefined; readonly slug: string };
  readonly change: 'grant' | 'default_agent';
  /** The agent's current `agent_plugins` rows. */
  readonly currentPlugins: readonly ReachPluginRow[];
  /** For `grant`: what the change sets. Ignored for `default_agent`. */
  readonly proposed?: ProposedGrants;
  /** The request carried `confirmBroadReach: true`. */
  readonly confirmed: boolean;
  /** Who asks (`auditActorFromRequest(req)`). */
  readonly actor: AuditActor;
  /**
   * ADR-0366 — for `grant`: the agent is the instance default agent; for
   * `default_agent`: the entry is the instance entry. The instance default
   * holds the base modules only, so a change that gives it a grant is refused
   * (409 `default_agent_base_only`), confirmed or not.
   */
  readonly instanceDefault?: boolean;
}

export interface BroadReachRefusalBody {
  readonly error: typeof BROAD_REACH_CONFIRMATION_REQUIRED;
  readonly message: string;
  readonly change: BroadReachChange;
  readonly slug: string;
  readonly reach: ReturnType<typeof reachDto>;
  /** `team_member` / `lead_available_to_everyone`: the lead everyone may use. `slug` is then the member with the broad reach. */
  readonly lead?: string;
  /** …and every member of it whose reach is broad. */
  readonly members?: readonly string[];
}

export type BroadReachConfirmation =
  | {
      readonly ok: true;
      /** Record after the write succeeded; absent when nothing broad happened. */
      readonly audit: AuditEntryInput | undefined;
      readonly before: AgentReach;
      readonly after: AgentReach;
    }
  | {
      readonly ok: false;
      readonly status: 409;
      readonly body: BroadReachRefusalBody | DefaultAgentBaseOnlyBody;
    };

export async function requireBroadReachConfirmation(
  input: BroadReachConfirmationInput,
): Promise<BroadReachConfirmation> {
  const env = await loadReachEnvironment(input.sources);
  const current = await loadReachGrants(input.sources, env, input.agent.id, input.currentPlugins);
  if (input.instanceDefault === true) {
    const widening =
      input.change === 'grant' ? grantsAddedBy(input.currentPlugins, input.proposed) : grantsHeld(current);
    if (widening.length > 0) {
      return {
        ok: false,
        status: 409,
        body: defaultAgentBaseOnlyRefusal(input.agent.slug, widening, input.change),
      };
    }
  }
  const before = computeAgentReach(env, current);
  let after = before;
  if (input.change === 'grant' && input.proposed) {
    // Loaded again for the proposed plugins: their `plugin_mcp_grants` widen
    // the reach too.
    const proposedPlugins = input.proposed.plugins ?? input.currentPlugins;
    const next = input.proposed.plugins
      ? await loadReachGrants(input.sources, env, input.agent.id, proposedPlugins)
      : current;
    after = computeAgentReach(env, withAddedMcpGrants(next, input.proposed));
  }
  const needed =
    input.change === 'grant' ? requiresBroadReachConfirmation(before, after) : after.broad;
  if (needed && !input.confirmed) {
    return { ok: false, status: 409, body: broadReachRefusal(input.agent.slug, after, input.change) };
  }
  const audit: AuditEntryInput | undefined = needed
    ? {
        actor: input.actor,
        action: input.change === 'grant' ? 'agent.broad_reach_grant' : 'agent.broad_reach_default',
        target: `agent:${input.agent.id ?? input.agent.slug}`,
        before: broadReachAuditState(before),
        after: { ...broadReachAuditState(after), slug: input.agent.slug, confirmed: true },
      }
    : undefined;
  return { ok: true, audit, before, after };
}

export interface TeamReachConfirmationInput {
  readonly sources: ReachSources;
  readonly lead: { readonly id: string; readonly slug: string };
  /** The lead is, or by this change becomes, available to everyone. */
  readonly leadForEveryone: boolean;
  /** The members this change exposes through the lead, with their `agent_plugins` rows. */
  readonly members: readonly { readonly id: string; readonly slug: string; readonly plugins: readonly ReachPluginRow[] }[];
  readonly change: 'team_member' | 'lead_available_to_everyone';
  readonly confirmed: boolean;
  readonly actor: AuditActor;
}

export type TeamReachConfirmation =
  | { readonly ok: true; readonly audit: AuditEntryInput | undefined }
  | { readonly ok: false; readonly status: 409; readonly body: BroadReachRefusalBody };

/**
 * ADR-0384 / ADR-0387 — the same confirmation for the team: a lead reaches
 * its members with the members' own rights, so a member with access to every
 * connected system under a lead that everyone may use is that access for
 * everyone. Asked BEFORE the write by `PUT …/team/members/:member` and by
 * `PUT …/availability` of a lead; passes with `confirmBroadReach: true` and
 * hands back the audit entry to record after the write.
 */
export async function requireTeamReachConfirmation(input: TeamReachConfirmationInput): Promise<TeamReachConfirmation> {
  if (!input.leadForEveryone || input.members.length === 0) return { ok: true, audit: undefined };
  const env = await loadReachEnvironment(input.sources);
  const broad: { slug: string; reach: AgentReach }[] = [];
  for (const member of input.members) {
    const reach = computeAgentReach(env, await loadReachGrants(input.sources, env, member.id, member.plugins));
    if (reach.broad) broad.push({ slug: member.slug, reach });
  }
  const first = broad[0];
  if (!first) return { ok: true, audit: undefined };
  const members = broad.map((member) => member.slug);
  if (!input.confirmed) {
    const what =
      input.change === 'team_member'
        ? `agent "${first.slug}" has access to every connected system, and everyone may use its lead "${input.lead.slug}"`
        : `everyone could then use "${input.lead.slug}", whose team member "${first.slug}" has access to every connected system`;
    return {
      ok: false,
      status: 409,
      body: {
        error: BROAD_REACH_CONFIRMATION_REQUIRED,
        message: `${what} (${String(first.reach.connectedSystems)}): everyone would get what the member delivers with its own rights; send { "confirmBroadReach": true } to confirm`,
        change: input.change,
        slug: first.slug,
        reach: reachDto(first.reach),
        lead: input.lead.slug,
        members,
      },
    };
  }
  return {
    ok: true,
    audit: {
      actor: input.actor,
      action: 'agent.broad_reach_team',
      target: `agent:${input.lead.id}`,
      before: null,
      after: { lead: input.lead.slug, members, change: input.change, confirmed: true },
    },
  };
}

/** `current` with one row set (added or replaced), for a single toggle. */
export function withPluginRow(
  current: readonly ReachPluginRow[],
  row: ReachPluginRow,
): ReachPluginRow[] {
  return [...current.filter((r) => r.pluginId !== row.pluginId), row];
}

function withAddedMcpGrants(grants: ReachGrants, proposed: ProposedGrants): ReachGrants {
  const tools = proposed.addMcpToolGrants ?? [];
  const pluginServers = proposed.addPluginMcpGrants ?? [];
  return {
    ...grants,
    mcpToolGrants: [...grants.mcpToolGrants, ...tools],
    pluginMcpGrants: [...grants.pluginMcpGrants, ...pluginServers],
  };
}

function broadReachRefusal(
  slug: string,
  reach: AgentReach,
  change: 'grant' | 'default_agent',
): BroadReachRefusalBody {
  const what =
    change === 'grant'
      ? `this grant gives agent "${slug}" access to every connected system`
      : `agent "${slug}" has access to every connected system and would become a default agent`;
  return {
    error: BROAD_REACH_CONFIRMATION_REQUIRED,
    message: `${what} (${String(reach.connectedSystems)}); send { "confirmBroadReach": true } to confirm`,
    change,
    slug,
    reach: reachDto(reach),
  };
}

function broadReachAuditState(reach: AgentReach): {
  systems: string[];
  connected_systems: number;
  broad: boolean;
} {
  return {
    systems: reach.systems.map((s) => s.key),
    connected_systems: reach.connectedSystems,
    broad: reach.broad,
  };
}
