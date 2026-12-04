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
  confirmTokenOf,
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
      changes: ['lead_available_to_everyone'],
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
        changes: ['member_grant'],
        confirmed: true,
      });
    }
    assert.equal((await grant(false, [])).ok, true);
    assert.equal((await grant(false, undefined)).ok, true, 'teams not readable: nothing asked for them');
    // The same set again adds nothing.
    assert.equal((await grant(false, ['management'], holds(ODOO))).ok, true);
  });
});

describe('one confirmation never covers a check the operator was not shown', () => {
  const both = (confirmed: boolean) =>
    requireBroadReachConfirmation({
      sources: { ...twoSystems(), leadsForEveryone: async () => ['management'] },
      agent: { id: 'id-hr', slug: 'hr' },
      change: 'grant',
      currentPlugins: holds(),
      // Every connected system at once, to a member of a lead everyone may use.
      proposed: { plugins: holds(ODOO, SEARCH) },
      confirmed,
      actor,
    });

  it('names both checks when a grant makes the agent broad AND reaches everyone through its lead', async () => {
    const gate = await both(false);
    assert.equal(gate.ok, false);
    if (gate.ok) return;
    const body = gate.body as BroadReachRefusalBody;
    assert.deepEqual(body.changes.map((check) => check.change), ['grant', 'member_grant']);
    // The first check stays flat on the body, as before.
    assert.equal(body.change, 'grant');
    assert.equal(body.slug, 'hr');
    assert.equal(body.leads, undefined);
    assert.deepEqual(body.changes[0], { message: body.message, change: 'grant', slug: 'hr', reach: body.reach });
    const team = body.changes[1];
    assert.deepEqual(team?.leads, ['management']);
    assert.deepEqual(team?.exposed?.[0]?.grants, [`plugin:${ODOO}`, `plugin:${SEARCH}`]);
    assert.deepEqual(team?.exposed?.[0]?.systems.map((s) => s.name).sort(), ['Odoo', 'Web search']);
    assert.match(team?.message ?? '', /team of "management"/);
  });

  it('audits every change the confirmation covered', async () => {
    const gate = await both(true);
    assert.equal(gate.ok, true);
    if (!gate.ok) return;
    assert.equal(gate.audit?.action, 'agent.broad_reach_grant');
    const after = gate.audit?.after as { changes: string[]; through_leads: string[]; grants: string[] };
    assert.deepEqual(after.changes, ['grant', 'member_grant']);
    assert.deepEqual(after.through_leads, ['management']);
    assert.deepEqual(after.grants, [`plugin:${ODOO}`, `plugin:${SEARCH}`]);
  });

  it('lists a single check too, at every gate', async () => {
    const memberOnly = await requireBroadReachConfirmation({
      sources: { ...twoSystems(), leadsForEveryone: async () => ['management'] },
      agent: { id: 'id-hr', slug: 'hr' },
      change: 'grant',
      currentPlugins: holds(),
      proposed: { plugins: holds(ODOO) },
      confirmed: false,
      actor,
    });
    const broadOnly = await requireBroadReachConfirmation({
      sources: twoSystems(),
      agent: { id: 'id-hr', slug: 'hr' },
      change: 'grant',
      currentPlugins: holds(),
      proposed: { plugins: holds(ODOO, SEARCH) },
      confirmed: false,
      actor,
    });
    const team = await requireTeamReachConfirmation({
      sources: twoSystems(),
      lead,
      leadForEveryone: true,
      members: [some],
      change: 'team_member',
      confirmed: false,
      actor,
    });
    for (const [gate, expected] of [
      [memberOnly, 'member_grant'],
      [broadOnly, 'grant'],
      [team, 'team_member'],
    ] as const) {
      assert.equal(gate.ok, false);
      if (gate.ok) continue;
      const body = gate.body as BroadReachRefusalBody;
      assert.deepEqual(body.changes.map((check) => check.change), [expected]);
      const { error: _error, changes: _changes, confirmToken: _token, ...flat } = body;
      assert.deepEqual(body.changes[0], flat, 'the flat fields are the first entry');
    }
  });
});

describe('ADR-0388: a confirmation is tied to the checks that were shown', () => {
  const grant = (input: { confirmed: boolean; confirmToken?: string; leads: string[]; plugins: string[] }) =>
    requireBroadReachConfirmation({
      sources: { ...twoSystems(), leadsForEveryone: async () => input.leads },
      agent: { id: 'id-hr', slug: 'hr' },
      change: 'grant',
      currentPlugins: holds(),
      proposed: { plugins: holds(...input.plugins) },
      confirmed: input.confirmed,
      ...(input.confirmToken !== undefined ? { confirmToken: input.confirmToken } : {}),
      actor,
    });
  const tokenOf = async (leads: string[], plugins: string[]): Promise<string> => {
    const gate = await grant({ confirmed: false, leads, plugins });
    assert.equal(gate.ok, false);
    return gate.ok ? '' : (gate.body as BroadReachRefusalBody).confirmToken;
  };

  it('passes when the token is for what applies now', async () => {
    const token = await tokenOf(['management'], [ODOO]);
    assert.match(token, /^brc1:[0-9a-f]{64}$/);
    const gate = await grant({ confirmed: true, confirmToken: token, leads: ['management'], plugins: [ODOO] });
    assert.equal(gate.ok, true);
  });

  it('holds the request again when something changed since the refusal was shown', async () => {
    const token = await tokenOf(['management'], [ODOO]);
    // Since then the agent got a second lead everyone may use.
    const more = await grant({ confirmed: true, confirmToken: token, leads: ['management', 'finance'], plugins: [ODOO] });
    assert.equal(more.ok, false);
    if (more.ok) return;
    const body = more.body as BroadReachRefusalBody;
    assert.equal(body.staleConfirmation, true);
    assert.deepEqual(body.changes[0]?.leads, ['management', 'finance']);
    assert.notEqual(body.confirmToken, token, 'the new checks have a token of their own');
    // …or the same request now also makes the agent's reach broad.
    const second = await grant({ confirmed: true, confirmToken: token, leads: ['management'], plugins: [ODOO, SEARCH] });
    assert.equal(second.ok, false);
    if (second.ok) return;
    assert.deepEqual((second.body as BroadReachRefusalBody).changes.map((c) => c.change), ['grant', 'member_grant']);
    // The new token confirms the new state.
    const again = await grant({ confirmed: true, confirmToken: body.confirmToken, leads: ['management', 'finance'], plugins: [ODOO] });
    assert.equal(again.ok, true);
  });

  it('is the same for the same checks whatever their order, and leaves the prose out', async () => {
    const a = await tokenOf(['management', 'finance'], [ODOO, SEARCH]);
    const b = await tokenOf(['finance', 'management'], [SEARCH, ODOO]);
    assert.equal(a, b);
    const gate = await grant({ confirmed: false, leads: ['management'], plugins: [ODOO] });
    if (gate.ok) return;
    const body = gate.body as BroadReachRefusalBody;
    const reworded = body.changes.map((check) => ({ ...check, message: 'something else' }));
    assert.equal(confirmTokenOf(reworded), body.confirmToken);
    assert.equal(confirmTokenOf([...body.changes].reverse()), body.confirmToken);
  });

  it('without a token an older client confirms what applies now; with nothing left to confirm a token is no obstacle', async () => {
    assert.equal((await grant({ confirmed: true, leads: ['management'], plugins: [ODOO] })).ok, true);
    const token = await tokenOf(['management'], [ODOO]);
    assert.equal((await grant({ confirmed: true, confirmToken: token, leads: [], plugins: [ODOO] })).ok, true);
  });

  it('holds at the team gate too', async () => {
    const ask = (confirmed: boolean, members: (typeof some)[], confirmToken?: string) =>
      requireTeamReachConfirmation({
        sources: twoSystems(),
        lead,
        leadForEveryone: true,
        members,
        change: 'lead_available_to_everyone',
        confirmed,
        ...(confirmToken !== undefined ? { confirmToken } : {}),
        actor,
      });
    const shown = await ask(false, [some]);
    assert.equal(shown.ok, false);
    if (shown.ok) return;
    assert.equal((await ask(true, [some], shown.body.confirmToken)).ok, true);
    // A second member joined the team before the operator confirmed.
    const changed = await ask(true, [some, everything], shown.body.confirmToken);
    assert.equal(changed.ok, false);
    if (changed.ok) return;
    assert.equal(changed.body.staleConfirmation, true);
    assert.deepEqual(changed.body.members, ['hr', 'accounting']);
  });
});

