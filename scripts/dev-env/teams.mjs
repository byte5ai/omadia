#!/usr/bin/env node
// Connects the local kernel to a Teams dev bot. Called by `idaria-dev teams`.
//
//   idaria-dev teams        install + configure the M365 connector and
//                           channel-teams from the plugin registry (idempotent)
//   idaria-dev teams app    render the Teams app package (teams-app.mjs)
//
// One bot, single tenant: the bot credentials live in the M365 connector
// (microsoft_tenant_id, microsoft_app_id, secret microsoft_app_password);
// channel-teams reads them through its depends_on chain. The kernel gets
// MICROSOFT_APP_TYPE=SingleTenant and TEAMS_PUBLIC_BASE_URL from idaria-dev up.
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { connect, requireEnv } from './kernel-client.mjs';

const M365_ID = '@idaria/integration-microsoft365';
const CHANNEL_TEAMS_ID = '@idaria/channel-teams';
const JOB_POLL_MS = 1500;
const JOB_TIMEOUT_MS = 180_000;
const TERMINAL_STATES = new Set(['active', 'errored', 'failed', 'cancelled']);

const log = (msg) => console.log(`[teams] ${msg}`);
const enc = encodeURIComponent;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function botSettings() {
  return {
    tenantId: requireEnv('IDARIA_DEV_TEAMS_TENANT_ID'),
    appId: requireEnv('IDARIA_DEV_TEAMS_BOT_ID'),
    password: requireEnv('IDARIA_DEV_TEAMS_BOT_PASSWORD'),
    publicUrl: requireEnv('IDARIA_DEV_PUBLIC_URL').replace(/\/$/, ''),
  };
}

async function installedPlugin(k, id) {
  const res = await k.get('/api/v1/admin/runtime/installed');
  const list = Array.isArray(res) ? res : (res.items ?? res.installed ?? res.plugins ?? []);
  return list.find((p) => (p.id ?? p.plugin_id) === id);
}

async function waitForJob(k, jobId) {
  const deadline = Date.now() + JOB_TIMEOUT_MS;
  for (;;) {
    const { job } = await k.get(`/api/v1/install/jobs/${enc(jobId)}`);
    if (TERMINAL_STATES.has(job.state) || job.state === 'awaiting_config') return job;
    if (Date.now() > deadline) throw new Error(`install job ${jobId} still ${job.state} after ${JOB_TIMEOUT_MS / 1000}s`);
    await sleep(JOB_POLL_MS);
  }
}

// Fetches the package from the registry, then runs the install job and
// answers its setup form with `values`.
async function install(k, id, version, values) {
  const query = version ? `?version=${enc(version)}` : '';
  const fetched = await k.post(`/api/v1/install/registry/${enc(id)}${query}`, {}, { timeoutMs: 180_000 });
  log(`${id} ${fetched.version} fetched from ${fetched.registry}`);
  const { job: created } = await k.post(`/api/v1/install/plugins/${enc(id)}`, {});
  let job = await waitForJob(k, created.id);
  if (job.state === 'awaiting_config') {
    ({ job } = await k.post(`/api/v1/install/jobs/${enc(job.id)}/configure`, { values }, { timeoutMs: 180_000 }));
    if (!TERMINAL_STATES.has(job.state)) job = await waitForJob(k, job.id);
  }
  if (job.state !== 'active') throw new Error(`${id}: install ended ${job.state}: ${JSON.stringify(job.error)}`);
  log(`${id} ${job.plugin_version} active`);
}

async function reconfigure(k, id, config, secrets) {
  if (Object.keys(config).length) await k.patch(`/api/v1/admin/runtime/installed/${enc(id)}/config`, config);
  if (Object.keys(secrets).length) await k.patch(`/api/v1/admin/runtime/installed/${enc(id)}/secrets`, { set: secrets });
  log(`${id} already installed; configuration updated`);
}

async function connectTeams() {
  const bot = botSettings();
  const k = await connect();
  const m365Config = { microsoft_tenant_id: bot.tenantId, microsoft_app_id: bot.appId };
  if (await installedPlugin(k, M365_ID)) {
    await reconfigure(k, M365_ID, m365Config, { microsoft_app_password: bot.password });
  } else {
    await install(k, M365_ID, process.env.IDARIA_DEV_M365_VERSION, { ...m365Config, microsoft_app_password: bot.password });
  }
  if (await installedPlugin(k, CHANNEL_TEAMS_ID)) {
    log(`${CHANNEL_TEAMS_ID} already installed`);
  } else {
    await install(k, CHANNEL_TEAMS_ID, process.env.IDARIA_DEV_CHANNEL_TEAMS_VERSION, {});
  }
  console.log(`
  Messaging endpoint for the Azure Bot: ${bot.publicUrl}/api/teams/messages
  Next: idaria-dev tunnel (own terminal), idaria-dev teams app, upload the zip in Teams.`);
}

const sub = process.argv[2];
if (sub === 'app') {
  const here = dirname(fileURLToPath(import.meta.url));
  const res = spawnSync(process.execPath, [join(here, 'teams-app.mjs')], { stdio: 'inherit' });
  process.exit(res.status ?? 1);
} else if (sub === undefined || sub === 'connect') {
  connectTeams().catch((err) => {
    console.error(`[teams] failed: ${err.message}`);
    process.exit(1);
  });
} else {
  console.error('usage: idaria-dev teams [connect|app]');
  process.exit(1);
}
