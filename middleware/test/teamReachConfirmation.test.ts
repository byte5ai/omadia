/**
 * #2054 / ADR-0384 — a lead reaches its members with the members' own rights
 * (ADR-0387). A member with access to every connected system under a lead
 * everyone may use is that access for everyone: the operator confirms it
 * (`confirmBroadReach: true`), and the confirmation is audited.
 */

import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';

import { BROAD_REACH_CONFIRMATION_REQUIRED, requireTeamReachConfirmation } from '../src/agents/broadReachGate.js';
import { TWO_SYSTEMS, twoSystems } from './_helpers/twoConnectedSystems.js';

const ODOO = TWO_SYSTEMS[0];
const SEARCH = TWO_SYSTEMS[1];

const holds = (...ids: string[]) => ids.map((pluginId) => ({ pluginId, enabled: true }));
const lead = { id: 'id-management', slug: 'management' };
const everything = { id: 'id-accounting', slug: 'accounting', plugins: holds(ODOO, SEARCH) };
const some = { id: 'id-hr', slug: 'hr', plugins: holds(ODOO) };
const actor = { email: 'op@example.org' };

describe('team reach confirmation', () => {
  it('asks when a member with every system joins a lead everyone may use', async () => {
    const gate = await requireTeamReachConfirmation({
      sources: twoSystems(),
      lead,
      leadForEveryone: true,
      members: [everything],
      change: 'team_member',
      confirmed: false,
      actor,
    });
    assert.equal(gate.ok, false);
    if (gate.ok) return;
    assert.equal(gate.status, 409);
    assert.equal(gate.body.error, BROAD_REACH_CONFIRMATION_REQUIRED);
    assert.equal(gate.body.change, 'team_member');
    assert.equal(gate.body.lead, 'management');
    assert.equal(gate.body.slug, 'accounting');
    assert.deepEqual(gate.body.members, ['accounting']);
    assert.equal(gate.body.reach.broad, true);
    assert.match(gate.body.message, /confirmBroadReach/);
  });

  it('passes confirmed, with the audit entry to record after the write', async () => {
    const gate = await requireTeamReachConfirmation({
      sources: twoSystems(),
      lead,
      leadForEveryone: true,
      members: [some, everything],
      change: 'lead_available_to_everyone',
      confirmed: true,
      actor,
    });
    assert.equal(gate.ok, true);
    if (!gate.ok) return;
    assert.equal(gate.audit?.action, 'agent.broad_reach_team');
    assert.equal(gate.audit?.target, 'agent:id-management');
    assert.deepEqual(gate.audit?.after, {
      lead: 'management',
      members: ['accounting'],
      change: 'lead_available_to_everyone',
      confirmed: true,
    });
  });

  it('asks nobody when the lead is for named people, or no member has every system', async () => {
    for (const input of [
      { leadForEveryone: false, members: [everything] },
      { leadForEveryone: true, members: [some] },
      { leadForEveryone: true, members: [] },
    ]) {
      const gate = await requireTeamReachConfirmation({
        sources: twoSystems(),
        lead,
        ...input,
        change: 'team_member',
        confirmed: false,
        actor,
      });
      assert.deepEqual(gate, { ok: true, audit: undefined });
    }
  });
});
