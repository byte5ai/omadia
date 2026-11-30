/** The pieces of the instance migration that tests (and other tools) use. */
export { createIdMap, parseMapPairs, sanitizedSessionPrefix, OLD_SCOPE, NEW_SCOPE } from './ids.mjs';
export { fitIdentifierOld, makeObjectName, oldArchetypeDatabaseNames, newArchetypeDatabaseNames, tablePrefixPair } from './names.mjs';
export { decryptVault, encryptVault, planVault } from './vault.mjs';
export { importsOldScope, planJsonFiles, planScratch, planUploadedPackages, scratchDirName } from './files.mjs';
export { resolveInstancePaths } from './paths.mjs';
export { mapMemoryPath, mapObjectName, transformValue } from './rows.mjs';
export { implicitTarget, rewriteBody } from './objects.mjs';
export { ROW_LOCATIONS, NEVER_WRITTEN_TABLES } from './locations.mjs';
export { loadKernel } from './kernel.mjs';
export { createReporter, PreconditionError } from './report.mjs';
export { runMigration, EXIT } from './migrate.mjs';
export { planDocker, applyDocker } from './docker.mjs';
