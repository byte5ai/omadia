import { describe, it } from 'node:test';
import { strict as assert } from 'node:assert';
import path from 'node:path';

import { packagedPackagesEnv, packagedVersionEnv } from '../src/kernelEnvDefaults.ts';

const runtime = { packaged: true, version: '1.2.3', kernelCwd: '/app/idaria/middleware' };

describe('env only the packaged app sets', () => {
  it('stamps the version the kernel and the web UI report', () => {
    assert.deepEqual(packagedVersionEnv(runtime), { IDARIA_VERSION: 'v1.2.3' });
  });

  it('loads built-in plugins from where @idaria/* imports resolve, so there is one module instance', () => {
    assert.deepEqual(packagedPackagesEnv(runtime), {
      BUILT_IN_PACKAGES_DIR: path.join('/app/idaria/middleware', 'node_modules', '@idaria'),
    });
  });

  it('leaves a dev run on the kernel defaults', () => {
    const dev = { ...runtime, packaged: false };
    assert.deepEqual(packagedVersionEnv(dev), {});
    assert.deepEqual(packagedPackagesEnv(dev), {});
  });
});
