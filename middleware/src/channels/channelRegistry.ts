import { createPluginContext } from '../platform/pluginContext.js';
import type { PluginSqlGrantStore } from '../platform/pluginSqlGrantStore.js';
import { readSqlGrant, runDeclaredSqlBoot } from '../plugins/pluginSqlBoot.js';
import { ChannelTypeClaims, scopeCoreApiToChannel } from './scopedCoreApi.js';
import { eventEmitIds } from '../platform/eventCatalogRegistry.js';
import type { EventCatalogRegistry } from '../platform/eventCatalogRegistry.js';
import type { PluginRouteRegistry } from '../platform/pluginRouteRegistry.js';
import { claimDeclaredPublicPaths } from '../platform/publicPathClaim.js';
import type { PublicPathGrantRegistry } from '../platform/publicPathGrants.js';
import type { PublicPathGrantStore } from '../platform/publicPathGrantStore.js';
import type { NotificationRouter } from '../platform/notificationRouter.js';
import type { PluginStatusRegistry } from '../platform/pluginStatusRegistry.js';
import type { UiRouteCatalog } from '../platform/uiRouteCatalog.js';
import type { ServiceRegistry } from '../platform/serviceRegistry.js';
import {
  recordActivationSuccess,
  type InstalledRegistry,
} from '../plugins/installedRegistry.js';
import type { JobScheduler } from '../plugins/jobScheduler.js';
import type { PluginCatalog } from '../plugins/manifestLoader.js';
import type { SecretVault } from '../secrets/vault.js';
import type { NativeToolRegistry } from '@idaria/orchestrator';
import type { OperatorAuthAccessor } from '@idaria/plugin-api';

import type {
  ChannelHandle,
  ChannelPlugin,
  ChannelPluginResolver,
  ChannelRegistry,
  CoreApi,
} from '@idaria/channel-sdk';
import type { ExpressRouteRegistry } from './routeRegistry.js';
import type { WebSocketRegistry } from './webSocketRegistry.js';
import type { ConversationRosterRegistry } from './rosterRegistry.js';
import type { PeopleDirectoryRegistry } from './peopleDirectoryRegistry.js';
import type { TargetedSendRegistry } from './targetedSendRegistry.js';
import type { ConversationSendRegistry } from './conversationSendRegistry.js';
import { describeActivationFailure } from '../plugins/activationFailure.js';

/**
 * Runtime registry for installed channel packages. At middleware startup it
 * walks the installed-registry, picks every entry whose catalog-manifest
 * declares `kind: channel`, and calls `activate()` on the corresponding
 * ChannelPlugin (looked up via the resolver). Handles are retained so a
 * later deactivate / uninstall can `close()` them cleanly.
 *
 * v1 scope: fixed-imports resolver (see `FixedChannelPluginResolver` below).
 * Dynamic load/unload from tarballs arrives with Slice 2.5.
 */
export interface ChannelRegistryDeps {
  catalog: PluginCatalog;
  installedRegistry: InstalledRegistry;
  vault: SecretVault;
  serviceRegistry: ServiceRegistry;
  nativeToolRegistry: NativeToolRegistry;
  pluginRouteRegistry: PluginRouteRegistry;
  /** Epic #470 C4 / H1 — claims for a channel's `permissions.public_paths`
   *  (S3-G: Teams' Hub/Tab-Config under `/p/channel-teams`). Optional; absent
   *  means nothing is claimed and every route stays behind the session gate. */
  publicPathGrants?: PublicPathGrantRegistry;
  publicPathGrantStore?: PublicPathGrantStore;
  corePublicPaths?: readonly RegExp[];
  notificationRouter: NotificationRouter;
  uiRouteCatalog: UiRouteCatalog;
  jobScheduler: JobScheduler;
  /** Spec 004 — key + origin for the `ctx.flows` toolkit (optional in tests). */
  flowSigningKey?: Uint8Array;
  flowPublicBaseUrl?: string;
  /** Spec 004 — backing store for `ctx.status`; cleared on deactivate. */
  pluginStatusRegistry?: PluginStatusRegistry;
  /** Issue #438 follow-up — kernel-published `ctx.operatorAuth`, threaded
   *  straight into every `createPluginContext`. Optional so narrow test
   *  contexts can omit it (an admin router relying on it then fails closed).
   *  This is how `@idaria/channel-api`'s `/admin/keys` router — a channel
   *  plugin — gets a real operator-session check. */
  operatorAuth?: OperatorAuthAccessor;
  /**
   * US4 event-emit catalog. A channel plugin that declares `event_emit` capabilities (e.g. Teams
   * emitting `teams.message.posted`) has them registered here on activate, so `ctx.events.emit` is
   * allowed (deny-by-default otherwise) and the Conductor event-trigger picker lists them, as the
   * tool runtime does.
   */
  eventCatalogRegistry?: EventCatalogRegistry;
  resolver: ChannelPluginResolver;
  /**
   * idaria#838 / ADR-0050 — the operator's `permissions.sql` grants. A
   * channel that declares `permissions.sql` (Teams) gets `ctx.sql` and its
   * migrations applied before `activate()` only when granted, exactly as in
   * the tool runtime. Absent (tests, no database): every channel is
   * ungranted and no migration runs.
   */
  sqlGrantStore?: PluginSqlGrantStore;
  /** The installed package root of a channel, where its migrations live. */
  packagePathOf?: (agentId: string) => string | undefined;
  coreApi: CoreApi;
  routes: ExpressRouteRegistry;
  /** Optional — WebSocket lifecycle mirror of `routes` (idaria UI canvas). */
  webSockets?: WebSocketRegistry;
  /** #330 B1 — optional group-conversation registries; deactivation drops the
   *  channel's roster + targeted-send contributions like routes/webSockets. */
  rosterRegistry?: ConversationRosterRegistry;
  peopleDirectories?: PeopleDirectoryRegistry;
  /** ADR-0300 — directory sources a channel contributed, dropped on deactivation. */
  directories?: { unregisterChannel(channelId: string): void };
  targetedSends?: TargetedSendRegistry;
  conversationSends?: ConversationSendRegistry;
  /** #2043 — readiness providers and meeting sources, dropped the same way. */
  readinessProviders?: { unregisterChannel(channelId: string): void };
  meetingSources?: { unregisterChannel(channelId: string): void };
  /** Spec 2042 §5.3 — per-agent bots, dropped the same way. */
  agentIdentities?: { unregisterChannel(channelId: string): void };
  /** The default bot of a channel without identity provider, dropped the same way. */
  defaultChannelKeys?: { unregisterChannel(channelId: string): void };
  /** ADR-0386 — co-invite providers, dropped the same way. */
  coInvites?: { unregisterChannel(channelId: string): void };
}

export class DefaultChannelRegistry implements ChannelRegistry {
  private readonly handles = new Map<string, ChannelHandle>();
  /** #2043 — which channel plugin acts for which channel type. */
  private readonly channelTypeClaims = new ChannelTypeClaims();

  constructor(private readonly deps: ChannelRegistryDeps) {}

  async activateAllInstalled(): Promise<void> {
    for (const entry of this.deps.installedRegistry.list()) {
      const plugin = this.deps.catalog.get(entry.id);
      if (!plugin || plugin.plugin.kind !== 'channel') continue;
      try {
        await this.activate(entry.id);
        // #1452 — `activate()` warns and returns when the resolver yields no
        // usable ChannelPlugin, so a normal return is not proof the channel is
        // up. Ask the handle map instead.
        if (!this.isActive(entry.id)) {
          throw new Error(
            `the package exports no usable ChannelPlugin (resolver returned nothing for ${entry.id})`,
          );
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.error(
          `[channels] failed to activate ${entry.id}:`,
          message,
        );
        // #1452 — write it down. This runtime used to record nothing at all,
        // which is why `kind: channel` had no circuit breaker and a dead
        // channel kept reading `active`. Deliberately `markActivationFailed`
        // alone, no explicit status flip: at boot the threshold is the right
        // policy (a transient infra outage must not latch the entry on the
        // first try), exactly as the tool runtime's boot loop does it.
        // The operator-triggered seams flip immediately instead.
        try {
          await this.deps.installedRegistry.markActivationFailed(
            entry.id,
            describeActivationFailure(err),
            entry.unresolved_requires,
          );
        } catch (regErr) {
          console.error(
            `[channels] registry markActivationFailed FAILED for ${entry.id}:`,
            regErr instanceof Error ? regErr.message : String(regErr),
          );
        }
      }
    }
  }

  async activate(agentId: string): Promise<void> {
    if (this.handles.has(agentId)) return;

    const catalogEntry = this.deps.catalog.get(agentId);
    if (!catalogEntry || catalogEntry.plugin.kind !== 'channel') {
      throw new Error(`channel not in catalog: ${agentId}`);
    }

    // Phase 5B: resolver may be sync (FixedChannelPluginResolver) or async
    // (DynamicChannelPluginResolver — dynamic-imports dist/plugin.js).
    // `await` accepts both shapes.
    const impl: ChannelPlugin | undefined = await this.deps.resolver.resolve(
      agentId,
    );
    if (!impl) {
      // Manifest lists the channel but the core has no code for it yet.
      // Expected during Slice 2.2 (scaffold without concrete channels).
      console.warn(
        `[channels] no ChannelPlugin implementation registered for ${agentId} — manifest loaded, runtime skipped (expected until Slice 2.3)`,
      );
      return;
    }

    // idaria#838 — the same database steps as the tool runtime: read the
    // grant before the context exists, run handoff and migrations before
    // `activate()` (pluginSqlBoot.ts, ADR-0050).
    const declaredSql = catalogEntry?.plugin.permissions_summary?.sql;
    const packageRoot = this.deps.packagePathOf?.(agentId);
    const sqlGranted =
      packageRoot !== undefined &&
      (await readSqlGrant({
        agentId,
        declaredSql,
        sqlGrantStore: this.deps.sqlGrantStore,
        log: (m) => console.log(m),
        tag: 'channels',
      }));

    const ctx = createPluginContext({
      agentId,
      vault: this.deps.vault,
      registry: this.deps.installedRegistry,
      catalog: this.deps.catalog,
      serviceRegistry: this.deps.serviceRegistry,
      sqlGranted,
      ...(packageRoot !== undefined ? { packageRoot } : {}),
      nativeToolRegistry: this.deps.nativeToolRegistry,
      routeRegistry: this.deps.pluginRouteRegistry,
      notificationRouter: this.deps.notificationRouter,
      uiRouteCatalog: this.deps.uiRouteCatalog,
      jobScheduler: this.deps.jobScheduler,
      flowSigningKey: this.deps.flowSigningKey,
      flowPublicBaseUrl: this.deps.flowPublicBaseUrl,
      pluginStatusRegistry: this.deps.pluginStatusRegistry,
      operatorAuth: this.deps.operatorAuth,
    });

    // #2043 — each channel gets the CoreApi bound to itself: what it emits
    // carries its own id and only its own channel type (`scopedCoreApi.ts`).
    const coreApi = scopeCoreApiToChannel(this.deps.coreApi, agentId, this.channelTypeClaims, (m) =>
      console.warn(m),
    );
    if (declaredSql && packageRoot !== undefined) {
      await runDeclaredSqlBoot({
        agentId,
        declaredSql,
        sql: ctx.sql,
        packageRoot,
        log: (m) => console.log(m),
        tag: 'channels',
      });
    }
    const handle = await impl.activate(ctx, coreApi);
    // S3-G — claim the declared public paths AFTER activate(), exactly like the
    // tool runtime; without the claim a granted `auth:'custom'` route is never
    // served (the public-path mount only dispatches to claimed prefixes).
    const grants = this.deps.publicPathGrants;
    if (grants) {
      try {
        await claimDeclaredPublicPaths(
          agentId,
          catalogEntry.plugin.permissions_summary?.public_paths ?? [],
          {
            grants,
            store: this.deps.publicPathGrantStore,
            corePublicPaths: this.deps.corePublicPaths,
            routeRegistry: this.deps.pluginRouteRegistry,
            log: (m) => console.log(m),
            tag: 'channels',
          },
        );
      } catch (err) {
        grants.releaseBySource(agentId);
        this.deps.pluginRouteRegistry.disposeBySource(agentId);
        this.deps.uiRouteCatalog.disposeBySource(agentId);
        await Promise.resolve(handle.close()).catch(() => undefined);
        throw err;
      }
    }
    this.handles.set(agentId, handle);
    // Register declared event-emit ids (raw manifest `capabilities[].event_emit`) so the channel's
    // `ctx.events.emit(...)` passes the deny-by-default catalog gate and the events surface in the
    // Conductor trigger picker. No-op when the manifest declares none.
    const emitIds = eventEmitIds(catalogEntry.manifest);
    if (emitIds.length > 0) {
      this.deps.eventCatalogRegistry?.register(agentId, emitIds);
      console.log(`[channels] event-emit capabilities registered for ${agentId}: ${emitIds.join(', ')}`);
    }
    this.deps.routes.setActive(agentId, true);
    this.deps.webSockets?.setActive(agentId, true);
    // #1452 — the channel is up; say so in the registry. Mirrors
    // `toolPluginRuntime.activate`, which has always stamped its own success
    // here. Lifting a previous `errored` is part of it: a channel the update
    // seam flipped must stop reading failed once a version comes up. Contained
    // — a registry write must not undo an activation that already happened.
    try {
      await recordActivationSuccess(this.deps.installedRegistry, agentId);
    } catch (err) {
      console.error(
        `[channels] registry markActivationSucceeded FAILED for ${agentId}:`,
        err instanceof Error ? err.message : String(err),
      );
    }
    console.log(`[channels] ✓ activated ${agentId}`);
  }

  async deactivate(agentId: string): Promise<void> {
    const handle = this.handles.get(agentId);
    this.deps.routes.deactivateChannel(agentId);
    this.deps.webSockets?.deactivateChannel(agentId);
    // #330 B1 — drop this channel's roster + targeted-send contributions.
    this.deps.rosterRegistry?.unregisterChannel(agentId);
    this.deps.peopleDirectories?.unregisterChannel(agentId);
    this.deps.directories?.unregisterChannel(agentId);
    this.deps.targetedSends?.unregisterChannel(agentId);
    this.deps.conversationSends?.unregisterChannel(agentId);
    this.channelTypeClaims.release(agentId);
    this.deps.readinessProviders?.unregisterChannel(agentId);
    this.deps.meetingSources?.unregisterChannel(agentId);
    this.deps.agentIdentities?.unregisterChannel(agentId);
    this.deps.defaultChannelKeys?.unregisterChannel(agentId);
    this.deps.coInvites?.unregisterChannel(agentId);
    // Drop the cached ChannelPlugin implementation BEFORE the rest of
    // teardown so an immediately-following re-activate (upgrade flow)
    // can never observe the stale module. Without this, the resolver's
    // agentId-keyed cache hands back the old dist/plugin.js even though
    // a newer version was just unpacked at /data/uploaded-packages/.
    this.deps.resolver.invalidate?.(agentId);
    // Fail-safe: drop any uiRoute descriptors this plugin published.
    // Plugin close() should dispose its own handles, but a leaked one
    // would otherwise outlive its plugin in the catalogue and surface
    // a stale entry in channel-teams' Hub + Tab-Config dropdown.
    this.deps.uiRouteCatalog.disposeBySource(agentId);
    this.deps.pluginStatusRegistry?.clear(agentId);
    this.deps.eventCatalogRegistry?.unregister(agentId);
    // S3-G — ownership goes with the plugin; re-activation claims again.
    this.deps.publicPathGrants?.releaseBySource(agentId);
    if (!handle) return;
    this.handles.delete(agentId);
    try {
      await handle.close();
      console.log(`[channels] · deactivated ${agentId}`);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(
        `[channels] error closing ${agentId}:`,
        message,
      );
    }
    // Symmetric belt-and-braces with the other runtimes — see
    // toolPluginRuntime.ts for the rationale.
    this.deps.jobScheduler.stopForPlugin(agentId);
  }

  /**
   * The channel types an active channel plugin acts for: the ones it claimed
   * by registering a provider or emitting an event under them (`teams`,
   * `discord`). Empty for a plugin that claimed none (yet).
   */
  channelTypesOf(channelId: string): readonly string[] {
    return this.channelTypeClaims.typesOf(channelId);
  }

  isActive(agentId: string): boolean {
    return this.handles.has(agentId);
  }

  activeIds(): string[] {
    return Array.from(this.handles.keys()).sort();
  }
}

// ---------------------------------------------------------------------------
// Fixed-imports resolver — swap for dynamic loader in Slice 2.5
// ---------------------------------------------------------------------------

/**
 * Static lookup of channel-id → ChannelPlugin implementation. Populate
 * entries as real channel packages land in the core. Slice 2.3 adds Teams;
 * Slice 2.4 adds Telegram; future slices swap this out for a dynamic loader
 * that reads `lifecycle.entry` from the catalog manifest and `import()`s.
 */
export class FixedChannelPluginResolver implements ChannelPluginResolver {
  private readonly impls = new Map<string, ChannelPlugin>();

  register(agentId: string, plugin: ChannelPlugin): void {
    this.impls.set(agentId, plugin);
  }

  resolve(agentId: string): ChannelPlugin | undefined {
    return this.impls.get(agentId);
  }

  registeredIds(): string[] {
    return Array.from(this.impls.keys()).sort();
  }
}
