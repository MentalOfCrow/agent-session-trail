/**
 * Fast token and cost totals over a whole history: `collectUsage`.
 *
 * Two things make it fast without changing a single number:
 * - An on-disk cache of each session's usage events, keyed by the session
 *   (agent, file, id) and the adapter's fingerprint (size and mtime of the
 *   files behind it) plus a hash of this library's own code. Unchanged
 *   sessions are not read again; a changed or new one is read in full. A
 *   session whose files were modified in the last few seconds is read but
 *   not stored yet: size and mtime cannot tell apart two writes of equal
 *   size inside one tick of the file system's clock (`MTIME_SETTLE_MS` in
 *   fsutil.ts), so a result is kept only once a later write is certain to
 *   show.
 * - Sessions that must be read are parsed in parallel worker threads,
 *   largest first.
 * Results are folded into the aggregator strictly in discovery order, the
 * same order a plain sequential read uses, so first-seen de-duplication
 * across files picks the same copy and every row is identical.
 *
 * The cache holds token counts, model names, timestamps, call ids and the
 * path of each session's file (its key), never message text. It lives in
 * the user cache folder (see `usageCacheDir`). Who else can read it depends
 * on the system: see `UsageCache.save`.
 */
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { chmod, mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { availableParallelism, homedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { adapterFor } from './adapters/registry.js';
import { findSessions } from './discover.js';
import { mtimeSettled, type Fingerprint } from './fsutil.js';
import type { FindOptions } from './options.js';
import { PRICE_SOURCE, type PriceSource } from './pricing.js';
import { readEvents } from './read.js';
import { HISTORY_NOT_READ } from './adapters/codex-history.js';
import type { SessionRef, UsageEvent } from './schema.js';
import { SQLITE_MISSING } from './sqlite.js';
import { COMPRESSED_NOT_READ } from './adapters/codex-find.js';
import { UsageAggregator, type UsageOptions, type UsageRow } from './stats.js';

/**
 * One usage event in a compact, JSON-safe form (for the cache and for
 * passing between threads): timestamp, model, provider, dedupeKey, input,
 * output, cacheRead, cacheWrite, reasoning, cacheWrite1h, cost, speed,
 * latestTimestamp, dedupeOwner, lineage. Absent values are null.
 */
export type CompactUsage = [
  string | null,
  string | null,
  string | null,
  string | null,
  number,
  number,
  number,
  number,
  number | null,
  number | null,
  number | null,
  string | null,
  string | null,
  string | null,
  string[] | null,
];

export function compactUsage(e: UsageEvent): CompactUsage {
  const u = e.usage;
  return [
    e.timestamp ?? null,
    e.model ?? null,
    e.provider ?? null,
    e.dedupeKey ?? null,
    u.input,
    u.output,
    u.cacheRead,
    u.cacheWrite,
    u.reasoning ?? null,
    u.cacheWrite1h ?? null,
    e.cost ?? null,
    e.speed ?? null,
    e.latestTimestamp ?? null,
    e.dedupeOwner ?? null,
    e.lineage ?? null,
  ];
}

export function expandUsage(c: CompactUsage): UsageEvent {
  const e: UsageEvent = { kind: 'usage', line: 0, usage: { input: c[4], output: c[5], cacheRead: c[6], cacheWrite: c[7] } };
  if (c[0] !== null) e.timestamp = c[0];
  if (c[1] !== null) e.model = c[1];
  if (c[2] !== null) e.provider = c[2];
  if (c[3] !== null) e.dedupeKey = c[3];
  if (c[8] !== null) e.usage.reasoning = c[8];
  if (c[9] !== null) e.usage.cacheWrite1h = c[9];
  if (c[10] !== null) e.cost = c[10];
  if (c[11] !== null && c[11] !== undefined) e.speed = c[11];
  if (c[12] !== null && c[12] !== undefined) e.latestTimestamp = c[12];
  if (c[13] !== null && c[13] !== undefined) e.dedupeOwner = c[13];
  if (Array.isArray(c[14])) e.lineage = c[14];
  return e;
}

/** Usage events of one session, read in this thread. */
export async function readUsage(ref: SessionRef): Promise<CompactUsage[]> {
  return (await readUsageChecked(ref)).list;
}

/** Why a session's usage is missing or partial: no node:sqlite in this Node, no zstd decoder in this Node (a compressed Codex rollout), or any other read error. */
export type ReadFailure = 'sqlite' | 'zstd' | 'error';

/**
 * Usage events plus whether reading hit a read error (a permission error,
 * an offline cloud placeholder, EIO, a locked or corrupt database, a SQLite
 * store on a Node without node:sqlite, a compressed file on a Node without
 * zstd). Such a result must not be cached: the file's size and mtime
 * stay the same once the cause clears, so a cached partial result would
 * stand until the file is next written. It is also counted in
 * `UsageReport.unreadable`, so totals never leave a session out silently.
 */
export async function readUsageChecked(ref: SessionRef): Promise<{ list: CompactUsage[]; failure?: ReadFailure }> {
  const list: CompactUsage[] = [];
  let failure: ReadFailure | undefined;
  for await (const e of readEvents(ref)) {
    if (e.kind === 'usage') list.push(compactUsage(e));
    else if (e.kind === 'unknown' && e.reason === 'read_error') {
      // A Codex rollout whose referenced history could not be read lost no
      // usage: inherited records give none (codex.ts, readRollout).
      if (e.detail?.startsWith(HISTORY_NOT_READ)) continue;
      if (e.detail?.startsWith(SQLITE_MISSING)) failure = 'sqlite';
      else if (e.detail?.startsWith(COMPRESSED_NOT_READ)) failure = 'zstd';
      else failure ??= 'error';
    }
  }
  return failure ? { list, failure } : { list };
}

export interface CollectUsageOptions extends FindOptions, UsageOptions {
  /**
   * Reuse the usage of unchanged sessions from an on-disk cache and save new
   * results there. `true` uses `usageCacheDir()`, a string names the folder.
   * Default false: the library writes nothing unless asked.
   */
  cache?: boolean | string;
  /** Worker threads for sessions that must be read. Default: CPU count minus one, at most 8. 0 or 1 reads in this thread. */
  workers?: number;
  /** Called as sessions finish reading. */
  onProgress?: (done: number, total: number) => void;
}

export interface UsageReport {
  rows: UsageRow[];
  /** Model calls seen in more than one file, counted once. */
  duplicates: number;
  /** Sessions found. */
  sessions: number;
  /** Sessions read this time (the rest came from the cache). */
  read: number;
  /** Where the prices came from. */
  prices: PriceSource;
  /**
   * Sessions whose read hit an error, so their usage is missing from `rows`
   * or only partly in it: a locked or corrupt database, a file that could
   * not be read, a compressed file on a Node without zstd, or a SQLite
   * store on a Node without node:sqlite. A session with no read error is
   * never counted here, whether it came from the cache or was read now.
   */
  unreadable: number;
  /**
   * The part of `unreadable` that is a whole session database rather than
   * one session (id `*`): discovery could not list its sessions (a damaged
   * or locked store, or no node:sqlite), so it is one entry however many
   * sessions it holds.
   */
  unreadableStores: number;
  /** The part of `unreadable` that needs node:sqlite (Node 22.13 or later) to be read. */
  unreadableNeedingSqlite: number;
  /** The part of `unreadable` that is a compressed Codex rollout (`.jsonl.zst`) and needs zstd (Node 22.15 or later, 23.8 or later on Node 23) to be read. */
  unreadableNeedingZstd: number;
  /** Model calls with no usable timestamp or no single day (a copied call known only between two days), left out of `rows` because `since` or `until` was given (0 without a window: they are then in rows dated "unknown"). */
  undatedOutsideWindow: number;
}

/** Find sessions and total their tokens and cost per day, agent and model. */
export async function collectUsage(options: CollectUsageOptions = {}): Promise<UsageReport> {
  const refs: SessionRef[] = [];
  for await (const r of findSessions(options)) refs.push(r);
  const results = await usageOf(refs, options);
  const agg = new UsageAggregator(options);
  // Every file's family ties first, then the calls: a file read late can be
  // the one that shows two keys counted earlier to be the same call (a fork
  // whose own file is gone is tied to its source only by its other forks).
  refs.forEach((_, i) => {
    for (const c of results.usage[i]!) agg.link(expandUsage(c));
  });
  refs.forEach((ref, i) => {
    for (const c of results.usage[i]!) agg.add(ref.agent, expandUsage(c));
  });
  const failures = results.failures.filter((f) => f !== undefined);
  const stores = results.failures.filter((f, i) => f !== undefined && refs[i]!.id === '*').length;
  return {
    rows: agg.result(),
    duplicates: agg.duplicates,
    sessions: refs.length,
    read: results.read,
    prices: PRICE_SOURCE,
    unreadable: failures.length,
    unreadableStores: stores,
    unreadableNeedingSqlite: failures.filter((f) => f === 'sqlite').length,
    unreadableNeedingZstd: failures.filter((f) => f === 'zstd').length,
    undatedOutsideWindow: agg.undatedOutsideWindow,
  };
}

/**
 * Usage events of each ref, in the order given (cache first, then parallel
 * reads), and per ref whether its read failed (undefined when it did not, or
 * when it came from the cache, which holds only clean reads). Exposed for
 * callers that aggregate their own way.
 */
export async function usageOf(
  refs: readonly SessionRef[],
  options: Pick<CollectUsageOptions, 'cache' | 'workers' | 'onProgress'> = {},
): Promise<{ usage: CompactUsage[][]; read: number; failures: (ReadFailure | undefined)[] }> {
  const cache = options.cache ? await UsageCache.open(typeof options.cache === 'string' ? options.cache : usageCacheDir()) : undefined;
  const usage: (CompactUsage[] | undefined)[] = new Array(refs.length);
  const failures: (ReadFailure | undefined)[] = new Array<ReadFailure | undefined>(refs.length).fill(undefined);
  // The key each result may be stored under, or undefined when it may not
  // be stored at all (no fingerprint, or files too recently modified).
  const prints: (string | undefined)[] = new Array(refs.length);
  const todo: number[] = [];
  for (let i = 0; i < refs.length; i++) {
    const ref = refs[i]!;
    // A fingerprint is only ever used to look a result up in the cache or to
    // store one, and some cost a stat per file of the session (and a look
    // into a shared index): without a cache none is taken.
    let fp: Fingerprint | undefined;
    try {
      fp = cache ? await adapterFor(ref.agent).fingerprint?.(ref) : undefined;
    } catch {
      fp = undefined;
    }
    // Decided now, before the session is read, and only for storing. A
    // result read from here on is stored under this key only if every file
    // behind it was last modified well before this moment: then any write
    // that the read could miss is later than the fingerprint's mtimes and
    // changes the key. An entry already in the cache was stored under that
    // same condition, so an equal key is a hit whatever the time is now.
    prints[i] = fp !== undefined && mtimeSettled(fp.newestMs) ? fp.key : undefined;
    const hit = cache && fp !== undefined ? cache.get(ref, fp.key) : undefined;
    if (hit) usage[i] = hit;
    else todo.push(i);
  }
  let done = refs.length - todo.length;
  const finished = (i: number, list: CompactUsage[], failure: ReadFailure | undefined) => {
    usage[i] = list;
    failures[i] = failure;
    const fp = prints[i];
    if (cache && fp !== undefined && !failure) cache.set(refs[i]!, fp, list);
    options.onProgress?.(++done, refs.length);
  };
  const workers = Math.min(options.workers ?? defaultWorkers(), todo.length);
  if (workers > 1) await readInWorkers(refs, todo, workers, finished);
  else for (const i of todo) {
    const r = await readUsageChecked(refs[i]!);
    finished(i, r.list, r.failure);
  }
  if (cache) await cache.save();
  return { usage: usage as CompactUsage[][], read: todo.length, failures };
}

function defaultWorkers(): number {
  return Math.max(1, Math.min(8, availableParallelism() - 1));
}

/**
 * Read refs (by index) in a pool of worker threads, largest file first so one
 * big session does not finish last. A worker that fails to start or dies
 * leaves its unfinished refs to be read in this thread, so the result never
 * depends on threads being available.
 */
async function readInWorkers(
  refs: readonly SessionRef[],
  todo: number[],
  count: number,
  finished: (i: number, list: CompactUsage[], failure: ReadFailure | undefined) => void,
): Promise<void> {
  const queue = [...todo].sort((a, b) => refs[b]!.size - refs[a]!.size);
  const leftover: number[] = [];
  const url = new URL('./usage-worker.js', import.meta.url);
  const run = (): Promise<void> =>
    new Promise((resolve) => {
      let current: number | undefined;
      let worker: Worker;
      try {
        worker = new Worker(url);
      } catch {
        resolve();
        return;
      }
      const next = () => {
        current = queue.shift();
        if (current === undefined) {
          void worker.terminate();
          resolve();
        } else worker.postMessage(refs[current]);
      };
      worker.on('message', (msg: { list?: CompactUsage[]; failure?: ReadFailure; error?: string }) => {
        if (current !== undefined) {
          if (msg.list) finished(current, msg.list, msg.failure);
          else leftover.push(current);
        }
        next();
      });
      worker.on('error', () => {
        if (current !== undefined) leftover.push(current);
        current = undefined;
        resolve();
      });
      worker.on('exit', () => {
        if (current !== undefined) leftover.push(current);
        current = undefined;
        resolve();
      });
      next();
    });
  await Promise.all(Array.from({ length: count }, run));
  // Anything a failed worker did not finish, plus anything still queued if every worker failed.
  for (const i of [...leftover, ...queue.splice(0)]) {
    const r = await readUsageChecked(refs[i]!);
    finished(i, r.list, r.failure);
  }
}

/** Default cache folder: AGENT_SESSION_TRAIL_CACHE_DIR, else the OS cache folder. */
export function usageCacheDir(env: Record<string, string | undefined> = process.env): string {
  if (env.AGENT_SESSION_TRAIL_CACHE_DIR?.trim()) return env.AGENT_SESSION_TRAIL_CACHE_DIR.trim();
  const home = homedir();
  if (process.platform === 'darwin') return join(home, 'Library', 'Caches', 'agent-session-trail');
  // An empty LOCALAPPDATA (a stripped service or CI environment) must not
  // turn into a relative path, which would put the cache in whatever folder
  // the command was run from.
  if (process.platform === 'win32') return join(env.LOCALAPPDATA?.trim() || join(home, 'AppData', 'Local'), 'agent-session-trail', 'Cache');
  const xdgCacheHome = env.XDG_CACHE_HOME?.trim();
  return join(xdgCacheHome && isAbsolute(xdgCacheHome) ? xdgCacheHome : join(home, '.cache'), 'agent-session-trail');
}

// Still 1 after the twelfth value per call (its speed) was added: a file
// written by older code carries another code hash and is ignored whole, and
// `expandUsage` reads a missing twelfth value as no speed.
const CACHE_FORMAT = 1;
const CACHE_FILE = `usage-v${CACHE_FORMAT}.json`;

let codeHashValue: string | undefined;
/**
 * Hash of this library's compiled code. Part of the cache key, so a new
 * release or a local change to any adapter discards cached results that the
 * old code produced.
 */
function codeHash(): string {
  return (codeHashValue ??= codeHashFor(fileURLToPath(import.meta.url)));
}

/**
 * The code hash for the compiled module at `moduleFile` (this file's own
 * path in normal use; a parameter so tests can point it at a made-up layout).
 *
 * When the module sits in this package's own output folder, recognised by
 * its siblings `usage-worker.js` and `adapters/registry.js`, every `.js` file
 * under that folder is hashed: a change to any adapter must invalidate the
 * cache, and the adapters are separate files. When those siblings are not
 * there, the library has been bundled into someone else's output, and the
 * folder holds the consumer's whole build (possibly thousands of files that
 * have nothing to do with usage). Then only the module's own file is hashed:
 * a bundle carries every adapter inside that one file, so it still changes
 * whenever the library's code does.
 */
export function codeHashFor(moduleFile: string): string {
  const h = createHash('sha256');
  const dir = dirname(moduleFile);
  const walk = (d: string): void => {
    for (const e of readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.js')) h.update(e.name).update(readFileSync(p));
    }
  };
  try {
    if (existsSync(join(dir, 'usage-worker.js')) && existsSync(join(dir, 'adapters', 'registry.js'))) walk(dir);
    else h.update(basename(moduleFile)).update(readFileSync(moduleFile));
  } catch {
    h.update(String(Date.now())); // unreadable code: never trust a cache
  }
  return h.digest('hex').slice(0, 16);
}

interface CacheEntry {
  fp: string;
  u: CompactUsage[];
}

class UsageCache {
  private entries: Record<string, CacheEntry>;
  private touched = new Set<string>();
  private dirty = false;

  private constructor(
    private readonly file: string,
    entries: Record<string, CacheEntry>,
  ) {
    this.entries = entries;
  }

  static async open(dir: string): Promise<UsageCache> {
    const file = join(dir, CACHE_FILE);
    let entries: Record<string, CacheEntry> = Object.create(null) as Record<string, CacheEntry>;
    try {
      const data = JSON.parse(await readFile(file, 'utf8')) as { format?: number; code?: string; entries?: Record<string, CacheEntry> };
      if (data.format === CACHE_FORMAT && data.code === codeHash() && data.entries && typeof data.entries === 'object') {
        entries = Object.assign(Object.create(null) as Record<string, CacheEntry>, data.entries);
      }
    } catch {
      // missing or unreadable cache: start empty
    }
    return new UsageCache(file, entries);
  }

  private static key(ref: SessionRef): string {
    return `${ref.agent}\0${ref.file}\0${ref.id}`;
  }

  get(ref: SessionRef, fp: string): CompactUsage[] | undefined {
    const key = UsageCache.key(ref);
    const e = this.entries[key];
    if (!e || e.fp !== fp || !Array.isArray(e.u)) return undefined;
    this.touched.add(key);
    return e.u;
  }

  set(ref: SessionRef, fp: string, u: CompactUsage[]): void {
    const key = UsageCache.key(ref);
    this.entries[key] = { fp, u };
    this.touched.add(key);
    this.dirty = true;
  }

  /**
   * Write the cache if anything changed. Entries not used this run are kept
   * while their file still exists (a run limited to one agent or a date
   * range must not throw away the rest), and dropped once it is gone.
   *
   * Who can read the file. On systems with POSIX file modes the folder is
   * created 0700 and the file 0600: the owner only. Windows has no such
   * modes (Node's `mode` and `chmod` only toggle the read-only attribute
   * there), so the file gets whatever access list its folder hands down.
   * The default folder is under `%LOCALAPPDATA%`, inside the user's profile,
   * which Windows already limits to that user, SYSTEM and administrators; a
   * folder named through `AGENT_SESSION_TRAIL_CACHE_DIR` or the `cache` option is
   * as private as whoever made it left it. Nothing here widens access, and
   * nothing here can narrow it without a native call, so on Windows the
   * choice of folder is the protection.
   */
  async save(): Promise<void> {
    for (const key of Object.keys(this.entries)) {
      if (this.touched.has(key)) continue;
      const file = key.split('\0')[1]!;
      try {
        await stat(file);
      } catch {
        delete this.entries[key];
        this.dirty = true;
      }
    }
    if (!this.dirty) return;
    const tmp = `${this.file}.${process.pid}.tmp`;
    try {
      await mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
      await writeFile(tmp, JSON.stringify({ format: CACHE_FORMAT, code: codeHash(), entries: this.entries }), { mode: 0o600 });
      await chmod(tmp, 0o600);
      await rename(tmp, this.file);
    } catch {
      // A cache that cannot be written only costs speed next time. The
      // temporary file must not stay behind, though: on Windows a rename
      // onto a file that another process holds open (a second `stats`
      // running, an antivirus scan, a backup tool) is refused, and every
      // such run would otherwise leave one more copy in the cache folder.
      await unlink(tmp).catch(() => undefined);
    }
  }
}

