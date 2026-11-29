import { readFileSync } from 'node:fs';

/**
 * The prefix migration 0127 gives every Teams identity that existed before
 * the rename to idaria. Read from the migration instead of spelled out, so the
 * tests check the value the database really backfills (and the old brand
 * does not reappear in test code, ADR-0362).
 */
export const LEGACY_TEAMS_NAME_PREFIX: string = (() => {
  const sql = readFileSync(
    new URL('../../migrations/0127_agent_teams_name_prefix.sql', import.meta.url),
    'utf8',
  );
  const match = /ADD COLUMN IF NOT EXISTS name_prefix TEXT NOT NULL DEFAULT '([a-z]+)'/.exec(sql);
  if (!match?.[1]) throw new Error('migration 0127 no longer declares the legacy name prefix');
  return match[1];
})();
