-- ── ADR-0365 — kernel capabilities become grants ──
--
-- Until now a tool the kernel registers itself (no owning plugin: `execute`,
-- `publish`, the process tools, `manage_routine`, the trigger tools,
-- `transcribe_recording`, `find_free_slots`/`book_meeting`,
-- `request_self_extension`) ran for every standard agent without a grant.
-- From this release an agent holds such a capability only through an
-- `agent_plugins` row whose `plugin_id` is `kernel:<capability>`.
--
-- So that no named agent silently loses a tool it has today, every existing
-- agent that is not a facilitator gets one row per capability, once (this
-- includes agents of plugin-provided archetypes, which followed the same
-- ungated rule; for an archetype that omits `tool_grant` the rows grant
-- nothing). The rows are visible and
-- revocable like any grant; agents created later start without them. The
-- instance default agent gets none: it holds the base modules only.
--
-- Idempotent (the CI schema job applies everything twice): ON CONFLICT keeps
-- an existing row, enabled or not.

INSERT INTO agent_plugins (agent_id, plugin_id, config, enabled)
SELECT a.id, cap.plugin_id, '{}'::jsonb, true
  FROM agents a
 CROSS JOIN (VALUES
   ('kernel:sandbox'),
   ('kernel:publish'),
   ('kernel:processMemory'),
   ('kernel:routines'),
   ('kernel:triggers'),
   ('kernel:transcription'),
   ('kernel:calendar'),
   ('kernel:selfExtension')
 ) AS cap(plugin_id)
 WHERE a.archetype <> 'facilitator'
   AND a.deleted_at IS NULL
   AND NOT EXISTS (
     SELECT 1
       FROM agent_default_entries d
      WHERE d.agent_id = a.id
        AND d.principal IS NULL
        AND d.channel_type IS NULL
   )
ON CONFLICT (agent_id, plugin_id) DO NOTHING;
