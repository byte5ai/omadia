-- ADR-0362 — the product name is idaria: rename knowledge-graph columns named
-- after omadia.
--
-- Applied migration files are never edited, so the columns they created keep
-- the old brand while the code now uses the new one. This file renames them,
-- once, in the series that created them:
--
--   memory_acl_audit.actor_omadia_user_id    -> actor_idaria_user_id       (0018)
--   datasets.owner_omadia_user_id            -> owner_idaria_user_id       (0029)
--   processes.created_by_omadia_user_id      -> created_by_idaria_user_id  (0038)
--   graph_nodes.properties key 'omadiaUserId' -> 'idariaUserId'
--     (the canonical user id on user-cluster nodes; read by neonKnowledgeGraph.ts,
--     routines/accountRoutineOwner.ts and services/memberNames.ts)
--
-- Index names carry no brand; an index follows its column through a rename.
-- The core counterpart is migrations/0126_rebrand_idaria_object_names.sql.
--
-- Idempotent: each rename runs only while the old column exists and the new
-- one does not; the JSON key is moved only on rows that still carry it, and a
-- row that already has the new key keeps its value.
--
-- Machine-readable for middleware/scripts/migration-reapply-skips.mjs (an
-- earlier file that names a renamed column cannot be re-applied after this one):
-- renames-column: memory_acl_audit.actor_omadia_user_id actor_idaria_user_id
-- renames-column: datasets.owner_omadia_user_id owner_idaria_user_id
-- renames-column: processes.created_by_omadia_user_id created_by_idaria_user_id

DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT * FROM (VALUES
      ('memory_acl_audit', 'actor_omadia_user_id',      'actor_idaria_user_id'),
      ('datasets',         'owner_omadia_user_id',      'owner_idaria_user_id'),
      ('processes',        'created_by_omadia_user_id', 'created_by_idaria_user_id')
    ) AS t(tbl, old_name, new_name)
  LOOP
    IF EXISTS (
      SELECT 1 FROM pg_attribute
       WHERE attrelid = to_regclass(r.tbl) AND attname = r.old_name AND NOT attisdropped
    ) AND NOT EXISTS (
      SELECT 1 FROM pg_attribute
       WHERE attrelid = to_regclass(r.tbl) AND attname = r.new_name AND NOT attisdropped
    ) THEN
      EXECUTE format('ALTER TABLE %I RENAME COLUMN %I TO %I', r.tbl, r.old_name, r.new_name);
    END IF;
  END LOOP;
END
$$;

UPDATE graph_nodes
   SET properties = (properties - 'omadiaUserId')
       || jsonb_build_object('idariaUserId', COALESCE(properties->'idariaUserId', properties->'omadiaUserId'))
 WHERE properties ? 'omadiaUserId';
