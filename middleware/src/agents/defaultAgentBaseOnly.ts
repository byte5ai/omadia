import type { ReachGrants } from './agentReach.js';
import type { ProposedGrants } from './broadReachGate.js';
import type { ReachPluginRow } from './agentReachSources.js';

/**
 * ADR-0366 — the instance default agent holds the base modules and nothing
 * else. Every write that would give it more is refused with HTTP 409 and this
 * typed error: a plugin or kernel capability grant (`agent_plugins`), an MCP
 * tool grant, or making an agent that holds such grants the instance default.
 *
 * A write that only takes grants away still passes, so an instance upgraded
 * with grants on its default (kept, but not built) can be cleaned up step by
 * step.
 */
export const DEFAULT_AGENT_BASE_ONLY = 'default_agent_base_only';

export interface DefaultAgentBaseOnlyBody {
  readonly error: typeof DEFAULT_AGENT_BASE_ONLY;
  readonly message: string;
  readonly slug: string;
  /** What the refused write would give the instance default (`plugin:<id>`, `mcp:<server>/<tool>`). */
  readonly grants: readonly string[];
}

function enabledPluginIds(rows: readonly ReachPluginRow[]): Set<string> {
  return new Set(rows.filter((r) => r.enabled).map((r) => r.pluginId));
}

/** The grants a change adds to the agent: newly enabled plugins and added MCP tool grants. */
export function grantsAddedBy(
  currentPlugins: readonly ReachPluginRow[],
  proposed: ProposedGrants | undefined,
): string[] {
  if (!proposed) return [];
  const before = enabledPluginIds(currentPlugins);
  const plugins = proposed.plugins
    ? [...enabledPluginIds(proposed.plugins)].filter((id) => !before.has(id)).map((id) => `plugin:${id}`)
    : [];
  const mcp = (proposed.addMcpToolGrants ?? []).map((g) => `mcp:${g.mcpServerId}/${g.toolName}`);
  return [...plugins, ...mcp];
}

/** Every grant an agent holds beyond the base modules. */
export function grantsHeld(grants: ReachGrants): string[] {
  return [
    ...[...enabledPluginIds(grants.plugins)].map((id) => `plugin:${id}`),
    ...grants.mcpToolGrants.map((g) => `mcp:${g.mcpServerId}/${g.toolName}`),
  ];
}

export function defaultAgentBaseOnlyRefusal(
  slug: string,
  grants: readonly string[],
  change: 'grant' | 'default_agent',
): DefaultAgentBaseOnlyBody {
  const what =
    change === 'grant'
      ? `agent "${slug}" is the instance default agent and holds the base modules only`
      : `agent "${slug}" holds grants beyond the base modules and cannot become the instance default agent`;
  return {
    error: DEFAULT_AGENT_BASE_ONLY,
    message: `${what} (${grants.join(', ')}); give these capabilities to a named agent instead`,
    slug,
    grants,
  };
}
