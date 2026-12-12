import { findSessions, refForFile, type FindOptions } from './discover.js';
import { readEvents, type ReadOptions } from './read.js';
import { SCHEMA_VERSION, type AgentId, type RecordReport, type SessionEvent, type SessionRef, type UsageEvent } from './schema.js';
import { CallIndex } from './stats.js';
import { COMPRESSED_NOT_READ } from './adapters/codex-find.js';
import { HISTORY_NOT_READ } from './adapters/codex-history.js';
import { SQLITE_MISSING } from './sqlite.js';
import { defined, plural } from './util.js';

export interface VersionReport {
  /** Agent version, or "unknown" when the file never states one. */
  version: string;
  files: number;
  records: number;
  mapped: number;
  passthrough: number;
  unknown: number;
  invalid: number;
  /** Record types not recognised, with counts. */
  unknownTypes: Record<string, number>;
  /** Fields outside the catalogue, keyed "recordType field", with counts. */
  unknownFields: Record<string, number>;
}

export interface AgentReport {
  agent: AgentId;
  files: number;
  records: number;
  mapped: number;
  passthrough: number;
  unknown: number;
  invalid: number;
  /** Share of records recognised (mapped or passthrough), 0 to 1. */
  coverage: number;
  /** Share of records normalised into events (mapped), 0 to 1. */
  mappedShare: number;
  /** Tool results with no earlier call in the same file. */
  orphanToolResults: number;
  /** Tool calls with no result in the same file. */
  unansweredToolCalls: number;
  /** Sessions whose files hold no token counts (`usageRecorded: false`): their usage is unknown, not zero. Set when above 0. */
  sessionsWithoutUsage?: number;
  /** Lines that could not be parsed, with file and line (no content). */
  invalidLines: { file: string; line: number; reason: string; detail?: string }[];
  /**
   * SQLite stores this Node could not open because it has no node:sqlite
   * (Node before 22.13, below this package's floor). Not drift: their records were not checked, and
   * a note says so. Set when above 0.
   */
  storesNeedingSqlite?: number;
  /** Compressed files not read because this Node has no zstd decoder (Codex `.jsonl.zst` rollouts; Node before 22.15). Not drift; set when above 0. */
  compressedNotRead?: number;
  /**
   * Sessions that hold their earlier history by reference (Codex
   * `history_base`) where the referenced file could not be read whole: it
   * is missing, compressed, or shorter than the reference. They are read
   * with their own records only. Not drift; a note names the first reasons.
   * Set when above 0.
   */
  historyNotRead?: number;
  /**
   * Model calls whose `dedupeKey` was already seen in an earlier session of
   * this agent: copies made by resumed or forked sessions. Stats counts each
   * call once; these are the copies it skips.
   */
  copiedCalls: number;
  /** Sessions holding at least one such copy. */
  sessionsWithCopies: number;
  /**
   * Model calls recorded more than once inside one session file (not a
   * database of many sessions): the records of one message lay too far
   * apart to be read as one. Stats counts the first, whose token counts can
   * be lower than the last. Set when above 0.
   */
  repeatedInFile?: number;
  /** Plain-language notes about the agent's data (copies found, known limits). */
  notes: string[];
  versions: VersionReport[];
}

export interface DoctorReport {
  schemaVersion: typeof SCHEMA_VERSION;
  generatedAt: string;
  agents: AgentReport[];
  /** True when nothing was unknown and nothing invalid. */
  clean: boolean;
  /**
   * SQLite stores of every agent that this Node could not open (no
   * node:sqlite). `clean` can be true while this is above 0: nothing that
   * was read drifted, but these stores were not read at all.
   */
  storesNeedingSqlite: number;
  /** Compressed session files of every agent that were listed but not read. */
  compressedNotRead: number;
}

/**
 * Why `doctor --strict` should fail on this report, or undefined when it
 * passes. Strict means "everything was checked and recognised": drift fails
 * it, and so does a SQLite store this Node could not open. Without the
 * second rule, a scheduled drift check on a Node without node:sqlite would
 * stay green forever while reading none of the SQLite agents.
 */
export function strictFailure(report: DoctorReport): string | undefined {
  if (!report.clean) return 'drift found';
  const reasons: string[] = [];
  if (report.storesNeedingSqlite) {
    reasons.push(`${plural(report.storesNeedingSqlite, 'SQLite store')} not checked: node:sqlite needs Node 22.13 or later (this is Node ${process.versions.node})`);
  }
  if (report.compressedNotRead) reasons.push(`${plural(report.compressedNotRead, 'compressed file')} not read`);
  return reasons.length ? reasons.join('; ') : undefined;
}

const MAX_INVALID_EXAMPLES = 50;

function emptyVersion(version: string): VersionReport {
  return { version, files: 0, records: 0, mapped: 0, passthrough: 0, unknown: 0, invalid: 0, unknownTypes: {}, unknownFields: {} };
}

/**
 * Aggregates record reports into a drift report. Use it directly to run a
 * doctor over your own set of files, or call `runDoctor`.
 */
export class DoctorAggregator {
  private agents = new Map<AgentId, { report: AgentReport; versions: Map<string, VersionReport> }>();
  private fileReports: RecordReport[] = [];
  private fileVersions = new Set<string>();
  private calls = new Set<string>();
  private results = new Set<string>();
  private ref: SessionRef | undefined;
  /** Usage dedupeKeys per agent from earlier files, and this file's. */
  private keys = new Map<AgentId, CallIndex>();
  private fileKeys = new Set<string>();
  private fileCalls: Pick<UsageEvent, 'dedupeKey' | 'dedupeOwner' | 'lineage'>[] = [];
  private fileCopies = 0;
  private fileNoSqlite = false;
  private fileCompressed = false;
  /** The first reasons a referenced history could not be read (only Codex has such references). */
  private historyReasons: string[] = [];

  private agent(agent: AgentId) {
    let a = this.agents.get(agent);
    if (!a) {
      a = {
        report: {
          agent, files: 0, records: 0, mapped: 0, passthrough: 0, unknown: 0, invalid: 0, coverage: 0, mappedShare: 0,
          orphanToolResults: 0, unansweredToolCalls: 0, invalidLines: [], copiedCalls: 0, sessionsWithCopies: 0, notes: [], versions: [],
        },
        versions: new Map(),
      };
      this.agents.set(agent, a);
    }
    return a;
  }

  startFile(ref: SessionRef): void {
    this.ref = ref;
    this.fileReports = [];
    this.fileVersions = new Set();
    this.calls = new Set();
    this.results = new Set();
    this.fileKeys = new Set();
    this.fileCopies = 0;
    this.fileNoSqlite = false;
    this.fileCompressed = false;
    this.agent(ref.agent).report.files++;
  }

  onRecord = (r: RecordReport): void => {
    this.fileReports.push(r);
  };

  onEvent(e: SessionEvent): void {
    const a = this.ref && this.agent(this.ref.agent).report;
    if (!a) return;
    if (e.kind === 'session_info' && e.usageRecorded === false) a.sessionsWithoutUsage = (a.sessionsWithoutUsage ?? 0) + 1;
    // Provider-run web searches have no result record by design.
    if (e.kind === 'tool_call') {
      if (e.toolType !== 'web_search') this.calls.add(e.callId);
    }
    else if (e.kind === 'usage' && e.dedupeKey) {
      // A database read whole holds many sessions in one ref, so there this
      // file's own keys are other sessions' too. In a file of one session a
      // key seen twice is not a copy from an earlier session, and is said so.
      let seen = this.keys.get(this.ref!.agent);
      if (!seen) this.keys.set(this.ref!.agent, (seen = new CallIndex()));
      seen.link(e);
      if (seen.has(e)) this.fileCopies++;
      else if (this.fileKeys.has(e.dedupeKey)) {
        if (this.ref!.id === '*') this.fileCopies++;
        else a.repeatedInFile = (a.repeatedInFile ?? 0) + 1;
      } else {
        this.fileKeys.add(e.dedupeKey);
        this.fileCalls.push(defined({ dedupeKey: e.dedupeKey, dedupeOwner: e.dedupeOwner, lineage: e.lineage }));
      }
    } else if (e.kind === 'tool_result') {
      this.results.add(e.callId);
      if (e.orphan) a.orphanToolResults++;
    } else if (e.kind === 'unknown' && e.reason === 'read_error' && e.detail?.startsWith(SQLITE_MISSING)) {
      this.fileNoSqlite = true;
    } else if (e.kind === 'unknown' && e.reason === 'read_error' && e.detail?.startsWith(COMPRESSED_NOT_READ)) {
      this.fileCompressed = true;
    } else if (e.kind === 'unknown' && e.reason === 'read_error' && e.detail?.startsWith(HISTORY_NOT_READ)) {
      a.historyNotRead = (a.historyNotRead ?? 0) + 1;
      if (this.historyReasons.length < 3) this.historyReasons.push(e.detail.slice(HISTORY_NOT_READ.length + 2));
    } else if (e.kind === 'unknown' && (e.reason === 'invalid_json' || e.reason === 'line_too_long' || e.reason === 'read_error' || e.reason === 'not_an_object')) {
      if (a.invalidLines.length < MAX_INVALID_EXAMPLES) a.invalidLines.push(defined({ file: this.ref!.file, line: e.line, reason: e.reason, detail: e.reason === 'read_error' ? e.detail : undefined }));
    }
  }

  endFile(): void {
    const ref = this.ref;
    if (!ref) return;
    const a = this.agent(ref.agent);
    for (const id of this.calls) if (!this.results.has(id)) a.report.unansweredToolCalls++;
    let seen = this.keys.get(ref.agent);
    if (!seen) this.keys.set(ref.agent, (seen = new CallIndex()));
    for (const call of this.fileCalls) seen.add(call);
    this.fileCalls = [];
    if (this.fileCopies) {
      a.report.copiedCalls += this.fileCopies;
      a.report.sessionsWithCopies++;
    }
    this.fileKeys = new Set();
    if (this.fileNoSqlite || this.fileCompressed) {
      // Nothing in the store or file was read, so its one failure record is not drift.
      if (this.fileNoSqlite) a.report.storesNeedingSqlite = (a.report.storesNeedingSqlite ?? 0) + 1;
      else a.report.compressedNotRead = (a.report.compressedNotRead ?? 0) + 1;
      this.fileReports = [];
      this.ref = undefined;
      return;
    }
    // Records before the first version-bearing record belong to the file's first version.
    const first = this.fileReports.find((r) => r.agentVersion)?.agentVersion ?? 'unknown';
    for (const r of this.fileReports) {
      const version = r.agentVersion ?? first;
      let v = a.versions.get(version);
      if (!v) {
        v = emptyVersion(version);
        a.versions.set(version, v);
      }
      if (!this.fileVersions.has(version)) {
        this.fileVersions.add(version);
        v.files++;
      }
      v.records++;
      v[r.status]++;
      a.report.records++;
      a.report[r.status]++;
      if (r.status === 'unknown') v.unknownTypes[r.type] = (v.unknownTypes[r.type] ?? 0) + 1;
      for (const f of r.unknownFields) {
        const key = `${r.type} ${f}`;
        v.unknownFields[key] = (v.unknownFields[key] ?? 0) + 1;
      }
    }
    this.fileReports = [];
    this.ref = undefined;
  }

  result(): DoctorReport {
    const agents: AgentReport[] = [];
    let clean = true;
    let storesNeedingSqlite = 0;
    let compressedNotRead = 0;
    for (const { report, versions } of this.agents.values()) {
      report.versions = [...versions.values()].sort((x, y) => compareVersions(x.version, y.version));
      report.coverage = report.records ? (report.mapped + report.passthrough) / report.records : 1;
      report.mappedShare = report.records ? report.mapped / report.records : 1;
      if (report.unknown || report.invalid || report.versions.some((v) => Object.keys(v.unknownFields).length)) clean = false;
      report.notes = copyNotes(report);
      if (report.repeatedInFile) {
        report.notes.push(`${plural(report.repeatedInFile, 'model call')} recorded more than once inside one session file; stats counts the first record of each, whose token counts can be lower than the last`);
      }
      if (report.storesNeedingSqlite) {
        storesNeedingSqlite += report.storesNeedingSqlite;
        report.notes.push(`${plural(report.storesNeedingSqlite, 'SQLite store')} not checked: node:sqlite needs Node 22.13 or later (this is Node ${process.versions.node})`);
      }
      if (report.compressedNotRead) {
        compressedNotRead += report.compressedNotRead;
        report.notes.push(`${plural(report.compressedNotRead, 'compressed rollout')} (.jsonl.zst) not read: reading them needs zstd, Node 22.15 or later (23.8 or later on Node 23); this is Node ${process.versions.node}`);
      }
      if (report.historyNotRead) {
        const more = report.historyNotRead > this.historyReasons.length ? '; ...' : '';
        report.notes.push(`${plural(report.historyNotRead, 'session')} ${report.historyNotRead === 1 ? 'references' : 'reference'} earlier history that could not be read and ${report.historyNotRead === 1 ? 'is' : 'are'} read without it: ${this.historyReasons.join('; ')}${more}`);
      }
      agents.push(report);
    }
    agents.sort((x, y) => x.agent.localeCompare(y.agent));
    return { schemaVersion: SCHEMA_VERSION, generatedAt: new Date().toISOString(), agents, clean, storesNeedingSqlite, compressedNotRead };
  }
}

/** Why an agent's sessions hold copies of each other's model calls. */
const COPY_CAUSE: Partial<Record<AgentId, string>> = {
  'claude-code': 'resumed and forked sessions copy earlier messages',
  codex: 'forked sessions copy the parent session\'s records',
  opencode: 'forked sessions copy messages under new ids; copies are matched by content',
  kilo: 'forked sessions copy messages under new ids; copies are matched by content',
  openhands: 'a subagent\'s calls are also kept in its parent conversation\'s totals',
};

function copyNotes(r: AgentReport): string[] {
  if (!r.copiedCalls) return [];
  const cause = COPY_CAUSE[r.agent] ?? 'the same model call is stored in more than one session';
  const verb = r.copiedCalls === 1 ? 'repeats a call' : 'repeat calls';
  return [`${plural(r.copiedCalls, 'model call')} in ${plural(r.sessionsWithCopies, 'session')} ${verb} from earlier sessions (${cause}); stats counts each once`];
}

/** Numeric-aware version order; "unknown" sorts first. */
export function compareVersions(a: string, b: string): number {
  if (a === b) return 0;
  if (a === 'unknown') return -1;
  if (b === 'unknown') return 1;
  return a.localeCompare(b, 'en', { numeric: true });
}

export interface DoctorOptions extends FindOptions, Pick<ReadOptions, 'maxLineBytes'> {
  /** Check these files instead of discovering sessions. */
  files?: readonly string[];
  /** Called after each file, for progress output. */
  onFile?: (ref: SessionRef, index: number) => void;
}

/** Read every session (or the given files) and report what was not understood, per agent and version. Read-only. */
export async function runDoctor(options: DoctorOptions = {}): Promise<DoctorReport> {
  const agg = new DoctorAggregator();
  const refs: AsyncIterable<SessionRef> | Iterable<Promise<SessionRef>> = options.files
    ? options.files.map((f) => refForFile(f))
    : findSessions(options);
  let i = 0;
  for await (const ref of refs) {
    if (options.agents && !options.agents.includes(ref.agent)) continue;
    agg.startFile(ref);
    const readOpts: ReadOptions = { onRecord: agg.onRecord };
    if (options.maxLineBytes !== undefined) readOpts.maxLineBytes = options.maxLineBytes;
    for await (const e of readEvents(ref, readOpts)) agg.onEvent(e);
    agg.endFile();
    options.onFile?.(ref, i++);
  }
  return agg.result();
}
