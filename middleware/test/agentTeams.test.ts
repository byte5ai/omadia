/**
 * ADR-0384 — an agent team is a named relation lead → member for the org
 * chart and the co-invitation, and nothing else: an agent may have several
 * leads, a team never contains its own lead (the relation is acyclic), and no
 * code that decides about a turn reads the relation.
 */

import { strict as assert } from 'node:assert';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { AGENT_CONFIG_RESOURCES } from '../packages/harness-orchestrator/src/registry/configStore.js';
import { closesTeamCycle, leadsByMember, type TeamEdge } from '../src/agentTeams/agentTeamStore.js';
import { teamViewOf } from '../src/agentTeams/teamView.js';
import { CoupledRooms } from '../src/agentTeams/coupledRooms.js';
import { RoomAccessIndex } from '../src/agentTeams/roomAccessIndex.js';
import { StoreNotReadyError } from '../src/agentTeams/storeNotReady.js';

const MIDDLEWARE = fileURLToPath(new URL('..', import.meta.url));

function edge(leadAgentId: string, memberAgentId: string): TeamEdge {
  return { leadAgentId, memberAgentId, createdBy: 'op', createdAt: new Date(0) };
}

describe('agent teams: the relation', () => {
  it('refuses an edge that would put a lead under its own team', () => {
    // management → accounting → clerk
    const leadsOf = new Map([
      ['accounting', ['management']],
      ['clerk', ['accounting']],
    ]);
    assert.equal(closesTeamCycle(leadsOf, 'clerk', 'management'), true, 'the top cannot join the bottom');
    assert.equal(closesTeamCycle(leadsOf, 'accounting', 'management'), true);
    assert.equal(closesTeamCycle(leadsOf, 'management', 'management'), true, 'an agent is not its own member');
    assert.equal(closesTeamCycle(leadsOf, 'clerk', 'hr'), false, 'a chain may grow at the bottom');
    assert.equal(closesTeamCycle(leadsOf, 'management', 'hr'), false);
  });

  it('allows several leads and finds a cycle through any of them', () => {
    // management → accounting, finance → accounting, accounting → clerk, board → finance
    const leadsOf = leadsByMember([
      edge('management', 'accounting'),
      edge('finance', 'accounting'),
      edge('accounting', 'clerk'),
      edge('board', 'finance'),
    ]);
    assert.deepEqual(leadsOf.get('accounting'), ['management', 'finance']);
    assert.equal(closesTeamCycle(leadsOf, 'hr', 'accounting'), false, 'a third lead is fine');
    assert.equal(closesTeamCycle(leadsOf, 'management', 'finance'), false, 'two leads of one member may be teamed');
    assert.equal(closesTeamCycle(leadsOf, 'clerk', 'finance'), true, 'above it through the second lead');
    assert.equal(closesTeamCycle(leadsOf, 'clerk', 'board'), true, 'two levels up the second lead');
    assert.equal(closesTeamCycle(leadsOf, 'accounting', 'management'), true);
  });

  it('ends on a relation that already holds a cycle', () => {
    const leadsOf = new Map([
      ['a', ['b']],
      ['b', ['a']],
    ]);
    assert.equal(closesTeamCycle(leadsOf, 'a', 'c'), false);
  });

  it('lists the lead and the members of one agent as slugs, members in order', () => {
    const edges = [edge('m', 'hr'), edge('m', 'acc'), edge('acc', 'clerk')];
    const slugs = new Map([
      ['m', 'management'],
      ['hr', 'hr'],
      ['acc', 'accounting'],
      ['clerk', 'clerk'],
    ]);
    const slugOf = (id: string): string | undefined => slugs.get(id);
    assert.deepEqual(teamViewOf('m', edges, slugOf), { lead: null, leads: [], members: ['accounting', 'hr'] });
    assert.deepEqual(teamViewOf('acc', edges, slugOf), { lead: 'management', leads: ['management'], members: ['clerk'] });
    assert.deepEqual(teamViewOf('nobody', edges, slugOf), { lead: null, leads: [], members: [] });
    // Several leads: all of them, the oldest edge first; `lead` is the first.
    const later: TeamEdge = { leadAgentId: 'hr', memberAgentId: 'clerk', createdBy: 'op', createdAt: new Date(5) };
    assert.deepEqual(teamViewOf('clerk', [later, ...edges], slugOf), {
      lead: 'accounting',
      leads: ['accounting', 'hr'],
      members: [],
    });
  });

  it('leaves out an agent the list does not hold (deleted, preview draft)', () => {
    const edges = [edge('m', 'gone'), edge('gone2', 'm')];
    assert.deepEqual(teamViewOf('m', edges, (id) => (id === 'm' ? 'management' : undefined)), {
      lead: null,
      leads: [],
      members: [],
    });
  });

  it('is a config resource of its own, so a team edit conflicts with no other edit', () => {
    assert.ok((AGENT_CONFIG_RESOURCES as readonly string[]).includes('team'));
  });
});

describe('agent teams: who reads the relation', () => {
  /** Ways code reaches the relation: the tables, the store, its edges. */
  const TEAM_ACCESS: readonly RegExp[] = [
    /\bagent_team_members\b/,
    /\bconversation_team_invites\b/,
    /\bconversation_agent_presence\b/,
    /\bAgentTeamStore\b/,
    /\bagentTeamStore\b/,
    /\bagentTeams\b/,
    /\bTeamEdge\b/,
    /\bteamViewOf\b/,
    /\bteamPairsOf\b/,
    /\bTeamCoInvite\b/,
    /\bCoupledRooms\b/,
    /\bcoupledRooms\b/,
  ];

  it('the router reads no team: it asks one installed question about a room', async () => {
    for (const file of ['routing/managementRouter.ts', 'routing/channelResolver.ts']) {
      const text = await readFile(join(MIDDLEWARE, 'packages/harness-orchestrator/src', file), 'utf8');
      assert.ok(!TEAM_ACCESS.some((pattern) => pattern.test(text)), file);
    }
    const index = await readFile(join(MIDDLEWARE, 'src/index.ts'), 'utf8');
    assert.equal(index.match(/setTeamRoomAccess\(/g)?.length, 1, 'installed in one place');
    assert.equal(index.match(/coupledRooms\.leadsOf\(/g)?.length, 1, 'answered from the co-invitation record only');
  });

  it('the guard sees every way of reaching the relation', () => {
    const samples = [
      'SELECT lead_agent_id FROM agent_team_members',
      'INSERT INTO conversation_team_invites (status) VALUES ($1)',
      'const store = new AgentTeamStore(pool);',
      'await agentTeamStore.membersOf(id);',
      'options.agentTeams?.listEdges()',
      'const edges: TeamEdge[] = [];',
      'team: teamViewOf(a.id, edges, slugOf)',
      'new TeamCoInvite(deps)',
    ];
    for (const sample of samples) {
      assert.ok(TEAM_ACCESS.some((pattern) => pattern.test(sample)), sample);
    }
    // Microsoft Teams is a channel, not this relation.
    for (const other of ['agent_teams_identities', 'const teamsBot = 1;', "channelType === 'teams'"]) {
      assert.ok(!TEAM_ACCESS.some((pattern) => pattern.test(other)), other);
    }
  });

  /** Source files outside tests and builds, relative to `middleware/`. */
  async function sources(dir: string): Promise<string[]> {
    const out: string[] = [];
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (['node_modules', 'dist', 'test', 'tests', '__tests__'].includes(entry.name)) continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) out.push(...(await sources(path)));
      else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) out.push(path);
    }
    return out;
  }

  it('only the store, the co-invitation, the operator routes and the wiring touch it', async () => {
    // A reader anywhere else (routing, availability, grants, discretion, the
    // prompt, the turn envelope) would give the team a run-time meaning
    // ADR-0384 rules out. The one run-time reader is the consultation broker
    // (ADR-0387), and it does not touch the relation itself: the bootstrap
    // hands it two questions (next test). Extending this list is
    // a decision for a new ADR, not a fix.
    const allowed = new Set([
      'src/agentTeams/agentTeamStore.ts',
      'src/agentTeams/teamCoInvite.ts',
      // ADR-0386 — the rooms a member is reached in through its lead. The
      // router asks it one question and knows no team itself.
      'src/agentTeams/coupledRooms.ts',
      'src/agentTeams/teamView.ts',
      'src/routes/operatorAgentTeams.ts',
      // ADR-0389 — the operator's room access list: the rooms an agent's bot
      // is in (presence) and the access given there. It reads no team.
      'src/routes/operatorAgentRoomAccess.ts',
      'src/routes/operatorAgents.ts',
      'src/routes/agentBuilder.ts',
      // The list of kernel tables, and the bootstrap that hands the store to
      // the routes and the co-invitation.
      'src/platform/kernelSqlRelations.ts',
      'src/index.ts',
    ]);
    const files = [...(await sources(join(MIDDLEWARE, 'src'))), ...(await sources(join(MIDDLEWARE, 'packages')))];
    const readers: string[] = [];
    for (const file of files) {
      const text = await readFile(file, 'utf8');
      if (TEAM_ACCESS.some((pattern) => pattern.test(text))) {
        readers.push(relative(MIDDLEWARE, file).split('\\').join('/'));
      }
    }
    assert.deepEqual(readers.filter((file) => !allowed.has(file)), []);
    assert.ok(readers.includes('src/routes/operatorAgentTeams.ts'), 'the guard sees the known reader');
  });

  it('the bootstrap hands the store to the operator routes and the co-invitation, and the broker two questions', async () => {
    // `src/index.ts` is allowed above because it wires; this holds what it
    // wires to. A new consumer of the store shows up here.
    const text = await readFile(join(MIDDLEWARE, 'src/index.ts'), 'utf8');
    const uses = text
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => /\bagentTeamStore\b/.test(line) && !line.startsWith('import '))
      .sort();
    assert.deepEqual(uses, [
      // ADR-0389 — the room access writes what an invitation came to on the
      // presence row and the people who joined later without being covered.
      // None of it reaches a turn: routing reads room access through its own
      // index (`roomAccessIndex.ts`).
      'agentTeamStore.noteRoomAccess(channelType, conversationId, agentId, result),',
      'agentTeamStore.noteRoomAccessUncovered(channelType, rooms, agentId, people),',
      // the operator agents router (list, delete) and the agent graph
      'agentTeams: agentTeamStore,',
      'agentTeams: agentTeamStore,',
      "const agentTeamStore = new AgentTeamStore(() => serviceRegistry.get<Pool>('graphPool'));",
      // ADR-0386 — the index of coupled rooms, read by the router's one question
      'const coupledRooms = new CoupledRooms({ store: agentTeamStore, log: (m) => console.log(m) });',
      // ADR-0387 — the consultation broker: does the asking agent lead the
      // asked one directly, and which lead → member pairs is `consult` offered
      // for? Nothing else of the relation reaches a turn.
      'leadsMember: (lead, member) => agentTeamStore.isLeadOf(lead, member),',
      'listLeadPairs: async () => leadPairsBySlug(await agentTeamStore.listEdges()),',
      // ADR-0389 — the agents whose bot is in a room, on a membership event
      'presentIn: (channelType, rooms) => agentTeamStore.presentIn(channelType, rooms),',
      // prompt to workforce reads the relation for its inventory (ADR-0385)
      'return teamPairsOf(await agentTeamStore.listEdges(), (id) => slugs.get(id));',
      // ADR-0389 — the operator's room access list
      'roomsOf: (agentId) => agentTeamStore.roomAccessOf(agentId),',
      // the co-invitation
      'store: agentTeamStore,',
      // the operator teams router
      'teamStore: agentTeamStore,',
    ]);
  });

  it('the broker reads the team only through those questions', async () => {
    const text = await readFile(join(MIDDLEWARE, 'src/consultation/consultationBroker.ts'), 'utf8');
    assert.ok(!TEAM_ACCESS.some((pattern) => pattern.test(text)), 'no store, table or edge in the broker');
    assert.equal(text.match(/deps\.leadsMember\(/g)?.length, 1, 'asked in one place');
    // Listed in two places: the offering snapshot (`refresh`), and what an
    // agent reaches through its direct members (`reachableSystemsFor`,
    // ADR-0387 item 9: remembered team figures live as long as their basis).
    assert.equal(text.match(/deps\.listLeadPairs\?\.\(/g)?.length, 2, 'listed in two places');
    assert.match(text, /async reachableSystemsFor\(agentSlug: string\)/);
  });
});

describe('room access: who reads it (ADR-0389)', () => {
  /** Ways code reaches the room access record. */
  const ROOM_ACCESS: readonly RegExp[] = [/\bconversation_room_access\b/, /\bRoomAccessStore\b/, /\broomAccessStore\b/];

  async function sources(dir: string): Promise<string[]> {
    const out: string[] = [];
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (['node_modules', 'dist', 'test', 'tests', '__tests__'].includes(entry.name)) continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) out.push(...(await sources(path)));
      else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) out.push(path);
    }
    return out;
  }

  it('routing reads the record through the index only; nothing else that decides a turn touches it', async () => {
    const allowed = new Set([
      'src/agentTeams/roomAccessStore.ts',
      // the index routing asks, and the grant/reconcile/end logic
      'src/agentTeams/roomAccessIndex.ts',
      'src/agentTeams/roomAccess.ts',
      // types of the presence outcome live with the store
      'src/agentTeams/agentTeamStore.ts',
      'src/routes/operatorAgentRoomAccess.ts',
      'src/platform/kernelSqlRelations.ts',
      'src/index.ts',
    ]);
    const files = [...(await sources(join(MIDDLEWARE, 'src'))), ...(await sources(join(MIDDLEWARE, 'packages')))];
    const readers: string[] = [];
    for (const file of files) {
      const text = await readFile(file, 'utf8');
      if (ROOM_ACCESS.some((pattern) => pattern.test(text))) readers.push(relative(MIDDLEWARE, file).split('\\').join('/'));
    }
    assert.deepEqual(readers.filter((file) => !allowed.has(file)), []);
    const index = await readFile(join(MIDDLEWARE, 'src/index.ts'), 'utf8');
    assert.equal(index.match(/setRoomAccess\(/g)?.length, 1, 'installed in one place');
    assert.equal(index.match(/roomAccessIndex\.giversOf\(/g)?.length, 1, 'answered from the index only');
  });

  it('who may give an agent never reads room access: the giver is checked by its own availability', async () => {
    const access = await readFile(join(MIDDLEWARE, 'src/agentTeams/roomAccess.ts'), 'utf8');
    assert.doesNotMatch(access, /hasRoomAccess|giversOf/);
    const index = await readFile(join(MIDDLEWARE, 'src/index.ts'), 'utf8');
    assert.match(index, /mayGive: \(agentId, sender\) => isAgentAvailableTo\(agentId, sender\)/);
    // The co-invitation of a team (ADR-0386 item 2) asks the same own availability.
    assert.doesNotMatch(await readFile(join(MIDDLEWARE, 'src/agentTeams/teamCoInvite.ts'), 'utf8'), /hasRoomAccess|giversOf/);
    const router = await readFile(join(MIDDLEWARE, 'packages/harness-orchestrator/src/routing/managementRouter.ts'), 'utf8');
    // The giver check inside the router is `isAvailable`, never room access again.
    assert.match(router, /if \(this\.isAvailable\(agent, \{ channelType: request\.channelType, principal: giver\.givenBy \}\)\) return true;/);
  });
});

describe('room access and coupled rooms: loaded before the channels take turns', () => {
  it('index.ts awaits both indexes before it activates the channels', async () => {
    const text = await readFile(join(MIDDLEWARE, 'src/index.ts'), 'utf8');
    const barrier = text.indexOf('roomAccessIndex.ensureLoaded()');
    const coupled = text.indexOf('coupledRooms.ensureLoaded()');
    const channels = text.indexOf('await channelRegistry.activateAllInstalled();');
    assert.ok(barrier > 0 && coupled > 0 && channels > 0);
    assert.ok(barrier < channels && coupled < channels, 'the barrier comes before the channels');
  });

  it('ensureLoaded loads once the database is there, and not again once loaded', async () => {
    let pool = false;
    let reads = 0;
    const store = {
      async listOpen() {
        reads += 1;
        if (!pool) throw new Error('room access store: no database');
        return [];
      },
    };
    const index = new RoomAccessIndex({ store, log: () => {} });
    assert.equal(await index.ensureLoaded(), false, 'no database: not loaded, fail closed');
    pool = true;
    assert.equal(await index.ensureLoaded(), true);
    assert.equal(await index.ensureLoaded(), true);
    assert.equal(reads, 2, 'a loaded index is not read again by the barrier');
  });

  it('CoupledRooms.ensureLoaded behaves the same', async () => {
    let pool = false;
    const store = {
      async listCoupledRooms() {
        if (!pool) throw new Error('agent team store: no database');
        return [];
      },
    };
    const rooms = new CoupledRooms({ store, log: () => {} });
    assert.equal(await rooms.ensureLoaded(), false);
    pool = true;
    assert.equal(await rooms.ensureLoaded(), true);
  });
});

describe('room access and coupled rooms: no database yet is waiting, not a failure', () => {
  it('says "waiting for the database" once, then "loaded"; other errors keep "could not load"', async () => {
    const lines: string[] = [];
    let state: 'none' | 'broken' | 'up' = 'none';
    const index = new RoomAccessIndex({
      store: {
        async listOpen() {
          if (state === 'none') throw new StoreNotReadyError('room access store');
          if (state === 'broken') throw new Error('connection refused');
          return [];
        },
      },
      log: (line) => lines.push(line),
    });
    await index.refresh();
    await index.refresh();
    state = 'broken';
    await index.refresh();
    state = 'up';
    await index.refresh();
    assert.deepEqual(lines, [
      '[room-access] waiting for the database before loading the room access',
      '[room-access] could not load the room access: connection refused',
      '[room-access] loaded 0 room access entries',
    ]);
  });

  it('the coupled rooms say the same', async () => {
    const lines: string[] = [];
    const rooms = new CoupledRooms({
      store: {
        async listCoupledRooms() {
          throw new StoreNotReadyError('agent team store');
        },
      },
      log: (line) => lines.push(line),
    });
    await rooms.refresh();
    assert.deepEqual(lines, ['[team-rooms] waiting for the database before loading the coupled rooms']);
  });

  it('the stores keep their error message for every other caller', () => {
    assert.equal(new StoreNotReadyError('room access store').message, 'room access store: no database');
  });
});
