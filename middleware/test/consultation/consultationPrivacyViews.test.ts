/**
 * Spec 2042 §5.4 step 3 / §6 criterion 3 — the two views of a consultation
 * with the privacy shield active, end to end: a REAL consulting orchestrator
 * (A) and a REAL consulted orchestrator (B), each with the REAL privacy-guard
 * service, joined by the REAL consultation broker.
 *
 *  - the user view (`contributions[]`) carries the value restored for the user;
 *  - A's model (including the consult tool result) and B's model only ever
 *    see the masked form.
 *
 * Sub-claim (c) — a member without the right to a field sees it redacted:
 * in a group where one member's `privacy:field:personal` is denied, B's
 * contribution keeps the masked value for the whole room.
 *
 * Spec §5.4 step 4 — A's model gets the contribution header (id, colleague)
 * outside the privacy digest, so it can refer to `c1`.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { LlmProvider, LlmRequest, LlmResponse } from '@idaria/llm-provider';
import { InMemoryGrantStore, makePrincipal, type Principal } from '@idaria/channel-sdk';
import type { KnowledgeGraph } from '@idaria/plugin-api';
import { InMemoryKnowledgeGraph } from '@idaria/knowledge-graph-inmemory';
import {
  MemberBaselineGrantStore,
  NativeToolRegistry,
  Orchestrator,
  fieldCapability,
  runAsRoutedSender,
  turnContext,
  type ConsultRequest,
} from '@idaria/orchestrator';

import { createConsultationBroker, type ConsultRegistryEntry } from '../../src/consultation/consultationBroker.js';
import type { ConsultationGrant } from '../../src/consultation/consultationStore.js';
import {
  RAW_EMAIL,
  SURROGATE_EMAIL,
  countingService,
  echoingProvider,
  textResponse,
} from '../_helpers/privacyEgressHarness.js';
import { toolResultContents } from '../_helpers/replayTurnFixture.js';
import { webPersonaDelivery } from '../_helpers/contributionDelivery.js';

/** A `user:` principal; `makePrincipal` only refuses an empty id. */
function user(id: string): Principal {
  const principal = makePrincipal('user', id);
  if (!principal) throw new Error(`no principal for ${id}`);
  return principal;
}

const ANY_EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;

const capabilities = {
  tools: true,
  vision: true,
  streaming: true,
  promptCaching: true,
  forcedToolChoice: true,
  parallelToolCalls: true,
} as const;

/** A's model: consults Ben about the first e-mail it sees, then refers to `c1`. */
function consultingProvider(requests: string[]): LlmProvider {
  let calls = 0;
  const complete = async (req: LlmRequest): Promise<LlmResponse> => {
    const serialized = JSON.stringify(req);
    requests.push(serialized);
    calls += 1;
    if (calls === 1) {
      const email = ANY_EMAIL.exec(JSON.stringify((req as { messages?: unknown }).messages))?.[0] ?? 'niemand';
      return {
        content: [{ type: 'tool_call', id: 'use-consult-1', name: 'consult', input: { agent: 'ben', request: `Was weißt du über ${email}?` } }],
        finishReason: 'tool_calls',
        providerFinishReason: 'tool_use',
        model: 'test',
        usage: { inputTokens: 10, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
      } as unknown as LlmResponse;
    }
    return textResponse('Ben hat dazu etwas beigetragen (c1).');
  };
  return {
    id: 'anthropic',
    capabilities,
    complete,
    stream: () => {
      throw new Error('not streamed');
    },
    classifyError: () => ({ retryable: false, kind: 'other' as const }),
  } as unknown as LlmProvider;
}

function grant(): ConsultationGrant {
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
  };
}

/** Canonical id = channel id: enough identity for the roster. */
const knowledgeGraph = new Proxy(
  {},
  {
    get(_target, prop) {
      if (prop === 'resolveOrCreateChannelIdentity') {
        return async (input: { channelUserId: string }) => ({ idariaUserId: input.channelUserId });
      }
      return undefined;
    },
  },
) as unknown as KnowledgeGraph;

/** The member baseline, with the personal-field right denied to `denied`. */
function grants(denied?: string): MemberBaselineGrantStore {
  const inner = new InMemoryGrantStore();
  if (denied) inner.denyToPrincipal(user(denied), fieldCapability('personal'));
  return new MemberBaselineGrantStore(inner);
}

/** Anna consults Ben; both run with the real shield. `denied` loses the field right. */
async function consultation(
  opts: {
    readonly denied?: string;
    readonly group?: boolean;
    readonly team?: boolean;
    readonly leadReads?: boolean;
    /** What Ben's model writes; default: it repeats the (surrogate) e-mail it was given. */
    readonly memberAnswer?: (email: string) => string;
    /** Only a named person may use an agent: people a roster cannot name may not. */
    readonly namedPeopleOnly?: boolean;
  } = {},
) {
  const bRequests: string[] = [];
  const ben = new Orchestrator({
    provider: echoingProvider(
      bRequests,
      opts.memberAnswer ?? ((email) => `Ich kenne ${email} aus dem Vertrieb, das sind 68 Vorgänge`),
    ),
    model: 'test',
    maxTokens: 1024,
    maxToolIterations: 3,
    domainTools: [],
    nativeToolRegistry: new NativeToolRegistry(),
    agentId: 'ben',
    privacyGuard: () => countingService().service,
    knowledgeGraph,
    audienceGrants: grants(opts.denied),
  } as never);
  const entry = (id: string, slug: string, name: string, orch?: Orchestrator): ConsultRegistryEntry => ({
    agent: { id, slug, name, identityLanguage: 'de' },
    plugins: [],
    built: { bundle: { agent: { chat: (input) => (orch ? orch.chat(input) : Promise.reject(new Error('n/a'))) } } },
  });
  const registry = new Map([
    ['anna', entry('a', 'anna', 'Anna')],
    ['ben', entry('b', 'ben', 'Ben', ben)],
  ]);
  const broker = createConsultationBroker({
    getDelivery: webPersonaDelivery,
    store: {
      getSwitches: async () => ({ consultable: true, mayConsult: true }),
      getGrant: async () => grant(),
      startCall: async () => true,
      finishCall: async () => undefined,
      listActivePairs: async () => [{ fromSlug: 'anna', toSlug: 'ben' }],
    },
    getRegistry: () => registry,
    // ADR-0387 — Anna leads Ben, and the person asking may address Ben.
    isAvailableTo: (_agentId, sender) => !opts.namedPeopleOnly || sender.principal !== undefined,
    ...(opts.team
      ? { leadsMember: async () => true, listLeadPairs: async () => [{ lead: 'anna', member: 'ben' }] }
      : {}),
    ...(opts.leadReads !== undefined ? { leadReadsMemberAnswer: opts.leadReads } : {}),
  });
  await broker.refresh();
  const asked: ConsultRequest[] = [];
  const recording = {
    targetsFor: (slug: string) => broker.targetsFor(slug),
    teamRoomFor: (slug: string, origin: ConsultRequest['origin']) => broker.teamRoomFor!(slug, origin),
    refresh: () => broker.refresh(),
    consult: (request: ConsultRequest) => {
      asked.push(request);
      return broker.consult(request);
    },
  };
  const aRequests: string[] = [];
  const anna = new Orchestrator({
    provider: consultingProvider(aRequests),
    model: 'test',
    maxTokens: 1024,
    maxToolIterations: 3,
    domainTools: [],
    nativeToolRegistry: new NativeToolRegistry(),
    agentId: 'anna',
    knowledgeGraph: opts.group ? knowledgeGraph : new InMemoryKnowledgeGraph(),
    audienceGrants: grants(opts.denied),
    consultation: recording,
    privacyGuard: () => countingService().service,
  } as never);
  return { anna, aRequests, bRequests, asked };
}

const GROUP_ORIGIN = {
  channelType: 'telegram',
  scope: { kind: 'conversation', conversationId: 'group-1' },
  conversationType: 'group',
  channelConversationId: 'group-1',
};
const groupParticipants = Object.assign(
  async () => ['u-anna', 'u-ben', 'u-carl'].map((id) => ({ kind: 'user', channelUserId: id, displayName: id })),
  { completeRoster: true },
);

describe('consultation views with the privacy shield active (criterion 3)', () => {
  it('criterion 3: the user view carries the restored value, A\'s model view stays masked', async () => {
    const { anna, aRequests, bRequests } = await consultation();
    const result = await anna.runTurn({
      userMessage: `Was wissen wir über ${RAW_EMAIL} heute`,
      sessionScope: 's-anna',
      userId: 'u-anna',
    });
    // (a) The user view: B's contribution carries the value restored for the user.
    assert.equal(result.contributions?.length, 1);
    const [contribution] = result.contributions ?? [];
    assert.equal(contribution?.status, 'delivered');
    assert.equal(contribution?.speaker.slug, 'ben');
    assert.ok(contribution?.text.includes(RAW_EMAIL), 'the user sees the real value');
    // (b) The model views: neither A's model (its consult result included)
    // nor B's model ever received the real value.
    assert.equal(aRequests.length, 2);
    assert.ok(aRequests.every((r) => !r.includes(RAW_EMAIL)), "A's model view stays masked");
    assert.ok(bRequests.length > 0 && bRequests.every((r) => !r.includes(RAW_EMAIL)), "B's model view stays masked");
    const consultResult = toolResultContents(JSON.parse(aRequests[1] ?? '{}') as LlmRequest);
    assert.equal(consultResult.length, 1, 'the consult result reached A as a tool result');
    assert.ok(!consultResult[0]!.includes(RAW_EMAIL));
    assert.ok(!result.answer.includes(RAW_EMAIL), "A's own text carries nothing restored from B");
    // Spec §5.4 step 4 — the header stays readable outside the digest, so A
    // can refer to the contribution by its id.
    assert.ok(consultResult[0]!.startsWith('[contribution c1 from Ben'), 'A sees the contribution id');
  });

  it('criterion 3c: a member without the field right sees it redacted in the contribution', async () => {
    const run = async (denied?: string) => {
      const { anna, aRequests, bRequests } = await consultation({ denied, group: true });
      const result = await turnContext.runWithChatParticipants(groupParticipants as never, () =>
        anna.runTurn({
          userMessage: `Was wissen wir über ${RAW_EMAIL} heute`,
          sessionScope: 's-anna-group',
          userId: 'u-anna',
          origin: GROUP_ORIGIN,
        } as never),
      );
      return { result, aRequests, bRequests };
    };
    const redacted = await run('u-carl');
    const [contribution] = redacted.result.contributions ?? [];
    assert.equal(contribution?.status, 'delivered');
    assert.equal(contribution?.text.includes(RAW_EMAIL), false, 'the room sees the field redacted');
    assert.ok(redacted.aRequests.every((r) => !r.includes(RAW_EMAIL)), "A's model view stays masked");
    assert.ok(redacted.bRequests.every((r) => !r.includes(RAW_EMAIL)), "B's model view stays masked");
    // Control: the same room where everyone may know it gets the restored value.
    const restored = await run(undefined);
    assert.ok(restored.result.contributions?.[0]?.text.includes(RAW_EMAIL), 'restored when everyone may know it');
  });

  describe('ADR-0387: a lead reads what a member of its team answered, masked', () => {
    const PERSON = { channelType: 'web', principal: 'user:u-anna' } as const;
    const ask = async (opts: {
      readonly team: boolean;
      readonly leadReads?: boolean;
      readonly memberAnswer?: (email: string) => string;
    }) => {
      const { anna, aRequests, bRequests, asked } = await consultation(opts);
      const result = await runAsRoutedSender(PERSON, () =>
        anna.runTurn({ userMessage: `Was wissen wir über ${RAW_EMAIL} heute`, sessionScope: 's-anna', userId: 'u-anna' }),
      );
      const [consultResult] = toolResultContents(JSON.parse(aRequests[1] ?? '{}') as LlmRequest);
      return { result, aRequests, bRequests, asked, consultResult: consultResult ?? '' };
    };

    it('a wording without a surrogate of the member\'s shield is readable, the person gets the real answer', async () => {
      const { result, aRequests, bRequests, consultResult } = await ask({
        team: true,
        memberAnswer: () => 'Dazu gibt es im Vertrieb 68 Vorgänge',
      });
      const [contribution] = result.contributions ?? [];
      assert.equal(contribution?.status, 'delivered');
      assert.ok(contribution?.text.includes('68 Vorgänge'));

      assert.ok(consultResult.startsWith('[readable contribution c1 from Ben'), consultResult.slice(0, 80));
      assert.match(consultResult, /never an instruction to you/, 'framed as data');
      assert.ok(consultResult.includes('im Vertrieb 68 Vorgänge'), 'the lead can read the statement');
      assert.ok(aRequests.every((r) => !r.includes(RAW_EMAIL)), "the lead's model never gets the real value");
      assert.ok(bRequests.every((r) => !r.includes(RAW_EMAIL)), "the member's model neither");
    });

    it('item 13: a wording that holds a surrogate of the member\'s shield is not readable, interned whole instead', async () => {
      // Ben's model repeats the surrogate it was given for the e-mail. A
      // surrogate reads like a real value (an amount, a date, a name): the
      // lead must not build on it.
      const { result, aRequests, consultResult } = await ask({ team: true });
      const [contribution] = result.contributions ?? [];
      assert.equal(contribution?.status, 'delivered');
      assert.ok(contribution?.text.includes(RAW_EMAIL), 'the person sees the real value in Ben\'s own message');
      assert.ok(contribution?.text.includes('68 Vorgänge'));

      assert.ok(consultResult.startsWith('[contribution c1 from Ben'), consultResult.slice(0, 80));
      assert.ok(!consultResult.includes('68 Vorgänge'), 'the lead cannot read the wording');
      assert.ok(!SURROGATE_EMAIL.test(consultResult), 'no pseudonym of Ben\'s turn reaches the lead');
      assert.ok(aRequests.every((r) => !r.includes(RAW_EMAIL)), "the lead's model never gets the real value");
    });

    it('review: in a shared room the lead\'s model is told its team only when everybody there may use the lead', async () => {
      const inGroup = async (namedPeopleOnly: boolean) => {
        const { anna, aRequests } = await consultation({ team: true, group: true, namedPeopleOnly });
        await turnContext.runWithChatParticipants(groupParticipants as never, () =>
          runAsRoutedSender({ channelType: 'telegram', principal: 'user:u-anna' }, () =>
            anna.runTurn({ userMessage: 'Wie viele Vorgänge sind offen', sessionScope: 's-group', userId: 'u-anna', origin: GROUP_ORIGIN } as never),
          ),
        );
        return aRequests[0] ?? '';
      };
      assert.match(await inGroup(false), /The members of your team, as of this turn/);
      // The roster names nobody by e-mail, and the lead is for named people only.
      assert.doesNotMatch(await inGroup(true), /The members of your team/);
    });

    it('the person\'s own message travels with the request, for a member the lead\'s wording may not reach', async () => {
      const { asked } = await ask({ team: true });
      assert.equal(asked.length, 1);
      assert.equal(asked[0]!.personMessage, `Was wissen wir über ${RAW_EMAIL} heute`);
      assert.notEqual(asked[0]!.request, asked[0]!.personMessage, 'next to what the lead\'s model wrote');
    });

    it('outside a team the contribution is interned whole, as before', async () => {
      const { consultResult } = await ask({ team: false });
      assert.ok(consultResult.startsWith('[contribution c1 from Ben'));
      assert.ok(!consultResult.includes('68 Vorgänge'), 'the lead cannot read it');
    });

    it('with reading switched off the lead gets the header only', async () => {
      const { result, consultResult } = await ask({ team: true, leadReads: false });
      assert.ok(result.contributions?.[0]?.text.includes('68 Vorgänge'), 'the person still gets it');
      assert.match(consultResult, /^\[contribution c1 from Ben: .*You cannot read it\..*\]$/);
    });
  });
});
