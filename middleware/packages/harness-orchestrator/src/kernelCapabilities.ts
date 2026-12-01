/**
 * ADR-0365 — which kernel-registered tools an agent holds without a grant
 * (the base modules), and which ones are kernel capabilities it holds only
 * through an explicit grant row.
 *
 * A base module reaches no system outside the instance, writes nothing outside
 * the agent's own envelope, executes no code, publishes nothing and starts
 * nothing that runs later. Putting a tool on {@link BASE_MODULE_TOOL_NAMES} is
 * an architecture decision and needs a new ADR.
 *
 * A kernel capability is granted like a plugin: an `agent_plugins` row whose
 * `plugin_id` is {@link kernelCapabilityGrantId} (`kernel:<capability>`).
 *
 * The names of tools registered in `middleware/src` (routines, triggers,
 * credential broker, self-extension) are spelled here as literals because this
 * package cannot import them; `middleware/test/defaultAgentBaseModules.test.ts`
 * checks them against their constants. That list of kernel registrations is
 * kept by hand: a new `register` call without an owner must be added there and
 * classified here, or it is refused for every agent with a grant set.
 */

/** Tools every agent of the archetype `standard` holds, the instance default included. */
export const BASE_MODULE_TOOL_NAMES: ReadonlySet<string> = new Set([
  'memory',
  'read_attachment',
  'ask_user_choice',
  'suggest_follow_ups',
  'get_chat_participants',
  'consult',
  'query_knowledge_graph',
  'query_dataset',
  // The side channel that shows what the agent's own read tools returned
  // (spec 2042 §5.13); it reaches nothing by itself.
  'deliver_data',
]);

/** Kernel capability id → the tools it unlocks. */
export const KERNEL_CAPABILITY_TOOLS = {
  sandbox: ['execute'],
  publish: ['publish', 'publish_rollback'],
  processMemory: ['write_process', 'edit_process', 'query_processes', 'run_stored_process'],
  routines: ['manage_routine'],
  triggers: ['on_event', 'wake_at', 'wake_every', 'list_triggers', 'cancel_trigger'],
  transcription: ['transcribe_recording'],
  calendar: ['find_free_slots', 'book_meeting'],
  selfExtension: ['request_self_extension'],
} as const satisfies Record<string, readonly string[]>;

export type KernelCapabilityId = keyof typeof KERNEL_CAPABILITY_TOOLS;

/** Display names, for the agent editor and the first-run picker (plugin names are English too). */
export const KERNEL_CAPABILITY_NAMES: Readonly<Record<KernelCapabilityId, string>> = {
  sandbox: 'Code sandbox',
  publish: 'Publish web apps',
  processMemory: 'Process memory',
  routines: 'Routines',
  triggers: 'Triggers',
  transcription: 'Transcription',
  calendar: 'Calendar (find slots, book meetings)',
  selfExtension: 'Self-extension requests',
};

export const KERNEL_CAPABILITY_IDS: readonly KernelCapabilityId[] = Object.freeze(
  Object.keys(KERNEL_CAPABILITY_TOOLS) as KernelCapabilityId[],
);

/**
 * Kernel tools with a grant model of their own, checked by their handler and
 * offer predicate (the credential broker, ADR-0290). Not base modules: the
 * instance default does not hold them.
 */
export const SELF_GATED_KERNEL_TOOL_NAMES: ReadonlySet<string> = new Set([
  'credential_request',
  'credential_ask',
]);

const KERNEL_GRANT_PREFIX = 'kernel:';

/** The `agent_plugins.plugin_id` that grants a kernel capability. */
export function kernelCapabilityGrantId(capability: KernelCapabilityId): string {
  return `${KERNEL_GRANT_PREFIX}${capability}`;
}

/** True for a grant id of a known kernel capability. */
export function isKernelCapabilityGrantId(id: string): boolean {
  if (!id.startsWith(KERNEL_GRANT_PREFIX)) return false;
  return (KERNEL_CAPABILITY_IDS as readonly string[]).includes(id.slice(KERNEL_GRANT_PREFIX.length));
}

const CAPABILITY_OF_TOOL: ReadonlyMap<string, KernelCapabilityId> = new Map(
  KERNEL_CAPABILITY_IDS.flatMap((cap) => KERNEL_CAPABILITY_TOOLS[cap].map((tool) => [tool, cap] as const)),
);

/** The capability a kernel tool belongs to; `undefined` for base, self-gated or unknown tools. */
export function kernelCapabilityOfTool(name: string): KernelCapabilityId | undefined {
  return CAPABILITY_OF_TOOL.get(name);
}

/** Every kernel tool name this module classifies (base, capability or self-gated). */
export function classifiedKernelToolNames(): ReadonlySet<string> {
  return new Set([...BASE_MODULE_TOOL_NAMES, ...CAPABILITY_OF_TOOL.keys(), ...SELF_GATED_KERNEL_TOOL_NAMES]);
}

export interface KernelToolGrantInput {
  /** The agent's grant set; `undefined` = the ungated legacy build. */
  readonly grantedIds: ReadonlySet<string> | undefined;
  /** The agent holds the base modules and nothing else (instance default, registry-less boot). */
  readonly baseModulesOnly: boolean;
}

/**
 * May an agent call the kernel-registered tool `name` (a tool no plugin owns)?
 * An unknown kernel tool is refused whenever a grant set exists: a tool the
 * kernel forgot to classify must not become reach by omission.
 */
export function isKernelToolGranted(name: string, input: KernelToolGrantInput): boolean {
  if (BASE_MODULE_TOOL_NAMES.has(name)) return true;
  if (input.baseModulesOnly) return false;
  if (input.grantedIds === undefined) return true;
  if (SELF_GATED_KERNEL_TOOL_NAMES.has(name)) return true;
  const capability = CAPABILITY_OF_TOOL.get(name);
  return capability !== undefined && input.grantedIds.has(kernelCapabilityGrantId(capability));
}

/** One kernel capability as the grant pickers list it next to capability plugins. */
export interface KernelCapabilityEntry {
  readonly id: string;
  readonly name: string;
  readonly tools: readonly string[];
}

export function kernelCapabilityEntries(): KernelCapabilityEntry[] {
  return KERNEL_CAPABILITY_IDS.map((cap) => ({
    id: kernelCapabilityGrantId(cap),
    name: KERNEL_CAPABILITY_NAMES[cap],
    tools: [...KERNEL_CAPABILITY_TOOLS[cap]],
  }));
}
