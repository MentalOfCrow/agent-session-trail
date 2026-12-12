/**
 * Known OpenHands records and fields. The writer is OpenHands/software-agent-sdk
 * v1.28.1 (edaac806), the SDK that OpenHands/OpenHands-CLI 283c6ac3 pins
 * (`openhands-sdk==1.28.1` in its pyproject.toml); the newest SDK read is
 * f6d5bcdc (v1.68.0), whose records are a superset (deprecated fields that
 * older releases wrote are kept here so their sessions read clean). A key,
 * event kind, content type or token field missing here is reported by
 * `doctor` as drift.
 */
const set = (...keys: string[]): ReadonlySet<string> => new Set(keys);

/**
 * `ConversationState` in base_state.json (conversation/state.py), written
 * with exclude_none. Private and computed fields are not serialized.
 */
export const BASE_STATE_FIELDS = set(
  'id', 'agent', 'workspace', 'persistence_dir', 'max_iterations', 'max_budget_per_run', 'stuck_detection',
  'execution_status', 'confirmation_policy', 'security_analyzer', 'activated_knowledge_skills', 'activated_path_rules',
  'invoked_skills', 'ambient_plugin_skills', 'ambient_plugin_mcp_servers', 'runtime_mcp_servers', 'blocked_actions',
  'blocked_messages', 'last_user_message_id', 'leaf_event_id', 'head_is_empty', 'stats', 'secret_registry', 'tags',
  'agent_state', 'hook_config',
);

/** `ConversationStats` (conversation/conversation_stats.py). */
export const STATS_FIELDS = set('usage_to_metrics');

/** `Metrics`, a `MetricsSnapshot` plus the per-call lists (llm/utils/metrics.py). */
export const METRICS_FIELDS = set(
  'model_name', 'accumulated_cost', 'max_budget_per_task', 'accumulated_token_usage', 'costs', 'response_latencies',
  'token_usages',
);

/** One `TokenUsage` per completion call (llm/utils/metrics.py). */
export const TOKEN_USAGE_FIELDS = set(
  'model', 'prompt_tokens', 'completion_tokens', 'cache_read_tokens', 'cache_write_tokens', 'reasoning_tokens',
  'context_window', 'per_turn_token', 'response_id',
);
export const TOKEN_USAGE_COUNTS = [
  'prompt_tokens', 'completion_tokens', 'cache_read_tokens', 'cache_write_tokens', 'reasoning_tokens',
  'context_window', 'per_turn_token',
] as const;

/** `Cost` and `ResponseLatency` (llm/utils/metrics.py). */
export const COST_FIELDS = set('model', 'cost', 'timestamp');
export const LATENCY_FIELDS = set('model', 'latency', 'response_id');

/** Fields every event carries (`Event` in event/base.py; `parent_id` from v1.6x). */
export const EVENT_FIELDS = set('id', 'timestamp', 'source', 'parent_id', 'kind');

/**
 * Event kinds the SDK persists (`kind` is the class name): every `Event`
 * subclass in openhands/sdk/event. `ServerErrorEvent` (agent server) is only
 * sent over its socket and never stored in a conversation folder.
 */
export const EVENT_TYPES = set(
  'ACPToolCallEvent', 'ActionEvent', 'AgentErrorEvent', 'AskUserAnswerEvent', 'Condensation', 'CondensationRequest',
  'CondensationSummaryEvent', 'ConversationErrorEvent', 'ConversationStateUpdateEvent', 'HookExecutionEvent',
  'InterruptEvent', 'LLMCompletionLogEvent', 'MessageEditEvent', 'MessageEvent', 'ObservationEvent', 'PauseEvent',
  'ReactionEvent', 'SecurityAnalysisEvent', 'StreamingDeltaEvent', 'SystemPromptEvent', 'TokenEvent',
  'UserRejectObservation',
);

/** `MessageEvent` (event/llm_convertible/message.py). */
export const MESSAGE_EVENT_FIELDS = set(
  'llm_message', 'llm_response_id', 'activated_skills', 'extended_content', 'sender', 'critic_result',
);

/**
 * LLM `Message` (llm/message.py). The last five are `_DEPRECATED_FIELDS`
 * that older releases wrote and the SDK drops on load.
 */
export const MESSAGE_FIELDS = set(
  'role', 'content', 'tool_calls', 'tool_call_id', 'name', 'reasoning_content', 'thinking_blocks',
  'responses_reasoning_item', 'cache_enabled', 'vision_enabled', 'function_calling_enabled', 'force_string_serializer',
  'send_reasoning_content',
);

/**
 * `TextContent` and `ImageContent` (llm/message.py). `enable_truncation` is
 * TextContent's deprecated field, still present in older sessions.
 */
export const CONTENT_TYPES = set('text', 'image');
export const CONTENT_FIELDS = set('type', 'text', 'image_urls', 'cache_prompt', 'enable_truncation');

/** `MessageToolCall` (llm/message.py). */
export const TOOL_CALL_FIELDS = set('id', 'responses_item_id', 'name', 'arguments', 'origin');

/** `ThinkingBlock` and `RedactedThinkingBlock` (llm/message.py). */
export const THINKING_FIELDS = set('type', 'thinking', 'signature');
export const REDACTED_THINKING_FIELDS = set('type', 'data');

/** `ReasoningItemModel` (llm/message.py): the Responses API reasoning item. */
export const REASONING_ITEM_FIELDS = set('id', 'summary', 'content', 'encrypted_content', 'status');

/** `SystemPromptEvent` (event/llm_convertible/system.py). `tools` holds tool definitions, kept as written. */
export const SYSTEM_PROMPT_EVENT_FIELDS = set('system_prompt', 'tools', 'dynamic_context');

/** `ActionEvent` (event/llm_convertible/action.py). `action` is the tool's own schema, kept as written. */
export const ACTION_EVENT_FIELDS = set(
  'thought', 'reasoning_content', 'thinking_blocks', 'responses_reasoning_item', 'action', 'tool_name', 'tool_call_id',
  'tool_call', 'llm_response_id', 'security_risk', 'critic_result', 'summary',
);

/**
 * `ObservationEvent` (event/llm_convertible/observation.py). The
 * `observation` object is the tool's own `Observation` subclass: `content`,
 * `is_error` and the computed `kind` (its class name) are common, every
 * other key is that tool's output (a terminal's `command` and `exit_code`)
 * and is not checked, since SDK users define their own tools.
 */
export const OBSERVATION_EVENT_FIELDS = set('tool_name', 'tool_call_id', 'observation', 'action_id', 'extended_content');

/** `AgentErrorEvent` and `UserRejectObservation` (event/llm_convertible/observation.py). */
export const AGENT_ERROR_FIELDS = set('tool_name', 'tool_call_id', 'error', 'action_id', 'classification', 'recovery_reason', 'validation_errors', 'cancelled');
export const USER_REJECT_FIELDS = set('tool_name', 'tool_call_id', 'rejection_reason', 'rejection_source', 'action_id');

/** Compaction events (event/condenser.py). `CondensationRequest` has only the common fields. */
export const CONDENSATION_FIELDS = set('forgotten_event_ids', 'summary', 'summary_offset', 'llm_response_id');
export const CONDENSATION_SUMMARY_FIELDS = set('summary');

/** State, token, hook, completion-log, edit, reaction, security, ask-user and streaming events. */
export const STATE_UPDATE_FIELDS = set('key', 'value');
export const TOKEN_EVENT_FIELDS = set('prompt_token_ids', 'response_token_ids');
export const HOOK_EVENT_FIELDS = set(
  'hook_event_type', 'hook_command', 'tool_name', 'success', 'blocked', 'exit_code', 'stdout', 'stderr', 'reason',
  'additional_context', 'error', 'action_id', 'message_id', 'hook_input',
);
export const COMPLETION_LOG_FIELDS = set('filename', 'log_data', 'model_name', 'usage_id');
export const MESSAGE_EDIT_FIELDS = set('target_event_id', 'text');
export const REACTION_FIELDS = set('target_event_id', 'emoji', 'removed', 'target_text_ending', 'target_text_clipped');
export const SECURITY_FIELDS = set('analyzer', 'policy', 'risks', 'details');
export const ASK_USER_ANSWER_FIELDS = set('ask_id', 'option_index', 'option_label', 'text');
export const STREAMING_DELTA_FIELDS = set('content', 'reasoning_content');

/** `ConversationErrorEvent` (event/conversation_error.py). */
export const CONVERSATION_ERROR_FIELDS = set('code', 'detail', 'classification');

/** `ACPToolCallEvent` (event/acp_tool_call.py). */
export const ACP_TOOL_CALL_FIELDS = set('tool_call_id', 'title', 'status', 'tool_kind', 'raw_input', 'raw_output', 'content', 'is_error');

/**
 * ACP tool-call statuses that end a call (`_TERMINAL_TOOL_CALL_STATUSES` in
 * agent/acp_agent.py). Other statuses (`pending`, `in_progress`) are the
 * call's early "started" event.
 */
export const ACP_TERMINAL_STATUSES = set('completed', 'failed');
