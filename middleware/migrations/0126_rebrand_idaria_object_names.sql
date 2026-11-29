-- ── ADR-0362 — the product name is idaria: rename core objects named after omadia ──
--
-- Applied migration files are never edited, so the objects they created keep
-- the old brand in their names while the code now uses the new one. This file
-- renames them, once, in the core series:
--
--   generated_objects.owner_omadia_user_id  -> owner_idaria_user_id   (0119)
--   dev_repos.trigger_label DEFAULT 'omadia-dev' -> 'idaria-dev'      (0027)
--
-- The default only applies to repos registered from now on; rows that already
-- store 'omadia-dev' keep it (it is the GitHub issue label of that repo, data
-- the one-time instance migration of ADR-0362 owns, like plugin ids).
--
-- Knowledge-graph tables are renamed in the knowledge-graph-neon series
-- (0041_rebrand_idaria_column_names.sql): that series creates them, and core
-- runs before it at boot, so a rename here would find nothing on a fresh
-- database and leave the old names behind.
--
-- Idempotent: each rename runs only while the old column exists and the new
-- one does not; a missing table (a deployment that never ran 0027) is skipped.
--
-- Machine-readable for scripts/migration-reapply-skips.mjs (an earlier file
-- that names a renamed column cannot be re-applied after this one):
-- renames-column: generated_objects.owner_omadia_user_id owner_idaria_user_id

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_attribute
     WHERE attrelid = to_regclass('generated_objects')
       AND attname = 'owner_omadia_user_id' AND NOT attisdropped
  ) AND NOT EXISTS (
    SELECT 1 FROM pg_attribute
     WHERE attrelid = to_regclass('generated_objects')
       AND attname = 'owner_idaria_user_id' AND NOT attisdropped
  ) THEN
    ALTER TABLE generated_objects RENAME COLUMN owner_omadia_user_id TO owner_idaria_user_id;
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_attribute
     WHERE attrelid = to_regclass('dev_repos')
       AND attname = 'trigger_label' AND NOT attisdropped
  ) THEN
    ALTER TABLE dev_repos ALTER COLUMN trigger_label SET DEFAULT 'idaria-dev';
  END IF;
END
$$;
