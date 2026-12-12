import { adapterFor } from './adapters/registry.js';
import type { ReadContext } from './adapters/types.js';
import { refForFile } from './discover.js';
import type { LineOptions } from './lines.js';
import {
  SCHEMA_VERSION,
  type AgentId,
  type RecordReport,
  type Session,
  type SessionEvent,
  type SessionRef,
} from './schema.js';

export interface ReadOptions extends LineOptions {
  /** Agent to parse as, when passing a bare path whose agent cannot be detected. */
  agent?: AgentId;
  /** Called once per source record with what the adapter made of it. Used by `doctor`. */
  onRecord?: (report: RecordReport) => void;
}

/**
 * Stream the normalised events of one session. Never throws on content:
 * unreadable lines, invalid JSON, unknown record types and adapter failures
 * all become `unknown` events with the raw record kept. Memory use is
 * bounded by the largest record, not the history size.
 */
export async function* readEvents(input: SessionRef | string, options: ReadOptions = {}): AsyncGenerator<SessionEvent> {
  const ref = typeof input === 'string' ? await refForFile(input, options.agent) : input;
  const agent = options.agent ?? ref.agent;
  const ctx: ReadContext = { report: (r) => options.onRecord?.({ agent, ...r }) };
  if (options.maxLineBytes !== undefined) ctx.maxLineBytes = options.maxLineBytes;
  if (options.highWaterMark !== undefined) ctx.highWaterMark = options.highWaterMark;
  let line = 0;
  try {
    for await (const e of adapterFor(agent).read(ref, ctx)) {
      line = e.line;
      yield e;
    }
  } catch (err) {
    // An adapter that breaks the contract still must not throw at the caller.
    ctx.report({ type: '<adapter-error>', status: 'invalid', unknownFields: [] });
    yield { kind: 'unknown', line: line + 1, reason: 'read_error', detail: err instanceof Error ? err.message : String(err) };
  }
}

/** Folds an event stream into a Session summary. Feed it events in order. */
export class SessionBuilder {
  private s: Session;
  private versions = new Set<string>();
  private models = new Set<string>();
  private usageSeen = false;
  /** startedAt and endedAt as epoch ms (NaN when the string does not parse). */
  private startMs = NaN;
  private endMs = NaN;

  constructor(ref: SessionRef) {
    this.s = {
      schemaVersion: SCHEMA_VERSION,
      agent: ref.agent,
      id: ref.id,
      file: ref.file,
      agentVersions: [],
      models: [],
      counts: { events: 0, userMessages: 0, assistantMessages: 0, toolCalls: 0, toolResults: 0, compactions: 0, unknown: 0 },
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    };
    if (ref.project !== undefined) this.s.project = ref.project;
    if (ref.parentSessionId !== undefined) this.s.parentSessionId = ref.parentSessionId;
    if (ref.subagent !== undefined) this.s.subagent = ref.subagent;
  }

  add(e: SessionEvent): void {
    const s = this.s;
    s.counts.events++;
    // A call copied from another session carries that session's time (see
    // `UsageEvent.copied`): it must not stretch this session's own range.
    // So does a record read from the session a fork references.
    if (e.timestamp && !(e.kind === 'usage' && e.copied) && !e.inheritedFrom) {
      // Timestamps are compared as instants, not as strings: agents write
      // different offsets ("Z", "+00:00", or a local offset such as
      // "+05:30"), and string order is wrong across them. Two values that do
      // not both parse fall back to string order, so an odd timestamp still
      // lands somewhere stable instead of being dropped. The stored strings
      // stay as the agent wrote them.
      const ms = Date.parse(e.timestamp);
      const before = (other: string | undefined, otherMs: number): boolean =>
        !other || (Number.isNaN(ms) || Number.isNaN(otherMs) ? e.timestamp! < other : ms < otherMs);
      const after = (other: string | undefined, otherMs: number): boolean =>
        !other || (Number.isNaN(ms) || Number.isNaN(otherMs) ? e.timestamp! > other : ms > otherMs);
      if (before(s.startedAt, this.startMs)) {
        s.startedAt = e.timestamp;
        this.startMs = ms;
      }
      if (after(s.endedAt, this.endMs)) {
        s.endedAt = e.timestamp;
        this.endMs = ms;
      }
    }
    switch (e.kind) {
      case 'session_info':
        if (e.sessionId && !s.subagent && !s.parentSessionId) s.id = e.sessionId;
        if (e.cwd !== undefined && s.cwd === undefined) s.cwd = e.cwd;
        if (e.gitBranch !== undefined) s.gitBranch = e.gitBranch;
        if (e.title !== undefined) s.title = e.title;
        if (e.agentVersion) this.version(e.agentVersion);
        if (e.model) this.model(e.model);
        if (e.parentSessionId && !s.parentSessionId) s.parentSessionId = e.parentSessionId;
        if (e.subagent) s.subagent = { ...e.subagent, ...s.subagent };
        // A session (or a whole database read as one) with any usage event that carries tokens has recorded usage.
        if (e.usageRecorded !== undefined && !this.usageSeen) s.usageRecorded = e.usageRecorded;
        break;
      case 'message':
        if (e.role === 'user' && !e.injected) s.counts.userMessages++;
        if (e.role === 'assistant') s.counts.assistantMessages++;
        if (e.model) this.model(e.model);
        break;
      case 'tool_call':
        s.counts.toolCalls++;
        break;
      case 'tool_result':
        s.counts.toolResults++;
        break;
      case 'compaction':
        s.counts.compactions++;
        break;
      case 'unknown':
        s.counts.unknown++;
        break;
      case 'usage':
        // A usage event with no tokens carries only a recorded cost (Crush, whose files keep a dollar total
        // but no token counts; Roo condense costs): it says nothing about whether tokens were recorded.
        if (e.usage.input || e.usage.output || e.usage.cacheRead || e.usage.cacheWrite) {
          this.usageSeen = true;
          delete s.usageRecorded;
        }
        if (e.model) this.model(e.model);
        s.usage.input += e.usage.input;
        s.usage.output += e.usage.output;
        s.usage.cacheRead += e.usage.cacheRead;
        s.usage.cacheWrite += e.usage.cacheWrite;
        if (e.usage.reasoning !== undefined) s.usage.reasoning = (s.usage.reasoning ?? 0) + e.usage.reasoning;
        if (e.usage.cacheWrite1h !== undefined) s.usage.cacheWrite1h = (s.usage.cacheWrite1h ?? 0) + e.usage.cacheWrite1h;
        if (e.cost !== undefined) s.recordedCost = (s.recordedCost ?? 0) + e.cost;
        break;
    }
  }

  /** Record the agent version from a parser even when no event carried it. */
  version(v: string): void {
    if (!this.versions.has(v)) {
      this.versions.add(v);
      this.s.agentVersions.push(v);
    }
    this.s.agentVersion = v;
  }

  private model(m: string): void {
    if (!this.models.has(m)) {
      this.models.add(m);
      this.s.models.push(m);
    }
  }

  result(): Session {
    return structuredClone(this.s);
  }
}

/**
 * Read a whole session and return its summary. With `keepEvents` the events
 * are returned too (memory grows with the file; prefer `readEvents` for big
 * histories).
 */
export async function readSession(
  input: SessionRef | string,
  options: ReadOptions & { keepEvents?: boolean; maxRecords?: number } = {},
): Promise<{ session: Session; events?: SessionEvent[] }> {
  const ref = typeof input === 'string' ? await refForFile(input, options.agent) : input;
  const b = new SessionBuilder(ref);
  const events: SessionEvent[] | undefined = options.keepEvents ? [] : undefined;
  let records = 0;
  const onRecord = (r: RecordReport): void => {
    records++;
    if (r.agentVersion) b.version(r.agentVersion);
    options.onRecord?.(r);
  };
  for await (const e of readEvents(ref, { ...options, onRecord })) {
    b.add(e);
    events?.push(e);
    if (options.maxRecords !== undefined && records >= options.maxRecords) break;
  }
  return events ? { session: b.result(), events } : { session: b.result() };
}

/**
 * Summarise only the start of a session (default first 40 records): enough
 * for id, cwd, branch, version, start time, parent and first models, at a
 * small fixed cost per file. `endedAt` falls back to the file's mtime.
 */
export async function peekSession(input: SessionRef | string, options: ReadOptions & { records?: number } = {}): Promise<Session> {
  const ref = typeof input === 'string' ? await refForFile(input, options.agent) : input;
  const { session } = await readSession(ref, { ...options, maxRecords: options.records ?? 40 });
  session.endedAt = ref.modifiedAt;
  return session;
}
