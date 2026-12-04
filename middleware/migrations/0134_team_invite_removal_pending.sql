-- ── ADR-0386 — a removal the channel could not confirm stays on record ──
-- When a coupling ends, the kernel takes out the member bots it brought in.
-- A platform may fail to confirm that for minutes (Microsoft Graph lists a
-- fresh or just-updated install with a delay, or refuses the delete while a
-- team's membership is changing). The retries were timers in memory: a
-- restart, or a delay longer than the last timer, left the bot in the room
-- with nothing that would try again.
--
-- `removal_pending_since` marks such a row: set at the first attempt the
-- channel called retryable, cleared when the bot is out, when the channel
-- gives a final answer, or when the member is brought in again. A sweep asks
-- again for rows marked within the last day. The operator reads the flag in
-- the lead's invitation list.
--
-- Idempotent.

ALTER TABLE conversation_team_invites
  ADD COLUMN IF NOT EXISTS removal_pending_since TIMESTAMPTZ NULL;

CREATE INDEX IF NOT EXISTS conversation_team_invites_removal_pending_idx
  ON conversation_team_invites (removal_pending_since)
  WHERE removal_pending_since IS NOT NULL;
