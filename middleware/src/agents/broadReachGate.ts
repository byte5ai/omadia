import { createHash } from 'node:crypto';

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
 * passes when it carries `confirmBroadReach: true`. That one flag confirms
 * every check the request meets, so the refusal names every one of them
 * (`changes`): a confirmation never covers something the operator was not
 * shown. A confirmed change comes
 * back with the admin audit entry the caller records AFTER its write
 * succeeded (`agent.broad_reach_grant` / `agent.broad_reach_default`), so a
 * failed write leaves no row claiming a change that did not happen.
 */
export const BROAD_REACH_CONFIRMATION_REQUIRED = 'broad_reach_confirmation_required';

/**
 * `grant`: a grant change. `default_agent`: the agent becomes a default agent.
 * ADR-0384 — `team_member`: an agent that holds anything beyond the base
 * modules joins the team of a lead that is available to everyone.
 * `lead_available_to_everyone`: a lead with such a member becomes available
 * to everyone. `member_grant`: a member of such a lead is granted something.
 * In each case everyone then gets what the member delivers with its own
 * rights (ADR-0387), whether or not that is every connected system.
 */
export type BroadReachChange =
  | 'grant'
  | 'default_agent'
  | 'team_member'
  | 'lead_available_to_everyone'
  /** A grant to an agent that is a team member of a lead everyone may use. */
  | 'member_grant';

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
  /**
   * ADR-0388 — the `confirmToken` of the refusal the operator was shown, sent
   * back with the confirmation. When it no longer matches what applies now,
   * the confirmation is for something else: refused again, with the checks as
   * they are. Absent: an older client; the confirmation covers the current
   * checks unseen.
   */
  readonly confirmToken?: string | undefined;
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
  /** `team_member` / `lead_available_to_everyone`: the lead everyone may use. `slug` is then the first member it exposes. */
  readonly lead?: string;
  /** …and every member of it that holds something beyond the base modules. */
  readonly members?: readonly string[];
  /** `member_grant`: the leads of `slug` that everyone may use. */
  readonly leads?: readonly string[];
  /**
   * What everyone would reach through the lead: per member the grants beyond
   * the base modules (`plugin:<id>`, `mcp:<server>/<tool>`; for
   * `member_grant` the grants this change adds) and the systems they open.
   */
  readonly exposed?: readonly TeamExposure[];
  /**
   * EVERY check this request meets, the first being the fields above. One
   * `confirmBroadReach: true` confirms all of them, which is why all of them
   * are named. Always present.
   */
  readonly changes: readonly BroadReachCheck[];
  /**
   * ADR-0388 — a digest of `changes`. Sent back as `confirmToken` with
   * `confirmBroadReach: true`, it ties the confirmation to exactly these
   * checks. A comparison of content, not a credential: opaque to clients.
   */
  readonly confirmToken: string;
  /** The confirmation carried a token for other checks than apply now; these are the current ones. */
  readonly staleConfirmation?: true;
}

/**
 * One check that needs the operator's confirmation. A request can meet more
 * than one (a grant that makes an agent's reach broad AND reaches everyone
 * through its lead); the refusal lists every one of them in `changes`, so a
 * confirmation never covers a check the operator was not shown.
 */
export type BroadReachCheck = Omit<BroadReachRefusalBody, 'error' | 'changes' | 'confirmToken' | 'staleConfirmation'>;

export interface TeamExposure {
  readonly member: string;
  readonly grants: readonly string[];
  readonly systems: readonly { readonly key: string; readonly name: string }[];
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
  // ADR-0384 — a grant to a member of a lead everyone may use: everyone gets
  // it through the lead. Asked for whatever the grant is, broad or not, so
  // the confirmation of `team_member` cannot be avoided by granting later.
  const added = input.change === 'grant' ? teamRelevantGrantsAddedBy(input.currentPlugins, input.proposed) : [];
  const leads =
    added.length > 0 && input.agent.id !== undefined
      ? ((await input.sources.leadsForEveryone?.(input.agent.id)) ?? [])
      : [];
  // Both are worked out before anything is answered: the one flag confirms
  // every check, so the refusal has to show every check.
  const checks: BroadReachCheck[] = [];
  if (needed) checks.push(broadReachCheck(input.agent.slug, after, input.change));
  if (leads.length > 0) {
    checks.push({
      message: `agent "${input.agent.slug}" is in the team of ${leads.map((l) => `"${l}"`).join(', ')}, which everyone may use: everyone would get what this grant gives it (${added.join(', ')}); send { "confirmBroadReach": true, "confirmToken": "<confirmToken of this answer>" } back to confirm what is listed here`,
      change: 'member_grant',
      slug: input.agent.slug,
      reach: reachDto(after),
      leads,
      exposed: [{ member: input.agent.slug, grants: added, systems: systemsOpenedBy(before, after) }],
    });
  }
  const unconfirmed = unconfirmedRefusal(checks, input.confirmed, input.confirmToken);
  if (unconfirmed) return { ok: false, status: 409, body: unconfirmed };
  const confirmedChanges = checks.map((check) => check.change);
  const throughLeads = leads.length > 0 ? { through_leads: leads, grants: added } : {};
  const audit: AuditEntryInput | undefined = needed
    ? {
        actor: input.actor,
        action: input.change === 'grant' ? 'agent.broad_reach_grant' : 'agent.broad_reach_default',
        target: `agent:${input.agent.id ?? input.agent.slug}`,
        before: broadReachAuditState(before),
        after: {
          ...broadReachAuditState(after),
          slug: input.agent.slug,
          confirmed: true,
          changes: confirmedChanges,
          ...throughLeads,
        },
      }
    : leads.length > 0
      ? {
          actor: input.actor,
          action: 'agent.broad_reach_team',
          target: `agent:${input.agent.id ?? input.agent.slug}`,
          before: null,
          after: {
            member: input.agent.slug,
            leads,
            grants: added,
            change: 'member_grant',
            changes: confirmedChanges,
            confirmed: true,
          },
        }
      : undefined;
  return { ok: true, audit, before, after };
}

/** The 409 body: the first check flat (what older clients read), all of them in `changes`, and their token. */
export function refusalOf(checks: readonly BroadReachCheck[], stale = false): BroadReachRefusalBody {
  const first = checks[0];
  if (!first) throw new Error('broad reach gate: a refusal needs a check');
  return {
    error: BROAD_REACH_CONFIRMATION_REQUIRED,
    ...first,
    changes: checks,
    confirmToken: confirmTokenOf(checks),
    ...(stale ? { staleConfirmation: true as const } : {}),
  };
}

/**
 * ADR-0388 — the refusal for checks that are not confirmed, or `undefined`
 * when the request may go on: nothing applies, or the operator confirmed and
 * (when a token came back) confirmed exactly what applies now.
 */
export function unconfirmedRefusal(
  checks: readonly BroadReachCheck[],
  confirmed: boolean,
  confirmToken: string | undefined,
): BroadReachRefusalBody | undefined {
  if (checks.length === 0) return undefined;
  if (!confirmed) return refusalOf(checks);
  if (confirmToken !== undefined && confirmToken !== confirmTokenOf(checks)) return refusalOf(checks, true);
  return undefined;
}

/**
 * ADR-0388 — the digest of a set of checks: what would become reachable, for
 * whom, through whom. Canonical: the checks and every list in them are
 * sorted, so the order a route found them in does not matter. The prose
 * (`message`) and the display names are left out; they are not what is
 * confirmed. No secret: whoever can read the refusal can compute it.
 */
export function confirmTokenOf(checks: readonly BroadReachCheck[]): string {
  const sorted = (values: readonly string[] | undefined): string[] => [...(values ?? [])].sort();
  const canonical = checks
    .map((check) => ({
      change: check.change,
      slug: check.slug,
      lead: check.lead ?? null,
      leads: sorted(check.leads),
      members: sorted(check.members),
      broad: check.reach.broad,
      systems: sorted(check.reach.systems.map((system) => system.key)),
      exposed: [...(check.exposed ?? [])]
        .map((entry) => ({
          member: entry.member,
          grants: sorted(entry.grants),
          systems: sorted(entry.systems.map((system) => system.key)),
        }))
        .sort((a, b) => a.member.localeCompare(b.member)),
    }))
    .map((check) => JSON.stringify(check))
    .sort();
  return `brc1:${createHash('sha256').update(canonical.join('\n')).digest('hex')}`;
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
  /** ADR-0388 — see {@link BroadReachConfirmationInput.confirmToken}. */
  readonly confirmToken?: string | undefined;
  readonly actor: AuditActor;
}

export type TeamReachConfirmation =
  | { readonly ok: true; readonly audit: AuditEntryInput | undefined }
  | { readonly ok: false; readonly status: 409; readonly body: BroadReachRefusalBody };

/**
 * ADR-0384 / ADR-0387 — the same confirmation for the team: a lead reaches
 * its members with the members' own rights, so whatever a member holds beyond
 * the base modules is, under a lead that everyone may use, reachable by
 * everyone. Asked BEFORE the write by `PUT …/team/members/:member` and by
 * `PUT …/availability` of a lead; passes with `confirmBroadReach: true` and
 * hands back the audit entry to record after the write.
 */
export async function requireTeamReachConfirmation(input: TeamReachConfirmationInput): Promise<TeamReachConfirmation> {
  if (!input.leadForEveryone || input.members.length === 0) return { ok: true, audit: undefined };
  const env = await loadReachEnvironment(input.sources);
  const exposed: TeamExposure[] = [];
  let firstReach: AgentReach | undefined;
  for (const member of input.members) {
    const grants = await loadReachGrants(input.sources, env, member.id, member.plugins);
    // Anything beyond the base modules: that is what the lead opens to everyone.
    const held = grantsHeld(grants);
    if (held.length === 0) continue;
    const reach = computeAgentReach(env, grants);
    firstReach ??= reach;
    exposed.push({ member: member.slug, grants: held, systems: reach.systems.map((s) => ({ key: s.key, name: s.name })) });
  }
  const first = exposed[0];
  if (!first || !firstReach) return { ok: true, audit: undefined };
  const members = exposed.map((entry) => entry.member);
  const what =
    input.change === 'team_member'
      ? `everyone may use "${input.lead.slug}", and would get what its new team member "${first.member}" delivers with its own rights`
      : `everyone could then use "${input.lead.slug}", and would get what its team member "${first.member}" delivers with its own rights`;
  const unconfirmed = unconfirmedRefusal(
    [
      {
        message: `${what} (${first.grants.join(', ')}); send { "confirmBroadReach": true, "confirmToken": "<confirmToken of this answer>" } back to confirm what is listed here`,
        change: input.change,
        slug: first.member,
        reach: reachDto(firstReach),
        lead: input.lead.slug,
        members,
        exposed,
      },
    ],
    input.confirmed,
    input.confirmToken,
  );
  if (unconfirmed) return { ok: false, status: 409, body: unconfirmed };
  return {
    ok: true,
    audit: {
      actor: input.actor,
      action: 'agent.broad_reach_team',
      target: `agent:${input.lead.id}`,
      before: null,
      after: {
        lead: input.lead.slug,
        members,
        grants: Object.fromEntries(exposed.map((entry) => [entry.member, entry.grants])),
        change: input.change,
        changes: [input.change],
        confirmed: true,
      },
    },
  };
}

/** The grants a change adds, including MCP servers granted to a plugin the agent holds. */
function teamRelevantGrantsAddedBy(
  currentPlugins: readonly ReachPluginRow[],
  proposed: ProposedGrants | undefined,
): string[] {
  const viaPlugin = (proposed?.addPluginMcpGrants ?? []).map((g) => `plugin-mcp:${g.pluginId}/${g.mcpServerId}`);
  return [...grantsAddedBy(currentPlugins, proposed), ...viaPlugin];
}

/** The systems `after` reaches and `before` did not. */
function systemsOpenedBy(before: AgentReach, after: AgentReach): { key: string; name: string }[] {
  const had = new Set(before.systems.map((s) => s.key));
  return after.systems.filter((s) => !had.has(s.key)).map((s) => ({ key: s.key, name: s.name }));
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

function broadReachCheck(slug: string, reach: AgentReach, change: 'grant' | 'default_agent'): BroadReachCheck {
  const what =
    change === 'grant'
      ? `this grant gives agent "${slug}" access to every connected system`
      : `agent "${slug}" has access to every connected system and would become a default agent`;
  return {
    message: `${what} (${String(reach.connectedSystems)}); send { "confirmBroadReach": true, "confirmToken": "<confirmToken of this answer>" } back to confirm what is listed here`,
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
