import { open, readFile, stat } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { envValue, homeOf, list, refAt } from '../fsutil.js';
import type { FindOptions } from '../options.js';
import type { SessionRef } from '../schema.js';
import { isObj, str, tryJson } from '../util.js';

export const MESSAGES = 'messages.jsonl';
export const META = 'meta.json';
/** The Unified store's folder under the session root, and its pointer file. */
export const UNIFIED = 'unified';
export const CURRENT = 'CURRENT';
/**
 * Where a 2.x subagent's session folder goes: `<parent session folder>/agents/`,
 * named like any session folder with the agent's name as its prefix (the
 * `task` tool, vibe/core/tools/builtins/task.py at v2.5.0 to v2.22, and
 * the app server's create_child at v2.23 to v2.26.1, both
 * `save_dir=<parent session dir>/agents`, `session_prefix=<agent>`). A
 * subagent runs with its own fresh stats and the parent never adds them to
 * its own, so these folders hold usage found nowhere else. Subagents cannot
 * start subagents (task.py), so one level is listed.
 */
export const AGENTS_DIR = 'agents';
/**
 * A 2.x session folder: `<session_prefix>_<YYYYmmdd>_<HHMMSS>_<first 8 chars
 * of the session id>` (SessionLogger.save_folder, v2.0.0 to v2.26.1). The
 * prefix is `session` unless `session_logging.session_prefix` says
 * otherwise, so any prefix is accepted.
 */
const FOLDER = /^.+_\d{8}_\d{6}_([^_]+)$/;

/**
 * Where Vibe writes sessions: `session_logging.save_dir`, default
 * `<Vibe home>/logs/session` (vibe/core/paths/_vibe_home.py SESSION_LOG_DIR),
 * Vibe home being VIBE_HOME or `~/.vibe`. The setting is read from the
 * places Vibe itself reads it for every project: the variables
 * `VIBE_SESSION_LOGGING__SAVE_DIR` (3.x, nested delimiter `__`) and
 * `VIBE_SESSION_LOGGING` (a JSON object, pydantic-settings' form for a
 * nested setting), then `[session_logging] save_dir` in
 * `<Vibe home>/config.toml`. A project's own `.vibe/config.toml` can move
 * it too; that is per folder and not read. The default folder is always
 * listed as well, so sessions written before the setting changed are found.
 * `vibeSessionDir` replaces all of this.
 */
export async function vibeSessionRoots(options: FindOptions): Promise<string[]> {
  if (options.vibeSessionDir !== undefined) return [resolve(options.vibeSessionDir)];
  const home = homeOf(options);
  const expand = (p: string): string => (p === '~' ? home : p.startsWith('~/') || p.startsWith('~\\') ? join(home, p.slice(2)) : p);
  const override = options.vibeHome ?? envValue(options, 'VIBE_HOME');
  const vibeHome = resolve(override ? expand(override) : join(home, '.vibe'));
  const roots = [join(vibeHome, 'logs', 'session')];
  const fromEnv = envValue(options, 'VIBE_SESSION_LOGGING__SAVE_DIR') ?? saveDirFromJson(envValue(options, 'VIBE_SESSION_LOGGING'));
  const configured = fromEnv ?? (await saveDirFromToml(join(vibeHome, 'config.toml')));
  if (configured) roots.unshift(resolve(expand(configured)));
  return [...new Set(roots)];
}

function saveDirFromJson(text: string | undefined): string | undefined {
  const value = text === undefined ? undefined : tryJson(text);
  return isObj(value) ? str(value.save_dir) || undefined : undefined;
}

/**
 * `save_dir` of the `session_logging` table in a TOML file, written as
 * `[session_logging]` then `save_dir = "..."`, as the dotted key
 * `session_logging.save_dir = "..."`, or as an inline table. Only these
 * forms and basic or literal one-line strings are understood: a full TOML
 * parser would be a runtime dependency for one value. Anything else reads as
 * unset, and the default folder is still listed.
 */
export async function saveDirFromToml(file: string): Promise<string | undefined> {
  let text: string;
  try {
    const s = await stat(file);
    if (s.size > 1024 * 1024) return undefined;
    text = await readFile(file, 'utf8');
  } catch {
    return undefined;
  }
  const value = String.raw`("(?:[^"\\\n]|\\.)*"|'[^'\n]*')`;
  let table: string | undefined;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    const header = /^\[\s*([^\]]+?)\s*\]\s*(#.*)?$/.exec(line);
    if (header) {
      table = header[1]!.replace(/\s+/g, '').replace(/"/g, '');
      continue;
    }
    let m: RegExpExecArray | null;
    if (table === 'session_logging' && (m = new RegExp(String.raw`^"?save_dir"?\s*=\s*` + value).exec(line))) return tomlString(m[1]!);
    if (table === undefined && (m = new RegExp(String.raw`^session_logging\s*\.\s*"?save_dir"?\s*=\s*` + value).exec(line))) return tomlString(m[1]!);
    if (table === undefined && (m = new RegExp(String.raw`^session_logging\s*=\s*\{.*\bsave_dir\s*=\s*` + value).exec(line))) return tomlString(m[1]!);
  }
  return undefined;
}

function tomlString(quoted: string): string | undefined {
  if (quoted.startsWith("'")) return quoted.slice(1, -1) || undefined;
  // TOML basic strings share JSON's escapes except \e and \U; those fail here and read as unset.
  const v = tryJson(quoted);
  return typeof v === 'string' && v ? v : undefined;
}

/**
 * Sessions of both layouts under every root:
 * - 2.x: a folder directly under the root, named like a session folder,
 *   holding both `messages.jsonl` and `meta.json` (ref.file is the
 *   transcript). With `vibeSessionDir` any folder holding both is taken.
 *   Its subagents' folders under `agents/` (see AGENTS_DIR) are listed
 *   after it, unless `includeSubagents` is false.
 * - Unified (2.25.7 and later, every session since 3.0): `unified/<id>/`
 *   holding the store pointer `CURRENT` or the app server's `meta.json`
 *   (ref.file is the folder, ref.id the session id, which is the folder's
 *   name: UnifiedSessionStore.session_root).
 */
export async function* findVibe(options: FindOptions): AsyncGenerator<SessionRef> {
  const since = options.modifiedSince?.getTime();
  for (const root of await vibeSessionRoots(options)) {
    for (const entry of await list(root)) {
      if (!entry.dir || entry.name === UNIFIED || (!FOLDER.test(entry.name) && options.vibeSessionDir === undefined)) continue;
      const dir = join(root, entry.name);
      const pair = await list(dir);
      if (!pair.some((e) => e.file && e.name === MESSAGES) || !pair.some((e) => e.file && e.name === META)) continue;
      const ref = await legacyRef(dir);
      if (since === undefined || Date.parse(ref.modifiedAt) >= since) yield ref;
      if (options.includeSubagents === false) continue;
      for (const sub of await list(join(dir, AGENTS_DIR))) {
        if (!sub.dir || !FOLDER.test(sub.name)) continue;
        const subDir = join(dir, AGENTS_DIR, sub.name);
        const files = await list(subDir);
        if (!files.some((e) => e.file && e.name === MESSAGES) || !files.some((e) => e.file && e.name === META)) continue;
        const subRef = await legacyRef(subDir);
        if (since === undefined || Date.parse(subRef.modifiedAt) >= since) yield subRef;
      }
    }
    const unified = join(root, UNIFIED);
    for (const entry of await list(unified)) {
      if (!entry.dir || entry.name.startsWith('.')) continue;
      const dir = join(unified, entry.name);
      const files = await list(dir);
      if (!files.some((e) => e.file && (e.name === CURRENT || e.name === META))) continue;
      const ref = await unifiedRef(dir);
      if (since === undefined || Date.parse(ref.modifiedAt) >= since) yield ref;
    }
  }
}

/** True when the ref is a Unified session folder (a 2.x ref names its `messages.jsonl`). */
export function isUnifiedRef(ref: SessionRef): boolean {
  return basename(ref.file) !== MESSAGES;
}

export async function vibeRefFor(path: string): Promise<SessionRef> {
  const absolute = resolve(path);
  const name = basename(absolute);
  const dir = name === MESSAGES || name === META || name === CURRENT ? dirname(absolute) : absolute;
  if (basename(dirname(dir)) === UNIFIED || name === CURRENT || (await stat(join(dir, CURRENT)).catch(() => undefined))) return unifiedRef(dir);
  return legacyRef(dir);
}

async function legacyRef(dir: string): Promise<SessionRef> {
  // The full session id is the first key of meta.json (SessionMetadata's
  // first field, dumped first), so the first bytes give the id `show`,
  // `show --json` and Vibe itself use. The folder's short id is the
  // fallback for a file that does not start that way.
  const ids = await readMetaHead(join(dir, META));
  const id = ids.sessionId ?? FOLDER.exec(basename(dir))?.[1] ?? basename(dir);
  const ref = await refAt('mistral-vibe', join(dir, MESSAGES), id, {});
  const container = dirname(dir);
  if (basename(container) === AGENTS_DIR && FOLDER.test(basename(dirname(container)))) {
    // A subagent: the parent is the session folder holding `agents/`.
    const parentDir = dirname(container);
    ref.parentSessionId = (await readMetaHead(join(parentDir, META))).sessionId ?? FOLDER.exec(basename(parentDir))?.[1] ?? basename(parentDir);
    const agent = /^(.+)_\d{8}_\d{6}_[^_]+$/.exec(basename(dir))?.[1];
    ref.subagent = agent ? { type: agent } : {};
  }
  const metadata = await stat(join(dir, META)).catch(() => undefined);
  if (metadata && metadata.mtimeMs > Date.parse(ref.modifiedAt)) ref.modifiedAt = metadata.mtime.toISOString();
  return ref;
}

/**
 * A Unified session's ref: the folder, dated by the newest of the files that
 * change when the session does (the pointer, the app server's meta.json and
 * the journal or log the store appends to; chunks and generations are
 * written once and named by CURRENT).
 */
async function unifiedRef(dir: string): Promise<SessionRef> {
  const ref = await refAt('mistral-vibe', dir, basename(dir), {});
  ref.size = 0;
  let newest = -Infinity;
  for (const file of await unifiedFiles(dir)) {
    const s = await stat(file).catch(() => undefined);
    if (s && s.mtimeMs > newest) newest = s.mtimeMs;
  }
  if (newest > -Infinity) ref.modifiedAt = new Date(newest).toISOString();
  return ref;
}

/** Files whose stats change whenever a Unified session's content does (fingerprint and modifiedAt). */
export async function unifiedFiles(dir: string): Promise<string[]> {
  const files = [join(dir, CURRENT), join(dir, META)];
  for (const sub of ['journal', 'logs']) {
    for (const e of await list(join(dir, sub))) if (e.file) files.push(join(dir, sub, e.name));
  }
  return files;
}

/**
 * `session_id` and `parent_session_id` from the first bytes of a 2.x
 * meta.json (both are written before anything long: SessionMetadata's
 * first two fields). Undefined values when the file cannot be read or
 * does not start that way.
 */
export async function readMetaHead(file: string): Promise<{ sessionId?: string; parentSessionId?: string }> {
  let head = '';
  try {
    const handle = await open(file, 'r');
    try {
      const buffer = Buffer.alloc(1024);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      head = buffer.subarray(0, bytesRead).toString('utf8');
    } finally {
      await handle.close();
    }
  } catch {
    return {};
  }
  const out: { sessionId?: string; parentSessionId?: string } = {};
  const id = /^\s*\{\s*"session_id"\s*:\s*("(?:[^"\\]|\\.)*")/.exec(head)?.[1];
  const parsed = id === undefined ? undefined : str(tryJson(id));
  if (parsed) out.sessionId = parsed;
  const parent = /"parent_session_id"\s*:\s*("(?:[^"\\]|\\.)*")/.exec(head)?.[1];
  const parentId = parent === undefined ? undefined : str(tryJson(parent));
  if (parentId) out.parentSessionId = parentId;
  return out;
}

/**
 * The folder of a 2.x session id among a root's session folders: one whose
 * name ends in the id's first eight characters and whose meta.json names
 * that id (several sessions can share a short id: a compaction keeps the
 * id's last segment, not its first).
 */
export async function legacyFolderOf(root: string, sessionId: string): Promise<string | undefined> {
  const suffix = '_' + sessionId.slice(0, 8);
  for (const e of await list(root)) {
    if (!e.dir || !e.name.endsWith(suffix)) continue;
    const dir = join(root, e.name);
    if ((await readMetaHead(join(dir, META))).sessionId === sessionId) return dir;
  }
  return undefined;
}

export function vibeClaims(path: string): boolean {
  const parts = path.split(/[\\/]/).filter(Boolean);
  const last = parts.at(-1);
  const inFolder = last === MESSAGES || last === META || last === CURRENT;
  const folder = inFolder ? parts.at(-2) : last;
  const parent = inFolder ? parts.at(-3) : parts.at(-2);
  if (parent === UNIFIED && folder !== undefined) return true;
  return last !== CURRENT && folder !== undefined && FOLDER.test(folder);
}
