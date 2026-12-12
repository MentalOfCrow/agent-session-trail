/**
 * Known Pi record types and fields, from the writer and its types at
 * earendil-works/pi 3d5c66a8c353f3806ce46e78ee0b9ff2153ea0e2
 * (packages/coding-agent/src/core/session-manager.ts, docs/session-format.md,
 * docs/message-types.md, packages/ai/src/types.ts, packages/agent/src/types.ts,
 * packages/coding-agent/src/core/messages.ts). A key, type or role missing
 * here is reported by `doctor` as drift.
 */

/**
 * SessionHeader: the first line, metadata only, not part of the entry tree.
 * Version 1 headers (Pi up to 0.30.2) have no `version`, name the source file
 * of a branch in `branchedFrom` (renamed `parentSession` in 0.31.0), and before
 * 0.26.0 also carry the starting `provider`, `modelId` and `thinkingLevel`
 * (tag v0.25.0, packages/coding-agent/src/core/session-manager.ts). Pi's v1 to
 * v2 migration keeps these keys when it rewrites a file, so they stay known at
 * every version.
 */
export const HEADER_FIELDS: ReadonlySet<string> = new Set([
  'type', 'version', 'id', 'timestamp', 'cwd', 'parentSession', 'branchedFrom', 'provider', 'modelId', 'model', 'thinkingLevel',
]);

/** SessionEntryBase, on every entry after the header. Version 1 entries have no `id` or `parentId`. */
export const ENTRY_BASE_FIELDS: ReadonlySet<string> = new Set(['type', 'id', 'parentId', 'timestamp']);

const withBase = (...fields: string[]): ReadonlySet<string> => new Set([...ENTRY_BASE_FIELDS, ...fields]);

export const ENTRY_FIELDS: Readonly<Record<string, ReadonlySet<string>>> = {
  session: HEADER_FIELDS,
  message: withBase('message'),
  // `model` ("provider/id") is what Pi 0.6.2 to 0.7.6 wrote before `provider` and `modelId`.
  model_change: withBase('provider', 'modelId', 'model'),
  thinking_level_change: withBase('thinkingLevel'),
  usage: withBase('kind', 'provider', 'model', 'usage', 'note'),
  // `firstKeptEntryIndex` is the version 1 form of `firstKeptEntryId` (tag v0.30.2).
  compaction: withBase('summary', 'firstKeptEntryId', 'firstKeptEntryIndex', 'tokensBefore', 'details', 'usage', 'fromHook', 'systemMessage'),
  context_edit: withBase('targetId', 'replacement'),
  branch_summary: withBase('fromId', 'summary', 'details', 'usage', 'fromHook'),
  custom: withBase('customType', 'data'),
  custom_message: withBase('customType', 'content', 'display', 'details'),
  label: withBase('targetId', 'label'),
  session_info: withBase('name'),
};

export const ENTRY_TYPES: ReadonlySet<string> = new Set(Object.keys(ENTRY_FIELDS));

/** AgentMessage roles. `hookMessage` is the v1/v2 name of v3's `custom` role. */
export const MESSAGE_FIELDS: Readonly<Record<string, ReadonlySet<string>>> = {
  system: new Set(['role', 'content', 'sections', 'toolsAdded', 'toolsRemoved', 'timestamp']),
  // `attachments` (Pi 0.30.2 and older, kept by migration) holds base64 file data and is not copied.
  user: new Set(['role', 'content', 'attachments', 'timestamp']),
  assistant: new Set([
    'role', 'content', 'api', 'provider', 'model', 'responseModel', 'responseId',
    'providerThinkingLevel', 'thinkingLevel', 'diagnostics', 'usage', 'stopReason',
    'deferred', 'errorMessage', 'rawStopReason', 'endTurn', 'timestamp', 'durationMs',
  ]),
  toolResult: new Set([
    'role', 'toolCallId', 'toolName', 'content', 'details', 'usage', 'nestedCalls',
    'addedToolNames', 'isError', 'timestamp', 'durationMs',
  ]),
  bashExecution: new Set([
    'role', 'command', 'output', 'exitCode', 'cancelled', 'truncated', 'fullOutputPath',
    'fullOutputError', 'excludeFromContext', 'timestamp',
  ]),
  custom: new Set(['role', 'customType', 'content', 'display', 'details', 'timestamp']),
  hookMessage: new Set(['role', 'customType', 'content', 'display', 'details', 'timestamp']),
  branchSummary: new Set(['role', 'summary', 'fromId', 'timestamp']),
  compactionSummary: new Set(['role', 'summary', 'tokensBefore', 'timestamp']),
};

export const MESSAGE_ROLES: ReadonlySet<string> = new Set(Object.keys(MESSAGE_FIELDS));

/** Content blocks in `content` arrays. `content` may also be a plain string for system, user and custom roles. */
export const CONTENT_FIELDS: Readonly<Record<string, ReadonlySet<string>>> = {
  text: new Set(['type', 'text', 'textSignature']),
  image: new Set(['type', 'data', 'mimeType']),
  thinking: new Set(['type', 'thinking', 'thinkingSignature', 'redacted']),
  toolCall: new Set(['type', 'id', 'name', 'arguments', 'thoughtSignature', 'namespace', 'argumentsError']),
};

export const CONTENT_TYPES: ReadonlySet<string> = new Set(Object.keys(CONTENT_FIELDS));

/** pi-ai `Usage`. `reasoning` and `imageOutput` are subsets of `output`; `totalTokens` is the sum of all counts. */
export const USAGE_FIELDS: ReadonlySet<string> = new Set([
  'input', 'output', 'cacheRead', 'cacheWrite', 'cacheWrite1h', 'reasoning',
  'imageOutput', 'totalTokens', 'cost',
]);

/** pi-ai `Usage.cost`, in US dollars. `totalFromProvider` marks a billed total rather than a catalog estimate. */
export const COST_FIELDS: ReadonlySet<string> = new Set(['input', 'output', 'cacheRead', 'cacheWrite', 'total', 'totalFromProvider']);

export const TOOL_FIELDS: ReadonlySet<string> = new Set(['name', 'description', 'parameters', 'constrainedSampling']);
export const TOOL_REFERENCE_FIELDS: ReadonlySet<string> = new Set(['name']);
export const NESTED_CALLS_FIELDS: ReadonlySet<string> = new Set(['calls', 'complete']);
export const NESTED_CALL_FIELDS: ReadonlySet<string> = new Set(['id', 'name', 'arguments', 'argumentsBytes', 'status', 'durationMs', 'error']);
export const DEFERRED_FIELDS: ReadonlySet<string> = new Set(['provider', 'modelId', 'api', 'id', 'expiresAt', 'pollAfterMs', 'data']);
export const REPLACEMENT_FIELDS: ReadonlySet<string> = new Set(['content']);
