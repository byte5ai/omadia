/**
 * ADR-0389 item 12, review finding 1 — `PUT /:slug/bindings` gives room
 * access only for a binding that is NEW for the agent in this PUT. Saving the
 * set again is no decision about latecomers in the rooms it keeps (item 5).
 */

import { strict as assert } from 'node:assert';
import type { AddressInfo } from 'node:net';
import { after, before, beforeEach, describe, it } from 'node:test';

import express from 'express';

import { createOperatorAgentsRouter } from '../src/routes/operatorAgents.js';
import type { BindingRoomAccess } from '../src/routes/bindingRoomAccess.js';
import { listenLoopback } from './_helpers/listenLoopback.js';
import { FakeConfigRevisions } from './_helpers/fakeConfigRevisions.js';

interface Binding {
  agentId: string;
  channelType: string;
  channelKey: string;
}

const AGENT = { id: 'a-1', slug: 'dritter', name: 'Dritter', archetype: 'standard', status: 'enabled' };

class FakeStore {
  /** #2315 — per-resource config revisions. */
  private readonly revisionTwin = new FakeConfigRevisions();
  configRevisions = this.revisionTwin.configRevisions;
  claimConfigRevision = this.revisionTwin.claimConfigRevision;
  bindings: Binding[] = [];
  getAgentBySlug(slug: string) {
    return Promise.resolve(slug === AGENT.slug ? AGENT : undefined);
  }
  listChannelBindingsForAgent(agentId: string) {
    return Promise.resolve(this.bindings.filter((b) => b.agentId === agentId));
  }
  removeChannelBinding(channelType: string, channelKey: string) {
    this.bindings = this.bindings.filter((b) => !(b.channelType === channelType && b.channelKey === channelKey));
    return Promise.resolve();
  }
  createChannelBinding(agentId: string, b: { channelType: string; channelKey: string }) {
    if (this.bindings.some((x) => x.channelType === b.channelType && x.channelKey === b.channelKey)) {
      return Promise.resolve();
    }
    this.bindings = [...this.bindings, { agentId, ...b }];
    return Promise.resolve();
  }
  resolveBinding(channelType: string, channelKey: string) {
    return Promise.resolve(this.bindings.find((b) => b.channelType === channelType && b.channelKey === channelKey));
  }
}

const registry = {
  reload: () => Promise.resolve({ actions: [] }),
  instanceDefaultAgent: () => undefined,
  identityForChannel: () => undefined,
  resolveBinding: () => undefined,
  list: () => [],
  get: () => undefined,
};

const plugin = (id: string, kind: string) => ({ plugin: { id, name: id, kind, version: '1.0.0' } });
const catalog = {
  list: () => [
    plugin('@idaria/channel-api', 'channel'),
    plugin('@idaria/channel-discord', 'channel'),
    plugin('@idaria/channel-slack', 'channel'),
    plugin('@idaria/odoo', 'tool'),
  ],
};
// Slack is in the catalog but not installed: its type is not offered.
const installed = { list: () => [{ id: '@idaria/channel-api' }, { id: '@idaria/channel-discord' }, { id: '@idaria/odoo' }] };
const channelTypesOf = (id: string): readonly string[] =>
  id === '@idaria/channel-discord' ? ['discord'] : id === '@idaria/channel-slack' ? ['slack'] : [id];

describe('ADR-0389 item 12 — the bindings set gives only new bindings their room', () => {
  let store: FakeStore;
  let baseUrl: string;
  let close: () => Promise<void>;
  const bound: string[] = [];
  const roomAccess: BindingRoomAccess = {
    onBound: async (place) => {
      bound.push(place.conversationId);
      return { status: 'granted', covered: 2, notCovered: 0 };
    },
    onUnbound: async () => undefined,
  };

  before(async () => {
    const app = express();
    app.use(express.json());
    app.use(
      '/agents',
      createOperatorAgentsRouter({
        getConfigStore: () => store,
        getRegistry: () => registry,
        getChatSessionStore: () => undefined,
        getPluginCatalog: () => catalog,
        getInstalledRegistry: () => installed,
        channelTypesOf,
        roomAccess: () => roomAccess,
      } as never),
    );
    const server = await listenLoopback(app);
    baseUrl = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/agents`;
    close = () => new Promise<void>((done) => server.close(() => done()));
  });
  after(async () => close());
  beforeEach(() => {
    store = new FakeStore();
    bound.length = 0;
  });

  it('a kept binding is not touched and not in the answer; the new one is given', async () => {
    store.bindings = [{ agentId: AGENT.id, channelType: 'discord', channelKey: 'room-kept' }];
    const res = await fetch(`${baseUrl}/dritter/bindings`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        bindings: [
          { channel_type: 'discord', channel_key: 'room-kept' },
          { channel_type: 'discord', channel_key: 'room-new' },
        ],
      }),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { roomAccess: Array<{ channel_key: string; status: string }> };
    assert.deepEqual(bound, ['room-new'], 'a latecomer in room-kept stays uncovered');
    assert.deepEqual(body.roomAccess.map((r) => r.channel_key), ['room-new']);
  });
});
