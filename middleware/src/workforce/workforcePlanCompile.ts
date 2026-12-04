// A checked workforce plan, compiled into calls of the existing operator
// routes (ADR-0385). The compile is a diff against the instance: what
// already holds yields no step, so compiling the same plan again after some
// steps ran lists only the rest. The kernel runs none of these calls; the
// operator's client makes them, and each route checks and audits its own.

import { isDeepStrictEqual } from 'node:util';

import { isReachConfirmed, reachConfirmations, type WorkforceReachNeed } from './workforcePlanReach.js';
import { confirmationToken } from './workforcePlanTokens.js';
import { teamConsultationPairs, type InventoryAgent, type InventoryIdentity, type WorkforceInventory } from './workforceInventory.js';
import {
  WORKFORCE_IDENTITY_FIELDS,
  type WorkforceConfirmableChange,
  type WorkforceIdentityField,
  type WorkforcePlan,
  type WorkforcePlanAgent,
} from './workforcePlan.js';

export type WorkforceStepKind =
  | 'agent.create'
  | 'agent.identity'
  | 'agent.area'
  | 'agent.capability'
  | 'consultation.switch'
  | 'consultation.grant'
  | 'team.member'
  | 'agent.availability';

export interface WorkforceStepRequest {
  readonly method: 'POST' | 'PUT' | 'PATCH';
  /** A kernel path, e.g. `/api/v1/operator/agents`. */
  readonly path: string;
  readonly body: Record<string, unknown>;
}

export interface WorkforceStep {
  /** Stable for a plan: the kind, the agent and what it is about. */
  readonly id: string;
  readonly kind: WorkforceStepKind;
  /** The agent the step changes. */
  readonly agent: string;
  /** The capability, or the other agent of a relation. */
  readonly subject?: string;
  /** `null`: this instance cannot run the step (see `unavailable`). */
  readonly request: WorkforceStepRequest | null;
  /** `system_not_installed`: the grant waits until the operator connected the system. */
  readonly unavailable?: 'team_relation' | 'system_not_installed';
  /** An identity step of an existing agent: the fields it changes. */
  readonly changes?: readonly string[];
  /**
   * The kernel will refuse this step until the operator confirmed what it
   * opens to everyone through a team. `confirmed`: the plan carries the
   * confirmation and the request says `confirmBroadReach`.
   */
  readonly confirmation?: Omit<WorkforceReachNeed, 'step'> & { readonly confirmed: boolean };
}

/** How a team membership is written, when the kernel has the relation. */
export type WorkforceTeamRequest = (lead: string, member: string) => WorkforceStepRequest;

export interface WorkforceCompileOptions {
  readonly teamRequest?: WorkforceTeamRequest;
}

const AGENTS = '/api/v1/operator/agents';
const agentPath = (slug: string, rest = ''): string => `${AGENTS}/${encodeURIComponent(slug)}${rest}`;

/**
 * The team route of the workforce's team relation (its own ADR):
 * `PUT /api/v1/operator/agents/:lead/team/members/:member`, idempotent.
 * Passed as `teamRequest` once the kernel has the relation.
 */
export const teamMemberRequest: WorkforceTeamRequest = (lead, member) => ({
  method: 'PUT',
  path: agentPath(lead, `/team/members/${encodeURIComponent(member)}`),
  body: {},
});


const EMPTY_IDENTITY: InventoryIdentity = {
  display_name: null,
  short_description: null,
  long_description: null,
  instructions: null,
  accent_color: null,
  verbosity: null,
  language: null,
  persona: null,
  quality: null,
};

/** The identity the plan asks for: the stored one with the plan's fields over it. */
function plannedIdentity(agent: WorkforcePlanAgent, stored: InventoryIdentity): InventoryIdentity {
  return {
    ...stored,
    ...(agent.role !== undefined ? { short_description: agent.role } : {}),
    ...(agent.description !== undefined ? { long_description: agent.description } : {}),
    ...(agent.instructions !== undefined ? { instructions: agent.instructions } : {}),
    ...(agent.language !== undefined ? { language: agent.language } : {}),
    ...(agent.persona !== undefined ? { persona: mergedPersona(agent.persona, stored.persona, agent.replace_persona_notes) } : {}),
  };
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const NOTES_KEY = 'custom_notes';
const MAX_PERSONA_NOTES = 2000;
const notesOf = (persona: Record<string, unknown> | null): string => {
  const notes = persona?.[NOTES_KEY];
  return typeof notes === 'string' ? notes.trim() : '';
};

/**
 * A plan's note over a stored one: the stored note stays and the plan's is
 * added to it. A plan's note that already holds the stored one is taken as
 * it is. What does not fit behind the stored note is cut, never the stored
 * note itself.
 */
function addedNotes(stored: string, planned: string): string {
  if (stored === '' || planned.includes(stored)) return planned;
  if (planned === '' || stored.includes(planned)) return stored;
  const room = MAX_PERSONA_NOTES - stored.length - 1;
  return room > 0 ? `${stored}\n${planned.slice(0, room)}` : stored;
}

/**
 * A plan's persona over a stored one: the sliders the plan states win, every
 * other slider stays, and the plan's note is added to the stored note. A
 * plan that says "more formal" must not cost an agent the rest of its
 * character. A plan that asks to replace the note (`replaceNotes`) leaves it
 * alone here: that is `replacedNotes`, confirmed on its own. A new agent has
 * no stored persona and gets the plan's as it is.
 */
function mergedPersona(
  planned: Record<string, unknown>,
  stored: Record<string, unknown> | null,
  replaceNotes: boolean,
): Record<string, unknown> {
  if (stored === null) return planned;
  const axes = {
    ...(isPlainObject(stored['axes']) ? stored['axes'] : {}),
    ...(isPlainObject(planned['axes']) ? planned['axes'] : {}),
  };
  const before = notesOf(stored);
  const notes = replaceNotes && before !== '' ? before : addedNotes(before, notesOf(planned));
  const { [NOTES_KEY]: _plannedNotes, ...rest } = planned;
  return {
    ...stored,
    ...rest,
    ...(Object.keys(axes).length > 0 ? { axes } : {}),
    ...(notes !== '' ? { [NOTES_KEY]: notes } : {}),
  };
}

/**
 * The note a plan wants in place of a stored one, or null: only when the
 * plan asks to replace, the agent has a note today and the plan's differs.
 */
function replacedNotes(agent: WorkforcePlanAgent, stored: InventoryIdentity): string | null {
  if (!agent.replace_persona_notes || agent.persona === undefined) return null;
  const before = notesOf(stored.persona);
  const after = notesOf(agent.persona);
  return before !== '' && after !== before ? after : null;
}

/** A persona with its note replaced; an empty note drops it. */
function withNotes(persona: Record<string, unknown> | null, notes: string): Record<string, unknown> {
  const { [NOTES_KEY]: _old, ...rest } = persona ?? {};
  return notes === '' ? rest : { ...rest, [NOTES_KEY]: notes };
}

/** Only what differs between two personas: the changed sliders, and the notes when they change. */
function personaChange(before: unknown, after: unknown): { before: unknown; after: unknown } {
  if (!isPlainObject(before) || !isPlainObject(after)) return { before, after };
  const beforeAxes = isPlainObject(before['axes']) ? before['axes'] : {};
  const afterAxes = isPlainObject(after['axes']) ? after['axes'] : {};
  const changed = Object.keys(afterAxes).filter((axis) => afterAxes[axis] !== beforeAxes[axis]);
  const side = (persona: Record<string, unknown>, axes: Record<string, unknown>): Record<string, unknown> => ({
    ...Object.fromEntries(
      Object.keys(persona)
        .filter((key) => key !== 'axes' && !isDeepStrictEqual(before[key], after[key]))
        .map((key) => [key, persona[key]]),
    ),
    ...(changed.length > 0 ? { axes: Object.fromEntries(changed.filter((axis) => axis in axes).map((axis) => [axis, axes[axis]])) } : {}),
  });
  return { before: side(before, beforeAxes), after: side(after, afterAxes) };
}

/** A change a plan proposes to the identity of an agent that exists. */
export interface WorkforceIdentityProposal {
  readonly agent: string;
  /** `persona_notes`: the free note of the persona is replaced, not added to. */
  readonly field: WorkforceConfirmableChange;
  readonly before: unknown;
  readonly after: unknown;
  /**
   * What the operator puts into `agents[].confirmed_changes` to confirm
   * this change: the field and a digest of exactly the value shown as
   * `after`. Another value is another token.
   */
  readonly token: string;
  /** The operator confirmed it; only then it is part of a step. */
  readonly confirmed: boolean;
}

/** The token of a change to one identity field: the field and what would be written. */
const changeToken = (field: WorkforceConfirmableChange, value: unknown): string => confirmationToken(field, value);

/** Whether the operator confirmed exactly this value for this field. */
const isChangeConfirmed = (agent: WorkforcePlanAgent, field: WorkforceConfirmableChange, value: unknown): boolean =>
  agent.confirmed_changes.includes(changeToken(field, value));

const proposedFields = (planned: InventoryIdentity, stored: InventoryIdentity): WorkforceIdentityField[] =>
  WORKFORCE_IDENTITY_FIELDS.filter((field) => !isDeepStrictEqual(planned[field], stored[field]));

/**
 * The proposed fields that hold a value today. Filling an empty field
 * overwrites nothing and needs no confirmation: that is also how a run that
 * stopped after "create agent" continues.
 */
const overwrittenFields = (planned: InventoryIdentity, stored: InventoryIdentity): WorkforceIdentityField[] =>
  proposedFields(planned, stored).filter((field) => stored[field] !== null);

/**
 * What a plan would overwrite on agents that exist, field by field. A field
 * the plan states with the stored value is no proposal. Nothing here is
 * written until the operator confirmed the field (`confirmed_changes`).
 */
export function identityProposals(plan: WorkforcePlan, inventory: WorkforceInventory): WorkforceIdentityProposal[] {
  return plan.agents.flatMap((agent) => {
    const existing = inventory.agents.find((entry) => entry.slug === agent.slug);
    if (!existing) return [];
    const stored = existing.identity ?? EMPTY_IDENTITY;
    const planned = plannedIdentity(agent, stored);
    const fields: WorkforceIdentityProposal[] = overwrittenFields(planned, stored).map((field) => ({
      agent: agent.slug,
      field,
      // A persona shows what changes in it, not the sliders that stay.
      ...(field === 'persona' ? personaChange(stored.persona, planned.persona) : { before: stored[field], after: planned[field] }),
      // Bound to the whole value that would be written, also where the
      // preview shows only what changes in it.
      token: changeToken(field, planned[field]),
      confirmed: isChangeConfirmed(agent, field, planned[field]),
    }));
    const notes = replacedNotes(agent, stored);
    return notes === null
      ? fields
      : [
          ...fields,
          {
            agent: agent.slug,
            field: 'persona_notes' as const,
            before: notesOf(stored.persona),
            after: notes,
            token: changeToken('persona_notes', notes),
            confirmed: isChangeConfirmed(agent, 'persona_notes', notes),
          },
        ];
  });
}

function agentSteps(
  agent: WorkforcePlanAgent,
  existing: InventoryAgent | undefined,
  notInstalled: ReadonlySet<string>,
): WorkforceStep[] {
  const steps: WorkforceStep[] = [];
  const stored = existing?.identity ?? EMPTY_IDENTITY;
  const planned = plannedIdentity(agent, stored);
  // A new agent gets everything the plan states. An agent that exists keeps
  // every stored value the operator did not confirm to overwrite: a plan
  // never replaces an identity on its own, whatever a model wrote into it.
  // Replacing the note of a persona is confirmed apart from its sliders.
  const replacement = existing ? replacedNotes(agent, stored) : null;
  const notes = replacement !== null && isChangeConfirmed(agent, 'persona_notes', replacement) ? replacement : null;
  const confirmed = existing
    ? proposedFields(planned, stored).filter((field) => stored[field] === null || isChangeConfirmed(agent, field, planned[field]))
    : (Object.keys(planned) as (keyof InventoryIdentity)[]).filter((field) => !isDeepStrictEqual(planned[field], stored[field]));
  const changes = notes !== null && !confirmed.includes('persona') ? [...confirmed, 'persona' as const] : confirmed;
  // The identity route replaces the whole document, so the step states it in
  // full. For an existing agent it names the revision it was read at
  // (ADR-0216): an identity someone edited since is a 409, not overwritten.
  if (changes.length > 0) {
    const fields: InventoryIdentity = {
      ...stored,
      ...Object.fromEntries(confirmed.map((field) => [field, planned[field]])),
    };
    const identity: InventoryIdentity = notes === null ? fields : { ...fields, persona: withNotes(fields.persona, notes) };
    steps.push({
      id: `agent.identity:${agent.slug}`,
      kind: 'agent.identity',
      agent: agent.slug,
      request: {
        method: 'PUT',
        path: agentPath(agent.slug, '/identity'),
        body: { ...identity, ...(existing ? { expected_revision: existing.identityRevision } : {}) },
      },
      ...(existing ? { changes } : {}),
    });
  }
  if (existing && agent.area !== undefined && agent.area !== existing.area) {
    steps.push({
      id: `agent.area:${agent.slug}`,
      kind: 'agent.area',
      agent: agent.slug,
      request: { method: 'PUT', path: agentPath(agent.slug, '/area'), body: { area: agent.area } },
    });
  }
  const held = new Set(existing?.capabilities ?? []);
  for (const id of agent.capabilities.filter((capability) => !held.has(capability))) {
    steps.push({
      id: `agent.capability:${agent.slug}:${id}`,
      kind: 'agent.capability',
      agent: agent.slug,
      subject: id,
      ...(notInstalled.has(id)
        ? { request: null, unavailable: 'system_not_installed' as const }
        : { request: { method: 'PATCH' as const, path: agentPath(agent.slug, '/plugins'), body: { id, enabled: true } } }),
    });
  }
  return steps;
}

function createStep(agent: WorkforcePlanAgent): WorkforceStep {
  return {
    id: `agent.create:${agent.slug}`,
    kind: 'agent.create',
    agent: agent.slug,
    request: {
      method: 'POST',
      path: AGENTS,
      body: {
        slug: agent.slug,
        name: agent.name,
        ...(agent.role !== undefined ? { description: agent.role } : {}),
        ...(agent.area !== undefined ? { area: agent.area } : {}),
      },
    },
  };
}

const notInstalledIds = (inventory: WorkforceInventory): ReadonlySet<string> =>
  new Set(inventory.capabilities.filter((capability) => capability.state === 'not_installed').map((capability) => capability.id));

function consultationSteps(plan: WorkforcePlan, inventory: WorkforceInventory): WorkforceStep[] {
  const existing = new Map(inventory.agents.map((agent) => [agent.slug, agent]));
  const granted = new Set(inventory.consultations.map((pair) => `${pair.from}\u0000${pair.to}`));
  // ADR-0387 — a team edge is the permission: a pair lead → direct member
  // needs no switch and no grant, so the plan writes neither for it.
  const byTeam = teamConsultationPairs(inventory, plan.teams);
  const explicit = plan.consultations.filter((pair) => !byTeam.has(pair.from, pair.to));
  const missing = explicit.filter((pair) => !granted.has(`${pair.from}\u0000${pair.to}`));

  // One switch step per agent, naming only the switches that are off.
  const involved = [...new Set(explicit.flatMap((pair) => [pair.from, pair.to]))];
  const switches = involved.flatMap((slug): WorkforceStep[] => {
    const agent = existing.get(slug);
    const body = {
      ...(explicit.some((pair) => pair.from === slug) && !agent?.mayConsult ? { mayConsult: true } : {}),
      ...(explicit.some((pair) => pair.to === slug) && !agent?.consultable ? { consultable: true } : {}),
    };
    if (Object.keys(body).length === 0) return [];
    return [
      {
        id: `consultation.switch:${slug}`,
        kind: 'consultation.switch',
        agent: slug,
        request: { method: 'PUT', path: agentPath(slug, '/consultation'), body },
      },
    ];
  });
  // `to` works with what the grant allows AND both agents hold (ADR-0018), so
  // the step names exactly that intersection, as it will be after the plan.
  const planned = new Map(plan.agents.map((agent) => [agent.slug, agent.capabilities]));
  const capabilitiesOf = (slug: string): Set<string> =>
    new Set([...(existing.get(slug)?.capabilities ?? []), ...(planned.get(slug) ?? [])]);
  const notInstalled = notInstalledIds(inventory);
  const grants = missing.map((pair): WorkforceStep => {
    const held = capabilitiesOf(pair.from);
    return {
      id: `consultation.grant:${pair.from}:${pair.to}`,
      kind: 'consultation.grant',
      agent: pair.from,
      subject: pair.to,
      request: {
        method: 'PUT',
        path: agentPath(pair.from, `/consultation/grants/${encodeURIComponent(pair.to)}`),
        body: {
          // A system nobody installed yet is granted to neither agent, so the
          // grant cannot name it; compiling again after it is connected does.
          allowedCapabilities: [...capabilitiesOf(pair.to)].filter(
            (id) => held.has(id) && !id.startsWith('kernel:') && !notInstalled.has(id),
          ),
          disclosure: { default: pair.disclosure },
        },
      },
    };
  });
  return [...switches, ...grants];
}

function teamSteps(plan: WorkforcePlan, inventory: WorkforceInventory, options: WorkforceCompileOptions): WorkforceStep[] {
  const held = new Set((inventory.teams ?? []).map((team) => `${team.lead}\u0000${team.member}`));
  const runnable = inventory.teams !== null && options.teamRequest !== undefined;
  return plan.teams.flatMap((team) =>
    team.members
      .filter((member) => !held.has(`${team.lead}\u0000${member}`))
      .map(
        (member): WorkforceStep => ({
          id: `team.member:${team.lead}:${member}`,
          kind: 'team.member',
          agent: team.lead,
          subject: member,
          ...(runnable && options.teamRequest
            ? { request: options.teamRequest(team.lead, member) }
            : { request: null, unavailable: 'team_relation' as const }),
        }),
      ),
  );
}

/**
 * The steps of a plan that passed the check, in the order they run: every
 * new agent first, then identity and grants, then relations, availability
 * last, so an agent is reachable only once it is complete.
 */
export function compileWorkforcePlan(
  plan: WorkforcePlan,
  inventory: WorkforceInventory,
  options: WorkforceCompileOptions = {},
): WorkforceStep[] {
  const existing = new Map(inventory.agents.map((agent) => [agent.slug, agent]));
  const fresh = plan.agents.filter((agent) => !existing.has(agent.slug));
  const notInstalled = notInstalledIds(inventory);
  // Channels and named people stay as they are: the plan only says "everyone".
  const availability = plan.agents
    .filter((agent) => agent.available_to_everyone && existing.get(agent.slug)?.availableToEveryone !== true)
    .map(
      (agent): WorkforceStep => ({
        id: `agent.availability:${agent.slug}`,
        kind: 'agent.availability',
        agent: agent.slug,
        request: {
          method: 'PUT',
          path: agentPath(agent.slug, '/availability'),
          body: {
            everyone: true,
            channels: existing.get(agent.slug)?.availableChannels ?? null,
            principals: [...(existing.get(agent.slug)?.availablePrincipals ?? [])],
          },
        },
      }),
    );
  const steps = [
    ...fresh.map(createStep),
    ...plan.agents.flatMap((agent) => agentSteps(agent, existing.get(agent.slug), notInstalled)),
    ...consultationSteps(plan, inventory),
    ...teamSteps(plan, inventory, options),
    ...availability,
  ];
  return withReachConfirmations(steps, plan, inventory);
}

/**
 * Marks the steps the kernel will ask a confirmation for. The request says
 * `confirmBroadReach` only where the operator confirmed that step in the
 * plan: a compile never confirms on its own.
 */
function withReachConfirmations(
  steps: readonly WorkforceStep[],
  plan: WorkforcePlan,
  inventory: WorkforceInventory,
): WorkforceStep[] {
  const needs = new Map(reachConfirmations(plan, inventory).map((need) => [need.step, need]));
  return steps.map((step) => {
    const need = needs.get(step.id);
    if (!need || step.request === null) return step;
    const { step: _id, ...what } = need;
    const confirmed = isReachConfirmed(plan, need);
    return {
      ...step,
      confirmation: { ...what, confirmed },
      ...(confirmed ? { request: { ...step.request, body: { ...step.request.body, confirmBroadReach: true } } } : {}),
    };
  });
}
