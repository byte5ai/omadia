/**
 * ADR-0384 — the team of one agent as the operator routes list it: the slug
 * of its lead and the slugs of its members. For the org chart only.
 */

import type { TeamEdge } from './agentTeamStore.js';

export interface AgentTeamView {
  readonly lead: string | null;
  readonly members: readonly string[];
}

export const NO_TEAM: AgentTeamView = { lead: null, members: [] };

/** `slugOf` answers for live agents only; an edge to anyone else is left out. */
export function teamViewOf(
  agentId: string,
  edges: readonly TeamEdge[],
  slugOf: (agentId: string) => string | undefined,
): AgentTeamView {
  const leadEdge = edges.find((edge) => edge.memberAgentId === agentId);
  const members = edges
    .filter((edge) => edge.leadAgentId === agentId)
    .map((edge) => slugOf(edge.memberAgentId))
    .filter((slug): slug is string => slug !== undefined)
    .sort((a, b) => a.localeCompare(b));
  return { lead: (leadEdge ? slugOf(leadEdge.leadAgentId) : undefined) ?? null, members };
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
