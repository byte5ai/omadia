-- ── ADR-0384 / ADR-0386 — agent teams and co-invitation ──────────────
-- Later files change what this header says: 0132 allows several leads per
-- member, and ADR-0387 makes the team the consultation permission lead →
-- direct member. The text below is the state of this file alone.
-- 1. `agent_team_members` — a named, directed relation between two agents:
--    `lead_agent_id` leads the team `member_agent_id` belongs to.
--    - An agent has at most one lead (`UNIQUE (member_agent_id)`), so the org
--      chart is a forest. A lead has any number of members; a member may lead
--      a team of its own. Cycles are refused by the operator route.
--    - It is not a reporting line and not a delegation. It decides nothing
--      about routing, availability, grants, reach, discretion, consultation
--      or the prompt. Its only readers are the operator UI's org chart and
--      the co-invitation below.
--    - Rows go with the agent: the delete route removes them at the soft
--      delete, the foreign keys at the purge.
-- 2. `conversation_team_invites` — what happened to each member when its lead
--    was added to a conversation: one row per (conversation, lead, member)
--    with the outcome the operator reads. `status` is one of
--    invited | already_present | needs_human | no_own_bot | not_available |
--    unsupported | failed. `invited_by` is the routing principal of the
--    person who added the lead. No secret and no message content.
--
-- Idempotent: the schema CI gate applies every file twice. Constraint probes
-- are scoped by `conrelid` (lesson of 0056).

CREATE TABLE IF NOT EXISTS agent_team_members (
  lead_agent_id   UUID        NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  member_agent_id UUID        NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  created_by      TEXT        NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (lead_agent_id, member_agent_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS agent_team_members_one_lead_idx
  ON agent_team_members (member_agent_id);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'agent_team_members_not_self'
       AND conrelid = 'agent_team_members'::regclass
  ) THEN
    ALTER TABLE agent_team_members
      ADD CONSTRAINT agent_team_members_not_self
      CHECK (lead_agent_id <> member_agent_id);
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS conversation_team_invites (
  channel_type    TEXT        NOT NULL,
  conversation_id TEXT        NOT NULL,
  lead_agent_id   UUID        NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  member_agent_id UUID        NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  status          TEXT        NOT NULL,
  detail          TEXT,
  invite_url      TEXT,
  invited_by      TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (channel_type, conversation_id, lead_agent_id, member_agent_id)
);

CREATE INDEX IF NOT EXISTS conversation_team_invites_lead_idx
  ON conversation_team_invites (lead_agent_id, updated_at DESC);

CREATE INDEX IF NOT EXISTS conversation_team_invites_member_idx
  ON conversation_team_invites (channel_type, conversation_id, member_agent_id);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'conversation_team_invites_status_check'
       AND conrelid = 'conversation_team_invites'::regclass
  ) THEN
    ALTER TABLE conversation_team_invites
      ADD CONSTRAINT conversation_team_invites_status_check
      CHECK (status IN (
        'invited', 'already_present', 'needs_human', 'no_own_bot',
        'not_available', 'unsupported', 'failed'
      ));
  END IF;
END $$;
