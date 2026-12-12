import { join } from 'node:path';
import { list, pathsFingerprint } from '../fsutil.js';
import { readJsonDoc, type JsonDoc } from '../jsondoc.js';
import type { Attachment, EventBase, SessionEvent, SessionInfoEvent, SessionRef, TokenUsage, UsageEvent } from '../schema.js';
import { arr, bool, checkTypes as checkTypesStrict, defined, isNum, isObj, isStr, num, obj, str, toIso, tryJson, unknownKeys, type Obj } from '../util.js';
import {
  ACP_TERMINAL_STATUSES,
  ACP_TOOL_CALL_FIELDS,
  ACTION_EVENT_FIELDS,
  AGENT_ERROR_FIELDS,
  ASK_USER_ANSWER_FIELDS,
  BASE_STATE_FIELDS,
  COMPLETION_LOG_FIELDS,
  CONDENSATION_FIELDS,
  CONDENSATION_SUMMARY_FIELDS,
  CONTENT_FIELDS,
  CONTENT_TYPES,
  CONVERSATION_ERROR_FIELDS,
  COST_FIELDS,
  EVENT_FIELDS,
  EVENT_TYPES,
  HOOK_EVENT_FIELDS,
  LATENCY_FIELDS,
  MESSAGE_EDIT_FIELDS,
  MESSAGE_EVENT_FIELDS,
  MESSAGE_FIELDS,
  METRICS_FIELDS,
  OBSERVATION_EVENT_FIELDS,
  REACTION_FIELDS,
  REASONING_ITEM_FIELDS,
  REDACTED_THINKING_FIELDS,
  SECURITY_FIELDS,
  STATE_UPDATE_FIELDS,
  STATS_FIELDS,
  STREAMING_DELTA_FIELDS,
  SYSTEM_PROMPT_EVENT_FIELDS,
  THINKING_FIELDS,
  TOKEN_EVENT_FIELDS,
  TOKEN_USAGE_COUNTS,
  TOKEN_USAGE_FIELDS,
  TOOL_CALL_FIELDS,
  USER_REJECT_FIELDS,
} from './openhands-catalog.js';
import { findOpenHands, OPENHANDS_BASE_STATE, OPENHANDS_EVENTS, OPENHANDS_EVENT_FILE, openhandsClaims, openhandsRefFor, openhandsSniff } from './openhands-find.js';
import type { Adapter, ReadContext } from './types.js';

/**
 * OpenHands sessions (agent id `openhands`), as written by OpenHands-CLI
 * 283c6ac3 with the SDK it pins, OpenHands/software-agent-sdk v1.28.1
 * (edaac806); records of the SDK up to f6d5bcdc (v1.68.0) are read too.
 * Shapes were checked against the SDK's own recorded event log
 * (tests/sdk/conversation/goal/fixtures/events.jsonl at f6d5bcdc) and its
 * stored conversation states (tests/fixtures/conversations at v1.28.1). Locations and
 * subagents: openhands-find.ts. Known types and fields: openhands-catalog.ts.
 *
 * One conversation is one folder: `base_state.json` (`ConversationState`,
 * written with exclude_none) and `events/event-<index>-<event id>.json`, one
 * event per file (`model_dump_json(exclude_none=True)`, event_store.py), so
 * a field whose value is None is absent, never null. `kind` is the event's
 * class name. The reader emits the state as line 1 and the events in index
 * order from line 2. The session id is the folder name (the conversation id
 * as 32 hex digits, which the CLI prints and accepts); `base_state.id` holds
 * the same id with dashes.
 *
 * Event timestamps are `datetime.now().isoformat()` (event/base.py): local
 * time with no zone, such as `2026-06-16T05:39:18.809928`. Inference: the
 * file is read on the machine (and in the zone) that wrote it, as for Cursor
 * prompt times, so a value without an offset is read in this machine's zone.
 * A value with an offset is read as written.
 *
 * Events:
 *   - MessageEvent.llm_message (role user, assistant or system) becomes a
 *     message; text parts are joined, image parts become attachments (a
 *     `data:` URL keeps only its media type, never the bytes). Its
 *     `extended_content` (text the agent context appended, such as skill
 *     knowledge) is a second message of the same role, marked injected.
 *     Reasoning and tool calls inside llm_message become reasoning and tool
 *     calls. A tool-role message becomes a tool result.
 *   - SystemPromptEvent.system_prompt becomes a system message;
 *     `dynamic_context` an injected system message.
 *   - ActionEvent: its reasoning (below), then `thought` (the TextContent
 *     list of the response's visible text, response_dispatch.py: the
 *     assistant's words before the call) as an assistant message, then the
 *     tool call. Parallel calls of one response are one ActionEvent each,
 *     and only the first carries thought and reasoning. A FinishAction's
 *     `message` is also the assistant's final message.
 *   - Reasoning: `reasoning_content`, else the text of Anthropic
 *     `thinking_blocks`, else the Responses API `responses_reasoning_item`
 *     (summary, else content; GPT-5 family and Codex sign-in models write
 *     reasoning only there, llm/message.py from_llm_responses_output). Only
 *     redacted blocks or `encrypted_content` give an encrypted reasoning
 *     event with no text.
 *   - ObservationEvent becomes a tool result. Its `observation` is the
 *     tool's own class (`kind` names it): `content` and `is_error` are
 *     read, the tool's other fields (a terminal's command and exit code)
 *     are kept in the raw file and not checked. AgentErrorEvent and
 *     UserRejectObservation become error tool results. A result whose call
 *     was not seen is marked orphan.
 *   - ACPToolCallEvent (ACP agents, acp_agent.py): one early event when the
 *     call starts and one when its status turns `completed` or `failed`,
 *     both with the same `tool_call_id` (or a single event when the first
 *     status is already terminal). The first is the tool call, the terminal
 *     one its result; progress events in between (older logs) add nothing.
 *   - Condensation becomes a compaction. ConversationErrorEvent becomes an
 *     agent error. CondensationSummaryEvent (the view's rendering of a
 *     Condensation, which already counts as the compaction),
 *     CondensationRequest, ConversationStateUpdateEvent, TokenEvent,
 *     HookExecutionEvent, LLMCompletionLogEvent, MessageEditEvent,
 *     ReactionEvent, StreamingDeltaEvent, SecurityAnalysisEvent,
 *     AskUserAnswerEvent, PauseEvent and InterruptEvent are kept whole as
 *     meta. An unrecognised kind is an unknown record.
 *
 * Usage. `base_state.json` holds `stats.usage_to_metrics`: one `Metrics`
 * per usage id (`agent`, `condenser`, `task:<task id>` for a subagent's
 * calls copied in by the task tool, ...), with the full per-call lists
 * (conversation_stats.py; the `stats` ConversationStateUpdateEvent carries
 * only snapshots and is meta). `telemetry.py` `on_response` appends one
 * `token_usages` entry per call that reported tokens, and one `costs` entry
 * only when LiteLLM could price the call (`if cost:`; `_compute_cost`
 * returns None for models it cannot price, such as local, proxy and custom
 * models), so the two lists often differ in length.
 *   - Time: each TokenUsage's `response_id` is the response id that the
 *     ActionEvent, MessageEvent or Condensation it produced carries as
 *     `llm_response_id` (both are `resp.id`: telemetry.py, llm_response.py).
 *     The usage event is emitted with that event's line and time. Usage no
 *     event names (title generation, a subagent's calls in the parent) is
 *     emitted after the last event, dated by its cost entry when the lists
 *     pair (below), else undated.
 *   - Cost: Inference: when a Metrics has as many `costs` as
 *     `token_usages`, every call was priced and entry i belongs to call i
 *     (both are appended in the same `on_response`, cost first). Otherwise
 *     no recorded cost is given to any call (the price table prices them):
 *     which calls the costs belong to is not recorded. A Metrics with costs
 *     but no token usage gives one cost-only event per cost entry, dated by
 *     the entry.
 *   - Tokens: LiteLLM (OpenAI, Anthropic and the rest) reports
 *     `prompt_tokens` with cache reads and writes included, so `input =
 *     prompt - cacheRead - cacheWrite`. Inference: an ACP agent's
 *     `input_tokens` may exclude its cache counts (`_extract_token_usage`
 *     copies them as the ACP server reports them), so when the cache counts
 *     exceed the prompt count, `input` is the prompt count as written.
 *     `output = completion_tokens`, which includes reasoning; `reasoning =
 *     reasoning_tokens`, a subset (omitted when zero). Cost is in US dollars.
 *   - dedupeKey `openhands:<response_id>`, so a subagent's calls counted in
 *     its own folder and in its parent's `task:` metrics count once, as do
 *     forks that copy metrics. An ACP agent records every turn under its
 *     ACP session id (acp_agent.py), so a response id seen more than once
 *     in a session, or an empty one, gives `openhands:<session>:<usage
 *     id>:<index>` instead.
 *
 * `line`: 1 for the state, then the event's position in index order (2, 3,
 * ...). No agent version is stored in either file.
 */
export const openhands: Adapter = {
  agent: 'openhands',
  find: findOpenHands,
  refFor: openhandsRefFor,
  async *read(ref, ctx) {
    yield* readOpenHands(ref, ctx);
  },
  // Usage is dated by the events, so the events folder is part of the
  // fingerprint. Event files are written once and never changed; a new one
  // changes the folder's mtime.
  fingerprint: (ref) => pathsFingerprint([join(ref.file, OPENHANDS_BASE_STATE), join(ref.file, OPENHANDS_EVENTS)]),
  claims: openhandsClaims,
  sniff: openhandsSniff,
};

/** Bookkeeping shared by the whole conversation stream. */
interface State {
  /** Tool call ids seen so far, for orphan results. */
  calls: Set<string>;
  /** ACP tool calls whose "started" event was seen and whose terminal event was not. */
  acpOpen: Set<string>;
  /** Usage waiting for the event that names its response id. */
  pending: Map<string, UsageEvent[]>;
}

async function* readOpenHands(ref: SessionRef, ctx: ReadContext): AsyncGenerator<SessionEvent> {
  const state: State = { calls: new Set(), acpOpen: new Set(), pending: new Map() };
  const doc = await readJsonDoc(join(ref.file, OPENHANDS_BASE_STATE), ctx.maxLineBytes);
  let leftover: UsageEvent[] = [];
  if ('value' in doc) {
    const value = obj(doc.value);
    if (!value) {
      ctx.report({ type: 'base_state', status: 'invalid', unknownFields: [] });
      yield { kind: 'unknown', line: 1, reason: 'not_an_object', raw: doc.value };
    } else {
      const result = baseState(value, ref);
      ctx.report({ type: 'base_state', status: 'mapped', unknownFields: result.unknownFields });
      yield result.info;
      for (const u of result.usage) {
        const id = u.responseId;
        if (id === undefined) leftover.push(u.event);
        else state.pending.set(id, [...(state.pending.get(id) ?? []), u.event]);
      }
    }
  } else {
    yield unreadable(doc, 1, ctx);
  }

  let line = 2;
  for (const file of await eventFiles(join(ref.file, OPENHANDS_EVENTS))) {
    const event = await readJsonDoc(file, ctx.maxLineBytes);
    if (!('value' in event)) {
      yield unreadable(event, line++, ctx);
      continue;
    }
    const rec = obj(event.value);
    if (!rec) {
      ctx.report({ type: '<not-an-object>', status: 'invalid', unknownFields: [] });
      yield { kind: 'unknown', line: line++, reason: 'not_an_object', raw: event.value };
      continue;
    }
    const result = mapEvent(rec, line, state);
    ctx.report({ type: result.type, status: result.status, unknownFields: result.unknownFields });
    yield* result.events;
    // The usage of the response this event came from, at the event's time.
    // Parallel tool calls share one response id: the first event takes it.
    const responseId = str(rec.llm_response_id);
    const usage = responseId !== undefined ? state.pending.get(responseId) : undefined;
    if (usage) {
      state.pending.delete(responseId!);
      const at = base(rec, line);
      for (const u of usage) yield { ...u, ...at };
    }
    line++;
  }
  for (const usage of state.pending.values()) leftover = leftover.concat(usage);
  yield* leftover;
}

function unreadable(doc: Exclude<JsonDoc, { value: unknown }>, line: number, ctx: ReadContext): SessionEvent {
  ctx.report({ type: doc.reason === 'invalid_json' ? '<invalid-json>' : doc.reason === 'line_too_long' ? '<too-large>' : '<read-error>', status: 'invalid', unknownFields: [] });
  return { kind: 'unknown', line, reason: doc.reason, raw: doc.reason === 'line_too_long' ? undefined : doc.raw, detail: doc.detail };
}

/** Event files in numeric index order; lock files, markers and anything else are ignored. */
async function eventFiles(dir: string): Promise<string[]> {
  const out: { file: string; index: number; name: string }[] = [];
  for (const entry of await list(dir)) {
    if (!entry.file) continue;
    const m = OPENHANDS_EVENT_FILE.exec(entry.name);
    if (m) out.push({ file: join(dir, entry.name), index: Number(m[1]), name: entry.name });
  }
  return out.sort((a, b) => a.index - b.index || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)).map((e) => e.file);
}

/**
 * `checkTypes` that lets a null pass: the SDK writes with exclude_none, so a
 * None field is absent, but logs serialized another way (the SDK's own
 * recorded test log) write it as null, which is not a change of type.
 */
function checkTypes(o: Obj, keys: readonly string[], check: (v: unknown) => boolean, prefix: string, out: string[]): void {
  checkTypesStrict(o, keys, (v) => v === null || check(v), prefix, out);
}

const NAIVE_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?$/;

/**
 * An event timestamp as an ISO 8601 instant. Python's `isoformat()` of a
 * naive `datetime.now()` has no zone: it is read in this machine's zone
 * (header, Inference). Impossible dates are refused.
 */
export function openhandsTime(v: unknown): string | undefined {
  const s = str(v);
  if (s === undefined) return undefined;
  const m = NAIVE_TIME.exec(s);
  if (m) {
    const [y, mo, d, h, mi, se] = [1, 2, 3, 4, 5, 6].map((i) => Number(m[i]));
    const ms = m[7] ? Number(m[7].padEnd(3, '0').slice(0, 3)) : 0;
    if (h! > 23 || mi! > 59 || se! > 59) return undefined;
    const date = new Date(y!, mo! - 1, d!, h!, mi!, se!, ms);
    if (date.getFullYear() !== y || date.getMonth() !== mo! - 1 || date.getDate() !== d) return undefined;
    return date.toISOString();
  }
  const t = Date.parse(s);
  return Number.isNaN(t) ? undefined : new Date(t).toISOString();
}

function base(rec: Obj, line: number): EventBase {
  return defined({ line, timestamp: openhandsTime(rec.timestamp), recordId: str(rec.id) });
}

interface Mapped {
  events: SessionEvent[];
  type: string;
  status: 'mapped' | 'passthrough' | 'unknown';
  unknownFields: string[];
}

/** Known fields of each kind kept as meta. */
const META_FIELDS: Record<string, ReadonlySet<string>> = {
  CondensationSummaryEvent: CONDENSATION_SUMMARY_FIELDS,
  CondensationRequest: new Set(),
  ConversationStateUpdateEvent: STATE_UPDATE_FIELDS,
  TokenEvent: TOKEN_EVENT_FIELDS,
  HookExecutionEvent: HOOK_EVENT_FIELDS,
  LLMCompletionLogEvent: COMPLETION_LOG_FIELDS,
  MessageEditEvent: MESSAGE_EDIT_FIELDS,
  ReactionEvent: REACTION_FIELDS,
  StreamingDeltaEvent: STREAMING_DELTA_FIELDS,
  SecurityAnalysisEvent: SECURITY_FIELDS,
  AskUserAnswerEvent: ASK_USER_ANSWER_FIELDS,
  PauseEvent: new Set(),
  InterruptEvent: new Set(),
};

const MAPPED_FIELDS: Record<string, ReadonlySet<string>> = {
  MessageEvent: MESSAGE_EVENT_FIELDS,
  SystemPromptEvent: SYSTEM_PROMPT_EVENT_FIELDS,
  ActionEvent: ACTION_EVENT_FIELDS,
  ObservationEvent: OBSERVATION_EVENT_FIELDS,
  AgentErrorEvent: AGENT_ERROR_FIELDS,
  UserRejectObservation: USER_REJECT_FIELDS,
  Condensation: CONDENSATION_FIELDS,
  ACPToolCallEvent: ACP_TOOL_CALL_FIELDS,
  ConversationErrorEvent: CONVERSATION_ERROR_FIELDS,
};

function mapEvent(rec: Obj, line: number, state: State): Mapped {
  const kind = str(rec.kind);
  const unknownFields: string[] = [];
  if (kind === undefined) return { events: [{ ...base(rec, line), kind: 'unknown', reason: 'unknown_record_type', raw: rec }], type: '<no-kind>', status: 'unknown', unknownFields };
  if (!EVENT_TYPES.has(kind)) {
    return { events: [{ ...base(rec, line), kind: 'unknown', reason: 'unknown_record_type', type: kind, raw: rec }], type: kind, status: 'unknown', unknownFields };
  }
  checkTypes(rec, ['id', 'timestamp', 'source', 'parent_id'], isStr, '', unknownFields);
  const own = MAPPED_FIELDS[kind] ?? META_FIELDS[kind]!;
  unknownFields.push(...unknownKeys(rec, union(EVENT_FIELDS, own)));
  const events: SessionEvent[] = [];
  switch (kind) {
    case 'MessageEvent':
      events.push(...messageEvent(rec, line, state, unknownFields));
      break;
    case 'SystemPromptEvent':
      events.push(...systemPromptEvent(rec, line, unknownFields));
      break;
    case 'ActionEvent':
      events.push(...actionEvent(rec, line, state, unknownFields));
      break;
    case 'ObservationEvent':
      events.push(...observationEvent(rec, line, state, unknownFields));
      break;
    case 'AgentErrorEvent':
      events.push(...agentErrorEvent(rec, line, state, unknownFields));
      break;
    case 'UserRejectObservation':
      events.push(...rejectionEvent(rec, line, state, unknownFields));
      break;
    case 'Condensation':
      checkTypes(rec, ['summary', 'llm_response_id'], isStr, '', unknownFields);
      events.push({ ...base(rec, line), kind: 'compaction', ...defined({ summary: str(rec.summary) }) });
      break;
    case 'ACPToolCallEvent':
      events.push(...acpEvent(rec, line, state, unknownFields));
      break;
    case 'ConversationErrorEvent':
      checkTypes(rec, ['code', 'detail'], isStr, '', unknownFields);
      events.push({ ...base(rec, line), kind: 'agent_error', message: str(rec.detail) || str(rec.code) || 'Conversation error', ...defined({ code: str(rec.code) }) });
      break;
    default:
      return { events: [{ ...base(rec, line), kind: 'meta', type: kind, raw: rec }], type: kind, status: 'passthrough', unknownFields };
  }
  return { events, type: kind, status: 'mapped', unknownFields };
}

function union(a: ReadonlySet<string>, b: ReadonlySet<string>): ReadonlySet<string> {
  return new Set([...a, ...b]);
}

interface PendingUsage {
  event: UsageEvent;
  /** The response id an event will name, when unique in the session. */
  responseId?: string;
}

function baseState(state: Obj, ref: SessionRef): { info: SessionInfoEvent; usage: PendingUsage[]; unknownFields: string[] } {
  const unknownFields = unknownKeys(state, BASE_STATE_FIELDS);
  checkTypes(state, ['id', 'persistence_dir', 'execution_status', 'leaf_event_id'], isStr, '', unknownFields);
  checkTypes(state, ['agent', 'workspace', 'stats'], isObj, '', unknownFields);
  const agent = obj(state.agent);
  const llm = obj(agent?.llm);
  const workspace = obj(state.workspace);
  const stats = obj(state.stats);
  if (agent) checkTypes(agent, ['llm'], isObj, 'agent.', unknownFields);
  if (llm) checkTypes(llm, ['model'], isStr, 'agent.llm.', unknownFields);
  if (workspace) checkTypes(workspace, ['working_dir'], isStr, 'workspace.', unknownFields);
  const info: SessionInfoEvent = {
    kind: 'session_info',
    line: 1,
    ...defined({
      sessionId: ref.id,
      parentSessionId: ref.parentSessionId,
      subagent: ref.subagent,
      cwd: str(workspace?.working_dir),
      model: str(llm?.model),
      usageRecorded: true,
    }),
  };
  const usage: PendingUsage[] = [];
  if (stats) {
    unknownFields.push(...unknownKeys(stats, STATS_FIELDS, 'stats.'));
    checkTypes(stats, ['usage_to_metrics'], isObj, 'stats.', unknownFields);
    const metrics = obj(stats.usage_to_metrics);
    if (metrics) for (const [key, raw] of Object.entries(metrics)) usage.push(...metricUsage(key, raw, ref.id, unknownFields));
  }
  // A response id that is empty or repeats in the session (ACP: one id per
  // ACP session) cannot name one call: key such calls by position instead.
  const seen = new Map<string, number>();
  for (const u of usage) if (u.responseId !== undefined) seen.set(u.responseId, (seen.get(u.responseId) ?? 0) + 1);
  for (const u of usage) {
    if (u.responseId !== undefined && seen.get(u.responseId)! > 1) {
      delete u.responseId;
    } else if (u.responseId !== undefined) {
      u.event.dedupeKey = `openhands:${u.responseId}`;
    }
  }
  return { info, usage, unknownFields };
}

function metricUsage(key: string, raw: unknown, sessionId: string, unknownFields: string[]): PendingUsage[] {
  const prefix = `stats.usage_to_metrics.${key}.`;
  const m = obj(raw);
  if (!m) {
    unknownFields.push(`stats.usage_to_metrics.${key}:type`);
    return [];
  }
  unknownFields.push(...unknownKeys(m, METRICS_FIELDS, prefix));
  checkTypes(m, ['model_name'], isStr, prefix, unknownFields);
  checkTypes(m, ['accumulated_cost'], isNum, prefix, unknownFields);
  checkTypes(m, ['costs', 'token_usages', 'response_latencies'], Array.isArray, prefix, unknownFields);
  const tokens = arr(m.token_usages) ?? [];
  const costs = arr(m.costs) ?? [];
  for (const [i, l] of (arr(m.response_latencies) ?? []).entries()) {
    const latency = obj(l);
    if (latency) unknownFields.push(...unknownKeys(latency, LATENCY_FIELDS, `${prefix}response_latencies[].`));
    else unknownFields.push(`${prefix}response_latencies[${i}]:type`);
  }
  const costEntries = costs.map((c, i) => costEntry(c, `${prefix}costs`, i, unknownFields));
  const modelName = str(m.model_name) || undefined;
  const out: PendingUsage[] = [];
  // Inference (header): equal lengths mean every call was priced, in order.
  const paired = costs.length > 0 && costs.length === tokens.length;
  for (let i = 0; i < tokens.length; i++) {
    const u = obj(tokens[i]);
    const path = `${prefix}token_usages[${i}]`;
    if (!u) {
      unknownFields.push(`${path}:type`);
      continue;
    }
    unknownFields.push(...unknownKeys(u, TOKEN_USAGE_FIELDS, `${prefix}token_usages[].`));
    checkTypes(u, TOKEN_USAGE_COUNTS, isNum, `${prefix}token_usages[].`, unknownFields);
    checkTypes(u, ['model', 'response_id'], isStr, `${prefix}token_usages[].`, unknownFields);
    const prompt = num(u.prompt_tokens) ?? 0;
    const cacheRead = num(u.cache_read_tokens) ?? 0;
    const cacheWrite = num(u.cache_write_tokens) ?? 0;
    const reasoning = num(u.reasoning_tokens) ?? 0;
    const usage: TokenUsage = {
      input: cacheRead + cacheWrite > prompt ? prompt : prompt - cacheRead - cacheWrite,
      output: num(u.completion_tokens) ?? 0,
      cacheRead,
      cacheWrite,
      ...(reasoning > 0 ? { reasoning } : {}),
    };
    const c = paired ? costEntries[i] : undefined;
    if (!hasTokens(usage) && c?.cost === undefined) continue;
    const responseId = str(u.response_id) || undefined;
    const event: UsageEvent = {
      kind: 'usage',
      line: 1,
      ...defined({ model: str(u.model) || modelName, timestamp: c?.timestamp, cost: c?.cost }),
      usage,
      dedupeKey: `openhands:${sessionId}:${key}:${i}`,
    };
    out.push(responseId === undefined ? { event } : { event, responseId });
  }
  if (tokens.length === 0) {
    costEntries.forEach((c, i) => {
      if (c.cost === undefined || c.cost <= 0) return;
      out.push({
        event: {
          kind: 'usage',
          line: 1,
          ...defined({ model: c.model ?? modelName, timestamp: c.timestamp }),
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          cost: c.cost,
          dedupeKey: `openhands:${sessionId}:${key}:cost:${i}`,
        },
      });
    });
  }
  return out;
}

function costEntry(raw: unknown, prefix: string, i: number, unknownFields: string[]): { cost?: number; timestamp?: string; model?: string } {
  const c = obj(raw);
  if (!c) {
    unknownFields.push(`${prefix}[${i}]:type`);
    return {};
  }
  unknownFields.push(...unknownKeys(c, COST_FIELDS, `${prefix}[].`));
  checkTypes(c, ['model'], isStr, `${prefix}[].`, unknownFields);
  checkTypes(c, ['cost', 'timestamp'], isNum, `${prefix}[].`, unknownFields);
  // `Cost.timestamp` is `time.time()`: epoch seconds.
  return defined({ cost: num(c.cost), timestamp: toIso(num(c.timestamp)), model: str(c.model) });
}

function hasTokens(u: TokenUsage): boolean {
  return u.input > 0 || u.output > 0 || u.cacheRead > 0 || u.cacheWrite > 0 || (u.reasoning ?? 0) > 0;
}

function messageEvent(rec: Obj, line: number, state: State, unknownFields: string[]): SessionEvent[] {
  checkTypes(rec, ['llm_response_id', 'sender'], isStr, '', unknownFields);
  const message = obj(rec.llm_message);
  if (!message) {
    unknownFields.push('llm_message:type');
    return [];
  }
  unknownFields.push(...unknownKeys(message, MESSAGE_FIELDS, 'llm_message.'));
  checkTypes(message, ['role', 'tool_call_id', 'name'], isStr, 'llm_message.', unknownFields);
  checkTypes(message, ['tool_calls'], Array.isArray, 'llm_message.', unknownFields);
  const parts = content(message.content, 'llm_message.content', unknownFields);
  const extended = 'extended_content' in rec ? content(rec.extended_content, 'extended_content', unknownFields) : undefined;
  const responseId = str(rec.llm_response_id);
  const at = base(rec, line);
  const out: SessionEvent[] = [...reasoning(message, 'llm_message.', at, responseId, unknownFields)];
  const role = str(message.role);
  if (role === 'tool') {
    const callId = str(message.tool_call_id) ?? '';
    out.push({
      ...at,
      kind: 'tool_result',
      callId,
      ...defined({ name: str(message.name) }),
      output: parts.text,
      ...(state.calls.has(callId) ? {} : { orphan: true }),
      ...(parts.attachments.length > 0 ? { attachments: parts.attachments } : {}),
    });
  } else if (role === 'user' || role === 'assistant' || role === 'system') {
    out.push({
      ...at,
      kind: 'message',
      role,
      text: parts.text,
      ...(parts.attachments.length > 0 ? { attachments: parts.attachments } : {}),
      ...defined({ messageId: responseId }),
    });
    if (extended && (extended.text || extended.attachments.length > 0)) {
      out.push({ ...at, kind: 'message', role, text: extended.text, injected: true, ...(extended.attachments.length > 0 ? { attachments: extended.attachments } : {}) });
    }
  } else {
    unknownFields.push(`llm_message.role:${role ?? '<missing>'}`);
    out.push({ ...at, kind: 'meta', type: `MessageEvent:role=${role ?? '<missing>'}`, raw: rec });
  }
  out.push(...toolCalls(message.tool_calls, responseId, at, state, unknownFields));
  return out;
}

function systemPromptEvent(rec: Obj, line: number, unknownFields: string[]): SessionEvent[] {
  const at = base(rec, line);
  checkTypes(rec, ['tools'], Array.isArray, '', unknownFields);
  const prompt = content(rec.system_prompt, 'system_prompt', unknownFields);
  const out: SessionEvent[] = [{ ...at, kind: 'message', role: 'system', text: prompt.text }];
  if ('dynamic_context' in rec) {
    const dynamic = content(rec.dynamic_context, 'dynamic_context', unknownFields);
    if (dynamic.text) out.push({ ...at, kind: 'message', role: 'system', text: dynamic.text, injected: true });
  }
  return out;
}

function actionEvent(rec: Obj, line: number, state: State, unknownFields: string[]): SessionEvent[] {
  checkTypes(rec, ['tool_name', 'tool_call_id', 'llm_response_id', 'summary', 'security_risk'], isStr, '', unknownFields);
  checkTypes(rec, ['thought'], Array.isArray, '', unknownFields);
  checkTypes(rec, ['action', 'tool_call'], isObj, '', unknownFields);
  const responseId = str(rec.llm_response_id);
  const at = base(rec, line);
  const out: SessionEvent[] = [...reasoning(rec, '', at, responseId, unknownFields)];
  // `thought` is the response's visible text (TextContent list), shown
  // before the call: the assistant's own words.
  const thought = content(rec.thought, 'thought', unknownFields);
  if (thought.text) out.push({ ...at, kind: 'message', role: 'assistant', text: thought.text, ...defined({ messageId: responseId }) });
  const action = obj(rec.action);
  if (action) checkTypes(action, ['kind'], isStr, 'action.', unknownFields);
  const actionKind = str(action?.kind);
  const toolName = str(rec.tool_name);
  const call = obj(rec.tool_call);
  if (actionKind === 'FinishAction' || (actionKind === undefined && toolName === 'finish')) {
    const text = str(action?.message) ?? finishFromArguments(call?.arguments);
    if (text) out.push({ ...at, kind: 'message', role: 'assistant', text, ...defined({ messageId: responseId }) });
  }
  if (call) {
    unknownFields.push(...unknownKeys(call, TOOL_CALL_FIELDS, 'tool_call.'));
    checkTypes(call, ['id', 'name', 'arguments', 'origin', 'responses_item_id'], isStr, 'tool_call.', unknownFields);
  }
  const callId = str(call?.id) ?? str(rec.tool_call_id) ?? `action:${str(rec.id) ?? line}`;
  const name = str(call?.name) ?? toolName ?? actionKind ?? 'action';
  const input = call && 'arguments' in call ? callArguments(call.arguments) : action ?? '';
  out.push({ ...at, kind: 'tool_call', callId, name, input, ...defined({ messageId: responseId, toolType: actionKind }) });
  state.calls.add(callId);
  return out;
}

function observationEvent(rec: Obj, line: number, state: State, unknownFields: string[]): SessionEvent[] {
  checkTypes(rec, ['tool_name', 'tool_call_id', 'action_id'], isStr, '', unknownFields);
  const observation = obj(rec.observation);
  if (!observation) unknownFields.push('observation:type');
  else {
    checkTypes(observation, ['kind'], isStr, 'observation.', unknownFields);
    checkTypes(observation, ['is_error'], (v) => bool(v) !== undefined, 'observation.', unknownFields);
  }
  // Observation.text joins its text parts with nothing between them (tool/schema.py).
  const parts = content(observation?.content, 'observation.content', unknownFields, '');
  const callId = str(rec.tool_call_id) ?? '';
  return [{
    ...base(rec, line),
    kind: 'tool_result',
    callId,
    ...defined({ name: str(rec.tool_name), isError: bool(observation?.is_error) }),
    output: parts.text,
    ...(state.calls.has(callId) ? {} : { orphan: true }),
    ...(parts.attachments.length > 0 ? { attachments: parts.attachments } : {}),
  }];
}

function agentErrorEvent(rec: Obj, line: number, state: State, unknownFields: string[]): SessionEvent[] {
  checkTypes(rec, ['tool_name', 'tool_call_id', 'error', 'action_id'], isStr, '', unknownFields);
  const callId = str(rec.tool_call_id);
  // `classification` (v1.6x) is an ErrorClassification whose `kind` names the failure.
  const classification = str(obj(rec.classification)?.kind);
  if (callId === undefined) {
    return [{ ...base(rec, line), kind: 'agent_error', message: str(rec.error) ?? 'Agent error', ...defined({ code: classification }) }];
  }
  return [{
    ...base(rec, line),
    kind: 'tool_result',
    callId,
    ...defined({ name: str(rec.tool_name) }),
    output: str(rec.error) ?? 'Agent error',
    isError: true,
    ...(state.calls.has(callId) ? {} : { orphan: true }),
  }];
}

function rejectionEvent(rec: Obj, line: number, state: State, unknownFields: string[]): SessionEvent[] {
  checkTypes(rec, ['tool_name', 'tool_call_id', 'rejection_reason', 'rejection_source', 'action_id'], isStr, '', unknownFields);
  const callId = str(rec.tool_call_id) ?? '';
  return [{
    ...base(rec, line),
    kind: 'tool_result',
    callId,
    ...defined({ name: str(rec.tool_name) }),
    output: str(rec.rejection_reason) ?? 'User rejected the action',
    isError: true,
    ...(state.calls.has(callId) ? {} : { orphan: true }),
  }];
}

/** ACP tool calls: the "started" event is the call, the terminal event its result (header). */
function acpEvent(rec: Obj, line: number, state: State, unknownFields: string[]): SessionEvent[] {
  checkTypes(rec, ['tool_call_id', 'title', 'status', 'tool_kind'], isStr, '', unknownFields);
  checkTypes(rec, ['content'], Array.isArray, '', unknownFields);
  checkTypes(rec, ['is_error'], (v) => bool(v) !== undefined, '', unknownFields);
  const at = base(rec, line);
  const callId = str(rec.tool_call_id) ?? `acp:${str(rec.id) ?? line}`;
  const name = str(rec.title) || str(rec.tool_kind) || 'acp_tool';
  const status = str(rec.status);
  const terminal = (status !== undefined && ACP_TERMINAL_STATUSES.has(status)) || rec.is_error === true;
  const out: SessionEvent[] = [];
  if (!state.acpOpen.has(callId)) {
    out.push({ ...at, kind: 'tool_call', callId, name, input: rec.raw_input ?? '', ...defined({ toolType: str(rec.tool_kind) }) });
    state.calls.add(callId);
  }
  if (!terminal) {
    state.acpOpen.add(callId);
    return out;
  }
  state.acpOpen.delete(callId);
  const parts = acpContent(rec.content);
  const raw = rec.raw_output;
  const output = typeof raw === 'string' ? raw : parts.text || (raw === undefined ? '' : JSON.stringify(raw));
  out.push({
    ...at,
    kind: 'tool_result',
    callId,
    name,
    output,
    ...(rec.is_error === true || status === 'failed' ? { isError: true } : {}),
    ...(parts.attachments.length > 0 ? { attachments: parts.attachments } : {}),
  });
  return out;
}

/**
 * ACP tool-call content: `content` blocks wrapping a content block, `diff`
 * blocks, `terminal` references, and bare content blocks (resume_transcript.py
 * `_render_content_block`). Only text is read; the rest stays in the raw file.
 */
function acpContent(raw: unknown): { text: string; attachments: Attachment[] } {
  const texts: string[] = [];
  const attachments: Attachment[] = [];
  const visit = (block: unknown): void => {
    const b = obj(block);
    if (!b) return;
    const type = str(b.type);
    if (type === 'content') visit(b.content);
    else if (type === 'text' && str(b.text)) texts.push(str(b.text)!);
    else if (type === 'diff') {
      const path = str(b.path);
      const text = str(b.new_text) ?? str(b.newText);
      texts.push([path ? `[diff] ${path}` : '[diff]', text].filter(Boolean).join('\n'));
    } else if (type === 'image') attachments.push(defined({ type: 'image' as const, mediaType: str(b.mime_type) ?? str(b.mimeType) }));
  };
  for (const block of arr(raw) ?? []) visit(block);
  return { text: texts.join('\n'), attachments };
}

/**
 * Reasoning of one response, from an ActionEvent or an LLM message (header):
 * `reasoning_content`, else thinking blocks, else the Responses API item.
 */
function reasoning(holder: Obj, prefix: string, at: EventBase, responseId: string | undefined, unknownFields: string[]): SessionEvent[] {
  checkTypes(holder, ['reasoning_content'], isStr, prefix, unknownFields);
  checkTypes(holder, ['thinking_blocks'], Array.isArray, prefix, unknownFields);
  checkTypes(holder, ['responses_reasoning_item'], isObj, prefix, unknownFields);
  let encrypted = false;
  const fromBlocks: string[] = [];
  for (const raw of arr(holder.thinking_blocks) ?? []) {
    const b = obj(raw);
    if (!b) {
      unknownFields.push(`${prefix}thinking_blocks[]:type`);
      continue;
    }
    const type = str(b.type);
    if (type === 'thinking') {
      unknownFields.push(...unknownKeys(b, THINKING_FIELDS, `${prefix}thinking_blocks[].`));
      const t = str(b.thinking);
      if (t) fromBlocks.push(t);
    } else if (type === 'redacted_thinking') {
      unknownFields.push(...unknownKeys(b, REDACTED_THINKING_FIELDS, `${prefix}thinking_blocks[].`));
      encrypted = true;
    } else {
      unknownFields.push(`${prefix}thinking_blocks:${type ?? '<missing>'}`);
    }
  }
  let fromItem: string | undefined;
  const item = obj(holder.responses_reasoning_item);
  if (item) {
    const p = `${prefix}responses_reasoning_item.`;
    unknownFields.push(...unknownKeys(item, REASONING_ITEM_FIELDS, p));
    checkTypes(item, ['summary', 'content'], Array.isArray, p, unknownFields);
    checkTypes(item, ['id', 'encrypted_content', 'status'], isStr, p, unknownFields);
    const strings = (v: unknown) => (arr(v) ?? []).filter((s): s is string => typeof s === 'string' && s !== '');
    const summary = strings(item.summary);
    const body = strings(item.content);
    fromItem = summary.length > 0 ? summary.join('\n\n') : body.length > 0 ? body.join('\n\n') : undefined;
    if (fromItem === undefined && str(item.encrypted_content)) encrypted = true;
  }
  const text = str(holder.reasoning_content) || (fromBlocks.length > 0 ? fromBlocks.join('\n') : undefined) || fromItem;
  if (text === undefined && !encrypted) return [];
  return [{ ...at, kind: 'reasoning', text: text ?? '', ...(text === undefined ? { encrypted: true } : {}), ...defined({ messageId: responseId }) }];
}

function toolCalls(raw: unknown, responseId: string | undefined, at: EventBase, state: State, unknownFields: string[]): SessionEvent[] {
  const out: SessionEvent[] = [];
  for (const item of arr(raw) ?? []) {
    const call = obj(item);
    if (!call) {
      unknownFields.push('llm_message.tool_calls[]:type');
      continue;
    }
    unknownFields.push(...unknownKeys(call, TOOL_CALL_FIELDS, 'llm_message.tool_calls[].'));
    const callId = str(call.id);
    if (callId === undefined) continue;
    state.calls.add(callId);
    out.push({ ...at, kind: 'tool_call', callId, name: str(call.name) ?? 'tool', input: callArguments(call.arguments), ...defined({ messageId: responseId }) });
  }
  return out;
}

/** `MessageToolCall.arguments` is a JSON string; parsed when it is valid JSON. */
function callArguments(raw: unknown): unknown {
  if (isObj(raw)) return raw;
  const text = str(raw);
  if (text === undefined) return raw ?? '';
  const parsed = tryJson(text);
  return parsed === undefined ? text : parsed;
}

function finishFromArguments(raw: unknown): string | undefined {
  const text = str(raw);
  return text === undefined ? undefined : str(obj(tryJson(text))?.message);
}

/**
 * Text and attachments of a TextContent/ImageContent list (or one such
 * object: SystemPromptEvent.system_prompt). A plain string is read as text.
 * An image's `data:` URL keeps only its media type, never the bytes.
 */
function content(raw: unknown, prefix: string, unknownFields: string[], joiner = '\n'): { text: string; attachments: Attachment[] } {
  if (raw === undefined || raw === null) return { text: '', attachments: [] };
  if (typeof raw === 'string') return { text: raw, attachments: [] };
  if (isObj(raw)) raw = [raw];
  if (!Array.isArray(raw)) {
    unknownFields.push(`${prefix}:type`);
    return { text: '', attachments: [] };
  }
  const texts: string[] = [];
  const attachments: Attachment[] = [];
  for (const item of raw) {
    const part = obj(item);
    if (!part) {
      unknownFields.push(`${prefix}[]:type`);
      continue;
    }
    const type = str(part.type);
    if (type === undefined || !CONTENT_TYPES.has(type)) {
      unknownFields.push(`${prefix}:${type ?? '<missing>'}`);
      attachments.push({ type: 'other' });
      continue;
    }
    unknownFields.push(...unknownKeys(part, CONTENT_FIELDS, `${prefix}[].`));
    if (type === 'text') {
      checkTypes(part, ['text'], isStr, `${prefix}[].`, unknownFields);
      texts.push(str(part.text) ?? '');
    } else {
      checkTypes(part, ['image_urls'], Array.isArray, `${prefix}[].`, unknownFields);
      for (const u of arr(part.image_urls) ?? []) {
        if (typeof u !== 'string') continue;
        const data = u.startsWith('data:');
        attachments.push(defined({ type: 'image' as const, source: data ? undefined : u, mediaType: data ? /^data:([^;,]+)/.exec(u)?.[1] : undefined }));
      }
    }
  }
  return { text: texts.join(joiner), attachments };
}
