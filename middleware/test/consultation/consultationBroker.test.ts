/**
 * Spec 2042 §5.4 / §6 criteria 4, 13, 16, 38 — the consultation broker.
 *
 * The colleague's "orchestrator" is a scripted `chat()` that does what the
 * real one does under a consultation scope: it reads the scope, reports the
 * labels of what it read into `scope.result`, and answers. The real
 * orchestrator's narrowing is pinned in `consultationEnvelope.test.ts`.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { ChatTurnInput, SemanticAnswer } from '@idaria/channel-sdk';

import {
  consultationAllowsTool,
  currentConsultation,
  readersOf,
  runAsRoutedSender,
  turnContext,
  unionLabels,
  type ConsultRequest,
  type DiscretionLabel,
  type LabelSet,
  type Readers,
} from '@idaria/orchestrator';
import {
  consultationEnvelope,
  createConsultationBroker,
  type ConsultRegistryEntry,
  type ConsultationBrokerStore,
} from '../../src/consultation/consultationBroker.js';
import { COLLEAGUE_HIDDEN_MESSAGE } from '../../src/consultation/contributionDelivery.js';
import { ownBotDelivery, webPersonaDelivery } from '../_helpers/contributionDelivery.js';
import type { ConsultationGrant } from '../../src/consultation/consultationStore.js';

const SALES_CHAT = 'teams:19:sales@thread.v2';
const salesReaders = readersOf(['u-sales-1', 'u-sales-2']);
const salesLabel: DiscretionLabel = { kind: 'context', key: SALES_CHAT, readers: salesReaders };
const hrMemory: DiscretionLabel = { kind: 'context', key: 'teams:19:hr@thread.v2', readers: readersOf(['u-hr']) };

interface Seen {
  allowed: string[];
  memoryAccess: string;
  input: ChatTurnInput;
  initialLabels: LabelSet | undefined;
  readers: Readers | undefined;
  /** The audience floor B's run sees (the asking turn's, carried by the broker). */
  audienceFloor: unknown;
}

/** A colleague whose run reports `labels` (per attempt) and answers `text`. */
function colleague(opts: {
  id: string;
  slug: string;
  name?: string;
  plugins?: string[];
  archetype?: string;
  labels?: (attempt: number, memoryAccess: string) => DiscretionLabel[];
  answer?: (attempt: number) => string;
  fail?: boolean;
  seen?: Seen[];
  /** Fields of B's answer besides its text (a guard's notice). */
  extra?: Partial<SemanticAnswer>;
  /** Whether B's turn ran with a privacy shield (default true). */
  shielded?: boolean;
  /** Whether B's shield vouched that its wording holds no surrogate (default true). */
  surrogateFree?: boolean;
}): ConsultRegistryEntry {
  let attempt = 0;
  return {
    agent: {
      id: opts.id,
      slug: opts.slug,
      name: opts.name ?? opts.slug,
      ...(opts.archetype ? { archetype: opts.archetype } : {}),
      identityLanguage: 'en',
    },
    plugins: (opts.plugins ?? []).map((pluginId) => ({ pluginId, enabled: true })),
    built: {
      bundle: {
        agent: {
          async chat(input: ChatTurnInput): Promise<SemanticAnswer> {
            attempt += 1;
            const scope = currentConsultation();
            assert.ok(scope, 'the colleague runs inside a consultation scope');
            opts.seen?.push({
              allowed: [...scope.allowedPluginIds].sort(),
              memoryAccess: scope.memoryAccess,
              input,
              initialLabels: scope.initialLabels,
              readers: scope.readers,
              audienceFloor: turnContext.current()?.audienceFloor,
            });
            if (opts.fail) throw new Error('model down');
            scope.result.labels = unionLabels([salesLabel], opts.labels?.(attempt, scope.memoryAccess) ?? []);
            scope.result.wireAnswer = 'masked «PERSON_1» view';
            scope.result.wireSurrogateFree = opts.surrogateFree ?? true;
            scope.result.shielded = opts.shielded ?? true;
            return { text: opts.answer?.(attempt) ?? `answer ${String(attempt)}`, ...opts.extra } as SemanticAnswer;
          },
        },
      },
    },
  };
}

function grant(over: Partial<ConsultationGrant> = {}): ConsultationGrant {
  return {
    fromAgentId: 'a',
    toAgentId: 'b',
    channelScope: null,
    allowedCapabilities: [],
    memoryAccess: 'none',
    disclosure: {},
    maxCallsPerTurn: 2,
    maxCallsPerDay: 50,
    createdBy: 'op',
    createdAt: new Date(),
    updatedBy: null,
    updatedAt: new Date(),
    ...over,
  };
}

function fakeStore(state: {
  switches?: Record<string, { consultable: boolean; mayConsult: boolean }>;
  grant?: ConsultationGrant | undefined;
  today?: number;
}) {
  const calls: Array<{ id: string; status?: string; outcome?: string }> = [];
  const store: ConsultationBrokerStore = {
    getSwitches: async (id) => state.switches?.[id] ?? { consultable: true, mayConsult: true },
    getGrant: async () => state.grant,
    startCall: async (c) => {
      if ((state.today ?? 0) >= c.maxCallsPerDay) return false;
      calls.push({ id: c.id });
      return true;
    },
    finishCall: async (id, r) => {
      const call = calls.find((c) => c.id === id);
      if (call) Object.assign(call, { status: r.status, outcome: r.outcome });
    },
    listActivePairs: async () => [{ fromSlug: 'anna', toSlug: 'ben' }],
  };
  return { store, calls };
}

const A = (plugins: string[] = []) => colleague({ id: 'a', slug: 'anna', plugins });

function request(over: Partial<ConsultRequest> = {}): ConsultRequest {
  return {
    fromAgentSlug: 'anna',
    fromTurnId: 'turn-1',
    toAgentSlug: 'ben',
    request: 'What do you think?',
    callsThisTurn: 0,
    sequence: 1,
    origin: { channelType: 'teams', scope: { kind: 'conversation', conversationId: '19:sales@thread.v2' } },
    labels: unionLabels([salesLabel]),
    contextKey: SALES_CHAT,
    readers: salesReaders,
    ...over,
  };
}

/** Run inside a turn that has (or lacks) an active audience floor. */
function inTurn<T>(fn: () => Promise<T>, floor = true): Promise<T> {
  return turnContext.run(
    {
      turnId: 'turn-1',
      turnDate: '2026-11-20',
      ...(floor ? { audienceFloor: async () => ({ capabilities: new Set<string>() }) as never } : {}),
    },
    fn,
  );
}

describe('consultation broker', () => {
  it('criterion 4: no grant, revoked grant, no audience floor and exhausted budgets are refused', async () => {
    const state: { grant: ConsultationGrant | undefined; today?: number } = { grant: undefined };
    const { store } = fakeStore(state);
    const registry = new Map([
      ['anna', A()],
      ['ben', colleague({ id: 'b', slug: 'ben' })],
    ]);
    const broker = createConsultationBroker({ getDelivery: webPersonaDelivery, store, getRegistry: () => registry });

    const noGrant = await inTurn(() => broker.consult(request()));
    assert.equal(noGrant.kind === 'refused' && noGrant.reason, 'no_grant');

    state.grant = grant();
    const ok = await inTurn(() => broker.consult(request()));
    assert.equal(ok.kind, 'answered');

    // Revoked → refused on the very next call (fresh read, no cache).
    state.grant = undefined;
    const revoked = await inTurn(() => broker.consult(request()));
    assert.equal(revoked.kind === 'refused' && revoked.reason, 'no_grant');

    state.grant = grant();
    const noFloor = await inTurn(() => broker.consult(request()), false);
    assert.equal(noFloor.kind === 'refused' && noFloor.reason, 'no_audience_floor');

    const turnBudget = await inTurn(() => broker.consult(request({ callsThisTurn: 2 })));
    assert.equal(turnBudget.kind === 'refused' && turnBudget.reason, 'turn_budget');

    state.today = 50;
    const dayBudget = await inTurn(() => broker.consult(request()));
    assert.equal(dayBudget.kind === 'refused' && dayBudget.reason, 'day_budget');
  });

  it('criterion 13: switches off are refused, facilitators are out, channel scope holds', async () => {
    const switches = {
      a: { consultable: false, mayConsult: false },
      b: { consultable: true, mayConsult: false },
    };
    const { store } = fakeStore({ switches, grant: grant() });
    const registry = new Map([
      ['anna', A()],
      ['ben', colleague({ id: 'b', slug: 'ben' })],
      ['fac', colleague({ id: 'f', slug: 'fac', archetype: 'facilitator' })],
    ]);
    const broker = createConsultationBroker({ getDelivery: webPersonaDelivery, store, getRegistry: () => registry });
    const r1 = await inTurn(() => broker.consult(request()));
    assert.equal(r1.kind === 'refused' && r1.reason, 'may_not_consult');
    switches.a.mayConsult = true;
    switches.b.consultable = false;
    const r2 = await inTurn(() => broker.consult(request()));
    assert.equal(r2.kind === 'refused' && r2.reason, 'not_consultable');
    switches.b.consultable = true;
    const r3 = await inTurn(() => broker.consult(request({ toAgentSlug: 'fac' })));
    assert.equal(r3.kind === 'refused' && r3.reason, 'archetype');
    // ADR-0382 — that a colleague is a facilitator is not told.
    assert.equal(r3.kind === 'refused' && r3.message, COLLEAGUE_HIDDEN_MESSAGE);

    const scoped = createConsultationBroker({
      getDelivery: webPersonaDelivery,
      store: fakeStore({ grant: grant({ channelScope: ['slack'] }) }).store,
      getRegistry: () => registry,
    });
    const r4 = await inTurn(() => scoped.consult(request()));
    assert.equal(r4.kind === 'refused' && r4.reason, 'channel_not_granted');
  });

  it('the colleague runs under the asking turn\'s audience floor, also without memory access', async () => {
    const seen: Seen[] = [];
    const registry = new Map([
      ['anna', A(['@idaria/crm'])],
      ['ben', colleague({ id: 'b', slug: 'ben', plugins: ['@idaria/crm'], seen })],
    ]);
    const g = grant({ allowedCapabilities: ['@idaria/crm'], memoryAccess: 'none' });
    const broker = createConsultationBroker({ getDelivery: webPersonaDelivery, store: fakeStore({ grant: g }).store, getRegistry: () => registry });
    const askersFloor = async () => ({ capabilities: new Set<string>() }) as never;
    const out = await turnContext.run({ turnId: 'turn-1', turnDate: '2026-11-20', audienceFloor: askersFloor }, () =>
      broker.consult(request({ userId: 'u-sales-1' })),
    );
    assert.equal(out.kind, 'answered');
    // The orchestrator bounds a consultation run by exactly this provider
    // (`audienceFloorFor`); without it B's one-reader room had no owner.
    assert.equal(seen[0]!.audienceFloor, askersFloor);
    assert.equal(seen[0]!.input.userId, undefined);
  });

  it('criterion 13: the colleague runs with grant ∩ its grants ∩ the asker\'s grants, no session, no memory', async () => {
    const seen: Seen[] = [];
    const registry = new Map([
      ['anna', A(['@idaria/crm', '@idaria/web-search'])],
      ['ben', colleague({ id: 'b', slug: 'ben', plugins: ['@idaria/crm', '@idaria/odoo-hr', '@idaria/web-search'], seen })],
    ]);
    const g = grant({ allowedCapabilities: ['@idaria/odoo-hr', '@idaria/crm'] });
    assert.deepEqual([...consultationEnvelope(g, registry.get('anna')!, registry.get('ben')!)], ['@idaria/crm']);
    const broker = createConsultationBroker({ getDelivery: webPersonaDelivery, store: fakeStore({ grant: g }).store, getRegistry: () => registry });
    const out = await inTurn(() => broker.consult(request({ userId: 'u-sales-1' })));
    assert.equal(out.kind, 'answered');
    assert.deepEqual(seen[0]!.allowed, ['@idaria/crm']);
    assert.equal(seen[0]!.memoryAccess, 'none');
    // No session scope: nothing of B's run is logged, ingested or promoted;
    // no user id without `discreet` memory (recall needs it).
    assert.equal(seen[0]!.input.sessionScope, undefined);
    assert.equal(seen[0]!.input.userId, undefined);
    assert.equal(seen[0]!.input.origin?.channelType, 'teams');
    // B's answer goes to the person, not to A: B must not address A by name.
    const framed = seen[0]!.input.userMessage;
    assert.match(framed, /read by that person, not by /);
    assert.match(framed, /address the person who asked, never /);
    assert.doesNotMatch(framed, /Write to them directly/);
  });

  it('criterion 13: inside the run the HR system and memory are refused to the colleague', async () => {
    const { runAsConsultation } = await import('@idaria/orchestrator');
    const scope = {
      agentSlug: 'ben',
      fromAgentSlug: 'anna',
      fromTurnId: 't',
      callId: 'c',
      allowedPluginIds: new Set(['@idaria/crm']),
      memoryAccess: 'none' as const,
      readers: salesReaders,
      result: {},
    };
    runAsConsultation(scope, () => {
      assert.equal(consultationAllowsTool('ben', 'odoo_hr_read', '@idaria/odoo-hr'), false);
      assert.equal(consultationAllowsTool('ben', 'crm_search', '@idaria/crm'), true);
      assert.equal(consultationAllowsTool('ben', 'memory', undefined), false);
      assert.equal(consultationAllowsTool('ben', 'query_knowledge_graph', undefined), false);
      assert.equal(consultationAllowsTool('ben', 'consult', undefined), false);
      assert.equal(consultationAllowsTool('ben', 'book_meeting', undefined), false);
      assert.equal(consultationAllowsTool('ben', 'v4_filter', undefined), true);
      // Another agent's tools (A's own loop) are not narrowed by B's scope.
      assert.equal(consultationAllowsTool('anna', 'odoo_hr_read', '@idaria/odoo-hr'), true);
    });
    runAsConsultation({ ...scope, memoryAccess: 'discreet' }, () => {
      assert.equal(consultationAllowsTool('ben', 'query_knowledge_graph', undefined), true);
      assert.equal(consultationAllowsTool('ben', 'memory', undefined), false);
    });
  });

  it('criterion 4: two consultations get distinct ids; a failed run is shown as failed', async () => {
    const { store, calls } = fakeStore({ grant: grant() });
    const registry = new Map([
      ['anna', A()],
      ['ben', colleague({ id: 'b', slug: 'ben', name: 'Ben' })],
      ['bad', colleague({ id: 'x', slug: 'bad', name: 'Bad', fail: true })],
    ]);
    const broker = createConsultationBroker({ getDelivery: webPersonaDelivery, store, getRegistry: () => registry });
    const first = await inTurn(() => broker.consult(request()));
    const second = await inTurn(() => broker.consult(request({ callsThisTurn: 1, sequence: 2 })));
    assert.ok(first.kind === 'answered' && second.kind === 'answered');
    assert.notEqual(first.contribution.id, second.contribution.id);
    assert.equal(first.contribution.speaker.slug, 'ben');
    assert.equal(first.contribution.speaker.displayName, 'Ben');

    const failed = await inTurn(() => broker.consult(request({ toAgentSlug: 'bad' })));
    assert.ok(failed.kind === 'answered');
    assert.equal(failed.contribution.status, 'failed');
    assert.equal(failed.contribution.text, 'Bad could not answer right now.');
    assert.equal(calls.at(-1)?.status, 'failed');
  });

  it('criterion 4: a colleague that does not answer in time is shown as failed', async () => {
    const slow: ConsultRegistryEntry = {
      ...colleague({ id: 'b', slug: 'ben', name: 'Ben' }),
      built: { bundle: { agent: { chat: () => new Promise<SemanticAnswer>(() => undefined) } } },
    };
    const broker = createConsultationBroker({
      getDelivery: webPersonaDelivery,
      store: fakeStore({ grant: grant() }).store,
      getRegistry: () => new Map([['anna', A()], ['ben', slow]]),
      timeoutMs: 20,
    });
    // The broker's timer is unref'd (it must not keep a process alive) and the
    // colleague's promise never settles, so nothing else holds the event loop
    // open until the timeout fires: hold it here.
    const keepAlive = setInterval(() => undefined, 1_000);
    try {
      const out = await inTurn(() => broker.consult(request()));
      assert.ok(out.kind === 'answered');
      assert.equal(out.contribution.status, 'failed');
    } finally {
      clearInterval(keepAlive);
    }
  });

  it('criterion 16: HR knowledge never reaches the sales chat; with `existence` only that Ben can help', async () => {
    // B (discreet memory) recalled an entry owned by HR only.
    const hrRecall = (_attempt: number, memoryAccess: string) => (memoryAccess === 'discreet' ? [hrMemory] : []);
    const leak = 'P is leaving the company';
    const answer = (attempt: number) => (attempt === 1 ? leak : 'I have nothing on that.');
    const registry = () =>
      new Map([
        ['anna', A()],
        ['ben', colleague({ id: 'b', slug: 'ben', name: 'Ben', labels: hrRecall, answer })],
      ]);
    // Default disclosure: `none` → regenerated without memory; nothing of it.
    const none = createConsultationBroker({
      getDelivery: webPersonaDelivery,
      store: fakeStore({ grant: grant({ memoryAccess: 'discreet' }) }).store,
      getRegistry: registry,
    });
    const quiet = await inTurn(() => none.consult(request()));
    assert.ok(quiet.kind === 'answered');
    assert.equal(quiet.contribution.status, 'delivered');
    assert.equal(quiet.contribution.text, 'I have nothing on that.');
    assert.ok(!quiet.contribution.text.includes('leaving'));
    // Nothing of the HR context joins A's turn.
    assert.ok(!quiet.labels.labels.some((l) => l.kind === 'context' && l.key === hrMemory.key));

    const existence = createConsultationBroker({
      getDelivery: webPersonaDelivery,
      store: fakeStore({ grant: grant({ memoryAccess: 'discreet', disclosure: { context: 'existence' } }) }).store,
      getRegistry: registry,
    });
    const hint = await inTurn(() => existence.consult(request()));
    assert.ok(hint.kind === 'answered');
    assert.equal(hint.contribution.text, 'I can help with this, but not here. Best ask me directly.');
    assert.ok(!hint.labels.labels.some((l) => l.kind === 'context' && l.key === hrMemory.key));
  });

  it('criterion 38: withheld at `none` and non-existent look the same', async () => {
    const neutral = 'I have nothing on that.';
    const withheld = createConsultationBroker({
      getDelivery: webPersonaDelivery,
      store: fakeStore({ grant: grant({ memoryAccess: 'discreet' }) }).store,
      getRegistry: () =>
        new Map([
          ['anna', A()],
          [
            'ben',
            colleague({
              id: 'b',
              slug: 'ben',
              labels: (_a, m) => (m === 'discreet' ? [hrMemory] : []),
              answer: (a) => (a === 1 ? 'secret' : neutral),
            }),
          ],
        ]),
    });
    const absent = createConsultationBroker({
      getDelivery: webPersonaDelivery,
      store: fakeStore({ grant: grant({ memoryAccess: 'discreet' }) }).store,
      getRegistry: () =>
        new Map([
          ['anna', A()],
          ['ben', colleague({ id: 'b', slug: 'ben', answer: () => neutral })],
        ]),
    });
    const a = await inTurn(() => withheld.consult(request()));
    const b = await inTurn(() => absent.consult(request()));
    assert.ok(a.kind === 'answered' && b.kind === 'answered');
    assert.deepEqual(
      { text: a.contribution.text, status: a.contribution.status },
      { text: b.contribution.text, status: b.contribution.status },
    );
  });

  it('a contribution A could read itself is delivered in full, the `redacted` level delivers the masked view', async () => {
    const crm: DiscretionLabel = { kind: 'source', system: '@idaria/crm', restricted: false };
    const registry = new Map([
      ['anna', A(['@idaria/crm'])],
      ['ben', colleague({ id: 'b', slug: 'ben', plugins: ['@idaria/crm'], labels: () => [crm], answer: () => 'Real Name' })],
    ]);
    const full = createConsultationBroker({
      getDelivery: webPersonaDelivery,
      store: fakeStore({ grant: grant({ allowedCapabilities: ['@idaria/crm'] }) }).store,
      getRegistry: () => registry,
    });
    const out = await inTurn(() => full.consult(request()));
    assert.ok(out.kind === 'answered');
    assert.equal(out.contribution.text, 'Real Name');
    const labels: LabelSet = out.labels;
    assert.ok(labels.labels.some((l) => l.kind === 'source' && l.system === '@idaria/crm'));

    const memoryKnowledge: DiscretionLabel = { kind: 'context', key: 'members:abc', readers: salesReaders };
    const redacted = createConsultationBroker({
      getDelivery: webPersonaDelivery,
      store: fakeStore({ grant: grant({ memoryAccess: 'discreet', disclosure: { context: 'redacted' } }) }).store,
      getRegistry: () =>
        new Map([
          ['anna', A()],
          ['ben', colleague({ id: 'b', slug: 'ben', labels: () => [memoryKnowledge], answer: () => 'Real Name' })],
        ]),
    });
    const masked = await inTurn(() => redacted.consult(request()));
    assert.ok(masked.kind === 'answered');
    assert.equal(masked.contribution.text, 'masked «PERSON_1» view');
  });

  it('criterion 17: A\'s labels go with the request; B may receive them only when its grants cover them', async () => {
    const hrSource: DiscretionLabel = { kind: 'source', system: '@idaria/odoo-hr', restricted: true };
    const askerLabels = unionLabels([salesLabel, hrSource]);
    const seen: Seen[] = [];
    const audits: string[][] = [];
    const without = createConsultationBroker({
      getDelivery: webPersonaDelivery,
      store: fakeStore({ grant: grant() }).store,
      getRegistry: () =>
        new Map([
          ['anna', A(['@idaria/odoo-hr'])],
          ['ben', colleague({ id: 'b', slug: 'ben', plugins: ['@idaria/crm'], seen })],
        ]),
      audit: (e) => audits.push([...e.violations]),
    });
    const refused = await inTurn(() => without.consult(request({ labels: askerLabels })));
    assert.equal(refused.kind === 'refused' && refused.reason, 'discretion');
    assert.equal(seen.length, 0, 'B never ran');
    assert.deepEqual(audits[0], ['source:@idaria/odoo-hr:agent_lacks_grant']);

    const withGrant = createConsultationBroker({
      getDelivery: webPersonaDelivery,
      store: fakeStore({ grant: grant() }).store,
      getRegistry: () =>
        new Map([
          ['anna', A(['@idaria/odoo-hr'])],
          ['ben', colleague({ id: 'b', slug: 'ben', plugins: ['@idaria/odoo-hr'], seen })],
        ]),
    });
    const out = await inTurn(() => withGrant.consult(request({ labels: askerLabels })));
    assert.equal(out.kind, 'answered');
    // B's turn starts with what A had read: its own egress checks see it.
    assert.ok(seen[0]!.initialLabels?.labels.some((l) => l.kind === 'source' && l.system === '@idaria/odoo-hr'));
    // B answers into A's room: its conversation label carries A's readers,
    // never an `unknown` of its own that would stick to A's conversation.
    assert.deepEqual(seen[0]!.readers, salesReaders);
  });

  it('depth 1: no consultation starts inside a consultation run', async () => {
    const { runAsConsultation } = await import('@idaria/orchestrator');
    const broker = createConsultationBroker({
      getDelivery: webPersonaDelivery,
      store: fakeStore({ grant: grant() }).store,
      getRegistry: () => new Map([['anna', A()], ['ben', colleague({ id: 'b', slug: 'ben' })]]),
    });
    const scope = {
      agentSlug: 'carl',
      fromAgentSlug: 'dora',
      fromTurnId: 't',
      callId: 'c',
      allowedPluginIds: new Set<string>(),
      memoryAccess: 'none' as const,
      readers: salesReaders,
      result: {},
    };
    const out = await inTurn(() => runAsConsultation(scope, () => broker.consult(request())));
    assert.equal(out.kind === 'refused' && out.reason, 'depth');
  });

  it('a colleague past its deadline gets no tool any more', async () => {
    let captured: ReturnType<typeof currentConsultation>;
    const slow: ConsultRegistryEntry = {
      ...colleague({ id: 'b', slug: 'ben' }),
      built: {
        bundle: {
          agent: {
            chat: () => {
              captured = currentConsultation();
              return new Promise<SemanticAnswer>(() => undefined);
            },
          },
        },
      },
    };
    const broker = createConsultationBroker({
      getDelivery: webPersonaDelivery,
      store: fakeStore({ grant: grant({ allowedCapabilities: ['@idaria/crm'] }) }).store,
      getRegistry: () => new Map([['anna', A(['@idaria/crm'])], ['ben', { ...slow, plugins: [{ pluginId: '@idaria/crm', enabled: true }] }]]),
      timeoutMs: 20,
    });
    const keepAlive = setInterval(() => undefined, 1_000);
    try {
      await inTurn(() => broker.consult(request()));
    } finally {
      clearInterval(keepAlive);
    }
    const { runAsConsultation } = await import('@idaria/orchestrator');
    assert.ok(captured);
    assert.equal(captured.result.expired, true);
    runAsConsultation(captured, () => {
      assert.equal(consultationAllowsTool('ben', 'crm_search', '@idaria/crm'), false);
    });
  });

  it('`none` regenerates without memory and without tools, so no write runs twice', async () => {
    const seen: Seen[] = [];
    const broker = createConsultationBroker({
      getDelivery: webPersonaDelivery,
      store: fakeStore({ grant: grant({ memoryAccess: 'discreet', allowedCapabilities: ['@idaria/crm'] }) }).store,
      getRegistry: () =>
        new Map([
          ['anna', A(['@idaria/crm'])],
          [
            'ben',
            colleague({
              id: 'b',
              slug: 'ben',
              plugins: ['@idaria/crm'],
              labels: (_a, m) => (m === 'discreet' ? [hrMemory] : []),
              seen,
            }),
          ],
        ]),
    });
    await inTurn(() => broker.consult(request()));
    assert.equal(seen.length, 2);
    assert.deepEqual(seen[0]!.allowed, ['@idaria/crm']);
    assert.deepEqual(seen[1]!.allowed, []);
    assert.equal(seen[1]!.memoryAccess, 'none');
  });

  it('`redacted` without a shielded run is only existence, never the full text', async () => {
    const memoryKnowledge: DiscretionLabel = { kind: 'context', key: 'members:abc', readers: salesReaders };
    const broker = createConsultationBroker({
      getDelivery: webPersonaDelivery,
      store: fakeStore({ grant: grant({ memoryAccess: 'discreet', disclosure: { context: 'redacted' } }) }).store,
      getRegistry: () =>
        new Map([
          ['anna', A()],
          [
            'ben',
            colleague({
              id: 'b',
              slug: 'ben',
              name: 'Ben',
              labels: () => [memoryKnowledge],
              answer: () => 'Real Name',
              shielded: false,
            }),
          ],
        ]),
    });
    const out = await inTurn(() => broker.consult(request()));
    assert.ok(out.kind === 'answered');
    assert.equal(out.contribution.text, 'I can help with this, but not here. Best ask me directly.');
  });

  it('ADR-0379: a colleague that is not connected is refused before it runs, with the reason', async () => {
    const asked: unknown[] = [];
    const { store, calls } = fakeStore({ grant: grant() });
    const seen: Seen[] = [];
    const registry = new Map([
      ['anna', A()],
      ['ben', colleague({ id: 'b', slug: 'ben', name: 'Ben', seen })],
    ]);
    const broker = createConsultationBroker({
      getDelivery: () => ({
        ...webPersonaDelivery(),
        connect: async () => ({ connected: false, cause: 'direct_conversation' }),
      }),
      isAvailableTo: (agentId, sender) => {
        asked.push([agentId, sender]);
        return sender.principal === 'user:anna@example.com';
      },
      store,
      getRegistry: () => registry,
    });
    const out = await inTurn(() =>
      runAsRoutedSender({ channelType: 'teams', principal: 'user:anna@example.com' }, () => broker.consult(request())),
    );
    assert.ok(out.kind === 'refused');
    assert.equal(out.reason, 'not_connected');
    assert.match(out.message, /Ben is not connected to this conversation: this is a one-to-one chat/);
    assert.deepEqual(asked, [['b', { channelType: 'teams', principal: 'user:anna@example.com' }]]);

    // Not available to the person, or nobody known to ask: no name, no way out.
    const hidden = [
      await inTurn(() =>
        runAsRoutedSender({ channelType: 'teams', principal: 'user:other@example.com' }, () => broker.consult(request())),
      ),
      await inTurn(() => broker.consult(request())),
    ];
    // ADR-0382 — the person B is not available to is refused before anything
    // about B is looked up; with nobody known to ask, the grant decides.
    assert.deepEqual(
      hidden.map((refusal) => refusal.kind === 'refused' && refusal.reason),
      ['not_available', 'not_connected'],
    );
    for (const refusal of hidden) {
      assert.ok(refusal.kind === 'refused');
      assert.doesNotMatch(refusal.message, /ben|one-to-one|group|directly/i);
      assert.match(refusal.message, /Ich kann hier keinen Kollegen dazu fragen\./);
    }
    assert.equal(seen.length, 0, 'the colleague never ran');
    assert.equal(calls.length, 0, 'and no call was counted');

    // Not wired (boot): nowhere connected.
    const unwired = createConsultationBroker({ getDelivery: () => undefined, store, getRegistry: () => registry });
    const early = await inTurn(() => unwired.consult(request()));
    assert.equal(early.kind === 'refused' && early.reason, 'not_connected');
  });

  it('ADR-0379: every refusal about B\'s configuration names B only to a person B is available to', async () => {
    const registry = new Map([['anna', A()], ['ben', colleague({ id: 'b', slug: 'ben' })]]);
    const cases = [
      ['not_consultable', fakeStore({ grant: grant(), switches: { b: { consultable: false, mayConsult: false } } })],
      ['no_grant', fakeStore({ grant: undefined })],
      ['channel_not_granted', fakeStore({ grant: grant({ channelScope: ['slack'] }) })],
    ] as const;
    for (const [reason, { store }] of cases) {
      const broker = createConsultationBroker({
        getDelivery: webPersonaDelivery,
        store,
        getRegistry: () => registry,
        isAvailableTo: (_id, sender) => sender.principal === 'user:anna@example.com',
      });
      const ask = (principal: string) =>
        inTurn(() => runAsRoutedSender({ channelType: 'teams', principal }, () => broker.consult(request())));
      const told = await ask('user:anna@example.com');
      const hidden = await ask('user:other@example.com');
      assert.ok(told.kind === 'refused' && hidden.kind === 'refused');
      assert.deepEqual([told.reason, hidden.reason], [reason, 'not_available']);
      assert.match(told.message, /\bben\b/);
      assert.doesNotMatch(hidden.message, /\bben\b/i);
    }
  });

  it('ADR-0379: with its own bot the colleague posts its answer itself', async () => {
    const { store, calls } = fakeStore({ grant: grant() });
    const { delivery, posted } = ownBotDelivery();
    const broker = createConsultationBroker({
      getDelivery: () => delivery,
      store,
      getRegistry: () => new Map([['anna', A()], ['ben', colleague({ id: 'b', slug: 'ben', answer: () => 'Yes.' })]]),
    });
    const out = await inTurn(() => broker.consult(request()));
    assert.ok(out.kind === 'answered');
    assert.equal(out.via, 'own_message');
    assert.deepEqual(posted, [{ slug: 'ben', channelKey: '28:ben', conversationId: '19:sales@thread.v2', text: 'Yes.' }]);
    assert.deepEqual(calls.map((c) => c.status), ['delivered']);
  });

  it('ADR-0379: a post that does not arrive gives A neither the words nor their labels', async () => {
    const crm: DiscretionLabel = { kind: 'source', system: '@idaria/crm', restricted: false };
    const { store, calls } = fakeStore({ grant: grant({ allowedCapabilities: ['@idaria/crm'] }) });
    const broker = createConsultationBroker({
      getDelivery: () => ownBotDelivery({ outcome: 'failed' }).delivery,
      store,
      getRegistry: () =>
        new Map([
          ['anna', A(['@idaria/crm'])],
          ['ben', colleague({ id: 'b', slug: 'ben', plugins: ['@idaria/crm'], labels: () => [crm], answer: () => 'Real Name' })],
        ]),
    });
    const out = await inTurn(() => broker.consult(request()));
    assert.ok(out.kind === 'answered');
    assert.equal(out.via, 'answer', 'the person sees the failure with A\'s answer');
    assert.deepEqual([out.contribution.status, out.contribution.text], ['failed', 'ben could not answer right now.']);
    assert.ok(!out.labels.labels.some((l) => l.kind === 'source'));
    assert.deepEqual(calls.map((c) => [c.status, c.outcome]), [['failed', 'undelivered']]);
  });

  it('ADR-0379: a post that arrives only in part is named as such, and A gets no words', async () => {
    const { store, calls } = fakeStore({ grant: grant() });
    const broker = createConsultationBroker({
      getDelivery: () => ownBotDelivery({ outcome: 'partial' }).delivery,
      store,
      getRegistry: () => new Map([['anna', A()], ['ben', colleague({ id: 'b', slug: 'ben', answer: () => 'long' })]]),
    });
    const out = await inTurn(() => broker.consult(request()));
    assert.ok(out.kind === 'answered');
    assert.deepEqual(
      [out.via, out.contribution.status, out.contribution.text],
      ['answer', 'failed', 'The answer of ben arrived only in part.'],
    );
    assert.deepEqual(calls.map((c) => c.outcome), ['undelivered_part']);
  });

  it('ADR-0379: what B\'s guard or verifier refused is never posted as B\'s words', async () => {
    const memoryKnowledge: DiscretionLabel = { kind: 'context', key: 'members:abc', readers: salesReaders };
    const refusals: Partial<SemanticAnswer>[] = [
      { speaker: { kind: 'system' } },
      { answerSource: 'verifier-blocked', answerIsError: true },
    ];
    for (const extra of refusals) {
      for (const level of ['full', 'redacted'] as const) {
        const { delivery, posted } = ownBotDelivery();
        const broker = createConsultationBroker({
          getDelivery: () => delivery,
          store: fakeStore({ grant: grant({ memoryAccess: 'discreet', disclosure: { context: level } }) }).store,
          getRegistry: () =>
            new Map([
              ['anna', A()],
              ['ben', colleague({ id: 'b', slug: 'ben', labels: () => [memoryKnowledge], answer: () => 'notice', extra })],
            ]),
        });
        const out = await inTurn(() => broker.consult(request()));
        assert.equal(out.kind === 'answered' && out.contribution.status, 'failed');
        assert.deepEqual(posted.map((p) => p.text), ['I could not answer right now.'], level);
      }
    }
  });

  it('ADR-0379: a colleague that fails says so through its own bot', async () => {
    const { delivery, posted } = ownBotDelivery();
    const broker = createConsultationBroker({
      getDelivery: () => delivery,
      store: fakeStore({ grant: grant() }).store,
      getRegistry: () => new Map([['anna', A()], ['ben', colleague({ id: 'b', slug: 'ben', fail: true })]]),
    });
    const out = await inTurn(() => broker.consult(request()));
    assert.ok(out.kind === 'answered');
    assert.equal(out.contribution.status, 'failed');
    assert.deepEqual(posted.map((p) => p.text), ['I could not answer right now.']);
  });

  it('criterion 4: the day budget is taken atomically with the ledger entry', async () => {
    const broker = createConsultationBroker({
      getDelivery: webPersonaDelivery,
      store: fakeStore({ grant: grant({ maxCallsPerDay: 3 }), today: 3 }).store,
      getRegistry: () => new Map([['anna', A()], ['ben', colleague({ id: 'b', slug: 'ben' })]]),
    });
    const out = await inTurn(() => broker.consult(request()));
    assert.equal(out.kind === 'refused' && out.reason, 'day_budget');
  });

  it('offers only colleagues of active pairs, from a background-refreshed snapshot', async () => {
    const registry = new Map([
      ['anna', A()],
      ['ben', colleague({ id: 'b', slug: 'ben', name: 'Ben' })],
    ]);
    const broker = createConsultationBroker({ getDelivery: webPersonaDelivery, store: fakeStore({ grant: grant() }).store, getRegistry: () => registry });
    assert.deepEqual(broker.targetsFor('anna'), []);
    await broker.refresh();
    assert.deepEqual(broker.targetsFor('anna'), [{ slug: 'ben', displayName: 'Ben' }]);
    assert.deepEqual(broker.targetsFor('ben'), []);
  });
});

describe('ADR-0382: a consultation offers and asks only colleagues available to the asker', () => {
  const ANNA_SENDER = { channelType: 'teams', principal: 'user:anna@example.com' } as const;
  const OTHER_SENDER = { channelType: 'teams', principal: 'user:other@example.com' } as const;

  function setup() {
    const seen: Seen[] = [];
    const { store, calls } = fakeStore({ grant: grant() });
    const registry = new Map([
      ['anna', A()],
      ['ben', colleague({ id: 'b', slug: 'ben', name: 'Ben', seen, answer: () => 'Yes.' })],
    ]);
    const broker = createConsultationBroker({
      getDelivery: webPersonaDelivery,
      store,
      getRegistry: () => registry,
      isAvailableTo: (agentId, sender) => agentId === 'b' && sender.principal === ANNA_SENDER.principal,
    });
    return { broker, seen, calls };
  }

  it('the list holds a colleague only for a sender it is available to, and all granted ones without a sender', async () => {
    const { broker } = setup();
    await broker.refresh();
    const ben = [{ slug: 'ben', displayName: 'Ben' }];
    assert.deepEqual(runAsRoutedSender(ANNA_SENDER, () => broker.targetsFor('anna')), ben);
    assert.deepEqual(runAsRoutedSender(OTHER_SENDER, () => broker.targetsFor('anna')), [], 'empty: consult is not offered');
    // Trigger, routine, API: nobody asks, the grant decides.
    assert.deepEqual(broker.targetsFor('anna'), ben);
  });

  it('a granted colleague the sender may not address is refused hidden and never runs', async () => {
    const { broker, seen, calls } = setup();
    const out = await inTurn(() => runAsRoutedSender(OTHER_SENDER, () => broker.consult(request())));
    assert.ok(out.kind === 'refused');
    assert.equal(out.reason, 'not_available');
    assert.equal(out.message, COLLEAGUE_HIDDEN_MESSAGE);
    assert.equal(seen.length, 0, 'the colleague never ran');
    assert.equal(calls.length, 0, 'and no call was counted');
  });

  it('the sender it is available to, and a turn without a sender, still consult it', async () => {
    const { broker, seen } = setup();
    const told = await inTurn(() => runAsRoutedSender(ANNA_SENDER, () => broker.consult(request())));
    const unrouted = await inTurn(() => broker.consult(request()));
    assert.equal(told.kind, 'answered');
    assert.equal(unrouted.kind, 'answered');
    assert.equal(seen.length, 2);
  });

  it('whether a colleague exists is not told: an unknown or disabled one gets the hidden text', async () => {
    const { store } = fakeStore({ grant: grant() });
    const registry = new Map([['anna', A()], ['off', { ...colleague({ id: 'o', slug: 'off' }), agent: { id: 'o', slug: 'off', name: 'off', status: 'disabled' } } as never]]);
    const broker = createConsultationBroker({ getDelivery: webPersonaDelivery, store, getRegistry: () => registry });
    for (const toAgentSlug of ['lisa', 'off']) {
      const out = await inTurn(() => broker.consult(request({ toAgentSlug })));
      assert.ok(out.kind === 'refused');
      assert.equal(out.reason, 'unknown_agent');
      assert.equal(out.message, COLLEAGUE_HIDDEN_MESSAGE);
      assert.doesNotMatch(out.message, new RegExp(toAgentSlug));
    }
  });
});

describe('ADR-0387: the team assignment is the permission, and the member answers with its own rights', () => {
  const PERSON = { channelType: 'teams', principal: 'user:anna@example.com' } as const;
  const PERSONAL_ORIGIN = { channelType: 'teams', scope: { kind: 'personal', userId: 'aad-anna' } } as ConsultRequest['origin'];
  const STRANGER = { channelType: 'teams', principal: 'user:other@example.com' } as const;
  const LEDGER = '@idaria/agent-odoo-accounting';
  const ledgerRead: DiscretionLabel = { kind: 'source', system: LEDGER, restricted: true };
  const WIRE = 'masked «PERSON_1» view';
  const HR = '@idaria/agent-odoo-hr';
  const MEMORY = '@idaria/memory-postgres';
  const hrRead: DiscretionLabel = { kind: 'source', system: HR, restricted: true };
  /** What a `memory` call of the lead leaves on its turn: the plugin behind the base module. */
  const memoryRead: DiscretionLabel = { kind: 'source', system: MEMORY, restricted: false };
  const OFF = { consultable: false, mayConsult: false };
  type Sender = {
    readonly channelType: string;
    readonly principal?: string;
    readonly room?: { readonly conversationId?: string; readonly scopeId?: string };
  };

  /**
   * management (m) leads accounting (b), accounting leads the clerk (c).
   * Only accounting and the clerk hold the ledger; the lead holds nothing.
   * No switch is on and no grant row exists unless a test sets one. PERSON
   * may use management only; nobody may address accounting or the clerk.
   */
  function team(opts: {
    grant?: Partial<ConsultationGrant>;
    leadReads?: boolean;
    shielded?: boolean;
    surrogateFree?: boolean;
    lookup?: 'fails' | 'none';
    defaultSlug?: string;
    /** Who may use which agent. Default: PERSON the lead, nobody a member. */
    available?: (agentId: string, sender: Sender) => boolean;
    /** ADR-0389 — who was given which agent in which room. Default: nobody. */
    roomAccess?: (agentId: string, sender: Sender) => boolean;
  } = {}) {
    const seen: Seen[] = [];
    const asked: Array<[string, string]> = [];
    const leadOf = new Map([['b', 'm'], ['h', 'm'], ['c', 'b']]);
    const audits: Array<{ target: string | undefined; allowed: boolean; violations: readonly string[] }> = [];
    const member = (id: string, slug: string) =>
      colleague({
        id,
        slug,
        name: slug,
        plugins: [LEDGER],
        seen,
        labels: () => [ledgerRead],
        answer: () => '68 invoices are open.',
        ...(opts.shielded !== undefined ? { shielded: opts.shielded } : {}),
        ...(opts.surrogateFree !== undefined ? { surrogateFree: opts.surrogateFree } : {}),
      });
    const entries = new Map([
      ['management', colleague({ id: 'm', slug: 'management', name: 'Management', seen })],
      ['accounting', member('b', 'accounting')],
      ['clerk', member('c', 'clerk')],
      [
        'hr',
        colleague({ id: 'h', slug: 'hr', name: 'hr', plugins: [HR], seen, labels: () => [hrRead], answer: () => '12 people work here.' }),
      ],
    ]);
    const state = {
      grant: opts.grant ? grant(opts.grant) : undefined,
      switches: { m: OFF, b: OFF, c: OFF },
    };
    const { store, calls } = fakeStore(state);
    const broker = createConsultationBroker({
      getDelivery: webPersonaDelivery,
      store: { ...store, listActivePairs: async () => [] },
      getRegistry: () => ({
        get: (slug: string) => entries.get(slug),
        instanceDefaultSlug: () => opts.defaultSlug,
      }),
      isAvailableTo: opts.available ?? ((agentId, sender) => agentId === 'm' && sender.principal === PERSON.principal),
      ...(opts.roomAccess ? { hasRoomAccess: opts.roomAccess } : {}),
      baseModuleSystems: () => new Set([MEMORY]),
      audit: (entry) => audits.push({ target: entry.target, allowed: entry.allowed, violations: entry.violations ?? [] }),
      ...(opts.lookup === 'none'
        ? {}
        : {
            leadsMember: async (lead: string, memberId: string) => {
              asked.push([lead, memberId]);
              if (opts.lookup === 'fails') throw new Error('db down');
              return leadOf.get(memberId) === lead;
            },
            listLeadPairs: async () => [
              { lead: 'management', member: 'accounting' },
              { lead: 'management', member: 'hr' },
              { lead: 'accounting', member: 'clerk' },
            ],
          }),
      ...(opts.leadReads !== undefined ? { leadReadsMemberAnswer: opts.leadReads } : {}),
    });
    const inContext = <T,>(
      fn: () => Promise<T>,
      ctx: {
        sender?: Sender | null;
        unattended?: boolean;
        roster?: ReadonlyArray<{ email?: string; kind?: 'agent' }>;
        /** The origin of the turn that lists its tools; default: the person's own chat. null = none. */
        origin?: ConsultRequest['origin'] | null;
        /** What `teamRoomFor` answered before the turn listed its tools. */
        teamInRoom?: boolean;
      } = {},
    ): Promise<T> => {
      const sender = ctx.sender === undefined ? PERSON : ctx.sender;
      return turnContext.run(
        {
          turnId: 'turn-1',
          turnDate: '2026-12-04',
          audienceFloor: async () => ({ capabilities: new Set<string>() }) as never,
          ...(ctx.unattended ? { mcpUnattended: true } : {}),
          consultation: {
            ...(ctx.origin === null ? {} : { origin: ctx.origin ?? PERSONAL_ORIGIN }),
            ...(ctx.teamInRoom !== undefined ? { teamInRoom: ctx.teamInRoom } : {}),
            readableFrom: [],
            contributions: [],
            calls: 0,
            sequence: 0,
          } as never,
          ...(ctx.roster
            ? {
                chatParticipants: (async () =>
                  ctx.roster!.map((p, i) => ({
                    channelUserId: `u${String(i)}`,
                    aadObjectId: null,
                    displayName: `u${String(i)}`,
                    email: p.email ?? null,
                    userPrincipalName: null,
                    ...(p.kind ? { kind: p.kind } : {}),
                  }))) as never,
              }
            : {}),
        },
        () => (sender ? runAsRoutedSender(sender, fn) : fn()),
      );
    };
    const ask = (over: Partial<ConsultRequest> = {}, ctx: Parameters<typeof inContext>[1] = {}) =>
      inContext(() => broker.consult(request({ fromAgentSlug: 'management', toAgentSlug: 'accounting', ...over })), ctx);
    const offered = (slug: string, ctx: Parameters<typeof inContext>[1] = {}) =>
      inContext(async () => broker.targetsFor(slug).map((t) => t.slug), ctx);
    const teamRoom = (slug: string, origin: ConsultRequest['origin'], ctx: Parameters<typeof inContext>[1] = {}) =>
      inContext(() => broker.teamRoomFor!(slug, origin), ctx);
    return { ask, offered, teamRoom, broker, seen, asked, calls, leadOf, state, audits };
  }

  const DIRECT = { origin: PERSONAL_ORIGIN } as Partial<ConsultRequest>;
  const hasLedgerLabel = (labels: LabelSet) => labels.labels.some((l) => l.kind === 'source' && l.system === LEDGER);
  const refusedAs = (out: Awaited<ReturnType<ReturnType<typeof team>['ask']>>) => (out.kind === 'refused' ? out.reason : out.kind);

  it('a lead asks its member without a switch, without a grant row and without holding the system', async () => {
    const { ask, seen, asked, calls } = team();
    const out = await ask(DIRECT);
    assert.ok(out.kind === 'answered', refusedAs(out));
    assert.deepEqual(asked, [['m', 'b']]);
    assert.deepEqual(seen[0]!.allowed, [LEDGER], 'the member\'s own grants');
    assert.equal(out.contribution.status, 'delivered');
    assert.equal(out.contribution.text, '68 invoices are open.', 'the person gets the member\'s words');
    assert.deepEqual(out.modelView, { kind: 'readable', text: WIRE }, 'the lead\'s model gets the masked wording');
    assert.ok(hasLedgerLabel(out.labels), 'what the lead read joins its turn');
    // ADR-0387 item 9 — marked as read through the team: the lead holds no ledger.
    assert.deepEqual(
      out.labels.labels.filter((l) => l.kind === 'source'),
      [{ kind: 'source', system: LEDGER, restricted: true, viaTeam: true }],
    );
    // The default terms: no memory, and the call is in the ledger of both agents.
    assert.equal(seen[0]!.memoryAccess, 'none');
    assert.equal(seen[0]!.input.userId, undefined);
    assert.deepEqual(calls.map((c) => [c.status, c.outcome]), [['delivered', 'full']]);
  });

  it('the person reaches the member through the lead, although it may not address the member', async () => {
    const { ask } = team();
    const out = await ask(DIRECT);
    assert.equal(out.kind, 'answered', 'nobody is available for accounting, the lead\'s availability decides');
  });

  it('a person who may not use the lead gets no team: the member\'s own availability decides again', async () => {
    const hidden = team();
    const out = await hidden.ask(DIRECT, { sender: STRANGER });
    assert.ok(out.kind === 'refused');
    assert.equal(out.reason, 'not_available');
    assert.equal(out.message, COLLEAGUE_HIDDEN_MESSAGE);
    assert.deepEqual(hidden.asked, [], 'the team is not even looked up');
    assert.equal(hidden.seen.length, 0, 'the member never ran');

    // Even a stranger the member is available to needs switches and a grant.
    const open = team({ available: (agentId) => agentId === 'b' });
    assert.equal(refusedAs(await open.ask(DIRECT, { sender: STRANGER })), 'may_not_consult');
    assert.equal(open.seen.length, 0);
  });

  it('in a shared room everybody who reads along must be allowed to use the lead', async () => {
    const everyone = [{ email: 'Anna@Example.com' }, { email: 'bob@example.com' }, { kind: 'agent' as const }];
    const mixed = team();
    const refused = await mixed.ask({}, { roster: everyone });
    assert.equal(refusedAs(refused), 'not_available', 'bob may not use management');
    assert.equal(mixed.seen.length, 0);

    const both = team({
      available: (agentId, sender) => agentId === 'm' && ['user:anna@example.com', 'user:bob@example.com'].includes(sender.principal ?? ''),
    });
    const ok = await both.ask({}, { roster: everyone });
    assert.equal(ok.kind, 'answered', 'bots on the roster do not count');
    assert.deepEqual(both.seen[0]!.allowed, [LEDGER]);
  });

  it('a shared room without a roster, or with a person it cannot name, is no team unless the lead is open to everyone', async () => {
    const closed = team();
    assert.equal(refusedAs(await closed.ask()), 'not_available', 'no roster');
    assert.equal(refusedAs(await closed.ask({}, { roster: [] })), 'not_available', 'empty roster');
    assert.equal(refusedAs(await closed.ask({}, { roster: [{ email: 'anna@example.com' }, {}] })), 'not_available');
    assert.equal(closed.seen.length, 0);

    const open = team({ available: (agentId) => agentId === 'm' });
    const out = await open.ask({}, { roster: [{ email: 'anna@example.com' }, {}] });
    assert.equal(out.kind, 'answered');
  });

  it('review B6: a turn without an origin is one person\'s own on web and API only; from any other channel there is no team', async () => {
    const WEB_PERSON = { channelType: 'web', principal: PERSON.principal } as const;
    const API_PERSON = { channelType: 'api', principal: PERSON.principal } as const;
    const { ask, offered, seen } = team();
    // A Teams turn that lost its origin: nobody knows who reads along.
    assert.equal(refusedAs(await ask({ origin: undefined })), 'not_available');
    assert.equal(seen.length, 0);
    assert.deepEqual(await offered('management', { origin: null }), []);
    // Web chat and API have no rooms: one reader.
    assert.equal((await ask({ origin: undefined }, { sender: WEB_PERSON })).kind, 'answered');
    assert.equal((await ask({ origin: undefined }, { sender: API_PERSON })).kind, 'answered');
    assert.deepEqual(await offered('management', { origin: null, sender: WEB_PERSON }), ['accounting', 'hr']);
  });

  it('review: in a shared room the team is listed only when everybody there may use the lead', async () => {
    const SHARED = request().origin;
    const everyone = [{ email: 'anna@example.com' }, { email: 'bob@example.com' }, { kind: 'agent' as const }];
    const mixed = team();
    await mixed.broker.refresh();
    // What the orchestrator asks before the turn lists its tools.
    assert.equal(await mixed.teamRoom('management', SHARED, { roster: everyone }), false, 'bob may not use management');
    assert.equal(await mixed.teamRoom('management', SHARED), false, 'no roster');
    assert.equal(await mixed.teamRoom('management', PERSONAL_ORIGIN), true);
    assert.equal(await mixed.teamRoom('hr', SHARED, { roster: everyone }), false, 'leads nobody: the channel is not asked');
    // No answer, or a no: the room is told no member, by name or description.
    assert.deepEqual(await mixed.offered('management', { origin: SHARED }), []);
    assert.deepEqual(await mixed.offered('management', { origin: SHARED, teamInRoom: false }), []);
    assert.deepEqual(await mixed.offered('management', { origin: SHARED, teamInRoom: true }), ['accounting', 'hr']);

    const both = team({
      available: (agentId, sender) => agentId === 'm' && ['user:anna@example.com', 'user:bob@example.com'].includes(sender.principal ?? ''),
    });
    await both.broker.refresh();
    assert.equal(await both.teamRoom('management', SHARED, { roster: everyone }), true);
  });

  describe('ADR-0389 — room access counts in the room the turn was routed in', () => {
    const ROOM = { conversationId: 'room-1' } as const;
    const everyone = [{ email: 'anna@example.com' }, { email: 'bob@example.com' }, { kind: 'agent' as const }];
    /** Anna gave management to bob in room-1 (and to nobody anywhere else). */
    const givenInRoom1 = (agentId: string, sender: Sender): boolean =>
      agentId === 'm' && sender.room?.conversationId === ROOM.conversationId && sender.principal === 'user:bob@example.com';

    it('the lead asks its team when everybody on the roster is covered', async () => {
      const t = team({ roomAccess: givenInRoom1 });
      const out = await t.ask({}, { roster: everyone, sender: { ...PERSON, room: ROOM } });
      assert.equal(out.kind, 'answered', refusedAs(out));
      await t.broker.refresh();
      assert.equal(await t.teamRoom('management', request().origin, { roster: everyone, sender: { ...PERSON, room: ROOM } }), true);
    });

    it('a covered person may ask the lead, and its team is asked for them', async () => {
      const t = team({ roomAccess: givenInRoom1 });
      const bob = { channelType: 'teams', principal: 'user:bob@example.com', room: ROOM } as const;
      const out = await t.ask({}, { roster: everyone, sender: bob });
      assert.equal(out.kind, 'answered', refusedAs(out));
    });

    it('nothing counts outside the room: another room, or a turn without one', async () => {
      const t = team({ roomAccess: givenInRoom1 });
      assert.equal(refusedAs(await t.ask({}, { roster: everyone, sender: { ...PERSON, room: { conversationId: 'room-2' } } })), 'not_available');
      assert.equal(refusedAs(await t.ask({}, { roster: everyone, sender: PERSON })), 'not_available');
      assert.equal(t.seen.length, 0);
    });

    it('a bound conversation (ADR-0389 item 12): the turn routed by the binding carries the room, and the lead asks its team', async () => {
      // A binding routes with the conversation as channel key: the router's room is that conversation.
      const boundTo = (agentId: string, sender: Sender): boolean =>
        agentId === 'm' && sender.room?.conversationId === 'bound-chat' && sender.principal === 'user:bob@example.com';
      const t = team({ roomAccess: boundTo });
      const out = await t.ask({}, { roster: everyone, sender: { ...PERSON, room: { conversationId: 'bound-chat' } } });
      assert.equal(out.kind, 'answered', refusedAs(out));
    });

    it('a person who joined later and is not covered keeps the team out of the room', async () => {
      const t = team({ roomAccess: givenInRoom1 });
      const withNewcomer = [...everyone, { email: 'carl@example.com' }];
      assert.equal(refusedAs(await t.ask({}, { roster: withNewcomer, sender: { ...PERSON, room: ROOM } })), 'not_available');
      assert.equal(t.seen.length, 0);
    });
  });

  it('review B5: a wording that holds a surrogate of the member\'s shield is not handed to the lead\'s model as readable', async () => {
    const { ask } = team({ surrogateFree: false });
    const out = await ask(DIRECT);
    assert.ok(out.kind === 'answered', refusedAs(out));
    assert.equal(out.modelView, undefined, 'interned whole by the lead\'s shield, as outside a team');
    assert.equal(out.contribution.status, 'delivered', 'the person still gets the member\'s message');
  });

  it('leaving the team ends it with the next call', async () => {
    const { ask, seen, leadOf } = team();
    assert.equal((await ask(DIRECT)).kind, 'answered');
    leadOf.delete('b');
    const after = await ask(DIRECT);
    assert.equal(refusedAs(after), 'not_available');
    assert.equal(seen.length, 1, 'the member did not run again');
  });

  it('without the team the rules of ADR-0018 hold: switches, a grant row, the intersection', async () => {
    const all = () => true;
    const none = team({ lookup: 'none', available: all });
    assert.equal(refusedAs(await none.ask(DIRECT)), 'may_not_consult');

    const granted = team({ lookup: 'none', available: all, grant: {} });
    granted.state.switches = { m: { consultable: true, mayConsult: true }, b: { consultable: true, mayConsult: true }, c: OFF };
    const out = await granted.ask(DIRECT);
    assert.ok(out.kind === 'answered');
    assert.deepEqual(granted.seen[0]!.allowed, [], 'no tool: the asker holds no system');
    assert.equal(out.contribution.status, 'failed', 'and nothing of the ledger is delivered');
    assert.equal(out.modelView, undefined);
    assert.ok(!hasLedgerLabel(out.labels));
  });

  it('the wrong direction is no team: a member asking its lead needs the grant', async () => {
    const { ask, seen, asked } = team({ available: () => true });
    const out = await ask({ ...DIRECT, fromAgentSlug: 'accounting', toAgentSlug: 'management' });
    assert.deepEqual(asked, [['b', 'm']]);
    assert.equal(refusedAs(out), 'may_not_consult');
    assert.equal(seen.length, 0);
  });

  it('a chain is no team: the lead of a lead does not reach the sub-team, nor do two members each other', async () => {
    const { ask, seen, asked } = team();
    const skip = await ask({ ...DIRECT, toAgentSlug: 'clerk' });
    assert.deepEqual(asked, [['m', 'c']]);
    assert.equal(refusedAs(skip), 'not_available', 'management does not lead the clerk');
    assert.equal(seen.length, 0);
  });

  it('a turn nobody started (trigger, routine, API) keeps the old rule and does not look the team up', async () => {
    const { ask, seen, asked } = team();
    const out = await ask(DIRECT, { sender: null });
    assert.deepEqual(asked, []);
    assert.equal(refusedAs(out), 'may_not_consult');
    assert.equal(seen.length, 0);
  });

  it('an unattended run keeps the old rule, also when it names a sender', async () => {
    const { ask, seen, asked } = team();
    const out = await ask(DIRECT, { unattended: true });
    assert.deepEqual(asked, []);
    assert.equal(refusedAs(out), 'not_available');
    assert.equal(seen.length, 0);
  });

  it('the instance default agent as lead stays on the base modules', async () => {
    const { ask, seen, asked } = team({ defaultSlug: 'management' });
    const out = await ask(DIRECT);
    assert.deepEqual(asked, []);
    assert.equal(refusedAs(out), 'not_available');
    assert.equal(seen.length, 0);
  });

  it('a team lookup that fails is no team', async () => {
    const { ask, seen } = team({ lookup: 'fails' });
    assert.equal(refusedAs(await ask(DIRECT)), 'not_available');
    assert.equal(seen.length, 0);
  });

  it('a facilitator is never asked, team or not', async () => {
    const { store } = fakeStore({ grant: undefined });
    const broker = createConsultationBroker({
      getDelivery: webPersonaDelivery,
      store,
      getRegistry: () =>
        new Map([
          ['management', colleague({ id: 'm', slug: 'management' })],
          ['accounting', colleague({ id: 'b', slug: 'accounting', archetype: 'facilitator' })],
        ]),
      isAvailableTo: () => true,
      leadsMember: async () => true,
    });
    const out = await inTurn(() =>
      runAsRoutedSender(PERSON, () => broker.consult(request({ ...DIRECT, fromAgentSlug: 'management', toAgentSlug: 'accounting' }))),
    );
    assert.equal(out.kind === 'refused' && out.reason, 'archetype');
  });

  it('budgets hold: the default terms allow two calls a turn, the day budget is the ledger\'s', async () => {
    const { ask, seen } = team();
    assert.equal((await ask({ ...DIRECT, callsThisTurn: 1 })).kind, 'answered');
    assert.equal(refusedAs(await ask({ ...DIRECT, callsThisTurn: 2 })), 'turn_budget');
    assert.equal(seen.length, 1);

    const spent = team();
    (spent.state as { today?: number }).today = 50;
    assert.equal(refusedAs(await spent.ask(DIRECT)), 'day_budget');
  });

  it('a grant row of the operator\'s still sets the terms inside the team', async () => {
    const scoped = team({ grant: { channelScope: ['web'] } });
    assert.equal(refusedAs(await scoped.ask(DIRECT)), 'channel_not_granted');
    assert.equal(scoped.seen.length, 0);

    const tight = team({ grant: { maxCallsPerTurn: 1, memoryAccess: 'discreet' } });
    assert.equal(refusedAs(await tight.ask({ ...DIRECT, callsThisTurn: 1 })), 'turn_budget');
    const out = await tight.ask({ ...DIRECT, userId: 'u-sales-1' });
    assert.equal(out.kind, 'answered');
    assert.equal(tight.seen[0]!.memoryAccess, 'discreet');
    assert.deepEqual(tight.seen[0]!.allowed, [LEDGER], 'its capability list does not narrow the member\'s own rights');
  });

  it('`consult` is offered to a lead for its direct members, to a person who may use the lead', async () => {
    const { offered, broker } = team();
    await broker.refresh();
    assert.deepEqual(await offered('management'), ['accounting', 'hr']);
    assert.deepEqual(await offered('accounting'), [], 'PERSON may not use accounting, so not its team either');
    assert.deepEqual(await offered('management', { sender: STRANGER }), []);
    assert.deepEqual(await offered('management', { sender: null }), [], 'no person: grants only');
    assert.deepEqual(await offered('management', { unattended: true }), []);
    const byDefault = team({ defaultSlug: 'management' });
    await byDefault.broker.refresh();
    assert.deepEqual(await byDefault.offered('management'), []);
  });

  it('with reading switched off the person still gets the answer, the lead only that it was delivered', async () => {
    const { ask, seen } = team({ leadReads: false });
    const out = await ask(DIRECT);
    assert.ok(out.kind === 'answered');
    assert.deepEqual(seen[0]!.allowed, [LEDGER]);
    assert.equal(out.contribution.text, '68 invoices are open.');
    assert.deepEqual(out.modelView, { kind: 'withheld' });
    assert.ok(!hasLedgerLabel(out.labels), 'nothing the lead did not read joins its turn');
  });

  it('a member that ran without a shield has no masked wording: the lead\'s shield interns the text whole', async () => {
    const { ask } = team({ shielded: false });
    const out = await ask(DIRECT);
    assert.ok(out.kind === 'answered');
    assert.equal(out.contribution.text, '68 invoices are open.');
    assert.equal(out.modelView, undefined);
  });

  it('discretion is untouched: knowledge from the member\'s memory still follows the disclosure levels', async () => {
    // The team covers the member's systems, not what it remembers from
    // another conversation: the default level `none` regenerates without it.
    const seen: Seen[] = [];
    const { store } = fakeStore({ grant: grant({ memoryAccess: 'discreet' }) });
    const entries = new Map([
      ['management', colleague({ id: 'm', slug: 'management' })],
      [
        'accounting',
        colleague({
          id: 'b',
          slug: 'accounting',
          plugins: [LEDGER],
          seen,
          labels: (_attempt, memoryAccess) => (memoryAccess === 'discreet' ? [hrMemory] : []),
          answer: (attempt) => (attempt === 1 ? 'from memory' : 'without memory'),
        }),
      ],
    ]);
    const broker = createConsultationBroker({
      getDelivery: webPersonaDelivery,
      store,
      getRegistry: () => entries,
      isAvailableTo: () => true,
      leadsMember: async () => true,
    });
    const out = await inTurn(() =>
      runAsRoutedSender(PERSON, () =>
        broker.consult(request({ ...DIRECT, fromAgentSlug: 'management', toAgentSlug: 'accounting', userId: 'u-sales-1' })),
      ),
    );
    assert.ok(out.kind === 'answered');
    assert.equal(out.contribution.text, 'without memory');
    assert.deepEqual(seen.map((s) => s.allowed), [[LEDGER], []]);
  });

  // Live 2026-12-04 (idaria-dev): after one answered consultation the lead
  // could ask nobody any more. Its `memory` call had left the memory plugin
  // as a source on the turn (and on what it stored), which no member "held".
  describe('the lead keeps asking its team in later turns', () => {
    const PERSON_ASKS = 'How many people work here, and what follows for us?';
    const LEAD_ASKS = 'Given the 68 open invoices: how many people work here?';
    const heldBack = (t: ReturnType<typeof team>) => t.audits.filter((a) => !a.allowed).map((a) => [a.target, a.violations]);

    it('turn 1 then turn 4: a turn that used `memory` and holds the member\'s own source still asks that member, in the lead\'s words', async () => {
      const { ask, seen, audits } = team();
      const first = await ask({ ...DIRECT, labels: unionLabels([salesLabel, memoryRead]), request: LEAD_ASKS, personMessage: PERSON_ASKS });
      assert.ok(first.kind === 'answered', refusedAs(first));
      // Turn 4: a new chat recalls what turn 1 read (the ledger, the memory plugin).
      const again = await ask({ ...DIRECT, labels: first.labels, request: LEAD_ASKS, personMessage: PERSON_ASKS });
      assert.ok(again.kind === 'answered', refusedAs(again));
      assert.equal(again.contribution.status, 'delivered');
      assert.deepEqual(audits.filter((a) => !a.allowed), [], 'nothing was held back');
      assert.match(seen[1]!.input.userMessage, /Given the 68 open invoices/);
      assert.ok(seen[1]!.initialLabels?.labels.some((l) => l.kind === 'source' && l.system === LEDGER));
    });

    it('turn 2: with another member\'s data on the turn, the member gets the person\'s own message and none of it', async () => {
      const t = team();
      const out = await t.ask({
        ...DIRECT,
        toAgentSlug: 'hr',
        labels: unionLabels([salesLabel, ledgerRead, memoryRead]),
        request: LEAD_ASKS,
        personMessage: PERSON_ASKS,
      });
      assert.ok(out.kind === 'answered', refusedAs(out));
      assert.equal(out.contribution.text, '12 people work here.');
      const run = t.seen[0]!;
      assert.match(run.input.userMessage, /The person's message:\nHow many people work here, and what follows for us\?$/);
      assert.doesNotMatch(run.input.userMessage, /68 open invoices/, 'the lead\'s wording does not reach the member');
      assert.deepEqual(run.initialLabels?.labels, [salesLabel], 'the member starts with the conversation only');
      assert.deepEqual(run.allowed, [HR]);
      assert.deepEqual(heldBack(t), [['hr', [`source:${LEDGER}:agent_lacks_grant`]]], 'audited as held back');
      // The lead read both by now.
      assert.ok(hasLedgerLabel(out.labels) && out.labels.labels.some((l) => l.kind === 'source' && l.system === HR));
      assert.deepEqual(out.modelView, { kind: 'readable', text: WIRE });
    });

    it('turn 3: one member after the other in one turn, both answer', async () => {
      const t = team();
      const first = await t.ask({ ...DIRECT, request: 'How many invoices are open?', personMessage: PERSON_ASKS });
      assert.ok(first.kind === 'answered', refusedAs(first));
      const second = await t.ask({ ...DIRECT, toAgentSlug: 'hr', labels: first.labels, sequence: 2, callsThisTurn: 1, request: LEAD_ASKS, personMessage: PERSON_ASKS });
      assert.ok(second.kind === 'answered', refusedAs(second));
      assert.equal(second.contribution.text, '12 people work here.');
      assert.match(t.seen[0]!.input.userMessage, /How many invoices are open\?$/, 'the first in the lead\'s words');
      assert.match(t.seen[1]!.input.userMessage, /The person's message:/, 'the second with the person\'s');
    });

    it('without the person\'s message there is nothing clean to hand on: refused as before', async () => {
      const t = team();
      const out = await t.ask({ ...DIRECT, toAgentSlug: 'hr', labels: unionLabels([salesLabel, ledgerRead]), request: LEAD_ASKS });
      assert.equal(refusedAs(out), 'discretion');
      assert.equal(t.seen.length, 0);
    });

    it('knowledge from another conversation is not a missing system: refused, also inside the team', async () => {
      const t = team();
      const out = await t.ask({ ...DIRECT, toAgentSlug: 'hr', labels: unionLabels([salesLabel, hrMemory, ledgerRead]), personMessage: PERSON_ASKS });
      assert.equal(refusedAs(out), 'discretion', 'the readers of that conversation do not cover this room');
      assert.equal(t.seen.length, 0);
    });

    it('outside a team another system on the turn still refuses the consultation', async () => {
      const t = team({ lookup: 'none', available: () => true, grant: {} });
      t.state.switches = { m: { consultable: true, mayConsult: true }, b: OFF, c: OFF, h: { consultable: true, mayConsult: true } } as never;
      const out = await t.ask({ ...DIRECT, toAgentSlug: 'hr', labels: unionLabels([salesLabel, ledgerRead]), personMessage: PERSON_ASKS });
      assert.equal(refusedAs(out), 'discretion');
      assert.equal(t.seen.length, 0);
    });

    it('outside a team, too, the base modules are no missing system', async () => {
      const t = team({ lookup: 'none', available: () => true, grant: {} });
      t.state.switches = { m: { consultable: true, mayConsult: true }, b: OFF, c: OFF, h: { consultable: true, mayConsult: true } } as never;
      const out = await t.ask({ ...DIRECT, toAgentSlug: 'hr', labels: unionLabels([salesLabel, memoryRead]), request: LEAD_ASKS });
      assert.ok(out.kind === 'answered', refusedAs(out));
      assert.match(t.seen[0]!.input.userMessage, /Given the 68 open invoices/);
    });
  });
});
