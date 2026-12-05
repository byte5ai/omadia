# Changelog — `@idaria/plugin-api`

The type contract every idaria plugin compiles against. The package is
`private: true` and is not published to npm; plugin repositories consume it by
`file:` link or a vendored `.d.ts` (epic #470, decision D1).

Versioning is SemVer over the **exported type surface**. Removing or narrowing
an exported type, or adding a required member to an interface a plugin
implements, is a major.

## 1.117.0 — 2026-12-05

Additive (ADR-0391).

- `TurnIdentityGuardVerdict.firstDraft?` — the turn's answer is the agent's one rewrite after the
  identity guard blocked its first draft: `outcome: 'blocked'`, the `layer`, its `latencyMs` and the
  deterministic rule as `reason`. The draft's text is kept nowhere. The verdict's own fields then
  describe the rewrite. Set by the kernel only; a graph backend stores the verdict as before.

## 1.116.0 — 2026-12-04

Additive (ADR-0390).

- `TurnIngest.colleagueContributions?` and `TurnColleagueContribution` (`{ speaker, text? }`): what
  colleagues contributed to a turn as messages of their own, as the turn's model received it
  (masked wording, or only the fact). Set by the kernel; a graph backend stores it as a Turn
  property when present and leaves the stored value alone when absent. A plugin never sets it.
  Only the kernel's context tail of the same conversation reads it back; `knowledgeGraph@1` reads
  (`getSession`, `getNeighbors`) return a Turn without it. A backend that ignores the field
  stays correct: the agent then sees its own answers only, as before.

## 1.115.0 — 2026-12-03

No type changes; the meaning of `Contribution` on an answer changes (ADR-0379, channel-sdk 0.3.24).

- A consulted agent's contribution is its **own message**. In a messenger the kernel posts it through
  that agent's own bot (`ConversationSendProvider.sendToConversation` with `asChannelKey`), and
  `SemanticAnswer.contributions` no longer lists it. What the field still carries: `delivered`
  contributions of the web chat (show each as the colleague's own message) and `failed` ones (show
  `text`). A channel plugin never renders a contribution as a block inside the asking agent's message.
- A plugin that stops rendering `delivered` contributions needs this kernel: `compat.core: ">=1.115.0 <2.0"`.

## 1.114.0 — 2026-11-27

Additive (ADR-0300, #2335; 1.113.0 is W43 #2360, the lander renumbers if needed).

- `ResolveOrCreateChannelIdentityResult.linkedDirectoryPersonId?` — an operator link to a
  directory person (a colleague of the Entra tenant without a web login), exclusive with
  `linkedUserId`.
- `ChannelIdentityLinkInput.target` takes `userId?` **or** `directoryPersonId?` (exactly one;
  a backend refuses neither/both with `invalid_link_target`). Only the kernel's graph backends
  implement `linkChannelIdentity` (kernel-only in the bounded services). A third-party `KnowledgeGraph`
  implementation that reads `target.userId` as a required string must handle the person
  variant; no plugin implements it today.
- `CHANNEL_IDENTITY_LINK_PROPS` includes `linkedDirectoryPersonId`.

## 1.113.0 — 2026-11-27

Additive. (Wave 7, W43; the lander renumbers if another PR takes 1.113.0.)

### Added

- **`MemoryStore.appendFile?`** and **`appendToMemoryFile(store, path, content)`** (#1753,
  ADR-0322): append without reading the file back; the helper falls back to read + write for a
  store or decorator without `appendFile`.
- **`ConversationHistoryPurgeFilter.conversationScopes`** and **`matchesConversationScope`**
  (#1753, ADR-0323): restrict the conversation-history purge to unqualified conversation keys,
  under every agent.

## 1.112.0 — 2026-11-27

Additive. (Numbered after 1.108.0–1.111.0 of #2331 / #2332 / #2328 / #2343; the lander
renumbers if needed.)

### Added

- **`newProcessId()`** and **`ProcessRecord.legacyId`** (#2296, ADR-0295): process ids are
  opaque (`process:<uuid>`); a process written before keeps its old `process:<scope>:<slug>` id
  as `legacyId`, and providers resolve either form.
- **`UnresolvedSurrogateCountOptions.reservedShapes`** (#2296): also count reserved-shape
  surrogates (`PLATZHALTER-*`, pool names at `example.net`) whichever turn minted them; for
  stored text read back into a turn.

### Deprecated

- **`buildProcessId(scope, title)`** (#2296): the slug carries the title's values into the id.
  Kept to recognise old ids; new processes use `newProcessId()`.

## 1.111.0 — 2026-11-27

Additive.

### Added

- **`ToolRegistrationOptions.sideEffects?`** (`'read' | 'write' | 'none'`; ADR-0299, #2338): what calling
  the tool does to its system, decided at activation, for a tool whose effect depends on the instance's
  configuration. Wins over the manifest's `capabilities[].side_effects` for that tool; a declared
  `writeCapabilities` still counts as `write`. Diagrams declares `none` only while its Kroki renderer is
  internal.

## 1.110.0 — 2026-11-27

Additive.

### Added

- **`DATASET_DATE_VALUE_PATTERN`** / **`datasetDateTime(value)`** (#2302, ADR-0267): the
  stored ISO form of a `date` dataset cell and its comparable wall-clock milliseconds
  (date-only = midnight, a trailing `Z` read as wall clock, impossible dates `undefined`).
- **`fileLinkRenewal@1`** (`FILE_LINK_RENEWAL_SERVICE_NAME`, `FileLinkRenewalService`,
  `FileLinkRenewer`, `SignedFileLink`, `RenewedFileLink`; ADR-0266, #1964): kernel-provided. A
  plugin that hands out signed download links registers a renewer for its route prefix; the
  kernel route `POST /api/v1/files/renew` uses it to re-sign an expired link for a signed-in
  caller without re-generating the file.

### Changed

- `validateDatasetQueryOptions` accepts `gt`/`gte`/`lt`/`lte` on `date` columns; the bound
  must be a `datasetDateTime` value, else `DatasetQueryValidationError` code
  `invalid_date_value`. Ranges on `string`/`boolean` columns stay `op_type_mismatch`;
  encrypted columns stay `encrypted_column`.

## 1.109.0 — 2026-11-27

Additive. (Numbered after 1.108.0 of the sibling W31 PR #2331; the lander renumbers if needed.)

### Added

- **`BulkPromoteRunOptions.mayPromote`** and **`BulkPromoteCandidate`** (#2294): a per-turn
  discretion gate the kernel supplies by decorating the published `bulkPromotion@1` service. A
  refused turn is counted as `skipped`; a throw refuses.
- **`BulkPromotionService.listRetired?` / `unretire?`**, `RetiredTurn`, `UnretireOutcome`
  (#2295): list turns retired from promotion (ids and reasons, no text) and let an operator
  allow one again; a turn no person owns stays retired (`no_person_owner`).

## 1.108.0 — 2026-11-27

Additive.

### Added

- **`KnowledgeGraph.listUserChannelIdentities?(idariaUserId)`** and the `UserChannelIdentity`
  type plus `parseChannelIdentityNodeId` (#2293): the channel identities linked to a person's
  `User` cluster. Kernel-only in the bounded graph services; a user purge uses it to reach the
  per-channel context trees of every identity and the person's accounts.

### Deprecated

- **`SYSTEM_AUDIT_ACTOR_UUID`** (#2297): now an alias of `SYSTEM_ACTOR_IDARIA_USER_ID` (same nil
  UUID); use `SYSTEM_ACTOR_IDARIA_USER_ID` for every system actor in audit rows. Removed with the
  next major.

## 1.107.0 — 2026-11-27

Additive.

### Added

- **`KnowledgeGraph.linkChannelIdentity?`** (`ChannelIdentityLinkInput`, `ChannelIdentityLinkResult`,
  `CHANNEL_IDENTITY_LINK_PROPS`; ADR-0225, ADR-0280, #1995): kernel-only. Points a channel identity at
  an account's User-Cluster on an operator's link, or back to a fresh cluster of its own. Both graph
  backends implement it.
- **`ResolveOrCreateChannelIdentityResult.linkedUserId?`**: the `users.id` an operator linked the
  identity to; the kernel runs a plugin channel turn of a linked identity as that account.

## 1.106.0 — 2026-11-26

Additive.

### Added

- **`generatedObjects@1`** (`GENERATED_OBJECTS_SERVICE_NAME`, `GeneratedObjectsService`,
  `GeneratedObjectDeleter`; ADR-0187, #1986): kernel-provided. A plugin that writes generated
  files records each key under the current turn's person and chat and registers how its objects
  are deleted; the kernel deletes a key once no chat or person references it.

## 1.105.0 — 2026-11-26

Additive.

### Added

- **`AclMutationOptions.systemActor?`** (ADR-0190): audit-only label
  (`system:<job>`) for a mutation a kernel job decided. Authorisation still checks
  `actorIdariaUserId`; the audit row names the job (`SYSTEM_AUDIT_ACTOR_UUID` +
  the label) and a resolved pair carries `resolved_by: null`.
- **`SYSTEM_AUDIT_ACTOR_UUID`**: the nil uuid a job's audit row carries.
- **`PROMOTION_RETIRED_PROP`** (`promotionRetired`): the Turn property that keeps a
  turn out of auto and bulk promotion once an entry derived from it was deleted,
  discarded or merged away, or the turn proved unpromotable.
- **`BulkPromotePhaseResult.skipped?`**: turns the run left alone on purpose
  (retired, no person owner, missing excerpt, narration), apart from `failed`.
- **`extractRecallSearchTerms` / `buildRecallTsQuery` / `RECALL_QUERY_MAX_TERMS`**
  (#1822): the content terms of a message and an OR `tsquery` over them for
  full-text recall; `null` when the message has no content term.
- **`MEMORY_CORRECTED_AT_PROP`** (`corrected_at`) / **`isMemorableContentCorrection`**
  and **`RecalledInsight.asOf?` / `correctedByUser?`** (#1863): a person's content edit
  of a memorable entry is stamped and recalled with its day.
- **`markMemorableKnowledgeInconsistencyChecked(id, opts?: { verdictLost?: boolean })`**
  and **`INCONSISTENCY_MAX_LOST_VERDICTS`** (ADR-0190, #1861): a pass that lost a
  verdict records an attempt (`inconsistency_lost_verdicts`,
  `last_inconsistency_attempt_at`) instead of the marker; after the limit the entry is
  marked checked with `inconsistency_check_outcome: 'verdict_lost'`. A third-party
  provider that ignores the option sets the marker on the first lost pass, as all
  providers did before #1861 (no retry, no endless retries either).

### Changed (behaviour)

- `deleteMemory` on both bundled providers retires the entry's source turns and
  dismisses its open contradiction and duplicate pairs (`closed_reason:
  'memory_deleted'`); `resolveInconsistency` / `resolveMergeCandidate` refuse a
  resolution that keeps a deleted side (`keeper_missing`).
- `searchTurns`, the lexical leg of `searchTurnsByEmbedding` and process recall
  on both bundled providers OR-match the message's content terms
  (`buildRecallTsQuery`) instead of requiring every word; a message without a
  content term has no lexical leg (#1822).
- `updateMemorableKnowledge` on both bundled providers stamps `corrected_at` when the
  patch changes kind, summary or rationale (#1863).
- `listMemorableKnowledgeIdsForBulkInconsistencyCheck` on both bundled providers puts
  never-attempted entries first, then orders by the last lost attempt and age.
- `extractRecallSearchTerms` keeps two-letter acronyms written in capitals ("IT",
  "HR", "EU"); lowercase two-letter words stay out.

## 1.104.0 — 2026-11-26

Additive.

### Added

- **`ListMemorableKnowledgeOptions.offset`** (optional): skip that many
  entries of the newest-first list, so `listMemorableKnowledgeFor` can page
  past `limit` (#1853). Both bundled providers implement it and break ties on
  equal `created_at` by id, so pages do not overlap.

## 1.102.0 — 2026-11-26

Additive.

### Added

- **`SYSTEM_NOTICE_CODES`: `model_unavailable`** (#1877). The management
  notice for a turn that cannot run: the agent's model policy pins a primary
  whose provider has no key (or was removed) and allows no fallback. Before,
  such a turn ran silently on the host's default provider.

## 1.101.0 — 2026-11-26

Additive.

### Added

- **`DatasetQueryResult.totalGroups?`**: the number of groups before
  `limit`/`offset` when `groupBy` is set (#1844). Both bundled providers set it.
- **`ENCRYPTED_DATASET_CELL_PREFIX`**, **`isEncryptedDatasetCell(value)`**,
  **`datasetQueryValueColumns(query)`** and
  **`assertNoEncryptedQueryColumns(query, encryptedColumns)`** (#1849): the
  shared refusal of a filter or `groupBy` on a column that holds encrypted
  (`enc1:`) cells — `DatasetQueryValidationError` code `encrypted_column`.

### Changed (behaviour)

- `validateDatasetQueryOptions` refuses `groupBy` without `aggregate`
  (`group_by_requires_aggregate`) instead of the providers silently dropping
  the grouping (#1844).
- With `groupBy`, `limit`/`offset` page through the groups (ordered by value
  descending, nulls last, then key). Both providers used to return a fixed
  first 200 groups whatever `limit`/`offset` said.

## 1.100.0 — 2026-11-26

Additive.

### Added

- **`KnowledgeGraph.listOwnerlessMemorableKnowledge?(opts)`** and
  **`KnowledgeGraph.deleteOwnerlessMemory?(id, actor)`** (optional, ADR-0185):
  the operator view of memorable knowledge with an empty `acl_owners` (scratch
  reaper, seeded rules), which no owner gate lets anyone delete. The delete
  writes an ACL audit row and refuses an entry that has an owner
  (`has_owners`). Both bundled providers implement them; the bounded
  `knowledgeGraph@1` classifies them `kernel-only`.
- **`ListOwnerlessMemorableKnowledgeOptions`**, **`SYSTEM_ACTOR_IDARIA_USER_ID`** (nil UUID).
- **`KnowledgeGraph.findIdariaUserIdByChannelIdentity?`**, **`countUserIdentity?`**,
  **`purgeUserIdentity?`** (optional, ADR-0186): resolve a channel identity to its person,
  count/delete the `User` cluster root and its `ChannelIdentity` nodes.
- **`ProcessMemoryService.countByCreator?` / `purgeByCreator?`** and
  **`WriteProcessInput.createdByIdariaUserId`** (#1843).
- **`MemorableKnowledgeCount`** / **`MemorableKnowledgePurgeResult`**: the count and purge
  results gain optional `deowned` / `excerpts` and `deownedNodes` / `deletedExcerpts`.
  `MemorableKnowledgePurgeFilter.actorIdariaUserId?`.

### Changed (behaviour)

- `MemorableKnowledgePurgeFilter.aclOwner` erases the owner (#1842): an entry with other
  owners is de-owned (ACL audit `shrink`), only entries the person owns alone are deleted.
## 1.99.0 — 2026-11-26

No type change; the documented behaviour of three methods changes (#1821, #1823).

### Changed (behaviour)

- **`KnowledgeGraph.addOwner`** refuses a user with no User-Cluster node
  (`user_not_found`, nothing changes) and writes the `INVOLVED` edge with the
  owner, so the entry appears in the new owner's `listMemorableKnowledgeFor`.
  **`removeOwner`** drops that edge. Both bundled providers.
- **`MemorableKnowledgeIngest.visibility`** omitted now stores `private` on
  both providers, as this contract already said; before, both fell back to
  `team`, which recall's team branch hands to every account and agent. Pass
  `team` / `public` only for knowledge shared on purpose (ADR-0183).

## 1.98.0 — 2026-11-25

Additive.

### Added

- **`KnowledgeGraph.getNeighborsOfType?(nodeIds, type)`** (optional): the
  direct neighbours of type `type` of several nodes in one round-trip, keyed
  by the requested id (`[]` for none or an unknown id). Both bundled
  providers implement it. The bounded `knowledgeGraph@1` leaves it off, so a
  plugin walks with `getNeighbors` and `neighborsOfType` falls back to that.
- **`neighborsOfType(graph, nodeIds, type)`**: calls it where the provider has
  it, otherwise `getNeighbors` per node.

### Changed (behaviour)

- The bounded `findEntities` reads the capturing turns of all hits with one
  batched call instead of one `getNeighbors` per hit (N+1).
- ADR-0167: entity and fact writes through `knowledgeGraph@1` and
  `ctx.knowledgeGraph` stay in the plugin's `permissions.graph.entity_systems`
  (`KgEntityNamespaceError`); `ctx.knowledgeGraph.ingestFacts` now checks the
  systems of `mentionedEntityIds` and that `factId` is a fact id (`fact:…`). The
  `KnowledgeGraphAccessor.ingestFacts` doc no longer allows mentions of other
  systems. A plugin declaring none still writes through the service during the
  transition, with a warning. The kernel's own node-id namespaces (`turn`,
  `session`, `user`, channel kinds, …) and systems with a colon are refused for
  every plugin.
- `ctx.services.get('topicClustering')` returns a form whose methods throw
  `GraphServiceRefusedError` (`kernel-only`) for every plugin but the provider
  and the boundary implementers; `replace` of it is refused the same way.

## 1.97.0 — 2026-11-25

Security fix (#1851, ADR 0045). Caller-breaking on purpose, released as a minor.

### Changed

- **`TopicClusteringService.list(viewerIdariaUserId)`** takes the viewer and
  returns only topics whose every current member that viewer may read. A
  topic's name and description are written from its members' summaries, so
  a topic is content of every member. `getWithMembers` returns `null` for a
  viewer who misses any member instead of a topic with a shortened member
  list. A topic that lost a member since it was written is hidden until the
  next re-cluster.
- Why a minor: the parameter is required, which breaks a caller that passes
  none. The kernel's `/api/v1/admin/topics` route is the only caller in tree
  and in the known plugin repositories; implementers are unaffected, and an
  optional viewer would reopen the leak.

## 1.96.0 — 2026-11-25

Additive (ADR-0044).

### Added

- **`GraphServiceRefusedError`** (`reason: 'kernel-only' | 'no-boundary' |
  'out-of-scope'`).
  `ctx.services.get('knowledgeGraph' | 'processMemory' | 'memoryStore')` now
  returns a bounded form of the service for every plugin except the providers
  and the kernel modules that implement the graph read boundary:
  - `knowledgeGraph@1`: entity writes (`ingestEntities`, `ingestFacts`) and
    `stats` pass; `findEntities` passes outside a turn and in `off` /
    `enforce`, and in a context-bound turn keeps master data plus entities a
    visible turn captured; turn, session, neighbour and plan reads follow the
    turn's boundary and throw `no-boundary` outside a turn; plan reads and
    writes reach only the turn's own conversation (`out-of-scope`); methods across
    users or agents (curated memory, ACL audit, purges, topics, review queues,
    datasets, run traces, `ingestTurn`, `listSessions`, `listRecentPlans`)
    throw `kernel-only`. Methods a provider has beyond the contract are not
    reachable.
  - `processMemory@1`: reads see what `query_processes` sees (this agent's
    processes; none in a context-bound `enforce-strict` / `members` turn) and
    throw `no-boundary` outside a turn; an edit of a process the turn may not
    read answers `not-found`; a write into another agent's scope throws
    `out-of-scope`.
  - `memoryStore@1`: the private trees (`orchestrators`, `agents`, `contexts`,
    `sessions`, `chat-sessions`, `ui-prefs`) and loose files at the root throw
    `MemoryPathError`; the `_*` trees and `core/audit` are read-only.
  - `ctx.services.replace` of these three names throws `kernel-only` for
    every plugin that does not hold the raw service.

### Changed (behaviour)

- `ctx.knowledgeGraph.searchTurns` / `findEntityCapturedTurns` /
  `getNeighbors` throw `GraphServiceRefusedError` (`no-boundary`) outside a
  turn instead of reading the whole tenant; inside a turn whose boundary is
  not bound yet they see nothing.

## 1.95.0 — 2026-11-25

Additive.

### Added

- **`QueryProcessesInput.agentScopePrefix`**. `processMemory.query` keeps only
  the processes of that agent (the `scopeBelongsToAgent` rule) before `limit`
  applies. `query_processes` passes it in a turn bounded to one agent: it used
  to over-fetch four times the limit and filter afterwards, and with the
  store's 50-row cap other agents' processes could still crowd this agent's
  out. A provider that ignores it returns other agents' processes; the in-tree
  Neon store honours it.

## 1.94.0 — 2026-11-24

Additive (#2204).

### Added

- **`SessionReadOptions.userId`**. `getSession(scope, { userId })` keeps only
  the turns that user sent; a session left with none reads as `null`. The
  graph tool and a plugin's turn reads use it in `off` / `enforce` context
  memory, where a turn may read only its user's own chats with the agent. A
  provider that ignores it returns other users' turns; the in-tree providers
  honour it.
- **`scopeBelongsToAgent(scope, prefix)`**. The rule the backends apply to
  `agentScopePrefix`, for a caller that re-checks a hit's scope: the default
  agent also owns the legacy unqualified scopes.

## 1.93.0 — 2026-11-24

Additive (channel-sdk 0.3.14): the kernel no longer knows a plugin id for the
Teams default bot.

### Added

- **`DefaultChannelKeyProvider`** and the optional
  **`ChannelCoreApi.registerDefaultChannelKeyProvider(channelId, provider)`**
  (`@idaria/channel-sdk`): a channel plugin that registers no
  `AgentIdentityProvider` (Teams, whose agent bots the kernel provisions)
  names its own default bot, the only unknown bot key the Conductor routes
  to a binding or the fallback agent. Same lifecycle as the other channel
  providers: one owner per channel type, dropped when the channel
  deactivates. `@idaria/channel-teams` 0.45.0 registers it.

## 1.92.0 — 2026-11-24

Additive (spec 2042 follow-up: recalled plans carry discretion labels, #2194).

### Added

- **`RecalledPlan.turnId`** (optional): the external id of the turn that
  wrote the plan. The recall brings that turn's discretion labels into the
  recalling turn, so a plan written in a 1:1 is not shown to, or restated
  for, a room with other readers.

## 1.91.0 — 2026-11-24

Additive (spec 2042 follow-up: agent names are not masked, #2191, #2192).

### Added

- **`AGENT_NAMES_SERVICE_NAME`** (`agentNames@1`) and **`AgentNamesProvider`**:
  the kernel's snapshot of the roster's agent names (slugs, display names,
  identity names of the existing agents) minus every name an active user
  bears; `null` while not known. A privacy provider exempts them under the
  `ownNames` rules in every turn and in stored-text scopes, so a colleague
  agent named in a consultation and an agent's own name in a background job
  stay as written.

## 1.90.0 — 2026-11-23

Additive (spec 2042 follow-up: an agent's own name is not masked in its own turn).

### Added

- **`PrivacyPromptMaskRequest.ownNames`**,
  **`PrivacyReplayedAnswerRequest.ownNames`** and
  **`PrivacyVerifierProjectionRequest.ownNames`** (optional): the speaking
  agent's own names (display name, slug and identity name). A privacy
  provider leaves a detected span whose whole value equals one of them
  (ignoring case, surrounding quotes and punctuation) as written and does
  not book it; the operator deny-list always wins, other names are masked
  as before.

## 1.89.0 — 2026-11-23

Additive (spec 2042 follow-up: a withheld answer is traceable, not remembered).

### Added

- **`TurnIngest.identityGuard`** (`TurnIdentityGuardVerdict`): the identity
  guard's verdict on the turn's answer: `outcome` (pass, blocked,
  unavailable), the deciding `layer` (deterministic, model), the total
  `latencyMs` and a `reason` (the rule, or why the judge was unavailable). A
  knowledge-graph provider stores it with the Turn.
- **`KnowledgeGraph.amendTurn?(turnExternalId, TurnAmend)`** (optional): patches
  a written Turn without classifying it again: the guard's verdict, and for a
  withheld answer its removal (answer emptied, embedding dropped, turn
  `tailOnly`).

## 1.88.0 — 2026-11-23

Additive (live runs of native facilitators on Slack, Discord and Telegram).

### Added

- **`CardSupport.asText`**. `true` when the channel shows no native cards and
  the kernel posts a card as numbered text, with a typed reply as its answer
  (#2086). A sender that explains how to answer says "reply in the chat" for
  such a channel, not "use the card". Absent on older kernels: read as `false`.

### Clarified

- **`NativeToolCallContext.callerPrincipalId`** is the conversation form
  `user:<channel user id>` on every channel (ADR 0032). The kernel no longer
  copies the routing principal a channel states on `TurnOrigin.principal`
  (`user:discord-user:<id>`, `user:<e-mail>`) into it.

## 1.87.0 — 2026-11-23

Additive (spec 2042 §5.10, criterion 37): the end-of-service notice after an
archetype plugin is removed.

### Added

- **`SYSTEM_NOTICE_CODES`: `archetype_plugin_removed`**. The registered
  `system` notice each home conversation of an agent gets once when the plugin
  that delivers its archetype is uninstalled: the agent is disabled, its
  running processes ended, and closing documents that needed its voice are
  not sent. Speaker `system`, posted through the channel's shared bot, never
  under the agent's own bot.

## 1.86.0 — 2026-11-23

Additive (spec 2042 §5.3, criterion 40, the canvas channel's agent picker;
§5.10, the S3c contract cleanup).

### Added

- **`NativeToolResult`, `NativeToolOutput`** (S3c, spec 2042 §5.10): a
  `NativeToolHandler` may resolve to `{ output, limitSignal?, postcondition?,
  structured? }` (the shape of `LocalSubAgentToolResult`) instead of text. The
  model sees `output` plus the limit note; a `postcondition` goes to the run
  trace and the verifier; `structured` never reaches the model. Helpers:
  `normalizeNativeToolResult`, `nativeToolResultText`, `isNativeToolResult`,
  `nativeToolDispatchText` (a value that is neither text nor a structured
  result passes through, so a non-string guard still refuses it). Text stays
  valid.
- **`NativeTextToolHandler`**: a `NativeToolHandler` that always answers with
  text; the kernel's own tools are typed with it.

### Changed (types)

- **`NativeToolHandler`** now resolves to `NativeToolOutput` (`string |
  NativeToolResult`). Additive for plugins, which implement handlers. Code
  that CALLS a `NativeToolHandler` and reads the result as a string no longer
  compiles: read it with `nativeToolResultText`, or type the handler as
  `NativeTextToolHandler` when it is known to answer with text.
  `ctx.tools.invoke` still resolves to text.
- **`agentDirectory@1`** (`AGENT_DIRECTORY_SERVICE_NAME`,
  `AgentDirectoryService`, `AgentDirectoryRequest`, `AgentDirectoryView`,
  `AgentDirectoryAgent`, `AgentDirectoryDefault`): the agents a person may
  address in a channel and what an unaddressed message from them reaches —
  the answer of `GET /api/v1/agents/directory`, for a channel plugin that
  cannot call that route. Given to `channel` plugins only. It lists; whether a
  turn runs is the channel resolver's decision.

### Changed (kernel behaviour, no type change)

- An addressed turn (`metadata.agentId`) of a channel with its own
  `dispatch_service` goes to that service with `ChatTurnInput.agentId` (channel
  SDK) once `resolveAgent` has bound the agent, instead of straight to the
  agent. A refusal and `/agent` commands stay with the management layer.

## 1.85.0 — 2026-11-22

Additive (#2090, spec 2043 §0, §5.2, §5.6; ADR 0030): the kernel bounds a
closing and the deadline wait itself, instead of trusting the plugin's
bookkeeping.

### Added

- **`OpenExecutionScopeRequest.eventAt?`** (`closing` only): when the closing
  event happened. The absolute limit of 30 days counts from it, also when the
  scope is opened later (a restart, a retried send). Not in the future
  (`invalid_request`, one minute of clock skew); an earlier event only shortens
  the limit, and one older than 30 days opens nothing (`limit_exceeded`).
- **`CLOSING_SCOPE_PURPOSES`**: what a `closing` scope authorizes —
  `essential_message`, `protocol_dispatch`, `consent`, `status`, `stop`,
  `invitation`, `readiness_check`, `roster_check`, and `other` for a `check`
  only. Everything else (`moderation`, `handshake`, `link`, `reminder`) is
  `purpose_not_allowed`: a closing never re-opens moderation.

- **`PrivateMessageRequest.replyToMessageId?`**: the message a private
  message replies to or quotes, as the channel states it (from
  `TurnOrigin.replyToMessageId`, channel-sdk 0.3.11). A direct reply to a
  reminder is bound to that reminder (spec 2043 §5.3, criterion 28).

### Changed (enforced by the kernel)

- **`extendScope(…, { deadlineWait: true })`** needs an open `closing` scope
  of the same process (`scope_order` otherwise) and never runs past the
  latest absolute limit of those (`limit_exceeded`). The plugin opens the
  closings of the sessions it waits for first, then the wait.

## 1.84.0 — 2026-11-22

Additive (spec 2043 §5.3, review of idaria-channel-telegram#13).

### Added

- **`SendPoll.multipleAnswers`** (and `TargetedPoll.multipleAnswers`,
  channel-sdk 0.3.10): a poll for an approval vote, where several options may
  be chosen. A channel posts a multi-answer poll and reports `{ optionIds }`;
  one that cannot must not post a single-choice poll for it, so one tap never
  replaces a written multi-option ballot. A poll that goes out as text keeps
  a multiple-choice question and a typed `1, 3` answers `{ optionIds }`.
  Older kernels drop the field.

## 1.83.0 — 2026-11-21

Additive (spec 2042 §5.10, the contract step S3b of #2053). Plugins that use
`agentEnvelope@1` or `piiFields` declare `compat.core: ">=1.83.0 <2.0"`.

### Added

- **`agentEnvelope@1`** (`AGENT_ENVELOPE_SERVICE_NAME`, `AgentEnvelope`,
  `AgentEnvelopeResolver`): the envelope of one agent, by `agents.id`, for a
  system module that works on its behalf (the canvas presentation helper).
  A lookup without a model; an agent that cannot serve has none. Given to
  system modules only.
- **`ToolRegistrationOptions.piiFields`** and
  **`PrivacyToolResultV4Request.piiFields`**: a native tool declares the PII
  fields of its result on its registration; the Privacy Shield masks every
  declared column of an interned result, whatever its classifier says.

### Changed (kernel behaviour, no type change)

- The kinds `agent` and `extension` are no longer uploaded, installed or
  updated. An installed plugin of one keeps running as legacy until it is
  rebuilt.
- The model gateway and the plugin network sandbox always enforce; a model
  call outside an execution context, a plugin request outside its network
  permission and a raw model service for a non-model plugin are refused.
- `decisionModel@1` passes the gateway as `complete`.

## 1.82.0 — 2026-11-20

Additive (spec 2043 §5.14, #2061): recording is quiet, with a reaction where
the channel supports one.

### Added

- **`ScopedConversationSendService.react?(request)`** (`conversationSend@2`):
  sets a reaction as the agent's own identity on a message of the
  conversation, named by the kernel's id of its stored inbound event
  (`messageEventId`). Drawn from the scope like a post to that conversation
  (action `post`, emission `data`); the kernel reacts only to a message it
  stored for this process in this conversation. Optional member: feature-detect it.
- **`ConversationSendCapabilities.reactions`**: the channel can set
  reactions as an agent's own identity.
- **`ConversationReaction`** (`'acknowledge'`) and `CONVERSATION_REACTIONS`:
  reactions are named by what they mean; each channel uses its own thumbs-up.
- **`ScopedReactionRequest`**, **`ScopedReactionOutcome`**.
## 1.81.0 — 2026-11-20

Additive (#2076, #2077, #2089, spec 2043 §5.3): linked session conversations
of a facilitation, the kernel-held session state with its read table, link
requests, and superseded revisions. Plugins that use any of it declare
`compat.core: ">=1.81.0 <2.0"`.

### Added

- **`SessionConversationState`**, `SESSION_CONVERSATION_TRANSITIONS`, and
  `ExecutionAuthorizationService.setSessionState` (optional): the state of a
  session a `session` reservation is for. The kernel derives reading from it
  (`scheduled` addressed only, `live`/`confirming` everything, `closed`/
  `cancelled` nothing, reservation released) and sending (released: only a
  `closing` scope; `confirming`: consent, status and stop). `live` needs the
  channel's readiness for every message there (`not_ready`).
- `ConversationReservation.sessionState` and `.sessionId`.
- **`ProcessConversationMessagesService.onLinkRequest`** (optional),
  `LinkRequest`, `LinkRequestReply`: a message addressing the agent inside a
  conversation none of its processes reads reaches the plugin as a typed link
  request, without being stored and without read access.
- `reserveConversation({ linkRequestId, sessionId })`: a session
  conversation is reserved only on a link request made inside it and offered
  to that process; the request is consumed, and the conversation becomes a
  target of the process's open `configuring` and `active` scopes.
- `ConversationMessageRecord.superseded` and `.latestRevision`, set on every
  read path for an older revision of a message or transcript segment.
- Refusal codes `link_not_authorized`, `not_ready`, `session_state`
  (execution) and `session_state` (process subscribe).

### Changed

- `reserveConversation` without a fitting `linkRequestId` is refused with
  `link_not_authorized` (no plugin linked session conversations before).

## 1.80.0 — 2026-11-20

Additive (#2066, spec 2043 §7): per-agent settings of an archetype.

### Added

- **`AgentProfile.archetypeSettings`** (optional): the values the operator set
  for the fields the agent's archetype declares in its manifest
  (`archetype.agent_settings`, types `enum` and `number_list`). Only set
  fields appear; a missing key means the plugin's own instance setting
  applies. The facilitator uses it for its default methods and reminder
  policy. Kernels older than 1.80.0 leave it out, so a plugin reads it as optional and
  needs no `compat.core` change.

## 1.79.0 — 2026-11-20

Additive (spec 2042 §5.3, §8 item 20): an agent's own bot on every channel,
step S7.

### Added

- **`SystemNoticeCode` `agent_own_bot`**: the management layer's answer to
  `/agent` sent to an agent's own bot (Teams, Telegram, Discord, Slack). That
  bot is always its agent, so nothing is selected.
- **`RoutinesIntegration.publishProactiveSend`**: the message carries the
  optional **`speaker`** (spec 2042 §5.12): who a trigger or routine delivery
  speaks as, so a shared bot can name the agent and an agent's own bot needs
  no name line. Absent on kernel texts (approvals, reminders).
- **`RoutineTurnInput.conversationRef`** documents **`asChannelKey`**: a turn
  through an agent's own bot names that bot on its delivery ref
  (`{ kind: 'channel', channelId, conversationId, asChannelKey }`); the kernel
  delivers such a ref only while the bot is still the delivering agent's.
- **`RoutineTurnInput.conductorBinding`** (optional, default `true`): `false`
  opens the routines scope without making the conversation the person's
  Conductor reminder target (a group, an agent's own bot).
- **`publishProactiveSend`** returns a disposer (`(() => void) | void`, void on
  older kernels): a channel calls it on deactivation; it removes only the
  sender it registered.

### Changed

- **`RoutineTurnInput.tenant`** is optional: a channel without tenants
  (Telegram, Discord, Slack) omits it and the kernel files the turn under the
  deployment tenant, as for the web chat. Callers that pass it are unchanged.

## 1.78.0 — 2026-11-20

Additive (#2053, epic #2042, spec 2042 §5.10, ADR-0014/0017): the plugin
boundary and the model gateway, step S3a (expand). This version marks a
kernel that loads the plugin kinds `integration`, `tool`, `skill`, `model`,
`system-module` and `agent-template` (beside `channel` and `archetype`),
reads `agent_templates:` and `capabilities[].side_effects`, runs every model
call in an execution context and sandboxes plugins' own network access.
Plugins that use any of it declare `compat.core: ">=1.78.0 <2.0"`.

### Added

- **`MaintenanceRunService`**, `MAINTENANCE_RUN_SERVICE_NAME`
  (`maintenanceRun@1`): index upkeep (e.g. an embedding backfill) runs as a
  maintenance run, embed only, under the instance's maintenance budget.
- **`OperatorJobsService`**, **`OperatorJob`**, **`ModelPassthroughService`**,
  `OPERATOR_JOBS_SERVICE_NAME`, `MODEL_PASSTHROUGH_SERVICE_NAME`
  (`operatorJobs@1`, `modelPassthrough@1`): a system module with a model
  loop of its own opens an operator job and forwards Anthropic Messages
  requests through the kernel, which holds the credentials. Given only to
  plugins of kind `system-module`.
- **`LlmScopeRequiredError`**: an archetype plugin's `ctx.llm` outside an
  execution scope.
- **`RawModelServiceRefusedError`**: a raw model client or provider pool
  (`anthropicClient`, `llm`, `llmProviderPool`) asked for by a plugin that
  may not hold one.

## 1.77.0 — 2026-11-20

Additive (#2082, #2085, #1876, epic #2042, spec 2042 §5.12, §5.13): stream S4.

### Added

- `ScheduleNode` gains the optional **`until`** (#2082, spec §5.12,
  ADR-0020): the deadline an Agent Builder schedule runs to; past it the
  schedule is disabled until an operator renews it.
- **`BatchJob`**, **`BatchJobRegistry`**, **`BatchJobResult`**,
  **`BatchJobRunOptions`** and the service name
  **`BATCH_JOB_REGISTRY_SERVICE`** (`batchJobRegistry@1`, #2082, spec §5.12):
  a plugin registers periodic learning or consolidation as a job; the kernel
  runs it as a bounded batch trigger per agent (deadline, budget, breaker)
  instead of a plugin's own interval.
- The boundary check of a data plan (#2085, spec §5.13 1a, criterion 35):
  **`DataPlanDescription`**, **`DataPlanVerdict`**, **`DataPlanGuard`**,
  **`describeToolCall`**, **`checkDataPlanPresets`**, **`ranksIndividuals`**
  and **`dataPlanText`** — a plan described by tool, identifiers, filter
  fields, order and top-N, never values. New boundary preset
  **`no-individual-rankings`** (category `data`), whose constraint is checked
  deterministically.

### Changed

- `JobHandler` runs (`ctx.jobs`) are refused every model call (#2082, spec
  §5.12): a job is deterministic work. A failing job backs off to bounded
  recovery probes (at most one hour apart) instead of running every tick.
  Model-backed learning or consolidation registers a `BatchJob`.

## 1.76.0 — 2026-11-20

Additive (#2051, epic #2042, spec 2042 §5.2): persona skills became working
modes beneath the agent's identity. Released with the agent model, step S2.

### Added

- **`RunTrace.workingMode`** (optional `{ skillId, name }`): the working mode a
  turn ran in. Trace data only, never a speaker; absent when no mode was
  selected, so older traces stay readable.

## 1.75.0 — 2026-11-20

Additive (epic #2042, step S6, spec 2042 §5.3/§5.14, ADR-0021): channels and
UIs show who speaks. This version marks a kernel whose `@idaria/channel-sdk`
provides the channel runtime values `runPacedTurn`, `speakerLine`,
`admitDecorations` with the decoration registry, `buildAnswerDetails` and
`resolveChannelRoute`, plus `CoreApi.reportConversationMessage` for typed card
and poll answers. Channel plugins that import them declare
`compat.core: ">=1.75.0 <2.0"`.

### Changed

- **`ChannelKind`** also names `discord`, `whatsapp` and `imessage`, so the
  audience floor and context memory know those channels.

## 1.74.0 — 2026-11-20

Additive (#2045, epic #2042, spec 2042 §5.5, ADR-0013): who speaks, and
what kind of output reaches a person. Released with the agent model, step S1.

### Added

- **`Speaker`** = **`AgentSpeaker`** (`kind: 'agent'`, `agentId`, `slug`,
  `displayName`, optional `avatarUrl`) | **`SystemSpeaker`**
  (`kind: 'system'`), with **`SYSTEM_SPEAKER`**, **`isAgentSpeaker`** and
  **`isSystemSpeaker`**. Stamped by the harness from the routing decision,
  never from model output.
- **`EmissionType`** (`EMISSION_TYPES`: `prose`, `template`, `data`,
  `system`) and the typed emissions **`ProseEmission`**,
  **`TemplateEmission`** (`templateId`, `values: Record<string,
  TemplateValue>`), **`DataEmission`** (`data: DataPayload`, today
  **`TableData`**) and **`SystemEmission`** (`notice`), joined as
  **`Emission`**; the kernel's single emitter is **`AnswerEmitter`**
  (`emit(emission) → EmitOutcome`, refused with an
  **`EmissionRefusalReason`** and a `system` replacement).
- **`SystemNotice`** (`code: SystemNoticeCode`, optional `agent:
  NoticeAgentRef`, rendered `text`, `locale`) and **`SYSTEM_NOTICE_CODES`**.
- **`Contribution`** (`id`, `speaker: AgentSpeaker`, `text`, `status:
  ContributionStatus`): a colleague's delivered block (spec §5.4); replaces
  the singular `delegatedAnswer` of the channel SDK.

- (#2055) `SYSTEM_NOTICE_CODES` gains `agent_selection_cleared` and
  `agent_directory` (the answers to `/agent` and `/agents`).
- (#2046) `ProseEmission.restoredValues`: values the privacy shield restored
  into the text server-side; the identity guard's model layer sees them
  masked.

### Changed

- `ExecutionEmissionType` is now `Exclude<EmissionType, 'system'>`: the same
  three members as before.

## 1.73.0 — 2026-11-19

Additive (#2089, epic #2043): one owner for a message that addresses the
agent while a process listens for such messages.

### Added

- `ProcessConversationMessagesService` gains the optional
  **`onAddressedMessage(agentSlug, handler)`**, with
  **`AddressedMessageRequest`** (`agentSlug`, `channelType`,
  `conversationId`, `principalId`, `text`, optional `messageId` and
  `eventId`, `processIds`) and **`AddressedMessageReply`** (`handled`). The
  kernel asks the handler before the agent's model runs for a group turn in
  a conversation where one of the caller's processes listens in `addressed`
  mode. `handled: true`: the turn stays silent and the process answers
  through its own sends. `handled: false`, a failure, or no answer within 20
  seconds: the agent's ordinary turn answers. Decide quickly and do the work
  after returning.

### Changed for a plugin that registers the handler

- A plain message that addresses the agent is still stored for the plugin's
  `addressed` subscriptions (`getEvent`, `listSince`, inbound event of an
  agent turn) but no longer pushed to `onMessage`: the handler is its live
  path. Replies and card answers bound to a process are pushed as before,
  and so is every message in a conversation where one of the agent's
  processes reads everything. A plugin without the handler sees no change.
- `messageId` and `eventId` are present only when the channel states the
  message id on the turn (channel-sdk 0.3.8, `TurnOrigin.messageId`) and, for
  `eventId`, the event was stored when the turn arrived.

## 1.72.0 — 2026-11-19

Additive type, changed behaviour for archetype plugins (#2088, epic #2042).

### Added

- **`SharedPoolRefusedError`**: thrown by `ctx.services.get('graphPool')`
  for a plugin of kind `archetype`.

### Changed for archetype plugins

- An archetype plugin that lists `graphPool` under `requires` no longer gets
  the shared pool, and no `ctx.sql`. Remove the line and use
  `ctx.sql.query()` / `ctx.sql.transaction()` (1.62.0).

## 1.71.0 — 2026-11-19

Additive (#2091, epic #2043): a delivered private message names the
conversation it went into.

### Added

- The `delivered` variant of **`ScopedSendOutcome`** and of
  **`TargetedSendDeliveryOutcome`** gains the optional **`conversationId`**:
  the private conversation a `sendToPerson` / `sendToPrincipal` message went
  into, when the channel reports it. With it a plugin can match a later
  reply in that conversation to the message it sent. Absent on channels
  that do not report it, and never set on a conversation send.

## 1.70.0 — 2026-11-19

Additive (#2089, epic #2043): transcript segments as inbound events. A
contract without a producer: no channel delivers them yet.

### Added

- `ConversationMessageKind` gains **`'transcript_segment'`**, and
  `ConversationMessageRecord` the field **`transcript`**
  (`MessageTranscriptSegment`: `sessionId`, `segmentId`, `source`
  `'participant' | 'shared'`, optional `speakerHint`). `messageId` is the
  segment id, `text` the transcribed text, `revision` 0 for a segment's
  first text and one higher for each corrected text. For a `participant`
  source `author` is that participant's principal; for a `shared` source it
  names the media source (kind `custom`, id `media:<source>`) and nobody is
  the author. A consumer that switches over the kinds has one more case.

## 1.69.0 — 2026-11-19

Additive (#2078, epic #2043): kernel-issued grants for mail and calendar.

### Added

- **`ExecutionGrantsService`** (`EXECUTION_GRANTS_SERVICE_NAME`,
  `executionGrants`), for the plugin that runs a process: `issueGrant`
  (`protocol_dispatch` under a `closing` scope, `followup_scheduling` under a
  `scheduling` scope, `followup_reminders` under a `follow_up` scope; named
  mail recipients; an expiry of at most the scope's deadline, and at most 7
  days for a protocol dispatch), `revokeGrant`, `listGrants` (with every use
  made of each grant). A grant is live only while its scope is.
- **`GrantVerificationService`** (`GRANT_VERIFICATION_SERVICE_NAME`,
  `grantVerification`), for the integration that sends: `verify({ grantId,
  operation, recipients })` before every operation. Refused with a code
  (`revoked`, `expired`, `scope_ended`, `kill_switch`,
  `operation_not_covered`, `recipient_not_covered` with the addresses,
  `unknown_grant`, `unavailable`). Every answer is recorded as a use.
- `EXECUTION_GRANT_RULES`, `ExecutionGrant`, `ExecutionGrantKind`,
  `GrantOperation`, `ExecutionGrantUse`, `GrantRefusalCode`.
- `FollowupGrant.grantId` (optional) and the refusal code `grant_refused`
  on `FollowupRefusal`: a follow-up provider that knows `grantVerification`
  asks the kernel with it and keeps `allowed` as its own second check.

## 1.68.0 — 2026-11-19

Additive (#2089, epic #2043): private messages of participants.

### Added

- **`ProcessConversationMessagesService.onPrivateMessage(agentSlug,
  handler)`** (optional, on `conversationMessages@2`), with
  `PrivateMessageRequest` and `PrivateMessageReply`. A message a person
  writes to the agent in a private chat reaches the handler only when that
  person is a person target of an open execution scope of one of the
  caller's processes of that agent; `processIds` names them. The handler
  answers (`handled: true`, the text, and the `authorization` the answer is
  drawn from) or declines. The kernel takes the authorization as a direct
  message to that person (a `status_only` person gets a `status` answer
  only) and gives the text as the agent's answer in the private chat.
  Declined, not authorized, not answered within 20 s, or from anybody else:
  the agent's fixed refusal, as before.

## 1.67.0 — 2026-11-19

Additive (#2091, epic #2043): sends drawn from an execution scope.

### Added

- **`conversationSend@2`** (`CONVERSATION_SEND_V2_SERVICE_NAME`), next to
  the first major: `ctx.services.get('conversationSend@2')`, declared as
  `conversationSend@^2` under `optional_requires`.
  `ScopedConversationSendService`:
  - `sendToConversation`, `sendToPerson`, `updateCard`: each request carries
    `authorization` (`scopeId`, `processId`, `phase`, `purpose`,
    `emission: 'prose' | 'template'`). The kernel draws the authorization
    from the scope first; the target must be one the scope lists. Refused:
    `unreachable` with `code: 'not_authorized'` and `executionCode`. A
    channel failure after the authorization carries `authorizationId`.
  - The target comes from the scope, not from a message subscription: a
    `closing` scope still posts to a conversation whose reservation was
    released.
  - `sendToPerson` additionally requires the person to be a member or an
    author of a conversation of the process.
  - A delivered post is recorded as the process's (message, card message and
    card id), so replies and card answers reach that process alone;
    `bindMessage` of `conversationMessages@2` is only needed for messages
    sent another way.
  - `checkReadiness`: readiness of the agent's identity in one conversation,
    as an authorized check; also for a conversation that is about to be
    linked.
  - `capabilities(channelType)` as in the first major.

The first major (`conversationSend`, `targetedSend`) is unchanged.

## 1.66.0 — 2026-11-19

Additive (#2089, epic #2043): message subscriptions and reads bound to a
process.

### Added

- **`conversationMessages@2`** (`CONVERSATION_MESSAGES_V2_SERVICE_NAME`),
  next to the first major: `ctx.services.get('conversationMessages@2')`,
  declared as `conversationMessages@^2` under `optional_requires`.
  `ProcessConversationMessagesService`:
  - `subscribe(scope, { mode })` with `scope.processId` and a mode: `all`
    (every human message), `addressed` (a mention, a reply to one of the
    process's messages, an answer to one of its cards) or `none`. `all`
    needs the conversation's reservation, every mode an open execution scope
    (#2090); refused with `not_reserved`, `no_scope` or `ended` otherwise.
    Calling it again changes the mode. A process subscribes a conversation
    once.
  - `getEvent`, `getEventById`, `listSince`, `onMessage`: every record
    carries `processId`, and every read returns only what that process
    received in that conversation.
  - `bindMessage(scope, { messageId?, cardId? })`: a reply to that message
    or an answer to that card is delivered to this process alone.
  - `modeOf(scope)`.
- `ConversationMessageRecord.addressedToBot`: the channel stated that the
  message addresses the agent's bot.

The first major (`conversationMessages`) is unchanged. An identity reads a
conversation either through process subscriptions or through one without a
process, not both.

## 1.65.0 — 2026-11-19

Additive type, changed behaviour of `agentTurn@2` (#2090, epic #2043): the
reservation of a turn is a hard cap.

### Changed

- **`agentTurn@2`:** a model call of the turn that `budget.modelCalls` does
  not cover is not made, whoever in the turn asked for it (the main model, a
  helper, a guard). The turn then answers `refused` with the new code
  **`reservation_exceeded`**, `authorizationId` and
  `modelCalls: { reserved, used, refused }`, and returns no text, also when
  the refused call belonged to a helper that would have carried on without
  it. Nothing of such a turn is kept in the turn history. What the turn used
  is charged to the scope. In 1.64.0 a turn could overrun its reservation
  and the excess was charged afterwards.
- `modelCalls.used` is now counted at the provider (every call that reaches a
  model backend), not at the usage recorder.

## 1.64.0 — 2026-11-19

Additive (#2090, epic #2043): a model turn as an authorized action.

### Added

- **`agentTurn@2`** (`AGENT_TURN_V2_SERVICE_NAME`), next to the first major:
  `ctx.services.get('agentTurn@2')`, declared as `agentTurn@^2` under
  `optional_requires`. `ScopedAgentTurnService.runTurn` takes a
  `ScopedAgentTurnRequest`: the first major's request plus `scopeId`,
  `processId`, `phase`, `purpose`, `emission: 'prose'`, `budget.modelCalls`
  and an optional `target`. The kernel draws the authorization from the
  scope before any model is called and answers `refused` with
  `code: 'not_authorized'` and the `executionCode` otherwise. A completed
  turn carries `authorizationId` and `modelCalls: { reserved, used }`; the
  kernel counts the model calls of the turn, helper and guard calls
  included, and returns the unused part of the reservation to the scope. A
  turn can make more calls than it reserved: the excess is charged up to the
  scope's budget.
- **`ExecutionEmissionType`** (`prose`, `template`, `data`) and the optional
  `emission` on `AuthorizeActionRequest`; recorded with the authorization.

The first major (`agentTurn`) is unchanged and still runs a turn without a
scope.

## 1.63.0 — 2026-11-19

Additive (#2090, epic #2043): execution authorization for archetype plugins.

### Added

- **`ExecutionAuthorizationService`** under
  `EXECUTION_AUTHORIZATION_SERVICE_NAME` (`executionAuthorization`; list
  `executionAuthorization@^1` under `optional_requires`). Only the plugin
  that delivers an agent's archetype is answered.
  - `openScope` opens one of the five **execution scopes** of a process
    (`configuring`, `active`, `closing`, `scheduling`, `follow_up`) with a
    deadline, a budget (`actions`, `modelCalls`) and its targets.
    `configuring` takes the home conversation's reservation; `active` ends
    `configuring` in the same transaction; a (process, kind, event) exists
    once, so an ended scope never re-opens.
  - `authorize` reserves one action (and model calls) from a scope,
    atomically. Refused with a code: `deadline_passed`, `budget_exhausted`,
    `kill_switch`, `scope_ended`, `phase_mismatch`, `purpose_not_allowed`,
    `target_not_allowed`, and others. `settle` returns unused model calls.
  - `setPeople`, `extendScope` (also the bounded deadline wait of an
    `active` scope), `endScope`, `listScopes`.
  - `reserveConversation` / `releaseConversation` / `listReservations` for
    linked session conversations. A conversation hosts one running process;
    agent discussions share the reservation.
- Types `ExecutionScope`, `ExecutionScopeKind`, `ExecutionPhase`,
  `ExecutionActionType`, `ExecutionPurpose`, `ExecutionTarget`,
  `ExecutionBudget`, `ExecutionRefusal`, `ExecutionRefusalCode`,
  `ConversationReservation`, and the constants `EXECUTION_SCOPE_KINDS`,
  `EXECUTION_SCOPE_PHASES`.
- **Versioned service lookup:** `ctx.services.get('<name>@<major>')`
  resolves a major registered next to the first one and needs that major in
  the manifest (`<name>@^<major>`). The bare name keeps meaning the first
  major. No service has a second major yet.

Nothing calls the new service on the kernel's side yet: the existing
services (`agentTurn`, `conversationSend`, `conversationMessages`) do not ask
for an authorization in this version.

## 1.62.0 — 2026-11-19

Additive (#2088, epic #2042): the database of an archetype plugin.

### Added

- **`SqlAccessor.schema`**, **`SqlAccessor.query(text, params?)`** and
  **`SqlAccessor.transaction(work)`**, with `SqlStatementResult` and
  `SqlTransaction`. Present for a plugin of kind `archetype` that does not
  list `graphPool` under `requires` and holds the database grant; absent for
  every other plugin. Statements run as the plugin's own database role,
  which reaches the tables of `schema` and nothing else; the role's
  `search_path` is that schema, so table names stay unqualified. No client
  is handed out: session state (`SET`, `LISTEN`, session-level advisory
  locks, prepared statements) does not survive a call. Inside `transaction`,
  `SET LOCAL`, `pg_advisory_xact_lock` and row locks work as usual; the
  handle is refused after the callback settled.

### For such a plugin

- `ctx.sql.runMigrations()` runs the files as the plugin's migration role
  inside its schema. A file that names `public.` or a kernel table fails.
- `ctx.sql.seedLedger` is absent (it reads the core ledger).
- Tables it created in `public` under its `plg_<plugin id>_` prefix move
  into the schema at its first activation.

## 1.61.0 — 2026-11-19

Additive (#2088, epic #2042): end of service.

### Added

- **`ArchetypeProcessesService`** with
  `endProcessesOfAgent({ agentSlug, reason })` →
  `ArchetypeProcessEndReport` (`ended: ArchetypeProcessEnded[]`), and
  **`archetypeProcessesServiceName(archetypeId)`** (`archetypeProcesses:<id>`),
  `AgentEndOfServiceReason` (`agent_disabled`, `agent_deleted`,
  `archetype_plugin_removed`). An archetype plugin provides the service
  under that name. The kernel calls it before an agent of the archetype is
  disabled or deleted and before the plugin itself is uninstalled, while the
  agent is still enabled and the plugin still installed, so the plugin can
  close each process (and tell the conversation in the agent's own voice).
  The kernel waits 20 s, then ends the agent's message subscriptions itself
  whatever the answer. Optional: a plugin without it loses its
  subscriptions, as before.

### Kernel behaviour a plugin can rely on from this version

- A deleted agent is kept as a tombstone: it is in no list, `agentTurn` and
  `conversationMessages` refuse it as an agent that is not active, and its
  subscriptions were ended before the delete.
- Uninstalling an archetype plugin disables the agents of its archetype
  first (after the call above). Their records stay.

## 1.60.0 — 2026-11-19

No type change. The version marks a kernel that knows the manifest kind
`archetype` (#2088), so an archetype plugin can state it in `compat.core`.

### Kernel behaviour a plugin can rely on from this version

- **Manifest `identity.kind: archetype`** with an `archetype:` block (the
  descriptor the kernel enforces: `id`, `omits`, `adds`, `requires`, `noun`,
  `label`, `label_plural`, `description`, `omission_reasons`,
  `role_contract`). Read strictly: an unknown entry in `omits`, `adds` or
  `requires` rejects the manifest. Runs in the extension runtime.
- **An unknown `identity.kind` is rejected at ingest.** It used to be loaded
  as `agent`.
- **The facilitation engine is found by kind as well:** a plugin of kind
  `archetype` whose archetype is `facilitator`, or (as before, until the
  capability is retired) one that lists `facilitationEngine@1` under
  `provides`. Either way it needs the operator's database grant.
- **`agentTurn`, `conversationMessages`, own-identity sends and session
  capabilities** are given for an agent only when its archetype's descriptor
  lists them under `adds`. The kernel's own descriptor for `facilitator`,
  used while no plugin ships one, lists all four.

## 1.59.0 — 2026-11-19

Additive (#2089, epic #2043). Question cards: a typed question out, typed
answers in. `SendPoll` and `poll` are unchanged.

### Added

- **`QuestionCard`**, **`CardQuestion`** (kinds `single_choice`,
  `multiple_choice`, `ranking`, `consent`, `assignment`, `text`, `number`,
  `date`), **`CardOption`**, **`CardQuestionKind`**, `CARD_QUESTION_KINDS`,
  `CARD_ID_PATTERN`. Ids of cards, questions and options are 1..64 characters
  of `A-Z a-z 0-9 _ -`.
- **`ConversationSendRequest.message.card?`** — post the message as a question
  card. Refused with `channel_error` (nothing posted) when the channel
  declares no cards, does not list a question kind, shows fewer questions per
  card, or the card is invalid. Not together with `poll`.
- **`ConversationSendService.capabilities?(channelType)`** →
  `ConversationSendCapabilities` (`asOwnIdentity`, `mentions`, `poll`,
  `card?: CardSupport`), so an engine chooses card or chat ballot per step.
- **`ConversationSendService.updateCard?(request)`** with
  **`ConversationCardUpdateRequest`**, **`CardUpdate`** (`closed` with title
  and result lines, or a corrected `open` card) and **`CardUpdateOutcome`**.
  Same identity rules as a send.
- **`MessageCardAnswer`** — the type of `ConversationMessageRecord.cardAnswer`,
  now with `proposalId?`, `proposalVersion?` and `answers?:
  CardAnswerValue[]` (one typed value per answered question). `value` and
  `answererVerified` are unchanged. Check every answer against the card you
  sent: the kernel validates the form, not the match.

## 1.58.0 — 2026-11-19

Additive (#2088, epic #2042).

### Added

- **`AgentProfile.archetype?`** — the agent's archetype (`agents.archetype`):
  `standard`, or one an archetype plugin registered (today `facilitator`).
  Absent on a kernel older than this version: read `kind`.

### Deprecated

- **`AgentProfile.kind`** — the previous name. Still returned; removed
  together with the `agents.kind` column.

## 1.57.0 — 2026-11-18

Additive (epic #2043).

### Added

- **`NativeToolCallContext.callerUserRef.displayName?`** — the caller's name
  as the channel stated it for the turn (`TurnOrigin.speaker`, channel-sdk
  0.3.2), or the stored author's name on an engine turn. Lets an engine name
  the person who started something without a roster lookup.

### Changed

- **`AgentTurnService.runTurn` returns `text` without the AI disclosure
  sentence** the turn folded into its answer. The engine posts that text
  through an own-identity send, and the marking is decided there: the
  channel's AI label where it has one, the instance's sentence once
  otherwise. An engine must not add a marking of its own.

## 1.56.0 — 2026-11-18

Additive (epic #2043).

### Added

- **`ConversationMessagesService.isSubscribed?(scope): Promise<boolean>`** —
  whether the calling engine holds an active subscription for exactly this
  scope, read from the store. For reconciling live facilitations after a
  restart, a revoked grant or a disabled agent, instead of inferring the loss
  from `not_permitted` or an empty `listSince`. `false` for another plugin's
  subscription and for a caller that is not the facilitation engine. Optional
  member: feature-detect it.

## 1.55.0 — 2026-11-18

Additive. Contracts for native facilitators with the engine in a plugin
(epic #2043): the kernel owns identity, authenticated inbound messages and
sending; lifecycle, state and counting live in the engine plugin.

### Added

- **`conversationMessages` service** (`ConversationMessagesService`,
  `ConversationMessageRecord`) — every human message of a subscribed group
  conversation, stored by the kernel with platform-stated author, message id
  and revision. Subscribe, live delivery, lookup by message id, replay.
- **`agentTurn` service** (`AgentTurnService`) — run one turn as a named agent
  for a stored inbound event and get the text back without it being posted.
- **`channelReadiness` and `sessionCapabilities` services**
  (`ChannelReadinessReport`, `SessionCapabilitySnapshot`) — whether an agent's
  own identity can moderate a conversation, and what a session offers as
  inputs and outputs.
- **`NativeToolCallContext`** — optional second argument of
  `NativeToolHandler`: agent, channel, conversation, inbound event and caller,
  stated by the kernel.
- **`ConversationSendRequest.asOwnIdentity?`, `message.mentions?`** and
  **`TargetedSendRequest.asAgentSlug?`** — send as the agent's own identity,
  refused with `no_identity` instead of falling back to another bot.
  `delivered` outcomes carry an optional `messageId`.
- **`SendPoll`** on `ConversationSendRequest.message.poll?` — post a poll;
  the conversation outcome carries `cardMessageId?` next to `messageId?`
  (text and card can be two messages; answers refer to the card).
- **`TargetedSendRequest.userRef?`** — the recipient's channel user reference
  for a first-contact direct message as the agent's own identity.
- **`ConversationMessageRecord.cardAnswer.answererVerified?`** — `false` when
  the platform could not state who clicked.
- **`NativeToolCallContext.callerUserRef?`** — the caller in the channel's
  own namespace (`kind`, `id`), next to the canonical `callerPrincipalId`.
- **`AgentTurnService.getProfile?`** (`AgentProfile`) — display name,
  language and own-identity channel types of an agent bound to the calling
  engine.
- **`ChannelReadinessCode`**, `ChannelReadinessReport.verified?`,
  **`ChannelReadinessService.repairConsent?`**
  (`ChannelConsentRepairOutcome`) — the readiness codes in use, whether a
  channel made the statement at all, and a consent repair.
- **`SessionCapabilitiesService.onSessionEvent?`** (`SessionEventRecord`) —
  meeting lifecycle: started, ended, participant joined / left.
- **`FACILITATION_ENGINE_CAPABILITY`** and the **`facilitation.followup`
  service contract** (`FacilitationFollowupService`) — free/busy, invitation
  and mail, each call bounded by an allow-list.

### Changed (meaning, no type change)

- **`conversationSend` without `asOwnIdentity` is refused** (`not_permitted`).
  The scope it used to have, an ephemeral attachment posted through the
  channel's default bot, belonged to the plugin-era facilitation and is gone.
  `asOwnIdentity` stays optional in the type so older callers compile.
- **Three kernel services are no longer published**: `agentProvisioning`,
  `conversationBindings` and `conductorRoleAssignments`. A plugin that
  declares them under `optional_requires` gets `undefined`; one that requires
  them does not activate. Their types never were part of this package.
- **`ChannelReadinessReport.verified`**: a channel type without a readiness
  provider is not ready (`unsupported_conversation`); it is no longer reported
  as ready with `verified: false`.
- **A facilitation engine needs the operator's SQL grant.** Declaring
  `facilitationEngine@1` makes a plugin a candidate; the kernel treats it as
  the engine only once its `permissions.sql` ledger was granted.

## 1.54.0 — 2026-11-04

Additive. The capture disclosure gets a producer.

### Added

- **`TurnIngestResult.captureDisclosure?`** — what a capture decorator decided
  for the turn. Set by the decorator, never by a backend; absent when no capture
  filter ran or at `capture_level=off`.
- **`TurnIngestResult.embeddingScheduled?`** — the backend scheduled an
  embedding for the turn. It is computed after the write, so the vector may not
  exist yet.

## 1.53.0 — 2026-11-03

Additive. Decision batches: several questions in one provider round trip.

### Added

- **`DecisionModelService.decideAll?`** — optional batch call:
  `DecisionBatchRequest` (`task`, one masked `input`, `questions` keyed by id,
  each a `choice` over options or a `yesno`) → `DecisionBatchResult`
  (`answers` keyed by question id: `{kind:'choice', choice, confidence}` or
  `{kind:'yesno', probability}`; invalid answers absent). A provider that
  evaluates questions in parallel (Jev) answers a batch about as fast as one
  question. Absent → consumers ask question by question via `choose`.
- **`normalizeDecisionBatch`** — validates a provider's batch answers against
  the request; drops, never guesses.

## 1.52.0 — 2026-11-03

Additive. Provider-swappable typed decision model for the fast path.

### Added

- **`decisionModel@1`** (`DECISION_MODEL_SERVICE_NAME` = `'decisionModel'`,
  `DECISION_MODEL_CAPABILITY`): `DecisionModelService.choose()` picks ONE of a
  closed set of `DecisionOption`s with a calibrated confidence
  (`DecisionChoiceRequest` / `DecisionChoiceResult`). First provider:
  TypeSafe Jev (`@idaria/decision-jev`, own repo). The fast path gates every
  turn on it before any triage model call.
- **`normalizeDecisionChoice`** — validates a provider answer against its
  request (known option id, finite confidence clamped to 0..1).

## 1.51.0 — 2026-11-01

Additive. Kernel-verified Teams SSO for plugin routes (#1620).

### Added

- **`RouteAuthMode` `'teams-sso'`** — the kernel authenticates every request
  with a Microsoft Teams tab SSO token (`Authorization: Bearer`): signature
  against Entra's keys, tenant and app id of a bot of the installed
  `@idaria/channel-teams`, issued to a Teams/M365 client, delegated user,
  lifetime. Same registration constraint and operator grant as `'public'`.
  An idaria session does not open it. Every failure is the same 401.
- **`TeamsSsoUser`** (`oid`, `tenantId`, `appId`, `upn?`) — what a
  `'teams-sso'` handler finds on `req.teamsSsoUser`.

## 1.50.0 — 2026-10-31

Additive. Field-classification auto-approval: approved fields are re-vetted.

### Added

- **`FieldObservation.cleared?: boolean`** — set when every sighting since
  the last drain was cleared by an operator rule (`non_personal_fields`)
  instead of masked. The privacy guard keeps sampling such fields (same caps
  and TTL as masked ones, never logged) so the kernel can re-vet an approval
  with `vetFieldSample`; absent means masked.

## 1.49.0 — 2026-10-30

Additive. Field-classification suggestions for `non_personal_fields` (#1556
follow-up).

### Added

- **`privacyFieldClassification.ts`**: `FieldKey`, `FieldObservation`, `FieldValueShape`,
  `FieldSampleVerdict`, `FieldSampleC1Verdict`, `ModelClassificationRequest`,
  `ModelClassificationResult`, `ModelPersonalVerdict`. Schema-only: no type
  carries a field value.
- **`FieldKey`** (`toolName`, `scope`, `fieldPath`): a field within one source
  — an Odoo model, an uploaded dataset's id, or `-`. Observations, sample
  verdicts and previews are keyed by it.
- **`PrivacyGuardService`** optional methods `takeFieldObservations`,
  `vetFieldSample`, `classifyModelsSchemaOnly` and `maskedFieldPreview`.
- **`PrivacyFieldSampleService`** (`fieldSampleForAdmin`) and
  **`PRIVACY_FIELD_SAMPLES_SERVICE_NAME`** (`'privacyFieldSamples'`) — the
  real buffered values for an admin on the review page, published by the
  privacy guard as a service of its own. Kept OFF `PrivacyGuardService`
  (security review): every plugin granted `privacyRedact` could have read
  them. The kernel's service gate refuses the name to every plugin; the
  kernel restricts it to admins and audits every call that returns values.
  Empty for an uploaded dataset (`query_dataset`).
- **`OperatorClearedFieldEntry.scope`** (optional): the model or dataset a
  scoped `non_personal_fields` entry cleared the field for.
- **`parseLlmJson`** moved here from `@idaria/orchestrator-extras` (which
  re-exports it), so plugins can parse model JSON without the kernel package.

## 1.48.0 — 2026-10-30

Additive. Operator-cleared non-personal fields (#1556).

### Added

- **`PrivacyReceipt.operatorClearedFields`** /
  **`OperatorClearedFieldEntry`** (`{ toolName, field }`) — fields the model
  received in clear because the operator listed them in the privacy guard's
  `non_personal_fields` setting. PII-free: tool name and field path only.

## 1.47.0 — 2026-10-29

Additive. Privacy Shield masking and rendering (S3-B: #1544, #1559, #1561, #1543,
#1542).

### Added

- **`PrivacyGuardService.restoreToolInputValues`** /
  **`remaskPromptValues`** (optional) — the kernel restores whole prompt
  surrogates (no dates, amounts or name parts) in a data tool's INPUT, and
  masks the turn's prompt values again in every tool result text the model
  gets (#1544). The kernel restores only with a provider that has both.
- **`PrivacyV4ToolRequest.fileExportAvailable`** (optional `boolean`) — whether
  the turn has a file-export tool (`create_xlsx`); a truncated table offers an
  Excel file only then (#1559).
- **`PrivacyV4ToolResult.renderProvenance`** (optional `string`) — a value-free
  note of how a rendered table was built (source tool, verb chain, row counts,
  columns) for follow-up questions (#1543).
- **`PrivacyToolResultV4Request.audience`** / **`PrivacyDigestAudience`**
  (`'chat' | 'public-api'`) — the public MCP endpoint gets a digest text written
  for API callers, without the chat-only verb instructions (#1561).

## 1.46.0 — 2026-10-29

Additive. A truthful privacy receipt (#1541, #1557, #1562).

### Added

- **`PrivacyReceipt.maskedContextSpans`** — spans masked in text from earlier
  conversations (recalled context, replayed answers and user messages).
  `maskedPromptSpans` now covers only the user's own text of the turn, one
  entry per distinct value; with `mask_user_prompt` off it stays absent.
- **`PrivacyPromptMaskRequest.origin`** (`'message' | 'context'`, default
  `message`) — which of the two lists a `maskUserPrompt` call books into.
- **`PrivacyReceipt.nameDetector`** (`'active' | 'unconfigured' | 'failed'`)
  — the C1 name detector during the turn's free-text masking.
- **`PrivacyReceipt.unprotected`** — a tool of the turn bypassed the shield.
- **`PrivacyGuardService.nameDetectorStatus()`** (optional) and
  **`PrivacyNameDetectorStatus`** — the detector's state now (plus whether
  `mask_user_prompt` is on), for the operator's privacy posture.

### Changed (meaning, not shape)

- **`PrivacyReceipt.maskedPromptSpans`** covers only the user's own text of
  the turn, one entry per distinct value. Replayed answers, replayed user
  messages, recalled context and the verifier's correction hint moved to
  `maskedContextSpans`.
- **`PrivacyReceipt.identityValuesOnWire`** counts only person-shaped values
  (full name, e-mail, phone) the user wrote as whole words (#1549).

## 1.45.0 — 2026-10-29

Additive. Envelope-aware dataset provenance (v414).

### Added

- **`PrivacyDatasetProvenance.itemsPath`** (optional `string`) — set when the
  origin tool result was an envelope (`{ model, scope, count, truncated,
  records: [ … ] }`) and the dataset rows are that one field's records. A
  derived refresh recipe carries it as `itemsPath`, so a replay reads the
  records instead of the first array. The envelope's protocol keys (`count`,
  `truncated`, `model`, paging/cursor keys) are dataset metadata, never row
  columns; any other scalar sibling (a timesheet's `jahr`/`kw`) stays a column.

## 1.44.0 — 2026-10-29

Additive. Structured output by a forced tool call on `ctx.llm` (fast-path
router/planner).

### Added

- **`LlmCompleteRequest.tools`** (`LlmToolDefinition[]`: `name`,
  `description`, `inputSchema`) and **`LlmCompleteRequest.toolChoice`**
  (`{ name }` — force that tool). A tool `inputSchema` needs no
  `additionalProperties: false`. Models that cannot force a tool degrade to
  an optional call, so a plugin must still accept a text answer.
- **`LlmCompleteResult.toolCalls`** (`LlmToolCall[]`: `name`, parsed
  `input`) — present only when the model called a tool. The host runs no
  tool loop.

Also additive (same release): dataset provenance, so a canvas can derive an
LLM-free refresh recipe for a table the agent filled by privacy-shield
`datasetId`.

- **`PrivacyToolResultV4Request.toolInput?`** — the tool call input as
  dispatched; the shield keeps it turn-scoped as the dataset's provenance.
- **`PrivacyGuardService.datasetProvenance?(turnId, datasetId)`** →
  **`PrivacyDatasetProvenance`** `{ tool, input, verbs, truncated }` — the ONE
  tool call behind a dataset plus the verb chain applied since
  (**`PrivacyDatasetVerbStep`** `{ verb, args }`). Server-side only.

## 1.40.0 — 2026-10-28

Additive. Stored processes carry their provenance, so a Privacy Shield can
keep processes written in an unprotected turn out of recall and the process
tools (#1540).

### Added

- **`ProcessRecord.unprotected`**, **`WriteProcessInput.unprotected`** and
  **`EditProcessInput.unprotected`** — the process was written or edited in a
  turn without a shield, or after a tool bypassed it. Sticky: an edit never
  clears it.
- **`QueryProcessesInput.excludeUnprotected`** — leave out processes stored
  `unprotected`. A provider that ignores it stays correct for instances
  without a shield.
- **`conflictingUnprotected`** on the `duplicate` variant of
  `WriteProcessResult` — the existing process is stored `unprotected`, so a
  caller under a shield must not show its title or id.

## 1.39.0 — 2026-10-28

Additive. Memories and plans derived from an unprotected turn stay out of
recall under a Privacy Shield (#1536).

### Added

- **`MemorableKnowledgeIngest.unprotected`** — the memory holds values no
  shield masked (written in an unprotected turn, or from a bypassed tool
  result). Stored as a property.
- **`excludeUnprotected`** on `MemorableKnowledgeSearchOptions`,
  `ExcerptSearchOptions` and `listRecentPlans` — leave out memories stamped
  `unprotected` or derived from an `unprotected` Turn, and plans linked to
  such a Turn or to no Turn at all. A backend that ignores it stays correct
  for instances without a shield.

## 1.38.0 — 2026-10-28

Additive. A turn answered without Privacy Shield protection can be kept out of
recall that runs under a shield (#1507).

### Added

- **`TurnIngest.unprotected`** — the turn ran without a `privacy.redact@1`
  provider, or a tool bypassed the shield, so its answer holds values no
  shield masked. Stored as a Turn property, only written when present (like
  `owners`), so a re-ingest from transcripts keeps it.
- **`excludeUnprotected`** on `SearchTurnsOptions`,
  `SearchTurnsByEmbeddingOptions` and `EntityCapturedTurnsOptions` — leave
  such turns out. A backend that ignores it stays correct for instances
  without a shield, and recalls them under one.

## 1.37.0 — 2026-10-28

Additive. Prompt-surrogate restore tells the user what it could not map back
(#1528).

### Added

- **`UnresolvedSurrogateCountOptions`** — `{ unreadableLiterals?: boolean }`.
- **`PrivacyGuardService.countUnresolvedSurrogates(turnId, text, options?)`**
  — the new optional third parameter. `unreadableLiterals: false` drops the
  fail-closed hit on a date or amount literal whose value cannot be read, for
  a notice to the user. Default unchanged.

## 1.36.0 — 2026-10-28

Additive. Plan recall can tell a really finished step from one the old
plan-runner closed without work (#1502).

### Added

- **`isEvidencedPlanStepDone(props)`** — `true` only for a `done` PlanStep
  whose `resultSummary` names a work tool or the turn's answer. A `done` step
  with no evidence, or with a bookkeeping tool's (`memory:`,
  `v4_render_answer:`, …), is a pre-#1502 artefact and does not count.
- **`PLAN_STEP_ANSWER_EVIDENCE`** — the evidence recorded on the step a
  turn's answer completes.
- **`PLAN_BOOKKEEPING_TOOL_NAMES`** — the tools whose calls serve the turn
  (`memory`, `v4_render_answer`, `suggest_follow_ups`, `ask_user_choice`);
  their evidence never proves a step's work.

## 1.35.0 — 2026-10-27

Additive. A plugin can declare its own credential check, so an integration
holding a wrong, revoked or expired key stops reading as healthy (#1453).

### Added

- **`VerifyConnection`** — the shape of the optional `verifyConnection(ctx)`
  export the kernel calls after every successful activation (bounded, never
  awaited on the boot path, never able to fail an activation) and on the
  operator's re-check.
- **`PluginConnectionVerdict`** — what that export answers: `status`
  (`connected` / `rejected` / `inconclusive`), an optional `cause`, and the
  plugin's own localized `title` / `detail` (core ships no operator copy).
- **`ConnectionRejectionCause`** — `http_401`, `http_403_auth`,
  `protocol_auth_failure`. A `rejected` verdict without one of these is
  demoted to `inconclusive` by the kernel: `rejected` turns a plugin red and
  withholds its tools, so core refuses to take an unnamed one on trust.
- **`classifyHttpAuthFailure(status, bodyText?)`** — core's HTTP rules (401
  yes, a bare 403 no), so no plugin re-derives them.

Nothing existing was touched; a plugin without `verifyConnection` keeps the
shape it had. `1.34.0` was not released.

## 1.33.0 — 2026-10-16

Additive. A Privacy Shield v4 table render keeps its canvas snapshot off the
model's `tool_result` (#1402).

### Added

- **`PrivacyV4ToolResult`** — the return type of
  `PrivacyGuardService.runV4Tool`: `resultText` (LLM-bound, never a real
  value) plus the optional **`canvasSentinel`**, a table render's
  `_pendingCanvasTree` snapshot with the real cells. The kernel hands it to
  the turn's canvas-sentinel sink, never to the model. A provider that
  returns `{ resultText }` alone still conforms.

## 1.32.0 — 2026-10-16

Additive. The Danger-Zone memory purge deletes the conversation history, not
only the remembered facts (#1334).

### Added

- **`KnowledgeGraph.countConversationHistory?` / `purgeConversationHistory?`**
  — count and hard-delete the Turns of a scope or user and everything derived
  from them (Session, Run, AgentInvocation, ToolCall, Plan, PlanStep, Fact),
  through one shared selection so the preview counts what the purge deletes.
  Optional: a provider without them is reported as unsupported by the purge.
- **`ConversationHistoryPurgeFilter`** and
  **`CONVERSATION_HISTORY_NODE_TYPES`**.

## 1.31.0 — 2026-10-16

Additive. A plugin tool that only some channels can serve can say so per turn,
so the model is not offered a call that can only fail (#1346).

### Added

- **`ToolRegistrationOptions.isAvailable?: () => boolean`** — evaluated by the
  kernel inside the turn scope whenever it builds the tool list and the
  system-prompt tool docs; `false` (or a throw) hides the tool's spec and
  `promptDoc` for that turn (on `registerHandler`, the `promptDoc` only).
  Must answer the same for the whole turn. Advertisement only: dispatch is not gated, so the
  handler must still answer a call on such a turn truthfully. Absent ⇒ always
  offered; a kernel before 1.31.0 ignores it.

## 1.30.0 — 2026-10-16

Additive. One boundary-preset library for both places an operator can forbid an
agent something (#1104): the per-agent "Boundaries" tab and the install-wide
defaults of a `responseGuard@1` provider. They used to carry separate
libraries (12 and 10 ids) with only 2 ids in common.

### Added

- **`BOUNDARY_PRESETS`**, **`getBoundaryPreset(id)`**, **`BoundaryPreset`**,
  **`BoundaryPresetCategory`** — the 12 curated presets (id, category, label
  key, rule wording). The builder compiles them into an agent's
  `## Boundaries` section; `@idaria/plugin-quality-guard` 0.2.0 resolves its
  `default_boundary_presets` against the same entries.

## 1.29.0 — 2026-10-16

Additive. A plugin's admin surface can learn who the operator is and write
its privileged actions into the kernel's `admin_audit` ledger (#1329, first
user: `@idaria/channel-api`'s API-key lifecycle).

### Added

- **`OperatorAuthAccessor.sessionPrincipal?(cookieHeader)`** — the
  `OperatorPrincipal` (`userId` = `users.id`, `email`) behind a valid
  operator session, or `null`.
- **`OperatorAuthAccessor.recordAdminAction?(cookieHeader, entry)`** — appends
  one `admin_audit` row. The kernel resolves the actor from the cookie and
  stamps the calling plugin's id into the row; only actions the kernel admits
  for the calling plugin and target are written (today `api_key.*` for
  `@idaria/channel-api`). Resolves `false` instead of throwing.
- **`OperatorPrincipal`**, **`OperatorAdminAuditEntry`**.

## 1.28.0 — 2026-10-16

Additive. A plugin tool can refuse a call with a message written for the
model (#1343). Until now every exception a tool threw reached the model only
as the withheld notice ("The error text was withheld … The outcome is
unknown"), so an agent could not say why a host was blocked or what an
operator can change.

### Added

- **`ToolRefusalError`** (`name === 'ToolRefusalError'`) — throw it when the
  tool did NOT carry the call out and the message is safe to show: written by
  the tool, free of records, response bodies and upstream error text. Hosts
  recognise it by `name`, so a plugin that must also load on an older host can
  throw `Object.assign(new Error(msg), { name: 'ToolRefusalError' })` instead
  of importing the class; an older host withholds it like any error.
- **`modelReadableToolErrorMessage(err)`** — the cleaned message (control
  characters removed, at most `MAX_REFUSAL_MESSAGE_CHARS` = 600) of a
  `ToolRefusalError` or of a kernel `ctx.http` permission error
  (`HttpForbiddenError`, `HttpBlockedAddressError`, `HttpRateLimitError`,
  recognised by name AND by the kernel's message shape); `undefined` for
  everything else.
  A message with a line break stays withheld.
- **`refusedToolErrorNotice(toolName, message)`** — the model-facing text,
  `Error: tool \`<name>\` refused the call: <message>`, without the
  unknown-outcome clause.
- **`blockedToolErrorNotice(toolName, message)`** — for a kernel `ctx.http`
  block the tool did not catch: `… was stopped by idaria: <message>`, with the
  unknown-outcome clause, because the tool may have acted before the block.
- **`readableToolErrorNotice(toolName, err)`** — picks one of the two (or
  `undefined`), with `refused` telling whether the outcome is known.
- **`isUnknownOutcomeToolErrorNotice(text)`** — the withheld notice or a
  kernel block; the kernel's loops use it to refuse an identical repeat.
- `isToolRefusalError`, `TOOL_REFUSAL_ERROR_NAME`, `MAX_REFUSAL_MESSAGE_CHARS`.

### Changed

- **`toolErrorFromException`** returns the refusal notice for such an error
  (still logged under a ref) instead of the withheld notice. Every other error
  is withheld as before. The kernel's dispatch seams run the refusal through
  the Privacy Shield's returned-error redactor like any `Error:` text.

## 1.27.0 — 2026-10-15

Additive. A Privacy Shield v4 rendered answer reports the prose its model
wrote apart from the rows the server materialized, so the answer verifier can
check the model's text and treat the rows as system data.

### Added

- **`PrivacyRenderedAnswer.prose?`** — the `v4_render_answer` directive's
  prose exactly as the model wrote it (PII-free, in the turn's masked space);
  omitted when the model wrote none. Everything else in `text` is
  materialized from the turn's interned tool results.

## 1.26.0 — 2026-10-06

Additive. Member-scoped memory: knowledge belongs to the people present when it
came up, and a turn may use it only when everyone present is one of them. A
knowledge-graph provider records who owns a turn and filters reads by the
room's audience; the kernel's `members` context-memory mode drives both.

### Added

- **`TurnIngest.owners?`** — canonical user ids owning the turn, stored as a
  Turn property. `[]` means owned by nobody.
- **`audienceOwners?`** on `SearchTurnsOptions`, `SearchTurnsByEmbeddingOptions`,
  `EntityCapturedTurnsOptions`, `MemorableKnowledgeSearchOptions` and
  `ExcerptSearchOptions`: keep only rows whose owners include every id given.
  For memorable knowledge (and excerpts through their parent) it replaces the
  viewer ACL: `acl_owners ⊇ audience`, or `manually_authored`. An empty
  audience matches nothing.
- **`KnowledgeGraph.getSession(scope, options?)`** with `SessionReadOptions`
  (`audienceOwners?`). Optional parameter: existing implementations still
  satisfy the interface, but a decorator that forwards `getSession` must pass
  `options` on, or the filter is lost.
- **`canonicalOwners(ids)`** and **`ownersCoverAudience(owners, audience)`** —
  the one canonical form of an owner set, and the containment rule.

## 1.25.0 — 2026-10-02

Additive. A Privacy Shield provider can mask the stored text a background
memory job sends to its own model outside a turn. The memory jobs of
`@idaria/orchestrator-extras` (topic-cluster naming, the inconsistency
detector, the Teams topic detector) sent stored memories and earlier exchanges,
which hold real values, through that plugin's provider whether
`mask_user_prompt` was on or off. The in-tree privacy-guard plugin implements
the new member from 0.8.0.

### Added

- **`PrivacyGuardService.openStoredTextScope?(request)`** with
  `PrivacyStoredTextScopeRequest` (`{ job }`, a PII-free job name for the log),
  returning a `PrivacyStoredTextScope` for one job run:
  `maskStoredText(text)` returns the failure-closed `PrivacyPromptMaskResult`
  (the identity shapes of the C0 baseline, the operator deny-list and the C1
  detector when configured, always on; never `disabled`; `blocked` means the
  job must not send the text), and `restoreStoredText(text)` inverts the run's
  surrogate map over the job's output, so a result a user reads carries the
  real values. The map lives in the scope object: nothing to finalize, and no
  turn receipt books these spans. OPTIONAL, so an existing provider still
  compiles and loads; a job that finds a provider without it skips its model
  call instead of sending the stored text unmasked.

### Documentation

- `PrivacyGuardService.maskReplayedAnswer` is also the mask for the memory jobs
  a turn awaits (the recall relevance judge, the session briefing): their
  spans count as the turn's own egress (`maskedPromptSpans`).

## 1.24.0 — 2026-10-02

Additive. A turn the kernel stores can carry its masked wire texts, so a
capture decorator that scores the turn with a model of its own no longer
sends the stored texts, whose answer holds the real values the Privacy Shield
restored. The capture filter of `@idaria/orchestrator-extras` sends the
masked view to its significance scorer.

### Added

- **`TurnIngest.maskedView?`** with **`TurnMaskedView`**
  (`{ userMessage, assistantAnswer }`): the user message as the turn's model
  received it and the answer as the model wrote it, the texts the kernel's
  fact extraction gets. Set by the kernel for a turn that ran under a privacy
  handle; an empty view means nothing may be sent. Never stored: a backend
  ignores it, and the capture decorator strips it before the inner graph.
  OPTIONAL, so an existing backend or caller compiles unchanged.

## 1.23.0 — 2026-10-02

Additive. A Privacy Shield provider can mask the answers a channel replays as
chat history whether or not `mask_user_prompt` is on. Teams and Telegram replay
the answer they delivered as `priorTurns`, and an answer `v4_render_answer`
materialized server-side carries real values the turn's model never saw, so
with the flag off (the default) those values reached the next turn's model in
clear. The in-tree privacy-guard plugin implements the new member from 0.7.0.

### Added

- **`PrivacyGuardService.maskReplayedAnswer?(request)`** with
  `PrivacyReplayedAnswerRequest` (`{ sessionId, turnId, text }`), returning the
  failure-closed `PrivacyPromptMaskResult`. Always on: the identity shapes of
  the C0 baseline (e-mail, IBAN, phone, address, id number; dates and amounts
  stay, as in a v4 digest), the operator deny-list and the C1 detector when
  configured. The spans go through the turn's surrogate map, so
  `restorePromptPseudonyms` restores them in the answer, and they count as the
  turn's own egress (`maskedPromptSpans`, not `verifierEgress`). Never
  `disabled`; `blocked` (a detector failed, or a detected value survived
  substitution) means the answer must not be sent, and the kernel fails the
  turn with its privacy notice. OPTIONAL, so an existing provider still
  compiles and loads: the kernel then masks a replayed answer through
  `maskUserPrompt`, i.e. only while `mask_user_prompt` is on, as before.

### Documentation

- `PrivacyReceipt.maskedPromptSpans` now also covers the replayed answers
  masked whatever `mask_user_prompt` says, so it can be present with prompt
  masking off.

## 1.22.0 — 2026-10-02

Additive (#1219): an optional field on the request, an optional field on the
result, and one more literal on the deprecated `stopReason`.

### Added

- **`LlmCompleteRequest.outputFormat`** — ask `ctx.llm.complete` for a
  schema-constrained JSON response (`{ type: 'json_schema', schema }`) instead
  of instructing the model to emit JSON in the prompt. The schema is a JSON
  Schema object, forwarded to the provider untouched. Those two fields are the
  whole object: Anthropic rejects unknown nested body fields with a 400, so
  there is deliberately no `name`.

  Providers without a structured-output channel **ignore** the field rather
  than failing, so a plugin must still parse the result tolerantly: this
  narrows the output, it does not guarantee it everywhere. Today the Anthropic
  adapter maps it (`output_config.format`), and the OpenAI and OpenAI
  Responses adapters note once per model that they dropped it.

  On Anthropic, though, the call **fails with a 400** for a model without
  structured-output support and for a schema using keywords the API cannot
  compile — `minimum`/`maximum`, `minLength`/`maxLength`, or an object
  without `additionalProperties: false`. Nothing validates the schema before
  it is sent. A refusal (`refusal` below) returns normally, and its `text`
  need not match the schema.

  Optional and additive — existing plugins are unaffected.

- **`LlmCompleteResult.refusal?: { category?: string }`** — set when the
  model's safety classifiers declined the request. The call still succeeds and
  `finishReason` is `'stop'`, but `text` is empty or only a fragment, so a
  plugin that reads `text` as the answer should check this first. `category`
  is the provider's reason (`bio`, `cyber`, …) — an open set that may be
  absent, so never switch on it exhaustively. Only the category crosses the
  contract; the provider's free-text explanation stays in the host log.

### Changed

- **`LlmCompleteResult.stopReason`** (deprecated) gains `'refusal'`. A decline
  used to come back as `'end_turn'`, indistinguishable from a normal turn end.
  Comparing against the existing literals keeps compiling; a plugin that
  switches exhaustively over this field needs one more arm — or, better, moves
  to `finishReason` plus `refusal`.

## 1.21.0 — 2026-10-01

Additive. A run trace can now say that a call did not run in its pass, and
`findEntities` can address one record by its source-system id, so a caller
holding an entity handle such as `hr.employee:7` no longer has to turn the id
into a substring search.

### Added

- **`RunToolCall.replayed?: boolean`** and **`RunAgentInvocation.replayed?: boolean`**:
  set on the trace of an answer-verifier re-entry (a borderline resample or a
  correction retry) for every call whose first-run result was handed back
  instead of the tool running again. Absent on every call that ran in that
  pass. A request records one trace, the delivered pass's
  (commit-on-delivery): when the verifier delivers a re-entry, the session
  log writes that pass's trace, and the first run's — where the flagged calls
  actually ran — is not recorded. So a flagged entry stands for an execution
  of the request, not of its pass, and its `durationMs` is the replay's, not
  the tool's. Counting a request's executions from its recorded trace counts
  the flagged entries too, and is a lower bound: a first-run call the
  re-entry did not repeat is in no recorded trace. The Knowledge Graph does
  not keep the flag yet — both bundled backends write a flagged call as an
  ordinary `ToolCall` / `AgentInvocation` node (follow-up in
  `docs/middleware-agent-handoff.md` §13).
- **`FindEntitiesOptions.id?: string | number`** — exact match on the node's
  `props.id` (Odoo record id, Confluence page id), compared as strings after
  trimming, so `7` and `'7'` address the same record. An id that is not in
  the graph, or an empty id, returns `[]`, never another record of the model;
  without `id` the search stays model-wide, as before. Combinable with
  `nameContains` (both must hold). Both in-tree backends implement it. The
  answer verifier resolves every id-bearing entity handle through it and
  re-checks `props.model`/`props.id` on the result, so a provider that ignores
  the option yields no evidence rather than a substitute record.

Why a filter on `findEntities` and not a node-by-id read: the handles the
verifier sees are often two-part (`hr.employee:7`) and carry no `system`, so an
external-id read (`odoo:hr.employee:7`) would have to guess the namespace. The
Neon backend's private external-id lookup and the in-memory node map stay
internal for that reason. `findEntities` still covers only `OdooEntity` and
`ConfluencePage` nodes; plugin-namespaced entities (`PluginEntity`) are not
reachable through it, with or without `id`.

## 1.20.0 — 2026-10-01

Additive. Two Privacy Shield seams gain optional contract members. The answer
verifier's model requests run under the turn's privacy view and are accounted
on the turn's own receipt. Tool errors are handled at the dispatch seams
instead of reaching the model raw: a message a handler threw is withheld, a
returned `Error:` text is redacted through the Privacy Shield, and both are
receipted. The in-tree privacy-guard plugin implements every new member.

### Added

- **`PrivacyReceipt.verifierEgress?: VerifierEgressSummary`**
  (`{ requests, maskedSpans }`): the answer verifier's post-turn model
  requests, kept apart from `maskedPromptSpans`, which covers only the turn's
  own model calls. PII-free: a request count plus span types and detector ids.
- **`PrivacyPromptMaskRequest.stage?`** (`PrivacyEgressStage`,
  `'turn' | 'verifier'`; absent means `turn`) and
  **`PrivacyPromptMaskRequest.preview?`**, which computes the outcome without
  extending the turn's surrogate map or recording anything in the receipt.
- **`PrivacyGuardService.projectVerifierText?(request)`** with
  `PrivacyVerifierProjectionRequest`: projects text the verifier composed from
  real values (a restored claim and its evidence) through the turn's surrogate
  map, whether or not `mask_user_prompt` is on. `blocked` means the text must
  not be sent; a caller whose provider lacks the member sends no evidence.
- **`PrivacyGuardService.countUnresolvedSurrogates?(turnId, text)`**: how many
  of the turn's prompt placeholders still occur in a restored text. Dates and
  amounts match by value in any spelling, and a date or amount the check
  cannot read counts as a hit (fail closed).
- **`PrivacyReceipt.toolErrors?: readonly ToolErrorEntry[]`** with
  `ToolErrorEntry { toolName, carrier, outcome, bytes, redactedSpans? }`,
  `ToolErrorCarrier` (`'thrown' | 'returned' | 'mcp_auth_prompt'`) and
  `ToolErrorOutcome` (`'withheld' | 'redacted' | 'passed'`). PII-free by
  contract: names, counts and masked span types only.
- **`PrivacyGuardService.recordToolError?(request)`** and
  **`PrivacyGuardService.redactToolErrorText?(request)`** with
  `PrivacyToolErrorRequest`, `PrivacyToolErrorRedactRequest` and the
  failure-closed union `PrivacyToolErrorRedactResult` (`redacted` | `withheld`).
  Both members are OPTIONAL, so an existing provider still compiles and loads;
  the kernel withholds returned `Error:` text when a provider lacks
  `redactToolErrorText` rather than forwarding it unchecked.
- **Runtime helpers** `describeThrownError`, `withheldToolErrorNotice`,
  `newToolErrorRef` and `toolErrorFromException` (`toolErrorNotice.ts`): the one
  way to turn a caught exception into a tool result — class name, sanitised
  code and a log reference, never the message. A tool wrapper that returned
  `Error: ${err.message}` should call `toolErrorFromException` instead. The
  notice also tells the model that the call's outcome is unknown and not to
  repeat a call that changes data. These are runtime exports: a plugin ZIP
  that imports them resolves `@idaria/plugin-api` from the host, so it needs a
  host at 1.20.0 or later.
- **`isWithheldToolErrorNotice(text)`**: true for a notice
  `withheldToolErrorNotice` built. Recognised by shape, so only for
  restricting what happens next: the kernel's sub-agent loop uses it to refuse
  an identical repeat of a call whose wrapper caught the exception itself.
- **`RECEIPT_FIXTURE_TOOL_ERRORS`**, a receipt fixture for channel renderers.

### Documentation

- `toolControlFlowText.ts` no longer describes the `Error:` carrier as passing
  to the model unchecked; see its module comment for the seam policy.

## 1.19.2 — 2026-09-30

Documentation only: no change to the exported type surface (the API snapshot is
unchanged). The documented contract of `RoutinesIntegration.handleRoutineAction`
tightens at runtime.

### Changed

- **`handleRoutineAction` without a usable `actor` is refused.** Kernels from
  this release on reject the call when `actor` is absent or its `tenant` or
  `userId` is blank. The rejection carries a German, user-facing message, no
  routine is read or changed, and the kernel counts and logs the refusal.
  Before, such a call ran unscoped, i.e. across tenants. The per-turn routine
  context is no longer consulted on this path either: card clicks arrive
  out-of-band, so a context there could only be a stale one.
- **`actor` stays optional in the type**, so every 1.x caller keeps compiling.
  The runtime refusal, not the type, is what protects a caller built against an
  older 1.x contract. The optional form is deprecated, and `actor` becomes a
  required field in 2.0. It is deliberately not tagged `@deprecated`: on the
  property that tag would strike through every call that passes `actor`, which
  is the correct usage.
- Nothing to change for channel-teams 0.26.1 or later, which already passes
  `actor`. The service name and capability ref (`routinesIntegration@1`) are
  unchanged, so no plugin manifest needs an edit.

## 1.19.1 — 2026-09-25

Documentation only. No change to the exported type surface (#978).

### Documentation

- **`AgentNode.privacyProfile`** is now documented as *reserved, not
  enforced*. The value is persisted and reported, but no runtime path reads it:
  `'strict'` currently behaves exactly like `'default'`, and changing it no
  longer rebuilds the agent. The field stays in the contract for API
  stability; it is deliberately not tagged `@deprecated`, because whether
  `'strict'` should enforce something later is an open product decision, not a
  planned removal.

## 1.19.0 — 2026-09-25

Additive. A turn the capture filter wrote for session continuity only is now
marked on the ingest result, so the kernel can count filtered turns instead of
leaving them visible only as a log line (#1082).

### Added

- **`TurnIngestResult.tailOnly?: boolean`** — `true` when a capture decorator
  wrote the turn as a tail-only record (`TurnIngest.tailOnly`). Absent means an
  ordinary knowledge turn. Optional and set by the decorator that made the
  decision, so existing backends and callers compile and behave unchanged.

## 1.17.0 — 2026-09-24

Additive. One canonicaliser for dataset ids, so the `query_dataset` tool and
the Neon graph cannot disagree about which ids exist (#1093).

### Added

- **`normalizeDatasetUuid(raw): string | undefined`** — returns the canonical
  lower-case hyphenated form of a `datasets.id` / `dataset_rows.dataset_id`
  value, accepting every spelling Postgres accepts for `uuid` input (upper
  case, braces, omitted or differently placed hyphens), and `undefined` for
  anything that cannot address a row. Both columns are Postgres `uuid`, where
  a non-uuid string raises `22P02` *before* the ACL predicate in the same
  statement is evaluated — a failure no caller can tell apart from a real one.

## 1.10.0 — 2026-08-21

Additive. The service grant gate reports which verb it refused, and `replace`
is now gated on the same declaration as `get` (issues #788, #789).

Numbered 1.10.0 rather than 1.8.0: 1.8.0 and 1.9.0 were taken on `main` by the
transcription capability (#829) and the timer/nudge surface (#830) while this
branch was open. Reusing 1.8.0 would have shipped two different exported type
surfaces under one version — the failure this file's SemVer rule exists to
prevent.

### Added

- **`ServiceGateOperation`** — `'get' | 'replace'`, the `ctx.services` verb the
  gate refused.
- **`ServiceNotDeclaredError.operation`** — defaults to `'get'`, so every
  existing construction site keeps its exact message. The constructor takes it
  as an optional 4th argument.

### Changed

- **`ctx.services.replace(name, …)` now throws `ServiceNotDeclaredError`** when
  the plugin's manifest does not declare `name` under
  `requires:`/`optional_requires:`, and when it declares `name` only under
  `provides:` without holding a live registration for it. `replace` is the one
  verb that takes a live name away from its owner, so an ungated `replace` let
  any activated plugin swap out core's `graphPool` or another plugin's service
  for an implementation every later consumer then resolves. `provide` stays
  ungated — it throws duplicate-provider rather than displacing anyone.

  Decorators are unaffected: wrapping a capability already requires declaring
  it (`@idaria/orchestrator-extras` declares `knowledgeGraph@^1`), and
  re-wrapping a plugin's own registration is already `self-provided`. Scanned
  before landing: 21 bundled packages and 35 sibling plugin repos contain one
  `ctx.services.replace` call site between them, and it declares its name.

## 1.6.0 — 2026-08-21

Additive. `permissions.sql` gains an optional `handoff` — a path, inside the
package, to the JSON plan the kernel runs BEFORE it runs the plugin's
migrations directory (epic #470, C15).

### Added

- **`SqlPermission.handoff?: string`** — names a plan of the same shape
  {@link SqlAccessor.seedLedger} accepts:
  `{ "entries": [{ "filename", "witnessSql" }], "dryRun"?: false }`. The kernel
  reads it at activation, validates it against the package root, and performs
  the handoff through the same seeder — read-only witness fence, advisory lock
  and entry validation included — before its own migration runner. A shared
  file MAY carry `"dryRun": false` for the operator CLI's benefit; the kernel
  refuses `"dryRun": true`, because a preview that writes nothing would hand
  every file straight to the migration runner below. Use the CLI's
  `--dry-run` / `--apply` flags to preview or apply.

### Why a declaration and not the call C11 already shipped

`seedLedger` was documented as "call this BEFORE `runMigrations`", and a plugin
cannot honour that. The kernel runs the migrations directory ITSELF, before
`activate()`, so that "the tables exist" is an invariant `activate()` can rely
on rather than a race each plugin re-loses in its own way. The plugin's own
call therefore always arrived second, after every ledger row was already
written.

The 2026-08-21 acceptance run of the first extracted plugin measured the
consequence on the exact upgrade C11 exists for: `0 seeded, 9 already seeded`,
with `skippedNoWitness` — the one alarm the feature was built to raise —
unreachable. Nothing failed, and that is the problem: the line is
indistinguishable from a healthy re-run.

The witnesses are knowledge only the plugin has; the ordering is a decision
only the kernel can make. So the plugin declares and the kernel executes.

### Compatibility

Every existing consumer keeps compiling: `handoff` is optional, and a plugin
that omits it sees the pre-1.6.0 behaviour exactly. `SqlAccessor.seedLedger`
is unchanged and stays the right call for a plugin that manages its own
ordering or must work against a kernel older than this one — against a kernel
that honours `handoff`, that call simply reports `alreadySeeded`, which is what
it should report once the work is done.

## 1.5.0 — 2026-08-21

> **Why 1.4.0 and not 1.3.0.** This change was written against a tree where
> `1.3.0` was free. #802 (epic #470 C9) landed on `main` first and took it, so
> the number moved rather than the meaning: everything below is the same
> additive surface, and `1.3.0` on `main` is C9's. Two open PRs claiming one
> version is a merge-order accident, not a semantic one — but a duplicate
> version is indistinguishable from a silently-changed contract to anything
> that resolves by version, so it gets its own.

Additive. A plugin that was extracted out of core can now ADOPT an existing
installation's schema instead of re-applying it — and does so on proof rather
than on trust (epic #470, C11 — the migration handoff). Every existing consumer
keeps compiling: `seedLedger` is optional on `SqlAccessor`, so a plugin built
against 1.4.0 still activates on an older core, where the accessor is
`undefined` and the (idempotent) migrations simply run.

### Added

- **`SqlAccessor.seedLedger(opts)`** — optional. Records the plugin's own
  migration files as applied, one file at a time, when a witness proves the
  schema object that file creates already exists. Core supplies the donor
  ledger; the plugin supplies its filenames and its witnesses. Never deletes a
  donor row — those are the rollback path.
- **`LedgerSeedEntry`** — `{ filename, witnessSql }`. The filename is the
  plugin's own, matched to the donor ledger by STEM, so a codegen'd
  `0022_x.js` adopts core's `0022_x.sql`.
- **`SeedLedgerOptions`** — `{ entries, dryRun?, dir? }`. `dryRun` computes the
  plan against the live database inside a transaction that is rolled back:
  nothing is written, including anything a witness touched.
- **`LedgerSeedReport`** — `{ seeded, applied, skippedNoWitness, alreadySeeded,
  donorRecorded, ledger, donorLedger, dryRun, durationMs }`.
  `skippedNoWitness` is the one to read: the donor says these ran, the catalog
  says their objects are absent. On a healthy installation it is empty; a
  non-empty list is a restore or a rollback, and the migration runner is about
  to repair it.

### Why the witness and not the donor row

The naive handoff copies the donor ledger's rows and skips those files. That is
correct on a healthy database and silently destroys one specific installation:
rows present, tables ABSENT — a restore from an older snapshot, a version-skewed
rollback, an operator who dropped a table during an incident. The plugin
activates green and every request 500s, nine steps away from the cause. So the
donor ledger is corroboration and the witness is the decision.

## 1.4.0 — 2026-08-20

- MINOR: `PluginActionStatus` gains an optional, kernel-stamped `checked_at`
  ISO timestamp, and `ctx.status.report({ state: 'ok', title })` is now stored
  and rendered as a positive "connection verified" badge instead of being
  normalized to `clear()`. A BARE `{ state: 'ok' }` keeps its clear() synonym
  semantics — no existing caller changes behaviour. (Field-test OM-16/24/33:
  integrations can now surface "Verbunden · geprüft <Zeit>" on the store card.)

## 1.3.0 — 2026-08-20

Additive. Two shapes a plugin could not express before, both found by the
epic #470 P5 acceptance run against a real core: a dependency it can survive
the absence of, and a nav entry pointing at its own bundled UI when its id is
scoped. Every existing consumer keeps compiling — the new members are optional
or additive, and no existing member changed meaning.

### Added

- **`ctx.services.getOptional(name)`** (`<T>(name: string) => T | undefined`)
  — the accessor for a capability declared under the new manifest field
  `optional_requires:` (#795). Declaration-gated exactly like `get`, so an
  undeclared name still throws `ServiceNotDeclaredError` and a typo cannot
  quietly become `undefined`; what it adds is a call site that says absence is
  survivable. `optional_requires:` entries use the same capability-ref syntax
  as `requires:` and satisfy the same declaration gate, but are NOT an
  activation dependency: the installer raises no
  `install.missing_capability`, and the capability resolver neither demands
  nor orders a provider for them.

  The ordering consequence is part of the contract: with no activation edge,
  an optional provider that IS installed may activate after its consumer.
  Resolve optional services lazily, at first use, rather than caching the
  result of one call during `activate()`.

- **`UiNavEntryInput.pluginUi`** (`true | undefined`) — ask the kernel to
  render the canonical path to this plugin's own bundled UI instead of
  supplying a literal `href` (#798). A scoped plugin id resolves only
  percent-encoded (`/plugin-ui/%40acme%2Fwidget`), and percent-encoding is
  precisely what the literal-`href` validator refuses — so a scoped plugin
  previously had no spelling that both validated and worked. Supply exactly
  one of `href` or `pluginUi: true`; supplying both, or neither, throws.

- **`ResolvedUiNavEntry.pluginUi`** (`true | undefined`) — set on entries
  registered that way, so the web UI re-derives the href from `pluginId`
  locally instead of trusting a percent-encoded string across a deployment
  boundary.

### Changed

- **`UiNavEntryInput.href`** is now optional (`string | undefined`), because
  a `pluginUi: true` entry supplies none. Widening an input field: every
  plugin that passes an `href` today is unaffected.
- **`UiNavEntry.href`** stays required — the kernel resolves `pluginUi` to a
  concrete path at registration, so a catalogued entry always has one.
- **`ServiceNotDeclaredError`**'s message now names `optional_requires:` as a
  fix alongside `requires:` and `provides:`.

## 1.2.0 — 2026-08-20

Additive. A plugin may now be handed a Postgres pool and own tables in the
operator's database — but only after declaring `permissions.sql` and being
granted it (epic #470, C7 — G4 plugin-owned SQL schema). Every existing
context consumer keeps compiling: `ctx.sql` is optional and is `undefined`
for a plugin that declared nothing.

### Added

- **`ctx.sql`** (`SqlAccessor | undefined`) — present only when the plugin
  declared a valid `permissions.sql` block AND an operator grant row exists.
  Absence is the normal case and is not an error; it is the shape a denial
  takes, so a plugin that forgot to declare gets `undefined` rather than a
  pool it should not hold.
- **`SqlPermission`** — `{ migrations?: string, ledger: string }`, the
  manifest block. The ledger is charset-validated and must live inside the
  plugin's own `plg_<sanitized-id>_` namespace, so a plugin cannot name a
  core table as its migration ledger.
- **`SqlAccessor`** — `{ ledger, runMigrations(opts?) }`. The one shared
  migration runner, advisory-locked and transactional per batch, rather than
  a pattern each plugin author reimplements.
- **`RunMigrationsOptions`** — `{ dir?, allowChecksumDrift? }`.
- **`MigrationReport`** — `{ applied, skipped, ledger, durationMs }`.
- **`SqlPermissionError`** — carries `reason: 'undeclared' | 'ungranted'`.
  The two stay distinct because `undeclared` is the plugin author's to fix
  and `ungranted` is the operator's.
- **`LedgerNameError`**, **`SqlMigrationError`** — thrown for a ledger name
  outside the plugin's namespace and for a failed or drifted migration batch.

A pool-shaped capability reaching a plugin through `ctx.services.get` is now
BORROWED: `end()` throws rather than tearing down the connection pool core
writes user data through (#665).

## 1.1.0 — 2026-08-20

Additive. Route registration gains an optional third argument; every existing
`ctx.routes.register(prefix, router)` call site keeps compiling unchanged
(epic #470, C6 — G2 route auth, G3 raw body).

### Added

- **`RouteAuthMode`** (`'session' | 'public' | 'custom'`) — the authentication
  posture the kernel composes in front of a contributed router. Default
  `'session'`, which is the previous behaviour made explicit. `'public'` and
  `'custom'` additionally require the registered prefix to lie inside a
  declared `permissions.public_paths` entry, checked at registration; being
  *served* without a session still needs C4's exclusive prefix ownership plus
  operator consent.
- **`RouteBodyMode`** (`'json' | 'raw' | 'none'`) — which body parser runs
  before the router. Default `'json'`, the previous behaviour. `'raw'` is
  captured ahead of the kernel's global `express.json`, because a route-local
  `express.raw()` cannot recover bytes body-parser has already marked
  consumed — the reason HMAC-verifying webhooks could not be written as
  plugins before.
- **`RouteRegisterOptions`** — `{ auth?, body?, bodyLimit? }`, the optional
  third parameter of `RoutesAccessor.register`. `bodyLimit` defaults to 10 MB
  for `'json'` and **512 KB** for `'raw'`: a raw body is necessarily buffered
  before authentication, so its ceiling is the anonymous one.

The composition order around a contributed router is now fixed and documented
on `RoutesAccessor`: `[deactivation guard] → [auth] → [body parser] → router`.
The guard is first on purpose — a deactivated plugin's prefix answers 404
before any auth logic or body buffering runs, rather than 401.

## 1.0.0 — 2026-08-20

First stable cut of the contract. Two breaking changes are taken together,
deliberately, in one major — **now**, while the installed base is still zero
and every consumer is a repository we control. There is no published `0.x`
range on npm and no third-party plugin pinned to one, so the cost of the break
is a coordinated bump across the sibling repos rather than an ecosystem event.
Deferring it would only have made it expensive (epic #470, `implementation.md`
§1 row 4).

### Breaking

- **Removed the dev-platform job types and their context accessor.** No longer
  exported (spelled out on one line, once, so a consumer grepping its own source finds this entry): `DevJobKind`, `DevJobStatus`, `DevJobDescriptor`, `DevJobCreateRequest`, `DevJobEventRecord`, `DevJobsAccessor`, `PluginContext.devJobs`.

  They were never usable. Nothing ever registered the backing host service, so
  every call threw, and no manifest in this repository, in the private byte5
  plugin set, or in any sibling plugin repository ever declared the matching
  permission (`specs/470-dev-platform-plugin/dormant-capabilities.md` §2). The
  view types survive core-locally under `middleware/src/` and travel with the
  extraction into its own repository, where the plugin will own them as
  `@idaria/dev-platform-plugin-api`. They are deliberately not re-published
  from here for zero consumers.

  *Migration:* none required — no working code can exist against a surface that
  threw on every call. A stale manifest still declaring the legacy permission
  key keeps installing and activating unchanged; unknown permission keys are
  ignored, not rejected (regression-pinned in
  `test/manifestDevJobsLegacyKey.test.ts`).

- **`ctx.services.get(name)` is now gated on the manifest.** A plugin may only
  resolve capability names it declares in `requires:` (or `provides:`, to read
  back its own registration). An undeclared name throws the new
  `ServiceNotDeclaredError` instead of returning the implementation.

  Previously the accessor was a bare pass-through: any installed plugin could
  ask for any registered service — including `graphPool`, the same Postgres
  pool the kernel uses — with no declaration and nothing in the install dialog
  (epic #470, bug B1).

  *Migration:* add the capability to the manifest's `requires:` list, e.g.
  `requires: ["graphPool@^1"]`. The service-registry key **is** the capability
  name. A dated allowlist
  (`LEGACY_UNDECLARED_SERVICE_GRANTS_2026_08_20` in
  `middleware/src/platform/pluginServiceGrants.ts`) grandfathers the exact
  (plugin, capability) pairs an audit found in shipped plugins: those warn once
  and resolve. The allowlist is closed — a different plugin, or a different
  name, still throws.

  *Note:* `requires:` is also the activation dependency, so declaring an
  optionally-consumed capability makes it mandatory. Expressing an optional
  requirement is an open design question and the reason the allowlist exists at
  all rather than every row being fixed in place.

- **`ServicesAccessor.provide` / `.replace` widened to
  `T | PerCallerFactory<T>`.** Source-compatible for every existing call; only
  code that *implements* `ServicesAccessor` (the kernel, and test doubles that
  type themselves against it) sees the change.

### Added

- `perCallerService(factory)` — register a service that mints one
  implementation per consuming plugin. The factory receives a `ServiceCaller`
  (`{ agentId, pluginId }`) built from the id the **kernel** activated the
  consumer under, never from an argument the consumer supplies. This is what
  lets a provider attribute, scope or filter per consumer without asking the
  consumer to name itself — the self-attribution hole that removing the
  accessor above would otherwise have opened (epic #470 §2.2).
- `ServiceCaller`, `PerCallerFactory<T>`, `isPerCallerService`,
  `resolvePerCallerService` — the supporting surface. The factory is a
  symbol-branded object rather than a bare function, so a service that *is* a
  function can never be mistaken for a factory.
- `ServiceNotDeclaredError` — typed, carrying `pluginId`, `capability` and
  `manifestField`, so a plugin can tell "the operator has not installed a
  provider" (`get` returns `undefined`) from "I forgot to declare this" (this
  throw). The two used to look identical.

## 0.1.0

Initial extraction of the plugin-facing types out of the middleware kernel, so
plugin packages could import them without reaching back into `middleware/src`.
