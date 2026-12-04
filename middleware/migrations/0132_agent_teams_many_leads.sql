-- ── ADR-0384 (revised 2026-12-04) — an agent may have several leads ──────
-- Owner decision: an agent may be a member of more than one team. The
-- relation is a directed acyclic graph, no longer a forest.
--   - `agent_team_members_one_lead_idx` (one row per member, 0130) goes.
--     What stays unique is the pair: the primary key (lead, member).
--   - A plain index on the member serves "who leads this agent".
--   - Cycles and self-membership stay refused (operator route and store;
--     `agent_team_members_not_self` from 0130 stays).
-- Idempotent: the schema CI gate applies every file twice.

DROP INDEX IF EXISTS agent_team_members_one_lead_idx;

CREATE INDEX IF NOT EXISTS agent_team_members_member_idx
  ON agent_team_members (member_agent_id);
