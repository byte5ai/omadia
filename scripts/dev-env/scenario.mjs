#!/usr/bin/env node
// Builds the "management team" scenario in a local kernel, through the operator
// API only (never SQL). Idempotent. Called by `idaria-dev scenario`.
//
//   Geschäftsführung ──may consult──▶ Buchhalter   (Odoo accounting, read-only)
//                    ──may consult──▶ HR           (Odoo HR, read-only)
//
// The lead holds no Odoo tools: it asks its colleagues (ADR 0018), and each of
// them answers as itself (ADR 0379). The Odoo plugins come from the plugin
// registry and only read; the connection is taken from IDARIA_DEV_ODOO_* in
// dev.env. `--skip-odoo` builds the agents without them.
//
// Every operator-API call is printed in order: the list is the blueprint for
// creating a team from a prompt.
import { connect, KernelError } from './kernel-client.mjs';
import { ensureLlm, installFromRegistry, installedPlugin, reconfigurePlugin } from './kernel-ops.mjs';

const ODOO_INTEGRATION = '@idaria/integration-odoo';
const ODOO_ACCOUNTING = '@idaria/agent-odoo-accounting';
const ODOO_HR = '@idaria/agent-odoo-hr';
const PRIVACY_GUARD = '@idaria/plugin-privacy-guard';
const CONSULT_CALLS_PER_TURN = 3;

const SCENARIO = {
  odooPlugins: [ODOO_INTEGRATION, ODOO_ACCOUNTING, ODOO_HR],
  agents: [
    {
      slug: 'geschaeftsfuehrung',
      name: 'Geschäftsführung',
      area: 'Geschäftsführung',
      description: 'Leitung. Entscheidet auf Basis der Zahlen und Fakten, die Buchhaltung und HR liefern.',
      identity: {
        short_description: 'Leitung: knapp, entscheidungsorientiert, fragt ihr Team.',
        instructions:
          'Du bist die Geschäftsführung. Du antwortest knapp und entscheidungsorientiert: zuerst die Aussage, dann höchstens drei Punkte Begründung, am Ende die Entscheidung oder der nächste Schritt.\n\n' +
          'Du hast selbst keinen Zugriff auf Odoo und suchst dort nicht. Für Zahlen aus der Buchhaltung (Rechnungen, offene Posten, Zahlungen, Kostenstellen) fragst du den Buchhalter, für Personalthemen (Mitarbeitende, Abteilungen, Abwesenheiten, Verträge) fragst du HR. ' +
          'Betrifft eine Frage beide, fragst du beide. Du gibst nie eine Zahl aus dem Kopf wieder und nennst, von wem eine Auskunft stammt.',
        persona: {
          axes: { formality: 65, directness: 90, warmth: 40, humor: 10, conciseness: 90, proactivity: 70, autonomy: 70 },
          custom_notes: 'Spricht in Entscheidungen, nicht in Möglichkeiten. Keine Aufzählung von Details, die das Team liefern kann.',
        },
        accent_color: '#1F3A5F',
      },
      plugins: [],
      availability: { everyone: true, channels: null, principals: [] },
      consultation: { consultable: false, mayConsult: true },
    },
    {
      slug: 'buchhalter',
      name: 'Buchhalter',
      area: 'Finanzen',
      description: 'Buchhaltung. Rechnungen, offene Posten, Zahlungen und Kostenstellen aus Odoo, nur lesend.',
      identity: {
        short_description: 'Buchhaltung: genau, zahlenorientiert, nichts ohne Beleg.',
        instructions:
          'Du bist der Buchhalter. Du arbeitest genau und zahlenorientiert. Jede Zahl stammt aus Odoo und trägt Zeitraum, Währung und Stand (Abfragedatum). ' +
          'Ohne Beleg nennst du keine Zahl: findest du nichts oder ist die Abfrage unvollständig, sagst du das und was fehlt, statt zu schätzen. ' +
          'Brutto und netto, gebucht und Entwurf hältst du auseinander. Du liest in Odoo, du buchst und änderst nichts.',
        persona: {
          axes: { formality: 75, directness: 70, warmth: 35, humor: 5, conciseness: 70, proactivity: 40, autonomy: 30, risk_tolerance: 10 },
          custom_notes: 'Vorsichtig bei allem, was nicht belegt ist. Tabellen statt Fließtext, sobald mehr als drei Zahlen vorkommen.',
        },
        accent_color: '#2E6F40',
      },
      plugins: [ODOO_ACCOUNTING],
      availability: { everyone: true, channels: null, principals: [] },
      consultation: { consultable: true, mayConsult: false },
    },
    {
      slug: 'hr',
      name: 'HR',
      area: 'Personal',
      description: 'Personal. Mitarbeitende, Abteilungen, Abwesenheiten und Verträge aus Odoo, nur lesend und ohne Gehälter.',
      identity: {
        short_description: 'Personal: zugewandt, diskret bei Personaldaten.',
        instructions:
          'Du bist die HR-Mitarbeiterin. Du bist zugewandt und hilfsbereit und gehst diskret mit Personaldaten um. ' +
          'Du gibst nur weiter, was für die Frage nötig ist: lieber eine Zahl oder eine Liste von Namen als persönliche Einzelheiten. ' +
          'Gründe einer Abwesenheit, Gesundheitsdaten, Gehälter und private Kontaktdaten nennst du nie; fragt jemand danach, erklärst du freundlich, warum nicht. ' +
          'Du liest in Odoo, du änderst nichts.',
        persona: {
          axes: { formality: 45, directness: 50, warmth: 85, humor: 25, conciseness: 55, proactivity: 55, autonomy: 35, risk_tolerance: 10 },
          custom_notes: 'Freundlich im Ton, fest in der Sache, sobald es um persönliche Daten geht.',
        },
        accent_color: '#8A4F7D',
      },
      plugins: [ODOO_HR, PRIVACY_GUARD],
      availability: { everyone: true, channels: null, principals: [] },
      consultation: { consultable: true, mayConsult: false },
    },
  ],
  // from → to (ADR 0018: directed, visible, revocable).
  consultationGrants: [
    { from: 'geschaeftsfuehrung', to: 'buchhalter', grant: { disclosure: { default: 'full' }, memoryAccess: 'none', maxCallsPerTurn: CONSULT_CALLS_PER_TURN } },
    { from: 'geschaeftsfuehrung', to: 'hr', grant: { disclosure: { default: 'full' }, memoryAccess: 'none', maxCallsPerTurn: CONSULT_CALLS_PER_TURN } },
  ],
  // lead → members. Written only when the kernel has the team relation.
  team: { lead: 'geschaeftsfuehrung', members: ['buchhalter', 'hr'] },
};

const log = (msg) => console.log(`[scenario] ${msg}`);
const warn = (msg) => console.warn(`[scenario] ⚠ ${msg}`);
const enc = encodeURIComponent;
const agentPath = (slug, rest = '') => `/api/v1/operator/agents/${enc(slug)}${rest}`;

// Prints each operator call once it succeeded, numbered: the build order.
function recording(k) {
  let step = 0;
  const call = (method) => async (path, body, opts) => {
    const result = await k[method](path, body, opts);
    step += 1;
    console.log(`[api] ${String(step).padStart(2, '0')} ${method.toUpperCase()} ${path}`);
    return result;
  };
  return { get: (path, opts) => k.get(path, opts), post: call('post'), put: call('put'), patch: call('patch') };
}

function odooSettings() {
  const read = (name) => process.env[name]?.trim() ?? '';
  const settings = {
    url: read('IDARIA_DEV_ODOO_URL'),
    db: read('IDARIA_DEV_ODOO_DB'),
    login: read('IDARIA_DEV_ODOO_LOGIN'),
    apiKey: read('IDARIA_DEV_ODOO_API_KEY'),
  };
  const missing = ['url', 'login', 'apiKey'].filter((key) => !settings[key]);
  return missing.length ? null : settings;
}

async function ensureOdoo(k, raw) {
  const odoo = odooSettings();
  if (!odoo) {
    warn('Odoo is not configured (IDARIA_DEV_ODOO_URL, _LOGIN, _API_KEY in dev.env): the agents are built without Odoo tools');
    return;
  }
  const config = { odoo_url: odoo.url, odoo_login: odoo.login, ...(odoo.db ? { odoo_db: odoo.db } : {}) };
  if (await installedPlugin(raw, ODOO_INTEGRATION)) {
    await reconfigurePlugin(k, ODOO_INTEGRATION, config, { odoo_api_key: odoo.apiKey }, log);
  } else {
    await installFromRegistry(k, ODOO_INTEGRATION, process.env.IDARIA_DEV_ODOO_VERSION, { ...config, odoo_api_key: odoo.apiKey }, log);
  }
  for (const id of [ODOO_ACCOUNTING, ODOO_HR]) {
    if (await installedPlugin(raw, id)) log(`${id} already installed`);
    else await installFromRegistry(k, id, undefined, {}, log);
  }
}

async function ensureAgent(k, agent) {
  try {
    await k.post('/api/v1/operator/agents', {
      slug: agent.slug,
      name: agent.name,
      description: agent.description,
      area: agent.area,
    });
    log(`agent ${agent.slug} created`);
  } catch (err) {
    if (!(err instanceof KernelError) || err.status !== 409) throw err;
    log(`agent ${agent.slug} exists, updating`);
    await k.patch(agentPath(agent.slug), { name: agent.name, description: agent.description, status: 'enabled' });
    await k.put(agentPath(agent.slug, '/area'), { area: agent.area });
  }
}

// The identity carries the personality: instructions open the system prompt,
// the persona axes are compiled into it by the kernel.
async function setIdentity(k, raw, agent) {
  const current = await raw.get(agentPath(agent.slug, '/identity'));
  const revision = current?.identity?.revision ?? current?.revision;
  await k.put(agentPath(agent.slug, '/identity'), {
    display_name: agent.name,
    language: 'de',
    ...agent.identity,
    ...(typeof revision === 'number' ? { expected_revision: revision } : {}),
  });
}

async function grantPlugins(k, agent, grantable) {
  const wanted = agent.plugins.filter((id) => grantable.has(id));
  const missing = agent.plugins.filter((id) => !grantable.has(id));
  if (missing.length) warn(`${agent.slug}: not installed here, skipped: ${missing.join(', ')}`);
  await k.put(agentPath(agent.slug, '/plugins'), {
    plugins: wanted.map((id) => ({ id, enabled: true })),
    confirmBroadReach: true,
  });
}

// The team relation is built in another work stream. Until this kernel has
// its route, the scenario stops at consultation grants and says so.
async function ensureTeam(k, raw, team) {
  const path = agentPath(team.lead, '/team');
  try {
    await raw.get(path);
  } catch (err) {
    if (err instanceof KernelError && err.status === 404) {
      warn(`this kernel has no team relation yet (GET ${path} → 404): ${team.lead} → ${team.members.join(', ')} not written`);
      return false;
    }
    throw err;
  }
  await k.put(path, { members: team.members });
  log(`team ${team.lead} → ${team.members.join(', ')}`);
  return true;
}

async function main() {
  const skipOdoo = process.argv.includes('--skip-odoo');
  const raw = await connect();
  const k = recording(raw);
  await ensureLlm(raw, log);

  if (skipOdoo) log('Odoo skipped (--skip-odoo)');
  else await ensureOdoo(k, raw);

  const catalog = await raw.get('/api/v1/operator/agents/plugin-catalog');
  const grantable = new Set(catalog.items.filter((i) => i.capability).map((i) => i.id));

  for (const agent of SCENARIO.agents) {
    await ensureAgent(k, agent);
    await setIdentity(k, raw, agent);
    await grantPlugins(k, agent, grantable);
    await k.put(agentPath(agent.slug, '/availability'), agent.availability);
    await k.put(agentPath(agent.slug, '/consultation'), agent.consultation);
  }
  for (const { from, to, grant } of SCENARIO.consultationGrants) {
    await k.put(agentPath(from, `/consultation/grants/${enc(to)}`), grant);
    log(`consultation ${from} → ${to}`);
  }
  const hasTeam = await ensureTeam(k, raw, SCENARIO.team);

  log(`done: ${SCENARIO.agents.length} agents, ${SCENARIO.consultationGrants.length} consultation grants, team relation ${hasTeam ? 'written' : 'not available'}`);
}

main().catch((err) => {
  console.error(`[scenario] failed: ${err.message}`);
  process.exit(1);
});
