/**
 * Known shapes of Crush's session store, for drift detection. Built from
 * charmbracelet/crush at v1.0.0 (4ffa23c99ecc5d125c5770605bbe2999f10dd9f0,
 * released 2026-12-10): internal/db/models.go (sqlc models), the migrations
 * in internal/db/migrations (DDL), internal/message/content.go and the
 * partType constants in internal/message/message.go. Older releases wrote a
 * few values v1.0.0 no longer does; rows they wrote stay in the database, so
 * those are listed too and marked "legacy" with the release they come from.
 * A table, column, role, part field, finish reason or tool outcome missing
 * here is reported by `doctor` as drift.
 */
const set = (...keys: string[]): ReadonlySet<string> => new Set(keys);

/** Tables Crush creates. `sqlite_sequence` is SQLite's own and is ignored. */
export const KNOWN_TABLES = set(
  'goose_db_version', 'sessions', 'messages', 'files', 'read_files', 'disabled_skills', 'enabled_skills',
  'mcp_disabled_servers', 'mcp_enabled_servers',
  // 20261201000001_add_compaction_ledger.sql (v1.0.0).
  'compaction_ledger',
);

export const SESSION_COLUMNS = set(
  'id', 'parent_session_id', 'title', 'message_count', 'prompt_tokens', 'completion_tokens', 'cost',
  'updated_at', 'created_at', 'summary_message_id', 'todos', 'channel',
  // 20261201000000_add_summary_cut_message_id.sql (v1.0.0).
  'summary_cut_message_id', 'prev_summary_message_id', 'prev_summary_cut_message_id',
);
export const SESSION_COUNT_COLUMNS = ['message_count', 'prompt_tokens', 'completion_tokens', 'cost'] as const;

export const MESSAGE_COLUMNS = set(
  'id', 'session_id', 'role', 'parts', 'model', 'created_at', 'updated_at', 'finished_at', 'provider',
  'is_summary_message', 'prism_model_id', 'prism_model_name', 'prism_hypercredit_savings',
  'prism_dollar_savings', 'model_name', 'prism_model_effort_id', 'prism_model_effort_name',
);
export const MESSAGE_COUNT_COLUMNS = [
  'created_at', 'updated_at', 'finished_at', 'is_summary_message', 'prism_hypercredit_savings', 'prism_dollar_savings',
] as const;

/** `MessageRole` in internal/message/content.go. */
export const ROLES = set('user', 'assistant', 'system', 'tool');

/** The keys on each element of `parts` (`partWrapper`). */
export const PART_WRAPPER_FIELDS = set('type', 'data');

/** The payload fields of every `partType` (`unmarshalPart` and the structs in content.go). */
export const PART_FIELDS: Readonly<Record<string, ReadonlySet<string>>> = {
  reasoning: set('thinking', 'signature', 'thought_signature', 'tool_id', 'responses_data', 'started_at', 'finished_at'),
  text: set('text', 'hidden', 'context'),
  image_url: set('url', 'detail'),
  // BinaryContent has no json tags: Go writes the field names as-is.
  binary: set('Path', 'MIMEType', 'Data'),
  // `type` is legacy: ToolCall.Type, written from v0.1.0 to v0.12.0 (gone in v0.13.0).
  tool_call: set('id', 'name', 'input', 'provider_executed', 'finished', 'started_at_ms', 'type'),
  tool_result: set('tool_call_id', 'name', 'content', 'data', 'mime_type', 'metadata', 'is_error', 'outcome', 'finished_at_ms'),
  finish: set('reason', 'time', 'message', 'details'),
  shell_command: set('command', 'output', 'exit_code'),
  sub_agent_report: set('label', 'output', 'failed', 'model', 'mid_turn', 'job'),
};
export const PART_TYPES: ReadonlySet<string> = new Set(Object.keys(PART_FIELDS));

/**
 * `FinishReason` values in content.go. `permission_denied` is legacy
 * (FinishReasonPermissionDenied, v0.1.0 to v0.62.0, gone in v0.65.0; a
 * denial now ends the turn as `end_turn` with a tool result whose
 * `outcome` is "denied").
 */
export const FINISH_REASONS = set(
  'end_turn', 'max_tokens', 'tool_use', 'canceled', 'error', 'content_filter', 'unknown', 'permission_denied',
);

/** `ToolResultOutcome` values in content.go (v1.0.0): user-initiated endings, as opposed to tool failures. */
export const TOOL_OUTCOMES = set('denied', 'cancelled', 'interrupted');
