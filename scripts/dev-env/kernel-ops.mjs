// Operator-API steps shared by the dev-env scripts (seed, scenario, teams):
// making the agent runtime usable and installing plugins from the registry.
import { KernelError } from './kernel-client.mjs';

const LLM_WAIT_MS = 60_000;
const JOB_POLL_MS = 1500;
const JOB_TIMEOUT_MS = 180_000;
const INSTALL_REQUEST_TIMEOUT_MS = 180_000;
const TERMINAL_STATES = new Set(['active', 'errored', 'failed', 'cancelled']);

const enc = encodeURIComponent;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function agentRuntimeUp(k) {
  try {
    await k.get('/api/v1/operator/agents');
    return true;
  } catch (err) {
    if (!(err instanceof KernelError) || err.status !== 503) throw err;
    return false;
  }
}

// The agent routes answer 503 without an LLM provider. A key that reached
// dev.env after the first start is not in the agent runtime's vault yet, so it
// is saved through the admin settings.
export async function ensureLlm(k, log) {
  if (await agentRuntimeUp(k)) return;
  const key = process.env.ANTHROPIC_API_KEY?.trim();
  if (!key) {
    throw new Error('the agent routes need an LLM provider: set ANTHROPIC_API_KEY in dev.env (or connect one under Admin → LLM access) and run again');
  }
  log('agent runtime has no LLM key yet; saving ANTHROPIC_API_KEY from dev.env through admin settings');
  await k.patch('/api/v1/admin/settings', { changes: [{ key: 'ANTHROPIC_API_KEY', value: key }] });
  const deadline = Date.now() + LLM_WAIT_MS;
  while (Date.now() < deadline) {
    await sleep(2000);
    if (await agentRuntimeUp(k)) return;
  }
  throw new Error('agent runtime still unavailable after saving the key; check `idaria-dev logs middleware`');
}

export async function installedPlugin(k, id) {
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
export async function installFromRegistry(k, id, version, values, log) {
  const query = version ? `?version=${enc(version)}` : '';
  const fetched = await k.post(`/api/v1/install/registry/${enc(id)}${query}`, {}, { timeoutMs: INSTALL_REQUEST_TIMEOUT_MS });
  log(`${id} ${fetched.version} fetched from ${fetched.registry}`);
  const { job: created } = await k.post(`/api/v1/install/plugins/${enc(id)}`, {});
  let job = await waitForJob(k, created.id);
  if (job.state === 'awaiting_config') {
    ({ job } = await k.post(`/api/v1/install/jobs/${enc(job.id)}/configure`, { values }, { timeoutMs: INSTALL_REQUEST_TIMEOUT_MS }));
    if (!TERMINAL_STATES.has(job.state)) job = await waitForJob(k, job.id);
  }
  if (job.state !== 'active') throw new Error(`${id}: install ended ${job.state}: ${JSON.stringify(job.error)}`);
  log(`${id} ${job.plugin_version} active`);
}

export async function reconfigurePlugin(k, id, config, secrets, log) {
  if (Object.keys(config).length) await k.patch(`/api/v1/admin/runtime/installed/${enc(id)}/config`, config);
  if (Object.keys(secrets).length) await k.patch(`/api/v1/admin/runtime/installed/${enc(id)}/secrets`, { set: secrets });
  log(`${id} already installed; configuration updated`);
}

// A plugin that declares `permissions.sql` or public paths gets neither until
// an operator grants them: without the SQL grant it has no database (Teams
// then knows no conversation and no one counts as present in a channel),
// without the path grant its pages answer 404 `public_path.not_granted`.
// Grants what the manifest declares and is still missing; an install or an
// upload of a new version does not do that by itself.
export async function ensureDeclaredGrants(k, id, log) {
  const path = `/api/v1/admin/runtime/installed/${enc(id)}/grants`;
  const { missing = [] } = await k.get(path);
  if (!missing.length) return log(`${id}: declared permissions are granted`);
  const paths = missing.filter((m) => m.kind === 'public_path').map((m) => m.path);
  const body = {
    ...(missing.some((m) => m.kind === 'sql') ? { sql: true } : {}),
    ...(paths.length ? { public_paths: paths } : {}),
  };
  await k.put(path, body, { timeoutMs: INSTALL_REQUEST_TIMEOUT_MS });
  log(`${id}: granted ${Object.keys(body).join(' and ')}`);
}
