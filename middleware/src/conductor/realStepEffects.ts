import {
  assertArchetypeAllows,
  runWithLiveTurnOrigin,
  type LiveTurnOrigin,
  type OrchestratorRegistry,
} from '@idaria/orchestrator';
import {
  addressedBotKey,
  isChannelEvent,
  resolveAddressedBot,
  type DefaultChannelBotKey,
} from './channelBotOwnership.js';
import type { JsonObject, JsonValue, Step } from '@idaria/conductor-core';

import { renderActionInput, renderAgentPrompt, renderAgentRef } from './runInterpolation.js';
import type { ConductorSayOutcome, ConductorSayService } from './sayService.js';
import type { StepEffects, StepExecution, StepMeta } from './stepEffects.js';
import { WEBHOOK_POST_ACTION_ID, WEBHOOK_POST_DEFAULT_POSTCONDITION } from './webhookPostAction.js';
import { DISCUSSION_AUTHORIZATION } from './discussionService.js';

/** Thrown when a single step's I/O exceeds the per-step hard budget (`stepTimeoutMs`). */
export class StepTimeoutError extends Error {
  constructor(label: string, ms: number) {
    super(`${label} exceeded the ${ms}ms step timeout`);
    this.name = 'StepTimeoutError';
  }
}

/**
 * Bound a step's I/O so no single step runs unbounded. This is the resume-safety pair to the run
 * lease: with `stepTimeoutMs` < the resume worker's `staleMs`, a step always settles (or fails) before
 * a stalled run could be claimed and re-driven — closing the last at-least-once window (a still-running
 * step being re-executed). Best-effort: the underlying turn isn't force-killed, but the run stops
 * waiting and records the step `failed`, so it can take its fallback deterministically.
 *
 * NOTE: this Promise.race timeout shape is duplicated in toolPluginRuntime / routes/runtime /
 * previewRuntime / migrationRunner. Follow-up: extract one shared `withTimeout` util. This copy adds
 * the typed StepTimeoutError + the `ms<=0` disable guard the others lack.
 */
async function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  if (!(ms > 0)) return p;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    // Deliberately NOT unref'd: this timer MUST fire to enforce the budget (unlike the workers'
    // long-lived poll timers). It is always cleared in `finally` once the race settles.
    timer = setTimeout(() => reject(new StepTimeoutError(label, ms)), ms);
  });
  try {
    return await Promise.race([p, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export interface RealStepEffectsDeps {
  /** the multi-orchestrator registry — resolves an Agent (orchestrator) by slug. */
  getRegistry: () => OrchestratorRegistry | undefined;
  /** The deployment's configured default bot per channel type — the one bot
   *  without an identity row that still has an owner (`channelBotOwnership`).
   *  Absent: only provisioned bots can start an agent step. */
  defaultChannelBotKey?: DefaultChannelBotKey;
  /** invoke a deterministic-action / connector tool by id (a plugin-registered tool). */
  invokeAction?: (toolId: string, input: unknown) => Promise<string | undefined>;
  /** Per-step hard budget in ms. MUST be < the resume worker's staleMs (default 900_000). 0 disables. */
  stepTimeoutMs?: number;
  /** Publishes a `say` step's answer into the run's bound conversation. Absent
   *  (no database / no channel plugin) = agent dialogue degrades to silent
   *  turns: the run still works, nothing reaches the chat. */
  say?: ConductorSayService;
  log?: (msg: string) => void;
}

// 10 min — generous for an agent turn, and strictly < the resume worker's DEFAULT_RESUME_STALE_MS
// (15 min). That ordering is the resume-safety invariant; a test asserts it so a tweak can't break it.
export const DEFAULT_STEP_TIMEOUT_MS = 600_000;

/**
 * Real step execution — no stubs.
 *  - agent step: resolves `step.agentId` (an Agent / orchestrator-instance slug) in the
 *    multi-orchestrator registry and runs a genuine turn via `bundle.agent.chat(...)`,
 *    the same headless entrypoint the schedule worker uses. The Agent's prose answer
 *    becomes the step result (`{ text }`).
 *  - action step: invokes the named connector/deterministic tool and captures its output.
 *
 * This is the seam that distinguishes an *Agent* (an independent orchestrator instance that
 * runs a full tool/sub-agent/memory loop) from a sub-agent or a bare model call.
 */
export class RealStepEffects implements StepEffects {
  private readonly stepTimeoutMs: number;

  constructor(private readonly deps: RealStepEffectsDeps) {
    this.stepTimeoutMs = deps.stepTimeoutMs ?? DEFAULT_STEP_TIMEOUT_MS;
  }

  async runAgentStep(step: Step, context: JsonObject, meta: StepMeta): Promise<StepExecution> {
    // The agent may be named by the RUN rather than by the graph
    // (`agentId: "{{ctx.speaker}}"`). That is what lets a single step serve a
    // rotating cast: two participants, or five, without a step per voice and
    // without a slot per participant frozen into the pattern.
    const rawSlug = step.agentId;
    if (!rawSlug) throw new Error(`agent step '${step.id}' has no agentId (Agent slug)`);
    const slug = renderAgentRef(rawSlug, context).trim();
    if (!slug) {
      throw new Error(
        `agent step '${step.id}' resolved '${rawSlug}' to an empty agent slug — the run context does not name a speaker`,
      );
    }

    const registry = this.deps.getRegistry();
    if (!registry) throw new Error('orchestrator registry is unavailable (no graphPool / registry not built)');

    // WORK STARTED BY A MESSAGE TO A BOT RUNS AS THAT BOT'S AGENT. FULL STOP.
    //
    // A person addresses one bot in a group chat. If a workflow triggered by
    // that message runs as a DIFFERENT agent, the answer carries that agent's
    // permissions while wearing the addressed bot's name — and nobody in the
    // chat can see the substitution. Observed in production: a message to an
    // agent with no plugin grants at all produced live HR data, because the
    // workflow behind it was configured to run as the platform fallback, which
    // is granted every installed plugin.
    //
    // This is deliberately NOT a warning and NOT a capability intersection.
    // Both leave the outcome depending on how somebody configured a graph, and
    // the rule has to hold regardless of configuration: the addressed bot's
    // agent runs, or nothing runs.
    //
    // Scoped to CHANNEL triggers. A manual, scheduled or webhook run has no
    // addressed bot, no impersonation risk, and keeps behaving exactly as
    // before — which is why the rule keys on the trigger, not on the step.
    assertChannelOriginAllows(
      step,
      context,
      meta,
      registry,
      this.deps.defaultChannelBotKey,
      this.deps.log,
    );

    const entry = registry.get(slug);
    if (!entry) {
      throw new Error(`Agent '${slug}' is not active in the orchestrator registry`);
    }
    // #2060 — a workflow step consults an agent on somebody's behalf. A
    // facilitator is run by its engine only (`agentTurn`), never as a step.
    assertArchetypeAllows(entry.agent, 'consultation');

    const userMessage = step.prompt
      ? renderAgentPrompt(step.prompt, context)
      : `Conductor workflow step "${step.id}". Run your configured task. Run context: ${JSON.stringify(context)}`;

    const isPreview = meta.preview === true;
    this.deps.log?.(
      `[conductor] agent step '${step.id}' → Agent '${slug}' (run ${meta.runId}${isPreview ? ', preview without tools' : ''})`,
    );

    // ADR-0018 — a discussion speaker whose consultation grants were revoked
    // does not get another turn (tools, reads, model cost): the run ends here,
    // before the agent works, not only when its answer would be posted.
    const participants = discussionParticipants(context);
    if (step.say && this.deps.say && !isPreview && participants) {
      const ungranted = await this.deps.say.ungrantedPartner(slug, step.say.channel, participants);
      if (ungranted !== undefined) {
        throw new Error(
          `agents '${slug}' and '${ungranted}' no longer hold consultation grants for each other — the discussion ends`,
        );
      }
    }

    // A publishing step is one people are watching for. Show that this agent is
    // composing while it works — the turn regularly runs twenty seconds, and
    // silence in a chat reads as nothing happening. Stopped in `finally` so a
    // thrown turn never leaves the dots running.
    // #2217 — a preview shows nothing in any chat, typing included.
    const stopTyping =
      step.say && this.deps.say && !isPreview
        ? this.deps.say.startTyping({
            agentSlug: slug,
            channelType: step.say.channel,
            conversationId: typeof context.conversationId === 'string' ? context.conversationId : '',
          })
        : () => undefined;

    let answer;
    try {
      answer = await withTimeout(
        runWithLiveTurnOrigin(stepTurnOrigin(meta, participants !== undefined), () =>
          entry.built.bundle.agent.chat(
            // #2217 — a preview turn runs without tools and without a session
            // scope: no transcript row, no graph turn, no recall into a later
            // live run. A live step keeps its per-run bucket.
            isPreview
              ? { userMessage, toolsOff: true }
              : { userMessage, sessionScope: `conductor:${meta.runId}:${step.id}` },
          ),
        ),
        this.stepTimeoutMs,
        `agent step '${step.id}'`,
      );
    } finally {
      stopTyping();
    }

    // #330 C3 — structured verdicts: mirror of the action-step's `data` field.
    // A fenced ```json block in the agent's answer becomes `result.data`, so
    // transition guards can branch on `stepResult.data.…` deterministically.
    // Tolerant by design: missing/broken JSON just means no `data` — a guard
    // like `ne stepResult.data.dodMet true` then keeps the bounded loop going.
    // #2085 — the run context feeds later steps' models: side-channel rows
    // stay out of it; only a published `say` carries them to people.
    const prose = answer.textWithoutData ?? answer.text;
    const data = extractFencedJson(prose);
    // The agent-dialogue seam: without `say` an agent step's prose never leaves
    // the run context (which is why two agent bots could not converse). With
    // it, the turn is published into the run's bound conversation — and the
    // OUTCOME is recorded on the step, so a silent failure can never read as a
    // delivered utterance.
    const said = step.say && !isPreview ? await this.publish(step, context, meta, slug, answer.text) : undefined;
    // ADR-0018 — a revoked consultation grant ends the discussion instead of
    // letting it run on in silence until its turn ceiling.
    if (said !== undefined && !said.said && said.reason === 'not_granted') {
      throw new Error(said.message);
    }
    return {
      result: {
        text: prose,
        ...(data !== undefined ? { data } : {}),
        ...(said !== undefined ? { said: said.said, ...(said.said ? {} : { sayError: said.reason }) } : {}),
        // The trace shows a say the preview deliberately did not publish.
        ...(isPreview && step.say ? { say: 'skipped_in_preview' } : {}),
        ...(isPreview ? { previewed: true } : {}),
      },
      actor: { kind: 'agent', agentSlug: slug },
    };
  }

  /** Never throws — a chat we could not reach must not fail the run. */
  private async publish(
    step: Step,
    context: JsonObject,
    meta: StepMeta,
    slug: string,
    text: string,
  ): Promise<ConductorSayOutcome> {
    const say = step.say!;
    if (!this.deps.say) {
      return { said: false, reason: 'no_provider', message: 'no say service wired (no database / no channel plugin)' };
    }
    const conversationId = typeof context.conversationId === 'string' ? context.conversationId : '';
    const participants = discussionParticipants(context);
    return this.deps.say
      .say({
        workflowId: meta.workflowId ?? null,
        runId: meta.runId,
        agentSlug: slug,
        speaker: say.speaker ?? slug,
        channelType: say.channel,
        conversationId,
        text,
        ...(participants ? { participants } : {}),
      })
      .catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        this.deps.log?.(`[conductor] say step '${step.id}' failed: ${message}`);
        return { said: false as const, reason: 'channel_error' as const, message };
      });
  }

  async runActionStep(step: Step, context: JsonObject, meta: StepMeta): Promise<StepExecution> {
    const toolId = step.actionId;
    if (!toolId) throw new Error(`action step '${step.id}' has no actionId`);
    if (!this.deps.invokeAction) throw new Error('action execution is not wired (no deterministic-action invoker)');

    // #1709 — the input is authored in the graph and carries `{{ctx.*}}` /
    // `{{steps.*}}` the same way a prompt does. Rendered HERE, per call, against
    // this run's context: a connector that received the raw token posted the
    // template text to whatever it talks to.
    const input = renderActionInput(step.input ?? {}, context);
    this.deps.log?.(`[conductor] action step '${step.id}' → tool '${toolId}' (run ${meta.runId})`);
    const out = await withTimeout(this.deps.invokeAction(toolId, input), this.stepTimeoutMs, `action step '${step.id}'`);
    if (out === undefined) {
      throw new Error(`action '${toolId}' is not registered or returned nothing`);
    }

    let data: JsonValue;
    try {
      data = JSON.parse(out) as JsonValue;
    } catch {
      data = out;
    }
    // #1703 — `webhook.post` reports a refused delivery in its result instead of
    // throwing (a throw never reaches the engine, so no fallback could fire). Give
    // the step the matching postcondition unless its author declared one, so a
    // non-2xx is `unmet`: the graph's error path, or a surfaced failure when it has
    // none. Keyed on the action id, not on "any result with an `ok` field" — a
    // plugin tool that happens to answer `{ok:false}` keeps its current meaning.
    const defaultPostcondition =
      step.postcondition === undefined && toolId === WEBHOOK_POST_ACTION_ID
        ? WEBHOOK_POST_DEFAULT_POSTCONDITION
        : undefined;
    return {
      result: { text: out, data },
      actor: { kind: 'action', actionId: toolId },
      ...(defaultPostcondition ? { defaultPostcondition } : {}),
    };
  }
}

/** ADR-0018 — the cast of a run the discussion service started (it marks the
 *  context with {@link DISCUSSION_AUTHORIZATION}); `undefined` for any other
 *  run, so a user workflow with its own `participants` key needs no grants. */
/**
 * ADR 0376 — what starts an agent step's turn: an agent discussion (#2067, a
 * run agents started themselves) or a workflow, named by its workflow id.
 */
export function stepTurnOrigin(meta: StepMeta, isDiscussion: boolean): LiveTurnOrigin {
  const kind = isDiscussion ? 'discussion' : 'workflow';
  return meta.workflowId ? { kind, ref: meta.workflowId } : { kind };
}

function discussionParticipants(context: JsonObject): readonly string[] | undefined {
  if (context.authorization !== DISCUSSION_AUTHORIZATION || !Array.isArray(context.participants)) return undefined;
  return context.participants.filter((p): p is string => typeof p === 'string');
}

/** #330 C3 — the LAST fenced ```json block in an agent answer, parsed. Size-
 *  capped and tolerant: anything malformed or oversized yields undefined
 *  (guards then treat the verdict as absent — bounded loops, never a crash). */
export function extractFencedJson(text: string, maxBytes = 16_384): JsonValue | undefined {
  const matches = [...text.matchAll(/```json\s*\n([\s\S]*?)```/g)];
  const last = matches[matches.length - 1]?.[1];
  if (!last || Buffer.byteLength(last, 'utf8') > maxBytes) return undefined;
  try {
    return JSON.parse(last) as JsonValue;
  } catch {
    return undefined;
  }
}

/**
 * Refuse an agent step whose run began with a message to a DIFFERENT bot.
 *
 * Three outcomes, and the middle one is the point:
 *
 *  - not a channel trigger → allowed, unchanged (manual, schedule, webhook).
 *  - channel trigger, bot unknown → REFUSED. A channel run whose origin cannot
 *    be established is exactly the case that must not be guessed: the plugin
 *    builds that omit the bot id are the ones that produced the impersonation,
 *    so treating "unknown" as "fine" would keep the hole open for precisely
 *    the deployments that have it.
 *  - channel trigger, bot known → the step must BE that bot's agent.
 */
function assertChannelOriginAllows(
  step: Step,
  context: JsonObject,
  meta: StepMeta,
  registry: OrchestratorRegistry,
  defaultBotKey: DefaultChannelBotKey | undefined,
  log?: (msg: string) => void,
): void {
  const eventId = meta.triggerEventId;
  const isChannelTrigger =
    (meta.triggerKind === 'event' || meta.triggerKind === 'webhook') &&
    eventId !== undefined &&
    isChannelEvent(eventId);
  if (!isChannelTrigger) return;

  const botKey = addressedBotKey(context);
  if (botKey === undefined) {
    log?.(
      `[conductor] agent step '${step.id}' refused — run started by '${String(eventId)}' ` +
        `but the payload names no addressed bot, so its permissions cannot be established`,
    );
    throw new Error(
      `agent step '${step.id}' cannot run: the channel event '${String(eventId)}' does not identify ` +
        `the bot it was addressed to, so the step's permissions cannot be bound to it`,
    );
  }

  // The same owner normal chat routes this bot to: a provisioned identity, or
  // — for the configured default bot only — its binding, then the fallback.
  const conversationId =
    typeof context['conversationId'] === 'string' ? context['conversationId'] : undefined;
  const owner = resolveAddressedBot(registry, 'teams', botKey, defaultBotKey, conversationId);
  if (owner.kind === 'refused') {
    const why =
      owner.reason === 'identity-unavailable'
        ? `belongs to Agent '${owner.ownerAgentId}', which is not active`
        : owner.reason === 'no-agent'
          ? 'is the default bot, but no binding or fallback Agent is active for it'
          : 'is neither a provisioned bot nor the configured default bot';
    log?.(`[conductor] agent step '${step.id}' refused — addressed bot '${botKey}' ${why}`);
    throw new Error(
      `agent step '${step.id}' cannot run: the addressed bot '${botKey}' resolves to no active Agent (${why})`,
    );
  }

  if (owner.agentSlug !== step.agentId) {
    log?.(
      `[conductor] agent step '${step.id}' refused — addressed bot '${botKey}' belongs to Agent ` +
        `'${owner.agentSlug}' but the step is configured to run as '${String(step.agentId)}'`,
    );
    throw new Error(
      `agent step '${step.id}' cannot run as '${String(step.agentId)}': the message was addressed to ` +
        `Agent '${owner.agentSlug}'. Work started by a message to a bot runs with that bot's ` +
        `permissions only — configure this step for '${owner.agentSlug}', or trigger the workflow ` +
        `another way.`,
    );
  }
}
