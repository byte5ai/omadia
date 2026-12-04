/**
 * ADR-0385 — "prompt to workforce", the operator API:
 *
 *   POST /api/v1/operator/workforce/plan          { prompt, plan? } → a plan a model wrote, checked and compiled
 *   POST /api/v1/operator/workforce/plan/compile  { plan }          → the same for a plan the client holds, no model
 *
 * Both answer `{ plan, issues, steps }`. Neither writes configuration: the
 * steps are calls of the existing operator routes, which the operator's
 * client makes one by one after the operator confirmed the plan. Compiling
 * again after some of them ran lists only what is still missing.
 *
 * `/plan` is an operator job (`WORKFORCE_PLAN`, `operatorJobRoutes.ts`).
 */

import { createHash } from 'node:crypto';

import { Router, type Request, type Response } from 'express';
import { z } from 'zod';

import { auditActorFromRequest, type AuditEntryInput } from '../auth/adminAuditLog.js';
import { checkWorkforcePlan, hasBlockingIssue } from '../workforce/workforcePlanCheck.js';
import {
  compileWorkforcePlan,
  identityProposals,
  type WorkforceCompileOptions,
  type WorkforceIdentityProposal,
  type WorkforceStep,
} from '../workforce/workforcePlanCompile.js';
import {
  generateWorkforcePlan,
  WorkforcePlanGenerationError,
  type WorkforcePlanModel,
} from '../workforce/workforcePlanGenerator.js';
import type { InventoryCapability, WorkforceInventory } from '../workforce/workforceInventory.js';
import type { WorkforcePlan, WorkforcePlanIssue } from '../workforce/workforcePlan.js';

export const MAX_WORKFORCE_PROMPT_CHARS = 8000;

export interface OperatorWorkforceRouterOptions {
  /** `undefined`: no agent registry on this boot. */
  readonly readInventory: () => Promise<WorkforceInventory | undefined>;
  /** `undefined`: the instance has no usable model access. */
  readonly resolveModel: () => Promise<WorkforcePlanModel | undefined>;
  /** `teamRequest: teamMemberRequest` once the inventory lists teams. */
  readonly compile?: WorkforceCompileOptions;
  readonly recordAudit?: (entry: AuditEntryInput) => Promise<void>;
}

const GenerateSchema = z
  .object({
    prompt: z.string().trim().min(1).max(MAX_WORKFORCE_PROMPT_CHARS),
    /** The draft a follow-up prompt changes; checked like any plan. */
    plan: z.unknown().optional(),
  })
  .strict();

const CompileSchema = z.object({ plan: z.unknown() }).strict();

interface WorkforcePlanResponse {
  readonly plan: WorkforcePlan | null;
  readonly issues: readonly WorkforcePlanIssue[];
  /** Empty while an issue blocks the plan. */
  readonly steps: readonly WorkforceStep[];
  /** ADR-0387 — on this instance a team lets the lead ask its direct members; the preview explains a team with it. */
  readonly team_consultation: boolean;
  /** An agent may be a member of several teams on this instance. */
  readonly team_multiple_leads: boolean;
  /** What the plan would overwrite on agents that exist; only confirmed fields are in a step. */
  readonly proposals: readonly WorkforceIdentityProposal[];
  /** What the preview says about each capability the plan names. */
  readonly capabilities: readonly WorkforcePlanCapability[];
}

/** A capability the plan names. `state` says how far the system is connected, never with what. */
type WorkforcePlanCapability = Pick<InventoryCapability, 'id' | 'name' | 'kind' | 'writes' | 'unavailable' | 'state' | 'requires'> & {
  /** The plugin's agent templates by name, so a preview can say what an agent started from. */
  readonly templates: readonly { id: string; name: string }[];
};

export function createOperatorWorkforceRouter(options: OperatorWorkforceRouterOptions): Router {
  const router = Router();

  const respond = (
    plan: WorkforcePlan | null,
    issues: readonly WorkforcePlanIssue[],
    inventory: WorkforceInventory,
  ): WorkforcePlanResponse => ({
    plan,
    issues,
    steps: plan && !hasBlockingIssue(issues) ? compileWorkforcePlan(plan, inventory, options.compile) : [],
    team_consultation: inventory.teamConsultation,
    team_multiple_leads: inventory.teamMultipleLeads,
    proposals: plan ? identityProposals(plan, inventory) : [],
    capabilities: inventory.capabilities
      .filter((capability) => plan?.agents.some((agent) => agent.capabilities.includes(capability.id)))
      .map(({ id, name, kind, writes, unavailable, state, requires, templates }) => ({
        id,
        name,
        kind,
        writes,
        unavailable,
        state,
        requires,
        templates: templates.map((template) => ({ id: template.id, name: template.name })),
      })),
  });

  function fail(res: Response, err: unknown): void {
    if (err instanceof z.ZodError) {
      res.status(400).json({
        error: 'invalid_body',
        code: 'workforce.invalid_body',
        issues: err.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message })),
      });
      return;
    }
    console.error('[workforce] operator route failed:', err instanceof Error ? err.message : err);
    res.status(500).json({ error: 'internal_error', code: 'workforce.internal_error' });
  }

  async function inventoryOr503(res: Response): Promise<WorkforceInventory | undefined> {
    const inventory = await options.readInventory();
    if (!inventory) {
      res.status(503).json({ error: 'multi_orchestrator_unavailable', code: 'workforce.unavailable' });
    }
    return inventory;
  }

  router.post('/workforce/plan/compile', async (req: Request, res: Response) => {
    try {
      const body = CompileSchema.parse(req.body);
      const inventory = await inventoryOr503(res);
      if (!inventory) return;
      const check = checkWorkforcePlan(body.plan, inventory);
      res.json(respond(check.plan, check.issues, inventory));
    } catch (err) {
      fail(res, err);
    }
  });

  router.post('/workforce/plan', async (req: Request, res: Response) => {
    try {
      const body = GenerateSchema.parse(req.body);
      const inventory = await inventoryOr503(res);
      if (!inventory) return;
      // A draft that does not read is the client's error, before a model is asked.
      const draft = body.plan === undefined ? undefined : checkWorkforcePlan(body.plan, inventory);
      if (draft && !draft.plan) {
        res.status(400).json({ error: 'invalid_plan', code: 'workforce.invalid_plan', issues: draft.issues });
        return;
      }
      const model = await options.resolveModel();
      if (!model) {
        res.status(503).json({
          error: 'model_unavailable',
          code: 'workforce.model_unavailable',
          message: 'no model access is configured for this instance',
        });
        return;
      }
      const result = await generateWorkforcePlan({
        prompt: body.prompt,
        ...(draft?.plan ? { draft: draft.plan } : {}),
        inventory,
        model,
      });
      // The prompt itself stays out of the audit; its hash ties a plan to it.
      await options
        .recordAudit?.({
          actor: auditActorFromRequest(req),
          action: 'workforce.plan_generate',
          target: 'workforce:plan',
          after: {
            model: result.modelId,
            attempts: result.attempts,
            prompt_chars: body.prompt.length,
            prompt_sha256: createHash('sha256').update(body.prompt, 'utf8').digest('hex'),
            follow_up: draft !== undefined,
            agents: result.plan.agents.map((agent) => agent.slug),
            blocked: hasBlockingIssue(result.issues),
          },
        })
        .catch((err: unknown) => {
          console.error('[security-audit] workforce.plan_generate could not be recorded:', err instanceof Error ? err.message : err);
        });
      res.json(respond(result.plan, result.issues, inventory));
    } catch (err) {
      if (err instanceof WorkforcePlanGenerationError) {
        console.warn(`[workforce] plan generation failed (${err.code}): ${err.message}`);
        // The provider's own message stays in the log (it may name internals).
        res.status(502).json({
          error: err.code,
          code: `workforce.${err.code}`,
          message:
            err.code === 'malformed'
              ? 'the model did not return a workforce plan; try again or word the request differently'
              : 'the model call failed',
        });
        return;
      }
      fail(res, err);
    }
  });

  return router;
}
