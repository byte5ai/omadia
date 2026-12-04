// What a plan would open to everyone through a team, said before a step
// asks for it. A lead reaches its members with the members' own rights
// (ADR-0387), so whatever a member holds beyond the base modules is, under a
// lead everyone may use, reachable by everyone. The kernel refuses such a
// write until the operator confirmed it (ADR-0384 item 5,
// `broad_reach_confirmation_required`); this file names the steps that will
// be asked, from the plan and the inventory alone. It decides nothing: the
// routes do, and a plan confirms only what the operator confirmed
// (`confirmed_reach`).

import type { WorkforceInventory } from './workforceInventory.js';
import { confirmationToken } from './workforcePlanTokens.js';
import type { WorkforcePlan } from './workforcePlan.js';

/** The kernel's names for the three cases (`BroadReachChange`). */
export type WorkforceReachChange = 'team_member' | 'lead_available_to_everyone' | 'member_grant';

/** A member and the capabilities everyone would reach through its lead. */
export interface WorkforceReachExposure {
  readonly member: string;
  readonly capabilities: readonly string[];
}

/** A step the kernel will refuse until the operator confirmed it. */
export interface WorkforceReachNeed {
  /** The id of the step, as the compile writes it. */
  readonly step: string;
  /**
   * What the operator puts into `confirmed_reach` to confirm this step:
   * the step and a digest of exactly this `change`, these `leads` and this
   * `exposed`. Another member, another capability or another lead is
   * another token, so a confirmation never covers more than was shown.
   * Absent where a plan cannot confirm ahead: a grant, whose route may ask
   * for more than a plan can show (`member_grant`).
   */
  readonly token?: string;
  readonly change: WorkforceReachChange;
  /** The leads everyone may use, or will by this step. */
  readonly leads: readonly string[];
  readonly exposed: readonly WorkforceReachExposure[];
}

const NO_NEEDS: readonly WorkforceReachNeed[] = [];

/** The need with its token, where a plan may confirm it ahead. */
function withToken(need: WorkforceReachNeed): WorkforceReachNeed {
  // The grant routes also ask whether an agent then reaches every connected
  // system (#2054), which a plan does not see. One flag answers both, so a
  // plan never sends it for a grant: the client shows what the route says.
  if (need.change === 'member_grant') return need;
  const content = {
    change: need.change,
    leads: [...need.leads].sort(),
    exposed: need.exposed
      .map((entry) => ({ member: entry.member, capabilities: [...entry.capabilities].sort() }))
      .sort((a, b) => (a.member < b.member ? -1 : a.member > b.member ? 1 : 0)),
  };
  return { ...need, token: confirmationToken(need.step, content) };
}

/** Whether the plan carries the operator's confirmation of exactly this need. */
export function isReachConfirmed(plan: WorkforcePlan, need: WorkforceReachNeed): boolean {
  return need.token !== undefined && plan.confirmed_reach.includes(need.token);
}

/**
 * The steps of a plan that open something to everyone through a team, in
 * the order the steps run: grants, then team memberships, then availability.
 * A grant of a package nobody installed is not counted: its step does not
 * run. Empty on a kernel without the confirmation.
 */
export function reachConfirmations(plan: WorkforcePlan, inventory: WorkforceInventory): readonly WorkforceReachNeed[] {
  if (!inventory.teamReachConfirmation || inventory.teams === null) return NO_NEEDS;
  const existing = new Map(inventory.agents.map((agent) => [agent.slug, agent]));
  const notInstalled = new Set(
    inventory.capabilities.filter((capability) => capability.state === 'not_installed').map((capability) => capability.id),
  );
  const added = (slug: string): string[] => {
    const held = new Set(existing.get(slug)?.capabilities ?? []);
    return (plan.agents.find((agent) => agent.slug === slug)?.capabilities ?? []).filter(
      (id) => !held.has(id) && !notInstalled.has(id),
    );
  };
  // What a member holds once the grant steps ran.
  const heldAfter = (slug: string): string[] => [...(existing.get(slug)?.capabilities ?? []), ...added(slug)];
  const forEveryoneToday = (slug: string): boolean => existing.get(slug)?.availableToEveryone === true;
  const storedPairs = inventory.teams;
  const isStored = (lead: string, member: string): boolean =>
    storedPairs.some((pair) => pair.lead === lead && pair.member === member);
  const plannedPairs = plan.teams.flatMap((team) => team.members.map((member) => ({ lead: team.lead, member })));

  // A grant to an agent that already is a member of a lead everyone may use.
  const grants = plan.agents.flatMap((agent): WorkforceReachNeed[] => {
    const leads = storedPairs
      .filter((pair) => pair.member === agent.slug && forEveryoneToday(pair.lead))
      .map((pair) => pair.lead);
    if (leads.length === 0) return [];
    return added(agent.slug).map((id) => ({
      step: `agent.capability:${agent.slug}:${id}`,
      change: 'member_grant' as const,
      leads,
      exposed: [{ member: agent.slug, capabilities: [id] }],
    }));
  });

  // A member that holds something joins a lead everyone may use today.
  const memberships = plannedPairs
    .filter((pair) => !isStored(pair.lead, pair.member) && forEveryoneToday(pair.lead))
    .map((pair) => ({ pair, capabilities: heldAfter(pair.member) }))
    .filter((entry) => entry.capabilities.length > 0)
    .map(
      (entry): WorkforceReachNeed => ({
        step: `team.member:${entry.pair.lead}:${entry.pair.member}`,
        change: 'team_member',
        leads: [entry.pair.lead],
        exposed: [{ member: entry.pair.member, capabilities: entry.capabilities }],
      }),
    );

  // A lead becomes available to everyone, with the members it has by then.
  const availability = plan.agents
    .filter((agent) => agent.available_to_everyone && !forEveryoneToday(agent.slug))
    .flatMap((agent): WorkforceReachNeed[] => {
      const members = [
        ...new Set([...storedPairs, ...plannedPairs].filter((pair) => pair.lead === agent.slug).map((pair) => pair.member)),
      ];
      const exposed = members
        .map((member) => ({ member, capabilities: heldAfter(member) }))
        .filter((entry) => entry.capabilities.length > 0);
      return exposed.length === 0
        ? []
        : [{ step: `agent.availability:${agent.slug}`, change: 'lead_available_to_everyone', leads: [agent.slug], exposed }];
    });

  return [...grants, ...memberships, ...availability].map(withToken);
}
