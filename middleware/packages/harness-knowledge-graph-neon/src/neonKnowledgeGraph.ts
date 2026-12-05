import { Pool, type PoolClient } from 'pg';

import { randomUUID } from 'node:crypto';

import {
  agentInvocationNodeId,
  agentScopePrefix,
  authSubjectProps,
  CONVERSATION_HISTORY_NODE_TYPES,
  type ConversationHistoryPurgeFilter,
  channelIdentityNodeId,
  parseChannelIdentityNodeId,
  type UserChannelIdentity,
  SYSTEM_ACTOR_IDARIA_USER_ID,
  type ChannelKind,
  entityNodeId,
  excerptMergeCandidateNodeId,
  inconsistencyNodeId,
  memorableKnowledgeNodeId,
  mergeCandidateNodeId,
  palaiaExcerptNodeId,
  planNodeId,
  planStepNodeId,
  runNodeId,
  sessionNodeId,
  toolCallNodeId,
  topicNodeId,
  turnNodeId,
  userNodeId,
  canonicalOwners,
  type ChannelIdentityIngest,
  type ChannelIdentityLinkInput,
  type ChannelIdentityLinkResult,
  CHANNEL_IDENTITY_LINK_PROPS,
  type SessionReadOptions,
  type CreateMergeCandidateInput,
  type DatasetAggregate,
  type DatasetColumnSchema,
  type DatasetFilter,
  type DatasetIngest,
  type DatasetIngestResult,
  type DatasetQueryOptions,
  type DatasetQueryResult,
  type DatasetSummary,
  validateDatasetQueryOptions,
  assertNoEncryptedQueryColumns,
  DATASET_DATE_VALUE_PATTERN,
  datasetQueryValueColumns,
  ENCRYPTED_DATASET_CELL_PREFIX,
  type EntityCapturedTurnsHit,
  type EntityCapturedTurnsOptions,
  type EntityIngest,
  type EntityIngestResult,
  type EntryType,
  type FactIngest,
  type FactIngestResult,
  type FindEntitiesOptions,
  type GraphEdgeType,
  type GraphNode,
  type GraphNodeType,
  type GraphStats,
  type KnowledgeGraph,
  type AclAction,
  type AclAuditEntry,
  type AclMutationOptions,
  type ListMemorableKnowledgeOptions,
  type ListOwnerlessMemorableKnowledgeOptions,
  type MemorableKnowledgeCount,
  type MemorableKnowledgePurgeResult,
  type ListMergeCandidatesOptions,
  type CreateInconsistencyInput,
  type ExcerptSearchOptions,
  type ExcerptSource,
  type InconsistencyNode,
  type InconsistencyResolution,
  type InconsistencyStatus,
  type KgWalkEdge,
  type KgWalkNode,
  type ListInconsistenciesOptions,
  type ListMemoriesForScopeOptions,
  type MemorableKnowledgeHit,
  type MemoriesProvenanceView,
  type MemoryProvenanceEdge,
  type MemoryWithAncestors,
  type MemorableKnowledgeIngest,
  type MemorableKnowledgeIngestResult,
  type MemorableKnowledgePurgeFilter,
  type MemorableKnowledgeSearchOptions,
  type MemorableKnowledgeUpdate,
  type MergeCandidateNode,
  type MergeCandidateResolution,
  type MergeCandidateStatus,
  type CreateExcerptMergeCandidateInput,
  type ExcerptMergeCandidateNode,
  type ExcerptMergeResolution,
  type ExcerptMergeStatus,
  type ListExcerptMergeCandidatesOptions,
  type TopicNamingSource,
  type TopicNode,
  type PalaiaExcerptHit,
  type PalaiaExcerptInput,
  type PalaiaExcerptNode,
  type PalaiaExcerptUpdate,
  type ResolveOrCreateChannelIdentityResult,
  type RunAgentInvocationView,
  type RunIngestResult,
  type RunToolCallView,
  type PlanIngest,
  type PlanIngestResult,
  type PlanDeleteResult,
  type PlanStepIngest,
  type PlanStepIngestResult,
  type PlanStepStatus,
  type RunTrace,
  type RunTraceView,
  type SearchTurnsByEmbeddingOptions,
  type SearchTurnsOptions,
  type SessionFilter,
  type SessionSummary,
  type SessionView,
  type TaskStatus,
  type Tier,
  type TurnAmend,
  type TurnIngest,
  type TurnIngestResult,
  type TurnSearchHit,
  type Visibility,
  type EmbeddingClient,
  normalizeDatasetUuid,
  PROMOTION_RETIRED_PROP,
  buildRecallTsQuery,
  isMemorableContentCorrection,
  INCONSISTENCY_MAX_LOST_VERDICTS,
  MEMORY_CORRECTED_AT_PROP,
} from '@idaria/plugin-api';
import {
  GRAPH_EDGE_TYPES,
  GRAPH_NODE_TYPES,
  validateNodeProps,
} from './schema.js';
import { captureGateEpoch, type GateEpochReader } from './gateEpoch.js';
import { scramOnlyPoolOptions } from './scramOnlyClient.js';

export interface NeonKnowledgeGraphOptions {
  pool: Pool;
  tenantId?: string;
  /**
   * Live lookup for the embedding client that populates the `embedding`
   * column on every ingest. Resolved AT THE MOMENT OF USE, never cached.
   *
   * A resolver that returns `undefined` means "no embedding client right
   * now": `embedding` stays NULL, semantic search falls back to FTS, nothing
   * is logged as a failure and no attempt counter is burned. That is
   * deliberately byte-for-byte the old behaviour of omitting the client, so
   * "unavailable" stays a SKIP. Only a client that throws counts as a failed
   * attempt — the two are different states and both callers below rely on it.
   *
   * #440: this used to be a fixed `embeddingClient` captured in the
   * constructor. The model/dimension gate hands the plugin `undefined` while
   * it refuses vector writes, and with a captured field the only way back was
   * an operator restart — even once the stale-vector clear that caused the
   * refusal had finished. A resolver lets the gate re-open writes in-process.
   */
  resolveEmbeddingClient?: () => EmbeddingClient | undefined;
  /**
   * #440 follow-up — reads the gate's current epoch, for the write fence.
   *
   * The resolve-once contract above is deliberate and stays: re-resolving
   * between the guard and the `embed()` would turn a clean skip into a crash.
   * But it means a client resolved before an `await embed()` can be un-approved
   * by the time the UPDATE runs — a same-width provider switch drains
   * `clear_pending` and re-opens writes inside exactly that window, and the
   * previous-provider vector that lands afterwards is unrecoverable (non-NULL,
   * so no clear and no NULL-only sweep will ever revisit it). Both embedders
   * below therefore capture this epoch before their embed and drop the write if
   * it moved. Omitted → never fenced, byte-for-byte the pre-#440 behaviour.
   */
  gateEpoch?: GateEpochReader;
  /**
   * OB-73 (Phase 4) — optional read-path access tracker. When wired, every
   * Turn surfaced by `searchTurns`, `searchTurnsByEmbedding`, `getSession`
   * and `findEntityCapturedTurns` is recorded in-memory and batched into
   * `access_count` / `accessed_at` / COLD→WARM-promotion at decay-sweep
   * time. Absent → reads don't update access metadata (legacy behaviour).
   */
  accessTracker?: { markAccessed(externalId: string | null | undefined): void };
}

export interface NodeRow {
  id: string;
  external_id: string;
  type: string;
  scope: string | null;
  properties: Record<string, unknown>;
  // Palaia (OB-70). Optional in the row interface so SELECTs predating
  // the uplift still compile against this type; rowToNode treats every
  // missing column as "not projected" rather than "default".
  entry_type?: string;
  visibility?: string;
  tier?: string;
  accessed_at?: Date | string | null;
  access_count?: number | string;
  decay_score?: number | string;
  content_hash?: string | null;
  manually_authored?: boolean;
  task_status?: string | null;
  significance?: number | string | null;
}

/**
 * Comma-separated graph_nodes column list for SELECTs that flow through
 * {@link rowToNode}. Centralised so adding a column means editing one place.
 * Callers that only ever look at `external_id`/`scope`/`properties` (e.g. FTS
 * scoring, embedding similarity) keep their tighter projections.
 */
const NODE_COLUMNS =
  'id, external_id, type, scope, properties, entry_type, visibility, tier, accessed_at, access_count, decay_score, content_hash, manually_authored, task_status, significance';

interface RunToolCallWritePayload {
  callId: string;
  toolName: string;
  durationMs: number;
  isError: boolean;
  agentContext: string;
  producedEntityIds?: string[];
}

export function createNeonPool(connectionString: string, poolMax = 5): Pool {
  return new Pool({ connectionString, max: poolMax, ...scramOnlyPoolOptions() });
}

/**
 * Connection-level failures that mean Postgres is *not yet reachable* — as
 * opposed to a permanent misconfiguration (bad credentials, missing
 * database). During a `docker compose up` the middleware regularly wins the
 * start race against Postgres' DNS-alias registration on the shared network,
 * so the very first connection surfaces a transient
 * `getaddrinfo ENOTFOUND postgres` even though the service is healthy a
 * moment later. These are worth retrying; auth/db-existence errors are not.
 */
const TRANSIENT_DB_ERROR_CODES = new Set<string>([
  'ENOTFOUND', // DNS name not yet resolvable
  'EAI_AGAIN', // DNS temporary failure
  'ECONNREFUSED', // server not yet accepting connections
  'ECONNRESET',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  '57P03', // cannot_connect_now — server is starting up
]);

export function isTransientDbError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && TRANSIENT_DB_ERROR_CODES.has(code)) {
    return true;
  }
  const msg = err instanceof Error ? err.message : String(err);
  return /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|getaddrinfo|Connection terminated|the database system is starting up/i.test(
    msg,
  );
}

/**
 * Pings the pool until it answers `SELECT 1`, retrying transient connection
 * failures with capped exponential backoff. Bounded by `budgetMs` so the
 * whole wait stays well within the tool-runtime's 10s `activate()` timeout —
 * leaving headroom for the migrations that run right after.
 *
 * Why this exists: without it, the first-boot Postgres-startup race latches
 * the knowledge-graph plugin into a permanent `errored` state (the kernel
 * treats the KG service as required and hard-fatals when it is missing,
 * producing an unrecoverable crash-loop). A short readiness wait rides out
 * the race so the common case never errors. Genuinely unreachable Postgres
 * still throws after the budget — the registry circuit-breaker + the
 * transient-error auto-reset in `retryErroredPlugins` then handle recovery
 * on subsequent boots.
 */
export async function waitForPostgres(
  pool: Pool,
  opts: { budgetMs?: number; log?: (msg: string) => void } = {},
): Promise<void> {
  const budgetMs = opts.budgetMs ?? 6_000;
  const log = opts.log ?? (() => {});
  const deadline = Date.now() + budgetMs;
  let delayMs = 250;
  let attempt = 0;

  for (;;) {
    attempt += 1;
    try {
      const client = await pool.connect();
      try {
        await client.query('SELECT 1');
      } finally {
        client.release();
      }
      if (attempt > 1) {
        log(
          `[harness-knowledge-graph-neon] postgres reachable after ${String(attempt)} attempt(s)`,
        );
      }
      return;
    } catch (err) {
      const remaining = deadline - Date.now();
      if (!isTransientDbError(err) || remaining <= 0) throw err;
      const wait = Math.min(delayMs, remaining);
      log(
        `[harness-knowledge-graph-neon] postgres not ready (${err instanceof Error ? err.message : String(err)}) — retry in ${String(wait)}ms`,
      );
      await new Promise((resolve) => setTimeout(resolve, wait));
      delayMs = Math.min(delayMs * 2, 2_000);
    }
  }
}

/** #430 — raw `datasets` row shape (migration 0029). */
interface DatasetRow {
  id: string;
  name: string;
  source_file_name: string;
  owner_idaria_user_id: string;
  row_count: number;
  columns: DatasetColumnSchema[];
  created_at: Date | string;
}

/**
 * #430 — one `DatasetFilter` as a parameterized SQL fragment against
 * `dataset_rows.data` (JSONB). The column NAME is bound as a parameter too
 * (`data->>$N`), not string-interpolated — `columns` in a dataset's schema
 * are themselves data from an uploaded CSV's header row, not a trusted
 * literal, even after `validateDatasetQueryOptions` confirms the name is
 * one the schema actually has. `columnType` gates which SQL this can even
 * build: `validateDatasetQueryOptions` already rejected op/type mismatches
 * (numeric ops on non-number columns, `contains` on non-string columns),
 * so every branch here is reachable only for a compatible pairing.
 */
/**
 * #2302 (ADR-0267) — a range filter on a `date` column, compared as
 * `timestamp` (wall-clock; the cast drops a trailing `Z`, matching
 * `datasetDateTime` in the in-memory backend). The cast only runs on a cell
 * in `DATASET_DATE_VALUE_PATTERN`; any other cell (a `date` column imported
 * before #1845 kept its raw spelling) is NULL and never matches, instead of
 * failing the whole query on a cast error. `validateDatasetQueryOptions`
 * already checked the bound.
 */
function dateRangeClause(
  colParamIdx: number,
  opSql: string,
  value: DatasetFilter['value'],
  params: unknown[],
): string {
  const cell = `data->>$${String(colParamIdx)}`;
  params.push(DATASET_DATE_VALUE_PATTERN);
  const patternIdx = params.length;
  params.push(String(value));
  const valueIdx = params.length;
  // The pattern checks the shape only; `pg_input_is_valid` (Postgres 16+,
  // ADR-0166) drops an impossible ISO-shaped cell (`2024-02-30`) instead of
  // failing the whole query on the cast, as the in-memory backend does.
  return `(CASE WHEN ${cell} ~ $${String(patternIdx)}::text AND pg_input_is_valid(${cell}, 'timestamp') THEN (${cell})::timestamp END) ${opSql} $${String(valueIdx)}::timestamp`;
}

function buildDatasetFilterClause(
  filter: DatasetFilter,
  columnType: DatasetColumnSchema['type'],
  params: unknown[],
): string {
  params.push(filter.column);
  const colParamIdx = params.length;
  const isNumeric = columnType === 'number';
  const lhs = isNumeric ? `(data->>$${String(colParamIdx)})::numeric` : `data->>$${String(colParamIdx)}`;

  switch (filter.op) {
    case 'eq':
    case 'neq': {
      params.push(isNumeric ? Number(filter.value) : String(filter.value));
      const rhs = isNumeric ? `$${String(params.length)}::numeric` : `$${String(params.length)}::text`;
      return `${lhs} ${filter.op === 'eq' ? '=' : '!='} ${rhs}`;
    }
    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte': {
      const opSql = { gt: '>', gte: '>=', lt: '<', lte: '<=' }[filter.op];
      if (columnType === 'date') return dateRangeClause(colParamIdx, opSql, filter.value, params);
      params.push(Number(filter.value));
      return `${lhs} ${opSql} $${String(params.length)}::numeric`;
    }
    case 'contains': {
      // #430 fixup — a literal `%`/`_` (or backslash) in `filter.value` would
      // otherwise be interpreted as a SQL wildcard/escape char instead of a
      // literal character once wrapped for ILIKE, diverging from the
      // in-memory backend's literal `.includes()` substring match (see
      // `matchesDatasetFilter` in `inMemoryKnowledgeGraph.ts`). Escaping the
      // escape character itself FIRST is required — otherwise a value
      // containing a literal backslash would double-escape.
      const escaped = String(filter.value).replace(/[\\%_]/g, '\\$&');
      params.push(`%${escaped}%`);
      return `${lhs} ILIKE $${String(params.length)} ESCAPE '\\'`;
    }
  }
}

/**
 * #430 — SQL expression for a `DatasetAggregate`, appending its column (if
 * any) to `params` as a bound parameter for the same "not a trusted
 * literal" reason as {@link buildDatasetFilterClause}.
 * `validateDatasetQueryOptions` already confirmed the aggregate column (when
 * required) is a `number` column, so the `::numeric` cast is always valid.
 */
function buildAggregateSelectSql(
  aggregate: DatasetAggregate,
  params: unknown[],
): string {
  if (aggregate.fn === 'count') return 'COUNT(*)';
  params.push(aggregate.column);
  const expr = `(data->>$${String(params.length)})::numeric`;
  switch (aggregate.fn) {
    case 'sum':
      return `SUM(${expr})`;
    case 'avg':
      return `AVG(${expr})`;
    case 'min':
      return `MIN(${expr})`;
    case 'max':
      return `MAX(${expr})`;
  }
}

/**
 * #1536 — the Turns a Plan `p` belongs to: through `PLAN_OF`, or the `turnId`
 * property of a plan ingested before its Turn. `$1` is the tenant. A SELECT
 * over `graph_nodes t`, for `EXISTS (…)`.
 */
const PLAN_TURNS_SQL = `SELECT 1 FROM graph_nodes t
             WHERE t.tenant_id = $1 AND t.type = 'Turn'
               AND (t.external_id = p.properties->>'turnId'
                 OR t.id IN (SELECT e.to_node FROM graph_edges e
                              WHERE e.tenant_id = $1 AND e.type = 'PLAN_OF'
                                AND e.from_node = p.id))`;

/**
 * #1536 — SQL predicate: the MemorableKnowledge row `alias` holds no value a
 * shield never masked. Neither stamped `unprotected` at write time nor
 * derived (`DERIVED_FROM`) from a Turn stored `unprotected`; the edge check
 * also covers MK written before the stamp existed. `tenantParam` is the
 * placeholder of the tenant id.
 */
function mkProtectedSql(alias: string, tenantParam: string): string {
  return `COALESCE((${alias}.properties->>'unprotected')::boolean, FALSE) = FALSE
          AND NOT EXISTS (
            SELECT 1 FROM graph_edges d
              JOIN graph_nodes src ON src.id = d.to_node AND src.type = 'Turn'
             WHERE d.tenant_id = ${tenantParam} AND d.type = 'DERIVED_FROM'
               AND d.from_node = ${alias}.id
               AND COALESCE((src.properties->>'unprotected')::boolean, FALSE))`;
}

/**
 * #1843 / #2279 — SQL: every id a person's rows may carry, one `id` column.
 * The idaria user id, plus for each of their channel identities the AAD
 * object id (a Teams turn stores it as `user_id`, Teams auto-promotion as
 * memory owner) and the identity's `<kind>:<id>` (a Telegram, Slack, … turn
 * stores it as `user_id`). `tenant` and `user` are placeholders; no rows when
 * `user` is NULL. The conversation purge and the memory purge both use it, so
 * the two halves of a user purge agree on who the person is.
 */
function personIdsSql(tenant: string, user: string): string {
  return `SELECT ${user}::text AS id WHERE ${user}::text IS NOT NULL
          UNION
          SELECT x.id
            FROM graph_nodes ci
            JOIN graph_edges e ON e.from_node = ci.id AND e.type = 'IS_IDENTITY_OF'
            JOIN graph_nodes u ON u.id = e.to_node
            CROSS JOIN LATERAL (VALUES (ci.properties->>'aadObjectId'), (ci.external_id)) AS x(id)
           WHERE ${user}::text IS NOT NULL
             AND ci.tenant_id = ${tenant} AND ci.type = 'ChannelIdentity'
             AND u.type = 'User' AND u.external_id = 'user:' || ${user}
             AND x.id IS NOT NULL`;
}

/**
 * Postgres-backed knowledge graph (Neon serverless).
 *
 * Identity model: every node has a stable `external_id` (session:<scope>,
 * turn:<scope>:<time>, <system>:<model>:<id>) that matches the in-memory
 * implementation. Callers keep using those string ids; the UUID primary key
 * only matters inside SQL.
 */
export class NeonKnowledgeGraph implements KnowledgeGraph {
  private readonly pool: Pool;

  private readonly tenantId: string;

  /** See `NeonKnowledgeGraphOptions.resolveEmbeddingClient`. Held as the
   *  resolver, never as its result — the whole point is that the answer can
   *  change while this instance is alive. */
  private readonly resolveEmbeddingClient:
    | (() => EmbeddingClient | undefined)
    | undefined;

  private readonly accessTracker:
    | { markAccessed(externalId: string | null | undefined): void }
    | undefined;

  /** See `NeonKnowledgeGraphOptions.gateEpoch`. */
  private readonly gateEpoch: GateEpochReader | undefined;

  constructor(opts: NeonKnowledgeGraphOptions) {
    this.pool = opts.pool;
    this.tenantId = opts.tenantId ?? 'default';
    this.resolveEmbeddingClient = opts.resolveEmbeddingClient;
    this.gateEpoch = opts.gateEpoch;
    this.accessTracker = opts.accessTracker;
  }

  /**
   * #2298 — did the provider of `client` go away (uninstalled, switched,
   * gate refused) while its embed was in flight? Then a failure of that embed
   * is the withdrawal, not the node's: no attempt is counted, and the backfill
   * re-embeds the node with whatever provider is approved next. Reading the
   * resolver re-evaluates the gate, so a withdrawal no one has noticed yet is
   * seen here: no client any more, or a moved epoch (a switch approves a new
   * client only through a re-evaluation, which moves it).
   */
  private providerWithdrawn(fence: { moved(): boolean }): boolean {
    if (fence.moved()) return true;
    return this.currentEmbeddingClient() === undefined || fence.moved();
  }

  /**
   * The embedding client to use right now, or `undefined` when there is none.
   *
   * A resolver that THROWS is treated as "none" rather than propagated: the
   * callers below are post-commit fire-and-forget paths whose contract is that
   * a missing embedder never disturbs the write that already succeeded.
   */
  private currentEmbeddingClient(): EmbeddingClient | undefined {
    try {
      return this.resolveEmbeddingClient?.();
    } catch (err) {
      console.error(
        `[graph] embedding-client resolver threw (treating as unavailable): ${err instanceof Error ? err.message : String(err)}`,
      );
      return undefined;
    }
  }

  async amendTurn(turnExternalId: string, amend: TurnAmend): Promise<void> {
    const patch: Record<string, unknown> = {
      ...(amend.identityGuard !== undefined ? { identityGuard: amend.identityGuard } : {}),
      ...(amend.withholdAnswer === true ? { assistantAnswer: '', tailOnly: true } : {}),
    };
    const withhold = amend.withholdAnswer === true;
    await this.pool.query(
      `UPDATE graph_nodes
          SET properties = properties || $3::jsonb,
              embedding = CASE WHEN $4::boolean THEN NULL ELSE embedding END,
              updated_at = now()
        WHERE tenant_id = $1 AND external_id = $2 AND type = 'Turn'`,
      [this.tenantId, turnExternalId, JSON.stringify(patch), withhold],
    );
  }

  async ingestTurn(turn: TurnIngest): Promise<TurnIngestResult> {
    const sessionExtId = sessionNodeId(turn.scope);
    const turnExtId = turnNodeId(turn.scope, turn.time);

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');

      const sessionProps = validateNodeProps('Session', {
        scope: turn.scope,
        firstSeenAt: turn.time,
        lastSeenAt: turn.time,
        ...(turn.userId ? { userId: turn.userId } : {}),
      });
      const sessionUuid = await this.upsertNode(client, {
        externalId: sessionExtId,
        type: 'Session',
        scope: turn.scope,
        userId: turn.userId ?? null,
        props: sessionProps,
        mergeProps: { lastSeenAt: turn.time },
      });

      const turnProps = validateNodeProps('Turn', {
        scope: turn.scope,
        time: turn.time,
        userMessage: turn.userMessage,
        assistantAnswer: turn.assistantAnswer,
        ...(turn.toolCalls !== undefined ? { toolCalls: turn.toolCalls } : {}),
        ...(turn.iterations !== undefined
          ? { iterations: turn.iterations }
          : {}),
        // #584 WS I — speaker-attributed transcript-ingest turns. Passthrough
        // prop; ordinary Q&A turns never carry it.
        ...(turn.speaker !== undefined ? { speaker: turn.speaker } : {}),
        // #1096 — session-continuity record: readable through getSession (the
        // orchestrator's context tail), filtered out of every recall query
        // below. Written unconditionally, including the `false`: upsert MERGES
        // properties, so an omitted flag would leave a stale `true` on a turn
        // that a replay (capture_level=off) or a backfill re-ingests as real
        // knowledge — invisible to recall for good, with nothing to clear it.
        tailOnly: turn.tailOnly === true,
        // #1507 — the turn answered from values the model saw raw. Only
        // written when set, like `owners`: a re-ingest from the session
        // transcript (backfill, replay) carries no flag and must not clear one
        // the live turn recorded; a live re-ingest sets it either way.
        ...(turn.unprotected !== undefined ? { unprotected: turn.unprotected } : {}),
        // Spec 2042 — the identity guard's verdict, for tracing a withheld answer.
        ...(turn.identityGuard !== undefined ? { identityGuard: turn.identityGuard } : {}),
        // Member-scoped memory — who owns this turn's knowledge. Only written
        // when set: a re-ingest without it (backfill, replay) keeps the owners
        // the live turn recorded instead of erasing them.
        ...(turn.owners !== undefined ? { owners: canonicalOwners(turn.owners) } : {}),
        // ADR-0390 — colleagues' own messages of this turn. Only written when
        // set, so a re-ingest without them keeps what the live turn recorded.
        ...(turn.colleagueContributions !== undefined
          ? { colleagueContributions: turn.colleagueContributions.map((c) => ({ ...c })) }
          : {}),
      });
      const turnUuid = await this.upsertNode(client, {
        externalId: turnExtId,
        type: 'Turn',
        scope: turn.scope,
        userId: turn.userId ?? null,
        props: turnProps,
        entryType: turn.entryType,
        visibility: turn.visibility,
        significance: turn.significance,
      });

      await this.upsertEdge(client, {
        type: 'IN_SESSION',
        fromUuid: turnUuid,
        toUuid: sessionUuid,
      });

      await this.rebuildNextTurnLinks(client, turn.scope, {
        turnUuid,
        time: turn.time,
      });

      const entityNodeIds: string[] = [];
      for (const ref of turn.entityRefs) {
        const extId = entityNodeId(ref);
        const nodeType: GraphNodeType =
          ref.system === 'confluence' ? 'ConfluencePage' : 'OdooEntity';
        const props = validateNodeProps(nodeType, {
          system: ref.system,
          model: ref.model,
          id: ref.id,
          ...(ref.displayName ? { displayName: ref.displayName } : {}),
        });
        const entityUuid = await this.upsertNode(client, {
          externalId: extId,
          type: nodeType,
          scope: null,
          userId: null,
          props,
        });
        await this.upsertEdge(client, {
          type: 'CAPTURED',
          fromUuid: turnUuid,
          toUuid: entityUuid,
        });
        entityNodeIds.push(extId);
      }

      await client.query('COMMIT');

      // Embed the turn *after* commit: a slow embedding sidecar must not
      // block (or roll back) the main ingest. Failure is logged and left
      // as NULL — next retrieval just falls back to FTS for this turn.
      // Resolved fresh: the gate can have re-enabled vector writes since this
      // instance was constructed. `embedAndStoreTurn` re-resolves for itself,
      // so this check only avoids scheduling obvious no-op work.
      // #1096 — a tail-only turn is never a recall candidate, so an embedding
      // for it would be spend with no reader. This is the cost half of the
      // capture filter's job, kept intact while the session record is not.
      const embeddingScheduled = !turn.tailOnly && this.currentEmbeddingClient() !== undefined;
      if (embeddingScheduled) {
        void this.embedAndStoreTurn(turnUuid, turn.userMessage, turn.assistantAnswer);
      }

      return {
        sessionId: sessionExtId,
        turnId: turnExtId,
        entityNodeIds,
        ...(embeddingScheduled ? { embeddingScheduled } : {}),
      };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async ingestEntities(entities: EntityIngest[]): Promise<EntityIngestResult> {
    if (entities.length === 0) {
      return { entityIds: [], inserted: 0, updated: 0 };
    }
    const client = await this.pool.connect();
    const entityIds: string[] = [];
    let inserted = 0;
    let updated = 0;
    try {
      await client.query('BEGIN');
      for (const ent of entities) {
        const extId = entityNodeId({
          system: ent.system,
          model: ent.model,
          id: ent.id,
          op: 'read',
        });
        const nodeType: GraphNodeType =
          ent.system === 'odoo'
            ? 'OdooEntity'
            : ent.system === 'confluence'
              ? 'ConfluencePage'
              : 'PluginEntity';
        const props = validateNodeProps(nodeType, {
          system: ent.system,
          model: ent.model,
          id: ent.id,
          ...(ent.displayName ? { displayName: ent.displayName } : {}),
          ...(ent.extras ?? {}),
        });
        const isUpdate = await this.nodeExists(client, extId);
        await this.upsertNode(client, {
          externalId: extId,
          type: nodeType,
          scope: null,
          userId: null,
          props,
        });
        entityIds.push(extId);
        if (isUpdate) updated++;
        else inserted++;
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
    return { entityIds, inserted, updated };
  }

  // -------------------------------------------------------------------
  // #430 — structured dataset ingestion. Relational sidecar (`datasets` +
  // `dataset_rows`, migration 0029) in this same Neon pool — rows never
  // become graph nodes; only one Dataset PluginEntity node is created per
  // dataset via the existing `ingestEntities` path above.
  // -------------------------------------------------------------------

  /** Insert the `datasets` row + all `dataset_rows` in one transaction.
   *  Split out from {@link ingestDataset} so the returned `datasetId` is
   *  definitely-assigned by construction (`return` inside the `try`)
   *  rather than relying on control-flow analysis across a rethrow. */
  private async insertDatasetAndRows(input: DatasetIngest): Promise<string> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const insertResult = await client.query<{ id: string }>(
        `INSERT INTO datasets
           (tenant_id, owner_idaria_user_id, name, source_file_name, source_storage_key, row_count, columns)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING id`,
        [
          this.tenantId,
          input.ownerIdariaUserId,
          input.name,
          input.sourceFileName,
          input.sourceStorageKey ?? null,
          input.rows.length,
          JSON.stringify(input.columns),
        ],
      );
      const datasetId = insertResult.rows[0]?.id;
      if (datasetId === undefined) {
        throw new Error('dataset insert returned no id');
      }

      // Batched multi-row INSERT (chunked so a very large CSV doesn't
      // build one gigantic statement) — one round-trip per chunk instead
      // of one per row.
      const CHUNK_SIZE = 500;
      for (let start = 0; start < input.rows.length; start += CHUNK_SIZE) {
        const chunk = input.rows.slice(start, start + CHUNK_SIZE);
        const values: string[] = [];
        const params: unknown[] = [];
        chunk.forEach((row, offset) => {
          const base = params.length;
          values.push(`($${String(base + 1)}, $${String(base + 2)}, $${String(base + 3)})`);
          params.push(datasetId, start + offset, JSON.stringify(row));
        });
        await client.query(
          `INSERT INTO dataset_rows (dataset_id, row_index, data) VALUES ${values.join(', ')}`,
          params,
        );
      }

      await client.query('COMMIT');
      return datasetId;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async ingestDataset(input: DatasetIngest): Promise<DatasetIngestResult> {
    const datasetId = await this.insertDatasetAndRows(input);

    // Dataset graph node — created after the row transaction commits, via
    // the same path proactive entity-sync (Odoo/Confluence) uses. `system:
    // 'dataset'` maps to the generic PluginEntity node type; `extras` stays
    // small (row count + column NAMES only, never the data) per the
    // GIN-index warning on `ingestEntities`.
    const { entityIds } = await this.ingestEntities([
      {
        system: 'dataset',
        model: 'dataset',
        id: datasetId,
        displayName: input.name,
        extras: {
          rowCount: input.rows.length,
          columnNames: input.columns.map((c) => c.name),
        },
      },
    ]);
    const graphNodeId = entityIds[0];
    if (graphNodeId === undefined) {
      throw new Error('dataset graph-node ingest returned no id');
    }
    await this.pool.query(
      `UPDATE datasets SET graph_node_external_id = $1, updated_at = now() WHERE tenant_id = $2 AND id = $3`,
      [graphNodeId, this.tenantId, datasetId],
    );
    return { datasetId, rowCount: input.rows.length, graphNodeId };
  }

  /**
   * #1849 — which of `columns` hold at least one encrypted (`enc1:`) cell in
   * this dataset. One query, one EXISTS per column; nothing to scan when the
   * query compares no column by value.
   */
  private async encryptedDatasetColumns(
    datasetId: string,
    columns: readonly string[],
  ): Promise<Set<string>> {
    if (columns.length === 0) return new Set();
    const result = await this.pool.query<{ column_name: string }>(
      `SELECT c AS column_name FROM unnest($2::text[]) AS c
       WHERE EXISTS (
         SELECT 1 FROM dataset_rows
         WHERE dataset_id = $1 AND starts_with(data->>c, $3)
       )`,
      [datasetId, columns, ENCRYPTED_DATASET_CELL_PREFIX],
    );
    return new Set(result.rows.map((r) => r.column_name));
  }

  /**
   * #1093 — `datasets.id` is a `uuid` column, so a non-uuid id raises
   * Postgres `22P02` before the id/tenant predicate is evaluated, which no
   * caller can tell apart from a real failure. An id that cannot address a
   * row is simply "no row"; the normaliser accepts every spelling Postgres
   * does, so nothing that used to resolve stops resolving. Validating here
   * (rather than comparing `id::text = $2`) keeps the primary-key index.
   */
  private async loadDatasetRow(datasetId: string): Promise<DatasetRow | null> {
    const id = normalizeDatasetUuid(datasetId);
    if (id === undefined) return null;
    const result = await this.pool.query<DatasetRow>(
      `SELECT id, name, source_file_name, owner_idaria_user_id, row_count, columns, created_at
       FROM datasets WHERE tenant_id = $1 AND id = $2`,
      [this.tenantId, id],
    );
    return result.rows[0] ?? null;
  }

  private datasetRowToSummary(row: DatasetRow): DatasetSummary {
    return {
      id: row.id,
      name: row.name,
      sourceFileName: row.source_file_name,
      ownerIdariaUserId: row.owner_idaria_user_id,
      rowCount: row.row_count,
      columns: row.columns,
      createdAt:
        row.created_at instanceof Date
          ? row.created_at.toISOString()
          : String(row.created_at),
    };
  }

  async listDatasets(opts: {
    ownerIdariaUserId: string;
    limit?: number;
    offset?: number;
  }): Promise<DatasetSummary[]> {
    const limit = Math.max(1, Math.min(opts.limit ?? 50, 200));
    const offset = Math.max(0, opts.offset ?? 0);
    const result = await this.pool.query<DatasetRow>(
      `SELECT id, name, source_file_name, owner_idaria_user_id, row_count, columns, created_at
       FROM datasets
       WHERE tenant_id = $1 AND owner_idaria_user_id = $2
       ORDER BY created_at DESC
       LIMIT $3 OFFSET $4`,
      [this.tenantId, opts.ownerIdariaUserId, limit, offset],
    );
    return result.rows.map((r) => this.datasetRowToSummary(r));
  }

  async countDatasets(opts: { ownerIdariaUserId: string }): Promise<number> {
    const result = await this.pool.query<{ count: string }>(
      `SELECT COUNT(*) AS count
       FROM datasets
       WHERE tenant_id = $1 AND owner_idaria_user_id = $2`,
      [this.tenantId, opts.ownerIdariaUserId],
    );
    return Number(result.rows[0]?.count ?? 0);
  }

  async getDataset(
    datasetId: string,
    viewerIdariaUserId: string,
  ): Promise<DatasetSummary | null> {
    const row = await this.loadDatasetRow(datasetId);
    if (!row || row.owner_idaria_user_id !== viewerIdariaUserId) return null;
    return this.datasetRowToSummary(row);
  }

  async queryDatasetRows(
    datasetId: string,
    viewerIdariaUserId: string,
    opts?: DatasetQueryOptions,
  ): Promise<DatasetQueryResult | null> {
    const dataset = await this.loadDatasetRow(datasetId);
    if (!dataset || dataset.owner_idaria_user_id !== viewerIdariaUserId) {
      return null;
    }
    const columns = dataset.columns;
    const normalized = validateDatasetQueryOptions(columns, opts);
    const columnTypeByName = new Map(columns.map((c) => [c.name, c.type]));
    assertNoEncryptedQueryColumns(
      normalized,
      await this.encryptedDatasetColumns(dataset.id, datasetQueryValueColumns(normalized)),
    );

    // The id as STORED, not as spelled by the caller — `dataset_rows
    // .dataset_id` is a `uuid` column too, and the caller may have passed an
    // equivalent-but-different spelling (#1093).
    const params: unknown[] = [dataset.id];
    const whereClauses = normalized.filters.map((f) => {
      const colType = columnTypeByName.get(f.column);
      if (colType === undefined) {
        // Unreachable — validateDatasetQueryOptions already rejected any
        // filter naming a column outside `columns`.
        throw new Error(`internal: validated column '${f.column}' has no type`);
      }
      return buildDatasetFilterClause(f, colType, params);
    });
    const whereSql = ['dataset_id = $1', ...whereClauses].join(' AND ');

    const totalResult = await this.pool.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM dataset_rows WHERE ${whereSql}`,
      params,
    );
    const totalMatched = Number(totalResult.rows[0]?.count ?? '0');

    if (!normalized.aggregate) {
      const pageParams = [...params, normalized.limit, normalized.offset];
      const limitIdx = pageParams.length - 1;
      const offsetIdx = pageParams.length;
      const rowsResult = await this.pool.query<{ data: Record<string, unknown> }>(
        `SELECT data FROM dataset_rows WHERE ${whereSql}
         ORDER BY row_index ASC LIMIT $${String(limitIdx)} OFFSET $${String(offsetIdx)}`,
        pageParams,
      );
      return { rows: rowsResult.rows.map((r) => r.data), totalMatched };
    }

    if (normalized.groupBy !== undefined) {
      const groupParams = [...params, normalized.groupBy];
      const groupIdx = groupParams.length;
      const groupExpr = `data->>$${String(groupIdx)}`;
      const totalGroupsResult = await this.pool.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM (
           SELECT 1 FROM dataset_rows WHERE ${whereSql} GROUP BY ${groupExpr}
         ) g`,
        groupParams,
      );
      const aggSql = buildAggregateSelectSql(normalized.aggregate, groupParams);
      const pageParams = [...groupParams, normalized.limit, normalized.offset];
      const limitIdx = pageParams.length - 1;
      const offsetIdx = pageParams.length;
      // #1844 — `limit`/`offset` page through the groups; the key breaks ties
      // so pages neither repeat nor skip a group. `COLLATE "C"` matches the
      // in-memory backend's code-unit order.
      const result = await this.pool.query<{ key: unknown; value: string | null }>(
        `SELECT ${groupExpr} AS key, ${aggSql} AS value
         FROM dataset_rows WHERE ${whereSql}
         GROUP BY ${groupExpr}
         ORDER BY value DESC NULLS LAST, (${groupExpr}) COLLATE "C" ASC NULLS LAST
         LIMIT $${String(limitIdx)} OFFSET $${String(offsetIdx)}`,
        pageParams,
      );
      return {
        groups: result.rows.map((r) => ({
          key: r.key,
          value: r.value === null ? null : Number(r.value),
        })),
        totalGroups: Number(totalGroupsResult.rows[0]?.count ?? '0'),
        totalMatched,
      };
    }

    const aggParams = [...params];
    const aggSql = buildAggregateSelectSql(normalized.aggregate, aggParams);
    const result = await this.pool.query<{ value: string | null }>(
      `SELECT ${aggSql} AS value FROM dataset_rows WHERE ${whereSql}`,
      aggParams,
    );
    const value = result.rows[0]?.value;
    return {
      aggregateValue: value === undefined || value === null ? null : Number(value),
      totalMatched,
    };
  }

  async deleteDataset(
    datasetId: string,
    actor: AclMutationOptions,
  ): Promise<boolean> {
    // Same guard as `loadDatasetRow` — this method reads `datasets` by id on
    // its own rather than going through it. A non-uuid id owns nothing, so
    // "deleted nothing" is the honest answer.
    const id = normalizeDatasetUuid(datasetId);
    if (id === undefined) return false;
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await client.query<{
        id: string;
        owner_idaria_user_id: string;
        graph_node_external_id: string | null;
      }>(
        `SELECT id, owner_idaria_user_id, graph_node_external_id
         FROM datasets WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
        [this.tenantId, id],
      );
      const row = result.rows[0];
      if (!row || row.owner_idaria_user_id !== actor.actorIdariaUserId) {
        await client.query('ROLLBACK');
        return false;
      }
      // CASCADE (migration 0029) removes dataset_rows.
      await client.query(`DELETE FROM datasets WHERE id = $1`, [row.id]);
      if (row.graph_node_external_id) {
        await client.query(
          `DELETE FROM graph_nodes WHERE tenant_id = $1 AND external_id = $2`,
          [this.tenantId, row.graph_node_external_id],
        );
      }
      await client.query('COMMIT');
      return true;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async ingestFacts(facts: FactIngest[]): Promise<FactIngestResult> {
    if (facts.length === 0) {
      return { factIds: [], inserted: 0, updated: 0 };
    }
    const client = await this.pool.connect();
    const factIds: string[] = [];
    let inserted = 0;
    let updated = 0;
    try {
      await client.query('BEGIN');
      const extractedAt = new Date().toISOString();
      for (const f of facts) {
        const props = validateNodeProps('Fact', {
          sourceTurnId: f.sourceTurnId,
          subject: f.subject,
          predicate: f.predicate,
          object: f.object,
          extractedAt,
          ...(f.confidence !== undefined ? { confidence: f.confidence } : {}),
          ...(f.severity ? { severity: f.severity } : {}),
        });
        const wasUpdate = await this.nodeExists(client, f.factId);
        const factUuid = await this.upsertNode(client, {
          externalId: f.factId,
          type: 'Fact',
          scope: null,
          userId: null,
          props,
        });
        factIds.push(f.factId);
        if (wasUpdate) updated++;
        else inserted++;

        // Wire the Fact → Turn provenance edge. The turn node might not
        // exist yet (backfill race) — upsertEdge-by-uuid requires both ends,
        // so we resolve with tolerance: missing turn → skip the edge, keep
        // the fact.
        const turnUuid = await this.findUuidByExternalId(client, f.sourceTurnId);
        if (turnUuid) {
          await this.upsertEdge(client, {
            type: 'DERIVED_FROM',
            fromUuid: factUuid,
            toUuid: turnUuid,
          });
        }

        // MENTIONS edges: fact → each referenced entity. Tolerates missing
        // entities the same way (sync may not have reached them yet).
        for (const entExtId of f.mentionedEntityIds ?? []) {
          const entUuid = await this.findUuidByExternalId(client, entExtId);
          if (!entUuid) continue;
          await this.upsertEdge(client, {
            type: 'MENTIONS',
            fromUuid: factUuid,
            toUuid: entUuid,
          });
        }
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
    return { factIds, inserted, updated };
  }

  private async findUuidByExternalId(
    client: PoolClient,
    externalId: string,
  ): Promise<string | null> {
    const result = await client.query<{ id: string }>(
      `SELECT id FROM graph_nodes WHERE tenant_id = $1 AND external_id = $2 LIMIT 1`,
      [this.tenantId, externalId],
    );
    return result.rows[0]?.id ?? null;
  }

  private async nodeExists(
    client: PoolClient,
    externalId: string,
  ): Promise<boolean> {
    const result = await client.query<{ exists: boolean }>(
      `SELECT EXISTS(
         SELECT 1 FROM graph_nodes WHERE tenant_id = $1 AND external_id = $2
       ) AS exists`,
      [this.tenantId, externalId],
    );
    return Boolean(result.rows[0]?.exists);
  }

  /**
   * Compute the embedding for a freshly-ingested Turn and write it back to
   * the embedding column. Runs fire-and-forget relative to the ingest
   * transaction — logs every failure on stderr (Fly drops stdout INFO under
   * load) but never throws to the caller.
   */
  private async embedAndStoreTurn(
    turnUuid: string,
    userMessage: string,
    assistantAnswer: string,
  ): Promise<void> {
    // Resolve ONCE per call and reuse it below: re-resolving between the
    // guard and the `embed()` would let a mid-flight gate flip turn a skip
    // into a crash. `undefined` here is a silent skip — no log, no attempt
    // counter bump — exactly as when no client was ever configured.
    const embeddingClient = this.currentEmbeddingClient();
    if (!embeddingClient) return;
    const text = `${userMessage}\n\n${assistantAnswer}`.trim();
    if (text.length === 0) return;
    // Skip re-embedding a turn that already has a vector. The Markdown replay
    // in backfillGraph() re-runs ingestTurn for every historical transcript
    // on every boot — without this guard, ~30 Ollama requests would fire at
    // once on restart, overwhelming the sidecar. For turns that genuinely
    // need (re-)embedding, the row is left with `embedding = NULL` upstream
    // and the backfill scheduler picks it up.
    const existing = await this.pool.query<{ has_embedding: boolean }>(
      `SELECT embedding IS NOT NULL AS has_embedding FROM graph_nodes WHERE id = $1`,
      [turnUuid],
    );
    if (existing.rows[0]?.has_embedding === true) return;
    // Captured BEFORE the embed, checked AFTER it. See
    // `NeonKnowledgeGraphOptions.gateEpoch`.
    const fence = captureGateEpoch(this.gateEpoch);
    try {
      const vector = await embeddingClient.embed(text);
      if (vector.length === 0) return;
      if (this.providerWithdrawn(fence)) {
        // The gate re-evaluated while we were embedding, so this vector came
        // from a client the current verdict no longer approves. Dropping it is
        // a clean no-op: the row keeps `embedding IS NULL` and no attempt is
        // burned, so the backfill sweep — armed with the approved client —
        // re-embeds it on its next tick. Writing it instead would leave a
        // previous-model vector nothing can find again.
        console.error(
          `[graph] discarded a previous-provider embedding for turn uuid=${turnUuid.slice(0, 8)}… — the model gate re-evaluated mid-embed; the backfill sweep will re-embed it`,
        );
        return;
      }
      await this.pool.query(
        `UPDATE graph_nodes
           SET embedding = $1::vector,
               embedding_attempts = 0,
               embedding_last_error_at = NULL,
               embedding_last_error = NULL
         WHERE id = $2`,
        [vectorLiteral(vector), turnUuid],
      );
      console.error(
        `[graph] embedded turn uuid=${turnUuid.slice(0, 8)}… dims=${String(vector.length)}`,
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (this.providerWithdrawn(fence)) {
        console.error(
          `[graph] embed for turn uuid=${turnUuid.slice(0, 8)}… ended with its provider withdrawn — no attempt counted, the backfill sweep re-embeds it`,
        );
        return;
      }
      console.error(
        `[graph] embed failed turn uuid=${turnUuid.slice(0, 8)}…:`,
        message,
      );
      // Bump the attempt counter so the backfill scheduler can cap retries
      // on permanently broken turns. Soft-failing here too: if even this
      // UPDATE fails (pool exhausted, network blip), we still swallow — the
      // main ingest path already committed.
      try {
        await this.pool.query(
          `UPDATE graph_nodes
             SET embedding_attempts = embedding_attempts + 1,
                 embedding_last_error_at = NOW(),
                 embedding_last_error = $1
           WHERE id = $2`,
          [message.slice(0, 500), turnUuid],
        );
      } catch {
        // swallow — see comment above
      }
    }
  }

  async getSession(
    scope: string,
    options?: SessionReadOptions,
  ): Promise<SessionView | null> {
    const audienceOwners = audienceFilter(options?.audienceOwners);
    if (audienceOwners === EMPTY_AUDIENCE) return null;
    const userId = options?.userId ?? null;
    const sessionExtId = sessionNodeId(scope);
    const sessionRow = await this.findNodeByExternalId(sessionExtId);
    if (!sessionRow) return null;

    const turnRows = await this.pool.query<NodeRow>(
      `
      SELECT ${NODE_COLUMNS}
      FROM graph_nodes
      WHERE tenant_id = $1 AND type = 'Turn' AND scope = $2
        -- Member-scoped memory (see searchTurns): the tail of a room a new
        -- member joined holds only turns that member also owns.
        AND ($3::jsonb IS NULL OR properties @> jsonb_build_object('owners', $3::jsonb))
        -- #2204: only the turns one user sent (user_id is a column, not a prop).
        AND ($4::text IS NULL OR user_id = $4)
      ORDER BY (properties->>'time') ASC
      `,
      [this.tenantId, scope, audienceOwners, userId],
    );
    if ((audienceOwners !== null || userId !== null) && turnRows.rows.length === 0) return null;

    const turnUuids = turnRows.rows.map((r) => r.id);
    const entityByTurn = new Map<string, GraphNode[]>();
    if (turnUuids.length > 0) {
      const capturedRows = await this.pool.query<NodeRow & { from_uuid: string }>(
        `
        SELECT e.from_node AS from_uuid, ${NODE_COLUMNS.split(', ').map((c) => `n.${c}`).join(', ')}
        FROM graph_edges e
        JOIN graph_nodes n ON n.id = e.to_node
        WHERE e.tenant_id = $1 AND e.type = 'CAPTURED' AND e.from_node = ANY($2::uuid[])
        `,
        [this.tenantId, turnUuids],
      );
      for (const row of capturedRows.rows) {
        const node = rowToNode(row);
        const list = entityByTurn.get(row.from_uuid) ?? [];
        list.push(node);
        entityByTurn.set(row.from_uuid, list);
      }
    }

    // OB-73 — getSession is an audit-style read (dev UI / replay). Record
    // every Turn access so the decay sweep keeps the session warm.
    for (const r of turnRows.rows) {
      this.accessTracker?.markAccessed(r.external_id);
    }

    // Slice 1b-channel-web — include the User-Cluster so graph viewers
    // render the user as a first-class session neighbor without a 2-hop
    // walk via the Turn → User BELONGS_TO edge.
    const sessionUserId =
      typeof sessionRow.properties === 'object' &&
      sessionRow.properties !== null
        ? (sessionRow.properties as { userId?: unknown })['userId']
        : undefined;
    let user: GraphNode | undefined;
    if (typeof sessionUserId === 'string' && sessionUserId.length > 0) {
      const userRow = await this.findNodeByExternalId(userNodeId(sessionUserId));
      if (userRow) user = rowToNode(userRow);
    }

    return {
      session: rowToNode(sessionRow),
      turns: turnRows.rows.map((r) => ({
        turn: rowToNode(r),
        entities: entityByTurn.get(r.id) ?? [],
      })),
      ...(user ? { user } : {}),
    };
  }

  async listSessions(filter?: SessionFilter): Promise<SessionSummary[]> {
    // Parameterised userId filter: NULL means "all users", a string value
    // requires exact match on the session's user_id. Legacy sessions with
    // NULL user_id are excluded from any userId-scoped query.
    const userIdFilter = filter?.userId ?? null;
    const result = await this.pool.query<{
      external_id: string;
      scope: string;
      turn_count: string;
      first_at: string;
      last_at: string;
    }>(
      `
      SELECT
        s.external_id,
        s.scope,
        COUNT(t.id)::text AS turn_count,
        MIN(t.properties->>'time') AS first_at,
        MAX(t.properties->>'time') AS last_at
      FROM graph_nodes s
      LEFT JOIN graph_nodes t
        ON t.tenant_id = s.tenant_id
       AND t.type = 'Turn'
       AND t.scope = s.scope
      WHERE s.tenant_id = $1
        AND s.type = 'Session'
        AND ($2::text IS NULL OR s.user_id = $2)
      GROUP BY s.external_id, s.scope
      HAVING COUNT(t.id) > 0
      ORDER BY last_at DESC
      `,
      [this.tenantId, userIdFilter],
    );

    return result.rows.map((r) => ({
      id: r.external_id,
      scope: r.scope,
      turnCount: Number(r.turn_count),
      firstAt: r.first_at ?? '',
      lastAt: r.last_at ?? '',
    }));
  }

  async getNeighbors(nodeId: string): Promise<GraphNode[]> {
    const node = await this.findNodeByExternalId(nodeId);
    if (!node) return [];
    const result = await this.pool.query<NodeRow>(
      `
      SELECT DISTINCT ${NODE_COLUMNS.split(', ').map((c) => `n.${c}`).join(', ')}
      FROM graph_edges e
      JOIN graph_nodes n
        ON n.id = CASE WHEN e.from_node = $2 THEN e.to_node ELSE e.from_node END
      WHERE e.tenant_id = $1
        AND (e.from_node = $2 OR e.to_node = $2)
      `,
      [this.tenantId, node.id],
    );
    return result.rows.map(rowToNode);
  }

  async getNeighborsOfType(
    nodeIds: readonly string[],
    type: GraphNodeType,
  ): Promise<Map<string, GraphNode[]>> {
    const out = new Map<string, GraphNode[]>(nodeIds.map((id) => [id, []]));
    if (nodeIds.length === 0) return out;
    // One round-trip for every node: the join of getNeighbors, tagged with the
    // source node's external id and filtered by `= ANY($2)` and the type.
    const cols = NODE_COLUMNS.split(', ')
      .map((c) => `n.${c}`)
      .join(', ');
    const result = await this.pool.query<NodeRow & { src_ext: string }>(
      `
      SELECT DISTINCT src.external_id AS src_ext, ${cols}
      FROM graph_nodes src
      JOIN graph_edges e
        ON e.tenant_id = src.tenant_id AND (e.from_node = src.id OR e.to_node = src.id)
      JOIN graph_nodes n
        ON n.tenant_id = src.tenant_id
       AND n.id = CASE WHEN e.from_node = src.id THEN e.to_node ELSE e.from_node END
       AND n.type = $3
      WHERE src.tenant_id = $1
        AND src.external_id = ANY($2::text[])
      `,
      [this.tenantId, [...new Set(nodeIds)], type],
    );
    for (const row of result.rows) out.get(row.src_ext)?.push(rowToNode(row));
    return out;
  }

  async stats(): Promise<GraphStats> {
    const nodeCounts = await this.pool.query<{ type: string; count: string }>(
      `SELECT type, COUNT(*)::text AS count
       FROM graph_nodes WHERE tenant_id = $1 GROUP BY type`,
      [this.tenantId],
    );
    const edgeCounts = await this.pool.query<{ type: string; count: string }>(
      `SELECT type, COUNT(*)::text AS count
       FROM graph_edges WHERE tenant_id = $1 GROUP BY type`,
      [this.tenantId],
    );

    const byNodeType = Object.fromEntries(
      GRAPH_NODE_TYPES.map((t) => [t, 0]),
    ) as Record<GraphNodeType, number>;
    for (const row of nodeCounts.rows) {
      if ((GRAPH_NODE_TYPES as readonly string[]).includes(row.type)) {
        byNodeType[row.type as GraphNodeType] = Number(row.count);
      }
    }

    const byEdgeType = Object.fromEntries(
      GRAPH_EDGE_TYPES.map((t) => [t, 0]),
    ) as Record<GraphEdgeType, number>;
    for (const row of edgeCounts.rows) {
      if ((GRAPH_EDGE_TYPES as readonly string[]).includes(row.type)) {
        byEdgeType[row.type as GraphEdgeType] = Number(row.count);
      }
    }

    const totals = await this.pool.query<{ nodes: string; edges: string }>(
      `SELECT
         (SELECT COUNT(*) FROM graph_nodes WHERE tenant_id = $1)::text AS nodes,
         (SELECT COUNT(*) FROM graph_edges WHERE tenant_id = $1)::text AS edges`,
      [this.tenantId],
    );

    return {
      nodes: Number(totals.rows[0]?.nodes ?? 0),
      edges: Number(totals.rows[0]?.edges ?? 0),
      byNodeType,
      byEdgeType,
    };
  }

  async ingestRun(trace: RunTrace): Promise<RunIngestResult> {
    const runExtId = runNodeId(trace.turnId);
    const userExtId = trace.userId ? userNodeId(trace.userId) : undefined;

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');

      // Resolve the Turn's UUID — the run's EXECUTED edge needs it. If the
      // Turn doesn't exist yet (race against ingestTurn) we abort cleanly
      // rather than writing a dangling Run.
      const turnRow = await client.query<{ id: string }>(
        `SELECT id FROM graph_nodes
         WHERE tenant_id = $1 AND external_id = $2 AND type = 'Turn'`,
        [this.tenantId, trace.turnId],
      );
      const turnUuid = turnRow.rows[0]?.id;
      if (!turnUuid) {
        await client.query('ROLLBACK');
        throw new Error(
          `ingestRun: Turn node ${trace.turnId} not found — call ingestTurn first`,
        );
      }

      // Slice 1b — `trace.userId` is the cluster-root `idariaUserId`.
      // The User-Cluster node must already exist (created upstream via
      // `resolveOrCreateChannelIdentity`). We verify, refresh `lastSeenAt`,
      // and link via BELONGS_TO. We do NOT auto-create the cluster here —
      // doing so would mask channel-resolution bugs by silently producing
      // orphan clusters with no IS_IDENTITY_OF edges.
      let userUuid: string | undefined;
      if (userExtId && trace.userId) {
        const userRow = await client.query<{ id: string }>(
          `SELECT id FROM graph_nodes
           WHERE tenant_id = $1 AND external_id = $2 AND type = 'User'`,
          [this.tenantId, userExtId],
        );
        userUuid = userRow.rows[0]?.id;
        if (!userUuid) {
          await client.query('ROLLBACK');
          throw new Error(
            `ingestRun: User-Cluster ${userExtId} not found — call resolveOrCreateChannelIdentity first`,
          );
        }
        // Refresh lastSeenAt so cluster activity stays current.
        await client.query(
          `UPDATE graph_nodes
             SET properties = jsonb_set(properties, '{lastSeenAt}', to_jsonb($2::text))
           WHERE id = $1`,
          [userUuid, trace.finishedAt],
        );
        await this.upsertEdge(client, {
          type: 'BELONGS_TO',
          fromUuid: turnUuid,
          toUuid: userUuid,
        });
      }

      const totalToolCalls =
        trace.orchestratorToolCalls.length +
        trace.agentInvocations.reduce(
          (acc, inv) => acc + inv.toolCalls.length,
          0,
        );

      const runProps = validateNodeProps('Run', {
        turnId: trace.turnId,
        scope: trace.scope,
        startedAt: trace.startedAt,
        finishedAt: trace.finishedAt,
        durationMs: trace.durationMs,
        status: trace.status,
        iterations: trace.iterations,
        toolCalls: totalToolCalls,
        // #650 (epic #642) — model + provider on the persisted Run node.
        // `graph_nodes.properties` is generic JSONB, so this needs no SQL
        // migration; the twin write in the in-memory implementation keeps the
        // two backends answering "which model wrote this?" the same way.
        ...(trace.model ? { model: trace.model } : {}),
        ...(trace.provider ? { provider: trace.provider } : {}),
        // #2051 — the working mode, flattened; twin write in the in-memory graph.
        ...(trace.workingMode
          ? {
              workingMode: trace.workingMode.name,
              workingModeSkillId: trace.workingMode.skillId,
            }
          : {}),
        ...(trace.error ? { error: trace.error } : {}),
      });
      const runUuid = await this.upsertNode(client, {
        externalId: runExtId,
        type: 'Run',
        scope: trace.scope,
        userId: trace.userId ?? null,
        props: runProps,
      });
      await this.upsertEdge(client, {
        type: 'EXECUTED',
        fromUuid: turnUuid,
        toUuid: runUuid,
      });

      const toolCallIds: string[] = [];
      const agentInvocationIds: string[] = [];

      const writeToolCall = async (
        call: RunToolCallWritePayload,
        parentUuid: string,
      ): Promise<void> => {
        const tcExtId = toolCallNodeId(trace.turnId, call.callId);
        toolCallIds.push(tcExtId);
        const tcProps = validateNodeProps('ToolCall', {
          runId: runExtId,
          toolName: call.toolName,
          durationMs: call.durationMs,
          isError: call.isError,
          agentContext: call.agentContext,
        });
        const tcUuid = await this.upsertNode(client, {
          externalId: tcExtId,
          type: 'ToolCall',
          scope: trace.scope,
          userId: trace.userId ?? null,
          props: tcProps,
        });
        await this.upsertEdge(client, {
          type: 'INVOKED_TOOL',
          fromUuid: parentUuid,
          toUuid: tcUuid,
        });
        for (const producedExt of call.producedEntityIds ?? []) {
          const entRow = await client.query<{ id: string }>(
            `SELECT id FROM graph_nodes
             WHERE tenant_id = $1 AND external_id = $2`,
            [this.tenantId, producedExt],
          );
          const entUuid = entRow.rows[0]?.id;
          if (entUuid) {
            await this.upsertEdge(client, {
              type: 'PRODUCED',
              fromUuid: tcUuid,
              toUuid: entUuid,
            });
          }
        }
      };

      for (const call of trace.orchestratorToolCalls) {
        await writeToolCall(
          { ...call, agentContext: 'orchestrator' },
          runUuid,
        );
      }

      for (const inv of trace.agentInvocations) {
        const invExtId = agentInvocationNodeId(
          trace.turnId,
          inv.agentName,
          inv.index,
        );
        agentInvocationIds.push(invExtId);
        const invProps = validateNodeProps('AgentInvocation', {
          runId: runExtId,
          agentName: inv.agentName,
          ...(inv.agentId !== undefined ? { agentId: inv.agentId } : {}),
          index: inv.index,
          durationMs: inv.durationMs,
          subIterations: inv.subIterations,
          subToolCount: inv.toolCalls.length,
          status: inv.status,
        });
        const invUuid = await this.upsertNode(client, {
          externalId: invExtId,
          type: 'AgentInvocation',
          scope: trace.scope,
          userId: trace.userId ?? null,
          props: invProps,
        });
        await this.upsertEdge(client, {
          type: 'INVOKED_AGENT',
          fromUuid: runUuid,
          toUuid: invUuid,
        });
        for (const call of inv.toolCalls) {
          await writeToolCall(
            { ...call, agentContext: inv.agentName },
            invUuid,
          );
        }
      }

      await client.query('COMMIT');
      const result: RunIngestResult = {
        runId: runExtId,
        agentInvocationIds,
        toolCallIds,
      };
      if (userExtId) result.userNodeId = userExtId;
      return result;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  // --- #133 (plan-as-data) — Plan / PlanStep persistence -------------------

  async ingestPlan(input: PlanIngest): Promise<PlanIngestResult> {
    const planExtId = planNodeId(input.planId);
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const props = validateNodeProps('Plan', {
        planId: input.planId,
        scope: input.scope,
        ...(input.turnExternalId ? { turnId: input.turnExternalId } : {}),
        ...(input.strategy ? { strategy: input.strategy } : {}),
        ...(input.createdBy ? { createdBy: input.createdBy } : {}),
        ...(input.requestSummary
          ? { requestSummary: input.requestSummary }
          : {}),
        createdAt: input.createdAt,
      });
      const planUuid = await this.upsertNode(client, {
        externalId: planExtId,
        type: 'Plan',
        scope: input.scope,
        userId: input.userId ?? null,
        props,
      });
      // Link Plan -> Turn (PLAN_OF) when the Turn already exists. A missing
      // Turn is tolerated — the plan stands on its own.
      if (input.turnExternalId) {
        const turnRow = await client.query<{ id: string }>(
          `SELECT id FROM graph_nodes
           WHERE tenant_id = $1 AND external_id = $2 AND type = 'Turn'`,
          [this.tenantId, input.turnExternalId],
        );
        const turnUuid = turnRow.rows[0]?.id;
        if (turnUuid) {
          await this.upsertEdge(client, {
            type: 'PLAN_OF',
            fromUuid: planUuid,
            toUuid: turnUuid,
          });
        }
      }
      await client.query('COMMIT');
      return { planExternalId: planExtId };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async upsertPlanStep(
    input: PlanStepIngest,
  ): Promise<PlanStepIngestResult> {
    const stepExtId = planStepNodeId(input.stepId);
    const planExtId = planNodeId(input.planId);
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // The Plan must exist — its UUID anchors the STEP_OF edge.
      const planRow = await client.query<{ id: string }>(
        `SELECT id FROM graph_nodes
         WHERE tenant_id = $1 AND external_id = $2 AND type = 'Plan'`,
        [this.tenantId, planExtId],
      );
      const planUuid = planRow.rows[0]?.id;
      if (!planUuid) {
        await client.query('ROLLBACK');
        throw new Error(
          `upsertPlanStep: Plan ${planExtId} not found — call ingestPlan first`,
        );
      }
      const props = validateNodeProps('PlanStep', {
        planId: input.planId,
        stepId: input.stepId,
        scope: input.scope,
        goal: input.goal,
        order: input.order,
        status: input.status ?? 'pending',
        ...(input.exitCondition ? { exitCondition: input.exitCondition } : {}),
        ...(input.toolHint ? { toolHint: input.toolHint } : {}),
        ...(input.dependsOnStepIds
          ? { dependsOn: input.dependsOnStepIds }
          : {}),
        ...(input.sideEffecting !== undefined
          ? { sideEffecting: input.sideEffecting }
          : {}),
        ...(input.resultSummary ? { resultSummary: input.resultSummary } : {}),
      });
      const stepUuid = await this.upsertNode(client, {
        externalId: stepExtId,
        type: 'PlanStep',
        scope: input.scope,
        props,
      });
      await this.upsertEdge(client, {
        type: 'STEP_OF',
        fromUuid: stepUuid,
        toUuid: planUuid,
      });
      // DEPENDS_ON edges for prerequisite steps that already exist; unknown
      // ids are skipped (the dependency may be ingested later).
      for (const depId of input.dependsOnStepIds ?? []) {
        const depExtId = planStepNodeId(depId);
        const depRow = await client.query<{ id: string }>(
          `SELECT id FROM graph_nodes
           WHERE tenant_id = $1 AND external_id = $2 AND type = 'PlanStep'`,
          [this.tenantId, depExtId],
        );
        const depUuid = depRow.rows[0]?.id;
        if (depUuid) {
          await this.upsertEdge(client, {
            type: 'DEPENDS_ON',
            fromUuid: stepUuid,
            toUuid: depUuid,
          });
        }
      }
      await client.query('COMMIT');
      return { stepExternalId: stepExtId };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async getPlan(planExternalId: string): Promise<GraphNode | null> {
    const row = await this.findNodeByExternalId(planExternalId);
    if (!row || row.type !== 'Plan') return null;
    return rowToNode(row);
  }

  async getPlanSteps(planExternalId: string): Promise<GraphNode[]> {
    // Single round-trip: join Plan→STEP_OF→PlanStep by the plan's external id
    // so we no longer re-resolve the plan node we were handed (the old
    // findNodeByExternalId + step query was two round-trips per call, and this
    // runs once per tool-call on the live plan-snapshot path). A missing or
    // non-Plan node simply yields no rows → [].
    const stepCols = NODE_COLUMNS.split(', ')
      .map((c) => `s.${c}`)
      .join(', ');
    const res = await this.pool.query<NodeRow>(
      `SELECT ${stepCols}
         FROM graph_nodes p
         JOIN graph_edges e
           ON e.tenant_id = p.tenant_id AND e.type = 'STEP_OF' AND e.to_node = p.id
         JOIN graph_nodes s
           ON s.tenant_id = p.tenant_id AND s.id = e.from_node AND s.type = 'PlanStep'
        WHERE p.tenant_id = $1 AND p.external_id = $2 AND p.type = 'Plan'
        ORDER BY (s.properties->>'order')::int ASC`,
      [this.tenantId, planExternalId],
    );
    return res.rows.map((r) => rowToNode(r));
  }

  async getPlanStepsForPlans(
    planExternalIds: string[],
  ): Promise<Map<string, GraphNode[]>> {
    // Pre-seed every requested id so callers get a stable `[]` for plans with
    // no steps (or unknown ids) without an `undefined` check.
    const out = new Map<string, GraphNode[]>();
    for (const id of planExternalIds) out.set(id, []);
    if (planExternalIds.length === 0) return out;
    // One round-trip for ALL plans: the same join as getPlanSteps, tagged with
    // the owning plan's external id and filtered by `= ANY($2)`. Replaces the
    // per-plan N+1 on the recall + overlay paths (up to 1+2N → 1 query).
    const stepCols = NODE_COLUMNS.split(', ')
      .map((c) => `s.${c}`)
      .join(', ');
    const res = await this.pool.query<NodeRow & { plan_ext: string }>(
      `SELECT p.external_id AS plan_ext, ${stepCols}
         FROM graph_nodes p
         JOIN graph_edges e
           ON e.tenant_id = p.tenant_id AND e.type = 'STEP_OF' AND e.to_node = p.id
         JOIN graph_nodes s
           ON s.tenant_id = p.tenant_id AND s.id = e.from_node AND s.type = 'PlanStep'
        WHERE p.tenant_id = $1
          AND p.external_id = ANY($2::text[])
          AND p.type = 'Plan'
        ORDER BY (s.properties->>'order')::int ASC`,
      [this.tenantId, planExternalIds],
    );
    for (const r of res.rows) {
      // Every plan_ext is one of the pre-seeded ids (WHERE = ANY($2)).
      out.get(r.plan_ext)!.push(rowToNode(r));
    }
    return out;
  }

  async setPlanStepStatus(
    stepExternalId: string,
    status: PlanStepStatus,
    opts?: { resultSummary?: string },
  ): Promise<void> {
    const patch: Record<string, unknown> = { status };
    if (opts?.resultSummary !== undefined) {
      patch['resultSummary'] = opts.resultSummary;
    }
    await this.pool.query(
      `UPDATE graph_nodes
          SET properties = properties || $3::jsonb
        WHERE tenant_id = $1 AND external_id = $2 AND type = 'PlanStep'`,
      [this.tenantId, stepExternalId, JSON.stringify(patch)],
    );
  }

  async listPlansForScope(scope: string): Promise<GraphNode[]> {
    const res = await this.pool.query<NodeRow>(
      `SELECT ${NODE_COLUMNS}
         FROM graph_nodes
        WHERE tenant_id = $1 AND type = 'Plan' AND scope = $2
        ORDER BY (properties->>'createdAt') DESC NULLS LAST`,
      [this.tenantId, scope],
    );
    return res.rows.map((r) => rowToNode(r));
  }

  async deletePlan(planExternalId: string): Promise<PlanDeleteResult> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // Resolve the Plan UUID; a missing/non-Plan node is an idempotent no-op.
      const planRow = await client.query<{ id: string }>(
        `SELECT id FROM graph_nodes
          WHERE tenant_id = $1 AND external_id = $2 AND type = 'Plan'`,
        [this.tenantId, planExternalId],
      );
      const planUuid = planRow.rows[0]?.id;
      if (!planUuid) {
        await client.query('COMMIT');
        return { deleted: false, deletedSteps: 0 };
      }
      // Steps link Plan-ward via STEP_OF (from = step, to = plan).
      const stepRows = await client.query<{ id: string }>(
        `SELECT id FROM graph_nodes
          WHERE tenant_id = $1 AND type = 'PlanStep'
            AND id IN (
              SELECT from_node FROM graph_edges
               WHERE tenant_id = $1 AND type = 'STEP_OF' AND to_node = $2
            )`,
        [this.tenantId, planUuid],
      );
      const stepUuids = stepRows.rows.map((r) => r.id);
      const doomed = [planUuid, ...stepUuids];
      // Drop every edge touching the plan or its steps on either endpoint
      // (STEP_OF, DEPENDS_ON, PLAN_OF), then the nodes themselves.
      await client.query(
        `DELETE FROM graph_edges
          WHERE tenant_id = $1
            AND (from_node = ANY($2::uuid[]) OR to_node = ANY($2::uuid[]))`,
        [this.tenantId, doomed],
      );
      await client.query(
        `DELETE FROM graph_nodes
          WHERE tenant_id = $1 AND id = ANY($2::uuid[])`,
        [this.tenantId, doomed],
      );
      await client.query('COMMIT');
      return { deleted: true, deletedSteps: stepUuids.length };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async listRecentPlans(opts: {
    userId?: string;
    limit?: number;
    openOnly?: boolean;
    agentScopePrefix?: string;
    excludeUnprotected?: boolean;
  }): Promise<GraphNode[]> {
    const limit = Math.max(1, Math.min(opts.limit ?? 5, 50));
    // `user_id` lives in its own column (set on ingest), not in props.
    // `openOnly` rolls up step state: a plan counts as "open" when it owns
    // at least one PlanStep still pending/in_progress (failed/skipped are
    // historical — superseded by replan — and don't keep a plan open).
    const res = await this.pool.query<NodeRow>(
      `SELECT ${NODE_COLUMNS}
         FROM graph_nodes p
        WHERE p.tenant_id = $1
          AND p.type = 'Plan'
          AND ($2::text IS NULL OR p.user_id = $2)
          -- Per-orchestrator isolation: Plan.scope is the qualified
          -- agentSlug::conversation (top-level column). Restrict to the
          -- active Agent; the 'default::' branch keeps legacy plans reachable.
          AND ($5::text IS NULL
            OR p.scope LIKE $5 || '%'
            OR ($5 = 'default::' AND p.scope NOT LIKE '%::%'))
          AND ($3::boolean = false OR EXISTS (
            SELECT 1
              FROM graph_nodes s
              JOIN graph_edges e ON e.from_node = s.id
             WHERE e.tenant_id = $1
               AND e.type = 'STEP_OF'
               AND e.to_node = p.id
               AND s.type = 'PlanStep'
               AND s.properties->>'status' IN ('pending', 'in_progress')
          ))
          -- #1536 — under a Privacy Shield only a plan whose Turn is known and
          -- not unprotected. The Turn is found through PLAN_OF or, for a plan
          -- ingested before its Turn, the turnId property.
          AND (NOT $6::boolean OR (
            EXISTS (${PLAN_TURNS_SQL})
            AND NOT EXISTS (
              ${PLAN_TURNS_SQL}
                AND COALESCE((t.properties->>'unprotected')::boolean, FALSE)
            )
          ))
        ORDER BY (p.properties->>'createdAt') DESC NULLS LAST
        LIMIT $4`,
      [
        this.tenantId,
        opts.userId ?? null,
        opts.openOnly === true,
        limit,
        opts.agentScopePrefix ?? null,
        opts.excludeUnprotected === true,
      ],
    );
    return res.rows.map((r) => rowToNode(r));
  }

  async getRunForTurn(turnExternalId: string): Promise<RunTraceView | null> {
    const runExtId = runNodeId(turnExternalId);

    // Fetch Turn, Run, User, top-level tool calls and agent invocations in
    // one round-trip each — chatty, but the subgraph is always small (≤ ~20
    // nodes per turn), and readability wins over a cartesian monolith query.
    const turnRow = await this.findNodeByExternalId(turnExternalId);
    if (!turnRow || turnRow.type !== 'Turn') return null;
    const runRow = await this.findNodeByExternalId(runExtId);
    if (!runRow) return null;

    const userRow = await this.pool.query<NodeRow>(
      `SELECT ${NODE_COLUMNS.split(', ').map((c) => `n.${c}`).join(', ')}
       FROM graph_edges e
       JOIN graph_nodes n ON n.id = e.to_node
       WHERE e.tenant_id = $1 AND e.type = 'BELONGS_TO' AND e.from_node = $2
       LIMIT 1`,
      [this.tenantId, turnRow.id],
    );

    const invocationRows = await this.pool.query<NodeRow>(
      `SELECT ${NODE_COLUMNS.split(', ').map((c) => `n.${c}`).join(', ')}
       FROM graph_edges e
       JOIN graph_nodes n ON n.id = e.to_node
       WHERE e.tenant_id = $1 AND e.type = 'INVOKED_AGENT' AND e.from_node = $2
       ORDER BY ((n.properties->>'index')::int) ASC`,
      [this.tenantId, runRow.id],
    );

    // Fetch ALL tool calls descended from this run in one shot (both direct
    // Run→ToolCall for orchestrator-level, and AgentInvocation→ToolCall).
    const parentIds = [runRow.id, ...invocationRows.rows.map((r) => r.id)];
    const toolCallRows = await this.pool.query<NodeRow & { parent_uuid: string }>(
      `SELECT e.from_node AS parent_uuid,
              ${NODE_COLUMNS.split(', ').map((c) => `n.${c}`).join(', ')}
       FROM graph_edges e
       JOIN graph_nodes n ON n.id = e.to_node
       WHERE e.tenant_id = $1
         AND e.type = 'INVOKED_TOOL'
         AND e.from_node = ANY($2::uuid[])`,
      [this.tenantId, parentIds],
    );

    const toolCallIds = toolCallRows.rows.map((r) => r.id);
    const producedByCall = new Map<string, GraphNode[]>();
    if (toolCallIds.length > 0) {
      const producedRows = await this.pool.query<NodeRow & { parent_uuid: string }>(
        `SELECT e.from_node AS parent_uuid,
                ${NODE_COLUMNS.split(', ').map((c) => `n.${c}`).join(', ')}
         FROM graph_edges e
         JOIN graph_nodes n ON n.id = e.to_node
         WHERE e.tenant_id = $1
           AND e.type = 'PRODUCED'
           AND e.from_node = ANY($2::uuid[])`,
        [this.tenantId, toolCallIds],
      );
      for (const row of producedRows.rows) {
        const list = producedByCall.get(row.parent_uuid) ?? [];
        list.push(rowToNode(row));
        producedByCall.set(row.parent_uuid, list);
      }
    }

    const toolCallViewsByParent = new Map<string, RunToolCallView[]>();
    for (const row of toolCallRows.rows) {
      const view: RunToolCallView = {
        node: rowToNode(row),
        producedEntities: producedByCall.get(row.id) ?? [],
      };
      const list = toolCallViewsByParent.get(row.parent_uuid) ?? [];
      list.push(view);
      toolCallViewsByParent.set(row.parent_uuid, list);
    }

    const orchestratorToolCalls = toolCallViewsByParent.get(runRow.id) ?? [];

    const agentInvocations: RunAgentInvocationView[] = invocationRows.rows.map(
      (row) => ({
        node: rowToNode(row),
        toolCalls: toolCallViewsByParent.get(row.id) ?? [],
      }),
    );

    return {
      turn: rowToNode(turnRow),
      run: rowToNode(runRow),
      ...(userRow.rows[0] ? { user: rowToNode(userRow.rows[0]) } : {}),
      orchestratorToolCalls,
      agentInvocations,
    };
  }

  async searchTurns(opts: SearchTurnsOptions): Promise<TurnSearchHit[]> {
    // #1822 — an OR query over the message's content terms, not every word.
    const query = buildRecallTsQuery(opts.query);
    if (query === null) return [];
    const audienceOwners = audienceFilter(opts.audienceOwners);
    if (audienceOwners === EMPTY_AUDIENCE) return [];

    const limit = Math.max(1, Math.min(opts.limit ?? 5, 50));
    const userIdFilter = opts.userId ?? null;
    const excludeScope = opts.excludeScope ?? null;
    const agentScopePrefix = opts.agentScopePrefix ?? null;
    const excludeTurnIds = opts.excludeTurnIds?.length
      ? Array.from(opts.excludeTurnIds)
      : null;

    // The query holds only letter/digit terms joined by `|`
    // (buildRecallTsQuery), so to_tsquery cannot fail on user input. 'simple'
    // config matches the index expression from migration 0004.
    const result = await this.pool.query<{
      external_id: string;
      scope: string;
      properties: Record<string, unknown>;
      entry_type: string;
      manually_authored: boolean;
      rank: number;
    }>(
      `
      SELECT
        external_id,
        scope,
        properties,
        entry_type,
        manually_authored,
        ts_rank_cd(
          to_tsvector(
            'simple',
            coalesce(properties->>'userMessage', '') || ' ' ||
            coalesce(properties->>'assistantAnswer', '')
          ),
          to_tsquery('simple', $3)
        ) AS rank
      FROM graph_nodes
      WHERE tenant_id = $1
        AND type = 'Turn'
        AND ($2::text IS NULL OR user_id = $2)
        AND ($4::text IS NULL OR scope <> $4)
        AND ($5::text[] IS NULL OR external_id <> ALL($5::text[]))
        -- #1096 — tail-only turns are conversation, not knowledge: the
        -- session tail reads them, cross-session recall must not.
        AND COALESCE((properties->>'tailOnly')::boolean, FALSE) = FALSE
        -- Per-orchestrator isolation: when a prefix is given, restrict to the
        -- Agent's own scopes. The 'default::' branch also admits legacy
        -- unqualified rows (no '::' separator) so pre-isolation data stays
        -- reachable for the default Agent without a migration.
        AND ($7::text IS NULL
          OR scope LIKE $7 || '%'
          OR ($7 = 'default::' AND scope NOT LIKE '%::%'))
        -- Member-scoped memory: everyone present must own the turn.
        AND ($8::jsonb IS NULL OR properties @> jsonb_build_object('owners', $8::jsonb))
        -- #1507 — a recall under a Privacy Shield skips unprotected turns.
        AND (NOT $9::boolean OR COALESCE((properties->>'unprotected')::boolean, FALSE) = FALSE)
        AND to_tsvector(
          'simple',
          coalesce(properties->>'userMessage', '') || ' ' ||
          coalesce(properties->>'assistantAnswer', '')
        ) @@ to_tsquery('simple', $3)
      ORDER BY rank DESC, (properties->>'time') DESC
      LIMIT $6
      `,
      [
        this.tenantId,
        userIdFilter,
        query,
        excludeScope,
        excludeTurnIds,
        limit,
        agentScopePrefix,
        audienceOwners,
        opts.excludeUnprotected === true,
      ],
    );

    // ts_rank_cd is unbounded; normalise via rank / (rank + 1) so callers get
    // a [0, 1) score that's easy to threshold / merge with other signals.
    return result.rows.map((row) => {
      // OB-73 — record access for the decay-sweep flush. No-op when no
      // tracker is wired (legacy callers).
      this.accessTracker?.markAccessed(row.external_id);
      const raw = Number(row.rank) || 0;
      const normalised = raw / (raw + 1);
      return {
        turnId: row.external_id,
        scope: row.scope,
        time: String(row.properties['time'] ?? ''),
        userMessage: String(row.properties['userMessage'] ?? ''),
        assistantAnswer: String(row.properties['assistantAnswer'] ?? ''),
        rank: normalised,
        entryType: row.entry_type as EntryType,
        manuallyAuthored: Boolean(row.manually_authored),
      };
    });
  }

  async searchTurnsByEmbedding(
    opts: SearchTurnsByEmbeddingOptions,
  ): Promise<TurnSearchHit[]> {
    if (opts.queryEmbedding.length === 0) return [];
    const audienceOwners = audienceFilter(opts.audienceOwners);
    if (audienceOwners === EMPTY_AUDIENCE) return [];
    const limit = Math.max(1, Math.min(opts.limit ?? 5, 50));
    const minSimilarity = opts.minSimilarity ?? 0.3;
    const userIdFilter = opts.userId ?? null;
    const excludeScope = opts.excludeScope ?? null;
    const agentScopePrefix = opts.agentScopePrefix ?? null;
    const excludeTurnIds = opts.excludeTurnIds?.length
      ? Array.from(opts.excludeTurnIds)
      : null;
    const queryLit = vectorLiteral(opts.queryEmbedding);

    // OB-72 hybrid retrieval. ftsQuery=null/empty → pure-cosine path
    // (backwards-compat); otherwise switch to BM25 + cosine + recency +
    // type-weight scoring in a single SQL.
    // #1822 — OR query over content terms; a message without one has no
    // lexical leg (pure cosine).
    const ftsQuery =
      opts.ftsQuery !== undefined ? buildRecallTsQuery(opts.ftsQuery) : null;
    const ftsActive = ftsQuery !== null;
    const recallMinScore = Math.max(0, Math.min(opts.recallMinScore ?? 0, 1));
    const recallRecencyBoost = Math.max(0, opts.recallRecencyBoost ?? 0.05);
    const includeCold = opts.includeCold === true;
    const entryTypesFilter = opts.entryTypes?.length
      ? Array.from(opts.entryTypes)
      : null;
    const weightMemory = opts.typeWeights?.['memory'] ?? 1.0;
    const weightProcess = opts.typeWeights?.['process'] ?? 1.0;
    const weightTask = opts.typeWeights?.['task'] ?? 1.0;

    // Overshoot so the post-filter (recallMinScore + minSimilarity) doesn't
    // starve when the top candidate is below threshold.
    const overshoot = Math.min(limit * 3, 30);

    // The FTS expression is byte-identical to the index expression in
    // 0004_turn_fts.sql so the planner picks `idx_graph_nodes_turn_fts` —
    // verified via EXPLAIN (OB-72 kickoff). The hybrid score lives in the
    // outer SELECT; the inner CTE does the candidate selection so we hit
    // the right index regardless of which leg actually matched.
    //
    // Param map:
    //   $1  query embedding (vector literal)
    //   $2  tenant_id
    //   $3  userId filter (nullable)
    //   $4  excludeScope (nullable)
    //   $5  excludeTurnIds (nullable text[])
    //   $6  ftsQuery (nullable text)
    //   $7  entryTypes filter (nullable text[])
    //   $8  includeCold (boolean)
    //   $9  recencyBoost rate (real)
    //   $10 weight memory
    //   $11 weight process
    //   $12 weight task
    //   $13 LIMIT (overshoot)
    //   $14 agentScopePrefix (nullable) — per-orchestrator isolation
    //   $15 audienceOwners (nullable jsonb) — member-scoped memory
    //   $16 excludeUnprotected (boolean) — #1507, skip `unprotected` turns
    const sql = `
      WITH scored AS (
        SELECT
          external_id,
          scope,
          properties,
          entry_type,
          manually_authored,
          tier,
          created_at,
          -- pgvector returns NaN for cosine distance against a zero-norm
          -- vector. Postgres treats NaN as larger than any non-NaN, so
          -- rows would leak through the > 0 score filter. Guard with the
          -- IEEE-754 self-inequality trick: NaN is the only value where
          -- self-equality is FALSE.
          CASE
            WHEN embedding IS NULL THEN 0
            WHEN (1 - (embedding <=> $1::vector)) <> (1 - (embedding <=> $1::vector)) THEN 0
            ELSE 1 - (embedding <=> $1::vector)
          END AS cosine_sim,
          CASE
            WHEN $6::text IS NULL OR $6 = '' THEN 0
            ELSE COALESCE(
              ts_rank_cd(
                to_tsvector(
                  'simple',
                  coalesce(properties->>'userMessage','') || ' ' ||
                  coalesce(properties->>'assistantAnswer','')
                ),
                to_tsquery('simple', $6)
              ),
              0
            )
          END AS bm25_raw
        FROM graph_nodes
        WHERE tenant_id = $2
          AND type = 'Turn'
          AND ($3::text IS NULL OR user_id = $3)
          AND ($4::text IS NULL OR scope <> $4)
          AND ($5::text[] IS NULL OR external_id <> ALL($5::text[]))
          -- #1096 — see searchTurns. Tail-only turns carry no embedding
          -- either, so this only guards the lexical leg.
          AND COALESCE((properties->>'tailOnly')::boolean, FALSE) = FALSE
          -- Per-orchestrator isolation (see searchTurns): own prefix, plus
          -- legacy unqualified rows for the default Agent.
          AND ($14::text IS NULL
            OR scope LIKE $14 || '%'
            OR ($14 = 'default::' AND scope NOT LIKE '%::%'))
          -- Member-scoped memory (see searchTurns).
          AND ($15::jsonb IS NULL OR properties @> jsonb_build_object('owners', $15::jsonb))
          -- #1507 — see searchTurns.
          AND (NOT $16::boolean OR COALESCE((properties->>'unprotected')::boolean, FALSE) = FALSE)
          AND ($7::text[] IS NULL OR entry_type = ANY($7::text[]))
          AND ($8::boolean = TRUE OR tier IN ('HOT', 'WARM'))
          AND (
            embedding IS NOT NULL
            OR (
              $6::text IS NOT NULL
              AND $6 <> ''
              AND to_tsvector(
                'simple',
                coalesce(properties->>'userMessage','') || ' ' ||
                coalesce(properties->>'assistantAnswer','')
              ) @@ to_tsquery('simple', $6)
            )
          )
      ),
      normalised AS (
        SELECT
          external_id,
          scope,
          properties,
          entry_type,
          manually_authored,
          created_at,
          cosine_sim,
          -- ts_rank_cd is unbounded; map to [0,1) via rank/(rank+1)
          CASE WHEN bm25_raw <= 0 THEN 0 ELSE bm25_raw / (bm25_raw + 1) END AS bm25_norm
        FROM scored
      )
      SELECT
        external_id,
        scope,
        properties,
        entry_type,
        manually_authored,
        cosine_sim,
        bm25_norm,
        (
          (
            CASE WHEN $6::text IS NULL OR $6 = '' THEN cosine_sim
                 ELSE 0.4 * bm25_norm + 0.6 * cosine_sim END
          )
          * CASE entry_type
              WHEN 'process' THEN $11::real
              WHEN 'task'    THEN $12::real
              ELSE                $10::real
            END
          * CASE
              WHEN $9::real = 0 THEN 1
              ELSE EXP(-1 * $9::real * EXTRACT(EPOCH FROM (NOW() - created_at)) / 86400.0)
            END
        ) AS hybrid_score
      FROM normalised
      WHERE (
        CASE WHEN $6::text IS NULL OR $6 = '' THEN cosine_sim
             ELSE 0.4 * bm25_norm + 0.6 * cosine_sim END
      ) > 0
      ORDER BY hybrid_score DESC
      LIMIT $13
    `;

    const result = await this.pool.query<{
      external_id: string;
      scope: string;
      properties: Record<string, unknown>;
      entry_type: string;
      manually_authored: boolean;
      cosine_sim: number | string;
      bm25_norm: number | string;
      hybrid_score: number | string;
    }>(sql, [
      queryLit,
      this.tenantId,
      userIdFilter,
      excludeScope,
      excludeTurnIds,
      ftsActive ? ftsQuery : null,
      entryTypesFilter,
      includeCold,
      recallRecencyBoost,
      weightMemory,
      weightProcess,
      weightTask,
      overshoot,
      agentScopePrefix,
      audienceOwners,
      opts.excludeUnprotected === true,
    ]);

    return result.rows
      .map((row) => {
        const cosine = Math.max(0, Math.min(1, Number(row.cosine_sim) || 0));
        const hybridRaw = Number(row.hybrid_score) || 0;
        // Clamp the final score to [0,1]; type-weights >1 can push raw
        // products past 1 — callers expect a normalised rank.
        const hybrid = Math.max(0, Math.min(1, hybridRaw));
        return {
          turnId: row.external_id,
          scope: row.scope,
          time: String(row.properties['time'] ?? ''),
          userMessage: String(row.properties['userMessage'] ?? ''),
          assistantAnswer: String(row.properties['assistantAnswer'] ?? ''),
          rank: ftsActive ? hybrid : cosine,
          entryType: row.entry_type as EntryType,
          manuallyAuthored: Boolean(row.manually_authored),
          // Keep the cosine for the minSimilarity filter — preserves the
          // pre-OB-72 contract: legacy callers pass minSimilarity expecting
          // it to filter on cosine, not on the new hybrid score.
          _cosineForFilter: cosine,
        };
      })
      .filter(
        (hit) =>
          hit._cosineForFilter >= (ftsActive ? 0 : minSimilarity) &&
          hit.rank >= recallMinScore,
      )
      .slice(0, limit)
      .map(({ _cosineForFilter: _, ...hit }) => {
        // OB-73 — record access AFTER the filter+slice so we only credit
        // Turns we actually surface (not the recall-overshoot fluff).
        this.accessTracker?.markAccessed(hit.turnId);
        return hit;
      });
  }

  async resolveOrCreateChannelIdentity(
    ingest: ChannelIdentityIngest,
  ): Promise<ResolveOrCreateChannelIdentityResult> {
    const identityExtId = channelIdentityNodeId(
      ingest.channelKind,
      ingest.channelUserId,
    );
    const now = new Date().toISOString();
    const normalizedEmail = ingest.email?.trim().toLowerCase();
    const verifiedEmail =
      normalizedEmail && ingest.emailVerified === true ? normalizedEmail : null;

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');

      // Fast path 1: this exact ChannelIdentity already exists. Refresh
      // `lastSeenAt` + return the existing cluster pointer.
      const existingIdentity = await client.query<{
        identity_uuid: string;
        cluster_uuid: string;
        idaria_user_id: string;
        linked_user_id: string | null;
        linked_person_id: string | null;
      }>(
        `SELECT
           ci.id AS identity_uuid,
           u.id  AS cluster_uuid,
           (u.properties->>'idariaUserId') AS idaria_user_id,
           (ci.properties->>'linkedUserId') AS linked_user_id,
           (ci.properties->>'linkedDirectoryPersonId') AS linked_person_id
         FROM graph_nodes ci
         JOIN graph_edges e ON e.from_node = ci.id AND e.type = 'IS_IDENTITY_OF'
         JOIN graph_nodes u ON u.id = e.to_node AND u.type = 'User'
         WHERE ci.tenant_id = $1
           AND ci.external_id = $2
           AND ci.type = 'ChannelIdentity'
         LIMIT 1`,
        [this.tenantId, identityExtId],
      );
      const existing = existingIdentity.rows[0];
      if (existing) {
        // #568 — merge the auth subject in on the FAST path as well. Every
        // login re-enters here, so an identity minted before this field
        // existed would otherwise never acquire it, and that operator would
        // stay unreachable from their own channel turns forever. `||`
        // merges rather than replaces so a channel-side call (which never
        // carries a subject) cannot erase one a login established.
        await client.query(
          `UPDATE graph_nodes
             SET properties =
               jsonb_set(properties, '{lastSeenAt}', to_jsonb($2::text))
               || $3::jsonb
           WHERE id = $1`,
          [existing.identity_uuid, now, JSON.stringify(authSubjectProps(ingest))],
        );
        await client.query(
          `UPDATE graph_nodes
             SET properties = jsonb_set(properties, '{lastSeenAt}', to_jsonb($2::text))
           WHERE id = $1`,
          [existing.cluster_uuid, now],
        );
        const clusterAuthSubject = await this.readClusterAuthSubject(
          client,
          existing.cluster_uuid,
        );
        await client.query('COMMIT');
        return {
          channelIdentityNodeId: identityExtId,
          userNodeId: userNodeId(existing.idaria_user_id),
          idariaUserId: existing.idaria_user_id,
          isNewIdentity: false,
          isNewCluster: false,
          ...clusterAuthSubject,
          ...(existing.linked_user_id
            ? { linkedUserId: existing.linked_user_id }
            : existing.linked_person_id
              ? { linkedDirectoryPersonId: existing.linked_person_id }
              : {}),
        };
      }

      // Merge strategy:
      //   1. AAD-oid match: same tenant, any kind, identical aadObjectId.
      //      Stable Microsoft identifier — robust across channels even
      //      when one side has no email (e.g. a future Teams-bot path
      //      that only carries the AAD oid).
      //   2. Verified-email match: same tenant, lowercased email,
      //      both sides emailVerified=true. Fallback for non-AAD
      //      cross-channel cases (entra-web + verified email channel).
      let clusterUuid: string | undefined;
      let clusterIdariaUserId: string | undefined;
      let isNewCluster = false;

      if (ingest.aadObjectId) {
        const matched = await client.query<{
          cluster_uuid: string;
          idaria_user_id: string;
        }>(
          `SELECT
             u.id AS cluster_uuid,
             (u.properties->>'idariaUserId') AS idaria_user_id
           FROM graph_nodes ci
           JOIN graph_edges e ON e.from_node = ci.id AND e.type = 'IS_IDENTITY_OF'
           JOIN graph_nodes u ON u.id = e.to_node AND u.type = 'User'
           WHERE ci.tenant_id = $1
             AND ci.type = 'ChannelIdentity'
             AND ci.properties->>'aadObjectId' = $2
           ORDER BY ci.created_at ASC
           LIMIT 1`,
          [this.tenantId, ingest.aadObjectId],
        );
        const hit = matched.rows[0];
        if (hit) {
          clusterUuid = hit.cluster_uuid;
          clusterIdariaUserId = hit.idaria_user_id;
        }
      }

      if (!clusterUuid && verifiedEmail) {
        const matched = await client.query<{
          cluster_uuid: string;
          idaria_user_id: string;
        }>(
          `SELECT
             u.id AS cluster_uuid,
             (u.properties->>'idariaUserId') AS idaria_user_id
           FROM graph_nodes ci
           JOIN graph_edges e ON e.from_node = ci.id AND e.type = 'IS_IDENTITY_OF'
           JOIN graph_nodes u ON u.id = e.to_node AND u.type = 'User'
           WHERE ci.tenant_id = $1
             AND ci.type = 'ChannelIdentity'
             AND lower(ci.properties->>'email') = $2
             AND (ci.properties->>'emailVerified')::boolean = true
           ORDER BY ci.created_at ASC
           LIMIT 1`,
          [this.tenantId, verifiedEmail],
        );
        const hit = matched.rows[0];
        if (hit) {
          clusterUuid = hit.cluster_uuid;
          clusterIdariaUserId = hit.idaria_user_id;
        }
      }

      // No match — spin up a fresh 1:1 cluster.
      if (!clusterUuid || !clusterIdariaUserId) {
        clusterIdariaUserId = randomUUID();
        const userProps = validateNodeProps('User', {
          idariaUserId: clusterIdariaUserId,
          firstSeenAt: now,
          lastSeenAt: now,
          ...(ingest.displayName ? { displayName: ingest.displayName } : {}),
        });
        clusterUuid = await this.upsertNode(client, {
          externalId: userNodeId(clusterIdariaUserId),
          type: 'User',
          scope: null,
          userId: clusterIdariaUserId,
          props: userProps,
        });
        isNewCluster = true;
      } else {
        // Refresh the existing cluster's lastSeenAt.
        await client.query(
          `UPDATE graph_nodes
             SET properties = jsonb_set(properties, '{lastSeenAt}', to_jsonb($2::text))
           WHERE id = $1`,
          [clusterUuid, now],
        );
      }

      // Create the ChannelIdentity node + IS_IDENTITY_OF edge.
      const identityProps = validateNodeProps('ChannelIdentity', {
        channelKind: ingest.channelKind,
        channelUserId: ingest.channelUserId,
        firstSeenAt: now,
        lastSeenAt: now,
        ...(ingest.displayName ? { displayName: ingest.displayName } : {}),
        ...(normalizedEmail ? { email: normalizedEmail } : {}),
        ...(ingest.emailVerified !== undefined
          ? { emailVerified: ingest.emailVerified }
          : {}),
        ...(ingest.aadObjectId ? { aadObjectId: ingest.aadObjectId } : {}),
        ...authSubjectProps(ingest),
        ...(ingest.internalChannelData
          ? { internalChannelData: ingest.internalChannelData }
          : {}),
      });
      const identityUuid = await this.upsertNode(client, {
        externalId: identityExtId,
        type: 'ChannelIdentity',
        scope: null,
        userId: null,
        props: identityProps,
      });
      await this.upsertEdge(client, {
        type: 'IS_IDENTITY_OF',
        fromUuid: identityUuid,
        toUuid: clusterUuid,
      });

      const clusterAuthSubject = await this.readClusterAuthSubject(
        client,
        clusterUuid,
      );
      await client.query('COMMIT');
      return {
        channelIdentityNodeId: identityExtId,
        userNodeId: userNodeId(clusterIdariaUserId),
        idariaUserId: clusterIdariaUserId,
        isNewIdentity: true,
        isNewCluster,
        ...clusterAuthSubject,
      };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * ADR-0225 — see {@link KnowledgeGraph.linkChannelIdentity}. One
   * transaction: the identity row is locked, its IS_IDENTITY_OF edges are
   * replaced by one to the target (or a fresh) cluster, and the link props
   * are written or removed.
   */
  async linkChannelIdentity(input: ChannelIdentityLinkInput): Promise<ChannelIdentityLinkResult> {
    const identityExtId = channelIdentityNodeId(input.channelKind, input.channelUserId);
    const now = new Date().toISOString();
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const found = await client.query<{
        identity_uuid: string;
        properties: Record<string, unknown>;
        previous_idaria_user_id: string | null;
      }>(
        `SELECT ci.id AS identity_uuid, ci.properties,
                (SELECT u.properties->>'idariaUserId'
                   FROM graph_edges e
                   JOIN graph_nodes u ON u.id = e.to_node AND u.type = 'User'
                  WHERE e.from_node = ci.id AND e.type = 'IS_IDENTITY_OF'
                  LIMIT 1) AS previous_idaria_user_id
           FROM graph_nodes ci
          WHERE ci.tenant_id = $1 AND ci.external_id = $2 AND ci.type = 'ChannelIdentity'
          FOR UPDATE`,
        [this.tenantId, identityExtId],
      );
      const identity = found.rows[0];
      const previous = identity?.previous_idaria_user_id
        ? { previousIdariaUserId: identity.previous_idaria_user_id }
        : {};
      const dropLink = new Set<string>(CHANNEL_IDENTITY_LINK_PROPS);
      const keptProps = identity
        ? Object.fromEntries(Object.entries(identity.properties).filter(([k]) => !dropLink.has(k)))
        : undefined;

      let clusterUuid: string;
      let idariaUserId: string;
      let identityProps: Record<string, unknown>;
      if (input.target === null) {
        if (
          !identity ||
          (typeof identity.properties['linkedUserId'] !== 'string' &&
            typeof identity.properties['linkedDirectoryPersonId'] !== 'string')
        ) {
          throw Object.assign(new Error('not_linked'), { code: 'not_linked' });
        }
        idariaUserId = randomUUID();
        const displayName = identity.properties['displayName'];
        clusterUuid = await this.upsertNode(client, {
          externalId: userNodeId(idariaUserId),
          type: 'User',
          scope: null,
          userId: idariaUserId,
          props: validateNodeProps('User', {
            idariaUserId,
            firstSeenAt: now,
            lastSeenAt: now,
            ...(typeof displayName === 'string' && displayName ? { displayName } : {}),
          }),
        });
        identityProps = validateNodeProps('ChannelIdentity', keptProps ?? {});
      } else {
        const cluster = await client.query<{ id: string }>(
          `SELECT id FROM graph_nodes WHERE tenant_id = $1 AND type = 'User' AND external_id = $2`,
          [this.tenantId, userNodeId(input.target.idariaUserId)],
        );
        const targetUuid = cluster.rows[0]?.id;
        if (!targetUuid) {
          throw Object.assign(new Error('user_not_found'), { code: 'user_not_found' });
        }
        clusterUuid = targetUuid;
        idariaUserId = input.target.idariaUserId;
        identityProps = validateNodeProps('ChannelIdentity', {
          ...(keptProps ?? {
            channelKind: input.channelKind,
            channelUserId: input.channelUserId,
            firstSeenAt: now,
            ...(input.displayName ? { displayName: input.displayName } : {}),
          }),
          lastSeenAt: now,
          ...linkTargetProps(input.target),
          linkedAt: now,
          ...(input.target.linkedBy ? { linkedBy: input.target.linkedBy } : {}),
        });
      }

      let identityUuid: string;
      if (identity) {
        identityUuid = identity.identity_uuid;
        // Replace, not merge: an unlink must drop the link props.
        await client.query(`UPDATE graph_nodes SET properties = $2::jsonb WHERE id = $1`, [
          identityUuid,
          JSON.stringify(identityProps),
        ]);
        await client.query(
          `DELETE FROM graph_edges WHERE from_node = $1 AND type = 'IS_IDENTITY_OF'`,
          [identityUuid],
        );
      } else {
        identityUuid = await this.upsertNode(client, {
          externalId: identityExtId,
          type: 'ChannelIdentity',
          scope: null,
          userId: null,
          props: identityProps,
        });
      }
      await this.upsertEdge(client, {
        type: 'IS_IDENTITY_OF',
        fromUuid: identityUuid,
        toUuid: clusterUuid,
      });
      await client.query('COMMIT');
      return { channelIdentityNodeId: identityExtId, idariaUserId, ...previous };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * The IdP subject of the cluster's most recently seen authenticating
   * identity — issue #568. See the in-memory twin for why the pick is
   * deterministic-but-single and why the ambiguous case fails closed.
   *
   * Read INSIDE the caller's transaction so the subject reflects the writes
   * this same call just made (the backfill on the fast path in particular);
   * reading it after COMMIT on a fresh connection would race.
   */
  private async readClusterAuthSubject(
    client: PoolClient,
    clusterUuid: string,
  ): Promise<Pick<ResolveOrCreateChannelIdentityResult, 'clusterAuthSubject'>> {
    const res = await client.query<{
      auth_provider: string;
      auth_provider_user_id: string;
    }>(
      `SELECT
         ci.properties->>'authProvider'       AS auth_provider,
         ci.properties->>'authProviderUserId' AS auth_provider_user_id
       FROM graph_nodes ci
       JOIN graph_edges e ON e.from_node = ci.id AND e.type = 'IS_IDENTITY_OF'
       WHERE e.to_node = $1
         AND ci.tenant_id = $2
         AND ci.type = 'ChannelIdentity'
         AND ci.properties->>'authProvider' IS NOT NULL
         AND ci.properties->>'authProviderUserId' IS NOT NULL
       ORDER BY ci.properties->>'lastSeenAt' DESC, ci.external_id ASC
       LIMIT 1`,
      [clusterUuid, this.tenantId],
    );
    const row = res.rows[0];
    if (!row) return {};
    return {
      clusterAuthSubject: {
        provider: row.auth_provider,
        providerUserId: row.auth_provider_user_id,
      },
    };
  }

  async createMemorableKnowledge(
    input: MemorableKnowledgeIngest,
  ): Promise<MemorableKnowledgeIngestResult> {
    const memorableUuid = randomUUID();
    const mkExtId = memorableKnowledgeNodeId(memorableUuid);
    const now = new Date().toISOString();

    const client = await this.pool.connect();
    let skippedInvolved = 0;
    let skippedRequired = 0;
    let skippedDerivedFrom = 0;
    try {
      await client.query('BEGIN');

      // DERIVED_FROM targets — Turn nodes only, resolved before the MK is
      // written so their shield flag can be stamped on it (#2278).
      const derivedTurns: { id: string; unprotected: boolean }[] = [];
      for (const turnExtId of input.derivedFromTurnIds ?? []) {
        const row = await client.query<{ id: string; unprotected: boolean }>(
          `SELECT id,
                  COALESCE((properties->>'unprotected')::boolean, FALSE) AS unprotected
           FROM graph_nodes
           WHERE tenant_id = $1 AND external_id = $2 AND type = 'Turn'
           LIMIT 1`,
          [this.tenantId, turnExtId],
        );
        const hit = row.rows[0];
        if (!hit) {
          skippedDerivedFrom++;
          continue;
        }
        derivedTurns.push(hit);
      }
      // #2278 — a MK derived from an unprotected Turn is stamped itself. The
      // DERIVED_FROM edge alone marked it before, and the edge goes when the
      // Turn is deleted (user purge, history purge): the MK then reached
      // shielded turns with values no shield masked.
      const unprotected =
        input.unprotected === true || derivedTurns.some((t) => t.unprotected);

      const initialOwners = input.aclOwners ?? [];
      const props = validateNodeProps('MemorableKnowledge', {
        kind: input.kind,
        summary: input.summary,
        ...(input.rationale ? { rationale: input.rationale } : {}),
        ...(input.significance !== undefined
          ? { significance: input.significance }
          : {}),
        // Per-orchestrator isolation: stamp the producing Agent so recall can
        // default-isolate by origin (team/public visibility still shares).
        ...(input.originAgent ? { origin_agent: input.originAgent } : {}),
        // #1536 — holds values no shield masked; recall under a shield skips it.
        ...(unprotected ? { unprotected: true } : {}),
        acl_owners: initialOwners,
        created_at: now,
        created_by: input.createdBy,
      });
      const mkUuid = await this.upsertNode(client, {
        externalId: mkExtId,
        type: 'MemorableKnowledge',
        scope: null,
        userId: null,
        props,
        // #1823 (ADR-0183) — a new MK is private unless the caller shares it
        // on purpose (durable rules pass `team`). Before, an omitted value fell
        // to the column default `team`, and recall's team branch handed every
        // saved, promoted or MCP-ingested entry to every account and agent.
        visibility: input.visibility ?? 'private',
        // Durable-curation marker → top-level `manually_authored` column.
        // Set by the durable-promotion pipeline; defaults to false otherwise.
        ...(input.manuallyAuthored !== undefined
          ? { manuallyAuthored: input.manuallyAuthored }
          : {}),
      });

      // INVOLVED edges — resolve idariaUserId → user-cluster external_id
      // → uuid. Missing clusters are skipped + counted.
      for (const idariaUserId of input.involvedIdariaUserIds ?? []) {
        const userUuid = await this.findUuidByExternalId(
          client,
          userNodeId(idariaUserId),
        );
        if (!userUuid) {
          skippedInvolved++;
          continue;
        }
        await this.upsertEdge(client, {
          type: 'INVOLVED',
          fromUuid: mkUuid,
          toUuid: userUuid,
        });
      }

      // REQUIRES edges — target node must be an Entity (OdooEntity /
      // ConfluencePage / PluginEntity). Other types or missing nodes
      // skip + count.
      for (const entityExtId of input.requiredEntityIds ?? []) {
        const row = await client.query<{ id: string; type: string }>(
          `SELECT id, type FROM graph_nodes
           WHERE tenant_id = $1 AND external_id = $2 LIMIT 1`,
          [this.tenantId, entityExtId],
        );
        const hit = row.rows[0];
        if (
          !hit ||
          (hit.type !== 'OdooEntity' &&
            hit.type !== 'ConfluencePage' &&
            hit.type !== 'PluginEntity')
        ) {
          skippedRequired++;
          continue;
        }
        await this.upsertEdge(client, {
          type: 'REQUIRES',
          fromUuid: mkUuid,
          toUuid: hit.id,
        });
      }

      for (const turn of derivedTurns) {
        await this.upsertEdge(client, {
          type: 'DERIVED_FROM',
          fromUuid: mkUuid,
          toUuid: turn.id,
        });
      }

      // Slice 6.5 — atomically persist Palaia-Excerpts as their own
      // PalaiaExcerpt nodes + EXCERPT_OF edges. Throws on hard-cap
      // violation BEFORE COMMIT so callers get a typed error and the
      // MK row is never half-persisted with bad excerpts.
      if (input.palaiaExcerpts && input.palaiaExcerpts.texts.length > 0) {
        await this.writeExcerpts(
          client,
          mkUuid,
          input.palaiaExcerpts,
          now,
        );
      }

      // Slice 3 — audit-log the create with the initial-owner snapshot.
      // We log unconditionally (even empty owners) so every MK has a
      // create-row; downstream tooling can rely on `audit.length >= 1`.
      const auditActor =
        input.actorIdariaUserId ??
        initialOwners[0] ??
        '00000000-0000-0000-0000-000000000000';
      await this.writeAclAudit(client, {
        memoryExternalId: mkExtId,
        actorIdariaUserId: auditActor,
        actorChannelIdentityId: input.createdBy,
        action: 'create',
        beforeOwners: [],
        afterOwners: initialOwners,
      });

      await client.query('COMMIT');

      // Slice 7 — fire-and-forget embedding for the MK + each excerpt.
      // Runs OUTSIDE the create-transaction so a slow Ollama doesn't
      // delay the API response. Failures are logged and the
      // backfill-sweep will retry. Detached on purpose: we don't
      // await the promise so the caller's response goes back instantly.
      const mkText = `${input.summary}\n\n${input.rationale ?? ''}`.trim();
      void this.embedAndStoreNode(mkExtId, mkText);
      if (input.palaiaExcerpts && input.palaiaExcerpts.texts.length > 0) {
        const lookup = await this.pool.query<{ external_id: string; properties: { text: string } }>(
          `SELECT ex.external_id, ex.properties
           FROM graph_nodes ex
           JOIN graph_edges e ON e.from_node = ex.id AND e.type = 'EXCERPT_OF'
           JOIN graph_nodes mk ON mk.id = e.to_node
           WHERE ex.tenant_id = $1
             AND ex.type = 'PalaiaExcerpt'
             AND mk.external_id = $2`,
          [this.tenantId, mkExtId],
        );
        for (const row of lookup.rows) {
          void this.embedAndStoreNode(row.external_id, row.properties.text);
        }
      }

      return {
        memorableKnowledgeNodeId: mkExtId,
        skippedInvolved,
        skippedRequired,
        skippedDerivedFrom,
      };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async getMemorableKnowledge(
    memorableKnowledgeNodeId: string,
    viewerIdariaUserId?: string,
  ): Promise<GraphNode | null> {
    const result = await this.pool.query<NodeRow>(
      `SELECT ${NODE_COLUMNS}
       FROM graph_nodes
       WHERE tenant_id = $1
         AND external_id = $2
         AND type = 'MemorableKnowledge'
         AND (
           $3::text IS NULL
           OR properties->'acl_owners' @> jsonb_build_array($3::text)
         )
       LIMIT 1`,
      [this.tenantId, memorableKnowledgeNodeId, viewerIdariaUserId ?? null],
    );
    const row = result.rows[0];
    return row ? rowToNode(row) : null;
  }

  async listMemorableKnowledgeFor(
    idariaUserId: string,
    opts: ListMemorableKnowledgeOptions = {},
  ): Promise<GraphNode[]> {
    const limit = Math.max(1, Math.min(opts.limit ?? 50, 500));
    const offset = Math.max(0, Math.floor(opts.offset ?? 0));
    const userExtId = userNodeId(idariaUserId);
    // INVOLVED edges go MK → User; "memory I'm involved in" = inbound.
    // Slice 3 — additionally gate by `acl_owners @> [idariaUserId]`
    // so the caller only sees MKs they are authorised to read. Empty
    // `acl_owners` always fails the @> check → admin-only invisible.
    const rows = await this.pool.query<NodeRow>(
      `SELECT ${NODE_COLUMNS.split(', ').map((c) => `mk.${c}`).join(', ')}
       FROM graph_nodes user_node
       JOIN graph_edges e ON e.to_node = user_node.id AND e.type = 'INVOLVED'
       JOIN graph_nodes mk ON mk.id = e.from_node AND mk.type = 'MemorableKnowledge'
       WHERE user_node.tenant_id = $1
         AND user_node.external_id = $2
         AND user_node.type = 'User'
         AND mk.properties->'acl_owners' @> jsonb_build_array($3::text)
         AND ($4::text IS NULL OR mk.properties->>'kind' = $4)
       ORDER BY mk.created_at DESC, mk.id DESC
       LIMIT $5 OFFSET $6`,
      [this.tenantId, userExtId, idariaUserId, opts.kind ?? null, limit, offset],
    );
    return rows.rows.map(rowToNode);
  }

  // ─── Slice 3 — ACL mutations + audit ──────────────────────────────────

  private async writeAclAudit(
    client: PoolClient,
    entry: {
      memoryExternalId: string;
      actorIdariaUserId: string;
      actorChannelIdentityId?: string;
      action: AclAction;
      beforeOwners: string[];
      afterOwners: string[] | null;
      reason?: string;
    },
  ): Promise<void> {
    await client.query(
      `INSERT INTO memory_acl_audit
         (tenant_id, memory_external_id, actor_idaria_user_id,
          actor_channel_identity_id, action, before_owners, after_owners,
          reason)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8)`,
      [
        this.tenantId,
        entry.memoryExternalId,
        entry.actorIdariaUserId,
        entry.actorChannelIdentityId ?? null,
        entry.action,
        JSON.stringify(entry.beforeOwners),
        entry.afterOwners === null ? null : JSON.stringify(entry.afterOwners),
        entry.reason ?? null,
      ],
    );
  }

  private async loadOwnersOrThrow(
    client: PoolClient,
    mkExternalId: string,
  ): Promise<{ uuid: string; owners: string[] }> {
    const row = await client.query<{ id: string; owners: unknown }>(
      `SELECT id, properties->'acl_owners' AS owners
       FROM graph_nodes
       WHERE tenant_id = $1 AND external_id = $2 AND type = 'MemorableKnowledge'
       LIMIT 1
       FOR UPDATE`,
      [this.tenantId, mkExternalId],
    );
    const hit = row.rows[0];
    if (!hit) {
      throw Object.assign(new Error('memory_not_found'), {
        code: 'memory_not_found',
      });
    }
    const owners = Array.isArray(hit.owners) ? (hit.owners as string[]) : [];
    return { uuid: hit.id, owners };
  }

  /** ADR-0190 — `keeper_missing` when the entry a resolution keeps is gone. */
  private async assertKeeperExists(mkExternalId: string): Promise<void> {
    const row = await this.pool.query(
      `SELECT 1 FROM graph_nodes
        WHERE tenant_id = $1 AND external_id = $2 AND type = 'MemorableKnowledge'
        LIMIT 1`,
      [this.tenantId, mkExternalId],
    );
    if (row.rows.length === 0) {
      throw Object.assign(new Error('keeper_missing'), {
        code: 'keeper_missing',
      });
    }
  }

  private assertActorIsOwner(
    owners: string[],
    actorIdariaUserId: string,
  ): void {
    if (!owners.includes(actorIdariaUserId)) {
      throw Object.assign(new Error('not_an_owner'), { code: 'not_an_owner' });
    }
  }

  async addOwner(
    memorableKnowledgeNodeId: string,
    idariaUserIdToAdd: string,
    actor: AclMutationOptions,
  ): Promise<string[]> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const { uuid, owners } = await this.loadOwnersOrThrow(
        client,
        memorableKnowledgeNodeId,
      );
      this.assertActorIsOwner(owners, actor.actorIdariaUserId);
      // #1821 — an owner is a real user, and lands in their `/memories`
      // list, which needs the INVOLVED edge as well as `acl_owners`.
      const userUuid = await this.findUuidByExternalId(client, userNodeId(idariaUserIdToAdd));
      if (!userUuid) {
        throw Object.assign(new Error('user_not_found'), { code: 'user_not_found' });
      }
      await this.upsertEdge(client, { type: 'INVOLVED', fromUuid: uuid, toUuid: userUuid });
      const next = owners.includes(idariaUserIdToAdd)
        ? owners
        : [...owners, idariaUserIdToAdd];
      await client.query(
        `UPDATE graph_nodes
           SET properties = jsonb_set(properties, '{acl_owners}', $2::jsonb, true)
         WHERE id = $1`,
        [uuid, JSON.stringify(next)],
      );
      await this.writeAclAudit(client, {
        memoryExternalId: memorableKnowledgeNodeId,
        actorIdariaUserId: actor.actorIdariaUserId,
        ...(actor.actorChannelIdentityId
          ? { actorChannelIdentityId: actor.actorChannelIdentityId }
          : {}),
        action: 'expand',
        beforeOwners: owners,
        afterOwners: next,
        ...(actor.reason ? { reason: actor.reason } : {}),
      });
      await client.query('COMMIT');
      return next;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async removeOwner(
    memorableKnowledgeNodeId: string,
    idariaUserIdToRemove: string,
    actor: AclMutationOptions,
  ): Promise<string[]> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const { uuid, owners } = await this.loadOwnersOrThrow(
        client,
        memorableKnowledgeNodeId,
      );
      this.assertActorIsOwner(owners, actor.actorIdariaUserId);
      const next = owners.filter((id) => id !== idariaUserIdToRemove);
      if (owners.includes(idariaUserIdToRemove) && next.length === 0) {
        throw Object.assign(new Error('cannot_remove_last_owner'), {
          code: 'cannot_remove_last_owner',
        });
      }
      // #1821 — symmetric to addOwner: the entry leaves the removed user's list.
      await client.query(
        `DELETE FROM graph_edges
          WHERE tenant_id = $1 AND type = 'INVOLVED' AND from_node = $2
            AND to_node = (SELECT id FROM graph_nodes
                            WHERE tenant_id = $1 AND external_id = $3 AND type = 'User')`,
        [this.tenantId, uuid, userNodeId(idariaUserIdToRemove)],
      );
      await client.query(
        `UPDATE graph_nodes
           SET properties = jsonb_set(properties, '{acl_owners}', $2::jsonb, true)
         WHERE id = $1`,
        [uuid, JSON.stringify(next)],
      );
      await this.writeAclAudit(client, {
        memoryExternalId: memorableKnowledgeNodeId,
        actorIdariaUserId: actor.actorIdariaUserId,
        ...(actor.actorChannelIdentityId
          ? { actorChannelIdentityId: actor.actorChannelIdentityId }
          : {}),
        action: 'shrink',
        beforeOwners: owners,
        afterOwners: next,
        ...(actor.reason ? { reason: actor.reason } : {}),
      });
      await client.query('COMMIT');
      return next;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async deleteMemory(
    memorableKnowledgeNodeId: string,
    actor: AclMutationOptions,
  ): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const { uuid, owners } = await this.loadOwnersOrThrow(
        client,
        memorableKnowledgeNodeId,
      );
      this.assertActorIsOwner(owners, actor.actorIdariaUserId);
      // Audit BEFORE delete so the row references a still-existing
      // memory (even though there's no FK).
      await this.writeAclAudit(client, {
        memoryExternalId: memorableKnowledgeNodeId,
        ...auditActorOf(actor),
        action: 'delete',
        beforeOwners: owners,
        afterOwners: null,
        ...(actor.reason ? { reason: actor.reason } : {}),
      });
      await this.deleteMemoryNode(
        client,
        uuid,
        memorableKnowledgeNodeId,
        resolvedByOf(actor),
      );
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * One MK node and its excerpts, inside the caller's transaction. Every
   * deletion follows ADR-0190: the source turns are retired and the open
   * pairs that involve the entry are closed before the node goes.
   */
  private async deleteMemoryNode(
    client: PoolClient,
    uuid: string,
    externalId: string,
    resolvedBy: string | null,
  ): Promise<void> {
    // ADR-0190 — the source turns keep a mark, so auto and bulk promotion
    // do not mint the deleted (discarded, merged-away) entry again from
    // them. The DERIVED_FROM edges go with the node below.
    await client.query(
      `UPDATE graph_nodes
          SET properties = properties || jsonb_build_object(
                '${PROMOTION_RETIRED_PROP}',
                jsonb_build_object('at', $3::text, 'reason', 'memory_deleted'))
        WHERE tenant_id = $1
          AND type = 'Turn'
          AND id IN (
            SELECT to_node FROM graph_edges
             WHERE tenant_id = $1 AND from_node = $2 AND type = 'DERIVED_FROM'
          )`,
      [this.tenantId, uuid, new Date().toISOString()],
    );
    // ADR-0190 (#1862) — open contradictions and duplicate candidates that
    // involve this entry, or one of its excerpts, lose their subject. Close
    // them as dismissed with the reason, so the operator is not offered to
    // delete the other side as the "loser" of a pair that no longer exists.
    // A resolution that deletes this entry overwrites its own pair after.
    await client.query(
      `UPDATE graph_nodes
          SET properties = properties || jsonb_build_object(
                'status', 'dismissed',
                'resolved_at', $3::text,
                'resolved_by', $4::text,
                'closed_reason', 'memory_deleted',
                'closed_memory', $5::text)
        WHERE tenant_id = $1
          AND properties->>'status' = 'open'
          AND (
            (type IN ('Inconsistency', 'MergeCandidate')
              AND properties->'mk_pair' @> jsonb_build_array($5::text))
            OR (type = 'ExcerptMergeCandidate'
              AND EXISTS (
                SELECT 1 FROM graph_edges xe
                  JOIN graph_nodes x ON x.id = xe.from_node
                 WHERE xe.tenant_id = $1
                   AND xe.to_node = $2
                   AND xe.type = 'EXCERPT_OF'
                   AND graph_nodes.properties->'excerpt_pair' @> jsonb_build_array(x.external_id)
              ))
          )`,
      [
        this.tenantId,
        uuid,
        new Date().toISOString(),
        resolvedBy,
        externalId,
      ],
    );
    // Slice 6.5 — cascade-delete the PalaiaExcerpt nodes attached
    // to this MK. The EXCERPT_OF edges are auto-cleaned by graph_edges
    // FK CASCADE on either side, but the Excerpt nodes themselves are
    // standalone graph_nodes rows and would orphan if not removed.
    await client.query(
      `DELETE FROM graph_nodes
       WHERE tenant_id = $1
         AND type = 'PalaiaExcerpt'
         AND id IN (
           SELECT from_node FROM graph_edges
           WHERE tenant_id = $1
             AND to_node = $2
             AND type = 'EXCERPT_OF'
         )`,
      [this.tenantId, uuid],
    );
    // CASCADE on graph_edges FK removes inbound/outbound edges.
    await client.query(`DELETE FROM graph_nodes WHERE id = $1`, [uuid]);
  }

  async listOwnerlessMemorableKnowledge(
    opts: ListOwnerlessMemorableKnowledgeOptions = {},
  ): Promise<GraphNode[]> {
    const limit = Math.max(1, Math.min(opts.limit ?? 100, 500));
    const rows = await this.pool.query<NodeRow>(
      `SELECT ${NODE_COLUMNS}
       FROM graph_nodes
       WHERE tenant_id = $1
         AND type = 'MemorableKnowledge'
         AND jsonb_array_length(COALESCE(properties->'acl_owners', '[]'::jsonb)) = 0
       ORDER BY created_at DESC
       LIMIT $2`,
      [this.tenantId, limit],
    );
    return rows.rows.map(rowToNode);
  }

  async deleteOwnerlessMemory(
    memorableKnowledgeNodeId: string,
    actor: AclMutationOptions,
  ): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const { uuid, owners } = await this.loadOwnersOrThrow(
        client,
        memorableKnowledgeNodeId,
      );
      if (owners.length > 0) {
        throw Object.assign(new Error('has_owners'), { code: 'has_owners' });
      }
      await this.writeAclAudit(client, {
        memoryExternalId: memorableKnowledgeNodeId,
        actorIdariaUserId: actor.actorIdariaUserId,
        ...(actor.actorChannelIdentityId
          ? { actorChannelIdentityId: actor.actorChannelIdentityId }
          : {}),
        action: 'delete',
        beforeOwners: [],
        afterOwners: null,
        ...(actor.reason ? { reason: actor.reason } : {}),
      });
      await this.deleteMemoryNode(
        client,
        uuid,
        memorableKnowledgeNodeId,
        resolvedByOf(actor),
      );
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Build the shared `WHERE` predicate + bound params for the Danger-Zone
   * purge/count queries. `$1` is always `this.tenantId`. `originAgent` and
   * `aclOwner` append `$2`/`$N` AND-clauses. The filter is pinned to this
   * instance's tenant — a mismatching `filter.tenantId` is rejected so an
   * admin caller cannot accidentally purge a tenant the graph is not bound to.
   */
  private buildMemorableKnowledgePurgeWhere(filter: MemorableKnowledgePurgeFilter): {
    where: string;
    params: unknown[];
  } {
    if (filter.tenantId !== this.tenantId) {
      throw Object.assign(
        new Error('tenant_mismatch'),
        { code: 'tenant_mismatch' },
      );
    }
    const params: unknown[] = [this.tenantId];
    let where = `tenant_id = $1 AND type = 'MemorableKnowledge'`;
    if (filter.originAgent !== undefined) {
      params.push(filter.originAgent);
      where += ` AND properties->>'origin_agent' = $${params.length}`;
    }
    if (filter.aclOwner !== undefined) {
      // #2279 — any id of the person: Teams auto-promotion owns a memory by
      // the AAD object id, not the idaria user id.
      params.push(filter.aclOwner);
      where += ` AND properties->'acl_owners' ?| ARRAY(${personIdsSql('$1', `$${params.length}`)})`;
    }
    return { where, params };
  }

  /**
   * #1842 — the two halves of a purge selection. Without `aclOwner` every
   * selected entry is deleted. With it, an entry that has another owner is
   * de-owned instead (`deownWhere`), and only the entries the person owns
   * alone are deleted (`deleteWhere`).
   */
  private memorableKnowledgePurgeSets(filter: MemorableKnowledgePurgeFilter): {
    deleteWhere: string;
    deownWhere: string | null;
    params: unknown[];
  } {
    const { where, params } = this.buildMemorableKnowledgePurgeWhere(filter);
    if (filter.aclOwner === undefined) return { deleteWhere: where, deownWhere: null, params };
    params.push(filter.aclOwner);
    const otherOwner = `EXISTS (
      SELECT 1 FROM jsonb_array_elements_text(COALESCE(properties->'acl_owners', '[]'::jsonb)) o
       WHERE o NOT IN (${personIdsSql('$1', `$${String(params.length)}`)}))`;
    return {
      deleteWhere: `${where} AND NOT ${otherOwner}`,
      deownWhere: `${where} AND ${otherOwner}`,
      params,
    };
  }

  async countMemorableKnowledge(
    filter: MemorableKnowledgePurgeFilter,
  ): Promise<MemorableKnowledgeCount> {
    const { deleteWhere, deownWhere, params } = this.memorableKnowledgePurgeSets(filter);
    const res = await this.pool.query<{ count: string; deowned: string; excerpts: string }>(
      `SELECT
         (SELECT COUNT(*) FROM graph_nodes WHERE ${deleteWhere})::text AS count,
         (SELECT COUNT(*) FROM graph_nodes WHERE ${deownWhere ?? 'false'})::text AS deowned,
         (SELECT COUNT(DISTINCT e.from_node) FROM graph_edges e
           WHERE e.tenant_id = $1 AND e.type = 'EXCERPT_OF'
             AND e.to_node IN (SELECT id FROM graph_nodes WHERE ${deleteWhere}))::text AS excerpts`,
      params,
    );
    const row = res.rows[0];
    return {
      count: Number(row?.count ?? '0'),
      deowned: Number(row?.deowned ?? '0'),
      excerpts: Number(row?.excerpts ?? '0'),
    };
  }

  async purgeMemorableKnowledge(
    filter: MemorableKnowledgePurgeFilter,
  ): Promise<MemorableKnowledgePurgeResult> {
    const { deleteWhere, deownWhere, params } = this.memorableKnowledgePurgeSets(filter);
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const deownedNodes = deownWhere
        ? await this.deownForPurge(client, deownWhere, params, filter)
        : 0;
      // Resolve the internal uuids of the MK rows in scope first; both the
      // excerpt cascade and the edge sweep key off these.
      const uuidRows = await client.query<{ id: string }>(
        `SELECT id FROM graph_nodes WHERE ${deleteWhere}`,
        params,
      );
      const uuids = uuidRows.rows.map((r) => r.id);
      if (uuids.length === 0) {
        await client.query('COMMIT');
        return { deletedNodes: 0, deownedNodes, deletedExcerpts: 0 };
      }
      // Cascade-delete attached PalaiaExcerpt nodes (mirrors deleteMemory):
      // their EXCERPT_OF edges FK-cascade, but the Excerpt rows are
      // standalone and would orphan otherwise.
      const excerpts = await client.query(
        `DELETE FROM graph_nodes
         WHERE tenant_id = $1
           AND type = 'PalaiaExcerpt'
           AND id IN (
             SELECT from_node FROM graph_edges
             WHERE tenant_id = $1
               AND type = 'EXCERPT_OF'
               AND to_node = ANY($2::uuid[])
           )`,
        [this.tenantId, uuids],
      );
      // Explicitly remove all incident edges (graph_edges FK CASCADEs on
      // graph_nodes delete, but we delete both halves in-transaction to be
      // robust against schemas without the cascade and to make the intent
      // obvious).
      await client.query(
        `DELETE FROM graph_edges
         WHERE tenant_id = $1
           AND (from_node = ANY($2::uuid[]) OR to_node = ANY($2::uuid[]))`,
        [this.tenantId, uuids],
      );
      const deleted = await client.query(
        `DELETE FROM graph_nodes WHERE id = ANY($1::uuid[])`,
        [uuids],
      );
      await client.query('COMMIT');
      return {
        deletedNodes: deleted.rowCount ?? 0,
        deownedNodes,
        deletedExcerpts: excerpts.rowCount ?? 0,
      };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  /** #1842 — drop `filter.aclOwner` (every id of the person, #2279) from
   *  every shared entry, one audit row each. */
  private async deownForPurge(
    client: PoolClient,
    deownWhere: string,
    params: unknown[],
    filter: MemorableKnowledgePurgeFilter,
  ): Promise<number> {
    const owner = filter.aclOwner;
    if (owner === undefined) return 0;
    const personIds = new Set(
      (
        await client.query<{ id: string }>(personIdsSql('$1', '$2'), [this.tenantId, owner])
      ).rows.map((r) => r.id),
    );
    const rows = await client.query<{ id: string; external_id: string; owners: unknown }>(
      `SELECT id, external_id, properties->'acl_owners' AS owners FROM graph_nodes WHERE ${deownWhere}`,
      params,
    );
    for (const row of rows.rows) {
      const before = Array.isArray(row.owners) ? (row.owners as string[]) : [];
      const after = before.filter((id) => !personIds.has(id));
      // ADR-0181 — like removeOwner: the entry leaves the person's list too.
      await client.query(
        `DELETE FROM graph_edges
          WHERE tenant_id = $1 AND type = 'INVOLVED' AND from_node = $2
            AND to_node = (SELECT id FROM graph_nodes
                            WHERE tenant_id = $1 AND external_id = $3 AND type = 'User')`,
        [this.tenantId, row.id, userNodeId(owner)],
      );
      await client.query(
        `UPDATE graph_nodes
            SET properties = jsonb_set(properties, '{acl_owners}', $2::jsonb, true)
          WHERE id = $1`,
        [row.id, JSON.stringify(after)],
      );
      await this.writeAclAudit(client, {
        memoryExternalId: row.external_id,
        actorIdariaUserId: filter.actorIdariaUserId ?? SYSTEM_ACTOR_IDARIA_USER_ID,
        action: 'shrink',
        beforeOwners: before,
        afterOwners: after,
        reason: 'memory purge, user axis',
      });
    }
    return rows.rows.length;
  }

  async findIdariaUserIdByChannelIdentity(
    channelKind: ChannelKind,
    channelUserId: string,
  ): Promise<string | null> {
    const res = await this.pool.query<{ idaria_user_id: string | null }>(
      `SELECT u.properties->>'idariaUserId' AS idaria_user_id
         FROM graph_nodes ci
         JOIN graph_edges e ON e.from_node = ci.id AND e.type = 'IS_IDENTITY_OF'
         JOIN graph_nodes u ON u.id = e.to_node AND u.type = 'User'
        WHERE ci.tenant_id = $1
          AND ci.type = 'ChannelIdentity'
          AND ci.external_id = $2
        LIMIT 1`,
      [this.tenantId, channelIdentityNodeId(channelKind, channelUserId)],
    );
    return res.rows[0]?.idaria_user_id ?? null;
  }

  /** The `User` cluster root and its `ChannelIdentity` nodes (#1843). */
  private readonly userIdentitySelection = `
    WITH cluster AS (
      SELECT id FROM graph_nodes
       WHERE tenant_id = $1 AND type = 'User' AND external_id = $2
    ),
    selection AS (
      SELECT id FROM cluster
      UNION
      SELECT ci.id FROM graph_nodes ci
        JOIN graph_edges e ON e.from_node = ci.id AND e.type = 'IS_IDENTITY_OF'
       WHERE ci.tenant_id = $1 AND ci.type = 'ChannelIdentity'
         AND e.to_node IN (SELECT id FROM cluster)
    )`;

  async countUserIdentity(idariaUserId: string): Promise<{ count: number }> {
    const res = await this.pool.query<{ count: string }>(
      `${this.userIdentitySelection} SELECT COUNT(*)::text AS count FROM selection`,
      [this.tenantId, userNodeId(idariaUserId)],
    );
    return { count: Number(res.rows[0]?.count ?? '0') };
  }

  async listUserChannelIdentities(idariaUserId: string): Promise<readonly UserChannelIdentity[]> {
    const res = await this.pool.query<{ external_id: string }>(
      `SELECT ci.external_id
         FROM graph_nodes u
         JOIN graph_edges e ON e.to_node = u.id AND e.type = 'IS_IDENTITY_OF'
         JOIN graph_nodes ci ON ci.id = e.from_node AND ci.type = 'ChannelIdentity'
        WHERE u.tenant_id = $1 AND u.type = 'User' AND u.external_id = $2
          AND ci.tenant_id = $1
        ORDER BY ci.external_id`,
      [this.tenantId, userNodeId(idariaUserId)],
    );
    return res.rows
      .map((r) => parseChannelIdentityNodeId(r.external_id))
      .filter((v): v is UserChannelIdentity => v !== null);
  }

  async purgeUserIdentity(idariaUserId: string): Promise<{ deletedNodes: number }> {
    // graph_edges FK-cascades on node delete.
    const res = await this.pool.query(
      `${this.userIdentitySelection}
       DELETE FROM graph_nodes WHERE id IN (SELECT id FROM selection)`,
      [this.tenantId, userNodeId(idariaUserId)],
    );
    return { deletedNodes: res.rowCount ?? 0 };
  }

  /**
   * #1334 — the ONE selection both {@link countConversationHistory} and
   * {@link purgeConversationHistory} run, as a CTE ending in `selection(id)`.
   * Sharing the text is what makes the preview count the number the purge
   * deletes. Params: `$1` tenant, `$2` agent scope prefix (nullable), `$3`
   * user id (nullable), `$4` the directly-selected node types.
   *
   *   - `user_ids` — the idaria user id plus the AAD object ids of its channel
   *                  identities: a Teams Turn / Session stores the AAD id in
   *                  user_id, its Run the idaria id
   *   - `roots`    — conversation nodes of the matching scope / user; a Turn
   *                  also matches by its BELONGS_TO edge to the user cluster
   *   - `steps`    — PlanSteps of a selected Plan (a step may carry no user)
   *   - `facts`    — Facts derived ONLY from selected Turns; a Fact that a
   *                  surviving Turn also produced stays
   *   - `sessions` — a Session goes once none of its Turns survive; on the
   *                  user axis only a Session that user had a part in
   */
  private conversationHistorySelection(filter: ConversationHistoryPurgeFilter): {
    cte: string;
    params: unknown[];
  } {
    if (filter.tenantId !== this.tenantId) {
      throw Object.assign(new Error('tenant_mismatch'), { code: 'tenant_mismatch' });
    }
    // #1753 (ADR-0323) — $5: unqualified conversation keys; a node matches
    // its bare key or `<any agent>::<key>` (keys hold no ':').
    const scopeMatches = (alias: string): string =>
      `($2::text IS NULL
         OR left(${alias}.scope, length($2)) = $2
         OR ($2 = 'default::' AND ${alias}.scope NOT LIKE '%::%'))
       AND ($5::text[] IS NULL
         OR ${alias}.scope = ANY($5::text[])
         OR substring(${alias}.scope from '::([^:]*)$') = ANY($5::text[]))`;
    const cte = `
      WITH user_ids AS (${personIdsSql('$1', '$3')}),
      roots AS (
        SELECT n.id, n.type, n.external_id FROM graph_nodes n
         WHERE n.tenant_id = $1
           AND n.type = ANY($4::text[])
           AND ${scopeMatches('n')}
           AND ($3::text IS NULL
             OR n.user_id IN (SELECT id FROM user_ids)
             OR (n.type = 'Turn' AND EXISTS (
               SELECT 1 FROM graph_edges b
                 JOIN graph_nodes u ON u.id = b.to_node
                WHERE b.from_node = n.id AND b.type = 'BELONGS_TO'
                  AND u.type = 'User' AND u.external_id = 'user:' || $3)))
      ),
      root_turns AS (
        SELECT id, external_id FROM roots WHERE type = 'Turn'
      ),
      -- A Run, its invocations and tool calls carry user_id only when the
      -- run trace had one, and a Plan only when the planner passed it: reach
      -- them through their edges from the selected Turns as well, so a user
      -- purge never strands the trace of a turn it deleted.
      base AS (
        SELECT id FROM roots
        UNION
        SELECT e.to_node FROM graph_edges e
         WHERE e.tenant_id = $1 AND e.type = 'EXECUTED'
           AND e.from_node IN (SELECT id FROM roots WHERE type = 'Turn')
        UNION
        SELECT e.from_node FROM graph_edges e
         WHERE e.tenant_id = $1 AND e.type = 'PLAN_OF'
           AND e.to_node IN (SELECT id FROM roots WHERE type = 'Turn')
        UNION
        -- A Plan ingested before its Turn has no PLAN_OF edge, only the prop.
        SELECT p.id FROM graph_nodes p
         WHERE p.tenant_id = $1 AND p.type = 'Plan'
           AND p.properties->>'turnId' IN (SELECT external_id FROM root_turns)
      ),
      invocations AS (
        SELECT e.to_node AS id FROM graph_edges e
         WHERE e.tenant_id = $1 AND e.type = 'INVOKED_AGENT'
           AND e.from_node IN (SELECT id FROM base)
      ),
      calls AS (
        SELECT e.to_node AS id FROM graph_edges e
         WHERE e.tenant_id = $1 AND e.type = 'INVOKED_TOOL'
           AND (e.from_node IN (SELECT id FROM base)
             OR e.from_node IN (SELECT id FROM invocations))
      ),
      steps AS (
        SELECT e.from_node AS id
          FROM graph_edges e
          JOIN graph_nodes st ON st.id = e.from_node AND st.type = 'PlanStep'
         WHERE e.tenant_id = $1
           AND e.type = 'STEP_OF'
           AND e.to_node IN (SELECT id FROM base)
      ),
      -- A Fact's provenance is its DERIVED_FROM edge, or only its
      -- sourceTurnId prop when it was ingested before the Turn existed. It
      -- goes when every Turn it came from goes.
      facts AS (
        SELECT f.id FROM graph_nodes f
         WHERE f.tenant_id = $1 AND f.type = 'Fact'
           AND (EXISTS (
                  SELECT 1 FROM graph_edges e
                   WHERE e.from_node = f.id AND e.type = 'DERIVED_FROM'
                     AND e.to_node IN (SELECT id FROM root_turns))
                OR f.properties->>'sourceTurnId' IN (SELECT external_id FROM root_turns))
           AND NOT EXISTS (
             SELECT 1 FROM graph_edges o
              WHERE o.from_node = f.id
                AND o.type = 'DERIVED_FROM'
                AND o.to_node NOT IN (SELECT id FROM root_turns))
      ),
      sessions AS (
        SELECT s.id FROM graph_nodes s
         WHERE s.tenant_id = $1
           AND s.type = 'Session'
           AND ${scopeMatches('s')}
           AND ($3::text IS NULL
             OR s.user_id IN (SELECT id FROM user_ids)
             OR EXISTS (
               SELECT 1 FROM graph_edges e
                WHERE e.to_node = s.id
                  AND e.type = 'IN_SESSION'
                  AND e.from_node IN (SELECT id FROM roots)))
           AND NOT EXISTS (
             SELECT 1 FROM graph_edges e
              WHERE e.to_node = s.id
                AND e.type = 'IN_SESSION'
                AND e.from_node NOT IN (SELECT id FROM roots))
      ),
      selection AS (
        SELECT id FROM base
        UNION SELECT id FROM invocations
        UNION SELECT id FROM calls
        UNION SELECT id FROM steps
        UNION SELECT id FROM facts
        UNION SELECT id FROM sessions
      )`;
    return {
      cte,
      params: [
        this.tenantId,
        filter.agentSlug !== undefined ? agentScopePrefix(filter.agentSlug) : null,
        filter.userId ?? null,
        [...CONVERSATION_HISTORY_NODE_TYPES],
        filter.conversationScopes !== undefined ? [...filter.conversationScopes] : null,
      ],
    };
  }

  async countConversationHistory(
    filter: ConversationHistoryPurgeFilter,
  ): Promise<{ count: number }> {
    const { cte, params } = this.conversationHistorySelection(filter);
    const res = await this.pool.query<{ count: string }>(
      `${cte} SELECT COUNT(*)::text AS count FROM selection`,
      params,
    );
    return { count: Number(res.rows[0]?.count ?? '0') };
  }

  async purgeConversationHistory(
    filter: ConversationHistoryPurgeFilter,
  ): Promise<{ deletedNodes: number }> {
    const { cte, params } = this.conversationHistorySelection(filter);
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const rows = await client.query<{ id: string }>(
        `${cte} SELECT id FROM selection`,
        params,
      );
      const uuids = rows.rows.map((r) => r.id);
      if (uuids.length === 0) {
        await client.query('COMMIT');
        return { deletedNodes: 0 };
      }
      // Same belt-and-braces as purgeMemorableKnowledge: drop the incident
      // edges explicitly instead of relying on the FK cascade alone.
      await client.query(
        `DELETE FROM graph_edges
         WHERE tenant_id = $1
           AND (from_node = ANY($2::uuid[]) OR to_node = ANY($2::uuid[]))`,
        [this.tenantId, uuids],
      );
      const deleted = await client.query(
        `DELETE FROM graph_nodes WHERE id = ANY($1::uuid[])`,
        [uuids],
      );
      await client.query('COMMIT');
      return { deletedNodes: deleted.rowCount ?? 0 };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async updateMemorableKnowledge(
    memorableKnowledgeNodeId: string,
    patch: MemorableKnowledgeUpdate,
    actor: AclMutationOptions,
  ): Promise<GraphNode> {
    const hasField =
      patch.kind !== undefined ||
      patch.summary !== undefined ||
      patch.rationale !== undefined ||
      patch.significance !== undefined;
    if (!hasField) {
      throw Object.assign(new Error('empty_patch'), { code: 'empty_patch' });
    }
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const { uuid, owners } = await this.loadOwnersOrThrow(
        client,
        memorableKnowledgeNodeId,
      );
      this.assertActorIsOwner(owners, actor.actorIdariaUserId);

      const propsRow = await client.query<{
        properties: Record<string, unknown>;
      }>(`SELECT properties FROM graph_nodes WHERE id = $1`, [uuid]);
      const current = propsRow.rows[0]!.properties;
      const merged: Record<string, unknown> = { ...current };
      // #1863 — a person changed what the entry says: stamp the correction.
      if (isMemorableContentCorrection(current, patch)) {
        merged[MEMORY_CORRECTED_AT_PROP] = new Date().toISOString();
      }
      if (patch.kind !== undefined) merged['kind'] = patch.kind;
      if (patch.summary !== undefined) merged['summary'] = patch.summary;
      if (patch.rationale === null) {
        delete merged['rationale'];
      } else if (patch.rationale !== undefined) {
        merged['rationale'] = patch.rationale;
      }
      if (patch.significance !== undefined) {
        merged['significance'] = patch.significance;
      }
      const validated = validateNodeProps('MemorableKnowledge', merged);

      await client.query(
        `UPDATE graph_nodes
           SET properties = $2::jsonb,
               -- Slice 7 — clear the now-stale embedding so the backfill
               -- sweep (or the post-COMMIT re-embed below) writes a
               -- fresh one. Without this, semantic recall would surface
               -- the MK against its old summary indefinitely.
               embedding = NULL,
               embedding_attempts = 0,
               embedding_last_error_at = NULL,
               embedding_last_error = NULL
         WHERE id = $1`,
        [uuid, JSON.stringify(validated)],
      );
      await this.writeAclAudit(client, {
        memoryExternalId: memorableKnowledgeNodeId,
        actorIdariaUserId: actor.actorIdariaUserId,
        ...(actor.actorChannelIdentityId
          ? { actorChannelIdentityId: actor.actorChannelIdentityId }
          : {}),
        action: 'edit',
        beforeOwners: owners,
        afterOwners: owners,
        ...(actor.reason ? { reason: actor.reason } : {}),
      });
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }

    const updated = await this.getMemorableKnowledge(
      memorableKnowledgeNodeId,
      actor.actorIdariaUserId,
    );
    if (!updated) {
      throw Object.assign(new Error('memory_not_found'), {
        code: 'memory_not_found',
      });
    }

    // Slice 7 — fire-and-forget re-embed with the freshly merged text.
    const mkText = `${String(updated.props['summary'] ?? '')}\n\n${String(updated.props['rationale'] ?? '')}`.trim();
    void this.embedAndStoreNode(memorableKnowledgeNodeId, mkText);

    return updated;
  }

  // ─── Slice 6.5 — PalaiaExcerpt persistence ──────────────────────────

  /**
   * Persist a Palaia-Excerpt batch attached to a freshly-inserted MK.
   * Called from inside `createMemorableKnowledge`'s transaction —
   * relies on the caller to BEGIN/COMMIT. Throws
   * `excerpt_count_exceeded` (>5) or `excerpt_text_too_long` (>300
   * chars) before any insert so the parent MK transaction can roll
   * back cleanly.
   */
  private async writeExcerpts(
    client: PoolClient,
    parentMkUuid: string,
    input: PalaiaExcerptInput,
    nowIso: string,
  ): Promise<void> {
    if (input.texts.length > 5) {
      throw Object.assign(new Error('excerpt_count_exceeded'), {
        code: 'excerpt_count_exceeded',
      });
    }
    for (const t of input.texts) {
      if (t.length === 0 || t.length > 300) {
        throw Object.assign(new Error('excerpt_text_too_long'), {
          code: 'excerpt_text_too_long',
        });
      }
    }
    for (let i = 0; i < input.texts.length; i++) {
      const text = input.texts[i]!;
      const excerptUuid = randomUUID();
      const excerptExtId = palaiaExcerptNodeId(excerptUuid);
      const props = validateNodeProps('PalaiaExcerpt', {
        text,
        position: i,
        source: input.source,
        created_at: nowIso,
      });
      const excerptNodeUuid = await this.upsertNode(client, {
        externalId: excerptExtId,
        type: 'PalaiaExcerpt',
        scope: null,
        userId: null,
        props,
      });
      await this.upsertEdge(client, {
        type: 'EXCERPT_OF',
        fromUuid: excerptNodeUuid,
        toUuid: parentMkUuid,
      });
    }
  }

  async listExcerptsForMemory(
    memorableKnowledgeNodeId: string,
  ): Promise<PalaiaExcerptNode[]> {
    const rows = await this.pool.query<{
      external_id: string;
      properties: {
        text: string;
        position: number;
        source: ExcerptSource;
        created_at: string;
      };
    }>(
      `SELECT ex.external_id, ex.properties
       FROM graph_nodes mk
       JOIN graph_edges e ON e.to_node = mk.id AND e.type = 'EXCERPT_OF'
       JOIN graph_nodes ex ON ex.id = e.from_node AND ex.type = 'PalaiaExcerpt'
       WHERE mk.tenant_id = $1
         AND mk.external_id = $2
         AND mk.type = 'MemorableKnowledge'
         AND ex.tenant_id = $1
       ORDER BY (ex.properties->>'position')::int ASC`,
      [this.tenantId, memorableKnowledgeNodeId],
    );
    return rows.rows.map((r) => ({
      id: r.external_id,
      type: 'PalaiaExcerpt' as const,
      props: {
        text: r.properties.text,
        position: r.properties.position,
        source: r.properties.source,
        created_at: r.properties.created_at,
      },
    }));
  }

  async updateExcerpt(
    memorableKnowledgeNodeId: string,
    position: number,
    patch: PalaiaExcerptUpdate,
    actor: AclMutationOptions,
  ): Promise<PalaiaExcerptNode> {
    const hasField = patch.text !== undefined || patch.source !== undefined;
    if (!hasField) {
      throw Object.assign(new Error('empty_patch'), { code: 'empty_patch' });
    }
    if (patch.text !== undefined && (patch.text.length === 0 || patch.text.length > 300)) {
      throw Object.assign(new Error('excerpt_text_too_long'), {
        code: 'excerpt_text_too_long',
      });
    }
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const { owners } = await this.loadOwnersOrThrow(
        client,
        memorableKnowledgeNodeId,
      );
      this.assertActorIsOwner(owners, actor.actorIdariaUserId);

      const excerptRow = await client.query<{
        id: string;
        properties: Record<string, unknown>;
      }>(
        `SELECT ex.id, ex.properties
         FROM graph_nodes mk
         JOIN graph_edges e ON e.to_node = mk.id AND e.type = 'EXCERPT_OF'
         JOIN graph_nodes ex ON ex.id = e.from_node AND ex.type = 'PalaiaExcerpt'
         WHERE mk.tenant_id = $1
           AND mk.external_id = $2
           AND mk.type = 'MemorableKnowledge'
           AND ex.tenant_id = $1
           AND (ex.properties->>'position')::int = $3
         LIMIT 1`,
        [this.tenantId, memorableKnowledgeNodeId, position],
      );
      const hit = excerptRow.rows[0];
      if (!hit) {
        throw Object.assign(new Error('excerpt_not_found'), {
          code: 'excerpt_not_found',
        });
      }

      const merged: Record<string, unknown> = { ...hit.properties };
      if (patch.text !== undefined) merged['text'] = patch.text;
      if (patch.source !== undefined) merged['source'] = patch.source;
      const validated = validateNodeProps('PalaiaExcerpt', merged);

      await client.query(
        `UPDATE graph_nodes
           SET properties = $2::jsonb,
               -- Slice 7 — clear stale embedding analogous to the
               -- updateMemorableKnowledge path. Backfill / post-COMMIT
               -- re-embed below writes the fresh vector.
               embedding = NULL,
               embedding_attempts = 0,
               embedding_last_error_at = NULL,
               embedding_last_error = NULL
         WHERE id = $1`,
        [hit.id, JSON.stringify(validated)],
      );

      await this.writeAclAudit(client, {
        memoryExternalId: memorableKnowledgeNodeId,
        actorIdariaUserId: actor.actorIdariaUserId,
        ...(actor.actorChannelIdentityId
          ? { actorChannelIdentityId: actor.actorChannelIdentityId }
          : {}),
        action: 'edit_excerpt',
        beforeOwners: owners,
        afterOwners: owners,
        ...(actor.reason ? { reason: actor.reason } : {}),
      });

      await client.query('COMMIT');

      const refetched = await client.query<{
        external_id: string;
        properties: {
          text: string;
          position: number;
          source: ExcerptSource;
          created_at: string;
        };
      }>(
        `SELECT external_id, properties FROM graph_nodes WHERE id = $1`,
        [hit.id],
      );
      const row = refetched.rows[0]!;

      // Slice 7 — fire-and-forget re-embed with the freshly merged text.
      void this.embedAndStoreNode(row.external_id, row.properties.text);

      return {
        id: row.external_id,
        type: 'PalaiaExcerpt' as const,
        props: {
          text: row.properties.text,
          position: row.properties.position,
          source: row.properties.source,
          created_at: row.properties.created_at,
        },
      };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  // ─── Slice 7 — Memory + Excerpt semantic search ─────────────────────

  async searchMemorableKnowledgeByEmbedding(
    opts: MemorableKnowledgeSearchOptions,
  ): Promise<MemorableKnowledgeHit[]> {
    if (opts.queryEmbedding.length === 0) return [];
    const audienceOwners = audienceFilter(opts.audienceOwners);
    if (audienceOwners === EMPTY_AUDIENCE) return [];
    const limit = Math.max(1, Math.min(opts.limit ?? 5, 50));
    const minSimilarity = opts.minSimilarity ?? 0.3;
    const queryLit = vectorLiteral(opts.queryEmbedding);

    // ACL: owner-list containment OR (opt-in) team/public visibility within
    // the tenant. `private` is never admitted by the team branch.
    const sql = `
      SELECT ${NODE_COLUMNS},
             CASE
               WHEN embedding IS NULL THEN 0
               WHEN (1 - (embedding <=> $1::vector)) <> (1 - (embedding <=> $1::vector)) THEN 0
               ELSE 1 - (embedding <=> $1::vector)
             END AS cosine_sim
      FROM graph_nodes
      WHERE tenant_id = $2
        AND type = 'MemorableKnowledge'
        AND embedding IS NOT NULL
        -- Durable-tier filter: when set, rank only manually-authored MK among
        -- itself (so the always-surface leg isn't crowded out by session noise).
        AND ($7::boolean IS NOT TRUE OR manually_authored = true)
        -- #575 sharedOnly: narrow to the shared tier alone. Applied as its own
        -- AND rather than by editing the branches below, so an owner-owned row
        -- that IS team/public still qualifies while an owner-owned private one
        -- cannot slip through the owner branch.
        AND ($8::boolean IS NOT TRUE OR COALESCE(visibility, 'team') IN ('team', 'public'))
        -- #1536 — under a Privacy Shield skip MK that holds unmasked values.
        AND ($10::boolean IS NOT TRUE OR (${mkProtectedSql('graph_nodes', '$2')}))
        AND (
          -- Member-scoped memory: the room rule REPLACES the viewer ACL.
          -- Everyone present owns the row, or an operator authored it.
          ($9::jsonb IS NOT NULL
            -- An operator-authored row, not an auto-promoted durable one: T3
            -- durable auto-promotion also sets manually_authored, and that row
            -- came out of a conversation (created_by 'auto:…').
            AND (properties->'acl_owners' @> $9::jsonb
              OR (manually_authored = true AND COALESCE(properties->>'created_by', '') NOT LIKE 'auto:%'))
            AND (
              $6::text IS NULL
              OR COALESCE(properties->>'origin_agent', '') = ''
              OR properties->>'origin_agent' = $6
            ))
          OR ($9::jsonb IS NULL AND (
            -- team/public-promoted MK stays shareable across Agents.
            ($5::boolean AND COALESCE(visibility, 'team') IN ('team', 'public'))
            OR (
              properties->'acl_owners' @> jsonb_build_array($3::text)
              -- Per-orchestrator isolation: owner-gated MK is additionally
              -- constrained to the viewing Agent. Legacy MK without an
              -- origin_agent stays visible to the owner.
              AND (
                $6::text IS NULL
                OR COALESCE(properties->>'origin_agent', '') = ''
                OR properties->>'origin_agent' = $6
              )
            )
          ))
        )
      ORDER BY cosine_sim DESC
      LIMIT $4
    `;
    const rows = await this.pool.query<NodeRow & { cosine_sim: number }>(sql, [
      queryLit,
      this.tenantId,
      opts.viewerIdariaUserId,
      limit,
      // sharedOnly implies the team branch: without it the query would return
      // only the viewer's OWN shared rows, which is never what a caller means.
      opts.teamVisibility === true || opts.sharedOnly === true,
      opts.viewerAgentSlug ?? null,
      opts.manuallyAuthoredOnly === true,
      opts.sharedOnly === true,
      audienceOwners,
      opts.excludeUnprotected === true,
    ]);
    return rows.rows
      .filter((r) => Number(r.cosine_sim) >= minSimilarity)
      .map((r) => ({
        mk: rowToNode(r),
        cosineSim: Number(r.cosine_sim),
      }));
  }

  async searchExcerptsByEmbedding(
    opts: ExcerptSearchOptions,
  ): Promise<PalaiaExcerptHit[]> {
    if (opts.queryEmbedding.length === 0) return [];
    const audienceOwners = audienceFilter(opts.audienceOwners);
    if (audienceOwners === EMPTY_AUDIENCE) return [];
    const limit = Math.max(1, Math.min(opts.limit ?? 10, 50));
    const minSimilarity = opts.minSimilarity ?? 0.3;
    const queryLit = vectorLiteral(opts.queryEmbedding);

    // JOIN excerpt → EXCERPT_OF → MK so the ACL gate runs against the
    // parent MK's acl_owners (excerpts themselves carry no ACL).
    const sql = `
      SELECT ex.external_id AS excerpt_external_id,
             ex.properties  AS excerpt_props,
             mk.external_id AS mk_external_id,
             CASE
               WHEN ex.embedding IS NULL THEN 0
               WHEN (1 - (ex.embedding <=> $1::vector)) <> (1 - (ex.embedding <=> $1::vector)) THEN 0
               ELSE 1 - (ex.embedding <=> $1::vector)
             END AS cosine_sim
      FROM graph_nodes ex
      JOIN graph_edges e ON e.from_node = ex.id AND e.type = 'EXCERPT_OF'
      JOIN graph_nodes mk ON mk.id = e.to_node AND mk.type = 'MemorableKnowledge'
      WHERE ex.tenant_id = $2
        AND ex.type = 'PalaiaExcerpt'
        AND ex.embedding IS NOT NULL
        AND mk.tenant_id = $2
        -- #575 sharedOnly: the excerpt inherits its parent MK's tier, so the
        -- narrowing runs against the PARENT's visibility.
        AND ($7::boolean IS NOT TRUE OR COALESCE(mk.visibility, 'team') IN ('team', 'public'))
        -- #1536 — the parent MK's rule (see searchMemorableKnowledgeByEmbedding).
        AND ($9::boolean IS NOT TRUE OR (${mkProtectedSql('mk', '$2')}))
        AND (
          -- Member-scoped memory: the parent MK's room rule (see
          -- searchMemorableKnowledgeByEmbedding) replaces the viewer ACL.
          ($8::jsonb IS NOT NULL
            AND (mk.properties->'acl_owners' @> $8::jsonb
              OR (mk.manually_authored = true AND COALESCE(mk.properties->>'created_by', '') NOT LIKE 'auto:%'))
            AND (
              $6::text IS NULL
              OR COALESCE(mk.properties->>'origin_agent', '') = ''
              OR mk.properties->>'origin_agent' = $6
            ))
          OR ($8::jsonb IS NULL AND (
            -- team/public-promoted parent MK stays shareable across Agents.
            ($5::boolean AND COALESCE(mk.visibility, 'team') IN ('team', 'public'))
            OR (
              mk.properties->'acl_owners' @> jsonb_build_array($3::text)
              -- Per-orchestrator isolation against the parent MK's origin_agent.
              AND (
                $6::text IS NULL
                OR COALESCE(mk.properties->>'origin_agent', '') = ''
                OR mk.properties->>'origin_agent' = $6
              )
            )
          ))
        )
      ORDER BY cosine_sim DESC
      LIMIT $4
    `;
    const rows = await this.pool.query<{
      excerpt_external_id: string;
      excerpt_props: {
        text: string;
        position: number;
        source: ExcerptSource;
        created_at: string;
      };
      mk_external_id: string;
      cosine_sim: number;
    }>(sql, [
      queryLit,
      this.tenantId,
      opts.viewerIdariaUserId,
      limit,
      opts.teamVisibility === true || opts.sharedOnly === true,
      opts.viewerAgentSlug ?? null,
      opts.sharedOnly === true,
      audienceOwners,
      opts.excludeUnprotected === true,
    ]);

    return rows.rows
      .filter((r) => Number(r.cosine_sim) >= minSimilarity)
      .map((r) => ({
        excerpt: {
          id: r.excerpt_external_id,
          type: 'PalaiaExcerpt' as const,
          props: {
            text: r.excerpt_props.text,
            position: r.excerpt_props.position,
            source: r.excerpt_props.source,
            created_at: r.excerpt_props.created_at,
          },
        },
        parentMkId: r.mk_external_id,
        cosineSim: Number(r.cosine_sim),
      }));
  }

  /**
   * Slice 7 — fire-and-forget post-COMMIT embedder for a single node.
   * Keeps the create / update hot path snappy: the transaction
   * commits without waiting for Ollama, and this method writes the
   * embedding column independently. A failure (Ollama down, timeout)
   * is logged but never thrown — the embedding-backfill sweep picks
   * the row up on the next interval.
   *
   * `text` is composed by the caller (per-type composer); see
   * `embedAndStoreNode` callsites in createMemorableKnowledge /
   * writeExcerpts / updateMemorableKnowledge.
   */
  private async embedAndStoreNode(
    externalId: string,
    text: string,
  ): Promise<void> {
    // Same resolve-once contract as `embedAndStoreTurn`: no client is a
    // silent skip, a throwing client is a counted attempt.
    const embeddingClient = this.currentEmbeddingClient();
    if (!embeddingClient) return;
    if (text.trim().length === 0) return;
    // Same fence as `embedAndStoreTurn`.
    const fence = captureGateEpoch(this.gateEpoch);
    try {
      const vector = await embeddingClient.embed(text);
      if (vector.length === 0) return;
      if (this.providerWithdrawn(fence)) {
        console.error(
          `[graph] discarded a previous-provider embedding for ${externalId} — the model gate re-evaluated mid-embed; the backfill sweep will re-embed it`,
        );
        return;
      }
      await this.pool.query(
        `UPDATE graph_nodes
           SET embedding = $1::vector,
               embedding_attempts = 0,
               embedding_last_error_at = NULL,
               embedding_last_error = NULL
         WHERE tenant_id = $2 AND external_id = $3`,
        [vectorLiteral(vector), this.tenantId, externalId],
      );
    } catch (err) {
      // Log + bump attempt counter so the backfill sweep can rate-limit.
      const message = err instanceof Error ? err.message : String(err);
      if (this.providerWithdrawn(fence)) {
        console.error(
          `[graph] embed for ${externalId} ended with its provider withdrawn — no attempt counted, backfill will re-embed`,
        );
        return;
      }
      console.error(
        `[graph] sync embed failed for ${externalId}: ${message} — backfill will retry`,
      );
      try {
        await this.pool.query(
          `UPDATE graph_nodes
             SET embedding_attempts = embedding_attempts + 1,
                 embedding_last_error_at = NOW(),
                 embedding_last_error = $1
           WHERE tenant_id = $2 AND external_id = $3`,
          [message.slice(0, 500), this.tenantId, externalId],
        );
      } catch {
        // swallow — backfill will pick it up
      }
    }
  }

  // ─── Slice 9 — Inconsistency persistence + resolve ──────────────────

  /**
   * Build an InconsistencyNode from the stored properties. The
   * `mk_pair` property is the source of truth for the conflicting
   * MKs — robust to a_wins/b_wins which delete the loser + cascade
   * its CONFLICTS_WITH edge.
   */
  private hydrateInconsistency(
    externalId: string,
    properties: InconsistencyNode['props'] & { mk_pair?: [string, string] },
  ): InconsistencyNode | null {
    const pair = properties.mk_pair;
    if (!Array.isArray(pair) || pair.length !== 2) return null;
    return {
      id: externalId,
      type: 'Inconsistency' as const,
      props: properties,
      conflictsWith: [pair[0], pair[1]],
    };
  }

  async createInconsistency(
    input: CreateInconsistencyInput,
  ): Promise<InconsistencyNode | null> {
    if (input.mkAExternalId === input.mkBExternalId) return null;
    const sortedPair: [string, string] = [
      input.mkAExternalId,
      input.mkBExternalId,
    ].sort() as [string, string];

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');

      // Idempotency: dedupe-check on the (sorted) pair regardless of
      // the existing record's status — operator already saw it.
      const existing = await client.query<{ external_id: string }>(
        `SELECT ix.external_id
           FROM graph_nodes ix
           JOIN graph_edges e1 ON e1.from_node = ix.id AND e1.type = 'CONFLICTS_WITH'
           JOIN graph_nodes mk1 ON mk1.id = e1.to_node
           JOIN graph_edges e2 ON e2.from_node = ix.id AND e2.type = 'CONFLICTS_WITH'
           JOIN graph_nodes mk2 ON mk2.id = e2.to_node
          WHERE ix.tenant_id = $1
            AND ix.type = 'Inconsistency'
            AND mk1.external_id = $2
            AND mk2.external_id = $3
          LIMIT 1`,
        [this.tenantId, sortedPair[0], sortedPair[1]],
      );
      if (existing.rows.length > 0) {
        await client.query('COMMIT');
        return null;
      }

      // Resolve the two MK uuids upfront so we can fail-fast if one is
      // missing (race with deleteMemory).
      const mkRows = await client.query<{ id: string; external_id: string }>(
        `SELECT id, external_id FROM graph_nodes
          WHERE tenant_id = $1
            AND type = 'MemorableKnowledge'
            AND external_id = ANY($2::text[])`,
        [this.tenantId, sortedPair],
      );
      if (mkRows.rows.length !== 2) {
        await client.query('COMMIT');
        return null;
      }

      const now = new Date().toISOString();
      const externalId = inconsistencyNodeId(randomUUID());
      const props = validateNodeProps('Inconsistency', {
        summary: input.summary,
        severity: input.severity,
        status: 'open' as const,
        resolution: null,
        created_at: now,
        resolved_at: null,
        resolved_by: null,
        mk_pair: sortedPair,
      });
      const ixUuid = await this.upsertNode(client, {
        externalId,
        type: 'Inconsistency',
        scope: null,
        userId: null,
        props,
      });
      for (const mk of mkRows.rows) {
        await this.upsertEdge(client, {
          type: 'CONFLICTS_WITH',
          fromUuid: ixUuid,
          toUuid: mk.id,
        });
      }

      await client.query('COMMIT');
      return this.hydrateInconsistency(
        externalId,
        props as InconsistencyNode['props'] & { mk_pair: [string, string] },
      );
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async listInconsistencies(
    opts: ListInconsistenciesOptions,
  ): Promise<InconsistencyNode[]> {
    const limit = Math.max(1, Math.min(opts.limit ?? 50, 200));
    // Surface inconsistencies where the viewer owns at least one of
    // the two conflicting MKs (union-ACL).
    const rows = await this.pool.query<{
      external_id: string;
      properties: InconsistencyNode['props'];
    }>(
      `SELECT DISTINCT ix.external_id, ix.properties
         FROM graph_nodes ix
         JOIN graph_edges e ON e.from_node = ix.id AND e.type = 'CONFLICTS_WITH'
         JOIN graph_nodes mk ON mk.id = e.to_node AND mk.type = 'MemorableKnowledge'
        WHERE ix.tenant_id = $1
          AND ix.type = 'Inconsistency'
          AND mk.properties->'acl_owners' @> jsonb_build_array($2::text)
          AND ($3::text IS NULL OR ix.properties->>'status' = $3)
        ORDER BY ix.external_id DESC
        LIMIT $4`,
      [this.tenantId, opts.viewerIdariaUserId, opts.status ?? null, limit],
    );
    const out: InconsistencyNode[] = [];
    for (const row of rows.rows) {
      const node = this.hydrateInconsistency(
        row.external_id,
        row.properties as InconsistencyNode['props'] & { mk_pair: [string, string] },
      );
      if (node) out.push(node);
    }
    return out;
  }

  async getInconsistency(
    externalId: string,
    viewerIdariaUserId: string,
  ): Promise<InconsistencyNode | null> {
    const rows = await this.pool.query<{
      properties: InconsistencyNode['props'];
      owns_one: boolean;
    }>(
      `SELECT ix.properties,
              EXISTS(
                SELECT 1
                  FROM graph_edges e
                  JOIN graph_nodes mk ON mk.id = e.to_node
                 WHERE e.from_node = ix.id
                   AND e.type = 'CONFLICTS_WITH'
                   AND mk.type = 'MemorableKnowledge'
                   AND mk.properties->'acl_owners' @> jsonb_build_array($3::text)
              ) AS owns_one
         FROM graph_nodes ix
        WHERE ix.tenant_id = $1
          AND ix.external_id = $2
          AND ix.type = 'Inconsistency'
        LIMIT 1`,
      [this.tenantId, externalId, viewerIdariaUserId],
    );
    const hit = rows.rows[0];
    if (!hit || !hit.owns_one) return null;
    return this.hydrateInconsistency(
      externalId,
      hit.properties as InconsistencyNode['props'] & { mk_pair: [string, string] },
    );
  }

  async resolveInconsistency(
    externalId: string,
    resolution: InconsistencyResolution,
    actor: AclMutationOptions,
  ): Promise<InconsistencyNode> {
    const existing = await this.getInconsistency(
      externalId,
      actor.actorIdariaUserId,
    );
    if (!existing) {
      throw Object.assign(new Error('inconsistency_not_found'), {
        code: 'inconsistency_not_found',
      });
    }
    if (existing.props.status !== 'open') {
      throw Object.assign(new Error('already_resolved'), {
        code: 'already_resolved',
      });
    }

    // Map resolution → terminal status. dismiss = false-positive →
    // 'dismissed'; everything else = 'resolved'.
    const terminalStatus: InconsistencyStatus =
      resolution === 'dismiss' ? 'dismissed' : 'resolved';

    // ADR-0190 (#1862) — a resolution that keeps one side and deletes the
    // other needs the kept side to exist; otherwise it would delete the last
    // copy of the knowledge. Refused before anything is deleted.
    if (resolution === 'a_wins' || resolution === 'b_wins') {
      const keeper =
        existing.conflictsWith[resolution === 'a_wins' ? 0 : 1];
      await this.assertKeeperExists(keeper);
    }

    // a_wins / b_wins: delete the loser BEFORE marking resolved so a
    // failed delete (not_an_owner) leaves the inconsistency open.
    if (resolution === 'a_wins') {
      await this.deleteMemory(existing.conflictsWith[1], actor);
    } else if (resolution === 'b_wins') {
      await this.deleteMemory(existing.conflictsWith[0], actor);
    }

    const now = new Date().toISOString();
    // existing.props comes from hydrateInconsistency which spread the
    // entire property bag — the mk_pair Zod-passthrough survives.
    const nextProps = {
      ...(existing.props as Record<string, unknown>),
      status: terminalStatus,
      resolution,
      resolved_at: now,
      resolved_by: resolvedByOf(actor),
      // Defensive: ensure mk_pair lands in the next-write even if the
      // existing record predates the schema field.
      mk_pair: existing.conflictsWith,
    };
    const validated = validateNodeProps('Inconsistency', nextProps);
    await this.pool.query(
      `UPDATE graph_nodes
          SET properties = $2::jsonb
        WHERE tenant_id = $1
          AND external_id = $3
          AND type = 'Inconsistency'`,
      [this.tenantId, JSON.stringify(validated), externalId],
    );

    const refetched = this.hydrateInconsistency(
      externalId,
      validated as InconsistencyNode['props'] & { mk_pair: [string, string] },
    );
    if (!refetched) {
      // Should be unreachable — at least one of the MKs was deleted
      // by a_wins/b_wins; the surviving one remains. Fallback:
      // synthesise from existing.
      return {
        ...existing,
        props: validated as InconsistencyNode['props'],
      };
    }
    return refetched;
  }

  async listMemorableKnowledgeIdsForBulkInconsistencyCheck(opts: {
    limit: number;
  }): Promise<string[]> {
    const limit = Math.max(1, Math.min(opts.limit, 200));
    const rows = await this.pool.query<{ external_id: string }>(
      `SELECT external_id
         FROM graph_nodes
        WHERE tenant_id = $1
          AND type = 'MemorableKnowledge'
          AND embedding IS NOT NULL
          AND NOT (properties ? 'last_inconsistency_check_at')
        ORDER BY properties->>'last_inconsistency_attempt_at' ASC NULLS FIRST,
                 created_at ASC
        LIMIT $2`,
      [this.tenantId, limit],
    );
    return rows.rows.map((r) => r.external_id);
  }

  async countMemorableKnowledgeInconsistencyCheckBuckets(): Promise<{
    unchecked: number;
    alreadyChecked: number;
    withoutEmbedding: number;
  }> {
    const row = await this.pool.query<{
      unchecked: string;
      already_checked: string;
      without_embedding: string;
    }>(
      `SELECT
         count(*) FILTER (
           WHERE embedding IS NOT NULL
             AND NOT (properties ? 'last_inconsistency_check_at')
         )::text AS unchecked,
         count(*) FILTER (
           WHERE properties ? 'last_inconsistency_check_at'
         )::text AS already_checked,
         count(*) FILTER (WHERE embedding IS NULL)::text AS without_embedding
       FROM graph_nodes
       WHERE tenant_id = $1 AND type = 'MemorableKnowledge'`,
      [this.tenantId],
    );
    const r = row.rows[0];
    return {
      unchecked: Number(r?.unchecked ?? '0'),
      alreadyChecked: Number(r?.already_checked ?? '0'),
      withoutEmbedding: Number(r?.without_embedding ?? '0'),
    };
  }

  async markMemorableKnowledgeInconsistencyChecked(
    memorableKnowledgeNodeId: string,
    opts?: { verdictLost?: boolean },
  ): Promise<void> {
    if (opts?.verdictLost === true) {
      // ADR-0190 (#1861) — count the lost attempt; give up (marker +
      // outcome) once INCONSISTENCY_MAX_LOST_VERDICTS attempts were lost.
      await this.pool.query(
        `UPDATE graph_nodes AS g
            SET properties = g.properties
                  || jsonb_build_object(
                       'inconsistency_lost_verdicts', a.n,
                       'last_inconsistency_attempt_at', to_jsonb(now()::timestamptz)
                     )
                  || CASE WHEN a.n >= $3
                       THEN jsonb_build_object(
                              'last_inconsistency_check_at', to_jsonb(now()::timestamptz),
                              'inconsistency_check_outcome', 'verdict_lost'
                            )
                       ELSE '{}'::jsonb
                     END
           FROM (
             SELECT id,
                    COALESCE((properties->>'inconsistency_lost_verdicts')::int, 0) + 1 AS n
               FROM graph_nodes
              WHERE tenant_id = $1
                AND external_id = $2
                AND type = 'MemorableKnowledge'
           ) AS a
          WHERE g.id = a.id`,
        [this.tenantId, memorableKnowledgeNodeId, INCONSISTENCY_MAX_LOST_VERDICTS],
      );
      return;
    }
    // jsonb_set creates the key if absent, replaces if present. The
    // timestamp string is wrapped in to_jsonb so the column stays
    // jsonb-typed end-to-end.
    await this.pool.query(
      `UPDATE graph_nodes
          SET properties = jsonb_set(
                properties,
                '{last_inconsistency_check_at}',
                to_jsonb(now()::timestamptz),
                true
              )
        WHERE tenant_id = $1
          AND external_id = $2
          AND type = 'MemorableKnowledge'`,
      [this.tenantId, memorableKnowledgeNodeId],
    );
  }

  // ─── Slice 10 — MergeCandidate persistence + resolve ────────────────

  private hydrateMergeCandidate(
    externalId: string,
    properties: MergeCandidateNode['props'] & { mk_pair?: [string, string] },
  ): MergeCandidateNode | null {
    const pair = properties.mk_pair;
    if (!Array.isArray(pair) || pair.length !== 2) return null;
    return {
      id: externalId,
      type: 'MergeCandidate' as const,
      props: properties,
      duplicateOf: [pair[0], pair[1]],
    };
  }

  async createMergeCandidate(
    input: CreateMergeCandidateInput,
  ): Promise<MergeCandidateNode | null> {
    if (input.mkAExternalId === input.mkBExternalId) return null;
    const sortedPair: [string, string] = [
      input.mkAExternalId,
      input.mkBExternalId,
    ].sort() as [string, string];

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');

      const existing = await client.query<{ external_id: string }>(
        `SELECT mc.external_id
           FROM graph_nodes mc
           JOIN graph_edges e1 ON e1.from_node = mc.id AND e1.type = 'DUPLICATE_OF'
           JOIN graph_nodes mk1 ON mk1.id = e1.to_node
           JOIN graph_edges e2 ON e2.from_node = mc.id AND e2.type = 'DUPLICATE_OF'
           JOIN graph_nodes mk2 ON mk2.id = e2.to_node
          WHERE mc.tenant_id = $1
            AND mc.type = 'MergeCandidate'
            AND mk1.external_id = $2
            AND mk2.external_id = $3
          LIMIT 1`,
        [this.tenantId, sortedPair[0], sortedPair[1]],
      );
      if (existing.rows.length > 0) {
        await client.query('COMMIT');
        return null;
      }

      const mkRows = await client.query<{ id: string; external_id: string }>(
        `SELECT id, external_id FROM graph_nodes
          WHERE tenant_id = $1
            AND type = 'MemorableKnowledge'
            AND external_id = ANY($2::text[])`,
        [this.tenantId, sortedPair],
      );
      if (mkRows.rows.length !== 2) {
        await client.query('COMMIT');
        return null;
      }

      const now = new Date().toISOString();
      const externalId = mergeCandidateNodeId(randomUUID());
      const props = validateNodeProps('MergeCandidate', {
        cosine_sim: input.cosineSim,
        status: 'open' as const,
        resolution: null,
        created_at: now,
        resolved_at: null,
        resolved_by: null,
        mk_pair: sortedPair,
      });
      const mcUuid = await this.upsertNode(client, {
        externalId,
        type: 'MergeCandidate',
        scope: null,
        userId: null,
        props,
      });
      for (const mk of mkRows.rows) {
        await this.upsertEdge(client, {
          type: 'DUPLICATE_OF',
          fromUuid: mcUuid,
          toUuid: mk.id,
        });
      }

      await client.query('COMMIT');
      return this.hydrateMergeCandidate(
        externalId,
        props as MergeCandidateNode['props'] & { mk_pair: [string, string] },
      );
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async listMergeCandidates(
    opts: ListMergeCandidatesOptions,
  ): Promise<MergeCandidateNode[]> {
    const limit = Math.max(1, Math.min(opts.limit ?? 50, 200));
    const rows = await this.pool.query<{
      external_id: string;
      properties: MergeCandidateNode['props'];
    }>(
      `SELECT DISTINCT mc.external_id, mc.properties
         FROM graph_nodes mc
         JOIN graph_edges e ON e.from_node = mc.id AND e.type = 'DUPLICATE_OF'
         JOIN graph_nodes mk ON mk.id = e.to_node AND mk.type = 'MemorableKnowledge'
        WHERE mc.tenant_id = $1
          AND mc.type = 'MergeCandidate'
          AND mk.properties->'acl_owners' @> jsonb_build_array($2::text)
          AND ($3::text IS NULL OR mc.properties->>'status' = $3)
        ORDER BY mc.external_id DESC
        LIMIT $4`,
      [this.tenantId, opts.viewerIdariaUserId, opts.status ?? null, limit],
    );
    const out: MergeCandidateNode[] = [];
    for (const row of rows.rows) {
      const node = this.hydrateMergeCandidate(
        row.external_id,
        row.properties as MergeCandidateNode['props'] & {
          mk_pair: [string, string];
        },
      );
      if (node) out.push(node);
    }
    return out;
  }

  async getMergeCandidate(
    externalId: string,
    viewerIdariaUserId: string,
  ): Promise<MergeCandidateNode | null> {
    const rows = await this.pool.query<{
      properties: MergeCandidateNode['props'];
      owns_one: boolean;
    }>(
      `SELECT mc.properties,
              EXISTS(
                SELECT 1
                  FROM graph_edges e
                  JOIN graph_nodes mk ON mk.id = e.to_node
                 WHERE e.from_node = mc.id
                   AND e.type = 'DUPLICATE_OF'
                   AND mk.type = 'MemorableKnowledge'
                   AND mk.properties->'acl_owners' @> jsonb_build_array($3::text)
              ) AS owns_one
         FROM graph_nodes mc
        WHERE mc.tenant_id = $1
          AND mc.external_id = $2
          AND mc.type = 'MergeCandidate'
        LIMIT 1`,
      [this.tenantId, externalId, viewerIdariaUserId],
    );
    const hit = rows.rows[0];
    if (!hit || !hit.owns_one) return null;
    return this.hydrateMergeCandidate(
      externalId,
      hit.properties as MergeCandidateNode['props'] & {
        mk_pair: [string, string];
      },
    );
  }

  async resolveMergeCandidate(
    externalId: string,
    resolution: MergeCandidateResolution,
    actor: AclMutationOptions,
  ): Promise<MergeCandidateNode> {
    const existing = await this.getMergeCandidate(
      externalId,
      actor.actorIdariaUserId,
    );
    if (!existing) {
      throw Object.assign(new Error('merge_candidate_not_found'), {
        code: 'merge_candidate_not_found',
      });
    }
    if (existing.props.status !== 'open') {
      throw Object.assign(new Error('already_resolved'), {
        code: 'already_resolved',
      });
    }

    // Map resolution → terminal status. not_duplicate = false-positive
    // → 'dismissed'; keep_a/keep_b → 'resolved'.
    const terminalStatus: MergeCandidateStatus =
      resolution === 'not_duplicate' ? 'dismissed' : 'resolved';

    // ADR-0190 (#1862) — never delete the other side when the keeper is gone.
    if (resolution === 'keep_a' || resolution === 'keep_b') {
      await this.assertKeeperExists(
        existing.duplicateOf[resolution === 'keep_a' ? 0 : 1],
      );
    }
    if (resolution === 'keep_a') {
      await this.deleteMemory(existing.duplicateOf[1], actor);
    } else if (resolution === 'keep_b') {
      await this.deleteMemory(existing.duplicateOf[0], actor);
    }

    const now = new Date().toISOString();
    const nextProps = {
      ...(existing.props as Record<string, unknown>),
      status: terminalStatus,
      resolution,
      resolved_at: now,
      resolved_by: resolvedByOf(actor),
      mk_pair: existing.duplicateOf,
    };
    const validated = validateNodeProps('MergeCandidate', nextProps);
    await this.pool.query(
      `UPDATE graph_nodes
          SET properties = $2::jsonb
        WHERE tenant_id = $1
          AND external_id = $3
          AND type = 'MergeCandidate'`,
      [this.tenantId, JSON.stringify(validated), externalId],
    );

    const refetched = this.hydrateMergeCandidate(
      externalId,
      validated as MergeCandidateNode['props'] & {
        mk_pair: [string, string];
      },
    );
    if (!refetched) {
      return {
        ...existing,
        props: validated as MergeCandidateNode['props'],
      };
    }
    return refetched;
  }

  async listMemorableKnowledgeIdsForBulkMergeCheck(opts: {
    limit: number;
  }): Promise<string[]> {
    const limit = Math.max(1, Math.min(opts.limit, 500));
    const rows = await this.pool.query<{ external_id: string }>(
      `SELECT external_id
         FROM graph_nodes
        WHERE tenant_id = $1
          AND type = 'MemorableKnowledge'
          AND embedding IS NOT NULL
          AND NOT (properties ? 'last_merge_check_at')
        ORDER BY created_at ASC
        LIMIT $2`,
      [this.tenantId, limit],
    );
    return rows.rows.map((r) => r.external_id);
  }

  async countMemorableKnowledgeMergeCheckBuckets(): Promise<{
    unchecked: number;
    alreadyChecked: number;
    withoutEmbedding: number;
  }> {
    const row = await this.pool.query<{
      unchecked: string;
      already_checked: string;
      without_embedding: string;
    }>(
      `SELECT
         count(*) FILTER (
           WHERE embedding IS NOT NULL
             AND NOT (properties ? 'last_merge_check_at')
         )::text AS unchecked,
         count(*) FILTER (
           WHERE properties ? 'last_merge_check_at'
         )::text AS already_checked,
         count(*) FILTER (WHERE embedding IS NULL)::text AS without_embedding
       FROM graph_nodes
       WHERE tenant_id = $1 AND type = 'MemorableKnowledge'`,
      [this.tenantId],
    );
    const r = row.rows[0];
    return {
      unchecked: Number(r?.unchecked ?? '0'),
      alreadyChecked: Number(r?.already_checked ?? '0'),
      withoutEmbedding: Number(r?.without_embedding ?? '0'),
    };
  }

  async markMemorableKnowledgeMergeChecked(
    memorableKnowledgeNodeId: string,
  ): Promise<void> {
    await this.pool.query(
      `UPDATE graph_nodes
          SET properties = jsonb_set(
                properties,
                '{last_merge_check_at}',
                to_jsonb(now()::timestamptz),
                true
              )
        WHERE tenant_id = $1
          AND external_id = $2
          AND type = 'MemorableKnowledge'`,
      [this.tenantId, memorableKnowledgeNodeId],
    );
  }

  // ─── Slice 12 — ExcerptMergeCandidate + deleteExcerpt ─────────────

  private hydrateExcerptMergeCandidate(
    externalId: string,
    properties: ExcerptMergeCandidateNode['props'] & {
      excerpt_pair?: [string, string];
    },
  ): ExcerptMergeCandidateNode | null {
    const pair = properties.excerpt_pair;
    if (!Array.isArray(pair) || pair.length !== 2) return null;
    return {
      id: externalId,
      type: 'ExcerptMergeCandidate' as const,
      props: properties,
      duplicateExcerptOf: [pair[0], pair[1]],
    };
  }

  async createExcerptMergeCandidate(
    input: CreateExcerptMergeCandidateInput,
  ): Promise<ExcerptMergeCandidateNode | null> {
    if (input.excerptAExternalId === input.excerptBExternalId) return null;
    const sortedPair: [string, string] = [
      input.excerptAExternalId,
      input.excerptBExternalId,
    ].sort() as [string, string];

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');

      const existing = await client.query<{ external_id: string }>(
        `SELECT mc.external_id
           FROM graph_nodes mc
           JOIN graph_edges e1 ON e1.from_node = mc.id AND e1.type = 'DUPLICATE_EXCERPT_OF'
           JOIN graph_nodes ex1 ON ex1.id = e1.to_node
           JOIN graph_edges e2 ON e2.from_node = mc.id AND e2.type = 'DUPLICATE_EXCERPT_OF'
           JOIN graph_nodes ex2 ON ex2.id = e2.to_node
          WHERE mc.tenant_id = $1
            AND mc.type = 'ExcerptMergeCandidate'
            AND ex1.external_id = $2
            AND ex2.external_id = $3
          LIMIT 1`,
        [this.tenantId, sortedPair[0], sortedPair[1]],
      );
      if (existing.rows.length > 0) {
        await client.query('COMMIT');
        return null;
      }

      const excerptRows = await client.query<{ id: string; external_id: string }>(
        `SELECT id, external_id FROM graph_nodes
          WHERE tenant_id = $1
            AND type = 'PalaiaExcerpt'
            AND external_id = ANY($2::text[])`,
        [this.tenantId, sortedPair],
      );
      if (excerptRows.rows.length !== 2) {
        await client.query('COMMIT');
        return null;
      }

      const now = new Date().toISOString();
      const externalId = excerptMergeCandidateNodeId(randomUUID());
      const props = validateNodeProps('ExcerptMergeCandidate', {
        cosine_sim: input.cosineSim,
        status: 'open' as const,
        resolution: null,
        created_at: now,
        resolved_at: null,
        resolved_by: null,
        excerpt_pair: sortedPair,
      });
      const mcUuid = await this.upsertNode(client, {
        externalId,
        type: 'ExcerptMergeCandidate',
        scope: null,
        userId: null,
        props,
      });
      for (const ex of excerptRows.rows) {
        await this.upsertEdge(client, {
          type: 'DUPLICATE_EXCERPT_OF',
          fromUuid: mcUuid,
          toUuid: ex.id,
        });
      }

      await client.query('COMMIT');
      return this.hydrateExcerptMergeCandidate(
        externalId,
        props as ExcerptMergeCandidateNode['props'] & {
          excerpt_pair: [string, string];
        },
      );
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async listExcerptMergeCandidates(
    opts: ListExcerptMergeCandidatesOptions,
  ): Promise<ExcerptMergeCandidateNode[]> {
    const limit = Math.max(1, Math.min(opts.limit ?? 50, 200));
    // ACL: visible when the viewer owns at least one of the two
    // excerpts' parent MKs. The JOIN goes:
    //   ExcerptMergeCandidate -DUPLICATE_EXCERPT_OF-> Excerpt -EXCERPT_OF-> MK
    const rows = await this.pool.query<{
      external_id: string;
      properties: ExcerptMergeCandidateNode['props'];
    }>(
      `SELECT DISTINCT mc.external_id, mc.properties
         FROM graph_nodes mc
         JOIN graph_edges de ON de.from_node = mc.id AND de.type = 'DUPLICATE_EXCERPT_OF'
         JOIN graph_nodes ex ON ex.id = de.to_node AND ex.type = 'PalaiaExcerpt'
         JOIN graph_edges eo ON eo.from_node = ex.id AND eo.type = 'EXCERPT_OF'
         JOIN graph_nodes mk ON mk.id = eo.to_node AND mk.type = 'MemorableKnowledge'
        WHERE mc.tenant_id = $1
          AND mc.type = 'ExcerptMergeCandidate'
          AND mk.properties->'acl_owners' @> jsonb_build_array($2::text)
          AND ($3::text IS NULL OR mc.properties->>'status' = $3)
        ORDER BY mc.external_id DESC
        LIMIT $4`,
      [this.tenantId, opts.viewerIdariaUserId, opts.status ?? null, limit],
    );
    const out: ExcerptMergeCandidateNode[] = [];
    for (const row of rows.rows) {
      const node = this.hydrateExcerptMergeCandidate(
        row.external_id,
        row.properties as ExcerptMergeCandidateNode['props'] & {
          excerpt_pair: [string, string];
        },
      );
      if (node) out.push(node);
    }
    return out;
  }

  async getExcerptMergeCandidate(
    externalId: string,
    viewerIdariaUserId: string,
  ): Promise<ExcerptMergeCandidateNode | null> {
    const rows = await this.pool.query<{
      properties: ExcerptMergeCandidateNode['props'];
      owns_one: boolean;
    }>(
      `SELECT mc.properties,
              EXISTS(
                SELECT 1
                  FROM graph_edges de
                  JOIN graph_nodes ex ON ex.id = de.to_node
                  JOIN graph_edges eo ON eo.from_node = ex.id AND eo.type = 'EXCERPT_OF'
                  JOIN graph_nodes mk ON mk.id = eo.to_node
                 WHERE de.from_node = mc.id
                   AND de.type = 'DUPLICATE_EXCERPT_OF'
                   AND ex.type = 'PalaiaExcerpt'
                   AND mk.type = 'MemorableKnowledge'
                   AND mk.properties->'acl_owners' @> jsonb_build_array($3::text)
              ) AS owns_one
         FROM graph_nodes mc
        WHERE mc.tenant_id = $1
          AND mc.external_id = $2
          AND mc.type = 'ExcerptMergeCandidate'
        LIMIT 1`,
      [this.tenantId, externalId, viewerIdariaUserId],
    );
    const hit = rows.rows[0];
    if (!hit || !hit.owns_one) return null;
    return this.hydrateExcerptMergeCandidate(
      externalId,
      hit.properties as ExcerptMergeCandidateNode['props'] & {
        excerpt_pair: [string, string];
      },
    );
  }

  async resolveExcerptMergeCandidate(
    externalId: string,
    resolution: ExcerptMergeResolution,
    actor: AclMutationOptions,
  ): Promise<ExcerptMergeCandidateNode> {
    const existing = await this.getExcerptMergeCandidate(
      externalId,
      actor.actorIdariaUserId,
    );
    if (!existing) {
      throw Object.assign(new Error('excerpt_merge_candidate_not_found'), {
        code: 'excerpt_merge_candidate_not_found',
      });
    }
    if (existing.props.status !== 'open') {
      throw Object.assign(new Error('already_resolved'), {
        code: 'already_resolved',
      });
    }

    const terminalStatus: ExcerptMergeStatus =
      resolution === 'not_duplicate' ? 'dismissed' : 'resolved';

    // keep_a/keep_b delete the loser excerpt. Look up parent MK +
    // position for the loser, then delegate to deleteExcerpt.
    const loserExternalId =
      resolution === 'keep_a'
        ? existing.duplicateExcerptOf[1]
        : resolution === 'keep_b'
          ? existing.duplicateExcerptOf[0]
          : null;
    if (loserExternalId) {
      const loserMeta = await this.pool.query<{
        parent_external: string;
        position: number;
      }>(
        `SELECT mk.external_id AS parent_external,
                (ex.properties->>'position')::int AS position
           FROM graph_nodes ex
           JOIN graph_edges eo ON eo.from_node = ex.id AND eo.type = 'EXCERPT_OF'
           JOIN graph_nodes mk ON mk.id = eo.to_node AND mk.type = 'MemorableKnowledge'
          WHERE ex.tenant_id = $1
            AND ex.external_id = $2
            AND ex.type = 'PalaiaExcerpt'
          LIMIT 1`,
        [this.tenantId, loserExternalId],
      );
      const meta = loserMeta.rows[0];
      if (meta) {
        await this.deleteExcerpt(meta.parent_external, meta.position, actor);
      }
    }

    const now = new Date().toISOString();
    const nextProps = {
      ...(existing.props as Record<string, unknown>),
      status: terminalStatus,
      resolution,
      resolved_at: now,
      resolved_by: resolvedByOf(actor),
      excerpt_pair: existing.duplicateExcerptOf,
    };
    const validated = validateNodeProps('ExcerptMergeCandidate', nextProps);
    await this.pool.query(
      `UPDATE graph_nodes
          SET properties = $2::jsonb
        WHERE tenant_id = $1
          AND external_id = $3
          AND type = 'ExcerptMergeCandidate'`,
      [this.tenantId, JSON.stringify(validated), externalId],
    );

    const refetched = this.hydrateExcerptMergeCandidate(
      externalId,
      validated as ExcerptMergeCandidateNode['props'] & {
        excerpt_pair: [string, string];
      },
    );
    return (
      refetched ??
      ({ ...existing, props: validated as ExcerptMergeCandidateNode['props'] })
    );
  }

  async deleteExcerpt(
    memorableKnowledgeNodeId: string,
    position: number,
    actor: AclMutationOptions,
  ): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const { owners } = await this.loadOwnersOrThrow(
        client,
        memorableKnowledgeNodeId,
      );
      this.assertActorIsOwner(owners, actor.actorIdariaUserId);

      const excerptRow = await client.query<{ id: string; external_id: string }>(
        `SELECT ex.id, ex.external_id
           FROM graph_nodes mk
           JOIN graph_edges e ON e.to_node = mk.id AND e.type = 'EXCERPT_OF'
           JOIN graph_nodes ex ON ex.id = e.from_node AND ex.type = 'PalaiaExcerpt'
          WHERE mk.tenant_id = $1
            AND mk.external_id = $2
            AND mk.type = 'MemorableKnowledge'
            AND ex.tenant_id = $1
            AND (ex.properties->>'position')::int = $3
          LIMIT 1`,
        [this.tenantId, memorableKnowledgeNodeId, position],
      );
      const hit = excerptRow.rows[0];
      if (!hit) {
        throw Object.assign(new Error('excerpt_not_found'), {
          code: 'excerpt_not_found',
        });
      }

      // Delete the excerpt + its EXCERPT_OF edge (cascades via FK).
      await client.query(
        `DELETE FROM graph_nodes WHERE tenant_id = $1 AND id = $2`,
        [this.tenantId, hit.id],
      );
      // #2295 — an open duplicate pair naming the deleted excerpt has nothing
      // left to decide; close it like the pairs of a deleted memory. A
      // resolution that deleted this excerpt overwrites its own pair after.
      await client.query(
        `UPDATE graph_nodes
            SET properties = properties || jsonb_build_object(
                  'status', 'dismissed',
                  'resolved_at', $3::text,
                  'resolved_by', $4::text,
                  'closed_reason', 'excerpt_deleted')
          WHERE tenant_id = $1
            AND type = 'ExcerptMergeCandidate'
            AND properties->>'status' = 'open'
            AND properties->'excerpt_pair' @> jsonb_build_array($2::text)`,
        [this.tenantId, hit.external_id, new Date().toISOString(), resolvedByOf(actor)],
      );

      await this.writeAclAudit(client, {
        memoryExternalId: memorableKnowledgeNodeId,
        actorIdariaUserId: actor.actorIdariaUserId,
        ...(actor.actorChannelIdentityId
          ? { actorChannelIdentityId: actor.actorChannelIdentityId }
          : {}),
        action: 'delete_excerpt',
        beforeOwners: owners,
        afterOwners: owners,
        ...(actor.reason ? { reason: actor.reason } : {}),
      });

      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async listPalaiaExcerptIdsForBulkMergeCheck(opts: {
    limit: number;
  }): Promise<string[]> {
    const limit = Math.max(1, Math.min(opts.limit, 500));
    const rows = await this.pool.query<{ external_id: string }>(
      `SELECT external_id
         FROM graph_nodes
        WHERE tenant_id = $1
          AND type = 'PalaiaExcerpt'
          AND embedding IS NOT NULL
          AND NOT (properties ? 'last_excerpt_merge_check_at')
        ORDER BY created_at ASC
        LIMIT $2`,
      [this.tenantId, limit],
    );
    return rows.rows.map((r) => r.external_id);
  }

  async countPalaiaExcerptMergeCheckBuckets(): Promise<{
    unchecked: number;
    alreadyChecked: number;
    withoutEmbedding: number;
  }> {
    const row = await this.pool.query<{
      unchecked: string;
      already_checked: string;
      without_embedding: string;
    }>(
      `SELECT
         count(*) FILTER (
           WHERE embedding IS NOT NULL
             AND NOT (properties ? 'last_excerpt_merge_check_at')
         )::text AS unchecked,
         count(*) FILTER (
           WHERE properties ? 'last_excerpt_merge_check_at'
         )::text AS already_checked,
         count(*) FILTER (WHERE embedding IS NULL)::text AS without_embedding
       FROM graph_nodes
       WHERE tenant_id = $1 AND type = 'PalaiaExcerpt'`,
      [this.tenantId],
    );
    const r = row.rows[0];
    return {
      unchecked: Number(r?.unchecked ?? '0'),
      alreadyChecked: Number(r?.already_checked ?? '0'),
      withoutEmbedding: Number(r?.without_embedding ?? '0'),
    };
  }

  async markPalaiaExcerptMergeChecked(
    excerptExternalId: string,
  ): Promise<void> {
    await this.pool.query(
      `UPDATE graph_nodes
          SET properties = jsonb_set(
                properties,
                '{last_excerpt_merge_check_at}',
                to_jsonb(now()::timestamptz),
                true
              )
        WHERE tenant_id = $1
          AND external_id = $2
          AND type = 'PalaiaExcerpt'`,
      [this.tenantId, excerptExternalId],
    );
  }

  // ─── Slice 11 — Topic clustering persistence ──────────────────────

  private hydrateTopic(row: {
    external_id: string;
    properties: TopicNode['props'];
  }): TopicNode {
    return {
      id: row.external_id,
      type: 'Topic' as const,
      props: row.properties,
    };
  }

  async listTopics(): Promise<TopicNode[]> {
    const rows = await this.pool.query<{
      external_id: string;
      properties: TopicNode['props'];
    }>(
      `SELECT external_id, properties
         FROM graph_nodes
        WHERE tenant_id = $1 AND type = 'Topic'
        ORDER BY (properties->>'member_count')::int DESC NULLS LAST,
                 properties->>'name' ASC`,
      [this.tenantId],
    );
    return rows.rows.map((r) => this.hydrateTopic(r));
  }

  async getTopic(externalId: string): Promise<TopicNode | null> {
    const rows = await this.pool.query<{
      external_id: string;
      properties: TopicNode['props'];
    }>(
      `SELECT external_id, properties
         FROM graph_nodes
        WHERE tenant_id = $1 AND external_id = $2 AND type = 'Topic'
        LIMIT 1`,
      [this.tenantId, externalId],
    );
    const hit = rows.rows[0];
    return hit ? this.hydrateTopic(hit) : null;
  }

  async listTopicMembers(topicExternalId: string): Promise<GraphNode[]> {
    const rows = await this.pool.query<NodeRow>(
      `SELECT ${NODE_COLUMNS.split(', ').map((c) => `mk.${c}`).join(', ')}
         FROM graph_nodes topic_node
         JOIN graph_edges e ON e.to_node = topic_node.id AND e.type = 'HAS_TOPIC'
         JOIN graph_nodes mk ON mk.id = e.from_node AND mk.type = 'MemorableKnowledge'
        WHERE topic_node.tenant_id = $1
          AND topic_node.external_id = $2
          AND topic_node.type = 'Topic'
        ORDER BY mk.created_at DESC`,
      [this.tenantId, topicExternalId],
    );
    return rows.rows.map(rowToNode);
  }

  async listMemorableKnowledgeWithEmbeddings(): Promise<
    Array<{ mk: GraphNode; embedding: number[] }>
  > {
    const rows = await this.pool.query<NodeRow & { embedding: string | null }>(
      `SELECT ${NODE_COLUMNS}, embedding::text AS embedding
         FROM graph_nodes
        WHERE tenant_id = $1
          AND type = 'MemorableKnowledge'
          AND embedding IS NOT NULL`,
      [this.tenantId],
    );
    const out: Array<{ mk: GraphNode; embedding: number[] }> = [];
    for (const row of rows.rows) {
      if (!row.embedding) continue;
      const text = row.embedding;
      // pgvector text format: `[0.1,0.2,…]`. Strip brackets, split, parse.
      const inner = text.startsWith('[') && text.endsWith(']')
        ? text.slice(1, -1)
        : text;
      const parts = inner.split(',');
      const vec: number[] = new Array(parts.length);
      let allFinite = true;
      for (let i = 0; i < parts.length; i++) {
        const n = Number.parseFloat(parts[i]!);
        if (!Number.isFinite(n)) {
          allFinite = false;
          break;
        }
        vec[i] = n;
      }
      if (!allFinite) continue;
      out.push({ mk: rowToNode(row), embedding: vec });
    }
    return out;
  }

  async deleteAllTopics(): Promise<number> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // graph_edges cascades on graph_nodes delete, but the FK is on
      // the internal uuid not external_id — fetch uuids first, then
      // delete edges + nodes in one transaction.
      const uuidRows = await client.query<{ id: string }>(
        `SELECT id FROM graph_nodes WHERE tenant_id = $1 AND type = 'Topic'`,
        [this.tenantId],
      );
      const uuids = uuidRows.rows.map((r) => r.id);
      if (uuids.length === 0) {
        await client.query('COMMIT');
        return 0;
      }
      await client.query(
        `DELETE FROM graph_edges
          WHERE tenant_id = $1
            AND type = 'HAS_TOPIC'
            AND to_node = ANY($2::uuid[])`,
        [this.tenantId, uuids],
      );
      const deleted = await client.query(
        `DELETE FROM graph_nodes
          WHERE tenant_id = $1 AND type = 'Topic'`,
        [this.tenantId],
      );
      await client.query('COMMIT');
      return deleted.rowCount ?? 0;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async createTopic(input: {
    name: string;
    description: string;
    namingSource: TopicNamingSource;
    memberMkIds: readonly string[];
  }): Promise<TopicNode> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');

      const now = new Date().toISOString();
      const externalId = topicNodeId(randomUUID());
      const props = validateNodeProps('Topic', {
        name: input.name,
        description: input.description,
        member_count: input.memberMkIds.length,
        created_at: now,
        updated_at: now,
        naming_source: input.namingSource,
      });
      const topicUuid = await this.upsertNode(client, {
        externalId,
        type: 'Topic',
        scope: null,
        userId: null,
        props,
      });

      if (input.memberMkIds.length > 0) {
        const mkRows = await client.query<{ id: string; external_id: string }>(
          `SELECT id, external_id FROM graph_nodes
            WHERE tenant_id = $1
              AND type = 'MemorableKnowledge'
              AND external_id = ANY($2::text[])`,
          [this.tenantId, input.memberMkIds],
        );
        for (const mk of mkRows.rows) {
          await this.upsertEdge(client, {
            type: 'HAS_TOPIC',
            fromUuid: mk.id,
            toUuid: topicUuid,
          });
        }
      }

      await client.query('COMMIT');
      return {
        id: externalId,
        type: 'Topic' as const,
        props: props as TopicNode['props'],
      };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  // ─── Slice 11.5 — Dev-UI overlays over Slice 9/10/11 nodes ───────

  async listTopicMembershipEdges(): Promise<
    Array<{ from: string; to: string }>
  > {
    const rows = await this.pool.query<{ from_xid: string; to_xid: string }>(
      `SELECT mk.external_id AS from_xid, tp.external_id AS to_xid
         FROM graph_edges e
         JOIN graph_nodes mk ON mk.id = e.from_node
         JOIN graph_nodes tp ON tp.id = e.to_node
        WHERE e.tenant_id = $1
          AND e.type = 'HAS_TOPIC'
          AND mk.type = 'MemorableKnowledge'
          AND tp.type = 'Topic'`,
      [this.tenantId],
    );
    return rows.rows.map((r) => ({ from: r.from_xid, to: r.to_xid }));
  }

  async listAllIssues(opts?: { status?: InconsistencyStatus }): Promise<{
    inconsistencies: InconsistencyNode[];
    mergeCandidates: MergeCandidateNode[];
    excerptMergeCandidates: ExcerptMergeCandidateNode[];
    edges: Array<{
      from: string;
      to: string;
      type: 'CONFLICTS_WITH' | 'DUPLICATE_OF' | 'DUPLICATE_EXCERPT_OF';
    }>;
  }> {
    const statusFilter = opts?.status ?? null;

    const [incRows, mcRows, emcRows, edgeRows] = await Promise.all([
      this.pool.query<{
        external_id: string;
        properties: InconsistencyNode['props'] & { mk_pair: [string, string] };
      }>(
        `SELECT external_id, properties
           FROM graph_nodes
          WHERE tenant_id = $1 AND type = 'Inconsistency'
            AND ($2::text IS NULL OR properties->>'status' = $2)
          ORDER BY external_id DESC`,
        [this.tenantId, statusFilter],
      ),
      this.pool.query<{
        external_id: string;
        properties: MergeCandidateNode['props'] & { mk_pair: [string, string] };
      }>(
        `SELECT external_id, properties
           FROM graph_nodes
          WHERE tenant_id = $1 AND type = 'MergeCandidate'
            AND ($2::text IS NULL OR properties->>'status' = $2)
          ORDER BY external_id DESC`,
        [this.tenantId, statusFilter],
      ),
      this.pool.query<{
        external_id: string;
        properties: ExcerptMergeCandidateNode['props'] & {
          excerpt_pair: [string, string];
        };
      }>(
        `SELECT external_id, properties
           FROM graph_nodes
          WHERE tenant_id = $1 AND type = 'ExcerptMergeCandidate'
            AND ($2::text IS NULL OR properties->>'status' = $2)
          ORDER BY external_id DESC`,
        [this.tenantId, statusFilter],
      ),
      this.pool.query<{
        from_xid: string;
        to_xid: string;
        edge_type: 'CONFLICTS_WITH' | 'DUPLICATE_OF' | 'DUPLICATE_EXCERPT_OF';
      }>(
        `SELECT src.external_id AS from_xid,
                dst.external_id AS to_xid,
                e.type AS edge_type
           FROM graph_edges e
           JOIN graph_nodes src ON src.id = e.from_node
           JOIN graph_nodes dst ON dst.id = e.to_node
          WHERE e.tenant_id = $1
            AND (
              (e.type IN ('CONFLICTS_WITH', 'DUPLICATE_OF')
                 AND src.type IN ('Inconsistency', 'MergeCandidate')
                 AND dst.type = 'MemorableKnowledge')
              OR (e.type = 'DUPLICATE_EXCERPT_OF'
                 AND src.type = 'ExcerptMergeCandidate'
                 AND dst.type = 'PalaiaExcerpt')
            )`,
        [this.tenantId],
      ),
    ]);

    const inconsistencies: InconsistencyNode[] = [];
    for (const r of incRows.rows) {
      const node = this.hydrateInconsistency(r.external_id, r.properties);
      if (node) inconsistencies.push(node);
    }
    const mergeCandidates: MergeCandidateNode[] = [];
    for (const r of mcRows.rows) {
      const node = this.hydrateMergeCandidate(r.external_id, r.properties);
      if (node) mergeCandidates.push(node);
    }
    const excerptMergeCandidates: ExcerptMergeCandidateNode[] = [];
    for (const r of emcRows.rows) {
      const node = this.hydrateExcerptMergeCandidate(
        r.external_id,
        r.properties,
      );
      if (node) excerptMergeCandidates.push(node);
    }
    return {
      inconsistencies,
      mergeCandidates,
      excerptMergeCandidates,
      edges: edgeRows.rows.map((r) => ({
        from: r.from_xid,
        to: r.to_xid,
        type: r.edge_type,
      })),
    };
  }

  async listMemoryAclAudit(
    memorableKnowledgeNodeId: string,
    opts: { limit?: number } = {},
  ): Promise<AclAuditEntry[]> {
    const limit = Math.max(1, Math.min(opts.limit ?? 100, 500));
    const rows = await this.pool.query<{
      id: string;
      memory_external_id: string;
      actor_idaria_user_id: string;
      actor_channel_identity_id: string | null;
      action: AclAction;
      before_owners: unknown;
      after_owners: unknown;
      reason: string | null;
      created_at: Date;
    }>(
      `SELECT id, memory_external_id, actor_idaria_user_id,
              actor_channel_identity_id, action,
              before_owners, after_owners, reason, created_at
       FROM memory_acl_audit
       WHERE tenant_id = $1 AND memory_external_id = $2
       ORDER BY created_at DESC
       LIMIT $3`,
      [this.tenantId, memorableKnowledgeNodeId, limit],
    );
    return rows.rows.map((r) => ({
      id: r.id,
      memoryExternalId: r.memory_external_id,
      actorIdariaUserId: r.actor_idaria_user_id,
      ...(r.actor_channel_identity_id
        ? { actorChannelIdentityId: r.actor_channel_identity_id }
        : {}),
      action: r.action,
      beforeOwners: Array.isArray(r.before_owners)
        ? (r.before_owners as string[])
        : [],
      afterOwners:
        r.after_owners === null
          ? null
          : Array.isArray(r.after_owners)
            ? (r.after_owners as string[])
            : [],
      ...(r.reason ? { reason: r.reason } : {}),
      createdAt:
        r.created_at instanceof Date
          ? r.created_at.toISOString()
          : String(r.created_at),
    }));
  }

  async listMemoriesForScope(
    scope: string | undefined,
    opts: ListMemoriesForScopeOptions = {},
  ): Promise<MemoriesProvenanceView> {
    const limit = Math.max(1, Math.min(opts.limit ?? 200, 500));
    const includeExcerpts = opts.includeExcerpts !== false;
    const scopeArg = scope ?? null;

    // Step 1: anchor MK UUIDs. When a scope is given, only MKs whose
    // DERIVED_FROM provenance lands in a Turn of that scope qualify; in
    // __ALL__ mode every MK is eligible (newest first, capped by limit).
    const mkRows = await this.pool.query<NodeRow>(
      `
      SELECT ${NODE_COLUMNS.split(', ')
        .map((c) => `mk.${c}`)
        .join(', ')}
      FROM graph_nodes mk
      WHERE mk.tenant_id = $1
        AND mk.type = 'MemorableKnowledge'
        AND (
          $2::text IS NULL
          OR EXISTS (
            SELECT 1
            FROM graph_edges e
            JOIN graph_nodes t ON t.id = e.to_node
            WHERE e.from_node = mk.id
              AND e.type = 'DERIVED_FROM'
              AND e.tenant_id = $1
              AND t.tenant_id = $1
              AND t.type = 'Turn'
              AND t.scope = $2
          )
        )
      ORDER BY mk.created_at DESC
      LIMIT $3
      `,
      [this.tenantId, scopeArg, limit],
    );

    if (mkRows.rows.length === 0) {
      return { memories: [], edges: [] };
    }

    const mkExtIdByUuid = new Map<string, string>();
    const mkNodeByExtId = new Map<string, GraphNode>();
    const mkUuids: string[] = [];
    for (const r of mkRows.rows) {
      const node = rowToNode(r);
      mkExtIdByUuid.set(r.id, node.id);
      mkNodeByExtId.set(node.id, node);
      mkUuids.push(r.id);
    }

    // Step 2: load Lvl-1 neighbours (Turn / User / Entity) of every MK.
    const lvl1Rows = await this.pool.query<
      NodeRow & { from_uuid: string; edge_type: string }
    >(
      `
      SELECT e.from_node AS from_uuid,
             e.type      AS edge_type,
             ${NODE_COLUMNS.split(', ')
               .map((c) => `n.${c}`)
               .join(', ')}
      FROM graph_edges e
      JOIN graph_nodes n ON n.id = e.to_node
      WHERE e.tenant_id = $1
        AND e.from_node = ANY($2::uuid[])
        AND e.type IN ('DERIVED_FROM', 'INVOLVED', 'REQUIRES')
        AND n.tenant_id = $1
      `,
      [this.tenantId, mkUuids],
    );

    const level1ByMk = new Map<string, GraphNode[]>();
    const turnUuidsByMk = new Map<string, string[]>();
    const turnExtIdByUuid = new Map<string, string>();
    const edges: MemoryProvenanceEdge[] = [];

    for (const r of lvl1Rows.rows) {
      const mkExtId = mkExtIdByUuid.get(r.from_uuid);
      if (mkExtId === undefined) continue;
      const node = rowToNode(r);
      const list = level1ByMk.get(mkExtId) ?? [];
      list.push(node);
      level1ByMk.set(mkExtId, list);
      edges.push({
        from: mkExtId,
        to: node.id,
        type: r.edge_type as GraphEdgeType,
      });
      if (r.edge_type === 'DERIVED_FROM' && node.type === 'Turn') {
        turnExtIdByUuid.set(r.id, node.id);
        const turns = turnUuidsByMk.get(mkExtId) ?? [];
        turns.push(r.id);
        turnUuidsByMk.set(mkExtId, turns);
      }
    }

    // Step 3: Lvl-2 = Session via IN_SESSION from every Lvl-1 Turn.
    const allTurnUuids = [...turnExtIdByUuid.keys()];
    const level2ByMk = new Map<string, GraphNode[]>();
    if (allTurnUuids.length > 0) {
      const sessionRows = await this.pool.query<
        NodeRow & { from_uuid: string; edge_type: string }
      >(
        `
        SELECT e.from_node AS from_uuid,
               e.type      AS edge_type,
               ${NODE_COLUMNS.split(', ')
                 .map((c) => `n.${c}`)
                 .join(', ')}
        FROM graph_edges e
        JOIN graph_nodes n ON n.id = e.to_node
        WHERE e.tenant_id = $1
          AND e.from_node = ANY($2::uuid[])
          AND e.type = 'IN_SESSION'
          AND n.tenant_id = $1
          AND n.type = 'Session'
        `,
        [this.tenantId, allTurnUuids],
      );

      const sessionsByTurnExtId = new Map<string, GraphNode[]>();
      for (const r of sessionRows.rows) {
        const turnExtId = turnExtIdByUuid.get(r.from_uuid);
        if (turnExtId === undefined) continue;
        const node = rowToNode(r);
        const list = sessionsByTurnExtId.get(turnExtId) ?? [];
        list.push(node);
        sessionsByTurnExtId.set(turnExtId, list);
        edges.push({
          from: turnExtId,
          to: node.id,
          type: 'IN_SESSION',
        });
      }

      for (const [mkExtId, turnUuids] of turnUuidsByMk) {
        const sessions: GraphNode[] = [];
        const seen = new Set<string>();
        for (const tUuid of turnUuids) {
          const tExtId = turnExtIdByUuid.get(tUuid);
          if (tExtId === undefined) continue;
          for (const s of sessionsByTurnExtId.get(tExtId) ?? []) {
            if (seen.has(s.id)) continue;
            seen.add(s.id);
            sessions.push(s);
          }
        }
        if (sessions.length > 0) level2ByMk.set(mkExtId, sessions);
      }
    }

    // Step 4: Excerpts whose parent MK lives in the result set.
    const excerptRowsByMk = new Map<string, GraphNode[]>();
    if (includeExcerpts) {
      const excerptRows = await this.pool.query<
        NodeRow & { to_uuid: string }
      >(
        `
        SELECT e.to_node AS to_uuid,
               ${NODE_COLUMNS.split(', ')
                 .map((c) => `ex.${c}`)
                 .join(', ')}
        FROM graph_edges e
        JOIN graph_nodes ex ON ex.id = e.from_node
        WHERE e.tenant_id = $1
          AND e.to_node = ANY($2::uuid[])
          AND e.type = 'EXCERPT_OF'
          AND ex.tenant_id = $1
          AND ex.type = 'PalaiaExcerpt'
        ORDER BY (ex.properties->>'position')::int ASC NULLS LAST
        `,
        [this.tenantId, mkUuids],
      );

      for (const r of excerptRows.rows) {
        const mkExtId = mkExtIdByUuid.get(r.to_uuid);
        if (mkExtId === undefined) continue;
        const node = rowToNode(r);
        const list = excerptRowsByMk.get(mkExtId) ?? [];
        list.push(node);
        excerptRowsByMk.set(mkExtId, list);
        edges.push({
          from: node.id,
          to: mkExtId,
          type: 'EXCERPT_OF',
        });
      }
    }

    // Assemble per-memory provenance views — MKs first (sorted as they
    // came out of step 1), then their excerpts attached.
    const memories: MemoryWithAncestors[] = [];
    for (const r of mkRows.rows) {
      const mkExtId = r.external_id;
      const mkNode = mkNodeByExtId.get(mkExtId);
      if (!mkNode) continue;
      const mkLevel1 = level1ByMk.get(mkExtId) ?? [];
      const mkLevel2 = level2ByMk.get(mkExtId) ?? [];
      memories.push({ node: mkNode, level1: mkLevel1, level2: mkLevel2 });
      for (const ex of excerptRowsByMk.get(mkExtId) ?? []) {
        memories.push({
          node: ex,
          level1: [mkNode],
          level2: mkLevel1,
        });
      }
    }

    return { memories, edges };
  }

  async getMemorableKnowledgeSubgraph(
    rootExternalIds: string[],
    opts: { maxHops?: number; maxNodes?: number } = {},
  ): Promise<{ nodes: KgWalkNode[]; edges: KgWalkEdge[] }> {
    const maxHops = Math.max(1, Math.min(opts.maxHops ?? 2, 6));
    const maxNodes = Math.max(1, Math.min(opts.maxNodes ?? 40, 500));

    const roots = [...new Set(rootExternalIds)].filter(
      (id) => typeof id === 'string' && id.length > 0,
    );
    if (roots.length === 0) return { nodes: [], edges: [] };

    // Resolve root external_ids → UUIDs (tenant-scoped). BFS runs on UUIDs;
    // we map back to external_ids for the payload. Only roots that exist in
    // this tenant seed the walk.
    const rootRows = await this.pool.query<NodeRow>(
      `SELECT ${NODE_COLUMNS}
         FROM graph_nodes
        WHERE tenant_id = $1 AND external_id = ANY($2::text[])`,
      [this.tenantId, roots],
    );
    if (rootRows.rows.length === 0) return { nodes: [], edges: [] };

    // BFS bookkeeping keyed on UUID. `distance` = BFS layer of the node.
    const nodeRowByUuid = new Map<string, NodeRow>();
    const distanceByUuid = new Map<string, number>();
    let frontier: string[] = [];
    for (const r of rootRows.rows) {
      nodeRowByUuid.set(r.id, r);
      distanceByUuid.set(r.id, 0);
      frontier.push(r.id);
    }

    // Edge accumulation. Key dedupes parallel discoveries; `hop` is the layer
    // at which the edge was first crossed = distance(nearer endpoint) + 1.
    const edgeByKey = new Map<
      string,
      { from: string; to: string; type: string; hop: number }
    >();

    for (let hop = 1; hop <= maxHops; hop++) {
      if (frontier.length === 0) break;
      if (nodeRowByUuid.size >= maxNodes) break;

      // Pull every edge incident on the current frontier (both directions),
      // tenant-scoped, plus the neighbour node row in one round-trip.
      const rows = await this.pool.query<
        NodeRow & {
          edge_from: string;
          edge_to: string;
          edge_type: string;
          neighbour_uuid: string;
        }
      >(
        `
        SELECT e.from_node AS edge_from,
               e.to_node   AS edge_to,
               e.type      AS edge_type,
               n.id        AS neighbour_uuid,
               ${NODE_COLUMNS.split(', ')
                 .map((c) => `n.${c}`)
                 .join(', ')}
        FROM graph_edges e
        JOIN graph_nodes n
          ON n.id = CASE WHEN e.from_node = ANY($2::uuid[])
                         THEN e.to_node ELSE e.from_node END
        WHERE e.tenant_id = $1
          AND (e.from_node = ANY($2::uuid[]) OR e.to_node = ANY($2::uuid[]))
          AND n.tenant_id = $1
        `,
        [this.tenantId, frontier],
      );

      const nextFrontier: string[] = [];
      for (const r of rows.rows) {
        // Record the edge once. Both endpoints must end up emitted, so we
        // only keep edges whose neighbour we can also admit (checked below).
        const key = `${r.edge_from}|${r.edge_type}|${r.edge_to}`;
        const neighbourUuid = r.neighbour_uuid;

        const isNew = !nodeRowByUuid.has(neighbourUuid);
        if (isNew) {
          if (nodeRowByUuid.size >= maxNodes) {
            // Cap reached — drop this neighbour AND its edge (no dangling).
            continue;
          }
          nodeRowByUuid.set(neighbourUuid, r);
          distanceByUuid.set(neighbourUuid, hop);
          nextFrontier.push(neighbourUuid);
        }
        if (!edgeByKey.has(key)) {
          edgeByKey.set(key, {
            from: r.edge_from,
            to: r.edge_to,
            type: r.edge_type,
            hop,
          });
        }
      }
      frontier = nextFrontier;
    }

    // Map UUID-keyed accumulators → external-id payload. Drop any edge whose
    // endpoint did not make the node cut (cap-induced) so the payload is
    // always internally consistent.
    const extIdByUuid = new Map<string, string>();
    const nodes: KgWalkNode[] = [];
    for (const [uuid, row] of nodeRowByUuid) {
      const node = rowToNode(row);
      extIdByUuid.set(uuid, node.id);
      nodes.push({
        id: node.id,
        label: kgWalkLabel(node),
        kind: node.type,
      });
    }

    const edges: KgWalkEdge[] = [];
    for (const e of edgeByKey.values()) {
      const from = extIdByUuid.get(e.from);
      const to = extIdByUuid.get(e.to);
      if (from === undefined || to === undefined) continue;
      edges.push({ from, to, type: e.type, hop: e.hop });
    }

    return { nodes, edges };
  }

  async findEntities(opts: FindEntitiesOptions): Promise<GraphNode[]> {
    const limit = Math.max(1, Math.min(opts.limit ?? 25, 200));
    const model = opts.model.trim();
    if (model.length === 0) return [];
    // Exact-id identity (plugin-api 1.21.0). `->>` yields text for a JSON
    // number and a JSON string alike, so '7' matches an id stored as 7 or
    // "7". An empty id names no record.
    const idFilter = opts.id === undefined ? null : String(opts.id).trim();
    if (idFilter !== null && idFilter.length === 0) return [];
    const nameFilter = opts.nameContains?.trim();
    const hasName = nameFilter !== undefined && nameFilter.length > 0;
    const like = hasName ? `%${nameFilter}%` : null;

    const rows = await this.pool.query<NodeRow>(
      `
      SELECT ${NODE_COLUMNS}
      FROM graph_nodes
      WHERE tenant_id = $1
        AND type IN ('OdooEntity', 'ConfluencePage')
        AND properties->>'model' = $2
        AND ($5::text IS NULL OR properties->>'id' = $5)
        AND (
          $3::text IS NULL
          OR (properties->>'displayName') ILIKE $3
          OR (properties->>'id')         ILIKE $3
        )
      ORDER BY properties->>'displayName' ASC NULLS LAST
      LIMIT $4
      `,
      [this.tenantId, model, like, limit, idFilter],
    );
    return rows.rows.map(rowToNode);
  }

  async findEntityCapturedTurns(
    opts: EntityCapturedTurnsOptions,
  ): Promise<EntityCapturedTurnsHit[]> {
    const terms = opts.terms
      .map((t) => t.trim())
      .filter((t) => t.length >= 2);
    if (terms.length === 0) return [];
    const audienceOwners = audienceFilter(opts.audienceOwners);
    if (audienceOwners === EMPTY_AUDIENCE) return [];

    const perEntityLimit = Math.max(1, Math.min(opts.perEntityLimit ?? 2, 10));
    const entityLimit = Math.max(1, Math.min(opts.entityLimit ?? 5, 25));
    const userIdFilter = opts.userId ?? null;
    const excludeScope = opts.excludeScope ?? null;
    const agentScopePrefix = opts.agentScopePrefix ?? null;
    const likeTerms = terms.map((t) => `%${t}%`);
    const exactTerms = terms;

    // Match entities by displayName OR id (exact). Trigram index on the JSON
    // expression makes the ILIKE branch fast; the equality branch uses the
    // dedicated id trigram index or falls back to a seq scan on a small set.
    const entityRows = await this.pool.query<NodeRow>(
      `
      SELECT ${NODE_COLUMNS}
      FROM graph_nodes
      WHERE tenant_id = $1
        AND type IN ('OdooEntity', 'ConfluencePage')
        AND (
          (properties->>'displayName') ILIKE ANY($2::text[])
          OR (properties->>'id') = ANY($3::text[])
        )
      LIMIT $4
      `,
      [this.tenantId, likeTerms, exactTerms, entityLimit],
    );

    if (entityRows.rows.length === 0) return [];

    const hits: EntityCapturedTurnsHit[] = [];
    for (const row of entityRows.rows) {
      const turnRows = await this.pool.query<{
        external_id: string;
        scope: string;
        properties: Record<string, unknown>;
      }>(
        `
        SELECT t.external_id, t.scope, t.properties
        FROM graph_edges e
        JOIN graph_nodes t ON t.id = e.from_node
        WHERE e.tenant_id = $1
          AND e.type = 'CAPTURED'
          AND e.to_node = $2
          AND t.type = 'Turn'
          AND ($3::text IS NULL OR t.user_id = $3)
          AND ($4::text IS NULL OR t.scope <> $4)
          -- #1096 — see searchTurns. A tail-only ingest writes no entityRefs,
          -- so this only guards backfilled or legacy CAPTURED edges.
          AND COALESCE((t.properties->>'tailOnly')::boolean, FALSE) = FALSE
          -- Per-orchestrator isolation: the entity NODE stays global (shared
          -- vocabulary), but entity-anchored recall only surfaces turns of
          -- the active Agent. Closes the cross-agent entity-recall leak.
          AND ($6::text IS NULL
            OR t.scope LIKE $6 || '%'
            OR ($6 = 'default::' AND t.scope NOT LIKE '%::%'))
          -- Member-scoped memory (see searchTurns).
          AND ($7::jsonb IS NULL OR t.properties @> jsonb_build_object('owners', $7::jsonb))
          -- #1507 — see searchTurns.
          AND (NOT $8::boolean OR COALESCE((t.properties->>'unprotected')::boolean, FALSE) = FALSE)
        ORDER BY (t.properties->>'time') DESC
        LIMIT $5
        `,
        [
          this.tenantId,
          row.id,
          userIdFilter,
          excludeScope,
          perEntityLimit,
          agentScopePrefix,
          audienceOwners,
          opts.excludeUnprotected === true,
        ],
      );

      if (turnRows.rows.length === 0) continue;

      hits.push({
        entity: rowToNode(row),
        turns: turnRows.rows.map((t) => {
          // OB-73 — credit each Turn surfaced via entity-anchored recall.
          this.accessTracker?.markAccessed(t.external_id);
          return {
            turnId: t.external_id,
            scope: t.scope,
            time: String(t.properties['time'] ?? ''),
            userMessage: String(t.properties['userMessage'] ?? ''),
            assistantAnswer: String(t.properties['assistantAnswer'] ?? ''),
          };
        }),
      });
    }

    return hits;
  }

  // -------------------------------------------------------------------------

  private async findNodeByExternalId(
    externalId: string,
  ): Promise<NodeRow | null> {
    const result = await this.pool.query<NodeRow>(
      `SELECT ${NODE_COLUMNS}
       FROM graph_nodes WHERE tenant_id = $1 AND external_id = $2`,
      [this.tenantId, externalId],
    );
    return result.rows[0] ?? null;
  }

  private async upsertNode(
    client: PoolClient,
    params: {
      externalId: string;
      type: GraphNodeType;
      scope: string | null;
      userId?: string | null;
      props: Record<string, unknown>;
      mergeProps?: Record<string, unknown>;
      // OB-71 — optional palaia overrides. When undefined, the schema
      // defaults (`memory`/`team`/NULL) take over on insert and the row
      // is left unchanged on conflict. When provided, they overwrite the
      // dedicated columns so a re-classification (e.g. user-edited hint)
      // can update the verdict without touching `properties`.
      entryType?: string;
      visibility?: string;
      significance?: number | null;
      // Durable-curation marker → top-level `manually_authored` column. When
      // undefined, the schema default (false) takes over on insert and the row
      // is left unchanged on conflict. When provided, it overwrites the column
      // so the durable-promotion pipeline can flip an existing MK to durable.
      manuallyAuthored?: boolean;
    },
  ): Promise<string> {
    const palaiaSet = [
      params.entryType !== undefined ? `entry_type = $8` : null,
      params.visibility !== undefined ? `visibility = $9` : null,
      params.significance !== undefined ? `significance = $10` : null,
      params.manuallyAuthored !== undefined ? `manually_authored = $11` : null,
    ]
      .filter((s): s is string => s !== null)
      .join(', ');
    const updateClause = palaiaSet ? `, ${palaiaSet}` : '';
    const result = await client.query<{ id: string }>(
      `
      INSERT INTO graph_nodes (external_id, type, tenant_id, scope, user_id, properties, entry_type, visibility, significance, manually_authored)
      VALUES ($1, $2, $3, $4, $5, $6::jsonb,
              COALESCE($8::text, 'memory'),
              COALESCE($9::text, 'team'),
              $10::real,
              COALESCE($11::boolean, false))
      ON CONFLICT (tenant_id, external_id) DO UPDATE
        SET properties = graph_nodes.properties || EXCLUDED.properties || $7::jsonb,
            scope = COALESCE(EXCLUDED.scope, graph_nodes.scope),
            user_id = COALESCE(EXCLUDED.user_id, graph_nodes.user_id)${updateClause}
      RETURNING id
      `,
      [
        params.externalId,
        params.type,
        this.tenantId,
        params.scope,
        params.userId ?? null,
        JSON.stringify(params.props),
        JSON.stringify(params.mergeProps ?? {}),
        params.entryType ?? null,
        params.visibility ?? null,
        params.significance ?? null,
        params.manuallyAuthored ?? null,
      ],
    );
    const id = result.rows[0]?.id;
    if (!id) throw new Error('upsertNode: missing id in result');
    return id;
  }

  private async upsertEdge(
    client: PoolClient,
    params: {
      type: GraphEdgeType;
      fromUuid: string;
      toUuid: string;
      props?: Record<string, unknown>;
    },
  ): Promise<void> {
    await client.query(
      `
      INSERT INTO graph_edges (type, from_node, to_node, tenant_id, properties)
      VALUES ($1, $2, $3, $4, $5::jsonb)
      ON CONFLICT (tenant_id, from_node, to_node, type) DO NOTHING
      `,
      [
        params.type,
        params.fromUuid,
        params.toUuid,
        this.tenantId,
        JSON.stringify(params.props ?? {}),
      ],
    );
  }

  /**
   * Maintain the chronological NEXT_TURN chain within a session incrementally.
   * Finds the immediate predecessor/successor of the new turn by time, repoints
   * edges around it, and skips a full chain rebuild — O(log n) per ingest.
   */
  private async rebuildNextTurnLinks(
    client: PoolClient,
    scope: string,
    current: { turnUuid: string; time: string },
  ): Promise<void> {
    const prev = await client.query<{ id: string }>(
      `
      SELECT id FROM graph_nodes
      WHERE tenant_id = $1 AND type = 'Turn' AND scope = $2
        AND (properties->>'time') < $3
      ORDER BY (properties->>'time') DESC
      LIMIT 1
      `,
      [this.tenantId, scope, current.time],
    );
    const next = await client.query<{ id: string }>(
      `
      SELECT id FROM graph_nodes
      WHERE tenant_id = $1 AND type = 'Turn' AND scope = $2
        AND (properties->>'time') > $3
      ORDER BY (properties->>'time') ASC
      LIMIT 1
      `,
      [this.tenantId, scope, current.time],
    );

    const prevUuid = prev.rows[0]?.id ?? null;
    const nextUuid = next.rows[0]?.id ?? null;

    if (prevUuid && nextUuid) {
      await client.query(
        `DELETE FROM graph_edges
         WHERE tenant_id = $1 AND type = 'NEXT_TURN'
           AND from_node = $2 AND to_node = $3`,
        [this.tenantId, prevUuid, nextUuid],
      );
    }
    if (prevUuid) {
      await this.upsertEdge(client, {
        type: 'NEXT_TURN',
        fromUuid: prevUuid,
        toUuid: current.turnUuid,
      });
    }
    if (nextUuid) {
      await this.upsertEdge(client, {
        type: 'NEXT_TURN',
        fromUuid: current.turnUuid,
        toUuid: nextUuid,
      });
    }
  }
}

/**
 * Per-type label keys for {@link kgWalkLabel}. The KG-walk list should show the
 * SEMANTIC content of a node, not its type repeated — so for the types whose
 * meaning lives in a non-generic property we name that field explicitly. These
 * are tried before the generic keys.
 */
export const KG_WALK_LABEL_KEYS: Record<string, readonly string[]> = {
  Turn: ['userMessage', 'assistantAnswer'],
  PalaiaExcerpt: ['text'],
  Plan: ['goal', 'summary'],
  PlanStep: ['goal'],
  Inconsistency: ['summary'],
};

/** Generic human-label fields tried for every node type after the per-type set. */
const KG_WALK_GENERIC_LABEL_KEYS = [
  'summary',
  'name',
  'title',
  'displayName',
  'text',
  'goal',
  'content',
  'message',
] as const;

/**
 * KG-walk node label — surfaces the node's SEMANTIC content for the chat
 * visualization rather than its bare type. Tries the per-type keys
 * ({@link KG_WALK_LABEL_KEYS}, e.g. a Turn's `userMessage` or a PalaiaExcerpt's
 * `text`) first, then the generic human fields, and only falls back to the
 * node `type` when nothing readable exists. Whitespace is collapsed and the
 * result is length-capped so the payload stays small for the frontend.
 */
export function kgWalkLabel(node: GraphNode): string {
  const props = node.props as Record<string, unknown>;
  const keys = [
    ...(KG_WALK_LABEL_KEYS[node.type] ?? []),
    ...KG_WALK_GENERIC_LABEL_KEYS,
  ];
  for (const key of keys) {
    const v = props[key];
    if (typeof v === 'string' && v.trim().length > 0) {
      const t = v.trim().replace(/\s+/g, ' ');
      return t.length > 120 ? `${t.slice(0, 117)}…` : t;
    }
  }
  return node.type;
}

export function rowToNode(row: NodeRow): GraphNode {
  const node: GraphNode = {
    id: row.external_id,
    type: row.type as GraphNodeType,
    props: row.properties,
  };
  // Palaia uplift (OB-70). Project only when the SELECT included the column —
  // tighter projections (search/FTS/embedding paths) skip these for now. New
  // rows always carry NOT-NULL defaults; pre-migration rows would too once the
  // ALTER TABLE … DEFAULT backfill ran in 0007. The nullable axes
  // (accessed_at/content_hash/significance/task_status) stay null for legacy
  // rows until the OB-80 backfill catches up.
  if (row.entry_type !== undefined) {
    node.entryType = row.entry_type as EntryType;
  }
  if (row.visibility !== undefined) {
    node.visibility = row.visibility as Visibility;
  }
  if (row.tier !== undefined) {
    node.tier = row.tier as Tier;
  }
  if (row.accessed_at !== undefined) {
    const v = row.accessed_at;
    node.accessedAt =
      v === null ? null : v instanceof Date ? v.toISOString() : String(v);
  }
  if (row.access_count !== undefined) {
    node.accessCount = Number(row.access_count);
  }
  if (row.decay_score !== undefined) {
    node.decayScore = Number(row.decay_score);
  }
  if (row.content_hash !== undefined) {
    node.contentHash = row.content_hash;
  }
  if (row.manually_authored !== undefined) {
    node.manuallyAuthored = Boolean(row.manually_authored);
  }
  if (row.task_status !== undefined) {
    node.taskStatus =
      row.task_status === null ? null : (row.task_status as TaskStatus);
  }
  if (row.significance !== undefined) {
    node.significance =
      row.significance === null ? null : Number(row.significance);
  }
  return node;
}

/**
 * Serialises a numeric vector in the literal form pgvector's `::vector` cast
 * accepts (`"[1.2,3.4,…]"`). Using a string literal + cast keeps us out of
 * any driver-side binary-vector encoding so the same path works against
 * vanilla pgvector (via `pg`) and Neon's pooled endpoints alike.
 */
/** Sentinel for "an audience was given and it is empty" — matches nothing. */
const EMPTY_AUDIENCE = Symbol('empty-audience');

/**
 * Member-scoped memory — the SQL parameter for an `audienceOwners` option.
 * `null` = no owner filter; a JSON array = `properties @> {"owners": …}`, which
 * the `graph_nodes_props_gin` index serves. An empty audience is not "no
 * filter": the caller returns no rows without querying.
 */
function audienceFilter(
  audience: readonly string[] | undefined,
): string | null | typeof EMPTY_AUDIENCE {
  if (audience === undefined) return null;
  const members = canonicalOwners(audience);
  return members.length === 0 ? EMPTY_AUDIENCE : JSON.stringify(members);
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * ADR-0190 — who an audit row names: the kernel job (nil uuid + its
 * `system:<job>` label) when `systemActor` is set, else the person.
 */
function auditActorOf(actor: AclMutationOptions): {
  actorIdariaUserId: string;
  actorChannelIdentityId?: string;
} {
  if (actor.systemActor) {
    return {
      actorIdariaUserId: SYSTEM_ACTOR_IDARIA_USER_ID,
      actorChannelIdentityId: actor.systemActor,
    };
  }
  return {
    actorIdariaUserId: actor.actorIdariaUserId,
    ...(actor.actorChannelIdentityId
      ? { actorChannelIdentityId: actor.actorChannelIdentityId }
      : {}),
  };
}

/** ADR-0190 — `resolved_by` of a pair: the person's uuid, null for a job. */
function resolvedByOf(actor: AclMutationOptions): string | null {
  if (actor.systemActor) return null;
  return UUID_RE.test(actor.actorIdariaUserId) ? actor.actorIdariaUserId : null;
}

function vectorLiteral(v: readonly number[]): string {
  // Scientific notation is rejected by pgvector's parser — toFixed() keeps us
  // in plain decimal. 6 significant digits are far more precision than cosine
  // similarity actually needs.
  const parts = v.map((x) => {
    if (!Number.isFinite(x)) return '0';
    return x.toFixed(6);
  });
  return `[${parts.join(',')}]`;
}

/** The link props of a link target (ADR-0225, ADR-0300); refuses a target that names neither or both. */
function linkTargetProps(target: { userId?: string; directoryPersonId?: string }): Record<string, string> {
  const userId = target.userId?.trim() ?? '';
  const personId = target.directoryPersonId?.trim() ?? '';
  if ((userId === '') === (personId === '')) {
    throw Object.assign(new Error('invalid_link_target'), { code: 'invalid_link_target' });
  }
  return userId !== '' ? { linkedUserId: userId } : { linkedDirectoryPersonId: personId };
}
