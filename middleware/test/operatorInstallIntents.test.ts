/**
 * ADR-0386 — the note of an operator who asked the kernel to install an
 * agent: taken once, for that agent and room only, and not after it aged out.
 */

import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';

import { OperatorInstallIntents } from '../src/agentTeams/operatorInstallIntents.js';

describe('operator install intents', () => {
  it('is taken once, for the agent and room it was noted for', () => {
    const intents = new OperatorInstallIntents(() => 0);
    intents.note('lead', 'teams', 'Team-1', 'user:olga@example.org');
    assert.equal(intents.take('other', 'teams', ['team-1']), undefined);
    assert.equal(intents.take('lead', 'teams', ['team-2']), undefined);
    assert.equal(intents.take('lead', 'slack', ['team-1']), undefined);
    assert.equal(intents.take('lead', 'teams', ['conversation', 'team-1']), 'user:olga@example.org');
    assert.equal(intents.take('lead', 'teams', ['team-1']), undefined);
  });

  it('forgets a note that aged out', () => {
    const clock = { now: 0 };
    const intents = new OperatorInstallIntents(() => clock.now, 1_000);
    intents.note('lead', 'teams', 'team-1', 'user:olga@example.org');
    clock.now = 1_001;
    assert.equal(intents.take('lead', 'teams', ['team-1']), undefined);
  });
});
