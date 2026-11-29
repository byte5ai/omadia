/** Types of index.mjs, for the TypeScript tests in middleware/test/rebrand/. */
export declare const OLD_SCOPE: '@omadia/';
export declare const NEW_SCOPE: '@idaria/';

export interface IdMap {
  mapId(value: unknown): string | undefined;
  mapTokens(value: string): string;
  rewriteJson<T>(value: T, renameKeys?: Record<string, string>): T;
  extraOldIds(): string[];
  hasOldToken(value: unknown): boolean;
  readonly extra: Map<string, string>;
}
export declare function createIdMap(extra?: Map<string, string>): IdMap;
export declare function parseMapPairs(values: readonly string[]): Map<string, string>;
export declare function sanitizedSessionPrefix(pluginId: string): string;

export interface Kernel {
  sanitizedPluginPrefix(id: string): string;
  readonly PLUGIN_LEDGER_NAMESPACE: string;
  archetypeDatabaseNames(id: string): DbNames;
  migrationChecksum(text: string): string;
  listMigrationFiles(dir: string, pluginId: string, ledger: string): Promise<string[]>;
}
export interface DbNames {
  readonly schema: string;
  readonly runtimeRole: string;
  readonly migrationRole: string;
  readonly tablePrefix: string;
}
export declare function loadKernel(): Promise<Kernel>;
export declare function fitIdentifierOld(stem: string, suffix: string): string;
export declare function oldArchetypeDatabaseNames(kernel: Kernel, pluginId: string): DbNames;
export declare function newArchetypeDatabaseNames(kernel: Kernel, pluginId: string): DbNames;
export declare function tablePrefixPair(kernel: Kernel, oldId: string, newId: string): { from: string; to: string };

export type VaultAgents = Record<string, Record<string, string>>;
export interface VaultChange {
  kind: 'namespace' | 'key' | 'delete';
  from?: string;
  to?: string;
  namespace?: string;
  keys?: number;
}
export declare function decryptVault(text: string, key: Buffer): VaultAgents;
export declare function encryptVault(agents: VaultAgents, key: Buffer): string;
export declare function planVault(
  agents: VaultAgents,
  idMap: IdMap,
  opts?: { keyRenames?: Record<string, Record<string, string>>; keyDeletes?: Record<string, string[]> },
): { agents: VaultAgents; changes: VaultChange[] };

export interface JsonFilePlan {
  file: string;
  rel: string;
  content: string;
  renamed: { from: string; to: string }[];
  configChanged?: number;
}
export declare function planJsonFiles(dataDir: string, idMap: IdMap): Promise<JsonFilePlan[]>;
export declare function planScratch(dataDir: string, idMap: IdMap, knownIds: Iterable<string>): Promise<{ from: string; to: string; rel: string }[]>;
export declare function planUploadedPackages(dir: string, idMap: IdMap): Promise<{ remove: { id: string; newId: string; version: string; keepsId: boolean }[] }>;
export declare function importsOldScope(pkgDir: string): Promise<boolean>;
export declare function resolveInstancePaths(opts: { dataDirFlag?: string; uploadedDirFlag?: string; env: Record<string, string | undefined>; middlewareDir: string }): { dataDir: string; uploadedDir: string; source: { dataDir: string; uploadedDir: string } };
export declare function scratchDirName(pluginId: string): string;

export interface RowContext {
  idMap: IdMap;
  prefixPairs: { from: string; to: string }[];
  sessionPrefixPairs: { from: string; to: string }[];
}
export interface ColumnRule {
  name: string;
  kind: 'id' | 'token' | 'idArray' | 'json' | 'path' | 'ledger' | 'exact' | 'jsonKey' | 'prefix';
  renameKeys?: Record<string, string>;
  from?: string;
  to?: string;
  pairs?: Record<string, string>;
}
export declare function mapMemoryPath(p: string, ctx: RowContext): string;
export declare function mapObjectName(name: string, prefixPairs: { from: string; to: string }[]): string | undefined;
export declare function transformValue(col: ColumnRule, value: unknown, ctx: RowContext): unknown;
export declare function makeObjectName(name1: string, name2: string | null, label: string | null): string;
export declare function implicitTarget(name: string, oldTable: string, newTable: string, columns: string[]): string | undefined;
export declare function rewriteBody(text: string, replacements: { from: string; to: string }[]): string;
export declare const ROW_LOCATIONS: readonly { table: string; columns: readonly ColumnRule[] }[];
export declare const NEVER_WRITTEN_TABLES: readonly string[];

export interface ReportEntry {
  kind: string;
  area: string;
  message: string;
}
export interface Report {
  mode: 'apply' | 'dry-run';
  entries: ReportEntry[];
  warnings: { area: string; message: string }[];
  operatorActions: { area: string; message: string }[];
  changeCount: number;
  blockers: string[];
  verification?: { responsibleLeft: number; exactIdResidue: number; left: string[]; residue: { schema: string; table: string; column: string; scopedIdRows: number; brandRows: number; exactIdRows: number }[] };
}
export interface Reporter {
  readonly apply: boolean;
}
export declare function createReporter(opts?: { out?: (line: string) => void; apply?: boolean }): Reporter;
export declare class PreconditionError extends Error {}

export interface MigrationOptions {
  dataDir?: string;
  databaseUrl?: string;
  uploadedPackagesDir?: string;
  apply: boolean;
  backupDir?: string;
  pluginPackages: string[];
  skipLedgerChecksums: Set<string>;
  mapPairs: Map<string, string>;
  pluginIds: string[];
  docker?: boolean;
  strictResidue?: boolean;
  dockerExec?: DockerExec;
  env?: Record<string, string | undefined>;
  out?: (line: string) => void;
}
export declare const EXIT: { readonly OK: 0; readonly FAILED: 1; readonly RESIDUE: 2; readonly BLOCKED: 3 };
export declare function runMigration(opts: MigrationOptions): Promise<{ exitCode: number; report: Report }>;

export type DockerExec = (args: string[]) => string;
export interface DockerPlan {
  reachable: boolean;
  reason?: string;
  copies: { from: string; to: string; exists: boolean }[];
  renames: { from: string; to: string; kind: string; state: string; conflict: boolean }[];
}
export declare function planDocker(exec?: DockerExec): DockerPlan;
export declare function applyDocker(plan: DockerPlan, reporter: Reporter, exec?: DockerExec): void;
