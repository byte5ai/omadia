/**
 * Agent Builder canvas — REST surface (P1/P2).
 *
 * Backs the editable `/admin/builder` canvas. Mounted at `/api/v1/operator`
 * (after the operator-agents router, so the `/agents/:slug/graph|subagents|…`
 * subpaths fall through to here). Every write routes through `ConfigStore` /
 * `AgentGraphStore`, whose triggers fire the `agents_changed` notify → the
 * registry hot-reloads; we also call `registry.reload()` inline so the
 * response already reflects the applied diff.
 *
 * Node-id scheme (must match web-ui `graphMapping.nodeId`):
 *   channel:<type>:<key> · agent:<id> · subagent:<id> · skill:<id> ·
 *   tool:<ref> · mcp:<id> · schedule:<id>
 */

import {
  mcpOAuthCallbackLocale,
  mcpOAuthCallbackPage,
  mcpOAuthTeamsHandBackPage,
  type McpOAuthCallbackMessage,
} from './mcpOAuthCallbackPage.js';
import {
  STANDARD_ARCHETYPE,
  archetypeOf,
  assertArchetypeAllows,
  assertHelperModelAllowed,
  helpersOutOfService,
  assertHelperNameFree,
  ConfigValidationError,
  HelperRefusalError,
  mcpGrantHeldBy,
  type AgentGraphStore,
  type AgentRow,
  type ConfigStore,
  type McpConfigField,
  type McpRegistryRow,
  type McpServerConfig,
  type HelperOutOfService,
  type McpServerRow,
  DEFAULT_MODEL_POLICY,
  type OrchestratorRegistry,
  type PersonaSkillRow,
  type ScheduleRow,
  type SkillRow,
  type SubAgentRow,
  type ToolGrantRow,
} from '@idaria/orchestrator';
import { respondFacilitatorRefusal } from '../platform/facilitatorGuard.js';
import { FacilitatorContractError } from '../services/facilitatorContract.js';
import { assertWorkingModeAllowed } from '../services/workingModeContract.js';

import {
  isDeprecatedMcpTransport,
  looksUnauthorized,
  McpManager,
  mcpNativeToolName,
  mcpNativeToolNameCollision,
  mcpToolNameFromRef,
  turnContext,
  today,
  type McpCallLogEntry,
} from '@idaria/orchestrator';
import { Router, type Request, type Response } from 'express';

import { auditActorFromRequest, readOperatorAuditState, type AuditActor, type AuditEntryInput } from '../auth/adminAuditLog.js';
import { endBoundRoom, giveBoundRoom, roomAccessView, type BindingRoomAccess } from './bindingRoomAccess.js';
import {
  requireBroadReachConfirmation,
  unconfirmedRefusal,
  type BroadReachCheck,
} from '../agents/broadReachGate.js';
import type { ReachSources } from '../agents/agentReachSources.js';

import {
  parseRequiresTools,
  mcpRowToConfig,
  substituteMcpConfig,
  deriveMcpConfigSchema,
} from '../agents/subAgentToolHydration.js';
import { sessionIdentity } from '../auth/sessionIdentity.js';
import {
  auditIdentity,
  delegationBlockedMessage,
  parseDelegation,
  resolveMcpUserKey,
} from '../services/mcpDelegation.js';
import { DISCOVERY_UNAVAILABLE, McpAuthDiscoveryError } from '../services/mcpAuthDiscovery.js';
import type { McpRevocationOutcome } from '../services/mcpOAuthService.js';
import {
  checkOperatorOutboundUrl,
  createMcpConnectGuard,
  isMcpEndpointRefusal,
  MCP_STDIO_DISABLED_MESSAGE,
} from '../services/mcpOutboundHostGuard.js';
import { rescanAllMcpServers } from '../services/mcpRescan.js';
import type { McpStdioIsolationProbe } from '../services/mcpStdioIsolationProbe.js';
import {
  isHeaderRefusal,
  planHeaders,
  reconcileConfigSchema,
  validateHeaderInput,
  viewHeaders,
} from '../services/mcpStaticHeaders.js';
import {
  checkMcpName,
  isMcpInputRefusal,
  isUniqueViolation,
  requireUuidMcpId,
  validateMcpServerInput,
  type McpInputRefusal,
} from './mcpServerInput.js';
import { redactSecrets } from '../services/secretRedaction.js';
import {
  MCP_SEVERITIES_NEEDING_ACK,
  refreshMcpGrantPolicy,
} from '../services/mcpGrantPolicy.js';
import {
  McpRegistryClient,
  McpRegistryError,
  type McpRegistryConfig,
} from '../services/mcpRegistryClient.js';
import { persistDiscoveredTools } from '../services/mcpDiscoveryPersist.js';
import { diffMcpToolAllowlist } from '../services/mcpToolGuard.js';
import { scanSkillForRisks } from '../services/skillGuard.js';
import { importSkillMarkdown } from '../services/skillImport.js';
import { serializeSkillMarkdown } from '../services/skillLoader.js';
import {
  combineWithLlmSeverity,
  computeVerdict,
  CURRENT_VERIFIER_VERSION,
  getOrComputeVerdict,
  type Severity,
  type SkillVerdictRiskCodesEntry,
  type SkillVerdictRow,
  type SkillVerdictStore,
} from '../services/skillVerdict.js';
import {
  getOrComputeLlmVerdict,
  sanitizeVerdictRationale,
  type LlmVerdictStore,
  type LlmVerifier,
} from '../services/skillVerdictLlmVerifier.js';
import {
  createPublicMcpBindingsRouter,
  type BindingExistenceCheck,
  type OperatorSessionCheck,
} from './publicMcpBindingsRouter.js';
import type { AgentTeamStore } from '../agentTeams/agentTeamStore.js';
import { NO_TEAM, teamViewOf, type AgentTeamView } from '../agentTeams/teamView.js';
import type { PublicMcpKeyBindingAdminStore } from '../mcp/publicMcpKeyBindingsAdmin.js';

/** Fields a working-mode request could use to bring an identity along. */
const WORKING_MODE_IDENTITY_FIELDS = [
  'displayName',
  'display_name',
  'name',
  'persona',
  'identity',
  'speaker',
  'avatar',
  'asAgent',
  'channelIdentity',
] as const;

export interface AgentBuilderRouterOptions {
  /** ADR-0384 — the agent's team in its graph (`agent.team`); absent = none. */
  readonly agentTeams?: Pick<AgentTeamStore, 'membersOf' | 'leadsOf'>;
  /** #2082 — a schedule was created or deleted: arm or end its trigger now. */
  readonly onSchedulesChanged?: () => void;
  /** ADR-0389 item 12 — a binding gives the people of the conversation the agent there. */
  readonly roomAccess?: () => BindingRoomAccess | undefined;
  /** #2082 — re-enable a schedule with a fresh deadline (ADR-0020). */
  readonly renewSchedule?: (scheduleId: string, by: string) => Promise<ScheduleRow | undefined>;
  readonly getConfigStore: () => ConfigStore | undefined;
  /** #2054 — the plugin side of an agent's reach (catalog + installed
   *  registry), for the broad-reach confirmation on MCP grants. Absent = MCP
   *  servers are the only connected systems the check sees. */
  readonly getReachPluginSources?: () => Pick<ReachSources, 'catalog' | 'installed'>;
  /** #2054 — the admin audit for confirmed broad-reach grants; absent = the
   *  change is logged only. */
  readonly recordAudit?: (entry: AuditEntryInput) => Promise<void>;
  readonly getGraphStore: () => AgentGraphStore | undefined;
  readonly getRegistry: () => OrchestratorRegistry | undefined;
  /** The orchestrator's single configured LLM provider id (live-read from the
   *  installed `@idaria/orchestrator` config, default `anthropic`). Scopes
   *  per-Agent / sub-agent model writes to this provider so a cross-provider
   *  pick is rejected instead of silently dropped at build (issue #296). */
  readonly getActiveProvider?: () => string | undefined;
  /** Phase 1b (issue #436) — resolves the configured LLM instruction-intent
   *  verifier, or `undefined` if no LLM provider is configured/available.
   *  Deliberately explicit-trigger only (see `/verdict/llm-scan` below), never
   *  auto-fired from a list/bulk path, to keep LLM cost a deliberate action. */
  readonly getLlmVerifier?: () => Promise<LlmVerifier | undefined>;
  /** Epic #459 W6 (issue #463): audit observer + dispatch guard for the
   *  router's own McpManager, so sandbox test-calls share the same
   *  enforcement + audit trail as runtime dispatch. */
  readonly mcpCallObserver?: (entry: McpCallLogEntry) => void;
  readonly mcpCallGuard?: (serverId: string, toolName: string) => string | null;
  /** Issue #563 — invoked after a request changed an MCP server's identity,
   *  config or token. The router already drops its OWN pooled connection; this
   *  is how the runtime `McpManager` in `index.ts` (a different instance, with
   *  a different auth provider) gets told to drop this server's too. */
  readonly onMcpServerChanged?: (serverId: string) => void;
  /** Epic #459 W7 (issue #458 UX): lists installed plugins so the operator
   *  grant surface can show which plugins declare `permissions.mcp` and their
   *  manifest `servers_hint`. Returns the plugin id, display name, the mcp
   *  permission flag, and the servers hint. */
  readonly listMcpPluginCandidates?: () => ReadonlyArray<{
    id: string;
    name: string;
    mcp: boolean;
    serversHint: readonly string[];
  }>;
  /** Generic MCP OAuth service (epic #459 W9). Decoupled to a minimal surface
   *  so the router stays testable; the concrete impl is McpOAuthService. */
  readonly mcpOAuth?: {
    readonly redirectUri: string;
    isProtected(server: McpServerRow): Promise<boolean>;
    issuerFor(server: McpServerRow): Promise<string | null>;
    describeAuth(server: McpServerRow): Promise<{
      protected: boolean;
      issuer: string | null;
      issuerHost: string | null;
      brokered: boolean;
      /** W2-4 — which link of the client-acquisition chain applies. */
      acquisitionMode: 'stored' | 'cimd' | 'dcr' | 'manual';
      cimdSupported: boolean;
      cimdBlockedReason: string | null;
      /** `protected` rests on a failed metadata read, not on an advertisement. */
      discoveryUnavailable?: boolean;
      /** #1924 — the metadata was read and is unusable: why. */
      discoveryError?: string;
    }>;
    /** #1947 — drop the stored client of an issuer no server uses any more. */
    forgetClient(issuer: string): Promise<boolean>;
    /** ADR-0301 — how a pending flow is completed; `teams-sso` flows are handed back to Teams. */
    flowCompletion?(state: string): Promise<'session' | 'teams-sso' | undefined>;
    /** #1947 — a server's issuer; `undefined` when it cannot be told now. */
    issuerUse(server: McpServerRow): Promise<string | null | undefined>;
    beginAuthorization(server: McpServerRow, userKey: string, actor?: AuditActor): Promise<{ authorizeUrl: string }>;
    /** `iss` is the RFC 9207 authorization-response parameter (W0-1, D1),
     *  validated against the flow-bound issuer before any exchange. */
    completeAuthorization(
      state: string,
      code: string,
      iss: string | null,
      /** #1908 (ADR-0175): the user key of the session finishing the flow. */
      completingUserKeyFor: (flow: { serverId: string; userKey: string }) => Promise<string | null>,
    ): Promise<{ serverId: string; actor?: AuditActor }>;
    setManualClient(issuer: string, clientId: string, clientSecret: string | null): Promise<void>;
    getValidAccessToken(server: McpServerRow, userKey: string): Promise<string | null>;
    /** #1923 — whether the stored authorization of (server, user) still counts. */
    tokenState(
      serverId: string,
      userKey: string,
    ): Promise<{
      connected: boolean;
      invalid: 'expired' | 'refresh_failed' | 'rejected' | null;
      /** #2308 — who stored the token on Connect. */
      storedBy?: { email: string | null; at: Date } | null;
    }>;
    /** #1923 — the MCP server refused a call that carried `rejectedToken`,
     *  this user's token at the time the call read it. */
    markTokenRejected(serverId: string, userKey: string, rejectedToken: string): Promise<void>;
    /** #1925 — revoke one user's grant at the provider (unless `revoke` is
     *  false) and remove the stored token. Returns what the provider did. */
    disconnect(
      server: McpServerRow,
      userKey: string,
      opts: { readonly revoke: boolean },
    ): Promise<McpRevocationOutcome>;
    /** #1925 — the same for every user of a server, before it is deleted. */
    disconnectAll(
      server: McpServerRow,
      opts: { readonly revoke: boolean },
    ): Promise<readonly { userKey: string; revocation: McpRevocationOutcome }[]>;
  };
  readonly mcpOAuthUserKey?: string;
  /**
   * #1908 (ADR-0175) — the desktop kernel (`isDesktopLoopbackKernel`): the
   * Connect link opens in the OS browser, which holds no session, and the only
   * person who can reach the loopback callback is the one at the keyboard. A
   * session-less callback then completes for the flow's starter; a callback
   * that carries a DIFFERENT session is still refused.
   */
  readonly mcpOAuthSessionlessCallback?: boolean;
  /** Schema-driven MCP config with Vault-backed secrets (epic #459). */
  readonly mcpConfig?: {
    getSecret(serverId: string, key: string): Promise<string | undefined>;
    setSecret(serverId: string, key: string, value: string): Promise<void>;
    deleteSecret(serverId: string, key: string): Promise<void>;
    secretsSet(server: McpServerRow): Promise<Record<string, boolean>>;
    secretValuesFor(server: McpServerRow): Promise<readonly string[]>;
    getConfigHeaders(cfg: McpServerConfig): Promise<Record<string, string>>;
    getConfigEnv(cfg: McpServerConfig): Promise<Record<string, string>>;
  };
  /** Vault-backed MCP registry bearer tokens (issue #463 item 5). The token is
   *  never persisted on the DB row — the create route stores it here, the
   *  catalog/search proxy resolves it here, delete removes it. Absent → the
   *  registry is treated as keyless. */
  readonly mcpRegistrySecrets?: {
    getToken(registryId: string): Promise<string | undefined>;
    setToken(registryId: string, value: string): Promise<void>;
    deleteToken(registryId: string): Promise<void>;
  };
  /** W5-1 — the WRITE half of `public_mcp_key_bindings`, for the MCP Control
   *  Center's Bindings tab. The public MCP endpoint gets the READ store and
   *  only the read store (`wirePublicMcp.ts`); this one never reaches it.
   *  Absent (no graph pool) ⇒ the sub-routes 503. */
  readonly getPublicMcpBindingStore?: () => PublicMcpKeyBindingAdminStore | undefined;
  /** W5-1 — operator-session check for the binding routes. Absent ⇒ they refuse
   *  to serve at all, rather than relying on the `requireAuth` that happens to
   *  sit in front of this router's mount. */
  readonly operatorAuth?: OperatorSessionCheck;
  /** #571 — resolves whether a binding's `agent_id` / `key_id` actually exist,
   *  so a typo is a 400 (agent) or a warning (key) instead of a
   *  fully-configured-looking dead row. Forwarded verbatim to the binding
   *  router; absent ⇒ existence is never checked. Built in `index.ts`, the one
   *  place with both the registry and the API-key vault in scope. */
  readonly publicMcpBindingExistence?: BindingExistenceCheck;
  /** Issue #1342 — `MCP_STDIO_ENABLED`. `false` refuses to save stdio servers
   *  (manual and catalog import) and the router's McpManager refuses existing
   *  stdio rows at connect time. Omitted → enabled (pre-#1342 behaviour). */
  readonly mcpStdioEnabled?: boolean;
  /** #2306 / ADR-0270 — `MCP_STDIO_RUN_AS` plus its probe. Discover and
   *  test-call start stdio children as that user, and refuse to start one
   *  when the switch fails. Omitted → the middleware's own user. */
  readonly mcpStdioIsolation?: {
    readonly runAsUser: string;
    readonly probe: McpStdioIsolationProbe;
  };
  /** Issue #1342 — durable trace for a saved stdio server, which runs as a
   *  child process of the middleware. Best-effort: a failed write is logged,
   *  never turned into a failed request. Never receives the command line
   *  (its args can carry tokens). Absent → only the log line is written. */
  readonly auditMcpStdioServerSaved?: (entry: {
    readonly actor: string | null;
    readonly actorUserId?: string;
    readonly serverId: string;
    readonly serverName: string;
    readonly source: 'manual' | 'marketplace';
  }) => Promise<void>;
  /** Issue #1925 — durable trace of a removed MCP OAuth authorization: who
   *  removed whose token, why (a disconnect or the server's deletion), and
   *  whether the provider revoked the grant. Best-effort like the hook above.
   *  Never receives a token. Absent → only the log line is written. */
  readonly auditMcpOAuthDisconnect?: (entry: {
    readonly actor: string | null;
    readonly actorUserId?: string;
    readonly serverId: string;
    readonly serverName: string;
    readonly identity: string;
    readonly cause: 'disconnect' | 'server_delete';
    readonly revocation: McpRevocationOutcome;
  }) => Promise<void>;
}

interface Live {
  readonly config: ConfigStore;
  readonly graph: AgentGraphStore;
  readonly registry: OrchestratorRegistry | undefined;
}

interface SkillVerdictField {
  readonly severity: Severity | null;
  readonly riskCodes: readonly string[];
  readonly notYetScanned: boolean;
}

const EMPTY_SKILL_VERDICTS = new Map<string, SkillVerdictRow>();

/** Adapter from the orchestrator's model-scoped verdict methods to the
 *  `LlmVerdictStore` port `skillVerdictLlmVerifier.ts` depends on. */
function llmVerdictStoreFor(l: Live): LlmVerdictStore {
  return {
    getVerdictByModel: (contentHash, verifierVersion, modelId, promptHash) =>
      l.graph.getSkillVerdictByModel(contentHash, verifierVersion, modelId, promptHash),
    upsertVerdict: (row) => l.graph.upsertSkillVerdict(row),
  };
}

/** Adapter for the deterministic (regex) verifier's cache-aside compute —
 *  cheap and synchronous-safe (no LLM/network I/O), so it's fine to `await`
 *  directly in a mutating request handler (import/patch), unlike the LLM
 *  path which stays explicit-trigger + backgrounded. */
function deterministicVerdictStoreFor(l: Live): SkillVerdictStore {
  return {
    getVerdict: (contentHash, verifierVersion) => l.graph.getSkillVerdict(contentHash, verifierVersion),
    upsertVerdict: (row) => l.graph.upsertSkillVerdict(row),
    getAck: (contentHash, verifierVersion) => l.graph.getSkillVerdictAck(contentHash, verifierVersion),
    upsertAck: (contentHash, verifierVersion, ackedBy) =>
      l.graph.upsertSkillVerdictAck(contentHash, verifierVersion, ackedBy).then(() => undefined),
  };
}

/** Flattens the nested per-verifier risk-code entries to a plain list of
 *  codes — the wire shape the web-ui's `SkillVerdict.riskCodes: string[]`
 *  actually expects (post-review fix: the nested shape was leaking straight
 *  to the client and crashing the "why" panel render). */
function flattenRiskCodes(entries: readonly SkillVerdictRiskCodesEntry[]): string[] {
  return entries.flatMap((entry) => entry.risks.map((risk) => risk.code));
}

function skillVerdictField(
  contentHash: string | null,
  verdicts: ReadonlyMap<string, SkillVerdictRow>,
): SkillVerdictField {
  const row = contentHash ? verdicts.get(contentHash) : undefined;
  if (!row) {
    return { severity: null, riskCodes: [], notYetScanned: true };
  }
  return {
    severity: row.severity,
    riskCodes: flattenRiskCodes(row.riskCodes),
    notYetScanned: false,
  };
}

export function createAgentBuilderRouter(
  options: AgentBuilderRouterOptions,
): Router {
  const router = Router();

  // W5-1 — public MCP key bindings. Its own router because its auth gate must
  // travel with it rather than depend on this mount sitting behind
  // `requireAuth`; see `publicMcpBindingsRouter.ts`. Mounted first so the
  // prefix cannot be shadowed by a later `/:slug`-shaped route.
  router.use(
    '/public-mcp-bindings',
    createPublicMcpBindingsRouter({
      getStore: () => options.getPublicMcpBindingStore?.(),
      ...(options.recordAudit ? { audit: { record: options.recordAudit } } : {}),
      ...(options.operatorAuth ? { operatorAuth: options.operatorAuth } : {}),
      ...(options.publicMcpBindingExistence
        ? { existence: options.publicMcpBindingExistence }
        : {}),
    }),
  );

  const mcpStdioEnabled = options.mcpStdioEnabled ?? true;
  const mcp = new McpManager({
    ...(options.mcpCallObserver ? { onToolCall: options.mcpCallObserver } : {}),
    // Issues #1341 / #1342 — every Discover, test-call and Re-scan all connect
    // passes the operator outbound host rule and the stdio switch first.
    connectGuard: createMcpConnectGuard({
      stdioEnabled: mcpStdioEnabled,
      ...(options.mcpStdioIsolation
        ? { stdioIsolationProbe: options.mcpStdioIsolation.probe }
        : {}),
    }),
    ...(options.mcpStdioIsolation
      ? { stdioIsolation: { runAsUser: options.mcpStdioIsolation.runAsUser } }
      : {}),
    ...(options.mcpCallGuard ? { guard: options.mcpCallGuard } : {}),
    // Resolve Vault-backed config (stdio env + http secret headers) and OAuth
    // tokens at connect time — the SAME provider the orchestrator's manager
    // gets. Without it, discover/test-call spawn stdio servers with NO env, so
    // a server needing credentials dies with "-32000 Connection closed" even
    // though its config is saved (epic #459).
    auth: {
      getToken: async (cfg: McpServerConfig): Promise<string | null> => {
        if (!options.mcpOAuth) return null;
        const graph = options.getGraphStore();
        const server = graph
          ? (await graph.listMcpServers()).find((s) => s.id === cfg.id)
          : undefined;
        if (!server) return null;
        // Per-user token (bugfix, mirrors the runtime McpManager in index.ts):
        // tokens are STORED under the request's session-derived key at connect
        // time, so lookup must use the same key.
        //
        // W0-1 (D2): the previous `?? 'operator'` tail is gone. A `per_user`
        // server with no resolvable identity now yields no token and the call
        // fails closed, instead of quietly using the operator's authority.
        const userKey = resolveMcpUserKey(
          server,
          turnContext.current()?.mcpUserKey,
          options.mcpOAuthUserKey,
        );
        if (userKey === null) return null;
        return options.mcpOAuth.getValidAccessToken(server, userKey);
      },
      resolveIdentity: async (cfg: McpServerConfig): Promise<string | null> => {
        const graph = options.getGraphStore();
        const server = graph
          ? (await graph.listMcpServers()).find((s) => s.id === cfg.id)
          : undefined;
        if (!server) return null;
        return auditIdentity(server, turnContext.current()?.mcpUserKey, options.mcpOAuthUserKey);
      },
      // #1906 — same rule as the runtime manager: a `per_user` OAuth server
      // with no identity to act as gets no request from a test call either.
      blockedReason: async (cfg: McpServerConfig): Promise<string | null> => {
        if (!options.mcpOAuth) return null;
        const graph = options.getGraphStore();
        const server = graph
          ? (await graph.listMcpServers()).find((s) => s.id === cfg.id)
          : undefined;
        if (!server) return null;
        const userKey = resolveMcpUserKey(
          server,
          turnContext.current()?.mcpUserKey,
          options.mcpOAuthUserKey,
        );
        if (userKey !== null) return null;
        return (await options.mcpOAuth.isProtected(server)) ? delegationBlockedMessage(server.name) : null;
      },
      // Discover/test-call surface needs-auth via the route's describeAuth path,
      // so the manager itself doesn't need to synthesize a prompt here.
      onAuthFailure: async (): Promise<string | null> => null,
      // #1923 — a Discover or test-call that the server answered with 401 must
      // show up in auth-status, the same way a chat call does.
      onTokenRejected: async (cfg: McpServerConfig, token: string): Promise<void> => {
        if (!options.mcpOAuth) return;
        const graph = options.getGraphStore();
        const server = graph
          ? (await graph.listMcpServers()).find((s) => s.id === cfg.id)
          : undefined;
        if (!server) return;
        const userKey = resolveMcpUserKey(
          server,
          turnContext.current()?.mcpUserKey,
          options.mcpOAuthUserKey,
        );
        if (userKey !== null) await options.mcpOAuth.markTokenRejected(server.id, userKey, token);
      },
      ...(options.mcpConfig
        ? {
            getConfigHeaders: (cfg: McpServerConfig): Promise<Record<string, string>> =>
              options.mcpConfig!.getConfigHeaders(cfg),
            getConfigEnv: (cfg: McpServerConfig): Promise<Record<string, string>> =>
              options.mcpConfig!.getConfigEnv(cfg),
          }
        : {}),
    },
  });
  /** #1315 — the one actor rule for an audit row: users.id (uid claim) and the
   *  session email, not the knowledge-graph id. The sub only stands in when the
   *  session carries no email. */
  const auditActor = (req: Request): { actor: string | null; actorUserId?: string } => {
    const { id, email } = auditActorFromRequest(req);
    return { actor: email ?? sessionIdentity(req), ...(id ? { actorUserId: id } : {}) };
  };
  /** Issue #1342 — a stdio server runs as a child process of the middleware,
   *  with its OS user, filesystem and network, so saving one leaves a trace:
   *  a log line always, an `admin_audit` row when the hook is wired. Id, name
   *  and source only — the command line can carry tokens in its args. */
  const recordStdioServerSaved = async (
    req: Request,
    row: McpServerRow,
    source: 'manual' | 'marketplace',
  ): Promise<void> => {
    const actor = sessionIdentity(req);
    console.log(
      `[mcp] stdio server saved: id=${row.id} name=${JSON.stringify(row.name)} source=${source} actor=${actor ?? 'unknown'}`,
    );
    if (!options.auditMcpStdioServerSaved) return;
    try {
      await options.auditMcpStdioServerSaved({
        ...auditActor(req),
        serverId: row.id,
        serverName: row.name,
        source,
      });
    } catch (err) {
      console.warn(`[mcp] stdio server audit write failed for id=${row.id}: ${msg(err)}`);
    }
  };
  /** Issue #1925 — a removed OAuth authorization leaves a trace: a log line
   *  always, an `admin_audit` row when the hook is wired. One per token. */
  /** #1933 — log + admin audit of a delegation change. Best-effort: the
   *  audit row goes through the shared operator audit (`auditMcpServer`). */
  const recordDelegationChange = async (
    req: Request,
    server: McpServerRow,
    to: 'per_user' | 'service',
  ): Promise<void> => {
    console.log(
      `[mcp] delegation change: id=${server.id} name=${JSON.stringify(server.name)} from=${server.delegation} to=${to} actor=${sessionIdentity(req) ?? 'unknown'}`,
    );
    await auditMcpServer(req, server.id, 'mcp_server.delegation_change',
      { delegation: server.delegation }, { name: server.name, delegation: to });
  };
  /** #1947 — once no remaining server resolves to `issuer`, its stored client
   *  and vault secret go too. Best-effort: a failure leaves a client row. */
  const forgetIssuerClientIfUnused = async (l: Live, issuer: string): Promise<void> => {
    if (!options.mcpOAuth) return;
    try {
      // Fail closed: a server whose issuer cannot be told right now (its
      // metadata is down, a placeholder does not resolve) may be using it.
      for (const other of await l.graph.listMcpServers()) {
        if (other.transport === 'stdio' || (await oauthEndpointRefusal(other)) !== null) continue;
        const used = await options.mcpOAuth.issuerUse(other).catch(() => undefined);
        if (used === undefined || used === issuer) return;
      }
      if (await options.mcpOAuth.forgetClient(issuer)) {
        console.log(`[mcp] oauth client removed: issuer=${JSON.stringify(issuer)} (no server uses it)`);
      }
    } catch (err) {
      console.warn(`[mcp] oauth client cleanup failed for issuer=${JSON.stringify(issuer)}: ${msg(err)}`);
    }
  };
  const recordOAuthDisconnect = async (
    req: Request,
    server: McpServerRow,
    entry: {
      readonly identity: string;
      readonly cause: 'disconnect' | 'server_delete';
      readonly revocation: McpRevocationOutcome;
    },
  ): Promise<void> => {
    console.log(
      `[mcp] oauth disconnect: id=${server.id} name=${JSON.stringify(server.name)} identity=${JSON.stringify(entry.identity)} cause=${entry.cause} revocation=${entry.revocation} actor=${sessionIdentity(req) ?? 'unknown'}`,
    );
    if (!options.auditMcpOAuthDisconnect) return;
    try {
      await options.auditMcpOAuthDisconnect({
        ...auditActor(req),
        serverId: server.id,
        serverName: server.name,
        ...entry,
      });
    } catch (err) {
      console.warn(`[mcp] oauth disconnect audit write failed for id=${server.id}: ${msg(err)}`);
    }
  };
  /** Issues #1341 / #1342 — the operator outbound host rule for a stored
   *  server's OAuth surface (`describeAuth`, `beginAuthorization` and
   *  `issuerFor` all fetch metadata from the endpoint). Checks the endpoint as
   *  it is dialled, placeholders substituted. stdio rows never reach the OAuth
   *  discovery, so they pass. */
  const oauthEndpointRefusal = async (server: McpServerRow): Promise<string | null> => {
    if (server.transport === 'stdio' || !server.endpoint) return null;
    const refusal = await checkOperatorOutboundUrl(
      substituteMcpConfig(server.endpoint, server.config),
    );
    return refusal?.code === 'blocked_host' ? refusal.message : null;
  };
  /** Issue #563 — a server's identity, config or token just changed on disk, so
   *  every live connection built from the old values is stale. Drops this
   *  router's own pooled connection and lets the runtime manager drop its one.
   *  The notification is best-effort: an invalidation failure must never turn a
   *  successful write into a failed request. */
  const invalidateMcpServer = async (serverId: string): Promise<void> => {
    await mcp.close(serverId).catch(() => {
      /* best-effort — the entry is already removed from the pool */
    });
    try {
      options.onMcpServerChanged?.(serverId);
    } catch {
      /* an observer must never break the route */
    }
  };

  // Marketplace catalog client (epic #459 W3, issue #455): server-side proxy
  // with a 5-minute cache, so registry tokens never reach the browser.
  const mcpRegistryClient = new McpRegistryClient();

  // Build the client's runtime config from the persisted row, resolving the
  // bearer token from the Vault (issue #463 item 5) — it is never on the row.
  async function toRegistryConfig(row: McpRegistryRow): Promise<McpRegistryConfig> {
    const token =
      row.authKind === 'bearer' && options.mcpRegistrySecrets
        ? ((await options.mcpRegistrySecrets.getToken(row.id)) ?? null)
        : null;
    return {
      id: row.id,
      name: row.name,
      url: row.url,
      authKind: row.authKind,
      token,
      kind: row.kind,
    };
  }

  /**
   * #1912 — validate and store a server's static headers. Returns a refusal
   * (nothing written) or `undefined` once headers, schema and Vault agree.
   * http/sse only: a stdio server takes its credentials as environment
   * variables (config fields), not headers.
   */
  async function applyServerHeaders(
    graph: AgentGraphStore,
    row: McpServerRow,
    raw: unknown,
  ): Promise<{ code: string; message: string } | undefined> {
    if (row.transport === 'stdio') {
      return { code: 'headers_not_supported', message: 'a stdio server takes config fields, not headers' };
    }
    const input = validateHeaderInput(raw);
    if (isHeaderRefusal(input)) return input;
    const plan = planHeaders(input);
    const hasSecrets = plan.secretWrites.size > 0 || plan.keptSecretKeys.length > 0;
    const vault = options.mcpConfig;
    if (hasSecrets && !vault) {
      return { code: 'secrets_unavailable', message: 'no vault is configured for MCP secrets' };
    }
    for (const key of plan.keptSecretKeys) {
      if ((await vault?.getSecret(row.id, key)) == null) {
        return { code: 'header_secret_required', message: 'a new secret header needs a value' };
      }
    }
    for (const [key, value] of plan.secretWrites) await vault?.setSecret(row.id, key, value);
    await graph.setMcpServerHeaders(row.id, plan.headers);
    const { schema, removedSecretKeys } = reconcileConfigSchema(
      row.endpoint,
      plan.headers,
      row.configSchema,
    );
    await graph.setMcpServerConfigSchema(row.id, schema as never);
    for (const key of removedSecretKeys) await vault?.deleteSecret(row.id, key);
    return undefined;
  }

  /**
   * Epic #459 — the config fields a server declares, self-healed on demand, plus
   * which REQUIRED fields still have no value. A marketplace server imported
   * before env-var capture has an empty `config_schema` (and a stdio command has
   * no endpoint placeholders to derive from), so re-resolve its registry entry
   * once and persist the declared fields. `missing` lists required fields with
   * no value yet (non-secret from the row, secret from the Vault) — the caller
   * turns that into a config prompt instead of letting the process crash.
   */
  async function resolveServerConfigSchema(
    graph: AgentGraphStore,
    row: McpServerRow,
  ): Promise<{ schema: readonly McpConfigField[]; missing: string[] }> {
    // #1912 — for http/sse the fields ARE the endpoint/header placeholders, so
    // a stored schema is reconciled with them (new placeholders appear, gone
    // ones drop). A stdio schema declares environment variables and is kept.
    let schema: readonly McpConfigField[] =
      row.transport !== 'stdio'
        ? reconcileConfigSchema(row.endpoint, row.headers, row.configSchema).schema
        : row.configSchema.length > 0
          ? row.configSchema
          : deriveMcpConfigSchema(row.endpoint, row.headers);
    // Registry fallback only for stdio: an http/sse schema IS its placeholders,
    // and re-reading env fields from the registry would churn on every read.
    if (
      schema.length === 0 &&
      row.transport === 'stdio' &&
      row.source === 'marketplace' &&
      row.registryId
    ) {
      try {
        const registry = (await graph.listMcpRegistries()).find((r) => r.id === row.registryId);
        if (registry) {
          const entry = await mcpRegistryClient.resolve(await toRegistryConfig(registry), row.name);
          if (entry.configSchema && entry.configSchema.length > 0) {
            schema = entry.configSchema;
            await graph.setMcpServerConfigSchema(row.id, schema as never);
          }
        }
      } catch {
        /* registry unreachable — keep the empty/derived schema */
      }
    }
    const secretsSet = options.mcpConfig
      ? await options.mcpConfig.secretsSet({ ...row, configSchema: schema })
      : {};
    const missing = schema
      .filter((f) => f.required)
      .filter((f) =>
        f.secret ? !secretsSet[f.key] : row.config[f.key] == null || row.config[f.key] === '',
      )
      .map((f) => f.key);
    return { schema, missing };
  }

  function live(res: Response): Live | undefined {
    const config = options.getConfigStore();
    const graph = options.getGraphStore();
    if (!config || !graph) {
      res.status(503).json({ error: 'multi_orchestrator_unavailable' });
      return undefined;
    }
    return { config, graph, registry: options.getRegistry() };
  }

  /**
   * #2054 — spec 2042 §5.7: an MCP tool grant that gives the agent access to
   * every connected system needs `confirmBroadReach: true` and is audited
   * (`broadReachGate.ts`). Answers 409 and `undefined` when refused; else the
   * audit to record once the grant is written (`null` = nothing to audit).
   */
  async function mcpGrantBroadReachGate(
    l: Live,
    req: Request,
    res: Response,
    agent: AgentRow,
    added: readonly { mcpServerId: string; toolName: string }[],
  ): Promise<AuditEntryInput | null | undefined> {
    if (added.length === 0) return null;
    const gate = await requireBroadReachConfirmation({
      sources: reachSourcesOf(l),
      agent,
      change: 'grant',
      currentPlugins: await l.config.listAgentPlugins(agent.id),
      proposed: { addMcpToolGrants: added },
      confirmed: (req.body as { confirmBroadReach?: unknown } | undefined)?.confirmBroadReach === true,
      confirmToken: confirmTokenIn(req),
      actor: auditActorFromRequest(req),
      // ADR-0366 — the instance default agent holds the base modules only.
      instanceDefault: l.registry?.instanceDefaultSlug() === agent.slug,
    });
    if (!gate.ok) {
      res.status(gate.status).json(gate.body);
      return undefined;
    }
    return gate.audit ?? null;
  }

  /**
   * #2054 — the broad-reach check of a plugin MCP grant, for every agent with
   * an enabled grant of the plugin. Answers 409 (naming the agents) and
   * `undefined` when one would become broad without `confirmBroadReach`;
   * else the audits to record once the grant is written.
   */
  async function pluginMcpGrantBroadReachGate(
    l: Live,
    req: Request,
    res: Response,
    pluginId: string,
    mcpServerId: string,
  ): Promise<AuditEntryInput[] | undefined> {
    const [agents, rows] = await Promise.all([l.config.listAgents(), l.config.listAllAgentPlugins()]);
    const holders = agents.filter((a) => rows.some((r) => r.agentId === a.id && r.pluginId === pluginId && r.enabled));
    const confirmed = (req.body as { confirmBroadReach?: unknown } | undefined)?.confirmBroadReach === true;
    const gateFor = (agent: AgentRow, asConfirmed: boolean): ReturnType<typeof requireBroadReachConfirmation> =>
      requireBroadReachConfirmation({
        sources: reachSourcesOf(l),
        agent,
        change: 'grant',
        currentPlugins: rows.filter((r) => r.agentId === agent.id),
        proposed: { addPluginMcpGrants: [{ pluginId, mcpServerId }] },
        confirmed: asConfirmed,
        actor: auditActorFromRequest(req),
      });
    // First what applies, for every agent that holds the plugin: one
    // confirmation covers them all, so the refusal names every check of
    // every one of them, and the token is over all of them (ADR-0388).
    const refusedSlugs: string[] = [];
    const checks: BroadReachCheck[] = [];
    for (const agent of holders) {
      const gate = await gateFor(agent, false);
      if (gate.ok) continue;
      if (!('changes' in gate.body)) {
        // Not a matter of confirmation (the instance default agent): refused as it is.
        res.status(gate.status).json(gate.body);
        return undefined;
      }
      refusedSlugs.push(agent.slug);
      checks.push(...gate.body.changes);
    }
    const refusal = unconfirmedRefusal(checks, confirmed, confirmTokenIn(req));
    if (refusal) {
      res.status(409).json({ ...refusal, slugs: refusedSlugs });
      return undefined;
    }
    // Confirmed, for exactly these checks: the audits to record after the write.
    const audits: AuditEntryInput[] = [];
    for (const agent of holders) {
      const gate = await gateFor(agent, true);
      if (gate.ok && gate.audit) audits.push(gate.audit);
    }
    return audits;
  }

  /** ADR-0388 — the `confirmToken` a confirmation sends back, if it is one. */
  function confirmTokenIn(req: Request): string | undefined {
    const token = (req.body as { confirmToken?: unknown } | undefined)?.confirmToken;
    return typeof token === 'string' && token.length <= 200 ? token : undefined;
  }

  async function recordBroadReachAudit(entry: AuditEntryInput | null): Promise<void> {
    if (!entry) return;
    try {
      if (options.recordAudit) await options.recordAudit(entry);
      else console.log(`[security-audit] ${entry.action} ${entry.target}`);
    } catch (err) {
      console.error(
        `[security-audit] ${entry.action} ${entry.target} could not be recorded:`,
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  function auditMutation(req: Request, entry: Omit<AuditEntryInput, 'actor'>): Promise<void> {
    return recordBroadReachAudit({ ...entry, actor: auditActorFromRequest(req) });
  }

  const auditMcpServer = (
    req: Request,
    serverId: string,
    action: AuditEntryInput['action'],
    before?: unknown,
    after?: unknown,
  ) => auditMutation(req, { action, target: 'mcp-server:' + serverId, before, after });

  async function agentOr404(
    l: Live,
    slug: string,
    res: Response,
  ): Promise<AgentRow | undefined> {
    const agent = await l.config.getAgentBySlug(slug);
    if (!agent) {
      res.status(404).json({ error: 'agent_not_found', slug });
      return undefined;
    }
    return agent;
  }

  /** #2054 — what the grant confirmation reads, with the agent's leads that everyone may use (ADR-0384). */
  function reachSourcesOf(l: Live): ReachSources {
    return {
      ...(options.getReachPluginSources?.() ?? {}),
      graph: l.graph,
      leadsForEveryone: async (agentId: string) => {
        if (!options.agentTeams) return [];
        const slugs: string[] = [];
        for (const edge of await options.agentTeams.leadsOf(agentId)) {
          const lead = await l.config.getAgentById(edge.leadAgentId);
          if (lead?.availableToEveryone === true) slugs.push(lead.slug);
        }
        return slugs;
      },
    };
  }

  /** ADR-0384 — the agent's leads and members as slugs; grouping only. */
  async function teamOf(l: Live, agentId: string): Promise<AgentTeamView> {
    if (!options.agentTeams) return NO_TEAM;
    const [members, leads] = await Promise.all([
      options.agentTeams.membersOf(agentId),
      options.agentTeams.leadsOf(agentId),
    ]);
    const edges = [...members, ...leads];
    const slugs = new Map<string, string>();
    for (const id of new Set(edges.flatMap((edge) => [edge.leadAgentId, edge.memberAgentId]))) {
      const other = await l.config.getAgentById(id);
      if (other) slugs.set(id, other.slug);
    }
    return teamViewOf(agentId, edges, (id) => slugs.get(id));
  }

  // ── GET graph ──────────────────────────────────────────────────────────
  router.get('/agents/:slug/graph', async (req: Request, res: Response) => {
    const l = live(res);
    if (!l) return;
    try {
      const agent = await agentOr404(l, str(req.params.slug), res);
      if (!agent) return;
      const [bindings, subAgents, skills, grants, servers, schedules, personaSkillLinks] =
        await Promise.all([
          l.config.listChannelBindingsForAgent(agent.id),
          l.graph.listAllSubAgents(),
          l.graph.listSkills(),
          l.graph.listAllToolGrants(),
          l.graph.listMcpServers().then((rows) => withToolVerdicts(l, rows)),
          l.graph.listSchedulesForAgent(agent.id),
          l.graph.listPersonaSkills(agent.id),
        ]);
      const graph = assembleGraph(
          agent,
          bindings,
          subAgents,
          skills,
          grants,
          servers,
          schedules,
          l.registry,
          personaSkillLinks,
          // #2050 — what the runtime does with each helper, with the reason.
          helpersOutOfService(
            subAgents.filter((s) => s.parentAgentId === agent.id),
            {
              policy: agent.modelPolicy ?? DEFAULT_MODEL_POLICY,
              activeProvider: options.getActiveProvider?.(),
              reservedToolNames: reservedToolNamesFor(l, agent),
            },
          ),
        );
      // ADR-0384 — the lead and the members, for the org chart only.
      res.json({ ...graph, agent: { ...graph.agent, team: await teamOf(l, agent.id) } });
    } catch (err) {
      fail(res, err);
    }
  });

  // ── edges ──────────────────────────────────────────────────────────────
  router.post('/agents/:slug/graph/edges', async (req: Request, res: Response) => {
    const l = live(res);
    if (!l) return;
    try {
      const agent = await agentOr404(l, str(req.params.slug), res);
      if (!agent) return;
      const audit = await mcpGrantBroadReachGate(
        l,
        req,
        res,
        agent,
        await mcpGrantOfEdge(l, req.body ?? {}),
      );
      if (audit === undefined) return;
      const edge = await createEdge(l, agent, req.body ?? {}, (entry) => auditMutation(req, entry));
      await recordBroadReachAudit(audit);
      const diff = await reload(l);
      // ADR-0389 item 12 — a line from a room to the agent gives the room's people the agent.
      const bound = edge.kind === 'channel_bind' ? parseChannel(edge.source) : undefined;
      const roomAccess = bound
        ? await giveBoundRoom(options.roomAccess?.(), req, bound.channelType, bound.channelKey, agent)
        : undefined;
      res.json({ edge, diff, ...roomAccessView(roomAccess) });
    } catch (err) {
      fail(res, err);
    }
  });

  router.delete(
    '/agents/:slug/graph/edges/:id',
    async (req: Request, res: Response) => {
      const l = live(res);
      if (!l) return;
      try {
        const agent = await agentOr404(l, str(req.params.slug), res);
        if (!agent) return;
        const kind = str(req.query['kind']);
        await deleteEdge(l, agent, str(req.params.id), kind,
          options.recordAudit ? (entry) => auditMutation(req, entry) : undefined);
        await reload(l);
        if (kind === 'channel_bind') {
          // ADR-0389 item 12 — the binding is gone: its access there ends.
          const rest = str(req.params.id).slice('channel_bind:'.length);
          const sep = rest.indexOf(':');
          if (sep >= 0) await endBoundRoom(options.roomAccess?.(), req, rest.slice(0, sep), rest.slice(sep + 1), agent.id);
        }
        res.status(204).end();
      } catch (err) {
        fail(res, err);
      }
    },
  );

  // ── sub-agents ───────────────────────────────────────────────────────────
  router.post('/agents/:slug/subagents', async (req: Request, res: Response) => {
    const l = live(res);
    if (!l) return;
    try {
      const agent = await agentOr404(l, str(req.params.slug), res);
      if (!agent) return;
      assertArchetypeAllows(agent, 'sub_agent');
      const b = req.body ?? {};
      const name = String(b.name ?? '').trim();
      // #2050 — a helper is internal to its agent: a collision-free tool name
      // and a model the agent's policy allows, refused here with a code.
      await assertHelperWriteAllowed(
        l,
        agent,
        { name, model: b.model ?? null },
        options.getActiveProvider?.(),
      );
      const row = await l.graph.createSubAgent(
        {
          parentAgentId: agent.id,
          name,
          skillId: b.skillId ?? null,
          model: b.model ?? null,
          maxTokens: b.maxTokens ?? null,
          maxIterations: b.maxIterations ?? null,
          systemPromptOverride: b.systemPromptOverride ?? null,
          status: b.status ?? 'enabled',
          position: b.position ?? null,
        },
        options.getActiveProvider?.(),
      );
      await auditMutation(req, {
        action: 'agent.subagent_change',
        target: 'agent:' + agent.slug,
        after: subAgentAuditView(row),
      });
      await reload(l);
      res.json(subAgentNode(row));
    } catch (err) {
      fail(res, err);
    }
  });

  router.patch(
    '/agents/:slug/subagents/:id',
    async (req: Request, res: Response) => {
      const l = live(res);
      if (!l) return;
      try {
        const agent = await agentOr404(l, str(req.params.slug), res);
        if (!agent) return;
        const id = str(req.params.id);
        const body = (req.body ?? {}) as Record<string, unknown>;
        // #2050 — the helper must belong to the agent in the path, and a
        // rename / re-enable / model change passes the same checks as create.
        const current = (await l.graph.listAllSubAgents()).find(
          (s) => s.id === id && s.parentAgentId === agent.id,
        );
        if (!current) {
          res.status(404).json({ error: 'subagent_not_found', id });
          return;
        }
        const renamesOrEnables = typeof body['name'] === 'string' || body['status'] === 'enabled';
        await assertHelperWriteAllowed(
          l,
          agent,
          {
            selfId: id,
            ...(renamesOrEnables
              ? { name: typeof body['name'] === 'string' ? body['name'].trim() : current.name }
              : {}),
            ...('model' in body ? { model: (body['model'] as string | null) ?? null } : {}),
          },
          options.getActiveProvider?.(),
        );
        const row = await l.graph.updateSubAgent(
          id,
          req.body ?? {},
          options.getActiveProvider?.(),
        );
        await auditMutation(req, {
          action: 'agent.subagent_change',
          target: 'agent:' + agent.slug,
          before: subAgentAuditView(current),
          after: {
            ...subAgentAuditView(row),
            instructionsChanged: current.systemPromptOverride !== row.systemPromptOverride,
          },
        });
        await reload(l);
        res.json(subAgentNode(row));
      } catch (err) {
        fail(res, err);
      }
    },
  );

  router.delete(
    '/agents/:slug/subagents/:id',
    async (req: Request, res: Response) => {
      const l = live(res);
      if (!l) return;
      try {
        const id = str(req.params.id);
        const previous = options.recordAudit
          ? await readOperatorAuditState(async () => (await l.graph.listAllSubAgents()).find((row) => row.id === id))
          : undefined;
        await l.graph.deleteSubAgent(id);
        if (previous) {
          await auditMutation(req, {
            action: 'agent.subagent_change',
            target: previous === 'unknown' ? 'subagent:' + id : 'agent:' + previous.parentAgentId,
            before: previous === 'unknown' ? previous : subAgentAuditView(previous),
            after: null,
          });
        }
        await reload(l);
        res.status(204).end();
      } catch (err) {
        fail(res, err);
      }
    },
  );

  // ── model routing + positions ────────────────────────────────────────────
  router.patch(
    '/agents/:slug/model-routing',
    async (req: Request, res: Response) => {
      const l = live(res);
      if (!l) return;
      try {
        const agent = await agentOr404(l, str(req.params.slug), res);
        if (!agent) return;
        const routing = (req.body ?? {}).modelRouting ?? null;
        const updated = await l.config.setModelRouting(
          agent.id,
          routing,
          options.getActiveProvider?.(),
        );
        await reload(l);
        res.json(agentNode(updated, l.registry));
      } catch (err) {
        fail(res, err);
      }
    },
  );

  // ── working modes (#2051; the route and table keep the persona-skill name) ─
  // Attached straight to the Agent, no sub-agent in between: the per-turn
  // classifier (`routeTurnWorkingMode`) picks at most one mode, composed
  // beneath the agent's identity — it never changes who answers. Current
  // links + names come back on `/agents/:slug/graph` (`agent.personaSkillIds`
  // + `skills`) — no separate GET here to avoid a second source of truth.
  router.post(
    '/agents/:slug/persona-skills',
    async (req: Request, res: Response) => {
      const l = live(res);
      if (!l) return;
      try {
        const agent = await agentOr404(l, str(req.params.slug), res);
        if (!agent) return;
        assertArchetypeAllows(agent, 'persona_skill');
        const body = (req.body ?? {}) as Record<string, unknown>;
        // #2060 — a working mode changes how an agent works, never who it is.
        // A request that tries to bring its own identity along is refused
        // outright for an agent with a fixed one, whatever the skill says.
        const identityFields = WORKING_MODE_IDENTITY_FIELDS.filter((f) => body[f] !== undefined);
        if (identityFields.length > 0 && archetypeOf(agent) !== STANDARD_ARCHETYPE) {
          throw new FacilitatorContractError(
            identityFields.map((f) => ({
              path: f,
              rule: 'identity_replacement',
              message: 'a working mode changes how the agent works, never who speaks',
            })),
            'working mode',
          );
        }
        const skillId = str(body['skillId']);
        if (!isUuid(skillId)) {
          res.status(400).json({ error: 'invalid_skill_id' });
          return;
        }
        const skill = await l.graph.getSkill(skillId);
        if (!skill) {
          res.status(400).json({ error: 'skill_not_found', skillId });
          return;
        }
        assertWorkingModeAllowed(agent, skill);
        // A persona skill drives the TOP-LEVEL orchestrator with its full
        // tool access — a bigger blast radius than a scoped sub-agent skill
        // grant. Re-scan at attach time (not just import time), same
        // warn-only guard as Wave 5; the UI surfaces `risks` before the
        // operator confirms, but the attach itself is never blocked.
        const risks = scanSkillForRisks(skill.frontmatter, skill.body, skill.description);
        const link = await l.graph.addPersonaSkill(agent.id, skillId);
        await auditMutation(req, {
          action: 'agent.persona_skill_change',
          target: 'agent:' + agent.slug,
          after: { skillId: link.skillId, attached: true },
        });
        await reload(l);
        res.json({
          agentId: link.agentId,
          skillId: link.skillId,
          position: link.position,
          risks,
        });
      } catch (err) {
        fail(res, err);
      }
    },
  );

  router.delete(
    '/agents/:slug/persona-skills/:skillId',
    async (req: Request, res: Response) => {
      const l = live(res);
      if (!l) return;
      try {
        const agent = await agentOr404(l, str(req.params.slug), res);
        if (!agent) return;
        const skillId = str(req.params.skillId);
        const previous = options.recordAudit
          ? await readOperatorAuditState(async () => (await l.graph.listPersonaSkills(agent.id)).find((row) => row.skillId === skillId))
          : undefined;
        await l.graph.removePersonaSkill(agent.id, skillId);
        if (previous) {
          await auditMutation(req, {
            action: 'agent.persona_skill_change',
            target: 'agent:' + agent.slug,
            before: previous === 'unknown' ? previous : { skillId, attached: true },
            after: { skillId, attached: false },
          });
        }
        await reload(l);
        res.status(204).end();
      } catch (err) {
        fail(res, err);
      }
    },
  );

  router.patch('/agents/:slug/positions', async (req: Request, res: Response) => {
    const l = live(res);
    if (!l) return;
    try {
      const agent = await agentOr404(l, str(req.params.slug), res);
      if (!agent) return;
      const b = req.body ?? {};
      if (b.agent) await l.config.setCanvasPosition(agent.id, b.agent);
      for (const s of b.subAgents ?? []) {
        await l.graph.updateSubAgent(s.id, { position: s.position });
      }
      for (const c of b.channels ?? []) {
        await l.config.setChannelBindingPosition(c.channelType, c.channelKey, c.position);
      }
      res.status(204).end(); // positions are cosmetic — no reload needed
    } catch (err) {
      fail(res, err);
    }
  });

  // ── skills (global) ────────────────────────────────────────────────────────
  router.get('/skills', async (_req: Request, res: Response) => {
    const l = live(res);
    if (!l) return;
    try {
      const rows = await l.graph.listSkills();
      const hashes = rows
        .map((s) => s.contentHash)
        .filter((hash): hash is string => typeof hash === 'string' && hash.length > 0);
      // Read-only lookup only: GET /skills must never compute verdicts or
      // trigger any LLM/scan path for this field.
      const verdicts = await l.graph.getSkillVerdictsByContentHashes(
        hashes,
        CURRENT_VERIFIER_VERSION,
      );
      // `risks` (Wave 5 heuristic scan, cheap/regex — no LLM call) rides on
      // the bulk list so any skill-browsing surface (Registry, the Wave 8
      // persona-attach picker) shows CURRENT risk state, not just a
      // point-in-time snapshot from import/attach time.
      const skills = rows.map((s) => ({
        ...skillNode(s),
        verdict: skillVerdictField(s.contentHash, verdicts),
        risks: scanSkillForRisks(s.frontmatter, s.body, s.description),
      }));
      res.json({ skills });
    } catch (err) {
      fail(res, err);
    }
  });

  router.get('/skills/:id', async (req: Request, res: Response) => {
    const l = live(res);
    if (!l) return;
    try {
      const id = str(req.params.id);
      // Guard the id shape so a malformed id is a clean 404 rather than a
      // Postgres "invalid input syntax for type uuid" 500 that leaks the raw
      // DB error.
      if (!isUuid(id)) {
        res.status(404).json({ error: 'skill_not_found', id });
        return;
      }
      const skill = await l.graph.getSkill(id);
      if (!skill) {
        res.status(404).json({ error: 'skill_not_found', id });
        return;
      }
      // Read-only lookup only: detail fetch may surface a persisted verdict but
      // must never compute one on demand (the LLM scan is explicit-trigger
      // only, via POST /verdict/llm-scan below — never fired from a GET).
      const [row, ack, llmVerifier, usedBy, usedByAgents] = await Promise.all([
        skill.contentHash === null
          ? Promise.resolve(undefined)
          : l.graph.getSkillVerdict(skill.contentHash, CURRENT_VERIFIER_VERSION),
        // Same key as `POST /verdict/ack`, so a suppression shows after a
        // reload and lapses with the verifier version or a content change.
        skill.contentHash === null
          ? Promise.resolve(undefined)
          : l.graph.getSkillVerdictAck(skill.contentHash, CURRENT_VERIFIER_VERSION),
        options.getLlmVerifier?.() ?? Promise.resolve(undefined),
        l.graph.listSubAgentsBySkillId(skill.id),
        l.graph.listAgentsByPersonaSkillId(skill.id),
      ]);
      const llmRow =
        skill.contentHash !== null && llmVerifier
          ? await l.graph.getSkillVerdictByModel(
              skill.contentHash,
              CURRENT_VERIFIER_VERSION,
              llmVerifier.modelId,
              llmVerifier.promptHash,
            )
          : undefined;
      const deterministicField = skillVerdictField(
        skill.contentHash,
        row ? new Map<string, SkillVerdictRow>([[row.contentHash, row]]) : EMPTY_SKILL_VERDICTS,
      );
      res.json({
        ...skillNode(skill),
        verdict: {
          ...deterministicField,
          // Combined severity (deterministic ⊕ LLM, worst-wins) is what the
          // frontend's single badge renders — the LLM layer can only
          // escalate, never soften, the deterministic finding.
          severity:
            llmRow && deterministicField.severity
              ? combineWithLlmSeverity(deterministicField.severity, llmRow.severity)
              : llmRow?.severity ?? deterministicField.severity,
          // OM-26 read-path scrub: rows persisted BEFORE the verifier started
          // storing `scan_failed:<code>` still hold the raw provider JSON
          // (`request_id` and all). Redacting only in the web-ui renderer would
          // still put it in this response body.
          llm: llmRow
            ? {
                severity: llmRow.severity,
                rationale: sanitizeVerdictRationale(llmRow.severity, llmRow.rationale),
                computedAt: llmRow.computedAt,
              }
            : null,
          ...(ack ? { ackedBy: ack.ackedBy, ackedAt: ack.ackedAt } : {}),
        },
        usedByCount: usedBy.length,
        usedByAgentsCount: usedByAgents.length,
      });
    } catch (err) {
      fail(res, err);
    }
  });

  // Audit + RBAC note: this is the first persisted audit trail for a skill-side
  // mutation (`acked_by`/`acked_at` records who acted and when). Access stays
  // at the router-level `requireAuth` gate, matching every other skill route:
  // idaria does not have role differentiation today (`sessionJwt.ts`
  // hardcodes `role:'admin'`), so a finer-grained "who may suppress a
  // high_risk verdict" policy is a pre-existing platform gap and must not be
  // invented unilaterally here. Acks key to `(content_hash, verifier_version)`,
  // so a suppression never carries forward across a verifier upgrade.
  router.post('/skills/:id/verdict/ack', async (req: Request, res: Response) => {
    const l = live(res);
    if (!l) return;
    try {
      const id = str(req.params.id);
      if (!isUuid(id)) {
        res.status(404).json({ error: 'skill_not_found', id });
        return;
      }
      const skill = await l.graph.getSkill(id);
      if (!skill) {
        res.status(404).json({ error: 'skill_not_found', id });
        return;
      }
      // Acks are keyed by canonical `(content_hash, verifier_version)`, so a
      // skill that has never been hashed cannot carry a durable suppression.
      if (skill.contentHash === null) {
        res.status(409).json({ error: 'skill_not_hashed', id });
        return;
      }
      const actor = req.session?.sub || req.session?.email;
      if (!actor) {
        res.status(401).json({ error: 'unauthenticated' });
        return;
      }
      const ack = await l.graph.upsertSkillVerdictAck(
        skill.contentHash,
        CURRENT_VERIFIER_VERSION,
        actor,
      );
      // Post-review fix: the response must be a full verdict (severity +
      // riskCodes), not just the ack fields — the client does a wholesale
      // `setVerdict(response)` and was previously left with an
      // effectively-empty verdict object, which flipped the badge back to
      // "not yet scanned" instead of showing the acknowledged finding.
      const verdictRow = await getOrComputeVerdict(
        deterministicVerdictStoreFor(l),
        skill.contentHash,
        skill.frontmatter,
        skill.body,
        skill.description,
      );
      res.json({
        severity: verdictRow.severity,
        riskCodes: flattenRiskCodes(verdictRow.riskCodes),
        computedAt: verdictRow.computedAt,
        ackedBy: ack.ackedBy,
        ackedAt: ack.ackedAt,
      });
    } catch (err) {
      fail(res, err);
    }
  });

  // Phase 1b (issue #436) — explicit trigger only. Deliberately NOT fired
  // automatically from any GET: an LLM call is a real cost, so an operator
  // (or a future "scan on import" opt-in) must ask for it. Returns
  // immediately — `getOrComputeLlmVerdict` persists a `pending` row and runs
  // the actual scan in a detached background task, never blocking this
  // response on the LLM call itself.
  router.post('/skills/:id/verdict/llm-scan', async (req: Request, res: Response) => {
    const l = live(res);
    if (!l) return;
    try {
      const id = str(req.params.id);
      if (!isUuid(id)) {
        res.status(404).json({ error: 'skill_not_found', id });
        return;
      }
      const skill = await l.graph.getSkill(id);
      if (!skill) {
        res.status(404).json({ error: 'skill_not_found', id });
        return;
      }
      if (skill.contentHash === null) {
        res.status(409).json({ error: 'skill_not_hashed', id });
        return;
      }
      const verifier = await options.getLlmVerifier?.();
      if (!verifier) {
        res.status(503).json({ error: 'llm_verifier_unavailable' });
        return;
      }
      const row = await getOrComputeLlmVerdict(
        llmVerdictStoreFor(l),
        verifier,
        skill.contentHash,
        skill.frontmatter,
        skill.body,
      );
      // Same OM-26 read-path scrub as GET /skills/:id — this endpoint also
      // serves whatever is already persisted when the verdict is cache-hit.
      res.json({
        llm: {
          severity: row.severity,
          rationale: sanitizeVerdictRationale(row.severity, row.rationale),
          computedAt: row.computedAt,
        },
      });
    } catch (err) {
      fail(res, err);
    }
  });

  router.post('/skills', async (req: Request, res: Response) => {
    const l = live(res);
    if (!l) return;
    try {
      const b = req.body ?? {};
      // Validate provenance fields at the boundary: `source` is a closed set,
      // `frontmatter` must be a plain object. Bad input falls back to defaults
      // rather than tripping a DB CHECK.
      const source = b.source === 'file' ? 'file' : b.source === 'db' ? 'db' : undefined;
      const frontmatter =
        b.frontmatter && typeof b.frontmatter === 'object' && !Array.isArray(b.frontmatter)
          ? (b.frontmatter as Record<string, unknown>)
          : undefined;
      const row = await l.graph.upsertSkill({
        slug: String(b.slug ?? '').trim(),
        name: String(b.name ?? '').trim(),
        description: b.description ?? null,
        body: b.body ?? '',
        frontmatter,
        source,
        sourcePath: typeof b.sourcePath === 'string' ? b.sourcePath : null,
      });
      res.json(skillNode(row));
    } catch (err) {
      fail(res, err);
    }
  });

  // Import a SKILL.md (paste or uploaded file content) into the registry as a
  // `source:'file'` skill. `dryRun:true` returns the computed outcome +
  // normalized preview without persisting. Only frontmatter+body are ingested;
  // bundled executable code is never run (that is the signed plugin path).
  router.post('/skills/import', async (req: Request, res: Response) => {
    const l = live(res);
    if (!l) return;
    try {
      const b = req.body ?? {};
      const raw = typeof b.raw === 'string' ? b.raw : '';
      if (!raw.trim()) {
        res.status(400).json({ error: 'empty_skill', message: 'raw SKILL.md content is required' });
        return;
      }
      const sourcePath = typeof b.sourcePath === 'string' ? b.sourcePath : undefined;
      const dryRun = b.dryRun === true;
      // Validate bundled resources at the boundary: array of {name, content}.
      const resources = Array.isArray(b.resources)
        ? b.resources
            .filter(
              (r: unknown): r is { name: string; content: string } =>
                !!r &&
                typeof r === 'object' &&
                typeof (r as { name?: unknown }).name === 'string' &&
                typeof (r as { content?: unknown }).content === 'string' &&
                isSafeResourceName((r as { name: string }).name),
            )
            .map((r: { name: string; content: string }) => ({ name: r.name, content: r.content }))
        : undefined;
      const result = await importSkillMarkdown(l.graph, { raw, sourcePath, resources }, { dryRun });
      if (!dryRun && result.outcome !== 'unchanged') {
        await reload(l);
      }
      // Post-review fix: the deterministic verdict was previously only ever
      // computed by the offline backfill script — a skill imported through
      // this route (the primary onboarding path) never got scanned until
      // someone manually ran that script. Cheap (regex-only), so safe to
      // await inline here, unlike the Phase 1b LLM path.
      //
      // OM-25: the verdict used to be computed and then THROWN AWAY, so an
      // import that landed as "⚠ MARKIERT — PRÜFUNG EMPFOHLEN" in the registry
      // was confirmed to the user as a plain success. It now travels on the
      // response. Deriving it client-side from `result.risks` was rejected on
      // purpose: `risks` cannot express `too_large_to_scan` or `scan_failed`,
      // and duplicating `computeVerdict`'s thresholds guarantees drift.
      const verdict = dryRun
        ? // Dry run persists nothing, so read no store — `computeVerdict` is the
          // same pure thresholding the persisted path uses, so the preview and
          // the committed verdict cannot disagree.
          computeVerdict(result.contentHash, result.risks)
        : await getOrComputeVerdict(
            deterministicVerdictStoreFor(l),
            result.contentHash,
            result.skill.frontmatter,
            result.skill.body,
            result.skill.description,
          );
      res.json({
        ...result,
        // Flatten to the plain code list the web-ui's `SkillVerdict.riskCodes`
        // expects — the nested per-verifier shape crashed the "why" panel once
        // already (see `flattenRiskCodes`).
        verdict: {
          severity: verdict.severity,
          riskCodes: flattenRiskCodes(verdict.riskCodes),
        },
      });
    } catch (err) {
      fail(res, err);
    }
  });

  router.patch('/skills/:id', async (req: Request, res: Response) => {
    const l = live(res);
    if (!l) return;
    try {
      // Validate at the boundary like POST: only forward known fields, and
      // reject a non-object `frontmatter` so it can't corrupt the jsonb column
      // (there is no DB CHECK on frontmatter shape) or break the
      // Record<string, unknown> contract that skillNode now exposes.
      const b = req.body ?? {};
      const patch: {
        name?: string;
        description?: string | null;
        body?: string;
        frontmatter?: Record<string, unknown>;
      } = {};
      if (typeof b.name === 'string') patch.name = b.name;
      if (b.description === null || typeof b.description === 'string') {
        patch.description = b.description;
      }
      if (typeof b.body === 'string') patch.body = b.body;
      if (b.frontmatter && typeof b.frontmatter === 'object' && !Array.isArray(b.frontmatter)) {
        patch.frontmatter = b.frontmatter as Record<string, unknown>;
      }
      // #2060 — a skill that is a working mode of an agent with a fixed
      // identity (a facilitator) is checked again with its new text: an edit
      // must not bring in what attaching it would have been refused for.
      const current = await l.graph.getSkill(str(req.params.id));
      if (current) {
        const next = { ...current, ...patch };
        for (const agentId of await l.graph.listAgentsByPersonaSkillId(current.id)) {
          const agent = await l.config.getAgentById(agentId);
          if (agent) assertWorkingModeAllowed(agent, next);
        }
      }
      const row = await l.graph.updateSkill(str(req.params.id), patch);
      await reload(l);
      // Post-review fix: re-scan on edit — the same "never scanned outside
      // manual backfill" gap as the import route, for the edit path. #1219:
      // the description is part of both the hash and the scan, so a
      // description-only edit lands on a new hash and is scanned, not served
      // the old verdict.
      if (row.contentHash !== null) {
        await getOrComputeVerdict(
          deterministicVerdictStoreFor(l),
          row.contentHash,
          row.frontmatter,
          row.body,
          row.description,
        );
      }
      res.json(skillNode(row));
    } catch (err) {
      fail(res, err);
    }
  });

  router.delete('/skills/:id', async (req: Request, res: Response) => {
    const l = live(res);
    if (!l) return;
    try {
      await l.graph.deleteSkill(str(req.params.id));
      await reload(l);
      res.status(204).end();
    } catch (err) {
      fail(res, err);
    }
  });

  // Fork an imported (source:'file') skill into an editable db copy (fork-on-
  // edit). Migrates sub-agent references to the fork; preserves provenance.
  router.post('/skills/:id/fork', async (req: Request, res: Response) => {
    const l = live(res);
    if (!l) return;
    try {
      const id = str(req.params.id);
      if (!isUuid(id)) {
        res.status(404).json({ error: 'skill_not_found', id });
        return;
      }
      const row = await l.graph.forkSkill(id);
      await reload(l);
      res.json(skillNode(row));
    } catch (err) {
      fail(res, err);
    }
  });

  // Export a skill back to a portable SKILL.md (frontmatter + body).
  router.get('/skills/:id/export', async (req: Request, res: Response) => {
    const l = live(res);
    if (!l) return;
    try {
      const id = str(req.params.id);
      if (!isUuid(id)) {
        res.status(404).json({ error: 'skill_not_found', id });
        return;
      }
      const skill = await l.graph.getSkill(id);
      if (!skill) {
        res.status(404).json({ error: 'skill_not_found', id });
        return;
      }
      const frontmatter: Record<string, unknown> = {
        ...skill.frontmatter,
        name: skill.name,
        ...(skill.description !== null ? { description: skill.description } : {}),
      };
      // Sanitize the filename: slugs are server-generated kebab, but db-source
      // slugs come from POST /skills unvalidated, so never trust them in a header.
      const safeName = skill.slug.replace(/[^a-zA-Z0-9._-]/g, '_') || 'skill';
      res.setHeader('content-type', 'text/markdown; charset=utf-8');
      res.setHeader('content-disposition', `attachment; filename="${safeName}.SKILL.md"`);
      res.send(serializeSkillMarkdown(frontmatter, skill.body));
    } catch (err) {
      fail(res, err);
    }
  });

  // List a skill's bundled resources (#391 bundles).
  router.get('/skills/:id/resources', async (req: Request, res: Response) => {
    const l = live(res);
    if (!l) return;
    try {
      const id = str(req.params.id);
      if (!isUuid(id)) {
        res.status(404).json({ error: 'skill_not_found', id });
        return;
      }
      // `?names=1` returns metadata only — the registry lists names and
      // shouldn't pull potentially large resource bodies to do so.
      const namesOnly = str(req.query.names) === '1';
      const resources = (await l.graph.listSkillResources(id)).map((r) =>
        namesOnly ? { name: r.name } : { name: r.name, content: r.content },
      );
      res.json({ resources });
    } catch (err) {
      fail(res, err);
    }
  });

  // ── mcp servers ───────────────────────────────────────────────────────────
  // #1955 — a non-UUID `:id` is a 404 before any handler, not a pg 500.
  router.use('/mcp-servers', requireUuidMcpId(new Set(['rescan-all', 'from-registry'])));
  router.use('/mcp-registries', requireUuidMcpId(new Set()));

  router.get('/mcp-servers', async (_req: Request, res: Response) => {
    const l = live(res);
    if (!l) return;
    try {
      // #2306 — the probe's verdict, so the UI can name a broken switch before
      // a Discover fails on it. Cached by the probe (success for the process,
      // failure for 30 s), so a list costs at most one `sudo … true`.
      const stdioIsolationError =
        mcpStdioEnabled && options.mcpStdioIsolation
          ? await options.mcpStdioIsolation.probe()
          : null;
      res.json({
        servers: (await withToolVerdicts(l, await l.graph.listMcpServers())).map(mcpNode),
        // #1957 — the UI greys out stdio (manual form and catalog Connect)
        // when the deployment refuses it, instead of failing after submit.
        stdioEnabled: mcpStdioEnabled,
        // #2306 — whether stdio children run as their own OS user; the UI
        // words the stdio trust hint after it.
        stdioIsolated: options.mcpStdioIsolation !== undefined,
        ...(stdioIsolationError !== null ? { stdioIsolationError } : {}),
      });
    } catch (err) {
      fail(res, err);
    }
  });

  router.post('/mcp-servers', async (req: Request, res: Response) => {
    const l = live(res);
    if (!l) return;
    try {
      const valid = validateMcpServerInput(req.body);
      if (isMcpInputRefusal(valid)) {
        sendRefusal(res, valid);
        return;
      }
      // #1912 — optional static headers, checked BEFORE the row exists so a
      // bad header never leaves a half-configured server behind.
      const rawHeaders: unknown = (req.body ?? {}).headers;
      if (rawHeaders !== undefined) {
        const checked = validateHeaderInput(rawHeaders);
        const headerRefusal = isHeaderRefusal(checked)
          ? checked
          : valid.transport === 'stdio'
            ? { code: 'headers_not_supported', message: 'a stdio server takes config fields, not headers' }
            : undefined;
        if (headerRefusal) {
          res.status(400).json({ error: 'invalid_mcp_headers', ...headerRefusal });
          return;
        }
      }
      const transport: unknown = valid.transport;
      const endpoint: unknown = valid.endpoint;
      if (transport === 'stdio' && !mcpStdioEnabled) {
        res.status(400).json({
          error: 'mcp_stdio_disabled',
          code: 'stdio_disabled',
          message: MCP_STDIO_DISABLED_MESSAGE,
        });
        return;
      }
      // Issue #1342 — a manual http/sse endpoint is operator configuration, the
      // same trust class as a registry URL, so the same host rule applies.
      // Only `blocked_host` is refused: an endpoint that does not parse yet may
      // still hold `{placeholder}` templates that become a valid URL after
      // config substitution, and the connect guard checks that final URL.
      if ((transport === 'http' || transport === 'sse') && typeof endpoint === 'string') {
        const refusal = await checkOperatorOutboundUrl(endpoint);
        if (refusal?.code === 'blocked_host') {
          res.status(400).json({
            error: 'mcp_endpoint_refused',
            code: 'blocked_host',
            message: refusal.message,
          });
          return;
        }
      }
      const row = await l.graph.createMcpServer({
        name: valid.name,
        transport: valid.transport,
        endpoint: valid.endpoint,
        status: valid.status,
      });
      if (row.transport === 'stdio') await recordStdioServerSaved(req, row, 'manual');
      else await auditMcpServer(req, row.id, 'mcp_server.create', null, mcpServerAuditView(row));
      if (rawHeaders !== undefined) {
        const refusal = await applyServerHeaders(l.graph, row, rawHeaders);
        if (refusal) {
          // Only a vault outage can get here after the check above; the server
          // exists, so say so instead of pretending nothing was saved.
          res.status(400).json({ error: 'invalid_mcp_headers', serverId: row.id, ...refusal });
          return;
        }
        const created = (await l.graph.listMcpServers()).find((s) => s.id === row.id) ?? row;
        res.json(mcpNode(created));
        return;
      }
      res.json(mcpNode(row));
    } catch (err) {
      if (isUniqueViolation(err)) {
        res.status(409).json({
          error: 'mcp_server_exists',
          code: 'name_taken',
          message: 'an MCP server with this name already exists',
        });
        return;
      }
      fail(res, err);
    }
  });

  /** Enable/disable a server (issue #460). Disabling does not delete grants;
   *  the registry reload drops the server's tools from live orchestrators. */
  router.patch('/mcp-servers/:id', async (req: Request, res: Response) => {
    const l = live(res);
    if (!l) return;
    try {
      const id = str(req.params.id);
      const status = req.body?.status as unknown;
      const privacyBypass = req.body?.privacyBypass as unknown;
      const kgIngest = req.body?.kgIngest as unknown;
      const hasStatus = status === 'enabled' || status === 'disabled';
      const hasBypass = typeof privacyBypass === 'boolean';
      const hasKg = typeof kgIngest === 'boolean';
      if (status !== undefined && !hasStatus) {
        res.status(400).json({ error: 'invalid_status' });
        return;
      }
      if (!hasStatus && !hasBypass && !hasKg) {
        res.status(400).json({ error: 'invalid_patch' });
        return;
      }
      const row = (await l.graph.listMcpServers()).find((s) => s.id === id);
      if (!row) {
        res.status(404).json({ error: 'mcp_server_not_found' });
        return;
      }
      // Enable gate (issue #455): a server with unacknowledged ack-requiring
      // verdicts cannot be enabled — the operator reviews and acks first.
      if (status === 'enabled') {
        const verdicts = await l.graph.listMcpToolVerdicts(CURRENT_VERIFIER_VERSION);
        const acks = await l.graph.listMcpToolVerdictAcks(CURRENT_VERIFIER_VERSION);
        const ackByTool = new Map(
          acks.filter((a) => a.serverId === id).map((a) => [a.toolName, a]),
        );
        const unacked = verdicts
          .filter((v) => v.serverId === id && MCP_SEVERITIES_NEEDING_ACK.has(v.severity))
          .filter((v) => {
            const ack = ackByTool.get(v.toolName);
            return !ack || ack.contentHash !== v.contentHash;
          })
          .map((v) => ({ toolName: v.toolName, severity: v.severity }));
        if (unacked.length > 0) {
          res.status(409).json({ error: 'mcp_server_has_unacked_risks', tools: unacked });
          return;
        }
      }
      if (hasStatus) {
        await l.graph.setMcpServerStatus(id, status as 'enabled' | 'disabled');
        if (row.status !== status) {
          await auditMcpServer(req, id, 'mcp_server.update', { status: row.status }, { status });
        }
      }
      // Privacy-bypass (epic #459) is read live off the rebuilt DomainTool, so a
      // reload below is what makes the toggle take effect.
      if (hasBypass) {
        await l.graph.setMcpServerPrivacyBypass(id, privacyBypass as boolean);
        if (row.privacyBypass !== privacyBypass) {
          await auditMcpServer(req, id, 'mcp_server.update', { privacyBypass: row.privacyBypass }, { privacyBypass });
        }
      }
      if (hasKg) {
        await l.graph.setMcpServerKgIngest(id, kgIngest as boolean);
        if (row.kgIngest !== kgIngest) {
          await auditMcpServer(req, id, 'mcp_server.update', { kgIngest: row.kgIngest }, { kgIngest });
        }
      }
      // Status changes must reach both enforcement layers: the dispatch guard
      // (policy refresh) and the visible tool surface (epoch bump + rebuild).
      await refreshMcpGrantPolicy(l.graph);
      await l.graph.bumpMcpGrantEpoch(id);
      await l.graph.bumpSkillBindingEpoch(id);
      await reload(l);
      const updated = (await l.graph.listMcpServers()).find((s) => s.id === id);
      const [decorated] = await withToolVerdicts(l, updated ? [updated] : []);
      res.json(decorated ? mcpNode(decorated) : { id, status });
    } catch (err) {
      fail(res, err);
    }
  });

  router.delete('/mcp-servers/:id', async (req: Request, res: Response) => {
    const l = live(res);
    if (!l) return;
    try {
      const id = str(req.params.id);
      // #1925 — the cascade only removes the token rows. Before they go, end
      // every user's grant at the provider and clear the vault, or deleting
      // the server leaves live credentials behind on both sides.
      const server = (await l.graph.listMcpServers()).find((s) => s.id === id);
      // #1947 — read the issuer while the server still exists.
      const issuer =
        server && options.mcpOAuth && (await oauthEndpointRefusal(server)) === null
          ? await options.mcpOAuth.issuerFor(server).catch(() => null)
          : null;
      if (server && options.mcpOAuth) {
        const revoke = (await oauthEndpointRefusal(server)) === null;
        for (const { userKey, revocation } of await options.mcpOAuth.disconnectAll(server, {
          revoke,
        })) {
          await recordOAuthDisconnect(req, server, {
            identity: userKey,
            cause: 'server_delete',
            revocation,
          });
        }
      }
      await l.graph.deleteMcpServer(id);
      if (server) {
        await auditMcpServer(req, id, 'mcp_server.delete', mcpServerAuditView(server), null);
      }
      await invalidateMcpServer(id);
      if (issuer && options.mcpOAuth) {
        await forgetIssuerClientIfUnused(l, issuer);
      }
      await reload(l);
      // #1912 — the server's config secrets (secret fields, secret headers)
      // would otherwise outlive it in the Vault. Best effort, AFTER the
      // connection is gone: a Vault hiccup must not leave a deleted server's
      // tools registered or turn a done delete into a 500.
      if (server && options.mcpConfig) {
        const secretKeys = new Set(
          [
            ...server.configSchema,
            ...reconcileConfigSchema(server.endpoint, server.headers ?? {}, server.configSchema)
              .schema,
          ]
            .filter((field) => field.secret)
            .map((field) => field.key),
        );
        for (const key of secretKeys) {
          await options.mcpConfig.deleteSecret(id, key).catch((err: unknown) => {
            console.warn(`[mcp] could not delete secret ${key} of deleted server ${id}: ${String(err)}`);
          });
        }
      }
      res.status(204).end();
    } catch (err) {
      fail(res, err);
    }
  });

  router.post('/mcp-servers/:id/discover', async (req: Request, res: Response) => {
    const l = live(res);
    if (!l) return;
    // Establish the per-request MCP OAuth identity (bugfix): the shared
    // McpManager's getToken reads turnContext.mcpUserKey to look up the token
    // under the SAME key it was stored under (see auth-status/authorize
    // below), instead of silently missing it. `enter` (not `run`) because this
    // scope is naturally bounded by the request's own async chain.
    //
    // W0-1: this carries the session's CANDIDATE identity. Whether it may be
    // replaced by a shared one is decided per server by `resolveMcpUserKey` in
    // the auth provider — not by a default here.
    const discoverIdentity = sessionIdentity(req);
    turnContext.enter({
      turnId: `mcp-discover-${str(req.params.id)}`,
      turnDate: today(),
      ...(discoverIdentity ? { mcpUserKey: discoverIdentity } : {}),
    });
    try {
      const servers = await l.graph.listMcpServers();
      const row = servers.find((s) => s.id === str(req.params.id));
      if (!row) {
        res.status(404).json({ error: 'mcp_server_not_found' });
        return;
      }
      // Fail fast with a clear message when the endpoint still has an UNFILLED
      // template placeholder AFTER config substitution (e.g. an M365 entry left
      // as `.../tenants/{tenant_id}/...` with no configured tenant_id) —
      // otherwise the upstream 400 surfaces as a cryptic 502 (issue #459).
      // #1912 — a SECRET field with a value in the Vault is configured too: it
      // is filled into the endpoint at connect time (`getConfigEndpoint`).
      const secretsSet = options.mcpConfig ? await options.mcpConfig.secretsSet(row) : {};
      const placeholders = (
        substituteMcpConfig(row.endpoint ?? '', row.config).match(/\{[^}]+\}/g) ?? []
      ).filter((p) => secretsSet[p.slice(1, -1)] !== true);
      if (placeholders.length > 0) {
        res.status(422).json({
          error: 'mcp_endpoint_placeholder',
          serverId: row.id,
          serverName: row.name,
          placeholders: [...new Set(placeholders)],
        });
        return;
      }
      // Fail fast (the stdio analog of the placeholder guard): a server that
      // declares required config/env fields can't even start until they're set.
      // Self-heal the schema for pre-capture imports and prompt the config form
      // with a clear 422 instead of letting the process crash into an opaque
      // 502 — "nicht erst gegen einen Fehler laufen lassen" (issue #459).
      const { missing } = await resolveServerConfigSchema(l.graph, row);
      if (missing.length > 0) {
        res.status(422).json({
          error: 'mcp_config_required',
          serverId: row.id,
          serverName: row.name,
          missing,
        });
        return;
      }
      // #545 — Discovery bypasses the tool-list cache: what gets scanned and
      // persisted below must be what the server exposes NOW, not a cached view.
      const tools = await mcp.listTools(toMcpConfig(row), { fresh: true });
      // Scan gate (epic #459 W1, issue #454): every discovered tool is scanned
      // and its verdict persisted BEFORE the tool list itself is stored, so no
      // unscanned tool ever becomes visible or grantable.
      // Prune verdicts for tools this server no longer exposes (codex fold):
      // a hidden/renamed tool must not keep a stale clean verdict. #1917 — an
      // empty list after a non-empty one is not stored (`persistDiscoveredTools`).
      const persisted = await persistDiscoveredTools(l.graph, row, tools);
      if (persisted.emptyListIgnored) {
        res.status(409).json({
          error: 'mcp_tool_list_empty',
          message:
            'The server listed no tools. The previous tool list was kept; run Discover again once the server is back.',
          serverId: row.id,
        });
        return;
      }
      await auditMcpServer(req, row.id, 'mcp_server.discover',
        { toolCount: row.discoveredTools?.length ?? 0 }, { toolCount: tools.length });
      // Re-discovery can change verdicts (and thus the runtime blocklist) and
      // tool specs. Refresh the policy, then bump the server's grant epoch so
      // the reload's diff actually rebuilds the affected agents — verdict rows
      // alone are invisible to the graph signature (codex finding). The
      // dispatch guard in McpManager enforces the new policy immediately
      // either way; the rebuild re-aligns the visible tool surface.
      await refreshMcpGrantPolicy(l.graph);
      await l.graph.bumpMcpGrantEpoch(row.id);
      await l.graph.bumpSkillBindingEpoch(row.id);
      await reload(l);
      const updated = (await l.graph.listMcpServers()).find((s) => s.id === row.id);
      const [decorated] = await withToolVerdicts(l, [updated ?? row]);
      res.json(mcpNode(decorated ?? updated ?? row));
    } catch (err) {
      const raw = msg(err);
      // Refused by the connect guard (#1341 / #1342): nothing was dialled. The
      // auth branch below is skipped on purpose — `describeAuth` would fetch
      // OAuth metadata from the very host that was just refused.
      if (isMcpEndpointRefusal(err)) {
        res.status(502).json({ error: 'mcp_discover_failed', code: err.code, message: err.message });
        return;
      }
      // A protected server can't even list tools without a token — a failed
      // discovery is almost always "not authorized yet". Tell the client to
      // prompt Connect instead of surfacing a cryptic 502 (issue #459).
      if (options.mcpOAuth) {
        try {
          const row = (await l.graph.listMcpServers()).find((s) => s.id === str(req.params.id));
          const desc = row ? await options.mcpOAuth.describeAuth(row) : null;
          // With the metadata unreadable, `protected` alone proves nothing: only
          // the connect's own 401 tells an unauthorized server from one that is
          // down, and a server that is down stays a 502.
          if (desc?.protected && (!desc.discoveryUnavailable || looksUnauthorized(raw))) {
            res.status(409).json({
              error: 'mcp_needs_auth',
              needsAuth: true,
              serverId: str(req.params.id),
              serverName: row?.name ?? null,
              issuer: desc.issuer,
              issuerHost: desc.issuerHost,
              brokered: desc.brokered,
              message: raw,
            });
            return;
          }
        } catch {
          /* discovery of the auth metadata itself failed — fall through */
        }
      }
      // Discovery talks to an external process — report as a 502, not a 5xx crash.
      res.status(502).json({ error: 'mcp_discover_failed', message: raw });
    }
  });

  // Config schema + values (epic #459). GET returns the declared fields (derived
  // from endpoint/header placeholders when none saved yet), the non-secret
  // values, and which secret fields are set (never the secret values).
  router.get('/mcp-servers/:id/config', async (req: Request, res: Response) => {
    const l = live(res);
    if (!l) return;
    try {
      const id = str(req.params.id);
      const row = (await l.graph.listMcpServers()).find((s) => s.id === id);
      if (!row) {
        res.status(404).json({ error: 'mcp_server_not_found' });
        return;
      }
      // Self-heals a pre-capture marketplace server's schema and reports
      // required-but-unset fields (shared with the discover config guard).
      const { schema } = await resolveServerConfigSchema(l.graph, row);
      const secretsSet = options.mcpConfig
        ? await options.mcpConfig.secretsSet({ ...row, configSchema: schema })
        : {};
      res.json({ schema, config: row.config, secretsSet });
    } catch (err) {
      fail(res, err);
    }
  });

  // ── #1912 static headers (ADR-0210) ──────────────────────────────────────
  // GET lists the header templates; a secret header shows only whether its
  // Vault value is set. PUT replaces the list: secret values go to the Vault,
  // the row keeps `{header_<name>}` templates, the schema is reconciled and
  // the secrets of headers that are gone are deleted.
  router.get('/mcp-servers/:id/headers', async (req: Request, res: Response) => {
    const l = live(res);
    if (!l) return;
    try {
      const row = (await l.graph.listMcpServers()).find((s) => s.id === str(req.params.id));
      if (!row) {
        res.status(404).json({ error: 'mcp_server_not_found' });
        return;
      }
      const { schema } = await resolveServerConfigSchema(l.graph, row);
      const secretsSet = options.mcpConfig
        ? await options.mcpConfig.secretsSet({ ...row, configSchema: schema })
        : {};
      res.json({ headers: viewHeaders(row.headers ?? {}, secretsSet) });
    } catch (err) {
      fail(res, err);
    }
  });

  router.put('/mcp-servers/:id/headers', async (req: Request, res: Response) => {
    const l = live(res);
    if (!l) return;
    try {
      const id = str(req.params.id);
      const row = (await l.graph.listMcpServers()).find((s) => s.id === id);
      if (!row) {
        res.status(404).json({ error: 'mcp_server_not_found' });
        return;
      }
      const refusal = await applyServerHeaders(l.graph, row, (req.body ?? {}).headers);
      if (refusal) {
        res.status(400).json({ error: 'invalid_mcp_headers', ...refusal });
        return;
      }
      // Header names only: a value can be a credential (ADR-0210).
      const changed = (await l.graph.listMcpServers()).find((s) => s.id === id) ?? row;
      await auditMcpServer(req, id, 'mcp_server.config_change',
        { headers: Object.keys(row.headers ?? {}) },
        { headers: Object.keys(changed.headers ?? {}) });
      await refreshMcpGrantPolicy(l.graph);
      await l.graph.bumpMcpGrantEpoch(id);
      // The live connection still carries the old headers.
      await invalidateMcpServer(id);
      await reload(l);
      const updated = (await l.graph.listMcpServers()).find((s) => s.id === id) ?? row;
      const secretsSet = options.mcpConfig ? await options.mcpConfig.secretsSet(updated) : {};
      res.json({ headers: viewHeaders(updated.headers ?? {}, secretsSet) });
    } catch (err) {
      fail(res, err);
    }
  });

  // PUT saves the schema (incl. per-field secret flags), the non-secret values,
  // and any provided secret values (secrets → Vault, never the DB row).
  router.put('/mcp-servers/:id/config', async (req: Request, res: Response) => {
    const l = live(res);
    if (!l) return;
    try {
      const id = str(req.params.id);
      const row = (await l.graph.listMcpServers()).find((s) => s.id === id);
      if (!row) {
        res.status(404).json({ error: 'mcp_server_not_found' });
        return;
      }
      const body = (req.body ?? {}) as {
        schema?: unknown;
        config?: unknown;
        secrets?: unknown;
      };
      const before = {
        fields: Object.keys(row.config ?? {}).length,
        schemaFields: row.configSchema?.length ?? 0,
      };
      const after = { ...before, secretsWritten: 0 };
      let configWritten = false;
      let schemaWritten = false;
      try {
        if (Array.isArray(body.schema)) {
          // #1912 — the posted schema keeps its labels/secret flags, but for
          // http/sse it is reconciled with the endpoint/header placeholders, so
          // a field the form still sends after its placeholder went is dropped
          // and its Vault secret deleted.
          const posted = body.schema as McpConfigField[];
          if (row.transport === 'stdio') {
            await l.graph.setMcpServerConfigSchema(id, posted as never);
            after.schemaFields = posted.length;
          } else {
            const { schema } = reconcileConfigSchema(row.endpoint, row.headers, posted);
            await l.graph.setMcpServerConfigSchema(id, schema as never);
            after.schemaFields = schema.length;
            // Against the STORED schema too: a secret field the form left out
            // must not be orphaned in the Vault.
            const kept = new Set(schema.map((f) => f.key));
            const gone = [...row.configSchema, ...posted]
              .filter((f) => f.secret && !kept.has(f.key))
              .map((f) => f.key);
            for (const key of new Set(gone)) await options.mcpConfig?.deleteSecret(id, key);
          }
          schemaWritten = true;
        }
        if (body.config && typeof body.config === 'object') {
          await l.graph.setMcpServerConfig(id, body.config as Record<string, unknown>);
          after.fields = Object.keys(body.config).length;
          configWritten = true;
        }
        if (body.secrets && typeof body.secrets === 'object' && options.mcpConfig) {
          for (const [k, v] of Object.entries(body.secrets as Record<string, unknown>)) {
            if (typeof v === 'string' && v.length > 0) {
              await options.mcpConfig.setSecret(id, k, v);
              after.secretsWritten++;
            }
          }
        }
      } finally {
        if (configWritten || schemaWritten || after.secretsWritten > 0) {
          await auditMcpServer(req, id, 'mcp_server.config_change', before,
            { ...after, configWritten, schemaWritten });
        }
      }
      // Config feeds connect-time substitution — refresh + reload so it applies.
      await refreshMcpGrantPolicy(l.graph);
      await l.graph.bumpMcpGrantEpoch(id);
      // …and drop the live connection, which still holds the OLD env/headers.
      await invalidateMcpServer(id);
      await reload(l);
      const updated = (await l.graph.listMcpServers()).find((s) => s.id === id);
      const [decorated] = await withToolVerdicts(l, [updated ?? row]);
      res.json(mcpNode(decorated ?? updated ?? row));
    } catch (err) {
      fail(res, err);
    }
  });

  // Operator ack for a high-risk MCP tool verdict (issue #454). Mirrors the
  // skill-side `/skills/:id/verdict/ack` audit-trail semantics: keyed by
  // (server, tool, verifier_version) and pinned to the verdict's content hash,
  // so neither a verifier upgrade nor a content change on re-discover lets a
  // stale ack carry forward.
  router.post(
    '/mcp-servers/:id/tools/:toolName/verdict/ack',
    async (req: Request, res: Response) => {
      const l = live(res);
      if (!l) return;
      try {
        const id = str(req.params.id);
        const toolName = str(req.params.toolName);
        const verdict = await l.graph.getMcpToolVerdict(id, toolName, CURRENT_VERIFIER_VERSION);
        if (!verdict) {
          res.status(404).json({ error: 'mcp_tool_verdict_not_found', serverId: id, toolName });
          return;
        }
        const actor = req.session?.sub || req.session?.email;
        if (!actor) {
          res.status(401).json({ error: 'unauthenticated' });
          return;
        }
        const previous = options.recordAudit
          ? await readOperatorAuditState(() => l.graph.getMcpToolVerdictAck(id, toolName, CURRENT_VERIFIER_VERSION))
          : undefined;
        const ack = await l.graph.upsertMcpToolVerdictAck(
          id,
          toolName,
          CURRENT_VERIFIER_VERSION,
          verdict.contentHash,
          actor,
        );
        await auditMcpServer(req, id, 'mcp_server.verdict_ack',
          previous === 'unknown' ? previous : { toolName, acknowledged: previous?.contentHash === verdict.contentHash },
          { toolName: ack.toolName, acknowledged: true, severity: verdict.severity });
        // An ack unblocks the (server, tool) pair. Refresh the policy (the
        // dispatch guard allows immediately), then bump the grant epoch +
        // reload so hydration re-materializes the previously-filtered tool
        // spec without a restart.
        await refreshMcpGrantPolicy(l.graph);
        await l.graph.bumpMcpGrantEpoch(id);
        await l.graph.bumpSkillBindingEpoch(id);
        await reload(l);
        res.json({
          serverId: id,
          toolName,
          severity: verdict.severity,
          riskCodes: flattenRiskCodes(verdict.riskCodes),
          acked: true,
          ackedBy: ack.ackedBy,
          ackedAt: ack.ackedAt.toISOString(),
        });
      } catch (err) {
        fail(res, err);
      }
    },
  );

  // ── plugin mcp grants (epic #459 W5, issue #458) ──────────────────────────

  /** MCP-capable plugins + their current server grants (W7 UX): one payload
   *  that drives the operator's plugin-grant surface. A plugin only appears if
   *  its manifest declares `permissions.mcp`; the servers_hint is the author's
   *  suggestion, binding stays an explicit operator action. */
  router.get('/mcp-plugin-candidates', async (_req: Request, res: Response) => {
    const l = live(res);
    if (!l) return;
    try {
      const candidates = (options.listMcpPluginCandidates?.() ?? []).filter((p) => p.mcp);
      const [grants, servers] = await Promise.all([
        l.graph.listPluginMcpGrants(),
        l.graph.listMcpServers(),
      ]);
      const grantsByPlugin = new Map<string, string[]>();
      for (const g of grants) {
        const list = grantsByPlugin.get(g.pluginId) ?? [];
        list.push(g.mcpServerId);
        grantsByPlugin.set(g.pluginId, list);
      }
      res.json({
        servers: servers.map((s) => ({ id: s.id, name: s.name, status: s.status })),
        plugins: candidates.map((p) => ({
          pluginId: p.id,
          name: p.name,
          serversHint: p.serversHint,
          grantedServerIds: grantsByPlugin.get(p.id) ?? [],
        })),
      });
    } catch (err) {
      fail(res, err);
    }
  });

  router.get('/plugin-mcp-grants', async (_req: Request, res: Response) => {
    const l = live(res);
    if (!l) return;
    try {
      const [grants, servers] = await Promise.all([
        l.graph.listPluginMcpGrants(),
        l.graph.listMcpServers(),
      ]);
      const serverById = new Map(servers.map((s) => [s.id, s]));
      res.json({
        grants: grants.map((g) => ({
          pluginId: g.pluginId,
          serverId: g.mcpServerId,
          serverName: serverById.get(g.mcpServerId)?.name ?? null,
          grantedBy: g.grantedBy,
          grantedAt: g.grantedAt.toISOString(),
        })),
      });
    } catch (err) {
      fail(res, err);
    }
  });

  /** Server-level grant (issue #458): explicit and auditable, never ambient.
   *  Per-tool safety comes from the dispatch guard, which applies to plugin
   *  calls unchanged (unscanned or unacked-risk tools are denied). */
  router.put('/plugin-mcp-grants', async (req: Request, res: Response) => {
    const l = live(res);
    if (!l) return;
    try {
      const pluginId = String(req.body?.pluginId ?? '').trim();
      const mcpServerId = String(req.body?.mcpServerId ?? '');
      if (pluginId === '' || !isUuid(mcpServerId)) {
        res.status(400).json({ error: 'invalid_grant' });
        return;
      }
      // The plugin must exist in the live catalog AND currently declare
      // permissions.mcp (codex W7 fold): otherwise a direct request could
      // create a stale grant that silently becomes effective if a plugin with
      // that id later declares MCP. Matches the candidate route's policy.
      const candidate = (options.listMcpPluginCandidates?.() ?? []).find(
        (p) => p.id === pluginId && p.mcp,
      );
      if (!candidate) {
        res.status(404).json({ error: 'plugin_not_mcp_capable', pluginId });
        return;
      }
      const server = (await l.graph.listMcpServers()).find((s) => s.id === mcpServerId);
      if (!server) {
        res.status(404).json({ error: 'mcp_server_not_found' });
        return;
      }
      const actor = req.session?.sub || req.session?.email;
      if (!actor) {
        res.status(401).json({ error: 'unauthenticated' });
        return;
      }
      // #2054 — the server becomes reachable for every agent that holds the
      // plugin; each one that would thereby reach every connected system
      // needs the confirmation, and each is audited.
      const audits = await pluginMcpGrantBroadReachGate(l, req, res, pluginId, mcpServerId);
      if (audits === undefined) return;
      const previouslyGranted = options.recordAudit
        ? await readOperatorAuditState(async () => (await l.graph.listGrantedServerIdsForPlugin(pluginId)).includes(mcpServerId))
        : 'unknown';
      await l.graph.upsertPluginMcpGrant(pluginId, mcpServerId, actor);
      await auditMcpServer(req, mcpServerId, 'mcp_server.plugin_grant_change',
        { pluginId, granted: previouslyGranted }, { pluginId, granted: true });
      for (const entry of audits) await recordBroadReachAudit(entry);
      res.json({ pluginId, serverId: mcpServerId, grantedBy: actor });
    } catch (err) {
      fail(res, err);
    }
  });

  router.delete('/plugin-mcp-grants', async (req: Request, res: Response) => {
    const l = live(res);
    if (!l) return;
    try {
      const pluginId = String(req.body?.pluginId ?? '').trim();
      const mcpServerId = String(req.body?.mcpServerId ?? '');
      if (pluginId === '' || !isUuid(mcpServerId)) {
        res.status(400).json({ error: 'invalid_grant' });
        return;
      }
      if (await l.graph.deletePluginMcpGrant(pluginId, mcpServerId)) {
        await auditMcpServer(req, mcpServerId, 'mcp_server.plugin_grant_change',
          { pluginId, granted: true }, { pluginId, granted: false });
      }
      res.status(204).end();
    } catch (err) {
      fail(res, err);
    }
  });

  // ── generic MCP OAuth (epic #459 W9) ──────────────────────────────────────
  // Tokens are keyed to the authenticated operator's identity (codex W9 fold):
  // one operator's token is never reused for another.
  //
  // W0-1 (D2): the identity the SESSION offers, with no fallback baked in. The
  // old `|| 'operator'` tail is gone — whether an unresolved identity may
  // borrow a shared one is now the server's `delegation` decision, applied by
  // `resolveMcpUserKey`, never an implicit default here.
  //
  // W4-1: `sessionIdentity` now lives in `../auth/sessionIdentity.js` (behaviour
  // unchanged) so the chat routes can produce the SAME key these routes consume.
  /** The key to act as for THIS server, or null when a `per_user` server has
   *  no resolvable identity (fail closed — never silently the operator). */
  const oauthUserKeyFor = (req: Request, server: McpServerRow): string | null =>
    resolveMcpUserKey(server, sessionIdentity(req));

  /** Auth status for a server: is it OAuth-protected, is the user connected,
   *  and (if protected) does its issuer still need a one-time manual client. */
  router.get('/mcp-servers/:id/auth-status', async (req: Request, res: Response) => {
    const l = live(res);
    if (!l) return;
    try {
      const server = (await l.graph.listMcpServers()).find((s) => s.id === str(req.params.id));
      if (!server) {
        res.status(404).json({ error: 'mcp_server_not_found' });
        return;
      }
      if (!options.mcpOAuth) {
        res.json({
          protected: false,
          connected: false,
          issuer: null,
          needsClient: false,
          brokered: false,
          acquisitionMode: 'manual',
          cimdSupported: false,
          cimdBlockedReason: null,
          delegation: server.delegation,
          identityResolved: sessionIdentity(req) !== null,
        });
        return;
      }
      // `describeAuth` fetches OAuth metadata from the endpoint (#1341 / #1342).
      const refused = await oauthEndpointRefusal(server);
      if (refused) {
        res.status(502).json({ error: 'mcp_endpoint_refused', code: 'blocked_host', message: refused });
        return;
      }
      const desc = await options.mcpOAuth.describeAuth(server);
      if (!desc.protected) {
        res.json({
          protected: false,
          connected: false,
          issuer: null,
          needsClient: false,
          brokered: false,
          acquisitionMode: 'manual',
          cimdSupported: false,
          cimdBlockedReason: null,
          delegation: server.delegation,
          identityResolved: sessionIdentity(req) !== null,
        });
        return;
      }
      // W0-1: null under `per_user` with no session identity — report it as
      // not-connected rather than probing the shared operator token.
      const userKey = oauthUserKeyFor(req, server);
      // #1923 — a stored row is not an authorization: the token may have
      // expired without a refresh token, or been refused since.
      const token =
        userKey === null
          ? { connected: false, invalid: null, storedBy: null }
          : await options.mcpOAuth.tokenState(server.id, userKey);
      const client = desc.issuer ? await l.graph.getMcpOAuthClient(desc.issuer) : undefined;
      res.json({
        protected: true,
        connected: token.connected,
        // Why a stored token no longer counts, null when it is fine or absent.
        tokenInvalid: token.invalid,
        issuer: desc.issuer,
        issuerHost: desc.issuerHost,
        // W0-1 (D2): whose authority calls to this server act under, and
        // whether this session actually has an identity to act as.
        delegation: server.delegation,
        identityResolved: userKey !== null,
        // A brokered server needs no manual client even without one stored —
        // either a Client ID Metadata Document (W2-4) or DCR acquires one at
        // connect. Only a server with neither does.
        brokered: desc.brokered,
        // W2-4 — which acquisition mode this issuer is on, so the UI can badge
        // CIMD, explain a CIMD-capable-but-unreachable install, and make clear
        // the manual client remains the Entra ID / Okta path.
        acquisitionMode: desc.acquisitionMode,
        cimdSupported: desc.cimdSupported,
        cimdBlockedReason: desc.cimdBlockedReason,
        needsClient: !desc.brokered && desc.issuer !== null && client === undefined,
        // Issuer and acquisition mode above are placeholders while this is set.
        discoveryUnavailable: desc.discoveryUnavailable === true,
        // #1924 — the metadata is unusable, and why.
        ...(desc.discoveryError ? { discoveryError: desc.discoveryError } : {}),
        // #1933 — under `service` every caller shares one authorization; the
        // UI must not call it "yours".
        sharedAuthorization: server.delegation === 'service',
        // #2308 — under `service`, whose authorization every caller shares.
        ...(server.delegation === 'service' && token.storedBy
          ? {
              sharedAuthorizationStoredBy: {
                email: token.storedBy.email,
                at: token.storedBy.at.toISOString(),
              },
            }
          : {}),
        redirectUri: options.mcpOAuth.redirectUri,
      });
    } catch (err) {
      fail(res, err);
    }
  });

  /** Start the OAuth flow — returns the authorize URL to open. */
  router.post('/mcp-servers/:id/authorize', async (req: Request, res: Response) => {
    const l = live(res);
    if (!l) return;
    try {
      if (!options.mcpOAuth) {
        res.status(501).json({ error: 'mcp_oauth_unavailable' });
        return;
      }
      const server = (await l.graph.listMcpServers()).find((s) => s.id === str(req.params.id));
      if (!server) {
        res.status(404).json({ error: 'mcp_server_not_found' });
        return;
      }
      // W0-1 (D2): authorizing under a borrowed identity is exactly the
      // confused deputy — a `per_user` server with no session identity has
      // nobody to store the token for, so refuse before starting the flow.
      const userKey = oauthUserKeyFor(req, server);
      if (userKey === null) {
        res.status(403).json({ error: 'delegation_identity_unresolved' });
        return;
      }
      // `beginAuthorization` (and `issuerFor` below) fetch OAuth metadata from
      // the endpoint (#1341 / #1342).
      const refused = await oauthEndpointRefusal(server);
      if (refused) {
        res.status(502).json({ error: 'mcp_endpoint_refused', code: 'blocked_host', message: refused });
        return;
      }
      try {
        const { authorizeUrl } = await options.mcpOAuth.beginAuthorization(server, userKey, auditActorFromRequest(req));
        res.json({ authorizeUrl });
      } catch (err) {
        // Issuer without DCR needs a one-time manual client first.
        if (err instanceof Error && err.name === 'McpOAuthNeedsClientError') {
          const issuer = await options.mcpOAuth.issuerFor(server);
          res.status(409).json({ error: 'needs_oauth_client', issuer });
          return;
        }
        if (err instanceof McpAuthDiscoveryError && err.code === DISCOVERY_UNAVAILABLE) {
          res.status(503).json({ error: 'mcp_auth_discovery_unavailable', message: err.message });
          return;
        }
        // #1924 — a provider configuration that cannot be used is the
        // server's problem, not an internal error.
        if (err instanceof McpAuthDiscoveryError) {
          res.status(422).json({ error: 'mcp_oauth_discovery_failed', code: err.code, message: err.message });
          return;
        }
        throw err;
      }
    } catch (err) {
      fail(res, err);
    }
  });

  /** Register a one-time OAuth client for an issuer that lacks DCR. */
  router.put('/mcp-oauth-clients', async (req: Request, res: Response) => {
    const l = live(res);
    if (!l) return;
    try {
      if (!options.mcpOAuth) {
        res.status(501).json({ error: 'mcp_oauth_unavailable' });
        return;
      }
      const issuer = String(req.body?.issuer ?? '').trim();
      const clientId = String(req.body?.clientId ?? '').trim();
      const clientSecret =
        typeof req.body?.clientSecret === 'string' && req.body.clientSecret !== ''
          ? req.body.clientSecret
          : null;
      if (!/^https?:\/\//.test(issuer) || clientId === '') {
        res.status(400).json({ error: 'invalid_oauth_client' });
        return;
      }
      const previous = options.recordAudit
        ? await readOperatorAuditState(() => l.graph.getMcpOAuthClient(issuer))
        : undefined;
      await options.mcpOAuth.setManualClient(issuer, clientId, clientSecret);
      const issuerHost = URL.canParse(issuer) ? new URL(issuer).hostname : null;
      await auditMutation(req, {
        action: 'mcp_server.oauth_client_change',
        target: 'mcp-oauth-client',
        before: previous === 'unknown' ? previous : previous ? { issuerHost, hasSecret: Boolean(previous.clientSecretRef) } : null,
        after: {
          issuerHost,
          hasSecret: Boolean(clientSecret),
          clientChanged: previous === 'unknown' ? null : previous?.clientId !== clientId,
        },
      });
      res.json({ issuer, clientId });
    } catch (err) {
      fail(res, err);
    }
  });

  /** Disconnect: revoke this user's grant at the provider where it offers that,
   *  and drop the stored token. Answers with what the provider did, so the UI
   *  can say when access is still live there (#1925). */
  router.delete('/mcp-servers/:id/token', async (req: Request, res: Response) => {
    const l = live(res);
    if (!l) return;
    try {
      const server = (await l.graph.listMcpServers()).find((s) => s.id === str(req.params.id));
      if (!server) {
        res.status(404).json({ error: 'mcp_server_not_found' });
        return;
      }
      // W0-1: only ever delete the token this caller actually owns. With the
      // old shared fallback an identity-less session could disconnect the
      // operator's token.
      const userKey = oauthUserKeyFor(req, server);
      if (userKey === null) {
        res.status(403).json({ error: 'delegation_identity_unresolved' });
        return;
      }
      let revocation: McpRevocationOutcome = 'not_connected';
      if (options.mcpOAuth) {
        // Revocation fetches OAuth metadata from the endpoint (#1341 / #1342).
        // A refused host is not contacted; the token is removed all the same.
        const revoke = (await oauthEndpointRefusal(server)) === null;
        revocation = await options.mcpOAuth.disconnect(server, userKey, { revoke });
        if (revocation !== 'not_connected') {
          await recordOAuthDisconnect(req, server, {
            identity: userKey,
            cause: 'disconnect',
            revocation,
          });
        }
      } else {
        await l.graph.deleteMcpOAuthToken(server.id, userKey);
      }
      // The removed token is still attached to a pooled connection; without
      // this, "Disconnect" leaves an authorized session serving calls.
      await invalidateMcpServer(server.id);
      res.json({ revocation });
    } catch (err) {
      fail(res, err);
    }
  });

  /** Set a server's delegation mode (W0-1, D2). `per_user` requires each
   *  caller to have its own identity; `service` is the explicit opt-in to one
   *  shared identity. Migration 0031 grandfathers already-connected servers
   *  into `service`, so this is how an operator moves one to `per_user`. */
  router.put('/mcp-servers/:id/delegation', async (req: Request, res: Response) => {
    const l = live(res);
    if (!l) return;
    try {
      const id = str(req.params.id);
      // #1933 — a malformed id names no server (ADR-0038).
      if (!isUuid(id)) {
        res.status(404).json({ error: 'mcp_server_not_found' });
        return;
      }
      const delegation = parseDelegation(req.body?.delegation);
      if (delegation === null) {
        res.status(400).json({ error: 'invalid_delegation' });
        return;
      }
      const before = (await l.graph.listMcpServers()).find((s) => s.id === id);
      if (!before) {
        res.status(404).json({ error: 'mcp_server_not_found' });
        return;
      }
      // #1933 — `service` makes every chat, routine and workflow that calls
      // this server act under one shared authorization. The caller confirms
      // it knowingly (the UI asks first).
      if (delegation === 'service' && before.delegation !== 'service' && req.body?.confirm !== true) {
        res.status(409).json({
          error: 'delegation_confirmation_required',
          affects: ['chats', 'routines', 'workflows'],
        });
        return;
      }
      const from = before.delegation;
      const updated = await l.graph.setMcpServerDelegation(id, delegation);
      if (!updated) {
        res.status(404).json({ error: 'mcp_server_not_found' });
        return;
      }
      if (from !== updated.delegation) {
        await recordDelegationChange(req, { ...before, delegation: from }, updated.delegation);
      }
      res.json({ id: updated.id, delegation: updated.delegation });
    } catch (err) {
      fail(res, err);
    }
  });

  /** OAuth callback: exchange the code, store the token, show a done page.
   *  Hit by the starter's own browser redirect. `state` only finds the flow;
   *  the completing SESSION must map to the user who started it (#1908,
   *  ADR-0175). The path is public (no 401 before the handler), so the session
   *  is attached best-effort by `attachOptionalSession` in index.ts.
   *  Successful token writes are audited with the initiator from the flow. */
  router.get('/mcp-oauth/callback', async (req: Request, res: Response) => {
    const l = live(res);
    if (!l) return;
    // #1959 — localized; the detail (provider error text) is escaped (codex
    // W9 fold: reflected XSS on an auth-gated admin origin otherwise).
    const locale = mcpOAuthCallbackLocale(req);
    const donePage = (ok: boolean, message: McpOAuthCallbackMessage, detail?: string): string =>
      mcpOAuthCallbackPage(locale, ok, message, detail);
    try {
      if (!options.mcpOAuth) {
        res.status(501).send(donePage(false, 'notConfigured'));
        return;
      }
      const code = typeof req.query['code'] === 'string' ? req.query['code'] : '';
      const state = typeof req.query['state'] === 'string' ? req.query['state'] : '';
      const providerError = typeof req.query['error'] === 'string' ? req.query['error'] : '';
      // RFC 9207 issuer identifier (W0-1, D1). `state` proves the response
      // belongs to a flow we started; it does NOT prove which authorization
      // server minted the code. A repeated `iss` (Express gives an array) is
      // itself a tampering signal — treat it as a mismatch, not a "pick one".
      const rawIss = req.query['iss'];
      if (rawIss !== undefined && typeof rawIss !== 'string') {
        res.status(400).send(donePage(false, 'malformedIssuer'));
        return;
      }
      const iss = typeof rawIss === 'string' ? rawIss : null;
      // #2312 / ADR-0301 — a flow a directory person started with their Teams
      // SSO token is not exchanged here: the page returns the code to the
      // Teams authentication window, which completes it with the same
      // person's SSO token. The flow stays pending until then.
      if (state !== '' && (await options.mcpOAuth.flowCompletion?.(state)) === 'teams-sso') {
        // Bounded before it is reflected into the page (the completion caps it too).
        if (state.length > 4096 || code.length > 4096 || (iss?.length ?? 0) > 4096 || providerError.length > 512) {
          res.status(400).send(donePage(false, 'missingCodeOrState'));
          return;
        }
        const page = mcpOAuthTeamsHandBackPage(locale, { state, code, iss, error: providerError || null });
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Referrer-Policy', 'no-referrer');
        res.setHeader('Content-Security-Policy', page.csp);
        res.status(200).send(page.html);
        return;
      }
      if (providerError) {
        res.status(400).send(donePage(false, 'providerError', providerError));
        return;
      }
      if (code === '' || state === '') {
        res.status(400).send(donePage(false, 'missingCodeOrState'));
        return;
      }
      // The service validates `iss` against the flow-bound issuer BEFORE
      // exchanging the code, so a rejected callback stores nothing.
      const completingUserKeyFor = async (flow: {
        serverId: string;
        userKey: string;
      }): Promise<string | null> => {
        if (!req.session) return options.mcpOAuthSessionlessCallback === true ? flow.userKey : null;
        const server = (await l.graph.listMcpServers()).find((s) => s.id === flow.serverId);
        return server ? oauthUserKeyFor(req, server) : null;
      };
      const authorization = await options.mcpOAuth.completeAuthorization(state, code, iss, completingUserKeyFor);
      await recordBroadReachAudit({
        actor: authorization.actor ?? {},
        action: 'mcp_server.oauth_connect',
        target: 'mcp-server:' + authorization.serverId,
        after: { authorized: true },
      });
      res.status(200).send(donePage(true, 'connected'));
    } catch (err) {
      if (err instanceof Error && err.name === 'McpOAuthCompleterMismatchError') {
        res
          .status(403)
          .send(
            donePage(false, 'completerMismatch'),
          );
        return;
      }
      // Never echo the raw error here: it can carry the code or the PKCE
      // verifier (D5). The issuer-mismatch case gets an explicit message.
      if (err instanceof Error && err.name === 'McpOAuthIssuerMismatchError') {
        res
          .status(400)
          .send(
            donePage(false, 'issuerMismatch'),
          );
        return;
      }
      res.status(400).send(donePage(false, 'failed', redactSecrets(msg(err))));
    }
  });

  // ── orchestrator MCP grants from the Control Center (epic #459 W8) ────────
  // The missing "make it usable" step: registering + scanning a server only
  // makes its tools available; they still have to be GRANTED to the
  // orchestrator that handles a chat. This is the same grant the Builder
  // canvas creates (same fail-closed gate), reachable without the canvas.

  router.get('/mcp-orchestrators', async (_req: Request, res: Response) => {
    const l = live(res);
    if (!l) return;
    try {
      const agents = await l.config.listAgents();
      res.json({ orchestrators: agents.map((a) => ({ id: a.id, slug: a.slug, name: a.name })) });
    } catch (err) {
      fail(res, err);
    }
  });

  /** Grant one server tool to an orchestrator (top-level agent), or — with
   *  `toolNames: string[]` — replace the agent's whole tool allowlist for that
   *  server (issue #862). The allowlist IS the set of `agent_tool_grants` rows
   *  for the (agent, server) pair; there is no separate allowlist storage.
   *  Every tool that would be granted runs the same fail-closed verdict gate
   *  as the canvas BEFORE any row is written; one rejection aborts the whole
   *  edit. Then reloads so the orchestrator picks the change up on its next
   *  turn.
   *
   *  `delegation` (optional, 'service' | 'per_user') sets the SERVER's
   *  delegation mode at assignment time. Delegation lives per server
   *  (`mcp_servers.delegation`, resolved at dispatch by `resolveMcpUserKey`) —
   *  a true per-assignment mode would need a schema migration, so the response
   *  reports the actual scope via `delegationScope: 'server'`. */
  router.put('/mcp-grants', async (req: Request, res: Response) => {
    const l = live(res);
    if (!l) return;
    try {
      const agentSlug = String(req.body?.agentSlug ?? '').trim();
      const mcpServerId = String(req.body?.mcpServerId ?? '');
      const singleRef = String(req.body?.toolName ?? '');
      const listRefs: unknown = req.body?.toolNames;
      const hasSingle = singleRef !== '';
      const hasList = Array.isArray(listRefs);
      // Exactly one mode: the historical single additive grant, or the
      // allowlist replace. Neither (or both) is a malformed request.
      if (agentSlug === '' || !isUuid(mcpServerId) || hasSingle === hasList) {
        res.status(400).json({ error: 'invalid_grant' });
        return;
      }
      if (hasList && listRefs.some((t) => typeof t !== 'string' || t === '')) {
        res.status(400).json({ error: 'invalid_grant' });
        return;
      }
      const rawDelegation: unknown = req.body?.delegation;
      const delegation = rawDelegation === undefined ? undefined : parseDelegation(rawDelegation);
      if (delegation === null) {
        res.status(400).json({ error: 'invalid_delegation' });
        return;
      }
      const agent = (await l.config.listAgents()).find((a) => a.slug === agentSlug);
      if (!agent) {
        res.status(404).json({ error: 'orchestrator_not_found', agentSlug });
        return;
      }
      assertArchetypeAllows(agent, 'tool_grant');
      const server = (await l.graph.listMcpServers()).find((s) => s.id === mcpServerId);
      if (!server) {
        res.status(404).json({ error: 'mcp_server_not_found' });
        return;
      }
      // #1933 — same rule as PUT /mcp-servers/:id/delegation: switching to a
      // shared service identity is confirmed, before anything is written.
      if (
        delegation === 'service' &&
        server.delegation !== 'service' &&
        req.body?.confirm !== true
      ) {
        res.status(409).json({
          error: 'delegation_confirmation_required',
          affects: ['chats', 'routines', 'workflows'],
        });
        return;
      }
      // Normalize first, gate later. `mcpToolNameFromRef` strips an optional
      // '<serverName>:' prefix — the same normalization `assertMcpToolAllowed`
      // applies — so the diff below compares names, never raw refs.
      const desiredRefs = hasSingle ? [singleRef] : (listRefs as string[]);
      const desired = desiredRefs.map((ref) => mcpToolNameFromRef(ref, server.name));
      const currentGrants = (await l.graph.listAllToolGrants()).filter(
        (g) =>
          g.toolKind === 'mcp' &&
          g.mcpServerId === mcpServerId &&
          g.agentId === agent.id &&
          g.subAgentId === null,
      );
      // The unique index (0014) keys on the RAW tool_ref, so two persisted
      // rows (e.g. 'search' and 'odoo-mcp:search') can normalize to the SAME
      // tool name. A revoke must delete EVERY row behind the name — the map
      // therefore holds id LISTS, not single ids.
      const grantIdsByTool = new Map<string, string[]>();
      for (const g of currentGrants) {
        const name = mcpToolNameFromRef(g.toolRef, server.name);
        const ids = grantIdsByTool.get(name);
        if (ids) ids.push(g.id);
        else grantIdsByTool.set(name, [g.id]);
      }
      const diff = diffMcpToolAllowlist([...grantIdsByTool.keys()], desired);
      // Single-grant mode stays additive (historical contract); only the
      // allowlist mode revokes what fell off the list.
      const toRevoke = hasList ? diff.toRevoke : [];
      // Gate only what would be WRITTEN (`diff.toGrant`). Already-granted
      // rows passed the gate at creation, and a re-discover can leave one of
      // them "granted but not currently callable" (stale ack) — the dispatch
      // guard in mcpGrantPolicy blocks such a tool at call time regardless,
      // and refusing an unrelated clean edit because of it would jam the
      // editor exactly when the operator needs it. One gate rejection still
      // aborts the whole edit BEFORE any write.
      for (const toolName of diff.toGrant) {
        await assertMcpToolAllowed(l, mcpServerId, toolName);
      }
      // #1948 — two tools whose native names collide (`a.b` / `a_b`) cannot
      // both be granted: the second would be silently dropped at hydration.
      assertNoNativeNameCollision(server.name, diff.toGrant, [...diff.unchanged, ...diff.toGrant]);
      const broadReachAudit = await mcpGrantBroadReachGate(
        l,
        req,
        res,
        agent,
        diff.toGrant.map((toolName) => ({ mcpServerId, toolName })),
      );
      if (broadReachAudit === undefined) return;
      const revokeIds = toRevoke.flatMap(
        (toolName) => grantIdsByTool.get(toolName) ?? [],
      );
      if (diff.toGrant.length > 0 || revokeIds.length > 0) {
        // One store-level transaction for the whole edit: a partial failure
        // rolls back, so `granted`/`revoked` in the response always describe
        // what actually persisted.
        await l.graph.applyMcpToolAllowlist({
          agentId: agent.id,
          mcpServerId,
          grantRefs: diff.toGrant,
          revokeIds,
        });
        const remaining = [...grantIdsByTool.keys()].filter((tool) => !toRevoke.includes(tool));
        await auditMcpServer(req, mcpServerId, 'mcp_server.agent_grant_change',
          { agentId: agent.id, tools: [...grantIdsByTool.keys()].sort() },
          { agentId: agent.id, tools: [...remaining, ...diff.toGrant].sort() });
        await recordBroadReachAudit(broadReachAudit);
      }
      if (delegation !== undefined && delegation !== server.delegation) {
        await l.graph.setMcpServerDelegation(mcpServerId, delegation);
        await recordDelegationChange(req, server, delegation);
      }
      if (diff.toGrant.length > 0 || toRevoke.length > 0) {
        // Same recipe as server status/ack changes: policy refresh + epoch
        // bump so the reload below actually rebuilds the agents whose MCP
        // tool surface changed.
        await refreshMcpGrantPolicy(l.graph);
        await l.graph.bumpMcpGrantEpoch(mcpServerId);
      }
      await reload(l);
      res.json({
        agentSlug,
        mcpServerId,
        ...(hasSingle
          ? { toolName: desired[0], granted: true }
          : {
              toolNames: [...diff.unchanged, ...diff.toGrant].sort(),
              granted: diff.toGrant,
              revoked: toRevoke,
            }),
        delegation: delegation ?? server.delegation,
        delegationScope: 'server',
      });
    } catch (err) {
      fail(res, err);
    }
  });

  router.delete('/mcp-grants/:grantId', async (req: Request, res: Response) => {
    const l = live(res);
    if (!l) return;
    try {
      const grantId = str(req.params.grantId);
      if (!isUuid(grantId)) {
        res.status(400).json({ error: 'invalid_grant_id' });
        return;
      }
      // Scope guard (codex W8 fold): this MCP endpoint only deletes MCP tool
      // grants — never a native grant or an unrelated row, even if the caller
      // knows its id. Verify the row exists and is toolKind='mcp' first.
      const grant = (await l.graph.listAllToolGrants()).find((g) => g.id === grantId);
      if (!grant) {
        res.status(404).json({ error: 'grant_not_found' });
        return;
      }
      if (grant.toolKind !== 'mcp') {
        res.status(400).json({ error: 'not_an_mcp_grant' });
        return;
      }
      await l.graph.deleteToolGrant(grantId);
      await auditMcpServer(req, grant.mcpServerId ?? 'unknown', 'mcp_server.agent_grant_change',
        mcpGrantAuditView(grant), null);
      if (grant.mcpServerId) {
        // A revoke changes the holder's tool surface: refresh the dispatch
        // policy and bump the server's grant epoch so the reload rebuilds the
        // affected agents (a bare reload can miss config-only deltas).
        await refreshMcpGrantPolicy(l.graph);
        await l.graph.bumpMcpGrantEpoch(grant.mcpServerId);
      }
      await reload(l);
      res.status(204).end();
    } catch (err) {
      fail(res, err);
    }
  });

  // ── skill capability bindings (epic #459 W4, issue #456) ──────────────────
  router.get('/skills/:id/tool-bindings', async (req: Request, res: Response) => {
    const l = live(res);
    if (!l) return;
    try {
      const id = str(req.params.id);
      if (!isUuid(id)) {
        res.status(404).json({ error: 'skill_not_found', id });
        return;
      }
      const skill = await l.graph.getSkill(id);
      if (!skill) {
        res.status(404).json({ error: 'skill_not_found', id });
        return;
      }
      const contracts = parseRequiresTools(skill.frontmatter);
      const [bindings, servers] = await Promise.all([
        l.graph.listAllSkillToolBindings(),
        l.graph.listMcpServers(),
      ]);
      const serverById = new Map(servers.map((s) => [s.id, s]));
      const bindingByContract = new Map(
        bindings.filter((b) => b.skillId === id).map((b) => [b.contract, b]),
      );
      res.json({
        contracts: contracts.map((c) => {
          const binding = bindingByContract.get(c.contract);
          return {
            contract: c.contract,
            description: c.description ?? null,
            binding: binding
              ? {
                  mcpServerId: binding.mcpServerId,
                  serverName: serverById.get(binding.mcpServerId)?.name ?? null,
                  toolName: binding.toolName,
                  boundBy: binding.boundBy,
                  boundAt: binding.boundAt.toISOString(),
                }
              : null,
          };
        }),
      });
    } catch (err) {
      fail(res, err);
    }
  });

  /** Bind-time gate (issue #456): binding is the point where trust is
   *  applied — same fail-closed verdict rules as tool grants. The registry
   *  graph signature includes bindings, so the reload rebuilds every agent
   *  using this skill. */
  router.put(
    '/skills/:id/tool-bindings/:contract',
    async (req: Request, res: Response) => {
      const l = live(res);
      if (!l) return;
      try {
        const id = str(req.params.id);
        const contract = str(req.params.contract);
        if (!isUuid(id)) {
          res.status(404).json({ error: 'skill_not_found', id });
          return;
        }
        const skill = await l.graph.getSkill(id);
        if (!skill) {
          res.status(404).json({ error: 'skill_not_found', id });
          return;
        }
        if (!parseRequiresTools(skill.frontmatter).some((c) => c.contract === contract)) {
          res.status(404).json({ error: 'contract_not_declared', contract });
          return;
        }
        const actor = req.session?.sub || req.session?.email;
        if (!actor) {
          res.status(401).json({ error: 'unauthenticated' });
          return;
        }
        const mcpServerId = String(req.body?.mcpServerId ?? '');
        const toolRef = String(req.body?.toolName ?? '');
        if (!isUuid(mcpServerId) || toolRef === '') {
          res.status(400).json({ error: 'invalid_binding' });
          return;
        }
        const toolName = await assertMcpToolAllowed(l, mcpServerId, toolRef);
        const previous = options.recordAudit
          ? await readOperatorAuditState(async () => (await l.graph.listAllSkillToolBindings()).find((row) => row.skillId === id && row.contract === contract))
          : undefined;
        await l.graph.upsertSkillToolBinding({
          skillId: id,
          contract,
          mcpServerId,
          toolName,
          boundBy: actor,
        });
        await auditMcpServer(req, mcpServerId, 'mcp_server.skill_binding_change',
          previous === 'unknown' ? previous : previous ? { skillId: id, contract, mcpServerId: previous.mcpServerId, toolName: previous.toolName } : null,
          { skillId: id, contract, mcpServerId, toolName });
        await reload(l);
        res.json({ skillId: id, contract, mcpServerId, toolName, boundBy: actor });
      } catch (err) {
        fail(res, err);
      }
    },
  );

  router.delete(
    '/skills/:id/tool-bindings/:contract',
    async (req: Request, res: Response) => {
      const l = live(res);
      if (!l) return;
      try {
        const skillId = str(req.params.id);
        const contract = str(req.params.contract);
        const previous = options.recordAudit
          ? await readOperatorAuditState(async () => (await l.graph.listAllSkillToolBindings()).find((row) => row.skillId === skillId && row.contract === contract))
          : undefined;
        await l.graph.deleteSkillToolBinding(skillId, contract);
        if (previous === 'unknown') {
          await auditMutation(req, {
            action: 'mcp_server.skill_binding_change', target: 'skill:' + skillId,
            before: previous, after: { contract, bound: false },
          });
        } else if (previous) {
          await auditMcpServer(req, previous.mcpServerId, 'mcp_server.skill_binding_change',
            { skillId, contract, toolName: previous.toolName }, null);
        }
        await reload(l);
        res.status(204).end();
      } catch (err) {
        fail(res, err);
      }
    },
  );

  // ── mcp marketplace (epic #459 W3, issue #455) ────────────────────────────
  router.get('/mcp-registries', async (_req: Request, res: Response) => {
    const l = live(res);
    if (!l) return;
    try {
      const registries = await l.graph.listMcpRegistries();
      res.json({
        registries: await Promise.all(
          registries.map(async (r) => ({
            id: r.id,
            name: r.name,
            url: r.url,
            authKind: r.authKind,
            // presence only — the token value itself never leaves the vault
            hasToken:
              r.authKind === 'bearer' && options.mcpRegistrySecrets
                ? (await options.mcpRegistrySecrets.getToken(r.id)) != null
                : false,
          })),
        ),
      });
    } catch (err) {
      fail(res, err);
    }
  });

  router.post('/mcp-registries', async (req: Request, res: Response) => {
    const l = live(res);
    if (!l) return;
    try {
      const b = req.body ?? {};
      const checkedName = checkMcpName(b.name, 'registry');
      if (typeof checkedName !== 'string') {
        sendRefusal(res, checkedName);
        return;
      }
      const name = checkedName;
      const url = String(b.url ?? '').trim();
      if (!isHttpRegistryUrl(url)) {
        res.status(400).json({
          error: 'invalid_registry',
          code: 'url_invalid',
          message: 'the registry URL must be an http:// or https:// URL',
        });
        return;
      }
      // Issue #1341 — the catalog fetch refuses link-local/metadata hosts
      // anyway; refusing at save time keeps such a registry from being stored
      // and failing only once the operator selects it.
      const refusal = await checkOperatorOutboundUrl(url);
      if (refusal?.code === 'blocked_host') {
        res.status(400).json({
          error: 'invalid_registry',
          code: 'blocked_host',
          message: refusal.message,
        });
        return;
      }
      const authKind = b.authKind === 'bearer' ? 'bearer' : 'none';
      const token =
        authKind === 'bearer' && typeof b.token === 'string' && b.token !== '' ? b.token : null;
      const row = await l.graph.createMcpRegistry({ name, url, authKind });
      await auditMutation(req, {
        action: 'mcp_server.registry_create',
        target: 'mcp-registry:' + row.id,
        after: { name: row.name, authKind: row.authKind },
      });
      // Secret-at-rest: the bearer token goes to the Vault, never the DB row.
      if (token && options.mcpRegistrySecrets) {
        await options.mcpRegistrySecrets.setToken(row.id, token);
      }
      res.json({
        id: row.id,
        name: row.name,
        url: row.url,
        authKind: row.authKind,
        hasToken: token !== null,
      });
    } catch (err) {
      if (isUniqueViolation(err)) {
        res.status(409).json({
          error: 'invalid_registry',
          code: 'name_taken',
          message: 'a registry with this name already exists',
        });
        return;
      }
      fail(res, err);
    }
  });

  router.delete('/mcp-registries/:id', async (req: Request, res: Response) => {
    const l = live(res);
    if (!l) return;
    try {
      const registryId = str(req.params.id);
      const previous = options.recordAudit
        ? await readOperatorAuditState(async () => (await l.graph.listMcpRegistries()).find((row) => row.id === registryId))
        : undefined;
      await l.graph.deleteMcpRegistry(registryId);
      if (previous) {
        await auditMutation(req, {
          action: 'mcp_server.registry_delete',
          target: 'mcp-registry:' + registryId,
          before: previous === 'unknown' ? previous : { name: previous.name, authKind: previous.authKind },
        });
      }
      await options.mcpRegistrySecrets?.deleteToken(registryId);
      mcpRegistryClient.invalidate(registryId);
      res.status(204).end();
    } catch (err) {
      fail(res, err);
    }
  });

  /** Server-side catalog proxy: registry tokens never reach the browser. */
  router.get('/mcp-registries/:id/catalog', async (req: Request, res: Response) => {
    const l = live(res);
    if (!l) return;
    try {
      const registry = (await l.graph.listMcpRegistries()).find(
        (r) => r.id === str(req.params.id),
      );
      if (!registry) {
        res.status(404).json({ error: 'mcp_registry_not_found' });
        return;
      }
      const q = typeof req.query['q'] === 'string' ? req.query['q'] : '';
      // `refresh=1` is the operator explicitly asking to re-dial: it drops both
      // the 5-minute success cache and the short "recently unreachable" note,
      // so Retry and Refresh in the UI actually hit the registry instead of
      // being answered from either cache.
      if (req.query['refresh'] === '1') mcpRegistryClient.invalidate(registry.id);
      const { entries, scope } = await mcpRegistryClient.search(
        await toRegistryConfig(registry),
        q,
      );
      // `scope` travels to the UI: a 'cached-page' result is a substring filter
      // over the browse page, not the registry's own ranking of the whole
      // catalog, and the operator has to be told so before concluding that a
      // server they expected simply is not there.
      res.json({ entries, scope });
    } catch (err) {
      if (err instanceof McpRegistryError) {
        res.status(502).json({ error: 'mcp_registry_unreachable', code: err.code, message: err.message });
        return;
      }
      fail(res, err);
    }
  });

  /** Gated import (issue #455 Phase 2): resolves the catalog entry
   *  server-side and creates the row DISABLED with full provenance — the
   *  operator then runs Discover (scan gate) and enables explicitly. */
  router.post('/mcp-servers/from-registry', async (req: Request, res: Response) => {
    const l = live(res);
    if (!l) return;
    try {
      const b = req.body ?? {};
      const registryId = String(b.registryId ?? '');
      const catalogEntryId = String(b.catalogEntryId ?? '');
      const registry = (await l.graph.listMcpRegistries()).find((r) => r.id === registryId);
      if (!registry) {
        res.status(404).json({ error: 'mcp_registry_not_found' });
        return;
      }
      const entry = await mcpRegistryClient.resolve(await toRegistryConfig(registry), catalogEntryId);
      if (!entry.transport || !entry.endpoint) {
        res.status(422).json({ error: 'mcp_catalog_entry_not_importable', id: entry.id });
        return;
      }
      if (entry.transport === 'stdio' && !mcpStdioEnabled) {
        res.status(400).json({
          error: 'mcp_stdio_disabled',
          code: 'stdio_disabled',
          message: MCP_STDIO_DISABLED_MESSAGE,
        });
        return;
      }
      const row = await l.graph.createMcpServer({
        name: entry.name,
        transport: entry.transport,
        endpoint: entry.endpoint,
        status: 'disabled',
        source: 'marketplace',
        registryId,
        license: entry.license,
        author: entry.author,
        sourceUrl: entry.sourceUrl,
        configSchema: entry.configSchema ?? [],
      });
      if (row.transport === 'stdio') await recordStdioServerSaved(req, row, 'marketplace');
      else await auditMcpServer(req, row.id, 'mcp_server.create', null, mcpServerAuditView(row));
      res.json(mcpNode(row));
    } catch (err) {
      if (err instanceof McpRegistryError) {
        const status = err.code === 'catalog_entry_not_found' ? 404 : 502;
        res.status(status).json({ error: err.code, message: err.message });
        return;
      }
      if (isUniqueViolation(err)) {
        res.status(409).json({
          error: 'mcp_server_exists',
          code: 'name_taken',
          message: 'an MCP server with this name already exists',
        });
        return;
      }
      fail(res, err);
    }
  });

  // ── mcp control center v2 (epic #459 W6, issue #463) ──────────────────────

  /** Test-call sandbox: execute one discovered tool directly, for operator
   *  debugging without starting an agent conversation. Runs through the
   *  router's guarded + audited McpManager, so scan-policy denials apply and
   *  every sandbox call lands in the audit log (as unattributed). */
  router.post(
    '/mcp-servers/:id/tools/:toolName/test-call',
    async (req: Request, res: Response) => {
      const l = live(res);
      if (!l) return;
      try {
        const id = str(req.params.id);
        const toolName = str(req.params.toolName);
        const server = (await l.graph.listMcpServers()).find((s) => s.id === id);
        if (!server) {
          res.status(404).json({ error: 'mcp_server_not_found' });
          return;
        }
        if (server.status === 'disabled') {
          res.status(409).json({ error: 'mcp_server_disabled' });
          return;
        }
        const args =
          req.body?.args && typeof req.body.args === 'object'
            ? (req.body.args as Record<string, unknown>)
            : {};
        const startedAt = Date.now();
        // #1944 — `ok` is the call's outcome, not a reading of its text: a
        // delivered result whose text starts with "Error:" is still a result.
        const outcome = await mcp.callToolResult(toMcpConfig(server), toolName, args);
        res.json({
          serverId: id,
          toolName,
          result: outcome.text,
          ok: outcome.status === 'ok',
          status: outcome.status,
          durationMs: Date.now() - startedAt,
        });
      } catch (err) {
        fail(res, err);
      }
    },
  );

  /** Bulk re-discover + re-scan of every enabled server (#455 Phase 3). */
  router.post('/mcp-servers/rescan-all', async (req: Request, res: Response) => {
    const l = live(res);
    if (!l) return;
    try {
      const config = options.mcpConfig;
      const result = await rescanAllMcpServers(
        l.graph,
        mcp,
        (m) => console.log(m),
        config ? { secretsFor: (s) => config.secretValuesFor(s) } : {},
      );
      await auditMutation(req, {
        action: 'mcp_server.rescan_all',
        target: 'mcp-server:all',
        after: {
          scannedServers: result.scannedServers,
          scannedTools: result.scannedTools,
          failedServers: result.failures.map(({ serverId }) => serverId),
        },
      });
      await reload(l);
      res.json(result);
    } catch (err) {
      fail(res, err);
    }
  });

  // ── mcp audit log + grant matrix (epic #459 W2, issues #461/#462) ─────────
  router.get('/mcp-call-log', async (req: Request, res: Response) => {
    const l = live(res);
    if (!l) return;
    try {
      const limitRaw = Number(req.query['limit']);
      const serverIdRaw =
        typeof req.query['serverId'] === 'string' && req.query['serverId'] !== ''
          ? req.query['serverId']
          : undefined;
      const beforeIdRaw =
        typeof req.query['beforeId'] === 'string' && req.query['beforeId'] !== ''
          ? req.query['beforeId']
          : undefined;
      if (serverIdRaw !== undefined && !isUuid(serverIdRaw)) {
        res.status(400).json({ error: 'invalid_server_id' });
        return;
      }
      if (beforeIdRaw !== undefined && !/^\d+$/.test(beforeIdRaw)) {
        res.status(400).json({ error: 'invalid_before_id' });
        return;
      }
      const serverId = serverIdRaw;
      const beforeId = beforeIdRaw;
      const entries = await l.graph.listMcpCallLog({
        ...(Number.isFinite(limitRaw) ? { limit: limitRaw } : {}),
        ...(serverId ? { serverId } : {}),
        ...(beforeId ? { beforeId } : {}),
      });
      res.json({
        entries: entries.map((e) => ({ ...e, calledAt: e.calledAt.toISOString() })),
      });
    } catch (err) {
      fail(res, err);
    }
  });

  /** Read-only grant matrix (issue #461): every persisted MCP grant with its
   *  holder (agent or sub-agent), server, normalized tool name, and current
   *  verdict/ack/blocked state — "granted but not callable" is visible instead
   *  of silent. */
  router.get('/mcp-grants', async (_req: Request, res: Response) => {
    const l = live(res);
    if (!l) return;
    try {
      const [grants, agents, subAgents, servers, verdicts, acks, bindings, pluginGrants, skills] =
        await Promise.all([
          l.graph.listAllToolGrants(),
          l.config.listAgents(),
          l.graph.listAllSubAgents(),
          l.graph.listMcpServers(),
          l.graph.listMcpToolVerdicts(CURRENT_VERIFIER_VERSION),
          l.graph.listMcpToolVerdictAcks(CURRENT_VERIFIER_VERSION),
          l.graph.listAllSkillToolBindings(),
          l.graph.listPluginMcpGrants(),
          l.graph.listSkills(),
        ]);
      const agentById = new Map(agents.map((a) => [a.id, a]));
      const subById = new Map(subAgents.map((s) => [s.id, s]));
      const serverById = new Map(servers.map((s) => [s.id, s]));
      const vmap = new Map(verdicts.map((v) => [`${v.serverId} ${v.toolName}`, v]));
      const amap = new Map(acks.map((a) => [`${a.serverId} ${a.toolName}`, a]));
      const rows = grants
        .filter((g) => g.toolKind === 'mcp' && g.mcpServerId !== null)
        .map((g) => {
          const server = g.mcpServerId ? serverById.get(g.mcpServerId) : undefined;
          const toolName = server ? mcpToolNameFromRef(g.toolRef, server.name) : g.toolRef;
          const v = vmap.get(`${g.mcpServerId ?? ''} ${toolName}`);
          const a = amap.get(`${g.mcpServerId ?? ''} ${toolName}`);
          const ackValid = v !== undefined && a !== undefined && a.contentHash === v.contentHash;
          const sub = g.subAgentId ? subById.get(g.subAgentId) : undefined;
          const holderAgent = g.agentId
            ? agentById.get(g.agentId)
            : sub
              ? agentById.get(sub.parentAgentId)
              : undefined;
          return {
            grantId: g.id,
            holderKind: g.subAgentId ? 'subagent' : 'agent',
            agentSlug: holderAgent?.slug ?? null,
            agentName: holderAgent?.name ?? null,
            subAgentId: g.subAgentId,
            subAgentName: sub?.name ?? null,
            serverId: g.mcpServerId,
            serverName: server?.name ?? null,
            // Delegation is a per-SERVER mode (issue #862): every assignment of
            // this server acts under the same identity resolution
            // (`resolveMcpUserKey`), so the row surfaces the server's mode.
            delegation: server?.delegation ?? null,
            // Last verdict-epoch bump of this grant (set by bumpMcpGrantEpoch);
            // null until the first bump touches the row.
            grantEpoch:
              typeof g.config['verdictEpoch'] === 'string' ? g.config['verdictEpoch'] : null,
            toolName,
            severity: v?.severity ?? null,
            notYetScanned: v === undefined,
            acked: ackValid,
            blocked: v !== undefined && MCP_SEVERITIES_NEEDING_ACK.has(v.severity) && !ackValid,
          };
        });
      // Matrix extension (W6, issue #463): skill bindings (#456) and plugin
      // grants (#458) as additional holder rows, so all four caller surfaces
      // render from one response.
      const skillById = new Map(skills.map((s) => [s.id, s]));
      const bindingRows = bindings.map((b) => {
        const server = serverById.get(b.mcpServerId);
        const v = vmap.get(`${b.mcpServerId} ${b.toolName}`);
        const a = amap.get(`${b.mcpServerId} ${b.toolName}`);
        const ackValid = v !== undefined && a !== undefined && a.contentHash === v.contentHash;
        return {
          grantId: `binding:${b.skillId}:${b.contract}`,
          holderKind: 'skill' as const,
          agentSlug: null,
          agentName: skillById.get(b.skillId)?.name ?? b.skillId,
          subAgentId: null,
          subAgentName: b.contract,
          serverId: b.mcpServerId,
          serverName: server?.name ?? null,
          delegation: server?.delegation ?? null,
          grantEpoch: null,
          toolName: b.toolName,
          severity: v?.severity ?? null,
          notYetScanned: v === undefined,
          acked: ackValid,
          blocked: v !== undefined && MCP_SEVERITIES_NEEDING_ACK.has(v.severity) && !ackValid,
        };
      });
      const pluginRows = pluginGrants.map((g) => ({
        grantId: `plugin:${g.pluginId}:${g.mcpServerId}`,
        holderKind: 'plugin' as const,
        agentSlug: null,
        agentName: g.pluginId,
        subAgentId: null,
        subAgentName: null,
        serverId: g.mcpServerId,
        serverName: serverById.get(g.mcpServerId)?.name ?? null,
        delegation: serverById.get(g.mcpServerId)?.delegation ?? null,
        grantEpoch: null,
        toolName: '*',
        severity: null,
        notYetScanned: false,
        acked: false,
        blocked: false,
      }));
      res.json({ grants: [...rows, ...bindingRows, ...pluginRows] });
    } catch (err) {
      fail(res, err);
    }
  });

  // ── schedules ─────────────────────────────────────────────────────────────
  router.get('/agents/:slug/schedules', async (req: Request, res: Response) => {
    const l = live(res);
    if (!l) return;
    try {
      const agent = await agentOr404(l, str(req.params.slug), res);
      if (!agent) return;
      const schedules = (await l.graph.listSchedulesForAgent(agent.id)).map(
        scheduleNode,
      );
      res.json({ schedules });
    } catch (err) {
      fail(res, err);
    }
  });

  router.post('/agents/:slug/schedules', async (req: Request, res: Response) => {
    const l = live(res);
    if (!l) return;
    try {
      const agent = await agentOr404(l, str(req.params.slug), res);
      if (!agent) return;
      // A scheduled turn is the agent working on someone's standing order.
      assertArchetypeAllows(agent, 'assistance');
      const b = req.body ?? {};
      const row = await l.graph.createSchedule({
        agentId: agent.id,
        cron: String(b.cron ?? '').trim(),
        timezone: b.timezone ?? 'UTC',
        payload: b.payload ?? {},
        status: b.status ?? 'enabled',
      });
      options.onSchedulesChanged?.();
      res.json(scheduleNode(row));
    } catch (err) {
      fail(res, err);
    }
  });

  // #2082 — a schedule runs to a deadline; when it passed, the schedule is
  // disabled until an operator renews it here (another full period).
  router.post('/agents/:slug/schedules/:id/renew', async (req: Request, res: Response) => {
    const l = live(res);
    if (!l) return;
    try {
      const agent = await agentOr404(l, str(req.params.slug), res);
      if (!agent) return;
      const id = str(req.params.id);
      const own = (await l.graph.listSchedulesForAgent(agent.id)).some((s) => s.id === id);
      if (!own || !options.renewSchedule) {
        res.status(404).json({ code: 'schedule.not_found', message: 'no such schedule' });
        return;
      }
      const row = await options.renewSchedule(id, req.session?.sub || req.session?.email || 'operator');
      if (!row) {
        res.status(404).json({ code: 'schedule.not_found', message: 'no such schedule' });
        return;
      }
      res.json(scheduleNode(row));
    } catch (err) {
      fail(res, err);
    }
  });

  router.delete(
    '/agents/:slug/schedules/:id',
    async (req: Request, res: Response) => {
      const l = live(res);
      if (!l) return;
      try {
        await l.graph.deleteSchedule(str(req.params.id));
        options.onSchedulesChanged?.();
        res.status(204).end();
      } catch (err) {
        fail(res, err);
      }
    },
  );

  return router;
}

/**
 * Fail-closed MCP tool gate (issues #454/#456): the tool must have a CURRENT
 * scan verdict (an unknown ref or a pre-scan-gate discovery must be
 * re-discovered first — "never scanned" is not a bypass), and every
 * not-scanned-clean severity needs a content-hash-matching operator ack.
 * Returns the normalized bare tool name. Shared by the grant edge dispatcher
 * and the skill capability bind route.
 */
/** #1948 — refuse a grant whose native tool name another granted tool of the
 *  same holder already has. */
function assertNoNativeNameCollision(
  serverName: string,
  toGrant: readonly string[],
  granted: readonly string[],
): void {
  for (const toolName of toGrant) {
    const other = mcpNativeToolNameCollision(serverName, toolName, granted);
    if (other !== undefined) {
      throw new ConfigValidationError(
        `mcp_tool_name_collision: tools "${other}" and "${toolName}" on "${serverName}" get the same tool name "${mcpNativeToolName(serverName, toolName)}"; grant only one of them`,
      );
    }
  }
}

async function assertMcpToolAllowed(
  l: Live,
  mcpServerId: string,
  toolRef: string,
): Promise<string> {
  const server = (await l.graph.listMcpServers()).find((s) => s.id === mcpServerId);
  if (!server) {
    throw new ConfigValidationError(`mcp server ${mcpServerId} not found`);
  }
  const toolName = mcpToolNameFromRef(toolRef, server.name);
  const verdict = await l.graph.getMcpToolVerdict(
    mcpServerId,
    toolName,
    CURRENT_VERIFIER_VERSION,
  );
  if (!verdict) {
    throw new ConfigValidationError(
      `mcp_tool_not_scanned: tool "${toolName}" has no current scan verdict; run Discover on server "${server.name}" first`,
    );
  }
  if (MCP_SEVERITIES_NEEDING_ACK.has(verdict.severity)) {
    const ack = await l.graph.getMcpToolVerdictAck(
      mcpServerId,
      toolName,
      CURRENT_VERIFIER_VERSION,
    );
    if (!ack || ack.contentHash !== verdict.contentHash) {
      throw new ConfigValidationError(
        `mcp_tool_unacked_risk: tool "${toolName}" carries a "${verdict.severity}" scan verdict; acknowledge it in the server's tool list first`,
      );
    }
  }
  return toolName;
}

// ── internal helpers (#2050) ─────────────────────────────────────────────────

/** The built orchestrator of `agent`, when the registry holds it (an enabled,
 *  activated agent). The capability and tool-name checks need it. */
function builtOrchestratorOf(l: Live, agent: AgentRow) {
  return l.registry?.get(agent.slug)?.built.orchestrator;
}

/**
 * The tool names a helper of `agent` must not take: its plugin domain tools and
 * every native tool. Its own helpers are excluded here; the sibling check
 * covers them from the database. Empty when the agent is not built (disabled),
 * in which case the runtime check refuses a collision when it is.
 */
function reservedToolNamesFor(l: Live, agent: AgentRow): ReadonlySet<string> {
  const orch = builtOrchestratorOf(l, agent);
  if (!orch) return new Set();
  return new Set([
    ...orch
      .listDomainTools()
      .filter((t) => t.internalHelper === undefined)
      .map((t) => t.name),
    ...orch.listNativeToolNames(),
  ]);
}

/**
 * Save-time checks of a helper write (spec 2042 §5.6, #2050): its `ask_<name>`
 * is unique within the agent and not one of the agent's other tools, and its
 * model is one the agent's model policy allows. Throws `HelperRefusalError`.
 */
async function assertHelperWriteAllowed(
  l: Live,
  agent: AgentRow,
  write: { readonly selfId?: string; readonly name?: string; readonly model?: string | null },
  activeProvider: string | undefined,
): Promise<void> {
  if (write.name !== undefined) {
    const siblings = (await l.graph.listAllSubAgents()).filter(
      (s) => s.parentAgentId === agent.id,
    );
    assertHelperNameFree({
      name: write.name,
      ...(write.selfId !== undefined ? { selfId: write.selfId } : {}),
      siblings,
      reservedToolNames: reservedToolNamesFor(l, agent),
    });
  }
  if (write.model !== undefined) {
    assertHelperModelAllowed(write.model, agent.modelPolicy ?? DEFAULT_MODEL_POLICY, activeProvider);
  }
}

/**
 * Save-time subset rule of a helper grant (#2050): the helper belongs to this
 * agent, and the agent holds the capability itself — an agent-level MCP grant
 * for the same server and tool, or the native tool (checked against the built
 * agent; a disabled agent is checked at runtime instead).
 */
async function assertHelperGrantHeldByAgent(
  l: Live,
  agent: AgentRow,
  subAgentId: string,
  grant: { readonly toolKind: 'native' | 'mcp'; readonly toolRef: string; readonly mcpServerId: string | null },
): Promise<void> {
  const helper = (await l.graph.listAllSubAgents()).find(
    (s) => s.id === subAgentId && s.parentAgentId === agent.id,
  );
  if (!helper) {
    throw new ConfigValidationError(`Helper ${subAgentId} does not belong to agent "${agent.slug}"`);
  }
  if (grant.toolKind === 'mcp') {
    const agentGrants = (await l.graph.listAllToolGrants()).filter((g) => g.agentId === agent.id);
    const serverName = (await l.graph.listMcpServers()).find((s) => s.id === grant.mcpServerId)?.name;
    if (!grant.mcpServerId || !mcpGrantHeldBy(agentGrants, grant.mcpServerId, grant.toolRef, serverName)) {
      throw new HelperRefusalError(
        'helper_grant_not_held_by_agent',
        `the agent "${agent.slug}" does not hold the MCP tool "${grant.toolRef}" itself; grant it to the agent first — a helper only uses tools its agent has`,
      );
    }
    return;
  }
  const orch = builtOrchestratorOf(l, agent);
  if (orch && !orch.holdsNativeTool(grant.toolRef)) {
    throw new HelperRefusalError(
      'helper_grant_not_held_by_agent',
      `the agent "${agent.slug}" does not hold the tool "${grant.toolRef}" itself; a helper only uses tools its agent has`,
    );
  }
}

// ── edge dispatchers ─────────────────────────────────────────────────────────

/** #2054 — the MCP tool a `tool_grant` edge would grant, for the reach check. */
async function mcpGrantOfEdge(
  l: Live,
  body: Record<string, unknown>,
): Promise<Array<{ mcpServerId: string; toolName: string }>> {
  if (body['kind'] !== 'tool_grant') return [];
  // #2050 — a helper may only be granted what its agent already holds
  // (`assertHelperGrantHeldByAgent`), so a helper grant never widens the
  // agent's reach: nothing for the broad-reach gate.
  if (String(body['source'] ?? '').startsWith('subagent:')) return [];
  const config = (body['config'] as Record<string, unknown> | undefined) ?? {};
  const mcpServerId = config['mcpServerId'];
  if (config['toolKind'] !== 'mcp' || typeof mcpServerId !== 'string') return [];
  const server = (await l.graph.listMcpServers()).find((s) => s.id === mcpServerId);
  const rawRef = String(config['toolRef'] ?? idAfter(String(body['target'] ?? ''), 'tool'));
  if (!server || !rawRef) return [];
  return [{ mcpServerId, toolName: mcpToolNameFromRef(rawRef, server.name) }];
}

async function createEdge(
  l: Live,
  agent: AgentRow,
  body: Record<string, unknown>,
  audit: (entry: Omit<AuditEntryInput, 'actor'>) => Promise<void>,
): Promise<{ id: string; kind: string; source: string; target: string }> {
  const kind = String(body['kind'] ?? '');
  const source = String(body['source'] ?? '');
  const target = String(body['target'] ?? '');
  const config = (body['config'] as Record<string, unknown> | undefined) ?? {};

  switch (kind) {
    case 'channel_bind': {
      assertArchetypeAllows(agent, 'channel_binding');
      const { channelType, channelKey } = parseChannel(source);
      await l.config.createChannelBinding(agent.id, { channelType, channelKey });
      await audit({
        action: 'channel.binding_change',
        target: channelType + ':' + channelKey,
        before: null,
        after: { agentId: agent.id, slug: agent.slug },
      });
      return { id: `channel_bind:${channelType}:${channelKey}`, kind, source, target };
    }
    case 'skill': {
      const subId = idAfter(source, 'subagent');
      const skillId = idAfter(target, 'skill');
      await l.graph.setSubAgentSkill(subId, skillId);
      return { id: `skill:${subId}`, kind, source: `subagent:${subId}`, target };
    }
    case 'tool_grant': {
      assertArchetypeAllows(agent, 'tool_grant');
      if (target.startsWith('mcp:') ||
          (target.startsWith('tool:mcp:') && config['toolKind'] !== 'mcp')) {
        throw new ConfigValidationError('Grant an individual MCP tool from the toolbox.', 'config.mcp_tool_required');
      }
      const onAgent = source.startsWith('agent:');
      const subAgentId = onAgent ? null : idAfter(source, 'subagent');
      const toolKind = (config['toolKind'] as 'native' | 'mcp') ?? 'native';
      let toolRef = String(config['toolRef'] ?? idAfter(target, 'tool'));
      const mcpServerId = (config['mcpServerId'] as string | null) ?? null;
      if (!toolRef) {
        throw new ConfigValidationError('tool_grant requires a toolRef');
      }
      // Grant gate (issue #454, fail-closed after codex review) — shared with
      // the skill-binding route (#456), see `assertMcpToolAllowed`.
      if (toolKind === 'mcp') {
        if (!mcpServerId) {
          throw new ConfigValidationError('mcp tool_grant requires an mcpServerId');
        }
        // Persist the NORMALIZED name the gate returns, not the caller's raw
        // ref: a '<serverName>:'-prefixed ref would land as its own row beside
        // the bare-name grant (the 0014 unique index keys on the raw ref),
        // splitting one tool across two rows (W0c review).
        toolRef = await assertMcpToolAllowed(l, mcpServerId, toolRef);
        const server = (await l.graph.listMcpServers()).find((s) => s.id === mcpServerId);
        if (server) {
          const holderGrants = (await l.graph.listAllToolGrants()).filter(
            (g) =>
              g.toolKind === 'mcp' &&
              g.mcpServerId === mcpServerId &&
              (subAgentId !== null ? g.subAgentId === subAgentId : g.agentId === agent.id && g.subAgentId === null),
          );
          assertNoNativeNameCollision(server.name, [toolRef], [
            ...holderGrants.map((g) => mcpToolNameFromRef(g.toolRef, server.name)),
            toolRef,
          ]);
        }
      }
      // #2050 — a helper's grant is a subset of its agent's: refused unless the
      // helper belongs to this agent and the agent holds the tool itself.
      if (subAgentId !== null) {
        await assertHelperGrantHeldByAgent(l, agent, subAgentId, { toolKind, toolRef, mcpServerId });
      }
      const grant = await l.graph.createToolGrant({
        agentId: onAgent ? agent.id : null,
        subAgentId,
        toolKind,
        toolRef,
        mcpServerId,
      });
      if (grant.toolKind === 'mcp' && grant.mcpServerId) {
        await audit({
          action: 'mcp_server.agent_grant_change',
          target: 'mcp-server:' + grant.mcpServerId,
          before: null,
          after: mcpGrantAuditView(grant),
        });
      }
      return { id: `tool_grant:${grant.id}`, kind, source, target };
    }
    case 'subagent':
    case 'schedule':
      // Sub-agents and schedules are created via their own POST endpoints; the
      // ownership edge is implicit. Return it idempotently for the canvas.
      return { id: `${kind}:${idAfter(target, target.split(':', 1)[0] ?? '')}`, kind, source, target };
    default:
      throw new ConfigValidationError(`unknown edge kind "${kind}"`);
  }
}

async function deleteEdge(
  l: Live,
  agent: AgentRow,
  id: string,
  kind: string,
  audit?: (entry: Omit<AuditEntryInput, 'actor'>) => Promise<void>,
): Promise<void> {
  switch (kind) {
    case 'channel_bind': {
      const rest = id.slice('channel_bind:'.length);
      const sep = rest.indexOf(':');
      const channelType = sep >= 0 ? rest.slice(0, sep) : rest;
      const channelKey = sep >= 0 ? rest.slice(sep + 1) : '';
      const previous = audit ? await l.config.resolveBinding(channelType, channelKey) : undefined;
      await l.config.removeChannelBinding(channelType, channelKey);
      if (previous) {
        await audit?.({
          action: 'channel.binding_change',
          target: channelType + ':' + channelKey,
          before: { agentId: previous.agentId },
          after: null,
        });
      }
      return;
    }
    case 'subagent': {
      const subAgentId = id.slice('subagent:'.length);
      const previous = audit ? (await l.graph.listAllSubAgents()).find((row) => row.id === subAgentId) : undefined;
      await l.graph.deleteSubAgent(subAgentId);
      if (previous) {
        await audit?.({
          action: 'agent.subagent_change',
          target: 'agent:' + previous.parentAgentId,
          before: subAgentAuditView(previous),
          after: null,
        });
      }
      return;
    }
    case 'skill':
      await l.graph.setSubAgentSkill(id.slice('skill:'.length), null);
      return;
    case 'tool_grant': {
      const grantId = id.slice('tool_grant:'.length);
      const previous = audit ? (await l.graph.listAllToolGrants()).find((row) => row.id === grantId) : undefined;
      await l.graph.deleteToolGrant(grantId);
      if (previous?.toolKind === 'mcp' && previous.mcpServerId) {
        await audit?.({
          action: 'mcp_server.agent_grant_change',
          target: 'mcp-server:' + previous.mcpServerId,
          before: mcpGrantAuditView(previous),
          after: null,
        });
      }
      return;
    }
    case 'schedule':
      await l.graph.deleteSchedule(id.slice('schedule:'.length));
      return;
    case 'persona_skill': {
      const prefix = `persona_skill:${agent.id}:`;
      const skillId = id.slice(prefix.length);
      if (!id.startsWith(prefix) || !isUuid(skillId)) {
        throw new ConfigValidationError('The working mode is not attached to this agent.');
      }
      await l.graph.removePersonaSkill(agent.id, skillId);
      return;
    }
    default:
      throw new ConfigValidationError(`unknown edge kind "${kind}"`);
  }
}

// ── graph assembly ─────────────────────────────────────────────────────────

function assembleGraph(
  agent: AgentRow,
  bindings: readonly { channelType: string; channelKey: string }[],
  subAgents: readonly SubAgentRow[],
  skills: readonly SkillRow[],
  grants: readonly ToolGrantRow[],
  servers: readonly McpServerRow[],
  schedules: readonly ScheduleRow[],
  registry: OrchestratorRegistry | undefined,
  personaSkillLinks: readonly PersonaSkillRow[] = [],
  outOfService: ReadonlyMap<string, HelperOutOfService> = new Map(),
) {
  const mySubs = subAgents.filter((s) => s.parentAgentId === agent.id);
  const myPersonaLinks = personaSkillLinks.filter(
    (l) => l.agentId === agent.id,
  );
  const subIds = new Set(mySubs.map((s) => s.id));
  const myGrants = grants.filter(
    (g) =>
      (g.agentId && g.agentId === agent.id) ||
      (g.subAgentId && subIds.has(g.subAgentId)),
  );

  const edges: { id: string; kind: string; source: string; target: string }[] = [];
  for (const b of bindings) {
    edges.push({
      id: `channel_bind:${b.channelType}:${b.channelKey}`,
      kind: 'channel_bind',
      source: `channel:${b.channelType}:${b.channelKey}`,
      target: `agent:${agent.id}`,
    });
  }
  for (const s of mySubs) {
    edges.push({
      id: `subagent:${s.id}`,
      kind: 'subagent',
      source: `agent:${agent.id}`,
      target: `subagent:${s.id}`,
    });
    if (s.skillId) {
      edges.push({
        id: `skill:${s.id}`,
        kind: 'skill',
        source: `subagent:${s.id}`,
        target: `skill:${s.skillId}`,
      });
    }
  }
  for (const g of myGrants) {
    edges.push({
      id: `tool_grant:${g.id}`,
      kind: 'tool_grant',
      source: g.agentId ? `agent:${agent.id}` : `subagent:${g.subAgentId}`,
      target: `tool:${g.toolRef}`,
    });
  }
  for (const sc of schedules) {
    edges.push({
      id: `schedule:${sc.id}`,
      kind: 'schedule',
      source: `schedule:${sc.id}`,
      target: `agent:${agent.id}`,
    });
  }
  // Wave 8 — direct-answer persona skills, attached straight to the Agent
  // (no sub-agent in between).
  for (const l of myPersonaLinks) {
    edges.push({
      id: `persona_skill:${agent.id}:${l.skillId}`,
      kind: 'persona_skill',
      source: `agent:${agent.id}`,
      target: `skill:${l.skillId}`,
    });
  }

  return {
    agent: {
      ...agentNode(agent, registry),
      personaSkillIds: myPersonaLinks.map((l) => l.skillId),
    },
    channels: bindings.map((b) => ({
      channelType: b.channelType,
      channelKey: b.channelKey,
      position: null,
    })),
    subAgents: mySubs.map((s) => ({ ...subAgentNode(s), outOfService: outOfService.get(s.id) ?? null })),
    skills: skills.map(skillNode),
    tools: myGrants.map(toolGrantNode),
    mcpServers: servers.map(mcpNode),
    schedules: schedules.map(scheduleNode),
    edges,
  };
}

// ── node mappers ─────────────────────────────────────────────────────────────

/**
 * Map an `AgentRow` to the canvas `agent` node payload. Exported for unit
 * tests so the `effectiveModel` surface stays covered without spinning up
 * the express app.
 */
export function agentNode(a: AgentRow, registry: OrchestratorRegistry | undefined) {
  // Issue #296 acceptance #4 — surface the orchestrator model the registry
  // actually resolved for this Agent (per-Agent overlay applied to the
  // platform default). Absent when the registry has not yet built the Agent
  // (in-memory bootstrap / Agent disabled); UI then shows just the persisted
  // `modelRouting.main` as a hint.
  const built = registry?.get(a.slug)?.built;
  return {
    id: a.id,
    slug: a.slug,
    name: a.name,
    description: a.description,
    privacyProfile: a.privacyProfile,
    status: a.status,
    modelRouting: (a.modelRouting as Record<string, unknown> | null) ?? null,
    effectiveModel: built?.effectiveModel ?? null,
    // #1033 — the policy and what its fallback resolves to: an explicit ref
    // as `provider:model`, `auto` as the effective model, `none` as null.
    modelPolicy: a.modelPolicy ?? DEFAULT_MODEL_POLICY,
    effectiveFallback: effectiveFallbackOf(a.modelPolicy, built?.effectiveModel ?? null),
    position: a.canvasPosition ?? null,
    // ADR-0377 — grouping only; `null` = no area.
    area: a.area ?? null,
  };
}

function effectiveFallbackOf(
  policy: AgentRow['modelPolicy'],
  effectiveModel: string | null,
): string | null {
  const fallback = (policy ?? DEFAULT_MODEL_POLICY).fallback;
  if (fallback === 'none') return null;
  if (fallback === 'auto') return effectiveModel;
  return `${fallback.provider}:${fallback.model}`;
}

function mcpGrantAuditView(grant: ToolGrantRow) {
  return {
    agentId: grant.agentId,
    subAgentId: grant.subAgentId,
    toolName: grant.toolRef,
  };
}

function mcpServerAuditView(row: McpServerRow) {
  return {
    name: row.name,
    transport: row.transport,
    status: row.status,
    source: row.source,
    registryId: row.registryId,
    privacyBypass: row.privacyBypass,
    kgIngest: row.kgIngest,
    delegation: row.delegation,
  };
}

function subAgentAuditView(row: SubAgentRow) {
  return {
    id: row.id,
    skillId: row.skillId,
    model: row.model,
    status: row.status,
    maxTokens: row.maxTokens,
    maxIterations: row.maxIterations,
    instructionsSet: Boolean(row.systemPromptOverride),
  };
}

function subAgentNode(s: SubAgentRow) {
  return {
    id: s.id,
    parentAgentId: s.parentAgentId,
    name: s.name,
    skillId: s.skillId,
    model: s.model,
    maxTokens: s.maxTokens,
    maxIterations: s.maxIterations,
    systemPromptOverride: s.systemPromptOverride,
    status: s.status,
    position: s.position,
  };
}

function skillNode(s: SkillRow) {
  return {
    id: s.id,
    slug: s.slug,
    name: s.name,
    description: s.description,
    body: s.body,
    frontmatter: s.frontmatter,
    source: s.source,
    sourcePath: s.sourcePath,
    contentHash: s.contentHash,
    forkedFrom: s.forkedFrom,
  };
}

function toolGrantNode(g: ToolGrantRow) {
  return {
    id: g.id,
    agentId: g.agentId,
    subAgentId: g.subAgentId,
    toolKind: g.toolKind,
    toolRef: g.toolRef,
    mcpServerId: g.mcpServerId,
  };
}

interface McpToolVerdictField {
  readonly severity: Severity | null;
  readonly riskCodes: readonly string[];
  readonly notYetScanned: boolean;
  readonly acked: boolean;
  readonly ackStale: boolean;
}

/** Decorates each server's `discoveredTools` entries with a `verdict` field
 *  (severity, flattened risk codes, ack state). Two bulk queries total, so
 *  list/graph renders stay O(1) in query count regardless of server count. */
async function withToolVerdicts(
  l: Live,
  servers: readonly McpServerRow[],
): Promise<readonly McpServerRow[]> {
  const hasTools = servers.some(
    (s) => Array.isArray(s.discoveredTools) && s.discoveredTools.length > 0,
  );
  if (!hasTools) return servers;
  const [verdicts, acks] = await Promise.all([
    l.graph.listMcpToolVerdicts(CURRENT_VERIFIER_VERSION),
    l.graph.listMcpToolVerdictAcks(CURRENT_VERIFIER_VERSION),
  ]);
  const vmap = new Map(verdicts.map((v) => [`${v.serverId}\0${v.toolName}`, v]));
  const amap = new Map(acks.map((a) => [`${a.serverId}\0${a.toolName}`, a]));
  return servers.map((s) => ({
    ...s,
    discoveredTools: (s.discoveredTools as ReadonlyArray<Record<string, unknown>>).map(
      (tool) => {
        const name = typeof tool['name'] === 'string' ? (tool['name'] as string) : '';
        const v = vmap.get(`${s.id}\0${name}`);
        const a = amap.get(`${s.id}\0${name}`);
        const ackValid = v !== undefined && a !== undefined && a.contentHash === v.contentHash;
        const verdict: McpToolVerdictField = v
          ? {
              severity: v.severity,
              riskCodes: flattenRiskCodes(v.riskCodes),
              notYetScanned: false,
              acked: ackValid,
              ackStale: a !== undefined && !ackValid,
            }
          : { severity: null, riskCodes: [], notYetScanned: true, acked: false, ackStale: false };
        return { ...tool, verdict };
      },
    ),
  }));
}

/**
 * Row → API node for an MCP server. Exported for unit tests (issue #541).
 *
 * `transportDeprecated` is derived from `DEPRECATED_MCP_TRANSPORTS`, never
 * hard-coded: the web-ui uses it to badge legacy rows without duplicating the
 * spec's deprecation list. Purely additive — the row's transport is returned
 * unchanged and no DB constraint moved.
 */
export function mcpNode(s: McpServerRow) {
  return {
    id: s.id,
    name: s.name,
    transport: s.transport,
    /** MCP 2026-07-28 deprecated this transport (see DEPRECATED_MCP_TRANSPORTS). */
    transportDeprecated: isDeprecatedMcpTransport(s.transport),
    endpoint: s.endpoint,
    status: s.status,
    lastDiscoveredAt: s.lastDiscoveredAt ? s.lastDiscoveredAt.toISOString() : null,
    discoveredTools: s.discoveredTools,
    /** #1916 — outcome of the last security re-scan (button or periodic). */
    lastScanAt: s.lastScanAt ? s.lastScanAt.toISOString() : null,
    lastScanError: s.lastScanError ?? null,
    /** Per-server identity delegation (W0-1, D2) — the mode every assignment
     *  of this server acts under, resolved at dispatch by `resolveMcpUserKey`. */
    delegation: s.delegation,
    source: s.source,
    registryId: s.registryId,
    license: s.license,
    author: s.author,
    sourceUrl: s.sourceUrl,
    privacyBypass: s.privacyBypass,
    kgIngest: s.kgIngest,
    // Declared config fields, derived from endpoint/header placeholders when the
    // operator hasn't saved a schema yet (epic #459).
    configSchema:
      s.transport !== 'stdio'
        ? reconcileConfigSchema(s.endpoint, s.headers, s.configSchema).schema
        : s.configSchema.length > 0
          ? s.configSchema
          : deriveMcpConfigSchema(s.endpoint, s.headers),
  };
}

function scheduleNode(s: ScheduleRow) {
  return {
    id: s.id,
    agentId: s.agentId,
    cron: s.cron,
    timezone: s.timezone,
    payload: s.payload,
    status: s.status,
    lastRunAt: s.lastRunAt ? s.lastRunAt.toISOString() : null,
    until: s.until ? s.until.toISOString() : null,
  };
}

// Single source of truth for row → connect config (substitutes non-secret
// `{key}` placeholders from row.config); epic #459.
const toMcpConfig = mcpRowToConfig;

// ── helpers ─────────────────────────────────────────────────────────────────

/** `channel:<type>:<key>` where key may itself contain ':'. */
function parseChannel(source: string): { channelType: string; channelKey: string } {
  const rest = source.startsWith('channel:') ? source.slice('channel:'.length) : source;
  const sep = rest.indexOf(':');
  if (sep < 0) throw new ConfigValidationError(`malformed channel node id "${source}"`);
  return { channelType: rest.slice(0, sep), channelKey: rest.slice(sep + 1) };
}

function idAfter(nodeIdStr: string, prefix: string): string {
  const p = `${prefix}:`;
  return nodeIdStr.startsWith(p) ? nodeIdStr.slice(p.length) : nodeIdStr;
}

async function reload(l: Live): Promise<unknown> {
  if (!l.registry) return undefined;
  try {
    return await l.registry.reload();
  } catch {
    return undefined;
  }
}

function fail(res: Response, err: unknown): void {
  // #2060 — a facilitator is refused sub-agents, tool grants, persona skills
  // and schedules; one mapping for all of them.
  if (respondFacilitatorRefusal(res, err)) return;
  // #2050 — a refused helper write carries a stable code the UI explains.
  if (err instanceof HelperRefusalError) {
    res.status(409).json({ error: 'helper_refused', code: err.code, message: err.message });
    return;
  }
  if (err instanceof ConfigValidationError) {
    res.status(409).json({
      error: 'config_validation',
      code: err.reason ?? 'config_validation',
      message: err.message,
      ...(err.params ? { params: err.params } : {}),
    });
    return;
  }
  res.status(500).json({ error: 'internal', message: msg(err) });
}

function sendRefusal(res: Response, refusal: McpInputRefusal): void {
  res.status(refusal.status).json({
    error: refusal.error,
    code: refusal.code,
    message: refusal.message,
  });
}

/** A registry URL: parses, http(s), has a host. No placeholders here. */
function isHttpRegistryUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    return (url.protocol === 'http:' || url.protocol === 'https:') && url.hostname !== '';
  } catch {
    return false;
  }
}

function msg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Express 5 types `req.params[x]` / `req.query[x]` as `string | string[]`.
 * Coerce to a single string (first element of an array, else empty) so route
 * handlers can pass them to string-typed store methods.
 */
function str(v: unknown): string {
  if (typeof v === 'string') return v;
  if (Array.isArray(v) && typeof v[0] === 'string') return v[0];
  return '';
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** True for a canonical UUID string — guards `:id` routes against non-UUID input. */
function isUuid(v: string): boolean {
  return UUID_RE.test(v);
}

/**
 * Reject empty / path-like resource names at the boundary. Resources are DB
 * blobs today, but a stored `../x` name would become a path-traversal write if
 * the future runtime materializes them as files — cheaper to guard now.
 */
function isSafeResourceName(name: string): boolean {
  const n = name.trim();
  return n.length > 0 && !n.includes('/') && !n.includes('\\') && !n.includes('..');
}
