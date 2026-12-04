-- ── ADR-0386 — the room of a co-invitation, and its end ──────────────
-- `conversation_team_invites` (0130) keyed a co-invitation by conversation.
-- On platforms that install a bot per container (Microsoft Teams: per team),
-- the room people share with the agents is that container, and every channel
-- of it has a conversation id of its own. `scope_id` records it (the team's
-- group id); NULL = the conversation is the room.
--
-- A member that came along with its lead may be addressed in that room by
-- people who may use the lead. That holds while the row is `invited` or
-- `already_present`. The new status `ended` closes it: the lead or the member
-- left the room. The row stays, so the operator reads what happened.
--
-- `brought_by_kernel` is true when the kernel's own request put the member's
-- bot into the room. Only those are taken out again when the lead leaves: a
-- bot that was there before, or that a person added, is not the kernel's to
-- remove.
--
-- Idempotent: the columns are added once, the CHECK is replaced by name.

ALTER TABLE conversation_team_invites
  ADD COLUMN IF NOT EXISTS scope_id TEXT NULL;

ALTER TABLE conversation_team_invites
  ADD COLUMN IF NOT EXISTS brought_by_kernel BOOLEAN NOT NULL DEFAULT false;

CREATE INDEX IF NOT EXISTS conversation_team_invites_room_idx
  ON conversation_team_invites (channel_type, scope_id, member_agent_id)
  WHERE scope_id IS NOT NULL;

ALTER TABLE conversation_team_invites
  DROP CONSTRAINT IF EXISTS conversation_team_invites_status_check;

ALTER TABLE conversation_team_invites
  ADD CONSTRAINT conversation_team_invites_status_check
  CHECK (status IN (
    'invited', 'already_present', 'needs_human', 'no_own_bot',
    'not_available', 'unsupported', 'failed', 'ended'
  ));
