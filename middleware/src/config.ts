import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { z } from 'zod';

import type { RegistryConfigEntry } from './api/registry-v1.js';
import { isClientAddressPolicy } from './auth/clientAddress.js';
import { SETUP_TOKEN_MAX_LENGTH, SETUP_TOKEN_MIN_LENGTH } from './auth/setupToken.js';
import { isPublicSchemeMode, isTrustedProxyList } from './http/requestTrust.js';

// Resolve .env relative to this file so the server works from any CWD.
const here = path.dirname(fileURLToPath(import.meta.url));
// From src/ or dist/ the project root is always one directory up.
// `override: true` so .env wins over any pre-set (possibly empty) shell vars.
dotenv.config({ path: path.resolve(here, '..', '.env'), override: true });

/**
 * Optional env var whose *empty* value must be treated as unset rather than
 * validated. Operators (and `compose` `environment:` interpolation of an
 * unset shell var) routinely export `FOO=` to mean "not configured". A plain
 * `z.string().url().optional()` / `.min(32).optional()` crashes boot on `FOO=`
 * because an empty string is a *present* value that still runs the inner
 * constraint. `z.preprocess` runs the empty→undefined coercion BEFORE the
 * inner schema, so `.optional()` short-circuits for blanks while real values
 * are still format-checked. Mirrors the inline DATABASE_URL transform below.
 */
const optionalNonEmpty = <T extends z.ZodTypeAny>(inner: T) =>
  z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
    inner.optional(),
  );

/** A boolean env flag, off by default — the `'true'|'false'` string pattern used
 *  across this schema (an unset var short-circuits to `false`). */
const devFlag = () =>
  z
    .enum(['true', 'false'])
    .transform((v) => v === 'true')
    .default(false);

/** Exported so tests can read a default without going through `process.env`
 *  (which the `.env` file above may override). Boot parses it via `loadConfig`. */
export const ConfigSchema = z.object({
  PORT: z.coerce.number().int().positive().default(3979),

  // Interface to bind. Defaults to dual-stack `::` (all interfaces) so Fly-Edge
  // IPv6 + flycast keep working. A local single-tenant install (e.g. the idaria
  // desktop app) sets `HOST=127.0.0.1` so the kernel is NOT reachable on the LAN
  // — the desktop threat model is loopback-only.
  HOST: z.string().min(1).default('::'),

  // Anthropic SDK — optional since OB-61: the operator can supply the key
  // after boot on the LLM access page (/admin/providers, vault-stored per
  // plugin), so an empty ENV is now a valid state. When unset AND the vault
  // has no key either, the orchestrator + verifier + orchestrator-extras
  // plugins register but their LLM-bound capabilities stay unpublished until
  // the operator connects a provider there, or PATCHes a key via
  // /api/v1/admin/runtime/installed/:id/secrets. (Pre-S4 this said the /setup
  // wizard — that step was removed with the wizard's key field, #1090.)
  ANTHROPIC_API_KEY: z.string().optional(),
  // A CLASS ref by default (resolved against the live model catalog at build
  // time), so a fresh install follows the vendor's current frontier model
  // instead of a version baked into the code. A concrete id still works.
  ORCHESTRATOR_MODEL: z.string().min(1).default('class:frontier'),
  // #1210 — thinking counts toward `max_tokens` on always-thinking models, so
  // size this for thinking PLUS the reply, not for the reply alone. 32_000 is
  // the frontier class's registry `maxTokens`; the orchestrator plugin also
  // floors an older installed config at this value, and the provider seam
  // clamps it back down to whatever the resolved model actually accepts.
  ORCHESTRATOR_MAX_TOKENS: z.coerce.number().int().positive().default(32_000),
  // Live model discovery: how often each connected provider's list-models API
  // is re-read into the catalog (0 = boot only, never periodically).
  LLM_MODEL_DISCOVERY_INTERVAL_MS: z.coerce
    .number()
    .int()
    .nonnegative()
    .default(6 * 60 * 60 * 1000),

  // Per-turn Sonnet/Opus routing (opt-in). When ON, a cheap Haiku classifier
  // picks the model per turn: simple → ROUTING_SIMPLE_MODEL, complex →
  // ROUTING_COMPLEX_MODEL. Seeded into the orchestrator plugin config so it is
  // also editable at runtime via /api/v1/admin/settings. The *_MODEL overrides
  // are optional — the orchestrator falls back to sensible defaults (classifier
  // → TOPIC_CLASSIFIER_MODEL/haiku, simple → SUB_AGENT_MODEL/sonnet, complex →
  // ORCHESTRATOR_MODEL) when they're unset.
  ORCHESTRATOR_MODEL_ROUTING: z
    .enum(['true', 'false'])
    .transform((v) => v === 'true')
    .default(false),
  MODEL_ROUTING_CLASSIFIER_MODEL: z.string().min(1).optional(),
  MODEL_ROUTING_SIMPLE_MODEL: z.string().min(1).optional(),
  MODEL_ROUTING_COMPLEX_MODEL: z.string().min(1).optional(),

  // Sub-agent runtime (Odoo Accounting, Odoo HR, Confluence Playbook). These
  // sub-agents run locally inside the middleware; skill markdown lives under
  // SKILLS_DIR. Model default matches the orchestrator; override to run
  // sub-agents cheaper (Sonnet/Haiku) while keeping the orchestrator on Opus.
  SUB_AGENT_MODEL: z.string().min(1).default('class:frontier'),
  // Half the orchestrator budget (#1210): a sub-agent answers one delegated
  // question rather than composing the turn, but it runs on the same
  // always-thinking class by default, so 4096 bought thinking and nothing else.
  SUB_AGENT_MAX_TOKENS: z.coerce.number().int().positive().default(16_000),
  SUB_AGENT_MAX_ITERATIONS: z.coerce.number().int().positive().default(16),
  // Reasoning effort for sub-agent model calls. Bounds the thinking only —
  // results and answers keep SUB_AGENT_MAX_TOKENS. Unset = no effort sent (the
  // model's default); sent only to models whose catalogue declares the level.
  SUB_AGENT_EFFORT: z.enum(['low', 'medium', 'high', 'xhigh']).optional(),

  // BuilderAgent runtime — its own knob because fill_slot generates whole TS
  // slot bodies (5–15k output tokens for a realistic plugin slot is normal),
  // so it must be tunable without moving every other sub-agent. At the old
  // 4096 the model emitted `{"slotKey":"…","source":"<truncated>` and the SDK
  // aggregator dropped the partial source field, producing zod errors that
  // looked like "Required: source" — see OB-31. Since #1210 raised
  // SUB_AGENT_MAX_TOKENS the two sit at a comparable budget; operators can
  // bump this to the model's max (32k for the frontier class) via env.
  BUILDER_AGENT_MAX_TOKENS: z.coerce.number().int().positive().default(16_384),
  SKILLS_DIR: z.string().min(1).default('../skills'),

  // Memory persistence backend selection.
  //   postgres → @idaria/memory-postgres (PostgresMemoryStore) — requires
  //              DATABASE_URL (the Neon KG provides the shared graphPool the
  //              Postgres store consumes). Without DATABASE_URL the bootstrap
  //              falls back to inmemory.
  //   inmemory → @idaria/memory (InMemoryMemoryStore, RAM-only, DB-less).
  // NO default: when unset the bootstrap derives the default from DATABASE_URL
  // (DATABASE_URL ? postgres : inmemory) — so Postgres is sharp by default
  // whenever a DB is configured. A persisted operator choice (UI) takes
  // precedence over this env value (see bootstrapMemoryFromEnv).
  MEMORY_BACKEND: z.enum(['postgres', 'inmemory']).optional(),
  MEMORY_SEED_DIR: z.string().min(1).default('./seed/memory'),
  MEMORY_SEED_MODE: z.enum(['missing', 'overwrite', 'skip']).default('missing'),

  // Bearer token of the machine-to-machine admin surface at `/api/admin/*`
  // (routes/adminTokenMount.ts — mounted before the `/api` session gate, every
  // use audited as `admin_token.use`). Empty/unset disables it entirely.
  ADMIN_TOKEN: z.string().optional(),

  // Harness admin OAuth (A.1). ADMIN_ALLOWED_EMAILS holds a comma-separated
  // whitelist of byte5 emails that may mint a session. When the list is
  // empty the /api/v1/auth/* routes still run but every Entra sign-in gets
  // 403; local-password accounts are not whitelist-gated and stay the way in.
  // NOTE: the ADMIN_TOKEN surface serves memory priming and health counters
  // only — it has no user or whitelist management.
  ADMIN_ALLOWED_EMAILS: z.string().optional(),

  // OB-49 — provider-aware auth. Comma-separated list of active provider
  // ids ('local', 'entra', or future plugin ids). Default 'local,entra'
  // so any operator who already has MICROSOFT_APP_* wired sees Entra on
  // the login picker out of the box; entra is silently skipped (with a
  // log warning) when those secrets are missing, so a fresh OSS-Demo
  // still lands on a working local-only login page. Override to 'entra'
  // alone to disable local-password sign-in entirely.
  AUTH_PROVIDERS: z.string().default('local,entra'),

  // OB-49 first-boot seed. When the users table is empty AND both vars
  // are set, the bootstrap creates a single admin user with these creds.
  // Otherwise the /api/v1/auth/setup wizard opens and the operator
  // completes setup via the browser. Either path is a one-shot: once any
  // user exists, both paths refuse. The password follows the shared policy
  // (auth/passwordPolicy.ts): shorter than 8 characters falls back to the
  // wizard, longer than 1024 stops the boot before any account is created.
  ADMIN_BOOTSTRAP_EMAIL: z.string().optional(),
  ADMIN_BOOTSTRAP_PASSWORD: z.string().optional(),
  ADMIN_BOOTSTRAP_DISPLAY_NAME: z.string().optional(),
  // Operator authorisation for the first-user wizard: POST /api/v1/auth/setup
  // requires this value in its `setup_token` body field, checked before
  // anything else (auth/setupToken.ts). Unset → the kernel generates a token
  // at boot, stores it in platform_settings so every replica and restart
  // shares it until the first admin exists, and prints it once per boot in
  // the log ("setup token: …"). One-shot like the wizard itself. 16 to 512
  // characters; an empty value means unset (optionalNonEmpty).
  ADMIN_SETUP_TOKEN: optionalNonEmpty(
    z.string().min(SETUP_TOKEN_MIN_LENGTH).max(SETUP_TOKEN_MAX_LENGTH),
  ),
  // Set to 'true' ONLY by the desktop app's supervisor for the kernel it
  // spawns (desktop/src/supervisor.ts). Honoured solely together with a
  // literal loopback HOST: then the first-user wizard needs no setup token,
  // because the kernel is reachable from this machine only. A loopback HOST
  // without this flag still needs the token (a same-host reverse proxy makes
  // a loopback kernel public), and so does this flag without loopback.
  IDARIA_DESKTOP_EMBEDDED: devFlag(),
  // Public origin for the absolute URLs the middleware hands to a browser:
  // the login `return` redirect, the Entra post-logout redirect, plugin flow
  // callbacks (`/bot-api/...`), and — unless their own override is set — the
  // `/api/*` callbacks (AUTH_REDIRECT_URI, MCP_OAUTH_REDIRECT_URI,
  // CONDUCTOR_WEBHOOK_PUBLIC_BASE_URL, TEAMS_PUBLIC_BASE_URL). Point it at the
  // origin users open, so the Set-Cookie from the callback lands on the SAME
  // domain the browser is on. In dev that's the Next.js origin
  // (localhost:3000); the docker-compose stack sets localhost:3333 in
  // `middleware/compose.defaults.env` (#1317). The default below is the port
  // of a from-source run.
  PUBLIC_BASE_URL: z
    .string()
    .url()
    .default('http://localhost:3979'),
  // Spec 004 (FR-B5) — browser-facing origin that plugin flow-callback URLs
  // (`ctx.flows.publicUrl`) resolve against. Defaults to PUBLIC_BASE_URL; set
  // it only when flow callbacks must land on a different origin than the rest
  // of the admin UI (rare). Mirrors the AUTH_REDIRECT_URI precedent.
  FLOW_PUBLIC_BASE_URL: z.string().url().optional(),
  // Epic #459 W9 — absolute redirect URI the MCP OAuth callback lands on. Set
  // only when the callback must resolve on a different origin than
  // FLOW_PUBLIC_BASE_URL/api/v1/operator/mcp-oauth/callback (the default).
  MCP_OAUTH_REDIRECT_URI: z.string().url().optional(),
  // Issue #1342 — stdio MCP servers run as child processes of the middleware,
  // with its OS user, filesystem and network. `false` refuses to save new
  // stdio servers (manual or catalog import) and refuses existing stdio rows
  // at connect time, so no process is spawned. Default on (backwards-compatible).
  MCP_STDIO_ENABLED: z
    .enum(['true', 'false'])
    .transform((v) => v === 'true')
    .default(true),
  // #2306 / ADR-0270 — OS user every stdio MCP child runs as, through
  // `sudo -n -E -H -u <user>`. The container image sets `idaria-mcp` (own UID,
  // no access to the 0700 data directory or the middleware's /proc environ).
  // Set: a stdio connect is refused (`stdio_isolation_unavailable`) when the
  // switch does not work — never a silent fallback. Unset (from-source,
  // desktop): the child runs as the middleware's user; its env is scrubbed
  // either way. An empty value means unset.
  // Same grammar as `MCP_STDIO_RUN_AS_PATTERN` (@idaria/orchestrator).
  MCP_STDIO_RUN_AS: optionalNonEmpty(z.string().regex(/^[a-z_][a-z0-9_-]{0,31}$/)),
  // ADR-0333 — most web chat uploads one account may hold across its chats
  // (`429 chat_upload.account_limit` beyond). Default 200 × 25 MiB per file.
  WEB_CHAT_UPLOADS_PER_ACCOUNT: z.coerce.number().int().positive().default(200),
  // Absolute URL Azure AD redirects to after login. MUST be registered
  // verbatim in the MS365 App Registration. In prod: middleware's own
  // /api/v1/auth/callback. In dev: http://localhost:3000/bot-api/v1/auth/callback
  // so Next's rewrite forwards the callback back into the middleware while
  // keeping the browser on localhost:3000 for the cookie.
  AUTH_REDIRECT_URI: z.string().url().optional(),
  // Path we bounce users to after a successful login when no ?return param
  // was supplied. Defaults to `/` because the admin UI's root is the chat
  // landing page.
  AUTH_DEFAULT_RETURN_PATH: z.string().default('/'),
  // #965 — absolute cap on an admin-UI session renewal chain, in hours,
  // measured from the ORIGINAL sign-in (`auth_time`), not from the last
  // renewal. Each login or "I'm still here" renewal grants a 4h window;
  // renewals stop once the cap is reached and the operator signs in again.
  // Lower bound 4 = the fixed login window (a smaller cap would be
  // meaningless); upper bound one week.
  AUTH_SESSION_MAX_LIFETIME_HOURS: z.coerce.number().min(4).max(168).default(12),
  // Channel WebSockets (canvas): a frame reaches its plugin only on a session
  // check that started at most this many ms before the frame arrived; an
  // older verdict is re-checked first (one users-row read) while the frame
  // waits. This bounds how long a revocation made on another replica takes to
  // stop an open socket. 0 = check before every frame; at most 60 s, the
  // idle-socket sweep. An empty value means the default, not 0 (coercion
  // would read "" as 0).
  WS_SESSION_FRAME_RECHECK_MS: z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
    z.coerce.number().int().min(0).max(60_000).default(5_000),
  ),
  // Which hops may speak for the client (#1310, §10o). Comma-separated
  // addresses and/or `IP/bits` blocks, or `loopback`|`linklocal`|
  // `uniquelocal`. This becomes Express's `trust proxy`, so it decides whether
  // `req.secure` / `req.protocol` / `req.hostname` / `req.ip` believe the
  // request's `X-Forwarded-*` headers — and with them whether the auth
  // cookies get `Secure`. Empty (the default) = `none`: trust no hop, believe
  // no forwarded header. NOT a hop count: Express counts hops from the server
  // INCLUDING the immediate peer, so `1` trusts a client that connects
  // directly and believes its forged header — the schema rejects a bare
  // number for that reason. Set it to the address of the reverse proxy in
  // front of this process (web-ui's container address, your Caddy/Traefik/
  // nginx, the platform edge); `loopback` for a desktop install, where the
  // caveat is that anything else on loopback is then trusted too.
  TRUSTED_PROXY_ADDRESSES: z
    .string()
    .default('')
    .transform((v) => v.trim())
    .refine(
      isTrustedProxyList,
      'must be empty/none, or up to 16 comma-separated IPs, IP/bits blocks or loopback|linklocal|uniquelocal (not a hop count)',
    ),
  // The scheme clients reach this deployment over (#1310, §10o). Governs every
  // scheme-shaped decision in the process: the `Secure` flag on the session,
  // login-device and PKCE cookies, and the `https`/`wss` URLs the pairing
  // descriptor hands out. `auto` (the default) follows the connection via
  // `req.secure`, which honours `X-Forwarded-Proto` only from the hops
  // TRUSTED_PROXY_ADDRESSES names. `https` for a reverse proxy that terminates
  // TLS but sets no `X-Forwarded-Proto` — `auto` cannot tell that apart from
  // genuine plain HTTP, and trusting the header from every sender is the bug
  // this replaced. `http` for a deployment that is plain HTTP on purpose.
  // One setting rather than a cookie-only flag because a deployment that
  // declares HTTPS for its cookies must advertise HTTPS in its pairing URLs
  // too; a `ws://` URL on an HTTPS page is blocked as mixed content.
  PUBLIC_SCHEME: z
    .string()
    .default('auto')
    .transform((v) => (v.trim() === '' ? 'auto' : v.trim()))
    .refine(isPublicSchemeMode, 'must be auto, https or http'),
  // Password sign-in rate limit (docs/security-architecture.md §10m): where
  // the limiter takes a client's address from. `socket` = the TCP peer, which
  // cannot be forged (default; behind a proxy every client shares the proxy's
  // address, and the limiter treats it as shared). `xff:<n>` = the n-th
  // X-Forwarded-For entry counted from the RIGHT — set n to the number of
  // trusted proxies that APPEND the client to the header (a Caddy, Traefik or
  // suitably configured nginx in front of web-ui: xff:1). `header:<name>` = a
  // header the edge SETS: on Fly.io header:Fly-Client-IP, NOT xff:1 — Fly
  // puts the app's own address right-most. Never the left-most
  // X-Forwarded-For entry, which the client writes. Empty = the default.
  AUTH_LOGIN_CLIENT_ADDRESS: z
    .string()
    .default('socket')
    .transform((v) => (v.trim() === '' ? 'socket' : v.trim()))
    .refine(isClientAddressPolicy, 'must be socket, xff:<1..8> or header:<name>'),
  // IPv6 clients are keyed by this many leading bits: one host controls its
  // whole /64. A /56 holds 256 /64s and a /48 65,536, so an attacker with a
  // whole allocation brings that many client keys; 48 or 56 folds it into one
  // key, at the price of lumping together unrelated clients that share it.
  AUTH_LOGIN_IPV6_PREFIX: z.coerce.number().int().min(32).max(64).default(64),
  // Concurrent argon2 verifications password sign-in (and the setup wizard's
  // hash) may run before further attempts get 503 auth.busy. One of them is
  // kept for browsers with a sign-in device cookie (none when this is 1).
  // Each needs 19 MiB and a libuv threadpool thread (UV_THREADPOOL_SIZE,
  // default 4), so slots beyond the pool size only queue. 1..16:
  // 16 × 19 MiB ≈ 300 MiB.
  AUTH_LOGIN_MAX_INFLIGHT: z.coerce.number().int().min(1).max(16).default(4),

  // Friction-free desktop pairing (#293). The server owns the mapping
  // "human-facing URL → canvas transport URL"; these knobs let one config
  // serve every deployment shape without code-level topology lock-in.
  //
  // IDARIA_UI_PUBLIC_WS_URL — absolute `wss://…/idaria-ui/canvas` the desktop
  // app should connect to. Leave unset for LAN / single-service hosts (the
  // discovery endpoint derives it from the request origin). Set it in a SPLIT
  // deployment where the operator front and the canvas transport are on
  // different hosts (e.g. the Fly operator/middleware split) so discovery
  // hands the client the transport host it cannot otherwise guess.
  IDARIA_UI_PUBLIC_WS_URL: optionalNonEmpty(z.string().url()),
  // Human label advertised over mDNS + returned in the pairing descriptor.
  // Defaults to the request host when unset.
  IDARIA_UI_INSTANCE_NAME: optionalNonEmpty(z.string()),
  // Advertise `_idaria._tcp` on the LAN for zero-config discovery. On by
  // default for self-hosters; harmless to leave on where there is no LAN
  // reachability (Fly), but set to `false` to silence the responder there.
  // The desktop shell sets `false` (OM-70): on a single-user machine there is
  // nothing to discover, and the responder used to claim the Mac's own `.local`
  // name so macOS renamed the machine on every start.
  IDARIA_UI_MDNS_ENABLED: z
    .enum(['true', 'false'])
    .transform((v) => v === 'true')
    .default(true),

  // #575 / #2048 — enforce the audience floor: a room may only do what EVERY
  // participant may do. ON by default since #2048 (spec 2042 G15): a person
  // who cannot be resolved closes the room, and an explicit prohibition from
  // /api/v1/admin/audience-grants binds the whole room. What an ordinary,
  // resolved person may do by default is AUDIENCE_BASELINE_GRANTS below.
  // `false` switches every guard off (the pre-#2048 behaviour); consultations
  // between agents need the floor and are refused without it (spec §5.4).
  AUDIENCE_FLOOR_ENABLED: z
    .enum(['true', 'false'])
    .transform((v) => v === 'true')
    .default(true),

  // #2048 — what every resolved person holds before any explicit grant:
  //  - `member` (default): any tool the agent itself was granted (`tool:*`),
  //    recall and attachment reads; narrowed per person or role by explicit
  //    prohibitions. Works without Postgres (prohibitions then cannot be
  //    stored, so only the baseline applies).
  //  - `none`: the strict #575 reading — only explicit grants count, so an
  //    empty grant table refuses every tool in every room. Needs Postgres;
  //    seed the grants BEFORE switching to it.
  AUDIENCE_BASELINE_GRANTS: z.enum(['member', 'none']).default('member'),

  // #575 — read the audience floor's host policy as an ALLOW-LIST rather than
  // as prohibitions only.
  //
  // Off by default, and this default is not caution — it is the difference
  // between a usable feature and a broken deployment. Outbound hosts are
  // granted by a plugin's MANIFEST (`permissions.network.outbound`), never by
  // the grant store. Switching this on means every host a room may reach must
  // ALSO be granted through the floor, per principal, and anything not granted
  // is refused. Grant `net:*` to principals who should stay unrestricted, and
  // `net:<host>` for the narrow ones, BEFORE setting this.
  //
  // Requires AUDIENCE_FLOOR_ENABLED; without a floor there is no room to
  // intersect and the setting does nothing.
  AUDIENCE_HOST_ALLOWLIST_ENABLED: z
    .enum(['true', 'false'])
    .transform((v) => v === 'true')
    .default(false),

  // Local-dev endpoints (raw graph browser, memory browser, …) under /api/dev.
  //
  // Issue #669: these used to mount WITHOUT authentication, so this flag alone
  // published knowledge-graph state — and three destructive maintenance sweeps —
  // to anyone who knew the path. They now sit behind the same operator session
  // gate as every other /api route, and the KG-Lifecycle / priorities operator
  // pages moved to /api/v1/admin/kg-* so they no longer need this flag at all.
  // Still dev scaffolding: leave it off unless you are iterating on the
  // Next.js dev UI against a local middleware.
  DEV_ENDPOINTS_ENABLED: z
    .enum(['true', 'false'])
    .transform((v) => v === 'true')
    .default(false),

  // Issue #669 — belt-and-braces for /api/dev: refuse any request that did not
  // arrive over a loopback socket (403), on top of the session gate. Off by
  // default because a containerised dev setup proxies through the Next.js
  // server from a non-loopback address. See auth/loopbackOnly.ts.
  DEV_ENDPOINTS_LOOPBACK_ONLY: z
    .enum(['true', 'false'])
    .transform((v) => v === 'true')
    .default(false),

  // Issue #437 — Conductor's generic inbound webhook route (`POST /api/hooks/:endpointId`).
  // Per-endpoint secrets already gate every request (Vault-backed, see webhookEndpointStore.ts);
  // this is the operator-facing global kill switch over that route.
  CONDUCTOR_WEBHOOKS_ENABLED: z
    .enum(['true', 'false'])
    .transform((v) => v === 'true')
    .default(true),
  // Per-endpoint cap over a rolling minute — closes the gap dedupe alone leaves open
  // (a correctly-signed sender can mint a fresh delivery id on every call, so it
  // would otherwise start an unbounded number of workflow runs). Enforced atomically
  // in ConductorWebhookEndpointStore.claim(), same transaction as the dedupe insert.
  CONDUCTOR_WEBHOOK_MAX_DELIVERIES_PER_MINUTE: z.coerce.number().int().positive().default(60),
  // Review finding: the operator UI must show the inbound endpoint URL
  // (`/api/hooks/:endpointId`) as an address the sender can ACTUALLY reach — the
  // middleware's own base URL, not `window.location.origin` (in the standard local
  // dev setup that's the Next.js dev server, which only proxies `/bot-api/*` per
  // `web-ui/next.config.ts`; `/api/hooks/*` there 404s). Same fallback shape as
  // `FLOW_PUBLIC_BASE_URL ?? PUBLIC_BASE_URL`: set this only when the inbound
  // webhook route must be advertised on a different origin than the rest of the
  // admin UI (e.g. PUBLIC_BASE_URL is deliberately the browser-facing Next.js
  // origin in dev, while the webhook route only ever lives on the middleware).
  CONDUCTOR_WEBHOOK_PUBLIC_BASE_URL: z.string().url().optional(),

  // Issue #1707 — inbound replay window. An inbound request carried a signature and
  // a delivery id but no timestamp, so a captured request stayed valid forever and
  // only the delivery-id ledger stopped a literal repeat. A sender may now stamp
  // `X-Webhook-Timestamp` (unix seconds) and sign `<timestamp>.<body>`; this is how
  // far that stamp may be from the server's clock, in BOTH directions (a far-future
  // stamp is a capture that stays valid until that time arrives).
  CONDUCTOR_WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS: z.coerce.number().int().positive().default(300),
  // The legacy path (no timestamp ⇒ signature over the bare body) stays open by
  // default so senders that predate the header keep working. Replay protection is
  // only actually CLOSED with this on — flip it once every sender stamps.
  CONDUCTOR_WEBHOOK_REQUIRE_TIMESTAMP: z
    .enum(['true', 'false'])
    .transform((v) => v === 'true')
    .default(false),
  // Issue #1707 — rotation grace for an inbound endpoint secret. Rotation used to
  // take effect instantly: the sender's next request with the old secret answered
  // 401, so every rotation was an outage until the sender had been reconfigured. The
  // superseded secret now stays valid this long (0 = the old instant cutover; the
  // route's `?immediate=true` forces that per call, for a rotation that is itself the
  // response to a leak).
  CONDUCTOR_WEBHOOK_SECRET_GRACE_SECONDS: z.coerce.number().int().nonnegative().default(3600),
  // Issue #1707 — retention for stored outbound delivery payloads
  // (`conductor_webhook_deliveries.payload`, kept for the lifetime of the install
  // before this, run context included). The payload is redacted down to
  // `{runId, status, redacted}` at the first age and the terminal row is deleted at
  // the second. Both clamped in `conductor/webhookRetention.ts` — the floor keeps the
  // sweep outside the retry worker's 24h reconciliation lookback, which would
  // otherwise recreate a row this deleted and re-send a delivered webhook.
  CONDUCTOR_WEBHOOK_PAYLOAD_RETENTION_DAYS: z.coerce.number().int().positive().default(30),
  CONDUCTOR_WEBHOOK_DELIVERY_RETENTION_DAYS: z.coerce.number().int().positive().default(180),

  // #330 — guardrails for agent-generated ephemeral workflows
  // (conductor.createEphemeralRun): a mandatory, clamped TTL plus per-agent
  // concurrency and creation-rate caps make runaway generation structurally
  // impossible; the reaper poll disposes of expired/terminal scaffolds.
  CONDUCTOR_EPHEMERAL_DEFAULT_TTL_MS: z.coerce.number().int().positive().default(24 * 60 * 60 * 1000),
  CONDUCTOR_EPHEMERAL_MAX_TTL_MS: z.coerce.number().int().positive().default(7 * 24 * 60 * 60 * 1000),
  CONDUCTOR_EPHEMERAL_MAX_ACTIVE_PER_AGENT: z.coerce.number().int().positive().default(3),
  CONDUCTOR_EPHEMERAL_MAX_CREATES_PER_HOUR: z.coerce.number().int().positive().default(10),
  CONDUCTOR_EPHEMERAL_REAPER_INTERVAL_MS: z.coerce.number().int().positive().default(60_000),

  // #757 — bounded retention for persisted per-turn privacy receipts
  // (`turn_receipts`). The payload is PII-free (counts only) but turn_id +
  // scope are personal-data linkage, so rows are reaped after this many days.
  RECEIPT_RETENTION_DAYS: z.coerce.number().int().positive().default(90),
  // #2043 — retention of stored inbound conversation messages
  // ('conversationMessages@2'). Events outlive the END of their subscription
  // by the grace period; once it has ended they also go after the maximum
  // age. Nothing of a running process is removed by age.
  // The engine plugin keeps its own record.
  CONVERSATION_MESSAGES_GRACE_MS: z.coerce.number().int().nonnegative().default(6 * 60 * 60 * 1000),
  // Always bounded: there is no "keep forever" (a subscription that is never
  // ended would grow without limit).
  CONVERSATION_MESSAGES_MAX_AGE_DAYS: z.coerce.number().int().positive().default(30),
  // How other machines learn of a subscribe / unsubscribe: LISTEN on the
  // table's NOTIFY (one pooled connection) plus a periodic reconcile, which is
  // also where the kernel ends subscriptions whose ground is gone.
  CONVERSATION_MESSAGES_LISTEN: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
  CONVERSATION_MESSAGES_RECONCILE_INTERVAL_MS: z.coerce.number().int().positive().default(60_000),
  CONVERSATION_MESSAGES_PURGE_INTERVAL_MS: z.coerce.number().int().positive().default(10 * 60 * 1000),
  // #2090 — execution scopes of archetype plugins. A `configuring` scope (the
  // time between the start request and the handshake) lasts at most this
  // long; then the facilitation ends as aborted (spec 2043 §0, default 72 h).
  EXECUTION_SCOPE_CONFIGURING_MAX_HOURS: z.coerce.number().int().positive().max(24 * 30).default(72),
  // How often scopes past their deadline are ended and reservations of
  // processes without an open scope released.
  EXECUTION_SCOPE_SWEEP_INTERVAL_MS: z.coerce.number().int().positive().default(60_000),
  // #2043 — ceiling on kernel-run turns ('agentTurn@2') per agent and minute;
  // a loop in an engine plugin must not spend without bound. 0 = no ceiling.
  AGENT_TURN_MAX_PER_MINUTE: z.coerce.number().int().nonnegative().default(60),
  // #2082 — agent-owned triggers (spec 2042 §5.12). Instance caps the harness
  // enforces on every hook, wakeup and timer; no prompt or plugin can lift
  // them. TRIGGERS_ENABLED=false is a config-level stop: nothing fires —
  // also no routine, Agent Builder schedule or memory consolidation, which
  // fire through triggers (the operator's live kill switch is
  // /api/v1/operator/execution).
  TRIGGERS_ENABLED: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
  TRIGGER_TICK_MS: z.coerce.number().int().min(1_000).default(15_000),
  TRIGGER_LEASE_MS: z.coerce.number().int().min(60_000).default(20 * 60_000),
  TRIGGER_ONE_SHOT_MAX_DAYS: z.coerce.number().int().positive().max(365).default(90),
  TRIGGER_RECURRING_MAX_DAYS: z.coerce.number().int().positive().max(365).default(30),
  TRIGGER_MIN_INTERVAL_MINUTES: z.coerce.number().int().positive().default(15),
  TRIGGER_MIN_INTERVAL_LIVE_MINUTES: z.coerce.number().int().positive().default(1),
  TRIGGER_MAX_ACTIVE_PER_AGENT: z.coerce.number().int().positive().default(50),
  TRIGGER_MAX_USD_PER_FIRING: z.coerce.number().nonnegative().default(1),
  TRIGGER_MAX_USD_PER_TRIGGER: z.coerce.number().nonnegative().default(20),
  TRIGGER_MONTHLY_USD_PER_AGENT: z.coerce.number().nonnegative().default(25),
  TRIGGER_MONTHLY_USD_PER_INSTANCE: z.coerce.number().nonnegative().default(200),
  // #1035 — instance defaults of a recipient's communication profile for
  // proactive messages: quiet hours (`HH:MM-HH:MM` or `off`), their time zone,
  // and messages per hour. A recipient profile overrides them.
  PROACTIVE_QUIET_HOURS: z.string().default('22:00-07:00'),
  PROACTIVE_TIMEZONE: z.string().default('Europe/Berlin'),
  PROACTIVE_MAX_PER_HOUR: z.coerce.number().int().nonnegative().default(6),

  // #758 — Ed25519 checkpoint signing for the receipt hash chain. The
  // private key (base64 PKCS#8 DER; generate with
  // scripts/generate-audit-signing-key.mjs) lives HERE — env / secret
  // manager — never in Postgres: the admin the chain defends against must
  // not be able to re-sign a rewritten chain. Absent ⇒ the chain still
  // builds, but no signed checkpoints are produced (logged loudly at boot).
  AUDIT_SIGNING_KEY: z.string().optional(),
  AUDIT_CHECKPOINT_INTERVAL_MINUTES: z.coerce.number().int().positive().default(60),
  // Optional external anchor: checkpoint JSONL appended OUTSIDE the DB —
  // point it at storage the DB admin cannot rewrite (WORM/S3 sync).
  AUDIT_ANCHOR_PATH: z.string().optional(),

  // Postgres connection string for the Neon-backed knowledge graph.
  // When set, `bootstrapKnowledgeGraphFromEnv` installs the
  // harness-knowledge-graph-neon sibling; when unset, the inmemory
  // sibling is installed. Empty-string is treated as unset (operator
  // typically exports `""` to mean "no backend"). The neon plugin
  // reads its effective DSN from installed.json config (set by
  // bootstrap) — this Config field is the input boundary at process
  // start, not the persistent storage. (S+12.5-3 additionally
  // migrates the persistent storage from installed.json → Vault.)
  DATABASE_URL: z
    .string()
    .optional()
    .transform((v) => (v && v.length > 0 ? v : undefined)),
  // The same database WITHOUT a transaction-mode connection pooler, for the
  // one thing that needs a server session of its own: LISTEN. Optional. For
  // a Neon `-pooler` address the direct host is derived when this is unset;
  // behind any other pooler set it, or set CONVERSATION_MESSAGES_LISTEN=false
  // (the periodic reconcile then carries subscription changes alone).
  // #2088 — how long a deleted agent's tombstone (its row and everything that
  // references it) is kept before the operator can purge it without typing a
  // confirmation. A purge is always an explicit action; this is not a timer
  // that deletes anything.
  AGENT_TOMBSTONE_RETENTION_DAYS: z.coerce.number().int().min(0).default(30),
  DATABASE_URL_DIRECT: z
    .string()
    .optional()
    .transform((v) => (v && v.length > 0 ? v : undefined)),

  // Knowledge-graph tenant scope. Same value the NeonKnowledgeGraph reads
  // directly from process.env; declared here too so the diagram service can
  // use it as the cache-key prefix without a parallel env read.
  GRAPH_TENANT_ID: z.string().min(1).default('default'),

  // Microsoft Bot Framework / Teams. When MICROSOFT_APP_ID is empty/unset,
  // the /api/messages endpoint is not mounted — useful for local dev.
  MICROSOFT_APP_ID: z.string().optional(),
  MICROSOFT_APP_PASSWORD: z.string().optional(),
  MICROSOFT_APP_TYPE: z
    .enum(['MultiTenant', 'SingleTenant', 'UserAssignedMSI'])
    .default('MultiTenant'),
  MICROSOFT_APP_TENANT_ID: z.string().optional(),
  /**
   * Legacy: the Bot Framework OAuth connection name now lives in the Teams
   * plugin's setup (`teams_sso_connection_name`). The kernel no longer reads
   * this value; kept so an existing .env still parses.
   */
  TEAMS_SSO_CONNECTION_NAME: z.string().optional(),

  /**
   * W1a (#860) — public base URL the agent factory advertises to Azure as
   * the per-bot Teams messaging endpoint
   * (`<base>/api/teams/<botSlug>/messages`, channel-teams >= 0.20.0) when
   * provisioning bot identities. Optional override in the
   * TELEGRAM_/FLOW_/ATTACHMENT_PUBLIC_BASE_URL tradition: the provisioning
   * wiring falls back to PUBLIC_BASE_URL, so set this only when Bot
   * Framework traffic reaches the middleware under a different host than
   * the browser-facing UI. Consumed where the provisioning job runner is
   * constructed — it is bound into the teamsProvisioner accessor's
   * messaging-endpoint URL builder, never string-built elsewhere.
   */
  TEAMS_PUBLIC_BASE_URL: z.string().url().optional(),

  // Telegram channel env (legacy). The kernel no longer auto-installs a
  // channel from these; the Telegram plugin is installed from the store and
  // configured through its setup form. Kept so an existing .env still parses.
  TELEGRAM_BOT_TOKEN: z.string().optional(),
  TELEGRAM_WEBHOOK_SECRET: z.string().optional(),
  TELEGRAM_PUBLIC_BASE_URL: z.string().url().optional(),

  // Orchestrator safety rails
  MAX_TOOL_ITERATIONS: z.coerce.number().int().positive().default(12),

  // Confluence credentials. When set, the Confluence sub-agent is enabled.
  // Atlassian creds stay in-process — never echoed to any model prompt.
  CONFLUENCE_EMAIL: z.string().email().optional(),
  CONFLUENCE_API_TOKEN: z.string().optional(),
  CONFLUENCE_BASE_URL: z.string().url().optional(),
  CONFLUENCE_SPACE_KEY: z.string().default('HOME'),
  CONFLUENCE_PROXY_MAX_BYTES: z.coerce.number().int().positive().default(200_000),

  // Odoo credentials. When set, the Odoo Accounting + HR sub-agents are enabled.
  ODOO_URL: z.string().url().optional(),
  ODOO_DB: z.string().optional(),
  ODOO_LOGIN: z.string().optional(),
  ODOO_API_KEY: z.string().optional(),
  ODOO_PROXY_MAX_BYTES: z.coerce.number().int().positive().default(500_000),
  // Opt-out of TLS verification for the Odoo connection only. Needed on
  // machines whose cert store doesn't include the ODOO_URL's CA (typical for
  // internal / private-CA-signed instances). Scoped to the Odoo client; does
  // NOT affect Anthropic or any other outgoing call.
  ODOO_INSECURE_TLS: z
    .enum(['true', 'false'])
    .transform((v) => v === 'true')
    .default(false),

  // Diagram rendering (Kroki + Tigris/SeaweedFS). When all required fields are
  // present, the orchestrator exposes `render_diagram` and the middleware
  // mounts the HMAC-signed image-proxy at /diagrams/dl/<key>. Missing values
  // disable the feature cleanly — the rest of the middleware is unaffected.
  KROKI_BASE_URL: optionalNonEmpty(z.string().url()),
  DIAGRAM_URL_SECRET: optionalNonEmpty(z.string().min(32)),
  // Dataset link keys (`datasetLinkKey.ts`): explicit HMAC secret for the
  // per-column `__k_*` keys. Optional — absent, the key is HKDF-derived from
  // VAULT_KEY. Validated here so a too-short value fails at boot, not on the
  // first upload.
  DATASET_LINK_KEY_SECRET: optionalNonEmpty(z.string().min(16)),
  DIAGRAM_PUBLIC_BASE_URL: optionalNonEmpty(z.string().url()),
  // #1975 — 3600 s, the same default the Store install takes from the plugin
  // manifests and ADR-0137 states.
  DIAGRAM_SIGNED_URL_TTL_SEC: z.coerce.number().int().positive().default(3600),
  // Source-spec cap. Must accommodate base64-inlined brand assets (a 150 kB
  // PNG becomes ~200 kB base64), plus the normal Vega-Lite / Graphviz body.
  // Kroki's own POST-body limit is ~10 MB, so 1 MB is defensively low.
  DIAGRAM_MAX_SOURCE_BYTES: z.coerce.number().int().positive().default(1_000_000),
  // Teams rejects card images > 1 MB; be strict and cap below that.
  DIAGRAM_MAX_PNG_BYTES: z.coerce.number().int().positive().default(900_000),

  // Object-storage (S3-compatible). Locally: SeaweedFS from docker-compose.storage.yaml. On Fly:
  // auto-populated by `fly storage create` (Tigris).
  BUCKET_NAME: z.string().optional(),
  AWS_ENDPOINT_URL_S3: optionalNonEmpty(z.string().url()),
  AWS_ACCESS_KEY_ID: z.string().optional(),
  AWS_SECRET_ACCESS_KEY: z.string().optional(),
  // Local attachment store for a single-machine install without S3 (the
  // desktop app sets it when its "Attachments" switch is on). Used only when
  // the four S3 values above are NOT all set; published as the same
  // `tigrisStore` service. See platform/attachmentStore.ts.
  ATTACHMENT_STORE_DIR: optionalNonEmpty(z.string()),

  // Off-site backup of the encrypted vault to the same Tigris bucket. The
  // backup only holds ciphertext — the master key (VAULT_KEY) is never
  // uploaded, so a bucket compromise alone cannot decrypt anything. Disabled
  // when BUCKET_NAME/AWS_* are missing regardless of this flag.
  VAULT_BACKUP_ENABLED: z
    .enum(['true', 'false'])
    .transform((v) => v === 'true')
    .default(false),
  VAULT_BACKUP_PREFIX: z.string().min(1).default('backups/vault/'),
  VAULT_BACKUP_RETENTION: z.coerce.number().int().min(1).max(365).default(30),
  VAULT_BACKUP_INTERVAL_HOURS: z.coerce.number().min(1).max(168).default(24),

  // Ollama sidecar for in-tenant embeddings (topic detection). When unset,
  // the Teams bot falls back to always-continue (current fire-and-use-full-
  // history behaviour); no hallucinated topic-asks on config drift.
  OLLAMA_BASE_URL: z.string().url().optional(),
  OLLAMA_EMBEDDING_MODEL: z.string().min(1).default('nomic-embed-text'),
  TOPIC_CLASSIFIER_MODEL: z.string().min(1).default('claude-haiku-4-5-20251001'),
  TOPIC_UPPER_THRESHOLD: z.coerce.number().min(0).max(1).default(0.55),
  TOPIC_LOWER_THRESHOLD: z.coerce.number().min(0).max(1).default(0.15),

  // Odoo entity sync (proactive graph population). When enabled, the
  // middleware pulls res.partner, hr.employee, hr.department, account.journal
  // into the knowledge graph on startup and every INTERVAL hours thereafter.
  // Off by default — turn on once Odoo creds are stable to avoid a startup
  // spike that nobody signed up for.
  ODOO_ENTITY_SYNC_ENABLED: z
    .enum(['true', 'false'])
    .transform((v) => v === 'true')
    .default(false),
  ODOO_ENTITY_SYNC_INTERVAL_HOURS: z.coerce.number().min(1).max(168).default(6),
  ODOO_ENTITY_SYNC_PAGE_SIZE: z.coerce.number().int().positive().default(100),
  ODOO_ENTITY_SYNC_MAX_PER_MODEL: z.coerce.number().int().positive().default(5000),

  // Confluence entity sync (proactive graph population for pages).
  CONFLUENCE_ENTITY_SYNC_ENABLED: z
    .enum(['true', 'false'])
    .transform((v) => v === 'true')
    .default(false),
  CONFLUENCE_ENTITY_SYNC_INTERVAL_HOURS: z.coerce.number().min(1).max(168).default(12),
  CONFLUENCE_ENTITY_SYNC_PAGE_SIZE: z.coerce.number().int().positive().default(50),
  CONFLUENCE_ENTITY_SYNC_MAX_PAGES: z.coerce.number().int().positive().default(2000),

  // Graph-RAG embedding backfill. When a Turn's post-commit embed() call
  // fails (Ollama sidecar timeout / 500), the row stays in `graph_nodes`
  // with `embedding = NULL`, invisible to `searchTurnsByEmbedding`. This
  // scheduler re-tries those turns on a loop. Enabled by default whenever
  // OLLAMA_BASE_URL is set — the scheduler itself no-ops otherwise.
  GRAPH_EMBEDDING_BACKFILL_ENABLED: z
    .enum(['true', 'false'])
    .transform((v) => v === 'true')
    .default(true),
  GRAPH_EMBEDDING_BACKFILL_INTERVAL_MINUTES: z.coerce.number().min(1).max(360).default(5),
  GRAPH_EMBEDDING_BACKFILL_BATCH_SIZE: z.coerce.number().int().positive().max(200).default(20),
  GRAPH_EMBEDDING_BACKFILL_MAX_ATTEMPTS: z.coerce.number().int().positive().max(50).default(5),
  // Cap parallel Ollama embedding requests. `nomic-embed-text` serialises
  // inference per request, so bursts (boot replay + backfill + live turns)
  // just produce timeouts if we let them all fly at once. 2 matches the
  // Ollama sidecar's 2 shared CPUs — bump if we upgrade the machine.
  GRAPH_EMBEDDING_MAX_CONCURRENT: z.coerce.number().int().min(0).max(32).default(2),

  // Teams attachment persistence. When enabled, incoming Teams message
  // attachments (files + inline images) are downloaded, stored in Tigris
  // under the `TEAMS_ATTACHMENT_KEY_PREFIX` prefix, and indexed in Neon
  // (`teams_attachments` — migration 0008). Pure storage; no text extraction
  // or graph ingest. Fires-and-forget on the Teams inbound path — never
  // blocks the bot reply.
  TEAMS_ATTACHMENT_STORAGE_ENABLED: z
    .enum(['true', 'false'])
    .transform((v) => v === 'true')
    .default(false),
  TEAMS_ATTACHMENT_KEY_PREFIX: z.string().min(1).default('teams-attachments'),
  /** Per-file cap. Larger uploads are logged + skipped. */
  TEAMS_ATTACHMENT_MAX_BYTES: z.coerce.number().int().positive().default(25_000_000),
  /**
   * HMAC secret for signed attachment URLs (`/attachments/<key>?sig=…`). Used
   * when the bot embeds a persisted logo/image URL into a Vega-Lite /
   * Graphviz / PlantUML diagram spec. Unset → the attachment proxy route
   * is NOT mounted (attachments still persist to Tigris, but can't be
   * served via signed URL).
   */
  ATTACHMENT_URL_SECRET: z.string().optional(),

  // Public OAuth-App client id for the in-app "Create Issue" button
  // (operator GitHub auth via the device flow — issues are filed as the
  // operator's own GitHub account). Optional ENV OVERRIDE of the client id
  // baked into the product (issues/githubOAuthProvider.ts). NO client
  // secret exists for this flow — the device grant needs only the (public)
  // client id, which is why idaria can ship the OAuth App included.
  GITHUB_OAUTH_CLIENT_ID: z.string().optional(),
  /** Public URL base for signed attachment URLs — typically the same as the
   *  diagram base URL (the Fly app's public origin). */
  ATTACHMENT_PUBLIC_BASE_URL: z.string().url().optional(),
  ATTACHMENT_SIGNED_URL_TTL_SEC: z
    .coerce.number()
    .int()
    .positive()
    .default(60 * 60 * 24 * 7), // 7 days — covers memory-based branding reuse across sessions

  // Answer verifier. When VERIFIER_ENABLED=true, every orchestrator reply is
  // classified by the trigger router and — if it carries numeric/ID/date
  // claims — re-checked against Odoo + knowledge-graph. VERIFIER_MODE picks
  // the blast radius:
  //   - shadow  : verifier runs + logs verdicts, never blocks or retries.
  //   - enforce : a delivery gate on /api/chat/stream and every other
  //               chatStream consumer as well as chat(): an answer with a
  //               contradiction (or a missing/invented citation, an uncalled
  //               tool) or one the verifier could not check (it could not
  //               run, every check failed) is replaced by a withheld-answer
  //               notice; one whose claims it could not all confirm goes out
  //               unchanged, its state on the verifier badge;
  //               the stream sends no answer text before the verdict. Turns that end in an
  //               input card (and the answer it rides on) or a
  //               turn-incomplete notice go out unchecked; an answer Privacy
  //               Shield rendered is never verified and is withheld. A
  //               contradiction first triggers one correction retry (on the
  //               stream too, except canvas turns); a borderline answer draws
  //               a second sample on the non-streaming path. Neither runs a
  //               tool again: the turn's tool results are replayed. The
  //               subscription-CLI runtime and routines are not wrapped by
  //               the verifier.
  // VERIFIER_RESAMPLE_ON_BORDERLINE=false switches that second sample off
  // (seeded into the plugin config on first boot only, like the others).
  // Leave OFF in production until the shadow-mode metrics are clean.
  VERIFIER_ENABLED: z
    .enum(['true', 'false'])
    .transform((v) => v === 'true')
    .default(false),
  VERIFIER_MODE: z.enum(['shadow', 'enforce']).default('shadow'),
  // Spec 2042 §5.10 — the model gateway and the plugin network sandbox are
  // always enforced since the contract step (S3b): a model call outside an
  // execution context and a plugin request outside its network permission
  // are refused. There is no observe mode any more; what was refused is
  // listed at GET /api/v1/admin/model-gateway.
  // Spec 2042 §5.10 — the instance's daily budgets of the two execution
  // contexts that belong to no agent: operator jobs (admin functions an
  // operator starts: issue preview, skill verification, topic regrouping,
  // bulk promotion, the builders' chats) and maintenance runs (index upkeep
  // such as the embedding backfill, embed only). Model calls per 24 hours,
  // summed over every run of the context; each run has its own budget too.
  OPERATOR_TOOLS_DAILY_MODEL_CALLS: z.coerce.number().int().positive().default(20_000),
  MAINTENANCE_DAILY_MODEL_CALLS: z.coerce.number().int().positive().default(200_000),
  // Spec 2042 §5.10 — the isolated profile of every Claude CLI spawn: HOME
  // and CLAUDE_CONFIG_DIR point to a directory holding only the subscription
  // login, so no ~/.claude/CLAUDE.md reaches the model. `auto` isolates where
  // the login can follow (CLAUDE_CONFIG_DIR set, or a login file to take
  // over); `isolated` always (on a macOS keychain login: sign in once more);
  // `inherit` keeps the environment as it is.
  IDARIA_CLI_PROFILE: z.enum(['auto', 'isolated', 'inherit']).default('auto'),
  VERIFIER_MODEL: z.string().min(1).default('claude-haiku-4-5-20251001'),
  VERIFIER_MAX_CLAIMS: z.coerce.number().int().positive().default(20),
  VERIFIER_AMOUNT_TOLERANCE: z.coerce.number().nonnegative().default(0.01),
  VERIFIER_MAX_RETRIES: z.coerce.number().int().min(0).max(2).default(1),
  VERIFIER_RESAMPLE_ON_BORDERLINE: z
    .enum(['true', 'false'])
    .transform((v) => v === 'true')
    .default(true),

  // Package upload (phases 1–5 of the zip-upload roadmap). Default OFF —
  // only flipped on once admin UI + security review are through.
  // Uploads land as an extracted folder under UPLOADED_PACKAGES_DIR and the
  // manifest is merged into the catalog. Secrets still go to the vault.
  PACKAGE_UPLOAD_ENABLED: z
    .enum(['true', 'false'])
    .transform((v) => v === 'true')
    .default(true),
  UPLOADED_PACKAGES_DIR: z.string().min(1).default('./.uploaded-packages'),
  PACKAGE_UPLOAD_MAX_BYTES: z.coerce.number().int().positive().default(15 * 1024 * 1024),
  PACKAGE_UPLOAD_MAX_EXTRACTED_BYTES: z.coerce.number().int().positive().default(80 * 1024 * 1024),
  PACKAGE_UPLOAD_MAX_ENTRIES: z.coerce.number().int().positive().default(2000),
  /** Base URL of the SkillSpector code-scan sidecar (issue #453), e.g.
   *  http://skillspector:8811. Unset → no scanning: ingests succeed
   *  unchanged and NO verdict rows are written (`scan_failed` is reserved
   *  for real sidecar failures). Advisory-only in v1 — a verdict never
   *  blocks an install. */
  SKILLSPECTOR_URL: z.string().url().optional(),
  SKILLSPECTOR_TIMEOUT_MS: z.coerce.number().int().positive().default(20_000),
  /** Build identity, stamped into the image by publish-images.yml (#432).
   *  Unset ⇒ the build reports itself as `unknown` rather than guessing from
   *  package.json, which has been stale for the whole current release series.
   *  Deliberately NOT set by docker-compose.yaml: compose passing an empty
   *  value would override the value baked into the image. */
  IDARIA_VERSION: z.string().optional(),
  /** Base URL of the updater sidecar (#432), e.g. http://updater:8090. Unset
   *  ⇒ notify-only: the admin page still reports versions and flags a newer
   *  release, but cannot execute an update. Enabled by the opt-in overlay
   *  docker-compose.update.yaml. */
  IDARIA_UPDATER_URL: z.string().url().optional(),
  /** Shared bearer secret for the updater sidecar. Required whenever
   *  IDARIA_UPDATER_URL is set — see the cross-field check below. */
  IDARIA_UPDATER_TOKEN: z.string().min(16).optional(),
  /** `owner/repo` the release check queries. Override for a fork. */
  IDARIA_RELEASE_REPO: z.string().min(3).default('byte5ai/idaria'),
  /** Optional PAT for the release check — only needed for a private fork or
   *  a busy shared NAT (the unauthenticated GitHub budget is 60/h per IP). */
  IDARIA_RELEASE_TOKEN: z.string().optional(),
  /** Root of the built-in package tree (scanned for manifest.yaml files at
   *  boot). In dev this resolves to `<repo>/middleware/packages`; in the
   *  Docker image it's `/app/packages`. Each subdirectory with a valid
   *  schema-v1 manifest becomes an auto-installable plugin. */
  BUILT_IN_PACKAGES_DIR: z.string().min(1).default('./packages'),
  /** Optional dev-loop source for plugin authors iterating outside the
   *  workspace. When set to a directory, every sub-directory with a valid
   *  schema-v1 `manifest.yaml` is exposed as a plugin — same activation
   *  pathway as Built-In/Uploaded. Local-Dev wins on ID collision so an
   *  author can shadow a built-in or uploaded plugin without packing/
   *  zipping/uploading every iteration. Default is unset (disabled). */
  PLUGIN_DEV_DIR: z.string().optional(),

  // Remote plugin registries (the plugin "store"). JSON array of
  // {url,name,token?} entries — Core fetches each registry's `index.json`,
  // merges them (first-wins on id collision), and installs ZIPs through the
  // EXISTING upload pipeline. Read on FIRST boot only (the list is admin-managed
  // afterwards): unset → the public registry.idaria.ai; '[]' → no remote registry,
  // the instance runs standalone and manual ZIP upload still works (#1483).
  // `token`, when present,
  // is sent as `Authorization: Bearer` (how a private byte5/customer hub is
  // consumed). Example:
  //   REGISTRY_URLS='[{"name":"idaria-public","url":"https://registry.idaria.ai"}]'
  REGISTRY_URLS: z.string().optional(),
  // #1458 — deadline for one registry's index (headers + body). Kept below
  // the web UI's 10 s server-side fetch budget; values above 8000 are clamped.
  REGISTRY_FETCH_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(5_000),

  // --- Public MCP endpoint (W2-3, issue #542) ------------------------------
  // idaria's own tools, exposed over a stateless Streamable-HTTP MCP server at
  // /api/v1/mcp to third parties holding an API key. This is the highest-blast
  // -radius surface in the MCP cluster — an internet-facing route that reaches
  // the tool layer, including WRITE tools by operator allowlist — so the whole
  // thing is dark by default: false mounts NO router at all, which is a
  // stronger guarantee than mounting one that answers 403.
  PUBLIC_MCP_ENABLED: devFlag(),
  // Whether tool calls are served when PII masking is unavailable.
  //
  // The dispatch privacy seam is closed — `ToolDispatchService` now replicates
  // the chat path's data-plane boundary — but it closed it at PARITY, which
  // includes two behaviours that are wrong for an untrusted caller: masking
  // fails OPEN on a provider error, and no installed privacy provider means
  // results pass through unchanged. The endpoint overrides both (see
  // `mcp/publicMcpPrivacy.ts`); this flag is the escape hatch for the coarsest
  // one — an install with no privacy provider at all.
  //
  // Default false ⇒ tools/list works, tools/call refuses and says why.
  // Set true ONLY on a deliberate, documented operator decision — e.g. an
  // install whose allowlisted tools provably carry no personal data.
  PUBLIC_MCP_ALLOW_WITHOUT_PRIVACY_MASKING: devFlag(),

  // --- Long-running task seam (W2-2, issue #543) ------------------------------
  // Generic, subsystem-agnostic. These sat interleaved with the extracted
  // subsystem's keys before epic #470 C10 and are core: they govern the
  // `<tool>_start`/`_status`/`_list` triple any slow tool can opt into.
  //
  // Comma-separated sub-agent tool names (`ask_<slug>`) that ALSO get the
  // non-blocking triple, so a slow sub-agent stops blocking the chat turn it
  // was delegated from. The blocking `ask_<slug>` tool stays registered either
  // way; empty (the default) means every sub-agent keeps today's inline
  // behaviour exactly.
  LONG_RUNNING_SUBAGENT_TOOLS: z.string().default(''),
  // Orphan windows for the long-running task seam: a live task silent this long
  // is failed as abandoned, and a finished task is retained this long so a
  // following turn can still collect its result.
  LONG_RUNNING_TASK_STALE_MS: z.coerce.number().int().positive().default(900_000),
  LONG_RUNNING_TASK_RETAIN_MS: z.coerce.number().int().positive().default(3_600_000),

  // Fly-injected env; presence is the on-Fly detector. It describes the HOST,
  // not any one feature, so it survives the epic #470 C10 extraction even
  // though the extracted Fly runner backend was its only reader.
  FLY_APP_NAME: optionalNonEmpty(z.string().min(1)),

  // #294 — "Sign in with ChatGPT" (experimental). Registers the `openai-chatgpt`
  // subscription provider (OAuth device flow → the ChatGPT/Codex Responses
  // backend). OFF by default: it drives programmatic calls through a consumer
  // ChatGPT subscription, a ToS grey area — the operator must opt in explicitly.
  CHATGPT_SUBSCRIPTION_EXPERIMENTAL: devFlag(),

});

type ParsedConfig = z.infer<typeof ConfigSchema>;

/** The core config: exactly what the schema parses. */
export type Config = ParsedConfig;

// Relative path-like settings are resolved against the middleware root so the server
// works regardless of the CWD (local dev, Docker, Fly machine, tests).
const moduleDir = path.dirname(fileURLToPath(import.meta.url));
const middlewareRoot = path.resolve(moduleDir, '..');

function resolvePath(value: string): string {
  return path.isAbsolute(value) ? value : path.resolve(middlewareRoot, value);
}

/**
 * Resolve a WRITABLE persistent-state dir (memory store, uploaded plugin
 * packages). Precedence:
 *   1. explicit env override → honour it verbatim (resolvePath).
 *   2. else, when `PLATFORM_DATA_DIR` is set → default UNDER it, so the single
 *      data volume captures this state alongside the vault + installed.json +
 *      builder drafts (see platform/paths.ts `DATA_DIR`). Without this the dir
 *      defaulted under the image layer (`/app/.memory`, `/app/.uploaded-
 *      packages`) and was wiped on every `docker compose up --build` — leaving
 *      installed.json (on the volume) pointing at packages that no longer
 *      exist, so locally-installed plugins silently stop loading while their
 *      settings persist. The compose comment already promises this behaviour.
 *   3. else (local dev, no PLATFORM_DATA_DIR) → legacy app-root default.
 */
export function resolveStateDir(
  envKey: string,
  zodDefaultResolved: string,
  leaf: string,
): string {
  const explicit = process.env[envKey];
  if (explicit && explicit.trim() !== '') return resolvePath(explicit);
  const platformDataDir = process.env['PLATFORM_DATA_DIR']?.trim();
  if (platformDataDir) return path.join(path.resolve(platformDataDir), leaf);
  return resolvePath(zodDefaultResolved);
}

function loadConfig(): Config {
  const parsed = ConfigSchema.safeParse(process.env);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `  - ${issue.path.join('.')}: ${issue.message}`)
      .join('\n');
    throw new Error(`Invalid configuration:\n${issues}`);
  }
  // #432 — an updater URL without its shared secret would leave the kernel
  // calling an endpoint that can replace every container in the stack with no
  // credential. Refuse at boot rather than fail at the one moment an operator
  // is trying to update.
  if (
    parsed.data.IDARIA_UPDATER_URL !== undefined &&
    (parsed.data.IDARIA_UPDATER_TOKEN ?? '').length === 0
  ) {
    throw new Error(
      'Invalid configuration:\n  - IDARIA_UPDATER_TOKEN: required whenever IDARIA_UPDATER_URL is set',
    );
  }
  return {
    ...parsed.data,
    MEMORY_SEED_DIR: resolvePath(parsed.data.MEMORY_SEED_DIR),
    SKILLS_DIR: resolvePath(parsed.data.SKILLS_DIR),
    UPLOADED_PACKAGES_DIR: resolveStateDir(
      'UPLOADED_PACKAGES_DIR',
      parsed.data.UPLOADED_PACKAGES_DIR,
      '.uploaded-packages',
    ),
    PLUGIN_DEV_DIR: parsed.data.PLUGIN_DEV_DIR
      ? resolvePath(parsed.data.PLUGIN_DEV_DIR)
      : undefined,
    ATTACHMENT_STORE_DIR: parsed.data.ATTACHMENT_STORE_DIR
      ? resolvePath(parsed.data.ATTACHMENT_STORE_DIR)
      : undefined,
  };
}

export const config: Config = loadConfig();

/**
 * Parse `REGISTRY_URLS` into a validated list of registry config entries.
 * Defensive by design: malformed JSON or invalid entries are logged and
 * dropped rather than crashing boot — a misconfigured registry must never
 * take the whole middleware down, it just means "no remote store".
 * Exported standalone so it is unit-testable without booting the server.
 */
export function parseRegistries(
  raw: string | undefined,
  log: (msg: string) => void = (m) => console.warn(m),
): RegistryConfigEntry[] {
  if (!raw || raw.trim() === '') return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    log(
      `[config] REGISTRY_URLS is not valid JSON — ignoring (no remote registry): ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    return [];
  }
  if (!Array.isArray(parsed)) {
    log('[config] REGISTRY_URLS must be a JSON array — ignoring.');
    return [];
  }
  const out: RegistryConfigEntry[] = [];
  const seenNames = new Set<string>();
  for (const item of parsed) {
    if (typeof item !== 'object' || item === null) continue;
    const rec = item as Record<string, unknown>;
    const url = typeof rec['url'] === 'string' ? rec['url'].trim() : '';
    const name = typeof rec['name'] === 'string' ? rec['name'].trim() : '';
    if (!url || !name) {
      log('[config] REGISTRY_URLS entry missing url/name — skipped.');
      continue;
    }
    try {
       
      new URL(url);
    } catch {
      log(`[config] REGISTRY_URLS entry '${name}' has a malformed url — skipped.`);
      continue;
    }
    if (seenNames.has(name)) {
      log(`[config] REGISTRY_URLS duplicate name '${name}' — skipped.`);
      continue;
    }
    seenNames.add(name);
    const entry: RegistryConfigEntry = { url, name };
    if (typeof rec['token'] === 'string' && rec['token']) {
      entry.token = rec['token'];
    }
    out.push(entry);
  }
  return out;
}

/**
 * #1483 — `REGISTRY_URLS` as a first-boot seed. `undefined` means "the
 * operator said nothing" (unset, blank, or unusable — the seeder then uses
 * the public default hub); `[]` means the operator wrote `'[]'` and wants an
 * instance without a registry. `parseRegistries` alone cannot tell the two
 * apart: it returns [] for both.
 */
export function registrySeedFromEnv(
  raw: string | undefined,
  log: (msg: string) => void = (m) => console.warn(m),
): RegistryConfigEntry[] | undefined {
  if (!raw || raw.trim() === '') return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = undefined;
  }
  if (Array.isArray(parsed) && parsed.length === 0) return [];
  const entries = parseRegistries(raw, log);
  return entries.length > 0 ? entries : undefined;
}
