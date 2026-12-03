-- ── ADR-0377 — an agent may carry an area ("Bereich") for grouping ──
-- Adds `agents.area`: free text naming the part of the organisation an agent
-- works for (Sales, Service, …), so the operator UI can group the workforce
-- in its org chart. NULL = no area.
--
-- Ordering only. Nothing at run time reads it: no routing, no rights, no
-- prompt content, no availability. An area is not a team, not a role and not
-- a supervisor.
--
-- The route trims the value, collapses inner whitespace, refuses control
-- characters and caps it at 60 characters. The CHECK holds the same rules for
-- every other writer, as far as Postgres' regex classes see whitespace (the
-- route's `trim` also strips non-ASCII spaces).
-- Idempotent: the column and the constraint are added once. The constraint
-- probe is scoped by `conrelid` (lesson of 0056: names are unique per table,
-- not per database).

ALTER TABLE agents
  ADD COLUMN IF NOT EXISTS area TEXT NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'agents_area_shape' AND conrelid = 'agents'::regclass
  ) THEN
    ALTER TABLE agents
      ADD CONSTRAINT agents_area_shape
      CHECK (
        area IS NULL OR (
          char_length(area) BETWEEN 1 AND 60
          AND area !~ '^[[:space:]]|[[:space:]]$|[[:space:]][[:space:]]|[[:cntrl:]]'
        )
      );
  END IF;
END $$;
