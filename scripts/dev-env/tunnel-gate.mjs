#!/usr/bin/env node
// Path gate in front of the local kernel for `idaria-dev tunnel`. The tunnel
// points at this gate, never at the kernel: the public URL then reaches only
// what Teams needs, and the operator API and login of the local kernel stay
// private whatever tunnel provider is used.
//
//   IDARIA_DEV_GATE_PORT (default 8181)  → 127.0.0.1:IDARIA_DEV_KERNEL_PORT (default 8180)
//
// Allowed: /api/teams/* (Bot Framework endpoints, default and per-agent bots),
// /api/messages (legacy endpoint), /p/channel-teams/* (Teams tabs), /health.
// Everything else answers 404 without reaching the kernel.
import { realpathSync } from 'node:fs';
import http from 'node:http';
import { fileURLToPath } from 'node:url';

const GATE_PORT = Number(process.env.IDARIA_DEV_GATE_PORT ?? '8181');
const KERNEL_PORT = Number(process.env.IDARIA_DEV_KERNEL_PORT ?? '8180');
const ALLOWED_PREFIXES = ['/api/teams/', '/p/channel-teams/'];
const ALLOWED_EXACT = new Set(['/api/messages', '/health']);

export function isAllowed(rawUrl) {
  let path;
  try {
    path = new URL(rawUrl, 'http://gate').pathname;
  } catch {
    return false;
  }
  // Reject encoded or dotted segments instead of guessing how the kernel
  // would normalise them.
  if (/%2e|%2f|%5c|\/\.\.?(\/|$)/i.test(rawUrl)) return false;
  return ALLOWED_EXACT.has(path) || ALLOWED_PREFIXES.some((p) => path.startsWith(p));
}

function forward(req, res) {
  if (!isAllowed(req.url ?? '')) {
    res.writeHead(404, { 'content-type': 'text/plain' }).end('not found');
    return;
  }
  const upstream = http.request(
    { host: '127.0.0.1', port: KERNEL_PORT, method: req.method, path: req.url, headers: req.headers },
    (up) => {
      res.writeHead(up.statusCode ?? 502, up.headers);
      up.pipe(res);
    },
  );
  upstream.on('error', (err) => {
    console.error(`[tunnel-gate] kernel unreachable: ${err.message}`);
    if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain' });
    res.end('kernel unreachable');
  });
  req.pipe(upstream);
}

// Started as a script (not imported): compare paths as paths (entryPointGuard.test.ts).
const isEntryPoint = Boolean(process.argv[1]) && fileURLToPath(import.meta.url) === realpathSync(process.argv[1]);
if (isEntryPoint) {
  http.createServer(forward).listen(GATE_PORT, '127.0.0.1', () => {
    console.log(`[tunnel-gate] 127.0.0.1:${GATE_PORT} → 127.0.0.1:${KERNEL_PORT} (Teams paths and /health only)`);
  });
}
