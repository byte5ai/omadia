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
import { ensureDeclaredGrants, installFromRegistry, installedPlugin, reconfigurePlugin } from './kernel-ops.mjs';

const M365_ID = '@idaria/integration-microsoft365';
const CHANNEL_TEAMS_ID = '@idaria/channel-teams';

const log = (msg) => console.log(`[teams] ${msg}`);

function botSettings() {
  return {
    tenantId: requireEnv('IDARIA_DEV_TEAMS_TENANT_ID'),
    appId: requireEnv('IDARIA_DEV_TEAMS_BOT_ID'),
    password: requireEnv('IDARIA_DEV_TEAMS_BOT_PASSWORD'),
    publicUrl: requireEnv('IDARIA_DEV_PUBLIC_URL').replace(/\/$/, ''),
  };
}

async function connectTeams() {
  const bot = botSettings();
  const k = await connect();
  const m365Config = { microsoft_tenant_id: bot.tenantId, microsoft_app_id: bot.appId };
  if (await installedPlugin(k, M365_ID)) {
    await reconfigurePlugin(k, M365_ID, m365Config, { microsoft_app_password: bot.password }, log);
  } else {
    await installFromRegistry(k, M365_ID, process.env.IDARIA_DEV_M365_VERSION, { ...m365Config, microsoft_app_password: bot.password }, log);
  }
  if (await installedPlugin(k, CHANNEL_TEAMS_ID)) {
    log(`${CHANNEL_TEAMS_ID} already installed`);
  } else {
    await installFromRegistry(k, CHANNEL_TEAMS_ID, process.env.IDARIA_DEV_CHANNEL_TEAMS_VERSION, {}, log);
  }
  await ensureDeclaredGrants(k, CHANNEL_TEAMS_ID, log);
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
