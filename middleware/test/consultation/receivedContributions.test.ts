/**
 * ADR-0390 — what a turn keeps of its colleagues' contributions: exactly what
 * the kernel's own header says was delivered, and the wording only when the
 * turn's model read one.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { AgentSpeaker, Contribution } from '@idaria/plugin-api';

import {
  contributionModelText,
  splitContributionModelText,
} from '../../packages/harness-orchestrator/src/consultation/consultTool.js';
import {
  MAX_KEPT_CONTRIBUTION_CHARS,
  MAX_KEPT_CONTRIBUTIONS,
  deliveredContributionOf,
  noteReceivedContribution,
  receivedContributionsField,
  type ReceivedContributions,
} from '../../packages/harness-orchestrator/src/consultation/receivedContributions.js';
import { withoutAnswer } from '../../packages/harness-orchestrator/src/identityGuard/answerRecordGate.js';

const speaker = (displayName: string): AgentSpeaker => ({ kind: 'agent', agentId: 'h', slug: 'hr', displayName });
const delivered = (id: string, name: string): Contribution => ({
  id,
  speaker: speaker(name),
  text: 'Born 1987.',
  status: 'delivered',
});
const headerOf = (text: string): string => splitContributionModelText(text)!.header;

describe('ADR-0390: the header of a delivered contribution names id and colleague', () => {
  it('reads every delivered view the kernel writes', () => {
    const c = delivered('c1', 'Lohnbert');
    for (const view of [undefined, { kind: 'withheld' as const }, { kind: 'readable' as const, text: 'Born 1987.' }]) {
      assert.deepEqual(deliveredContributionOf(headerOf(contributionModelText(c, view))), { id: 'c1', speaker: 'Lohnbert' });
    }
  });

  it('keeps a name that holds a colon or an apostrophe whole', () => {
    const c = delivered('c2', "HR: People's desk");
    assert.deepEqual(deliveredContributionOf(headerOf(contributionModelText(c))), { id: 'c2', speaker: "HR: People's desk" });
  });

  it('does not read a failed contribution or any other text', () => {
    const failed: Contribution = { ...delivered('c3', 'Lohnbert'), status: 'failed' };
    assert.equal(deliveredContributionOf(headerOf(contributionModelText(failed))), undefined);
    assert.equal(deliveredContributionOf('[contribution c1 from Lohnbert: something else]'), undefined);
    assert.equal(deliveredContributionOf('Error: consultation refused'), undefined);
  });
});

describe('ADR-0390: noting what the model received', () => {
  const header = headerOf(contributionModelText(delivered('c1', 'Lohnbert'), { kind: 'readable', text: 'x' }));

  it('keeps the wording the model read, and only the fact when it read none', () => {
    const received: ReceivedContributions = new Map();
    noteReceivedContribution(received, header, undefined);
    assert.deepEqual(receivedContributionsField(received), { colleagueContributions: [{ speaker: 'Lohnbert' }] });
    noteReceivedContribution(received, header, '  Born [masked:date].  ');
    assert.deepEqual(receivedContributionsField(received), {
      colleagueContributions: [{ speaker: 'Lohnbert', text: 'Born [masked:date].' }],
    });
    // A later bare note (the same call seen again) does not take the wording away.
    noteReceivedContribution(received, header, undefined);
    assert.equal(received.get('c1')?.text, 'Born [masked:date].');
  });

  it('bounds the wording and the number of contributions', () => {
    const received: ReceivedContributions = new Map();
    noteReceivedContribution(received, header, 'x'.repeat(MAX_KEPT_CONTRIBUTION_CHARS + 50));
    assert.equal(received.get('c1')?.text?.length, MAX_KEPT_CONTRIBUTION_CHARS);
    for (let i = 2; i <= MAX_KEPT_CONTRIBUTIONS + 3; i += 1) {
      noteReceivedContribution(received, headerOf(contributionModelText(delivered(`c${String(i)}`, 'Belegbert'))), 'y');
    }
    assert.equal(received.size, MAX_KEPT_CONTRIBUTIONS);
  });

  it('notes nothing without a state, for a failed contribution, or for an empty turn', () => {
    noteReceivedContribution(undefined, header, 'x');
    const received: ReceivedContributions = new Map();
    const failed: Contribution = { ...delivered('c9', 'Lohnbert'), status: 'failed' };
    noteReceivedContribution(received, headerOf(contributionModelText(failed)), 'x');
    assert.deepEqual(receivedContributionsField(received), {});
    assert.deepEqual(receivedContributionsField(undefined), {});
  });
});

describe('ADR-0390: a refused answer keeps no contribution', () => {
  it('withoutAnswer drops them with the text', () => {
    const row = withoutAnswer({
      scope: 's',
      userMessage: 'q',
      assistantAnswer: 'a',
      colleagueContributions: [{ speaker: 'Lohnbert', text: 'Born 1987.' }],
    });
    assert.equal(row.assistantAnswer, '');
    assert.equal('colleagueContributions' in row, false);
  });
});
