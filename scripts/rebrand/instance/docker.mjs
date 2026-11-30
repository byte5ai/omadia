/**
 * Docker host objects of published apps and agent sandboxes (`--docker`).
 *
 * The renamed kernel finds its containers by NAME only:
 *  - published apps: `idaria-pub-<sha256(appId:version)[0:24]>`, served by a
 *    process started with `docker exec` into the running container
 *    (packages/harness-publish/src/dockerPublishRuntime.ts, `portFor`);
 *  - sandboxes: `idaria-sbx-<sha256(scopeKey)[0:24]>`, re-attached through the
 *    stored `sandbox_registry.sandbox_ref` (packages/harness-sandbox/src/dockerSandbox.ts).
 *
 * Old containers are RENAMED, not removed: the app's files exist only inside
 * its container (publish_versions keeps entrypoint and dir hash, no files;
 * `publish_rollback` is a pointer flip), so a removed container could not be
 * brought back from stored state. `docker rename` keeps the container
 * running, the app keeps serving, and the kernel finds it under the new name.
 * Labels (`omadia.publish.*`, `omadia.sandbox.scope-hash`) cannot be changed on
 * a container; the kernel does not read them.
 *
 * Data volumes `omadia-pub-data-<sha256(appId)[0:24]>` cannot be renamed: each
 * is copied into `idaria-pub-data-<same hash>` (source kept). A renamed
 * container keeps its mount on the OLD volume; the next version the kernel
 * publishes mounts the copy (see the runbook).
 */
import { execFileSync } from 'node:child_process';

const VOLUME = { from: 'omadia-pub-data-', to: 'idaria-pub-data-' };
const CONTAINERS = [
  { from: 'omadia-pub-', to: 'idaria-pub-', kind: 'published app' },
  { from: 'omadia-sbx-', to: 'idaria-sbx-', kind: 'sandbox' },
];
const HELPER_IMAGE = 'alpine:3';

/** The real CLI. Tests pass their own `exec(args) -> stdout`. */
export function dockerCli(args) {
  return execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

export function planDocker(exec = dockerCli) {
  try {
    exec(['version', '--format', '{{.Server.Version}}']);
  } catch (err) {
    return { reachable: false, reason: err instanceof Error ? err.message.split('\n')[0] : String(err), copies: [], renames: [] };
  }
  const volumes = new Set(exec(['volume', 'ls', '-q']).split('\n').filter(Boolean));
  const copies = [...volumes]
    .filter((v) => v.startsWith(VOLUME.from) && !v.startsWith(VOLUME.to))
    .sort()
    .map((from) => {
      const to = VOLUME.to + from.slice(VOLUME.from.length);
      return { from, to, exists: volumes.has(to) };
    });
  const rows = exec(['ps', '-a', '--format', '{{.Names}}\t{{.State}}']).split('\n').filter(Boolean).map((l) => {
    const [name, state] = l.split('\t');
    return { name, state };
  });
  const names = new Set(rows.map((r) => r.name));
  const renames = [];
  for (const r of rows.sort((a, b) => a.name.localeCompare(b.name))) {
    const rule = CONTAINERS.find((c) => r.name.startsWith(c.from));
    if (!rule) continue;
    const to = rule.to + r.name.slice(rule.from.length);
    renames.push({ from: r.name, to, kind: rule.kind, state: r.state, conflict: names.has(to) });
  }
  return { reachable: true, copies, renames };
}

/** Copies volumes first (the containers keep running; the kernel is stopped), then renames. */
export function applyDocker(plan, reporter, exec = dockerCli) {
  for (const c of plan.copies) {
    if (c.exists) {
      reporter.info('docker', `volume ${c.to} exists already; ${c.from} not copied`);
      continue;
    }
    reporter.change('docker', `copy volume ${c.from} -> ${c.to} (source kept)`);
    exec(['volume', 'create', c.to]);
    exec(['run', '--rm', '-v', `${c.from}:/from:ro`, '-v', `${c.to}:/to`, HELPER_IMAGE, 'sh', '-c', 'cp -a /from/. /to/']);
  }
  for (const r of plan.renames) {
    if (r.conflict) {
      reporter.warn('docker', `${r.kind} container ${r.to} exists already; ${r.from} left as it is (remove one of them by hand)`);
      continue;
    }
    reporter.change('docker', `rename ${r.kind} container ${r.from} -> ${r.to} (${r.state}; keeps running, volumes untouched)`);
    exec(['rename', r.from, r.to]);
  }
}
