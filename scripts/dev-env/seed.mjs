#!/usr/bin/env node
// Seeds the "workforce" demo data into a local kernel, through the operator API
// only (never SQL). Idempotent: re-running converges to the same state. Called
// by `idaria-dev seed` (and `idaria-dev reset`).
//
// What it creates (see WORKFORCE below):
//   - 7 agents: a default contact for Teams, specialists, a consult-only researcher, a
//     facilitator and a disabled agent;
//   - availability of every kind: everyone / a role / selected channels / no one;
//   - consultation grants with different disclosure levels and limits;
//   - capability (plugin) grants from what the kernel has installed;
//   - schedules (each arms a trigger) and one routine.
//
// The routine has no create route: routines are made by an agent with the
// `manage_routine` tool. The seed therefore asks the default agent in a web
// chat to create it, which needs a working LLM key. `--skip-routine` leaves it out.
import { connect, KernelError } from './kernel-client.mjs';

const LLM_WAIT_MS = 60_000;
const ROUTINE_TURN_TIMEOUT_MS = 240_000;
const SEED_CHAT_SESSION = 'idaria-dev-seed';

const WORKFORCE = {
  // ADR 0366: the instance default holds only the base modules, so it stays the
  // kernel's own. Karen, who holds capabilities, is the default per channel.
  channelDefaults: [{ channelType: 'teams', agent: 'karen' }],
  agents: [
    {
      slug: 'karen',
      name: 'Karen',
      description: 'Empfang und Assistenz. Erste Ansprechpartnerin für alle Fragen, leitet über Rückfragen an Kolleginnen und Kollegen weiter.',
      plugins: ['@idaria/plugin-discussion', '@idaria/plugin-privacy-guard', 'kernel:routines', 'kernel:triggers', 'kernel:processMemory'],
      availability: { everyone: true, channels: null, principals: [] },
      consultation: { consultable: true, mayConsult: true },
    },
    {
      slug: 'mira',
      name: 'Mira',
      description: 'Vertrieb. Angebote, Pipeline und Kundenhistorie.',
      plugins: ['@idaria/plugin-quality-guard', 'kernel:processMemory', 'kernel:triggers'],
      availability: { everyone: false, channels: ['teams'], principals: ['role:vertrieb'] },
      consultation: { consultable: true, mayConsult: true },
    },
    {
      slug: 'jonas',
      name: 'Jonas',
      description: 'Buchhaltung. Rechnungen, offene Posten und Zahlungseingänge.',
      plugins: ['@idaria/plugin-privacy-guard', 'kernel:calendar'],
      availability: { everyone: false, channels: null, principals: ['role:buchhaltung'] },
      consultation: { consultable: true, mayConsult: false },
    },
    {
      slug: 'lea',
      name: 'Lea',
      description: 'Kundenservice. Tickets, Rückfragen von Kunden und Eskalationen.',
      plugins: ['@idaria/plugin-discussion', 'kernel:routines'],
      availability: { everyone: true, channels: ['teams', 'telegram'], principals: [] },
      consultation: { consultable: true, mayConsult: true },
    },
    {
      slug: 'paul',
      name: 'Paul',
      description: 'Recherche und Marktanalyse. Nur über Rückfragen erreichbar.',
      plugins: ['@idaria/agent-seo-analyst', 'kernel:sandbox'],
      availability: { everyone: false, channels: null, principals: [] },
      consultation: { consultable: true, mayConsult: false },
    },
    {
      slug: 'runde',
      name: 'Runde',
      description: 'Moderiert Abstimmungen und Diskussionen in Teams-Kanälen und Besprechungen.',
      archetype: 'facilitator',
      availability: { everyone: true, channels: ['teams'], principals: [] },
    },
    {
      slug: 'otto',
      name: 'Otto',
      description: 'IT-Betrieb (pausiert). Wartungsfenster und Störungsmeldungen.',
      status: 'disabled',
      plugins: ['kernel:triggers'],
      availability: { everyone: false, channels: ['teams'], principals: ['role:it'] },
    },
  ],
  // from → to. disclosure keys: context, source[:<system>], classification[:<class>], default.
  consultationGrants: [
    { from: 'karen', to: 'paul', grant: { disclosure: { default: 'full' }, memoryAccess: 'none', maxCallsPerTurn: 3 } },
    { from: 'karen', to: 'jonas', grant: { disclosure: { default: 'aggregate', context: 'existence' }, memoryAccess: 'discreet', maxCallsPerTurn: 1, maxCallsPerDay: 50 } },
    { from: 'mira', to: 'jonas', grant: { disclosure: { default: 'redacted', classification: 'existence' }, maxCallsPerTurn: 2, maxCallsPerDay: 20, channelScope: ['teams'] } },
    { from: 'mira', to: 'paul', grant: { disclosure: { default: 'full' }, maxCallsPerDay: 100 } },
    { from: 'lea', to: 'karen', grant: { disclosure: { default: 'redacted', context: 'none' }, memoryAccess: 'none' } },
  ],
  schedules: [
    { agent: 'karen', cron: '0 8 * * 1', timezone: 'Europe/Berlin', prompt: 'Fasse die offenen Themen der letzten Woche für den Wochenstart zusammen.' },
    { agent: 'mira', cron: '30 7 * * 1-5', timezone: 'Europe/Berlin', prompt: 'Prüfe die Vertriebs-Pipeline auf Angebote ohne Rückmeldung seit 7 Tagen.' },
  ],
  routine: {
    agent: 'karen',
    name: 'Freitags-Rückblick',
    cron: '0 16 * * 5',
    prompt: 'Schreibe einen kurzen Wochenrückblick mit den drei wichtigsten Ergebnissen.',
  },
};

const log = (msg) => console.log(`[seed] ${msg}`);
const warn = (msg) => console.warn(`[seed] ⚠ ${msg}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const enc = encodeURIComponent;

async function ensureLlm(k) {
  try {
    await k.get('/api/v1/operator/agents');
    return;
  } catch (err) {
    if (!(err instanceof KernelError) || err.status !== 503) throw err;
  }
  const key = process.env.ANTHROPIC_API_KEY?.trim();
  if (!key) {
    throw new Error('the agent routes need an LLM provider: set ANTHROPIC_API_KEY in dev.env (or connect one under Admin → LLM access) and run seed again');
  }
  log('agent runtime has no LLM key yet; saving ANTHROPIC_API_KEY from dev.env through admin settings');
  await k.patch('/api/v1/admin/settings', { changes: [{ key: 'ANTHROPIC_API_KEY', value: key }] });
  const deadline = Date.now() + LLM_WAIT_MS;
  while (Date.now() < deadline) {
    await sleep(2000);
    try {
      await k.get('/api/v1/operator/agents');
      return;
    } catch (err) {
      if (!(err instanceof KernelError) || err.status !== 503) throw err;
    }
  }
  throw new Error('agent runtime still unavailable after saving the key; check `idaria-dev logs middleware`');
}

async function ensureAgent(k, agent) {
  const body = {
    slug: agent.slug,
    name: agent.name,
    description: agent.description,
    ...(agent.archetype ? { archetype: agent.archetype } : {}),
  };
  try {
    await k.post('/api/v1/operator/agents', body);
    log(`agent ${agent.slug} created`);
  } catch (err) {
    if (!(err instanceof KernelError) || err.status !== 409) throw err;
    log(`agent ${agent.slug} exists, updating`);
  }
  await k.patch(`/api/v1/operator/agents/${enc(agent.slug)}`, {
    name: agent.name,
    description: agent.description,
    status: agent.status ?? 'enabled',
  });
}

async function grantPlugins(k, agent, grantable) {
  if (!agent.plugins) return;
  const wanted = agent.plugins.filter((id) => grantable.has(id));
  const missing = agent.plugins.filter((id) => !grantable.has(id));
  if (missing.length) warn(`${agent.slug}: not installed here, skipped: ${missing.join(', ')}`);
  await k.put(`/api/v1/operator/agents/${enc(agent.slug)}/plugins`, {
    plugins: wanted.map((id) => ({ id, enabled: true })),
    confirmBroadReach: true,
  });
}

async function setAvailability(k, agent) {
  await k.put(`/api/v1/operator/agents/${enc(agent.slug)}/availability`, agent.availability);
}

async function setConsultation(k, agent) {
  if (!agent.consultation) return;
  await k.put(`/api/v1/operator/agents/${enc(agent.slug)}/consultation`, agent.consultation);
}

async function ensureSchedule(k, schedule) {
  const path = `/api/v1/operator/agents/${enc(schedule.agent)}/schedules`;
  const { schedules = [] } = await k.get(path);
  const exists = schedules.some(
    (s) => s.cron === schedule.cron && (s.payload?.prompt ?? s.prompt) === schedule.prompt,
  );
  if (exists) return log(`schedule ${schedule.agent} "${schedule.cron}" exists`);
  await k.post(path, {
    cron: schedule.cron,
    timezone: schedule.timezone,
    payload: { prompt: schedule.prompt },
    status: 'enabled',
  });
  log(`schedule ${schedule.agent} "${schedule.cron}" created`);
}

async function listRoutines(k) {
  const res = await k.get('/api/v1/routines');
  return Array.isArray(res) ? res : (res.routines ?? res.items ?? []);
}

// A web routine delivers into the chat it was created in. `POST /api/chat`
// does not create that chat document (the UI saves it through the sessions
// route), and a routine whose chat is missing pauses itself on its first run
// ("web chat conversation … no longer exists"). So the seed saves the chat
// first, the same way the UI does.
async function ensureSeedChat(k) {
  const path = `/api/chat/sessions/${enc(SEED_CHAT_SESSION)}`;
  try {
    await k.get(path);
    return;
  } catch (err) {
    if (!(err instanceof KernelError) || err.status !== 404) throw err;
  }
  const now = Date.now();
  await k.put(path, { id: SEED_CHAT_SESSION, title: 'idaria-dev Seed', createdAt: now, updatedAt: now, messages: [] });
  log(`web chat "${SEED_CHAT_SESSION}" created (delivery target of the routine)`);
}

async function ensureRoutine(k, routine) {
  await ensureSeedChat(k);
  const existing = (await listRoutines(k)).find((r) => r.name === routine.name);
  if (existing) {
    // Heals a routine that paused itself while its chat was missing.
    if (existing.status === 'paused') {
      await k.patch(`/api/v1/routines/${enc(existing.id)}/status`, { status: 'active' });
      return log(`routine "${routine.name}" was paused; resumed`);
    }
    return log(`routine "${routine.name}" exists`);
  }
  log(`asking ${routine.agent} to create routine "${routine.name}" (one LLM turn)`);
  const message =
    `Lege bitte mit dem Werkzeug manage_routine eine Routine an, ohne Rückfrage: ` +
    `Name "${routine.name}", Cron "${routine.cron}", Auftrag "${routine.prompt}". ` +
    `Antworte danach nur mit "angelegt".`;
  try {
    await k.post('/api/chat', { message, sessionId: SEED_CHAT_SESSION, agentSlug: routine.agent }, { timeoutMs: ROUTINE_TURN_TIMEOUT_MS });
  } catch (err) {
    warn(`routine turn failed: ${err.message}`);
  }
  if ((await listRoutines(k)).some((r) => r.name === routine.name)) {
    log(`routine "${routine.name}" created`);
  } else {
    warn(`routine "${routine.name}" is missing after the turn; create it in the web chat with ${routine.agent}`);
  }
}

async function main() {
  const skipRoutine = process.argv.includes('--skip-routine');
  const k = await connect();
  await ensureLlm(k);

  const catalog = await k.get('/api/v1/operator/agents/plugin-catalog');
  const grantable = new Set(catalog.items.filter((i) => i.capability).map((i) => i.id));

  for (const agent of WORKFORCE.agents) {
    await ensureAgent(k, agent);
    if (agent.archetype !== 'facilitator') await grantPlugins(k, agent, grantable);
    await setAvailability(k, agent);
    await setConsultation(k, agent);
  }
  for (const { from, to, grant } of WORKFORCE.consultationGrants) {
    await k.put(`/api/v1/operator/agents/${enc(from)}/consultation/grants/${enc(to)}`, grant);
    log(`consultation ${from} → ${to}`);
  }
  for (const { channelType, agent } of WORKFORCE.channelDefaults) {
    await k.put('/api/v1/operator/default-agents', {
      principal: null,
      channel_type: channelType,
      agent_slug: agent,
      confirmBroadReach: true,
    });
    log(`default agent for ${channelType}: ${agent}`);
  }

  for (const schedule of WORKFORCE.schedules) await ensureSchedule(k, schedule);
  if (skipRoutine) log('routine skipped (--skip-routine)');
  else await ensureRoutine(k, WORKFORCE.routine);

  const { triggers = [] } = await k.get('/api/v1/operator/triggers');
  log(`done: ${WORKFORCE.agents.length} agents, ${WORKFORCE.consultationGrants.length} consultation grants, ${triggers.length} triggers, ${(await listRoutines(k)).length} routines`);
}

main().catch((err) => {
  console.error(`[seed] failed: ${err.message}`);
  process.exit(1);
});
