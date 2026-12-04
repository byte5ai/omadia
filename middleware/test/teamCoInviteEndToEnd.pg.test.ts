/**
 * ADR-0384 / ADR-0386 — the local end-to-end check: a test channel plugin,
 * scoped like a real one, reports that a person added the management agent's
 * bot to a room. Its team comes along because that person may use the lead;
 * in that room the same people may address the members directly; when the
 * lead leaves, the room ends and the kernel takes out what it brought in.
 *
 * Real: the full core migration ledger on a fresh schema, the config store,
 * the consultation store, the team store, the operator teams router over
 * HTTP, the management router with its availability rule and the room
 * question, the index of coupled rooms, the conversation event hub and the
 * scoped CoreApi a channel plugin gets. Only the chat platform is a
 * stand-in. Skips when no test Postgres is reachable.
 */
import { strict as assert } from 'node:assert';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';

import express from 'express';
import { Pool } from 'pg';

import {
  ADDRESSABLE_STATUS,
  ConfigStore,
  ManagementRouter,
  SnapshotRoutingView,
  type ConfigSnapshot,
} from '@idaria/orchestrator';
import type { CoInviteRemovalRequest, CoInviteRequest, ConversationCoInviteProvider } from '@idaria/channel-sdk';

import { AgentTeamStore } from '../src/agentTeams/agentTeamStore.js';
import { CoupledRooms } from '../src/agentTeams/coupledRooms.js';
import { TeamCoInvite } from '../src/agentTeams/teamCoInvite.js';
import type { AuditEntryInput } from '../src/auth/adminAuditLog.js';
import { ConversationEventHub } from '../src/channels/conversationEventHub.js';
import { createCoreApi } from '../src/channels/coreApi.js';
import { ChannelTypeClaims, scopeCoreApiToChannel } from '../src/channels/scopedCoreApi.js';
import { ChannelProviderRegistry } from '../src/channels/sessionCapabilities/providerRegistry.js';
import { ConsultationStore } from '../src/consultation/consultationStore.js';
import { runCoreMigrations } from '../src/platform/coreMigrations.js';
import { createOperatorAgentTeamsRouter } from '../src/routes/operatorAgentTeams.js';

import { probePgTest } from './_helpers/pgTestDb.js';

const { url: PG_URL, reachable: pgAvailable } = await probePgTest({
  label: 'teamCoInviteEndToEnd',
  vars: ['GRAPH_PG_TEST_URL', 'MEMORY_PG_TEST_URL', 'DATABASE_URL'],
  timeoutMs: 1_500,
});

const SCHEMA = `teame2e_${String(process.pid)}`;
const CHANNEL_TYPE = 'testchat';
const PLUGIN_ID = '@test/channel-testchat';
const MARTA = { kind: 'custom', id: 'u-marta', email: 'marta@example.org' } as const;
const BOB = { kind: 'custom', id: 'u-bob', email: 'bob@example.org' } as const;

describe('team co-invitation, end to end (pg, ADR-0384/0386)', { skip: !pgAvailable }, () => {
  let pool: Pool;
  let server: Server;
  let base: string;
  let config: ConfigStore;
  let teams: AgentTeamStore;
  let snapshot: ConfigSnapshot;
  let coInvite: TeamCoInvite;
  let rooms: CoupledRooms;
  const platformRemovals: CoInviteRemovalRequest[] = [];
  const audits: AuditEntryInput[] = [];
  const platformCalls: CoInviteRequest[] = [];
  /** The room memberships of the stand-in platform: conversation → bot keys. */
  const rooms_ = new Map<string, Set<string>>();
  const ids: Record<string, string> = {};
  let channel: ReturnType<typeof scopeCoreApiToChannel>;

  const reload = async (): Promise<void> => {
    snapshot = await config.loadSnapshot();
  };

  before(async () => {
    const withSchema = (connectionString: string): Pool =>
      new Pool({ connectionString, max: 4, idleTimeoutMillis: 1_000, options: `-c search_path=${SCHEMA}` });
    const admin = new Pool({ connectionString: PG_URL, max: 1 });
    await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin.query(`CREATE SCHEMA ${SCHEMA}`);
    await admin.end();
    // The whole ledger, so migration 0130 is proven against the real schema.
    assert.equal(await runCoreMigrations({ databaseUrl: PG_URL ?? '', createPool: withSchema }), 'applied');

    pool = withSchema(PG_URL ?? '');
    config = new ConfigStore(pool);
    teams = new AgentTeamStore(pool);
    const consultation = new ConsultationStore(pool);

    for (const [slug, name] of [
      ['management', 'Geschäftsführung'],
      ['accounting', 'Buchhalter'],
      ['hr', 'HR-Mitarbeiter'],
    ] as const) {
      ids[slug] = (await config.createAgent({ slug, name })).id;
    }
    const id = (slug: string): string => ids[slug] ?? '';
    // The human team is coupled to management: Marta may use it. Accounting
    // and HR are available to nobody themselves.
    await config.routing.setAvailability(id('management'), {
      everyone: false,
      channels: null,
      principals: ['user:marta@example.org'],
    });
    for (const member of ['accounting', 'hr']) {
      await config.routing.setAvailability(id(member), { everyone: false, channels: null, principals: [] });
    }
    // Each agent has a bot of its own on the test channel (ADR-0134).
    for (const slug of ['management', 'accounting', 'hr']) {
      await pool.query(
        `INSERT INTO agent_channel_identities (agent_id, channel_type, channel_key) VALUES ($1, $2, $3)`,
        [id(slug), CHANNEL_TYPE, `bot:${slug}`],
      );
    }
    await reload();

    // The kernel side: hub, capability registry, co-invitation.
    rooms = new CoupledRooms({ store: teams });
    const hub = new ConversationEventHub();
    const coInvites = new ChannelProviderRegistry<ConversationCoInviteProvider>('coInvite');
    coInvite = new TeamCoInvite({
      store: teams,
      identityOwnerFor: (channelType, channelKey) =>
        snapshot.channelIdentities?.find((i) => i.channelType === channelType && i.channelKey === channelKey)
          ?.agentId,
      agentById: (agentId) => {
        const agent = new SnapshotRoutingView(snapshot).agentById(agentId);
        return agent && !agent.deleted ? { id: agent.id, slug: agent.slug } : undefined;
      },
      ownChannelKey: (slug, channelType) => {
        const agent = snapshot.agents.find((a) => a.slug === slug);
        return snapshot.channelIdentities?.find((i) => i.agentId === agent?.id && i.channelType === channelType)
          ?.channelKey;
      },
      isAvailableTo: (agentId, sender) => {
        const view = new SnapshotRoutingView(snapshot);
        const agent = view.agentById(agentId);
        return (
          agent !== undefined &&
          !agent.deleted &&
          agent.status === ADDRESSABLE_STATUS &&
          new ManagementRouter({ view }).isAvailable(agent, sender)
        );
      },
      isInService: (agentId) => {
        const agent = new SnapshotRoutingView(snapshot).agentById(agentId);
        return agent !== undefined && !agent.deleted && agent.status === ADDRESSABLE_STATUS;
      },
      onRoomsChanged: () => rooms.refresh(),
      providerFor: (channelType) => coInvites.get(channelType),
      audit: async (entry) => {
        audits.push(entry);
      },
    });
    // Awaitable in the test; `attach` is the fire-and-forget production path.
    const pending: Promise<unknown>[] = [];
    hub.subscribe((event) => {
      if (event.kind === 'bot_added') pending.push(coInvite.onBotAdded(event));
      if (event.kind === 'members_removed') pending.push(coInvite.onMembersRemoved(event));
    });
    settle = async () => {
      while (pending.length > 0) await pending.shift();
    };

    // The channel plugin side: the scoped CoreApi a real plugin is handed.
    const core = createCoreApi({
      dispatcher: {} as never,
      routes: {} as never,
      conversationEvents: hub,
      coInvites,
    });
    channel = scopeCoreApiToChannel(core, PLUGIN_ID, new ChannelTypeClaims(), () => undefined);
    channel.registerCoInviteProvider?.(PLUGIN_ID, {
      channelType: CHANNEL_TYPE,
      invite: async (request) => {
        platformCalls.push(request);
        const room = rooms_.get(request.conversationId) ?? new Set<string>();
        rooms_.set(request.conversationId, room);
        if (room.has(request.memberChannelKey)) return { status: 'already_present' };
        // This platform lets only a person add a bot to a room named "private-…".
        if (request.conversationId.startsWith('private-')) {
          return {
            status: 'needs_human',
            detail: 'only a member can add a bot to a private room',
            inviteUrl: `https://chat.example/add?bot=${encodeURIComponent(request.memberChannelKey)}`,
          };
        }
        room.add(request.memberChannelKey);
        // The platform tells every bot it was added, the co-invited one too.
        channel.emitConversationEvent?.({
          kind: 'bot_added',
          channelId: PLUGIN_ID,
          channelType: CHANNEL_TYPE,
          conversationId: request.conversationId,
          conversationType: 'group',
          members: [],
          occurredAt: new Date().toISOString(),
          botChannelKey: request.memberChannelKey,
          ...(request.scopeId ? { scopeId: request.scopeId } : {}),
        });
        return { status: 'invited' };
      },
      remove: async (request) => {
        platformRemovals.push(request);
        const gone = rooms_.get(request.conversationId)?.delete(request.memberChannelKey) === true;
        return gone ? { status: 'removed' } : { status: 'already_absent' };
      },
    });

    // The operator side, over HTTP.
    const app = express();
    app.use(express.json());
    app.use(
      '/api/v1/operator',
      createOperatorAgentTeamsRouter({
        getConfigStore: () => config,
        teamStore: teams,
        onTeamChanged: () => rooms.refresh(),
        consultationStore: consultation,
        recordAudit: async (entry) => {
          audits.push(entry);
        },
      }),
    );
    server = await new Promise<Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/api/v1/operator/agents`;
  });

  after(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`).catch(() => undefined);
    await pool.end();
  });

  let settle: () => Promise<void> = async () => undefined;

  /** A person adds a bot to a room, as the platform would report it. */
  const personAdds = async (
    conversationId: string,
    botChannelKey: string,
    addedBy: typeof MARTA | typeof BOB,
    scopeId?: string,
  ): Promise<void> => {
    const room = rooms_.get(conversationId) ?? new Set<string>();
    rooms_.set(conversationId, room.add(botChannelKey));
    channel.emitConversationEvent?.({
      kind: 'bot_added',
      channelId: 'ignored-the-kernel-stamps-the-plugin-id',
      channelType: CHANNEL_TYPE,
      conversationId,
      conversationType: 'group',
      members: [],
      occurredAt: new Date().toISOString(),
      addedBy,
      botChannelKey,
      ...(scopeId ? { scopeId } : {}),
    });
    await settle();
  };

  /** A message to an agent's own bot, as the management layer routes it. */
  const addresses = (
    principal: string,
    slug: string,
    room: { conversationId?: string; scopeId?: string },
  ): string => {
    const outcome = new ManagementRouter({
      view: new SnapshotRoutingView(snapshot),
      teamRoomAccess: (agentId, channelType, where) => rooms.leadsOf(channelType, where, agentId),
    }).route({ channelType: CHANNEL_TYPE, channelKey: `bot:${slug}`, principal, room });
    return outcome.kind === 'agent' ? `served:${outcome.slug}` : outcome.code;
  };

  const invitations = async (): Promise<Array<Record<string, unknown>>> =>
    ((await (await fetch(`${base}/management/team/invitations`)).json()) as { invitations: Array<Record<string, unknown>> })
      .invitations;
  const statusIn = (list: Array<Record<string, unknown>>, conversation: string): Record<string, unknown> =>
    Object.fromEntries(list.filter((i) => i['conversation_id'] === conversation).map((i) => [i['member'], i['status']]));

  it('the operator builds the team: management leads accounting and HR', async () => {
    for (const member of ['accounting', 'hr']) {
      const res = await fetch(`${base}/management/team/members/${member}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      assert.equal(res.status, 200);
      const body = (await res.json()) as { created: boolean; consultation: { ready: boolean; granted: boolean } };
      assert.equal(body.created, true);
      // The team wrote no consultation switch and no grant; the assignment
      // itself lets the lead ask (ADR-0387).
      assert.deepEqual(body.consultation, {
        ready: true,
        by: 'team',
        reason: null,
        lead_may_consult: false,
        member_consultable: false,
        granted: false,
      });
    }
    const team = (await (await fetch(`${base}/management/team`)).json()) as {
      revision: number;
      members: Array<{ slug: string; name: string }>;
    };
    assert.equal(team.revision, 2);
    assert.deepEqual(team.members.map((m) => [m.slug, m.name]), [
      ['accounting', 'Buchhalter'],
      ['hr', 'HR-Mitarbeiter'],
    ]);
    const { rows } = await pool.query('SELECT 1 FROM agent_consultation_grants');
    assert.equal(rows.length, 0);
  });

  it('Marta adds the management bot to a team: its members come along, whatever their own availability', async () => {
    await personAdds('room-board', 'bot:management', MARTA, 'team-board');
    assert.deepEqual([...(rooms_.get('room-board') ?? [])].sort(), ['bot:accounting', 'bot:hr', 'bot:management']);
    const list = await invitations();
    assert.deepEqual(statusIn(list, 'room-board'), { accounting: 'invited', hr: 'invited' });
    assert.ok(list.every((i) => i['invited_by'] === 'user:marta@example.org' && i['scope_id'] === 'team-board'));
    // The platform reported the two members as added; that invited nobody else.
    assert.deepEqual(
      platformCalls.filter((c) => c.conversationId === 'room-board').map((c) => c.memberChannelKey),
      ['bot:accounting', 'bot:hr'],
    );
    const audit = audits.filter((a) => a.action === 'agent.team_invite').at(-1);
    assert.equal(audit?.target, 'agent:management');
    assert.deepEqual(audit?.actor, { email: 'system:team-invite' });
  });

  it('in that team, who may use management may address HR directly; nobody else, and nowhere else', async () => {
    const inTeam = { conversationId: 'another-channel-of-the-team', scopeId: 'team-board' };
    assert.equal(addresses('user:marta@example.org', 'hr', inTeam), 'served:hr');
    assert.equal(addresses('user:bob@example.org', 'hr', inTeam), 'agent_not_available');
    // A one-to-one chat with HR, and a team management was never added to.
    assert.equal(addresses('user:marta@example.org', 'hr', { conversationId: 'dm-marta-hr' }), 'agent_not_available');
    assert.equal(
      addresses('user:marta@example.org', 'hr', { conversationId: 'x', scopeId: 'team-elsewhere' }),
      'agent_not_available',
    );
    // Management itself is addressed by its own availability, as always.
    assert.equal(addresses('user:marta@example.org', 'management', inTeam), 'served:management');
    assert.equal(addresses('user:bob@example.org', 'management', inTeam), 'agent_not_available');
  });

  it('Bob may not use management: he brings nobody along', async () => {
    await personAdds('room-sales', 'bot:management', BOB, 'team-sales');
    assert.deepEqual([...(rooms_.get('room-sales') ?? [])], ['bot:management']);
    assert.deepEqual(statusIn(await invitations(), 'room-sales'), { accounting: 'not_available', hr: 'not_available' });
    assert.ok(!platformCalls.some((c) => c.conversationId === 'room-sales'), 'the channel was never asked');
    assert.equal(
      addresses('user:marta@example.org', 'hr', { conversationId: 'room-sales', scopeId: 'team-sales' }),
      'agent_not_available',
      'no room came of it',
    );
  });

  it('where the platform lets only a person add a bot, the operator sees that and the link', async () => {
    await personAdds('private-finance', 'bot:management', MARTA);
    assert.deepEqual([...(rooms_.get('private-finance') ?? [])], ['bot:management']);
    const waiting = (await invitations()).filter((i) => i['conversation_id'] === 'private-finance');
    assert.deepEqual(statusIn(waiting, 'private-finance'), { accounting: 'needs_human', hr: 'needs_human' });
    assert.equal(waiting.find((i) => i['member'] === 'hr')?.['invite_url'], 'https://chat.example/add?bot=bot%3Ahr');
    assert.equal(addresses('user:marta@example.org', 'hr', { conversationId: 'private-finance' }), 'agent_not_available');
    // Marta follows the link for HR; its row settles and the room opens for HR.
    await personAdds('private-finance', 'bot:hr', MARTA);
    assert.deepEqual(statusIn(await invitations(), 'private-finance'), { accounting: 'needs_human', hr: 'invited' });
    assert.equal(addresses('user:marta@example.org', 'hr', { conversationId: 'private-finance' }), 'served:hr');
  });

  it('management leaves the team: the room ends and the kernel takes out the bots it brought in', async () => {
    rooms_.get('room-board')?.delete('bot:management');
    channel.emitConversationEvent?.({
      kind: 'members_removed',
      channelId: PLUGIN_ID,
      channelType: CHANNEL_TYPE,
      conversationId: 'room-board',
      conversationType: 'group',
      members: [],
      occurredAt: new Date().toISOString(),
      removedBotChannelKeys: ['bot:management'],
      scopeId: 'team-board',
    });
    await settle();
    assert.deepEqual(statusIn(await invitations(), 'room-board'), { accounting: 'ended', hr: 'ended' });
    assert.deepEqual(platformRemovals.map((r) => r.memberChannelKey).sort(), ['bot:accounting', 'bot:hr']);
    assert.deepEqual([...(rooms_.get('room-board') ?? [])], []);
    assert.equal(
      addresses('user:marta@example.org', 'hr', { conversationId: 'another-channel-of-the-team', scopeId: 'team-board' }),
      'agent_not_available',
    );
    // The person-added HR bot in the private room is untouched.
    assert.ok(rooms_.get('private-finance')?.has('bot:hr'));
    assert.equal(addresses('user:marta@example.org', 'hr', { conversationId: 'private-finance' }), 'served:hr');
  });

  it('a member without a bot of its own is never replaced by another bot', async () => {
    await pool.query(`DELETE FROM agent_channel_identities WHERE agent_id = $1`, [ids['accounting']]);
    await reload();
    await personAdds('room-ops', 'bot:management', MARTA);
    assert.deepEqual(statusIn(await invitations(), 'room-ops'), { accounting: 'no_own_bot', hr: 'invited' });
    assert.deepEqual([...(rooms_.get('room-ops') ?? [])].sort(), ['bot:hr', 'bot:management']);
  });

  it('taking a member out of the team closes its rooms at once', async () => {
    assert.equal(addresses('user:marta@example.org', 'hr', { conversationId: 'room-ops' }), 'served:hr');
    const res = await fetch(`${base}/management/team/members/hr`, { method: 'DELETE' });
    assert.equal(res.status, 200);
    assert.equal(addresses('user:marta@example.org', 'hr', { conversationId: 'room-ops' }), 'agent_not_available');
    assert.equal(addresses('user:marta@example.org', 'hr', { conversationId: 'private-finance' }), 'agent_not_available');
    assert.ok(rooms_.get('room-ops')?.has('bot:hr'), 'the kernel removed no bot for it');
  });
});
