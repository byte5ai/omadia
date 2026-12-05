/**
 * ADR 0392 — chat installs and removals run as the signed-in administrator
 * when the tenant's delegated sign-in carries the chat-install scope, so
 * Teams names that person in the chat instead of a member of its choosing.
 * Everything else stays app-only, and nothing here may fail an install.
 */
import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';

import { ServiceRegistry } from '../src/platform/serviceRegistry.js';
import {
  CHAT_INSTALL_DELEGATED_SCOPE,
  coversDelegatedChatInstall,
  delegatedChatAccessToken,
} from '../src/platform/teamsDelegatedChatActor.js';
import type { DelegatedTokenSet } from '../src/platform/teamsDelegatedSignIn.js';
import {
  TEAMS_PROVISIONER_SERVICE_NAME,
  getTeamsProvisioner,
  type TeamsProvisionerAccessor,
} from '../src/platform/teamsProvisionerService.js';
import { createStubTeamsProvisioner } from './_helpers/stubTeamsProvisioner.js';

const CHAT_ID = '19:abc@thread.v2';
const HOUR_MS = 3_600_000;

function tokenSet(overrides: Partial<DelegatedTokenSet> = {}): DelegatedTokenSet {
  return {
    accessToken: 'delegated-access',
    refreshToken: 'delegated-refresh',
    expiresAt: new Date(Date.now() + HOUR_MS).toISOString(),
    scopes: ['AppCatalog.ReadWrite.All', 'TeamsAppInstallation.ReadWriteAndConsentForChat'],
    clientId: 'publisher-app',
    tenantId: 'tenant-1',
    ...overrides,
  } as DelegatedTokenSet;
}

function store(tokens: DelegatedTokenSet | undefined) {
  const writes: DelegatedTokenSet[] = [];
  return {
    writes,
    read: async () => tokens,
    write: async (t: DelegatedTokenSet) => {
      writes.push(t);
    },
  };
}

describe('coversDelegatedChatInstall', () => {
  it('accepts the consent-capable scope bare or qualified, nothing weaker', () => {
    assert.ok(coversDelegatedChatInstall([CHAT_INSTALL_DELEGATED_SCOPE]));
    assert.ok(coversDelegatedChatInstall(['teamsappinstallation.readwriteandconsentforchat']));
    assert.ok(!coversDelegatedChatInstall(['TeamsAppInstallation.ReadWriteForChat']));
    assert.ok(!coversDelegatedChatInstall(['AppCatalog.ReadWrite.All', 'Chat.ReadBasic']));
  });
});

describe('delegatedChatAccessToken', () => {
  it('is undefined without a sign-in store, a sign-in, or the scope', async () => {
    assert.equal(await delegatedChatAccessToken({ provisioner: {} }), undefined);
    assert.equal(
      await delegatedChatAccessToken({ custody: store(undefined), provisioner: {} }),
      undefined,
    );
    assert.equal(
      await delegatedChatAccessToken({
        custody: store(tokenSet({ scopes: ['AppCatalog.ReadWrite.All', 'Chat.ReadBasic'] })),
        provisioner: {},
      }),
      undefined,
    );
  });

  it('never throws when the store cannot be read — app-only instead', async () => {
    const logs: string[] = [];
    const token = await delegatedChatAccessToken({
      custody: {
        read: async () => {
          throw new Error('vault down');
        },
      },
      provisioner: {},
      log: (m) => logs.push(m),
    });
    assert.equal(token, undefined);
    assert.equal(logs.length, 1);
  });

  it('returns the stored access token when it is fresh, without refreshing', async () => {
    let refreshes = 0;
    const custody = store(tokenSet());
    const token = await delegatedChatAccessToken({
      custody,
      provisioner: {
        refreshDelegatedToken: async ({ tokens }) => {
          refreshes += 1;
          return tokens;
        },
      },
    });
    assert.equal(token, 'delegated-access');
    assert.equal(refreshes, 0);
    assert.equal(custody.writes.length, 0);
  });

  it('refreshes a spent token and persists the rotation before using it', async () => {
    const custody = store(tokenSet({ expiresAt: new Date(Date.now() - 1000).toISOString() }));
    const token = await delegatedChatAccessToken({
      custody,
      provisioner: {
        refreshDelegatedToken: async ({ tokens }) => ({
          ...tokens,
          accessToken: 'rotated-access',
          refreshToken: 'rotated-refresh',
          expiresAt: new Date(Date.now() + HOUR_MS).toISOString(),
        }),
      },
    });
    assert.equal(token, 'rotated-access');
    assert.equal(custody.writes.length, 1);
    assert.equal(custody.writes[0]?.refreshToken, 'rotated-refresh');
  });

  it('does not refresh when it cannot persist the rotation', async () => {
    let refreshes = 0;
    const token = await delegatedChatAccessToken({
      custody: { read: async () => tokenSet({ expiresAt: new Date(Date.now() - 1000).toISOString() }) },
      provisioner: {
        refreshDelegatedToken: async ({ tokens }) => {
          refreshes += 1;
          return tokens;
        },
      },
    });
    // The stored token is offered as is; the connector falls back on a 401.
    assert.equal(token, 'delegated-access');
    assert.equal(refreshes, 0);
  });
});

describe('getTeamsProvisioner adds the delegated token to chat installs (ADR 0392)', () => {
  function setup(tokens: DelegatedTokenSet | undefined, withStore = true) {
    const seen: { method: string; input: Record<string, unknown> }[] = [];
    const stub = createStubTeamsProvisioner();
    const raw: TeamsProvisionerAccessor = {
      ...stub.accessor,
      installToChat: async (input) => {
        seen.push({ method: 'installToChat', input: { ...input } });
        return { outcome: 'created', value: { chatId: input.chatId, teamsAppId: input.teamsAppId } };
      },
      uninstallFromChat: async (input) => {
        seen.push({ method: 'uninstallFromChat', input: { ...input } });
        return { outcome: 'uninstalled', value: { chatId: input.chatId, teamsAppId: input.teamsAppId } };
      },
    };
    const registry = new ServiceRegistry();
    registry.provide(TEAMS_PROVISIONER_SERVICE_NAME, raw, '@idaria/integration-microsoft365');
    if (withStore) registry.provide('teamsDelegatedTokenStore', store(tokens));
    return { provisioner: getTeamsProvisioner(registry), seen };
  }

  it('passes the token to installToChat and uninstallFromChat', async () => {
    const { provisioner, seen } = setup(tokenSet());
    await provisioner?.installToChat?.({ chatId: CHAT_ID, teamsAppId: 'app-1' });
    await provisioner?.uninstallFromChat?.({ chatId: CHAT_ID, teamsAppId: 'app-1' });
    assert.deepEqual(
      seen.map((s) => [s.method, s.input['delegatedAccessToken']]),
      [
        ['installToChat', 'delegated-access'],
        ['uninstallFromChat', 'delegated-access'],
      ],
    );
  });

  it('stays app-only without the scope, without a sign-in, or without the store', async () => {
    for (const { provisioner, seen } of [
      setup(tokenSet({ scopes: ['AppCatalog.ReadWrite.All'] })),
      setup(undefined),
      setup(tokenSet(), false),
    ]) {
      await provisioner?.installToChat?.({ chatId: CHAT_ID, teamsAppId: 'app-1' });
      assert.equal('delegatedAccessToken' in (seen[0]?.input ?? {}), false);
    }
  });

  it('does not touch the team direction', async () => {
    const seen: Record<string, unknown>[] = [];
    const stub = createStubTeamsProvisioner({
      installToTeam: async (input) => {
        seen.push({ ...input });
        return { outcome: 'created', value: { teamId: input.teamId, teamsAppId: input.teamsAppId } };
      },
    });
    const registry = new ServiceRegistry();
    registry.provide(TEAMS_PROVISIONER_SERVICE_NAME, stub.accessor, '@idaria/integration-microsoft365');
    registry.provide('teamsDelegatedTokenStore', store(tokenSet()));
    await getTeamsProvisioner(registry)?.installToTeam({ teamId: 'team-1', teamsAppId: 'app-1' });
    assert.equal('delegatedAccessToken' in (seen[0] ?? {}), false);
  });
});
