/**
 * The normalised schema. Every adapter turns one agent's on-disk records into
 * this shape. The schema is versioned: SCHEMA_VERSION changes only on a
 * breaking change to these types (a renamed or removed field, a changed
 * meaning). New optional fields and new event kinds are additive and keep
 * the version, so consumers must ignore kinds they do not know.
 */
export const SCHEMA_VERSION = 1 as const;
export type SchemaVersion = typeof SCHEMA_VERSION;

/** Agents this library can read. */
export type AgentId =
  | 'claude-code'
  | 'codex'
  | 'gemini-cli'
  | 'qwen-code'
  | 'opencode'
  | 'kilo'
  | 'cline'
  | 'roo-code'
  | 'copilot-cli'
  | 'continue'
  | 'goose'
  | 'cursor'
  | 'kimi-code'
  | 'crush'
  | 'pi'
  | 'openhands'
  | 'mistral-vibe';
export const AGENTS: readonly AgentId[] = ['claude-code', 'codex', 'gemini-cli', 'qwen-code', 'opencode', 'kilo', 'cline', 'roo-code', 'copilot-cli', 'continue', 'goose', 'cursor', 'kimi-code', 'crush', 'pi', 'openhands', 'mistral-vibe'];

/**
 * A session file found on disk, before it is parsed. Cheap to produce:
 * discovery reads directory listings, file stats and (for subagents) a small
 * sidecar file, never the transcript itself.
 */
export interface SessionRef {
  agent: AgentId;
  /** Session id as the agent names it (Claude Code: file stem; Codex: the uuid in the rollout name). */
  id: string;
  /**
   * Absolute path of where the session is stored: a JSONL or JSON file, a
   * session folder, or a database holding many sessions (then `id` picks the
   * session), per agent.
   */
  file: string;
  /** Size in bytes of `file` at discovery time (0 for folders). */
  size: number;
  /** Modification time of `file`, ISO 8601. */
  modifiedAt: string;
  /** The project folder or key the agent files the session under (Claude Code: the encoded folder name). */
  project?: string;
  /** For a subagent transcript: the session that spawned it, when the layout says so. */
  parentSessionId?: string;
  /** Subagent details known from the layout or a sidecar file. */
  subagent?: SubagentInfo;
}

export interface SubagentInfo {
  /** The agent's own id (Claude Code: the `agent-<id>` file stem without the prefix). */
  agentId?: string;
  /** Agent role or type, such as "Explore" or a Codex agent nickname. */
  type?: string;
  description?: string;
  /** The tool call in the parent session that launched this subagent. */
  parentToolCallId?: string;
  /** Nesting depth when the agent records it. */
  depth?: number;
}

/** Token counts for one model call (one assistant turn). All fields are counts of tokens. */
export interface TokenUsage {
  /** Input tokens not served from cache and not written to cache. */
  input: number;
  /** Output tokens, including reasoning tokens. */
  output: number;
  /** Input tokens read from the prompt cache. */
  cacheRead: number;
  /** Input tokens written to the prompt cache. */
  cacheWrite: number;
  /** Reasoning tokens, a subset of `output`, when the agent reports them. */
  reasoning?: number;
  /** Cache writes with a one-hour lifetime, a subset of `cacheWrite`, priced higher (Claude Code). */
  cacheWrite1h?: number;
}

/** Fields every event carries. */
export interface EventBase {
  /** 1-based line number of the source record in `file`. Several events can share one line. */
  line: number;
  /** ISO 8601 timestamp of the source record, when present. */
  timestamp?: string;
  /** Record id in the agent's format (Claude Code `uuid`, Codex item `id`), when present. */
  recordId?: string;
  /** True for records on a side branch (Claude Code `isSidechain`). */
  sidechain?: boolean;
  /**
   * Set on records a session holds by reference instead of in its own file
   * (a Codex fork or reverted thread written with `history_base`): the
   * session and file they were read from. `line` then counts lines of that
   * file. They come before the session's own records, and `Session` leaves
   * them out of `startedAt` and `endedAt`. Such records give no usage
   * events: the file they live in counts those calls.
   */
  inheritedFrom?: { sessionId: string; file: string };
}

/**
 * Session-level facts. Emitted when first seen and again whenever one of
 * them changes (Claude Code writes cwd, branch and version on every record).
 * Only the fields that are known or changed are set.
 */
export interface SessionInfoEvent extends EventBase {
  kind: 'session_info';
  sessionId?: string;
  cwd?: string;
  gitBranch?: string;
  gitCommit?: string;
  agentVersion?: string;
  /** The model the agent says it is using for the coming turns (Codex turn context). */
  model?: string;
  parentSessionId?: string;
  subagent?: SubagentInfo;
  /** A user-visible title, when the agent stores one (Claude Code custom or AI titles). */
  title?: string;
  /** Where the session was started from (Claude Code entrypoint, Codex originator or source). */
  origin?: string;
  /**
   * False when the agent's files hold no token counts for this session
   * (Cursor, Crush), so its zero usage means unknown, not free. A usage
   * event with tokens clears it; one with only a recorded `cost` does not.
   */
  usageRecorded?: boolean;
}

export type Role = 'user' | 'assistant' | 'system' | 'developer';

/** Content parts other than text that a message can carry. */
export interface Attachment {
  type: 'image' | 'document' | 'file' | 'other';
  mediaType?: string;
  /** A path or URL when the agent stored a reference instead of the bytes. */
  source?: string;
}

export interface MessageEvent extends EventBase {
  kind: 'message';
  role: Role;
  text: string;
  /** Model that produced an assistant message. */
  model?: string;
  /**
   * True when the agent injected this message rather than a person typing it
   * (Claude Code `isMeta`, Codex environment context and instructions).
   */
  injected?: boolean;
  attachments?: Attachment[];
  /** Id of the model response this message belongs to (Claude Code `message.id`). */
  messageId?: string;
  /** True for the summary message an agent writes after compacting the context. */
  compactSummary?: boolean;
}

export interface ReasoningEvent extends EventBase {
  kind: 'reasoning';
  /** Readable reasoning or reasoning summary; empty when only encrypted content exists. */
  text: string;
  /** True when the agent stored the reasoning encrypted or redacted. */
  encrypted?: boolean;
  messageId?: string;
}

export interface ToolCallEvent extends EventBase {
  kind: 'tool_call';
  /** Id that joins this call to its result. */
  callId: string;
  name: string;
  /** Parsed input. Codex function arguments are JSON-decoded when possible, otherwise kept as the string. */
  input: unknown;
  /** Agent-specific tool family: "function", "custom", "mcp", "web_search", "server", "local_shell", "tool_search". */
  toolType?: string;
  /** Tool namespace, when the agent groups tools (Codex MCP and app tools). */
  namespace?: string;
  messageId?: string;
}

export interface ToolResultEvent extends EventBase {
  kind: 'tool_result';
  callId: string;
  /** Name of the tool, joined from the matching call when it was seen earlier in the same file. */
  name?: string;
  /** Text output, with text parts joined by newlines. */
  output: string;
  isError?: boolean;
  attachments?: Attachment[];
  /** True when no call with this id was seen earlier in the file. */
  orphan?: boolean;
  /** Structured result the agent stored next to the text (Claude Code `toolUseResult`). */
  details?: unknown;
}

export interface UsageEvent extends EventBase {
  kind: 'usage';
  model?: string;
  /** Model provider as the agent names it ("anthropic", "openrouter"), when recorded. */
  provider?: string;
  usage: TokenUsage;
  /**
   * The speed the provider says it served the call at, when the agent
   * records one and it is not the ordinary one: "fast" for Anthropic's fast
   * mode, which is billed at higher rates, or whatever other value was
   * written. Absent for a call at the standard speed and for agents that
   * record none. A consumer that prices tokens itself must not use standard
   * rates for a call that carries this field.
   */
  speed?: string;
  /** Cost in US dollars as the agent itself recorded it, when it records one. */
  cost?: number;
  /**
   * True when the record is a copy of a call another session made (a Codex
   * fork holds its source's records) and `timestamp` was taken from what
   * the copy keeps of the original time instead of from the record itself.
   * That time lies before this session existed, so it says when the call
   * was made, for totals per day, and nothing about this session: `Session`
   * leaves such events out of `startedAt` and `endedAt`.
   */
  copied?: boolean;
  /**
   * On a `copied` call: the latest moment the call can have been made, where
   * `timestamp` is the earliest (the start and end of its turn, or its
   * origin session's start and the moment of the copy). The call belongs to
   * a day only when both fall on it; `UsageAggregator` treats any other copy
   * as undated.
   */
  latestTimestamp?: string;
  /**
   * Stable key for de-duplicating the same model call across files (resumed
   * and forked sessions copy earlier records). Absent when the agent gives
   * nothing stable to key on.
   */
  dedupeKey?: string;
  /**
   * The session id inside `dedupeKey`, for agents whose key names the
   * session that made the call (Codex). Two files can attribute one call
   * to different sessions of one family: a fork's file to the session it
   * was forked from, a subagent's file to its parent. With `lineage` this
   * lets `UsageAggregator` see that both keys are the same call.
   */
  dedupeOwner?: string;
  /**
   * Session ids the file this event came from ties together: its own, and
   * the session it was forked or spawned from when it names one.
   */
  lineage?: string[];
}

/** A context compaction or summary boundary: earlier history was replaced by a summary. */
export interface CompactionEvent extends EventBase {
  kind: 'compaction';
  /** Summary text, when stored readable. */
  summary?: string;
  trigger?: string;
  /** Token count before compaction, when reported. */
  preTokens?: number;
}

/** Turn lifecycle markers (Codex task started/complete/aborted, Claude Code turn duration). */
export interface TurnEvent extends EventBase {
  kind: 'turn';
  phase: 'start' | 'end' | 'aborted';
  turnId?: string;
  durationMs?: number;
  reason?: string;
}

/** An error the agent recorded (API error, refusal, failed turn). */
export interface AgentErrorEvent extends EventBase {
  kind: 'agent_error';
  message: string;
  code?: string;
}

/**
 * A record the adapter recognises but does not normalise further (file
 * history snapshots, hook output, rate limits, internal bookkeeping). The
 * record is kept whole in `raw`.
 */
export interface MetaEvent extends EventBase {
  kind: 'meta';
  /** The record's type in the agent's own terms, such as "file-history-snapshot" or "event_msg:token_count". */
  type: string;
  raw: unknown;
}

export type UnknownReason =
  | 'unknown_record_type'
  | 'unknown_content_type'
  | 'invalid_json'
  | 'not_an_object'
  | 'line_too_long'
  | 'malformed_record'
  | 'read_error';

/**
 * Anything not understood. Nothing is dropped: the raw record (or the raw
 * line, for invalid JSON) is kept so callers can handle it themselves.
 */
export interface UnknownEvent extends EventBase {
  kind: 'unknown';
  reason: UnknownReason;
  /** The record's type as written, when it has one. */
  type?: string;
  /** The parsed record, or the raw line text for invalid JSON. Omitted for lines over the size limit. */
  raw?: unknown;
  /** Human-readable detail (error message, byte length). */
  detail?: string;
}

export type SessionEvent =
  | SessionInfoEvent
  | MessageEvent
  | ReasoningEvent
  | ToolCallEvent
  | ToolResultEvent
  | UsageEvent
  | CompactionEvent
  | TurnEvent
  | AgentErrorEvent
  | MetaEvent
  | UnknownEvent;

export type EventKind = SessionEvent['kind'];

/** Summary of one session, folded from its event stream. */
export interface Session {
  schemaVersion: SchemaVersion;
  agent: AgentId;
  id: string;
  file: string;
  project?: string;
  cwd?: string;
  gitBranch?: string;
  title?: string;
  /** Last agent version seen in the file. */
  agentVersion?: string;
  /** Every agent version seen, in order of first appearance. */
  agentVersions: string[];
  /** Models seen in messages, usage or turn context, in order of first appearance. */
  models: string[];
  startedAt?: string;
  endedAt?: string;
  parentSessionId?: string;
  subagent?: SubagentInfo;
  counts: {
    events: number;
    userMessages: number;
    assistantMessages: number;
    toolCalls: number;
    toolResults: number;
    compactions: number;
    unknown: number;
  };
  /** Token totals for the session (no cross-file de-duplication). */
  usage: TokenUsage;
  /** Sum of the cost the agent itself recorded on usage events, when it records any (US dollars). */
  recordedCost?: number;
  /** False when the agent stored no token counts for this session: `usage` is then unknown, not zero. */
  usageRecorded?: boolean;
}

/**
 * What the adapter made of one source record. Passed to `onRecord` for drift
 * detection; `doctor` aggregates these.
 */
export interface RecordReport {
  agent: AgentId;
  /** Agent version in force when the record was read, when known. */
  agentVersion?: string;
  /** Record type in the agent's terms ("assistant", "event_msg:token_count"); "<invalid>" for unparseable lines. */
  type: string;
  /**
   * mapped: normalised into events. passthrough: recognised, kept as a meta event.
   * unknown: record type not recognised. invalid: not a JSON object or over the size limit.
   */
  status: 'mapped' | 'passthrough' | 'unknown' | 'invalid';
  /** Fields not in the adapter's catalogue, as dotted paths relative to the record ("payload.new_field", "block:new_type"). */
  unknownFields: string[];
}
