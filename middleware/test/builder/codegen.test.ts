import { describe, it, beforeEach } from 'node:test';
import { strict as assert } from 'node:assert';
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import yaml from 'yaml';

import { generate, CodegenError } from '../../src/plugins/builder/codegen.js';
import { loadManifestFromPath } from '../../src/plugins/manifestLoader.js';
import { checkPluginBoundary } from '../../src/plugins/pluginBoundary.js';
import type { PluginKind } from '../../src/api/admin-v1.js';
import { parseAgentSpec, type AgentSpec } from '../../src/plugins/builder/agentSpec.js';
import { _resetCacheForTests } from '../../src/plugins/builder/boilerplateSource.js';
import {
  _resetServiceTypeRegistryForTests,
  registerServiceType,
} from '../../src/plugins/builder/serviceTypeRegistry.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_PATH = path.join(HERE, 'fixtures', 'minimal-spec.json');

function loadFixture(): {
  spec: AgentSpec;
  slots: Record<string, string>;
} {
  const raw = JSON.parse(readFileSync(FIXTURE_PATH, 'utf-8')) as Record<string, unknown>;
  const slots = raw['slots'] as Record<string, string>;
  // Spec without slots — slots are passed as separate generate() argument.
  const { slots: _ignored, ...specInput } = raw;
  void _ignored;
  return { spec: parseAgentSpec(specInput), slots };
}

describe('codegen.generate', () => {
  beforeEach(() => {
    _resetCacheForTests();
    // Phase 5B: registry is empty by default. Tests seed the same
    // entries the kernel-side serviceTypeRegistry shipped pre-5B so the
    // existing codegen / lint expectations stay valid; production
    // installations populate the registry via the integration plugins'
    // own bootstrap.
    _resetServiceTypeRegistryForTests();
    registerServiceType('odoo.client', {
      providedBy: 'de.byte5.integration.odoo',
      major: 1,
      typeImport: { from: '@idaria/integration-odoo', name: 'OdooClient' },
    });
    registerServiceType('odoo.cache', {
      providedBy: 'de.byte5.integration.odoo',
      major: 1,
      typeImport: { from: '@idaria/integration-odoo', name: 'OdooResponseCache' },
    });
    registerServiceType('confluence.client', {
      providedBy: 'de.byte5.integration.confluence',
      major: 1,
      typeImport: {
        from: '@idaria/integration-confluence',
        name: 'ConfluenceClient',
      },
    });
    registerServiceType('confluence.toolkit', {
      providedBy: 'de.byte5.integration.confluence',
      major: 1,
      typeImport: {
        from: '@idaria/integration-confluence',
        name: 'LocalSubAgentTool[]',
      },
    });
    registerServiceType('microsoft365.graph', {
      providedBy: 'de.byte5.integration.microsoft365',
      major: 1,
      typeImport: {
        from: '@idaria/integration-microsoft365',
        name: 'Microsoft365Accessor',
      },
    });
  });

  it('produces a file map for the minimal weather spec', async () => {
    const { spec, slots } = loadFixture();
    const out = await generate({ spec, slots });

    // Expected post-rename + post-substitution file paths
    assert.ok(out.has('manifest.yaml'));
    assert.ok(out.has('package.json'));
    assert.ok(out.has('plugin.ts'));
    assert.ok(out.has('client.ts'));
    assert.ok(out.has('toolkit.ts'));
    assert.ok(out.has('types.ts'));
    assert.ok(out.has('index.ts'));
    assert.ok(out.has('tsconfig.json'));
    assert.ok(out.has('registerTools.ts'));
    // Spec 2042 §5.10 — no persona file, no skill partials.
    assert.ok(![...out.keys()].some((f) => f.startsWith('skills/') || /agent\.md$/i.test(f)));
  });

  it('substitutes top-level placeholders', async () => {
    const { spec, slots } = loadFixture();
    const out = await generate({ spec, slots });

    const manifestText = out.get('manifest.yaml')!.toString('utf-8');
    assert.match(manifestText, /id:\s*"de\.byte5\.agent\.weather"/);
    assert.match(manifestText, /name:\s*"Weather Forecast Agent"/);
    assert.match(manifestText, /api\.openweather\.org/);
    assert.match(manifestText, /de\.byte5\.integration\.openweather/);

    const pluginText = out.get('plugin.ts')!.toString('utf-8');
    assert.match(pluginText, /PLUGIN_ID = 'de\.byte5\.agent\.weather'/);
  });

  // #225 — author must come from spec.author, NOT the old hardcoded
  // "byte5 GmbH" boilerplate value. Empty author → empty manifest name
  // (filtered out at load time by extractAuthors so no false attribution).
  it('maps spec.author to manifest authors[].name and never emits "byte5 GmbH"', async () => {
    const { spec: base, slots } = loadFixture();

    const authored = await generate({
      spec: { ...base, author: 'Acme Corp' },
      slots,
    });
    const authoredManifest = authored.get('manifest.yaml')!.toString('utf-8');
    assert.match(authoredManifest, /name:\s*"Acme Corp"/);
    assert.doesNotMatch(authoredManifest, /byte5 GmbH/);

    // Default (empty) author → `name: ""`, no hardcoded fallback.
    const anon = await generate({ spec: base, slots });
    const anonManifest = anon.get('manifest.yaml')!.toString('utf-8');
    assert.match(anonManifest, /authors:\s*\n\s*-\s*name:\s*""/);
    assert.doesNotMatch(anonManifest, /byte5 GmbH/);
  });

  it('generates a valid package for an npm-scoped agent id (`@idaria/agent-*`)', async () => {
    const { spec: base, slots } = loadFixture();
    const spec = parseAgentSpec({
      ...base,
      id: '@idaria/agent-monty-python',
      name: 'Entertainer',
    });
    const out = await generate({ spec, slots });

    // Manifest carries the scoped id verbatim; the `agent:<id>:*` permission
    // scopes derive from it (mirrors the hand-coded @idaria/agent-seo-analyst).
    const manifestText = out.get('manifest.yaml')!.toString('utf-8');
    assert.match(manifestText, /id:\s*"@idaria\/agent-monty-python"/);
    assert.match(manifestText, /agent:@idaria\/agent-monty-python:\*/);

    // plugin.ts PLUGIN_ID constant gets the scoped id.
    const pluginText = out.get('plugin.ts')!.toString('utf-8');
    assert.match(pluginText, /PLUGIN_ID = '@idaria\/agent-monty-python'/);
  });

  it('injects the toolkit-impl slot between markers', async () => {
    const { spec, slots } = loadFixture();
    const out = await generate({ spec, slots });

    const toolkitText = out.get('toolkit.ts')!.toString('utf-8');
    assert.match(toolkitText, /weather toolkit impl placeholder/);
    // markers preserved
    assert.match(toolkitText, /\/\/ #region builder:toolkit-impl/);
    assert.match(toolkitText, /\/\/ #endregion/);
    // default {{CAPABILITY_ID}} that lived between markers must be gone
    assert.equal(toolkitText.includes('{{CAPABILITY_ID}}'), false);
  });

  it('synthesises toolkit-imports without SearchResult when slot does not reference it', async () => {
    // The fixture's toolkit-impl does NOT mention SearchResult, so codegen
    // must emit a minimal `import type { Client } …` line to keep
    // noUnusedLocals happy. This is the regression that bricks every
    // non-search plugin before the fix landed.
    const { spec, slots } = loadFixture();
    const out = await generate({ spec, slots });

    const toolkitText = out.get('toolkit.ts')!.toString('utf-8');
    assert.match(
      toolkitText,
      /import type \{ Client \} from '\.\/client\.js';/,
    );
    assert.equal(
      /\bSearchResult\b/.test(toolkitText.split('// #endregion')[0] ?? ''),
      false,
      'SearchResult must NOT appear in the toolkit-imports region when the slot does not reference it',
    );
  });

  it('keeps SearchResult in toolkit-imports when slot references it', async () => {
    const { spec, slots } = loadFixture();
    const enriched = {
      ...slots,
      'toolkit-impl':
        'export function createToolkit(opts: ToolkitOptions): Toolkit {\n' +
        '  return {\n' +
        '    tools: [{\n' +
        '      id: "search",\n' +
        '      description: "search",\n' +
        '      input: {} as never,\n' +
        '      async run(): Promise<SearchResult[]> { return opts.client.search(""); },\n' +
        '    }],\n' +
        '    async close() { await opts.client.dispose(); },\n' +
        '  };\n' +
        '}',
    };
    const out = await generate({ spec, slots: enriched });

    const toolkitText = out.get('toolkit.ts')!.toString('utf-8');
    assert.match(
      toolkitText,
      /import type \{ Client, SearchResult \} from '\.\/client\.js';/,
    );
  });

  it('emits both createClient + createToolkit value imports when activate-body slot is unset', async () => {
    // The fixture doesn't fill activate-body, so the boilerplate default
    // body remains in place — that body uses both createClient and
    // createToolkit, so both must appear in the synthesised import block.
    const { spec, slots } = loadFixture();
    const out = await generate({ spec, slots });

    const pluginText = out.get('plugin.ts')!.toString('utf-8');
    const header = pluginText.split('export const PLUGIN_ID')[0] ?? '';
    assert.match(
      header,
      /import \{ createClient \} from '\.\/client\.js';/,
    );
    assert.match(
      header,
      /import \{ createToolkit, type Toolkit \} from '\.\/toolkit\.js';/,
    );
  });

  it('drops createClient from plugin-imports when activate-body builds the client inline', async () => {
    // Custom activate-body skips the createClient helper — typical for
    // plugins that construct the client inline with extra method bindings
    // (the github-tracker pattern). The synthesised import must not
    // include createClient or noUnusedLocals trips.
    const { spec, slots } = loadFixture();
    const enriched = {
      ...slots,
      'activate-body':
        'const client = { ping: async () => {}, search: async () => [], dispose: async () => {} };\n' +
        'const toolkit = createToolkit({ client, log: ctx.log });',
    };
    const out = await generate({ spec, slots: enriched });

    const pluginText = out.get('plugin.ts')!.toString('utf-8');
    const header = pluginText.split('export const PLUGIN_ID')[0] ?? '';
    assert.equal(
      /import \{ createClient \}/.test(header),
      false,
      'createClient value-import must be elided when the slot does not call it',
    );
    assert.match(
      header,
      /import \{ createToolkit, type Toolkit \} from '\.\/toolkit\.js';/,
    );
  });

  it('injects the plugin-module-imports slot at module top, outside the function body', async () => {
    // Admin-UI plugins need express/node:path/node:url at module top.
    // The slot lives between the auto-managed plugin-imports and the
    // codegen-managed external-reads/ui-routes import regions; LLM
    // writes free-form import statements.
    const { spec, slots } = loadFixture();
    const enriched = {
      ...slots,
      'plugin-module-imports':
        "import express from 'express';\n" +
        "import path from 'node:path';\n" +
        "import { fileURLToPath } from 'node:url';",
    };
    const out = await generate({ spec, slots: enriched });

    const pluginText = out.get('plugin.ts')!.toString('utf-8');
    // All three imports landed above the activate() function (i.e. at
    // module top), not inside the activate-body marker region.
    const beforeActivate = pluginText.split('export async function activate')[0] ?? '';
    assert.match(beforeActivate, /import express from 'express';/);
    assert.match(beforeActivate, /import path from 'node:path';/);
    assert.match(beforeActivate, /import \{ fileURLToPath \} from 'node:url';/);
  });

  it('emits only `type Toolkit` when activate-body uses neither helper', async () => {
    // Edge case: LLM rewrites the activate-body completely without any
    // helper call. `Toolkit` type is still needed by AgentHandle outside
    // the marker — emit the type-only import to keep the file compiling.
    const { spec, slots } = loadFixture();
    const enriched = {
      ...slots,
      'activate-body':
        'const toolkit: Toolkit = { tools: [], close: async () => {} };',
    };
    const out = await generate({ spec, slots: enriched });

    const pluginText = out.get('plugin.ts')!.toString('utf-8');
    const header = pluginText.split('export const PLUGIN_ID')[0] ?? '';
    assert.equal(/import \{ createClient \}/.test(header), false);
    assert.equal(/import \{ createToolkit/.test(header), false);
    assert.match(
      header,
      /import type \{ Toolkit \} from '\.\/toolkit\.js';/,
    );
  });

  it('ignores SearchResult mentions inside comments when synthesising toolkit-imports', async () => {
    const { spec, slots } = loadFixture();
    const enriched = {
      ...slots,
      'toolkit-impl':
        '// Future tools may return SearchResult[] — kept as a hint only.\n' +
        '/* SearchResult is also documented in client.ts */\n' +
        'export function createToolkit(opts: ToolkitOptions): Toolkit {\n' +
        '  return { tools: [], async close() { await opts.client.dispose(); } };\n' +
        '}',
    };
    const out = await generate({ spec, slots: enriched });

    const toolkitText = out.get('toolkit.ts')!.toString('utf-8');
    // Import line is the synthesised one (no SearchResult), but the slot
    // body still carries the comments verbatim — so we assert on the
    // header region above the toolkit-impl marker.
    const header = toolkitText.split('// #region builder:toolkit-impl')[0] ?? '';
    assert.match(
      header,
      /import type \{ Client \} from '\.\/client\.js';/,
    );
    assert.equal(
      /\bSearchResult\b/.test(header),
      false,
      'comment-only SearchResult mentions must not force an unused import',
    );
  });

  it('injects the client-interface slot, replacing the default Client + SearchResult declarations', async () => {
    // Custom Client interface for plugins that need methods beyond
    // ping/search/dispose — the github-tracker pattern that previously
    // forced `(client as any).listIssues(...)` casts in the toolkit.
    const { spec, slots } = loadFixture();
    const enriched = {
      ...slots,
      'client-interface':
        'export interface Issue { id: number; title: string; }\n' +
        'export interface Client {\n' +
        '  ping(): Promise<void>;\n' +
        '  listIssues(): Promise<Issue[]>;\n' +
        '  dispose(): Promise<void>;\n' +
        '}',
    };
    const out = await generate({ spec, slots: enriched });

    const clientText = out.get('client.ts')!.toString('utf-8');
    assert.match(clientText, /listIssues\(\): Promise<Issue\[\]>/);
    assert.match(clientText, /export interface Issue \{ id: number; title: string; \}/);
    // Defaults that lived inside the marker region must be gone.
    assert.equal(/search\(query: string\): Promise<SearchResult\[\]>/.test(clientText), false);
    assert.equal(/export interface SearchResult \{/.test(clientText), false);
  });

  it('injects the client-impl slot between markers', async () => {
    const { spec, slots } = loadFixture();
    const out = await generate({ spec, slots });

    const clientText = out.get('client.ts')!.toString('utf-8');
    assert.match(clientText, /weather client impl placeholder/);
    assert.match(clientText, /\/\/ #region builder:client-impl/);
    assert.match(clientText, /\/\/ #endregion/);
  });

  it('leaves no {{TOKEN}} residue in any text file', async () => {
    const { spec, slots } = loadFixture();
    const out = await generate({ spec, slots });

    const RESIDUE = /\{\{[A-Z][A-Z0-9_]*\}\}/;
    for (const [relPath, buf] of out) {
      if (relPath.endsWith('.png')) continue;
      const text = buf.toString('utf-8');
      assert.equal(
        RESIDUE.test(text),
        false,
        `placeholder residue in ${relPath}: ${(text.match(RESIDUE) ?? [])[0] ?? ''}`,
      );
    }
  });

  it('reproduces manifest capabilities for multi-tool specs', async () => {
    // #507 regression test — the old codegen cloned the boilerplate's
    // `search` capability (input_schema:{query}, side_effects:'read',
    // idempotent:true, autonomous:true, timeout_ms:20000) onto every tool
    // and only substituted id/description. This spec mixes a read tool, a
    // write tool with fully-specified flags, and a third tool that omits
    // the optional flags entirely (must fall back to the boilerplate
    // template's defaults, not silently disappear).
    const { spec: base, slots } = loadFixture();
    const spec = parseAgentSpec({
      ...base,
      tools: [
        {
          id: 'list_teams',
          description: 'Listet Teams',
          input: { type: 'object', properties: {} },
          side_effects: 'read',
          idempotent: true,
          autonomous: true,
          timeout_ms: 15000,
        },
        {
          id: 'create_issue',
          description: 'Legt ein Issue an',
          input: {
            type: 'object',
            required: ['team_id', 'title'],
            properties: {
              team_id: { type: 'string' },
              title: { type: 'string' },
            },
          },
          output: { type: 'object', properties: { id: { type: 'string' } } },
          side_effects: 'write',
          idempotent: false,
          autonomous: false,
          timeout_ms: 15000,
        },
        {
          id: 'get_forecast',
          description: 'Wetter-Forecast',
          input: { type: 'object' },
          // No side_effects/idempotent/autonomous/timeout_ms — must fall
          // back to the boilerplate template's static defaults.
        },
      ],
    });
    const out = await generate({ spec, slots });

    const manifestYaml = out.get('manifest.yaml')!.toString('utf-8');
    const parsed = yaml.parse(manifestYaml) as {
      capabilities: Array<{
        id: string;
        input_schema: unknown;
        output_schema: unknown;
        side_effects: string;
        idempotent: boolean;
        autonomous: boolean;
        timeout_ms: number;
      }>;
    };
    assert.equal(parsed.capabilities.length, 3);
    const byId = new Map(parsed.capabilities.map((c) => [c.id, c]));

    const listTeams = byId.get('list_teams')!;
    assert.deepEqual(listTeams.input_schema, { type: 'object', properties: {} });
    assert.equal(listTeams.side_effects, 'read');
    assert.equal(listTeams.idempotent, true);
    assert.equal(listTeams.autonomous, true);
    assert.equal(listTeams.timeout_ms, 15000);

    const createIssue = byId.get('create_issue')!;
    assert.deepEqual(createIssue.input_schema, {
      type: 'object',
      required: ['team_id', 'title'],
      properties: {
        team_id: { type: 'string' },
        title: { type: 'string' },
      },
    });
    assert.deepEqual(createIssue.output_schema, {
      type: 'object',
      properties: { id: { type: 'string' } },
    });
    // Security-critical: a write tool must NEVER surface as side_effects:
    // 'read' or autonomous:true — that's what let mutations skip the
    // orchestrator's confirm-gate.
    assert.equal(createIssue.side_effects, 'write');
    assert.equal(createIssue.idempotent, false);
    assert.equal(createIssue.autonomous, false);
    assert.equal(createIssue.timeout_ms, 15000);

    // Tool with no explicit flags falls back to the boilerplate template's
    // defaults (the same values the `search` capability ships with).
    const getForecast = byId.get('get_forecast')!;
    assert.deepEqual(getForecast.input_schema, { type: 'object' });
    assert.equal(getForecast.side_effects, 'read');
    assert.equal(getForecast.idempotent, true);
    assert.equal(getForecast.autonomous, true);
    assert.equal(getForecast.timeout_ms, 20000);

    // The three tools must not have converged on identical input_schema —
    // this is the exact bug: every tool cloned {query} from the `search`
    // template.
    assert.notDeepEqual(listTeams.input_schema, createIssue.input_schema);
    assert.notDeepEqual(listTeams.input_schema, getForecast.input_schema);
  });

  it('throws CodegenError when a required slot is missing', async () => {
    const { spec, slots } = loadFixture();
    const partial = { ...slots };
    delete partial['toolkit-impl'];

    await assert.rejects(
      () => generate({ spec, slots: partial }),
      (err: unknown) => {
        assert.ok(err instanceof CodegenError);
        assert.ok(
          err.issues.some(
            (i) => i.code === 'missing_required_slot' && i.detail.includes('toolkit-impl'),
          ),
        );
        return true;
      },
    );
  });

  it('fails fast with one issue per unresolved placeholder source', async () => {
    // An unresolved placeholder used to throw one residue PER FILE the token
    // appeared in (manifest.yaml + README.md + …), burying the signal. The
    // fix collapses to a single actionable issue per missing manifest source.
    // A parsed spec resolves every source the templates still map (#1729
    // removed the index-bound playbook placeholders), so the source is
    // removed after parsing — the shape a hand-built spec object can have.
    const { spec: parsed, slots } = loadFixture();
    const spec = { ...parsed, domain: undefined } as unknown as AgentSpec;
    await assert.rejects(
      () => generate({ spec, slots }),
      (err: unknown) => {
        assert.ok(err instanceof CodegenError);
        const residues = err.issues.filter(
          (i) => i.code === 'placeholder_residue',
        );
        assert.equal(residues.length, 1);
        const detail = residues[0]!.detail;
        assert.match(detail, /\{\{AGENT_DOMAIN\}\}/);
        assert.match(detail, /'domain'/);
        return true;
      },
    );
  });

  describe('#1729 playbook lists and output_schema', () => {
    async function playbookOf(notFor: string[], prompts: string[]) {
      const { spec: base, slots } = loadFixture();
      const spec = parseAgentSpec({
        ...base,
        playbook: { when_to_use: 'Weather questions', not_for: notFor, example_prompts: prompts },
      });
      const out = await generate({ spec, slots });
      return yaml.parse(out.get('manifest.yaml')!.toString('utf-8')) as {
        playbook: { not_for: string[]; example_prompts: string[] };
        capabilities: Array<Record<string, unknown>>;
      };
    }

    it('copies longer lists whole', async () => {
      const m = await playbookOf(['climate history', 'storm warnings', 'pollen'], ['p1', 'p2', 'p3', 'p4']);
      assert.deepEqual(m.playbook.not_for, ['climate history', 'storm warnings', 'pollen']);
      assert.deepEqual(m.playbook.example_prompts, ['p1', 'p2', 'p3', 'p4']);
    });

    it('builds empty and one-entry lists', async () => {
      const empty = await playbookOf([], []);
      assert.deepEqual(empty.playbook.not_for, []);
      assert.deepEqual(empty.playbook.example_prompts, []);
      const one = await playbookOf(['climate history'], ['p1']);
      assert.deepEqual(one.playbook.not_for, ['climate history']);
      assert.deepEqual(one.playbook.example_prompts, ['p1']);
    });

    it('gives a tool without output no output_schema', async () => {
      const m = await playbookOf([], []);
      assert.equal('output_schema' in m.capabilities[0]!, false);
    });
  });

  describe('#1736 spec text with quotes and backslashes', () => {
    const tricky = 'Says "hi" to C:\\weather\\ and it\'s `fine` ${x} */';

    it('writes valid package.json, manifest.yaml and TS for every template', async () => {
      for (const template of ['integration', 'tool'] as const) {
        const { spec: base, slots } = loadFixture();
        const spec = parseAgentSpec({
          ...base,
          template,
          ...(template === 'tool' ? { depends_on: [] } : {}),
          name: tricky,
          description: tricky,
          description_en: `${tricky}\nsecond line`,
          playbook: { when_to_use: tricky, not_for: [tricky], example_prompts: [tricky] },
          tools: [{ ...base.tools[0]!, description: tricky }],
        });
        const out = await generate({ spec, slots });
        const pkg = JSON.parse(out.get('package.json')!.toString('utf-8')) as { description: string };
        assert.equal(pkg.description, tricky);
        const m = yaml.parse(out.get('manifest.yaml')!.toString('utf-8')) as {
          identity: { name: string; description: { en: string; de: string } };
          playbook: { when_to_use: string; not_for: string[] };
          capabilities: Array<{ description: string }>;
        };
        assert.equal(m.identity.name, tricky);
        assert.equal(m.identity.description.de, tricky);
        assert.equal(m.identity.description.en, `${tricky}\nsecond line`);
        assert.equal(m.playbook.when_to_use.trim(), tricky);
        assert.deepEqual(m.playbook.not_for, [tricky]);
        assert.equal(m.capabilities[0]!.description, tricky);
        const html = out.get('assets/admin-ui/index.html')?.toString('utf-8');
        if (html) assert.match(html, /Says &quot;hi&quot;/);
      }
    });

    it('escapes values inside generated TypeScript string literals and comments', async () => {
      const { spec: base, slots } = loadFixture();
      const spec = parseAgentSpec({ ...base, name: "Bob's */ agent\nline" });
      const out = await generate({ spec, slots });
      const client = out.get('client.ts')!.toString('utf-8');
      assert.match(client, /Bob\\'s \*\\\/ agent\\nline/);
    });

    it('names the spec field when a value carries placeholder braces', async () => {
      const { spec: base, slots } = loadFixture();
      const spec = parseAgentSpec({ ...base, description: 'uses {{AGENT_ID}} literally' });
      await assert.rejects(
        () => generate({ spec, slots }),
        (err: unknown) => {
          assert.ok(err instanceof CodegenError);
          assert.ok(err.issues.some((i) => i.code === 'spec_validation' && /spec\.description\b/.test(i.detail)));
          return true;
        },
      );
    });
  });

  it('renders network.outbound: [] for an integration-backed agent (empty outbound)', async () => {
    // Regression for the builder.codegen_failed blocker: an agent that reaches
    // an external system THROUGH a depended-on integration service (e.g.
    // ctx.services.get('odoo.client')) has an empty spec.network.outbound.
    // The old `{{OUTBOUND_HOST}}` placeholder failed the residue check; codegen
    // now AST-writes spec.network.outbound, so an empty list is valid.
    const { slots } = loadFixture();
    const spec = parseAgentSpec({
      id: 'de.byte5.agent.odoo-consumer',
      name: 'Odoo Consumer',
      description: 'reads odoo via the odoo.client service, no direct egress',
      category: 'other',
      depends_on: ['@idaria/integration-odoo'],
      tools: [{ id: 'do_thing', description: 'x', input: { type: 'object' } }],
      playbook: { when_to_use: 'x', not_for: ['x'], example_prompts: ['x', 'y'] },
      network: { outbound: [] },
    });
    const out = await generate({ spec, slots });
    const manifest = out.get('manifest.yaml')!.toString('utf-8');
    assert.doesNotMatch(manifest, /\{\{OUTBOUND_HOST\}\}/);
    assert.match(manifest, /outbound:\s*\[\s*\]/);
  });

  it('AST-writes spec.network.outbound hosts into the manifest', async () => {
    // A self-contained agent that calls an external API directly still gets
    // its host(s) written into permissions.network.outbound.
    const { slots } = loadFixture();
    const spec = parseAgentSpec({
      id: 'de.byte5.agent.direct',
      name: 'Direct Caller',
      description: 'calls an external API directly',
      category: 'other',
      depends_on: [],
      tools: [{ id: 'do_thing', description: 'x', input: { type: 'object' } }],
      playbook: { when_to_use: 'x', not_for: ['x'], example_prompts: ['x', 'y'] },
      network: { outbound: ['api.example.com'] },
    });
    const out = await generate({ spec, slots });
    const manifest = out.get('manifest.yaml')!.toString('utf-8');
    assert.match(manifest, /outbound:[\s\S]*api\.example\.com/);
  });

  it('emits oauth_providers + type:oauth field provider/scopes (Spec 005, #371)', async () => {
    // Codegen writes both the descriptor block + field provider/scopes; shape
    // assertions only (the e2e test below feeds the real loader).
    const { slots } = loadFixture();
    const spec = parseAgentSpec({
      id: 'de.byte5.agent.gmailsummary',
      name: 'Gmail Summary',
      description: 'summarises Gmail via the kernel OAuth broker',
      category: 'communication',
      depends_on: [],
      tools: [{ id: 'do_thing', description: 'x', input: { type: 'object' } }],
      playbook: { when_to_use: 'x', not_for: ['x'], example_prompts: ['x', 'y'] },
      network: { outbound: ['gmail.googleapis.com'] },
      setup_fields: [
        { key: 'google_client_id', type: 'string', required: true },
        { key: 'google_client_secret', type: 'secret', required: true },
        {
          key: 'gmail_oauth',
          type: 'oauth',
          required: true,
          provider: 'google',
          scopes: ['https://www.googleapis.com/auth/gmail.readonly'],
        },
      ],
      oauth_providers: [
        {
          id: 'google',
          authorize_url: 'https://accounts.google.com/o/oauth2/v2/auth',
          token_url: 'https://oauth2.googleapis.com/token',
          token_auth_style: 'body_form',
          client_id_field: 'google_client_id',
          client_secret_field: 'google_client_secret',
        },
      ],
    });
    const out = await generate({ spec, slots });
    const manifestText = out.get('manifest.yaml')!.toString('utf-8');
    const parsed = yaml.parse(manifestText) as {
      oauth_providers?: Array<Record<string, unknown>>;
      setup?: { fields?: Array<Record<string, unknown>> };
    };
    // Top-level descriptor block round-trips (incl. pkce default true).
    assert.equal(parsed.oauth_providers?.length, 1);
    const desc = parsed.oauth_providers![0]!;
    assert.equal(desc['id'], 'google');
    assert.equal(desc['token_url'], 'https://oauth2.googleapis.com/token');
    assert.equal(desc['pkce'], true);
    assert.equal(desc['client_id_field'], 'google_client_id');
    // Field-level provider/scopes pass through onto the manifest setup field.
    const oauthField = parsed.setup?.fields?.find((f) => f['key'] === 'gmail_oauth');
    assert.ok(oauthField, 'gmail_oauth setup field present in manifest');
    assert.equal(oauthField!['provider'], 'google');
    assert.deepEqual(oauthField!['scopes'], [
      'https://www.googleapis.com/auth/gmail.readonly',
    ]);
  });

  it('does not forward provider/scopes for a non-oauth field (Spec 005, #371)', async () => {
    // The Zod schema allows provider/scopes on any field type; codegen must
    // only forward them for type:oauth, so a stray provider never lands in the
    // manifest where the loader would never read it.
    const { slots } = loadFixture();
    const spec = parseAgentSpec({
      id: 'de.byte5.agent.strayprovider',
      name: 'Stray Provider',
      description: 'non-oauth field carrying a stray provider',
      category: 'other',
      depends_on: [],
      tools: [{ id: 'do_thing', description: 'x', input: { type: 'object' } }],
      playbook: { when_to_use: 'x', not_for: ['x'], example_prompts: ['x', 'y'] },
      network: { outbound: [] },
      setup_fields: [
        // provider/scopes on a plain string field — must be dropped by codegen.
        {
          key: 'api_base',
          type: 'string',
          required: false,
          provider: 'google',
          scopes: ['read'],
        },
      ],
    });
    const out = await generate({ spec, slots });
    const manifestText = out.get('manifest.yaml')!.toString('utf-8');
    const parsed = yaml.parse(manifestText) as {
      setup?: { fields?: Array<Record<string, unknown>> };
    };
    const field = parsed.setup?.fields?.find((f) => f['key'] === 'api_base');
    assert.ok(field, 'api_base field present in manifest');
    assert.equal(field!['provider'], undefined);
    assert.equal(field!['scopes'], undefined);
  });

  it('round-trips extra_authorize_params through codegen + loader (Spec 005, #371)', async () => {
    // extra_authorize_params is descriptor data the broker replays onto the
    // authorize URL (e.g. access_type=offline for a Google refresh token).
    // Prove it survives codegen and the real loader untouched.
    const { slots } = loadFixture();
    const spec = parseAgentSpec({
      id: 'de.byte5.agent.gmailparams',
      name: 'Gmail Params',
      description: 'summarises Gmail via the kernel OAuth broker',
      category: 'communication',
      depends_on: [],
      tools: [{ id: 'do_thing', description: 'x', input: { type: 'object' } }],
      playbook: { when_to_use: 'x', not_for: ['x'], example_prompts: ['x', 'y'] },
      network: { outbound: ['gmail.googleapis.com'] },
      setup_fields: [
        { key: 'google_client_id', type: 'string', required: true },
        { key: 'google_client_secret', type: 'secret', required: true },
        { key: 'gmail_oauth', type: 'oauth', required: true, provider: 'google' },
      ],
      oauth_providers: [
        {
          id: 'google',
          authorize_url: 'https://accounts.google.com/o/oauth2/v2/auth',
          token_url: 'https://oauth2.googleapis.com/token',
          token_auth_style: 'body_form',
          extra_authorize_params: { access_type: 'offline', prompt: 'consent' },
          client_id_field: 'google_client_id',
          client_secret_field: 'google_client_secret',
        },
      ],
    });
    const out = await generate({ spec, slots });
    const manifestText = out.get('manifest.yaml')!.toString('utf-8');

    const dir = mkdtempSync(path.join(os.tmpdir(), 'idaria-oauth-params-'));
    try {
      const manifestPath = path.join(dir, 'plugin.manifest.yaml');
      writeFileSync(manifestPath, manifestText, 'utf-8');
      const entry = await loadManifestFromPath(manifestPath);
      assert.ok(entry, 'loader accepted the generated manifest');
      const desc = entry!.plugin.oauth_providers?.[0];
      assert.ok(desc, 'descriptor survived the loader');
      assert.deepEqual(desc!.extra_authorize_params, {
        access_type: 'offline',
        prompt: 'consent',
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('omits oauth_providers from the manifest when the spec declares none', async () => {
    const { slots } = loadFixture();
    const spec = parseAgentSpec({
      id: 'de.byte5.agent.nooauth',
      name: 'No OAuth',
      description: 'agent without any OAuth',
      category: 'other',
      depends_on: [],
      tools: [{ id: 'do_thing', description: 'x', input: { type: 'object' } }],
      playbook: { when_to_use: 'x', not_for: ['x'], example_prompts: ['x', 'y'] },
      network: { outbound: [] },
    });
    const out = await generate({ spec, slots });
    const manifestText = out.get('manifest.yaml')!.toString('utf-8');
    assert.ok(!/^oauth_providers:/m.test(manifestText));
  });

  it('generated OAuth manifest arms the real kernel loader end-to-end (Spec 005, #371)', async () => {
    // Feed the generated manifest through the REAL manifestLoader so any drift
    // between the builder schema and extractOAuthProviders/adaptManifestV1
    // fails here, not at runtime. Asserts the descriptor (broker + chip) and
    // the type:oauth field (what arms ctx.oauthTokens) both survive load.
    const { slots } = loadFixture();
    const spec = parseAgentSpec({
      id: 'de.byte5.agent.gmaile2e',
      name: 'Gmail E2E',
      description: 'summarises Gmail via the kernel OAuth broker',
      category: 'communication',
      depends_on: [],
      tools: [{ id: 'do_thing', description: 'x', input: { type: 'object' } }],
      playbook: { when_to_use: 'x', not_for: ['x'], example_prompts: ['x', 'y'] },
      network: { outbound: ['gmail.googleapis.com'] },
      setup_fields: [
        { key: 'google_client_id', type: 'string', required: true },
        { key: 'google_client_secret', type: 'secret', required: true },
        {
          key: 'gmail_oauth',
          type: 'oauth',
          required: true,
          provider: 'google',
          scopes: ['https://www.googleapis.com/auth/gmail.readonly'],
        },
      ],
      oauth_providers: [
        {
          id: 'google',
          authorize_url: 'https://accounts.google.com/o/oauth2/v2/auth',
          token_url: 'https://oauth2.googleapis.com/token',
          token_auth_style: 'body_form',
          client_id_field: 'google_client_id',
          client_secret_field: 'google_client_secret',
        },
      ],
    });
    const out = await generate({ spec, slots });
    const manifestText = out.get('manifest.yaml')!.toString('utf-8');

    const dir = mkdtempSync(path.join(os.tmpdir(), 'idaria-oauth-e2e-'));
    try {
      const manifestPath = path.join(dir, 'plugin.manifest.yaml');
      writeFileSync(manifestPath, manifestText, 'utf-8');
      const entry = await loadManifestFromPath(manifestPath);
      assert.ok(entry, 'loader accepted the generated manifest');
      const plugin = entry!.plugin;
      // (a) descriptor survived the loader's own validation untouched.
      assert.equal(plugin.oauth_providers?.length, 1);
      assert.equal(plugin.oauth_providers![0]!.id, 'google');
      assert.equal(plugin.oauth_providers![0]!.token_auth_style, 'body_form');
      assert.equal(plugin.oauth_providers![0]!.pkce, true);
      // acquires_oauth chip is derived from descriptor presence (loader-side).
      assert.equal(plugin.permissions_summary.acquires_oauth, true);
      // (b) the type:oauth field is present — this is what arms ctx.oauthTokens.
      const oauthField = plugin.setup_fields.find((f) => f.key === 'gmail_oauth');
      assert.ok(oauthField, 'type:oauth setup field survived the loader');
      assert.equal(oauthField!.type, 'oauth');
      assert.equal(oauthField!.provider, 'google');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('renders depends_on: [] when spec.depends_on is empty (B.6-9.1)', async () => {
    // Self-contained agent (PAT/OAuth in own setup_fields, no parent
    // integration plugin) — depends_on must render as an empty YAML list,
    // not fail the codegen with a residue error.
    const { slots } = loadFixture();
    const spec = parseAgentSpec({
      id: 'de.byte5.agent.standalone',
      name: 'Standalone',
      description: 'self-contained agent with no parent integration',
      category: 'other',
      depends_on: [],
      tools: [{ id: 'do_thing', description: 'x', input: { type: 'object' } }],
      playbook: { when_to_use: 'x', not_for: ['x'], example_prompts: ['x', 'y'] },
      network: { outbound: ['api.example.com'] },
    });
    const files = await generate({ spec, slots });
    const manifest = files.get('manifest.yaml');
    assert.ok(manifest);
    const text = manifest.toString('utf-8');
    assert.match(text, /^depends_on: \[\]$/m);
    assert.ok(!text.includes('{{INTEGRATION_ID}}'));
    assert.ok(!text.includes('{{DEPENDS_ON_YAML}}'));
  });

  it('renders depends_on as a block-list when spec.depends_on has entries (B.6-9.1)', async () => {
    const { slots } = loadFixture();
    const spec = parseAgentSpec({
      id: 'de.byte5.agent.weather',
      name: 'Weather',
      description: 'fixture',
      category: 'analysis',
      depends_on: [
        'de.byte5.integration.openweather',
        'de.byte5.integration.geocode',
      ],
      tools: [{ id: 'do_thing', description: 'x', input: { type: 'object' } }],
      playbook: { when_to_use: 'x', not_for: ['x'], example_prompts: ['x', 'y'] },
      network: { outbound: ['api.example.com'] },
    });
    const files = await generate({ spec, slots });
    const manifest = files.get('manifest.yaml');
    assert.ok(manifest);
    const text = manifest.toString('utf-8');
    // yaml v2 omits quotes for plain scalars where unambiguous; both
    // forms are valid YAML, so we accept either.
    assert.match(
      text,
      /depends_on:\n {2}- "?de\.byte5\.integration\.openweather"?\n {2}- "?de\.byte5\.integration\.geocode"?/,
    );
    assert.ok(!text.includes('{{DEPENDS_ON_YAML}}'));
  });

  it('propagates spec.setup_fields[].label/placeholder/help to manifest.yaml', async () => {
    // When the Builder LLM provides UI-hint fields, codegen must honour them
    // rather than fall back to the auto-derived label / description-as-help.
    const { slots } = loadFixture();
    const spec = parseAgentSpec({
      id: 'de.byte5.agent.github',
      name: 'GitHub',
      description: 'fixture',
      category: 'other',
      depends_on: [],
      tools: [{ id: 'do_thing', description: 'x', input: { type: 'object' } }],
      playbook: { when_to_use: 'x', not_for: ['x'], example_prompts: ['x', 'y'] },
      network: { outbound: ['api.github.com'] },
      setup_fields: [
        {
          key: 'api_token',
          type: 'secret',
          required: true,
          label: 'GitHub PAT',
          placeholder: 'ghp_…',
          help: 'Personal Access Token with repo:read scope',
          // description is the legacy alias for help — when help is set it
          // wins, so the manifest must carry the help value, not this one.
          description: 'LEGACY-FALLBACK',
        },
      ],
    });
    const files = await generate({ spec, slots });
    const manifest = files.get('manifest.yaml');
    assert.ok(manifest);
    const doc = yaml.parse(manifest.toString('utf-8')) as {
      setup?: { fields?: Array<Record<string, unknown>> };
    };
    const field = doc.setup?.fields?.[0];
    assert.ok(field, 'expected one setup field in manifest');
    assert.deepEqual(field['label'], { en: 'GitHub PAT', de: 'GitHub PAT' });
    assert.equal(field['placeholder'], 'ghp_…');
    assert.deepEqual(field['help'], {
      en: 'Personal Access Token with repo:read scope',
      de: 'Personal Access Token with repo:read scope',
    });
  });

  it('derives manifest setup_field.label from the key when spec.label is absent', async () => {
    // Backwards-compat: existing drafts that only set `key`/`type` must
    // still get a humanized label without changes from the agent.
    const { slots } = loadFixture();
    const spec = parseAgentSpec({
      id: 'de.byte5.agent.github',
      name: 'GitHub',
      description: 'fixture',
      category: 'other',
      depends_on: [],
      tools: [{ id: 'do_thing', description: 'x', input: { type: 'object' } }],
      playbook: { when_to_use: 'x', not_for: ['x'], example_prompts: ['x', 'y'] },
      network: { outbound: ['api.github.com'] },
      setup_fields: [
        { key: 'api_token', type: 'secret', description: 'help-via-description' },
        {
          key: 'region',
          type: 'enum',
          label_localized: { en: 'Region', de: 'Gebiet' },
          help_localized: { en: 'Choose a region.', de: 'Wähle ein Gebiet.' },
          enum_values: ['europe', 'default'],
          enum_labels: { europe: { en: 'Europe', de: 'Europa' } },
        },
      ],
    });
    const files = await generate({ spec, slots });
    const manifest = files.get('manifest.yaml');
    assert.ok(manifest);
    const doc = yaml.parse(manifest.toString('utf-8')) as {
      setup?: { fields?: Array<Record<string, unknown>> };
    };
    const field = doc.setup?.fields?.[0];
    assert.ok(field);
    assert.deepEqual(field['label'], { en: 'Api Token', de: 'Api Token' });
    assert.deepEqual(field['help'], { en: 'help-via-description', de: 'help-via-description' });
    assert.equal(field['placeholder'], undefined);
    const localized = doc.setup?.fields?.[1];
    assert.deepEqual(localized?.['label'], { en: 'Region', de: 'Gebiet' });
    assert.deepEqual(localized?.['help'], { en: 'Choose a region.', de: 'Wähle ein Gebiet.' });
    assert.deepEqual(localized?.['enum'], [
      { value: 'europe', label: { en: 'Europe', de: 'Europa' } },
      { value: 'default', label: { en: 'default', de: 'default' } },
    ]);
  });

  it('emits top-level admin_ui_path in manifest.yaml when spec sets it (S+7.7)', async () => {
    // Optional Operator-Admin-UI: when the spec carries `admin_ui_path`,
    // codegen must inject it as a top-level YAML field so manifestLoader
    // picks it up after install and web-ui can iframe the URL.
    const { slots } = loadFixture();
    const spec = parseAgentSpec({
      id: 'de.byte5.agent.unifi',
      name: 'UniFi',
      description: 'unifi tracker',
      category: 'other',
      depends_on: [],
      tools: [{ id: 'do_thing', description: 'x', input: { type: 'object' } }],
      playbook: { when_to_use: 'x', not_for: ['x'], example_prompts: ['x', 'y'] },
      network: { outbound: ['api.example.com'] },
      admin_ui_path: '/api/unifi/admin/index.html',
    });
    const files = await generate({ spec, slots });
    const manifest = files.get('manifest.yaml');
    assert.ok(manifest);
    const text = manifest.toString('utf-8');
    assert.match(text, /^admin_ui_path: ['"]?\/api\/unifi\/admin\/index\.html['"]?$/m);
  });

  it('emits spec.jobs[] into manifest.yaml:jobs (Phase-A platform exposure)', async () => {
    // jobs[] schreibt der Codegen via YAML-AST in manifest.yaml — der
    // Kernel auto-registriert vor activate(). Ohne diesen Block kann ein
    // Builder-Plugin nicht deklarativ schedulen und müsste einen eigenen
    // Cron-Parser schreiben (anti-Pattern).
    const { slots } = loadFixture();
    const spec = parseAgentSpec({
      id: 'de.byte5.agent.scheduled',
      name: 'Scheduled',
      description: 'cron-driven agent',
      category: 'other',
      depends_on: [],
      tools: [{ id: 'do_thing', description: 'x', input: { type: 'object' } }],
      playbook: { when_to_use: 'x', not_for: ['x'], example_prompts: ['x', 'y'] },
      network: { outbound: ['api.example.com'] },
      jobs: [
        {
          name: 'weekly-digest',
          schedule: { cron: '0 8 * * MON' },
          timeoutMs: 60_000,
          overlap: 'skip',
        },
      ],
    });
    const files = await generate({ spec, slots });
    const text = files.get('manifest.yaml')!.toString('utf-8');
    assert.match(text, /^jobs:/m);
    assert.match(text, /name: weekly-digest/);
    assert.match(text, /cron: 0 8 \* \* MON/);
  });

  it('leaves manifest.yaml:jobs as the boilerplate placeholder when spec.jobs is empty', async () => {
    const { spec, slots } = loadFixture();
    // fixture has no jobs[]
    const files = await generate({ spec, slots });
    const text = files.get('manifest.yaml')!.toString('utf-8');
    // Placeholder stays — `jobs: []` (no cron entries added)
    assert.match(text, /^jobs: \[\]/m);
  });

  it('emits permissions.{llm,graph.entity_systems}, never subAgents (spec 2042 §5.4)', async () => {
    const { slots } = loadFixture();
    const spec = parseAgentSpec({
      id: 'de.byte5.agent.crosswire',
      name: 'CrossWire',
      description: 'cross-agent + llm + graph user',
      category: 'other',
      depends_on: [],
      tools: [{ id: 'do_thing', description: 'x', input: { type: 'object' } }],
      playbook: { when_to_use: 'x', not_for: ['x'], example_prompts: ['x', 'y'] },
      network: { outbound: ['api.example.com'] },
      permissions: {
        graph: {
          entity_systems: ['audit-reports'],
          reads: ['Turn', 'Person'],
          writes: [],
        },
        subAgents: {
          calls: ['@idaria/agent-seo-analyst'],
          calls_per_invocation: 3,
        },
        llm: {
          models_allowed: ['claude-haiku-4-5*'],
          calls_per_invocation: 2,
          max_tokens_per_call: 1024,
        },
      },
    });
    const text = (await generate({ spec, slots })).get('manifest.yaml')!.toString('utf-8');
    assert.doesNotMatch(text, /subAgents:/);
    assert.doesNotMatch(text, /agent-seo-analyst/);
    assert.match(text, /llm:/);
    assert.match(text, /models_allowed:/);
    assert.match(text, /max_tokens_per_call: 1024/);
    assert.match(text, /entity_systems:/);
    assert.match(text, /- audit-reports/);
  });

  it('#1596 — emits permissions.public_paths from spec.permissions.public_paths', async () => {
    const { slots } = loadFixture();
    const spec = parseAgentSpec({
      id: 'de.byte5.agent.hooky',
      name: 'Hooky',
      description: 'receives a signed webhook',
      category: 'other',
      depends_on: [],
      tools: [{ id: 'do_thing', description: 'x', input: { type: 'object' } }],
      playbook: { when_to_use: 'x', not_for: ['x'], example_prompts: ['x', 'y'] },
      network: { outbound: ['api.example.com'] },
      permissions: { public_paths: ['/api/plugins/hooky/webhook'] },
    });
    const text = (await generate({ spec, slots })).get('manifest.yaml')!.toString('utf-8');
    const permsMatch = text.match(/\npermissions:\n([\s\S]*?)(?=\n\S)/);
    assert.ok(permsMatch, 'permissions block present');
    assert.match(permsMatch[1]!, /public_paths:\s*\n\s*- \/api\/plugins\/hooky\/webhook/);
  });

  it('#1620 — ui_routes add the Teams-tab declaration after the spec entries', async () => {
    const { slots } = loadFixture();
    const spec = parseAgentSpec({
      id: '@idaria/agent-hr-dash',
      name: 'HR Dash',
      description: 'absences tab',
      category: 'other',
      depends_on: [],
      tools: [{ id: 'list_absences', description: 'x', input: { type: 'object' } }],
      playbook: { when_to_use: 'x', not_for: ['x'], example_prompts: ['x', 'y'] },
      network: { outbound: [] },
      permissions: { public_paths: ['/api/plugins/agent-hr-dash/webhook'] },
      ui_routes: [
        {
          id: 'absences',
          path: '/absences',
          tab_label: 'Absences',
          page_title: 'Absences',
          render_mode: 'library',
          ui_template: 'kpi-tiles',
          data_binding: { source: 'tool', tool_id: 'list_absences' },
        },
      ],
    });
    const text = (await generate({ spec, slots })).get('manifest.yaml')!.toString('utf-8');
    const permsMatch = text.match(/\npermissions:\n([\s\S]*?)(?=\n\S)/);
    assert.ok(permsMatch, 'permissions block present');
    assert.match(
      permsMatch[1]!,
      /public_paths:\s*\n\s*- \/api\/plugins\/agent-hr-dash\/webhook\s*\n\s*- \/p\/agent-hr-dash\/teams/,
    );
    // 'teams-sso' needs plugin-api >= 1.51.0 on the host.
    assert.match(text, /compat:\s*\n\s*core: ">=1\.51\.0 <2\.0"/);
  });

  it('#1596 — no public_paths key without a declaration', async () => {
    const { spec, slots } = loadFixture();
    const text = (await generate({ spec, slots })).get('manifest.yaml')!.toString('utf-8');
    assert.doesNotMatch(text, /public_paths:/);
    assert.match(text, /core: ">=1\.0 <2\.0"/);
  });

  it('omits Phase-B permission blocks when spec.permissions is undefined', async () => {
    const { spec, slots } = loadFixture();
    // fixture has no permissions field
    const text = (await generate({ spec, slots })).get('manifest.yaml')!.toString('utf-8');
    // Template-defaults still there (memory/graph.{reads,writes}/network)
    // but no permissions.subAgents / permissions.llm sub-keys appear.
    // Note: the template has a TOP-LEVEL `llm:` block (orchestrator
    // model-prefs) that is unrelated to permissions.llm — slice the
    // permissions block out before checking.
    const permsMatch = text.match(/\npermissions:\n([\s\S]*?)(?=\n\S)/);
    assert.ok(permsMatch, 'permissions block must exist');
    const permsBody = permsMatch[1] ?? '';
    assert.ok(!/^\s*subAgents:/m.test(permsBody), 'permissions.subAgents must not appear');
    assert.ok(!/^\s*llm:/m.test(permsBody), 'permissions.llm must not appear');
  });

  it('omits admin_ui_path from manifest.yaml when spec does not set it', async () => {
    const { slots } = loadFixture();
    const spec = parseAgentSpec({
      id: 'de.byte5.agent.no.ui',
      name: 'NoUI',
      description: 'agent without admin UI',
      category: 'other',
      depends_on: [],
      tools: [{ id: 'do_thing', description: 'x', input: { type: 'object' } }],
      playbook: { when_to_use: 'x', not_for: ['x'], example_prompts: ['x', 'y'] },
      network: { outbound: ['api.example.com'] },
    });
    const files = await generate({ spec, slots });
    const manifest = files.get('manifest.yaml');
    assert.ok(manifest);
    const text = manifest.toString('utf-8');
    assert.ok(!/^admin_ui_path:/m.test(text));
  });

  it('emits assets/admin-ui/index.html with the default body when slot is omitted', async () => {
    // S+7.7: the boilerplate ships a fully-styled admin-UI shell with a
    // marker region for `admin-ui-body`. When the agent does not fill the
    // slot, the file still ends up in the package — substituted with
    // {{AGENT_NAME}} etc. — so the route mount has SOMETHING to serve.
    const { spec, slots } = loadFixture();
    const out = await generate({ spec, slots });
    const html = out.get('assets/admin-ui/index.html');
    assert.ok(html, 'admin-ui index.html must be in the output');
    const text = html.toString('utf-8');
    assert.match(text, /<title>Weather Forecast Agent · Admin<\/title>/);
    assert.match(text, /<!-- #region builder:admin-ui-body -->/);
    // Default content explains how to customize.
    assert.match(text, /admin-ui-body/);
    // No residue of the slug-placeholder.
    assert.ok(!text.includes('{{AGENT_SLUG}}'));
    assert.ok(!text.includes('{{AGENT_NAME}}'));
  });

  it('injects the admin-ui-body slot content when provided', async () => {
    const { spec, slots } = loadFixture();
    const out = await generate({
      spec,
      slots: {
        ...slots,
        'admin-ui-body': '<h2>Custom UI</h2>\n<p>Operator-defined content.</p>',
      },
    });
    const html = out.get('assets/admin-ui/index.html')!.toString('utf-8');
    assert.match(html, /<h2>Custom UI<\/h2>/);
    assert.match(html, /Operator-defined content/);
    // Default placeholder text must be replaced, not appended alongside.
    assert.ok(!html.includes('admin-ui-body</code> füllen'));
  });

  it('links the shared harness stylesheet and ships no inline <head> styles', async () => {
    // Step 3.2: the boilerplate index.html now <link>s the middleware-served
    // /bot-api/_harness/admin-ui.css instead of carrying its own ad-hoc
    // <style> in <head>. Guard against an accidental revert that would
    // re-introduce the system-ui look + per-plugin theming drift.
    const { spec, slots } = loadFixture();
    const out = await generate({ spec, slots });
    const html = out.get('assets/admin-ui/index.html')!.toString('utf-8');

    // The shared stylesheet is linked exactly once.
    const linkMatches = html.match(
      /<link\s+rel="stylesheet"\s+href="\/bot-api\/_harness\/admin-ui\.css"\s*\/?>/g,
    );
    assert.ok(linkMatches, 'expected <link> to /bot-api/_harness/admin-ui.css');
    assert.equal(linkMatches.length, 1, 'stylesheet must be linked exactly once');

    // No <style> block inside <head>. Inline <style> inside the body slot
    // is intentional and still permitted — only the head must stay clean.
    const headMatch = html.match(/<head>([\s\S]*?)<\/head>/);
    assert.ok(headMatch, 'index.html must contain a <head>');
    assert.ok(
      !/<style\b/.test(headMatch[1]!),
      '<head> must not carry inline <style>',
    );

    // body class hook for the harness scope.
    assert.match(html, /<body[^>]*class="[^"]*\bharness-admin\b/);

    // The body-slot comment surfaces the iframe height constraint to the
    // LLM, so it can size content responsively. Step 3.3 — admin-ui CLAUDE.md.
    assert.match(html, /1000\s*px\s*fixed/i);
  });

  it('points the shipped admin-ui boilerplate docs at the generated plugin UI stylesheet source of truth', async () => {
    const boilerplateRoot = path.join(
      HERE,
      '..',
      '..',
      'assets',
      'boilerplate',
      'integration',
      'assets',
      'admin-ui',
    );
    const html = readFileSync(path.join(boilerplateRoot, 'index.html'), 'utf-8');
    const authoringGuide = readFileSync(path.join(boilerplateRoot, 'CLAUDE.md'), 'utf-8');

    assert.match(html, /middleware\/scripts\/build-plugin-ui-css\.mjs/);
    assert.match(html, /middleware\/assets\/plugin-ui\/plugin-ui\.css/);
    assert.match(html, /\/bot-api\/_harness\/admin-ui\.css/);

    assert.match(authoringGuide, /middleware\/scripts\/build-plugin-ui-css\.mjs/);
    assert.match(authoringGuide, /middleware\/assets\/plugin-ui\/plugin-ui\.css/);
    assert.match(authoringGuide, /\/bot-api\/_harness\/plugin-ui\.css/);
  });

  it('throws CodegenError for reserved tool id', async () => {
    const { slots } = loadFixture();
    const spec = parseAgentSpec({
      id: 'de.byte5.agent.weather',
      name: 'X',
      description: 'x',
      category: 'analysis',
      depends_on: ['de.byte5.integration.openweather'],
      tools: [{ id: 'query_memory', description: 'x', input: { type: 'object' } }],
      playbook: { when_to_use: 'x', not_for: ['x'], example_prompts: ['x', 'y'] },
      network: { outbound: ['x.example.com'] },
    });
    await assert.rejects(
      () => generate({ spec, slots }),
      (err: unknown) => {
        assert.ok(err instanceof CodegenError);
        assert.ok(err.issues.some((i) => i.code === 'spec_validation'));
        return true;
      },
    );
  });

  it('returns Buffer values', async () => {
    const { spec, slots } = loadFixture();
    const out = await generate({ spec, slots });
    for (const [, buf] of out) {
      assert.ok(Buffer.isBuffer(buf));
    }
  });

  // --- Theme A: external_reads -------------------------------------------

  it('produces output identical to baseline when external_reads is empty', async () => {
    const { spec, slots } = loadFixture();
    const out = await generate({ spec, slots });

    const pluginText = out.get('plugin.ts')!.toString('utf-8');
    assert.match(pluginText, /\/\/ #region builder:external-reads-imports/);
    assert.match(pluginText, /\/\/ #region builder:external-reads-init/);
    // No injected `import { z } from 'zod'` line in plugin.ts.
    assert.ok(!/^import \{ z \} from 'zod';$/m.test(pluginText));
    // No actual lookup-call (the boilerplate's region comment mentions
    // `ctx.services.get(...)` as documentation; we want to assert the
    // CALL form `ctx.services.get<...>(...)` is absent).
    assert.ok(
      !/const __svc_\w+ = ctx\.services\.get</.test(pluginText),
      'no codegen-emitted service lookups expected',
    );

    const pkgJson = JSON.parse(out.get('package.json')!.toString('utf-8')) as {
      peerDependencies?: Record<string, string>;
    };
    // B.12 production-fix — boilerplate now declares express + plugin-ui-
    // helpers alongside zod so build-template-symlinks resolve those at
    // tsc time (codegen-emitted UiRouter imports them). Plugins WITHOUT
    // ui_routes carry them in peerDeps but never import them at runtime.
    assert.deepEqual(pkgJson.peerDependencies, {
      zod: '^4.0.0',
      express: '^5.1.0',
      '@idaria/plugin-ui-helpers': '*',
    });
  });

  it('synthesises imports + body + peerDependencies for one external_read', async () => {
    const { slots } = loadFixture();
    const spec = parseAgentSpec({
      id: 'de.byte5.agent.hr-list',
      name: 'HR List',
      description: 'x',
      category: 'productivity',
      depends_on: ['de.byte5.integration.odoo'],
      tools: [{ id: 'do_thing', description: 'x', input: { type: 'object' } }],
      external_reads: [
        {
          id: 'list_employees',
          description: 'List Odoo HR employees',
          service: 'odoo.client',
          model: 'hr.employee',
          method: 'execute',
          args: [{ model: 'hr.employee', method: 'search_read' }],
          kwargs: {},
        },
      ],
      playbook: { when_to_use: 'x', not_for: ['x'], example_prompts: ['x', 'y'] },
      network: { outbound: ['x.example.com'] },
    });
    const out = await generate({ spec, slots });
    const pluginText = out.get('plugin.ts')!.toString('utf-8');

    assert.match(pluginText, /import \{ z \} from 'zod';/);
    assert.match(
      pluginText,
      /import type \{ OdooClient \} from '@idaria\/integration-odoo';/,
    );
    assert.match(
      pluginText,
      /import type \{ ToolDescriptor \} from '\.\/toolkit\.js';/,
    );
    assert.match(
      pluginText,
      /const __svc_odoo_client = ctx\.services\.get<OdooClient>\('odoo\.client'\);/,
    );
    assert.match(pluginText, /__externalReadsTools\.push\(\{/);
    assert.match(pluginText, /id: "list_employees",/);
    assert.match(pluginText, /\["execute"\]!\(/);
    assert.match(pluginText, /\/\/ #region builder:external-reads-imports/);
    assert.match(pluginText, /\/\/ #region builder:external-reads-init/);

    const pkgJson = JSON.parse(out.get('package.json')!.toString('utf-8')) as {
      peerDependencies?: Record<string, string>;
    };
    assert.equal(
      pkgJson.peerDependencies?.['@idaria/integration-odoo'],
      '*',
    );
    assert.equal(pkgJson.peerDependencies?.['zod'], '^4.0.0');

    // #1779 — the looked-up service is declared, so install and preview grant it.
    const manifest = yaml.parse(out.get('manifest.yaml')!.toString('utf-8')) as {
      requires?: string[];
    };
    assert.deepEqual(manifest.requires, ['odoo.client@^1']);
  });

  it('#1779 — refuses an external_read whose provider declares no major', async () => {
    registerServiceType('legacy.client', {
      providedBy: 'de.byte5.integration.odoo',
      typeImport: { from: '@idaria/integration-odoo', name: 'OdooClient' },
    });
    const { slots } = loadFixture();
    const spec = parseAgentSpec({
      id: 'de.byte5.agent.legacy',
      name: 'Legacy',
      description: 'x',
      category: 'productivity',
      depends_on: ['de.byte5.integration.odoo'],
      tools: [{ id: 'do_thing', description: 'x', input: { type: 'object' } }],
      external_reads: [
        { id: 'read_it', description: 'x', service: 'legacy.client', method: 'm', args: [], kwargs: {} },
      ],
      playbook: { when_to_use: 'x' },
    });
    await assert.rejects(
      () => generate({ spec, slots }),
      (err: unknown) => {
        assert.ok(err instanceof CodegenError);
        assert.ok(err.issues.some((i) => /external_reads\[0\]\.service 'legacy\.client'/.test(i.detail)));
        return true;
      },
    );
  });

  it('#1779 — writes no requires: without external_reads', async () => {
    const { spec, slots } = loadFixture();
    const out = await generate({ spec, slots });
    const manifest = yaml.parse(out.get('manifest.yaml')!.toString('utf-8')) as Record<string, unknown>;
    assert.equal('requires' in manifest, false);
  });

  it('emits one service-lookup block when two external_reads share a service', async () => {
    const { slots } = loadFixture();
    const spec = parseAgentSpec({
      id: 'de.byte5.agent.confluence-double',
      name: 'Confluence Double',
      description: 'x',
      category: 'documents',
      depends_on: ['de.byte5.integration.confluence'],
      tools: [{ id: 'do_thing', description: 'x', input: { type: 'object' } }],
      external_reads: [
        {
          id: 'fetch_page_a',
          description: 'a',
          service: 'confluence.client',
          method: 'getPage',
          args: ['111'],
        },
        {
          id: 'fetch_page_b',
          description: 'b',
          service: 'confluence.client',
          method: 'getPage',
          args: ['222'],
        },
      ],
      playbook: { when_to_use: 'x', not_for: ['x'], example_prompts: ['x', 'y'] },
      network: { outbound: ['x.example.com'] },
    });
    const out = await generate({ spec, slots });
    const pluginText = out.get('plugin.ts')!.toString('utf-8');

    const lookupHits = pluginText.match(
      /ctx\.services\.get<ConfluenceClient>\('confluence\.client'\)/g,
    );
    assert.equal(lookupHits?.length ?? 0, 1);
    assert.match(pluginText, /id: "fetch_page_a",/);
    assert.match(pluginText, /id: "fetch_page_b",/);
  });

  it('throws CodegenError when external_reads references an unknown service', async () => {
    const { slots } = loadFixture();
    const spec = parseAgentSpec({
      id: 'de.byte5.agent.bad',
      name: 'Bad',
      description: 'x',
      category: 'other',
      depends_on: [],
      tools: [{ id: 'do_thing', description: 'x', input: { type: 'object' } }],
      external_reads: [
        {
          id: 'broken',
          description: 'x',
          service: 'totally.invented.service',
          method: 'm',
        },
      ],
      playbook: { when_to_use: 'x', not_for: ['x'], example_prompts: ['x', 'y'] },
      network: { outbound: ['x.example.com'] },
    });
    await assert.rejects(
      () => generate({ spec, slots }),
      (err: unknown) => {
        assert.ok(err instanceof CodegenError);
        assert.ok(
          err.issues.some(
            (i) =>
              i.code === 'spec_validation' && /unknown service/.test(i.detail),
          ),
        );
        return true;
      },
    );
  });

  it('applies result_mapping when set', async () => {
    const { slots } = loadFixture();
    const spec = parseAgentSpec({
      id: 'de.byte5.agent.mapped',
      name: 'Mapped',
      description: 'x',
      category: 'analysis',
      depends_on: ['de.byte5.integration.odoo'],
      tools: [{ id: 'do_thing', description: 'x', input: { type: 'object' } }],
      external_reads: [
        {
          id: 'list_employees',
          description: 'x',
          service: 'odoo.client',
          method: 'execute',
          args: [],
          result_mapping: { employees: 'data', count: 'length' },
        },
      ],
      playbook: { when_to_use: 'x', not_for: ['x'], example_prompts: ['x', 'y'] },
      network: { outbound: ['x.example.com'] },
    });
    const out = await generate({ spec, slots });
    const pluginText = out.get('plugin.ts')!.toString('utf-8');
    assert.match(pluginText, /__mapped\["employees"\] = __src\?\.\["data"\];/);
    assert.match(pluginText, /__mapped\["count"\] = __src\?\.\["length"\];/);
    assert.match(pluginText, /return __mapped;/);
  });

  // Spec 2042 §5.10 — the Plugin Builder generates capability plugins only.
  describe('capability plugin output', () => {
    it('writes the effective kind into identity.kind and ships no persona', async () => {
      const { spec, slots } = loadFixture();
      // The fixture depends on an integration → derived kind `integration`.
      const derived = yaml.parse(
        (await generate({ spec, slots })).get('manifest.yaml')!.toString('utf-8'),
      ) as Record<string, unknown> & { identity: { kind: string } };
      assert.equal(derived.identity.kind, 'integration');
      for (const key of ['skills', 'persona', 'speaker', 'personality', 'system_prompt', 'llm']) {
        assert.equal(derived[key], undefined, `manifest must not carry ${key}`);
      }

      const explicit = yaml.parse(
        (await generate({ spec: { ...spec, kind: 'tool' }, slots }))
          .get('manifest.yaml')!
          .toString('utf-8'),
      ) as { identity: { kind: string } };
      assert.equal(explicit.identity.kind, 'tool');
    });

    it('passes the ingest boundary (criterion 15): no persona, no retired kind', async () => {
      const { spec, slots } = loadFixture();
      for (const variant of [spec, { ...spec, kind: 'tool' as const }]) {
        const out = await generate({ spec: variant, slots });
        const manifest = yaml.parse(out.get('manifest.yaml')!.toString('utf-8')) as {
          identity: { id: string; kind: PluginKind };
        };
        assert.equal(
          checkPluginBoundary({
            pluginId: manifest.identity.id,
            kind: manifest.identity.kind,
            manifest,
            hasAgentMd: [...out.keys()].some((f) => /^agent\.md$/i.test(f)),
          }),
          undefined,
        );
      }
    });

    it('ignores skill-prompt slots an old draft still stores', async () => {
      const { spec, slots } = loadFixture();
      const out = await generate({
        spec,
        slots: { ...slots, 'skill-prompt': '# Rolle: Stratege', 'skill-prompt-1': '## mehr' },
      });
      assert.ok(![...out.keys()].some((f) => f.startsWith('skills/')));
      const manifest = out.get('manifest.yaml')!.toString('utf-8');
      assert.doesNotMatch(manifest, /prompt_partial|Stratege/);
    });

    it('generates the tool template: no client, toolkit registered via ctx.tools', async () => {
      const { spec } = loadFixture();
      const toolSpec = parseAgentSpec({
        ...spec,
        template: 'tool',
        depends_on: [],
        network: { outbound: [] },
      });
      const out = await generate({
        spec: toolSpec,
        slots: {
          'toolkit-impl':
            'export function createToolkit(opts: ToolkitOptions): Toolkit {\n' +
            '  void opts;\n  return { tools: [], async close() {} };\n}',
        },
      });
      assert.equal(out.has('client.ts'), false);
      const manifest = yaml.parse(out.get('manifest.yaml')!.toString('utf-8')) as {
        identity: { kind: string };
      };
      assert.equal(manifest.identity.kind, 'tool');
      const pluginText = out.get('plugin.ts')!.toString('utf-8');
      assert.doesNotMatch(pluginText, /createClient/);
      assert.match(pluginText, /import \{ createToolkit, type Toolkit \} from '\.\/toolkit\.js';/);
      assert.match(pluginText, /registerToolkit\(ctx, toolkit\)/);
    });
  });
});
