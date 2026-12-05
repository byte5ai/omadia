import type { EntityRef } from './entityRef.js';
import type {
  CreateInconsistencyInput,
  InconsistencyNode,
  InconsistencyResolution,
  InconsistencyStatus,
  ListInconsistenciesOptions,
} from './inconsistency.js';
import type {
  CreateMergeCandidateInput,
  ListMergeCandidatesOptions,
  MergeCandidateNode,
  MergeCandidateResolution,
} from './mergeCandidate.js';
import type { TopicNamingSource, TopicNode } from './topic.js';
import type {
  CreateExcerptMergeCandidateInput,
  ExcerptMergeCandidateNode,
  ExcerptMergeResolution,
  ListExcerptMergeCandidatesOptions,
} from './excerptMerge.js';

/**
 * The knowledge-graph surface the rest of the middleware talks to. Ingests
 * are driven from the session logger on every completed turn; queries feed
 * the dev UI's graph view and (later) an agent-facing tool. The interface
 * is intentionally narrow so an in-memory implementation, a Kùzu-embedded
 * store, or a Neo4j/FalkorDB-backed sidecar can be swapped without touching
 * callers.
 */
export interface KnowledgeGraph {
  ingestTurn(turn: TurnIngest): Promise<TurnIngestResult>;
  /**
   * Spec 2042 — patches a written Turn without classifying it again (no
   * capture filter, no significance model call): the identity guard's
   * verdict, and for a withheld answer its removal (`assistantAnswer`
   * emptied, the embedding dropped, the turn `tailOnly`, so no recall finds
   * it). A no-op for an unknown id. Optional: a provider without
   * it keeps the turn as written.
   */
  amendTurn?(turnExternalId: string, amend: TurnAmend): Promise<void>;
  /**
   * Upsert a batch of standalone business entities (no Turn relationship).
   * Used by the Odoo / Confluence sync to populate `OdooEntity` and
   * `ConfluencePage` nodes proactively so `findEntityCapturedTurns` (name
   * match) works even before a user mentions the entity in a chat.
   *
   * Returns the external ids of the rows that were inserted or updated in
   * the store-specific representation. Idempotent per (tenant, externalId).
   */
  ingestEntities(entities: EntityIngest[]): Promise<EntityIngestResult>;
  /**
   * Persist a batch of atomic facts extracted from a Turn. Each fact becomes
   * a `Fact` node with a `DERIVED_FROM` edge to its source turn and optional
   * `MENTIONS` edges to any referenced OdooEntity / ConfluencePage. Idempotent
   * by (tenant, factId): re-running the extractor on the same turn doesn't
   * duplicate.
   */
  ingestFacts(facts: FactIngest[]): Promise<FactIngestResult>;
  /**
   * Record the agentic run trace for the turn ingested in {@link ingestTurn}.
   * Writes Run / AgentInvocation / ToolCall nodes + the BELONGS_TO /
   * EXECUTED / INVOKED_* / PRODUCED edges. Safe to call independently of
   * {@link ingestTurn}; missing Turn/Entity nodes are tolerated (edges
   * pointing at non-existent external ids are skipped rather than aborting).
   *
   * #684 — BEST-EFFORT. This call MAY throw and its caller
   * (`SessionLogger`) deliberately does not fail the user's turn when it does:
   * implementations refuse to write a Run whose Turn or User-Cluster node does
   * not exist, and no channel except the browser-login flow resolves a
   * User-Cluster per turn. Treat a present trace as evidence and an absent one
   * as no evidence either way — see {@link RunTrace} for the full contract.
   */
  ingestRun(trace: RunTrace): Promise<RunIngestResult>;
  /**
   * #133 (plan-as-data) — persist a per-turn Plan node. Optionally links the
   * Plan to its Turn via a `PLAN_OF` edge when `turnExternalId` resolves to an
   * existing Turn. Idempotent by (tenant, `plan:<planId>`).
   */
  ingestPlan(input: PlanIngest): Promise<PlanIngestResult>;
  /**
   * #133 — upsert a PlanStep node under a Plan. Writes a `STEP_OF` edge to the
   * Plan (which must already exist) and `DEPENDS_ON` edges to any prerequisite
   * steps that already exist. Idempotent by (tenant, `planstep:<stepId>`):
   * re-calling refines the step's properties (e.g. status). Step status lives
   * in `props.status` (pending|in_progress|done|failed|skipped).
   */
  upsertPlanStep(input: PlanStepIngest): Promise<PlanStepIngestResult>;
  /** #133 — read a Plan node by its external id (`plan:<planId>`). */
  getPlan(planExternalId: string): Promise<GraphNode | null>;
  /** #133 — read a Plan's steps, ordered by `props.order` ascending. */
  getPlanSteps(planExternalId: string): Promise<GraphNode[]>;
  /**
   * #133 — batched {@link getPlanSteps}: load the steps for many plans in a
   * single round-trip. Returns a Map keyed by plan external id; an unknown id
   * or a step-less plan maps to `[]`. Each list is ordered by `props.order`
   * ascending, identically to {@link getPlanSteps}. Collapses the per-plan N+1
   * on the plan-recall (context build) and graph-overlay hot paths.
   */
  getPlanStepsForPlans(
    planExternalIds: string[],
  ): Promise<Map<string, GraphNode[]>>;
  /**
   * #133 (E3) — patch a PlanStep's status (and optional resultSummary) in
   * place, leaving its other props intact. No-op when the step id is unknown.
   */
  setPlanStepStatus(
    stepExternalId: string,
    status: PlanStepStatus,
    opts?: { resultSummary?: string },
  ): Promise<void>;
  /**
   * #133 (E6/E7) — list `Plan` nodes for a scope, most-recent first. Powers
   * the graph-view plan overlay and the verifier-replan lookup (a verifier
   * retry is a fresh turn, so the prior turn's plan is found by scope, not id).
   */
  listPlansForScope(scope: string): Promise<GraphNode[]>;
  /**
   * #237 (plan GC) — hard-delete a Plan node, all its PlanStep nodes, and every
   * edge touching them (`STEP_OF` / `DEPENDS_ON` / `PLAN_OF`). Idempotent:
   * deleting a missing or non-Plan node is a no-op (`deleted: false`). Used by
   * the plan-runner to garbage-collect prior semantic-duplicate plans for a
   * scope, keeping only the latest. Callers MUST NOT pass an in-flight plan.
   */
  deletePlan(planExternalId: string): Promise<PlanDeleteResult>;
  /**
   * Cross-session plan recall — list `Plan` nodes tenant-wide (the team
   * scope), optionally narrowed to a single `userId`, most-recent first
   * (by `props.createdAt`). When `openOnly` is set, only plans that still
   * have at least one `pending`/`in_progress` step are returned — i.e.
   * unfinished work worth resuming. Powers the per-turn KG-recall probe;
   * `listPlansForScope` is the single-session variant. `limit` is clamped
   * to [1, 50] and defaults to 5.
   */
  listRecentPlans(opts: {
    userId?: string;
    limit?: number;
    openOnly?: boolean;
    /**
     * Restrict recall to plans whose `scope` begins with this agent prefix
     * (`<agentSlug>::`). Omit for the legacy global view. See
     * {@link agentScopePrefix} — per-orchestrator KG isolation.
     */
    agentScopePrefix?: string;
    /**
     * #1536 — leave out plans that cannot be shown under a Privacy Shield:
     * one linked (`PLAN_OF`, or its `turnId` property) to a Turn stored
     * `unprotected`, and one linked to no Turn at all, whose provenance is
     * unknown. Set by a recall that runs under a shield.
     */
    excludeUnprotected?: boolean;
  }): Promise<GraphNode[]>;
  /**
   * Structured run-subgraph for a single Turn: Run node + AgentInvocations
   * with their ToolCalls + orchestrator-level ToolCalls + produced entities.
   * Returns `null` when no Run has been ingested yet for the given turn.
   */
  getRunForTurn(turnExternalId: string): Promise<RunTraceView | null>;
  /**
   * Returns one snapshot of the session, turns in chronological order.
   * `options.audienceOwners` keeps only the turns that audience may see (see
   * {@link SessionReadOptions}); a session left with no turn reads as `null`.
   */
  getSession(scope: string, options?: SessionReadOptions): Promise<SessionView | null>;
  /**
   * List sessions. When `userId` is provided, only sessions whose Session node
   * carries that userId are returned — legacy sessions without a userId are
   * excluded. Omit `userId` to see every session (admin view).
   */
  listSessions(filter?: SessionFilter): Promise<SessionSummary[]>;
  /** Graph-walk helper: returns every direct neighbour of a node. */
  getNeighbors(nodeId: string): Promise<GraphNode[]>;
  /**
   * The direct neighbours of type `type` of several nodes at once, keyed by
   * the requested node id (every id present; `[]` for none or an unknown id).
   * One round-trip instead of a {@link getNeighbors} per node. Optional:
   * callers go through {@link neighborsOfType}, which falls back to
   * {@link getNeighbors} per node for a provider without it.
   */
  getNeighborsOfType?(nodeIds: readonly string[], type: GraphNodeType): Promise<Map<string, GraphNode[]>>;
  /** Coarse counts for the UI header / sanity checks. */
  stats(): Promise<GraphStats>;
  /**
   * Full-text search over past Turn nodes. Used by the context retriever to
   * surface prior conversations semantically related to the current user
   * message. Results are ordered by relevance-rank first, recency as a
   * tiebreak. Scope + turn filters let callers exclude the ongoing chat/turn
   * so the model doesn't see its own current prompt as "context".
   */
  searchTurns(opts: SearchTurnsOptions): Promise<TurnSearchHit[]>;
  /**
   * Entity-anchored lookup. Takes a short list of candidate terms from the
   * user message (extracted names, ids) and returns the matching entity
   * nodes with the last few Turns that captured them. Powers the
   * "remembering the customer we discussed yesterday" use case without
   * embeddings.
   */
  findEntityCapturedTurns(
    opts: EntityCapturedTurnsOptions,
  ): Promise<EntityCapturedTurnsHit[]>;
  /**
   * Semantic search over Turn nodes via a pre-computed query embedding.
   * Backends without embedding support return []; the retriever then falls
   * back to `searchTurns` (FTS). Implementations should cap the similarity
   * distance to a reasonable minimum (e.g. cosine similarity ≥ 0.2) so
   * dissimilar turns don't pollute the context.
   */
  searchTurnsByEmbedding(
    opts: SearchTurnsByEmbeddingOptions,
  ): Promise<TurnSearchHit[]>;
  /**
   * Lookup of business entities by model + optional exact id and/or name
   * substring. Used by the sub-agents' `query_graph` tool to resolve stable
   * master data (journals, departments, partners, etc.) without
   * round-tripping to Odoo, and by the answer verifier to resolve the exact
   * record an entity handle names (`FindEntitiesOptions.id`). Covers
   * `OdooEntity` and `ConfluencePage` nodes only.
   * Scope-filtering is up to the caller — the graph returns every match.
   */
  findEntities(opts: FindEntitiesOptions): Promise<GraphNode[]>;
  /**
   * Slice 1b — resolve an incoming channel-bound identity to a User-Cluster.
   * Creates the `ChannelIdentity` node if missing and either joins it to an
   * existing User-Cluster (when `email` + `emailVerified=true` matches another
   * ChannelIdentity in the same tenant) or spins up a fresh 1:1 cluster.
   *
   * Idempotent: re-calling with the same `(channelKind, channelUserId)` pair
   * returns the same `(channelIdentityNodeId, idariaUserId)` and does NOT
   * create duplicate edges.
   *
   * Tenant-strict: cross-tenant email matches are NEVER merged — each
   * tenant gets its own clusters even for the same human.
   */
  resolveOrCreateChannelIdentity(
    ingest: ChannelIdentityIngest,
  ): Promise<ResolveOrCreateChannelIdentityResult>;
  /**
   * Slice 2 — create a MemorableKnowledge node + its INVOLVED / REQUIRES
   * / DERIVED_FROM edges in one transaction. Missing endpoints
   * (User-Cluster, Entity, Turn) are silently skipped + counted in
   * `skipped*` so the call doesn't abort on a single stale id. Returns
   * the new MK external_id (`mk:<uuid>`).
   */
  createMemorableKnowledge(
    input: MemorableKnowledgeIngest,
  ): Promise<MemorableKnowledgeIngestResult>;
  /**
   * Slice 2 / 3 — read a MemorableKnowledge node by external_id. When
   * `viewerIdariaUserId` is provided, the result is gated by the
   * Slice 3 ACL: the viewer must be in `props.acl_owners` or `null`
   * is returned. Pass `undefined` to bypass the ACL gate (internal /
   * admin paths only).
   */
  getMemorableKnowledge(
    memorableKnowledgeNodeId: string,
    viewerIdariaUserId?: string,
  ): Promise<GraphNode | null>;
  /**
   * Slice 2 / 3 — list MemorableKnowledge nodes the given User is
   * INVOLVED in. Slice 3 adds an additional ACL gate: the caller is
   * implicitly the viewer (same `idariaUserId`) and must be in each
   * MK's `acl_owners` array; rows that fail the check are dropped.
   * MKs with empty `acl_owners` are invisible to everyone (admin-only,
   * see Decision-Lock L_s3.8).
   */
  listMemorableKnowledgeFor(
    idariaUserId: string,
    opts?: ListMemorableKnowledgeOptions,
  ): Promise<GraphNode[]>;
  /**
   * Slice 3 — add a cluster-root user to a MemorableKnowledge's
   * `acl_owners`. The actor must already be in `acl_owners`. Returns
   * the new owner list. No-op (idempotent) if the user is already an
   * owner; still writes an audit row. #1821 — also writes the INVOLVED
   * edge, so the entry appears in the new owner's
   * `listMemorableKnowledgeFor`; a user with no User-Cluster node throws
   * `user_not_found` and nothing changes.
   */
  addOwner(
    memorableKnowledgeNodeId: string,
    idariaUserIdToAdd: string,
    actor: AclMutationOptions,
  ): Promise<string[]>;
  /**
   * Slice 3 — remove a cluster-root user from `acl_owners`. The actor
   * must be in `acl_owners`. Removing the last owner throws
   * `cannot_remove_last_owner` — use `deleteMemory` for explicit
   * teardown. #1821 — also drops that user's INVOLVED edge.
   */
  removeOwner(
    memorableKnowledgeNodeId: string,
    idariaUserIdToRemove: string,
    actor: AclMutationOptions,
  ): Promise<string[]>;
  /**
   * Slice 3 — hard-delete a MemorableKnowledge (and its edges via
   * cascade). The actor must be in `acl_owners`. The audit row
   * survives the delete (no FK on `memory_external_id`).
   */
  deleteMemory(
    memorableKnowledgeNodeId: string,
    actor: AclMutationOptions,
  ): Promise<void>;
  /**
   * ADR-0185 (#1829, #1831) — MemorableKnowledge with an empty `acl_owners`:
   * entries the system created (scratch reaper, seeded rules). Nobody passes
   * the owner gate of {@link deleteMemory}, so an operator lists them here,
   * newest first. Optional (1.100.0): a provider without it has no operator
   * view of them.
   */
  listOwnerlessMemorableKnowledge?(
    opts?: ListOwnerlessMemorableKnowledgeOptions,
  ): Promise<GraphNode[]>;
  /**
   * ADR-0185 — operator delete of ONE owner-less MemorableKnowledge (and its
   * excerpts), with an ACL audit row naming the operator. Authorisation is
   * the caller's (an operator route). Throws `memory_not_found`, and
   * `has_owners` when the entry has an owner: owned memory stays with its
   * owners and goes through {@link deleteMemory}.
   */
  deleteOwnerlessMemory?(
    memorableKnowledgeNodeId: string,
    actor: AclMutationOptions,
  ): Promise<void>;
  /**
   * Danger-Zone purge — count the MemorableKnowledge nodes that
   * {@link purgeMemorableKnowledge} WOULD delete for the same filter.
   * Read-only; used by the admin dry-run preview. Never throws on an
   * empty match — returns `{ deletedNodes: 0 }`-shaped `{ count: 0 }`.
   */
  countMemorableKnowledge(
    filter: MemorableKnowledgePurgeFilter,
  ): Promise<MemorableKnowledgeCount>;
  /**
   * Danger-Zone purge — hard-delete every MemorableKnowledge node
   * matching `filter` (and its incident edges) in ONE transaction.
   *
   *   - No filter beyond `tenantId` ⇒ ALL MemorableKnowledge for the
   *     tenant.
   *   - `originAgent` matches the `properties->>'origin_agent'` prop.
   *   - `aclOwner` matches membership in `properties->'acl_owners'`.
   *
   * Only `type = 'MemorableKnowledge'` rows are removed — other node
   * types are never touched. Attached `PalaiaExcerpt` nodes are cascaded
   * (mirrors {@link deleteMemory}). Unlike `deleteMemory`, this is an
   * operator-level bulk action: it does NOT enforce per-MK ownership and
   * does NOT write per-MK ACL audit rows (the admin layer writes a single
   * `memory_purge_audit` row for the whole operation).
   */
  purgeMemorableKnowledge(
    filter: MemorableKnowledgePurgeFilter,
  ): Promise<MemorableKnowledgePurgeResult>;
  /**
   * #1840 / #1843 (1.100.0) — the idaria user id (cluster root) a channel
   * identity belongs to, e.g. `('web', <users.id>)` for an account or
   * `('telegram', <telegram user id>)` for a channel-only user. `null` when
   * no such identity exists. Optional.
   */
  findIdariaUserIdByChannelIdentity?(
    channelKind: ChannelKind,
    channelUserId: string,
  ): Promise<string | null>;
  /**
   * ADR-0225 / ADR-0280 (1.107.0) — point a channel identity at another
   * User-Cluster on an operator's decision, or back to a fresh 1:1 cluster of
   * its own. Optional; a backend without it cannot link channel accounts.
   *
   * `target` set: the identity (created if missing) leaves its current cluster
   * and joins `user:<target.idariaUserId>`, which must exist (`user_not_found`
   * otherwise). The node records the link as `linkedUserId` / `linkedBy` /
   * `linkedAt`. `target` null: only a linked identity is unlinked
   * (`not_linked` otherwise); it gets a fresh 1:1 cluster and the link props
   * are removed. Nothing the identity wrote is moved in either direction.
   * Kernel-only: plugins reach it through the kernel's link service.
   */
  linkChannelIdentity?(input: ChannelIdentityLinkInput): Promise<ChannelIdentityLinkResult>;
  /**
   * #1843 (1.100.0) — the person's identity nodes: the `User` cluster root
   * and every `ChannelIdentity` linked to it (they carry display name and
   * e-mail). `count` 0 means no cluster with this id. Optional.
   */
  countUserIdentity?(idariaUserId: string): Promise<{ count: number }>;
  /**
   * #2293 (1.108.0) — the channel identities linked to the person's `User`
   * cluster, e.g. `{ channelKind: 'telegram', channelUserId: '42' }`. Lets a
   * user purge reach the per-channel context trees of every identity in one
   * run. Empty when no cluster has this id. Optional.
   */
  listUserChannelIdentities?(idariaUserId: string): Promise<readonly UserChannelIdentity[]>;
  /** #1843 — delete those identity nodes and their edges. A later login
   *  creates a new cluster with a new id. */
  purgeUserIdentity?(idariaUserId: string): Promise<{ deletedNodes: number }>;
  /**
   * Danger-Zone purge (#1334) — count the conversation-history nodes that
   * {@link purgeConversationHistory} WOULD delete for the same filter.
   * Read-only. Both methods resolve the selection through ONE shared query,
   * so the preview count is by construction the number the purge removes.
   * Optional (plugin-api 1.32.0): a provider without it makes the Danger-Zone
   * purge report the conversation history as unsupported, never as purged.
   */
  countConversationHistory?(
    filter: ConversationHistoryPurgeFilter,
  ): Promise<{ count: number }>;
  /**
   * Danger-Zone purge (#1334) — hard-delete the conversation history the
   * filter selects, in ONE transaction: `Turn`, `Run`, `AgentInvocation`,
   * `ToolCall`, `Plan` and `PlanStep` nodes of the matching scopes / user,
   * every `Fact` `DERIVED_FROM` a deleted Turn, every `PlanStep` of a deleted
   * Plan, and each `Session` that is left without a Turn. Incident edges go
   * with their nodes. `MemorableKnowledge` is NOT touched here — that is
   * {@link purgeMemorableKnowledge}. Shared nodes (User clusters, channel
   * identities, Odoo/Confluence/plugin entities) are never deleted.
   * Optional together with {@link countConversationHistory}.
   */
  purgeConversationHistory?(
    filter: ConversationHistoryPurgeFilter,
  ): Promise<{ deletedNodes: number }>;
  /**
   * Slice 3 — read the ACL audit-log for a single MemorableKnowledge.
   * Returns newest-first. Survives delete of the MK.
   */
  listMemoryAclAudit(
    memorableKnowledgeNodeId: string,
    opts?: { limit?: number },
  ): Promise<AclAuditEntry[]>;
  /**
   * Slice 5 — partial content-update on a MemorableKnowledge. Only the
   * fields present in `patch` are changed; passing `rationale: null`
   * explicitly removes the rationale property. The actor must be in
   * `acl_owners`. Writes an `'edit'` audit row (beforeOwners and
   * afterOwners identical — content-edits don't affect ownership but
   * still belong on the trail). Returns the updated node.
   */
  updateMemorableKnowledge(
    memorableKnowledgeNodeId: string,
    patch: MemorableKnowledgeUpdate,
    actor: AclMutationOptions,
  ): Promise<GraphNode>;
  /**
   * Slice 6.5 — list all Palaia-Excerpt nodes attached to a
   * MemorableKnowledge, ordered by `position` ascending. Returns an
   * empty array when the MK has no excerpts (legacy MKs from before
   * Slice 6.5, or post-promotion where the extractor returned none).
   * Does NOT enforce ACL — callers are expected to gate via
   * `getMemorableKnowledge(id, viewer)` first.
   */
  listExcerptsForMemory(
    memorableKnowledgeNodeId: string,
  ): Promise<PalaiaExcerptNode[]>;
  /**
   * Slice 6.5 — partial update on a single Palaia-Excerpt identified by
   * its parent MK + position. The actor must be in the MK's
   * `acl_owners`. Writes an `'edit_excerpt'` audit row on the parent
   * MK (beforeOwners and afterOwners identical — content-edits don't
   * affect ownership). Empty patch throws `empty_patch`; missing
   * excerpt throws `excerpt_not_found`.
   */
  updateExcerpt(
    memorableKnowledgeNodeId: string,
    position: number,
    patch: PalaiaExcerptUpdate,
    actor: AclMutationOptions,
  ): Promise<PalaiaExcerptNode>;
  /**
   * Slice 12 — hard-delete one PalaiaExcerpt of the given parent MK
   * + position. Emits a `'delete_excerpt'` audit row on the parent
   * MK. Actor must be in the parent MK's `acl_owners`. Leaves the
   * remaining excerpts' positions untouched (sparse position array
   * is allowed; the position-CHECK in migration 0018 only enforces
   * the [0, 4] range, not density). Throws `excerpt_not_found` when
   * no excerpt exists at the given position.
   */
  deleteExcerpt(
    memorableKnowledgeNodeId: string,
    position: number,
    actor: AclMutationOptions,
  ): Promise<void>;
  /**
   * Slice 7 — semantic search over MemorableKnowledge nodes. Cosine
   * similarity on the `embedding` column (Slice-7 backfill writes the
   * `summary + rationale` joint embedding). ACL-gated via
   * `acl_owners @> [viewerIdariaUserId]` — non-bypassable, no admin
   * mode. Empty query embedding short-circuits to `[]`.
   */
  searchMemorableKnowledgeByEmbedding(
    opts: MemorableKnowledgeSearchOptions,
  ): Promise<MemorableKnowledgeHit[]>;
  /**
   * Slice 7 — semantic search over PalaiaExcerpt nodes. ACL-gated
   * indirectly: each excerpt is JOINed back to its parent
   * MemorableKnowledge via `EXCERPT_OF`, then the parent's
   * `acl_owners` is checked against the viewer. Returns hits with
   * `parentMkId` so callers can render the excerpt in context of its
   * curated memory.
   */
  searchExcerptsByEmbedding(
    opts: ExcerptSearchOptions,
  ): Promise<PalaiaExcerptHit[]>;
  /**
   * Slice 9 — list inconsistency markers visible to the viewer.
   * ACL gate: viewer must own at least one of the two conflicting
   * MKs (union, not intersection — single-owner pairs would
   * otherwise be invisible to anyone). Filtered by status when
   * provided; default lists all.
   */
  listInconsistencies(
    opts: ListInconsistenciesOptions,
  ): Promise<InconsistencyNode[]>;
  /**
   * Slice 9 — read a single Inconsistency. Returns null when the
   * viewer doesn't own at least one of the conflicting MKs (404
   * doesn't leak existence to non-owners).
   */
  getInconsistency(
    inconsistencyExternalId: string,
    viewerIdariaUserId: string,
  ): Promise<InconsistencyNode | null>;
  /**
   * Slice 9 — persist a new Inconsistency between two MKs. Idempotent:
   * returns null when an Inconsistency between the same two MKs
   * (regardless of order) already exists, even if it's already
   * resolved or dismissed (operator already saw it; don't re-flag).
   */
  createInconsistency(
    input: CreateInconsistencyInput,
  ): Promise<InconsistencyNode | null>;
  /**
   * Slice 9 — operator resolves an open Inconsistency. The actor
   * must own at least one of the two conflicting MKs. Side-effects
   * depend on `resolution`:
   *   - `a_wins`  → deletes mkB via `deleteMemory(mkB, actor)`
   *   - `b_wins`  → deletes mkA via `deleteMemory(mkA, actor)`
   *   - `both`    → no MK changes; conflict marked resolved
   *   - `dismiss` → no MK changes; conflict marked dismissed
   * Throws `inconsistency_not_found`, `not_an_owner`, or
   * `already_resolved` accordingly.
   */
  resolveInconsistency(
    inconsistencyExternalId: string,
    resolution: InconsistencyResolution,
    actor: AclMutationOptions,
  ): Promise<InconsistencyNode>;
  /**
   * Slice 9.5 — list `MemorableKnowledge` external_ids that still need a
   * bulk inconsistency-check pass: embedding column populated AND no
   * `last_inconsistency_check_at` marker on the row. Ordered by the last
   * lost-verdict attempt (`last_inconsistency_attempt_at`, never-attempted
   * first — ADR-0190, so entries whose verdicts keep getting lost do not
   * hold the head of the queue), then `created_at` ascending (oldest first —
   * most likely source of historical conflicts that predate Slice 9).
   * Clamped to [1, 200].
   * Returns external_ids (`mk:<uuid>`), not internal uuids, so callers
   * can feed them straight into `inconsistencyDetector.detectFor()`.
   */
  listMemorableKnowledgeIdsForBulkInconsistencyCheck(opts: {
    limit: number;
  }): Promise<string[]>;
  /**
   * Slice 9.5 — preview-stats for the bulk inconsistency-detect panel.
   * `unchecked` = candidates the next run would process. Tenant-scoped.
   */
  countMemorableKnowledgeInconsistencyCheckBuckets(): Promise<{
    unchecked: number;
    alreadyChecked: number;
    withoutEmbedding: number;
  }>;
  /**
   * Slice 9.5 — set the `last_inconsistency_check_at` marker on an MK to
   * `now()`. Called by `inconsistencyDetector.detectFor()` at the end
   * of every successful run (whether 0 or N Inconsistencies were
   * created) so the bulk-job dedupes correctly. Idempotent: re-writing
   * the marker just refreshes the timestamp.
   *
   * ADR-0190 (#1861) — with `{ verdictLost: true }` the pass lost at least
   * one verdict: the provider records an attempt instead
   * (`inconsistency_lost_verdicts` + 1, `last_inconsistency_attempt_at`)
   * and only sets the marker, with `inconsistency_check_outcome:
   * 'verdict_lost'`, once {@link INCONSISTENCY_MAX_LOST_VERDICTS} attempts
   * were lost — so a pair that never gets a verdict stops costing model
   * calls on every sweep.
   */
  markMemorableKnowledgeInconsistencyChecked(
    memorableKnowledgeNodeId: string,
    opts?: { verdictLost?: boolean },
  ): Promise<void>;
  /**
   * Slice 10 — list near-duplicate-candidate markers visible to the
   * viewer. ACL gate identical to {@link listInconsistencies}: viewer
   * must own at least one of the two near-duplicate MKs. Filtered by
   * status when provided.
   */
  listMergeCandidates(
    opts: ListMergeCandidatesOptions,
  ): Promise<MergeCandidateNode[]>;
  /**
   * Slice 10 — read a single MergeCandidate. Returns null when the
   * viewer doesn't own at least one of the near-duplicate MKs.
   */
  getMergeCandidate(
    mergeCandidateExternalId: string,
    viewerIdariaUserId: string,
  ): Promise<MergeCandidateNode | null>;
  /**
   * Slice 10 — persist a near-duplicate marker between two MKs.
   * Idempotent: returns null when a MergeCandidate between the same
   * two MKs (regardless of order, regardless of status) already
   * exists — operator already saw it. Returns null also when one of
   * the MKs is missing (race with deleteMemory). The MK pair is
   * sorted ascending on persist so dedupe-checks are
   * direction-independent.
   */
  createMergeCandidate(
    input: CreateMergeCandidateInput,
  ): Promise<MergeCandidateNode | null>;
  /**
   * Slice 10 — operator resolves an open MergeCandidate. The actor
   * must own at least one of the two near-duplicate MKs. Side-effects
   * depend on `resolution`:
   *   - `keep_a`         → deletes mkB via `deleteMemory(mkB, actor)`
   *   - `keep_b`         → deletes mkA via `deleteMemory(mkA, actor)`
   *   - `not_duplicate`  → no MK changes; candidate marked dismissed
   * Throws `merge_candidate_not_found`, `not_an_owner`, or
   * `already_resolved` accordingly.
   */
  resolveMergeCandidate(
    mergeCandidateExternalId: string,
    resolution: MergeCandidateResolution,
    actor: AclMutationOptions,
  ): Promise<MergeCandidateNode>;
  /**
   * Slice 10 — list `MemorableKnowledge` external_ids still needing a
   * bulk merge-detect pass: embedding column populated AND no
   * `last_merge_check_at` marker. Ordered created_at ascending,
   * clamped to [1, 500]. Mirrors
   * {@link listMemorableKnowledgeIdsForBulkInconsistencyCheck} but
   * tracks a separate marker so the two bulk passes are independent.
   */
  listMemorableKnowledgeIdsForBulkMergeCheck(opts: {
    limit: number;
  }): Promise<string[]>;
  /**
   * Slice 10 — preview-stats for the bulk merge-detect panel.
   * Mirrors {@link countMemorableKnowledgeInconsistencyCheckBuckets}
   * but reads the `last_merge_check_at` marker.
   */
  countMemorableKnowledgeMergeCheckBuckets(): Promise<{
    unchecked: number;
    alreadyChecked: number;
    withoutEmbedding: number;
  }>;
  /**
   * Slice 10 — set the `last_merge_check_at` marker on an MK to
   * `now()`. Called by the merge-detector at the end of every
   * successful run. Idempotent.
   */
  markMemorableKnowledgeMergeChecked(
    memorableKnowledgeNodeId: string,
  ): Promise<void>;
  /**
   * Slice 12 — list near-duplicate Excerpt-Candidate markers visible
   * to the viewer. ACL gate: viewer must own at least one of the two
   * parent MKs of the excerpts. Mirrors `listMergeCandidates`.
   */
  listExcerptMergeCandidates(
    opts: ListExcerptMergeCandidatesOptions,
  ): Promise<ExcerptMergeCandidateNode[]>;
  /**
   * Slice 12 — read a single ExcerptMergeCandidate. Returns null
   * when the viewer doesn't own at least one of the involved parent
   * MKs.
   */
  getExcerptMergeCandidate(
    externalId: string,
    viewerIdariaUserId: string,
  ): Promise<ExcerptMergeCandidateNode | null>;
  /**
   * Slice 12 — persist a near-duplicate marker between two excerpts.
   * Idempotent: returns null when an ExcerptMergeCandidate between the
   * same two excerpts (regardless of order, regardless of status)
   * already exists; also null if one of the excerpts is missing.
   * The excerpt pair is sorted ascending on persist.
   */
  createExcerptMergeCandidate(
    input: CreateExcerptMergeCandidateInput,
  ): Promise<ExcerptMergeCandidateNode | null>;
  /**
   * Slice 12 — operator resolves an open ExcerptMergeCandidate. The
   * actor must own at least one of the two excerpts' parent MKs.
   * Side-effects:
   *   - `keep_a`        → deletes excerpt B via `deleteExcerpt`
   *   - `keep_b`        → deletes excerpt A via `deleteExcerpt`
   *   - `not_duplicate` → no excerpt changes; candidate marked dismissed
   */
  resolveExcerptMergeCandidate(
    externalId: string,
    resolution: ExcerptMergeResolution,
    actor: AclMutationOptions,
  ): Promise<ExcerptMergeCandidateNode>;
  /**
   * Slice 12 — list PalaiaExcerpt external_ids still needing a bulk
   * merge-detect pass: embedding column populated AND no
   * `last_excerpt_merge_check_at` marker. Ordered created_at ASC,
   * clamped to [1, 500]. Mirrors the Slice 10 MK selection.
   */
  listPalaiaExcerptIdsForBulkMergeCheck(opts: {
    limit: number;
  }): Promise<string[]>;
  /**
   * Slice 12 — preview-stats for the bulk excerpt-merge-detect panel.
   */
  countPalaiaExcerptMergeCheckBuckets(): Promise<{
    unchecked: number;
    alreadyChecked: number;
    withoutEmbedding: number;
  }>;
  /**
   * Slice 12 — set the `last_excerpt_merge_check_at` marker on an
   * Excerpt to `now()`. Idempotent.
   */
  markPalaiaExcerptMergeChecked(excerptExternalId: string): Promise<void>;
  /**
   * Slice 11 — list all Topic nodes for the tenant. Tenant-scoped only;
   * Topics are aggregate metadata so the read is not ACL-gated.
   */
  listTopics(): Promise<TopicNode[]>;
  /**
   * Slice 11 — read one Topic by external_id. Null when missing.
   */
  getTopic(topicExternalId: string): Promise<TopicNode | null>;
  /**
   * Slice 11 — return the MK members of a Topic. ACL-gating happens in
   * the route layer (per-member `getMemorableKnowledge(id, viewer)`).
   */
  listTopicMembers(topicExternalId: string): Promise<GraphNode[]>;
  /**
   * Slice 11 — pull every MK with a populated embedding column. Used
   * by the clustering pass; tenant-scoped, no ACL filter (re-cluster
   * is a dev/admin action).
   */
  listMemorableKnowledgeWithEmbeddings(): Promise<
    Array<{ mk: GraphNode; embedding: number[] }>
  >;
  /**
   * Slice 11 — wipe every Topic node and its HAS_TOPIC edges for the
   * tenant. Returns the number of Topics removed. Run BEFORE
   * `createTopic` calls in a re-cluster pass.
   */
  deleteAllTopics(): Promise<number>;
  /**
   * Slice 11 — persist one Topic + n HAS_TOPIC edges in a single
   * transaction. Missing MK external_ids are silently skipped.
   */
  createTopic(input: {
    name: string;
    description: string;
    namingSource: TopicNamingSource;
    memberMkIds: readonly string[];
  }): Promise<TopicNode>;
  /**
   * Slice 11.5 — every `HAS_TOPIC` edge in the tenant (MK → Topic),
   * exposed as external-id pairs for the Dev-UI to overlay on the
   * `/graph` canvas. ACL is intentionally NOT enforced — the endpoint
   * exposing this (`GET /dev/graph/topics`) sits behind
   * `DEV_ENDPOINTS_ENABLED` and is never reachable in production.
   */
  listTopicMembershipEdges(): Promise<Array<{ from: string; to: string }>>;
  /**
   * Slice 11.5 + 12.5 — every open + resolved + dismissed Inconsistency,
   * MergeCandidate, and ExcerptMergeCandidate in the tenant, plus the
   * MK-side / Excerpt-side edges expressed as external-id pairs. Same
   * dev-bypass as {@link listTopicMembershipEdges}: not ACL-gated.
   *
   * Edge types:
   *  - CONFLICTS_WITH:        Inconsistency → MemorableKnowledge
   *  - DUPLICATE_OF:          MergeCandidate → MemorableKnowledge
   *  - DUPLICATE_EXCERPT_OF:  ExcerptMergeCandidate → PalaiaExcerpt
   */
  listAllIssues(opts?: { status?: InconsistencyStatus }): Promise<{
    inconsistencies: InconsistencyNode[];
    mergeCandidates: MergeCandidateNode[];
    excerptMergeCandidates: ExcerptMergeCandidateNode[];
    edges: Array<{
      from: string;
      to: string;
      type: 'CONFLICTS_WITH' | 'DUPLICATE_OF' | 'DUPLICATE_EXCERPT_OF';
    }>;
  }>;
  /**
   * Dev-UI · Memory Focused View — list every memory (MemorableKnowledge
   * + PalaiaExcerpt) anchored to the given scope along with its 2-hop
   * provenance ancestors, pre-resolved in a single round-trip. ACL is
   * intentionally NOT enforced: the endpoint that exposes this method
   * (`GET /dev/graph/memories`) sits behind `DEV_ENDPOINTS_ENABLED` and
   * is never reachable in production.
   *
   * Provenance chain (per `schema.ts`):
   *   `PalaiaExcerpt -EXCERPT_OF-> MK -DERIVED_FROM-> Turn -IN_SESSION-> Session`
   *   `MK -INVOLVED-> User`, `MK -REQUIRES-> Entity`
   *
   * Per-memory `level1` / `level2` contents:
   *   - MK:      L1 = Turn + INVOLVED Users + REQUIRES Entities;
   *              L2 = Session
   *   - Excerpt: L1 = parent MK;
   *              L2 = MK's own L1 (Turn + Users + Entities)
   *
   * When `scope` is omitted, returns memories across every session
   * (cap remains `limit`). The companion `edges` array carries the real
   * graph_edges rows so the canvas can render them with their actual
   * labels instead of guessing.
   */
  listMemoriesForScope(
    scope: string | undefined,
    opts?: ListMemoriesForScopeOptions,
  ): Promise<MemoriesProvenanceView>;

  /**
   * KG-walk chat visualization — given the top recalled MemorableKnowledge
   * external ids (the recall frontier, hop 0), BFS outward over `graph_edges`
   * in BOTH directions, tenant-scoped, up to `maxHops` (default 2) and capped
   * at `maxNodes` (default ~40). Returns the surfaced neighbourhood as a flat
   * node/edge list for the frontend to animate. Read-only and best-effort:
   * callers wrap it so it can never affect or delay the turn / the LLM.
   *
   * `KgWalkEdge.hop` is the BFS discovery layer of the edge = (BFS distance of
   * its nearer endpoint) + 1, i.e. the hop at which the edge was first crossed.
   * Edges and nodes beyond `maxNodes` are dropped; every emitted edge is
   * guaranteed to reference two emitted nodes.
   */
  getMemorableKnowledgeSubgraph(
    rootExternalIds: string[],
    opts?: { maxHops?: number; maxNodes?: number },
  ): Promise<{ nodes: KgWalkNode[]; edges: KgWalkEdge[] }>;

  /**
   * #430 — persist a structured dataset (CSV import) as a relational
   * sidecar: one `datasets` row + one `dataset_rows` row per record, plus
   * exactly one `Dataset` graph node (`PluginEntity`, `system='dataset'`)
   * for recall/citation linking. Individual rows are NEVER promoted to
   * graph nodes — node properties are GIN-indexed and exploding rows into
   * the graph would defeat that index (see {@link ingestEntities}). `rows`
   * MUST already be privacy-scanned by the caller: mirrors the existing
   * convention for `ingestTurn`, where masking happens BEFORE the
   * KnowledgeGraph boundary, never inside it.
   */
  ingestDataset(input: DatasetIngest): Promise<DatasetIngestResult>;
  /**
   * #430 — list datasets owned by the caller, most-recent first.
   * `limit` is clamped by implementations (default 50, max 200); `offset`
   * skips that many newest datasets so the admin UI can page past the cap
   * (#532 review: without it, datasets beyond the cap were invisible AND
   * undeletable).
   */
  listDatasets(opts: {
    ownerIdariaUserId: string;
    limit?: number;
    offset?: number;
  }): Promise<DatasetSummary[]>;
  /**
   * #532 — total number of datasets owned by the caller, so list surfaces
   * can render real pagination ("showing N of M") instead of a silently
   * truncated page. Optional for plugin-api back-compat: implementations
   * that predate it keep working, and callers fall back to the page length.
   */
  countDatasets?(opts: { ownerIdariaUserId: string }): Promise<number>;
  /**
   * #430 — read one dataset's metadata + inferred schema. Null when
   * missing or the viewer doesn't own it (ACL mirrors `/api/v1/memory`:
   * owner-only for v1, no team/public visibility tier yet).
   */
  getDataset(
    datasetId: string,
    viewerIdariaUserId: string,
  ): Promise<DatasetSummary | null>;
  /**
   * #430 — filter/aggregate over a dataset's rows via the constrained
   * {@link DatasetQueryOptions} DSL — never raw SQL from the caller.
   * Powers the `query_dataset` native tool. Returns `null` under the same
   * ACL rule as {@link getDataset}. Always paginates/aggregates server-side
   * (`limit` clamped) so a caller can't accidentally dump a whole table
   * into turn context.
   */
  queryDatasetRows(
    datasetId: string,
    viewerIdariaUserId: string,
    opts?: DatasetQueryOptions,
  ): Promise<DatasetQueryResult | null>;
  /**
   * #430 — hard-delete a dataset, its rows (cascade), and its graph node.
   * Owner-only. Returns `false` (no-op) when the dataset is missing or not
   * owned by `actor`.
   */
  deleteDataset(
    datasetId: string,
    actor: AclMutationOptions,
  ): Promise<boolean>;
}

// ---------------------------------------------------------------------------
// KG-walk chat visualization — per-turn graph payload of the Knowledge-Graph
// neighbourhood the recall surfaced. Emitted as a sibling `kg_graph`
// turn-annotation next to `kg_recall`; consumed by the frontend to animate
// iterating through the recalled subgraph. UI-only, additive, opaque to the
// model.
// ---------------------------------------------------------------------------

/** One node in the recalled KG neighbourhood. */
export interface KgWalkNode {
  /** Graph `external_id` (matches `GraphNode.id`'s key space). */
  id: string;
  /** Human label — from `properties.summary` / `name` / `title`, else type. */
  label: string;
  /** Node `type` (e.g. `MemorableKnowledge`, `Turn`, `Entity`). */
  kind: string;
  /** Recall hit score; set only on root (hop-0) nodes when available. */
  score?: number;
  /**
   * True when this node was WRITTEN into the KG by the current turn (e.g. the
   * auto-promoted MemorableKnowledge + its Turn). Carried by the `kg_insert`
   * follow-up annotation so the UI can visually distinguish a fresh insert
   * (a "NEW" / pulse) from the recalled neighbourhood.
   */
  inserted?: boolean;
}

/** One edge in the recalled KG neighbourhood. */
export interface KgWalkEdge {
  /** Source node `external_id`. */
  from: string;
  /** Target node `external_id`. */
  to: string;
  /** Edge `type` (e.g. `DERIVED_FROM`, `INVOLVED`, `REQUIRES`). */
  type: string;
  /** BFS discovery layer of the edge from the nearest root (1..N). */
  hop: number;
  /** True when this edge was created by the current turn (see KgWalkNode). */
  inserted?: boolean;
}

/** Per-turn KG-walk payload carried by the `kg_graph` turn-annotation. */
export interface KgWalkPayload {
  /** Top recalled MemorableKnowledge node ids (frontier seeds, hop 0). */
  rootIds: string[];
  nodes: KgWalkNode[];
  /** `hop` = BFS distance from the nearest root (1..N). */
  edges: KgWalkEdge[];
}

/**
 * Single memory row + its 2-hop provenance neighbours. See
 * {@link KnowledgeGraph.listMemoriesForScope} for the level semantics.
 */
export interface MemoryWithAncestors {
  node: GraphNode;
  level1: GraphNode[];
  level2: GraphNode[];
}

/**
 * Edge row exposed alongside {@link MemoryWithAncestors}. `from` and
 * `to` are `external_id`s (matching `GraphNode.id`) so the frontend can
 * dedupe via the same key space it already uses.
 */
export interface MemoryProvenanceEdge {
  from: string;
  to: string;
  type: GraphEdgeType;
}

/** Top-level payload returned by `listMemoriesForScope`. */
export interface MemoriesProvenanceView {
  memories: MemoryWithAncestors[];
  edges: MemoryProvenanceEdge[];
}

/** Options for {@link KnowledgeGraph.listMemoriesForScope}. */
export interface ListMemoriesForScopeOptions {
  /** Max MK count returned. Excerpts are bounded by their parent MK's
   *  presence in the result. Clamped to [1, 500]. Default 200. */
  limit?: number;
  /** When false, omits PalaiaExcerpt rows from the result entirely.
   *  Default true. */
  includeExcerpts?: boolean;
}

/** Slice 7 — input for `searchMemorableKnowledgeByEmbedding`. */
export interface MemorableKnowledgeSearchOptions {
  queryEmbedding: number[];
  /** Cluster-root id of the viewer. ACL is non-bypassable. */
  viewerIdariaUserId: string;
  /** Max hits, clamped to [1, 50]. Default 5. */
  limit?: number;
  /** Hits below this cosine similarity dropped. Default 0.3. */
  minSimilarity?: number;
  /**
   * Opt-in team-scope recall. When true, the ACL gate also admits rows
   * whose `visibility` is `team` or `public` within the same tenant — not
   * just rows the viewer directly owns via `acl_owners`. `visibility`
   * `private` stays strictly owner-only regardless. Default false (the
   * historical owner-only behaviour).
   */
  teamVisibility?: boolean;
  /**
   * #575 — admit ONLY shared knowledge: rows whose `visibility` is `team` or
   * `public`, never a row the viewer merely owns.
   *
   * `teamVisibility` WIDENS the ACL (owner rows plus shared ones); this NARROWS
   * it to the shared tier alone. The two are not opposites and not
   * interchangeable: the audience floor asks "what may everyone present see",
   * and a row the recalling user owns privately is exactly what the rest of the
   * room is not entitled to.
   *
   * Implies `teamVisibility` in every implementation — asking for shared rows
   * while the shared branch is off would silently return only the viewer's OWN
   * shared rows, a misconfiguration with no legitimate use.
   */
  sharedOnly?: boolean;
  /**
   * Per-orchestrator isolation — the recalling Agent's slug. When set,
   * owner-gated MK is additionally constrained to rows the viewing Agent
   * produced (`origin_agent = viewerAgentSlug`); MK with no `origin_agent`
   * (legacy / single-agent) stays visible to the owner. team/public rows
   * bypass this constraint (cross-agent sharing preserved). Omit on legacy
   * callers → no agent constraint.
   */
  viewerAgentSlug?: string;
  /**
   * Durable-tier filter. When true, only `manually_authored = true` MK are
   * returned — applied at the SQL level so the always-surface durable recall
   * leg ranks durable knowledge among itself, instead of over-fetching from
   * the general pool (where higher-cosine session noise would crowd it out).
   * Default false.
   */
  manuallyAuthoredOnly?: boolean;
  /**
   * Member-scoped memory — REPLACES the viewer ACL above with the room rule:
   * a row is admitted when its `acl_owners` include every id here (everyone
   * present owns it), or when an operator authored it (`manually_authored` and
   * a `created_by` other than `auto:…` — T3 durable auto-promotion also sets
   * `manually_authored`, but that row came out of a conversation). `visibility` and
   * `teamVisibility`/`sharedOnly` do not widen it: a team-visible row that
   * came out of a conversation belongs to that conversation's people.
   * `viewerAgentSlug` still applies. See {@link TurnIngest.owners}.
   */
  audienceOwners?: readonly string[];
  /**
   * #1536 — leave out memories that hold values no shield masked: stamped
   * `unprotected` at write time (see {@link MemorableKnowledgeIngest}), or
   * derived (`DERIVED_FROM`) from a Turn stored `unprotected`. Set by a recall
   * that runs under a Privacy Shield.
   */
  excludeUnprotected?: boolean;
}

/** Slice 7 — single MK hit from semantic search. */
export interface MemorableKnowledgeHit {
  mk: GraphNode;
  cosineSim: number;
}

/** Slice 7 — input for `searchExcerptsByEmbedding`. Same shape as
 *  the MK search; the JOIN to parent-MK is internal. */
export interface ExcerptSearchOptions {
  queryEmbedding: number[];
  viewerIdariaUserId: string;
  limit?: number;
  minSimilarity?: number;
  /**
   * Member-scoped memory — the parent MK rule of
   * {@link MemorableKnowledgeSearchOptions.audienceOwners}, applied to the
   * excerpt's parent row.
   */
  audienceOwners?: readonly string[];
  /**
   * Opt-in team-scope recall — mirrors
   * {@link MemorableKnowledgeSearchOptions.teamVisibility}. The gate runs
   * against the parent MK's `visibility`. Default false.
   */
  teamVisibility?: boolean;
  /**
   * #575 — admit ONLY shared knowledge: rows whose `visibility` is `team` or
   * `public`, never a row the viewer merely owns.
   *
   * `teamVisibility` WIDENS the ACL (owner rows plus shared ones); this NARROWS
   * it to the shared tier alone. The two are not opposites and not
   * interchangeable: the audience floor asks "what may everyone present see",
   * and a row the recalling user owns privately is exactly what the rest of the
   * room is not entitled to.
   *
   * Implies `teamVisibility` in every implementation — asking for shared rows
   * while the shared branch is off would silently return only the viewer's OWN
   * shared rows, a misconfiguration with no legitimate use.
   */
  sharedOnly?: boolean;
  /**
   * Per-orchestrator isolation — mirrors
   * {@link MemorableKnowledgeSearchOptions.viewerAgentSlug}. Constrains the
   * owner branch to the parent MK's `origin_agent`. Omit on legacy callers.
   */
  viewerAgentSlug?: string;
  /**
   * #1536 — the rule of
   * {@link MemorableKnowledgeSearchOptions.excludeUnprotected}, applied to the
   * excerpt's parent MK.
   */
  excludeUnprotected?: boolean;
}

/** Slice 7 — single excerpt hit, carries the parent-MK external_id
 *  so callers can dedupe-merge against MK-hits. */
export interface PalaiaExcerptHit {
  excerpt: PalaiaExcerptNode;
  parentMkId: string;
  cosineSim: number;
}

// ---------------------------------------------------------------------------
// Cross-session recall probe — structured payload of what the per-turn probe
// surfaced from PRIOR sessions. Defined here (the lowest common type package)
// so both the recall producer (@idaria/orchestrator-extras) and the
// channel-facing answer contract (@idaria/channel-sdk · SemanticAnswer /
// ChatTurnResult) can reference it without a circular dependency.
// ---------------------------------------------------------------------------

/** One resumable plan from a PRIOR session. `openStepGoals` are the goals of
 *  its still-pending/in-progress steps; `completedStepGoals` are the goals of
 *  its `done` steps (in order) — surfaced so a resumed turn knows what NOT to
 *  redo. A plan with BOTH completed and open steps is *interrupted* and the
 *  recall renderer frames it as a resume hint. */
export interface RecalledPlan {
  /** External id `plan:<planId>`. */
  planId: string;
  scope: string;
  /** External id of the turn that wrote the plan (`plan.props.turnId`), when
   *  it is known. A recall brings that turn's discretion labels into the
   *  recalling turn (spec 2042 §5.11, #2194). */
  turnId?: string;
  strategy?: string;
  createdAt?: string;
  openStepGoals: string[];
  /** Goals of the `done` steps, in order — "already completed, do not redo". */
  completedStepGoals: string[];
  /** The resume-from step (first open step) was `in_progress`, i.e. it may have
   *  been mid-execution when the plan was interrupted — its effect could be
   *  partially applied. The renderer adds a "verify before re-running" caveat. */
  resumeFromInProgress: boolean;
  /** The resume-from step is flagged `sideEffecting`. Combined with
   *  `resumeFromInProgress` this is the ambiguous case `buildResumePlan` guards:
   *  a side effect that may already have fired needs confirmation before retry. */
  resumeFromSideEffecting: boolean;
  doneCount: number;
  totalCount: number;
}

/** One stored process matching the current message. */
export interface RecalledProcess {
  /** External id `process:<scope>:<slug>`. */
  id: string;
  title: string;
  scope: string;
  stepCount: number;
  score: number;
}

/** One curated insight (MemorableKnowledge) recalled cross-session. */
export interface RecalledInsight {
  mkId: string;
  kind: string;
  summary: string;
  score: number;
  /** True when this insight comes from the always-surface DURABLE tier
   *  (curated `manuallyAuthored` reference/decision knowledge). Durable
   *  insights render at full length (not the fuzzy cap) so the agent can
   *  trust recalled schema instead of re-discovering it via tools. */
  durable?: boolean;
  /** #1863 — the date (`YYYY-MM-DD`) of the entry's latest content: the
   *  day a user corrected it, else the day it was created. Rendered next to
   *  the insight so the model can order it against older turns and notes. */
  asOf?: string;
  /** #1863 — true when a person edited the entry's content
   *  ({@link MEMORY_CORRECTED_AT_PROP}). Such an entry is the user's latest
   *  word on its subject. */
  correctedByUser?: boolean;
}

/** What the cross-session probe surfaced this turn. Empty arrays when a leg
 *  found nothing or was disabled. Powers both the prompt-injected recall
 *  blocks and the visible recall card / Teams Adaptive Card. */
export interface RecalledContext {
  plans: RecalledPlan[];
  processes: RecalledProcess[];
  insights: RecalledInsight[];
}

/** Slice 5 — partial content-patch on a MemorableKnowledge. All fields
 *  optional; `rationale: null` removes the field. */
export interface MemorableKnowledgeUpdate {
  kind?: MemorableKind;
  summary?: string;
  /** Pass `null` to delete the rationale; `undefined` (default) to
   *  leave it untouched; a string to set/replace. */
  rationale?: string | null;
  significance?: number;
}

/**
 * #1863 — the MemorableKnowledge property (ISO timestamp) both bundled
 * providers stamp when `updateMemorableKnowledge` changes the entry's kind,
 * summary or rationale. Only people edit entries (the PATCH route), so its
 * presence means "corrected by the user"; recall renders it, and the prompt
 * lets a corrected entry outrank older turns and notes. A significance-only
 * patch does not stamp it.
 */
export const MEMORY_CORRECTED_AT_PROP = 'corrected_at';

/**
 * ADR-0190 (#1861) — after this many bulk passes that each lost a
 * contradiction verdict, an entry is marked checked with
 * `inconsistency_check_outcome: 'verdict_lost'` instead of being retried.
 */
export const INCONSISTENCY_MAX_LOST_VERDICTS = 3;

/**
 * #1863 — whether `patch` changes the content (kind, summary, rationale) of
 * an entry whose current properties are `current`.
 */
export function isMemorableContentCorrection(
  current: Readonly<Record<string, unknown>>,
  patch: MemorableKnowledgeUpdate,
): boolean {
  if (patch.kind !== undefined && patch.kind !== current['kind']) return true;
  if (patch.summary !== undefined && patch.summary !== current['summary']) return true;
  if (patch.rationale === null) return current['rationale'] !== undefined;
  return patch.rationale !== undefined && patch.rationale !== current['rationale'];
}

export interface SessionFilter {
  userId?: string;
}

export type GraphNodeType =
  | 'Session'
  | 'Turn'
  | 'OdooEntity'
  | 'ConfluencePage'
  /** OB-29-2 — generic plugin-namespaced entity. system+model+id live in
   *  `props`; the namespace string is what the plugin declared in its
   *  manifest's `permissions.graph.entity_systems`. */
  | 'PluginEntity'
  /** Slice 1b — channel-agnostic idaria identity (cluster root). */
  | 'User'
  /** Slice 1b — channel-bound leaf node carrying raw platform id +
   *  optional verified email for cross-channel cluster-merge. */
  | 'ChannelIdentity'
  | 'Run'
  | 'AgentInvocation'
  | 'ToolCall'
  | 'Fact'
  /** Slice 2 — first-class curated memory entity between atomic Fact
   *  and verbatim Turn. Carries the ACL (Slice 3) and is the sink for
   *  the Palaia significance-promotion pipeline (Slice 4). */
  | 'MemorableKnowledge'
  /** Slice 6.5 — verbatim text snippet from the original turn that
   *  underpins a MemorableKnowledge. Stable provenance anchor;
   *  carries `text`, `position` (0-4), `source` ('llm'|'hint'|
   *  'fallback') in `props`. Linked to its parent MK via
   *  `EXCERPT_OF`. */
  | 'PalaiaExcerpt'
  /** Slice 9 — contradiction marker between two semantically-similar
   *  MemorableKnowledge nodes whose content disagrees. Carries
   *  `summary`, `severity`, `status`, `resolution` in `props`. Linked
   *  to BOTH offending MKs via `CONFLICTS_WITH`. */
  | 'Inconsistency'
  /** Slice 10 — near-duplicate marker between two MKs whose cosine
   *  similarity is ≥ 0.95. No contradiction; just redundancy. Carries
   *  `cosine_sim`, `status`, `resolution` in `props`. Linked to BOTH
   *  MKs via `DUPLICATE_OF`. */
  | 'MergeCandidate'
  /** Slice 11 — cluster of semantically-related MemorableKnowledge
   *  nodes, named by Haiku. Aggregate metadata; lifetime is until the
   *  next operator-triggered re-cluster. */
  | 'Topic'
  /** Slice 12 — near-duplicate marker between two PalaiaExcerpts
   *  (cosine ≥ 0.97). Mirror of Slice 10 MergeCandidate at the
   *  excerpt layer. Linked to BOTH excerpts via DUPLICATE_EXCERPT_OF. */
  | 'ExcerptMergeCandidate'
  /** #133 (plan-as-data) — per-turn plan DAG root. */
  | 'Plan'
  /** #133 — typed sub-goal node under a Plan; status lives in `props.status`. */
  | 'PlanStep';
export type GraphEdgeType =
  | 'IN_SESSION'
  | 'NEXT_TURN'
  | 'CAPTURED'
  | 'BELONGS_TO'
  | 'EXECUTED'
  | 'INVOKED_AGENT'
  | 'INVOKED_TOOL'
  | 'PRODUCED'
  | 'DERIVED_FROM'
  | 'MENTIONS'
  /** Slice 1b — ChannelIdentity → User-Cluster cross-link. */
  | 'IS_IDENTITY_OF'
  /** Slice 2 — MemorableKnowledge → User-Cluster, participating users. */
  | 'INVOLVED'
  /** Slice 2 — MemorableKnowledge → Entity (Odoo/Confluence/Plugin),
   *  domain references the MK is anchored to. */
  | 'REQUIRES'
  /** Slice 6.5 — PalaiaExcerpt → MemorableKnowledge. The verbatim
   *  source-snippet "belongs to" the curated memory it underpins. */
  | 'EXCERPT_OF'
  /** Slice 9 — Inconsistency → MemorableKnowledge. Two edges per
   *  Inconsistency, one per conflicting MK. Direction: from the
   *  marker to the MKs it flags. */
  | 'CONFLICTS_WITH'
  /** Slice 10 — MergeCandidate → MemorableKnowledge. Two edges per
   *  MergeCandidate, one per near-duplicate MK. Same direction
   *  convention as CONFLICTS_WITH. */
  | 'DUPLICATE_OF'
  /** Slice 11 — MemorableKnowledge → Topic. 1:1 per MK; re-cluster
   *  wipes and rebuilds every edge so the cardinality stays clean. */
  | 'HAS_TOPIC'
  /** Slice 12 — ExcerptMergeCandidate → PalaiaExcerpt. Two edges per
   *  ExcerptMergeCandidate, one per near-duplicate excerpt. Same
   *  direction convention as DUPLICATE_OF. */
  | 'DUPLICATE_EXCERPT_OF'
  /** #133 (plan-as-data) — PlanStep → Plan membership. */
  | 'STEP_OF'
  /** #133 — PlanStep → PlanStep DAG dependency. */
  | 'DEPENDS_ON'
  /** #133 — Plan → Turn provenance. */
  | 'PLAN_OF';

export type FactSeverity = 'info' | 'warning' | 'critical';

// ---------------------------------------------------------------------------
// Palaia-Integration · Phase 1 (OB-70) — additive memory-classification axes.
// All fields are optional on read so consumers that pre-date the uplift keep
// working unchanged. Defaults applied at the storage boundary (DB column
// defaults for Neon, Turn-ingest for the in-memory mirror).
// ---------------------------------------------------------------------------

/** Memory-typing axis: long-term recall vs. how-to vs. open work item. */
export type EntryType = 'memory' | 'process' | 'task';

/**
 * Visibility scope of a memory entry. `'shared:<project>'` is a free-form
 * suffix (no DB CHECK constraint) so per-project shares can scale without
 * a schema migration.
 *
 * NOTE: distinct from `graph_nodes.scope` (the session-scope, e.g. 'demo'),
 * which is unrelated to memory visibility.
 */
export type Visibility = 'private' | 'team' | 'public' | `shared:${string}`;

/** Lifecycle bucket: HOT = active recall, WARM = aging, COLD = archival. */
export type Tier = 'HOT' | 'WARM' | 'COLD';

/** Open / closed state for `entryType === 'task'` rows. */
export type TaskStatus = 'open' | 'done';

export interface GraphNode {
  id: string;
  type: GraphNodeType;
  props: Readonly<Record<string, unknown>>;
  // --- Palaia fields. Optional so legacy callers compile unchanged; the
  //     Neon backend always projects them, the in-memory backend sets
  //     defaults on Turn ingest. Meaningfully populated for `Turn` nodes;
  //     other node types carry the DB defaults but typically aren't
  //     consulted for them.
  entryType?: EntryType;
  visibility?: Visibility;
  tier?: Tier;
  accessedAt?: string | null;
  accessCount?: number;
  decayScore?: number;
  contentHash?: string | null;
  manuallyAuthored?: boolean;
  taskStatus?: TaskStatus | null;
  /** Significance score in [0, 1]; null = not classified yet (Phase 2). */
  significance?: number | null;
}

export interface GraphEdge {
  type: GraphEdgeType;
  from: string;
  to: string;
  props?: Readonly<Record<string, unknown>>;
}

/**
 * One business entity staged into the graph outside a turn context. Mirrors
 * the shape that would otherwise arrive via `EntityRef` on a completed turn,
 * but carries enough metadata to stand on its own — display label + optional
 * extra properties for the UI (e.g. partner email, employee department).
 *
 * `system` is a free-form string namespace (OB-29-2). Built-in values:
 *   - `'odoo'` → maps to GraphNodeType `'OdooEntity'`
 *   - `'confluence'` → maps to GraphNodeType `'ConfluencePage'`
 *   - any other string → maps to GraphNodeType `'PluginEntity'` (generic
 *     plugin-namespaced entity). Plugins MUST declare their custom system
 *     strings in `permissions.graph.entity_systems` and ingest through
 *     `ctx.knowledgeGraph` so the accessor can enforce the namespace.
 */
export interface EntityIngest {
  system: string;
  model: string;
  /** External id in the source system (Odoo numeric id, Confluence page id). */
  id: string | number;
  displayName?: string;
  /** Free-form extras stored on the node properties. Keep small — this is
   *  indexed via GIN, so huge blobs hurt. */
  extras?: Record<string, unknown>;
}

export interface EntityIngestResult {
  /** External ids ("odoo:res.partner:42") in the order they were inserted. */
  entityIds: string[];
  inserted: number;
  updated: number;
}

// ---------------------------------------------------------------------------
// Slice 1b — Channel-aware identity resolution.
// ---------------------------------------------------------------------------

/** Supported platform discriminators for ChannelIdentity nodes. `web` is
 *  the admin UI (and any future end-user surface served from the same
 *  middleware); the channelUserId there is the local `users.id` uuid. `api` is
 *  the public chat API (#1107): the caller IS its API key (#438), so the
 *  channelUserId there is the `key:<uuid>` ref, not a human end-user. */
export type ChannelKind =
  | 'teams'
  | 'telegram'
  | 'slack'
  | 'discord'
  | 'whatsapp'
  | 'imessage'
  | 'email'
  | 'web'
  | 'api';

/**
 * Payload for {@link KnowledgeGraph.resolveOrCreateChannelIdentity}.
 *
 * `email` paired with `emailVerified=true` is the cross-channel merge key:
 * two ChannelIdentities sharing a verified email in the same tenant join
 * the same User-Cluster. Anything else (no email, unverified email,
 * different tenant) gets its own 1:1 cluster.
 */
export interface ChannelIdentityIngest {
  channelKind: ChannelKind;
  /** Raw platform id (Teams AAD oid, Telegram numeric chat-id, …). */
  channelUserId: string;
  displayName?: string;
  email?: string;
  emailVerified?: boolean;
  /**
   * Microsoft AAD object id (`claims.oid`). First-class merge key —
   * when set, the resolver matches existing identities in the same
   * tenant via this oid BEFORE falling back to the verified-email
   * merge. Stable AAD identifier (cannot be renamed at the IdP), so
   * cross-channel links for Microsoft-authenticated users are more
   * robust than the email path. Both the Admin-UI entra-login and the
   * Teams plugin (when it nachzieht) populate this field, which lets
   * them deterministically land on the same User-Cluster.
   */
  aadObjectId?: string;
  /**
   * The IdP subject this identity authenticates as — issue #568.
   *
   * `provider` is the auth-provider id (`local`, `entra`, …) and
   * `providerUserId` is that provider's own subject for the user: exactly
   * the value the session JWT carries as `sub`, and therefore exactly the
   * key `/mcp-servers/:id/authorize` stores a `per_user` OAuth token under
   * (see `middleware/src/auth/sessionIdentity.ts`).
   *
   * Stored so a CHANNEL turn — which only ever knows the KG-canonical
   * `idariaUserId` — can find the token an operator authorized in the web
   * UI. Without it the two namespaces never meet and every `per_user`
   * server fails closed on Teams/Telegram/Slack.
   *
   * Recorded as an explicit FACT rather than inferred from the shape of
   * other fields. The tempting inference — "for the local provider
   * `providerUserId` IS the lowercased email, so reuse `email`" — happens
   * to hold today and is exactly the kind of convention that rots
   * silently in a credential path.
   *
   * Only set by a login flow that has actually authenticated the subject;
   * a channel adapter must NOT populate it from channel-side payload.
   */
  authSubject?: { provider: string; providerUserId: string };
  /** Free-form channel-side payload (Telegram from-object, etc.).
   *  AAD oid is NOT stored here — it has its own first-class field. */
  internalChannelData?: Record<string, unknown>;
}

export interface ResolveOrCreateChannelIdentityResult {
  /** External id of the ChannelIdentity node (`<channelKind>:<channelUserId>`). */
  channelIdentityNodeId: string;
  /** External id of the User-Cluster node (`user:<idariaUserId>`). */
  userNodeId: string;
  /** Opaque cluster-root uuid, also stored on `Run.user_id` / `Turn.userId`. */
  idariaUserId: string;
  /** True if the ChannelIdentity was newly created in this call. */
  isNewIdentity: boolean;
  /** True if a fresh User-Cluster was spun up (vs. joining an existing one). */
  isNewCluster: boolean;
  /**
   * The IdP subject of ANY identity in the resolved cluster that carries one
   * — issue #568. `undefined` when no identity in the cluster has ever been
   * through an authenticating login (the common case for a channel-only
   * user), which must be read as "no web-authorized token to inherit", never
   * as a licence to substitute another key.
   *
   * Returned from THIS call rather than a follow-up lookup because the
   * per-turn channel path already pays for exactly one identity round-trip
   * and deliberately avoids a second (see `orchestrator.ts`'s `mcpUserKey`
   * producer).
   *
   * Cluster-level, not identity-level: the subject typically belongs to a
   * SIBLING `web:` identity (the operator's Admin-UI login), which is the
   * whole point — that sibling is who authorized the token.
   */
  clusterAuthSubject?: { provider: string; providerUserId: string };
  /**
   * ADR-0225 — the `users.id` an operator linked this identity to
   * ({@link KnowledgeGraph.linkChannelIdentity}). Absent for an identity that
   * joined its cluster by itself (verified e-mail, AAD oid) or stands alone.
   * The kernel reads it to run a plugin channel turn as that account.
   */
  linkedUserId?: string;
  /**
   * ADR-0300 — the directory person (`directory_people.id`) an operator linked
   * this identity to, instead of an account. Exclusive with `linkedUserId`.
   */
  linkedDirectoryPersonId?: string;
}

/** Payload for {@link KnowledgeGraph.linkChannelIdentity}. */
export interface ChannelIdentityLinkInput {
  channelKind: ChannelKind;
  channelUserId: string;
  /** The account to join, or `null` to unlink. */
  target: {
    /** Cluster root of the account (`user:<idariaUserId>` must exist). */
    idariaUserId: string;
    /**
     * The account's `users.id`, stored as `linkedUserId`. Exactly one of
     * `userId` / `directoryPersonId` names the target.
     */
    userId?: string;
    /** ADR-0300 — a directory person's id, stored as `linkedDirectoryPersonId`. */
    directoryPersonId?: string;
    /** `users.id` of the operator who issued the link. */
    linkedBy?: string;
  } | null;
  /** Shown on a newly created identity node. */
  displayName?: string;
}

export interface ChannelIdentityLinkResult {
  channelIdentityNodeId: string;
  /** The cluster the identity belongs to after the call. */
  idariaUserId: string;
  /** The cluster it belonged to before; absent for a new identity. */
  previousIdariaUserId?: string;
}

/** The ChannelIdentity props that carry an operator link (ADR-0225). */
export const CHANNEL_IDENTITY_LINK_PROPS = ['linkedUserId', 'linkedDirectoryPersonId', 'linkedBy', 'linkedAt'] as const;

/**
 * The ChannelIdentity node properties that carry {@link
 * ChannelIdentityIngest.authSubject} — issue #568.
 *
 * Lives in the contract package because BOTH graph backends persist these
 * and both must read them back under the same names; two private copies of
 * a property name is one that drifts, and the drift would surface as a
 * `per_user` MCP server silently failing closed on one backend only.
 *
 * Returns an empty object when there is no subject, so the result spreads
 * into a props literal without introducing `undefined`-valued keys.
 */
export function authSubjectProps(
  ingest: Pick<ChannelIdentityIngest, 'authSubject'>,
): Record<string, string> {
  const subject = ingest.authSubject;
  if (!subject) return {};
  const provider = subject.provider.trim();
  const providerUserId = subject.providerUserId.trim();
  // A blank half is not a subject. Storing one would create an identity that
  // claims to be authenticated and matches nothing.
  if (provider === '' || providerUserId === '') return {};
  return { authProvider: provider, authProviderUserId: providerUserId };
}

// ---------------------------------------------------------------------------
// Slice 2 — MemorableKnowledge ingest.
// ---------------------------------------------------------------------------

/** Taxonomy of the curated memory entity. Matches `MEMORABLE_KINDS` in
 *  `@idaria/knowledge-graph-neon` — kept in sync manually for now since
 *  the plugin-api layer is the public contract. */
export type MemorableKind =
  | 'decision'
  | 'insight'
  | 'preference'
  | 'reference';

export interface MemorableKnowledgeIngest {
  kind: MemorableKind;
  /** Short headline (≤ 2000 chars). What recall surfaces first. */
  summary: string;
  /** Optional longer-form reasoning (≤ 10000 chars). */
  rationale?: string;
  /** Palaia significance in [0, 1]. Optional — Slice 4 fills it in. */
  significance?: number;
  /** ChannelIdentity external_id of the channel-bound identity that
   *  produced this MK (e.g. `web:<users.uuid>` or `teams:<aad-oid>`). */
  createdBy: string;
  /** Cluster-root `idariaUserId`s the MK is about. Wired as INVOLVED
   *  edges. Missing User-Clusters are silently skipped + counted. */
  involvedIdariaUserIds?: string[];
  /** External ids of referenced Entities. Wired as REQUIRES edges.
   *  Target node MUST be OdooEntity / ConfluencePage / PluginEntity —
   *  others are silently skipped + counted. */
  requiredEntityIds?: string[];
  /** Turn external ids the MK was derived from. Wired as DERIVED_FROM
   *  edges (re-uses the existing edge type). Missing Turns skipped. */
  derivedFromTurnIds?: string[];
  /**
   * Slice 3 — initial cluster-root owners (snapshot at-creation). The
   * caller is responsible for resolving the right set (e.g. all
   * verified Teams-channel members for a Teams-sourced MK, just the
   * web-session user for an Admin-UI save). When omitted, defaults to
   * `[]` — the MK is invisible to every viewer (admin-only).
   * `createMemorableKnowledge` writes a `create` row to the audit-log
   * regardless of whether owners are set.
   */
  aclOwners?: string[];
  /**
   * Initial visibility for the new MK. Omitted → `private` (#1823): only
   * the owners recall it. Pass `team` / `public` only for knowledge shared on
   * purpose (operator durable rules); recall's team branch hands it to every
   * account and agent of the tenant.
   */
  visibility?: Visibility;
  /**
   * Per-orchestrator isolation — the Agent slug that produced this MK,
   * stamped as the `origin_agent` property. Recall default-isolates by
   * origin agent (an Agent only sees its own MK) while team/public-promoted
   * MK stays shareable across Agents. Omit on legacy / single-agent boots →
   * the MK has no origin agent and is matched only via the team/public or
   * user-ACL branches.
   */
  originAgent?: string;
  /**
   * #1536 — the MK holds values no Privacy Shield masked: it was written in a
   * turn without a shield or with a bypassed tool, or from a raw (bypassed)
   * tool result. Stored as a property; a recall with `excludeUnprotected`
   * skips it. A MK derived from a Turn stored `unprotected` is skipped too,
   * flag or not.
   */
  unprotected?: boolean;
  /**
   * Slice 3 — cluster-root that triggered the create. Audited as the
   * `actor_idaria_user_id` of the `create` row. Falls back to
   * `aclOwners[0]` when omitted; if both are missing, the actor is
   * the zero-uuid (`00000000-…`) which marks the create as
   * system-driven.
   */
  actorIdariaUserId?: string;
  /**
   * Slice 6.5 — verbatim source snippets that underpin this MK,
   * persisted atomically in the same transaction. The Palaia-Excerpt-
   * Extractor fills `texts` (0-5 entries, each ≤300 chars) and
   * tags the batch with a single `source` discriminator. The
   * provenance is read-only via {@link KnowledgeGraph.listExcerptsForMemory}
   * and editable via {@link KnowledgeGraph.updateExcerpt}.
   */
  palaiaExcerpts?: PalaiaExcerptInput;
  /**
   * Durable-curation marker. When `true`, the new MK is written with the
   * top-level `manually_authored` column set, which makes it eligible for the
   * always-surface durable recall tier (see ContextRetriever durable leg).
   * Default `false` → ordinary fuzzy/session MK. Set by the durable-promotion
   * pipeline (the `_rules/`-write hook and high-significance auto-promotion),
   * never by raw auto-harvesting.
   */
  manuallyAuthored?: boolean;
}

/**
 * Slice 6.5 — provenance discriminator for a Palaia-Excerpt batch.
 *   - 'llm'      — Haiku-extracted from the cleaned assistant answer.
 *   - 'hint'     — derived from an explicit `<palaia-hint>` annotation
 *                  in the user message.
 *   - 'fallback' — degraded extractor output (parse failure / empty
 *                  answer). Should rarely be persisted — extractors
 *                  prefer to return `undefined` instead.
 */
export type ExcerptSource = 'llm' | 'hint' | 'fallback';

/** Slice 6.5 — input shape for the optional Excerpt batch on
 *  `createMemorableKnowledge`. Length 0 is allowed (caller filtered all
 *  excerpts out); >5 throws `excerpt_count_exceeded`. */
export interface PalaiaExcerptInput {
  texts: readonly string[];
  source: ExcerptSource;
}

/** Slice 6.5 — Excerpt-node read shape. `position` is dense in
 *  [0, n-1] for the n excerpts of a parent MK; the order is the LLM's
 *  document order at extract-time and is preserved across edits. */
export interface PalaiaExcerptNode {
  /** External id, scheme `excerpt:<uuid-v4>`. */
  id: string;
  type: 'PalaiaExcerpt';
  props: {
    text: string;
    position: number;
    source: ExcerptSource;
    created_at: string;
  };
}

/** Slice 6.5 — partial update shape. At least one of `text` / `source`
 *  must be present, else `empty_patch` is thrown. */
export interface PalaiaExcerptUpdate {
  text?: string;
  source?: ExcerptSource;
}

export interface MemorableKnowledgeIngestResult {
  /** External id of the new MK node (`mk:<uuid>`). */
  memorableKnowledgeNodeId: string;
  /** Cluster-roots in `involvedIdariaUserIds` that didn't resolve. */
  skippedInvolved: number;
  /** Entries in `requiredEntityIds` that didn't resolve OR weren't an
   *  Entity-typed node. */
  skippedRequired: number;
  /** Entries in `derivedFromTurnIds` that didn't resolve to a Turn. */
  skippedDerivedFrom: number;
}

export interface ListMemorableKnowledgeOptions {
  limit?: number;
  /** Filter to a single kind. */
  kind?: MemorableKind;
  /** Skip this many entries of the newest-first list, for paging past
   *  `limit` (#1853). Default 0. */
  offset?: number;
}

// ---------------------------------------------------------------------------
// Slice 3 — ACL on MemorableKnowledge.
// ---------------------------------------------------------------------------

/** Action recorded in the audit-log. `create` is logged by
 *  `createMemorableKnowledge` when `aclOwners.length > 0` (so the
 *  initial-owner snapshot is auditable). `edit_excerpt` (Slice 6.5)
 *  is written by `updateExcerpt` and shares the no-op-owners
 *  invariant with `'edit'`. */
export type AclAction =
  | 'create'
  | 'expand'
  | 'shrink'
  | 'delete'
  | 'edit'
  | 'edit_excerpt'
  /** Slice 12 — emitted by `deleteExcerpt` when an operator picks
   *  keep_a/keep_b on an ExcerptMergeCandidate, removing the loser
   *  excerpt from the parent MK's excerpt batch. */
  | 'delete_excerpt';

/** Append-only audit-log row. Survives a `deleteMemory` (the
 *  underlying table has no FK on `memory_external_id`). */
export interface AclAuditEntry {
  id: string;
  memoryExternalId: string;
  actorIdariaUserId: string;
  actorChannelIdentityId?: string;
  action: AclAction;
  beforeOwners: string[];
  /** `null` only when `action === 'delete'`. */
  afterOwners: string[] | null;
  reason?: string;
  createdAt: string;
}

/**
 * ADR-0185 / ADR-0190 — THE actor id every system write records in an audit
 * row (`memory_acl_audit.actor`, a NOT NULL uuid column, and the purge /
 * promotion audit): the nil UUID. No idaria user ever has it, so an audit
 * filter "acted by the system" is one equality on this value (#2297).
 */
export const SYSTEM_ACTOR_IDARIA_USER_ID = '00000000-0000-0000-0000-000000000000';

/** Options of {@link KnowledgeGraph.listOwnerlessMemorableKnowledge}. */
export interface ListOwnerlessMemorableKnowledgeOptions {
  /** Default 100, at most 500. */
  limit?: number;
}

/** Args every owner-mutating call shares. Actor must already be in
 *  `acl_owners` of the target MK. */
export interface AclMutationOptions {
  actorIdariaUserId: string;
  /** Optional ChannelIdentity external_id, e.g. `web:<users.uuid>` —
   *  used for audit context only, not for authorisation. */
  actorChannelIdentityId?: string;
  /** Optional rationale shown in the audit trail. */
  reason?: string;
  /**
   * ADR-0190 — the mutation is a kernel job's decision, not the person's
   * (`system:<job>`, e.g. `system:auto-merge`). Audit only: authorisation
   * still checks `actorIdariaUserId`, but the audit row names the job (nil
   * actor uuid, `actor_channel_identity_id` = this label) and a resolved
   * pair carries `resolved_by: null` instead of the person's id.
   */
  systemActor?: string;
}

/**
 * ADR-0190 — the actor uuid an audit row carries when a kernel job acted.
 *
 * @deprecated since 1.108.0 (#2297): the same value as
 * {@link SYSTEM_ACTOR_IDARIA_USER_ID}; use that one. Kept as an alias so
 * plugins compiled against it keep building; removed with the next major.
 */
export const SYSTEM_AUDIT_ACTOR_UUID: typeof SYSTEM_ACTOR_IDARIA_USER_ID = SYSTEM_ACTOR_IDARIA_USER_ID;

/**
 * ADR-0190 — Turn property that keeps a turn out of auto and bulk promotion
 * once a memorable knowledge entry derived from it was deleted, discarded or
 * merged away, or the turn proved unpromotable. Value: `{ at, reason }`.
 */
export const PROMOTION_RETIRED_PROP = 'promotionRetired';

/**
 * Danger-Zone bulk-purge selector for MemorableKnowledge. `tenantId` is
 * always required (purge is never cross-tenant). `originAgent` and
 * `aclOwner` are additive AND-narrowing filters; omitting both means
 * "all MemorableKnowledge for the tenant". Used by
 * `countMemorableKnowledge` (preview) and `purgeMemorableKnowledge`.
 */
export interface MemorableKnowledgePurgeFilter {
  /** Tenant whose MemorableKnowledge is in scope. Required. */
  tenantId: string;
  /** Restrict to MK whose `properties->>'origin_agent'` equals this slug. */
  originAgent?: string;
  /**
   * Restrict to MK whose `properties->'acl_owners'` contains this user id.
   * #1842 (1.100.0): erases that OWNER, not every entry they share. An entry
   * they own alone is deleted; an entry with other owners stays and only
   * loses them as owner (one `memory_acl_audit` `shrink` row each).
   * #2279: the owner is every id of the person, as for
   * {@link ConversationHistoryPurgeFilter.userId}: the idaria user id plus
   * each channel identity's `<kind>:<id>` and AAD object id.
   */
  aclOwner?: string;
  /** Actor of the `shrink` audit rows an `aclOwner` purge writes. Default:
   *  the nil UUID (system). */
  actorIdariaUserId?: string;
}

/** {@link KnowledgeGraph.countMemorableKnowledge} result. */
export interface MemorableKnowledgeCount {
  /** Entries a purge of the same filter deletes. */
  count: number;
  /** #1842 — entries that only lose the `aclOwner` (shared with others). */
  deowned?: number;
  /** #1842 — `PalaiaExcerpt` nodes deleted with the counted entries. */
  excerpts?: number;
}

/** {@link KnowledgeGraph.purgeMemorableKnowledge} result. */
export interface MemorableKnowledgePurgeResult {
  /** MemorableKnowledge nodes deleted. */
  deletedNodes: number;
  /** #1842 — entries that lost the `aclOwner` and stay for their other owners. */
  deownedNodes?: number;
  /** #1842 — `PalaiaExcerpt` nodes deleted with them. */
  deletedExcerpts?: number;
}

/**
 * Danger-Zone bulk-purge selector for the conversation history (#1334):
 * `Turn` and the nodes derived from it. `tenantId` is always required.
 * `agentSlug` and `userId` are AND-narrowing; omitting both selects the
 * tenant's whole conversation history.
 */
export interface ConversationHistoryPurgeFilter {
  /** Tenant whose conversation history is in scope. Required. */
  tenantId: string;
  /** Restrict to nodes whose scope is qualified with this Agent
   *  (`<agentSlug>::…`, see {@link agentScopePrefix}). For `default` the
   *  legacy unqualified scopes are included too — the same rule the recall
   *  queries use to keep them visible to the default Agent. */
  agentSlug?: string;
  /** Restrict to one person by their cluster-root `idariaUserId`. Matches
   *  nodes whose `user_id` is that id or the AAD object id of one of their
   *  channel identities (a Teams Turn stores the AAD id, its Run the idaria
   *  id), and Turns with a `BELONGS_TO` edge to the user cluster. A `Session`
   *  goes only once none of its Turns remain. */
  userId?: string;
  /**
   * #1753 (ADR-0323, 1.113.0) — restrict to these conversations: unqualified
   * graph scope keys (as `graphScopeFor` builds them without the Agent), each
   * matching its unqualified scope and `<any agent>::<key>`. Used when a web
   * chat or a routine is deleted. An empty array selects nothing.
   */
  conversationScopes?: readonly string[];
}

/**
 * #1753 (ADR-0323) — does a node's `scope` belong to one of the unqualified
 * conversation keys? Keys never contain `:` (both scope-key builders map it
 * away), so the last `::` separates the Agent from the key.
 */
export function matchesConversationScope(
  scope: string,
  keys: readonly string[],
): boolean {
  return keys.some((key) => scope === key || scope.endsWith(`${AGENT_SCOPE_SEP}${key}`));
}

/** Node types the conversation-history purge selects directly by scope /
 *  user. `Fact` and `Session` are added by their relation to these. */
export const CONVERSATION_HISTORY_NODE_TYPES = [
  'Turn',
  'Run',
  'AgentInvocation',
  'ToolCall',
  'Plan',
  'PlanStep',
] as const satisfies readonly GraphNodeType[];

/**
 * A single atomic fact extracted from a Turn. Subject-predicate-object triples
 * are the Haiku classifier's output shape — keep them short so they stay
 * composable across sessions. `sourceTurnId` is the external id of the Turn
 * that produced the fact (scheme `turn:<scope>:<time>`); the graph uses it to
 * wire the `DERIVED_FROM` edge.
 */
export interface FactIngest {
  /** Stable deterministic id from `factNodeId(sourceTurnId, subject, predicate, object)`. */
  factId: string;
  sourceTurnId: string;
  subject: string;
  predicate: string;
  object: string;
  /** Haiku-reported confidence in [0, 1]. Lets us filter on recall later. */
  confidence?: number;
  /** Cross-fact severity axis. `critical` ranks insolvency above a name change. */
  severity?: FactSeverity;
  /** External ids of entities this fact references (`<system>:<model>:<id>`). */
  mentionedEntityIds?: string[];
}

export interface FactIngestResult {
  factIds: string[];
  inserted: number;
  updated: number;
}

/** Spec 2042 — see {@link KnowledgeGraph.amendTurn}. */
export interface TurnAmend {
  readonly identityGuard?: TurnIdentityGuardVerdict;
  /** The answer was withheld: it is no part of the agent's memory. */
  readonly withholdAnswer?: boolean;
}

/** Spec 2042 — what the identity guard decided about a turn's answer. */
export interface TurnIdentityGuardVerdict {
  readonly outcome: 'pass' | 'blocked' | 'unavailable';
  /** The layer that decided: the rules alone, or the model judge. */
  readonly layer: 'deterministic' | 'model';
  /** Total guard latency of the answer's checks. */
  readonly latencyMs: number;
  /** blocked: the deterministic rule, if one; unavailable: timeout | error | no_judge. */
  readonly reason?: string;
  /**
   * ADR-0391 — the answer is the agent's one rewrite: the guard blocked its
   * first draft (layer and rule only; the draft itself is kept nowhere).
   * `outcome` and `latencyMs` above then describe the rewrite.
   */
  readonly firstDraft?: {
    readonly outcome: 'blocked';
    readonly layer: 'deterministic' | 'model';
    readonly latencyMs: number;
    readonly reason?: string;
  };
}

/**
 * ADR-0390 — a colleague's contribution the turn's agent received on a
 * `consult` of this turn, kept with the turn so a later turn of the same
 * conversation can show it to the agent as the colleague's message.
 */
export interface TurnColleagueContribution {
  /** Display name of the colleague whose own message it was. */
  readonly speaker: string;
  /**
   * The wording as this turn's model read it: already masked, never restored.
   * Absent when the model could not read it; the entry then records only that
   * the colleague answered in the conversation.
   */
  readonly text?: string;
}

export interface TurnIngest {
  scope: string;
  /** ISO timestamp at turn completion. */
  time: string;
  userMessage: string;
  assistantAnswer: string;
  toolCalls?: number;
  iterations?: number;
  entityRefs: EntityRef[];
  /**
   * Stable identifier of the human behind the turn (Teams AAD object id,
   * HTTP `x-user-id` header, …). Stored on the Session + Turn nodes so the
   * dev UI and later cross-session recall can filter to one user's history.
   * Optional — legacy ingests without identity stay NULL-scoped.
   */
  userId?: string;
  /**
   * #584 WS I — human speaker of `userMessage` for transcript-ingest turns
   * (speaker-attributed utterances from a transcribed recording). Optional and
   * additive: backends that store it gain a queryable turn property, backends
   * that ignore it stay correct — the markdown transcript carries the
   * attribution either way.
   */
  speaker?: string;
  /**
   * Palaia (OB-71) — optional Capture-Pipeline classification result. When
   * the orchestrator-extras `CaptureFilter` runs ahead of the write, it
   * routes its `CaptureFilterDecision` through these fields. Backends MUST
   * fall through to the schema defaults (`memory`/`team`/`null`) when
   * undefined so legacy callers stay unchanged.
   */
  entryType?: EntryType;
  visibility?: Visibility;
  significance?: number | null;
  /**
   * #1096 — session-continuity record only. Set by the capture filter for a
   * turn whose significance fell below the capture threshold: the turn is
   * still part of the conversation, so it MUST remain visible to
   * `getSession()` (and thus to the orchestrator's context tail), but it is
   * NOT knowledge. Backends that honour the flag:
   *   - write no embedding for the turn,
   *   - exclude it from cross-session recall (`searchTurns`,
   *     `searchTurnsByEmbedding`, `findEntityCapturedTurns`).
   * A re-ingest of the same turn WITHOUT the flag clears it: the capture and
   * promotion thresholds are configured independently, so "sub-threshold"
   * cannot be assumed to mean "below the promotion threshold" — the promotion
   * paths check this flag rather than inferring it from the score. Backends
   * that ignore the flag stay correct, just less economical.
   */
  tailOnly?: boolean;
  /**
   * #1507 — the turn's answer came from raw values the model saw: it ran
   * without a Privacy Shield provider, or a tool bypassed the shield. Set by
   * the kernel on every live turn. A turn search that runs under a shield
   * (context recall, the `query_knowledge_graph` turn search, a plugin's
   * `ctx.knowledgeGraph` turn search) passes `excludeUnprotected` and gets no
   * such turn back. Only written when present, like `owners`: a re-ingest
   * without it (backfill from transcripts) keeps the recorded value. Stored
   * as a Turn property.
   */
  unprotected?: boolean;
  /**
   * Spec 2042 — the identity guard's verdict on this turn's answer, so a
   * withheld answer can be traced later. Absent for a turn no guard checked.
   * A withheld answer is stored with an empty `assistantAnswer`: the draft is
   * no part of the agent's memory.
   */
  identityGuard?: TurnIdentityGuardVerdict;
  /**
   * Member-scoped memory — the canonical idaria user ids of everyone present
   * in the room when the turn happened, sorted and de-duplicated. The turn's
   * knowledge belongs to exactly these people: a later turn may recall it only
   * when everyone present there is one of them (`audienceOwners` on the read
   * options). Set by the kernel for a turn of an agent in `members` context
   * memory whose audience was known; an empty array means the audience was
   * not known, so the turn belongs to nobody and is never recalled in that
   * mode. Absent on every other turn. Stored as a Turn property.
   */
  owners?: readonly string[];
  /**
   * The turn as the Privacy Shield masked it for the turn's own model calls
   * (see {@link TurnMaskedView}). Set by the kernel for a turn that ran under
   * a privacy handle, whose `userMessage` / `assistantAnswer` hold restored
   * real values. A decorator that sends the turn to a model of its own (the
   * capture filter's significance scorer) sends THESE texts instead, and an
   * empty view means it may send none. Never stored: backends ignore it.
   * Absent for a turn without a shield, which has nothing to mask.
   */
  maskedView?: TurnMaskedView;
  /**
   * ADR-0390 — what colleagues contributed to this turn as messages of their
   * own (see {@link TurnColleagueContribution}). Set by the kernel for a turn
   * whose labels it keeps; stored as a Turn property and read back only by
   * the kernel's context tail of the same conversation (the bounded reads a
   * plugin gets return a Turn without it). Only written when set, like
   * `owners`. Never part of `assistantAnswer`, of the turn's embedding or of
   * its full-text index: these are not the agent's words.
   */
  colleagueContributions?: readonly TurnColleagueContribution[];
}

/**
 * A turn's wire texts under the Privacy Shield: the user message as the
 * turn's model received it and the answer as the model wrote it, surrogates
 * in place of the values the shield masked — the same texts the kernel's fact
 * extraction gets.
 */
export interface TurnMaskedView {
  readonly userMessage: string;
  readonly assistantAnswer: string;
}

export interface TurnIngestResult {
  sessionId: string;
  turnId: string;
  entityNodeIds: string[];
  /**
   * #1082 — `true` when a capture decorator wrote the turn for session
   * continuity only (see {@link TurnIngest.tailOnly}): the turn happened and
   * is in the session record, but its content was judged below the capture
   * threshold. Lets the caller count filtered turns without parsing a log
   * line. Absent means an ordinary knowledge turn. Backends need not set it —
   * the decorator that made the decision does.
   */
  tailOnly?: boolean;
  /**
   * `true` when the backend scheduled an embedding for this turn. It is
   * computed after the write, so the vector may not exist yet. Absent means
   * none was scheduled: no embedding client, a tail-only turn, or a backend
   * without vectors.
   */
  embeddingScheduled?: boolean;
  /**
   * OB-81 — what the capture decorator decided for this turn, for the channels
   * that show it. Set by the decorator that made the decision, never by a
   * backend. Absent when no capture filter ran, or at `capture_level=off`.
   */
  captureDisclosure?: CaptureDisclosure;
}

// ---------------------------------------------------------------------------
// Palaia-Integration (OB-81) · Capture-Disclosure
//
// Slim, channel-agnostic projection of the Phase-2 (OB-71) `CaptureFilter`
// decision plus the resulting graph-write outcome. Surfaced to chat clients
// (Teams Adaptive Card, inline-chat React UI) so users can audit what the
// orchestrator actually persisted into Palaia / the knowledge graph for any
// given turn.
//
// `CaptureFilteringKnowledgeGraph` projects its decision onto
// `TurnIngestResult.captureDisclosure`; the session logger hands it to the
// orchestrator, which puts it on the stream's `done` event. A turn without an
// active capture-pipeline simply omits the object.
// ---------------------------------------------------------------------------

/**
 * What ended up in the knowledge graph for a single turn — including
 * deterministic transforms (privacy-strip, hint-parse) that ran even when
 * the capture-pipeline was effectively in pass-through mode.
 *
 * Fields are intentionally projection-friendly: counts instead of contents,
 * enums instead of raw text, no PII. Connectors render this object as-is
 * without further interpretation.
 */
export interface CaptureDisclosure {
  /** Was the turn persisted to the knowledge graph at all? */
  persisted: boolean;
  /**
   * Human-readable reason markers from the filter (`"privacy-strip:1"`,
   * `"hint-override:type=process"`, `"scorer-skipped:level=minimal"`,
   * `"dropped:significance<threshold"`). Free-form, observability only.
   */
  reasons: readonly string[];
  /**
   * Final entry-type written to the Turn node. Mirrors the
   * `entry_type` column on `graph_nodes` introduced in migration 0007.
   * Null when the turn was not persisted.
   */
  entryType: 'memory' | 'process' | 'task' | null;
  /**
   * Final visibility/scope. Free-form to match the `scope` column
   * (`'private' | 'team' | 'public' | 'shared:<project>'`). Null when the
   * turn was not persisted.
   */
  visibility: string | null;
  /**
   * Significance score in [0, 1] when the LLM scorer ran successfully.
   * Null at `capture_level=minimal/off`, on scorer timeout, or when a
   * capture-hint with `force="true"` short-circuited scoring.
   */
  significance: number | null;
  /**
   * Was an embedding scheduled for this turn? It is computed after the turn is
   * answered, so `true` does not promise the vector exists yet, and a failed
   * embedding leaves the turn on full-text search only.
   */
  embedded: boolean;
  /** Number of `<private>...</private>` blocks removed before persistence. */
  privacyBlocksStripped: number;
  /** Number of `<palaia-hint .../>` tags consumed. */
  hintTagsProcessed: number;
  /**
   * Knowledge-graph identifiers touched by this turn. Optional — meant for
   * the inline-chat dev surface (clickable graph deep-links). Not populated
   * today: `done` also reaches Public API clients, which have no use for
   * internal node ids. Connectors that cannot link out MAY omit display.
   */
  graphRefs?: {
    sessionId: string;
    turnId: string;
    entityNodeIds: readonly string[];
  };
}

// ---------------------------------------------------------------------------
// Agentic run-graph (Track B1)
// ---------------------------------------------------------------------------

export type RunStatus = 'success' | 'error';

export interface RunToolCall {
  /** Unique id within the turn — orchestrator tool_use id or nanoid from the
   * sub-agent. Becomes part of the ToolCall node's external id. */
  callId: string;
  toolName: string;
  durationMs: number;
  isError: boolean;
  /** Orchestrator-level tool: 'orchestrator'. Sub-agent tool: the agent name. */
  agentContext: string;
  /** External ids of entities produced by this call (odoo://…, confluence://…).
   * Wired by the entity-ref bus, same source as TurnIngest.entityRefs. */
  producedEntityIds?: string[];
  /** #130 — set when the bridge ran an optional output Zod schema on the
   * tool's return value and it failed. The verifier converts this into a
   * `tool_postcondition` claim which drives the existing correctionPrompt
   * retry loop. Absent on every successful call. */
  postcondition?: {
    issues: readonly string[];
  };
  /** The call did not run in this pass: a verifier re-entry (borderline
   * resample, correction retry) handed back the first run's result instead
   * of executing the tool again. Absent on every call that ran. */
  replayed?: boolean;
}

export interface RunAgentInvocation {
  /** 0-based index across the Run — ties back the INVOKED_AGENT edge ordering. */
  index: number;
  agentName: string;
  /** Stable agent id when resolvable (e.g. `de.byte5.agent.strategist`). Lets
   *  consumers disambiguate invocations whose human-facing label collides
   *  (#332 gap-closure). Absent when the invoked tool has no registered
   *  agentId (native/kernel tools). */
  agentId?: string;
  durationMs: number;
  subIterations: number;
  status: RunStatus;
  toolCalls: RunToolCall[];
  /** The sub-agent did not run in this pass: a verifier re-entry handed back
   *  the first run's answer and inner calls (see `RunToolCall.replayed`). */
  replayed?: boolean;
}

/**
 * The agentic trace of one turn.
 *
 * #684 (epic #642) — **this is best-effort telemetry, not a provenance
 * record.** The distinction is load-bearing and was decided rather than
 * inherited: a missing trace means "not recorded", never "no such turn".
 *
 * A turn can complete successfully and leave no trace at all, for four reasons
 * that are all deliberate:
 *
 *  - no knowledge-graph plugin is configured (the sink is optional — the
 *    Markdown transcript is the guaranteed surface, not this);
 *  - the transcript write failed, so graph ingest was skipped on purpose to
 *    keep both surfaces consistent;
 *  - `ingestTurn` failed, so no Run is written that would dangle off a missing
 *    Turn;
 *  - `ingestRun` refused because no User-Cluster node exists for the user —
 *    which is the ordinary state for every channel except the browser-login
 *    flow, since nothing else calls `resolveOrCreateChannelIdentity` per turn.
 *
 * The alternative — guaranteeing the ingest — was rejected because it would
 * require auto-creating User-Cluster nodes, which both implementations refuse
 * precisely so that channel-resolution bugs cannot hide behind orphan clusters.
 *
 * Consequence for anyone building on this: do not phrase a compliance or audit
 * claim as "the trace shows". Drops are counted and warned about at the call
 * site (`runTraceObservability.ts`), so the size of the gap is at least
 * knowable.
 */
export interface RunTrace {
  /** Must match the turn-id returned by a matching ingestTurn call. */
  turnId: string;
  scope: string;
  userId?: string;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  status: RunStatus;
  iterations: number;
  /** Top-level tool calls the orchestrator issued directly (memory, graph, …). */
  orchestratorToolCalls: RunToolCall[];
  /** One entry per sub-agent invocation in invocation-order. */
  agentInvocations: RunAgentInvocation[];
  error?: string;
  /**
   * #650 (epic #642) — which model actually produced the answer, e.g.
   * `claude-sonnet-4-5-20250929`.
   *
   * The trace recorded how long a turn ran, which sub-agents ran and which
   * tools were called, but not the one fact a provenance question about a past
   * turn starts from. The id already existed in the system (on the `done` event
   * and in the cost telemetry); it just never reached the persisted record.
   *
   * Optional, and that is load-bearing: every trace written before this field
   * existed stays readable. `graph_nodes.properties` is a generic JSONB column
   * and `RunPropsSchema` is `.passthrough()`, so no schema migration is
   * involved — a row simply does not carry the key.
   */
  model?: string;
  /**
   * #650 — the provider that served the turn (`anthropic`, `openai`, …).
   *
   * Recorded alongside the model rather than derived from it: the same model id
   * can be served through different providers (direct, Bedrock, a gateway), and
   * a provenance record that infers the route instead of stating it is a
   * record that can be wrong.
   */
  provider?: string;
  /**
   * #2051 — the working mode the turn ran in: the skill id and its name.
   * Present only when a mode was selected. A mode shapes how the agent worked
   * on the request; it never changes who answered, so this is trace data,
   * not a speaker. Optional, like `model`: older traces stay readable, and the
   * graph stores it flattened on the Run node (`workingMode`,
   * `workingModeSkillId`) without a migration.
   */
  workingMode?: { skillId: string; name: string };
}

export interface RunIngestResult {
  runId: string;
  agentInvocationIds: string[];
  toolCallIds: string[];
  userNodeId?: string;
}

/** #133 (plan-as-data) — lifecycle status of a single PlanStep. */
export type PlanStepStatus =
  | 'pending'
  | 'in_progress'
  | 'done'
  | 'failed'
  | 'skipped';

/** #133 — input to {@link KnowledgeGraph.ingestPlan}. */
export interface PlanIngest {
  /** Opaque plan id (stable per turn). Becomes `plan:<planId>`. */
  planId: string;
  scope: string;
  /** Turn external id to link via `PLAN_OF`. Skipped silently if absent. */
  turnExternalId?: string;
  userId?: string;
  /** Free-form planning strategy label (e.g. the gate's rationale, or the
   *  title of the stored process a reused plan was materialised from). */
  strategy?: string;
  /** Provenance of the plan: `gate` (Haiku materialiser), `manual`, or
   *  `process` (materialised from a reused {@link ProcessMemoryService}
   *  record — no LLM re-planning). */
  createdBy?: 'gate' | 'manual' | 'process';
  createdAt: string;
  /**
   * #237 (plan GC) — a short summary of the originating user request, stored on
   * the Plan node so the plan-GC pass can compare plans for semantic
   * equivalence (same task, re-planned) without re-reading turn text. The
   * caller caps the length. Absent on legacy plans → those are skipped by the
   * semantic GC comparison.
   */
  requestSummary?: string;
}

export interface PlanIngestResult {
  planExternalId: string;
}

/** #237 — result of {@link KnowledgeGraph.deletePlan}. */
export interface PlanDeleteResult {
  /** True when a Plan node was found and removed. */
  deleted: boolean;
  /** Number of PlanStep nodes removed alongside the plan. */
  deletedSteps: number;
}

/** #133 — input to {@link KnowledgeGraph.upsertPlanStep}. */
export interface PlanStepIngest {
  /** Opaque step id (stable). Becomes `planstep:<stepId>`. */
  stepId: string;
  /** Raw plan id this step belongs to (the Plan must already exist). */
  planId: string;
  scope: string;
  goal: string;
  /** Execution order within the plan (ascending). */
  order: number;
  /** Defaults to `'pending'` when omitted. Stored in `props.status`. */
  status?: PlanStepStatus;
  exitCondition?: string;
  toolHint?: string;
  /** Raw step ids this step depends on; `DEPENDS_ON` edges are written for
   *  the ones that already exist. */
  dependsOnStepIds?: string[];
  /** When true, the step is unsafe to replay on resume (write/send). */
  sideEffecting?: boolean;
  resultSummary?: string;
}

export interface PlanStepIngestResult {
  stepExternalId: string;
}

export interface RunToolCallView {
  node: GraphNode;
  producedEntities: GraphNode[];
}

export interface RunAgentInvocationView {
  node: GraphNode;
  toolCalls: RunToolCallView[];
}

export interface RunTraceView {
  turn: GraphNode;
  run: GraphNode;
  user?: GraphNode;
  orchestratorToolCalls: RunToolCallView[];
  agentInvocations: RunAgentInvocationView[];
}

export interface SessionSummary {
  id: string;
  scope: string;
  turnCount: number;
  firstAt: string;
  lastAt: string;
}

export interface SessionView {
  session: GraphNode;
  turns: Array<{
    turn: GraphNode;
    entities: GraphNode[];
  }>;
  /**
   * Slice 1b-channel-web — User-Cluster the session belongs to. Resolved
   * via `session.props.userId` (= `idariaUserId`) so graph viewers and
   * audit consumers can render the user as a first-class neighbor of the
   * session without an extra round-trip. Undefined when the session has
   * no `userId` (anonymous or pre-Slice-1b).
   */
  user?: GraphNode;
}

export interface GraphStats {
  nodes: number;
  edges: number;
  byNodeType: Record<GraphNodeType, number>;
  byEdgeType: Record<GraphEdgeType, number>;
}

export interface SearchTurnsOptions {
  /** Free-text query. Empty string / whitespace → returns []. */
  query: string;
  /** Restrict to turns belonging to this user. Recommended for production. */
  userId?: string;
  /** Drop hits from this session scope (usually the ongoing chat). */
  excludeScope?: string;
  /** Drop specific Turn external ids (usually the current turn). */
  excludeTurnIds?: readonly string[];
  /**
   * Restrict to turns whose `scope` begins with this agent prefix
   * (`<agentSlug>::`). Omit for the legacy cross-agent view. See
   * {@link agentScopePrefix} — per-orchestrator KG isolation.
   */
  agentScopePrefix?: string;
  /**
   * Member-scoped memory — keep only turns whose `owners` include EVERY id
   * here (the room's audience ⊆ the turn's owners). A turn without `owners`
   * never matches. Omit for no owner filter. See {@link TurnIngest.owners}.
   */
  audienceOwners?: readonly string[];
  /** Hard cap on returned hits. Defaults to 5. */
  limit?: number;
  /**
   * #1507 — leave out turns stored `unprotected` (see `TurnIngest`). Set by a
   * recall that runs under a Privacy Shield.
   */
  excludeUnprotected?: boolean;
}

export interface TurnSearchHit {
  turnId: string;
  scope: string;
  time: string;
  userMessage: string;
  assistantAnswer: string;
  /** Normalised relevance score in [0, 1]; higher is better. */
  rank: number;
  // Palaia-Phase-5 (OB-74) — additive fields for the Token-Budget Assembler.
  // Optional + backwards-compatible: backends without the palaia schema omit them.
  /** Memory classification of the turn. Optional — undefined = unknown. */
  entryType?: EntryType;
  /** True when the turn was manually authored (operator/admin capture).
   *  The assembler applies a score boost to TRUE hits. */
  manuallyAuthored?: boolean;
}

export interface SearchTurnsByEmbeddingOptions {
  /** Query vector, same dim as the column (currently 768 for nomic-embed-text). */
  queryEmbedding: readonly number[];
  /** Restrict to turns belonging to this user. */
  userId?: string;
  /** Drop hits from this session scope. */
  excludeScope?: string;
  /** Drop specific Turn external ids. */
  excludeTurnIds?: readonly string[];
  /**
   * Restrict to turns whose `scope` begins with this agent prefix
   * (`<agentSlug>::`). Omit for the legacy cross-agent view. See
   * {@link agentScopePrefix} — per-orchestrator KG isolation.
   */
  agentScopePrefix?: string;
  /** Hard cap on returned hits. Defaults to 5. */
  limit?: number;
  /**
   * Member-scoped memory — keep only turns whose `owners` include EVERY id
   * here (the room's audience ⊆ the turn's owners). A turn without `owners`
   * never matches. Omit for no owner filter. See {@link TurnIngest.owners}.
   */
  audienceOwners?: readonly string[];
  /** Drop matches with cosine similarity below this threshold. Default 0.3. */
  minSimilarity?: number;

  // ---------------------------------------------------------------------------
  // Palaia Phase 3 (OB-72) — Hybrid-Retrieval. All five fields are optional;
  // omitting them keeps the pure-cosine behaviour callers had before. When
  // `ftsQuery` is provided the backend switches to a hybrid score:
  //   `0.4 · normalized_bm25 + 0.6 · cosine_similarity`
  //   `× type_weight(entry_type) × exp(-recallRecencyBoost · age_days)`
  // ---------------------------------------------------------------------------

  /**
   * Optional FTS query string. When provided, hybrid scoring kicks in:
   * `0.4 · normalized_bm25 + 0.6 · cosine_similarity`. When absent or empty,
   * behaviour matches the pre-OB-72 pure-cosine path (backwards-compat).
   */
  ftsQuery?: string;

  /**
   * Minimum hybrid score in [0, 1]. Hits below are dropped post-ranking.
   * Defaults to 0 (no threshold). Distinct from `minSimilarity`, which only
   * filters on the cosine component.
   */
  recallMinScore?: number;

  /**
   * Decay rate for recency boost: hits are multiplied by
   * `exp(-recallRecencyBoost · age_days)`. Default 0.05 (≈ half-life of
   * 14 days). Set to 0 to disable recency weighting.
   */
  recallRecencyBoost?: number;

  /**
   * Type-weight multipliers per entry_type. Default neutral
   * `{ memory: 1.0, process: 1.0, task: 1.0 }`. Operators can up-weight
   * `process` (workflow knowledge) or `task` (open work) once benchmarks
   * show it helps. Multiplicative on the raw score.
   */
  typeWeights?: Partial<Record<EntryType, number>>;

  /**
   * Hard-filter on entry_type. Defaults to all types. Applied as a
   * `WHERE` clause before scoring (no wasted cosine math on excluded rows).
   */
  entryTypes?: readonly EntryType[];

  /**
   * Include `tier='COLD'` rows. Default false (HOT + WARM only). Phase 4
   * (OB-73) starts populating COLD; until then the filter is effectively
   * a no-op but the convention is in place.
   */
  includeCold?: boolean;
  /**
   * #1507 — leave out turns stored `unprotected` (see `TurnIngest`). Set by a
   * recall that runs under a Privacy Shield.
   */
  excludeUnprotected?: boolean;
}

/** Read options for {@link KnowledgeGraph.getSession}. */
export interface SessionReadOptions {
  /**
   * Member-scoped memory — keep only turns whose `owners` include every id
   * here. See {@link TurnIngest.owners}.
   */
  audienceOwners?: readonly string[];
  /**
   * Keep only turns this user sent (the turn's `userId`, as on
   * {@link SearchTurnsOptions.userId}). A session left with no turn reads as
   * `null`. Set by the graph tool in `off` / `enforce` context memory, where a
   * turn may read its user's own chats with the agent (#2204).
   */
  userId?: string;
}

export interface EntityCapturedTurnsOptions {
  /** Candidate terms extracted from the current user message. */
  terms: readonly string[];
  /** Restrict the returned turns to this user. */
  userId?: string;
  /** Drop capturing turns from this scope. */
  excludeScope?: string;
  /**
   * Restrict the capturing turns to those whose `scope` begins with this
   * agent prefix (`<agentSlug>::`). Entity NODES stay global (shared
   * vocabulary); only the CAPTURED→Turn recall is agent-isolated. Omit for
   * the legacy cross-agent view. See {@link agentScopePrefix}.
   */
  agentScopePrefix?: string;
  /**
   * Member-scoped memory — keep only turns whose `owners` include EVERY id
   * here (the room's audience ⊆ the turn's owners). A turn without `owners`
   * never matches. Omit for no owner filter. See {@link TurnIngest.owners}.
   */
  audienceOwners?: readonly string[];
  /** Max turns to return per matched entity. Default 2. */
  perEntityLimit?: number;
  /** Hard cap on distinct entities to return. Default 5. */
  entityLimit?: number;
  /**
   * #1507 — leave out turns stored `unprotected` (see `TurnIngest`). Set by a
   * recall that runs under a Privacy Shield.
   */
  excludeUnprotected?: boolean;
}

export interface FindEntitiesOptions {
  /** Odoo/Confluence model name, e.g. `res.partner`, `hr.department`. */
  model: string;
  /**
   * Exact match on the source-system record id stored in the node's
   * `props.id` (an Odoo record id, a Confluence page id). Both sides are
   * compared as strings after trimming, so `7` and `'7'` address the same
   * record whether it was ingested with a numeric or a string id.
   *
   * This is an identity, not a search: an id that is not in the graph — or
   * an empty one — returns `[]`, never a neighbouring record of the model.
   * Resolve an entity handle (`hr.employee:7`) through this option; passing
   * the id as `nameContains` would also match `17`, `70` and every display
   * name containing it. Combinable with `nameContains` (both must hold).
   *
   * @since 1.21.0
   */
  id?: string | number;
  /**
   * Optional case-insensitive substring match against `displayName` or `id`.
   * A search, not an identity — use `id` to address one record.
   */
  nameContains?: string;
  /** Hard cap. Default 25, max 200. */
  limit?: number;
}

export interface EntityCapturedTurnsHit {
  entity: GraphNode;
  turns: Array<{
    turnId: string;
    scope: string;
    time: string;
    userMessage: string;
    assistantAnswer: string;
  }>;
}

// ---------------------------------------------------------------------------
// Per-orchestrator KG scope qualification.
//
// Each Agent (orchestrator) owns a slice of the single-tenant graph. We carry
// the Agent identity inside the existing free-string `scope` (reusing the
// `(tenant_id, scope, type)` index — no schema migration) by prefixing the
// conversation scope with `<agentSlug>::`. Reads then constrain to
// `scope LIKE '<agentSlug>::%'`, so Orchestrator A never recalls Orchestrator
// B's turns/plans while WITHIN-agent cross-conversation recall still works
// (the current conversation is dropped via `excludeScope`).
//
// CRITICAL: qualify exactly ONCE, at the orchestrator boundary. `turnNodeId`
// / `sessionNodeId` derive node ids FROM the scope, so an unqualified scope at
// any write/read site silently breaks recall (no error, just misses).
// ---------------------------------------------------------------------------

/**
 * The neighbours of type `type` of several nodes, keyed by node id: one
 * {@link KnowledgeGraph.getNeighborsOfType} call where the provider has it,
 * otherwise one {@link KnowledgeGraph.getNeighbors} per node.
 */
export async function neighborsOfType(
  graph: Pick<KnowledgeGraph, 'getNeighbors' | 'getNeighborsOfType'>,
  nodeIds: readonly string[],
  type: GraphNodeType,
): Promise<Map<string, GraphNode[]>> {
  if (graph.getNeighborsOfType) return graph.getNeighborsOfType(nodeIds, type);
  const out = new Map<string, GraphNode[]>();
  for (const id of new Set(nodeIds)) {
    out.set(id, (await graph.getNeighbors(id)).filter((n) => n.type === type));
  }
  return out;
}

/** Separator between the agent slug and the conversation scope. */
export const AGENT_SCOPE_SEP = '::';

/** Build the graph scope an Agent writes: `<agentSlug>::<conversationScope>`. */
export function qualifyScope(agentSlug: string, conversationScope: string): string {
  return `${agentSlug}${AGENT_SCOPE_SEP}${conversationScope}`;
}

/** The `LIKE` prefix (`<agentSlug>::`) that selects one Agent's scopes. */
export function agentScopePrefix(agentSlug: string): string {
  return `${agentSlug}${AGENT_SCOPE_SEP}`;
}

/**
 * Does `scope` belong to the Agent whose {@link agentScopePrefix} is `prefix`?
 * The same rule the backends apply to `agentScopePrefix`: the default Agent
 * (`default::`) also owns the legacy unqualified scopes (no `::`).
 */
export function scopeBelongsToAgent(scope: string, prefix: string): boolean {
  if (scope.startsWith(prefix)) return true;
  return prefix === agentScopePrefix('default') && !scope.includes(AGENT_SCOPE_SEP);
}

// ---------------------------------------------------------------------------
// Shared id helpers. Keeping them in one place means every implementation
// agrees on node identity — critical once we add a second backing store.
// ---------------------------------------------------------------------------

export function sessionNodeId(scope: string): string {
  return `session:${scope}`;
}

export function turnNodeId(scope: string, time: string): string {
  return `turn:${scope}:${time}`;
}

/** #133 — external id for a per-turn Plan node. */
export function planNodeId(planId: string): string {
  return `plan:${planId}`;
}

/** #133 — external id for a PlanStep node. */
export function planStepNodeId(stepId: string): string {
  return `planstep:${stepId}`;
}

/** #1502 — evidence the plan-runner records on the step a turn's answer
 *  completed (the last step, once every step before it is done). */
export const PLAN_STEP_ANSWER_EVIDENCE = "answer: completed by the turn's answer";

/** #1502 — tools that serve the turn itself (memory directory, rendered
 *  answer, follow-up and choice cards), not a plan step. The orchestrator
 *  flags their calls `toolIsBookkeeping`; their evidence never proves work. */
export const PLAN_BOOKKEEPING_TOOL_NAMES: readonly string[] = [
  'memory',
  'v4_render_answer',
  'suggest_follow_ups',
  'ask_user_choice',
];

/**
 * #1502 — whether a PlanStep is done AND its record shows the work. Before
 * #1502 the plan-runner closed steps no call worked on: with no evidence (the
 * turn's end closed the open step) or with a bookkeeping call's evidence
 * (`memory: …`, `v4_render_answer: …`). Plan recall and resume read this
 * instead of `status === 'done'`, so such a step is not handed to a later
 * turn as finished work. Steps closed since carry a work tool's evidence or
 * {@link PLAN_STEP_ANSWER_EVIDENCE}.
 */
export function isEvidencedPlanStepDone(props: Readonly<Record<string, unknown>>): boolean {
  if (props['status'] !== 'done') return false;
  const evidence = props['resultSummary'];
  if (typeof evidence !== 'string' || evidence.trim().length === 0) return false;
  return !PLAN_BOOKKEEPING_TOOL_NAMES.some((n) => evidence.startsWith(`${n}:`));
}

export function entityNodeId(ref: EntityRef): string {
  return `${ref.system}:${ref.model}:${String(ref.id)}`;
}

/**
 * Member-scoped memory — the one canonical form of an owner set or audience:
 * trimmed, non-empty, de-duplicated, sorted. Every writer and reader goes
 * through it, so "the same people" is the same array everywhere.
 */
export function canonicalOwners(ids: readonly string[]): string[] {
  return [...new Set(ids.map((id) => id.trim()).filter((id) => id.length > 0))].sort();
}

/**
 * Member-scoped memory — may `audience` see knowledge owned by `owners`?
 * True when every audience member is an owner. An empty or absent `owners`
 * matches nothing; an empty audience is not an audience and matches nothing.
 */
export function ownersCoverAudience(
  owners: readonly string[] | undefined,
  audience: readonly string[],
): boolean {
  if (!owners || owners.length === 0 || audience.length === 0) return false;
  const set = new Set(owners);
  return audience.every((member) => set.has(member));
}

/**
 * Slice 1b — User-Cluster external id. Argument is the opaque
 * `idariaUserId` (uuid), not a channel-bound platform id.
 */
export function userNodeId(idariaUserId: string): string {
  return `user:${idariaUserId}`;
}

/** #2293 — one channel identity of a person (`listUserChannelIdentities`). */
export interface UserChannelIdentity {
  readonly channelKind: ChannelKind;
  readonly channelUserId: string;
}

/**
 * #2293 — the inverse of {@link channelIdentityNodeId}: split an external id
 * `<kind>:<id>` at the first `:`. `null` when the shape does not match.
 */
export function parseChannelIdentityNodeId(externalId: string): UserChannelIdentity | null {
  const sep = externalId.indexOf(':');
  if (sep <= 0 || sep === externalId.length - 1) return null;
  return {
    channelKind: externalId.slice(0, sep) as ChannelKind,
    channelUserId: externalId.slice(sep + 1),
  };
}

/**
 * Slice 1b — ChannelIdentity external id. Matches the v1
 * `PlatformIdentity.platformId` shape from `@idaria/channel-sdk`
 * (`${channelKind}:${platformId}`) so channel adapters can pass either
 * verbatim.
 */
export function channelIdentityNodeId(
  channelKind: ChannelKind,
  channelUserId: string,
): string {
  return `${channelKind}:${channelUserId}`;
}

/**
 * Slice 2 — MemorableKnowledge external id. Argument is an opaque
 * uuid (caller-generated or `randomUUID()`-derived); the prefix
 * disambiguates from User-Cluster (`user:<uuid>`).
 */
export function memorableKnowledgeNodeId(memorableId: string): string {
  return `mk:${memorableId}`;
}

/**
 * Slice 6.5 — external_id for a PalaiaExcerpt node. The uuid is
 * generated per-excerpt on persist; the parent MK is reachable via
 * the EXCERPT_OF edge, so the external_id deliberately does NOT
 * encode mkId or position (would force a rewrite on cascade-renumber).
 */
export function palaiaExcerptNodeId(excerptId: string): string {
  return `excerpt:${excerptId}`;
}

/**
 * Slice 9 — external_id for an Inconsistency node. Stable uuid
 * generated per-conflict on persist; the offending MKs are reachable
 * via the two CONFLICTS_WITH edges.
 */
export function inconsistencyNodeId(inconsistencyId: string): string {
  return `inconsistency:${inconsistencyId}`;
}

/**
 * Slice 10 — external_id for a MergeCandidate node. Stable uuid
 * generated per-pair on persist; the near-duplicate MKs are reachable
 * via the two DUPLICATE_OF edges.
 */
export function mergeCandidateNodeId(mergeId: string): string {
  return `merge:${mergeId}`;
}

/**
 * Slice 11 — external_id for a Topic node. Generated per re-cluster
 * pass; old ids are wiped by the destructive rebuild.
 */
export function topicNodeId(topicId: string): string {
  return `topic:${topicId}`;
}

/**
 * Slice 12 — external_id for an ExcerptMergeCandidate node. The two
 * near-duplicate excerpts are reachable via the DUPLICATE_EXCERPT_OF
 * edges. Scheme `excerpt-merge:<uuid>`.
 */
export function excerptMergeCandidateNodeId(id: string): string {
  return `excerpt-merge:${id}`;
}

export function runNodeId(turnExternalId: string): string {
  return `run:${turnExternalId}`;
}

export function agentInvocationNodeId(
  turnExternalId: string,
  agentName: string,
  index: number,
): string {
  return `agent:${turnExternalId}:${agentName}:${index}`;
}

export function toolCallNodeId(turnExternalId: string, callId: string): string {
  return `tool:${turnExternalId}:${callId}`;
}

/**
 * Deterministic fact id: the same (turn, subject, predicate, object) always
 * maps to the same node — makes the extractor idempotent on retry. Colons
 * are forbidden in the source fields (extractor normalises) to keep the
 * overall id parseable.
 */
export function factNodeId(
  sourceTurnId: string,
  subject: string,
  predicate: string,
  object: string,
): string {
  const clean = (s: string): string =>
    s.toLowerCase().replace(/[:\s]+/g, '_').slice(0, 80);
  return `fact:${sourceTurnId}:${clean(subject)}:${clean(predicate)}:${clean(object)}`;
}

// ---------------------------------------------------------------------------
// Issue #430 — structured dataset ingestion and handling. Relational
// sidecar in the same store (`datasets` + `dataset_rows`), NOT a graph-node
// explosion: rows never become graph nodes, only the parent dataset gets a
// single `PluginEntity` (system='dataset') node. See `ingestDataset`.
// ---------------------------------------------------------------------------

/** Inferred column type from CSV import (#430). No `unknown` catch-all —
 *  a column with no confidently-typed values falls back to `'string'`. */
export type DatasetColumnType = 'string' | 'number' | 'boolean' | 'date';

export interface DatasetColumnSchema {
  name: string;
  type: DatasetColumnType;
  /** First non-empty value seen for this column — admin-UI schema preview
   *  only, never used for query filtering. */
  sample?: string;
}

export interface DatasetIngest {
  /**
   * Cluster-root uuid of the importing user. Sole initial ACL owner —
   * mirrors the `/api/v1/memory` ACL model (an owners array seeded from
   * the session/turn identity, checked on every read/write).
   */
  ownerIdariaUserId: string;
  name: string;
  sourceFileName: string;
  /**
   * Tigris object key for the raw uploaded file. Omitted when the dataset
   * was auto-ingested from a chat attachment whose raw bytes aren't
   * separately persisted to Tigris (see `attachmentExtract.ts`'s CSV
   * branch in `@idaria/orchestrator`).
   */
  sourceStorageKey?: string;
  columns: DatasetColumnSchema[];
  /**
   * Already privacy-scanned rows. MUST be scrubbed by the caller before
   * this call — see {@link KnowledgeGraph.ingestDataset}.
   */
  rows: ReadonlyArray<Record<string, unknown>>;
}

export interface DatasetIngestResult {
  datasetId: string;
  rowCount: number;
  /** External id of the single Dataset `PluginEntity` graph node. */
  graphNodeId: string;
}

export interface DatasetSummary {
  id: string;
  name: string;
  sourceFileName: string;
  ownerIdariaUserId: string;
  rowCount: number;
  columns: DatasetColumnSchema[];
  createdAt: string;
}

export type DatasetFilterOp =
  | 'eq'
  | 'neq'
  | 'gt'
  | 'gte'
  | 'lt'
  | 'lte'
  | 'contains';

export interface DatasetFilter {
  column: string;
  op: DatasetFilterOp;
  value: string | number | boolean;
}

export type DatasetAggregateFn = 'count' | 'sum' | 'avg' | 'min' | 'max';

export interface DatasetAggregate {
  fn: DatasetAggregateFn;
  /** Required for every `fn` except `'count'`. */
  column?: string;
}

/**
 * Constrained query DSL for the `query_dataset` native tool (#430) — the
 * model never writes raw SQL. Every `column` referenced (in `filters`,
 * `groupBy`, or `aggregate`) MUST name a column from the dataset's own
 * inferred schema; backends reject unknown columns instead of passing them
 * through to a query string.
 */
export interface DatasetQueryOptions {
  filters?: DatasetFilter[];
  /** Group the aggregate by this column instead of collapsing to one row.
   *  Requires `aggregate` — a `groupBy` without one is refused
   *  (`group_by_requires_aggregate`, #1844) instead of silently dropped. */
  groupBy?: string;
  aggregate?: DatasetAggregate;
  /** Page size: rows without `aggregate`, groups with `aggregate` +
   *  `groupBy` (#1844 — groups used to be capped at a fixed 200 that
   *  `limit`/`offset` could not page past). Clamped to [1, 200] server-side.
   *  Default 50. */
  limit?: number;
  offset?: number;
}

export interface DatasetQueryResult {
  /** Raw matching rows — populated only when `aggregate` was omitted. */
  rows?: Array<Record<string, unknown>>;
  /** One entry per group — populated only when `aggregate` + `groupBy` were
   *  both set. One page of groups, ordered by value (desc, nulls last), then
   *  key; `limit`/`offset` page through them. */
  groups?: Array<{ key: unknown; value: number | null }>;
  /** Total number of groups before `limit`/`offset` — set with `groups`, so
   *  a caller can tell a complete list from a page (#1844). Optional: a
   *  backend that predates it omits it. */
  totalGroups?: number;
  /** Single scalar — populated only when `aggregate` was set without `groupBy`. */
  aggregateValue?: number | null;
  /**
   * Total rows matching `filters`, before `limit`/`offset` — lets a caller
   * (the `query_dataset` tool's response text) surface "showing 50 of 4,213"
   * instead of silently truncating.
   */
  totalMatched: number;
}

/** Thrown by {@link validateDatasetQueryOptions} when a `query_dataset`
 *  request references a column the dataset's inferred schema doesn't have,
 *  or an aggregate is missing its required column. Caller-input error, not
 *  an ACL failure — distinct from the `null` (not found / not owned) return
 *  of {@link KnowledgeGraph.queryDatasetRows}. */
export class DatasetQueryValidationError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'DatasetQueryValidationError';
  }
}

export interface NormalizedDatasetQuery {
  filters: DatasetFilter[];
  groupBy?: string;
  aggregate?: DatasetAggregate;
  limit: number;
  offset: number;
}

const DATASET_QUERY_LIMIT_MIN = 1;
const DATASET_QUERY_LIMIT_MAX = 200;
const DATASET_QUERY_LIMIT_DEFAULT = 50;

/**
 * Shared validation for the `query_dataset` constrained DSL (#430) — both
 * `NeonKnowledgeGraph` and `InMemoryKnowledgeGraph` call this FIRST so the
 * two backends reject the same malformed requests identically. Every
 * `column` reference is checked against the dataset's own inferred schema
 * (`columns`); `limit`/`offset` are clamped rather than rejected, since an
 * over-large limit is a harmless caller mistake, not a shape violation.
 */
const RANGE_COMPARISON_OPS: ReadonlySet<DatasetFilterOp> = new Set([
  'gt',
  'gte',
  'lt',
  'lte',
]);

/**
 * #2302 (ADR-0267) — the stored form of a `date` dataset cell: an ISO date or
 * datetime as the import writes it (`datasetDates.ts`, #1845), optionally
 * with seconds, a fraction and a trailing `Z`. POSIX-compatible so the Neon
 * backend can use the same pattern with `~` as the guard before its
 * `::timestamp` cast. A filter value of a date range must match it too.
 */
export const DATASET_DATE_VALUE_PATTERN =
  '^[0-9]{4}-[0-9]{2}-[0-9]{2}(T[0-9]{2}:[0-9]{2}(:[0-9]{2}(\\.[0-9]+)?)?Z?)?$';

const DATASET_DATE_VALUE_RE = new RegExp(DATASET_DATE_VALUE_PATTERN);
const ISO_DATE_LENGTH = 10;

/**
 * #2302 (ADR-0267) — a stored date cell (or a date range bound) as a
 * comparable number: milliseconds of its wall-clock time read as UTC. A
 * date-only value is its midnight; a trailing `Z` is ignored, so a `Z` value
 * and a naive one compare by the time they show (the import converts every
 * offset to `Z`, the Neon backend's `::timestamp` cast drops it the same
 * way). `undefined` for anything else: a non-string, a value that is not in
 * {@link DATASET_DATE_VALUE_PATTERN}, or an impossible calendar date
 * (`2024-02-30`).
 */
export function datasetDateTime(value: unknown): number | undefined {
  if (typeof value !== 'string' || !DATASET_DATE_VALUE_RE.test(value)) return undefined;
  const wallClock = value.endsWith('Z') ? value.slice(0, -1) : value;
  const datePart = wallClock.slice(0, ISO_DATE_LENGTH);
  const time = wallClock.length === ISO_DATE_LENGTH ? 'T00:00:00' : wallClock.slice(ISO_DATE_LENGTH);
  const ms = Date.parse(`${datePart}${time}Z`);
  if (Number.isNaN(ms)) return undefined;
  // `Date.parse` rolls an impossible day over (`02-30` → `03-01`).
  return new Date(ms).toISOString().slice(0, ISO_DATE_LENGTH) === datePart ? ms : undefined;
}

/** #2302 — a range op (`gt`/`gte`/`lt`/`lte`) on a `number` or a `date`
 *  column; a `date` bound must be a {@link datasetDateTime} value. */
function assertRangeFilter(f: DatasetFilter, column: DatasetColumnSchema): void {
  if (column.type === 'number') return;
  if (column.type !== 'date') {
    throw new DatasetQueryValidationError(
      'op_type_mismatch',
      `filter op '${f.op}' on column '${f.column}' needs a number or date column (got '${column.type}')`,
    );
  }
  if (datasetDateTime(f.value) === undefined) {
    throw new DatasetQueryValidationError(
      'invalid_date_value',
      `filter op '${f.op}' on date column '${f.column}' needs a date value — an ISO date \`yyyy-mm-dd\` or datetime \`yyyy-mm-ddThh:mm[:ss][Z]\``,
    );
  }
}

export function validateDatasetQueryOptions(
  columns: readonly DatasetColumnSchema[],
  opts: DatasetQueryOptions | undefined,
): NormalizedDatasetQuery {
  const columnsByName = new Map(columns.map((c) => [c.name, c]));
  const filters = opts?.filters ?? [];
  for (const f of filters) {
    const column = columnsByName.get(f.column);
    if (!column) {
      throw new DatasetQueryValidationError(
        'unknown_filter_column',
        `filter references unknown column '${f.column}'`,
      );
    }
    // #2302 — date columns joined the range ops once the import stored
    // dates as ISO (#1845). A column with encrypted cells stays refused for
    // every op (`assertNoEncryptedQueryColumns`), ranges included.
    if (RANGE_COMPARISON_OPS.has(f.op)) assertRangeFilter(f, column);
    if (f.op === 'contains' && column.type !== 'string') {
      throw new DatasetQueryValidationError(
        'op_type_mismatch',
        `filter op 'contains' on column '${f.column}' needs a string column (got '${column.type}')`,
      );
    }
  }
  if (opts?.groupBy !== undefined && !columnsByName.has(opts.groupBy)) {
    throw new DatasetQueryValidationError(
      'unknown_group_by_column',
      `groupBy references unknown column '${opts.groupBy}'`,
    );
  }
  if (opts?.groupBy !== undefined && opts.aggregate === undefined) {
    throw new DatasetQueryValidationError(
      'group_by_requires_aggregate',
      `groupBy '${opts.groupBy}' needs an aggregate (e.g. { fn: 'count' }) — without one there is nothing to group`,
    );
  }
  if (opts?.aggregate) {
    if (opts.aggregate.fn !== 'count') {
      if (opts.aggregate.column === undefined) {
        throw new DatasetQueryValidationError(
          'aggregate_column_required',
          `aggregate '${opts.aggregate.fn}' requires a column`,
        );
      }
      const aggColumn = columnsByName.get(opts.aggregate.column);
      if (!aggColumn) {
        throw new DatasetQueryValidationError(
          'unknown_aggregate_column',
          `aggregate references unknown column '${opts.aggregate.column}'`,
        );
      }
      if (aggColumn.type !== 'number') {
        throw new DatasetQueryValidationError(
          'aggregate_type_mismatch',
          `aggregate '${opts.aggregate.fn}' needs a number column (got '${aggColumn.type}')`,
        );
      }
    }
  }
  const rawLimit = opts?.limit ?? DATASET_QUERY_LIMIT_DEFAULT;
  const limit = Math.min(
    DATASET_QUERY_LIMIT_MAX,
    Math.max(
      DATASET_QUERY_LIMIT_MIN,
      rawLimit === 0 ? 1 : Math.trunc(rawLimit) || DATASET_QUERY_LIMIT_DEFAULT,
    ),
  );
  const rawOffset = opts?.offset ?? 0;
  const offset = Math.max(0, Math.trunc(rawOffset));
  return {
    filters,
    ...(opts?.groupBy !== undefined ? { groupBy: opts.groupBy } : {}),
    ...(opts?.aggregate !== undefined ? { aggregate: opts.aggregate } : {}),
    limit,
    offset,
  };
}

/**
 * Prefix of a dataset cell the import stored encrypted (ADR 0098,
 * `datasetCellCrypto.ts`): `enc1:<base64url(iv ‖ tag ‖ ciphertext)>`.
 */
export const ENCRYPTED_DATASET_CELL_PREFIX = 'enc1:';

/** Whether a stored dataset cell is an encrypted one. */
export function isEncryptedDatasetCell(value: unknown): boolean {
  return typeof value === 'string' && value.startsWith(ENCRYPTED_DATASET_CELL_PREFIX);
}

/** The columns a normalized query compares by stored value: every filter
 *  column plus `groupBy`. Deduplicated, in query order. */
export function datasetQueryValueColumns(query: NormalizedDatasetQuery): string[] {
  const columns = query.filters.map((f) => f.column);
  if (query.groupBy !== undefined) columns.push(query.groupBy);
  return [...new Set(columns)];
}

/**
 * #1849 — refuse a filter or `groupBy` on a column that holds encrypted
 * cells. Every cell has its own IV, so the stored ciphertext never equals the
 * plaintext the caller sends nor another cell's ciphertext: `eq`/`contains`
 * silently matched nothing and `groupBy` returned one group per row keyed by
 * ciphertext. Same rule as the `__k_*` filter refusal (ADR 0098): an
 * explicit error instead of a confidently wrong answer. Both backends call
 * this with the columns of the dataset that hold at least one `enc1:` cell.
 */
export function assertNoEncryptedQueryColumns(
  query: NormalizedDatasetQuery,
  encryptedColumns: ReadonlySet<string>,
): void {
  const hit = datasetQueryValueColumns(query).find((c) => encryptedColumns.has(c));
  if (hit === undefined) return;
  const use = query.groupBy === hit ? 'group by' : 'filter on';
  throw new DatasetQueryValidationError(
    'encrypted_column',
    `cannot ${use} column '${hit}': it holds cells the privacy scan flagged at import, stored encrypted, so stored values never match. Read the rows without this ${query.groupBy === hit ? 'grouping' : 'filter'} instead.`,
  );
}
