/**
 * ADR-0387 — whether a lead and one of its members can have a team
 * consultation at all, as far as the two agents themselves decide it. One
 * rule for the consultation broker (which adds what only a turn knows: the
 * person, the room, an unattended run) and for the operator routes that tell
 * the org chart whether the lead can ask its member.
 */

import { archetypeOmits } from '@idaria/orchestrator';

/** Why the team assignment does not let this lead ask this member. */
export const TEAM_CONSULTATION_BLOCKS = [
  /** The instance default agent stays on the base modules (ADR-0366). */
  'lead_is_default_agent',
  'lead_not_active',
  'member_not_active',
  /** A facilitator neither asks nor is asked. */
  'archetype',
] as const;
export type TeamConsultationBlock = (typeof TEAM_CONSULTATION_BLOCKS)[number];

interface StandingAgent {
  readonly slug: string;
  readonly status?: string;
  readonly archetype?: string | null;
}

const isDisabled = (agent: StandingAgent): boolean => agent.status === 'disabled';
const omitsConsultation = (agent: StandingAgent): boolean =>
  archetypeOmits(agent as Parameters<typeof archetypeOmits>[0], 'consultation');

/** The first reason that holds, or `undefined` when the assignment is enough. `member` absent: the lead's side only. */
export function teamConsultationBlock(input: {
  readonly lead: StandingAgent;
  readonly member?: StandingAgent;
  readonly instanceDefaultSlug: string | undefined;
}): TeamConsultationBlock | undefined {
  const { lead, member } = input;
  if (omitsConsultation(lead) || (member !== undefined && omitsConsultation(member))) return 'archetype';
  if (isDisabled(lead)) return 'lead_not_active';
  if (member !== undefined && isDisabled(member)) return 'member_not_active';
  if (input.instanceDefaultSlug !== undefined && input.instanceDefaultSlug === lead.slug) return 'lead_is_default_agent';
  return undefined;
}
