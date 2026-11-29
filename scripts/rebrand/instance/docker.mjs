/**
 * Published-app volumes (`omadia-pub-data-<sha256(appId)[0:24]>`,
 * packages/harness-publish/src/dockerPublishRuntime.ts). A docker volume
 * cannot be renamed: each is copied into `idaria-pub-data-<same hash>` by a
 * helper container; the source stays.
 */
import { execFileSync } from 'node:child_process';

const OLD = 'omadia-pub-data-';
const NEW = 'idaria-pub-data-';
const HELPER_IMAGE = 'alpine:3';

function docker(args) {
  return execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

export function planDockerVolumes() {
  try {
    docker(['version', '--format', '{{.Server.Version}}']);
  } catch (err) {
    return { reachable: false, reason: err instanceof Error ? err.message.split('\n')[0] : String(err), copies: [] };
  }
  const all = new Set(docker(['volume', 'ls', '-q']).split('\n').filter(Boolean));
  const copies = [...all]
    .filter((v) => v.startsWith(OLD))
    .map((from) => ({ from, to: NEW + from.slice(OLD.length), exists: all.has(NEW + from.slice(OLD.length)) }));
  return { reachable: true, copies };
}

export function applyDockerVolumes(plan, reporter) {
  for (const c of plan.copies) {
    if (c.exists) {
      reporter.info('docker', `volume ${c.to} exists already; ${c.from} not copied`);
      continue;
    }
    reporter.change('docker', `copy volume ${c.from} -> ${c.to} (source kept)`);
    docker(['volume', 'create', c.to]);
    docker(['run', '--rm', '-v', `${c.from}:/from:ro`, '-v', `${c.to}:/to`, HELPER_IMAGE, 'sh', '-c', 'cp -a /from/. /to/']);
  }
}
