// The check of a workforce plan against the instance (ADR-0385): schema,
// then every reference. Pure: a plan and an inventory in, the normalised
// plan and its issues out. An `error` blocks applying the plan; a `warning`
// is shown and does not.

import { STANDARD_ARCHETYPE } from '@idaria/orchestrator';

import { normalizeAgentArea } from '../agents/agentArea.js';
import { isPreviewDraftAgentSlug } from '../plugins/builder/previewDraftAgents.js';
import { isReachConfirmed, reachConfirmations } from './workforcePlanReach.js';
import { instanceDefaultSlug, teamConsultationPairs, type InventoryAgent, type WorkforceInventory } from './workforceInventory.js';
import {
  schemaIssues,
  WorkforcePlanSchema,
  type WorkforcePlan,
  type WorkforcePlanAgent,
  type WorkforcePlanIssue,
} from './workforcePlan.js';

export interface WorkforcePlanCheck {
  /** `null` when the plan does not read as a plan at all. */
  readonly plan: WorkforcePlan | null;
  readonly issues: readonly WorkforcePlanIssue[];
}

const error = (code: string, path: string, message: string): WorkforcePlanIssue => ({
  severity: 'error',
  code: `workforce.${code}`,
  path,
  message,
});

const warning = (code: string, path: string, message: string): WorkforcePlanIssue => ({
  severity: 'warning',
  code: `workforce.${code}`,
  path,
  message,
});

const unique = <T>(items: readonly T[]): T[] => [...new Set(items)];

/** Duplicate grants, members and pairs say nothing new; keep the first. */
function normalise(plan: WorkforcePlan): WorkforcePlan {
  const seenPairs = new Set<string>();
  return {
    ...plan,
    agents: plan.agents.map((agent) => ({ ...agent, capabilities: unique(agent.capabilities) })),
    teams: plan.teams.map((team) => ({ ...team, members: unique(team.members) })),
    consultations: plan.consultations.filter((pair) => {
      const key = `${pair.from}\u0000${pair.to}`;
      if (seenPairs.has(key)) return false;
      seenPairs.add(key);
      return true;
    }),
  };
}

/** An agent a text may name: of the plan or of the instance. */
interface Colleague {
  readonly slug: string;
  readonly name: string;
}

/** A name shorter than this is too likely an ordinary word ("HR", "IT"). */
const MIN_NAME_LENGTH = 4;

/** The texts of a plan's agent that describe it and are written into its identity. */
function describingTexts(agent: WorkforcePlanAgent): [string, string][] {
  const notes = agent.persona?.custom_notes;
  return (
    [
      ['role', agent.role],
      ['description', agent.description],
      ['instructions', agent.instructions],
      ['persona', typeof notes === 'string' ? notes : undefined],
    ] as [string, string | undefined][]
  ).filter((entry): entry is [string, string] => entry[1] !== undefined);
}

const escapeForPattern = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** `value` as a whole word of `text`, whatever the case. */
function mentions(text: string, value: string): boolean {
  return new RegExp(`(^|[^\\p{L}\\p{N}_-])${escapeForPattern(value)}($|[^\\p{L}\\p{N}_-])`, 'iu').test(text);
}

/**
 * The other agents a text names: by slug, by full name, or by the first word
 * of a name of several words (a first name). A word the agent's own name
 * holds is not somebody else.
 */
function namedColleagues(text: string, self: string, others: readonly Colleague[]): string[] {
  const own = others.find((other) => other.slug === self)?.name.toLowerCase() ?? '';
  return others
    .filter((other) => other.slug !== self)
    .filter((other) => {
      const words = other.name.trim().split(/\s+/);
      const first = words.length > 1 ? words[0] : undefined;
      const candidates = [other.slug, other.name.trim(), ...(first ? [first] : [])].filter(
        (value) => value.length >= MIN_NAME_LENGTH && !own.split(/\s+/).includes(value.toLowerCase()),
      );
      return candidates.some((value) => mentions(text, value));
    })
    .map((other) => other.slug);
}

function agentIssues(
  agent: WorkforcePlanAgent,
  index: number,
  existing: InventoryAgent | undefined,
  inventory: WorkforceInventory,
  others: readonly Colleague[],
): WorkforcePlanIssue[] {
  const at = `agents.${String(index)}`;
  const issues: WorkforcePlanIssue[] = [];
  if (!existing && (inventory.reservedSlugs.includes(agent.slug) || isPreviewDraftAgentSlug(agent.slug))) {
    issues.push(error('slug_reserved', `${at}.slug`, `the slug "${agent.slug}" is reserved`));
  }
  if (existing && existing.archetype !== STANDARD_ARCHETYPE) {
    issues.push(
      error('archetype', `${at}.slug`, `"${agent.slug}" is an agent of archetype "${existing.archetype}"; a plan changes standard agents only`),
    );
  }
  if (!existing && !agent.instructions) {
    issues.push(warning('no_instructions', `${at}.instructions`, `"${agent.slug}" has no instructions; it would answer without a role`));
  }
  if (existing && agent.name !== (existing.identity?.display_name ?? existing.name)) {
    issues.push(warning('rename_ignored', `${at}.name`, `"${agent.slug}" exists; a plan does not rename an agent`));
  }
  // Who belongs to whose team changes without the agent's text changing: an
  // instruction that names colleagues is wrong the day a team changes. The
  // kernel tells an agent its team on every turn.
  for (const [field, text] of describingTexts(agent)) {
    const named = namedColleagues(text, agent.slug, others);
    if (named.length > 0) {
      issues.push(
        warning(
          'text_names_agents',
          `${at}.${field}`,
          `the ${field} of "${agent.slug}" names other agents (${named.join(', ')}); who is in a team changes, and this text would not`,
        ),
      );
    }
  }
  if (agent.area !== undefined) {
    try {
      normalizeAgentArea(agent.area);
    } catch (err) {
      issues.push(error('area', `${at}.area`, err instanceof Error ? err.message : 'invalid area'));
    }
  }
  const held = new Set(existing?.capabilities ?? []);
  const adds = agent.capabilities.filter((id) => !held.has(id));
  if (existing?.isInstanceDefault && adds.length > 0) {
    issues.push(
      error('default_agent_base_only', `${at}.capabilities`, `"${agent.slug}" is the instance's default agent and holds only the base modules (ADR-0366)`),
    );
  }
  // A grant to an agent everyone may use opens that system to everyone,
  // with or without a team. Said here, because a confirmation the kernel
  // asks for a team (ADR-0384) does not cover this case.
  const forEveryone = agent.available_to_everyone || existing?.availableToEveryone === true;
  // The instance default agent is refused any grant above; no second word on it.
  if (forEveryone && adds.length > 0 && !existing?.isInstanceDefault) {
    issues.push(
      warning(
        'grant_to_agent_for_everyone',
        `${at}.capabilities`,
        `everyone may use "${agent.slug}"${existing?.availableToEveryone === true ? '' : ' once this plan is applied'}, and would reach what it is granted here (${adds.join(', ')})`,
      ),
    );
  }
  agent.capabilities.forEach((id, i) => {
    const capability = inventory.capabilities.find((entry) => entry.id === id);
    if (!capability) {
      issues.push(error('unknown_capability', `${at}.capabilities.${String(i)}`, `"${id}" is not a capability this instance has or its store offers`));
    } else if (capability.state === 'not_installed') {
      issues.push(warning('capability_not_installed', `${at}.capabilities.${String(i)}`, `"${id}" is not installed yet; its grant waits until the system is connected`));
    } else if (capability.unavailable) {
      issues.push(warning('capability_unavailable', `${at}.capabilities.${String(i)}`, `"${id}" is installed but not active right now`));
    } else if (capability.state !== 'ready') {
      issues.push(warning('capability_not_connected', `${at}.capabilities.${String(i)}`, `"${id}" is installed but not connected yet (${capability.state})`));
    }
    // What the capability works through has to be connected on the instance;
    // it is not granted to the agent (ADR-0016).
    for (const parent of capability?.requires ?? []) {
      issues.push(
        warning(
          'capability_requires_system',
          `${at}.capabilities.${String(i)}`,
          `"${id}" works through "${parent.id}", which is not connected yet (${parent.state})`,
        ),
      );
    }
  });
  if (agent.template !== undefined) {
    const { capability, id } = agent.template;
    const known = inventory.capabilities.find((entry) => entry.id === capability)?.templates.some((entry) => entry.id === id);
    if (!known || !(agent.capabilities.includes(capability) || held.has(capability))) {
      issues.push(
        warning('unknown_template', `${at}.template`, `"${id}" is no agent template of a capability "${agent.slug}" holds`),
      );
    }
  }
  return issues;
}

/**
 * The first agent that leads itself through the given memberships, if any.
 * An agent may have several leads, so this walks every lead of a member.
 */
function teamCycle(leadsOf: ReadonlyMap<string, ReadonlySet<string>>): string | undefined {
  const above = (start: string): boolean => {
    const seen = new Set<string>();
    const queue = [...(leadsOf.get(start) ?? [])];
    while (queue.length > 0) {
      const current = queue.shift();
      if (current === undefined || seen.has(current)) continue;
      if (current === start) return true;
      seen.add(current);
      queue.push(...(leadsOf.get(current) ?? []));
    }
    return false;
  };
  return [...leadsOf.keys()].find(above);
}

function teamIssues(plan: WorkforcePlan, known: ReadonlyMap<string, string>, inventory: WorkforceInventory): WorkforcePlanIssue[] {
  const issues: WorkforcePlanIssue[] = [];
  if (plan.teams.length > 0 && inventory.teams === null) {
    issues.push(warning('team_relation_unavailable', 'teams', 'this instance has no team relation yet; the team steps are listed but cannot run'));
  }
  // member → its leads, the instance's memberships first, then the plan's.
  const leadsOf = new Map<string, Set<string>>();
  const join = (member: string, lead: string): void => {
    leadsOf.set(member, new Set([...(leadsOf.get(member) ?? []), lead]));
  };
  for (const team of inventory.teams ?? []) join(team.member, team.lead);
  plan.teams.forEach((team, t) => {
    const at = `teams.${String(t)}`;
    if (!known.has(team.lead)) issues.push(error('unknown_agent', `${at}.lead`, `"${team.lead}" is neither in the plan nor an agent of this instance`));
    else if (known.get(team.lead) !== STANDARD_ARCHETYPE) issues.push(error('archetype', `${at}.lead`, `"${team.lead}" is not a standard agent`));
    // ADR-0387, ADR-0366 — the instance default agent stays on the base modules:
    // the team is recorded, but it does not let this lead ask its members.
    if (inventory.teamConsultation && team.lead === instanceDefaultSlug(inventory) && team.members.length > 0) {
      issues.push(
        warning('team_lead_is_default_agent', `${at}.lead`, `"${team.lead}" is the instance default agent: leading a team does not let it ask its members`),
      );
    }
    team.members.forEach((member, m) => {
      const path = `${at}.members.${String(m)}`;
      if (!known.has(member)) {
        issues.push(error('unknown_agent', path, `"${member}" is neither in the plan nor an agent of this instance`));
        return;
      }
      if (known.get(member) !== STANDARD_ARCHETYPE) issues.push(error('archetype', path, `"${member}" is not a standard agent`));
      if (member === team.lead) {
        issues.push(error('team_self', path, `"${member}" cannot be a member of its own team`));
        return;
      }
      // A kernel whose team relation holds one lead per agent refuses the
      // second one, so the plan says so before a step fails. Where an agent
      // may have several leads, another lead is simply one more membership:
      // a plan adds and never takes an agent out of a team it is in.
      const other = [...(leadsOf.get(member) ?? [])].find((lead) => lead !== team.lead);
      if (other !== undefined && !inventory.teamMultipleLeads) {
        issues.push(error('team_two_leads', path, `"${member}" already is a member of the team of "${other}"`));
        return;
      }
      join(member, team.lead);
    });
  });
  const cycle = teamCycle(leadsOf);
  if (cycle !== undefined) {
    issues.push(error('team_cycle', 'teams', `the teams form a cycle through "${cycle}": an agent cannot lead its own lead`));
  }
  return issues;
}

/**
 * ADR-0384 item 5 — what a step would open to everyone through a team, said
 * before the kernel refuses it. A warning, not an error: the operator
 * confirms the step in the preview, and until then it stops when it runs.
 */
function reachIssues(plan: WorkforcePlan, inventory: WorkforceInventory): WorkforcePlanIssue[] {
  return reachConfirmations(plan, inventory)
    .filter((need) => !isReachConfirmed(plan, need))
    .map((need) => {
      const what = need.exposed.map((entry) => `"${entry.member}" (${entry.capabilities.join(', ')})`).join('; ');
      const leads = need.leads.map((lead) => `"${lead}"`).join(', ');
      const path =
        need.change === 'member_grant'
          ? `agents.${String(plan.agents.findIndex((agent) => agent.slug === need.exposed[0]?.member))}.capabilities`
          : need.change === 'team_member'
            ? `teams.${String(plan.teams.findIndex((team) => team.lead === need.leads[0]))}`
            : `agents.${String(plan.agents.findIndex((agent) => agent.slug === need.leads[0]))}.available_to_everyone`;
      return warning(
        'reach_needs_confirmation',
        path,
        `everyone may use ${leads} and would reach through it what ${what} delivers with its own rights; the step waits for your confirmation`,
      );
    });
}

function consultationIssues(plan: WorkforcePlan, known: ReadonlyMap<string, string>, inventory: WorkforceInventory): WorkforcePlanIssue[] {
  const issues: WorkforcePlanIssue[] = [];
  const everyone = new Map<string, boolean>([
    ...inventory.agents.map((agent) => [agent.slug, agent.availableToEveryone] as const),
    ...plan.agents
      .filter((agent) => !inventory.agents.some((existing) => existing.slug === agent.slug))
      .map((agent) => [agent.slug, agent.available_to_everyone] as const),
  ]);
  const capabilitiesOf = (slug: string): Set<string> =>
    new Set([
      ...(inventory.agents.find((agent) => agent.slug === slug)?.capabilities ?? []),
      ...(plan.agents.find((agent) => agent.slug === slug)?.capabilities ?? []),
    ]);
  const byTeam = teamConsultationPairs(inventory, plan.teams);
  plan.consultations.forEach((pair, i) => {
    const at = `consultations.${String(i)}`;
    for (const side of ['from', 'to'] as const) {
      const slug = pair[side];
      if (!known.has(slug)) issues.push(error('unknown_agent', `${at}.${side}`, `"${slug}" is neither in the plan nor an agent of this instance`));
      else if (known.get(slug) !== STANDARD_ARCHETYPE) issues.push(error('archetype', `${at}.${side}`, `"${slug}" is not a standard agent and neither consults nor is consulted`));
    }
    if (pair.from === pair.to) issues.push(error('consult_self', at, `"${pair.from}" cannot consult itself`));
    // ADR-0387 — a lead asks its direct member through the team: no grant is
    // written, the member answers with its own capabilities and need not be
    // available itself, so none of the warnings below applies.
    if (byTeam.has(pair.from, pair.to)) {
      issues.push(warning('consult_covered_by_team', at, `"${pair.from}" leads "${pair.to}": the team already lets it ask, no consultation grant is written`));
      return;
    }
    if (known.has(pair.from) && known.has(pair.to) && pair.from !== pair.to) {
      const held = capabilitiesOf(pair.from);
      const shared = [...capabilitiesOf(pair.to)].filter((id) => held.has(id) && !id.startsWith('kernel:'));
      // ADR-0018 — the consulted agent works with the intersection of both envelopes.
      if (shared.length === 0) {
        issues.push(
          warning('consult_no_shared_capability', at, `"${pair.to}" answers "${pair.from}" without any connected system: a consulted agent uses only capabilities both hold`),
        );
      }
      if (pair.disclosure === 'none') {
        issues.push(warning('consult_discloses_nothing', `${at}.disclosure`, `the grant "${pair.from}" → "${pair.to}" discloses nothing until its disclosure level is raised`));
      }
    }
    // ADR-0382 — a colleague is only offered to people it is available to.
    if (known.has(pair.to) && everyone.get(pair.to) === false) {
      issues.push(
        warning('consult_needs_availability', `${at}.to`, `"${pair.from}" can consult "${pair.to}" only for people "${pair.to}" is available to; it is not available to everyone`),
      );
    }
  });
  return issues;
}

export function checkWorkforcePlan(raw: unknown, inventory: WorkforceInventory): WorkforcePlanCheck {
  const parsed = WorkforcePlanSchema.safeParse(raw);
  if (!parsed.success) return { plan: null, issues: schemaIssues(parsed.error) };
  const plan = normalise(parsed.data);
  const issues: WorkforcePlanIssue[] = [];

  if (plan.agents.length === 0 && plan.teams.length === 0 && plan.consultations.length === 0) {
    issues.push(error('empty', '', 'the plan changes nothing: no agents, teams or consultations'));
  }

  const existingBySlug = new Map(inventory.agents.map((agent) => [agent.slug, agent]));
  // Everybody a text could name: the plan's agents first, then the instance's.
  const colleagues: Colleague[] = [
    ...plan.agents.map((agent) => ({ slug: agent.slug, name: agent.name })),
    ...inventory.agents
      .filter((agent) => !plan.agents.some((planned) => planned.slug === agent.slug))
      .map((agent) => ({ slug: agent.slug, name: agent.identity?.display_name ?? agent.name })),
  ];
  const seen = new Set<string>();
  plan.agents.forEach((agent, index) => {
    if (seen.has(agent.slug)) {
      issues.push(error('slug_twice', `agents.${String(index)}.slug`, `the slug "${agent.slug}" is in the plan twice`));
      return;
    }
    seen.add(agent.slug);
    issues.push(...agentIssues(agent, index, existingBySlug.get(agent.slug), inventory, colleagues));
  });

  // slug → archetype of every agent a relation may name.
  const known = new Map<string, string>([
    ...inventory.agents.map((agent) => [agent.slug, agent.archetype] as const),
    ...plan.agents
      .filter((agent) => !existingBySlug.has(agent.slug))
      .map((agent) => [agent.slug, STANDARD_ARCHETYPE] as const),
  ]);
  issues.push(...teamIssues(plan, known, inventory), ...consultationIssues(plan, known, inventory));
  issues.push(...reachIssues(plan, inventory));
  return { plan, issues };
}

export const hasBlockingIssue = (issues: readonly WorkforcePlanIssue[]): boolean =>
  issues.some((issue) => issue.severity === 'error');
