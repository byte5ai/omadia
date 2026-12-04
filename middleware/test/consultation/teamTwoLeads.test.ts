/**
 * ADR-0387 with ADR-0384 as changed on 2026-12-04 (owner decision: an agent
 * may have several leads) — everything a team assignment permits is decided
 * per edge lead → member:
 *
 *  - each lead of a member is offered it and may ask it, with its own budgets;
 *  - the person must be allowed to use the lead that ASKS, not just any lead
 *    of that member;
 *  - removing one edge ends it for that lead only;
 *  - what a lead remembers of the member's systems (`viaTeam`, item 9) rests
 *    on that lead's own members: another lead of the same member changes
 *    nothing.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { ChatTurnInput, SemanticAnswer } from '@idaria/channel-sdk';
import {
  createConsultTool,
  currentConsultation,
  readersOf,
  runAsRoutedSender,
  turnContext,
  unionLabels,
  type ConsultRequest,
  type DiscretionLabel,
} from '@idaria/orchestrator';

import {
  createConsultationBroker,
  type ConsultRegistryEntry,
} from '../../src/consultation/consultationBroker.js';
import { COLLEAGUE_HIDDEN_MESSAGE } from '../../src/consultation/contributionDelivery.js';
import { webPersonaDelivery } from '../_helpers/contributionDelivery.js';

const LEDGER = '@idaria/agent-odoo-accounting';
const CHAT = 'teams:dm-board';
const readers = readersOf(['u-board']);
const chatLabel: DiscretionLabel = { kind: 'context', key: CHAT, readers };
/** May use management only. */
const BOARD = { channelType: 'teams', principal: 'user:board@example.com' } as const;
/** May use finance only. */
const CONTROLLER = { channelType: 'teams', principal: 'user:controller@example.com' } as const;

const PERSONAL = { channelType: 'teams', scope: { kind: 'personal', userId: 'aad-board' } } as ConsultRequest['origin'];

/** management (m) and finance (f) both lead accounting (b); only accounting holds the ledger. */
function twoLeads() {
  const edges = new Set(['m>b', 'f>b']);
  const slugOf: Record<string, string> = { m: 'management', f: 'finance', b: 'accounting', c: 'clerk', l: 'legal' };
  const ran: string[] = [];
  const told: string[] = [];
  const started: Array<{ from: string; to: string }> = [];
  const exhausted = new Set<string>();
  const agent = (id: string, plugins: string[]): ConsultRegistryEntry => ({
    agent: { id, slug: slugOf[id]!, name: slugOf[id]!, identityLanguage: 'en' },
    plugins: plugins.map((pluginId) => ({ pluginId, enabled: true })),
    built: {
      bundle: {
        agent: {
          async chat(input: ChatTurnInput): Promise<SemanticAnswer> {
            const scope = currentConsultation();
            assert.ok(scope);
            told.push(input.userMessage);
            ran.push(`${scope.fromAgentSlug}>${scope.agentSlug}`);
            scope.result.labels = unionLabels([chatLabel, { kind: 'source', system: LEDGER, restricted: true }]);
            scope.result.wireAnswer = '68 invoices are open.';
            scope.result.wireSurrogateFree = true;
            scope.result.shielded = true;
            return { text: '68 invoices are open.' } as SemanticAnswer;
          },
        },
      },
    },
  });
  const entries = new Map([
    ['management', agent('m', [])],
    ['finance', agent('f', [])],
    ['accounting', agent('b', [LEDGER])],
    // Not in anybody's team at first.
    ['clerk', agent('c', [LEDGER])],
    // No team: finance holds an ordinary grant for it, and the controller may address it.
    ['legal', agent('l', [])],
  ]);
  const broker = createConsultationBroker({
    getDelivery: webPersonaDelivery,
    store: {
      // No switch and no grant row anywhere: only the assignment permits.
      getSwitches: async (id: string) => ({ consultable: id === 'l', mayConsult: id === 'f' }),
      getGrant: async (_from: string, to: string) =>
        to === 'l'
          ? { channelScope: null, allowedCapabilities: [], memoryAccess: 'none', disclosure: {}, maxCallsPerTurn: 2, maxCallsPerDay: 50 }
          : undefined,
      startCall: async (call: { fromAgentId: string; toAgentId: string }) => {
        if (exhausted.has(`${call.fromAgentId}>${call.toAgentId}`)) return false;
        started.push({ from: call.fromAgentId, to: call.toAgentId });
        return true;
      },
      finishCall: async () => undefined,
      listActivePairs: async () => [{ fromSlug: 'finance', toSlug: 'legal' }],
    } as never,
    getRegistry: () => ({ get: (slug: string) => entries.get(slug), instanceDefaultSlug: () => undefined }) as never,
    isAvailableTo: (agentId, sender) =>
      (agentId === 'm' && sender.principal === BOARD.principal) ||
      ((agentId === 'f' || agentId === 'l') && sender.principal === CONTROLLER.principal),
    leadsMember: async (lead, member) => edges.has(`${lead}>${member}`),
    listLeadPairs: async () =>
      [...edges].map((edge) => {
        const [lead, member] = edge.split('>') as [string, string];
        return { lead: slugOf[lead]!, member: slugOf[member]! };
      }),
    log: () => undefined,
  });
  const inTurn = <T,>(sender: typeof BOARD | typeof CONTROLLER, fn: () => Promise<T>): Promise<T> =>
    turnContext.run(
      {
        turnId: 'turn-1',
        turnDate: '2026-12-04',
        audienceFloor: async () => ({ capabilities: new Set<string>() }) as never,
        // The person's own chat: the room that is told the team.
        consultation: { origin: PERSONAL, readableFrom: [], contributions: [], calls: 0, sequence: 0 } as never,
      },
      () => runAsRoutedSender(sender, fn),
    );
  const ask = (lead: 'management' | 'finance', sender: typeof BOARD | typeof CONTROLLER, toAgentSlug = 'accounting') =>
    inTurn(sender, () =>
      broker.consult({
        fromAgentSlug: lead,
        fromTurnId: 'turn-1',
        toAgentSlug,
        request: 'How many invoices are open?',
        callsThisTurn: 0,
        sequence: 1,
        origin: PERSONAL,
        labels: unionLabels([chatLabel]),
        contextKey: CHAT,
        readers,
      } as ConsultRequest),
    );
  const offered = (lead: string, sender: typeof BOARD | typeof CONTROLLER) =>
    inTurn(sender, async () => broker.targetsFor(lead).map((target) => target.slug));
  /** What the lead's model reads: the `consult` tool description of this turn. */
  const described = (lead: string, sender: typeof BOARD | typeof CONTROLLER) =>
    inTurn(sender, async () => createConsultTool(broker, lead).spec.description);
  const targets = (lead: string, sender: typeof BOARD | typeof CONTROLLER) =>
    inTurn(sender, async () => broker.targetsFor(lead));
  return { broker, ask, offered, described, targets, edges, ran, told, started, exhausted };
}

const refusedAs = (out: Awaited<ReturnType<ReturnType<typeof twoLeads>['ask']>>) =>
  out.kind === 'refused' ? out.reason : out.kind;

describe('ADR-0387 with several leads: a team consultation is decided per edge', () => {
  it('each lead of a member is offered it and asks it, the member answering with its own rights', async () => {
    const team = twoLeads();
    await team.broker.refresh();
    assert.deepEqual(await team.offered('management', BOARD), ['accounting']);
    assert.deepEqual(await team.offered('finance', CONTROLLER), ['legal', 'accounting']);

    const viaManagement = await team.ask('management', BOARD);
    const viaFinance = await team.ask('finance', CONTROLLER);
    assert.equal(refusedAs(viaManagement), 'answered');
    assert.equal(refusedAs(viaFinance), 'answered');
    assert.deepEqual(team.ran, ['management>accounting', 'finance>accounting']);
    // Item 9 — for each lead the member's source is marked as read through the team.
    for (const out of [viaManagement, viaFinance]) {
      assert.ok(out.kind === 'answered');
      assert.deepEqual(
        out.labels.labels.filter((label) => label.kind === 'source'),
        [{ kind: 'source', system: LEDGER, restricted: true, viaTeam: true }],
      );
    }
  });

  it('the person must be allowed to use the lead that asks, not just any lead of the member', async () => {
    const team = twoLeads();
    await team.broker.refresh();
    // The board may use management. Through finance it reaches nobody.
    const crossed = await team.ask('finance', BOARD);
    assert.ok(crossed.kind === 'refused');
    assert.equal(crossed.reason, 'not_available');
    assert.equal(crossed.message, COLLEAGUE_HIDDEN_MESSAGE);
    assert.equal(refusedAs(await team.ask('management', CONTROLLER)), 'not_available');
    assert.deepEqual(team.ran, [], 'the member never ran');
    assert.deepEqual(await team.offered('finance', BOARD), [], 'and is not offered either');
    assert.deepEqual(await team.offered('management', CONTROLLER), []);
  });

  it('budgets are kept per edge: one lead at its daily limit does not stop the other', async () => {
    const team = twoLeads();
    team.exhausted.add('m>b');
    assert.equal(refusedAs(await team.ask('management', BOARD)), 'day_budget');
    assert.equal(refusedAs(await team.ask('finance', CONTROLLER)), 'answered');
    assert.deepEqual(team.started, [{ from: 'f', to: 'b' }], 'the ledger names the asking lead');
  });

  it('removing one edge ends it for that lead only, with the next call', async () => {
    const team = twoLeads();
    team.edges.delete('m>b');
    await team.broker.refresh();
    assert.equal(refusedAs(await team.ask('management', BOARD)), 'not_available', 'no team: the old rules, hidden');
    assert.deepEqual(await team.offered('management', BOARD), []);
    assert.equal(refusedAs(await team.ask('finance', CONTROLLER)), 'answered');
    assert.deepEqual(team.ran, ['finance>accounting']);
  });

  it('item 9: what a lead reaches rests on its own members, whoever else leads them', async () => {
    const team = twoLeads();
    const reach = async (slug: string) => [...(await team.broker.reachableSystemsFor!(slug))];
    assert.deepEqual(await reach('management'), [LEDGER]);
    assert.deepEqual(await reach('finance'), [LEDGER]);
    // Accounting leaves management's team and stays in finance's: management's
    // remembered figures lose their basis, finance's keep it.
    team.edges.delete('m>b');
    assert.deepEqual(await reach('management'), []);
    assert.deepEqual(await reach('finance'), [LEDGER]);
  });
});

describe('ADR-0387 item 12: a lead learns its team from the kernel, each turn', () => {
  const TEAM_HEADING = /The members of your team, as of this turn\. You lead them\./;

  it('the tool description names the team of this turn, apart from other colleagues', async () => {
    const team = twoLeads();
    await team.broker.refresh();
    const finance = await team.described('finance', CONTROLLER);
    assert.match(finance, TEAM_HEADING);
    assert.match(finance, /takes precedence over anything your instructions or your memory say about who is in your team:\n- accounting: accounting\nOther colleagues you may consult \(not in your team\):\n- legal: legal$/);
    assert.deepEqual(await team.targets('finance', CONTROLLER), [
      { slug: 'legal', displayName: 'legal' },
      { slug: 'accounting', displayName: 'accounting', teamMember: true },
    ]);
    // The other lead of the same member reads its own team, nothing of finance's.
    const management = await team.described('management', BOARD);
    assert.match(management, /who is in your team:\n- accounting: accounting$/);
    assert.doesNotMatch(management, /legal|Other colleagues/);
  });

  it('a member added later is in the list of its lead with the next turn, and in no other', async () => {
    const team = twoLeads();
    await team.broker.refresh();
    assert.doesNotMatch(await team.described('finance', CONTROLLER), /clerk/);
    // The operator hangs the clerk under finance; the team routes refresh the broker.
    team.edges.add('f>c');
    await team.broker.refresh();
    assert.match(await team.described('finance', CONTROLLER), /who is in your team:\n- accounting: accounting\n- clerk: clerk\nOther colleagues/);
    assert.doesNotMatch(await team.described('management', BOARD), /clerk/);
    assert.equal(refusedAs(await team.ask('finance', CONTROLLER, 'clerk')), 'answered');
    // And it leaves the list again with the edge.
    team.edges.delete('f>c');
    await team.broker.refresh();
    assert.doesNotMatch(await team.described('finance', CONTROLLER), /clerk/);
  });

  it('nothing is said about a team to a person who may not use the lead (ADR-0382)', async () => {
    const team = twoLeads();
    await team.broker.refresh();
    assert.deepEqual(await team.targets('finance', BOARD), [], 'no member and no colleague is listed');
    // Without a team the description is the one every agent gets.
    team.edges.delete('f>b');
    await team.broker.refresh();
    const plain = await team.described('finance', CONTROLLER);
    assert.doesNotMatch(plain, TEAM_HEADING);
    assert.match(plain, /Colleagues you may consult:\n- legal: legal$/);
  });

  it('the member is told that its lead asks, and only in a team consultation', async () => {
    const team = twoLeads();
    await team.ask('management', BOARD);
    await team.ask('finance', CONTROLLER);
    assert.match(team.told[0]!, /^Your colleague management, who leads a team you are a member of, asks you for a contribution/);
    assert.match(team.told[1]!, /^Your colleague finance, who leads a team you are a member of, asks you/);
    // An ordinary consultation says nothing of a team.
    assert.equal(refusedAs(await team.ask('finance', CONTROLLER, 'legal')), 'answered');
    assert.match(team.told[2]!, /^Your colleague finance asks you for a contribution/);
  });
});
