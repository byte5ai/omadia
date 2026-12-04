-- ── ADR-0386 — the rooms an agent's own bot was added to ─────────────────
-- A room is coupled to an agent from the moment a person adds the agent's
-- own bot to it, also while the agent has no team member yet. Without a
-- member there is no co-invitation record (`conversation_team_invites` is
-- keyed by the member), so nothing said where the agent is. This table does:
-- one row per (conversation, agent), with the room (`scope_id`, as in 0131)
-- and the person who added the bot (`added_by`, a routing principal).
--
-- Its ONE reader is the co-invitation: when the agent gets a member later,
-- the member follows it into these rooms. The row lets nobody address
-- anybody and decides nothing about routing or availability; the coupled-room
-- exception still needs a settled co-invitation of a member.
--
-- `ended_at` is set when the bot leaves the room or the agent is deleted; a
-- bot that is added again reopens the row. A bot that merely came along with
-- its lead gets no row (one level). No secret and no message content.
--
-- Idempotent: the schema CI gate applies every file twice.

CREATE TABLE IF NOT EXISTS conversation_agent_presence (
  channel_type    TEXT        NOT NULL,
  conversation_id TEXT        NOT NULL,
  scope_id        TEXT        NULL,
  agent_id        UUID        NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  added_by        TEXT        NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  ended_at        TIMESTAMPTZ NULL,
  PRIMARY KEY (channel_type, conversation_id, agent_id)
);

CREATE INDEX IF NOT EXISTS conversation_agent_presence_agent_idx
  ON conversation_agent_presence (agent_id)
  WHERE ended_at IS NULL;
