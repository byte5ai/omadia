/**
 * ADR-0377 — an agent's area ("Bereich") groups the workforce in the operator
 * UI's org chart and does nothing else. The value is normalised at the
 * boundary; changing it rebuilds no agent; and no runtime code reads it
 * (routing, rights, prompts, availability).
 */

import { strict as assert } from 'node:assert';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import type { AgentRow, ConfigSnapshot } from '../packages/harness-orchestrator/src/registry/configStore.js';
import { diffSnapshots } from '../packages/harness-orchestrator/src/registry/applyDiff.js';
import { AGENT_AREA_MAX_LENGTH, AgentAreaField, normalizeAgentArea } from '../src/agents/agentArea.js';

const MIDDLEWARE = fileURLToPath(new URL('..', import.meta.url));

describe('agent area: the value', () => {
  it('is trimmed, inner whitespace collapsed; blank and null mean no area', () => {
    assert.equal(normalizeAgentArea('  Vertrieb  '), 'Vertrieb');
    assert.equal(normalizeAgentArea('Customer\t  Service'), 'Customer Service');
    assert.equal(normalizeAgentArea('   '), null);
    assert.equal(normalizeAgentArea(''), null);
    assert.equal(normalizeAgentArea(null), null);
  });

  it('holds at most 60 characters, counted as characters, not UTF-16 units', () => {
    assert.equal(AGENT_AREA_MAX_LENGTH, 60);
    const emoji = '🧭'.repeat(AGENT_AREA_MAX_LENGTH);
    assert.equal(normalizeAgentArea(emoji), emoji);
    assert.throws(() => normalizeAgentArea('x'.repeat(AGENT_AREA_MAX_LENGTH + 1)), /at most 60/);
    // Padding does not count.
    assert.equal(normalizeAgentArea(` ${'x'.repeat(AGENT_AREA_MAX_LENGTH)} `), 'x'.repeat(AGENT_AREA_MAX_LENGTH));
  });

  it('refuses control characters', () => {
    assert.throws(() => normalizeAgentArea('Sales\u0000'), /control characters/);
    assert.throws(() => normalizeAgentArea('Sa\u0007les'), /control characters/);
  });

  it('is a 400-shaped issue in a request body, never a thrown error', () => {
    assert.equal(AgentAreaField.parse(' Service '), 'Service');
    assert.equal(AgentAreaField.parse(null), null);
    assert.equal(AgentAreaField.safeParse('x'.repeat(61)).success, false);
    assert.equal(AgentAreaField.safeParse(42).success, false);
  });
});

function agentRow(overrides: Partial<AgentRow> = {}): AgentRow {
  return {
    id: '00000000-0000-0000-0000-000000000001',
    slug: 'sales',
    name: 'Sales Agent',
    description: null,
    privacyProfile: 'default',
    status: 'enabled',
    createdAt: new Date(0),
    updatedAt: new Date(0),
    ...overrides,
  };
}

function snapshot(agent: AgentRow): ConfigSnapshot {
  return {
    agents: [agent],
    agentPlugins: [],
    channelBindings: [],
    platformSettings: { fallbackAgentId: null, updatedAt: new Date(0) },
  } as unknown as ConfigSnapshot;
}

describe('agent area: no runtime effect', () => {
  it('moving an agent to another area rebuilds and updates nothing', () => {
    assert.deepEqual(
      diffSnapshots(snapshot(agentRow({ area: 'Vertrieb' })), snapshot(agentRow({ area: 'Service' }))).actions,
      [],
    );
    assert.deepEqual(
      diffSnapshots(snapshot(agentRow()), snapshot(agentRow({ area: 'Service' }))).actions,
      [],
    );
  });

  /**
   * Ways code reaches the field: member access (`agent.area`), destructuring
   * (`const { area } = agent`), index access (`row['area']`), the store's
   * writer, and SQL naming the column.
   */
  const AREA_ACCESS: readonly RegExp[] = [
    /\.area\b/,
    /\{[^{}]*\barea\b[^{}]*\}\s*=/,
    /\[\s*['"`]area['"`]\s*\]/,
    /\bsetAgentArea\b/,
    /\b(?:SELECT|SET|RETURNING|WHERE)\b[^;`\n]*\barea\b/,
    /\bagents[._]area/,
  ];

  it('the guard sees every way of reaching the field', () => {
    const samples = [
      'const x = agent.area;',
      'const { area } = row;',
      "const x = row['area'];",
      'await store.setAgentArea(id, null);',
      'SELECT slug, area FROM agents',
      'CHECK agents_area_shape',
    ];
    for (const sample of samples) {
      assert.ok(AREA_ACCESS.some((pattern) => pattern.test(sample)), sample);
    }
    assert.ok(!AREA_ACCESS.some((pattern) => pattern.test("{ area: 'robots', points: 5 }")), 'an object key is no reader');
  });

  /** Source files outside tests and builds, relative to `middleware/`. */
  async function sources(dir: string): Promise<string[]> {
    const out: string[] = [];
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (['node_modules', 'dist', 'test', 'tests', '__tests__'].includes(entry.name)) continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) out.push(...(await sources(path)));
      else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) out.push(path);
    }
    return out;
  }

  it('only the store, the validation and the operator read routes touch the field', async () => {
    // A reader anywhere else (routing, grants, the prompt, availability, the
    // turn envelope) would give the area a run-time meaning ADR-0377 rules
    // out. Extending this list is a decision for a new ADR, not a fix.
    const allowed = new Set([
      'packages/harness-orchestrator/src/registry/configStore.ts',
      'src/agents/agentArea.ts',
      'src/routes/operatorAgents.ts',
      'src/routes/agentBuilder.ts',
      // ADR-0385 — a workforce plan names an agent's area like the create
      // form does: the check validates it, the compile diffs it against the
      // stored one, the model step lists it. Operator tooling, no turn reads it.
      'src/workforce/workforceInventory.ts',
      'src/workforce/workforcePlanCheck.ts',
      'src/workforce/workforcePlanCompile.ts',
      'src/workforce/workforcePlanGenerator.ts',
    ]);
    const files = [...(await sources(join(MIDDLEWARE, 'src'))), ...(await sources(join(MIDDLEWARE, 'packages')))];
    const readers: string[] = [];
    for (const file of files) {
      const text = await readFile(file, 'utf8');
      if (AREA_ACCESS.some((pattern) => pattern.test(text))) {
        readers.push(relative(MIDDLEWARE, file).split('\\').join('/'));
      }
    }
    assert.deepEqual(readers.filter((file) => !allowed.has(file)), []);
    assert.ok(readers.includes('src/routes/operatorAgents.ts'), 'the guard sees the known reader');
  });
});
