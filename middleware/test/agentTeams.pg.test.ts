/**
 * ADR-0384 / ADR-0386 — agent teams against a real Postgres: migration 0130
 * applies twice, the store holds "one lead per agent" and "no cycle", a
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
    const sql = await readFile(MIGRATION, 'utf8');
    await pool.query(sql);
    await pool.query(sql);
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
    assert.equal((await teams.leadOf(id('hr')))?.leadAgentId, id('management'));
    assert.equal(await teams.leadOf(id('management')), undefined);
    assert.equal((await teams.listEdges()).length, 2);
  });

  it('gives an agent one lead and names the one it has', async () => {
    await teams.addMember(id('management'), id('accounting'), 'op');
    await assert.rejects(teams.addMember(id('hr'), id('accounting'), 'op'), (err: unknown) => {
      assert.ok(err instanceof TeamMembershipError);
      assert.equal(err.code, 'team_member_has_lead');
      assert.equal(err.currentLeadAgentId, id('management'));
      return true;
    });
    // The index holds it for a writer that skips the store.
    await assert.rejects(
      pool.query(`INSERT INTO agent_team_members (lead_agent_id, member_agent_id, created_by) VALUES ($1, $2, 'x')`, [
        id('hr'),
        id('accounting'),
      ]),
      /agent_team_members_one_lead_idx/,
    );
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

  it('lets one of two concurrent, conflicting adds through', async () => {
    const results = await Promise.allSettled([
      teams.addMember(id('management'), id('accounting'), 'a'),
      teams.addMember(id('hr'), id('accounting'), 'b'),
      teams.addMember(id('accounting'), id('management'), 'c'),
    ]);
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
    assert.equal((await teams.listEdges()).length, 1);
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
    assert.equal(await teams.leadOf(id('clerk')), undefined);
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
});
