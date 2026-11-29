// Files the kernel and the web UI load at startup, checked in the packaged app.
// afterPack runs the check on every platform; electron-builder.yml explains how
// a package could come out without them.

import fs from 'node:fs';
import path from 'node:path';

export const RUNTIME_SENTINELS = [
  'idaria/middleware/dist/index.js',
  'idaria/middleware/node_modules/@idaria/plugin-api/package.json',
  'idaria/middleware/node_modules/@idaria/llm-adapter-anthropic/package.json',
  'idaria/middleware/node_modules/express/package.json',
  // The kernel loads its built-in plugins from here (`builtInPackagesDir`).
  'idaria/middleware/node_modules/@idaria/orchestrator/manifest.yaml',
  'idaria/web-ui/server.js',
  'idaria/web-ui/.next/BUILD_ID',
  'idaria/web-ui/node_modules/next/package.json',
];

/** Sentinels missing under a packaged app's resources directory. */
export function missingRuntimeEntries(resourcesDir) {
  return RUNTIME_SENTINELS.filter((rel) => !fs.existsSync(path.join(resourcesDir, ...rel.split('/'))));
}

export function assertRuntimeComplete(resourcesDir) {
  const missing = missingRuntimeEntries(resourcesDir);
  if (missing.length > 0) {
    throw new Error(
      `[afterPack] the package lacks files the kernel or the web UI loads at startup, ` +
        `so the app would not start; missing under ${resourcesDir}: ${missing.join(', ')}`,
    );
  }
}
