/**
 * Where the kernel stores plugin ids in Postgres (`public` schema), and how
 * each column is rewritten. Verified against the schema the migrations of
 * this checkout create and against the code that writes each column; see
 * docs/rebrand-instance-migration.md for the table and the reasons.
 *
 * Kinds:
 *  - `id`      the whole value is a plugin id (only an exact old id changes);
 *  - `token`   a structured value with an embedded id (scope, template id,
 *              `plugin:<id>`, `plugin <id>`);
 *  - `idArray` a text[] of ids;
 *  - `json`    jsonb: identifier-shaped keys and strings, see ids.mjs;
 *  - `path`    a memory virtual path: embedded ids plus the sanitised session
 *              scope segment (`/memories/sessions/omadia-channel-api-…`);
 *  - `ledger`  a plugin ledger table name (`plg_omadia_x_migrations`);
 *  - `jsonKey` a top-level JSON key renamed (value kept), nothing else;
 *  - `prefix`  a literal prefix swapped (stored container names).
 *
 * A table or column missing from the database is skipped and reported, so
 * the list also works on an instance that never ran a given migration.
 */

/** Hash-chained, signed or encrypted data. Never written, asserted below. */
export const NEVER_WRITTEN_TABLES = Object.freeze([
  'turn_receipts',
  'audit_checkpoints',
  'audit_stream_heads',
  'profile_snapshot',
  'profile_snapshot_asset',
  'dataset_rows',
]);

const id = (name) => ({ name, kind: 'id' });
const token = (name) => ({ name, kind: 'token' });
const json = (name, renameKeys) => ({ name, kind: 'json', ...(renameKeys ? { renameKeys } : {}) });

export const ROW_LOCATIONS = Object.freeze([
  // Plugin bindings and grants. The grant tables are deny-by-default: a row
  // left under the old id is a permission the plugin silently loses.
  { table: 'agent_plugins', columns: [id('plugin_id'), json('config')] },
  { table: 'plugin_sql_grants', columns: [id('plugin_id'), { name: 'ledger', kind: 'ledger' }] },
  { table: 'plugin_mcp_grants', columns: [id('plugin_id')] },
  { table: 'plugin_public_path_grants', columns: [id('plugin_id')] },
  { table: 'plugin_verdicts', columns: [id('plugin_id')] },
  { table: 'dev_repo_plugin_grants', columns: [id('plugin_id')] },
  { table: 'agent_archetypes', columns: [id('source')] },
  { table: 'generated_objects', columns: [id('producer'), token('scope')] },
  // Channel types are full plugin ids (`@omadia/channel-api`).
  { table: 'channel_bindings', columns: [id('channel_type')] },
  { table: 'agent_default_entries', columns: [id('channel_type')] },
  { table: 'agent_selections', columns: [id('channel_type')] },
  { table: 'agent_channel_identities', columns: [id('channel_type')] },
  { table: 'agent_channel_policies', columns: [id('channel_type')] },
  { table: 'observed_conversation_invites', columns: [id('channel_type')] },
  { table: 'open_card_questions', columns: [id('channel_type')] },
  { table: 'system_notice_outbox', columns: [id('channel_type')] },
  { table: 'agent_consultation_calls', columns: [id('channel_type')] },
  { table: 'agent_consultation_grants', columns: [{ name: 'channel_scope', kind: 'idArray' }] },
  { table: 'conductor_awaits', columns: [id('channel_type')] },
  { table: 'conductor_channel_bindings', columns: [id('channel_type'), token('channel_scope')] },
  { table: 'conductor_ephemeral_attachments', columns: [id('channel_type')] },
  { table: 'conversation_message_subscriptions', columns: [id('channel_type'), id('plugin_id')] },
  { table: 'conversation_reservations', columns: [id('channel_type'), id('plugin_id')] },
  { table: 'conversation_process_messages', columns: [id('channel_type'), id('plugin_id')] },
  { table: 'conversation_link_requests', columns: [id('channel_type'), id('plugin_id')] },
  { table: 'session_conversations', columns: [id('channel_type'), id('plugin_id')] },
  { table: 'execution_scopes', columns: [id('plugin_id'), json('targets')] },
  { table: 'agents', columns: [{ name: 'available_channels', kind: 'idArray' }] },
  { table: 'agent_recipient_grants', columns: [id('channel')] },
  { table: 'credential_ask_deliveries', columns: [id('channel')] },
  { table: 'agent_triggers', columns: [id('delivery_channel'), json('target')] },
  { table: 'routines', columns: [id('channel'), id('agent_id'), token('origin_scope'), json('conversation_ref')] },
  { table: 'directory_people', columns: [id('source')] },
  { table: 'directory_sync_state', columns: [id('source')] },
  { table: 'credentials', columns: [id('owner_ref')] },
  { table: 'credential_asks', columns: [id('owner_ref')] },
  // Plugin-keyed state of kernel services (agent_id holds the plugin id).
  { table: 'nudge_state', columns: [id('agent_id')] },
  { table: 'nudge_emissions', columns: [id('agent_id')] },
  { table: 'agent_priorities', columns: [id('agent_id')] },
  { table: 'public_mcp_key_bindings', columns: [id('agent_id')] },
  { table: 'conductor_ephemeral_run_state', columns: [id('agent_id')] },
  // Usage, audit and MCP logs: not hash-chained, rewritten so dashboards
  // group old and new rows together.
  { table: 'token_usage', columns: [token('source')] },
  { table: 'admin_audit', columns: [token('target'), json('before'), json('after')] },
  { table: 'mcp_call_log', columns: [id('caller_agent'), { name: 'server_name', kind: 'exact', pairs: { 'omadia-public-mcp': 'idaria-public-mcp' } }] },
  // Conductor: workflows instantiated from a plugin template carry
  // `plugin:<pluginId>:<name>` (src/plugins/pluginTemplates.ts).
  { table: 'conductor_templates', columns: [token('id')] },
  { table: 'conductor_template_versions', columns: [token('template_id'), json('manifest')] },
  { table: 'conductor_template_instantiations', columns: [token('template_id')] },
  { table: 'conductor_workflows', columns: [token('template_id'), id('created_by_agent')] },
  { table: 'conductor_workflow_versions', columns: [json('graph')] },
  { table: 'conductor_runs', columns: [json('trigger_source')] },
  // Session scopes embed the channel plugin id (`@omadia/channel-api::c1`).
  { table: 'graph_nodes', columns: [token('external_id'), token('scope'), json('properties')] },
  { table: 'processes', columns: [token('scope')] },
  // The stored container name the sandbox backend re-attaches by
  // (dockerSandbox.ts); `--docker` renames the container the same way.
  { table: 'sandbox_registry', columns: [token('scope_key'), { name: 'sandbox_ref', kind: 'prefix', from: 'omadia-sbx-', to: 'idaria-sbx-' }] },
  { table: 'publish_versions', columns: [token('source_scope_key')] },
  { table: 'attachment_scope_bindings', columns: [token('scope_ref')] },
  { table: 'agent_trigger_spend', columns: [token('scope')] },
  { table: 'privacy_field_candidates', columns: [token('scope')] },
  { table: 'memory_files', columns: [{ name: 'virtual_path', kind: 'path' }] },
  // Discretion labels are keyed by the labelled subject. A memory file's key
  // is its virtual path, so it moves with `memory_files.virtual_path`; a row
  // left under the old path would leave the renamed file unlabelled. Turn
  // keys carry the sanitised scope, not an id, and stay. Source labels name
  // the producing plugin (`{"kind":"source","system":"<id>"}`).
  { table: 'discretion_labels', columns: [{ name: 'subject_id', kind: 'path' }, json('labels')] },
  { table: 'discretion_flow_audit', columns: [id('target')] },
  { table: 'execution_grant_uses', columns: [id('asked_by')] },
  // The stored task input carries the execution context under a brand-named
  // key (harness-orchestrator/src/tasks/taskTypes.ts TASK_CONTEXT_KEY).
  { table: 'tasks', columns: [json('input', { __omadia_execution_context: '__idaria_execution_context' })] },
  { table: 'platform_settings', columns: [json('value')] },
  // Teams conversation references (knowledge-graph 0031) carry a brand-named
  // top-level key in the stored reference (channel-teams).
  { table: 'teams_conversation_refs', columns: [{ name: 'ref', kind: 'jsonKey', from: 'omadiaTeamAadGroupId', to: 'idariaTeamAadGroupId' }] },
]);

for (const loc of ROW_LOCATIONS) {
  if (NEVER_WRITTEN_TABLES.includes(loc.table)) {
    throw new Error(`locations.mjs: ${loc.table} is never written by this migration`);
  }
}
