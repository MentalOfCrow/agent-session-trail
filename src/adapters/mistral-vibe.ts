import { open } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pathsFingerprint } from '../fsutil.js';
import type { Attachment, SessionEvent, UnknownEvent } from '../schema.js';
import { arr, bool, checkTypes, defined, isObj, isStr, num, obj, str, tryJson, unknownKeys, type Obj } from '../util.js';
import { readJsonl } from './jsonl.js';
import { FUNCTION_FIELDS, MESSAGE_FIELDS, MESSAGE_ROLES, META_FIELDS, NULLABLE_STATS, STATS_FIELDS, TOOL_FIELDS } from './mistral-vibe-catalog.js';
import { findVibe, isUnifiedRef, legacyFolderOf, META, readMetaHead, unifiedFiles, vibeClaims, vibeRefFor } from './mistral-vibe-find.js';
import { readUnified } from './mistral-vibe-unified.js';
import type { Adapter, ReadContext, RecordParser, RecordResult } from './types.js';

/**
 * Mistral Vibe (mistralai/mistral-vibe, Apache-2.0), every 2.x and 3.x
 * release. Read from the source at each release tag (v2.0.0 to v2.26.1, then
 * v3.0.0 to v3.2.3 at 35af010); no real Vibe file has been read. Two layouts,
 * one adapter (locations in mistral-vibe-find.ts):
 *
 * 1. 2.x session folders (this file), written by Vibe 2.0 to 2.25 and by 2.26
 *    with `--legacy-harness`. Vibe 3.0 removed that engine and only imports
 *    such folders into a new Unified session on resume
 *    (vibe/app_server/_legacy_import.py). SessionLogger.save_interaction
 *    appends LLMMessage objects (`model_dump(exclude_none=True)`, system
 *    prompt left out) to `messages.jsonl`, then atomically replaces
 *    `meta.json` with SessionMetadata, the cumulative AgentStats and the
 *    config (vibe/core/session/session_logger.py).
 *
 *    Usage: one event per folder from `stats`, at `end_time`, never per call
 *    (no per-call counts are written), and no model (one total across model
 *    switches). `session_cost` is Vibe's estimate at the current price list,
 *    not a charge: not used as cost. The last-turn and derived totals are
 *    repeats of the session totals: not counted.
 *    Cache: since v2.23.2 `session_cached_tokens` is the part of
 *    `session_prompt_tokens` the provider served from cache
 *    (LLMUsage.cached_tokens, "a subset of prompt_tokens", vibe/core/types.py),
 *    so input = prompt - cached and cacheRead = cached. Earlier files have no
 *    split: input is the prompt total as written and cacheRead 0. Inference:
 *    that input may include cached tokens (as with Cursor's counts).
 *    Carried totals: compaction (AgentLoop.compact before 2.24, the
 *    compaction manager through 2.23, auto-compaction included) and a TUI
 *    rewind start a new folder through `_reset_session` without resetting
 *    AgentStats, and the new folder's meta.json names the old one in
 *    `parent_session_id` (v2.9.0 on; v2.9.6 agent_loop.py compact,
 *    rewind/manager.py rewind_to_message). Each folder's totals then include
 *    every earlier folder's. So when a folder's parent is found among the
 *    sibling folders and every counter of the parent (steps, prompt,
 *    completion, cached, tool calls) is at most the child's, the child
 *    emits its own totals minus the parent's. Inference: an ACP fork
 *    (AgentLoop.fork) also names its parent but starts from fresh stats; a
 *    fork whose every counter outgrew its parent's would be read as a
 *    carried total and under-counted. Not covered: 2.0 to 2.8 write no
 *    `parent_session_id`, so their compaction children count their parents'
 *    totals again; `/clear` starts fresh stats and links no parent (no
 *    overlap). Vibe's own gap: v2.9.6 resumes a folder with fresh AgentStats
 *    (agent_loop.py, cli.py never restores them), so meta.json loses the
 *    tokens before a resume; later 2.x restores them (app_server
 *    _apply_stored_stats). 2.24 to 2.26 compact in place instead: a user
 *    message with `context_boundary: "compaction"` (compaction/manager.py),
 *    read as a `compaction` event.
 *    Dedupe key `mistral-vibe:<session id>`.
 *
 *    Messages: roles user, assistant, system and tool. `reasoning_signature`
 *    (2.2), `reasoning_state` (2.9) and `reasoning_payloads` (2.24.1) mark
 *    reasoning as encrypted. Line numbers are lines of `messages.jsonl`;
 *    metadata events carry line 1 of `meta.json`. 2.0 wrote naive local times
 *    (`datetime.now().isoformat()`): passed through as written.
 *
 * 2. The Unified store, `unified/<session id>/` (mistral-vibe-unified.ts):
 *    every session of 2.26 by default and of 3.x, and of 2.25.7 on with
 *    `--experimental-harness`.
 */
export const mistralVibe: Adapter = {
  agent: 'mistral-vibe',
  find: findVibe,
  refFor: vibeRefFor,
  claims: vibeClaims,
  /**
   * 2.x: the transcript, meta.json, and the parent folder's meta.json when
   * there is one (its totals are subtracted). Unified: the pointer, the app
   * server's meta.json and every journal and log file (generations and
   * chunks are written once and named by the pointer).
   */
  fingerprint: async (ref) => {
    if (isUnifiedRef(ref)) return pathsFingerprint(await unifiedFiles(ref.file));
    const dir = dirname(ref.file);
    const files = [ref.file, join(dir, META)];
    const parent = (await readMetaHead(join(dir, META))).parentSessionId;
    const parentDir = parent === undefined ? undefined : await legacyFolderOf(dirname(dir), parent);
    if (parentDir !== undefined) files.push(join(parentDir, META));
    const fp = await pathsFingerprint(files);
    // A parent that appears or goes away changes the result as well.
    return fp && { key: `${fp.key}|${parent ?? ''}|${parentDir === undefined ? '-' : 'p'}`, newestMs: fp.newestMs };
  },
  read: (ref, ctx) => (isUnifiedRef(ref) ? readUnified(ref, ctx) : readLegacy(ref, ctx)),
};

/** A count of tokens or calls: a non-negative safe integer. */
export function token(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

type MetaRead = { value: Obj } | { error: UnknownEvent };

/**
 * meta.json, read once with a byte cap (it is replaced atomically, but a
 * cap still holds if something rewrites it in place while it is read).
 */
async function readMeta(path: string, cap: number): Promise<MetaRead> {
  try {
    const file = await open(path, 'r');
    try {
      const { size } = await file.stat();
      if (size > cap) return { error: { kind: 'unknown', line: 1, reason: 'line_too_long', detail: `meta.json is ${size} bytes` } };
      const buffer = Buffer.alloc(size + 1);
      let length = 0;
      while (length < buffer.length) {
        const { bytesRead } = await file.read(buffer, length, buffer.length - length, null);
        if (bytesRead === 0) break;
        length += bytesRead;
      }
      if (length > size) return { error: { kind: 'unknown', line: 1, reason: 'read_error', detail: 'meta.json grew during the read; retry for a complete snapshot' } };
      const text = buffer.subarray(0, length).toString('utf8');
      const value = obj(tryJson(text));
      return value ? { value } : { error: { kind: 'unknown', line: 1, reason: 'malformed_record', type: 'metadata', raw: text } };
    } finally {
      await file.close();
    }
  } catch (err) {
    return { error: { kind: 'unknown', line: 1, reason: 'read_error', detail: err instanceof Error ? err.message : String(err) } };
  }
}

/** Counters compared to tell carried totals from fresh ones, with the token totals among them. */
const COUNTERS = [
  'steps', 'session_prompt_tokens', 'session_completion_tokens', 'session_cached_tokens', 'tool_calls_agreed',
  'tool_calls_rejected', 'tool_calls_hook_denied', 'tool_calls_failed', 'tool_calls_succeeded',
];

/** The parent's stats when the child's totals carry them (every counter at least the parent's), else undefined. */
function carriedFrom(child: Obj, parent: Obj | undefined): Obj | undefined {
  if (!parent) return undefined;
  for (const k of COUNTERS) {
    const p = parent[k] === undefined ? 0 : token(parent[k]);
    const c = child[k] === undefined ? 0 : token(child[k]);
    if (p === undefined || c === undefined || p > c) return undefined;
  }
  return parent;
}

async function* readLegacy(ref: Parameters<Adapter['read']>[0], ctx: ReadContext): AsyncGenerator<SessionEvent> {
  const dir = dirname(ref.file);
  const cap = ctx.maxLineBytes ?? 4 * 1024 * 1024;
  const meta = await readMeta(join(dir, META), cap);
  if ('error' in meta) {
    ctx.report({ type: 'metadata', status: 'invalid', unknownFields: [] });
    yield meta.error;
  } else {
    const metadata = meta.value;
    const unknownFields = unknownKeys(metadata, META_FIELDS);
    const stats = obj(metadata.stats);
    if (stats) {
      unknownFields.push(...unknownKeys(stats, STATS_FIELDS, 'stats.'));
      checkTypes(stats, [...STATS_FIELDS], (v) => num(v) !== undefined || v === null, 'stats.', unknownFields);
      for (const k of STATS_FIELDS) if (stats[k] === null && !NULLABLE_STATS.has(k)) unknownFields.push(`stats.${k}:type`);
    } else if (metadata.stats !== undefined) unknownFields.push('stats:type');
    ctx.report({ type: 'metadata', status: 'mapped', unknownFields });
    const prompt = token(stats?.session_prompt_tokens);
    const completion = token(stats?.session_completion_tokens);
    const usageRecorded = prompt !== undefined && completion !== undefined;
    const sessionId = str(metadata.session_id);
    const parentSessionId = str(metadata.parent_session_id);
    yield defined({
      kind: 'session_info' as const, line: 1, timestamp: str(metadata.start_time),
      sessionId: sessionId ?? ref.id, parentSessionId, cwd: str(obj(metadata.environment)?.working_directory),
      gitBranch: str(metadata.git_branch), gitCommit: str(metadata.git_commit),
      title: str(metadata.title), usageRecorded,
    });
    if (stats && prompt !== undefined && completion !== undefined) {
      let parentStats: Obj | undefined;
      if (parentSessionId !== undefined) {
        const parentDir = await legacyFolderOf(dirname(dir), parentSessionId);
        const parentMeta = parentDir === undefined ? undefined : await readMeta(join(parentDir, META), cap);
        parentStats = parentMeta && 'value' in parentMeta && str(parentMeta.value.session_id) === parentSessionId ? obj(parentMeta.value.stats) : undefined;
      }
      const carried = carriedFrom(stats, parentStats);
      const less = (k: string): number => (carried ? (token(carried[k]) ?? 0) : 0);
      const ownPrompt = prompt - less('session_prompt_tokens');
      const ownCompletion = completion - less('session_completion_tokens');
      const cachedTotal = token(stats.session_cached_tokens);
      const ownCached = cachedTotal === undefined ? undefined : cachedTotal - less('session_cached_tokens');
      const split = ownCached !== undefined && ownCached >= 0 && ownCached <= ownPrompt;
      yield defined({
        kind: 'usage' as const, line: 1, timestamp: str(metadata.end_time),
        usage: { input: split ? ownPrompt - ownCached : ownPrompt, output: ownCompletion, cacheRead: split ? ownCached : 0, cacheWrite: 0 },
        dedupeKey: sessionId ? 'mistral-vibe:' + sessionId : undefined,
      });
    }
  }
  yield* readJsonl(ref, ctx, new VibeMessages());
}

function imagesOf(value: unknown): Attachment[] {
  const out: Attachment[] = [];
  for (const item of arr(value) ?? []) {
    if (!isObj(item)) continue;
    const source = obj(item.source);
    out.push(defined({ type: 'image' as const, mediaType: str(item.mime_type), source: str(source?.path) ?? str(item.path) }));
  }
  return out;
}

class VibeMessages implements RecordParser {
  readonly agentVersion = undefined;
  private readonly toolNames = new Map<string, string>();

  record(rec: Obj, line: number): RecordResult {
    const role = str(rec.role);
    const type = role ?? '<untyped>';
    const unknownFields = unknownKeys(rec, MESSAGE_FIELDS);
    if (!role || !MESSAGE_ROLES.has(role)) {
      return { type, status: 'unknown', unknownFields, events: [{ kind: 'unknown', line, reason: 'unknown_record_type', type, raw: rec }] };
    }
    checkTypes(rec, ['content', 'reasoning_content', 'name', 'tool_call_id', 'message_id', 'reasoning_signature', 'reasoning_message_id', 'input_text', 'context_boundary'], isStr, '', unknownFields);
    checkTypes(rec, ['reasoning_state', 'reasoning_payloads', 'tool_calls', 'images', 'resources'], Array.isArray, '', unknownFields);
    checkTypes(rec, ['tool_result', 'manual_shell'], isObj, '', unknownFields);
    checkTypes(rec, ['injected'], (v) => bool(v) !== undefined, '', unknownFields);
    if (rec.context_boundary !== undefined && rec.context_boundary !== 'compaction') unknownFields.push('context_boundary:' + String(rec.context_boundary));
    const events: SessionEvent[] = [];
    const text = str(rec.content) ?? '';
    const messageId = str(rec.message_id);
    if (rec.context_boundary === 'compaction') {
      // The in-place compaction envelope (2.24 to 2.26): the summary and the
      // earlier user messages, sent to the model in place of what it replaced.
      events.push(defined({ kind: 'compaction' as const, line, summary: text || undefined, recordId: messageId }));
      return { type: `${role}:compaction`, status: 'mapped', events, unknownFields };
    }
    const reasoning = str(rec.reasoning_content);
    const encrypted = str(rec.reasoning_signature) !== undefined || arr(rec.reasoning_state) !== undefined || (arr(rec.reasoning_payloads)?.length ?? 0) > 0;
    const calls = arr(rec.tool_calls) ?? [];
    const images = imagesOf(rec.images);
    if (role === 'tool') {
      const callId = str(rec.tool_call_id) ?? 'vibe-result:' + line;
      const name = this.toolNames.get(callId);
      this.toolNames.delete(callId);
      events.push(defined({ kind: 'tool_result' as const, line, callId, name: name ?? str(rec.name), output: text, orphan: name === undefined || undefined, attachments: images.length ? images : undefined }));
    } else {
      if (reasoning || encrypted) events.push(defined({ kind: 'reasoning' as const, line, text: reasoning ?? '', messageId, encrypted: encrypted || undefined }));
      if (text || images.length || (!calls.length && !reasoning && !encrypted)) {
        events.push(defined({ kind: 'message' as const, line, role: role as 'user' | 'assistant' | 'system', text, messageId, injected: rec.injected === true || undefined, attachments: images.length ? images : undefined }));
      }
    }
    for (const [i, value] of calls.entries()) {
      const tool = obj(value);
      const fn = obj(tool?.function);
      const prefix = 'tool_calls[].';
      if (tool) unknownFields.push(...unknownKeys(tool, TOOL_FIELDS, prefix));
      if (fn) {
        unknownFields.push(...unknownKeys(fn, FUNCTION_FIELDS, prefix + 'function.'));
        checkTypes(fn, ['name', 'arguments'], isStr, prefix + 'function.', unknownFields);
      }
      const name = str(fn?.name);
      if (!tool || tool.type !== 'function' || !name) {
        events.push({ kind: 'unknown', line, reason: 'malformed_record', type: 'tool_call', raw: value });
        continue;
      }
      const rawId = str(tool.id);
      const callId = rawId ?? 'vibe-call:' + line + ':' + i;
      if (rawId) this.toolNames.set(rawId, name);
      const args = str(fn?.arguments);
      const parsed = args === undefined ? {} : tryJson(args);
      const input = parsed === undefined ? args : parsed;
      events.push(defined({ kind: 'tool_call' as const, line, callId, name, input, messageId }));
    }
    return { type, status: 'mapped', events, unknownFields: [...new Set(unknownFields)] };
  }

  end(): SessionEvent[] { return []; }
}
