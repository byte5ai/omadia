/**
 * #2054 — an instance with two connected systems, as the reach reads it: an
 * agent that holds both plugins has access to every connected system (broad).
 */

import type { ReachSources } from '../../src/agents/agentReachSources.js';
import type { InstalledRegistry } from '../../src/plugins/installedRegistry.js';
import type { PluginCatalog } from '../../src/plugins/manifestLoader.js';

export const TWO_SYSTEMS = ['@acme/integration-odoo', '@acme/web-search'] as const;

export function twoSystems(): ReachSources & { catalog: PluginCatalog; installed: InstalledRegistry } {
  const entries = [
    { plugin: { id: TWO_SYSTEMS[0], name: 'Odoo', kind: 'integration' }, manifest: {} },
    { plugin: { id: TWO_SYSTEMS[1], name: 'Web search', kind: 'tool' }, manifest: {} },
  ];
  return {
    catalog: { get: (id: string) => entries.find((e) => e.plugin.id === id), list: () => entries } as unknown as PluginCatalog,
    installed: { list: () => TWO_SYSTEMS.map((id) => ({ id, status: 'active' })) } as unknown as InstalledRegistry,
  };
}
