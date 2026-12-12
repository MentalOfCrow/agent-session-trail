/**
 * Known record shapes of Mistral Vibe, for drift reports. Two layouts:
 *
 * 2.x session folders (`<prefix>_<YYYYmmdd>_<HHMMSS>_<id8>/` holding
 * `messages.jsonl` and `meta.json`): the union of every 2.x writer from
 * v2.0.0 to v2.26.1 (each release tag of mistralai/mistral-vibe was read):
 * LLMMessage, ToolCall, FunctionCall, SessionMetadata and AgentStats in
 * vibe/core/types.py, plus the keys SessionLogger.save_interaction adds to
 * meta.json (vibe/core/session/session_logger.py).
 *
 * The Unified store (`unified/<session id>/`, Vibe 2.25.7 to 3.2.3): the app
 * server's `meta.json` (SessionMetadata of vibe/core/types.py), the store's
 * pointer, manifest, journal records and projection ops
 * (harness/runtimes/python/.../vibe/_storage.py), and the public history
 * entries the projection holds (.../vibe/_projection.py, session_protocol.py).
 */
export const MESSAGE_FIELDS = new Set([
  'role', 'content', 'images', 'injected', 'reasoning_content', 'reasoning_state',
  'reasoning_signature', 'reasoning_payloads', 'reasoning_message_id', 'tool_calls', 'name',
  'tool_call_id', 'tool_result', 'message_id', 'user_display_content', 'input_text', 'resources',
  'manual_shell', 'context_boundary',
]);
export const MESSAGE_ROLES = new Set(['user', 'assistant', 'system', 'tool']);
export const TOOL_FIELDS = new Set(['id', 'index', 'function', 'type', 'presentation']);
export const FUNCTION_FIELDS = new Set(['name', 'arguments']);
export const META_FIELDS = new Set([
  'session_id', 'parent_session_id', 'start_time', 'end_time', 'git_commit', 'git_branch',
  'environment', 'origin_directory', 'username', 'child_sessions', 'loops', 'title', 'title_source',
  'bumped_at', 'pinned_at', 'archived_at', 'unseen_at', 'seen_at', 'experiments', 'config',
  'import_provenance', 'created_worktree', 'stats', 'total_messages', 'last_message_fingerprint',
  'tools_available', 'agent_profile', 'system_prompt',
]);
export const STATS_FIELDS = new Set([
  'steps', 'session_prompt_tokens', 'session_completion_tokens', 'session_cached_tokens',
  'tool_calls_agreed', 'tool_calls_rejected', 'tool_calls_hook_denied', 'tool_calls_failed',
  'tool_calls_succeeded', 'context_tokens', 'last_turn_prompt_tokens', 'last_turn_completion_tokens',
  'last_turn_cached_tokens', 'last_turn_duration', 'tokens_per_second', 'input_price_per_million',
  'output_price_per_million', 'cached_input_price_per_million', 'session_total_llm_tokens',
  'last_turn_total_tokens', 'session_cost',
]);
/** Stats fields that may be null as written (`cached_input_price_per_million: float | None`). */
export const NULLABLE_STATS = new Set(['cached_input_price_per_million']);

/** The Unified app server's meta.json, v2.25.0 to v3.2.3. */
export const UNIFIED_META_FIELDS = new Set([
  'session_id', 'parent_session_id', 'start_time', 'end_time', 'git_commit', 'git_branch',
  'environment', 'origin_directory', 'username', 'child_sessions', 'loops', 'title', 'title_source',
  'bumped_at', 'pinned_at', 'archived_at', 'unseen_at', 'seen_at', 'experiments', 'config',
  'runtime_path', 'token_usage', 'context_usage', 'context_tokens', 'context_tokens_position',
  'runtime', 'first_prompt_preview', 'import_provenance', 'created_worktree', 'project', 'artifacts',
  'dismissed_artifacts', 'worktrees', 'owed_replies', 'retried_turn_ids', 'awaiting_answer_from',
  'spawned_by_session_id', 'started_by_session_id', 'earlier_session_ids', 'cleared_into',
  'started_session_ids', 'pending_context_notes', 'repository_root', 'checkout_root', 'skill_pins',
]);
/** UsageSnapshot in meta.json (snake case) and TokenUsage in the projection (camel case). */
export const META_USAGE_FIELDS = new Set(['input_tokens', 'output_tokens', 'total_tokens', 'cached_input_tokens']);
export const PROJECTION_USAGE_FIELDS = new Set(['inputTokens', 'outputTokens', 'totalTokens', 'cachedInputTokens']);

/** The highest store minor this reader was written against (READABLE_STORE_FORMAT_MINOR at v3.2.3). */
export const STORE_MINOR = 12;
export const POINTER_FIELDS = new Set([
  'store_format', 'store_format_minor', 'session_id', 'generation', 'snapshot_sequence',
  'manifest_sha256', 'layout',
]);
export const MANIFEST_FIELDS = new Set([
  'manifest_version', 'session_id', 'generation', 'created_at', 'snapshot_sequence',
  'execution_state', 'checkpoint', 'runtime_state', 'projection_state', 'interop_export',
  'recovery_journal_segment',
]);
export const PROJECTION_FIELDS = new Set([
  'projection_state_version', 'session_id', 'snapshot_sequence', 'watermark', 'snapshot', 'session_api',
]);
export const STATE_FIELDS = new Set([
  'format', 'session', 'history', 'activeCallbacks', 'latestTurn', 'turnQueue',
  'backgroundProcesses', 'retrying',
]);
export const SESSION_FIELDS = new Set([
  'id', 'rootSessionId', 'parentSessionId', 'title', 'titleSource', 'preview', 'status',
  'createdAt', 'updatedAt', 'tokenUsage', 'contextUsage', 'contextUnmeasured',
]);
/** Journal records (`journal/<seq>.jsonl`) and the extra records of a log session (`logs/*.jsonl`). */
export const JOURNAL_TYPES = new Set([
  'command_reserved', 'core_input', 'action_intent', 'action_result', 'process_operation_dispatched',
  'process_state_changed', 'process_notification_submitted', 'callback_registered',
  'callback_resolved', 'receipt_succeeded', 'receipt_failed', 'projection_advanced',
  'projection_delta', 'session_relocated', 'log_header', 'checkpoint', 'turn',
]);
export const JOURNAL_FIELDS = new Set(['recovery_journal_record_version', 'sequence', 'previous_record_sha256', 'record_sha256', 'type', 'payload']);
export const PROJECTION_OPS = new Set(['append_entry', 'replace_entry', 'remove_entry', 'set_envelope', 'set_history_entries']);

/** Public history entries: fields every entry may carry, then each type's own. */
export const ENTRY_COMMON = [
  'type', 'id', 'sessionId', 'turnId', 'createdAt', 'updatedAt', 'generationStatus',
  'relatedEntryId', 'inputEntryId', 'outcome',
];
export const ENTRY_FIELDS: Record<string, ReadonlySet<string>> = {
  message: new Set([...ENTRY_COMMON, 'role', 'content', 'source', 'userDisplayContent', 'kind']),
  reasoning: new Set([...ENTRY_COMMON, 'text', 'summary']),
  effect: new Set([...ENTRY_COMMON, 'title', 'detail', 'state', 'toolCallId']),
  notice: new Set([...ENTRY_COMMON, 'level', 'message', 'detail']),
  checkpoint: new Set([...ENTRY_COMMON, 'kind', 'message', 'details']),
};
export const ENTRY_ROLES = new Set(['user', 'assistant', 'context', 'system']);
/** Content block types of public history (`_public_content.py`), plus the Core shapes older imports stored. */
export const BLOCK_TYPES = new Set(['text', 'image', 'resource', 'resource_link', 'audio']);
export const CHECKPOINT_KINDS = new Set([
  'compaction', 'summary', 'model_change', 'agent_change', 'resumed', 'recovered', 'rewind',
]);
