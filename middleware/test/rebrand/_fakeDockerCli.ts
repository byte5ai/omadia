/**
 * In-memory stand-in for the docker CLI calls of the instance migration
 * (`scripts/rebrand/instance/docker.mjs`), recording every call in order, in
 * the spirit of middleware/sidecars/updater/test/_fakeDocker.mjs. It answers
 * the read commands from its state and applies `volume create`, `run` (the
 * copy helper) and `rename`; anything else is recorded and refused, so a
 * stray `rm` / `stop` fails the test instead of passing silently.
 */
export interface FakeContainer {
  name: string;
  state: string;
  volume?: string;
}

export function createFakeDockerCli(opts: { containers?: FakeContainer[]; volumes?: Record<string, string[]>; reachable?: boolean } = {}) {
  const calls: string[][] = [];
  const containers = new Map((opts.containers ?? []).map((c) => [c.name, { ...c }]));
  const volumes = new Map(Object.entries(opts.volumes ?? {}).map(([k, v]) => [k, [...v]]));

  function exec(args: string[]): string {
    calls.push(args);
    const [cmd, sub] = args;
    if (opts.reachable === false) throw new Error('Cannot connect to the Docker daemon at unix:///var/run/docker.sock');
    if (cmd === 'version') return '27.0.0';
    if (cmd === 'volume' && sub === 'ls') return [...volumes.keys()].join('\n');
    if (cmd === 'volume' && sub === 'create') {
      volumes.set(args[2] as string, volumes.get(args[2] as string) ?? []);
      return args[2] as string;
    }
    if (cmd === 'ps') return [...containers.values()].map((c) => `${c.name}\t${c.state}`).join('\n');
    if (cmd === 'run') {
      const from = (args[3] as string).split(':')[0] as string;
      const to = (args[5] as string).split(':')[0] as string;
      volumes.set(to, [...(volumes.get(from) ?? [])]);
      return '';
    }
    if (cmd === 'rename') {
      const c = containers.get(args[1] as string);
      if (!c) throw new Error(`No such container: ${String(args[1])}`);
      containers.delete(c.name);
      containers.set(args[2] as string, { ...c, name: args[2] as string });
      return '';
    }
    throw new Error(`fake docker: unexpected command ${args.join(' ')}`);
  }
  return { exec, calls, containers, volumes };
}
