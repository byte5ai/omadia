import { Router } from 'express';
import type { Request, Response } from 'express';
import { z } from 'zod';

import {
  archetypeOf,
  assertArchetypeAllows,
  ConfigValidationError,
  type ChannelIdentityRow,
  type ConfigStore,
  type OrchestratorRegistry,
} from '@idaria/orchestrator';

import type { ChannelDirectoryRegistry } from '../channels/channelDirectoryRegistry.js';
import { recordOperatorAudit, type AdminAuditLog } from '../auth/adminAuditLog.js';
import { respondFacilitatorRefusal } from '../platform/facilitatorGuard.js';
import { endBoundRoom, giveBoundRoom, roomAccessView, type BindingRoomAccess } from './bindingRoomAccess.js';

/**
 * Operator-facing channel dashboard (`/operator/channels`).
 *
 * Inverts the perspective of the per-Agent bindings editor: instead of
 * "this Agent attaches these bindings", show "this channel-key is handled
 * by which Agent". Operators think in terms of "my Teams bot routes to
 * agent X", not "agent X has these cryptic keys attached"; this surface
 * matches that mental model.
 *
 *   GET    /api/v1/operator/channels             list known channels + current binding
 *   PUT    /api/v1/operator/channels/binding     set / replace a single binding
 *   DELETE /api/v1/operator/channels/binding     drop a single binding
 *
 * The directory side is read-only — it comes from each channel plugin's
 * `ChannelKeyDirectory.listKeys()` contribution. The binding side
 * mutates `channel_bindings` through the same `ConfigStore` that the
 * per-Agent editor uses, so the registry's hot-reload pipeline picks
 * the change up automatically (no separate reload trigger needed).
 */

/**
 * The provisioned-bot keys, or none.
 *
 * FEATURE-DETECTED rather than called outright. `listChannelIdentities`
 * arrived with the per-bot routing fix and the store is injected here through
 * an interface every test builds its own double for; calling it blind would
 * turn "this double predates the method" into a 500 on a route that has
 * nothing to do with Teams. No method, and no rows, mean the same thing to
 * the guard below: there is no provisioned bot claiming this key.
 */
async function listChannelIdentitiesSafely(
  store: ConfigStore,
): Promise<readonly ChannelIdentityRow[]> {
  const list = (store as Partial<ConfigStore>).listChannelIdentities;
  if (typeof list !== 'function') return [];
  return list.call(store);
}

const SetBindingSchema = z.object({
  channel_type: z.string().min(1).max(64),
  channel_key: z.string().min(1).max(500),
  /** null = clear the binding (route falls back to platform fallback). */
  agent_slug: z.string().min(1).max(64).nullable(),
});

const DeleteBindingSchema = z.object({
  channel_type: z.string().min(1).max(64),
  channel_key: z.string().min(1).max(500),
});

export interface OperatorChannelsRouterOptions {
  readonly getConfigStore: () => ConfigStore | undefined;
  readonly getRegistry: () => OrchestratorRegistry | undefined;
  readonly getDirectoryRegistry: () => ChannelDirectoryRegistry | undefined;
  readonly getAudit?: () => Pick<AdminAuditLog, 'record'> | undefined;
  /** ADR-0389 item 12 — a binding gives the people of the conversation the agent there. */
  readonly roomAccess?: () => BindingRoomAccess | undefined;
}

interface OperatorChannelDto {
  readonly channel_type: string;
  readonly channel_key: string;
  readonly label: string;
  readonly hint?: string;
  /** Member display names resolved by the channel plugin (capped there);
   *  `member_count` carries the uncapped total. Both optional. */
  readonly members?: readonly string[];
  readonly member_count?: number;
  readonly origin_plugin_id: string;
  readonly bound_agent_slug: string | null;
  /**
   * #1880 — the bound agent's state. A binding to a disabled or deleted agent
   * is still that agent's binding: the conversation gets a `system` notice
   * naming it, never another agent's answer. `null` = not bound.
   */
  readonly bound_agent_status: 'enabled' | 'disabled' | 'deleted' | null;
  /** #1880 — the name the bound agent wears (a deleted one: the name it had). */
  readonly bound_agent_name: string | null;
  /** True when this row is only known from the binding table (the channel
   *  plugin no longer lists it, e.g. uninstalled / config changed). The
   *  dashboard surfaces these as "stale binding" so the operator can
   *  decide whether to clear them. */
  readonly stale: boolean;
}

export function createOperatorChannelsRouter(
  options: OperatorChannelsRouterOptions,
): Router {
  const router = Router();
  const auditBinding = (
    req: Request,
    channel: { channel_type: string; channel_key: string },
    before: string | null,
    after: string | null,
  ) => recordOperatorAudit(options.getAudit?.(), req, {
    action: 'channel.binding_change',
    target: channel.channel_type + ':' + channel.channel_key,
    before: { agentId: before },
    after: { agentId: after },
  });

  function svc(): {
    store: ConfigStore;
    registry: OrchestratorRegistry;
    directory: ChannelDirectoryRegistry;
  } | undefined {
    const store = options.getConfigStore();
    const registry = options.getRegistry();
    const directory = options.getDirectoryRegistry();
    if (!store || !registry || !directory) return undefined;
    return { store, registry, directory };
  }

  function unavailable(res: Response): void {
    res.status(503).json({
      error: 'multi_orchestrator_unavailable',
      message:
        'orchestratorRegistry / configStore / channelDirectoryRegistry not all available — DATABASE_URL must be set and the orchestrator plugin must be active.',
    });
  }

  function badRequest(res: Response, err: unknown): void {
    if (respondFacilitatorRefusal(res, err)) return;
    if (err instanceof ConfigValidationError) {
      res
        .status(409)
        .json({ error: 'config_validation', message: err.message });
      return;
    }
    if (err instanceof z.ZodError) {
      res.status(400).json({
        error: 'invalid_body',
        issues: err.issues.map((i) => ({
          path: i.path.join('.'),
          message: i.message,
        })),
      });
      return;
    }
    console.error('[operator-channels]', err);
    res
      .status(500)
      .json({ error: 'internal', message: (err as Error).message });
  }

  // ── list ────────────────────────────────────────────────────────────
  // Joins the channel-plugin directories with the current
  // `channel_bindings` table. Rows are sorted by channel_type then label.
  router.get('/', async (_req: Request, res: Response) => {
    const live = svc();
    if (!live) return unavailable(res);
    try {
      const [directoryEntries, agents, bindings, tombstones, defaultEntries] = await Promise.all([
        live.directory.listAll(),
        live.store.listAgents(),
        live.store.listChannelBindings(),
        live.store.listTombstones(),
        live.store.routing.listDefaultEntries(),
      ]);

      const agentById = new Map(agents.map((a) => [a.id, a]));
      const tombstoneById = new Map(tombstones.map((t) => [t.id, t]));
      const boundAgent = (
        agentId: string | undefined,
      ): Pick<OperatorChannelDto, 'bound_agent_slug' | 'bound_agent_status' | 'bound_agent_name'> => {
        if (agentId === undefined) {
          return { bound_agent_slug: null, bound_agent_status: null, bound_agent_name: null };
        }
        const live = agentById.get(agentId);
        if (live) {
          return {
            bound_agent_slug: live.slug,
            bound_agent_status: live.status === 'enabled' ? 'enabled' : 'disabled',
            bound_agent_name: live.identityName?.trim() || live.name,
          };
        }
        const deleted = tombstoneById.get(agentId);
        return {
          bound_agent_slug: deleted?.slug ?? null,
          bound_agent_status: 'deleted',
          bound_agent_name: deleted?.name ?? null,
        };
      };
      const bindingByKey = new Map<string, { agentId: string }>();
      for (const b of bindings) {
        bindingByKey.set(`${b.channelType}:${b.channelKey}`, {
          agentId: b.agentId,
        });
      }

      const seen = new Set<string>();
      const channels: OperatorChannelDto[] = directoryEntries.map((entry) => {
        const k = `${entry.channelType}:${entry.key}`;
        seen.add(k);
        const bound = bindingByKey.get(k);
        return {
          channel_type: entry.channelType,
          channel_key: entry.key,
          label: entry.label,
          ...(entry.hint !== undefined ? { hint: entry.hint } : {}),
          ...(entry.members !== undefined ? { members: entry.members } : {}),
          ...(entry.memberCount !== undefined
            ? { member_count: entry.memberCount }
            : {}),
          origin_plugin_id: entry.originPluginId,
          ...boundAgent(bound?.agentId),
          stale: false,
        };
      });

      // Surface bindings whose key is NOT in any directory — the channel
      // plugin no longer reports it (uninstalled / config drift). The
      // operator should decide whether to clear them.
      for (const b of bindings) {
        const k = `${b.channelType}:${b.channelKey}`;
        if (seen.has(k)) continue;
        channels.push({
          channel_type: b.channelType,
          channel_key: b.channelKey,
          label: b.channelKey,
          origin_plugin_id: '',
          ...boundAgent(b.agentId),
          stale: true,
        });
      }

      // #2055 — what an unbound conversation gets: the instance entry of the
      // default-agent table (`null` slug = `off`). Per-user and per-channel
      // entries are listed on the default-agents endpoint.
      const instanceEntry = defaultEntries.find(
        (e) => e.principal === null && e.channelType === null,
      );
      const instance_default_slug =
        instanceEntry?.agentId ? agentById.get(instanceEntry.agentId)?.slug ?? null : null;

      res.json({
        channels,
        agents: agents
          .filter((a) => a.status === 'enabled')
          // #2043 — `kind` rides along so the dashboard can leave
          // facilitators out of the binding picker without a second request
          // (a binding to one is refused anyway).
          .map((a) => ({
            slug: a.slug,
            name: a.name,
            archetype: archetypeOf(a),
          })),
        instance_default_slug,
        directory_types: live.directory.types(),
      });
    } catch (err) {
      badRequest(res, err);
    }
  });

  // ── set / replace one binding ───────────────────────────────────────
  router.put('/binding', async (req: Request, res: Response) => {
    const live = svc();
    if (!live) return unavailable(res);
    try {
      const body = SetBindingSchema.parse(req.body);
      // Find the current binding (if any) for this (type, key) — single
      // PUT either re-points an existing binding or creates a new row.
      const all = await live.store.listChannelBindings();
      const existing = all.find(
        (b) =>
          b.channelType === body.channel_type &&
          b.channelKey === body.channel_key,
      );

      if (body.agent_slug === null) {
        if (existing) {
          await live.store.removeChannelBinding(
            body.channel_type,
            body.channel_key,
          );
          await auditBinding(req, body, existing.agentId, null);
          await endBoundRoom(options.roomAccess?.(), req, body.channel_type, body.channel_key, existing.agentId);
        }
        await live.registry.reload();
        res.json({ ok: true, cleared: !!existing });
        return;
      }

      const target = await live.store.getAgentBySlug(body.agent_slug);
      if (!target) {
        res.status(404).json({ error: 'agent_not_found', slug: body.agent_slug });
        return;
      }
      // #2060 — never a binding to a facilitator; it has its own bot or none.
      assertArchetypeAllows(target, 'channel_binding');
      // #2055 — a binding names only an agent that serves this channel
      // (availability, spec 2042 §5.3); otherwise every message there would
      // get "not available" while the screen shows the binding.
      if (target.availableChannels && !target.availableChannels.includes(body.channel_type)) {
        res.status(409).json({
          error: 'agent_not_available_in_channel',
          message: `agent '${target.slug}' is not available in channel type '${body.channel_type}'`,
          slug: target.slug,
          channel_type: body.channel_type,
        });
        return;
      }

      // A PROVISIONED BOT IS NOT A FREE CHANNEL KEY.
      //
      // Routing resolves `28:<appId>` from `agent_teams_identities` — the
      // agent the bot was provisioned FOR — and that wins over a binding.
      // So a binding pointing such a key at a different agent is a write the
      // operator saw succeed and that changes nothing: the bot keeps
      // answering as its own agent, and the channels screen goes on showing
      // the agent they picked. Refused rather than accepted-and-ignored.
      //
      // Re-binding to the SAME agent is allowed and is a no-op by
      // construction — it agrees with the identity — so it is not worth an
      // error the operator cannot act on.
      const identities = await listChannelIdentitiesSafely(live.store);
      const owner = identities.find(
        (row) =>
          row.channelType === body.channel_type &&
          row.channelKey === body.channel_key,
      );
      if (owner !== undefined && owner.agentId !== target.id) {
        const agents = await live.store.listAgents();
        const ownerSlug =
          agents.find((a) => a.id === owner.agentId)?.slug ?? null;
        res.status(409).json({
          error: 'channel_owned_by_provisioned_bot',
          message:
            `channel '${body.channel_key}' is the Teams bot provisioned for agent '${ownerSlug ?? owner.agentId}' — its identity decides the routing, so a binding to '${target.slug}' would be recorded and never take effect. Re-provision the bot for the other agent, or bind a channel that is not a provisioned bot.`,
          channel_type: body.channel_type,
          channel_key: body.channel_key,
          owned_by_agent_slug: ownerSlug,
        });
        return;
      }

      if (existing && existing.agentId === target.id) {
        // Idempotent re-binding to the same agent — no write, no reload.
        // ADR-0389 item 12: drawing the line again gives the roster of now.
        const roomAccess = await giveBoundRoom(options.roomAccess?.(), req, body.channel_type, body.channel_key, target);
        res.json({ ok: true, unchanged: true, ...roomAccessView(roomAccess) });
        return;
      }

      // Remove + add. We don't have a direct "move binding" primitive in
      // the ConfigStore; the trigger fires on each row change anyway.
      if (existing) {
        await live.store.removeChannelBinding(
          body.channel_type,
          body.channel_key,
        );
      }
      try {
        await live.store.createChannelBinding(target.id, {
          channelType: body.channel_type,
          channelKey: body.channel_key,
        });
      } catch (err) {
        if (existing) await auditBinding(req, body, existing.agentId, null);
        throw err;
      }
      await auditBinding(req, body, existing?.agentId ?? null, target.id);
      await live.registry.reload();
      // ADR-0389 item 12 — the binding went to another agent: its access there ends.
      if (existing) await endBoundRoom(options.roomAccess?.(), req, body.channel_type, body.channel_key, existing.agentId);
      const roomAccess = await giveBoundRoom(options.roomAccess?.(), req, body.channel_type, body.channel_key, target);
      res.json({ ok: true, bound_to: target.slug, ...roomAccessView(roomAccess) });
    } catch (err) {
      badRequest(res, err);
    }
  });

  // ── drop one binding ────────────────────────────────────────────────
  router.delete('/binding', async (req: Request, res: Response) => {
    const live = svc();
    if (!live) return unavailable(res);
    try {
      const body = DeleteBindingSchema.parse(req.body);
      const existing =
        options.getAudit?.() || options.roomAccess?.()
          ? await live.store.resolveBinding(body.channel_type, body.channel_key)
          : undefined;
      await live.store.removeChannelBinding(
        body.channel_type,
        body.channel_key,
      );
      if (existing) await auditBinding(req, body, existing.agentId, null);
      await live.registry.reload();
      // ADR-0389 item 12 — the binding is gone: its access there ends.
      if (existing) await endBoundRoom(options.roomAccess?.(), req, body.channel_type, body.channel_key, existing.agentId);
      res.json({ ok: true });
    } catch (err) {
      badRequest(res, err);
    }
  });

  return router;
}
