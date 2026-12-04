-- ── ADR-0389 — inviting an agent into a room lets the people there use it ──
-- A person who may use an agent by its own availability and adds the agent's
-- own bot to a room gives the agent to the people on that room's roster, in
-- that room only. An operator who binds a conversation to an agent does the
-- same (ADR-0389 item 12). One row per (conversation, agent, person, source):
-- who gave it (`given_by`, a routing principal), how (`invited` with the bot,
-- `joined` when a person entitled to it added the person later, `operator`
-- through the operator route, `bound` through a binding) and when it ended
-- (`ended_at`, `end_reason`). `source` keeps the two ways apart (`invitation`,
-- `binding`): the same person may hold both, and each ends on its own (the
-- bot leaving ends the invitation, the binding going ends the binding).
--
-- Routing reads these rows through one in-memory index, never directly. A
-- row counts only while its giver may still use the agent by its own
-- availability, read on every turn; a row the operator gave rests on nobody.
-- `scope_id` is the room where the channel states one (Teams: the team), as
-- in 0131/0133; without it the conversation is the room.
--
-- `conversation_agent_presence` (0133) gets what the last invitation came to:
-- `granted` or why not, with the number of people covered and not covered,
-- and the people that are not (`room_access_uncovered`, a bounded list of
-- `{ principal, name, reason }`). The presence row still gives nobody
-- anything. No secret and no message content.
--
-- Idempotent: the schema CI gate applies every file twice.

CREATE TABLE IF NOT EXISTS conversation_room_access (
  channel_type    TEXT        NOT NULL,
  conversation_id TEXT        NOT NULL,
  scope_id        TEXT        NULL,
  agent_id        UUID        NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  principal       TEXT        NOT NULL,
  given_by        TEXT        NOT NULL,
  how             TEXT        NOT NULL CHECK (how IN ('invited', 'joined', 'operator', 'bound')),
  source          TEXT        NOT NULL CHECK (source IN ('invitation', 'binding')),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  ended_at        TIMESTAMPTZ NULL,
  end_reason      TEXT        NULL,
  CHECK ((how = 'bound') = (source = 'binding')),
  PRIMARY KEY (channel_type, conversation_id, agent_id, principal, source)
);

CREATE INDEX IF NOT EXISTS conversation_room_access_open_idx
  ON conversation_room_access (agent_id)
  WHERE ended_at IS NULL;

ALTER TABLE conversation_agent_presence
  ADD COLUMN IF NOT EXISTS room_access_outcome TEXT NULL
    CHECK (room_access_outcome IN ('granted', 'inviter_unknown', 'inviter_not_available', 'roster_unavailable')),
  ADD COLUMN IF NOT EXISTS room_access_detail TEXT NULL,
  ADD COLUMN IF NOT EXISTS room_access_covered INTEGER NULL,
  ADD COLUMN IF NOT EXISTS room_access_not_covered INTEGER NULL,
  ADD COLUMN IF NOT EXISTS room_access_uncovered JSONB NULL,
  ADD COLUMN IF NOT EXISTS room_access_at TIMESTAMPTZ NULL;
