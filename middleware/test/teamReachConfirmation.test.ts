/**
 * #2054 / ADR-0384 — a lead reaches its members with the members' own rights
 * (ADR-0387). Whatever a member holds beyond the base modules is, under a lead
 * everyone may use, reachable by everyone: the operator confirms it
 * (`confirmBroadReach: true`) when the member joins, when the lead becomes
 * available to everyone, and when such a member is granted something later.
 */

import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';

import {
  BROAD_REACH_CONFIRMATION_REQUIRED,
  requireBroadReachConfirmation,
  requireTeamReachConfirmation,
  type BroadReachRefusalBody,
} from '../src/agents/broadReachGate.js';
import { TWO_SYSTEMS, twoSystems } from './_helpers/twoConnectedSystems.js';

const ODOO = TWO_SYSTEMS[0];
const SEARCH = TWO_SYSTEMS[1];

const holds = (...ids: string[]) => ids.map((pluginId) => ({ pluginId, enabled: true }));
const lead = { id: 'id-management', slug: 'management' };
const everything = { id: 'id-accounting', slug: 'accounting', plugins: holds(ODOO, SEARCH) };
const some = { id: 'id-hr', slug: 'hr', plugins: holds(ODOO) };
const actor = { email: 'op@example.org' };

const none = { id: 'id-clerk', slug: 'clerk', plugins: holds() };

describe('team reach confirmation', () => {
  it('asks when a member that holds anything beyond the base modules joins a lead everyone may use', async () => {
    const gate = await requireTeamReachConfirmation({
      sources: twoSystems(),
      lead,
      leadForEveryone: true,
      // One system of two: not "every connected system", and still asked for.
      members: [some],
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
    assert.equal(gate.body.slug, 'hr');
    assert.deepEqual(gate.body.members, ['hr']);
    assert.equal(gate.body.reach.broad, false);
    // What everyone would reach: the member's grants and the systems they open.
    assert.deepEqual(gate.body.exposed, [
      { member: 'hr', grants: [`plugin:${ODOO}`], systems: [{ key: `plugin:${ODOO}`, name: 'Odoo' }] },
    ]);
    assert.match(gate.body.message, /confirmBroadReach/);
  });

  it('passes confirmed, with the audit entry to record after the write', async () => {
    const gate = await requireTeamReachConfirmation({
      sources: twoSystems(),
      lead,
      leadForEveryone: true,
      members: [none, some, everything],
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
      members: ['hr', 'accounting'],
      grants: { hr: [`plugin:${ODOO}`], accounting: [`plugin:${ODOO}`, `plugin:${SEARCH}`] },
      change: 'lead_available_to_everyone',
      confirmed: true,
    });
  });

  it('asks nobody when the lead is for named people, or no member holds anything', async () => {
    for (const input of [
      { leadForEveryone: false, members: [everything] },
      { leadForEveryone: true, members: [none] },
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

describe('a grant to a member of a lead everyone may use', () => {
  const grant = (confirmed: boolean, leads: string[] | undefined, current = holds()) =>
    requireBroadReachConfirmation({
      sources: { ...twoSystems(), ...(leads ? { leadsForEveryone: async () => leads } : {}) },
      agent: { id: 'id-hr', slug: 'hr' },
      change: 'grant',
      currentPlugins: current,
      proposed: { plugins: [...current, ...holds(ODOO)] },
      confirmed,
      actor,
    });

  it('asks, names the leads and what the grant opens, and cannot be avoided by granting after the assignment', async () => {
    const gate = await grant(false, ['management']);
    assert.equal(gate.ok, false);
    if (gate.ok) return;
    const body = gate.body as BroadReachRefusalBody;
    assert.equal(body.error, BROAD_REACH_CONFIRMATION_REQUIRED);
    assert.equal(body.change, 'member_grant');
    assert.equal(body.slug, 'hr');
    assert.deepEqual(body.leads, ['management']);
    assert.deepEqual(body.exposed, [
      { member: 'hr', grants: [`plugin:${ODOO}`], systems: [{ key: `plugin:${ODOO}`, name: 'Odoo' }] },
    ]);
  });

  it('passes confirmed and audits it; asks nobody without such a lead or without a new grant', async () => {
    const confirmed = await grant(true, ['management']);
    assert.equal(confirmed.ok, true);
    if (confirmed.ok) {
      assert.equal(confirmed.audit?.action, 'agent.broad_reach_team');
      assert.deepEqual(confirmed.audit?.after, {
        member: 'hr',
        leads: ['management'],
        grants: [`plugin:${ODOO}`],
        change: 'member_grant',
        confirmed: true,
      });
    }
    assert.equal((await grant(false, [])).ok, true);
    assert.equal((await grant(false, undefined)).ok, true, 'teams not readable: nothing asked for them');
    // The same set again adds nothing.
    assert.equal((await grant(false, ['management'], holds(ODOO))).ok, true);
  });
});
