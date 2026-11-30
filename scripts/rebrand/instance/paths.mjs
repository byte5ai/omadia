/**
 * The data dir and the uploaded-packages dir, resolved exactly as the kernel
 * resolves them (middleware/src/platform/paths.ts, `resolveStateDir` in
 * middleware/src/config.ts):
 *
 *   data dir          PLATFORM_DATA_DIR, else <middleware>/data
 *   uploaded packages UPLOADED_PACKAGES_DIR, else <PLATFORM_DATA_DIR>/.uploaded-packages,
 *                     else <middleware>/.uploaded-packages
 *
 * Relative values resolve against the middleware root, as in the kernel.
 * `--data-dir` stands in for PLATFORM_DATA_DIR and `--uploaded-packages-dir`
 * for UPLOADED_PACKAGES_DIR; a flag wins over the environment.
 */
import path from 'node:path';

const UPLOADED_LEAF = '.uploaded-packages';

export function resolveInstancePaths({ dataDirFlag, uploadedDirFlag, env, middlewareDir }) {
  const resolve = (v) => (path.isAbsolute(v) ? v : path.resolve(middlewareDir, v));
  const nonEmpty = (v) => (typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined);
  const platform = nonEmpty(dataDirFlag) ?? nonEmpty(env['PLATFORM_DATA_DIR']);
  const dataDir = platform ? resolve(platform) : path.join(middlewareDir, 'data');
  const uploaded = nonEmpty(uploadedDirFlag) ?? nonEmpty(env['UPLOADED_PACKAGES_DIR']);
  const uploadedDir = uploaded
    ? resolve(uploaded)
    : platform
      ? path.join(resolve(platform), UPLOADED_LEAF)
      : path.join(middlewareDir, UPLOADED_LEAF);
  const source = {
    dataDir: nonEmpty(dataDirFlag) ? '--data-dir' : nonEmpty(env['PLATFORM_DATA_DIR']) ? 'PLATFORM_DATA_DIR' : 'default',
    uploadedDir: nonEmpty(uploadedDirFlag)
      ? '--uploaded-packages-dir'
      : nonEmpty(env['UPLOADED_PACKAGES_DIR'])
        ? 'UPLOADED_PACKAGES_DIR'
        : platform
          ? 'data dir'
          : 'default',
  };
  return { dataDir, uploadedDir, source };
}
