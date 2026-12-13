#!/usr/bin/env node
import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { runDoctor, strictFailure, type DoctorReport } from './doctor.js';
import { findSessions, refForFile, type FindOptions } from './discover.js';
import { peekSession, readEvents, SessionBuilder } from './read.js';
import { rewriteReportPaths, type PathMode } from './redact.js';
import { AGENTS, type AgentId, type SessionEvent, type SessionRef } from './schema.js';
import { UNPRICED_MODELS, findPrice } from './pricing.js';
import { collectUsage, type CollectUsageOptions } from './usage.js';
import { plural } from './util.js';
import { quietSqliteWarning } from './warnings.js';

const HELP = `agent-session-trail: read coding agents' session histories

Usage:
  agent-session-trail list [--agent <a[,a...]>] [--limit <n>] [--subagents] [--no-peek] [--json]
  agent-session-trail show <id|path> [--json | --ndjson] [--full] [--meta] [--utc]
  agent-session-trail stats [--agent <a[,a...]>] [--since YYYY-MM-DD] [--until YYYY-MM-DD] [--utc] [--json | --csv]
                       [--no-cache] [--workers <n>]
  agent-session-trail doctor [--agent <a[,a...]>] [--file <path>]... [--json] [--strict] [--redact]

Agents: ${AGENTS.join(', ')}.
Each agent's sessions are read from its default folder or the variable the
agent itself honours (CLAUDE_CONFIG_DIR, CODEX_HOME, GEMINI_CLI_HOME,
QWEN_HOME, XDG_DATA_HOME and OPENCODE_DB or KILO_DB, CLINE_DIR, COPILOT_HOME,
CONTINUE_GLOBAL_DIR, GOOSE_PATH_ROOT, KIMI_CODE_HOME, KIMI_SHARE_DIR,
CRUSH_GLOBAL_DATA, CRUSH_DATA_DIR, PI_CODING_AGENT_DIR, PI_CODING_AGENT_SESSION_DIR,
OPENHANDS_CONVERSATIONS_DIR, OPENHANDS_PERSISTENCE_DIR, VIBE_HOME and
VIBE_SESSION_LOGGING__SAVE_DIR; Cursor: its user folder under XDG_CONFIG_HOME or
APPDATA, and ~/.cursor). Mistral Vibe's session folder is also read from
session_logging.save_dir in its config.toml. Task folders of Cline, Roo Code and
the legacy Kilo Code extension are read from every VS Code-family editor's
storage and from a storage folder set in its user settings. History is never
changed; the only file of its own written is the stats cache
(AGENT_SESSION_TRAIL_CACHE_DIR overrides where). A SQLite store in WAL mode is read
through its -wal and -shm files when they exist, as any SQLite reader does;
when neither exists none is created (Node 22.15 or later).

  list     Sessions, newest first. Without --no-peek the first records of each
           listed session are read for its folder and title.
  show     One session as text, as one JSON document (--json) or as one event
           per line (--ndjson). --meta includes bookkeeping records.
           --utc prints the text header and event times in UTC.
  stats    Tokens and dollar cost per day, agent and model; model calls
           repeated across files are counted once. Unchanged sessions come
           from a cache, changed ones are read in parallel.
  doctor   Every record type and field the adapters did not recognise, per
           agent version. --strict exits 1 when anything is unknown or a
           SQLite store could not be checked on this Node. --redact replaces
           every path with the agent and a short hash, for pasting into an
           issue.
`;

interface Args {
  cmd: string | undefined;
  positional: string[];
  flags: Map<string, string[]>;
}

const BOOLEAN = new Set(['json', 'csv', 'ndjson', 'full', 'meta', 'utc', 'strict', 'redact', 'subagents', 'no-peek', 'no-cache', 'help', 'version']);

/**
 * The options each command takes, and how many positional arguments. A
 * misspelt option used to be accepted silently, and a value-taking one
 * swallowed the next argument (`list --limt 3` printed the default 30 rows),
 * so the user got a different answer from the one asked for with no sign of
 * it. Anything not listed here is now an error.
 */
const COMMANDS: Record<string, { flags: readonly string[]; positional: number }> = {
  list: { flags: ['agent', 'limit', 'subagents', 'no-peek', 'json'], positional: 0 },
  show: { flags: ['json', 'ndjson', 'full', 'meta', 'utc'], positional: 1 },
  stats: { flags: ['agent', 'since', 'until', 'utc', 'json', 'csv', 'no-cache', 'workers'], positional: 0 },
  doctor: { flags: ['agent', 'file', 'json', 'strict', 'redact'], positional: 0 },
};
const GLOBAL_FLAGS = ['help', 'version'];

function parseArgs(argv: string[]): Args {
  const positional: string[] = [];
  const flags = new Map<string, string[]>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '-h') flags.set('help', ['']);
    else if (a.startsWith('--')) {
      let name = a.slice(2);
      let value: string | undefined;
      const eq = name.indexOf('=');
      if (eq >= 0) {
        value = name.slice(eq + 1);
        name = name.slice(0, eq);
        // `--json=false` would otherwise turn JSON on: a switch takes no value.
        if (BOOLEAN.has(name)) fail(`--${name} takes no value`);
      } else if (!BOOLEAN.has(name)) {
        // `--agent --json` means the value was forgotten, not that the agent is "--json".
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('--')) value = argv[++i];
      }
      if (!BOOLEAN.has(name) && value === undefined) fail(`--${name} needs a value`);
      const list = flags.get(name) ?? [];
      list.push(value ?? '');
      flags.set(name, list);
    } else if (a.length > 1 && a.startsWith('-')) fail(`unknown option ${a}`);
    else positional.push(a);
  }
  return { cmd: positional.shift(), positional, flags };
}

/** Fail on options the command does not take and on extra arguments. */
function checkArgs(a: Args, cmd: string): void {
  const spec = COMMANDS[cmd]!;
  for (const name of a.flags.keys()) {
    if (!spec.flags.includes(name) && !GLOBAL_FLAGS.includes(name)) fail(`${cmd} has no option --${name} (see --help)`);
  }
  if (a.positional.length > spec.positional) fail(`unexpected argument "${a.positional[spec.positional]}" for ${cmd}`);
}

/**
 * Terminal control characters made visible. Session files hold tool output
 * full of ANSI codes, and anything an agent read (a web page, a file in a
 * cloned repository) can carry escape sequences that set the window title,
 * clear the screen, or write to the clipboard (OSC 52). Printed raw, `list`
 * and `show` would let a session file drive the terminal of whoever reads
 * it. Every C0 control except newline and tab, DEL, and every C1 control
 * (U+0080 to U+009F, which some terminals treat as 8-bit escapes) is written
 * as a `\u` escape instead. Applied to all standard output, JSON included:
 * JSON.stringify already escapes C0 but passes C1 through, and the `\u`
 * form is valid JSON for the same character.
 *
 * The same goes for the Unicode characters that change the direction text
 * is laid out in, without being visible themselves: the embeddings and
 * overrides U+202A to U+202E, the isolates U+2066 to U+2069, and the marks
 * U+200E, U+200F and U+061C. A title or a file name holding one can make a
 * printed line read in another order than its characters are in (a path
 * shown as ending in `.txt` that ends in `.exe`, a field that seems to
 * belong to the next column), which is the "Trojan Source" trick applied to
 * a terminal. The line and paragraph separators U+2028 and U+2029 are
 * escaped with them: some terminals break the line there, and one line per
 * row is what the tables and the one-line fields promise. Text in a
 * right-to-left script needs none of these characters to display correctly.
 */
function escapeControls(s: string): string {
  return s.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

function fail(message: string): never {
  process.stderr.write(escapeControls(`agent-session-trail: ${message}`) + '\n');
  process.exit(2);
}

const has = (a: Args, f: string): boolean => a.flags.has(f);
const flag = (a: Args, f: string): string | undefined => a.flags.get(f)?.at(-1);

function agentsOf(a: Args): AgentId[] | undefined {
  const v = a.flags.get('agent');
  if (!v) return undefined;
  const names: string[] = [];
  for (const value of v) {
    for (const part of value.split(',')) {
      const name = part.trim();
      if (!name) fail(`empty agent name in --agent "${value}"`);
      if (!AGENTS.includes(name as AgentId)) fail(`unknown agent "${name}" (use ${AGENTS.join(' or ')})`);
      if (!names.includes(name)) names.push(name);
    }
  }
  return names as AgentId[];
}

function findOptions(a: Args): FindOptions {
  const agents = agentsOf(a);
  return agents ? { agents } : {};
}

const out = (s: string): void => {
  process.stdout.write(escapeControls(s) + '\n');
};
const n = (x: number): string => x.toLocaleString('en-US');

function formatTime(iso: string | undefined, utc = false): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  if (utc) return d.toISOString().slice(0, 16).replace('T', ' ');
  const p = (x: number) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** Size for `list`. Session folders (Cline, Roo, legacy Kilo task folders) have no size of their own: "-". */
function size(ref: SessionRef): string {
  const bytes = ref.size;
  if (bytes === 0 && statSync(ref.file, { throwIfNoEntry: false })?.isDirectory()) return '-';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
}

function table(input: string[][], right: Set<number> = new Set()): string {
  // Every cell is one line: a model name or folder with a newline in it
  // would otherwise start a forged row.
  const rows = input.map((r) => r.map(field));
  const widths: number[] = [];
  for (const r of rows) r.forEach((c, i) => (widths[i] = Math.max(widths[i] ?? 0, c.length)));
  return rows
    .map((r) => r.map((c, i) => (right.has(i) ? c.padStart(widths[i]!) : c.padEnd(widths[i]!))).join('  ').trimEnd())
    .join('\n');
}

/**
 * A value printed on one line of a table or header: newlines and tabs are
 * escaped too (`out` keeps them), so a Cursor conversation id with a newline
 * in it, or a folder or title someone named with one, cannot start a line
 * that looks like the next row or field.
 */
const field = (s: string): string => s.replace(/[\n\t]/g, (c) => (c === '\n' ? '\\n' : '\\t'));

const oneLine = (s: string, max: number): string => {
  const flat = s.replace(/\s+/g, ' ').trim();
  return flat.length > max ? flat.slice(0, max - 1) + '…' : flat;
};

async function cmdList(a: Args): Promise<void> {
  const refs: SessionRef[] = [];
  const includeSub = has(a, 'subagents');
  let hidden = 0;
  for await (const r of findSessions(findOptions(a))) {
    if (r.parentSessionId && !includeSub) hidden++;
    else refs.push(r);
  }
  refs.sort((x, y) => y.modifiedAt.localeCompare(x.modifiedAt));
  // A whole number only: `--limit=` (empty, which Number() reads as 0, "all")
  // and `--limit 1.5` used to be accepted.
  const limitArg = flag(a, 'limit') ?? '30';
  if (!/^\d+$/.test(limitArg)) fail('--limit needs a whole number (0 for all)');
  const limit = Number(limitArg);
  const shown = limit === 0 ? refs : refs.slice(0, limit);
  const peek = !has(a, 'no-peek');
  const rows = [];
  for (const r of shown) {
    const s = peek ? await peekSession(r) : undefined;
    rows.push({ ref: r, cwd: s?.cwd, title: s?.title, agentVersion: s?.agentVersion, startedAt: s?.startedAt, models: s?.models });
  }
  if (has(a, 'json')) {
    out(JSON.stringify({ total: refs.length, hiddenSubagents: hidden, sessions: rows }, null, 2));
    return;
  }
  const lines = [['Modified', 'Agent', 'Id', 'Size', ...(peek ? ['Folder', 'Title'] : [])]];
  for (const r of rows) {
    lines.push([formatTime(r.ref.modifiedAt), r.ref.agent, field(r.ref.id), size(r.ref), ...(peek ? [field(r.cwd ?? ''), oneLine(r.title ?? '', 50)] : [])]);
  }
  out(table(lines, new Set([3])));
  const more = refs.length - shown.length;
  const notes = [plural(refs.length, 'session')];
  if (more > 0) notes.push(`${n(more)} not shown (--limit 0 for all)`);
  if (hidden) notes.push(`${plural(hidden, 'subagent transcript')} hidden (--subagents)`);
  out('\n' + notes.join(', '));
}

async function resolveRef(arg: string): Promise<SessionRef> {
  if (existsSync(arg)) return refForFile(arg);
  // `<database>#<sessionId>` names one session in a multi-session store (OpenCode, Kilo).
  const hash = arg.lastIndexOf('#');
  if (hash > 0 && existsSync(arg.slice(0, hash))) return refForFile(arg);
  // The same id can name more than one session: a Cline task migrated into
  // the SDK store keeps its id, and an archived Codex rollout can sit next to
  // its live copy. Opening the first one found would show one of them with
  // no sign that another exists, so every exact match is collected and more
  // than one is an error that lists them.
  const exact: SessionRef[] = [];
  const prefixed: SessionRef[] = [];
  // OpenHands names a conversation's folder by its id as 32 hex digits, which
  // is the session id here, but its CLI also prints the id with dashes (the
  // `--resume` hint, openhands_cli/entrypoint.py): both forms find it.
  const hex = arg.replaceAll('-', '').toLowerCase();
  for await (const r of findSessions({ includeSubagents: true })) {
    if (r.id === arg || (r.agent === 'openhands' && /^[0-9a-f]{32}$/.test(hex) && r.id === hex)) exact.push(r);
    else if (r.id.startsWith(arg)) prefixed.push(r);
  }
  if (exact.length === 1) return exact[0]!;
  if (exact.length > 1) {
    const where = exact.map((r) => `  ${r.agent}  ${r.file}`).join('\n');
    fail(`"${arg}" is the id of ${exact.length} sessions; give the path of the one to show (for a database, <path>#${arg}):\n${where}`);
  }
  if (prefixed.length === 1) return prefixed[0]!;
  if (prefixed.length === 0) fail(`no session matches "${arg}"`);
  fail(`"${arg}" matches ${prefixed.length} sessions; give more of the id`);
}

function describe(e: SessionEvent, full: boolean): string | undefined {
  const max = full ? Infinity : 160;
  const t = (s: string) => (full ? s : oneLine(s, max));
  switch (e.kind) {
    case 'session_info': {
      const parts = Object.entries(e)
        .filter(([k]) => !['kind', 'line', 'timestamp', 'recordId', 'sidechain'].includes(k))
        .map(([k, v]) => `${k}=${field(typeof v === 'object' ? JSON.stringify(v) : String(v))}`);
      return `session  ${parts.join(' ')}`;
    }
    case 'message':
      return `${e.role}${e.injected ? ' (injected)' : ''}${e.attachments ? ` [${e.attachments.length} attachment(s)]` : ''}: ${t(e.text)}`;
    case 'reasoning':
      return `reasoning${e.encrypted ? ' (encrypted)' : ''}: ${t(e.text)}`;
    case 'tool_call':
      return `tool call ${field(e.name)} ${field(e.callId)}: ${t(typeof e.input === 'string' ? e.input : JSON.stringify(e.input) ?? '')}`;
    case 'tool_result':
      return `tool result ${field(e.name ?? '?')} ${field(e.callId)}${e.isError ? ' (error)' : ''}: ${t(e.output)}`;
    case 'usage': {
      const u = e.usage;
      // A cost-only event (Crush records a dollar total but no token counts): zeros would read as a free call.
      if (e.cost !== undefined && !u.input && !u.output && !u.cacheRead && !u.cacheWrite) {
        return `usage ${field(e.model ?? '')}: recorded cost $${e.cost.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 4 })}, no token counts`;
      }
      return `usage ${field(e.model ?? '')}: in ${n(u.input)}, out ${n(u.output)}, cache read ${n(u.cacheRead)}, cache write ${n(u.cacheWrite)}`;
    }
    case 'compaction':
      return `compaction${e.trigger ? ` (${field(e.trigger)})` : ''}${e.preTokens ? ` at ${n(e.preTokens)} tokens` : ''}${e.summary ? `: ${t(e.summary)}` : ''}`;
    case 'turn':
      return `turn ${e.phase}${e.durationMs !== undefined ? ` after ${(e.durationMs / 1000).toFixed(1)} s` : ''}${e.reason ? ` (${field(e.reason)})` : ''}`;
    case 'agent_error':
      return `error${e.code ? ` ${field(e.code)}` : ''}: ${t(e.message)}`;
    case 'meta':
      return undefined;
    case 'unknown':
      return `unknown ${e.reason}${e.type ? ` ${field(e.type)}` : ''}${e.detail ? `: ${field(e.detail)}` : ''}`;
  }
}

async function cmdShow(a: Args): Promise<void> {
  const arg = a.positional[0];
  if (!arg) fail('show needs a session id or path');
  const ref = await resolveRef(arg);
  const b = new SessionBuilder(ref);
  const onRecord = (r: { agentVersion?: string }) => r.agentVersion && b.version(r.agentVersion);
  if (has(a, 'ndjson')) {
    for await (const e of readEvents(ref, { onRecord })) out(JSON.stringify(e));
    return;
  }
  if (has(a, 'json')) {
    const events: SessionEvent[] = [];
    for await (const e of readEvents(ref, { onRecord })) {
      b.add(e);
      events.push(e);
    }
    out(JSON.stringify({ session: b.result(), events }, null, 2));
    return;
  }
  const full = has(a, 'full');
  const meta = has(a, 'meta');
  const utc = has(a, 'utc');
  const lines: string[] = [];
  for await (const e of readEvents(ref, { onRecord })) {
    b.add(e);
    const d = e.kind === 'meta' && meta ? `meta ${field(e.type)}` : describe(e, full);
    if (d !== undefined) lines.push(`${formatTime(e.timestamp, utc).slice(11) || '     '}  ${d}`);
  }
  const s = b.result();
  out(`${s.agent} session ${field(s.id)}`);
  out(`File: ${field(s.file)}`);
  if (s.title) out(`Title: ${field(s.title)}`);
  if (s.cwd) out(`Folder: ${field(s.cwd)}${s.gitBranch ? ` (branch ${field(s.gitBranch)})` : ''}`);
  if (s.parentSessionId) out(`Parent session: ${field(s.parentSessionId)}${s.subagent?.type ? ` (${field(s.subagent.type)})` : ''}`);
  out(`Time: ${formatTime(s.startedAt, utc)} to ${formatTime(s.endedAt, utc)}${utc ? ' (UTC)' : ''}`);
  if (s.agentVersions.length) out(`Agent version: ${s.agentVersions.map(field).join(', ')}`);
  if (s.models.length) out(`Models: ${s.models.map(field).join(', ')}`);
  const c = s.counts;
  out(`Events: ${n(c.events)} (${plural(c.userMessages, 'typed user message')}, ${plural(c.assistantMessages, 'assistant message')}, ${plural(c.toolCalls, 'tool call')}, ${plural(c.compactions, 'compaction')}, ${n(c.unknown)} unknown)`);
  if (s.usageRecorded === false) out('Tokens: not recorded in the files (unknown, not zero)');
  else out(`Tokens: in ${n(s.usage.input)}, out ${n(s.usage.output)}, cache read ${n(s.usage.cacheRead)}, cache write ${n(s.usage.cacheWrite)}`);
  out('');
  for (const l of lines) out(l);
}

/** The Model column of a stats row: the model, with the speed in brackets on rows of calls not served at the standard one. */
const modelLabel = (r: { model: string; speed?: string }): string => (r.speed !== undefined ? `${r.model} (${r.speed})` : r.model);

/**
 * One CSV line (RFC 4180 quoting). Text fields stay on one physical line,
 * like the table format. Model names and speeds come from session files,
 * which anyone can write: a text cell starting with =, +, -, @, tab or
 * carriage return is prefixed with an apostrophe so a spreadsheet shows it
 * as text instead of running it as a formula (OWASP, "CSV Injection").
 * Numbers are written as they are.
 */
function csvRow(values: (string | number)[]): string {
  return values.map((value) => {
    let text = field(String(value));
    if (typeof value === 'string' && /^[=+\-@\t\r]/.test(text)) text = "'" + text;
    return /[",]/.test(text) ? '"' + text.replaceAll('"', '""') + '"' : text;
  }).join(',');
}

async function cmdStats(a: Args): Promise<void> {
  const csv = has(a, 'csv');
  if (csv && has(a, 'json')) fail('--csv and --json cannot be used together');
  const opts: CollectUsageOptions = { ...findOptions(a), utc: has(a, 'utc'), cache: !has(a, 'no-cache') };
  const since = flag(a, 'since');
  const until = flag(a, 'until');
  for (const [name, v] of [['since', since], ['until', until]] as const) if (v !== undefined && !isDay(v)) fail(`--${name} needs a real date as YYYY-MM-DD, got "${v}"`);
  if (since) opts.since = since;
  if (until) opts.until = until;
  const workers = flag(a, 'workers');
  if (workers !== undefined) {
    if (!/^\d+$/.test(workers)) fail('--workers needs a number');
    opts.workers = Number(workers);
  }
  // Files untouched since before --since cannot hold newer usage.
  if (since) opts.modifiedSince = new Date(new Date(since + 'T00:00:00').getTime() - 24 * 3600 * 1000);
  if (process.stderr.isTTY) opts.onProgress = (done, total) => done % 50 === 0 && process.stderr.write(`\rread ${done} of ${total} sessions`);
  const report = await collectUsage(opts);
  if (process.stderr.isTTY) process.stderr.write('\r\x1b[K');
  const rows = report.rows;
  const total = { calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, recordedCost: 0, unpricedCalls: 0 };
  const unpriced = new Map<string, { model: string; calls: number; speed?: string }>();
  for (const r of rows) {
    total.calls += r.calls;
    total.input += r.usage.input;
    total.output += r.usage.output;
    total.cacheRead += r.usage.cacheRead;
    total.cacheWrite += r.usage.cacheWrite;
    total.cost += r.cost;
    total.recordedCost += r.recordedCost;
    total.unpricedCalls += r.unpricedCalls;
    const key = `${r.agent} ${modelLabel(r)}`;
    if (r.unpricedCalls) unpriced.set(key, { model: r.model, calls: (unpriced.get(key)?.calls ?? 0) + r.unpricedCalls, ...(r.speed !== undefined ? { speed: r.speed } : {}) });
  }
  if (has(a, 'json')) {
    out(JSON.stringify({
      duplicatesSkipped: report.duplicates,
      sessions: report.sessions,
      sessionsRead: report.read,
      sessionsUnreadable: report.unreadable - report.unreadableStores,
      storesUnreadable: report.unreadableStores,
      unreadableNeedingSqlite: report.unreadableNeedingSqlite,
      unreadableNeedingZstd: report.unreadableNeedingZstd,
      undatedCallsOutsideWindow: report.undatedOutsideWindow,
      prices: report.prices,
      total,
      rows,
    }, null, 2));
    return;
  }
  const usd = (x: number): string => `$${x.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  if (csv) {
    out('date,agent,model,speed,calls,input,output,cache_read,cache_write,cost,recorded_cost,unpriced_calls');
    for (const r of rows) {
      out(csvRow([r.date, r.agent, r.model, r.speed ?? '', r.calls, r.usage.input, r.usage.output,
        r.usage.cacheRead, r.usage.cacheWrite, r.calls === r.unpricedCalls ? '' : r.cost,
        r.recordedCost, r.unpricedCalls]));
    }
  } else {
    const lines = [['Date', 'Agent', 'Model', 'Calls', 'Input', 'Output', 'Cache read', 'Cache write', 'Cost']];
    for (const r of rows) {
      lines.push([r.date, r.agent, modelLabel(r), n(r.calls), n(r.usage.input), n(r.usage.output), n(r.usage.cacheRead), n(r.usage.cacheWrite), r.calls === r.unpricedCalls ? '' : usd(r.cost)]);
    }
    lines.push(['Total', '', '', n(total.calls), n(total.input), n(total.output), n(total.cacheRead), n(total.cacheWrite), usd(total.cost)]);
    out(table(lines, new Set([3, 4, 5, 6, 7, 8])));
  }
  const notes: string[] = [];
  if (report.unreadable) {
    // Without this line a locked database, or every SQLite store on an older Node, would just be absent from the totals.
    const needs = [
      ...(report.unreadableNeedingSqlite ? [`${n(report.unreadableNeedingSqlite)} need node:sqlite, Node 22.13 or later`] : []),
      ...(report.unreadableNeedingZstd ? [`${n(report.unreadableNeedingZstd)} need zstd, Node 22.15 or later (23.8 or later on Node 23)`] : []),
    ];
    const sqlite = needs.length ? ` (${needs.join('; ')})` : '';
    // A store discovery could not open is one entry however many sessions it holds, so it is named as a store.
    const what = [
      ...(report.unreadable > report.unreadableStores ? [plural(report.unreadable - report.unreadableStores, 'session')] : []),
      ...(report.unreadableStores ? [plural(report.unreadableStores, 'session store')] : []),
    ].join(' and ');
    notes.push(`${what} not read in full${sqlite}; what was not read is missing from these totals`);
  }
  if (report.undatedOutsideWindow) notes.push(`${plural(report.undatedOutsideWindow, 'model call')} that cannot be dated to one day left out: a date window was asked for and they cannot be placed in one`);
  if (report.duplicates) notes.push(`${plural(report.duplicates, 'repeated model call')} counted once`);
  const recorded = total.recordedCost ? `; ${usd(total.recordedCost)} as recorded by the agents` : '';
  notes.push(`Prices: ${report.prices.name} at ${report.prices.commit.slice(0, 10)} (${report.prices.date})${recorded}`);
  if (unpriced.size) {
    notes.push('Not priced:');
    for (const [key, { model, calls, speed }] of unpriced) {
      // A model that has a price but none for the speed the call ran at is not billed at the standard rate.
      const why = UNPRICED_MODELS[model]?.reason
        ?? (model === 'unknown' ? 'no model recorded'
          : !findPrice(model) ? 'model not in the price table'
          : speed !== undefined ? `served at speed "${field(speed)}", for which the price table has no rate for this model`
          : 'model not in the price table');
      notes.push(`  ${field(key)} (${plural(calls, 'call')}): ${why}`);
    }
  }
  if (csv) process.stderr.write(escapeControls(notes.join('\n')) + '\n');
  else out('\n' + notes.join('\n'));
}

function printDoctor(r: DoctorReport): void {
  const pct = (x: number) => `${(x * 100).toFixed(2)}%`;
  for (const a of r.agents) {
    out(`${a.agent}: ${plural(a.files, 'file')}, ${plural(a.records, 'record')}`);
    out(`  recognised ${pct(a.coverage)} (mapped ${n(a.mapped)}, passthrough ${n(a.passthrough)}), unknown ${n(a.unknown)}, invalid ${n(a.invalid)}`);
    out(`  tool results without a call ${n(a.orphanToolResults)}, tool calls without a result ${n(a.unansweredToolCalls)}`);
    if (a.sessionsWithoutUsage) out(`  sessions with no token counts on disk ${n(a.sessionsWithoutUsage)} (their usage is unknown, not zero)`);
    for (const v of a.versions) {
      const types = Object.entries(v.unknownTypes).sort((x, y) => y[1] - x[1]);
      const fields = Object.entries(v.unknownFields).sort((x, y) => y[1] - x[1]);
      if (!types.length && !fields.length && !v.invalid) continue;
      out(`  ${field(v.version)}: ${plural(v.records, 'record')} in ${plural(v.files, 'file')}`);
      for (const [t, c] of types) out(`    unknown type   ${field(t)} (${n(c)})`);
      for (const [f, c] of fields) out(`    unknown field  ${field(f)} (${n(c)})`);
      if (v.invalid) out(`    invalid lines  ${n(v.invalid)}`);
    }
    for (const l of a.invalidLines.slice(0, 10)) out(`  invalid: ${l.reason} at ${field(l.file)}:${l.line}${l.detail ? ` (${field(l.detail)})` : ''}`);
    for (const note of a.notes) out(`  note: ${note}`);
    out('');
  }
  const notRead = [
    ...(r.storesNeedingSqlite ? [`${plural(r.storesNeedingSqlite, 'SQLite store')} not checked`] : []),
    ...(r.compressedNotRead ? [`${plural(r.compressedNotRead, 'compressed file')} not read`] : []),
  ];
  const historyNotRead = r.agents.reduce((sum, a) => sum + (a.historyNotRead ?? 0), 0);
  if (historyNotRead) notRead.push(`${plural(historyNotRead, 'session')} read without the earlier history ${historyNotRead === 1 ? 'it references' : 'they reference'}`);
  if (!r.clean) out('Drift found: see unknown types and fields above.');
  else if (notRead.length) out(`Clean in what was read; ${notRead.join(', ')} (see the notes above).`);
  else out('Clean: every record and field recognised.');
}

async function cmdDoctor(a: Args): Promise<void> {
  const files = a.flags.get('file');
  const agents = agentsOf(a);
  const opts: Parameters<typeof runDoctor>[0] = {};
  if (files) opts.files = files;
  if (agents) opts.agents = agents;
  if (process.stderr.isTTY) opts.onFile = (_ref, i) => i % 50 === 0 && process.stderr.write(`\rread ${i} files`);
  const raw = await runDoctor(opts);
  if (process.stderr.isTTY) process.stderr.write('\r\x1b[K');
  // Text is read by the person who ran it: home shortened to ~. JSON is read
  // by programs that may open the paths: full paths. --redact hides every
  // path in both (see redact.ts).
  const json = has(a, 'json');
  const mode: PathMode = has(a, 'redact') ? 'redact' : json ? 'full' : 'home';
  const report = rewriteReportPaths(raw, mode, homedir());
  if (json) out(JSON.stringify(report, null, 2));
  else printDoctor(report);
  const failure = has(a, 'strict') ? strictFailure(raw) : undefined;
  if (failure) {
    if (raw.clean) process.stderr.write(`agent-session-trail: --strict: ${failure}\n`);
    process.exitCode = 1;
  }
}

/** A real calendar day as YYYY-MM-DD (2026-02-30 and 2026-13-45 are refused). */
function isDay(v: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

async function main(): Promise<void> {
  quietSqliteWarning();
  process.stdout.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EPIPE') process.exit(0);
    throw err;
  });
  const a = parseArgs(process.argv.slice(2));
  if (has(a, 'version')) {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
    out(pkg.version);
    return;
  }
  if (has(a, 'help') || !a.cmd || a.cmd === 'help') {
    out(HELP);
    return;
  }
  if (COMMANDS[a.cmd]) checkArgs(a, a.cmd);
  switch (a.cmd) {
    case 'list':
      return cmdList(a);
    case 'show':
      return cmdShow(a);
    case 'stats':
      return cmdStats(a);
    case 'doctor':
      return cmdDoctor(a);
    default:
      fail(`unknown command "${a.cmd}"\n\n${HELP}`);
  }
}

main().catch((err: unknown) => {
  process.stderr.write(escapeControls(`agent-session-trail: ${err instanceof Error ? err.stack ?? err.message : String(err)}`) + '\n');
  process.exit(1);
});
