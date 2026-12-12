/**
 * Crush (charmbracelet/crush, read at v1.0.0,
 * 4ffa23c99ecc5d125c5770605bbe2999f10dd9f0; line numbers below are that
 * commit's).
 *
 * Storage: one SQLite database `crush.db` in each project's data folder (see
 * crush-find.ts). A ref from discovery is one session (`file` = the database,
 * `id` = the session id); a bare database path (`id` = "*") reads every
 * session in it, each opening with its own `session_info`. `line`: the 1-based
 * ordinal of the source row in read order, the sessions row then its messages
 * rows. Crush keeps no agent version; the largest applied migration id in
 * `goose_db_version` is reported as `schema-<n>`, and an unknown table or
 * column of a table this adapter reads is drift on the session record.
 *
 * Message order: `ORDER BY created_at, rowid`. `created_at` is
 * `strftime('%s', 'now')`, whole seconds (CreateMessage in
 * internal/db/sql/messages.sql), and ids are random UUIDs
 * (internal/message/message.go L317), so a user prompt and the assistant row
 * created for the first step, or a tool row and the next step's assistant
 * row, usually share one second and their ids say nothing about order. Crush
 * breaks the tie by insertion order itself (`ORDER BY m.created_at ASC,
 * m.rowid ASC` in ListMessagesBySessionFromSummary, whose comment says why).
 *
 * Records: a `sessions` row gives `session_info` and a `meta` record. Each
 * `messages` row gives one `message` plus events from its `parts` JSON
 * (`[{type, data}]`, written by marshalParts in internal/message/message.go):
 * text, image_url and binary become message text and attachments, reasoning
 * becomes `reasoning`, tool_call and tool_result become tool events joined by
 * call id (tool results are their own rows with role "tool"; a result's
 * `outcome`, "denied", "cancelled" or "interrupted" since v1.0.0, is kept in
 * `details.outcome`), shell_command and sub_agent_report become injected user
 * text, and an unknown part type becomes an `unknown` event.
 * `is_summary_message = 1`, or an id equal to the session's
 * `summary_message_id`, is the checkpoint Crush writes when it compacts: a
 * `compaction` event plus the message marked `compactSummary`.
 *
 * Turns: Crush adds a `finish` part to the assistant message of every model
 * step (OnStepFinish, internal/agent/agent.go L1317-1334), `tool_use` for a
 * step that called tools and will be followed by another (turnFinish,
 * L776-781). So a `tool_use` finish is no turn event; any other reason ends the
 * turn (`canceled` as `aborted`), with `error` and `content_filter` also an
 * `agent_error`. Inference: the turn started at the first user-role row
 * after the previous turn ended (not a bang-mode shell command, which runs
 * without the model: Message.IsPrompt in content.go), so `durationMs` is the finish `time` (Unix
 * seconds) minus that row's `created_at`; with no such row, the finishing
 * message's own `created_at`. The checkpoint message of a compaction also
 * carries a finish part (L1930, L1986-1988); it ends no turn, though an
 * `error` there is still an `agent_error`.
 *
 * Usage: Crush stores no per-call token counts, so every session says
 * `usageRecorded: false` and no event carries tokens.
 *   - `sessions.prompt_tokens` and `completion_tokens` are not totals: each
 *     step OVERWRITES them with that step's context size
 *     (updateSessionTokenCounters, L3027-3034: prompt = uncached input +
 *     cache reads + cache writes, `contextTokens` L3023), which Crush itself
 *     reads as the context window in use (L1364). A compaction resets them to
 *     an estimate (applyCheckpointCounters L2074-2084, undo L2539-2541), and
 *     title generation adds its own call on top (UpdateSessionTitleAndUsage in
 *     internal/db/sql/sessions.sql). Every release did this, back to v0.1.0.
 *     They stay in the session's `meta` record and are never reported as
 *     usage.
 *   - `sessions.cost` is a real running total: each step adds its dollar cost
 *     (`session.Cost += cost`, L3012; zero for flat-rate models and for
 *     estimated usage). A subagent's session cost is then added to its
 *     parent's: synchronous subagents by updateParentSessionCost
 *     (internal/agent/coordinator.go L2481-2499), background ones by
 *     rollUpDispatchCost (internal/agent/agent_dispatch.go L580-597), so a
 *     root session's cost already holds every descendant's. Crush's own
 *     statistics sum root sessions only for that reason
 *     (internal/db/sql/stats.sql, `WHERE parent_session_id IS NULL`).
 *   - So a root session (no `parent_session_id`) whose cost is above zero
 *     gives one usage event: all token counts zero, `cost` = the recorded
 *     total, timestamped at the session's `updated_at` (Inference: the day of
 *     the last change; Crush keeps no per-step times for cost). A subagent
 *     session gives none: its cost is in its root's. A synchronous subagent
 *     whose run returned an error is not rolled up (runSubAgent returns
 *     before updateParentSessionCost), so its cost is missing here, as it is
 *     from Crush's own statistics.
 *   - `model` and `provider` come from the last assistant message that names
 *     them (Inference: the session row names neither, and a session that
 *     switched models, or whose subagents used others, is filed under the
 *     last one; model prefers `model`, the provider model id, over the
 *     gateway's `prism_model_id` and the display `model_name`).
 *   - `dedupeKey = crush:<sessionId>`, so a database copied into another data
 *     folder still counts each session once.
 *
 * Other inferences: `parent_session_id` marks a subagent session; `project`
 * and `cwd` come from the registry's project `path`, the working directory
 * Crush registered with that data folder (projects.Register in
 * internal/cmd/root.go L544), or for a bare `<dir>/.crush/crush.db` path
 * from `<dir>`. The sessions table has no cwd, and runs started in several
 * folders that share one data folder (Crush picks the closest `.crush`
 * above the working directory) are all filed under the most recently
 * registered one;
 * a binary part is a file attachment named by its `Path` with `MIMEType` (its
 * `Data` is base64 and is not decoded); `TextContent.context`, which Crush
 * keeps only to replay the exact prompt, is not user text and is not emitted;
 * `TextContent.hidden`, shell commands and subagent reports are agent-written
 * and marked `injected`. Nothing is dropped: invalid JSON, unexpected shapes
 * and unknown roles become `unknown` events with the raw row.
 */
import { pathsFingerprint } from '../fsutil.js';
import type { Attachment, Role, SessionEvent, SessionRef } from '../schema.js';
import { openDb, type Db, type Row } from '../sqlite.js';
import { checkTypes, defined, isObj, num, obj, str, tryJson, unknownKeys, type Obj } from '../util.js';
import {
  FINISH_REASONS,
  KNOWN_TABLES,
  MESSAGE_COLUMNS,
  MESSAGE_COUNT_COLUMNS,
  PART_FIELDS,
  PART_WRAPPER_FIELDS,
  ROLES,
  SESSION_COLUMNS,
  SESSION_COUNT_COLUMNS,
  TOOL_OUTCOMES,
} from './crush-catalog.js';
import { intOf, isCount, stamp, textOf } from './crush-util.js';
import { ALL_SESSIONS, findCrush, crushClaims, crushRefFor } from './crush-find.js';
import type { Adapter, ReadContext } from './types.js';

export const crush: Adapter = {
  agent: 'crush',
  find: findCrush,
  refFor: crushRefFor,
  read,
  fingerprint: (ref) => pathsFingerprint([ref.file, ref.file + '-wal']),
  claims: crushClaims,
};

type Base = { line: number; timestamp?: string; recordId?: string };
type Report = (type: string, status: 'mapped' | 'passthrough' | 'unknown' | 'invalid', unknownFields: string[]) => void;

function modelOf(row: Row): string | undefined {
  return str(row.model) ?? str(row.prism_model_id) ?? str(row.model_name) ?? str(row.prism_model_name) ?? undefined;
}

async function* read(ref: SessionRef, ctx: ReadContext): AsyncGenerator<SessionEvent> {
  const db = await openDb(ref.file);
  if (typeof db === 'string') {
    ctx.report({ type: '<open-error>', status: 'invalid', unknownFields: [] });
    yield { kind: 'unknown', line: 1, reason: 'read_error', detail: db };
    return;
  }
  const counter = { n: 0 };
  try {
    yield* readDb(db, ref, ctx, counter);
  } catch (err) {
    ctx.report({ type: '<read-error>', status: 'invalid', unknownFields: [] });
    yield { kind: 'unknown', line: counter.n + 1, reason: 'read_error', detail: err instanceof Error ? err.message : String(err) };
  } finally {
    db.close();
  }
}

function* readDb(db: Db, ref: SessionRef, ctx: ReadContext, counter: { n: number }): Generator<SessionEvent> {
  const tables = db.tables();
  const drift: string[] = [];
  for (const t of tables) if (!KNOWN_TABLES.has(t) && !t.startsWith('sqlite_')) drift.push('table:' + t);
  for (const [t, known] of [['sessions', SESSION_COLUMNS], ['messages', MESSAGE_COLUMNS]] as const) {
    if (tables.has(t)) for (const c of db.columns(t)) if (!known.has(c)) drift.push(`column:${t}.${c}`);
  }
  const version = tables.has('goose_db_version') ? intOf(db.all('SELECT MAX(version_id) AS v FROM goose_db_version')[0]?.v) : undefined;
  const agentVersion = version !== undefined ? `schema-${version}` : undefined;
  const report: Report = (type, status, unknownFields) => ctx.report(defined({ type, status, unknownFields, agentVersion }));

  if (!tables.has('sessions')) {
    report('<no-sessions-table>', 'unknown', drift);
    yield { kind: 'unknown', line: 1, reason: 'read_error', detail: 'no sessions table: not a Crush session database' };
    return;
  }
  const ids = ref.id === ALL_SESSIONS ? db.all('SELECT id FROM sessions ORDER BY id').map((r) => String(r.id)) : [ref.id];
  for (const id of ids) yield* readOne(db, id, ref.project, tables, drift, report, counter);
}

function* readOne(db: Db, id: string, project: string | undefined, tables: ReadonlySet<string>, drift: readonly string[], report: Report, counter: { n: number }): Generator<SessionEvent> {
  const row = db.all('SELECT * FROM sessions WHERE id = ?', id)[0];
  const sessionLine = ++counter.n;
  if (!row) {
    report('session', 'unknown', []);
    yield { kind: 'unknown', line: sessionLine, reason: 'read_error', detail: `session ${id} not found` };
    return;
  }
  const fields = [...drift];
  checkTypes(row, SESSION_COUNT_COLUMNS, isCount, '', fields);
  const parent = str(row.parent_session_id) || undefined;
  const summaryId = str(row.summary_message_id) || undefined;
  report('session', 'mapped', fields);
  const head: Base = defined({ line: sessionLine, timestamp: stamp(row.created_at) });
  yield defined({
    kind: 'session_info' as const,
    ...head,
    sessionId: id,
    cwd: project,
    title: str(row.title) || undefined,
    parentSessionId: parent,
    subagent: parent ? {} : undefined,
    // Crush keeps no per-call token counts (header): its token columns hold the last step's context size.
    usageRecorded: false,
  });
  yield { kind: 'meta', ...head, type: 'session', raw: row };

  const mapper = new MessageMapper();
  if (tables.has('messages')) {
    for (const m of db.iterate('SELECT * FROM messages WHERE session_id = ? ORDER BY created_at, rowid', id)) {
      yield* messageRow(m, mapper, summaryId, ++counter.n, report);
    }
  }

  // Only the dollar cost is a total (header). A subagent's cost is already in its root's, so only roots report it.
  const cost = num(row.cost);
  if (parent === undefined && cost !== undefined && cost > 0) {
    yield defined({
      kind: 'usage' as const,
      line: sessionLine,
      timestamp: stamp(row.updated_at) ?? head.timestamp,
      model: mapper.lastModel,
      provider: mapper.lastProvider,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      cost,
      dedupeKey: `crush:${id}`,
    });
  }
}

function messageRow(row: Row, mapper: MessageMapper, summaryId: string | undefined, line: number, report: Report): SessionEvent[] {
  const role = str(row.role) ?? '<missing>';
  const type = 'message:' + role;
  const base: Base = defined({ line, timestamp: stamp(row.created_at), recordId: str(row.id) });
  const text = textOf(row.parts);
  const content = text === undefined ? undefined : tryJson(text);
  if (text !== undefined && content === undefined) {
    report('<invalid-json>', 'invalid', []);
    return [ { kind: 'unknown', ...base, reason: 'invalid_json', raw: text } ];
  }
  if (!ROLES.has(role)) {
    report(type, 'unknown', []);
    return [ { kind: 'unknown', ...base, reason: 'unknown_record_type', type, raw: row } ];
  }
  if (!Array.isArray(content)) {
    report(type, 'unknown', ['parts:type']);
    return [ { kind: 'unknown', ...base, reason: 'malformed_record', type, raw: row } ];
  }
  const fields: string[] = [];
  checkTypes(row, MESSAGE_COUNT_COLUMNS, isCount, '', fields);
  const events = mapper.map(role, content, row, base, summaryId, fields);
  report(type, 'mapped', fields);
  return events;
}

/** The note Crush puts before a request it re-queued after an auto-compaction (agent.go modelPrompt). */
const RESUMED_PROMPT = 'The previous session was interrupted because it got too long, the initial user request was: `';

class MessageMapper {
  private toolNames = new Map<string, string>();
  /** `created_at` (Unix seconds) of the first user-role row since the last turn ended. */
  private turnStart: number | undefined;
  /** The last step finish of the open turn, when it was `tool_use` (another step was expected). */
  private openStep: { time: number | undefined; base: Base } | undefined;
  /** A compaction checkpoint came after the last step finish: Crush continues the turn after it. */
  private afterCheckpoint = false;
  lastModel: string | undefined;
  lastProvider: string | undefined;

  map(role: string, parts: unknown[], row: Row, base: Base, summaryId: string | undefined, fields: string[]): SessionEvent[] {
    const texts: string[] = [];
    const attachments: Attachment[] = [];
    const before: SessionEvent[] = [];
    const after: SessionEvent[] = [];
    let injected = false;
    const summary = intOf(row.is_summary_message) === 1 || (summaryId !== undefined && summaryId === str(row.id));
    const created = intOf(row.created_at);
    let shell = false;
    let report = false;

    for (const part of parts) {
      if (!isObj(part)) {
        fields.push('part:<not-an-object>');
        after.push({ kind: 'unknown', ...base, reason: 'unknown_content_type', raw: part });
        continue;
      }
      const type = str(part.type) ?? '<untyped>';
      const known = PART_FIELDS[type];
      if (!known) {
        fields.push('part:' + type);
        after.push({ kind: 'unknown', ...base, reason: 'unknown_content_type', type, raw: part });
        continue;
      }
      fields.push(...unknownKeys(part, PART_WRAPPER_FIELDS, 'part.'));
      const d: Obj = obj(part.data) ?? {};
      fields.push(...unknownKeys(d, known, `part:${type}.`));
      switch (type) {
        case 'text': {
          const t = str(d.text) ?? '';
          if (t) texts.push(t);
          if (d.hidden === true) injected = true;
          break;
        }
        case 'image_url':
          attachments.push(defined({ type: 'image' as const, source: str(d.url) }));
          break;
        case 'binary':
          attachments.push(defined({ type: 'file' as const, mediaType: str(d.MIMEType), source: str(d.Path) }));
          break;
        case 'reasoning': {
          const thinking = str(d.thinking) ?? '';
          const signed = str(d.signature) || str(d.thought_signature);
          before.push(defined({
            kind: 'reasoning' as const, ...base, text: thinking,
            encrypted: !thinking && signed ? true : undefined, messageId: str(row.id),
          }));
          break;
        }
        case 'tool_call': {
          const callId = str(d.id) ?? '';
          const name = str(d.name) ?? '';
          this.toolNames.set(callId, name);
          const inputText = str(d.input);
          after.push(defined({
            kind: 'tool_call' as const, ...base, callId, name,
            input: inputText === undefined ? d.input : (tryJson(inputText) ?? inputText), messageId: str(row.id),
          }));
          break;
        }
        case 'tool_result': {
          const callId = str(d.tool_call_id) ?? '';
          const name = str(d.name) || this.toolNames.get(callId);
          const metadataText = str(d.metadata);
          const outcome = str(d.outcome) || undefined;
          if (outcome && !TOOL_OUTCOMES.has(outcome)) fields.push(`part:tool_result.outcome:${outcome}`);
          const details = defined({
            name: str(d.name),
            data: str(d.data),
            mimeType: str(d.mime_type),
            metadata: metadataText === undefined ? undefined : (tryJson(metadataText) ?? metadataText),
            outcome,
          });
          after.push(defined({
            kind: 'tool_result' as const, ...base, callId, name,
            output: str(d.content) ?? '',
            isError: d.is_error === true || undefined,
            orphan: name === undefined || undefined,
            details: Object.keys(details).length ? details : undefined,
          }));
          break;
        }
        case 'finish': {
          const reason = str(d.reason) ?? '';
          if (reason && !FINISH_REASONS.has(reason)) fields.push(`part:finish.reason:${reason}`);
          // Every step gets a finish; `tool_use` means another step follows. A checkpoint's finish ends no turn.
          if (reason === 'tool_use' && !summary) {
            this.openStep = { time: intOf(d.time), base };
            this.afterCheckpoint = false;
          }
          if (reason !== 'tool_use' && !summary) {
            this.openStep = undefined;
            const startedAt = this.turnStart ?? created;
            const at = intOf(d.time);
            after.push(defined({
              kind: 'turn' as const, ...base,
              phase: reason === 'canceled' ? ('aborted' as const) : ('end' as const),
              durationMs: at !== undefined && startedAt !== undefined && at >= startedAt ? (at - startedAt) * 1000 : undefined,
              reason: reason && reason !== 'end_turn' ? reason : undefined,
            }));
            this.turnStart = undefined;
          }
          if (reason === 'error' || reason === 'content_filter') {
            after.push(defined({ kind: 'agent_error' as const, ...base, message: str(d.message) || reason, code: reason }));
          }
          break;
        }
        case 'shell_command': {
          injected = true;
          shell = true;
          texts.push(`$ ${str(d.command) ?? ''}\n${str(d.output) ?? ''}\n(exit code ${intOf(d.exit_code) ?? 0})`);
          break;
        }
        case 'sub_agent_report': {
          injected = true;
          report = true;
          const label = str(d.label) ?? '';
          const job = str(d.job);
          texts.push(`${label}${job ? ` (job ${job})` : ''}: ${str(d.output) ?? ''}`);
          break;
        }
      }
    }

    const prompt = role === 'user' && !shell && !report;
    // After an auto-compaction cut a turn short, Crush re-queues the request and
    // writes it again as a user row with a fixed note (SessionAgentCall.modelPrompt
    // in internal/agent/agent.go), not marked hidden. Inference: a user row right
    // after a checkpoint that starts with that note is Crush's, not typed.
    const resumed = prompt && this.afterCheckpoint && texts[0]?.startsWith(RESUMED_PROMPT) === true;
    if (resumed) injected = true;
    const typedPrompt = prompt && !resumed;
    // A turn can stop on a `tool_use` step with no later finish: loop detection
    // or a blocked compaction stop the loop after the step, and a process killed
    // mid-turn leaves the same shape (agent.go StopWhen, ErrCompactionBlocked;
    // settle.go repairs only unanswered tool calls). Inference: when the next
    // typed prompt arrives with that step still open and no checkpoint after it,
    // the turn ended at that step's finish.
    const closed: SessionEvent[] = [];
    if (typedPrompt && this.turnStart !== undefined && this.openStep && !this.afterCheckpoint) {
      const at = this.openStep.time;
      closed.push(defined({
        kind: 'turn' as const, ...this.openStep.base, phase: 'end' as const,
        durationMs: at !== undefined && at >= this.turnStart ? (at - this.turnStart) * 1000 : undefined,
        reason: 'stopped_after_tool_step',
      }));
      this.turnStart = undefined;
      this.openStep = undefined;
    }
    if (summary) this.afterCheckpoint = true;
    else if (prompt) this.afterCheckpoint = false;
    // A bang-mode shell command runs without the model, so it starts no turn (Message.IsPrompt in content.go).
    if (role === 'user' && !shell && this.turnStart === undefined) this.turnStart = created;
    if (role === 'assistant') {
      const model = modelOf(row);
      if (model) this.lastModel = model;
      const provider = str(row.provider);
      if (provider) this.lastProvider = provider;
    }
    const text = texts.join('\n');
    const events: SessionEvent[] = [...closed, ...before];
    if (role !== 'tool' || text || attachments.length) {
      events.push(defined({
        kind: 'message' as const, ...base, role: role as Role, text,
        model: role === 'assistant' ? modelOf(row) : undefined,
        injected: injected || summary || undefined,
        attachments: attachments.length ? attachments : undefined,
        messageId: str(row.id),
        compactSummary: summary || undefined,
      }));
    }
    if (summary) events.push(defined({ kind: 'compaction' as const, ...base, summary: text || undefined }));
    events.push(...after);
    return events;
  }
}
