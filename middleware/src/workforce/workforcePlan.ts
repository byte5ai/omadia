// A workforce plan (ADR-0385): several agents, what each of them is granted
// and how they relate, as DATA. Nothing in a plan runs. A model step may
// write one from an operator's prompt (`workforcePlanGenerator.ts`); the
// kernel checks it against the instance (`workforcePlanCheck.ts`) and
// compiles it into calls of the existing operator routes
// (`workforcePlanCompile.ts`), which the operator's client then makes one by
// one.
//
// The agent fields are those of an agent template (`agentTemplateManifest.ts`)
// plus the area; persona and limits are the same schemas the identity route
// validates with, so a compiled step always passes its route unchanged.

import { z } from 'zod';

import { AGENT_SLUG_RE, DISCLOSURE_LEVELS } from '@idaria/orchestrator';

import { PersonaConfigSchema } from '../plugins/builder/agentSpec.js';

export const WORKFORCE_PLAN_VERSION = 1;

/** More agents than this in one plan is a reorganisation, not a prompt. */
export const MAX_PLAN_AGENTS = 12;
const MAX_PLAN_CAPABILITIES = 50;
const MAX_TEAM_MEMBERS = 20;
const MAX_PLAN_CONSULTATIONS = 60;
const MAX_OPEN_POINTS = 30;

const LANGUAGE_TAG_PATTERN = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8}){0,2}$/;

const text = (max: number) => z.string().trim().min(1).max(max);

const slug = z
  .string()
  .max(64)
  .regex(AGENT_SLUG_RE, 'lowercase letters, digits and hyphens; no hyphen at the start or end');

/** The identity fields a plan can state, in the identity route's names. */
export const WORKFORCE_IDENTITY_FIELDS = ['short_description', 'long_description', 'instructions', 'language', 'persona'] as const;
export type WorkforceIdentityField = (typeof WORKFORCE_IDENTITY_FIELDS)[number];
/**
 * What an operator can confirm on an agent that exists: an identity field, or
 * replacing the free note of its persona (`replace_persona_notes`), which is
 * its own decision next to the sliders.
 */
export const WORKFORCE_CONFIRMABLE_CHANGES = [...WORKFORCE_IDENTITY_FIELDS, 'persona_notes'] as const;
export type WorkforceConfirmableChange = (typeof WORKFORCE_CONFIRMABLE_CHANGES)[number];

/** `<name>#<digest>`, see `workforcePlanTokens.ts`. */
const MAX_CONFIRMATION_TOKEN_CHARS = 400;
/** A few per confirmable change: tokens of values that no longer apply are harmless. */
const MAX_CONFIRMED_CHANGES = 32;

export const WorkforcePlanAgentSchema = z
  .object({
    /** The agent's key. A slug the instance already has makes this entry a change. */
    slug,
    name: text(120),
    /** The short description: the role in a few words. */
    role: text(80).optional(),
    description: text(4000).optional(),
    /** The opening of the agent's system prompt: its role and how it works. */
    instructions: text(20_000).optional(),
    language: z.string().trim().regex(LANGUAGE_TAG_PATTERN, 'a BCP 47 language tag such as "de" or "en-GB"').optional(),
    /** ADR-0377 — grouping only. */
    area: text(60).optional(),
    persona: PersonaConfigSchema.optional(),
    /** Ids of capability plugins and kernel capabilities (`kernel:<id>`) to grant. */
    capabilities: z.array(text(214)).max(MAX_PLAN_CAPABILITIES).default([]),
    /**
     * The agent template of a capability plugin this entry started from
     * (`agent_templates` of its manifest). Says where role and persona come
     * from; the plan's own fields are what gets written.
     */
    template: z.object({ capability: text(214), id: text(120) }).strict().optional(),
    /**
     * For an agent that exists: the changes to its identity the operator
     * confirmed, each as the token of the proposal it saw
     * (`proposals[].token`: the field and a digest of the value). Only a
     * confirmed change becomes a step, and a value the operator did not see
     * has another token. A plan a model wrote keeps the draft's tokens and
     * adds none (`sanitizeModelPlan`). Without meaning for a new agent.
     */
    confirmed_changes: z.array(text(MAX_CONFIRMATION_TOKEN_CHARS)).max(MAX_CONFIRMED_CHANGES).default([]),
    /**
     * For an agent that exists: the request asks to replace or drop the free
     * note of its persona. Without it a plan's note is added to the stored
     * one. Replacing is proposed on its own and confirmed on its own
     * (`persona_notes`).
     */
    replace_persona_notes: z.boolean().default(false),
    /**
     * Only the operator turns this on, in the preview. A plan a model wrote
     * always carries `false` (`sanitizeModelPlan`).
     */
    available_to_everyone: z.boolean().default(false),
  })
  .strict();

export const WORKFORCE_OPEN_POINT_KINDS = [
  /** The prompt asked for a system no installed capability delivers. */
  'capability_not_installed',
  /** The capability is installed but not usable right now. */
  'capability_unavailable',
  /** Something a plan cannot express (removing, another archetype, a channel). */
  'unsupported',
  /** The prompt left something open that the operator has to decide. */
  'question',
] as const;

/** One per step that can ask: a grant, a membership, an availability. */
const MAX_CONFIRMED_REACH = 400;

export const WorkforcePlanSchema = z
  .object({
    version: z.literal(WORKFORCE_PLAN_VERSION),
    /** One or two sentences for the preview. */
    summary: z.string().trim().max(600).default(''),
    agents: z.array(WorkforcePlanAgentSchema).max(MAX_PLAN_AGENTS).default([]),
    /** A lead and its team members. Members are named once per plan. */
    teams: z
      .array(z.object({ lead: slug, members: z.array(slug).min(1).max(MAX_TEAM_MEMBERS) }).strict())
      .max(MAX_PLAN_AGENTS)
      .default([]),
    /**
     * The steps the operator confirmed to open a member's capabilities to
     * everyone through its lead, each as the token of what it saw
     * (`steps[].confirmation.token`: the step and a digest of the change, the
     * leads and the exposed members with their capabilities). Only a step
     * whose present token is here carries `confirmBroadReach`. A plan a model
     * wrote keeps the draft's tokens and adds none (`sanitizeModelPlan`).
     */
    confirmed_reach: z.array(text(400)).max(MAX_CONFIRMED_REACH).default([]),
    /** Directed consultation grants: `from` may consult `to` (ADR-0018). */
    consultations: z
      .array(
        z
          .object({
            from: slug,
            to: slug,
            /**
             * What `to` may pass on of what it reads, the grant's default
             * disclosure level. Like availability, only the operator raises
             * it: a plan a model wrote always carries `none`.
             */
            disclosure: z.enum(DISCLOSURE_LEVELS).default('none'),
          })
          .strict(),
      )
      .max(MAX_PLAN_CONSULTATIONS)
      .default([]),
    /** What the instance cannot deliver or the operator still has to decide. */
    open_points: z
      .array(
        z
          .object({
            agent: slug.optional(),
            kind: z.enum(WORKFORCE_OPEN_POINT_KINDS),
            text: text(400),
          })
          .strict(),
      )
      .max(MAX_OPEN_POINTS)
      .default([]),
  })
  .strict();

export type WorkforcePlan = z.infer<typeof WorkforcePlanSchema>;
export type WorkforcePlanAgent = z.infer<typeof WorkforcePlanAgentSchema>;
export type WorkforceOpenPoint = WorkforcePlan['open_points'][number];

export type WorkforceIssueSeverity = 'error' | 'warning';

/** A finding of the check. An `error` blocks applying the plan. */
export interface WorkforcePlanIssue {
  readonly severity: WorkforceIssueSeverity;
  readonly code: string;
  /** Where in the plan, e.g. `agents.1.capabilities.0`. */
  readonly path: string;
  readonly message: string;
}

/** Zod issues in the plan's issue shape. */
export function schemaIssues(error: z.ZodError): WorkforcePlanIssue[] {
  return error.issues.map((issue) => ({
    severity: 'error',
    code: 'workforce.schema',
    path: issue.path.join('.'),
    message: issue.message,
  }));
}
