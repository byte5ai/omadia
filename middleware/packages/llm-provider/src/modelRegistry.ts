/**
 * Global, provider-qualified model registry — the single source of truth for
 * "which models exist, who serves them, and what they can do" across every
 * provider (phase 3 of docs/plans/llm-provider-interface-plan.md).
 *
 * It exists so the rest of the middleware can stop hard-coding `claude-*`
 * literals: a caller asks for a *class* (`class:frontier`), a *role default*, a
 * provider-qualified id (`openai:gpt-4.1`), or a legacy builder slug (`opus`),
 * and the registry resolves it to a concrete `ModelInfo`. The resolution layer
 * is what lets an admin connect OpenAI and have orchestrator/subagent/builder
 * pick OpenAI models by class instead of by vendor id.
 *
 * Scope boundary: this registry holds *resolution* metadata (provider, vendor
 * id, class, output cap, context window, vision). It deliberately does NOT hold
 * pricing — that lives in `@idaria/usage-telemetry` (the existing Anthropic
 * price tables; OpenAI tables land in phase 5) and must not be duplicated here.
 *
 * The data below is maintained reference data (last reviewed 2026-06-13).
 * Model availability/specs drift; update here when a provider ships a model.
 * The data is validated + frozen at module load: duplicate ids/aliases, cross-
 * namespace collisions, malformed ids, `class:`-prefixed ids/aliases, and an
 * ambiguous class default all throw at boot rather than misroute at runtime.
 */

import type {
  ModelClass,
  ModelInfo,
  ModelRole,
  ProviderId,
} from '@idaria/llm-provider-api';

// Re-export the contract types so existing `@idaria/llm-provider` consumers keep
// importing them from here (and via the package index). The declarations moved to
// the versioned contract package `@idaria/llm-provider-api`; the runtime registry
// below (validation, indices, overlay, resolution) is unchanged.
export type { ModelClass, ModelInfo, ModelRole, ProviderId };

// ---------------------------------------------------------------------------
// Registry data (maintained reference data — reviewed 2026-06-13)
// ---------------------------------------------------------------------------

// EMPTY BY DESIGN ("everything is a plugin" migration). This package is now
// provider-AGNOSTIC: it ships ZERO built-in models. Providers + their models are
// contributed at runtime through the `LlmProviderCatalog` overlay
// (`registerExternalModels`) — by the app's bundled built-in providers
// (middleware `platform/builtinLlmProviders.ts`: anthropic/openai/mistral) and by
// installed provider plugins (e.g. byte5ai/idaria-llm-minimax). All lookups below
// fall through to the overlay. Tests register their own fixtures/built-ins.
const RAW_MODELS: ReadonlyArray<ModelInfo> = [];

/** Default class per functional role. Chosen to match the historical config
 *  defaults (orchestrator/subagent = Opus = frontier; classifier/verifier =
 *  Haiku = fast) so role→class→model resolution is a no-op for the Anthropic
 *  default path. */
export const ROLE_DEFAULT_CLASS: Readonly<Record<ModelRole, ModelClass>> = {
  orchestrator: 'frontier',
  subagent: 'frontier',
  classifier: 'fast',
  verifier: 'fast',
  codegen: 'frontier',
  preview: 'balanced',
};

const CLASS_PREFIX = 'class:';
const VALID_CLASSES: ReadonlyArray<ModelClass> = ['fast', 'balanced', 'frontier'];
const CLASS_REFS = new Set(VALID_CLASSES.map((c) => `${CLASS_PREFIX}${c}`));

// ---------------------------------------------------------------------------
// Validation + immutability — done once at module load (fail-fast at boot).
// ---------------------------------------------------------------------------

/** Assert a model set satisfies every registry invariant, or throw. Shared by
 *  the frozen core load and external (plugin-contributed) registration so both
 *  enforce identical rules — external registration validates the COMBINED set
 *  (core + external) to catch cross-collisions. */
function assertValidModelSet(models: ReadonlyArray<ModelInfo>): void {
  const ids = new Set<string>();
  const aliases = new Set<string>();
  const reserved = (s: string) => s.startsWith(CLASS_PREFIX);
  // (provider, class) → count + default count
  const classCounts = new Map<string, { total: number; defaults: number }>();

  for (const m of models) {
    if (m.id !== `${m.provider}:${m.modelId}`) {
      throw new Error(
        `model registry: id '${m.id}' must equal '<provider>:<modelId>' ('${m.provider}:${m.modelId}')`,
      );
    }
    if (reserved(m.id) || reserved(m.modelId)) {
      throw new Error(`model registry: id/modelId may not start with '${CLASS_PREFIX}' ('${m.id}')`);
    }
    if (ids.has(m.id)) throw new Error(`model registry: duplicate id '${m.id}'`);
    ids.add(m.id);

    const key = `${m.provider}\0${m.class}`;
    const c = classCounts.get(key) ?? { total: 0, defaults: 0 };
    c.total += 1;
    if (m.classDefault === true) c.defaults += 1;
    classCounts.set(key, c);

    for (const a of m.aliases ?? []) {
      if (reserved(a)) {
        throw new Error(`model registry: alias '${a}' may not start with '${CLASS_PREFIX}'`);
      }
      if (aliases.has(a)) throw new Error(`model registry: duplicate alias '${a}'`);
      aliases.add(a);
    }
  }

  // Aliases must not collide with any id or bare modelId (cross-namespace).
  const modelIds = new Set(models.map((m) => m.modelId));
  for (const a of aliases) {
    if (ids.has(a) || modelIds.has(a)) {
      throw new Error(`model registry: alias '${a}' collides with a model id/modelId`);
    }
  }

  // Each (provider, class) with >1 model needs exactly one classDefault, so
  // resolution never depends on array order.
  for (const [key, c] of classCounts) {
    if (c.total > 1 && c.defaults !== 1) {
      const [provider, cls] = key.split('\0');
      throw new Error(
        `model registry: (provider '${provider ?? ''}', class '${cls ?? ''}') has ${String(c.total)} models but ${String(c.defaults)} classDefault — need exactly 1`,
      );
    }
  }

}

function freezeModels(
  models: ReadonlyArray<ModelInfo>,
): ReadonlyArray<ModelInfo> {
  return Object.freeze(
    models.map((m) =>
      Object.freeze({
        ...m,
        ...(m.aliases !== undefined ? { aliases: Object.freeze([...m.aliases]) } : {}),
      }),
    ),
  );
}

function validateAndFreeze(
  models: ReadonlyArray<ModelInfo>,
): ReadonlyArray<ModelInfo> {
  assertValidModelSet(models);
  return freezeModels(models);
}

const MODELS = validateAndFreeze(RAW_MODELS);

// Lookup indices (built once). byModelId holds ALL providers that serve a bare
// id so bare-ref resolution can stay provider-safe instead of first-wins.
const byId = new Map<string, ModelInfo>();
const byModelId = new Map<string, ModelInfo[]>();
const byAlias = new Map<string, ModelInfo>();
for (const m of MODELS) {
  byId.set(m.id, m);
  const list = byModelId.get(m.modelId);
  if (list === undefined) byModelId.set(m.modelId, [m]);
  else list.push(m);
  for (const a of m.aliases ?? []) byAlias.set(a, m);
}

// ---------------------------------------------------------------------------
// External overlay — plugin-contributed models (provider-plugin seam).
//
// The frozen core `MODELS` above is NEVER mutated. Plugin providers (e.g.
// @idaria/plugin-llm-minimax) register their models here at manifest-load; the
// lookups below consult core first, then this overlay. The same invariants are
// enforced against the COMBINED set, so an external model can't collide with a
// core id/alias or break class-default resolution.
// ---------------------------------------------------------------------------

let externalModels: ReadonlyArray<ModelInfo> = Object.freeze([]);
let extById = new Map<string, ModelInfo>();
let extByModelId = new Map<string, ModelInfo[]>();
let extByAlias = new Map<string, ModelInfo>();

function rebuildExternalIndices(): void {
  extById = new Map();
  extByModelId = new Map();
  extByAlias = new Map();
  for (const m of externalModels) {
    extById.set(m.id, m);
    const list = extByModelId.get(m.modelId);
    if (list === undefined) extByModelId.set(m.modelId, [m]);
    else list.push(m);
    for (const a of m.aliases ?? []) extByAlias.set(a, m);
  }
}

/** Register externally-defined (plugin-contributed) models into the overlay.
 *  Validates the full combined set (core + all external) and returns a dispose
 *  function that removes exactly these additions. No-op for an empty list. */
export function registerExternalModels(
  models: ReadonlyArray<ModelInfo>,
): () => void {
  if (models.length === 0) return () => {};
  const additions = freezeModels(models);
  const nextExternal = [...externalModels, ...additions];
  assertValidModelSet([...MODELS, ...nextExternal]);
  externalModels = Object.freeze(nextExternal);
  rebuildExternalIndices();
  return () => {
    const ids = new Set(additions.map((m) => m.id));
    externalModels = Object.freeze(
      externalModels.filter((m) => !ids.has(m.id)),
    );
    rebuildExternalIndices();
  };
}

/** Drop all externally-registered models (test/teardown helper). */
export function clearExternalModels(): void {
  externalModels = Object.freeze([]);
  rebuildExternalIndices();
}

/** Core + overlay, core first. */
function combinedModels(): ReadonlyArray<ModelInfo> {
  return externalModels.length === 0 ? MODELS : [...MODELS, ...externalModels];
}

/** Bare-id owners across core + overlay (core owners first). */
function ownersOf(modelId: string): ModelInfo[] {
  return [
    ...(byModelId.get(modelId) ?? []),
    ...(extByModelId.get(modelId) ?? []),
  ];
}

// ---------------------------------------------------------------------------
// Lookups
// ---------------------------------------------------------------------------

/** All registered models (frozen, read-only) — core + external overlay. */
export function listModels(): ReadonlyArray<ModelInfo> {
  return combinedModels();
}

export function listModelsByProvider(
  provider: ProviderId,
): ReadonlyArray<ModelInfo> {
  return combinedModels().filter((m) => m.provider === provider);
}

export function listModelsByClass(cls: ModelClass): ReadonlyArray<ModelInfo> {
  return combinedModels().filter((m) => m.class === cls);
}

/** Exact provider-qualified id lookup (`anthropic:claude-opus-4-8`). */
export function getModel(id: string): ModelInfo | undefined {
  return byId.get(id) ?? extById.get(id);
}

/** The canonical model of a class for a provider. When a provider has >1 model
 *  of the class the one flagged `classDefault` is returned (boot-validated to be
 *  exactly one); a sole model is returned directly. */
export function modelForClass(
  cls: ModelClass,
  provider: ProviderId,
): ModelInfo | undefined {
  const candidates = combinedModels().filter(
    (m) => m.class === cls && m.provider === provider,
  );
  if (candidates.length <= 1) return candidates[0];
  return candidates.find((m) => m.classDefault === true) ?? candidates[0];
}

/** Resolve a bare vendor id (`gpt-4.1`) provider-safely. With one owner, return
 *  it; with several (an openai-compatible server reusing a vendor id) prefer
 *  `defaultProvider`, else return undefined rather than guess. */
function resolveBareModelId(
  modelId: string,
  defaultProvider: ProviderId | undefined,
): ModelInfo | undefined {
  const owners = ownersOf(modelId);
  if (owners.length === 0) return undefined;
  if (owners.length === 1) return owners[0];
  if (defaultProvider !== undefined) {
    return owners.find((m) => m.provider === defaultProvider);
  }
  return undefined;
}

/**
 * Resolve any model reference to a concrete `ModelInfo`, or `undefined` if it
 * cannot be resolved. Accepted reference forms (in precedence order):
 *  - `class:<fast|balanced|frontier>` (and ONLY those exact strings) → the
 *    class's model for `defaultProvider` (default `anthropic`), so existing
 *    class-declaring manifests keep getting the same Anthropic model until a
 *    provider is explicitly pinned. Any other `class:*` falls through to a
 *    concrete lookup (it is not a reserved class ref).
 *  - `<provider>:<modelId>` → exact provider-qualified id.
 *  - a registered legacy alias (`opus`/`sonnet`/`haiku`).
 *  - a bare vendor id (`claude-opus-4-8`, `gpt-4.1`), provider-safe.
 */
export function resolveModelRef(
  ref: string,
  opts?: { readonly defaultProvider?: ProviderId },
): ModelInfo | undefined {
  if (CLASS_REFS.has(ref)) {
    const cls = ref.slice(CLASS_PREFIX.length) as ModelClass;
    return modelForClass(cls, opts?.defaultProvider ?? 'anthropic');
  }
  // exact provider-qualified id (core, then overlay)
  const exact = byId.get(ref) ?? extById.get(ref);
  if (exact !== undefined) return exact;
  // legacy alias (core, then overlay)
  const alias = byAlias.get(ref) ?? extByAlias.get(ref);
  if (alias !== undefined) return alias;
  // bare vendor id (provider-safe)
  return resolveBareModelId(ref, opts?.defaultProvider);
}

/** Resolve a role to a model for a provider via the role's default class. */
export function resolveRole(
  role: ModelRole,
  provider: ProviderId,
): ModelInfo | undefined {
  return modelForClass(ROLE_DEFAULT_CLASS[role], provider);
}

/** True only for the exact reserved class refs `class:fast|balanced|frontier`. */
export function isClassRef(ref: string): boolean {
  return CLASS_REFS.has(ref);
}

/**
 * Coerce a model reference to one served by `providerId`, returning a bare
 * vendor id. Used when a host-configured model (e.g. `claude-opus-4-8`, a
 * frontier model) must run on a different provider (e.g. OpenAI): the model is
 * remapped to that provider's same-class model (`frontier` → `gpt-4.1`). This
 * is what lets sub-agents configured with a Claude model still run when the
 * host provider is OpenAI.
 *
 *  - already served by `providerId` → its bare `modelId`.
 *  - known but served by another provider → that provider's same-class model.
 *  - unknown to the registry (custom / openai-compatible) → returned unchanged.
 */
export function coerceModelToProvider(
  model: string,
  providerId: ProviderId,
): string {
  const info = resolveModelRef(model, { defaultProvider: providerId });
  if (info === undefined) return model;
  if (info.provider === providerId) return info.modelId;
  const equivalent = modelForClass(info.class, providerId);
  return equivalent?.modelId ?? info.modelId;
}
