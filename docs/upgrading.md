# Upgrade and migration guide

How to move an idaria deployment from one version to the next.
[`CHANGELOG.md`](CHANGELOG.md) and the GitHub Release notes record *what*
changed (entries not folded yet sit in [`changelog.d/`](changelog.d/README.md));
this guide covers *how
to migrate*: renamed environment variables, schema changes, removed config
keys, and shifts in the plugin API.

> **Pre-1.0 caveat.** idaria is in public preview. Database schemas and
> internal surfaces may break between minor versions until `1.0.0`. SQL
> migrations themselves are applied automatically at boot (each subsystem runs
> its own forward-only series), so the hand-rolled part of an upgrade is the
> rest: renamed environment variables, removed config keys, and plugin-API
> shifts. They are also forward-only — downgrading an image does not undo a
> migration. Read the section for your target version before pulling a new
> image, and back up the volume first.

## General upgrade steps

1. Read the section for your target version below, plus the
   [`CHANGELOG.md`](CHANGELOG.md) entries (or GitHub Release notes) since your
   current one.
2. Back up your Postgres volume, your `VAULT_KEY` and your
   `CREDENTIAL_KEYCHAIN_KEY`.
3. Pull the new image. Pin a release with `IDARIA_VERSION`, see the
   [README quickstart](../README.md#quickstart).
4. Restart with `docker compose up -d`. If you run overlays, pass the same
   `-f` files you start the stack with; a plain `up` leaves their services
   running as they were, and recreates `middleware` from `docker-compose.yaml`
   alone, without any overlay's environment (embeddings, storage, diagrams,
   PII detector, skillspector, updater). To make the plain command safe, list
   your files once in the project-root `.env`, for example
   `COMPOSE_FILE=docker-compose.yaml:docker-compose.embeddings.yaml`.
   Compose then reads them on every call.
5. Verify the admin UI comes up and an existing agent run still works.

## Updating from the Operator UI

**Admin → Update** reports the version this instance is running and whether a
newer release exists. What it can *do* from there depends on which optional
pieces are deployed.

The release check asks the GitHub API and caches a successful answer for 30
minutes. A failed check is cached too: the middleware waits 1 minute before it
asks again, doubling up to 5 minutes, or as long as a rate-limited GitHub asks
for (`retry-after`, `x-ratelimit-reset`). **Check now** skips the wait. While no
release is known, the page says so instead of reporting the instance as up to
date. Behind a NAT shared with other GitHub users, set `IDARIA_RELEASE_TOKEN` (a
read-only PAT) to get the authenticated rate limit. `IDARIA_RELEASE_REPO` points
the check at a fork.

| Deployment | Admin → Update can |
|---|---|
| default stack | show the running version and flag a newer release (notify-only) |
| + Postgres (the default compose stack has it) | additionally keep an audit trail of update requests |
| + `docker-compose.update.yaml` | additionally apply a version bump |

### Enabling one-click updates

The executor is **opt-in**, because replacing running containers requires
Docker Engine access, which is host-root-equivalent. The overlay confines that
access to two containers on a network of their own:

- `docker-socket-proxy` is the only container with `/var/run/docker.sock`
  mounted (read-only). It has no authentication, and the Engine calls an
  update needs are host-root-equivalent on their own, so its flag list is not
  what protects you. Reachability is: the proxy sits on `idaria-control`
  alone, an `internal` network without a host-side address.
- `updater` is the only service on both `idaria-control` (to reach the proxy)
  and the application network `idaria` (so the middleware can call it, and it
  can check the middleware's `/health`). It has no published port and demands
  the shared `UPDATER_TOKEN` on every call.

Nothing on `idaria` (middleware, web-ui, postgres, any overlay sidecar) can
resolve or reach the proxy. **Never attach another service to
`idaria-control`**: whatever joins it can drive the Docker Engine, which means
it owns the host. Treat the updater the same way. It is root-equivalent by
design, and the middleware holds its token, so anything that takes over the
middleware can start an update to any release tag, older ones included.
Details: [`security-architecture.md`](security-architecture.md) §10f and
[`middleware/sidecars/updater/README.md`](../middleware/sidecars/updater/README.md).

```bash
# The updater rewrites IDARIA_VERSION in the project-root .env, so the file has
# to exist as a FILE before the bind mount is created.
touch .env
echo "UPDATER_TOKEN=$(openssl rand -hex 24)" >> .env
# On Linux, if your uid is not 1000, also set UPDATER_UID / UPDATER_GID.

docker compose -f docker-compose.yaml -f docker-compose.update.yaml up -d
```

Then open **Admin → Update**, retype the target version to confirm, and start
the update. The page polls through the restart — the middleware is briefly
unavailable while its container is replaced.

#### Already running the overlay

Pull the new compose files, then re-run the overlay with **both** files, plus
every other overlay you normally use:

```bash
docker compose -f docker-compose.yaml -f docker-compose.update.yaml up -d
```

Compose creates `idaria-control` and recreates `docker-socket-proxy` and
`updater`. Your data is not touched, and neither are the middleware and web-ui
if compose started them on the release they run now. If Admin → Update
installed that release, compose restarts them once, on the same images,
because they still carry compose's configuration label from the previous
release. An update that is running at that moment is aborted, because the
updater keeps its job state in memory. A plain `docker compose up -d` without
the overlay leaves the old proxy and updater running on `idaria` as orphans
(compose only prints a warning), so the old exposure stays. Add
`--remove-orphans` only when your `-f` list contains every overlay you run;
otherwise it also removes the containers of the overlays you left out. Then
run the check below.

#### Checking the control network

Run this in the project directory after enabling the overlay, and again after
any change to Docker or the host firewall. If you start the stack with more
`-f` files or a `-p` project name, add them to the `compose()` line. The check
ends with one verdict and a matching exit code: `PASS` (0), `FAIL` (1) or
`INCONCLUSIVE` (2).

```sh
sh -eu <<'CHECK'
# Use the same -f files (and -p, if you use one) as for `up`.
compose() { docker compose -f docker-compose.yaml -f docker-compose.update.yaml "$@"; }
fail() { echo "FAIL: $*" >&2; exit 1; }
unsure() { echo "INCONCLUSIVE: $*" >&2; exit 2; }
one() { case $2 in '' | *[!0-9a-f]*) unsure "expected one running $1 container" ;; esac; }

# 1. One running container per service, in this compose project.
PROXY=$(compose ps -q docker-socket-proxy) || unsure "docker compose failed; run this in the project directory"
UPDATER=$(compose ps -q updater) || unsure "docker compose failed"
MIDDLEWARE=$(compose ps -q middleware) || unsure "docker compose failed"
one docker-socket-proxy "$PROXY"; one updater "$UPDATER"; one middleware "$MIDDLEWARE"

# 2. The proxy is on the control network alone; that network is internal and
#    has two members (the updater has to prove below that it is the other one).
PROJECT=$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project"}}' "$PROXY") ||
  unsure "cannot inspect docker-socket-proxy"
NET=$(docker network ls --format '{{.Name}}' --filter label=com.docker.compose.network=idaria-control \
  --filter "label=com.docker.compose.project=$PROJECT") || unsure "cannot list networks"
[ -n "$NET" ] || fail "project $PROJECT has no idaria-control network"
PROXY_NETS=$(docker inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{println $k}}{{end}}' "$PROXY") ||
  unsure "cannot inspect docker-socket-proxy"
[ "$PROXY_NETS" = "$NET" ] || fail "docker-socket-proxy is not on $NET alone: $PROXY_NETS"
NET_INFO=$(docker network inspect -f '{{.Internal}} {{len .Containers}}' "$NET") || unsure "cannot inspect $NET"
[ "$NET_INFO" = "true 2" ] || fail "$NET must be internal with two members (internal, members: $NET_INFO)"

# 3. The proxy's address on that network: exactly one dotted quad.
PROXY_IP=$(docker inspect -f "{{(index .NetworkSettings.Networks \"$NET\").IPAddress}}" "$PROXY") ||
  unsure "cannot read the proxy's address on $NET"
case $PROXY_IP in
  *[!0-9.]* | *.*.*.*.* | .* | *. | *..*) unsure "unexpected proxy address '$PROXY_IP'" ;;
  *.*.*.*) ;;
  *) unsure "unexpected proxy address '$PROXY_IP'" ;;
esac

# 4. Probe by name and by address. The probe exits 3 when the proxy answered
#    where it must not, 4 when an outcome proves nothing either way.
PROBE='
const expectReach = process.env.EXPECT === "reach";
const blockedBy = {
  name: ["ENOTFOUND"],
  address: ["TimeoutError", "EHOSTUNREACH", "ENETUNREACH", "ECONNREFUSED"],
};
const targets = [["name", "docker-socket-proxy"], ["address", process.env.PROXY_IP]];
Promise.all(targets.map(([kind, host]) =>
  fetch(`http://${host}:2375/_ping`, { signal: AbortSignal.timeout(4000) }).then(
    (res) => ({ kind, host, seen: res.status }),
    (err) => ({ kind, host, seen: String(err.cause?.code ?? err.name) }),
  ),
)).then((results) => {
  let code = 0;
  for (const { kind, host, seen } of results) {
    const verdict = expectReach
      ? (seen === 200 ? "reached" : "INCONCLUSIVE")
      : typeof seen === "number" ? "REACHABLE"
      : blockedBy[kind].includes(seen) ? "blocked" : "INCONCLUSIVE";
    console.log(`  by ${kind} (${host}): ${verdict} [${seen}]`);
    if (verdict === "REACHABLE") code = 3;
    else if (verdict === "INCONCLUSIVE" && code === 0) code = 4;
  }
  process.exitCode = code;
});'
probe() {  # probe <service> <container> <reach|blocked>
  echo "$1 -> docker-socket-proxy (expected: $3)"
  rc=0
  docker exec -e EXPECT="$3" -e PROXY_IP="$PROXY_IP" "$2" node -e "$PROBE" || rc=$?
  case $rc in
    0) ;;
    3) fail "$1 reaches the proxy: this host does not isolate $NET" ;;
    *) unsure "no clear answer from $1 (exit $rc); this is not a pass" ;;
  esac
}
# The updater has to get through first; otherwise "blocked" below proves nothing.
probe updater "$UPDATER" reach
probe middleware "$MIDDLEWARE" blocked
WEB_UI=$(compose ps -q web-ui) || WEB_UI=
if [ -n "$WEB_UI" ]; then one web-ui "$WEB_UI"; probe web-ui "$WEB_UI" blocked; fi
echo "PASS: only the updater reaches docker-socket-proxy ($PROXY_IP on $NET)"
CHECK
```

On an isolated host the output looks like this (addresses differ):

```text
updater -> docker-socket-proxy (expected: reach)
  by name (docker-socket-proxy): reached [200]
  by address (172.19.0.2): reached [200]
middleware -> docker-socket-proxy (expected: blocked)
  by name (docker-socket-proxy): blocked [ENOTFOUND]
  by address (172.19.0.2): blocked [TimeoutError]
web-ui -> docker-socket-proxy (expected: blocked)
  by name (docker-socket-proxy): blocked [ENOTFOUND]
  by address (172.19.0.2): blocked [TimeoutError]
PASS: only the updater reaches docker-socket-proxy (172.19.0.2 on <project>_idaria-control)
```

Depending on the runtime, the address probe ends in `TimeoutError`,
`EHOSTUNREACH`, `ENETUNREACH` or `ECONNREFUSED`. Those four, and `ENOTFOUND`
for the name, are the only answers the check counts as blocked, and only after
the updater has reached the proxy at the same name and address.

- **FAIL**: the proxy answered the middleware or the web-ui, or the layout is
  wrong (the proxy is on a second network, the control network is missing or
  not `internal`, or it does not have exactly two members). Treat the host as
  not isolating the control network. Stop the two services
  (`docker compose -f docker-compose.yaml -f docker-compose.update.yaml stop docker-socket-proxy updater`)
  and find out why before you start them again; the runtimes checked so far
  are listed in [`security-architecture.md`](security-architecture.md) §10f.
- **INCONCLUSIVE** is not a pass: the check could not tell. Typical causes are
  running it outside the project directory or without your `-p`, a service
  that is not running, an updater that cannot reach the proxy, or a probe
  error that says nothing about isolation, such as a failing DNS server. Fix
  the cause and run the check again.

### What the update does

1. Pulls every new image **before** stopping anything.
2. Pins `IDARIA_VERSION=<target>` in the project-root `.env`, so your next
   manual `docker compose -f docker-compose.yaml -f docker-compose.update.yaml up -d`
   (with the rest of your `-f` files, or a bare `up -d` with `COMPOSE_FILE`
   set, see [General upgrade steps](#general-upgrade-steps)) keeps the version
   you chose.
3. Recreates `middleware` and `web-ui` from their own container config — same
   labels, mounts, ports, restart policy, network aliases; only the image
   changes.
4. Waits for `/health` to report the **new** version.
5. On failure, restores the previous `.env` pin and the previous images.

### Limits worth knowing before you click

- **Compose only.** Fly.io and Kubernetes deployments update through their own
  pipelines — see [Updating a Fly.io deployment](#updating-a-flyio-deployment)
  below. The desktop app updates itself via `electron-updater` and snapshots
  its embedded database together with its encrypted `secrets.enc` first (not
  `platform-data/`); see `desktop/README.md` § Secrets and recovery.
- **Postgres is never touched.** `pgvector/pgvector:pg17` owns your data
  volume and is on a hard-coded protected list.
- **Rollback restores images, not the database.** Kernel migrations under
  `middleware/migrations/` are forward-only and are applied automatically at
  boot, so a rolled-back image can meet an already-migrated schema. Snapshot
  the `postgres-data` volume before a major bump — step 2 of the general
  upgrade steps above is not optional just because the button exists.
- **Release tags only.** `latest`, `edge` and `sha-…` are refused: a moving tag
  makes both the rollback target and the health gate undecidable.
- **Single-instance stacks only.** A scaled service is refused rather than
  half-updated. "Rolling" here means recreate-with-seconds-of-downtime.

## Updating a Fly.io deployment

Fly runs each app as a Firecracker microVM, so the *Docker* executor cannot run
there. Since #696 there is a **Fly executor** that drives the Machines API
instead, deployed as its own tiny app:

```bash
IDARIA_WITH_UPDATER=1 ./fly/deploy.sh
```

That provisions `idaria-updater-<suffix>`, mints an **app-scoped deploy token**
per managed app (`fly tokens create deploy` — limited to one app, expirable,
revocable), and points the middleware at it. The updater app has no public
address at all: it is reachable only over the org's private 6PN network, and
additionally behind the shared `UPDATER_TOKEN`.

To add it to a stack that is already deployed, create the app and set the same
secrets by hand — the block in `fly/deploy.sh` is the reference list.

What it does per update: verify the tag exists in the registry **before**
touching anything, then, per app, take a lease, read the machine, change only
`config.image`, write it back with `current_version`, and wait for `started` —
finally gating on the middleware's `/health` reporting the new version, and
rolling both apps back if it does not.

> **It cannot make the version stick.** The compose updater writes
> `IDARIA_VERSION` into the project `.env`; on Fly there is no equivalent,
> because `fly deploy` reads the operator's *local* `fly.toml` and nothing
> server-side overrides it. Admin → Update says so next to the button. After a
> one-click update, change the `image` line in `fly/middleware.fly.toml` and
> `fly/web-ui.fly.toml` yourself, or the next plain `fly deploy` reverts the
> apps.

Without the updater app, a Fly deployment stays in notify-only mode — which is
also what the rest of this section describes:

| Admin → Update on Fly | |
|---|---|
| Running version | ✅ — the published image carries its `IDARIA_VERSION` stamp |
| "A newer release exists" | ✅ — checked against GitHub Releases |
| Audit trail | ✅ — the middleware has Postgres |
| Apply the update | ❌ without the updater app — notify-only; the page shows the `fly deploy` command. ✅ with it |
| Keep the chosen version across a later `fly deploy` | ❌ always — see the note above |

The update itself is a redeploy pinned to the release tag. Take the app names
from `fly apps list` (the deploy script names them `idaria-middleware-<suffix>`
and `idaria-web-ui-<suffix>`):

```bash
VERSION=v0.75.0

# Middleware first — it owns the schema migrations that run at boot.
fly deploy --app idaria-middleware-<suffix> --config fly/middleware.fly.toml \
  --image ghcr.io/byte5ai/idaria-middleware:$VERSION

# Wait for it to report the new version before moving the UI.
curl -s https://idaria-middleware-<suffix>.fly.dev/health | jq .version

fly deploy --app idaria-web-ui-<suffix> --config fly/web-ui.fly.toml \
  --image ghcr.io/byte5ai/idaria-web-ui:$VERSION
```

Admin → Update fills these commands in with your **actual** app names when the
middleware detects it is running on Fly (it reads `FLY_APP_NAME`), so they are
copy-pasteable rather than templates.

> **`--image` lasts one deploy.** It overrides the `[build] image` line for that
> invocation only. Whoever next runs a plain `fly deploy` — a config change, a
> secret rotation, anyone following the README — puts the app back on whatever
> the TOML says. **Update the `image` line in `fly/middleware.fly.toml` and
> `fly/web-ui.fly.toml` too**, or keep pinning `--image` on every future deploy.
>
> This is the Fly counterpart to the compose stack's `.env` pin, with one
> difference worth knowing: on compose the updater writes that pin for you, and
> on Fly nothing can — `fly deploy` reads the operator's local TOML and no
> server-side setting overrides it.

Fly keeps the previous release: `fly releases --app <app>` then
`fly deploy --image <previous ref>` (or `fly releases rollback`) puts it back.
Neither path rolls back on its own, so watch the deploy — and the same
forward-only-migration caveat applies, so snapshot the Postgres volume first
(`fly volumes snapshots create <volume-id>`).

Do **not** redeploy the `idaria-postgres-<suffix>` app as part of a version
bump: it holds the data volume, exactly as with the compose stack.

## Next release — plugin UIs: no inline styles, no own page title (ADR 0367)

- The plugin UI bundle (`/p/<id>/ui/…`) is served with `style-src 'self'`; `'unsafe-inline'`
  is gone. A `style` attribute or `<style>` element in a plugin UI no longer applies. Styles
  set through the CSSOM (`element.style.x = …`, React's `style` prop) still work.
- Package ingest refuses a `ui/` bundle with a `style` attribute, a `<style>` element or an
  `<h1>` in its HTML, or `setAttribute('style', …)` in its scripts: **422
  `package.ui_markup`** with `params.offenders` (file, line, token). An installed plugin
  keeps running; its next upload needs the fix.
- The operator UI themes plugin UIs from its own design tokens and sets `data-theme`,
  `data-palette` and `lang` on the plugin document itself. See
  `specs/470-dev-platform-plugin/plugin-ui-vocabulary.md`, "Host theme".

## Upgrading past v0.245.1 — the operator UI is built from its own repository

The operator UI now lives in
[`byte5ai/idaria-admin`](https://github.com/byte5ai/idaria-admin) (ADR 0364).
Each core release builds it from the commit `admin-ui.json` pins and publishes
it under the same image, `ghcr.io/byte5ai/idaria-web-ui`, with the same version
tag as the middleware.

- **Running published images (Compose, Fly, Render, the updater):** nothing to
  do. The service is still `web-ui`, the image name is unchanged, and the
  updater replaces it as before. The new UI keeps the runtime contract:
  `MIDDLEWARE_URL`, `WEB_UI_PUBLIC_SCHEME`, `UI_FRAME_ANCESTORS`, port 3000,
  `/health`.
- **Building from source** (`docker-compose.build.yaml`, the desktop app): the
  repository no longer contains `web-ui/`. Run `node scripts/admin-ui-checkout.mjs`
  from the repository root first; it checks out the pinned commit into `./web-ui`.
  The admin repository is public; the checkout needs no credentials.

## Upgrading past v0.210.0 — stdio MCP servers run as their own OS user

From this release the container image runs every stdio MCP server as the system user
`idaria-mcp` instead of the middleware's `node` user (#2306, ADR-0270). The image sets
`MCP_STDIO_RUN_AS=idaria-mcp`, installs `sudo` with a rule scoped to that user, and the
entrypoint sets `/data` to `0700` on every start. Remote (http) MCP servers are not affected.

- **Nothing to do for most installs.** The image brings the user, the rule and the variable.
  Fly (`fly/middleware.fly.toml`, volume `/data`), the Compose stack and the Azure VM stack
  (same GHCR image via Compose) pick it up with the image. The first start re-applies
  `chmod 0700 /data` to the existing volume; nothing is moved.
- **Compose:** stdio stays off by default (`MCP_STDIO_ENABLED=false`). With
  `MCP_STDIO_ENABLED=true` in `middleware/.env`, stdio servers now run isolated.
- **A stdio server that used `/data` or `/home/node`** (files, an npx cache, a config file) no
  longer finds them. Its home is `/home/idaria-mcp` (not persisted across image updates); pass
  what it needs through its config fields.
- **The env of a stdio server** is the SDK base, `LANG`/`LC_ALL`/`LC_CTYPE`/`TZ` and its own
  config values on every install. A server that relied on another variable of the middleware's
  environment (for example a proxy setting) needs it as a config field.
- **All stdio servers share the user `idaria-mcp`.** They are isolated from the middleware, not
  from each other: one stdio server can read another's config values. Each gets its own npm
  cache under `/home/idaria-mcp/.npm-cache/`.
- **If stdio is refused with `stdio_isolation_unavailable`** (Discover and the add-server form
  show it), fix the switch. Known causes: a runtime that forbids setuid
  (`--security-opt no-new-privileges`, some rootless or hardened runtimes), a custom image
  without `sudo`, the user or the sudoers rule from the repo `Dockerfile`, or a different runtime
  user than `node`. Only as a deliberate last resort set `MCP_STDIO_RUN_AS=` (empty): stdio
  servers then run as the middleware's user again and can read every stored secret (ADR-0211).
- **Fly:** the entrypoint sets the Machines API socket `/.fly/api` to `0600` when it exists. The
  middleware does not use it. This is still an open check: after the deploy, confirm that
  `ls -l /.fly/api` (if present) shows root-only and that the app is healthy.
- **`/home/node` is now `0700`.**

## Upgrading past v0.210.0 — agents' own bots on Telegram, Discord and Slack

Spec 2042 §5.3, §5.12 (S7), plugin-api 1.79.0, additive. Migration
`0105_agent_channel_identities` runs on boot.

1. **Operators:** an agent can get its own bot per channel under **Operator →
   Agents → the agent → Channels → Own bots**. It needs the channel plugin
   versions that declare `compat.core: ">=1.79.0 <2.0"` (Telegram, Discord,
   Slack). Without an own bot nothing changes: the shared bot with `/agent`
   and the name line.
2. **Behaviour change:** with those plugin versions every Telegram, Discord and
   Slack turn opens the routines scope, so agents there are offered the
   trigger tools and `manage_routine` (as in Teams and the web chat), and
   deliveries go out through the bot the conversation came through. The
   trigger limits and the kill switch apply unchanged (`TRIGGERS_ENABLED`).
   These turns do not become the person's Conductor reminder target
   (`conductorBinding: false`), so reminders and approvals still go where
   they went before.
3. **Purging a deleted agent** stops its own bots first; it answers `502
   channel_identity_release_failed` when an active plugin cannot stop one.

## Upgrading past v0.210.0 — the model gateway and the plugin sandbox enforce; `agent` and `extension` are retired

Spec 2042 §5.10 (#2053), plugin-api 1.83.0, contract step (S3b). It follows
the expand step below. **Breaking for operators** who relied on `observe`.

1. **Check before you deploy:**
   - on the live instance, still on the expand-step kernel,
     `GET /api/v1/admin/model-gateway` must be empty: no entry under
     `model_gateway.calls_outside_context` and none under
     `plugin_egress.observations`. Every entry there is a call the new kernel
     refuses. The remaining kernel call sites are fixed in this release; see
     `docs/model-gateway-call-sites.md`;
   - `MODEL_GATEWAY_MODE` and `PLUGIN_EGRESS_MODE` are no longer read. Both
     are always enforced. Remove them from your `.env` or Fly secrets; a
     value of `observe` has no effect any more;
   - raw model services (`anthropicClient`, `llm`, `llmProviderPool`) are
     refused to every plugin except `model` plugins and the kernel's own
     bundled system modules. Update plugins that still asked for one (for
     example older `channel-teams` versions that used `anthropicClient@1`)
     before you deploy;
   - a long-running task stored before this release has no execution
     context: its model calls are refused and the task fails with that
     reason.
2. **Installed plugins of kind `agent` or `extension`** keep running as
   legacy ("Legacy" chip on the card, a notice on the plugin page). They can
   no longer be updated: an upload, install or update of a package of either
   kind answers `422 package.retired_kind` / `422 install.retired_kind`, also
   when the package is already installed under that kind. Install the
   migrated version instead: a capability (`tool`, `integration`) plus an
   agent built in the Agent Builder, or a `system-module` or `model`. The
   store lists registry and local packages of a retired kind as
   `incompatible`. A profile bundle or snapshot that brings such a package
   at another version, or onto a fresh instance, fails to import it with
   `package.retired_kind`.
3. **An update that makes a plugin a system module** needs the same explicit
   confirmation as a fresh install (`becomes_system_module`, the
   `confirm_archetype` flag). `extension` → `system-module` needs none. The
   prerequisites wizard asks for it and pauses until the operator answers.
4. **Plugin authors:**
   - declare one of the current kinds (`integration`, `tool`, `skill`,
     `channel`, `model`, `archetype`, `system-module`, `agent-template`);
   - declare `capabilities[].side_effects` for every tool. A tool that
     declares nothing is now checked like a `write` by discretion, against
     every label of the turn (`UNKNOWN_TOOL_EFFECT_POLICY` is gone);
   - reach models only through `ctx.llm`, and the network only through
     `ctx.http` or a request covered by the network permission;
   - a native tool can declare the PII fields of its result with the new
     `piiFields` option of `ctx.tools.register` / `registerHandler`. The
     Privacy Shield masks every declared column, whatever its classifier
     says. Kernels before 1.83.0 do not read it;
   - system modules can resolve one agent's envelope through the new
     `agentEnvelope@1` service;
   - a plugin that relies on `piiFields` or `agentEnvelope@1` declares
     `compat.core: ">=1.83.0 <2.0"`.
   See `docs/creating-plugins.md`.

## Upgrading past v0.210.0 — plugin kinds, the model gateway and the plugin network sandbox

Spec 2042 §5.10 (#2053), plugin-api 1.78.0, expand step: everything new is
accepted, the old paths keep working and are observed. The contract step
above (plugin-api 1.83.0) ends `observe` and the retired kinds.

1. **Plugin authors:** the manifest `kind` says what a plugin delivers
   (`integration`, `tool`, `skill`, `channel`, `model`, `archetype`,
   `system-module`, `agent-template`). A new package of kind `agent`, or one
   with a persona, speaker, `prompt_partial` skill or `AGENT.md`, is refused at
   upload (`422 package.retired_kind`, `package.persona_declared`); a package
   already installed keeps running until its migrated version replaces it.
   Personas ship as `agent_templates:`. Declare every tool's
   `capabilities[].side_effects`. Packages that use any of this declare
   `compat.core: ">=1.78.0 <2.0"`. See `docs/creating-plugins.md`.
2. **Operators, new settings (all optional):** `MODEL_GATEWAY_MODE` and
   `PLUGIN_EGRESS_MODE` (`observe`, the default, logs model calls outside an
   execution context and plugins' own network requests outside their
   permission; `enforce` refuses them), `OPERATOR_TOOLS_DAILY_MODEL_CALLS`,
   `MAINTENANCE_DAILY_MODEL_CALLS`, `IDARIA_CLI_PROFILE`. What observe saw:
   `GET /api/v1/admin/model-gateway`. Migration `0089_model_work_runs` runs on
   boot. Since the contract step the two modes are no longer read and both
   always enforce.
3. **Check before you deploy:**
   - an instance or agent kill switch that is still set now halts every model
     call of the instance or agent (chat, verifier, embeddings), not only
     execution scopes: clear stale ones (`execution_kill_switches`);
   - every Claude CLI spawn runs in one profile directory (`CLAUDE_CONFIG_DIR`,
     in the image `/data/claude-cli`); a `CLAUDE.md` or `.claude/CLAUDE.md`
     there refuses every spawn. Locally, set `IDARIA_CLI_PROFILE=inherit` if
     your shell's `CLAUDE_CONFIG_DIR` points at a personal configuration;
   - the CLI's tool list must match the offered loopback tools exactly, or the
     turn is refused.
4. **Dev platform 0.4.0** holds no provider key any more: it needs the
   instance's Anthropic model provider configured.

## Upgrading past v0.210.0 — Direct Line (`#agent` addressing) is gone

Spec 2042 (§5.2, #2052) replaces Direct Line with direct addressing of an
agent. For operators, channel authors and anybody who reads the chat stream.

1. **Users:** `#strategist <question>` is no longer routed to a specialist and
   sticky mode (`#strategist`, `#end`, `#orchestrator`) no longer exists. The
   text goes to the agent the user is talking to, unchanged.
2. **Operators:** `ORCHESTRATOR_DIRECT_LINE_STICKY` and the orchestrator setup
   field `orchestrator_direct_line_sticky` are gone. A value that is still set
   is ignored; remove it at your convenience.
3. **Channel and client code (`@idaria/channel-sdk`):** `SemanticAnswer`,
   `ChatTurnResult` and the stream `done` event no longer carry
   `delegatedAnswer` or `directLineSession`, and the types `DelegatedAnswer`
   and `DirectLineSessionState` are no longer exported. What a colleague
   contributed now arrives in `SemanticAnswer.contributions[]` (types in
   `@idaria/plugin-api`, `speaker.ts`). `agentsConsulted` stays.
4. Stored web chats: a `directLineSession` on an old message is dropped the
   next time the session is saved. Nothing to migrate.

## Upgrading past v0.210.0 — facilitator plugins: the first majors of three services are gone

For an instance with the facilitation engine installed, and for anybody
who wrote a plugin against `agentTurn`, `conversationMessages` or
`conversationSend`.

1. **Update the facilitation engine first, to 1.5.3 or later.** Older
   versions still ask for `conversationMessages` without a version. From
   1.4.0 on that is optional and harmless; before 1.4.0 the engine used the
   first majors for everything and does not work against this kernel.
2. **Your own plugin:** ask for `agentTurn@2`, `conversationMessages@2` and
   `conversationSend@2` by those names, and list them in the manifest
   (`agentTurn@^2`, …). The name without a version answers nothing now. A
   first major under `requires` keeps the plugin from starting; under
   `optional_requires` it is simply absent.
3. Nothing to do in the database: subscriptions of the first major are ended
   at boot (migration 0080).

A plugin of the old engine form (only `provides: facilitationEngine@1`, no
manifest kind `archetype`) is no longer the facilitation engine either; the
engine is the installed archetype plugin that delivers `facilitator`.

## Upgrading past v0.210.0 — `kind` of an agent is gone; say `archetype`

For anything that calls the operator API for agents. The web-ui needs
nothing.

- Read `archetype` where you read `kind` in the answers of
  `GET /api/v1/operator/agents`, `GET /api/v1/operator/agents/enabled`,
  `GET /api/v1/operator/channels` and `POST /api/v1/operator/agents`. The
  values are the same for the two archetypes `kind` knew (`standard`,
  `facilitator`).
- Send `archetype` where you sent `kind` to `POST /api/v1/operator/agents`.
  A body that still carries `kind` is refused with 409.
- The database column `agents.kind` is dropped at boot (migration 0079).
  Nothing has to be done by hand. Rolling the image back afterwards works;
  the column stays gone.

## Upgrading past v0.210.0 — a facilitation engine never gets the shared database pool

Applies to instances with a plugin of kind `archetype` installed (the
facilitation engine `idaria-agent-facilitator`). Instances without one need
nothing.

1. **Update the plugin before the kernel.** A plugin of kind `archetype` that
   still lists `graphPool` under `requires` (the facilitation engine before
   1.3.0) is refused the shared pool by this kernel and has no database. Install
   1.3.0 or later first; it keeps its tables in its own schema `plg_<plugin>`
   under its own database roles.
2. **Check that no role may create objects in `public`.** The kernel refuses a
   plugin database whose roles could create objects outside their schema. That
   right is the default on a database that was created before PostgreSQL 15
   (also after a later upgrade of the server). Check as any user:

   ```sql
   SELECT has_schema_privilege('public', 'public', 'CREATE');
   ```

   If it answers `true`, run as the database owner:

   ```sql
   REVOKE CREATE ON SCHEMA public FROM PUBLIC;
   ```

   The kernel's own user must keep its right to create there. It has it as
   the owner of the database; if your kernel connects as a user that is not
   the owner, grant the right by name **first**
   (`GRANT CREATE ON SCHEMA public TO <kernel user>`), and do the same for any
   other application that shares the database and relied on the default.
3. **If you skipped step 2**, the plugin shows "The plugin's own database could
   not be set up." in the store, and the technical detail names the statement to
   run. Run it and restart idaria: the kernel checks the plugin's database
   again on every start. Nothing is lost in between, the plugin simply does
   not run.

The plugin's roles keep the default `USAGE` on `public`. It cannot be taken
from one role only, and without a right on a table it reads nothing.

## Upgrading past v0.200.2 — the canvas (idaria UI) ships as plugins

The canvas packages are no longer part of the core image. They live in
[`byte5ai/idaria-ui-support`](https://github.com/byte5ai/idaria-ui-support) and
install like any other plugin, from the Hub or as a ZIP, under their old ids:

| Package | Version | Needed for |
|---|---|---|
| `@idaria/ui-channel` | 0.2.0 | the canvas WebSocket (`/idaria-ui/canvas`) the desktop app and canvas hosts connect to |
| `@idaria/ui-orchestrator` | 0.2.0 | `canvasChatAgent@1`, which answers every canvas turn |
| `@idaria/canvas-core` | 0.3.0 | only a plugin that requires `canvasValidator@1` |

The channel and the orchestrator work only together: install both.

**An instance that used the canvas** had these packages installed
automatically. Their registry entries, configuration and vault scopes stay,
but nothing activates them until the packages are uploaded again. To keep the
canvas working:

1. Before or right after pulling the new image, install `@idaria/ui-channel`
   and `@idaria/ui-orchestrator` (Store → Hub, or Store → Local with the ZIPs).
   The ids are free once the core no longer bundles them: on an older core the
   upload is refused as a bundled id.
2. Restart the middleware once. The boot copies the orchestrator's provider
   keys into the canvas plugin's vault scope, and it does so only for an
   installed plugin.

Until then the desktop app still pairs (`/.well-known/idaria-ui` is unchanged
and keeps advertising the canvas `wsUrl`), but the canvas connection fails: the
WebSocket upgrade is a 404.

**A new instance** has no canvas until both plugins are installed.

## Upgrading past v0.181.1 — one error contract for plugin uploads, Hub installs and the builder

A plugin package reaches the host through three routes — ZIP upload, Hub
install and builder install — and all three feed the same ingest pipeline. They
now answer its refusals the same way (`middleware/src/plugins/ingestErrorContract.ts`):

| Refusal | Status | Codes |
|---|---|---|
| Host state says no | **409** | `package.id_conflict_builtin`, `package.id_conflict_bundled`, `package.duplicate_version`, `package.downgrade_blocked`, `package.incompatible_core` |
| Over a size cap | **413** | `package.too_large`, `zip.file_too_large`, `zip.total_too_large` |
| The package must change | **422** | everything else (`package.*`, `zip.*`) |

The body always carries `code` and `message`, plus `params` and `details` when
the pipeline sets them. What changes for an API client:

- **Hub install** (`POST /api/v1/install/registry/:id`): conflicts were partly
  422 and size refusals 422; they are now 409 and 413, and `params`/`details`
  are no longer dropped — also for a refused `depends_on` parent.
- **Builder install** (`POST /api/v1/builder/drafts/:id/install`):
  `package.incompatible_core` was 500 and is now 409 (`reason: conflict`);
  `zip.*` and other unmapped ingest codes were 500 and are now 422
  (`reason: manifest_invalid`); `params` is passed through.
- **ZIP upload** (`POST /api/v1/install/packages/upload`): codes it had not
  mapped (`package.entry_unscannable`, `package.ui_arbitrary_tailwind_value`,
  `package.migration_failed`, …) were 400 and are now 422. A file that is not a
  ZIP is **422 `zip.invalid`** whatever content-type or file name the client
  sends (it was 400 `upload.upload.multipart` for a non-zip mimetype); a
  multipart body that cannot be parsed is 400 `upload.multipart` (single
  prefix). An entry that escapes the package (`../x`, `/x`) is **422
  `zip.path_escape`** with `params.entry` (it was 500 `internal`).
- **Hub install of a package that is already there** (same version, same
  sha256 in the upload store) answers **200** with `"already_present": true`
  and the dependency chain, without downloading or ingesting again. It used to
  answer 422 `package.duplicate_version`.
- **Install-job configure** (`POST /api/v1/install/jobs/:id/configure`): a
  validation failure (`install.validation_failed`) leaves the job in
  **`awaiting_config`** with the field errors on `job.error`, so the corrected
  values can be sent to the same job. It used to move the job to `failed`, and
  every further configure answered 409 `install.wrong_state`. Other refusals
  (e.g. `install.template_invalid`) still end the job.

Nothing to do for the operator UI: it ships with the matching changes.

## Upgrading past v0.180.1 — installing an older plugin version is refused unless you confirm it

Installing a version **older** than the one a plugin already has used to go
through as if it were an update: the running instance was swapped, the config
migration ran, and the replaced package folder was deleted. Both routes that
can do it are now guarded.

- **Hub install with an explicit version**
  (`POST /api/v1/install/registry/:id?version=X`) and **ZIP upload**
  (`POST /api/v1/install/packages/upload`) answer **HTTP 409
  `package.downgrade_blocked`** when `X` sorts below the installed version.
  Nothing changes on the host: the installed version keeps its entry, its
  folder and its running instance.
- **To downgrade on purpose**, repeat the call with the consent flag:
  `?allow_downgrade=1` on the Hub route, or an `allow_downgrade=1` form field
  (or the same query parameter) on the upload route. The response then carries
  `"direction": "downgrade"`, and the log line reads
  `[upload] ingest OK … [downgrade]` with the migration as
  `v0.2.1 → v0.2.0 (downgrade)`.
- **The replaced package is kept until the new version activates.** It moves to
  `<uploaded-packages>/<plugin-id>/.retired-<version>/` and is deleted once
  activation succeeds — or right away when the plugin was not running, since
  there was no live instance for the swap to break. If activation fails, the
  folder stays and the log names its path: it holds the complete previous
  package, so the way back is to zip that folder and upload it with
  `allow_downgrade=1` (going back is itself a downgrade). At most one retired
  copy per plugin is kept, so a plugin's disk footprint can double during a
  swap.
- **Profile-bundle imports are unaffected**: a bundle pins exact versions, and
  the importer carries that consent itself (the swap is logged as
  `[bundle] vendored <id>: <old> → <new> (bundle pin)`).

No configuration change is needed. If you script plugin installs with an
explicit `?version=`, add `allow_downgrade=1` wherever you deliberately roll a
plugin back.

## Upgrading past v0.178.2 — tool refusals, SEO analyst, MCP outbound guard

- **Plugin tools can refuse a call readably (plugin-api 1.28.0).** A tool that
  throws `ToolRefusalError` (recognised by `name`) gets its message passed to
  the model as `Error: tool \`<name>\` refused the call: …` instead of the
  withheld notice; so do idaria's own `ctx.http` blocks. Throw it only when the
  tool did nothing and the message contains no data. Nothing changes for any
  other exception. A plugin that also targets older hosts can throw
  `Object.assign(new Error(msg), { name: 'ToolRefusalError' })`; an older host
  withholds it as before.
- **SEO analyst 0.2.0 fails instead of reporting on an unreached site.**
  `check_technical_seo` and `audit_site` now reject a blocked or unreachable
  root/start URL like `analyze_page` does, and a blocked robots.txt or sitemap
  shows up as the issue `fetch.blocked`. The plugin also activates without
  internet access now; only an audit mode or allow-list that forbids
  `target_base_url` still stops activation.
- **MCP: link-local and metadata hosts are refused.** A registry URL or a
  manual `http`/`sse` MCP server pointing at `169.254.0.0/16`, `fe80::/10` or a
  metadata alias is rejected on save, and a row saved earlier now reports
  `blocked_host` on Discover, rescan and tool calls instead of "fetch failed".
  Private and loopback hosts are unaffected. New optional switch
  `MCP_STDIO_ENABLED` (default `true`); set it to `false` to forbid stdio MCP
  servers, which start processes inside the middleware container. The host
  rule only works as an SSRF control with stdio off, since with stdio on the
  same admin can start any process anyway.

## Upgrading past v0.178.1 — answer verifier: Privacy Shield rendered answers are checked by their prose

Up to v0.178.1, `enforce` withheld every answer Privacy Shield v4 rendered
server-side (`answerSource: 'privacy-render'`, a `v4_render_answer` table or
list): the verifier may not see the real values the shield kept from the
model, so it never got the answer and recorded `unavailable` /
`privacy_shield`. Behind the shield, `enforce` therefore delivered almost no
data answer. This supersedes the "Privacy Shield v4 rendering and `enforce`
do not combine" point under v0.167.13 below.

- **The prose is verified, the values are system data.** The privacy guard
  (0.9.0, plugin-api 1.27.0) reports the model's prose apart from the rows
  (`PrivacyRenderedAnswer.prose`). The verifier checks that prose through the
  turn's privacy view, like any model answer; the cell values the server
  materialized from the turn's tool results never reach it. A contradicted
  prose buys the usual correction retry, which re-renders.
- **A render with no prose goes out as system data.** New skip reason
  `system_data`: released without the disclaimer, in both modes, with a
  `verifier_verdicts` row (`status = 'skipped'`, `reason = 'system_data'`).
  The web chat marks every rendered answer with an "original system data"
  chip instead of a verifier chip for such a turn.
- **Not checked, by design:** the model's choice of dataset and verbs (as with
  any tool query) and the column labels and rank header it writes into the
  table.
- **Still withheld in `enforce`:** a rendered tool error or sign-in prompt
  (`answerIsError`) and a render from a privacy guard older than 0.9.0 (it
  reports no `prose`, so prose and values cannot be told apart). (Behind the
  shield a Direct Line relay was withheld too; Direct Line was removed with
  spec 2042.) Upgrade the privacy guard together with the
  core.
- **`shadow` costs more.** Rendered answers with prose now run the full
  pipeline in `shadow` too: extra verifier model calls and rows that were not
  there before.

## Upgrading past v0.176.0 — auth cookies and pairing URLs take their scheme from the connection, not from a header

**This one can change behaviour on an existing deployment, so read it before
pulling the image.** Up to and including v0.176.0 the middleware decided the
`Secure` flag on `idaria_session`, `idaria_login_device` and the OIDC PKCE
cookie by reading the request's `X-Forwarded-Proto` header directly, and ran
with Express's `trust proxy` set to `true`. Whoever sent a request therefore
chose the flag: `Secure` on a plain-HTTP login that sent the header, and no
`Secure` behind a TLS proxy that did not set it
(`docs/security-architecture.md` §10o, issue #1310).

What changes:

- **`Secure` now follows the connection.** `req.secure`, which applies
  `X-Forwarded-Proto` only from a hop you have named.
- **`TRUSTED_PROXY_ADDRESSES` (new, default empty)** is Express's `trust proxy`
  value: the addresses, `IP/bits` blocks or `loopback` / `linklocal` /
  `uniquelocal` aliases of the proxies in front of the middleware. Empty means
  no hop may speak for the client. **It is not a hop count** — Express counts
  the immediate peer as a trusted hop, so `1` would trust a client that
  connects directly and believe the header it wrote for itself. A bare number
  is refused at boot, and neither is a `/0` block (`0.0.0.0/0`, `::/0`) — a
  zero-length prefix matches every address, which is the `trust proxy = true`
  this replaced.
- **`PUBLIC_SCHEME` (new, default `auto`)** — the scheme clients reach the
  deployment over: `auto` follows the connection, `https` declares TLS whatever
  the process can observe, `http` declares plain HTTP. One setting rather than a
  cookie flag, because it also decides the `https`/`wss` URLs the pairing
  descriptor hands out — a `ws://` URL on an HTTPS page is mixed-content
  blocked.
- **`WEB_UI_PUBLIC_SCHEME` (new, read by the web-ui, default `http`).** The
  `/bot-api` proxy now states `X-Forwarded-Proto` itself and drops the browser's
  value. It is a declaration, not a derivation: a Next Route Handler cannot
  observe its own TLS (`req.nextUrl.protocol` is built by next from that very
  header). Set `https` when the web-ui sits behind a TLS-terminating edge. The
  same value decides the scheme of the pairing descriptor the web-ui serves at
  `/.well-known/idaria-ui`.

**Does this affect you?** Check the Set-Cookie lines on a login:

```
curl -si -X POST 'https://<your-host>/api/v1/auth/login/local' \
  -H 'content-type: application/json' \
  -d '{"email":"<admin email>","password":"<password>"}' | grep -i set-cookie
```

Both cookies should carry `Secure` on any HTTPS deployment. If they do not,
pick one of the two settings below. The boot log prints what is in force:
`[middleware] request trust boundary: trusted proxies=…, public scheme=…`.

**Fly.io.** `fly/middleware.fly.toml` now sets `PUBLIC_SCHEME=https`, and
`fly/web-ui.fly.toml` sets `WEB_UI_PUBLIC_SCHEME=https`; a
`fly deploy --config fly/middleware.fly.toml` picks them up. `https` rather
than a proxy address because neither path proves TLS to `req.secure`: direct
requests come from Fly Proxy, whose address cannot be named stably, and
requests through web-ui arrive over `.internal`, a plain-HTTP 6PN hop with no
proxy in between. The one-click updater only swaps the image and keeps the old
settings — there, set both once with
`fly secrets set PUBLIC_SCHEME=https --app <middleware-app>` and
`fly secrets set WEB_UI_PUBLIC_SCHEME=https --app <web-ui-app>`. Without the
second, the web-ui's pairing descriptor keeps advertising `ws://`, which the
HTTPS page then blocks as mixed content.

**Render.** `render.yaml` now sets `PUBLIC_SCHEME=https` on the middleware and
`WEB_UI_PUBLIC_SCHEME=https` on the web-ui. An existing
blueprint deployment does not pick up a changed `render.yaml` on its own: set
both in the Render dashboard, or re-sync the blueprint.

**docker-compose.** Nothing to do for the shipped stack: both services are
published on `127.0.0.1` over plain HTTP, and the defaults correctly leave the
cookies without `Secure` — a browser would discard a `Secure` cookie served
over `http://127.0.0.1`, which looks like a login that silently does nothing.
If you put a TLS-terminating reverse proxy in front, set
`TRUSTED_PROXY_ADDRESSES` to its address (or `loopback` when it runs on the
same host) **if** it sets `X-Forwarded-Proto`, and `PUBLIC_SCHEME=https` if it
does not. Setting `https` on a stack that is still reachable over plain HTTP
breaks sign-in silently, so check the curl above afterwards.

**Desktop.** Nothing to do. The shell reaches the kernel over loopback on
plain HTTP, and the cookies correctly carry no `Secure` there.

**If you had worked around the old behaviour** by injecting
`X-Forwarded-Proto: https` at a proxy to get `Secure` cookies, that no longer
works unless you also name that proxy in `TRUSTED_PROXY_ADDRESSES`.
`PUBLIC_SCHEME=https` is the simpler replacement.

**Pairing URLs changed the same way, on all three surfaces.** The kernel's
`/.well-known/idaria-ui`, the channel's `/idaria-ui/info` and the web-ui's own
`/.well-known/idaria-ui` each derived `https` / `wss` from the same raw header,
so a client could pick the scheme of the canvas URL and login base it was then
handed. The two kernel surfaces now follow `PUBLIC_SCHEME` — which is why it is
one setting and not a cookie flag: set `https` for the cookies and the pairing
URLs stay `https`/`wss` with it. The web-ui surface follows
`WEB_UI_PUBLIC_SCHEME`, since that process has its own declaration. **Set both
on an HTTPS deployment**: the web-ui's descriptor is the browser-facing one, and
with only `PUBLIC_SCHEME` set it would still advertise `ws://`, which an HTTPS
page blocks as mixed content. `X-Forwarded-Host` is still honoured, and
`IDARIA_UI_PUBLIC_WS_URL` still overrides the whole URL — set it if a split
deployment advertises the wrong scheme after the upgrade.

## Upgrading past v0.171.5 — answer verifier: `enforce` releases an unconfirmed answer with a disclaimer

Applies only with `VERIFIER_MODE=enforce`; `shadow` is unchanged.

- **Unconfirmed is no longer withheld.** An answer whose claims the verifier
  could not all confirm, none of them refuted, now reaches the user with a
  short paragraph in the disclosure locale: "Hinweis: Ein Teil der Angaben in
  dieser Antwort ließ sich nicht automatisch bestätigen. Prüfe wichtige
  Angaben bei Bedarf im Quellsystem." ("Die Angaben … ließen sich nicht
  automatisch bestätigen …" when it confirmed none; English: "Note: some
  statements / the statements in this answer could not be confirmed
  automatically. …"). That covers the verdict `approved_with_disclaimer` and
  `skipped` with `no_checkable_claims` or `incomplete_coverage`: a partly
  confirmed answer, one whose claims no checker takes, one longer than the
  extractor reads, and one with a contradiction the evidence judge reported
  but could not confirm (judged on Privacy Shield placeholders, not
  reproduced on recheck, or citing no evidence, evidence it was never shown
  or another record than the claim is about). The badge
  stays `partial` or `unverified`, never `verified`. Behind the Privacy
  Shield a contradiction the judge found on a request masking changed
  therefore no longer stops an answer; one found on an unchanged request is
  rechecked and still can, and so can the deterministic Odoo re-query, the
  citation checks and the trace checks.
- **Still withheld:** a contradiction, a missing or invented `[ref:…]`
  citation, live data claimed without the call that fetches it (`blocked`), a
  turn the verifier could not run on (`unavailable`, Privacy Shield
  included), and an answer whose every check that ran failed technically
  (`check_failed`, for example when all of its claims went to the evidence
  judge during an outage). There is no setting to
  restore the stricter rule.
- **Fewer false gaps.** Extraction, the verbatim guard and the trigger now
  read the answer without its `[ref:…]` citation markers, as the user reads
  it; a marker mid-sentence used to make a faithful claim count as "not in
  the answer". The record a marker cites (`odoo:res.partner:42`) is still
  handed to the evidence lookup, for the claims of the marker's own sentence.
- The log line `[verifier/service] answer released with disclaimer run=…`
  (verdict, cause and per-claim bases; no answer text) marks each such
  answer.

## Upgrading past v0.167.17 — plugins: upload and install check `compat.core`

A plugin links against the host's `@idaria/plugin-api` at runtime. Its
manifest states the versions it runs on in `compat.core`, which until now was
only displayed. From this release on, a plugin whose `compat.core` excludes
this host's `@idaria/plugin-api` version is refused:

- **Upload, Hub install, builder install:** the ZIP is rejected before it is
  stored, with code `package.incompatible_core` (HTTP 409 on all three routes
  since the error-contract unification above; before it, only the upload
  answered 409).
- **Install from the store:** `install.incompatible_core` (HTTP 409). This also
  catches a package uploaded before this release.

The message names the plugin, its range and this host's version: install a
plugin version whose range includes it, or update idaria. Plugins that are
already installed keep booting, and the bundled plugins always match.

**Minimum host for Hub plugins.** A plugin's `compat.core` is the minimum host
it needs. `@idaria/plugin-web-search`, `@idaria/diagrams` and
`@idaria/plugin-discussion` 0.2.0 needed `@idaria/plugin-api` 1.20.0 although
their manifests admitted every 1.x host, and did not load on an older one.
0.2.1 loads there again; on such a host a failed call answers
`Error: <tool> failed; details are in the server log (ref <ref>)`, with the
full error in the log under that ref. `@idaria/plugin-discussion` 0.2.1
declares its real minimum, `compat.core: ">=1.3 <2.0"`.

## Upgrading past v0.167.14 — desktop app: macOS 13 or later from the Electron 44 build

The desktop app's runtime moved from Electron 37 to Electron 44 (2026-09-30).
Electron 44 does not run on macOS 12 or earlier, and the packaged app declares
macOS 13 (Ventura) as its minimum. v0.167.14 is the last release built on
Electron 37.

- **macOS 11 and 12:** the update feed declares macOS 13 as its minimum, so
  these Macs are no longer offered updates. Each keeps the version it runs;
  the newest one that still starts there is v0.167.14, which gets no further
  Electron security fixes. The updater of every release from v0.167.9 on says
  so: once at startup when the first Electron 44 release appears, and on every
  "Check for Updates…" ("idaria X needs macOS 13 or later"). An app still on a
  release before v0.167.9 reports "already on the latest version" instead,
  because its updater predates the notice; install v0.167.14 by hand to get
  it. Updating macOS to 13 or later brings the next update. An app installed
  by hand from a newer DMG does not start on macOS 11 or 12.
- **Windows:** nothing to do. From this build on, the app pins the publisher
  name of its Authenticode signature and refuses an update that is not signed
  under it. The update *to* this build is not checked yet; every later one is.
- **Linux:** Electron 44 no longer supports the Unity desktop environment.

## Upgrading past v0.167.13 — answer verifier: honest verdicts, `enforce` withholds what it could not confirm, re-entries replay tool results

One additive schema change, applied at startup: knowledge-graph migration
`0034_verifier_verdict_reason` adds a nullable `reason` column to
`verifier_verdicts`. One new, optional setting
(`verifier_resample_on_borderline`). Everything here applies only when the
answer verifier is enabled (`VERIFIER_ENABLED=true`, or the
`verifier_enabled` setup field of `@idaria/verifier`); withholding, the
stream retry and the tool replay only in `enforce` mode (`VERIFIER_MODE`, or
`verifier_mode`). The last section is the exception: it applies to every
turn behind the Privacy Shield. [`security-architecture.md`](security-architecture.md)
§6e and §7c have the full policy.

### Verdicts say what was checked (all modes)

- **SQL on `verifier_verdicts`.** `status` now also holds `skipped` (nothing
  checkable in the answer) and `unavailable` (the verifier could not run).
  Both used to be stored as `approved`, so the share of `approved` rows drops.
  It drops further because an answer the verifier could check only in part
  (a claim no checker accepts, more claims than `VERIFIER_MAX_CLAIMS`, an
  answer longer than the 6000 characters the claim extractor reads, or a
  claim the extraction returned that is not in the answer or longer than 300
  characters) is now `approved_with_disclaimer`, its unchecked claims and
  coverage entries counted in `unverified_count`, which now always counts
  every unverified claim of the row. A dashboard or query that reads
  `status = 'approved'` as "clean turn" is now correct, but its numbers
  change. The new `reason` column holds the closed reason code of a
  `skipped` row (`no_trigger`, `no_claims`, `no_checkable_claims`,
  `incomplete_coverage`) and of an `unavailable` row (`extractor_error`,
  `pipeline_error`, `privacy_shield`); it is NULL on every other row and on
  rows written before the upgrade.
- **Fewer confirmed claims from the evidence judge.** A judge verdict counts
  only when it cites an evidence snippet its own request showed, and a claim
  about one specific record is checked against exactly that record: a record
  missing from the knowledge graph leaves the claim unconfirmed, where a
  sibling record of the same model used to verify or contradict it. Behind
  the Privacy Shield, a claim the verifier cannot map back onto the answer
  the user saw is reported as not checked. Shadow-mode figures recorded
  before this update are not comparable with later ones.
- **Clients of the `verifier` stream event** (`/api/chat/stream`, public API
  keys). `summary.status` can be `skipped` / `unavailable`, `summary.badge`
  `unverified` / `unavailable`, and a `summary.reason` code,
  `summary.uncheckedCount` and `summary.uncoveredCount` appear. The badge is
  `unverified` or `unavailable` whenever no claim was confirmed or
  contradicted — also on an `approved_with_disclaimer` status — so key on the
  badge, not on the status. Show a result as checked only for `verified` /
  `partial` / `corrected` / `failed` with `claimCount > 0`; `corrected`, like
  `verified`, now means every claim was confirmed.
- **`VERIFIER_MAX_CLAIMS`** keeps its value and default (20) and caps how many
  claims are checked per answer. Claims beyond it are no longer dropped; they
  are reported as not checked. The claim extractor asks the model for one
  claim more than the cap and reports a list that reaches that limit as
  possibly incomplete, so a model that stops at the limit cannot hide claims
  either. Both keep the answer at "partly verified".
- **Plugins built against `@idaria/verifier` types.** A `switch` over
  `VerifierVerdict['status']` must handle the two new statuses before it
  compiles again. An `unverified` claim verdict may carry
  `cause: 'not_checked' | 'check_failed'`, and a claim may have the synthetic
  type `coverage_gap`. `ClaimExtractor.extract` now resolves
  `{ claims, gaps }` instead of a claim list, returns every valid claim
  instead of cutting the list at `maxClaims`, reads every `record_claims`
  call of the model's response, and names in `gaps` what it did not cover —
  claims that are not in the answer (`claims_not_in_answer`), which it used
  to drop without a trace; claims longer than `MAX_CLAIM_CHARS` (300;
  `claims_too_long`), which it used to cut to their first 300 characters
  before checking them; and, behind a Privacy Shield, claims that do not map
  back onto the answer the user saw (`claims_not_restored`). A claim's
  `text` is the span of the answer it quotes (case and whitespace may differ
  from the model's text), never longer than `MAX_CLAIM_CHARS`. A `switch`
  over `ExtractionGap` must handle both new values. Give `VerifierPipeline`
  the same `maxClaims` to cap the checks. A plugin that provides its own
  `verifier@1` pipeline gets its verdict held to its claims
  (`bindVerdictToClaims`): a status its claims do not back is lowered, and
  `approved` over no claim, an unknown status or a `reason` outside the
  closed codes is reported as `unavailable` / `pipeline_error`.
- **Knowledge-graph providers.** `findEntities` takes an exact-id filter,
  `FindEntitiesOptions.id` (`@idaria/plugin-api` 1.21.0, additive); both
  bundled backends implement it. A third-party `knowledgeGraph` provider that
  ignores the option returns other records, which the verifier now discards:
  claims about a specific record then get no graph evidence until the
  provider implements the filter.

Teams and Telegram need nothing: they keep receiving only the four badges they
know and show no badge for turns without evidence.

### `enforce` withholds what it could not confirm, on the stream too

> Superseded in part after v0.171.5: an answer the verifier could not fully
> confirm, none of it refuted, goes out with a disclaimer instead of being
> withheld (see "Upgrading past v0.171.5" above).

- **Answers the verifier could not confirm are withheld.** `enforce` delivers
  an answer only when its verdict is `approved`, or `skipped` because no
  trigger pattern matched the answer or the extraction found no claim in it.
  An answer released on either reason goes out unchecked. The trigger
  patterns cover euro amounts, accounting references, `yyyy-mm-dd` and
  `dd.mm.yyyy` dates, percentages, hour and day counts, and an aggregate
  keyword such as `Summe` or `total` in an answer that also holds a number of
  three or more digits, so an answer whose figures are all in other formats
  (a dollar amount, an English-format date) goes out unchecked unless it also
  holds such a keyword: `Total: $500` is checked.
  Every other verdict replaces the answer with a short notice in the
  operator's disclosure locale: a contradiction, but also a partly confirmed
  answer, an answer whose claims no checker takes, and a turn in which the
  verifier could not run. An answer longer than the 6000 characters the
  claim extractor reads is never fully covered, so once a trigger pattern
  matches it, the answer is always withheld. Before switching, run `shadow`
  and compare. Of the answers `shadow` verified, `enforce` delivers the rows
  with status `approved` and the `skipped` rows whose reason is `no_trigger`
  or `no_claims`. Count only rows written since this upgrade — an older
  `skipped` row has no reason:

  ```sql
  SELECT count(*) FILTER (
           WHERE status = 'approved'
              OR (status = 'skipped' AND reason IN ('no_trigger', 'no_claims'))
         ) AS delivered,
         count(*) AS verified
    FROM verifier_verdicts
   WHERE mode = 'shadow' AND created_at >= '<upgrade time>';
  ```

  Two things the rows do not show. Behind the Privacy Shield, `shadow` writes
  no row for an answer the verifier may not see — one the shield rendered
  server-side, or a turn that handed over no privacy view, such as a Direct
  Line relay — and `enforce` withholds every one of them; each such turn logs
  `[verifier/service] verification skipped run=<id>: <reason>`, so add their
  number to `verified`. And `shadow` runs no correction retry, so a
  contradicted answer `enforce` would correct counts as withheld here: the
  share is a lower bound in that respect.
- **Privacy Shield v4 rendering and `enforce` do not combine.** An answer the
  shield renders server-side holds real values the model never saw, so it is
  never sent to the verifier; `enforce` withholds it (summary `unavailable`,
  reason `privacy_shield`, a `verifier_verdicts` row with status
  `unavailable`). That includes rendered tool errors and sign-in prompts (and,
  until Direct Line was removed with spec 2042, a Direct Line relay behind the
  shield). With v4 rendering active, expect no rendered answer to
  reach users in `enforce`, except on a turn that also carries an input card:
  that exemption (next point) is checked first and releases the turn
  unchecked, rendered answer included. The shield's own refusal of a prompt
  it cannot mask and the security screening's quarantine notice go out as
  before, without a verdict.
- **Turns with an input card are delivered unchecked.** A turn that ends with
  a choice card, an MCP input form, a slot picker or an OAuth consent prompt
  is released without a verdict, and so is the answer the card rides on — a
  slot picker, a consent prompt or a choice card added after the answer can
  come with a complete factual answer.
- **Streaming clients wait for the verdict.** On `/api/chat/stream`, the
  public API-key stream and the canvas, no answer text arrives before the
  turn and its verification (two LLM calls plus the source checks) have
  finished; then the whole answer arrives at once, as a single text delta.
  The canvas skeleton waits too: it appears with a released answer and not
  at all with a withheld one. A turn without tool calls sends only its start
  events (routing, iteration start) in between on the API-key stream — give
  API clients a read timeout that covers a full turn plus verification.
- **The stream retries a contradiction.** Every stream consumer —
  `/api/chat/stream`, the public API-key stream, a channel that streams its
  turns — now gets one correction retry on a contradiction (canvas turns do
  not); `chat()` callers had it already. Nothing reaches the client before
  the final verdict; a client sees a second `iteration_start` while the
  retry runs, and a contradicted turn takes up to twice as long before its
  answer or the notice arrives. `VERIFIER_MAX_RETRIES=0` (or the
  `verifier_max_retries` field) switches the retry off on both paths.
- **Teams and Telegram** now show the notice instead of an answer that is
  still contradicted after the correction retry (previously delivered with a
  "contradiction found" badge); `VERIFIER_MAX_RETRIES` keeps its default
  of 1. An answer that ends with `NO_REPLY` after other text is checked like
  any answer; when the verifier withholds it, the channel posts the notice
  instead of staying silent.
- **API clients** that switch exhaustively over `done.answerSource` must
  handle `"verifier-blocked"` (always with `answerIsError: true`; `answer` is
  the notice). A client that renders `done.answer` needs no change.
  `done.verifier` now carries the verdict in `enforce` mode; the trailing
  `verifier` event is still sent, and its `summary.reason` can be
  `privacy_shield`. A withheld turn that had also failed after a tool
  committed keeps `degraded: true` and `committedTools`. Plugins compiled
  against `@idaria/channel-sdk`'s `AnswerSource` and `VerifierSummaryReason`
  types, or `@idaria/verifier`'s `VerifierUnavailableReason`, see the
  widened unions.
- **Not covered:** agents on the subscription-CLI runtime (`claude-cli`
  provider) and proactive routines are not verified, whatever the mode.

### Resample and retry re-generate the answer from the first run's tool results

- **The first run's tool results are replayed.** A borderline resample and a
  correction retry used to run the whole turn again, tools included, so a
  write could run two or three times for one message. They now get the first
  run's tool results back instead and execute none of the recorded external
  calls again. A sub-agent that interned data behind the Privacy Shield, or
  read a bypassed result, runs again, and its own calls are replayed the same
  way. When the re-sampled model wants a call the
  first run did not make, it runs only if it is one of the kernel's own
  reads; any other call — every plugin, MCP, specialist-agent and sub-agent
  tool — ends the re-entry: a resample keeps the first answer, a retry
  withholds it with the `failed` badge. Expect fewer `corrected` badges on
  turns that wrote something, and the log lines
  `[verifier/service] retry abandoned run=…` / `resample abandoned run=…`
  naming the tool or the reason. A re-entry that fails for any other reason
  logs `retry FAIL run=… class=<error class> code=reentry_turn_failed`,
  without the error's message.
- **Switching the resample off.** The new setup field
  `verifier_resample_on_borderline` of `@idaria/verifier` turns the
  borderline resample off with `false` (default `true`).
  `VERIFIER_RESAMPLE_ON_BORDERLINE` seeds it, like every `VERIFIER_*`
  variable, only when the plugin is installed for the first time; on an
  existing install set the field in the plugin's settings.
- **One record per message — the delivered answer.** A re-entry no longer
  writes its own session-log row, fact extraction, turn-hook events or
  `turn_receipts` row. When a message can be re-entered, its session-log row
  (with the knowledge-graph turn, fact extraction, an auto-promoted memory
  and `onAfterTurn`) is written once, right after the verdict, for the answer
  that goes out — a delivered retry's or resample's, not the first run's —
  or for the answer the final verdict withheld; the stream's `done.turnId`
  names that row, so "save as memory" saves the delivered answer. It still
  lands before the answer goes out. A message has one receipt row, written
  once after the last pass, whose receipt covers every pass and, behind the
  Privacy Shield, the verifier's requests on each; the delivered answer
  carries that receipt and the stream's `done.receiptId` names the row.
- **An upload is imported once per message.** A CSV or XLSX attached to a
  message that the verifier re-enters used to become a new dataset on every
  pass (two or three per file). The re-entry now reuses the first run's
  import and its dataset id. Datasets an earlier release created twice for
  one message stay; their owner can delete the extra copies through
  `DELETE /api/v1/datasets/:id`.
- **The correction hint names the claims only.** The hint no longer passes
  the value the verifier measured, or any other evidence it fetched, to the
  model: the retry corrects from the turn's own tool results or says that a
  claim could not be confirmed, so a retry that used to copy the verified
  figure may now be withheld instead. With `mask_user_prompt` on, the hint
  is masked like the user's message (its masked spans show on the message's
  privacy receipt), and a retry whose prompt cannot be masked is abandoned.
  Behind the Privacy Shield a retry whose hint the turn's masking would
  alter is not sent at all — the answer is withheld with the `failed` badge
  and the log says `retry withheld`.
- **Long-running tasks are unaffected by a re-entry.** A task started with a
  `<tool>_start` tool (for example a deferred sub-agent) keeps running its
  own tool calls while the verifier re-enters the message; it no longer ends
  as `failed` or abandons the retry because of it.
- **A failed write is not repeated.** Independent of the verifier, the
  orchestrator's own tool loops and a subscription-CLI sub-agent no longer
  repeat a write call (same tool, same input) that ended in an exception
  within the same message; the model gets a notice that the outcome is
  unknown. Sub-agents already behaved this way.
- **An MCP call is sent once per message the verifier may re-enter.** The
  MCP client used to re-send a call once after a transient transport
  failure, which cannot tell "never executed" from "executed, reply lost" —
  so a write could run twice below the replay. Inside a message the verifier
  may re-enter — in `enforce` with the correction retry allowed (on `chat()`
  also with only the resample), on the stream not on canvas turns — it now
  sends each call once: a lost reply reaches the model as the MCP error, and
  the model decides whether to ask again. Other turns keep the one retry.
- **What the replay does not cover.** It holds for one message in one
  process: a new message, a retried HTTP call or another instance runs its
  tools again. A tool result the Privacy Shield fails to intern no longer
  reaches the model raw, on a re-entry neither (next section).
- **API clients and plugins** reading run traces see `replayed: true` on
  `RunToolCall` / `RunAgentInvocation` entries a re-entry handed back
  (`@idaria/plugin-api` 1.21.0, additive).

### Behind the Privacy Shield, every turn: an uninternable result is withheld, a failed turn keeps its receipt

- **A tool result the shield cannot intern is withheld.** When interning a
  tool result throws (`internToolResultV4` in the privacy provider), the
  model used to get the raw result — for every tool but `query_dataset`.
  Every seam now hands it a short error notice instead, saying that the call
  ran and its result was withheld: the chat path, a sub-agent's inner calls,
  the subscription-CLI loopback dispatcher and the MCP input-card replay. A
  privacy provider that fails on every result now costs answers instead of
  sending rows to the model provider: expect turns that tell the user a
  result is temporarily unavailable, and the log line
  `privacy.internToolResultV4 threw — result WITHHELD`. The public MCP
  endpoint already refused such a call and is unchanged.
- **A turn that fails or that the client leaves keeps its receipt.** A turn
  that throws, or whose stream ends before `done` (an error, or a client that
  disconnects — also before the model ran, for example at the plan
  annotation after an MCP input-card answer was replayed), used to drop its
  privacy receipt while freeing its privacy state; one left at that first
  annotation was not freed at all. It now writes the receipt to
  `turn_receipts` like any turn — or, in a message the verifier may re-enter,
  merges it into the message's one row. That row belongs to the first run
  when the first run had a receipt, otherwise to the earliest re-check that
  had one, so a message whose only receipt comes from a re-check that failed,
  was abandoned or was cut off still gets its row. Expect receipt rows for
  failed and abandoned turns; a `done` event names one only when it is the
  message's row.

## Upgrading past v0.167.12 — desktop app: database passwords, no TCP port on macOS and Linux

On macOS and Linux the desktop app's embedded database no longer listens on a
TCP port, and on every platform it now requires passwords. Existing installs
migrate on their first start after the update: the local PostgreSQL cluster
moves from password-less `trust` rules to SCRAM passwords, and the kernel to a
role without superuser rights (`desktop/README.md` § Database authentication).
Nothing to do beforehand. The log of that start says so:
`[db] migrating a trust-authenticated cluster to SCRAM passwords before it starts`.

- **No database port on macOS and Linux.** The embedded server now listens
  only on a Unix socket in `<app data>/pg-socket` (owner-only; a private
  temporary directory when that path is too long for a socket), not on
  `127.0.0.1`. External tools can no longer connect to the embedded
  database: both passwords stay encrypted inside the app and no supported
  path hands them out (a follow-up in `docs/middleware-agent-handoff.md`
  §13 tracks an operator export if that is ever needed). Windows keeps
  `127.0.0.1`.
- **Rolling back** to an earlier desktop build: that build connects without a
  password and cannot open the migrated cluster. Before starting it, restore
  the pre-update snapshot the updater took: `snapshots/pgdata-pre-<version>-<stamp>/`
  as `pgdata/`, and its `.secrets.enc` as `secrets.enc`.
- **A snapshot restored without its `.secrets.enc`**, or a lost `secrets.enc`:
  the next start re-provisions the database passwords with the server stopped
  (single-user mode, no port open) and logs it at warn level. The kernel-vault
  caveat in `desktop/README.md` § Secrets and recovery still applies.

## Upgrading past v0.167.11 — answer check and tool errors behind the Privacy Shield, Excel formulas

Nothing to migrate: no schema change and no new variable. What an operator
notices ([`security-architecture.md`](security-architecture.md) §5a, §6c and
§6e have the full policy):

### The chat's completion waits for the answer verifier

Applies to instances that run both the privacy plugin and the answer verifier
(`VERIFIER_ENABLED`). The behaviour changes on update:

- **Streaming completion waits for the verifier.** The streamed text appears
  as before, but the final `done` event — the chat's "finished" state and the
  privacy receipt — arrives after the verifier's one to three model requests.
  Heartbeats keep the connection open meanwhile. API clients that read the
  receipt from `done` get it there as before, now including the verifier.
- **More receipts.** A verified turn now always has a receipt row, even when
  the verifier's requests were the only privacy-relevant event of the turn
  (new field `verifierEgress`, shown as "Answer check" in the web UI).
- **Fewer blocks and retries, never raw retries.** A contradiction the evidence
  judge found on placeholder values shows as a disclaimer instead of blocking;
  in enforce mode a correction retry is skipped (badge "failed") when its hint
  would have to carry masked values. Server-rendered table answers and Direct
  Line relays are no longer verified.

### Tool errors reach the model as withheld notices

- **Tool error text moved from the chat to the log.** When a tool throws, the
  model and the chat's tool card now see
  ``Error: tool `<name>` failed with <ErrorClass> (code <code>) [ref <ref>] …``
  instead of the driver or ORM message. The message, with its stack, is in the
  middleware log under the same ref (`grep 'ref=<ref>'`); on the chat path the
  ref is the turn's correlation id. A tool's *returned* `Error:` text still
  reaches the model, with personal data masked as `[masked:<type>]`, unless it
  looks like a record dump or a stack trace; then it is withheld and logged the
  same way. A failed `web_search` or `render_diagram` call shows the provider
  or diagram kind, the HTTP status and a ref; the upstream response and a
  connection error are in the log under that ref.
- **More receipt rows.** A turn whose only privacy-shield activity was a
  failing tool now writes a receipt (`/operator/receipts`), reaped by
  `RECEIPT_RETENTION_DAYS` as before.
- **A sub-agent does not repeat a call that ended in an exception.** The call
  may have taken effect before it failed, so a second identical call (same
  tool, same input) in the same sub-agent run gets
  ``Error: tool `<name>` was not called: …`` instead of running. A run trace
  shows that refusal where it used to show a second attempt.
- **Public MCP: a domain tool's sub-agent now works on masked data.** When an
  API key calls an `ask_<agent>` tool, that agent's sub-agent runs under the
  call's privacy gate: its model reads masked tool results and withheld error
  notices, as it does in chat, where before it read them in clear. Answers to
  API-key callers can differ from before. Nothing to configure.

For plugin authors: a tool that catches an exception should return
`toolErrorFromException(toolName, err)` (`@idaria/plugin-api` 1.20.0) instead
of `Error: ${err.message}`. Only text the plugin authors itself belongs in an
`Error:` result, and the dispatch seam redacts even that. A typed error class
of your own does not make its message authored text: keep a caught exception
on `cause` and an upstream response body on a separate field, and build the
`Error:` result from typed fields such as an HTTP status. The withheld notice
tells the model the call's outcome is unknown, and a sub-agent will not repeat
a call that ended with it; a tool whose failure is safe to retry (a read that
timed out) can return an `Error:` hint it writes itself instead. A tool that
returns an MCP connect prompt it wrote itself (text starting
`🔒 The MCP server "`) now has it interned like any other result: only the
prompt `McpManager` produced in the same dispatch reaches the model unchanged.
To surface one, call the MCP server through `ctx.mcp` and return its answer as
it is.

### The privacy guard pairs with this release

Tool-error redaction and the verifier's evidence projection need
`@idaria/plugin-privacy-guard` 0.6.0, which ships bundled with this release, so
a standard install has nothing to do. The plugin is not on the Hub, and a ZIP
with its id is refused unless `PLUGIN_ALLOW_BUNDLED_ID_OVERRIDE=1` is set. An
older copy is therefore only active where someone put it in place of the
bundled one. With such a copy, or with another `privacy.redact@1` provider that
lacks the new methods, the kernel withholds every returned `Error:` text
entirely, every evidence-judge request fails closed (claims stay unverified),
and a second answer whose placeholders the model reworded is no longer held
back. The middleware log then shows `does not implement redactToolErrorText`
once per process. Upload a 0.6.0 or later build over that copy (with the same
`PLUGIN_ALLOW_BUNDLED_ID_OVERRIDE=1` that admitted it): a version-change
upload keeps the installed entry and carries its settings over. Removing the
copy instead takes four steps, and no privacy shield runs between the second
and the third — no redaction, no masking, no receipts:

1. Note `mask_user_prompt`, the deny-lists and the C1 detector URL.
2. Uninstall the plugin, then delete its package (deleting while it is
   installed is refused with 409 `package.still_installed`).
3. Install the bundled plugin from the Store, or restart the middleware.
4. Enter the settings from step 1 again; the bundled plugin starts with its
   defaults.

Plugins built against `@idaria/plugin-api` < 1.20 keep working: the new
service methods are optional.

### Excel exports: the application that opens the file computes the formulas

`create_xlsx` (`@idaria/plugin-office` 0.1.4, bundled with the middleware)
writes formula cells without a cached result and marks a workbook that holds a
formula for a full recalculation on open. Excel, LibreOffice or Google Sheets
compute every figure when they open the file; idaria evaluates no formula
itself, and a `result` the model sends with a formula is ignored.

- **Previews show formula cells empty.** Viewers that do not calculate (Quick
  Look, Teams and Outlook previews, Excel's Protected View) show them empty
  until the file is opened for editing. A generated workbook uploaded as a
  dataset without being saved in Excel first imports those cells as empty.
- **Formulas that reach outside the workbook are refused.** A formula may only
  call Excel's own worksheet functions by their English names and compute over
  cells of this workbook. A URL fetch (`WEBSERVICE`, `IMPORTXML`, …),
  `INDIRECT`, `HYPERLINK`, DDE, add-in functions, localised names such as
  `SUMMEWENNS`, or a reference to another file makes the call fail: no file is
  written, and the tool answers with an `Error:` naming the cell and the
  reason, so the model can correct the formula.
- An installation that runs a Hub copy of the plugin gets this once 0.1.4 is
  published to the Hub. That publish is a separate step and still open
  (handoff §13).

## Upgrading past v0.167.10 — password sign-in is rate-limited

**Nothing to do for most installs.** The defaults are safe on every shipped
topology. What changes for operators:

- **The defaults.** `AUTH_LOGIN_CLIENT_ADDRESS=socket`: the limiter keys a
  client by the TCP peer, which nobody can forge. Behind a reverse proxy that
  peer is the proxy, so every browser shares one address bucket; the limiter
  knows that and never brakes such a shared address as one client. When a
  proxy in front appends the client's address to `X-Forwarded-For`, set
  `xff:<n>`, n being the number of trusted hops counted from the right. On
  Fly.io the setting is `header:Fly-Client-IP`, not `xff:1` (see below).
  `AUTH_LOGIN_MAX_INFLIGHT=4` concurrent argon2 runs and 300 attempts a minute
  are the global capacity; beyond it the server answers 503 `auth.busy`.
- **Refusals instead of endless tries.** After five wrong passwords for one
  account from one client, further attempts wait (1 s, doubling, at most
  2 minutes) and answer 429 `auth.rate_limited`. A busy server answers 503
  `auth.busy`. Both carry `Retry-After`; scripted sign-ins
  (`curl … /api/v1/auth/login/local`) should honour it. Every spelling of an
  address counts as that one account: letter case, accents and the like
  open no second budget.
- **Known devices are not locked out.** A browser that has signed in to an
  account with its password is one of that account's known devices. Wrong
  guesses and floods from clients that have not signed in to the account use
  up neither its sign-in budget nor its reserved share of the capacity, so it
  still signs in with the correct password while they are refused.
- **Unlocking an account.** A successful sign-in, an admin's password reset or
  re-enabling the user clears the wait. When no admin session is available,
  restart the middleware: the limiter lives in memory and a restart clears it.
- **A new cookie.** A successful password sign-in (and the first-user
  wizard) sets `idaria_login_device`, once per sign-in, for the account that
  signed in. It makes that browser one of the account's known browsers: they
  share a sign-in budget of their own and a reserved share of the sign-in
  capacity. A session alone does not set it, so browsers that are signed in
  when the new version starts become known browsers at their next password
  sign-in. It authenticates nothing and survives logout. It is tied to the
  password its sign-in checked: after a password reset, a disable or a
  delete it no longer counts, not even when that sign-in was still being
  checked as the reset landed, and only a sign-in with the current password
  sets one that counts. Rotating the session signing key (the vault entry
  `core:auth/session_signing_key`) ends every such cookie and every session
  at once.
- **The first-user wizard shares the capacity.** Its password hash takes a
  slot of the same global capacity, so it can answer 503 `auth.busy` too;
  retrying after `Retry-After` is enough.
- **Passwords over 1024 characters can no longer sign in.** Setting one
  through the admin UI still works, so reset such a password to a shorter one.

**Fly.io.** Every client reaches the middleware from Fly's proxy or from
web-ui, so by default they all share one address. The limiter then relies on
the device cookie alone to keep operators apart. Key clients by the address
Fly's edge sets instead: `AUTH_LOGIN_CLIENT_ADDRESS=header:Fly-Client-IP`.
Not `xff:1`: Fly puts the app's own IP address right-most in
`X-Forwarded-For`, which would give every client the same key.
`fly/middleware.fly.toml` now sets it, so a `fly deploy --config
fly/middleware.fly.toml` picks it up. The one-click updater only swaps the
image and keeps the old settings; there, set the variable once with
`fly secrets set AUTH_LOGIN_CLIENT_ADDRESS=header:Fly-Client-IP --app
<middleware-app>`. This holds only while web-ui's `MIDDLEWARE_URL` points
at the middleware's `.internal` address, as `fly/deploy.sh` sets it. Through
a `.flycast` address, Fly's proxy would most likely set the header to
web-ui's own address, and every browser behind web-ui would share one client
key (`docs/security-architecture.md` §10m).

**Render.** The blueprint (`render.yaml`) keeps the default `socket`. web-ui
reaches the middleware through the middleware's public URL, so a request
through web-ui passes more proxies than one sent to the middleware directly,
and no single `xff:<n>` picks the browser's address on both paths. Under
`socket` every browser shares one key, which the limiter treats as shared;
known devices keep their own budget.

**docker-compose.** Keep the default `socket` unless every request reaches
web-ui through a reverse proxy that appends the client's address to
`X-Forwarded-For` (Caddy and Traefik do by default, nginx with
`proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`). Then
`xff:1` keys clients by their own address. To check it, send six wrong
sign-ins through the proxy with a made-up `X-Forwarded-For` value: the
`[auth] login refused` log line must name your real address. On its own, the
web-ui proxy forwards the browser's header unchanged, so it is not a trusted
hop.

`AUTH_LOGIN_IPV6_PREFIX` (default 64) sets how much of an IPv6 address counts
as one client, and `AUTH_LOGIN_MAX_INFLIGHT` (default 4) bounds concurrent
argon2 runs; see `middleware/.env.example`.

## Upgrading past v0.167.9 — sessions, canvas sockets, setup token, routine card buttons

Four hardening changes an operator may notice. Two can need action: an
install whose first-user wizard is still open (no admin exists yet) needs the
setup token the middleware prints to its log, and an install whose Teams
channel plugin is older than 0.26.1 needs that plugin updated before routine
card buttons work again.

### Signing out ends every session of that user

No action needed; this section is about behaviour you will notice.

- **Sign-out is server-side and account-wide.** Signing out ends every session
  of that user, on every device, not only the one in this browser. So do an
  admin password reset and disabling a user. A copied cookie stops working on
  the next request instead of at its expiry. Resetting your own password signs
  you out as well.
- **One new auth migration** (`0003_users_session_version.sql`) adds a
  `session_version` column to `users`. It is additive and runs at boot like
  every other migration, and existing sessions stay valid through the upgrade.
- **The new check needs Postgres, and an outage is not a sign-out.** Every
  authenticated request now reads the user's row. While that read fails, API
  calls answer 503 `auth.unavailable` and the UI keeps you signed in and
  retries; it does not bounce you to the login page.
- **Open canvas connections end with the session.** The desktop canvas
  WebSocket is closed with code 4401 when the cookie that opened it expires
  (at most 4 hours after sign-in or the last renewal) and with 4403 when the
  session is revoked. A socket in use is re-checked before its next message
  once its last check is older than `WS_SESSION_FRAME_RECHECK_MS` (new,
  optional, default 5000 ms; 0 checks every message), an idle one every 60
  seconds. While the database cannot be read, canvas requests are refused
  with an error the user can retry, and the connection stays open. Clients
  built on `@idaria/canvas-core` 0.2.0 or later stop and ask to renew or sign
  in; older clients keep reconnecting into a 401 until the user signs in
  again. Renewing the session in the browser does not extend a socket that is
  already open: the client reconnects with the renewed cookie.
- Rotating the session signing key is still the lever for signing out *every*
  user at once.

### The first-user wizard asks for a setup token

**Nothing to do on an instance that already has an admin.** The change only
affects the first-user wizard (`/setup`), which such an instance has closed for
good.

**An instance whose wizard is still open** (fresh install, no user created
yet) now asks for a **setup token** before it creates the first admin. With
`ADMIN_SETUP_TOKEN` unset, the middleware generates one at start and prints it
once per start to its log. The value stays the same across restarts and
replicas until the first admin exists.

```bash
docker compose logs middleware | grep "setup token"      # compose
fly logs -a <middleware-app> | grep "setup token"         # Fly.io
```

Paste it into the wizard's **Setup token** field. To choose the value yourself,
set `ADMIN_SETUP_TOKEN` (at least 16 characters) in `middleware/.env` or as a
platform secret before the start. An empty `ADMIN_SETUP_TOKEN=` counts as unset.
The desktop app needs no token: its supervisor sets `IDARIA_DESKTOP_EMBEDDED`
together with a loopback bind, and only that pair is exempt. Either half on
its own still asks for the token.

Two behaviour changes worth knowing:

- **Scripted setup** (`curl … /api/v1/auth/setup`) must send the token as the
  `setup_token` JSON field. Without it the answer is 403
  `auth.setup_token_invalid`. There is no header variant.
- **Emptying the `users` table does not reopen the wizard on the running
  process any more.** A process that started with users answers 410
  `auth.setup_locked` while any exist, as before, and 410
  `auth.setup_disabled` once the table is empty, until the middleware
  restarts. It used to create an admin anyway. Restart, then open the wizard.

Parallel wizard submissions now create exactly one admin. A late one gets 410
`auth.setup_locked`, and one that collides with a slow database gets 409
`auth.setup_in_progress`, which is safe to retry.

### Routine card buttons need channel-teams 0.26.1 or later

The buttons on a routine card in Teams (Pausieren, Aktivieren, Löschen, Jetzt
auslösen) now act only for the user who clicked them, and the middleware refuses
a click whose channel plugin does not say who that was. The Teams channel plugin
(`@idaria/channel-teams`) sends that identity since **0.26.1**.

- With channel-teams 0.26.1 or later, nothing changes.
- With an older channel-teams, every routine card button answers *"Konnte die
  Routine nicht …: Keine Benutzeridentität für diese Karten-Aktion übermittelt …"*
  until the plugin is updated. Update it from the Hub before or right after the
  middleware. Routines keep firing on schedule in the meantime, and the Operator
  UI's Routines page can still pause, resume and delete them.
- Each refused click is logged at error level as `[security] REFUSED routine card
  action …`. If those lines keep appearing after the update, some channel plugin
  still sends clicks without the user's identity.

## Upgrading past v0.167.7 — self-update overlay, framing, web-ui user, sandbox limits

Four hardening changes an operator may notice. None needs action on a
default install. On an install that runs the self-update overlay
(`docker-compose.update.yaml`), the first one does, and Admin → Update cannot
apply it.

- **The self-update overlay needs one `up` by hand.** The overlay now puts
  `docker-socket-proxy` on its own internal network, `idaria-control`, and the
  updater's health gate no longer follows redirects. Admin → Update cannot
  apply either: the updater replaces the middleware and web-ui, never the
  compose files, the proxy or itself. Until compose re-applies the overlay,
  the proxy stays on `idaria`, where the middleware (plugins included), the
  web-ui and every sidecar can reach it, and whatever reaches it controls the
  host. Pull the new compose files, then run `up` with both files, plus
  every other overlay you use:

  ```bash
  docker compose -f docker-compose.yaml -f docker-compose.update.yaml up -d
  ```

  On a manual upgrade, this is step 4 of the general steps. If you upgrade
  through Admin → Update, run it by hand afterwards; it also restarts the
  middleware and web-ui once, on the images they already run. Then run the
  [control-network check](#checking-the-control-network): only `PASS` shows
  that the proxy is out of reach. Details:
  [Already running the overlay](#already-running-the-overlay).
- **Operator pages can no longer be framed.** Every operator page now sends
  `Content-Security-Policy: frame-ancestors 'none'` and
  `X-Frame-Options: DENY`. Plugin UIs and Teams tabs under `/p/*`, and
  everything under `/bot-api/*`, are unchanged. If you embed operator pages in
  another site (an intranet portal, a custom Teams tab pointing at `/chat`), set
  `UI_FRAME_ANCESTORS` on the **web-ui** service to the allowed origins, with
  the whole value in double quotes:

  ```bash
  UI_FRAME_ANCESTORS="'self' https://portal.example.com"
  ```

  It is read per request, so the published image picks it up on restart
  without a rebuild.
- **The web-ui container runs as `node` (uid 1000).** The shipped compose, Fly
  and Render setups mount nothing into it, so nothing changes there. If you
  mount a volume into the web-ui container yourself, make it writable for
  uid 1000. The self-updater recreates the container with the new image's
  user.
- **Sandbox containers have ceilings.** With `sandbox_execute_enabled` or
  `sandbox_publish_enabled` on, every container that runs agent code is capped
  at 512 MiB (swap included), 1 CPU and 256 processes. A heavier job, such as
  a large build, is now killed or throttled instead of competing with the
  middleware for the host. Raise the orchestrator setup fields
  `sandbox_memory_mb`, `sandbox_cpus` and `sandbox_pids_limit`, or set
  `IDARIA_SANDBOX_MEMORY_MB`, `IDARIA_SANDBOX_CPUS` and
  `IDARIA_SANDBOX_PIDS_LIMIT` on the middleware, within 6 to 1048576 MiB,
  0.01 to 1024 CPUs and 1 to 4194304 processes. There is no "unlimited": a
  value outside those ranges is ignored and the default applies, because
  Docker would run some of them (such as 0.000001 CPUs) with no limit at all.
  Existing persistent sandboxes get the limits the next time they are used;
  apps published before the upgrade keep running without them until you
  publish a new version. Since the in-force check (see the CHANGELOG), a
  sandbox container whose limits Docker cannot apply runs nothing: the
  request fails, and the container is stopped and kept with its files.
  Removing it (`docker rm -f <name>`, the name is in the error) gives the
  scope a new container with the limits.

## Upgrading to 0.115 or later — `CREDENTIAL_KEYCHAIN_KEY` is required

> **Do this before pulling the image, or the update rolls back.**

Since v0.115 the middleware resolves a second master key at boot,
`CREDENTIAL_KEYCHAIN_KEY`, for the credential keychain (#578 / #778). It
follows exactly the `VAULT_KEY` rules: base64 of 32 random bytes, a dev-file
fallback under `NODE_ENV=development`, and a **hard boot failure** under
`NODE_ENV=production` when unset — which is what the shipped image runs.

What that means for an instance installed before v0.115:

- The old version never needed the key, so nothing ever asked you for it.
- The new version throws `CREDENTIAL_KEYCHAIN_KEY is required when
  NODE_ENV=production` before it starts listening.
- A rolling update (compose or Fly executor) therefore ends in
  `health gate failed: never_reachable (observed version: none)` and is rolled
  back. The instance keeps running the old version; nothing is lost.

### Steps

1. Generate a key — a **different** value than `VAULT_KEY`, it protects a
   separate trust domain:

   ```bash
   openssl rand -base64 32
   ```

2. Set it where the middleware reads its secrets:
   - compose: `CREDENTIAL_KEYCHAIN_KEY=…` in the project-root `.env`
   - Fly: `fly secrets set CREDENTIAL_KEYCHAIN_KEY=… --app <middleware-app>`
   - Render: add the env var on the middleware service (new blueprints
     generate it automatically)
3. Keep it as safe as `VAULT_KEY`: losing it makes keychain entries
   unrecoverable.
4. Run the update again.

Fresh installs via `render.yaml` or `fly/deploy.sh` generate the key
themselves; only pre-v0.115 instances have to add it by hand.

## Upgrading to 0.3

> Stub. Fill this in as part of the 0.3 release.

### Breaking changes

- _none recorded yet_

### Steps

1. Pull the new image.
2. Run the database migration if the schema changed (called out in the
   CHANGELOG).
3. Update any plugins built against an older `@idaria/plugin-api`.

## Keeping this guide current

Add a section per minor version as part of the release process. Even a short
stub beats a blank page: record renamed env vars, schema migrations, and
removed config keys while they are fresh.
