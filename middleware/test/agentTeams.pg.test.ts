/**
 * ADR-0384 / ADR-0386 — agent teams against a real Postgres: migration 0130
 * applies twice, the store holds "several leads, no cycle" (migration 0132), a
 * deleted agent has no team, the `team` revision is claimed on the lead, and
 * the co-invitation record keeps one row per (conversation, lead, member).
 *
 * Applies the ACTUAL migration on a minimal `agents` table in its own schema;
 * skips cleanly when no test Postgres is reachable.
 */
import { strict as assert } from 'node:assert';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { Pool } from 'pg';

import { probePgTest } from './_helpers/pgTestDb.js';

import {
  AgentConfigRevisionConflictError,
  ConfigStore,
} from '../packages/harness-orchestrator/src/registry/configStore.js';
import { AgentTeamStore, TeamMembershipError } from '../src/agentTeams/agentTeamStore.js';

const { url: PG_URL, reachable: pgAvailable } = await probePgTest({
  label: 'agentTeams',
  vars: ['GRAPH_PG_TEST_URL', 'MEMORY_PG_TEST_URL', 'DATABASE_URL'],
  timeoutMs: 1_500,
});

const MIGRATION = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'migrations', '0130_agent_teams.sql');
const ROOMS_MIGRATION = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'migrations', '0131_team_invite_rooms.sql');
const MANY_LEADS_MIGRATION = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'migrations', '0132_agent_teams_many_leads.sql');
const PRESENCE_MIGRATION = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'migrations', '0133_agent_room_presence.sql');
const PENDING_MIGRATION = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'migrations', '0134_team_invite_removal_pending.sql');
const SCHEMA = `agentteams_${String(process.pid)}`;

describe('agent teams (pg, ADR-0384/0386)', { skip: !pgAvailable }, () => {
  let pool: Pool;
  let teams: AgentTeamStore;
  let config: ConfigStore;
  const ids: Record<string, string> = {};

  before(async () => {
    // `options` sets the schema per connection before any query runs.
    pool = new Pool({ connectionString: PG_URL, max: 4, options: `-c search_path=${SCHEMA}` });
    await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await pool.query(`CREATE SCHEMA ${SCHEMA}`);
    await pool.query(`
      CREATE TABLE ${SCHEMA}.agents (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        slug text NOT NULL UNIQUE,
        name text NOT NULL,
        deleted_at timestamptz,
        config_revisions jsonb NOT NULL DEFAULT '{}'::jsonb
      )`);
    for (const file of [MIGRATION, ROOMS_MIGRATION, MANY_LEADS_MIGRATION, PRESENCE_MIGRATION, PENDING_MIGRATION]) {
      const sql = await readFile(file, 'utf8');
      await pool.query(sql);
      await pool.query(sql);
    }
    teams = new AgentTeamStore(pool);
    config = new ConfigStore(pool);
  });

  after(async () => {
    await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`).catch(() => undefined);
    await pool.end();
  });

  beforeEach(async () => {
    await pool.query('TRUNCATE agents CASCADE');
    for (const slug of ['management', 'accounting', 'hr', 'clerk']) {
      const { rows } = await pool.query<{ id: string }>(
        'INSERT INTO agents (slug, name) VALUES ($1, $1) RETURNING id',
        [slug],
      );
      ids[slug] = rows[0]?.id ?? '';
    }
  });

  const id = (slug: string): string => ids[slug] ?? '';

  it('adds members, lists them from both ends, and is idempotent', async () => {
    const first = await teams.addMember(id('management'), id('accounting'), 'op@example.org');
    assert.equal(first.created, true);
    assert.equal(first.edge.createdBy, 'op@example.org');
    await teams.addMember(id('management'), id('hr'), 'op@example.org');
    const again = await teams.addMember(id('management'), id('hr'), 'someone-else');
    assert.equal(again.created, false);
    assert.equal(again.edge.createdBy, 'op@example.org');

    assert.deepEqual(
      (await teams.membersOf(id('management'))).map((e) => e.memberAgentId),
      [id('accounting'), id('hr')],
    );
    assert.deepEqual((await teams.leadsOf(id('hr'))).map((e) => e.leadAgentId), [id('management')]);
    assert.deepEqual(await teams.leadsOf(id('management')), []);
    assert.equal(await teams.isLeadOf(id('management'), id('hr')), true);
    assert.equal(await teams.isLeadOf(id('hr'), id('management')), false);
    assert.equal((await teams.listEdges()).length, 2);
  });

  it('lets an agent have several leads (migration 0132); the pair stays unique', async () => {
    await teams.addMember(id('management'), id('accounting'), 'op');
    const second = await teams.addMember(id('hr'), id('accounting'), 'op');
    assert.equal(second.created, true);
    assert.deepEqual(
      (await teams.leadsOf(id('accounting'))).map((e) => e.leadAgentId),
      [id('management'), id('hr')],
      'oldest edge first',
    );
    assert.equal(await teams.isLeadOf(id('hr'), id('accounting')), true);
    assert.equal((await teams.addMember(id('hr'), id('accounting'), 'again')).created, false);
    // The primary key holds the pair for a writer that skips the store.
    await assert.rejects(
      pool.query(`INSERT INTO agent_team_members (lead_agent_id, member_agent_id, created_by) VALUES ($1, $2, 'x')`, [
        id('hr'),
        id('accounting'),
      ]),
      /agent_team_members_pkey/,
    );
    // A cycle through the second lead is refused like one through the first.
    await teams.addMember(id('accounting'), id('clerk'), 'op');
    await assert.rejects(teams.addMember(id('clerk'), id('hr'), 'op'), (err: unknown) => {
      assert.ok(err instanceof TeamMembershipError);
      assert.equal(err.code, 'team_cycle');
      return true;
    });
    // Leaving one team keeps the other.
    await teams.removeMember(id('management'), id('accounting'));
    assert.deepEqual((await teams.leadsOf(id('accounting'))).map((e) => e.leadAgentId), [id('hr')]);
  });

  it('allows a chain, refuses a cycle and a self edge', async () => {
    await teams.addMember(id('management'), id('accounting'), 'op');
    await teams.addMember(id('accounting'), id('clerk'), 'op');
    await assert.rejects(teams.addMember(id('clerk'), id('management'), 'op'), (err: unknown) => {
      assert.ok(err instanceof TeamMembershipError);
      assert.equal(err.code, 'team_cycle');
      return true;
    });
    await assert.rejects(teams.addMember(id('hr'), id('hr'), 'op'), TeamMembershipError);
    await assert.rejects(
      pool.query(`INSERT INTO agent_team_members (lead_agent_id, member_agent_id, created_by) VALUES ($1, $1, 'x')`, [
        id('hr'),
      ]),
      /agent_team_members_not_self/,
    );
    assert.equal((await teams.listEdges()).length, 2);
  });

  it('never lets concurrent adds close a ring', async () => {
    // management → accounting → hr → management: any two may stand, never all three.
    const results = await Promise.allSettled([
      teams.addMember(id('management'), id('accounting'), 'a'),
      teams.addMember(id('accounting'), id('hr'), 'b'),
      teams.addMember(id('hr'), id('management'), 'c'),
    ]);
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 2);
    const refused = results.find((r) => r.status === 'rejected');
    assert.ok(refused?.status === 'rejected' && refused.reason instanceof TeamMembershipError);
    assert.equal((await teams.listEdges()).length, 2);
    // Two leads for one member at the same moment are both fine.
    const both = await Promise.allSettled([
      teams.addMember(id('management'), id('clerk'), 'a'),
      teams.addMember(id('accounting'), id('clerk'), 'b'),
    ]);
    assert.equal(both.filter((r) => r.status === 'fulfilled').length, 2);
  });

  it('removes one member, and every edge of an agent that leaves', async () => {
    await teams.addMember(id('management'), id('accounting'), 'op');
    await teams.addMember(id('management'), id('hr'), 'op');
    await teams.addMember(id('accounting'), id('clerk'), 'op');
    assert.equal((await teams.removeMember(id('management'), id('hr')))?.memberAgentId, id('hr'));
    assert.equal(await teams.removeMember(id('management'), id('hr')), undefined);
    const removed = await teams.removeAgent(id('accounting'));
    assert.deepEqual(
      removed.map((e) => [e.leadAgentId, e.memberAgentId]).sort(),
      [
        [id('accounting'), id('clerk')],
        [id('management'), id('accounting')],
      ].sort(),
    );
    assert.deepEqual(await teams.listEdges(), []);
  });

  it('a deleted agent has no team, and its member is free for another lead', async () => {
    await teams.addMember(id('management'), id('accounting'), 'op');
    await teams.addMember(id('accounting'), id('clerk'), 'op');
    // A soft delete that went past the delete route.
    await pool.query('UPDATE agents SET deleted_at = now() WHERE id = $1', [id('accounting')]);
    assert.deepEqual(await teams.membersOf(id('management')), []);
    assert.deepEqual(await teams.leadsOf(id('clerk')), []);
    assert.deepEqual(await teams.listEdges(), []);
    const added = await teams.addMember(id('management'), id('clerk'), 'op');
    assert.equal(added.created, true);
    const { rows } = await pool.query('SELECT 1 FROM agent_team_members');
    assert.equal(rows.length, 1, 'the edges of the deleted agent are gone');
  });

  it('purging an agent takes its edges and its co-invitation records with it', async () => {
    await teams.addMember(id('management'), id('hr'), 'op');
    await teams.recordInvite({
      channelType: 'slack',
      conversationId: 'C1',
      leadAgentId: id('management'),
      memberAgentId: id('hr'),
      status: 'invited',
      detail: null,
      inviteUrl: null,
      invitedBy: null,
      scopeId: null,
      broughtByKernel: true,
    });
    await pool.query('DELETE FROM agents WHERE id = $1', [id('hr')]);
    assert.deepEqual(await teams.listEdges(), []);
    assert.deepEqual(await teams.invitesIn('slack', 'C1'), []);
  });

  it('claims the `team` revision on the lead, and refuses a stale one', async () => {
    assert.equal((await config.configRevisions(id('management'))).team, 0);
    assert.equal(await config.claimConfigRevision(id('management'), 'team', 0), 1);
    await assert.rejects(
      config.claimConfigRevision(id('management'), 'team', 0),
      AgentConfigRevisionConflictError,
    );
    assert.equal((await config.configRevisions(id('management'))).team, 1);
    assert.equal((await config.configRevisions(id('management'))).area, 0, 'another resource does not move');
  });

  it('keeps one co-invitation record per conversation, lead and member', async () => {
    const base = {
      channelType: 'slack',
      conversationId: 'C1',
      leadAgentId: id('management'),
      memberAgentId: id('hr'),
      inviteUrl: null,
      scopeId: null,
      broughtByKernel: false,
    };
    const first = await teams.recordInvite({
      ...base,
      status: 'needs_human',
      detail: 'private channel',
      invitedBy: 'user:marta@example.org',
    });
    const second = await teams.recordInvite({ ...base, status: 'invited', detail: null, invitedBy: 'user:marta@example.org' });
    assert.equal(second.status, 'invited');
    assert.equal(second.detail, null);
    assert.equal(second.createdAt.getTime(), first.createdAt.getTime());
    assert.equal((await teams.invitesIn('slack', 'C1')).length, 1);
    assert.equal((await teams.invitesIn('slack', 'C2')).length, 0);
    assert.equal((await teams.invitesOfLead(id('management'))).length, 1);
    assert.equal((await teams.invitesOfLead(id('hr'))).length, 0);
    await assert.rejects(
      pool.query(
        `INSERT INTO conversation_team_invites (channel_type, conversation_id, lead_agent_id, member_agent_id, status)
         VALUES ('slack', 'C9', $1, $2, 'smuggled')`,
        [id('management'), id('hr')],
      ),
      /conversation_team_invites_status_check/,
    );
  });

  describe('coupled rooms (migration 0131)', () => {
    const invite = (member: string, overrides: Record<string, unknown> = {}) =>
      teams.recordInvite({
        channelType: 'teams',
        conversationId: '19:general@thread.tacv2',
        scopeId: 'team-1',
        leadAgentId: id('management'),
        memberAgentId: id(member),
        status: 'invited',
        detail: null,
        inviteUrl: null,
        invitedBy: 'user:marta@example.org',
        broughtByKernel: true,
        ...overrides,
      });

    it('lists a settled co-invitation while its team edge exists, and no longer after', async () => {
      await teams.addMember(id('management'), id('hr'), 'op');
      await teams.addMember(id('management'), id('accounting'), 'op');
      const stored = await invite('hr');
      assert.equal(stored.scopeId, 'team-1');
      assert.equal(stored.broughtByKernel, true);
      await invite('accounting', { status: 'needs_human', broughtByKernel: false });
      assert.deepEqual((await teams.listCoupledRooms()).map((r) => r.memberAgentId), [id('hr')]);
      // Out of the team: the room is gone with the next read, the row stays.
      await teams.removeMember(id('management'), id('hr'));
      assert.deepEqual(await teams.listCoupledRooms(), []);
      assert.equal((await teams.invitesOfLead(id('management'))).length, 2);
    });

    it('is gone when the lead or the member is deleted', async () => {
      await teams.addMember(id('management'), id('hr'), 'op');
      await invite('hr');
      await pool.query('UPDATE agents SET deleted_at = now() WHERE id = $1', [id('management')]);
      assert.deepEqual(await teams.listCoupledRooms(), []);
    });

    it('ends by the scope or the conversation the event named, for the lead or the member', async () => {
      await teams.addMember(id('management'), id('hr'), 'op');
      await teams.addMember(id('management'), id('accounting'), 'op');
      await invite('hr');
      await invite('accounting', { status: 'already_present', broughtByKernel: false });
      assert.deepEqual(await teams.endInRoom('teams', ['another-team'], id('management'), 'lead', 'member'), []);
      assert.deepEqual(await teams.endInRoom('slack', ['team-1'], id('management'), 'lead', 'member'), []);
      // The member leaves, named by the conversation.
      const one = await teams.endInRoom('teams', ['19:general@thread.tacv2'], id('accounting'), 'lead', 'member');
      assert.deepEqual(one.map((r) => [r.memberAgentId, r.status, r.detail]), [[id('accounting'), 'ended', 'member']]);
      // The lead leaves, named by the scope from another channel of the team.
      const rest = await teams.endInRoom('teams', ['team-1', '19:other@thread.tacv2'], id('management'), 'lead', 'member');
      assert.deepEqual(rest.map((r) => [r.memberAgentId, r.status, r.detail, r.broughtByKernel]), [
        [id('hr'), 'ended', 'lead', true],
      ]);
      assert.deepEqual(await teams.listCoupledRooms(), []);
      await teams.noteOnInvite(rest[0]!, 'lead; the member was taken out with it');
      const after = (await teams.invitesOfLead(id('management'))).find((r) => r.memberAgentId === id('hr'));
      assert.equal(after?.detail, 'lead; the member was taken out with it');
      assert.equal(after?.status, 'ended');
    });

    it('keeps the rooms an agent\'s own bot is in, until it leaves or is deleted (migration 0133)', async () => {
      const room = { channelType: 'teams', conversationId: '19:general@thread.tacv2', scopeId: 'team-1', agentId: id('management') };
      await teams.notePresence({ ...room, addedBy: 'user:marta@example.org' });
      await teams.notePresence({ ...room, conversationId: 'C1', scopeId: null, channelType: 'slack', addedBy: null });
      assert.deepEqual(
        (await teams.presenceOf(id('management'))).map((p) => [p.channelType, p.scopeId, p.addedBy]).sort(),
        [['slack', null, null], ['teams', 'team-1', 'user:marta@example.org']].sort(),
      );
      // Nothing about it makes a coupled room: that needs a member's settled co-invitation.
      assert.deepEqual(await teams.listCoupledRooms(), []);
      await teams.endPresence(id('management'), { channelType: 'teams', rooms: ['another-team'] });
      await teams.endPresence(id('management'), { channelType: 'slack', rooms: ['team-1'] });
      assert.equal((await teams.presenceOf(id('management'))).length, 2);
      await teams.endPresence(id('management'), { channelType: 'teams', rooms: ['team-1'] });
      assert.deepEqual((await teams.presenceOf(id('management'))).map((p) => p.channelType), ['slack']);
      // Added again by somebody else: the row is reopened with the new person.
      await teams.notePresence({ ...room, addedBy: 'user:olga@example.org' });
      assert.equal((await teams.presenceOf(id('management'))).find((p) => p.channelType === 'teams')?.addedBy, 'user:olga@example.org');
      await teams.endPresence(id('management'));
      assert.deepEqual(await teams.presenceOf(id('management')), []);
    });

    it('B1: an end closes the rows that still wait, so none outlives its lead', async () => {
      for (const member of ['hr', 'accounting', 'clerk']) await teams.addMember(id('management'), id(member), 'op');
      await invite('hr', { status: 'needs_human', broughtByKernel: false });
      await invite('accounting', { status: 'failed', broughtByKernel: false });
      await invite('clerk', { status: 'not_available', broughtByKernel: false });
      const ended = await teams.endInRoom('teams', ['team-1'], id('management'), 'lead', 'member');
      assert.deepEqual(ended.map((r) => r.memberAgentId).sort(), [id('accounting'), id('hr')].sort());
      const after = await teams.invitesOfLead(id('management'));
      // A refusal the kernel made itself stays as it is: nobody was asked for.
      assert.equal(after.find((r) => r.memberAgentId === id('clerk'))?.status, 'not_available');
      await invite('hr', { status: 'needs_human', broughtByKernel: false });
      assert.equal((await teams.endOfPair(id('management'), id('hr'), 'left')).length, 1);
      await invite('hr', { status: 'failed', broughtByKernel: false });
      assert.equal((await teams.endOfAgent(id('management'), 'lead', 'member')).length, 1);
    });

    it('keeps a removal that is still pending, for the sweep and the operator (migration 0134)', async () => {
      await teams.addMember(id('management'), id('hr'), 'op');
      await invite('hr');
      const [ended] = await teams.endInRoom('teams', ['team-1'], id('management'), 'lead', 'member');
      assert.equal(ended?.removalPending, false);
      assert.deepEqual(await teams.pendingRemovals(60_000), []);
      await teams.noteOnInvite(ended!, 'lead; could not be taken out: not listed yet', true);
      const [pending] = await teams.pendingRemovals(60_000);
      assert.equal(pending?.memberAgentId, id('hr'));
      assert.equal(pending?.removalPending, true);
      // The first attempt's time stays; an old mark is no longer swept.
      await pool.query(`UPDATE conversation_team_invites SET removal_pending_since = now() - interval '2 days'`);
      await teams.noteOnInvite(ended!, 'lead; could not be taken out: still not listed', true);
      assert.deepEqual(await teams.pendingRemovals(24 * 60 * 60_000), []);
      assert.equal((await teams.invitesOfLead(id('management')))[0]?.removalPending, true, 'still shown');
      // Taken out, or brought in again: the mark goes.
      await teams.noteOnInvite(ended!, 'lead; the member was taken out with it');
      assert.equal((await teams.invitesOfLead(id('management')))[0]?.removalPending, false);
      await teams.noteOnInvite(ended!, 'x', true);
      await invite('hr');
      assert.equal((await teams.invitesOfLead(id('management')))[0]?.removalPending, false);
    });

    it('says which leads hold a member in a room', async () => {
      await teams.addMember(id('management'), id('hr'), 'op');
      await teams.addMember(id('accounting'), id('hr'), 'op');
      await invite('hr');
      await invite('hr', { leadAgentId: id('accounting'), status: 'already_present', broughtByKernel: false });
      await invite('hr', { leadAgentId: id('accounting'), conversationId: 'C9', scopeId: null, status: 'needs_human' });
      const settled = await teams.settledOfMember('teams', id('hr'));
      assert.deepEqual(
        settled.map((r) => [r.leadAgentId, r.status]).sort(),
        [[id('accounting'), 'already_present'], [id('management'), 'invited']].sort(),
      );
      assert.deepEqual(await teams.settledOfMember('slack', id('hr')), []);
      await teams.endInRoom('teams', ['team-1'], id('management'), 'lead', 'member');
      assert.deepEqual((await teams.settledOfMember('teams', id('hr'))).map((r) => r.leadAgentId), [id('accounting')]);
    });

    it('a member that leaves the team, and an agent that leaves service, end in every room', async () => {
      await teams.addMember(id('management'), id('hr'), 'op');
      await teams.addMember(id('management'), id('accounting'), 'op');
      await invite('hr');
      await invite('accounting');
      const pair = await teams.endOfPair(id('management'), id('hr'), 'left the team');
      assert.deepEqual(pair.map((r) => [r.memberAgentId, r.status, r.detail]), [[id('hr'), 'ended', 'left the team']]);
      assert.deepEqual(await teams.endOfPair(id('management'), id('hr'), 'again'), [], 'an ended row stays as it is');
      assert.deepEqual(await teams.endOfAgent(id('hr'), 'lead', 'member'), []);
      const rest = await teams.endOfAgent(id('management'), 'lead', 'member');
      assert.deepEqual(rest.map((r) => [r.memberAgentId, r.status, r.detail]), [[id('accounting'), 'ended', 'lead']]);
      assert.deepEqual(await teams.listCoupledRooms(), []);
    });
  });
});
