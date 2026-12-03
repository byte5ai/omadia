#!/usr/bin/env node
// Renders the Teams app package of the local dev bot from the canonical
// template in byte5ai/idaria-channel-teams (appPackage/). The template is the
// single source for RSC permissions, tabs and icons; this script only fills in
// the dev values. Called by `idaria-dev teams app`.
//
// Inputs (environment, from IDARIA_DEV_HOME/dev.env):
//   IDARIA_DEV_TEAMS_BOT_ID   Entra app id of the dev bot (required)
//   IDARIA_DEV_PUBLIC_URL     https origin of the tunnel (required)
//   IDARIA_DEV_TEAMS_APP_NAME short name in Teams (default idaria-dev)
//   IDARIA_DEV_TEAMS_TEMPLATE_REF  git ref of the template (default main)
//   IDARIA_DEV_APP_REVISION   bump to replace an uploaded package (default 0)
//
// The Teams app id is generated once and kept in IDARIA_DEV_HOME/teams-app-id,
// so a new upload updates the existing app instead of adding a second one.
// Output: IDARIA_DEV_HOME/teams-app/<name>-<version>.zip
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const TEMPLATE_REPO = 'byte5ai/idaria-channel-teams';
const MANIFEST_VERSION = '1.25';
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REF = /^[A-Za-z0-9._/-]+$/;

function fail(message) {
  console.error(`[teams-app] ${message}`);
  process.exit(1);
}

function required(name) {
  const value = process.env[name]?.trim();
  if (!value) fail(`${name} is not set (dev.env)`);
  return value;
}

async function fromTemplate(ref, file) {
  const url = `https://raw.githubusercontent.com/${TEMPLATE_REPO}/${ref}/appPackage/${file}`;
  const res = await fetch(url);
  if (!res.ok) fail(`template ${file} at ${ref}: HTTP ${res.status} from ${url}`);
  return Buffer.from(await res.arrayBuffer());
}

function stableAppId(devHome) {
  const file = join(devHome, 'teams-app-id');
  if (existsSync(file)) {
    const id = readFileSync(file, 'utf8').trim();
    if (GUID.test(id)) return id;
    fail(`${file} does not hold a GUID; delete it to generate a new Teams app id`);
  }
  const id = randomUUID();
  writeFileSync(file, `${id}\n`, { mode: 0o600 });
  return id;
}

function render(template, strings, raw) {
  let out = template;
  for (const [key, value] of Object.entries(raw)) out = out.replaceAll(`{{${key}}}`, value);
  for (const [key, value] of Object.entries(strings)) {
    // Mandatory JSON escaping (appPackage/README.md, "Escaping rule").
    out = out.replaceAll(`{{${key}}}`, JSON.stringify(value).slice(1, -1));
  }
  const leftover = out.match(/\{\{[A-Z_]+\}\}/);
  if (leftover) fail(`template placeholder not rendered: ${leftover[0]}`);
  return JSON.parse(out);
}

async function main() {
  const devHome = process.env.IDARIA_DEV_HOME?.trim() || join(homedir(), '.idaria-dev');
  const botId = required('IDARIA_DEV_TEAMS_BOT_ID');
  if (!GUID.test(botId)) fail('IDARIA_DEV_TEAMS_BOT_ID must be a GUID (the Entra app id)');
  const publicUrl = new URL(required('IDARIA_DEV_PUBLIC_URL'));
  if (publicUrl.protocol !== 'https:') fail('IDARIA_DEV_PUBLIC_URL must be https');
  const host = publicUrl.host;
  const name = process.env.IDARIA_DEV_TEAMS_APP_NAME?.trim() || 'idaria-dev';
  const ref = process.env.IDARIA_DEV_TEAMS_TEMPLATE_REF?.trim() || 'main';
  if (!REF.test(ref)) fail(`IDARIA_DEV_TEAMS_TEMPLATE_REF is not a plain git ref: ${ref}`);
  const revision = Number(process.env.IDARIA_DEV_APP_REVISION ?? '0');
  if (!Number.isInteger(revision) || revision < 0) fail('IDARIA_DEV_APP_REVISION must be a non-negative integer');

  const templateRevision = Number((await fromTemplate(ref, 'TEMPLATE_REVISION.txt')).toString('utf8').trim());
  if (!Number.isInteger(templateRevision) || templateRevision < 1) fail('TEMPLATE_REVISION.txt is not a positive integer');
  const version = `1.${templateRevision}.${revision}`;
  const appId = stableAppId(devHome);
  if (appId.toLowerCase() === botId.toLowerCase()) fail('Teams app id and bot id must differ');

  const template = render(
    (await fromTemplate(ref, 'manifest.json.template')).toString('utf8'),
    {
      VERSION: version,
      APP_ID: appId,
      BOT_ID: botId,
      NAME_SHORT: name.slice(0, 30),
      NAME_FULL: `${name} (local development)`.slice(0, 100),
      DESCRIPTION: 'idaria development bot; talks to a local kernel.',
      DESCRIPTION_FULL:
        'Development build of idaria. Messages go through a tunnel to a developer machine; ' +
        'the bot is offline whenever that machine or its tunnel is.',
      ACCENT_COLOR: '#141416',
      DEVELOPER_NAME: 'idaria',
      DEVELOPER_WEBSITE_URL: 'https://idaria.ai',
      DEVELOPER_PRIVACY_URL: 'https://idaria.ai/privacy',
      DEVELOPER_TERMS_URL: 'https://idaria.ai/terms',
      TAB_BASE_URL: `https://${host}/p/channel-teams`,
      MIDDLEWARE_HOST: host,
    },
    { COMMAND_LISTS: '[]', VALID_DOMAINS: JSON.stringify([host]) },
  );
  // The org catalog refuses packages without `supportsChannelFeatures`, which
  // needs manifest schema 1.25; the template is still on 1.17.
  const manifest = {
    ...template,
    $schema: `https://developer.microsoft.com/json-schemas/teams/v${MANIFEST_VERSION}/MicrosoftTeams.schema.json`,
    manifestVersion: MANIFEST_VERSION,
    supportsChannelFeatures: 'tier1',
  };

  const outDir = join(devHome, 'teams-app');
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  for (const icon of ['color.png', 'outline.png']) writeFileSync(join(outDir, icon), await fromTemplate(ref, icon));
  const zipName = `${name}-${version}.zip`;
  rmSync(join(outDir, zipName), { force: true });
  execFileSync('zip', ['-X', '-q', zipName, 'manifest.json', 'color.png', 'outline.png'], { cwd: outDir });
  console.log(`${join(outDir, zipName)}`);
  console.log(`  Teams app id ${appId}, bot ${botId}, host ${host}, template rev ${templateRevision} (${ref})`);
}

await main();
