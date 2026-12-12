import { readFile, realpath } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { envValue, fileFingerprint, homeOf, list, makeRef, refAt } from '../fsutil.js';
import type { FindOptions } from '../options.js';
import type { SessionRef } from '../schema.js';
import { defined, obj, str, tryJson } from '../util.js';

/**
 * Pi locations (earendil-works/pi 3d5c66a8c353f3806ce46e78ee0b9ff2153ea0e2,
 * docs/session-format.md, coding-agent/src/config.ts and
 * coding-agent/src/core/session-manager.ts):
 *
 * - The agent folder is `PI_CODING_AGENT_DIR`, else `~/.pi/agent`, on every OS.
 *   Sessions live in `<agent dir>/sessions/--<cwd with /, \ and : replaced by
 *   ->--/<timestamp>_<sessionId>.jsonl`. Pi writes one file per session and
 *   appends to it in place; branching adds entries to the same tree.
 * - `--session-dir`, `PI_CODING_AGENT_SESSION_DIR` and the `sessionDir` setting
 *   in `<agent dir>/settings.json` move all sessions to one folder. There the
 *   files sit directly in it, with no cwd folder. `FindOptions.piSessionDir`
 *   stands for a workspace-only `--session-dir` the files cannot reveal.
 * - A session created with `/fork`, `/clone` or `newSession({parentSession})`
 *   names its original file in the header's `parentSession` (`branchedFrom`
 *   in version 1 files, Pi 0.30.2 and older). That is a path, not a session id; the reader turns it into the id the other file's name
 *   carries, so `Session.parentSessionId` agrees with discovery.
 *
 * Pi's session folders hold only transcripts, so any `.jsonl` in one is a
 * session. Forks of Pi (Oh My Pi and friends) use the same format under other
 * folders; those folders are not part of this adapter.
 */
export function piDir(options: Pick<FindOptions, 'piDir' | 'env' | 'home'> = {}): string {
  if (options.piDir) return options.piDir;
  return expand(options, envValue(options, 'PI_CODING_AGENT_DIR')) ?? join(homeOf(options), '.pi', 'agent');
}

/** The custom session folder, or undefined when cwd-encoded folders are used. */
export async function piCustomSessionDir(options: FindOptions = {}): Promise<string | undefined> {
  if (options.piSessionDir) return options.piSessionDir;
  const fromEnv = expand(options, envValue(options, 'PI_CODING_AGENT_SESSION_DIR'));
  if (fromEnv) return fromEnv;
  let text: string;
  try {
    text = await readFile(join(piDir(options), 'settings.json'), 'utf8');
  } catch {
    return undefined;
  }
  const settings = obj(text.length < 1_000_000 ? tryJson(text) : undefined);
  return expand(options, str(settings?.sessionDir));
}

function expand(options: Pick<FindOptions, 'env' | 'home'>, value: string | undefined): string | undefined {
  if (!value) return undefined;
  if (value === '~' || value.startsWith('~/') || value.startsWith('~\\')) return join(homeOf(options), value.slice(2) || '');
  return resolve(value);
}

/** `<timestamp>_<session id>.jsonl`, with a custom id allowed to contain underscores. */
export function sessionIdFromName(name: string): string {
  const stem = name.replace(/\.jsonl$/, '');
  const sep = stem.indexOf('_');
  return sep > 0 ? stem.slice(sep + 1) : stem;
}

/**
 * The id named by a header's `parentSession` (or version 1 `branchedFrom`)
 * path. Split on both separators: a file written on Windows names a
 * backslash path, which `basename` on POSIX would keep whole.
 */
export function parentIdFromPath(path: string): string {
  return sessionIdFromName(path.split(/[\\/]/).pop() ?? path);
}

export async function* findPi(options: FindOptions): AsyncGenerator<SessionRef> {
  // Pi does not move existing files when a custom session folder is set, so
  // the history written before it stays under `sessions/`: read both, each
  // file once (the custom folder may itself sit inside `sessions/`).
  const seen = new Set<string>();
  const custom = await piCustomSessionDir(options);
  if (custom) yield* transcripts(custom, undefined, options, seen);
  const sessions = join(piDir(options), 'sessions');
  const root = await list(sessions);
  // Pi folders sessions by cwd; tolerate a file placed directly in `sessions/` as well.
  if (root.some((e) => e.file && e.name.endsWith('.jsonl'))) yield* transcripts(sessions, undefined, options, seen);
  for (const e of root) {
    if (e.dir) yield* transcripts(join(sessions, e.name), e.name, options, seen);
  }
}

async function* transcripts(dir: string, project: string | undefined, options: FindOptions, seen: Set<string>): AsyncGenerator<SessionRef> {
  for (const e of await list(dir)) {
    if (!e.file || !e.name.endsWith('.jsonl')) continue;
    const file = join(dir, e.name);
    const key = await realpath(file).catch(() => resolve(file));
    if (seen.has(key)) continue;
    seen.add(key);
    const ref = await makeRef('pi', file, sessionIdFromName(e.name), defined({ project }), options.modifiedSince);
    if (ref) yield ref;
  }
}

/** A path given directly: the folder name is the cwd Pi encoded into it, when present. */
export async function piRefFor(file: string): Promise<SessionRef> {
  const folder = basename(dirname(file));
  const project = /^--.*--$/.test(folder) ? folder : undefined;
  return refAt('pi', file, sessionIdFromName(basename(file)), defined({ project }));
}

export const piClaims = (path: string): boolean => /\.pi[\\/]agent[\\/]sessions[\\/]/.test(path);

/**
 * Pi's first line is a session header no other supported agent writes: a
 * `type` of `session`, an `id`, an ISO `timestamp` and a `cwd`, plus a
 * numeric `version` from version 2 on (2 and 3 today, and a future one still
 * Pi). Version 1 headers, written by Pi up to 0.30.2, have no `version` at all
 * (session-manager.ts: `version?: number; // v1 sessions don't have this`), so
 * a missing version is accepted and any other non-number is not. Codex writes
 * `session_meta`; Copilot writes a dotted event type with a `data` object;
 * Claude Code writes `user` or `assistant` records.
 */
export function piSniff(head: string): boolean {
  const first = head.split('\n').find((line) => line.trim()) ?? '';
  const rec = obj(tryJson(first));
  if (!rec || rec.type !== 'session') return false;
  const versionOk = rec.version === undefined || (typeof rec.version === 'number' && Number.isFinite(rec.version));
  return versionOk && typeof rec.id === 'string' && typeof rec.timestamp === 'string' && typeof rec.cwd === 'string';
}

export const piFingerprint = fileFingerprint;
