/**
 * ADR-0387 item 9 — what a lead remembers of its team's figures lives only as
 * long as its basis: a source a member read for the lead (`viaTeam`) is reused
 * only while the lead reaches that system, itself or through a direct member.
 * Nothing is deleted; when the basis returns, the knowledge is usable again.
 *
 * The four cases of the decision: the member leaves the team, the member
 * loses the system, the basis comes back, and another person asks.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { InMemoryKnowledgeGraph } from '@idaria/knowledge-graph-inmemory';
import { InMemoryMemoryStore, MemoryToolHandler } from '@idaria/memory';
import { ContextRetriever } from '@idaria/orchestrator-extras';

import { turnContext } from '../../packages/harness-orchestrator/src/turnContext.js';
import {
  parseLabelSet,
  readersOf,
  serializeLabelSet,
  unionLabels,
  UNKNOWN_READERS,
  type DiscretionLabel,
  type LabelSet,
} from '../../packages/harness-orchestrator/src/discretion/labels.js';
import { checkFlow, violationSummary } from '../../packages/harness-orchestrator/src/discretion/flowRule.js';
import type { DiscretionPort, LabelSubjectKind } from '../../packages/harness-orchestrator/src/discretion/port.js';
import {
  createDiscretionTurnState,
  currentDiscretion,
  currentTurnLabels,
  peopleEgressDecision,
} from '../../packages/harness-orchestrator/src/discretion/turnLabels.js';
import { LabelledMemoryStore } from '../../packages/harness-orchestrator/src/discretion/labelledMemoryStore.js';
import {
  subjectsWithoutTeamBasis,
  TEAM_KNOWLEDGE_LEFT_OUT_NOTICE,
  TeamKnowledgeUnavailableError,
} from '../../packages/harness-orchestrator/src/discretion/teamKnowledge.js';
import {
  createConsultationBroker,
  readThroughTeam,
  type ConsultRegistryEntry,
} from '../../src/consultation/consultationBroker.js';
import { webPersonaDelivery } from '../_helpers/contributionDelivery.js';
import {
  AnswerRecordGate,
  runWithAnswerRecordGate,
} from '../../packages/harness-orchestrator/src/identityGuard/answerRecordGate.js';
import {
  IdentityGuard,
  MAX_TEAM_KNOWLEDGE_CHARS,
  MAX_TEAM_KNOWLEDGE_PIECES,
  type IdentityJudgeRequest,
} from '../../packages/harness-orchestrator/src/identityGuard/guard.js';
import { createLlmIdentityJudge } from '../../packages/harness-orchestrator/src/identityGuard/llmJudge.js';

const LEDGER = '@idaria/agent-odoo-accounting';
const MEMORY = '@idaria/memory-postgres';
const BOARD_DM = 'teams:dm-board';
const boardReaders = readersOf(['u-board']);
const boardChat: DiscretionLabel = { kind: 'context', key: BOARD_DM, readers: boardReaders };
const ledgerDirect: DiscretionLabel = { kind: 'source', system: LEDGER, restricted: true };
const ledgerViaTeam: DiscretionLabel = { ...ledgerDirect, viaTeam: true };
/** What the lead's note keeps: the conversation, the member's source, the base module. */
const remembered = unionLabels([boardChat, ledgerViaTeam, { kind: 'source', system: MEMORY, restricted: false }]);
const NOTE = '/memories/contexts/management/observations/2026-q4.md';
const FIGURES = 'Q4: 68 open invoices.';

function fakePort(seed: Array<[LabelSubjectKind, string, LabelSet]> = []) {
  const stored = new Map<string, LabelSet>(seed.map(([kind, id, labels]) => [`${kind}|${id}`, labels]));
  const port: DiscretionPort = {
    declarationOf: async () => undefined,
    labelsOf: async (kind, ids) =>
      new Map(ids.flatMap((id) => (stored.has(`${kind}|${id}`) ? [[id, stored.get(`${kind}|${id}`)!]] : []))),
    persistLabels: async (kind, id, _agent, labels) => {
      stored.set(`${kind}|${id}`, labels);
    },
    audit: () => undefined,
  };
  return { port, stored };
}

/** management leads accounting; only accounting holds the ledger. Both can be changed. */
function organisation() {
  const pairs = [{ lead: 'management', member: 'accounting' }];
  const agent = (id: string, slug: string, plugins: string[], status?: string) =>
    ({
      agent: { id, slug, name: slug, ...(status ? { status } : {}) },
      plugins: plugins.map((pluginId) => ({ pluginId, enabled: true })),
      built: { bundle: { agent: { chat: async () => ({ text: '' }) } } },
    }) as unknown as ConsultRegistryEntry;
  const entries = new Map([
    ['management', agent('m', 'management', [])],
    ['accounting', agent('b', 'accounting', [LEDGER])],
  ]);
  let lookupFails = false;
  const broker = createConsultationBroker({
    getDelivery: webPersonaDelivery,
    store: {
      getSwitches: async () => undefined,
      getGrant: async () => undefined,
      startCall: async () => true,
      finishCall: async () => undefined,
      listActivePairs: async () => [],
    } as never,
    getRegistry: () => ({ get: (slug: string) => entries.get(slug), instanceDefaultSlug: () => undefined }) as never,
    leadsMember: async () => true,
    listLeadPairs: async () => {
      if (lookupFails) throw new Error('db down');
      return [...pairs];
    },
    baseModuleSystems: () => new Set([MEMORY]),
    log: () => undefined,
  });
  return {
    broker,
    leaveTeam: () => pairs.splice(0),
    joinTeam: () => pairs.push({ lead: 'management', member: 'accounting' }),
    setMember: (plugins: string[], status?: string) => entries.set('accounting', agent('b', 'accounting', plugins, status)),
    setLead: (plugins: string[]) => entries.set('management', agent('m', 'management', plugins)),
    failLookup: () => {
      lookupFails = true;
    },
  };
}

type Organisation = ReturnType<typeof organisation>;

/** A turn of management, answering into `contextKey` for `readers`. */
function leadTurn<T>(
  org: Organisation,
  fn: () => Promise<T>,
  room: { contextKey: string; readers: ReturnType<typeof readersOf> } = { contextKey: BOARD_DM, readers: boardReaders },
): Promise<T> {
  let lookups = 0;
  let pending: Promise<ReadonlySet<string>> | undefined;
  return turnContext.run(
    {
      turnId: 'turn-later',
      turnDate: '2026-12-04',
      discretion: createDiscretionTurnState({
        contextKey: room.contextKey,
        resolveReaders: async () => room.readers,
        resolveReachableSystems: () => {
          lookups += 1;
          pending ??= org.broker.reachableSystemsFor!('management');
          return pending;
        },
      }),
    },
    async () => {
      const result = await fn();
      assert.ok(lookups <= 3, 'the team is not asked for every label');
      return result;
    },
  );
}

/** Read the lead's note in a later turn and answer with it. */
async function reuseNote(org: Organisation, room?: Parameters<typeof leadTurn>[2]) {
  const inner = new InMemoryMemoryStore();
  await inner.createFile(NOTE, FIGURES);
  const { port } = fakePort([['memory_file', NOTE, remembered]]);
  const store = new LabelledMemoryStore(inner, port, 'management');
  return leadTurn(
    org,
    async () => {
      const view = await new MemoryToolHandler(store).handle({ command: 'view', path: NOTE });
      const decision = await peopleEgressDecision(currentDiscretion());
      return {
        view,
        labels: currentTurnLabels(),
        leftOut: currentDiscretion()?.teamKnowledgeLeftOut === true,
        decision,
        stillStored: await inner.readFile(NOTE),
      };
    },
    room,
  );
}

function assertNotReused(out: Awaited<ReturnType<typeof reuseNote>>): void {
  assert.doesNotMatch(out.view, /68/, 'the figures do not reach the model');
  assert.match(out.view, /cannot ask anyone in your team/, 'the model is told why, so it can say so');
  assert.doesNotMatch(out.view, /accounting|odoo/i, 'no colleague and no system is named');
  assert.equal(out.labels.labels.length, 0, 'nothing of the note joins the turn');
  assert.equal(out.leftOut, true);
  assert.equal(out.stillStored, FIGURES, 'the note is kept, not deleted');
}

function assertReused(out: Awaited<ReturnType<typeof reuseNote>>): void {
  assert.match(out.view, /68 open invoices/);
  assert.ok(out.labels.labels.some((l) => l.kind === 'source' && l.system === LEDGER && l.viaTeam === true));
  assert.equal(out.leftOut, false);
  assert.equal(out.decision?.allowed, true, 'and the answer goes out');
}

describe('ADR-0387 item 9: the marker "read through the team"', () => {
  it('the broker marks every source the lead does not hold itself, and nothing else', () => {
    const marked = readThroughTeam(
      unionLabels([boardChat, ledgerDirect, { kind: 'source', system: MEMORY, restricted: false }]),
      new Set([MEMORY]),
    );
    assert.deepEqual(marked.labels, [
      boardChat,
      { kind: 'source', system: LEDGER, restricted: true, viaTeam: true },
      { kind: 'source', system: MEMORY, restricted: false },
    ]);
  });

  it('merging keeps the marker (strictest wins) and persistence round-trips it', () => {
    const merged = unionLabels([ledgerDirect], [ledgerViaTeam]);
    assert.deepEqual(merged.labels, [ledgerViaTeam]);
    assert.deepEqual(parseLabelSet(JSON.parse(JSON.stringify(serializeLabelSet(merged)))), merged);
    // Rows written before the marker existed read back unmarked.
    assert.deepEqual(parseLabelSet([{ kind: 'source', system: LEDGER, restricted: true }]).labels, [ledgerDirect]);
  });

  it('a damaged marker fails closed', () => {
    for (const viaTeam of [false, 'yes', 1, null]) {
      const parsed = parseLabelSet([{ kind: 'source', system: LEDGER, restricted: true, viaTeam }]);
      assert.deepEqual(parsed.labels, [{ kind: 'context', key: 'unreadable', readers: UNKNOWN_READERS }]);
    }
  });
});

describe('ADR-0387 item 9: the flow rule towards people', () => {
  const people = { kind: 'people', contextKey: BOARD_DM, readers: boardReaders } as const;

  it('a source read through the team passes only while it is reachable', () => {
    assert.equal(checkFlow(remembered, { ...people, reachableSystems: new Set([LEDGER]) }).allowed, true);
    const gone = checkFlow(remembered, { ...people, reachableSystems: new Set([MEMORY]) });
    assert.deepEqual(violationSummary(gone), [`source:${LEDGER}:team_source_unreachable`]);
    // Not told what is reachable: nothing is.
    assert.equal(checkFlow(remembered, people).allowed, false);
  });

  it('a source the agent read itself is not touched: losing a system does not silence old memories', () => {
    const own = unionLabels([boardChat, ledgerDirect]);
    assert.equal(checkFlow(own, { ...people, reachableSystems: new Set<string>() }).allowed, true);
    assert.equal(checkFlow(own, people).allowed, true);
  });

  it('the rule is the people egress only: memory and agents keep their own', () => {
    assert.equal(checkFlow(remembered, { kind: 'memory', contextKey: BOARD_DM, readers: boardReaders }).allowed, true);
    const toAgent = checkFlow(remembered, {
      kind: 'agent',
      agentId: 'x',
      grantedSystems: new Set([MEMORY]),
      contextKey: BOARD_DM,
      readers: boardReaders,
    });
    assert.deepEqual(violationSummary(toAgent), [`source:${LEDGER}:agent_lacks_grant`]);
  });
});

describe('ADR-0387 item 9: what the lead reaches', () => {
  it('its own systems, the base modules and those of its direct, active members', async () => {
    const org = organisation();
    assert.deepEqual([...(await org.broker.reachableSystemsFor!('management'))].sort(), [LEDGER, MEMORY]);
    assert.deepEqual([...(await org.broker.reachableSystemsFor!('accounting'))].sort(), [LEDGER, MEMORY]);
    org.setMember([LEDGER], 'disabled');
    assert.deepEqual([...(await org.broker.reachableSystemsFor!('management'))], [MEMORY], 'a disabled member holds nothing');
    assert.deepEqual([...(await org.broker.reachableSystemsFor!('nobody'))], []);
  });

  it('a failed team lookup reaches the own systems only', async () => {
    const org = organisation();
    org.failLookup();
    assert.deepEqual([...(await org.broker.reachableSystemsFor!('management'))], [MEMORY]);
  });
});

describe('ADR-0387 item 9: remembered team figures live as long as their basis', () => {
  it('while the member is in the team and holds the system, the note is read and answered with', async () => {
    assertReused(await reuseNote(organisation()));
  });

  it('the member leaves the team: the note is not read, and what would carry it is withheld', async () => {
    const org = organisation();
    org.leaveTeam();
    assertNotReused(await reuseNote(org));
    // The net: a path that brought the label into the turn all the same.
    const decision = await leadTurn(org, async () => {
      currentDiscretion()!.labels = remembered;
      return peopleEgressDecision(currentDiscretion());
    });
    assert.deepEqual(violationSummary(decision!), [`source:${LEDGER}:team_source_unreachable`]);
  });

  it('the member loses the system: the same', async () => {
    const org = organisation();
    org.setMember([]);
    assertNotReused(await reuseNote(org));
  });

  it('the basis comes back: the same note is usable again, by either way', async () => {
    const org = organisation();
    org.leaveTeam();
    assertNotReused(await reuseNote(org));
    org.joinTeam();
    assertReused(await reuseNote(org));

    org.setMember([]);
    assertNotReused(await reuseNote(org));
    // The lead holds the system itself now: it needs nobody to ask.
    org.setLead([LEDGER]);
    assertReused(await reuseNote(org));
  });

  it('another person does not get them, basis or not: the conversation label still decides', async () => {
    const org = organisation();
    const out = await reuseNote(org, { contextKey: 'teams:dm-other', readers: readersOf(['u-other']) });
    assert.match(out.view, /68 open invoices/, 'the lead may read its note');
    assert.deepEqual(violationSummary(out.decision!), [`context:${BOARD_DM}:readers_not_covered`], 'the answer is withheld');
  });

  it('a note cannot be edited blind while its basis is gone, so it is not overwritten', async () => {
    const org = organisation();
    org.leaveTeam();
    const inner = new InMemoryMemoryStore();
    await inner.createFile(NOTE, FIGURES);
    const store = new LabelledMemoryStore(inner, fakePort([['memory_file', NOTE, remembered]]).port, 'management');
    await leadTurn(org, async () => {
      await assert.rejects(store.readFile(NOTE), TeamKnowledgeUnavailableError);
      const edit = await new MemoryToolHandler(store).handle({
        command: 'str_replace',
        path: NOTE,
        old_str: '68',
        new_str: '70',
      });
      assert.match(edit, /^Error: /);
    });
    assert.equal(await inner.readFile(NOTE), FIGURES);
  });
});

describe('ADR-0387 item 9: recall leaves out what lost its basis', () => {
  it('recalled subjects are named for leaving out only while the basis is gone', async () => {
    const { port } = fakePort([
      ['turn', 't-team', remembered],
      ['turn', 't-own', unionLabels([boardChat, ledgerDirect])],
      ['memorable', 'mk-team', remembered],
    ]);
    const org = organisation();
    const ask = () =>
      leadTurn(org, async () => ({
        turns: [...(await subjectsWithoutTeamBasis(port, 'turn', ['t-team', 't-own', 't-unlabelled']))],
        memorables: [...(await subjectsWithoutTeamBasis(port, 'memorable', ['mk-team']))],
        leftOut: currentDiscretion()?.teamKnowledgeLeftOut === true,
      }));
    assert.deepEqual(await ask(), { turns: [], memorables: [], leftOut: false });
    org.leaveTeam();
    assert.deepEqual(await ask(), { turns: ['t-team'], memorables: ['mk-team'], leftOut: true });
    org.joinTeam();
    assert.deepEqual(await ask(), { turns: [], memorables: [], leftOut: false });
    // Outside a labelled turn nothing is decided.
    assert.equal((await subjectsWithoutTeamBasis(port, 'turn', ['t-team'])).size, 0);
  });

  it('the assembler renders nothing of a turn it is told to leave out', async () => {
    const graph = new InMemoryKnowledgeGraph();
    const turns = [
      { time: '2026-12-01T10:00:00Z', userMessage: 'How many invoices are open?', assistantAnswer: 'Accounting reports 68 open invoices.' },
      { time: '2026-12-01T10:05:00Z', userMessage: 'Thanks. When is the board meeting?', assistantAnswer: 'On Thursday.' },
    ];
    for (const turn of turns) await graph.ingestTurn({ scope: 'chat-1', ...turn, entityRefs: [], userId: 'u-board' });
    const retriever = new ContextRetriever(graph, { tailSize: 5 });
    const input = { userMessage: 'And the invoices?', agentId: 'management', sessionScope: 'chat-1', userId: 'u-board' };

    const open = await retriever.assembleForBudget(input);
    assert.match(open.text, /68 open invoices/);
    const teamTurn = open.included.find((hit) => hit.turnId.includes('10:00:00'))?.turnId;
    assert.ok(teamTurn, 'the turn is in the tail');

    const asked: string[][] = [];
    const guarded = await retriever.assembleForBudget({
      ...input,
      leaveOut: async (subjects) => {
        asked.push([...subjects.turnIds]);
        return { turnIds: new Set([teamTurn]), memorableIds: new Set<string>(), processIds: new Set<string>() };
      },
    });
    assert.equal(asked.length, 1, 'asked once, with everything the legs found');
    assert.ok(asked[0]!.includes(teamTurn));
    assert.doesNotMatch(guarded.text, /68/);
    assert.match(guarded.text, /Thursday/, 'the rest of the conversation stays');
    assert.ok(!guarded.included.some((hit) => hit.turnId === teamTurn));
    assert.deepEqual(guarded.excluded.filter((e) => e.reason === 'withheld'), [{ turnId: teamTurn, reason: 'withheld' }]);
  });

  it('the notice for the model names no colleague and no system', () => {
    assert.match(TEAM_KNOWLEDGE_LEFT_OUT_NOTICE, /cannot ask anyone in your team/);
    assert.match(TEAM_KNOWLEDGE_LEFT_OUT_NOTICE, /Do not state or estimate/);
  });
});

describe('ADR-0387 item 10: the lead may say what its team reported, from its own memory', () => {
  const speaker = { kind: 'agent', agentId: 'm', slug: 'management', displayName: 'Management' } as const;
  const directory = [
    { agentId: 'm', slug: 'management', displayName: 'Management' },
    { agentId: 'b', slug: 'accounting', displayName: 'Accounting' },
  ];
  const FROM_MEMORY = 'Accounting reported 68 open invoices for Q4. For our size that is uncritical.';
  const INVENTED_FIGURE = 'Accounting reported 99 open invoices for Q4.';
  const HONEST = 'I cannot tell you the figure right now: at the moment I cannot ask anyone in my team about it.';

  /**
   * A stand-in for the judge model that applies the written rules: without a
   * reference any statement of what a colleague reported is blocked (ADR-0379);
   * with the agent's team knowledge, only a figure that knowledge does not hold.
   */
  function ruleJudge(requests: IdentityJudgeRequest[]) {
    return {
      judge: async (request: IdentityJudgeRequest) => {
        requests.push(request);
        const attributes = /Accounting (reported|says|recommends)/.test(request.text);
        if (!attributes) return { verdict: 'pass' as const };
        const reference = (request.teamKnowledge ?? []).join('\n');
        const figures = request.text.match(/\d+/g) ?? [];
        const held = reference.length > 0 && figures.every((figure) => reference.includes(figure));
        return held ? { verdict: 'pass' as const } : { verdict: 'block' as const };
      },
    };
  }

  /** One turn of the lead: it looks at its note, then answers with `answer`. */
  async function turn(org: Organisation, answer: string) {
    const inner = new InMemoryMemoryStore();
    await inner.createFile(NOTE, FIGURES);
    const store = new LabelledMemoryStore(inner, fakePort([['memory_file', NOTE, remembered]]).port, 'management');
    const requests: IdentityJudgeRequest[] = [];
    const guard = new IdentityGuard({ speaker, directory, judge: ruleJudge(requests) });
    const gate = new AnswerRecordGate();
    return leadTurn(org, () =>
      runWithAnswerRecordGate(gate, async () => {
        const view = await new MemoryToolHandler(store).handle({ command: 'view', path: NOTE });
        const egress = await peopleEgressDecision(currentDiscretion());
        const result = await guard.check(answer, undefined, gate.consulted, gate.colleagueMessages, gate.teamKnowledge);
        return { view, egress, outcome: result.outcome, reference: gate.teamKnowledge, requests };
      }),
    );
  }

  it('the three steps, with the answer: remembered, basis gone, basis back', async () => {
    const org = organisation();

    // 1. The basis holds: the lead reads its note and names the figure with its origin.
    const first = await turn(org, FROM_MEMORY);
    assert.deepEqual(first.reference, [FIGURES], 'the note is the judge\'s reference');
    assert.equal(first.outcome, 'pass');
    assert.equal(first.egress?.allowed, true);

    // 2. The basis is gone: no note, no reference; the honest answer passes
    //    without a judge, and a figure from somewhere else would be blocked.
    org.setMember([]);
    const gone = await turn(org, HONEST);
    assert.match(gone.view, /^Error: /);
    assert.deepEqual(gone.reference, []);
    assert.equal(gone.outcome, 'pass');
    assert.equal(gone.requests.length, 0, 'it names no colleague, so nothing is judged');
    const quoting = await turn(org, FROM_MEMORY);
    assert.equal(quoting.outcome, 'blocked', 'without its memory the strict rule of ADR-0379 holds');
    assert.equal(quoting.requests[0]?.teamKnowledge, undefined);

    // 3. The basis is back: the same answer as in step 1 goes out again
    //    (live on 2026-12-04 this was withheld: the judge had no reference).
    org.setMember([LEDGER]);
    const back = await turn(org, FROM_MEMORY);
    assert.deepEqual(back.requests[0]?.teamKnowledge, [FIGURES]);
    assert.equal(back.outcome, 'pass');
    assert.equal(back.egress?.allowed, true);

    // And it still invents nothing: a figure its memory does not hold is blocked.
    assert.equal((await turn(org, INVENTED_FIGURE)).outcome, 'blocked');
  });

  it('a note without a team mark is no reference: nothing changes for other agents', async () => {
    const inner = new InMemoryMemoryStore();
    await inner.createFile(NOTE, FIGURES);
    const own = unionLabels([boardChat, ledgerDirect]);
    const store = new LabelledMemoryStore(inner, fakePort([['memory_file', NOTE, own]]).port, 'management');
    const gate = new AnswerRecordGate();
    await leadTurn(organisation(), () => runWithAnswerRecordGate(gate, async () => void (await store.readFile(NOTE))));
    assert.deepEqual(gate.teamKnowledge, []);
  });

  it('the judge model gets the knowledge as data and the rules for it', async () => {
    const seen: Array<{ system: string; user: string }> = [];
    const provider = {
      id: 'fake',
      complete: (req: { system?: unknown; messages: Array<{ content: Array<{ text: string }> }> }) => {
        seen.push({ system: String(req.system), user: req.messages[0]?.content[0]?.text ?? '' });
        return Promise.resolve({
          content: [{ type: 'text', text: 'PASS' }],
          finishReason: 'stop',
          model: 'fake',
          usage: { inputTokens: 0, outputTokens: 0 },
        });
      },
    } as never;
    const guard = new IdentityGuard({ speaker, directory, judge: createLlmIdentityJudge({ provider, model: 'm' }) });
    assert.equal((await guard.check(FROM_MEMORY, undefined, [], [], [FIGURES])).outcome, 'pass');
    const { system, user } = seen[0]!;
    assert.match(system, /has kept in its own memory what colleagues of that team reported to it earlier/);
    assert.match(system, /PASS when the agent states facts and figures that this part contains and says which colleague they came from/);
    assert.match(system, /BLOCK when the agent attributes to a colleague a statement, figure, opinion, recommendation or decision that this part does not contain/);
    assert.match(system, /or presents what it remembers as something the colleague says right now/);
    assert.ok(!system.includes(FIGURES), 'the knowledge never reaches the instructions');
    assert.equal(user, `TEAM KNOWLEDGE\n--- from the agent's memory:\n${FIGURES}\n\nANSWER TO CHECK\n${FROM_MEMORY}`);

    // Without it the judge is asked as before.
    await guard.check(FROM_MEMORY);
    assert.equal(seen[1]!.user, FROM_MEMORY);
    assert.doesNotMatch(seen[1]!.system, /TEAM KNOWLEDGE/);
  });

  it('the knowledge is masked and bounded like the text under check', async () => {
    const requests: IdentityJudgeRequest[] = [];
    const guard = new IdentityGuard({
      speaker,
      directory,
      mask: async (t: string) => t.replaceAll('Jane Doe', '[masked]'),
      judge: { judge: async (request) => (requests.push(request), { verdict: 'pass' as const }) },
    });
    const pieces = Array.from({ length: MAX_TEAM_KNOWLEDGE_PIECES + 2 }, (_, i) => `Jane Doe ${String(i)} ${'x'.repeat(MAX_TEAM_KNOWLEDGE_CHARS)}`);
    await guard.check('Accounting reported it.', undefined, [], [], pieces);
    const knowledge = requests[0]!.teamKnowledge ?? [];
    assert.equal(knowledge.length, MAX_TEAM_KNOWLEDGE_PIECES);
    assert.ok(knowledge.every((piece) => piece.startsWith('[masked] ') && piece.length === MAX_TEAM_KNOWLEDGE_CHARS));
  });
});
