-- ── ADR-0362 — remember the prefix an agent's Azure objects were named with ──
-- Adds `name_prefix` to `agent_teams_identities`.
--
-- The runner names two Azure objects from the bot slug and finds them again
-- by that name, not by an id it stored:
--
--   * the Entra app registration: Graph `uniqueName` `<prefix>-teams-bot-<slug>`
--     (create-or-adopt; a resume before `app_registered` has no other handle);
--   * the Azure bot: ARM handle `<prefix>-<slug>-<appId8>` (create, and the
--     teardown deletes by it).
--
-- Both names are immutable once created. The rename to idaria changed the
-- prefix in code, so an agent provisioned before it would be looked up under
-- a name it never had: a resume would register a second app in the tenant,
-- and a reset would read the bot as already gone and orphan it after deleting
-- the app. So each row keeps the prefix its objects carry.
--
-- Rows that exist when this runs were named before the rename and get
-- 'omadia'; rows created afterwards get 'idaria'. A reset clears the Azure
-- objects and moves the row to the current prefix (agentTeamsIdentityStore
-- `resetForRetry`), so a re-provisioned agent is named idaria.
--
-- Idempotent: the column is added once with the legacy default (which fills
-- every existing row), then the default moves to the current prefix; a re-run
-- only re-sets that default.

ALTER TABLE agent_teams_identities
  ADD COLUMN IF NOT EXISTS name_prefix TEXT NOT NULL DEFAULT 'omadia';

ALTER TABLE agent_teams_identities
  ALTER COLUMN name_prefix SET DEFAULT 'idaria';
