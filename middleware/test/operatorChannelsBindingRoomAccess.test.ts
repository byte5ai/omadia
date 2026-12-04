/**
 * ADR-0389 item 12 — drawing a binding gives the people of the conversation
 * the agent there, given by the signed-in operator. The binding is written
 * whatever the room access answers; the answer carries what it came to
 * (`roomAccess`, additive). Removing or re-pointing it ends the binding's
 * access for the agent it named.
 */

import { strict as assert } from 'node:assert';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, beforeEach, describe, it } from 'node:test';

import express from 'express';

import type { ConfigStore, OrchestratorRegistry } from '@idaria/orchestrator';

import { ChannelDirectoryRegistry } from '../src/channels/channelDirectoryRegistry.js';
import type { BindingRoomAccess, BindingRoomAccessResult } from '../src/routes/bindingRoomAccess.js';
import { createOperatorChannelsRouter } from '../src/routes/operatorChannels.js';

const CHAT = '19:chat@thread.v2';

describe('a binding gives its room the agent (ADR-0389 item 12)', () => {
  let server: Server;
  let base: string;
  let bindings: Array<{ channelType: string; channelKey: string; agentId: string }> = [];
  const calls: string[] = [];
  let answer: BindingRoomAccessResult = { status: 'granted', covered: 3, notCovered: 1 };

  const roomAccess: BindingRoomAccess = {
    onBound: async (place, agent, operator) => {
      calls.push(`bound ${place.conversationId} ${agent.slug} by ${operator ?? '-'}`);
      return answer;
    },
    onUnbound: async (_type, conversationId, agentId) => {
      calls.push(`unbound ${conversationId} ${agentId}`);
    },
  };

  before(async () => {
    const store = {
      listAgents: async () => [
        { id: 'a-mgmt', slug: 'management', name: 'Management', status: 'enabled' },
        { id: 'a-hr', slug: 'hr', name: 'HR', status: 'enabled' },
      ],
      listChannelBindings: async () => bindings,
      resolveBinding: async (channelType: string, channelKey: string) =>
        bindings.find((b) => b.channelType === channelType && b.channelKey === channelKey),
      getAgentBySlug: async (slug: string) =>
        slug === 'management' ? { id: 'a-mgmt', slug } : slug === 'hr' ? { id: 'a-hr', slug } : undefined,
      createChannelBinding: async (agentId: string, input: { channelType: string; channelKey: string }) => {
        bindings = [...bindings, { ...input, agentId }];
      },
      removeChannelBinding: async (channelType: string, channelKey: string) => {
        bindings = bindings.filter((b) => !(b.channelType === channelType && b.channelKey === channelKey));
      },
      listChannelIdentities: async () => [],
    } as unknown as ConfigStore;
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as unknown as { session: unknown }).session = { email: 'marta@example.org' };
      next();
    });
    app.use(
      '/api/v1/operator/channels',
      createOperatorChannelsRouter({
        getConfigStore: () => store,
        getRegistry: () => ({ reload: async () => undefined }) as unknown as OrchestratorRegistry,
        getDirectoryRegistry: () => new ChannelDirectoryRegistry(),
        roomAccess: () => roomAccess,
      }),
    );
    server = await new Promise<Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/api/v1/operator/channels/binding`;
  });

  after(() => {
    server.close();
  });

  beforeEach(() => {
    bindings = [];
    calls.length = 0;
    answer = { status: 'granted', covered: 3, notCovered: 1 };
  });

  const put = async (slug: string | null): Promise<Record<string, unknown>> => {
    const res = await fetch(base, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ channel_type: 'teams', channel_key: CHAT, agent_slug: slug }),
    });
    assert.equal(res.status, 200);
    return (await res.json()) as Record<string, unknown>;
  };

  it('drawing the line covers the room and says so; the existing fields stay', async () => {
    const body = await put('management');
    assert.equal(body['bound_to'], 'management');
    assert.deepEqual(body['roomAccess'], { status: 'granted', covered: 3, notCovered: 1 });
    assert.deepEqual(calls, [`bound ${CHAT} management by user:marta@example.org`]);
  });

  it('the binding is written even when it gives nobody anything', async () => {
    answer = { status: 'inviter_not_available', covered: 0, notCovered: 0, detail: 'the operator may not use the agent' };
    const body = await put('management');
    assert.equal(body['bound_to'], 'management');
    assert.equal((body['roomAccess'] as BindingRoomAccessResult).status, 'inviter_not_available');
    assert.equal(bindings.length, 1);
  });

  it('drawing it again gives the roster of now', async () => {
    await put('management');
    const body = await put('management');
    assert.equal(body['unchanged'], true);
    assert.equal(calls.filter((c) => c.startsWith('bound')).length, 2);
  });

  it('pointing it at another agent ends the first agent\'s access there', async () => {
    await put('management');
    await put('hr');
    assert.deepEqual(calls.slice(1), [`unbound ${CHAT} a-mgmt`, `bound ${CHAT} hr by user:marta@example.org`]);
  });

  it('clearing it, by PUT null or DELETE, ends the access', async () => {
    await put('management');
    await put(null);
    assert.equal(calls.at(-1), `unbound ${CHAT} a-mgmt`);
    await put('management');
    const res = await fetch(base, {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ channel_type: 'teams', channel_key: CHAT }),
    });
    assert.equal(res.status, 200);
    assert.equal(calls.at(-1), `unbound ${CHAT} a-mgmt`);
  });
});
