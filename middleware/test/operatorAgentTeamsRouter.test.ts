/**
 * ADR-0384 — the operator routes of an agent team: members are added and
 * removed on the lead with its own revision, a member may have several leads, a team
 * never contains its lead, facilitators stay outside, and every change is
 * audited on both agents. The answers name what a consultation lead → member
 * lacks and write none of it.
 */

import { strict as assert } from 'node:assert';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, beforeEach, describe, it } from 'node:test';

import express from 'express';
// From the package, not its source: the router matches the conflict by class.
import { AgentConfigRevisionConflictError, type AgentConfigResource, type AgentRow } from '@idaria/orchestrator';

import {
  TeamMembershipError,
  closesTeamCycle,
  leadsByMember,
  type TeamEdge,
  type TeamInviteRecord,
} from '../src/agentTeams/agentTeamStore.js';
import type { AuditEntryInput } from '../src/auth/adminAuditLog.js';
import { twoSystems } from './_helpers/twoConnectedSystems.js';
import { createOperatorAgentTeamsRouter, type OperatorAgentTeamsRouterOptions } from '../src/routes/operatorAgentTeams.js';

function agent(slug: string, overrides: Partial<AgentRow> = {}): AgentRow {
  return {
    id: `id-${slug}`,
    slug,
    name: slug.toUpperCase(),
    description: null,
    privacyProfile: 'default',
    status: 'enabled',
    createdAt: new Date(0),
    updatedAt: new Date(0),
    ...overrides,
  } as AgentRow;
}

class FakeTeams {
  edges: TeamEdge[] = [];
  invites: TeamInviteRecord[] = [];

  async membersOf(leadAgentId: string): Promise<readonly TeamEdge[]> {
    return this.edges.filter((e) => e.leadAgentId === leadAgentId);
  }
  async leadsOf(memberAgentId: string): Promise<readonly TeamEdge[]> {
    return this.edges.filter((e) => e.memberAgentId === memberAgentId);
  }
  async addMember(leadAgentId: string, memberAgentId: string, createdBy: string) {
    const existing = this.edges.find((e) => e.leadAgentId === leadAgentId && e.memberAgentId === memberAgentId);
    if (existing) return { edge: existing, created: false };
    if (closesTeamCycle(leadsByMember(this.edges), leadAgentId, memberAgentId)) throw new TeamMembershipError('team_cycle', 'cycle');
    const edge: TeamEdge = { leadAgentId, memberAgentId, createdBy, createdAt: new Date(this.edges.length) };
    this.edges.push(edge);
    return { edge, created: true };
  }
  async removeMember(leadAgentId: string, memberAgentId: string): Promise<TeamEdge | undefined> {
    const found = this.edges.find((e) => e.leadAgentId === leadAgentId && e.memberAgentId === memberAgentId);
    this.edges = this.edges.filter((e) => e !== found);
    return found;
  }
  async invitesOfLead(leadAgentId: string): Promise<readonly TeamInviteRecord[]> {
    return this.invites.filter((i) => i.leadAgentId === leadAgentId);
  }
}

describe('operator teams router (ADR-0384)', () => {
  let server: Server;
  let base: string;
  let agents: AgentRow[];
  let teams: FakeTeams;
  let revisions: Map<string, number>;
  let audits: AuditEntryInput[];
  /** ADR-0386 — the pairs the route reported as ended. */
  let left: string[] = [];
  /** #2054 — the plugins each agent holds; the instance has two connected systems. */
  let grantsOf = new Map<string, string[]>();
  /** …and the pairs it reported as new. */
  let joined: string[] = [];
  let switches: Map<string, { consultable: boolean; mayConsult: boolean }>;
  let grants: Set<string>;
  let consultationWrites: number;
  let defaultSlug: string | undefined;

  before(async () => {
    const app = express();
    app.use(express.json());
    const options: OperatorAgentTeamsRouterOptions = {
      getConfigStore: () => ({
        getAgentBySlug: async (slug: string) => agents.find((a) => a.slug === slug),
        getAgentById: async (id: string) => agents.find((a) => a.id === id),
        listAgentPlugins: async (agentId: string) =>
          (grantsOf.get(agentId) ?? []).map((pluginId) => ({ agentId, pluginId, config: {}, enabled: true, createdAt: new Date(0) })),
        listAgents: async () => agents,
        claimConfigRevision: async (agentId: string, resource: AgentConfigResource, expected?: number) => {
          const key = `${agentId}:${resource}`;
          const current = revisions.get(key) ?? 0;
          if (expected !== undefined && expected !== current) {
            throw new AgentConfigRevisionConflictError(resource, expected, current);
          }
          revisions.set(key, current + 1);
          return current + 1;
        },
        configRevisions: async (agentId: string) =>
          ({ team: revisions.get(`${agentId}:team`) ?? 0 }) as Record<AgentConfigResource, number>,
      }),
      teamStore: {
        listEdges: async () => teams.edges,
        membersOf: (id) => teams.membersOf(id),
        leadsOf: (id) => teams.leadsOf(id),
        addMember: (lead, member, by) => teams.addMember(lead, member, by),
        removeMember: (lead, member) => teams.removeMember(lead, member),
        invitesOfLead: (id) => teams.invitesOfLead(id),
      },
      consultationStore: {
        getSwitches: async (id: string) => switches.get(id),
        getGrant: async (from: string, to: string) =>
          grants.has(`${from}>${to}`)
            ? ({ fromAgentId: from, toAgentId: to } as Awaited<
                ReturnType<OperatorAgentTeamsRouterOptions['consultationStore']['getGrant']>
              >)
            : undefined,
      },
      recordAudit: async (entry) => {
        audits.push(entry);
      },
      reachSources: () => twoSystems(),
      listAvailabilityPrincipals: async () => [
        { agentId: 'id-hr', principal: 'user:olga@example.org' },
        { agentId: 'id-clerk', principal: 'user:nobody@example.org' },
      ],
      teamCoupling: {
        memberLeftTeam: async (leadId, memberId) => {
          left.push(`${leadId}>${memberId}`);
          return [];
        },
        memberJoinedTeam: async (leadId, memberId) => {
          joined.push(`${leadId}>${memberId}`);
          return [];
        },
      },
      instanceDefaultSlug: () => defaultSlug,
    };
    app.use('/api/v1/operator', createOperatorAgentTeamsRouter(options));
    server = await new Promise<Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/api/v1/operator/agents`;
  });

  after(async () => {
    await new Promise<void>((r) => server.close(() => r()));
  });

  beforeEach(() => {
    agents = [
      agent('management'),
      agent('accounting'),
      agent('hr'),
      agent('clerk'),
      agent('moderator', { archetype: 'facilitator' } as Partial<AgentRow>),
    ];
    teams = new FakeTeams();
    revisions = new Map();
    audits = [];
    left = [];
    grantsOf = new Map();
    joined = [];
    switches = new Map();
    grants = new Set();
    consultationWrites = 0;
    defaultSlug = undefined;
  });

  describe('ADR-0387: `consultation` says what the broker would do when a person asks the lead', () => {
    const consultationOf = async (lead: string, index = 0) =>
      ((await json(await fetch(`${base}/${lead}/team`)))['members'] as Array<Record<string, unknown>>)[index]?.['consultation'];

    it('the instance default agent as lead gets no team consultation: not ready, with the reason', async () => {
      defaultSlug = 'management';
      const added = await json(await put('management', 'accounting'));
      assert.deepEqual(added['consultation'], {
        ready: false,
        by: null,
        reason: 'lead_is_default_agent',
        lead_may_consult: false,
        member_consultable: false,
        granted: false,
      });
      // Its members' own teams are not affected.
      await put('accounting', 'clerk');
      assert.deepEqual(await consultationOf('accounting'), {
        ready: true,
        by: 'team',
        reason: null,
        lead_may_consult: false,
        member_consultable: false,
        granted: false,
      });
    });

    it('for the default agent an explicit grant with both switches still lets it ask, and says so', async () => {
      defaultSlug = 'management';
      await put('management', 'accounting');
      switches.set('id-management', { consultable: false, mayConsult: true });
      switches.set('id-accounting', { consultable: true, mayConsult: false });
      assert.equal(((await consultationOf('management')) as { ready: boolean }).ready, false, 'no grant yet');
      grants.add('id-management>id-accounting');
      assert.deepEqual(await consultationOf('management'), {
        ready: true,
        by: 'grant',
        reason: 'lead_is_default_agent',
        lead_may_consult: true,
        member_consultable: true,
        granted: true,
      });
    });

    it('a disabled member or lead is not asked, grant or not', async () => {
      await put('management', 'accounting');
      switches.set('id-management', { consultable: false, mayConsult: true });
      switches.set('id-accounting', { consultable: true, mayConsult: false });
      grants.add('id-management>id-accounting');
      agents = agents.map((a) => (a.slug === 'accounting' ? { ...a, status: 'disabled' } : a));
      const member = (await consultationOf('management')) as Record<string, unknown>;
      assert.deepEqual([member['ready'], member['by'], member['reason']], [false, null, 'member_not_active']);
      agents = agents.map((a) => ({ ...a, status: a.slug === 'management' ? 'disabled' : 'enabled' }));
      const lead = (await consultationOf('management')) as Record<string, unknown>;
      assert.deepEqual([lead['ready'], lead['by'], lead['reason']], [false, null, 'lead_not_active']);
    });
  });

  const put = (lead: string, member: string, body?: unknown): Promise<Response> =>
    fetch(`${base}/${lead}/team/members/${member}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body ?? {}),
    });
  const del = (lead: string, member: string, body?: unknown): Promise<Response> =>
    fetch(`${base}/${lead}/team/members/${member}`, {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body ?? {}),
    });
  const json = async (res: Response): Promise<Record<string, unknown>> =>
    (await res.json()) as Record<string, unknown>;

  it('adds members to a lead and lists the team from both ends', async () => {
    const first = await put('management', 'accounting');
    assert.equal(first.status, 200);
    assert.deepEqual(await json(first), {
      ok: true,
      lead: 'management',
      member: 'accounting',
      created: true,
      revision: 1,
      consultation: { ready: true, by: 'team', reason: null, lead_may_consult: false, member_consultable: false, granted: false },
    });
    assert.equal((await put('management', 'hr')).status, 200);

    const team = await json(await fetch(`${base}/management/team`));
    assert.equal(team['revision'], 2);
    assert.equal(team['lead'], null);
    assert.deepEqual(
      (team['members'] as Array<Record<string, unknown>>).map((m) => [m['slug'], m['name'], m['added_by']]),
      [
        ['accounting', 'ACCOUNTING', 'operator'],
        ['hr', 'HR', 'operator'],
      ],
    );
    const member = await json(await fetch(`${base}/hr/team`));
    assert.deepEqual(member['lead'], { slug: 'management', name: 'MANAGEMENT' });
    assert.deepEqual(member['members'], []);
  });

  it('lists every team of the instance as pairs of slugs', async () => {
    await put('management', 'accounting');
    await put('accounting', 'clerk');
    const res = await fetch(`${base.replace(/\/agents$/, '')}/agent-teams`);
    assert.equal(res.status, 200);
    assert.deepEqual(await json(res), {
      teams: [
        { lead: 'management', member: 'accounting' },
        { lead: 'accounting', member: 'clerk' },
      ],
    });
  });

  it('audits a change once on each agent of the edge', async () => {
    await put('management', 'accounting');
    assert.deepEqual(
      audits.map((a) => [a.action, a.target, a.before, a.after]),
      [
        ['agent.team_change', 'agent:management', null, { lead: 'management', member: 'accounting' }],
        ['agent.team_change', 'agent:accounting', null, { lead: 'management', member: 'accounting' }],
      ],
    );
    audits = [];
    assert.equal((await del('management', 'accounting')).status, 200);
    // ADR-0386 — the member is no longer there for its lead in any room.
    assert.deepEqual(left, ['id-management>id-accounting']);
    assert.deepEqual(
      audits.map((a) => [a.target, a.before, a.after]),
      [
        ['agent:management', { lead: 'management', member: 'accounting' }, null],
        ['agent:accounting', { lead: 'management', member: 'accounting' }, null],
      ],
    );
  });

  it('adding the same member again changes and audits nothing', async () => {
    await put('management', 'accounting');
    audits = [];
    const again = await json(await put('management', 'accounting'));
    assert.equal(again['created'], false);
    assert.equal(again['revision'], 1, 'nothing changed, so the revision stays');
    assert.equal(revisions.get('id-management:team'), 1);
    assert.equal(teams.edges.length, 1);
    assert.deepEqual(audits, []);
  });

  it('names what a consultation lead → member lacks and writes none of it', async () => {
    switches.set('id-management', { consultable: false, mayConsult: true });
    const partly = await json(await put('management', 'accounting'));
    // ADR-0387 — the assignment itself is the permission; the flags state
    // what an explicit grant would add for turns nobody started.
    assert.deepEqual(partly['consultation'], {
      ready: true,
      by: 'team',
      reason: null,
      lead_may_consult: true,
      member_consultable: false,
      granted: false,
    });
    switches.set('id-accounting', { consultable: true, mayConsult: false });
    grants.add('id-management>id-accounting');
    const team = await json(await fetch(`${base}/management/team`));
    assert.deepEqual((team['members'] as Array<Record<string, unknown>>)[0]?.['consultation'], {
      ready: true,
      by: 'team',
      reason: null,
      lead_may_consult: true,
      member_consultable: true,
      granted: true,
    });
    // The router has no way to write a switch or a grant: its options hold
    // the two readers only.
    assert.equal(consultationWrites, 0);
  });

  it('lets an agent have several leads, each with its own revision and audit', async () => {
    assert.equal((await put('management', 'accounting')).status, 200);
    audits = [];
    const res = await put('hr', 'accounting');
    assert.equal(res.status, 200, 'a second lead does not replace the first');
    assert.deepEqual(joined, ['id-management>id-accounting', 'id-hr>id-accounting'], 'a new member follows its lead');
    assert.equal((await put('hr', 'accounting')).status, 200);
    assert.equal(joined.length, 2, 'an existing member is not brought in again');
    const body = await json(res);
    assert.equal(body['created'], true);
    assert.equal(body['revision'], 1);
    assert.equal(teams.edges.length, 2);
    assert.equal(revisions.get('id-hr:team'), 1);
    assert.equal(revisions.get('id-management:team'), 1, 'the other lead\'s team did not change');
    assert.deepEqual(audits.map((a) => a.target), ['agent:hr', 'agent:accounting']);

    const team = await json(await fetch(`${base}/accounting/team`));
    assert.deepEqual(team['lead'], { slug: 'management', name: 'MANAGEMENT' }, 'the first lead, for readers that know one');
    // ADR-0387 — who reaches the member through its leads, in one place.
    const leads = team['leads'] as { slug: string; availability: { everyone: boolean; principals: string[] } }[];
    assert.deepEqual(leads.map((l) => l.slug), ['management', 'hr']);
    assert.deepEqual(leads.map((l) => l.availability.principals), [[], ['user:olga@example.org']]);
    assert.equal(typeof leads[0]?.availability.everyone, 'boolean');
    const all = await json(await fetch(`${base.replace(/\/agents$/, '')}/agent-teams`));
    assert.deepEqual(all['teams'], [
      { lead: 'management', member: 'accounting' },
      { lead: 'hr', member: 'accounting' },
    ]);

    // Leaving one team leaves the other untouched.
    assert.equal((await del('management', 'accounting')).status, 200);
    assert.deepEqual(left, ['id-management>id-accounting']);
    const after = await json(await fetch(`${base}/accounting/team`));
    assert.deepEqual((after['leads'] as { slug: string }[]).map((l) => l.slug), ['hr']);
    assert.deepEqual(after['lead'], { slug: 'hr', name: 'HR' });
  });

  it('E2: a member that holds anything joins a lead everyone may use only with confirmBroadReach', async () => {
    agents = agents.map((a) => (a.slug === 'management' ? { ...a, availableToEveryone: true } : a));
    grantsOf.set('id-accounting', ['@acme/integration-odoo']);
    const refused = await put('management', 'accounting');
    assert.equal(refused.status, 409);
    const body = await json(refused);
    assert.equal(body['error'], 'broad_reach_confirmation_required');
    assert.equal(body['change'], 'team_member');
    assert.equal(body['lead'], 'management');
    assert.deepEqual((body['changes'] as { change: string; lead: string }[]).map((c) => [c.change, c.lead]), [['team_member', 'management']]);
    assert.deepEqual(body['members'], ['accounting']);
    assert.deepEqual(body['exposed'], [
      {
        member: 'accounting',
        grants: ['plugin:@acme/integration-odoo'],
        systems: [{ key: 'plugin:@acme/integration-odoo', name: 'Odoo' }],
      },
    ]);
    assert.equal(teams.edges.length, 0, 'nothing was written');
    assert.equal(revisions.get('id-management:team'), undefined, 'a refused add moves no revision');
    assert.deepEqual(joined, []);

    // A member that holds nothing beyond the base modules needs no confirmation.
    assert.equal((await put('management', 'hr')).status, 200);
    // Confirmed: written, and the confirmation is audited.
    audits = [];
    // ADR-0388 — a token for other checks than apply now holds the request again.
    const wrong = await put('management', 'accounting', { confirmBroadReach: true, confirmToken: 'brc1:other' });
    assert.equal(wrong.status, 409);
    assert.equal((await json(wrong))['staleConfirmation'], true);
    assert.equal(teams.edges.length, 1, 'only hr was written');
    const ok = await put('management', 'accounting', { confirmBroadReach: true, confirmToken: body['confirmToken'] });
    assert.equal(ok.status, 200);
    assert.equal(audits[0]?.action, 'agent.broad_reach_team');
    assert.deepEqual(audits[0]?.after, {
      lead: 'management',
      members: ['accounting'],
      grants: { accounting: ['plugin:@acme/integration-odoo'] },
      change: 'team_member',
      changes: ['team_member'],
      confirmed: true,
    });
    // Under a lead for named people nobody is asked.
    assert.equal((await put('clerk', 'accounting')).status, 200);
    // Any other field is still refused.
    assert.equal((await put('management', 'clerk', { members: ['x'] })).status, 400);
  });

  it('refuses a cycle through any of several leads', async () => {
    assert.equal((await put('management', 'accounting')).status, 200);
    assert.equal((await put('hr', 'accounting')).status, 200);
    assert.equal((await put('accounting', 'clerk')).status, 200);
    for (const top of ['management', 'hr']) {
      const res = await put('clerk', top);
      assert.equal(res.status, 409, top);
      assert.equal((await json(res))['error'], 'team_cycle');
    }
    assert.equal((await put('management', 'management')).status, 400, 'an agent is not its own member');
    assert.equal(teams.edges.length, 3);
    assert.equal(revisions.get('id-clerk:team'), undefined, 'a refused add moves no revision');
  });

  it('allows a chain and refuses a cycle', async () => {
    assert.equal((await put('management', 'accounting')).status, 200);
    assert.equal((await put('accounting', 'clerk')).status, 200, 'a member may lead a team of its own');
    const cycle = await put('clerk', 'management');
    assert.equal(cycle.status, 409);
    assert.equal((await json(cycle))['error'], 'team_cycle');
    assert.equal(revisions.get('id-clerk:team'), undefined, 'a refused add moves no revision');
  });

  it('refuses an agent as its own member', async () => {
    const res = await put('management', 'management');
    assert.equal(res.status, 400);
    assert.equal((await json(res))['error'], 'self_member');
  });

  it('keeps facilitators outside, as lead and as member', async () => {
    for (const [lead, member] of [
      ['management', 'moderator'],
      ['moderator', 'hr'],
    ] as const) {
      const res = await put(lead, member);
      assert.equal(res.status, 409, `${lead} → ${member}`);
      assert.equal((await json(res))['error'], 'archetype_omits');
    }
    assert.equal(teams.edges.length, 0);
  });

  it('refuses a stale revision and writes nothing', async () => {
    await put('management', 'accounting');
    const stale = await put('management', 'hr', { expected_revision: 0 });
    assert.equal(stale.status, 409);
    const body = await json(stale);
    assert.equal(body['error'], 'config_revision_conflict');
    assert.equal(body['code'], 'operator_agents.config_revision_conflict');
    assert.equal(body['resource'], 'team');
    assert.equal(body['expected_revision'], 0);
    assert.equal(body['current_revision'], 1);
    assert.equal(teams.edges.length, 1);
    assert.equal((await put('management', 'hr', { expected_revision: 1 })).status, 200);
    const staleDelete = await del('management', 'hr', { expected_revision: 1 });
    assert.equal(staleDelete.status, 409);
    assert.equal(teams.edges.length, 2);
    assert.deepEqual(left, [], 'a refused removal ends nothing');
  });

  it('answers 404 for an unknown agent and for a member that is not in the team', async () => {
    assert.equal((await put('management', 'nobody')).status, 404);
    assert.equal((await put('nobody', 'hr')).status, 404);
    assert.equal((await fetch(`${base}/nobody/team`)).status, 404);
    assert.equal((await del('management', 'hr')).status, 404);
  });

  it('refuses unknown fields in the body', async () => {
    const res = await put('management', 'hr', { grant: true });
    assert.equal(res.status, 400);
    assert.equal(teams.edges.length, 0);
  });

  it('never configures the draft agent of a Plugin Builder preview', async () => {
    agents.push(agent('builder-preview-d1'));
    for (const [lead, member] of [
      ['builder-preview-d1', 'hr'],
      ['management', 'builder-preview-d1'],
      // An encoded segment is the same slug once Express decodes it.
      ['management', '%62uilder-preview-d1'],
    ] as const) {
      const res = await put(lead, member);
      assert.equal(res.status, 409);
      assert.equal((await json(res))['error'], 'preview_draft_agent');
    }
  });

  it('lists the co-invitations a lead caused', async () => {
    teams.invites = [
      {
        channelType: 'slack',
        conversationId: 'C1',
        scopeId: null,
        broughtByKernel: false,
        leadAgentId: 'id-management',
        memberAgentId: 'id-hr',
        status: 'needs_human',
        detail: 'private channel',
        inviteUrl: 'https://example.org/add',
        invitedBy: 'user:marta@example.org',
        createdAt: new Date(0),
        updatedAt: new Date(1000),
      },
    ];
    const body = await json(await fetch(`${base}/management/team/invitations`));
    assert.deepEqual(body['invitations'], [
      {
        channel_type: 'slack',
        conversation_id: 'C1',
        lead: 'management',
        member: 'hr',
        scope_id: null,
        status: 'needs_human',
        detail: 'private channel',
        removal_pending: false,
        invite_url: 'https://example.org/add',
        invited_by: 'user:marta@example.org',
        created_at: '1970-01-01T00:00:00.000Z',
        updated_at: '1970-01-01T00:00:01.000Z',
      },
    ]);
    assert.deepEqual((await json(await fetch(`${base}/hr/team/invitations`)))['invitations'], []);
  });
});
