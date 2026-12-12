import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { list } from '../fsutil.js';
import type { Attachment, SessionEvent, SessionRef, UnknownEvent } from '../schema.js';
import { arr, checkTypes, defined, isNum, isObj, isStr, obj, str, toIso, tryJson, unknownKeys, type Obj } from '../util.js';
import {
  BLOCK_TYPES, CHECKPOINT_KINDS, ENTRY_FIELDS, ENTRY_ROLES, JOURNAL_FIELDS, JOURNAL_TYPES, MANIFEST_FIELDS, META_USAGE_FIELDS,
  POINTER_FIELDS, PROJECTION_FIELDS, PROJECTION_OPS, PROJECTION_USAGE_FIELDS, SESSION_FIELDS, STATE_FIELDS, STORE_MINOR, UNIFIED_META_FIELDS,
} from './mistral-vibe-catalog.js';
import { CURRENT, META } from './mistral-vibe-find.js';
import type { ReadContext } from './types.js';

/**
 * Mistral Vibe's Unified session store, `<save_dir>/unified/<session id>/`:
 * every session of Vibe 2.26 (the default harness) and 3.x, and of 2.25.7 on
 * with `--experimental-harness`. Read from the source at v2.26.1 and at
 * v3.2.3 (35af010): harness/runtimes/python/python/
 * mistralai_vibe_local_harness/vibe/_storage.py (the store, format
 * `mistral.vibe.unified-session-store/v1`, minors up to 12),
 * _session_log.py (the log layout), _projection.py (history entries and
 * token totals), session_protocol.py (the public state), and
 * vibe/app_server/_session_data_store.py with SessionMetadata in
 * vibe/core/types.py (the app server's `meta.json`).
 *
 * The folder holds the app server's `meta.json` (title, git, cwd, config)
 * and the runtime's store. The store's public projection is the
 * transcript as Vibe shows it, so this is what is read:
 * - Generation layout: `CURRENT` names `generations/<16 digits>/`, whose
 *   `manifest.json` names `projection-state.json` (a camel-case
 *   PublicSessionState under `snapshot`) and the journal segment that
 *   continues it. Since store minor 4 the history entries live in pooled
 *   chunks, `chunks/<sha256>.json` or gzip `.json.gz` (minor 11), JSON
 *   arrays concatenated in the order the manifest lists them into
 *   `snapshot.history.entries`. Earlier minors keep them in the document.
 * - Log layout (minor 12, `CURRENT` says `layout: "log"`; Vibe 3.2.3 reads it
 *   and writes none yet): the newest `logs/<16 digits>-<32 hex>.jsonl`, its
 *   last `checkpoint` record naming documents in `documents/`, then the
 *   records after it.
 * - Journal replay, as `_apply_journal` does: `projection_advanced` replaces
 *   the snapshot, `projection_delta` applies its ops (`append_entry`,
 *   `replace_entry` and `remove_entry` by entry id, `set_envelope`,
 *   `set_history_entries`), `session_relocated` applies its ops and moves
 *   the cwd. A torn last line is not a record. Digests and sequence chains
 *   are Vibe's own integrity checks and are not verified here; a record
 *   that cannot be applied becomes an `unknown` event and the rest is read.
 *   Other journal records are the runtime's recovery state (Core inputs,
 *   actions, receipts): kept as `meta` events.
 * Documents and journals are read whole (the projection replaces entries
 * by id), up to 64 MiB each, Vibe's own document cap.
 *
 * Usage: `snapshot.session.tokenUsage`, which the projector sums over every
 * committed reply and compaction call of this session (`_projection.py`
 * apply: `previous + usage` per reply, `_add_token_usage` per compaction),
 * never its subagents' calls (each subagent is a session of its own
 * folder). `cachedInputTokens` is the part of `inputTokens` the provider
 * served from cache ("a subset", app_server models.py TokenUsage), so
 * input = inputTokens - cachedInputTokens, cacheRead = cachedInputTokens;
 * output = outputTokens. One event per session at `updatedAt`, dedupe key
 * `mistral-vibe:<session id>`, no model (one total across model switches),
 * no cost (Vibe stores only an estimate). Forks, rewinds into a new
 * session, `/clear` and the import of a 2.x folder all start a session with
 * no usage (`_imported_public_state` builds a fresh PublicSession), and an
 * in-place rewind keeps the calls it cut, which were billed, so nothing is
 * counted twice. Where the store cannot be read, the app server's
 * `meta.json` `token_usage` (3.2.3 on, "last saved measurements, not
 * crash-current") stands in; sessions of the experimental target runtime
 * keep their own files in `target/` (a format of a closed package, not
 * read), so that value is all there is for them.
 *
 * Entries: `message` (roles user, assistant, and context: input the host
 * sent, read as an injected user message), `reasoning`, `effect` (a tool
 * call; its result once `state.status` is completed, failed, skipped or
 * cancelled), `checkpoint` (kind compaction or summary: a `compaction`
 * event; a failed compaction: `agent_error`; model, agent, resume, rewind
 * and recovery markers: `meta`), `notice` (`meta`, or `agent_error` at level
 * error). `line` is the entry's 1-based position in the history; records
 * about the store itself carry line 1.
 */
const STORE_CAP = 64 * 1024 * 1024;
const DIGEST = /^[0-9a-f]{64}$/;
const GENERATION = /^[0-9]{16}$/;
const JOURNAL_PATH = /^journal\/[0-9]{16}\.jsonl$/;
const LOG_FILE = /^([0-9]{16})-([0-9a-f]{32})\.jsonl$/;
const PROJECTION_RECORDS = new Set(['projection_advanced', 'projection_delta', 'session_relocated']);

type Doc = { value: unknown; text: string } | { error: UnknownEvent };

async function readDoc(path: string, label: string): Promise<Doc> {
  try {
    const s = await stat(path);
    if (s.size > STORE_CAP) return { error: { kind: 'unknown', line: 1, reason: 'line_too_long', type: label, detail: `${label} is ${s.size} bytes` } };
    const text = await readFile(path, 'utf8');
    const value = tryJson(text);
    if (value === undefined) return { error: { kind: 'unknown', line: 1, reason: 'invalid_json', type: label, raw: text.slice(0, 4096) } };
    return { value, text };
  } catch (err) {
    return { error: { kind: 'unknown', line: 1, reason: 'read_error', type: label, detail: err instanceof Error ? err.message : String(err) } };
  }
}

/** One file name, as the manifest's `path` must be (StoredFileV1.validate_path). */
const fileName = (v: unknown): string | undefined => {
  const s = str(v);
  return s && s !== '.' && s !== '..' && !/[\\/]/.test(s) ? s : undefined;
};

/** A pooled chunk: plain, else gzip; a JSON array of history items. */
async function readChunk(root: string, digest: string): Promise<unknown[] | string> {
  if (!DIGEST.test(digest)) return `invalid chunk name ${digest}`;
  let body: Buffer;
  try {
    body = await readFile(join(root, digest + '.json'));
  } catch {
    try {
      body = gunzipSync(await readFile(join(root, digest + '.json.gz')), { maxOutputLength: STORE_CAP });
    } catch (err) {
      return `chunk ${digest}: ${err instanceof Error ? err.message : String(err)}`;
    }
  }
  const items = arr(tryJson(body.toString('utf8')));
  return items ?? `chunk ${digest} is not a JSON array`;
}

interface Store {
  /** The projection's snapshot without its entries. */
  envelope: Obj;
  entries: unknown[];
  /** The runtime state's session metadata and identity, when readable. */
  runtime?: Obj;
  cwd?: string;
}

interface Published {
  projection?: Obj;
  runtime?: Obj;
}

/** The projection (with its history refilled from chunks) and the runtime state a manifest or checkpoint names. */
async function* readPublished(sessionRoot: string, docDir: string, descriptor: Obj, ctx: ReadContext, out: Published): AsyncGenerator<SessionEvent> {
  const projection = obj(descriptor.projection_state);
  const projectionPath = fileName(projection?.path);
  if (!projection || !projectionPath) {
    yield { kind: 'unknown', line: 1, reason: 'malformed_record', type: 'manifest', raw: descriptor, detail: 'no projection_state document' };
    return;
  }
  const doc = await readDoc(join(docDir, projectionPath), 'projection');
  if ('error' in doc) {
    ctx.report({ type: 'projection', status: 'invalid', unknownFields: [] });
    yield doc.error;
    return;
  }
  const value = obj(doc.value);
  const snapshot = obj(value?.snapshot);
  const history = obj(snapshot?.history);
  if (!value || !snapshot || !history) {
    ctx.report({ type: 'projection', status: 'invalid', unknownFields: [] });
    yield { kind: 'unknown', line: 1, reason: 'malformed_record', type: 'projection', detail: 'no snapshot.history' };
    return;
  }
  const chunks = projection.chunks;
  if (chunks !== undefined && chunks !== null) {
    const items: unknown[] = [];
    for (const digest of arr(chunks) ?? []) {
      const chunk = await readChunk(join(sessionRoot, 'chunks'), String(digest));
      if (typeof chunk === 'string') {
        // The envelope (and its token totals) still reads; only the history is cut short.
        yield { kind: 'unknown', line: 1, reason: 'read_error', type: 'chunk', detail: chunk };
        break;
      }
      items.push(...chunk);
    }
    history.entries = items;
  }
  out.projection = value;
  const runtime = obj(descriptor.runtime_state);
  const runtimePath = fileName(runtime?.path);
  if (runtimePath) {
    const rdoc = await readDoc(join(docDir, runtimePath), 'runtime-state');
    if ('value' in rdoc && isObj(rdoc.value)) out.runtime = rdoc.value;
  }
}

/** Journal or log lines from `text`, without the torn tail a crash can leave (a line counts once its newline is written). */
function journalLines(text: string): { line: number; text: string }[] {
  const parts = text.split('\n');
  parts.pop();
  return parts.map((t, i) => ({ line: i + 1, text: t })).filter((p) => p.text.trim() !== '');
}

class Replay {
  constructor(private readonly store: Store, private readonly ctx: ReadContext) {}

  /** Apply one journal record; returns the events it yields (meta for bookkeeping, unknown on failure). */
  record(rec: Obj, line: number): SessionEvent[] {
    const type = str(rec.type) ?? '<untyped>';
    const unknownFields = unknownKeys(rec, JOURNAL_FIELDS);
    if (!JOURNAL_TYPES.has(type)) {
      this.ctx.report({ type: 'journal:' + type, status: 'unknown', unknownFields });
      return [{ kind: 'unknown', line, reason: 'unknown_record_type', type, raw: rec }];
    }
    if (!PROJECTION_RECORDS.has(type)) {
      this.ctx.report({ type: 'journal:' + type, status: 'passthrough', unknownFields });
      return [{ kind: 'meta', line, type: 'journal:' + type, raw: rec }];
    }
    const payload = obj(rec.payload);
    try {
      if (!payload) throw new Error('no payload');
      if (type === 'projection_advanced') {
        const snapshot = obj(payload.snapshot);
        if (!snapshot) throw new Error('no snapshot');
        this.setSnapshot(snapshot);
      } else {
        for (const op of arr(payload.delta) ?? []) this.op(obj(op) ?? {}, unknownFields);
        if (type === 'session_relocated') {
          const cwd = str(obj(payload.metadata)?.cwd);
          if (cwd) this.store.cwd = cwd;
        }
      }
    } catch (err) {
      this.ctx.report({ type: 'journal:' + type, status: 'invalid', unknownFields });
      return [{ kind: 'unknown', line, reason: 'malformed_record', type: 'journal:' + type, raw: rec, detail: err instanceof Error ? err.message : String(err) }];
    }
    this.ctx.report({ type: 'journal:' + type, status: 'mapped', unknownFields: [...new Set(unknownFields)] });
    return [];
  }

  setSnapshot(snapshot: Obj): void {
    const history = obj(snapshot.history);
    this.store.entries = arr(history?.entries) ?? [];
    this.store.envelope = snapshot;
  }

  private op(op: Obj, unknownFields: string[]): void {
    const kind = str(op.op);
    const entries = this.store.entries;
    switch (kind) {
      case 'append_entry':
        entries.push(op.entry);
        return;
      case 'replace_entry': {
        const i = entries.findIndex((e) => isObj(e) && e.id === op.id);
        if (i < 0) throw new Error(`replace_entry names an absent entry ${String(op.id)}`);
        entries[i] = op.entry;
        return;
      }
      case 'remove_entry': {
        const kept = entries.filter((e) => !(isObj(e) && e.id === op.id));
        if (kept.length === entries.length) throw new Error(`remove_entry names an absent entry ${String(op.id)}`);
        this.store.entries = kept;
        return;
      }
      case 'set_envelope': {
        const state = obj(op.state);
        if (!state) throw new Error('set_envelope without a state');
        this.store.envelope = state;
        return;
      }
      case 'set_history_entries':
        this.store.entries = [...(arr(op.entries) ?? [])];
        return;
      default:
        if (!PROJECTION_OPS.has(kind ?? '')) unknownFields.push('payload.delta[].op:' + String(kind));
        throw new Error(`unknown projection op ${String(kind)}`);
    }
  }
}

/** Read the store's projection: the published generation or checkpoint, then the journal after it. */
async function* readStore(dir: string, pointer: Obj, ctx: ReadContext, store: Store): AsyncGenerator<SessionEvent> {
  const replay = new Replay(store, ctx);
  const published: Published = {};
  let records: { line: number; rec: Obj }[] = [];
  if (pointer.layout === 'log') {
    const logs = (await list(join(dir, 'logs')))
      .filter((e) => e.file && LOG_FILE.test(e.name))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const newest = logs.at(-1);
    if (!newest) {
      yield { kind: 'unknown', line: 1, reason: 'read_error', type: 'log', detail: 'session log is missing' };
      return;
    }
    const text = await readText(join(dir, 'logs', newest.name));
    if (typeof text !== 'string') {
      yield text;
      return;
    }
    const parsed: { line: number; rec: Obj }[] = [];
    for (const l of journalLines(text)) {
      const rec = obj(tryJson(l.text));
      if (rec) parsed.push({ line: l.line, rec });
      else {
        ctx.report({ type: '<invalid-json>', status: 'invalid', unknownFields: [] });
        yield { kind: 'unknown', line: l.line, reason: 'invalid_json', raw: l.text };
      }
    }
    let at = -1;
    for (let i = parsed.length - 1; i >= 0; i--) if (parsed[i]!.rec.type === 'checkpoint') { at = i; break; }
    const checkpoint = at < 0 ? undefined : obj(parsed[at]!.rec.payload);
    if (!checkpoint) {
      yield { kind: 'unknown', line: 1, reason: 'malformed_record', type: 'log', detail: 'session log has no checkpoint' };
      return;
    }
    ctx.report({ type: 'journal:checkpoint', status: 'mapped', unknownFields: unknownKeys(parsed[at]!.rec, JOURNAL_FIELDS) });
    yield* readPublished(dir, join(dir, 'documents'), checkpoint, ctx, published);
    records = parsed.slice(at + 1);
  } else {
    const generation = str(pointer.generation);
    if (!generation || !GENERATION.test(generation)) {
      yield { kind: 'unknown', line: 1, reason: 'malformed_record', type: 'pointer', raw: pointer, detail: 'no generation' };
      return;
    }
    const genDir = join(dir, 'generations', generation);
    const mdoc = await readDoc(join(genDir, 'manifest.json'), 'manifest');
    const manifest = 'value' in mdoc ? obj(mdoc.value) : undefined;
    if (!manifest) {
      ctx.report({ type: 'manifest', status: 'invalid', unknownFields: [] });
      yield 'error' in mdoc ? mdoc.error : { kind: 'unknown', line: 1, reason: 'not_an_object', type: 'manifest' };
      return;
    }
    ctx.report({ type: 'manifest', status: 'mapped', unknownFields: unknownKeys(manifest, MANIFEST_FIELDS) });
    yield* readPublished(dir, genDir, manifest, ctx, published);
    const segment = str(obj(manifest.recovery_journal_segment)?.path);
    if (segment && JOURNAL_PATH.test(segment)) {
      const text = await readText(join(dir, ...segment.split('/')));
      if (typeof text !== 'string') yield text;
      else {
        for (const l of journalLines(text)) {
          const rec = obj(tryJson(l.text));
          if (rec) records.push({ line: l.line, rec });
          else {
            ctx.report({ type: '<invalid-json>', status: 'invalid', unknownFields: [] });
            yield { kind: 'unknown', line: l.line, reason: 'invalid_json', raw: l.text };
          }
        }
      }
    } else if (segment !== undefined) {
      yield { kind: 'unknown', line: 1, reason: 'malformed_record', type: 'manifest', detail: `journal segment ${segment}` };
    }
  }
  if (!published.projection) return;
  reportProjection(published.projection, ctx);
  replay.setSnapshot(obj(published.projection.snapshot)!);
  if (published.runtime) {
    store.runtime = published.runtime;
    const cwd = str(obj(published.runtime.session_metadata)?.cwd);
    if (cwd) store.cwd = cwd;
  }
  for (const { line, rec } of records) yield* replay.record(rec, line);
}

async function readText(path: string): Promise<string | UnknownEvent> {
  try {
    const s = await stat(path);
    if (s.size > STORE_CAP) return { kind: 'unknown', line: 1, reason: 'line_too_long', detail: `${path} is ${s.size} bytes` };
    return await readFile(path, 'utf8');
  } catch (err) {
    return { kind: 'unknown', line: 1, reason: 'read_error', detail: err instanceof Error ? err.message : String(err) };
  }
}

function reportProjection(value: Obj, ctx: ReadContext): void {
  const unknownFields = unknownKeys(value, PROJECTION_FIELDS);
  const snapshot = obj(value.snapshot) ?? {};
  unknownFields.push(...unknownKeys(snapshot, STATE_FIELDS, 'snapshot.'));
  const session = obj(snapshot.session) ?? {};
  unknownFields.push(...unknownKeys(session, SESSION_FIELDS, 'snapshot.session.'));
  const usage = obj(session.tokenUsage);
  if (usage) {
    unknownFields.push(...unknownKeys(usage, PROJECTION_USAGE_FIELDS, 'snapshot.session.tokenUsage.'));
    checkTypes(usage, [...PROJECTION_USAGE_FIELDS], isNum, 'snapshot.session.tokenUsage.', unknownFields);
  } else if (session.tokenUsage !== undefined && session.tokenUsage !== null) unknownFields.push('snapshot.session.tokenUsage:type');
  ctx.report({ type: 'projection', status: 'mapped', unknownFields });
}

const count = (v: unknown): number | undefined => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : undefined);

/** input, output and cached from a usage object in either case convention; undefined unless input and output are counts. */
function usageOf(u: Obj | undefined, camel: boolean): { input: number; output: number; cached?: number } | undefined {
  if (!u) return undefined;
  const input = count(camel ? u.inputTokens : u.input_tokens);
  const output = count(camel ? u.outputTokens : u.output_tokens);
  const cached = count(camel ? u.cachedInputTokens : u.cached_input_tokens);
  if (input === undefined || output === undefined) return undefined;
  return cached === undefined ? { input, output } : { input, output, cached };
}

export async function* readUnified(ref: SessionRef, ctx: ReadContext): AsyncGenerator<SessionEvent> {
  const dir = ref.file;
  let meta: Obj | undefined;
  const metaDoc = await readDoc(join(dir, META), 'metadata');
  const metaMissing = 'error' in metaDoc && metaDoc.error.reason === 'read_error' && /ENOENT/.test(metaDoc.error.detail ?? '');
  if ('value' in metaDoc && isObj(metaDoc.value)) {
    meta = metaDoc.value;
    const unknownFields = unknownKeys(meta, UNIFIED_META_FIELDS);
    for (const k of ['token_usage', 'context_usage']) {
      const u = obj(meta[k]);
      if (u) {
        unknownFields.push(...unknownKeys(u, META_USAGE_FIELDS, k + '.'));
        checkTypes(u, [...META_USAGE_FIELDS], isNum, k + '.', unknownFields);
      }
    }
    ctx.report({ type: 'metadata', status: 'mapped', unknownFields });
  } else if (!metaMissing) {
    ctx.report({ type: 'metadata', status: 'invalid', unknownFields: [] });
    yield 'error' in metaDoc ? metaDoc.error : { kind: 'unknown', line: 1, reason: 'not_an_object', type: 'metadata' };
  }

  const store: Store = { envelope: {}, entries: [] };
  const held: SessionEvent[] = [];
  let storeRead = false;
  const pointerDoc = await readDoc(join(dir, CURRENT), 'pointer');
  const pointerMissing = 'error' in pointerDoc && pointerDoc.error.reason === 'read_error' && /ENOENT/.test(pointerDoc.error.detail ?? '');
  if ('value' in pointerDoc && isObj(pointerDoc.value)) {
    const pointer = pointerDoc.value;
    const unknownFields = unknownKeys(pointer, POINTER_FIELDS);
    const minor = pointer.store_format_minor;
    if (typeof minor === 'number' && minor > STORE_MINOR) unknownFields.push(`store_format_minor:${minor}`);
    if (pointer.store_format !== undefined && pointer.store_format !== 'mistral.vibe.unified-session-store/v1') unknownFields.push(`store_format:${String(pointer.store_format)}`);
    ctx.report({ type: 'pointer', status: 'mapped', unknownFields });
    for await (const e of readStore(dir, pointer, ctx, store)) held.push(e);
    storeRead = isObj(store.envelope.session);
  } else if (!pointerMissing) {
    ctx.report({ type: 'pointer', status: 'invalid', unknownFields: [] });
    held.push('error' in pointerDoc ? pointerDoc.error : { kind: 'unknown', line: 1, reason: 'not_an_object', type: 'pointer' });
  } else if ((await list(dir)).some((e) => e.dir && e.name === 'target')) {
    held.push({ kind: 'meta', line: 1, type: 'target-runtime', raw: { folder: 'target', read: false } });
  }

  const session = obj(store.envelope.session) ?? {};
  const identity = obj(store.runtime?.identity);
  const projected = usageOf(obj(session.tokenUsage), true);
  const saved = usageOf(obj(meta?.token_usage), false);
  // The store is the record; meta.json's copy is only a stand-in when there is no readable store.
  const usage = storeRead ? projected : saved;
  const sessionId = str(session.id) ?? str(meta?.session_id) ?? ref.id;
  yield defined({
    kind: 'session_info' as const, line: 1,
    timestamp: toIso(session.createdAt) ?? str(meta?.start_time),
    sessionId,
    parentSessionId: str(session.parentSessionId) ?? str(identity?.parent_session_id) ?? str(meta?.parent_session_id),
    subagent: identity?.kind === 'subagent' ? defined({ depth: count(identity.depth) }) : undefined,
    cwd: str(obj(meta?.environment)?.working_directory) ?? store.cwd,
    gitBranch: str(meta?.git_branch), gitCommit: str(meta?.git_commit),
    title: str(session.title) ?? str(meta?.title),
    model: str(obj(meta?.config)?.model_name),
    usageRecorded: usage !== undefined || storeRead ? undefined : false,
  });
  yield* held;
  yield* entryEvents(store.entries, ctx);
  if (usage) {
    const split = usage.cached !== undefined && usage.cached <= usage.input;
    yield defined({
      kind: 'usage' as const, line: 1,
      timestamp: (projected ? toIso(session.updatedAt) : undefined) ?? str(meta?.end_time),
      usage: { input: split ? usage.input - usage.cached! : usage.input, output: usage.output, cacheRead: split ? usage.cached! : 0, cacheWrite: 0 },
      dedupeKey: 'mistral-vibe:' + sessionId,
    });
  }
}

function blocksOf(content: unknown, attachments: Attachment[], unknownFields: string[]): string {
  const texts: string[] = [];
  for (const b of arr(content) ?? []) {
    if (!isObj(b)) continue;
    const type = str(b.type) ?? '<untyped>';
    if (!BLOCK_TYPES.has(type)) unknownFields.push('block:' + type);
    if (type === 'text') texts.push(str(b.text) ?? '');
    else if (type === 'image') attachments.push(defined({ type: 'image' as const, mediaType: str(obj(b.attachment)?.mimeType) ?? str(b.mimeType) }));
    else if (type === 'resource') {
      const r = obj(b.resource);
      attachments.push(defined({ type: 'file' as const, mediaType: str(r?.mediaType) ?? str(r?.mimeType), source: str(r?.uri) }));
    } else if (type === 'resource_link') attachments.push(defined({ type: 'file' as const, mediaType: str(b.mimeType), source: str(b.uri) }));
    else attachments.push({ type: 'other' });
  }
  return texts.join('\n');
}

/** A settled effect's text: `outputText`, else the text parts of `output.content` (`effect_output_text`). */
function effectText(state: Obj): string {
  const text = str(state.outputText);
  if (text !== undefined) return text;
  const output = state.output;
  if (typeof output === 'string') return output;
  return (arr(obj(output)?.content) ?? []).flatMap((b) => (isObj(b) && b.type === 'text' && isStr(b.text) ? [b.text as string] : [])).join('\n');
}

function* entryEvents(entries: unknown[], ctx: ReadContext): Generator<SessionEvent> {
  for (const [i, value] of entries.entries()) {
    const line = i + 1;
    const entry = obj(value);
    if (!entry) {
      ctx.report({ type: '<not-an-object>', status: 'invalid', unknownFields: [] });
      yield { kind: 'unknown', line, reason: 'not_an_object', raw: value };
      continue;
    }
    const type = str(entry.type) ?? '<untyped>';
    const known = ENTRY_FIELDS[type];
    if (!known) {
      ctx.report({ type, status: 'unknown', unknownFields: [] });
      yield { kind: 'unknown', line, reason: 'unknown_record_type', type, raw: entry };
      continue;
    }
    const unknownFields = unknownKeys(entry, known);
    const timestamp = toIso(entry.createdAt);
    const base = defined({ line, timestamp, recordId: str(entry.id) });
    let reportType = type;
    let status: 'mapped' | 'passthrough' | 'unknown' = 'mapped';
    const out: SessionEvent[] = [];
    if (type === 'message') {
      const role = str(entry.role) ?? '<none>';
      reportType = 'message:' + role;
      if (!ENTRY_ROLES.has(role)) {
        status = 'unknown';
        out.push({ ...base, kind: 'unknown', reason: 'unknown_record_type', type: reportType, raw: entry });
      } else {
        const attachments: Attachment[] = [];
        const text = blocksOf(entry.content, attachments, unknownFields);
        out.push(defined({
          ...base, kind: 'message' as const, role: role === 'context' ? ('user' as const) : (role as 'user' | 'assistant' | 'system'), text,
          messageId: str(entry.id), injected: role === 'context' || undefined, attachments: attachments.length ? attachments : undefined,
        }));
      }
    } else if (type === 'reasoning') {
      const text = str(entry.text) || (arr(entry.summary) ?? []).filter(isStr).join('\n');
      out.push(defined({ ...base, kind: 'reasoning' as const, text, messageId: str(entry.relatedEntryId) ?? undefined }));
    } else if (type === 'effect') {
      const detail = obj(entry.detail) ?? {};
      const state = obj(entry.state) ?? {};
      const name = str(detail.toolName) ?? str(entry.title) ?? '<unnamed>';
      const callId = str(entry.toolCallId) ?? str(entry.id) ?? 'vibe-effect:' + line;
      out.push(defined({ ...base, kind: 'tool_call' as const, callId, name, input: detail.input ?? {}, toolType: str(detail.kind) === 'subagent' ? 'subagent' : undefined }));
      const st = str(state.status);
      if (st === 'completed' || st === 'failed' || st === 'skipped' || st === 'cancelled') {
        const error = obj(state.error);
        const message = str(error?.message) ?? str(state.reason);
        const text = effectText(state);
        const output = st === 'completed' ? text : [message, text].filter((s) => s).join('\n');
        const child = str(detail.childSessionId);
        out.push(defined({
          ...base, kind: 'tool_result' as const, callId, name, output, isError: st === 'completed' ? undefined : true,
          details: child ? { childSessionId: child } : undefined,
        }));
      } else if (st !== undefined && st !== 'running') unknownFields.push('state.status:' + st);
    } else if (type === 'checkpoint') {
      const kind = str(entry.kind) ?? '<none>';
      reportType = 'checkpoint:' + kind;
      const details = obj(entry.details) ?? {};
      if (!CHECKPOINT_KINDS.has(kind)) unknownFields.push('kind:' + kind);
      if (kind === 'compaction' && obj(details.error)) {
        out.push(defined({ ...base, kind: 'agent_error' as const, message: str(entry.message) ?? 'Context compaction failed', code: str(obj(details.error)?.code) }));
      } else if (kind === 'compaction' && entry.generationStatus === 'completed') {
        out.push(defined({ ...base, kind: 'compaction' as const, trigger: str(details.trigger) }));
      } else if (kind === 'summary') {
        out.push(defined({ ...base, kind: 'compaction' as const, summary: str(details.summary), trigger: 'summary' }));
      } else {
        status = 'passthrough';
        out.push({ ...base, kind: 'meta', type: reportType, raw: entry });
      }
    } else {
      // notice
      if (entry.level === 'error') out.push(defined({ ...base, kind: 'agent_error' as const, message: str(entry.message) ?? '' }));
      else {
        status = 'passthrough';
        out.push({ ...base, kind: 'meta', type: 'notice', raw: entry });
      }
    }
    ctx.report({ type: reportType, status, unknownFields: [...new Set(unknownFields)] });
    yield* out;
  }
}
