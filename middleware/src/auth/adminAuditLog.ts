import type { Request } from 'express';
import type { Pool } from 'pg';

// Type-only: the augmentation that puts `session?: SessionClaims` on Request.
import type {} from './requireAuth.js';

/**
 * Append-only ledger of privileged admin actions (user CRUD, provider
 * toggle, password reset). Backs the OB-50 admin-UI's compliance story:
 * an operator can answer "who disabled Entra last week?" with a single
 * SELECT, and a future SOC2 audit pulls the same table.
 *
 * Reads are intentionally plain `list()` — we don't expose the audit log
 * to non-admin users, and `before`/`after` JSON snapshots stay verbatim so
 * a reader can diff them without us having to predict which fields they
 * care about.
 */

export type AuditAction =
  | 'user.create'
  | 'user.update'
  | 'user.delete'
  | 'user.reset_password'
  | 'auth.provider_enable'
  | 'auth.provider_disable'
  // Phase 2.2 (OB-64) — profile-snapshot lifecycle
  | 'profile_snapshot.create'
  | 'profile_snapshot.mark_deploy_ready'
  | 'profile_snapshot.rollback'
  // #759 — Conductor role-holder (baton) changes: who may approve is a
  // security decision and belongs in the trail (any operator can assign
  // themselves — the single-role system has no finer permission today).
  | 'conductor.role_holders_change'
  | 'conductor.role_created'
  | 'conductor.role_updated'
  | 'conductor.role_deleted'
  | 'conductor.template_submitted'
  | 'conductor.template_approved'
  | 'conductor.template_rejected'
  // #330 C2a — plugin-driven conversation bind/unbind: a binding decides
  // which Agent answers a group, so the auto-bind lifecycle belongs in the
  // same trail as the role batons.
  | 'channel.binding_change'
  | 'routine.pause'
  | 'routine.resume'
  | 'routine.trigger'
  | 'routine.template_change'
  | 'routine.delete'
  | 'agent.create'
  | 'agent.update'
  | 'agent.model_policy_change'
  | 'agent.identity_change'
  | 'agent.fast_lane_change'
  | 'agent.area_change'
  // ADR-0384 — a team member added or removed (once per agent of the edge).
  | 'agent.team_change'
  // ADR-0386 — a lead was added to a conversation and its team asked along;
  // system actor `system:team-invite`, `target` `agent:<lead slug>`.
  | 'agent.team_invite'
  // ADR-0389 — room access given, refused, extended, ended, taken back.
  | 'agent.room_access'
  // ADR-0385 — a model wrote a workforce plan from an operator's prompt. The
  // plan writes nothing; each applied step is audited by its own route.
  | 'workforce.plan_generate'
  | 'agent.peer_mode_change'
  | 'agent.channel_policy_change'
  | 'agent.plugin_change'
  | 'agent.sessions_drain'
  | 'agent.sessions_kill'
  | 'agent.subagent_change'
  | 'agent.persona_skill_change'
  | 'provider.assignment_change'
  | 'plugin.config_change'
  | 'plugin.secret_change'
  // #330 round 4 — the operator terminated a live facilitation from the admin
  // lens. The lens is gone (#2067); the action stays for the rows it wrote.
  | 'conductor.facilitation_terminate'
  // #1707 — Conductor webhook administration. Creating, rotating, disabling and
  // deleting an inbound endpoint or an outbound subscription decides what may start
  // a workflow run and where run data is sent, and none of it was recorded before
  // (`SELECT action FROM admin_audit WHERE action ILIKE '%webhook%'` returned no
  // rows). `before`/`after` carry url, event id, enabled state and the payload-scope
  // flag — NEVER the signing secret or a delivery payload.
  | 'conductor.webhook_endpoint_create'
  | 'conductor.webhook_endpoint_rotate_secret'
  | 'conductor.webhook_endpoint_status'
  | 'conductor.webhook_endpoint_delete'
  | 'conductor.webhook_subscription_create'
  | 'conductor.webhook_subscription_rotate_secret'
  | 'conductor.webhook_subscription_status'
  | 'conductor.webhook_subscription_delete'
  // The run-context opt-in (`include_context`) — switching it ON sends every step
  // result, free-text human responses included, to an external receiver, so it is
  // its own trail entry rather than a field buried in a status change.
  | 'conductor.webhook_subscription_payload_scope'
  // #2067 — the operator stopped a run agents started themselves (a discussion).
  | 'conductor.discussion_stop'
  // #965 — an operator extended their own session ("I'm still here"). One
  // row per renewal keeps a renewal chain visible after the fact.
  | 'auth.session_renew'
  // The first principal of an install came into being (setup wizard or the
  // ADMIN_BOOTSTRAP_* env seed). Written in the SAME transaction as the users
  // row, so an install can never have a first admin without this record.
  | 'auth.first_admin_create'
  // The password sign-in limiter refused a client (§10m). One row per refusal
  // episode (the first refusal of a scope + client per minute), system actor;
  // `target` is the client key, `after` the scope and Retry-After. Never the
  // account that was tried.
  | 'auth.login_rate_limited'
  // #1315 — a password sign-in that failed verification. One row per
  // (account, client) per minute (`auth/loginFailureAudit.ts`), system actor;
  // `target` is the client key, `after` the account only as the users row it
  // resolves to, and the provider. Never the typed text or the password.
  | 'auth.login_failed'
  // A request on the machine-to-machine ADMIN_TOKEN surface (`/api/admin/*`,
  // `routes/adminTokenMount.ts`). Written BEFORE the request runs; a request
  // whose row cannot be written is refused. System actor `system:admin-token`;
  // `target` is `admin-api:<METHOD> <path>`. Never the token or a body.
  | 'admin_token.use'
  // A wrong bearer token on that surface. At most one row per minute (the
  // first refusal of each window), so a guessing flood cannot flood the trail;
  // every refusal is also logged. Same actor/target shape, never the token.
  | 'admin_token.refused'
  // #1347 — operator consent for a plugin's unauthenticated public paths and
  // its SQL grant. `before`/`after` carry the granted set, so the history
  // survives a revoke that DELETEs the grant row.
  // ADR-0225 — an operator linked a channel account (Telegram, …) to an
  // idaria account, or removed that link. The actor is the operator who
  // offered the link; `target` is `channel_identity:<kind>:<id>`,
  // `before`/`after` the linked `users.id`.
  | 'channel_identity.link'
  | 'channel_identity.unlink'
  // ADR-0300 — the Entra-fed directory of people. `deprovision` is written by
  // the sync (`system:directory-sync`) before a leaver's tokens and links go;
  // `sync` is an operator's "Sync now"; `revoke_connection` an operator
  // removing one person's MCP connection. `target` is `directory_person:<id>`
  // (sync: `directory:<source>:<tenant>`).
  | 'directory_person.deprovision'
  | 'directory_person.revoke_connection'
  | 'directory.sync'
  | 'plugin.grants_change'
  // #1347 — a plugin finished its install wizard / was removed. The uninstall
  // row lists the grants that left with it.
  | 'plugin.install'
  | 'plugin.package_upload'
  // #2088 — end of service of an agent: what ended with it (processes of its
  // archetype, message subscriptions), then the change itself. A delete
  // keeps a tombstone; the purge is the hard delete of one.
  | 'agent.end_of_service'
  | 'agent.disable'
  | 'agent.delete'
  // #1881 (ADR-0218) — after a delete: the slug's memory moved under the
  // tombstone, its public MCP key bindings removed (and what failed).
  | 'agent.slug_state_moved'
  | 'agent.purge'
  // #2054 — spec 2042 §5.7: the operator confirmed a grant that gives an agent
  // access to every connected system, or made such an agent the default
  // agent. `before`/`after` carry the reach (system keys + count), never a
  // credential.
  | 'agent.broad_reach_grant'
  | 'agent.broad_reach_default'
  // ADR-0384 — the operator confirmed that a member with access to every
  // connected system is reached by everyone through its lead.
  | 'agent.broad_reach_team'
  // S3c — an invalid grant (an archetype plugin on an agent of another
  // archetype, from before #2088) removed with a replace of the agent's grants.
  | 'agent.plugin_grant_revoked'
  // #2090 — the operator's kill switch for the actions of archetype plugins
  // (instance, one agent, one process): set and cleared.
  | 'execution.kill_switch_set'
  // D34 — an operator released a held conversation reservation.
  | 'execution.reservation_release'
  | 'execution.kill_switch_clear'
  // #2082 — agent-owned triggers: a trigger the harness paused (budget cap,
  // circuit breaker, agent unavailable; actor `system:triggers`), and the
  // operator's pause, resume and end, and a recipient's proactive profile.
  | 'trigger.notice'
  | 'trigger.pause'
  | 'trigger.resume'
  | 'trigger.end'
  | 'trigger.recipient_profile'
  // Criterion 24 — an explicit target an operator allowed (or took back)
  // for an agent's proactive messages.
  | 'trigger.recipient_grant'
  | 'trigger.recipient_grant_revoke'
  // #2055 — the default-agent table and an agent's availability decide who
  // answers whom: who may reach which agent belongs in the trail.
  | 'agent.default_entry.set'
  | 'agent.default_entry.delete'
  | 'agent.availability_change'
  // Spec 2042 §5.3 — an agent's own bot on a channel was registered or
  // removed: who gave an agent a face (and its token) belongs in the trail.
  // `before`/`after` carry the channel type and the routing key, never a credential.
  | 'agent.channel_identity.set'
  | 'agent.channel_identity.delete'
  | 'plugin.uninstall'
  // #1510/#1508 — a plugin's Privacy Shield setting (`_privacy_mode`,
  // `_privacy_bypass_scopes`) changed. A switch to `bypass` sends that
  // plugin's raw results to the LLM, so who flipped it belongs in the trail.
  // `before`/`after` carry only those two keys.
  | 'plugin.privacy_change'
  // #1556 follow-up — an admin decided on a field-classification candidate
  // (confirm / reject / keep_masked / revert). Confirm and revert also change
  // the privacy guard's `non_personal_fields`; `before`/`after` carry the
  // shown status and, for those two, that setting. Never a field value.
  // Also a legacy-entry conversion (`legacy/convert`): `before`/`after`
  // carry the setting.
  | 'privacy.field_classification'
  // Contract v2 (2026-10-30) — an admin opened a field's REAL value preview
  // on the field-classification page. `target` names the field
  // (`privacy-field:<tool>:<scope>/<path>`), `after` only the number of
  // values shown. Never a value.
  | 'privacy.field_preview'
  // Field classification auto-approval — the recompute (actor
  // `system:auto-classifier`, `systemAuditActor`) wrote one field's scoped
  // `non_personal_fields` entry itself (`field_auto_approve`, `after`:
  // basis, confidence, entry), or took it out again because the field lost
  // its eligibility for any reason — a person target, a detector hit or
  // near-miss, conflicting or unknown targets, a changed verdict, a raised
  // threshold, a legacy entry now covering it (`field_auto_revoke`, `after`:
  // reason, entry, removed, legacyStillCovers?). One row per field;
  // `target` is `privacy-field:<tool>:<scope>/<path>`. Never a value.
  | 'privacy.field_auto_approve'
  | 'privacy.field_auto_revoke'
  // #2320 — admin surfaces of the keychain, skills, sandboxes (ADR-0102,
  // #577, #576). A revoked credential or grant, a skill moved to a team or
  // org home, a sandbox torn down by hand or by a manual reaper sweep.
  // `before`/`after` carry names, scopes and ids — never a secret, a
  // fingerprint or a sandbox's file content.
  | 'credential.revoke'
  | 'credential.grant_revoke'
  | 'skill.promote'
  | 'sandbox.teardown'
  | 'sandbox.reap'
  // #1490 — an uploaded (or Hub-fetched), not installed package was removed.
  | 'plugin.package_remove'
  // #1342 — a stdio MCP server was saved (manual or catalog import). It runs
  // as a child process of the middleware, so who added it belongs in the
  // trail. `after` holds name + source, never the command line.
  | 'mcp_server.stdio_create'
  // #1925 — an MCP OAuth authorization was removed, by "Disconnect" or with
  // its server. `after` holds the server name, whose token it was, the cause
  // and whether the provider revoked the grant. Never a token.
  | 'mcp_server.oauth_disconnect'
  | 'mcp_server.create'
  | 'mcp_server.update'
  | 'mcp_server.delete'
  | 'mcp_server.discover'
  | 'mcp_server.rescan_all'
  | 'mcp_server.config_change'
  | 'mcp_server.verdict_ack'
  | 'mcp_server.agent_grant_change'
  | 'mcp_server.plugin_grant_change'
  | 'mcp_server.skill_binding_change'
  | 'mcp_server.oauth_connect'
  | 'mcp_server.oauth_client_change'
  // #1933 — a server's delegation mode changed (`per_user` ⇄ `service`).
  // `service` makes every caller act under one shared authorization.
  | 'mcp_server.delegation_change'
  | 'mcp_server.registry_create'
  | 'mcp_server.registry_delete'
  | 'mcp_server.public_binding_change'
  // #1487 — a plugin registry was added, changed or removed. Registries
  // decide where installable code comes from. `before`/`after` carry the url
  // and whether a token is set — never the token.
  | 'registry.create'
  | 'registry.update'
  | 'registry.delete'
  // #1329 — public API-key lifecycle (`@idaria/channel-api` /admin/keys),
  // written through `ctx.operatorAuth.recordAdminAction`. Never carries the
  // token or its hash.
  // #1336 — a Danger-Zone memory purge. Written before anything is deleted,
  // in the same transaction as its `memory_purge_audit` row (which then gets
  // the outcome); `target` is `memory-purge:<that row's id>`.
  | 'memory.purge'
  // #1762 follow-up (ADR-0184) — owner-less web chats assigned to one account.
  // Written before anything changes; `after` carries the count.
  | 'chat.assign_orphans'
  // #2318 — a user deleted one of their chats. Written after the delete
  // (best-effort, ADR-0100); `target` is `chat:<id>`, `after` names the
  // routines it paused (`routine:<id>`) and whether its transcripts went.
  | 'chat.delete'
  // ADR-0185 (#1829, #1831) — an operator deleted ONE memorable knowledge
  // entry without an owner. Written before the delete; `target` is
  // `memory:<mk id>`, `before` the optional reason.
  | 'memory.ownerless_delete'
  // #2295 — a turn retired from promotion made promotable again.
  | 'memory.promotion_unretire'
  | 'api_key.create'
  | 'api_key.revoke'
  | 'api_key.delete'
  // Spec 2042 §5.4 (#2047) — consultation switches and directed grants. A
  // grant change is written twice, once per agent (`target` `agent:<slug>`),
  // so the trail of either agent shows it. `before`/`after` carry the grant.
  | 'agent.consultation_change'
  // #2319 / ADR-0290 — the credential broker capability. A grant change names
  // one credential (`target` `agent:<slug>`); a broker decision is written
  // per call with the system actor `system:credential-broker` (`target`
  // `credential:<id>`), never with the secret, the query or a body.
  | 'agent.credential_grant_change'
  | 'credential.broker_use'
  // Spec 2042 §5.11 (#2079) — an integration's declared readership and
  // sensitivity (`target` `integration:<id>`), and an agent's context-memory
  // mode (`target` `agent:<slug>`).
  | 'discretion.readership_change'
  | 'agent.context_memory_change'
  // #2066 — per-agent settings of the agent's archetype (a facilitator's
  // default methods and reminder policy).
  | 'agent.archetype_settings_change';

/**
 * #1329 — the actions a PLUGIN may write via
 * `ctx.operatorAuth.recordAdminAction`, who may write them and what they may
 * point at. Keyed on action AND plugin: a plugin must never be able to forge
 * a kernel event (`user.delete`, `auth.provider_disable`) or another plugin's
 * event into the ledger an incident responder trusts.
 */
const API_KEY_TARGET = /^api-key:[0-9a-f-]{36}$/;
const API_KEY_PLUGINS: readonly string[] = ['@idaria/channel-api'];

export const PLUGIN_AUDIT_POLICY: Readonly<
  Partial<Record<AuditAction, { readonly plugins: readonly string[]; readonly target: RegExp }>>
> = {
  'api_key.create': { plugins: API_KEY_PLUGINS, target: API_KEY_TARGET },
  'api_key.revoke': { plugins: API_KEY_PLUGINS, target: API_KEY_TARGET },
  'api_key.delete': { plugins: API_KEY_PLUGINS, target: API_KEY_TARGET },
};

/** True when `pluginId` may write `action` against `target`. */
export function isPluginAuditAllowed(pluginId: string, action: string, target: string): boolean {
  const policy = (PLUGIN_AUDIT_POLICY as Record<string, (typeof PLUGIN_AUDIT_POLICY)[AuditAction]>)[
    action
  ];
  return !!policy && policy.plugins.includes(pluginId) && policy.target.test(target);
}


export interface AuditActor {
  id?: string;
  email?: string;
}

/** The label of a kernel job that acts without a user: `system:<name>`. */
export type SystemActorLabel = `system:${string}`;

/**
 * The actor of a row a kernel job writes on its own (no request, no user),
 * e.g. `system:auto-classifier`. `actor_id` is a uuid column (#775), so the
 * label goes to `email`, the free-text column — like `auditActorFromLabel`
 * does for any non-uuid label — and stays distinguishable from a person by
 * its `system:` prefix.
 */
export function systemAuditActor(label: SystemActorLabel): AuditActor {
  return { email: label };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The actor of a row whose writer only has a free-form label: a users.id, an
 * email, or a system name such as `conductor-ephemeral-reaper`. Only a uuid
 * goes to `id` — anything else in the uuid column makes the INSERT fail and
 * the row is lost (#775) — and the label is kept in `email`, the free-text
 * column, so it is not lost either.
 */
export function auditActorFromLabel(label: string | undefined): AuditActor {
  if (!label) return {};
  return UUID_RE.test(label) ? { id: label } : { email: label };
}

/**
 * #1315 — THE actor of an audit row written on behalf of a signed-in user.
 * Every writer that has a request uses this, so no event type can drift into
 * its own convention again.
 *
 * `id` is the `users.id` the session was minted for (claim `uid`) — the same
 * uuid `auth.session_renew` and `auth.first_admin_create` store. Not
 * `idaria_user_id` (the knowledge-graph cluster id, another namespace) and
 * not `sub` (an email for local accounts — #775: an email in the uuid column
 * makes the INSERT fail). A token minted before `uid` existed yields no id,
 * never a guess. `email` is denormalised for reading the trail.
 *
 * No session (a public route, a test harness) → `{}`, the system actor.
 */
export function auditActorFromRequest(req: Request): AuditActor {
  const session = req.session;
  if (!session) return {};
  const uid = session.uid;
  return {
    ...(typeof uid === 'string' && UUID_RE.test(uid) ? { id: uid } : {}),
    ...(session.email ? { email: session.email } : {}),
  };
}

export interface AuditEntryInput {
  actor: AuditActor;
  action: AuditAction;
  /** Entity ref: 'user:<uuid>' | 'provider:<id>'. Free-form so future
   *  actions don't need a schema bump. */
  target: string;
  before?: unknown;
  after?: unknown;
}

/** A missing snapshot must not prevent an otherwise valid operator mutation. */
export async function readOperatorAuditState<T>(read: () => Promise<T>): Promise<T | 'unknown'> {
  try {
    return await read();
  } catch {
    console.error('[admin-audit] could not read the prior state');
    return 'unknown';
  }
}

/** Record a completed operator mutation without changing its outcome. */
export async function recordOperatorAudit(
  audit: Pick<AdminAuditLog, 'record'> | undefined,
  req: Request,
  entry: Omit<AuditEntryInput, 'actor'>,
): Promise<void> {
  if (!audit) return;
  try {
    await audit.record({ ...entry, actor: auditActorFromRequest(req) });
  } catch {
    // The database error itself can include payload data.
    console.error(`[admin-audit] failed to record ${entry.action}`);
  }
}

export interface AuditEntry {
  id: string;
  actorId: string | null;
  actorEmail: string | null;
  action: string;
  target: string;
  before: unknown;
  after: unknown;
  createdAt: Date;
}

interface AuditRow {
  id: string;
  actor_id: string | null;
  actor_email: string | null;
  action: string;
  target: string;
  before: unknown;
  after: unknown;
  created_at: Date;
}

/**
 * The INSERT for one audit row, as text + values. Shared by
 * `AdminAuditLog.record` (its own pool query) and by writers that must put
 * the row into a transaction they already hold (`UserStore.createFirstAdmin`),
 * so the column mapping exists exactly once.
 */
export function auditInsertStatement(entry: AuditEntryInput): {
  text: string;
  values: unknown[];
} {
  return {
    text: `INSERT INTO admin_audit (actor_id, actor_email, action, target, before, after)
       VALUES ($1, $2, $3, $4, $5, $6)`,
    values: [
      entry.actor.id ?? null,
      entry.actor.email ?? null,
      entry.action,
      entry.target,
      entry.before === undefined ? null : JSON.stringify(entry.before),
      entry.after === undefined ? null : JSON.stringify(entry.after),
    ],
  };
}

export class AdminAuditLog {
  constructor(private readonly pool: Pool) {}

  async record(entry: AuditEntryInput): Promise<void> {
    const { text, values } = auditInsertStatement(entry);
    await this.pool.query(text, values);
  }

  /**
   * Newest first. `action` is an exact action (`user.create`) or a prefix
   * ending in `.` (`user.`); `actorId` filters on the uuid. Both are bound
   * parameters — the prefix's LIKE metacharacters are escaped, so `_` in an
   * action name matches only itself.
   */
  async list(opts: AuditListOptions = {}): Promise<AuditEntry[]> {
    const limit = Math.max(1, Math.min(opts.limit ?? 100, 500));
    const offset = Math.max(0, opts.offset ?? 0);
    const where: string[] = [];
    const values: unknown[] = [];
    if (opts.action !== undefined) {
      if (opts.action.endsWith('.')) {
        values.push(`${escapeLike(opts.action)}%`);
        // Backslash is Postgres's default LIKE escape — no ESCAPE clause, so the
        // text does not depend on standard_conforming_strings.
        where.push(`action LIKE $${String(values.length)}`);
      } else {
        values.push(opts.action);
        where.push(`action = $${String(values.length)}`);
      }
    }
    if (opts.actorId !== undefined) {
      values.push(opts.actorId);
      where.push(`actor_id = $${String(values.length)}`);
    }
    values.push(limit, offset);
    const res = await this.pool.query<AuditRow>(
      `SELECT * FROM admin_audit
       ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY created_at DESC, id DESC
       LIMIT $${String(values.length - 1)} OFFSET $${String(values.length)}`,
      values,
    );
    return res.rows.map(rowToEntry);
  }
}

export interface AuditListOptions {
  limit?: number;
  offset?: number;
  action?: string;
  actorId?: string;
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (c) => `\\${c}`);
}

function rowToEntry(row: AuditRow): AuditEntry {
  return {
    id: row.id,
    actorId: row.actor_id,
    actorEmail: row.actor_email,
    action: row.action,
    target: row.target,
    before: row.before,
    after: row.after,
    createdAt: row.created_at,
  };
}

/**
 * #1707 — the Conductor webhook administration actions an admin route may record.
 * A discriminated pair, so a route cannot invent an action name the `AuditAction`
 * union has never heard of: {@link webhookChangeAuditEntry} derives the string.
 */
export type WebhookAuditEvent =
  | { kind: 'endpoint'; change: 'create' | 'rotate_secret' | 'status' | 'delete' }
  | { kind: 'subscription'; change: 'create' | 'rotate_secret' | 'status' | 'delete' | 'payload_scope' };

/** What the route knows: which object changed and how. */
export type WebhookAuditChange = WebhookAuditEvent & {
  /** Endpoint id or subscription uuid — the free-text `target`, never a secret. */
  id: string;
  before?: unknown;
  after?: unknown;
};

/** …plus who did it, which only the request can supply. */
export type WebhookAuditEntryInput = WebhookAuditChange & {
  actor: string;
  /** The session's idaria user uuid when there is one — see #775: `actor` is the SUB
   *  (an email under local auth) and must never reach the uuid `admin_audit.actor_id`. */
  actorUserId?: string;
};

function webhookAuditAction(event: WebhookAuditEvent): AuditAction {
  if (event.kind === 'endpoint') {
    switch (event.change) {
      case 'create':
        return 'conductor.webhook_endpoint_create';
      case 'rotate_secret':
        return 'conductor.webhook_endpoint_rotate_secret';
      case 'status':
        return 'conductor.webhook_endpoint_status';
      case 'delete':
        return 'conductor.webhook_endpoint_delete';
    }
  }
  switch (event.change) {
    case 'create':
      return 'conductor.webhook_subscription_create';
    case 'rotate_secret':
      return 'conductor.webhook_subscription_rotate_secret';
    case 'status':
      return 'conductor.webhook_subscription_status';
    case 'delete':
      return 'conductor.webhook_subscription_delete';
    case 'payload_scope':
      return 'conductor.webhook_subscription_payload_scope';
  }
}

/**
 * #1707 — map a Conductor webhook administration action to an audit entry.
 *
 * Same discipline as {@link roleChangeAuditEntry}: the uuid reaches `actor_id` only
 * when the session actually carried one, and the caller's actor label (session email,
 * else the sub) goes to the free-text `actor_email` — putting an email into the uuid
 * column is what silently emptied the #759 trail (see #775).
 *
 * `before`/`after` are whatever the route chose to record (url, event id, enabled
 * state, payload scope) and must NEVER carry the signing secret or a delivery payload.
 */
export function webhookChangeAuditEntry(entry: WebhookAuditEntryInput): AuditEntryInput {
  return {
    actor: { id: entry.actorUserId, email: entry.actor },
    action: webhookAuditAction(entry),
    target: `conductor-webhook-${entry.kind}:${entry.id}`,
    ...(entry.before === undefined ? {} : { before: entry.before }),
    ...(entry.after === undefined ? {} : { after: entry.after }),
  };
}


/**
 * #775 — map a conductor role-holder change to an audit entry WITHOUT ever
 * putting a non-uuid into `actor_id`.
 *
 * The bug this fixes: the index.ts closure passed the session sub (an email,
 * e.g. `demo@byte5.de`) as `actor.id`; `admin_audit.actor_id` is a uuid
 * column, so EVERY write failed — loudly in the log, but the audit trail for
 * baton moves (the entire point of #759) stayed empty on any install using
 * email subs, i.e. the normal local-auth case.
 *
 * Mapping: the uuid goes to `id` only when the session actually carried one;
 * the caller's actor label (the session email, else the sub) goes to `email`;
 * for the `'operator'` fallback it is the only place the actor can be
 * preserved at all (the column is free-text, like `target`).
 */
export function roleChangeAuditEntry(entry: {
  actor: string;
  actorUserId?: string;
  roleKey: string;
  action: 'add' | 'remove';
  holderId: string;
  holdersAfter: readonly string[];
}): AuditEntryInput {
  return {
    actor: { id: entry.actorUserId, email: entry.actor || undefined },
    action: 'conductor.role_holders_change',
    target: `conductor-role:${entry.roleKey}`,
    before: { action: entry.action, holderId: entry.holderId },
    after: { holders: [...entry.holdersAfter] },
  };
}
