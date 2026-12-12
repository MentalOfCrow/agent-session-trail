/**
 * Where Crush keeps sessions, and cheap discovery.
 *
 * Crush is per project, not per user. The data directory is `data_directory`
 * in the project's config, default the closest `.crush` folder at or above
 * the working directory, else `<cwd>/.crush`, and `CRUSH_DATA_DIR` (or
 * `--data-dir`) overrides it; the database is `<data>/crush.db`
 * (internal/config/config.go L30, L548; internal/config/load.go L244-247,
 * L936-945; internal/db/connect.go L101).
 *
 * The global registry `projects.json` lists each project's `path` and
 * `data_dir` (internal/projects/projects.go). It sits beside `crush.json`,
 * whose folder is `$CRUSH_GLOBAL_DATA`, else `$XDG_DATA_HOME/crush`, else
 * `~/.local/share/crush` on Unix and `%LOCALAPPDATA%\crush` on Windows
 * (GlobalConfigData, internal/config/load.go L1669-1689; Crush joins
 * `CRUSH_GLOBAL_DATA` as given, so it is not resolved here either). Relative
 * `data_dir` values resolve against the project's `path`, as `setDefaults`
 * does when it registers them. Line numbers are v1.0.0's
 * (4ffa23c99ecc5d125c5770605bbe2999f10dd9f0).
 *
 * Every SQLite file starts with the same bytes, so a database outside this
 * layout cannot be sniffed: pass `agent: 'crush'` for such a path. A path
 * named `crush.db` is claimed by layout alone.
 */
import { readFile, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { envValue, homeOf, refAt } from '../fsutil.js';
import type { FindOptions } from '../options.js';
import type { SessionRef } from '../schema.js';
import { openDb } from '../sqlite.js';
import { arr, defined, num, obj, str, tryJson } from '../util.js';
import { stamp } from './crush-util.js';

export const DB_NAME = 'crush.db';
/** A ref with this id stands for every session in the database (a bare database path). */
export const ALL_SESSIONS = '*';

type Options = Pick<FindOptions, 'crushDataDirs' | 'crushGlobalData' | 'env' | 'home'>;
export interface CrushProject {
  dataDir: string;
  project?: string;
}

/** The folder holding `projects.json`. */
export function crushGlobalData(options: Options = {}): string {
  if (options.crushGlobalData) return options.crushGlobalData;
  const env = envValue(options, 'CRUSH_GLOBAL_DATA');
  if (env) return join(env);
  const xdg = envValue(options, 'XDG_DATA_HOME');
  if (xdg && isAbsolute(xdg)) return join(xdg, 'crush');
  const home = homeOf(options);
  if (process.platform === 'win32') return join(envValue(options, 'LOCALAPPDATA') ?? join(home, 'AppData', 'Local'), 'crush');
  return join(home, '.local', 'share', 'crush');
}

/** The registry's `data_dir` values, plus `CRUSH_DATA_DIR` when set. */
export async function crushProjects(options: Options = {}): Promise<CrushProject[]> {
  if (options.crushDataDirs) return options.crushDataDirs.map((dataDir) => ({ dataDir }));
  const out: CrushProject[] = [];
  // CRUSH_DATA_DIR names a data folder directly, so it counts with or without a registry.
  const envDir = envValue(options, 'CRUSH_DATA_DIR');
  if (envDir) out.push({ dataDir: isAbsolute(envDir) ? join(envDir) : resolve(envDir) });
  try {
    const text = await readFile(join(crushGlobalData(options), 'projects.json'), 'utf8');
    const doc = text.length < 1_000_000 ? obj(tryJson(text)) : undefined;
    for (const entry of arr(doc?.projects) ?? []) {
      const e = obj(entry);
      const dir = str(e?.data_dir);
      if (!dir) continue;
      const path = str(e?.path);
      out.push(defined({ dataDir: isAbsolute(dir) ? join(dir) : resolve(path ?? '.', dir), project: path }));
    }
  } catch {
    // No registry (Crush never run with this global folder, or unreadable): only CRUSH_DATA_DIR.
  }
  // Crush registers the folder it used, CRUSH_DATA_DIR included (cmd/root.go
  // projects.Register), so the same folder can come from both: keep the
  // registry entry, which knows the project path.
  const byDir = new Map<string, CrushProject>();
  for (const p of out) {
    const had = byDir.get(p.dataDir);
    if (!had || (!had.project && p.project)) byDir.set(p.dataDir, p);
  }
  return [...byDir.values()];
}

/** One ref per session in each registered database (file = the database). */
export async function* findCrush(options: FindOptions): AsyncGenerator<SessionRef> {
  for (const { dataDir, project } of await crushProjects(options)) {
    const file = join(dataDir, DB_NAME);
    yield* dbRefs(file, project, options);
  }
}

/**
 * Sessions of one database from a small query on the `sessions` table (no
 * messages). The database's mtime can lag behind writes still in the WAL, so
 * a session's `updated_at` decides `modifiedSince` and `modifiedAt`.
 */
async function* dbRefs(file: string, project: string | undefined, options: FindOptions): AsyncGenerator<SessionRef> {
  let size = 0;
  let mtime: Date;
  try {
    const s = await stat(file);
    size = s.size;
    mtime = s.mtime;
  } catch {
    return;
  }
  const db = await openDb(file);
  if (typeof db === 'string') {
    // Unreadable here (old Node, locked, corrupt): still list the database once, so `read` reports why.
    yield { agent: 'crush', id: ALL_SESSIONS, file, size, modifiedAt: mtime.toISOString() };
    return;
  }
  try {
    const cols = db.columns('sessions');
    if (!cols.has('id')) return;
    const pick = (c: string): string => (cols.has(c) ? c : `NULL AS ${c}`);
    const rows = db.all(`SELECT id, ${pick('parent_session_id')}, ${pick('updated_at')}, ${pick('created_at')} FROM sessions ORDER BY id`);
    for (const r of rows) {
      const id = str(r.id) ?? (num(r.id) !== undefined ? String(num(r.id)) : undefined);
      if (!id) continue;
      const parent = str(r.parent_session_id) || undefined;
      const sub = parent !== undefined;
      const modifiedAt = stamp(r.updated_at) ?? stamp(r.created_at) ?? mtime.toISOString();
      if ((sub && options.includeSubagents === false) || (options.modifiedSince && new Date(modifiedAt) < options.modifiedSince)) continue;
      yield defined({
        agent: 'crush' as const,
        id,
        file,
        size,
        modifiedAt,
        project,
        parentSessionId: parent,
        subagent: sub ? {} : undefined,
      });
    }
  } catch {
    yield { agent: 'crush', id: ALL_SESSIONS, file, size, modifiedAt: mtime.toISOString() };
  } finally {
    db.close();
  }
}

/** A bare database path reads every session in it. */
export const crushRefFor = async (path: string): Promise<SessionRef> => {
  const dir = dirname(path);
  const project = basename(dir) === '.crush' ? dirname(dir) : undefined;
  return refAt('crush', path, ALL_SESSIONS, defined({ project }));
};

/** Only a file named `crush.db` is claimed; other SQLite stores need `agent: 'crush'`. */
export const crushClaims = (path: string): boolean => basename(path) === DB_NAME;
