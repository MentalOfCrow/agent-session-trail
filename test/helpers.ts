import { readdir, utimes } from 'node:fs/promises';
import { join, normalize } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { readEvents, type ReadOptions } from '../src/read.js';
import type { RecordReport, SessionEvent, SessionRef } from '../src/schema.js';
import { sqliteAvailable } from '../src/sqlite.js';
import { zstdAvailable } from '../src/lines.js';

/** Whether this Node has node:sqlite (22.13 and later). */
export const HAS_SQLITE = await sqliteAvailable();
/**
 * A test that builds or reads a SQLite store. On Node without node:sqlite
 * (Node before 22.13, which CI runs as 22.12.0) it is skipped with the reason, and
 * robustness.test.ts checks instead that such stores become unknown events.
 */
export const sqliteTest = (name: string, fn: () => Promise<void>): void => {
  if (HAS_SQLITE) test(name, fn);
  else test(name, { skip: 'node:sqlite needs Node 22.13 or later' }, fn);
};

/** Whether this Node has a zstd decoder (22.15 and later, 23.8 and later). CI runs 22.12.0 and 22.13.0 without one. */
export const HAS_ZSTD = zstdAvailable();
/** A test that reads a compressed (`.zst`) file. On Node without zstd it is skipped with the reason, and codex-zstd.test.ts checks the fallback instead. */
export const zstdTest = (name: string, fn: () => Promise<void>): void => {
  if (HAS_ZSTD) test(name, fn);
  else test(name, { skip: 'zstd needs Node 22.15 or later' }, fn);
};
/** As zstdTest, for the behaviour of a Node without zstd. */
export const noZstdTest = (name: string, fn: () => Promise<void>): void => {
  if (!HAS_ZSTD) test(name, fn);
  else test(name, { skip: 'this Node has zstd' }, fn);
};

/** Tests run from .test-build/test/, fixtures stay in test/fixtures/. */
export const FIXTURES = fileURLToPath(new URL('../../test/fixtures/', import.meta.url));
export const CLAUDE_DIR = FIXTURES + 'claude';
export const CODEX_HOME = FIXTURES + 'codex';
export const CLAUDE_MAIN = CLAUDE_DIR + '/projects/-work-demo/11111111-1111-4111-8111-111111111111.jsonl';
export const CLAUDE_OLD = CLAUDE_DIR + '/projects/-work-demo/22222222-2222-4222-8222-222222222222.jsonl';
export const CLAUDE_SUB = CLAUDE_DIR + '/projects/-work-demo/11111111-1111-4111-8111-111111111111/subagents/agent-a0001.jsonl';
export const CODEX_MAIN = CODEX_HOME + '/sessions/2026/11/20/rollout-2026-11-20T11-00-00-33333333-3333-4333-8333-333333333333.jsonl';
export const CODEX_SUB = CODEX_HOME + '/sessions/2026/11/20/rollout-2026-11-20T11-00-05-55555555-5555-4555-8555-555555555555.jsonl';
export const CODEX_LEGACY = CODEX_HOME + '/sessions/2025/06/01/rollout-2025-06-01T09-00-00-44444444-4444-4444-8444-444444444444.jsonl';
export const CODEX_MID = CODEX_HOME + '/sessions/2025/08/15/rollout-2025-08-15T14-00-00-66666666-6666-4666-8666-666666666666.jsonl';
export const CLAUDE_DRIFT = FIXTURES + 'drift/claude-drift.jsonl';
export const CODEX_DRIFT = FIXTURES + 'drift/codex-drift.jsonl';
export const CLAUDE_TYPE_DRIFT = FIXTURES + 'drift/claude-type-drift.jsonl';
export const CODEX_TYPE_DRIFT = FIXTURES + 'drift/codex-type-drift.jsonl';
/** CODEX_MAIN compressed with zstd (level 3, one frame, as Codex writes it). Committed, so Node without zstd can test the fallback. */
export const CODEX_MAIN_ZST = FIXTURES + 'compressed/rollout-2026-11-20T11-00-00-33333333-3333-4333-8333-333333333333.jsonl.zst';

/**
 * A path written with forward slashes, in the form node:path gives it on
 * this system (backslashes on Windows, where `/h/x` becomes `\h\x`, a path
 * on the current drive). The library builds every path with node:path, so an
 * expected value written as a POSIX literal is passed through this before it
 * is compared: the assertion then checks the same folders and file names on
 * every system instead of the separator of the system the test was written on.
 */
export const native = (posixPath: string): string => normalize(posixPath);

/** The reverse of `native`, for tests that pick paths out of a list by a pattern written with forward slashes. */
export const slashed = (path: string): string => path.replaceAll('\\', '/');

/**
 * Give every file under `dir` a modification time one day in the past.
 *
 * The usage cache stores a session only when its files have not been
 * modified for a few seconds (`MTIME_SETTLE_MS` in src/fsutil.ts: size and
 * mtime cannot tell apart two writes inside one clock tick). Real history is
 * almost all older than that; a fixture a test copied or built a millisecond
 * ago is not. Tests about what the cache keeps call this first, so they see
 * the cache as it behaves on settled history, and never depend on how fast
 * the machine runs.
 */
export async function settle(dir: string): Promise<void> {
  const past = new Date(Date.now() - 86_400_000);
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) await settle(p);
    else await utimes(p, past, past);
  }
}

/** A home folder that does not exist, so no agent's default location finds real history. */
export const NO_HOME = '/nonexistent-agent-session-trail-home';

/** Variables that move an agent's default location; tests clear them so real history never leaks in. */
const LOCATION_VARS = [
  'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'GEMINI_CLI_HOME', 'QWEN_HOME', 'XDG_DATA_HOME', 'XDG_CONFIG_HOME', 'OPENCODE_DB',
  'KILO_DB', 'CLINE_DIR', 'CLINE_DATA_DIR', 'CLINE_DB_DATA_DIR', 'CLINE_SESSION_DATA_DIR', 'COPILOT_HOME',
  'CONTINUE_GLOBAL_DIR', 'GOOSE_PATH_ROOT', 'CRUSH_GLOBAL_DATA', 'CRUSH_DATA_DIR', 'PI_CODING_AGENT_DIR', 'PI_CODING_AGENT_SESSION_DIR', 'KIMI_CODE_HOME', 'KIMI_SHARE_DIR', 'OPENHANDS_CONVERSATIONS_DIR', 'OPENHANDS_PERSISTENCE_DIR', 'VIBE_HOME', 'VIBE_SESSION_LOGGING', 'VIBE_SESSION_LOGGING__SAVE_DIR', 'APPDATA', 'LOCALAPPDATA', 'AGENT_SESSION_TRAIL_CACHE_DIR', 'XDG_CACHE_HOME',
];

/** process.env without location variables, with HOME pointing nowhere, plus `extra`. For spawning the CLI. */
export function isolatedEnv(extra: Record<string, string>): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env, HOME: NO_HOME, USERPROFILE: NO_HOME };
  for (const k of LOCATION_VARS) delete env[k];
  return { ...env, ...extra };
}

/**
 * Build a SQLite database from SQL text (hand-made fixtures are kept as .sql
 * files and built into a temporary folder at test time, never committed as
 * binaries). Needs node:sqlite (Node 22.13+).
 */
export async function buildDb(path: string, sql: string): Promise<void> {
  const { DatabaseSync } = (await import('node:sqlite' as string)) as { DatabaseSync: new (p: string) => { exec(s: string): void; close(): void } };
  const db = new DatabaseSync(path);
  try {
    db.exec(sql);
  } finally {
    db.close();
  }
}

/**
 * SQL for one OpenCode-style v1 session `ses_rule` (OpenCode and Kilo share
 * these tables) with one assistant message per entry, created at the given
 * ISO time, so the dated token rule can be checked message by message.
 * `session` sets the row's id, the build that created it and when (default:
 * build 1.3.2 at the epoch, a session older than every cut-over, for which
 * only the dates decide).
 */
export function tokenRuleSql(
  rows: [id: string, created: string, provider: string, model: string, tokens: { input: number; output: number; reasoning: number; read: number; write: number }][],
  session: { id?: string; version?: string; created?: string } = {},
): string {
  const sid = session.id ?? 'ses_rule';
  const sessionCreated = session.created ? Date.parse(session.created) : 1;
  const values = rows.map(([id, at, provider, model, t]) => {
    const ms = Date.parse(at);
    const data = {
      role: 'assistant', time: { created: ms, completed: ms + 1000 }, modelID: model, providerID: provider, mode: 'build', agent: 'build',
      path: { cwd: '/work/demo', root: '/work/demo' }, cost: 0, tokens: { input: t.input, output: t.output, reasoning: t.reasoning, cache: { read: t.read, write: t.write } },
    };
    return `('${id}', '${sid}', ${ms}, ${ms + 1000}, '${JSON.stringify(data)}')`;
  });
  return `INSERT INTO session (id, project_id, slug, directory, title, version, time_created, time_updated) VALUES ('${sid}', 'p', 's', '/work/demo', 'Rule', '${session.version ?? '1.3.2'}', ${sessionCreated}, ${sessionCreated});
INSERT INTO message VALUES ${values.join(',\n')};`;
}

export async function collect(input: SessionRef | string, options: ReadOptions = {}): Promise<{ events: SessionEvent[]; reports: RecordReport[] }> {
  const events: SessionEvent[] = [];
  const reports: RecordReport[] = [];
  for await (const e of readEvents(input, { ...options, onRecord: (r) => reports.push(r) })) events.push(e);
  return { events, reports };
}

export function ofKind<K extends SessionEvent['kind']>(events: SessionEvent[], kind: K): Extract<SessionEvent, { kind: K }>[] {
  return events.filter((e): e is Extract<SessionEvent, { kind: K }> => e.kind === kind);
}
