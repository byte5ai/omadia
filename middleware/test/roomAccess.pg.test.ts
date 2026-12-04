/**
 * ADR-0389 — room access against a real Postgres: migration 0135 applies
 * twice, a large room is covered in one statement, the index loads only open
 * rows of live agents, ends are per room / person / agent, and the presence
 * row keeps what the last invitation came to.
 *
 * Applies the ACTUAL migrations on a minimal `agents` table in its own schema;
 * skips cleanly when no test Postgres is reachable.
 */
import { strict as assert } from 'node:assert';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { Pool } from 'pg';

import { probePgTest } from './_helpers/pgTestDb.js';

import { AgentTeamStore } from '../src/agentTeams/agentTeamStore.js';
import { RoomAccessIndex } from '../src/agentTeams/roomAccessIndex.js';
import { RoomAccessStore, type RoomAccessInput } from '../src/agentTeams/roomAccessStore.js';

const { url: PG_URL, reachable: pgAvailable } = await probePgTest({
  label: 'roomAccess',
  vars: ['GRAPH_PG_TEST_URL', 'MEMORY_PG_TEST_URL', 'DATABASE_URL'],
  timeoutMs: 1_500,
});

const migration = (name: string): string => resolve(dirname(fileURLToPath(import.meta.url)), '..', 'migrations', name);
const MIGRATIONS = [
  '0133_agent_room_presence.sql',
  '0135_conversation_room_access.sql',
].map(migration);
const SCHEMA = `roomaccess_${String(process.pid)}`;
const CHAT = '19:chat@thread.v2';

describe('room access (pg, ADR-0389)', { skip: !pgAvailable }, () => {
  let pool: Pool;
  let store: RoomAccessStore;
  let teams: AgentTeamStore;
  const ids: Record<string, string> = {};
  let statements = 0;

  before(async () => {
    pool = new Pool({ connectionString: PG_URL, max: 4, options: `-c search_path=${SCHEMA}` });
    await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await pool.query(`CREATE SCHEMA ${SCHEMA}`);
    await pool.query(`
      CREATE TABLE ${SCHEMA}.agents (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        slug text NOT NULL UNIQUE,
        name text NOT NULL,
        deleted_at timestamptz
      )`);
    for (const file of MIGRATIONS) {
      const sql = await readFile(file, 'utf8');
      await pool.query(sql);
      await pool.query(sql);
    }
    // Count the statements the store sends (one batch per cover).
    const counting = new Proxy(pool, {
      get(target, prop, receiver) {
        if (prop === 'query') {
          return (...args: unknown[]) => {
            statements += 1;
            return (target.query as (...a: unknown[]) => unknown).apply(target, args);
          };
        }
        return Reflect.get(target, prop, receiver) as unknown;
      },
    });
    store = new RoomAccessStore(counting);
    teams = new AgentTeamStore(pool);
  });

  after(async () => {
    await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`).catch(() => undefined);
    await pool.end();
  });

  beforeEach(async () => {
    await pool.query('TRUNCATE agents CASCADE');
    for (const slug of ['management', 'hr']) {
      const { rows } = await pool.query<{ id: string }>('INSERT INTO agents (slug, name) VALUES ($1, $1) RETURNING id', [slug]);
      ids[slug] = rows[0]?.id ?? '';
    }
  });

  const input = (principal: string, over: Partial<RoomAccessInput> = {}): RoomAccessInput => ({
    channelType: 'teams',
    conversationId: CHAT,
    scopeId: null,
    agentId: ids['management']!,
    principal,
    givenBy: 'user:marta@example.org',
    how: 'invited',
    ...over,
  });

  it('covers a room of 300 people in one statement, and the index holds them', async () => {
    const people = Array.from({ length: 300 }, (_, i) => input(`user:p${String(i)}@example.org`));
    statements = 0;
    const stored = await store.cover(people);
    assert.equal(stored.length, 300);
    assert.equal(statements, 1, 'one batch insert');
    const index = new RoomAccessIndex({ store });
    await index.refresh();
    assert.deepEqual(index.giversOf(ids['management']!, 'teams', { conversationId: CHAT }, 'user:p299@example.org'), [
      { givenBy: 'user:marta@example.org' },
    ]);
  });

  it('a new cover takes an ended row over; ends are per room, person and agent', async () => {
    await store.cover([input('user:bob@example.org'), input('user:carl@example.org'), input('user:bob@example.org', { agentId: ids['hr']! })]);
    const ended = await store.endIn({ channelType: 'teams', rooms: [CHAT] }, ids['management'], 'the person left the room', [
      'user:carl@example.org',
    ]);
    assert.deepEqual(ended.map((row) => row.principal), ['user:carl@example.org']);
    assert.deepEqual((await store.openIn({ channelType: 'teams', rooms: [CHAT] }, ids['management'])).map((r) => r.principal), [
      'user:bob@example.org',
    ]);
    const back = await store.cover([input('user:carl@example.org', { how: 'joined', givenBy: 'user:olga@example.org' })]);
    assert.equal(back[0]?.endedAt, null);
    assert.equal(back[0]?.how, 'joined');
    await store.endOfAgent(ids['management']!, 'the agent was deleted');
    assert.deepEqual(await store.openOfAgent(ids['management']!), []);
    assert.equal((await store.openOfAgent(ids['hr']!)).length, 1, 'another agent keeps its rows');
  });

  it('the same person by invitation and by binding: two rows, each ends on its own (ADR-0389 item 12)', async () => {
    await store.cover([input('user:bob@example.org'), input('user:bob@example.org', { how: 'bound' })]);
    assert.equal((await store.openOfAgent(ids['management']!)).length, 2);
    await store.endIn({ channelType: 'teams', rooms: [CHAT] }, ids['management'], 'the bot left the room', undefined, 'invitation');
    const left = await store.openOfAgent(ids['management']!);
    assert.deepEqual(left.map((row) => row.how), ['bound']);
    // `how` and `source` agree, or the row is refused.
    await assert.rejects(
      pool.query(
        `INSERT INTO conversation_room_access (channel_type, conversation_id, agent_id, principal, given_by, how, source)
         VALUES ('teams', 'x', $1, 'user:x@example.org', 'user:y@example.org', 'bound', 'invitation')`,
        [ids['management']],
      ),
      /check constraint/,
    );
  });

  it('the index never holds rows of a deleted agent', async () => {
    await store.cover([input('user:bob@example.org')]);
    await pool.query('UPDATE agents SET deleted_at = now() WHERE id = $1', [ids['management']]);
    assert.deepEqual(await store.listOpen(), []);
  });

  it('a Teams team is one room: rows are found by the scope', async () => {
    await store.cover([input('user:bob@example.org', { scopeId: 'team-1' })]);
    assert.equal((await store.openIn({ channelType: 'teams', rooms: ['team-1'] })).length, 1);
  });

  it('the presence row keeps what the last invitation came to, and the latecomers', async () => {
    await teams.notePresence({ channelType: 'teams', conversationId: CHAT, scopeId: null, agentId: ids['management']!, addedBy: 'user:marta@example.org' });
    await teams.noteRoomAccess('teams', CHAT, ids['management']!, {
      outcome: 'granted',
      detail: null,
      covered: 3,
      notCovered: 1,
      uncovered: [{ principal: null, name: 'dora', reason: 'no_email' }],
    });
    await teams.noteRoomAccessUncovered('teams', [CHAT], ids['management']!, [
      { principal: 'user:erik@example.org', name: 'erik', reason: 'joined_later' },
    ]);
    const [room] = await teams.roomAccessOf(ids['management']!);
    assert.equal(room?.roomAccess?.outcome, 'granted');
    assert.equal(room?.roomAccess?.covered, 3);
    assert.equal(room?.roomAccess?.notCovered, 2);
    assert.deepEqual(room?.roomAccess?.uncovered.map((p) => p.name), ['dora', 'erik']);
    assert.deepEqual(await teams.presentIn('teams', [CHAT]), [
      { agentId: ids['management'], conversationId: CHAT, outcome: 'granted' },
    ]);
    // The column takes only the outcomes of the ADR.
    await assert.rejects(
      pool.query(`UPDATE conversation_agent_presence SET room_access_outcome = 'too_many_people'`),
      /check constraint/,
    );
  });
});
