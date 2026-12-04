/**
 * ADR-0386 — the kernel's own co-invite capability for Microsoft Teams: a
 * member's Teams app is installed into the team (or chat) its lead was added
 * to, through the provisioning store and runner the operator's install uses.
 * It never starts the provisioning chain for an agent whose app is not in
 * the catalog, and it never guesses a team from a channel.
 */

import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';

import {
  createTeamsCoInviteProvider,
  type TeamsCoInviteIdentity,
} from '../src/agentTeams/teamsCoInviteProvider.js';

const TEAM = '11111111-2222-3333-4444-555555555555';
const OTHER_TEAM = '99999999-2222-3333-4444-555555555555';
const CHANNEL = '19:abcdef0123456789abcdef0123456789@thread.tacv2';
const CHAT = '19:abcdef0123456789abcdef0123456789@thread.v2';

interface World {
  identity?: Partial<TeamsCoInviteIdentity> | null;
  installedIn?: readonly string[];
  noInstallsTable?: boolean;
  provisioner?: boolean;
  chatInstall?: boolean;
  runningTeamId?: string | null;
  run?: unknown;
  noProvisioning?: boolean;
  /** the installs as recorded, for removals */
  bindings?: { teamId: string; teamsAppId?: string | null; targetKind?: 'team' | 'group-chat'; installedAt?: Date }[];
  noUninstall?: boolean;
  uninstallOutcome?: string;
  uninstallThrows?: Error;
}

function setup(world: World = {}) {
  const ensured: unknown[] = [];
  const enqueued: unknown[] = [];
  const uninstalled: unknown[] = [];
  const cleared: string[] = [];
  let bindings = world.bindings ?? (world.installedIn ?? [OTHER_TEAM]).map((teamId) => ({ teamId, teamsAppId: 'app-hr' }));
  const identity: TeamsCoInviteIdentity | undefined =
    world.identity === null
      ? undefined
      : {
          agentId: 'agent-hr',
          botSlug: 'hr',
          displayName: 'HR',
          state: 'installed',
          teamId: OTHER_TEAM,
          ...world.identity,
        };
  const provider = createTeamsCoInviteProvider({
    agentIdForBotKey: (key) => (key === '28:hr-app' ? 'agent-hr' : undefined),
    provisioning: () =>
      world.noProvisioning
        ? undefined
        : {
            store: {
              getByAgentId: async () => identity,
              ensureForAgent: async (input) => {
                ensured.push(input);
              },
            },
            runner: {
              enqueue: async (request) => {
                enqueued.push(request);
                return world.run ?? { status: 'installed', agentId: 'agent-hr' };
              },
              runningTeamId: () => world.runningTeamId ?? null,
            },
            ...(world.noInstallsTable
              ? {}
              : {
                  installs: {
                    listForAgent: async () => bindings,
                    remove: async (_agentId: string, teamId: string) => {
                      const before = bindings.length;
                      bindings = bindings.filter((b) => b.teamId !== teamId);
                      return bindings.length < before;
                    },
                  },
                }),
            uninstall: () =>
              world.noUninstall
                ? {}
                : {
                    fromTeam: async (input: unknown) => {
                      if (world.uninstallThrows) throw world.uninstallThrows;
                      uninstalled.push(['team', input]);
                      return { outcome: world.uninstallOutcome ?? 'removed' };
                    },
                    fromChat: async (input: unknown) => {
                      uninstalled.push(['chat', input]);
                      return { outcome: world.uninstallOutcome ?? 'removed' };
                    },
                  },
            clearTeamInstall: async (agentId: string) => {
              cleared.push(agentId);
            },
            isProvisionerInstalled: () => world.provisioner ?? true,
            supportsChatInstall: () => world.chatInstall ?? true,
          },
  });
  const invite = (overrides: Record<string, unknown> = {}) =>
    provider.invite({
      conversationId: CHANNEL,
      leadChannelKey: '28:mgmt-app',
      memberChannelKey: '28:hr-app',
      scopeId: TEAM,
      ...overrides,
    });
  const remove = (overrides: Record<string, unknown> = {}) =>
    provider.remove!({
      conversationId: CHANNEL,
      leadChannelKey: '28:mgmt-app',
      memberChannelKey: '28:hr-app',
      scopeId: TEAM,
      ...overrides,
    });
  return { provider, invite, remove, ensured, enqueued, uninstalled, cleared, bindings: () => bindings };
}

describe('Teams co-invite provider (kernel)', () => {
  it('serves the channel type teams', () => {
    assert.equal(setup().provider.channelType, 'teams');
  });

  it('installs the member\'s app into the team the lead was added to', async () => {
    const t = setup();
    assert.deepEqual(await t.invite(), { status: 'invited' });
    assert.deepEqual(t.ensured, [
      { agentId: 'agent-hr', botSlug: 'hr', displayName: 'HR', teamId: TEAM, targetKind: 'team' },
    ]);
    assert.deepEqual(t.enqueued, [{ agentId: 'agent-hr', teamId: TEAM, targetKind: 'team' }]);
  });

  it('installs into a group chat by the conversation itself', async () => {
    const t = setup();
    assert.deepEqual(await t.invite({ conversationId: CHAT, scopeId: undefined }), { status: 'invited' });
    assert.deepEqual(t.enqueued, [{ agentId: 'agent-hr', teamId: CHAT, targetKind: 'group-chat' }]);
  });

  it('says so when the app is there already, and installs nothing', async () => {
    const t = setup({ installedIn: [TEAM] });
    assert.deepEqual(await t.invite(), { status: 'already_present' });
    assert.deepEqual(t.enqueued, []);
  });

  it('never guesses the team of a channel conversation', async () => {
    const t = setup();
    const outcome = await t.invite({ scopeId: undefined });
    assert.equal(outcome.status, 'failed');
    assert.match(outcome.status === 'failed' ? outcome.detail : '', /did not state the team/);
    assert.deepEqual(t.enqueued, []);
  });

  it('does not start the provisioning chain for an app that is not in the catalog', async () => {
    for (const state of ['pending', 'app_registered', 'bot_created', 'package_built', 'failed']) {
      const t = setup({ identity: { state, teamId: null }, installedIn: [] });
      const outcome = await t.invite();
      assert.equal(outcome.status, 'needs_human', state);
      assert.deepEqual(t.ensured, [], state);
      assert.deepEqual(t.enqueued, [], state);
    }
    const uploaded = setup({ identity: { state: 'catalog_uploaded', teamId: null }, installedIn: [] });
    assert.deepEqual(await uploaded.invite(), { status: 'invited' });
  });

  it('fails without a Teams identity, an owner of the bot, the connector or the stores', async () => {
    for (const [world, overrides, pattern] of [
      [{ identity: null }, {}, /no Teams identity/],
      [{}, { memberChannelKey: '28:nobody' }, /belongs to no agent/],
      [{ provisioner: false }, {}, /connector/],
      [{ noProvisioning: true }, {}, /not available/],
    ] as const) {
      const t = setup(world);
      const outcome = await t.invite(overrides);
      assert.equal(outcome.status, 'failed');
      assert.match(outcome.status === 'failed' ? outcome.detail : '', pattern);
      assert.deepEqual(t.enqueued, []);
    }
  });

  it('asks for a person where the connector cannot install into a chat', async () => {
    const t = setup({ chatInstall: false });
    assert.equal((await t.invite({ conversationId: CHAT, scopeId: undefined })).status, 'needs_human');
    assert.deepEqual(t.enqueued, []);
  });

  it('refuses what the operator route refuses: a second target without the bindings table, a run elsewhere', async () => {
    const single = setup({ noInstallsTable: true });
    assert.equal((await single.invite()).status, 'failed');
    assert.deepEqual(single.ensured, []);
    const busy = setup({ runningTeamId: OTHER_TEAM });
    assert.equal((await busy.invite()).status, 'failed');
    assert.deepEqual(busy.ensured, []);
    const same = setup({ runningTeamId: TEAM });
    assert.deepEqual(await same.invite(), { status: 'invited' });
  });

  it('reports why a run did not install', async () => {
    const refused = await setup({ run: { status: 'rejected', detail: 'already running' } }).invite();
    assert.deepEqual(refused, { status: 'failed', detail: 'Teams install refused: already running' });
    const failedRun = await setup({ run: { status: 'failed', reason: 'consent_missing' } }).invite();
    assert.deepEqual(failedRun, { status: 'failed', detail: 'Teams install failed: consent_missing' });
  });

  describe('taking a member out again', () => {
    it('removes the app from the team, then the binding; the identity keeps its other installs', async () => {
      const t = setup({ installedIn: [OTHER_TEAM, TEAM] });
      assert.deepEqual(await t.remove(), { status: 'removed' });
      assert.deepEqual(t.uninstalled, [['team', { teamId: TEAM, teamsAppId: 'app-hr' }]]);
      assert.deepEqual(t.bindings().map((b) => b.teamId), [OTHER_TEAM]);
      assert.deepEqual(t.cleared, [], 'still installed elsewhere');
    });

    it('walks the identity back when it was the last install', async () => {
      const t = setup({ installedIn: [TEAM] });
      assert.deepEqual(await t.remove(), { status: 'removed' });
      assert.deepEqual(t.cleared, ['agent-hr']);
    });

    it('removes from a chat through the chat removal', async () => {
      const t = setup({ bindings: [{ teamId: CHAT, teamsAppId: 'app-hr', targetKind: 'group-chat' }] });
      assert.deepEqual(await t.remove({ conversationId: CHAT, scopeId: undefined }), { status: 'removed' });
      assert.deepEqual(t.uninstalled, [['chat', { chatId: CHAT, teamsAppId: 'app-hr' }]]);
    });

    it('is `already_absent` for an install nobody recorded, and when the platform says so', async () => {
      const unknown = setup({ installedIn: [OTHER_TEAM] });
      assert.deepEqual(await unknown.remove(), { status: 'already_absent' });
      assert.deepEqual(unknown.uninstalled, []);
      const absent = setup({ installedIn: [TEAM], uninstallOutcome: 'already-absent' });
      assert.deepEqual(await absent.remove(), { status: 'already_absent' });
      assert.deepEqual(absent.bindings(), [], 'the binding is dropped either way');
    });

    it('does not believe "not there" moments after the install: the binding stays', async () => {
      const young = setup({
        bindings: [{ teamId: TEAM, teamsAppId: 'app-hr', installedAt: new Date(Date.now() - 30_000) }],
        uninstallOutcome: 'already-absent',
      });
      const outcome = await young.remove();
      assert.equal(outcome.status, 'failed');
      assert.match(outcome.status === 'failed' ? outcome.detail : '', /does not list the install yet/);
      assert.equal(young.bindings().length, 1, 'still tracked');
      assert.deepEqual(young.cleared, []);
      const old = setup({
        bindings: [{ teamId: TEAM, teamsAppId: 'app-hr', installedAt: new Date(Date.now() - 60 * 60 * 1000) }],
        uninstallOutcome: 'already-absent',
      });
      assert.deepEqual(await old.remove(), { status: 'already_absent' });
      assert.deepEqual(old.bindings(), []);
    });

    it('keeps the binding and asks again when the connector could not confirm the removal', async () => {
      const unconfirmed = Object.assign(new Error('still listed'), { name: 'InstallationRemovalUnconfirmedError' });
      const t = setup({ installedIn: [TEAM], uninstallThrows: unconfirmed });
      assert.deepEqual(await t.remove(), {
        status: 'failed',
        detail: 'Teams still lists the app but did not remove it; it is still recorded',
        retryable: true,
      });
      assert.equal(t.bindings().length, 1);
      // Any other failure of the connector is not swallowed.
      await assert.rejects(setup({ installedIn: [TEAM], uninstallThrows: new Error('graph 500') }).remove(), /graph 500/);
    });

    it('fails, and keeps the binding, when the connector cannot remove or the record cannot name the app', async () => {
      const old = setup({ installedIn: [TEAM], noUninstall: true });
      assert.equal((await old.remove()).status, 'failed');
      assert.equal(old.bindings().length, 1);
      const noApp = setup({ bindings: [{ teamId: TEAM, teamsAppId: null }] });
      assert.equal((await noApp.remove()).status, 'failed');
      assert.deepEqual(noApp.uninstalled, []);
      assert.equal((await setup({ noInstallsTable: true }).remove()).status, 'failed');
      assert.equal((await setup({ installedIn: [TEAM] }).remove({ memberChannelKey: '28:nobody' })).status, 'failed');
    });
  });
});
