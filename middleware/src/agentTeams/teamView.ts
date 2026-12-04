/**
 * ADR-0384 — the team of one agent as the operator routes list it: the slugs
 * of its leads and the slugs of its members. For the org chart only.
 */

import type { TeamEdge } from './agentTeamStore.js';

export interface AgentTeamView {
  /** The first lead (the oldest edge), for readers that draw one line; `null` = no lead. */
  readonly lead: string | null;
  /** Every lead, oldest edge first, then by slug. An agent may have several. */
  readonly leads: readonly string[];
  readonly members: readonly string[];
}

export const NO_TEAM: AgentTeamView = { lead: null, leads: [], members: [] };

/** `slugOf` answers for live agents only; an edge to anyone else is left out. */
export function teamViewOf(
  agentId: string,
  edges: readonly TeamEdge[],
  slugOf: (agentId: string) => string | undefined,
): AgentTeamView {
  const leads = edges
    .filter((edge) => edge.memberAgentId === agentId)
    .map((edge) => ({ at: edge.createdAt.getTime(), slug: slugOf(edge.leadAgentId) }))
    .filter((lead): lead is { at: number; slug: string } => lead.slug !== undefined)
    .sort((a, b) => a.at - b.at || a.slug.localeCompare(b.slug))
    .map((lead) => lead.slug);
  const members = edges
    .filter((edge) => edge.leadAgentId === agentId)
    .map((edge) => slugOf(edge.memberAgentId))
    .filter((slug): slug is string => slug !== undefined)
    .sort((a, b) => a.localeCompare(b));
  return { lead: leads[0] ?? null, leads, members };
}

export interface TeamPair {
  readonly lead: string;
  readonly member: string;
}

/** Every team edge as slugs, in the order of `edges`; an edge to an agent `slugOf` does not know is left out. */
export function teamPairsOf(edges: readonly TeamEdge[], slugOf: (agentId: string) => string | undefined): readonly TeamPair[] {
  const pairs: TeamPair[] = [];
  for (const edge of edges) {
    const lead = slugOf(edge.leadAgentId);
    const member = slugOf(edge.memberAgentId);
    if (lead !== undefined && member !== undefined) pairs.push({ lead, member });
  }
  return pairs;
}
