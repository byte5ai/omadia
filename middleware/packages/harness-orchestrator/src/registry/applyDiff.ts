import { archetypeOf } from './archetype.js';
import { consultableColleaguesOf } from './consultationColleagues.js';
import { speakerFor } from '../management/speakerFor.js';
import {
  buildOrchestratorForAgent,
  type AgentRuntimeConfig,
  type BuiltOrchestrator,
  type OrchestratorDeps,
} from '../buildOrchestrator.js';
import type { OrchestratorPersonaSkill } from '../orchestrator.js';
import { DEFAULT_MODEL_POLICY, isModelRef, resolveModelPolicyRuntime } from './modelPolicy.js';
import type { ModelPolicy, ModelRef } from '@idaria/plugin-api';
import {
  isClassRef,
  resolveModelRef,
  UnresolvedModelRefError,
} from '@idaria/llm-provider';

/** #1033 W3 — the fallback as a concrete ref, or undefined for `none`. */
function fallbackRefFor(
  policy: ModelPolicy,
  autoModel: string,
  activeProvider: string,
): ModelRef | undefined {
  if (policy.fallback === 'none') return undefined;
  if (policy.fallback === 'auto') return { provider: activeProvider, model: autoModel };
  return policy.fallback;
}

/** #1033 W3 — whether the explicit fallback model can read images (catalogue). */
function fallbackVisionFor(policy: ModelPolicy): boolean | undefined {
  if (!isModelRef(policy.fallback)) return undefined;
  return resolveModelRef(`${policy.fallback.provider}:${policy.fallback.model}`)?.vision;
}

import type {
  PersonaSkillRow,
  SkillRow,
  SubAgentRow,
  ToolGrantRow,
} from './agentGraphStore.js';
import {
  DEFAULT_ORCHESTRATOR_MODEL,
  resolveAgentModelRouting,
  resolveConfiguredModel,
  resolveModelIdForProvider,
} from './agentRuntime.js';
import type {
  AgentPluginRow,
  AgentRow,
  ChannelBindingRow,
  ConfigSnapshot,
} from './configStore.js';

/** #1451 — a class ref never reaches the wire: it reads as unresolved. */
function concrete(id: string | undefined): string | undefined {
  return id !== undefined && isClassRef(id) ? undefined : id;
}

/** The per-Agent overlay (`model_routing.*`) resolved to the active provider. */
function resolveOverlayModel(
  ref: string | undefined,
  activeProvider: string | undefined,
): string | undefined {
  return concrete((resolveModelIdForProvider(ref, activeProvider) ?? ref?.trim()) || undefined);
}

/** A platform default (usually a class ref) resolved to the active provider. */
function resolveConfiguredRunModel(
  ref: string | undefined,
  activeProvider: string | undefined,
): string | undefined {
  return concrete((resolveConfiguredModel(ref, activeProvider) ?? ref?.trim()) || undefined);
}

/**
 * The concrete model an Agent's turns run on: an explicit policy primary on
 * the active provider, else `model_routing.main`, else the platform default
 * `platformModel`, else {@link DEFAULT_ORCHESTRATOR_MODEL} — each resolved to
 * the active provider, never a class ref. `undefined` when nothing resolves
 * ({@link buildForAgent} then refuses to build). Exported so the persona
 * compile (#1893) measures the character against the model the agent really
 * runs on, with the very resolution the build uses.
 */
export function resolveAgentRunModel(
  agent: Pick<AgentRow, 'modelRouting' | 'modelPolicy'>,
  activeProvider: string | undefined,
  platformModel: string | undefined,
): string | undefined {
  const routing = resolveAgentModelRouting(agent.modelRouting);
  const policy = resolveModelPolicyRuntime(agent.modelPolicy ?? DEFAULT_MODEL_POLICY, activeProvider);
  return (
    concrete(policy.model) ||
    resolveOverlayModel(routing.model, activeProvider) ||
    resolveConfiguredRunModel(platformModel, activeProvider) ||
    resolveConfiguredRunModel(DEFAULT_ORCHESTRATOR_MODEL, activeProvider)
  );
}

/**
 * `applyDiff` (US5 / T020).
 *
 * Diff oldSnap vs newSnap and produce the minimal set of actions needed to
 * bring the live registry from old → new. Each action is structurally
 * isolated (T022): a throwing build or close affects only the failing
 * Agent, never the rest of the diff.
 *
 * Action types:
 *
 *  - `add`     — Agent appeared (new row OR status flipped disabled → enabled).
 *                Build a fresh `BuiltOrchestrator`.
 *  - `remove`  — Agent disappeared (row deleted OR status flipped to
 *                disabled). Drop the existing `BuiltOrchestrator`.
 *  - `rebuild` — Agent kept its slug but a runtime-relevant field changed
 *                (runtime config, PLUGIN GRANTS). Tear down + rebuild.
 *  - `update`  — Agent kept its slug, its runtime config AND its plugin
 *                grants; only the channel bindings or the reserved
 *                `privacy_profile` changed. Refresh registry metadata without
 *                touching the `Orchestrator` instance.
 *
 * Why plugin grants rebuild rather than update: the granted plugin set is
 * baked into the `Orchestrator` at build time twice over — once as the
 * `grantedPluginIds` the dispatch gate checks, and once as the domain tools
 * the kernel hydrates through `onAgentBuilt`, which only an `add`/`rebuild`
 * fires. An `update` refreshed the registry's metadata and left both stale,
 * so the operator's grant took effect on the NEXT PROCESS START and not
 * before. The original design read `update` as the cheap path that let
 * in-flight sessions finish on the old plugin set (US6); with an enforcing
 * dispatch gate that same sentence describes a revocation that does not
 * revoke. Capability changes are rare and operator-driven — correctness
 * beats the saved rebuild.
 *
 * The function does NOT touch the registry itself; it returns a typed plan
 * the caller (OrchestratorRegistry) executes. This keeps `applyDiff` pure
 * and unit-testable in isolation.
 */

export type DiffAction =
  | { readonly kind: 'add'; readonly agent: AgentRow }
  | { readonly kind: 'remove'; readonly slug: string }
  | { readonly kind: 'rebuild'; readonly agent: AgentRow; readonly reason: string }
  | { readonly kind: 'update'; readonly agent: AgentRow };

export interface DiffPlan {
  readonly actions: readonly DiffAction[];
}

export function diffSnapshots(
  oldSnap: ConfigSnapshot | undefined,
  newSnap: ConfigSnapshot,
): DiffPlan {
  const actions: DiffAction[] = [];

  const oldBySlug = new Map<string, AgentRow>(
    (oldSnap?.agents ?? []).map((a) => [a.slug, a]),
  );
  const newBySlug = new Map<string, AgentRow>(
    newSnap.agents.map((a) => [a.slug, a]),
  );

  const oldPluginsByAgent = groupBy(
    (oldSnap?.agentPlugins ?? []).filter((p) => p.enabled),
    (p) => p.agentId,
  );
  const newPluginsByAgent = groupBy(
    newSnap.agentPlugins.filter((p) => p.enabled),
    (p) => p.agentId,
  );

  const oldBindingsByAgent = groupBy(
    oldSnap?.channelBindings ?? [],
    (b) => b.agentId,
  );
  const newBindingsByAgent = groupBy(
    newSnap.channelBindings,
    (b) => b.agentId,
  );

  for (const [slug, newAgent] of newBySlug) {
    const oldAgent = oldBySlug.get(slug);

    // Treat `disabled` as absent from the registry.
    const wasEnabled = !!oldAgent && oldAgent.status === 'enabled';
    const isEnabled = newAgent.status === 'enabled';

    if (!wasEnabled && isEnabled) {
      actions.push({ kind: 'add', agent: newAgent });
      continue;
    }
    if (wasEnabled && !isEnabled) {
      actions.push({ kind: 'remove', slug });
      continue;
    }
    if (!isEnabled) continue;

    // Both old and new are enabled. Decide rebuild vs metadata-only update.
    const oldPlugins = oldPluginsByAgent.get(oldAgent!.id) ?? [];
    const newPlugins = newPluginsByAgent.get(newAgent.id) ?? [];

    const reasons = [
      ...runtimeChangeReasons(oldAgent!, newAgent),
      ...graphChangeReasons(oldAgent!.id, newAgent.id, oldSnap, newSnap),
      // #2047/#2056 — the colleagues named in the prompt are built in.
      ...(consultableColleaguesOf(oldAgent!.id, oldSnap).join('\n') ===
      consultableColleaguesOf(newAgent.id, newSnap).join('\n')
        ? []
        : ['consultation_colleagues']),
      // The enabled plugin set IS this agent's authorisation. It reaches the
      // running orchestrator only through a build, so a grant change that
      // produced a metadata-only `update` was persisted, reported as saved
      // and never armed — in both directions.
      ...(equalPlugins(oldPlugins, newPlugins) ? [] : ['plugin_grants']),
    ];
    if (reasons.length > 0) {
      actions.push({
        kind: 'rebuild',
        agent: newAgent,
        reason: reasons.join('+'),
      });
      continue;
    }

    const oldBindings = oldBindingsByAgent.get(oldAgent!.id) ?? [];
    const newBindings = newBindingsByAgent.get(newAgent.id) ?? [];

    // #978 — `privacy_profile` is reserved and not enforced, so it is no
    // rebuild reason (see `runtimeChangeReasons`). It still has to refresh the
    // registry's cached row: `/operator/agents/resolve-channel` reports the
    // value from there, and emitting no action would leave it stale.
    if (
      !equalBindings(oldBindings, newBindings) ||
      oldAgent!.privacyProfile !== newAgent.privacyProfile
    ) {
      actions.push({ kind: 'update', agent: newAgent });
    }
  }

  for (const [slug, oldAgent] of oldBySlug) {
    if (newBySlug.has(slug)) continue;
    if (oldAgent.status !== 'enabled') continue;
    actions.push({ kind: 'remove', slug });
  }

  return { actions };
}

/**
 * Execute a single `add` / `rebuild` action: build a fresh
 * `BuiltOrchestrator` for the Agent. Wrapped by the caller in a try/catch
 * so a throw is isolated to this Agent (T022). Pure factory — no registry
 * mutation.
 */
export function buildForAgent(
  agent: AgentRow,
  deps: OrchestratorDeps,
  runtime: Omit<AgentRuntimeConfig, 'agentId'>,
  /** Wave 8 — this agent's resolved direct-answer persona skills (caller
   *  resolves from `GraphIndex.personaSkillsByAgent`; per-agent, so passed
   *  separately from the shared `runtime`/`deps`). */
  personaSkills?: readonly OrchestratorPersonaSkill[],
  /** The plugin ids this agent is granted (enabled `agent_plugins` rows).
   *  Passed separately for the same reason as `personaSkills`: it is per-agent
   *  and the caller is the one holding the snapshot. Omitted ⇒ ungated. */
  grantedPluginIds?: readonly string[],
  /** #2047/#2056 — the colleagues this agent may consult, by name, for its
   *  prompt (`consultableColleaguesOf`). Omitted ⇒ none. */
  consultableColleagues?: readonly string[],
): BuiltOrchestrator {
  // Agent Builder P5 — overlay the agent's persisted model_routing onto the
  // platform default: `main` overrides the model, `triage` mode adds per-turn
  // Haiku→Sonnet/Opus routing. Falls back to the platform runtime when unset.
  const routing = resolveAgentModelRouting(agent.modelRouting);

  // The orchestrator hands `model` to a SINGLE concrete provider adapter, which
  // sends it RAW to the wire API (no ref→modelId resolution in the send path).
  // The Admin picker stores a provider-qualified id / alias, so resolve the
  // per-Agent overlay to the active provider's concrete `modelId` HERE — see
  // `resolveModelIdForProvider` (issue #296).
  //
  // The CLI provider is resolved like any other — its models ARE registered
  // (`claude-cli:opus-cli` etc.), so `resolveModelIdForProvider('claude-cli:opus-cli',
  // 'claude-cli')` → `opus-cli` → (`-cli` stripped downstream) → `opus`, the
  // alias the CLI expects. The old code special-cased CLI to pass the ref RAW,
  // which left the picker's `claude-cli:opus-cli` unresolved → `claude-cli:opus`
  // after the strip → an invalid `--model` on every turn (issue #296 BLOCKER).
  //
  // A ref the resolver returns `undefined` for (a registry-known CROSS-provider
  // id, or a legacy bare CLI alias like `opus`) falls through to the raw trimmed
  // ref. Cross-provider picks are rejected at WRITE time (the model-routing /
  // sub-agent validators are scoped to the active provider, issue #296 MAJOR),
  // so a cross-provider ref never reaches here for a fresh write; the raw
  // fallthrough is what lets a CLI deployment's bare alias (`opus`) run. A
  // registry-UNKNOWN same-context ref is already returned raw by the resolver.
  // The platform default (`runtime.model`, operator-set env) and the hard
  // fallback are CLASS refs since the catalog went live-discovered — they go
  // through `resolveConfiguredModel`, which never lets a class ref reach the
  // wire (it falls back to the nearest served class instead).
  // #1451 — the raw fallthrough above must never hand back a CLASS ref. It is
  // right for an id the curated registry does not list (a custom vendor id, a
  // bare CLI alias); `class:frontier` reaching an adapter is an opaque 404 on
  // every turn. With a provider that serves no model at all every resolver
  // returns undefined, so a tier reports "unresolved" instead of the ref.
  const activeProvider = deps.provider?.id;
  const resolveOverlay = (ref: string | undefined): string | undefined =>
    resolveOverlayModel(ref, activeProvider);

  // Per-instance model resolution (issue #296 AC#2), three tiers:
  //   1. the Agent's `model_routing.main` (operator's per-Agent choice)
  //   2. the global seeded platform default `runtime.model`
  //      (= `orchestrator_model` install config = `ORCHESTRATOR_MODEL` env)
  //   3. `DEFAULT_ORCHESTRATOR_MODEL` — guards against an empty / whitespace
  //      platform default so the turn loop never gets an empty model id.
  // #1033 W2 — the model POLICY sits above the routing overlay: an explicit
  // primary pins the model (and effort) and switches triage off; `auto`
  // leaves the three tiers below exactly as they were. An explicit primary on
  // a provider other than the active one is deferred (effort still applies)
  // until the turn loop can switch providers — W3 — and says so in the log
  // rather than quietly running the auto model under the policy's name.
  const modelPolicy = agent.modelPolicy ?? DEFAULT_MODEL_POLICY;
  const policy = resolveModelPolicyRuntime(modelPolicy, activeProvider);
  // #1033 W3 — with a provider pool the turn loop switches providers itself
  // (`primaryRef` below); without one an explicit primary on another
  // provider can only be deferred, and the log says so.
  if (policy.deferredProvider !== undefined && !deps.providerPool) {
    console.warn(
      `[registry] agent '${agent.slug}': model policy names provider '${policy.deferredProvider}' but the active provider is '${activeProvider ?? 'unknown'}' and no provider pool is wired — running the auto-resolved model`,
    );
  }
  // #1451 — no `|| DEFAULT_ORCHESTRATOR_MODEL` tail: that default IS a class
  // ref, so it used to be the very value that reached the wire when nothing
  // resolved. An Agent with no servable model fails to build instead; the
  // caller isolates the throw per Agent (T022) and the error names the ref,
  // the provider and the Agent so the operator can fix the setting.
  // `policy.model` goes through `concrete` too. A pinned primary is a concrete
  // id by construction (write-time validation), so this changes nothing today
  // — it is what keeps the guard TOTAL rather than true-by-luck for one tier.
  const model = resolveAgentRunModel(agent, activeProvider, runtime.model);
  if (model === undefined) {
    // Name the SETTING the operator edits, not a sentence: the error text
    // reads `… — set <configKey> to a concrete model id of '<provider>'`.
    const configKey =
      routing.model?.trim()
        ? `model_routing.main of agent '${agent.slug}'`
        : 'ORCHESTRATOR_MODEL';
    throw new UnresolvedModelRefError(
      // The ref the operator would recognise as theirs.
      routing.model?.trim() || runtime.model?.trim() || DEFAULT_ORCHESTRATOR_MODEL,
      activeProvider ?? 'unknown',
      configKey,
    );
  }

  // Resolve the per-turn routing sub-models the same way. Any sub-model that
  // does not resolve to the active provider falls back to the resolved `model`
  // so every id the turn loop sends is a valid same-provider `modelId`.
  // A pinned primary turns triage OFF: routing is part of `auto`.
  const overlayRouting =
    routing.modelRouting && !policy.pinned
      ? {
          classifierModel:
            resolveOverlay(routing.modelRouting.classifierModel) ?? model,
          simpleModel: resolveOverlay(routing.modelRouting.simpleModel) ?? model,
          complexModel: resolveOverlay(routing.modelRouting.complexModel) ?? model,
        }
      : undefined;

  return buildOrchestratorForAgent(
    {
      agentId: agent.slug,
      // #2045 — the speaker every answer of this agent carries.
      speaker: speakerFor(agent),
      ...(runtime.agentDirectory ? { agentDirectory: runtime.agentDirectory } : {}),
      // ADR-0365 — the instance default holds the base modules only (asked live).
      ...(runtime.isInstanceDefault ? { isInstanceDefault: runtime.isInstanceDefault } : {}),
      ...(runtime.baseModulesOnly === true ? { baseModulesOnly: true } : {}),
      // #2042 — the active users' names; a namesake own name stays masked.
      ...(runtime.humanNames ? { humanNames: runtime.humanNames } : {}),
      ...(consultableColleagues && consultableColleagues.length > 0 ? { consultableColleagues } : {}),
      model,
      maxTokens: runtime.maxTokens,
      maxToolIterations: runtime.maxToolIterations,
      // Per-turn model routing: prefer the agent's own persisted routing
      // (Agent Builder P5); otherwise fall back to the platform default
      // `runtime.modelRouting` so registry-managed orchestrators still emit
      // `turn_routing` and the UI renders the Haiku-triage badge (origin/main).
      ...((overlayRouting ?? (policy.pinned ? undefined : runtime.modelRouting))
        ? { modelRouting: overlayRouting ?? runtime.modelRouting }
        : {}),
      // #1033 — the policy's effort rides on every request of this agent.
      ...(policy.effort !== undefined ? { effort: policy.effort } : {}),
      // #1033 W3 — the policy's providers. An explicit primary is handed
      // through as a ref (the turn loop resolves it via the pool, so a
      // primary on another provider actually runs there); the fallback is
      // the explicit ref, or — for `auto` — the auto-resolved model on the
      // active provider, which only matters when the primary sits elsewhere
      // (the orchestrator withholds a fallback identical to the primary).
      ...(isModelRef(modelPolicy.primary) ? { primaryRef: modelPolicy.primary } : {}),
      // `activeProvider` is undefined on hosts (and test fixtures) that build
      // without a provider; an `auto` fallback then has no provider to name
      // and is simply not offered — the pre-W3 behaviour.
      ...(activeProvider !== undefined && fallbackRefFor(modelPolicy, model, activeProvider)
        ? { fallbackRef: fallbackRefFor(modelPolicy, model, activeProvider)! }
        : {}),
      ...(agent.instructionsByFamily ? { identityByFamily: agent.instructionsByFamily } : {}),
      ...(fallbackVisionFor(modelPolicy) !== undefined
        ? { fallbackVisionSupported: fallbackVisionFor(modelPolicy)! }
        : {}),
      ...(runtime.loopRepeatSoft !== undefined
        ? { loopRepeatSoft: runtime.loopRepeatSoft }
        : {}),
      ...(runtime.loopRepeatHard !== undefined
        ? { loopRepeatHard: runtime.loopRepeatHard }
        : {}),
      ...(runtime.maxTurnSeconds !== undefined
        ? { maxTurnSeconds: runtime.maxTurnSeconds }
        : {}),
      // OM-104 / #1077: registry-built agents (with a DB, that includes the web
      // chat's fallback agent) take the same CLI turn budget as the default agent.
      ...(runtime.cliTurnSeconds !== undefined
        ? { cliTurnSeconds: runtime.cliTurnSeconds }
        : {}),
      ...(personaSkills?.length ? { personaSkills } : {}),
      // #914 — the agent's authored behaviour text. Blank/absent falls
      // through to the platform-wide assistant identity, so an agent that
      // never authored one behaves exactly as it did before.
      ...(agent.instructions?.trim()
        ? { identityInstructions: agent.instructions.trim() }
        : {}),
      // #1878 — without authored behaviour text the compiled sections extend
      // the platform identity rather than replace it.
      ...(agent.identityHasOwnInstructions === false ? { identityReplacesBase: false } : {}),
      // #967 — the agent's authored NAME. Layered onto whichever identity
      // text applies rather than replacing it, so a bot that was given a name
      // introduces itself under that name without losing the behaviour the
      // platform (or its own instructions) already describe.
      ...(agent.identityName?.trim()
        ? { identityName: agent.identityName.trim() }
        : {}),
      // #967 follow-up — the agent's authored Steckbrief. Layered on like the
      // name (never replacing the behaviour text), so an operator who filled in
      // what the agent IS gets a bot that can actually say it.
      ...(agent.identityShortDescription?.trim()
        ? { identityShortDescription: agent.identityShortDescription.trim() }
        : {}),
      ...(agent.identityLongDescription?.trim()
        ? { identityLongDescription: agent.identityLongDescription.trim() }
        : {}),
      // The agent's own answer-size level. A SLOT: when set it replaces the
      // installation default inside `buildOrchestratorForAgent`, so exactly
      // one verbosity block ever reaches the prompt.
      ...(agent.answerVerbosity ? { answerVerbosity: agent.answerVerbosity } : {}),
      // #1876 — the operator switched this agent's fast lane off.
      ...(agent.fastLane === false ? { fastLane: false } : {}),
      // #2043 — the agent's own language (a facilitator's refusal text).
      ...(agent.identityLanguage ? { identityLanguage: agent.identityLanguage } : {}),
      // #1569 — the agent's own quality settings, so the Quality Guard plugin
      // resolves per agent instead of always answering with its default.
      ...(agent.quality ? { quality: agent.quality } : {}),
      // W5 memory-ACL — the agent's own rollout mode. Omitted here until now,
      // which made `agents.context_memory` a switch with nothing behind it:
      // the column was written, read back into `AgentRow`, echoed by the API
      // and rendered in the UI, and then dropped on the floor at exactly the
      // point where it would have changed behaviour. Every registry-built
      // agent ran the `'off'` default no matter what its row said.
      //
      // Spread conditionally like every other optional above, so an agent on
      // a DB predating migration 0050 (no column → `undefined`) still yields a
      // byte-identical config object.
      ...(agent.contextMemory !== undefined
        ? { contextMemory: agent.contextMemory }
        : {}),
      // The authorisation set. An agent with rows but none enabled yields an
      // EMPTY array, which is meaningful (grant nothing) and must not collapse
      // to `undefined` (grant everything) — hence the explicit presence check
      // on the argument rather than on its length.
      ...(grantedPluginIds !== undefined ? { grantedPluginIds } : {}),
      // #2088 — what the factory keys every omission of the archetype on.
      archetype: archetypeOf(agent),
    },
    deps,
  );
}

/** Wave 8 — maps this agent's persona-skill rows into the cheap+full shape
 *  the Orchestrator's per-turn classifier needs. Co-located with
 *  {@link graphSignature} since both derive agent-scoped data from the same
 *  `skills` + `personaSkillLinks` snapshot slices. */
export function personaSkillsFor(
  skills: readonly SkillRow[],
): OrchestratorPersonaSkill[] {
  return skills.map((s) => ({
    skillId: s.id,
    slug: s.slug,
    name: s.name,
    description: s.description ?? '',
    body: s.body,
  }));
}

/** #1870 — an order-independent key of a policy; absent reads as the default. */
function modelPolicyKey(policy: ModelPolicy | undefined): string {
  const p = policy ?? DEFAULT_MODEL_POLICY;
  const refKey = (v: ModelPolicy['primary'] | ModelPolicy['fallback']): string =>
    isModelRef(v) ? `${v.provider}:${v.model}:${v.effort ?? ''}` : v;
  return `${refKey(p.primary)}|${refKey(p.fallback)}`;
}

function runtimeChangeReasons(oldAgent: AgentRow, newAgent: AgentRow): string[] {
  const reasons: string[] = [];
  // #978 — `privacy_profile` is deliberately NOT a rebuild reason. The value is
  // reserved and not enforced: no runtime path reads it (`AgentRuntimeConfig`
  // has no posture field, nothing branches on `'strict'`). Rebuilding on it
  // rolled every live session of the agent for a change that did nothing. A
  // privacy-only edit is a metadata `update` in `diffSnapshots` instead.
  // Per-agent model routing (Agent Builder P5) changes which model the turn
  // loop selects — a runtime-relevant change warranting a rebuild.
  if (
    JSON.stringify(oldAgent.modelRouting ?? null) !==
    JSON.stringify(newAgent.modelRouting ?? null)
  ) {
    reasons.push('model_routing');
  }
  // #1870 — the model policy (primary, effort, fallback) is applied only when
  // the agent is built. Without this reason a policy save was stored, reported
  // as saved and shown in the UI, while the running agent kept its old model.
  if (modelPolicyKey(oldAgent.modelPolicy) !== modelPolicyKey(newAgent.modelPolicy)) {
    reasons.push('model_policy');
  }
  // #914 — the authored behaviour text IS the opening section of this Agent's
  // system prompt, so changing it is runtime-relevant. Without this reason the
  // edit would be stored, reported as saved, and never actually spoken: the
  // registry would keep serving the Orchestrator built from the old text.
  if (
    (oldAgent.instructions ?? '') !== (newAgent.instructions ?? '') ||
    oldAgent.identityHasOwnInstructions !== newAgent.identityHasOwnInstructions
  ) {
    reasons.push('identity_instructions');
  }
  // #967 — the authored name is part of the system prompt too (it is what the
  // bot calls itself), so a rename has to reach the running Agent. Without
  // this reason the operator would rename the bot in Teams and in the UI and
  // keep hearing the old name in chat until some unrelated edit rebuilt it.
  if ((oldAgent.identityName ?? '') !== (newAgent.identityName ?? '')) {
    reasons.push('identity_display_name');
  }
  // #967 follow-up — the Steckbrief is part of the system prompt too, so the
  // same rule applies as for the name: an edit the operator saved and the UI
  // confirmed must reach the running Agent, or the agent page and the bot go on
  // disagreeing until some unrelated change happens to rebuild it.
  if (
    (oldAgent.identityShortDescription ?? '') !==
    (newAgent.identityShortDescription ?? '')
  ) {
    reasons.push('identity_short_description');
  }
  if (
    (oldAgent.identityLongDescription ?? '') !==
    (newAgent.identityLongDescription ?? '')
  ) {
    reasons.push('identity_long_description');
  }
  // The answer-size level is spliced into the system prompt, so a change has
  // to reach the running Agent — the same silent-no-op rule as for the name.
  if ((oldAgent.answerVerbosity ?? null) !== (newAgent.answerVerbosity ?? null)) {
    reasons.push('identity_verbosity');
  }
  // #2043 — the agent's language is baked into the built agent as well.
  if ((oldAgent.identityLanguage ?? null) !== (newAgent.identityLanguage ?? null)) {
    reasons.push('identity_language');
  }
  // #1569 — the quality settings decide what the Quality Guard adds to the
  // prompt, so a change has to rebuild the Agent like the text it compiles to.
  if (JSON.stringify(oldAgent.quality ?? null) !== JSON.stringify(newAgent.quality ?? null)) {
    reasons.push('identity_quality');
  }
  // W5 memory-ACL — the mode decides which memory stack every turn of this
  // Agent gets, so it is as runtime-relevant as the model. The rebuild is the
  // second half of the fix above: forwarding the value only helps agents built
  // AFTER the flip, and an operator who switches a live agent to `enforce`
  // would otherwise keep the un-partitioned stack until something unrelated
  // happened to rebuild it — i.e. a memory-isolation switch that reports
  // success and does not isolate.
  if ((oldAgent.contextMemory ?? 'off') !== (newAgent.contextMemory ?? 'off')) {
    reasons.push('context_memory');
  }
  // `name` / `description` are display-only and never warrant a rebuild —
  // they would invalidate sessions for no semantic gain.
  return reasons;
}

/**
 * Agent Builder graph (P0): rebuild when an agent's sub-agents, tool grants,
 * or any skill referenced by those sub-agents changed. These define what the
 * orchestrator (and its LocalSubAgents) can do, so a change is runtime-
 * relevant. Schedules are intentionally excluded — they are consumed by the
 * cron worker, not baked into the orchestrator build.
 */
function graphChangeReasons(
  oldAgentId: string,
  newAgentId: string,
  oldSnap: ConfigSnapshot | undefined,
  newSnap: ConfigSnapshot,
): string[] {
  const oldSig = graphSignature(oldAgentId, oldSnap);
  const newSig = graphSignature(newAgentId, newSnap);
  return oldSig === newSig ? [] : ['graph'];
}

/**
 * Deterministic fingerprint of an agent's graph wiring within one snapshot:
 * its sub-agents, the tool grants targeting the agent or those sub-agents,
 * its Wave 8 direct-answer persona-skill links, and the bodies of any skills
 * referenced either way. Order-independent (everything is sorted) so it
 * captures semantic, not row-order, change.
 */
function graphSignature(
  agentId: string,
  snap: ConfigSnapshot | undefined,
): string {
  const subAgents: readonly SubAgentRow[] = (snap?.subAgents ?? []).filter(
    (s) => s.parentAgentId === agentId,
  );
  const subAgentIds = new Set(subAgents.map((s) => s.id));
  const personaLinks: readonly PersonaSkillRow[] = (
    snap?.personaSkillLinks ?? []
  ).filter((l) => l.agentId === agentId);
  const skillIds = new Set([
    ...subAgents.map((s) => s.skillId).filter((id): id is string => !!id),
    ...personaLinks.map((l) => l.skillId),
  ]);

  const grants: readonly ToolGrantRow[] = (snap?.toolGrants ?? []).filter(
    (g) =>
      (g.agentId !== null && g.agentId === agentId) ||
      (g.subAgentId !== null && subAgentIds.has(g.subAgentId)),
  );

  const skills: readonly SkillRow[] = (snap?.skills ?? []).filter((sk) =>
    skillIds.has(sk.id),
  );

  const subPart = subAgents
    .map(
      (s) =>
        `${s.id}|${s.name}|${s.skillId ?? ''}|${s.model ?? ''}|${
          s.maxTokens ?? ''
        }|${s.maxIterations ?? ''}|${s.systemPromptOverride ?? ''}|${s.status}`,
    )
    .sort();
  const grantPart = grants
    .map(
      (g) =>
        `${g.agentId ?? ''}|${g.subAgentId ?? ''}|${g.toolKind}|${g.toolRef}|${
          g.mcpServerId ?? ''
        }|${JSON.stringify(g.config)}`,
    )
    .sort();
  const skillPart = skills
    .map(
      (sk) => `${sk.id}|${sk.name}|${sk.body}|${JSON.stringify(sk.frontmatter)}`,
    )
    .sort();
  // Catches add/remove/reorder even when the skill body itself is unchanged
  // (skillPart alone wouldn't see a link that disappeared).
  const personaPart = personaLinks
    .map((l) => `${l.agentId}|${l.skillId}|${l.position}`)
    .sort();

  // Epic #459 W4 (issue #456): a bind/unbind of a skill capability contract
  // changes the tool surface of every agent using that skill — include the
  // bindings of this agent's referenced skills so reload() rebuilds it.
  const serverStatusById = new Map(
    (snap?.mcpServers ?? []).map((s) => [s.id, s.status] as const),
  );
  const bindingPart = (snap?.skillToolBindings ?? [])
    .filter((b) => skillIds.has(b.skillId))
    .map(
      (b) =>
        // boundAt + server status included (codex fold): a re-bind touch or a
        // server enable/disable must rebuild binding-only agents too.
        `${b.skillId}|${b.contract}|${b.mcpServerId}|${b.toolName}|${b.boundAt.toISOString()}|${
          serverStatusById.get(b.mcpServerId) ?? ''
        }`,
    )
    .sort();

  return JSON.stringify({ subPart, grantPart, skillPart, personaPart, bindingPart });
}

function equalPlugins(
  a: readonly AgentPluginRow[],
  b: readonly AgentPluginRow[],
): boolean {
  if (a.length !== b.length) return false;
  const aKey = a
    .map((p) => `${p.pluginId}:${JSON.stringify(p.config)}`)
    .sort();
  const bKey = b
    .map((p) => `${p.pluginId}:${JSON.stringify(p.config)}`)
    .sort();
  return aKey.every((k, i) => k === bKey[i]);
}

function equalBindings(
  a: readonly ChannelBindingRow[],
  b: readonly ChannelBindingRow[],
): boolean {
  if (a.length !== b.length) return false;
  const aKey = a.map((bnd) => `${bnd.channelType}|${bnd.channelKey}`).sort();
  const bKey = b.map((bnd) => `${bnd.channelType}|${bnd.channelKey}`).sort();
  return aKey.every((k, i) => k === bKey[i]);
}

function groupBy<T, K>(
  items: readonly T[],
  keyFn: (item: T) => K,
): Map<K, T[]> {
  const out = new Map<K, T[]>();
  for (const item of items) {
    const key = keyFn(item);
    const list = out.get(key);
    if (list) list.push(item);
    else out.set(key, [item]);
  }
  return out;
}
