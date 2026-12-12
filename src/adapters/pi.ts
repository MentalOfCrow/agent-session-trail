import type { Attachment, SessionEvent, TokenUsage } from '../schema.js';
import { arr, checkTypes, defined, isNum, isObj, isStr, num, obj, str, unknownKeys, type Obj } from '../util.js';
import {
  CONTENT_FIELDS,
  CONTENT_TYPES,
  COST_FIELDS,
  DEFERRED_FIELDS,
  ENTRY_FIELDS,
  HEADER_FIELDS,
  MESSAGE_FIELDS,
  MESSAGE_ROLES,
  NESTED_CALL_FIELDS,
  NESTED_CALLS_FIELDS,
  REPLACEMENT_FIELDS,
  TOOL_FIELDS,
  TOOL_REFERENCE_FIELDS,
  USAGE_FIELDS,
} from './pi-catalog.js';
import { findPi, parentIdFromPath, piClaims, piFingerprint, piRefFor, piSniff } from './pi-find.js';
import { readJsonl } from './jsonl.js';
import type { Adapter, RecordParser, RecordResult } from './types.js';

/**
 * Pi (earendil-works/pi, read at 3d5c66a8c353f3806ce46e78ee0b9ff2153ea0e2,
 * docs/session-format.md and docs/message-types.md, writer in
 * coding-agent/src/core/session-manager.ts, types in ai/src/types.ts and
 * coding-agent/src/core/messages.ts; version 1 files from the writer at tags
 * v0.25.0, v0.26.0 and v0.30.2, the last release that wrote them).
 *
 * One JSONL file per session. Line 1 is a SessionHeader (id, timestamp, cwd,
 * version and an optional parentSession path); the other lines are entries in
 * an append-only tree linked by id/parentId. Every line is streamed in file
 * order and memory is bounded by one record. Versions 1 to 3 are read:
 * - Version 1 (Pi 0.30.2 and older) has no `version` in the header and no
 *   `id`/`parentId` on entries; a branch names its source in `branchedFrom`,
 *   a compaction points at `firstKeptEntryIndex`, and headers written before
 *   0.26.0 also carry the starting `provider`, `modelId` and `thinkingLevel`.
 *   `agentVersion` is "1" for such a file.
 * - Version 2 introduced the tree and version 3 renamed a message's
 *   `hookMessage` role to `custom`.
 * - Pi migrates an older file when it opens it and rewrites it as version 3
 *   (`migrateToCurrentVersion`, `_rewriteFile`): entries get fresh random ids,
 *   the header gets `version: 3`, and `branchedFrom`, `provider`, `modelId`
 *   and `thinkingLevel` stay in the header. Those keys are known at every
 *   version for that reason.
 *
 * Usage, mapped to the shared rule: Pi's `input` excludes cache reads and
 * writes (`input + output + cacheRead + cacheWrite = totalTokens`; the
 * providers subtract cache before storing, ai/src/providers
 * openai-completions.ts, openai-responses-shared.ts, google-generative-ai.ts),
 * so it is taken as written, except on messages older pi-ai builds wrote for
 * the Google, Vertex and OpenAI APIs, where `input` still held cache reads and
 * they are subtracted (`CACHE_IN_INPUT_UNTIL` below); `output` already includes `reasoning` and
 * `imageOutput`, which are subsets and are not added again; `cacheWrite1h` is
 * the one-hour subset of `cacheWrite`. `cost.total` is in US dollars (from the
 * model price table or, when `totalFromProvider` is set, the billed amount),
 * and is set on the event only when it is positive: a zero recorded cost means
 * "not priced", and `collectUsage` prices the call from its own table instead
 * (stats.ts). One usage event per assistant message with usage, per `usage`
 * entry (an extension or cache-warming operation), per compaction or branch
 * summary with usage, and per toolResult whose nested call used a model. The
 * latter three are kept as meta too so their `kind`, `firstKeptEntryId` and
 * other Pi-only fields remain visible.
 *
 * A usage object whose four counts and `cost.total` are all zero gives no
 * usage event: pi-ai writes exactly that on a request that failed or was
 * aborted before the provider answered (ai/src/api/lazy.ts
 * `createSetupErrorMessage`), and Pi's own compaction skips such messages as
 * holding no usage (compaction.ts `getAssistantUsage`). The failure itself
 * stays visible as an `agent_error`.
 *
 * Models: an assistant message's model is `responseModel` when present (the
 * concrete model the provider reported, ai/src/types.ts), else `model`, the
 * same order Pi's own cost breakdown uses (usage-totals.ts). A `usage` entry
 * names its own model. Usage on a toolResult, compaction or branch summary
 * has no model: Pi files all three under "Tools/summaries" without one
 * (usage-totals.ts), since a tool, an extension or a summarisation request
 * can each route to any model. `stats` uses Pi's recorded dollars for them and
 * lists them as unpriced when Pi recorded none.
 *
 * dedupeKey, from what a copy keeps rather than from the entry id. Entry ids
 * are 8 hex characters checked for collisions within one file only
 * (session-manager.ts `generateId`), so across a whole history two unrelated
 * calls can share one; and a version 1 file gets fresh random ids each time
 * Pi migrates it, so a branch and its source, migrated separately, hold the
 * same copied call under different ids. What every copy keeps is the message
 * object: v3 forks and clones write entries unchanged (`{...entry, parentId}`
 * in `createBranchedSession`, `forkFrom`), version 1 branches since 0.26.0
 * copy entries as they are, and the branches of 0.25.0 and older wrote each
 * copied message in a new entry with a new entry timestamp but the same
 * message. So:
 * - assistant message: `pi:<message.timestamp>:<provider>/<model>:<responseId>:<counts>`
 * - toolResult usage: `pi:tool:<message.timestamp>:<toolCallId>:<counts>`
 * - `usage` entry: `pi:usage:<entry timestamp>:<kind>:<provider>/<model>:<counts>`
 * - compaction and branch summary: `pi:<type>:<entry timestamp>:<counts>`
 * where `<counts>` is input, output, cacheRead and cacheWrite. A message
 * without its own millisecond timestamp falls back to the entry timestamp, and
 * a record with neither gets no key. Inference: two different calls with the
 * same start millisecond, model and four counts do not occur.
 *
 * Inferences, marked where the source does not say what this reader does:
 * - A `system` message holds the prompt and tool declarations; only its text
 *   becomes a system-role `message`, and the whole record is also kept as meta
 *   so the sections and tools are not lost. A later system message patches
 *   sections by name, and replaying them in order is left to consumers.
 * - A `custom` message role (v3) or `hookMessage` (v2), and a `custom_message`
 *   entry, participate in model context as user text (message-types.md), so
 *   they become injected user messages. A `custom` entry does not, and stays
 *   meta.
 * - `bashExecution` messages become Pi user text before the next request; the
 *   raw command and output are kept as meta instead of being passed off as a
 *   typed user prompt. `branchSummary` and `compactionSummary` message roles
 *   are generated from their entries and are kept as meta.
 * - `model_change` (and a version 1 header's `modelId`) sets the model for
 *   later turns; the model string in `session_info` is the `modelId` as Pi
 *   names it, while assistant messages keep the model they answered with.
 *   Inference: `provider/modelId` would not match either spelling.
 * - A header `parentSession` or `branchedFrom` path names another session
 *   file. Inference: its file stem after the timestamp is the id other
 *   adapters use, so it is reported as `parentSessionId` rather than the raw
 *   path.
 * - Images are kept as attachment references with their MIME type; inline
 *   base64 bytes are never copied into events.
 * - `parentId`, `sections`, `details`, `parameters`, `diagnostics` and
 *   `constrainedSampling` are structural or extension-owned; they are checked
 *   as fields of the entries that hold them, but their own contents are not
 *   normalised here.
 */
export const pi: Adapter = {
  agent: 'pi',
  find: findPi,
  refFor: piRefFor,
  async *read(ref, ctx) {
    yield* readJsonl(ref, ctx, new PiParser());
  },
  fingerprint: piFingerprint,
  claims: piClaims,
  sniff: piSniff,
};

type Base = { line: number; timestamp?: string; recordId?: string };

interface Block {
  type: string;
  raw: Obj;
}

class PiParser implements RecordParser {
  agentVersion: string | undefined;
  private sessionId: string | undefined;
  private cwd: string | undefined;
  private parentSessionId: string | undefined;
  private versionSent: string | undefined;
  private model: string | undefined;
  private calls = new Set<string>();
  private synthetic = 0;

  record(rec: Obj, line: number): RecordResult {
    const type = str(rec.type);
    if (type === undefined) return this.unknown('<untyped>', rec, line);
    const base: Base = defined({ line, timestamp: str(rec.timestamp), recordId: str(rec.id) });
    if (type === 'session') {
      const unknownFields = unknownKeys(rec, HEADER_FIELDS);
      checkTypes(rec, ['id', 'timestamp', 'cwd', 'parentSession', 'branchedFrom', 'provider', 'modelId', 'model', 'thinkingLevel'], isStr, '', unknownFields);
      checkTypes(rec, ['version'], isNum, '', unknownFields);
      // Version 1 headers have no version field at all (see the header comment).
      const version = num(rec.version) ?? (rec.version === undefined ? 1 : undefined);
      if (version !== undefined) this.agentVersion = String(version);
      const changed: { sessionId?: string; cwd?: string; agentVersion?: string; parentSessionId?: string; model?: string } = {};
      const id = str(rec.id);
      const cwd = str(rec.cwd);
      const parent = str(rec.parentSession) || str(rec.branchedFrom);
      const model = str(rec.modelId) ?? modelFromLegacy(rec.model);
      if (id) changed.sessionId = this.sessionId = id;
      if (cwd) changed.cwd = this.cwd = cwd;
      if (this.agentVersion && this.agentVersion !== this.versionSent) changed.agentVersion = this.versionSent = this.agentVersion;
      if (parent) changed.parentSessionId = this.parentSessionId = parentIdFromPath(parent);
      if (model) changed.model = this.model = model;
      return { events: [defined({ kind: 'session_info' as const, ...base, ...changed })], type, status: 'mapped', unknownFields };
    }
    const known = ENTRY_FIELDS[type];
    if (!known) return this.unknown(type, rec, line);
    const unknownFields = unknownKeys(rec, known);
    checkTypes(rec, ['id', 'timestamp', 'type'], isStr, '', unknownFields);
    if ('parentId' in rec && rec.parentId !== null && !isStr(rec.parentId)) unknownFields.push('parentId:type');

    const events: SessionEvent[] = [];
    const meta = (): SessionEvent => ({ kind: 'meta', ...base, type, raw: rec });
    let mapped = false;
    switch (type) {
      case 'message': {
        const m = obj(rec.message);
        if (!m) {
          if (rec.message !== undefined && rec.message !== null) unknownFields.push('message:type');
          events.push({ kind: 'unknown', ...base, reason: 'malformed_record', type, raw: rec, detail: 'message without an object' });
          return { events, type, status: 'unknown', unknownFields };
        }
        const role = str(m.role);
        if (!role || !MESSAGE_ROLES.has(role)) {
          events.push({ kind: 'unknown', ...base, reason: 'unknown_content_type', type: `message:${role ?? '<untyped>'}`, raw: rec });
          return { events, type, status: 'unknown', unknownFields };
        }
        unknownFields.push(...unknownKeys(m, MESSAGE_FIELDS[role]!, 'message.'));
        mapped = this.message(m, role, base, events, unknownFields, meta);
        break;
      }
      case 'model_change': {
        checkTypes(rec, ['provider', 'modelId', 'model'], isStr, '', unknownFields);
        const model = str(rec.modelId) ?? modelFromLegacy(rec.model);
        if (model && model !== this.model) {
          this.model = model;
          events.push({ kind: 'session_info', ...base, model });
          mapped = true;
        }
        events.push(meta());
        break;
      }
      case 'thinking_level_change':
        checkTypes(rec, ['thinkingLevel'], isStr, '', unknownFields);
        events.push(meta());
        break;
      case 'usage': {
        checkTypes(rec, ['kind', 'provider', 'model'], isStr, '', unknownFields);
        const model = str(rec.model) ?? this.model;
        const provider = str(rec.provider);
        mapped = this.emitUsage(rec.usage, 'usage.', base, events, unknownFields, {
          model,
          provider,
          // Only the record's own fields: the session's current model is context a copy may not share.
          key: base.timestamp !== undefined ? `pi:usage:${base.timestamp}:${str(rec.kind) ?? ''}:${provider ?? ''}/${str(rec.model) ?? ''}` : undefined,
        });
        events.push(meta());
        break;
      }
      case 'compaction': {
        checkTypes(rec, ['summary', 'firstKeptEntryId'], isStr, '', unknownFields);
        checkTypes(rec, ['tokensBefore', 'firstKeptEntryIndex'], isNum, '', unknownFields);
        if ('fromHook' in rec && typeof rec.fromHook !== 'boolean') unknownFields.push('fromHook:type');
        const system = obj(rec.systemMessage);
        if (system) {
          const role = str(system.role);
          unknownFields.push(...unknownKeys(system, role && MESSAGE_ROLES.has(role) ? MESSAGE_FIELDS[role]! : MESSAGE_FIELDS['system']!, 'systemMessage.'));
        } else if (rec.systemMessage !== undefined) unknownFields.push('systemMessage:type');
        events.push(defined({
          kind: 'compaction' as const,
          ...base,
          summary: str(rec.summary) || undefined,
          preTokens: num(rec.tokensBefore),
        }));
        mapped = true;
        if (this.emitUsage(rec.usage, 'usage.', base, events, unknownFields, {
          key: base.timestamp !== undefined ? `pi:compaction:${base.timestamp}` : undefined,
        })) mapped = true;
        events.push(meta());
        break;
      }
      case 'branch_summary': {
        checkTypes(rec, ['fromId', 'summary'], isStr, '', unknownFields);
        if ('fromHook' in rec && typeof rec.fromHook !== 'boolean') unknownFields.push('fromHook:type');
        if (this.emitUsage(rec.usage, 'usage.', base, events, unknownFields, {
          key: base.timestamp !== undefined ? `pi:branch_summary:${base.timestamp}` : undefined,
        })) mapped = true;
        events.push(meta());
        break;
      }
      case 'context_edit': {
        checkTypes(rec, ['targetId'], isStr, '', unknownFields);
        const replacement = obj(rec.replacement);
        if (replacement) unknownFields.push(...unknownKeys(replacement, REPLACEMENT_FIELDS, 'replacement.'));
        else if (rec.replacement !== null && rec.replacement !== undefined) unknownFields.push('replacement:type');
        events.push(meta());
        break;
      }
      case 'custom':
        checkTypes(rec, ['customType'], isStr, '', unknownFields);
        events.push(meta());
        break;
      case 'custom_message': {
        checkTypes(rec, ['customType'], isStr, '', unknownFields);
        if ('display' in rec && typeof rec.display !== 'boolean') unknownFields.push('display:type');
        const blocks = this.content(rec.content, 'content.', unknownFields);
        events.push(defined({
          kind: 'message' as const,
          ...base,
          role: 'user' as const,
          text: blocks.filter((b) => b.type === 'text').map((b) => str(b.raw.text) ?? '').join('\n'),
          injected: true,
          attachments: this.images(blocks),
        }));
        mapped = true;
        break;
      }
      case 'label':
        checkTypes(rec, ['targetId'], isStr, '', unknownFields);
        if (rec.label !== undefined && rec.label !== null && !isStr(rec.label)) unknownFields.push('label:type');
        events.push(meta());
        break;
      case 'session_info': {
        const name = str(rec.name);
        if (name) {
          events.push({ kind: 'session_info', ...base, title: name });
          mapped = true;
        }
        events.push(meta());
        break;
      }
    }
    return { events, type, status: mapped ? 'mapped' : 'passthrough', unknownFields };
  }

  end(): SessionEvent[] {
    return [];
  }

  private unknown(type: string, rec: Obj, line: number): RecordResult {
    return { events: [{ kind: 'unknown', line, reason: 'unknown_record_type', type, raw: rec }], type, status: 'unknown' };
  }

  /** Map one AgentMessage. Returns true when it produced more than a meta event. */
  private message(m: Obj, role: string, base: Base, events: SessionEvent[], unknownFields: string[], meta: () => SessionEvent): boolean {
    const prefix = 'message.';
    const blocks = this.content(m.content, prefix + 'content.', unknownFields);
    const texts = blocks.filter((b) => b.type === 'text').map((b) => str(b.raw.text) ?? '');
    const thoughts = blocks.filter((b) => b.type === 'thinking');
    const calls = blocks.filter((b) => b.type === 'toolCall');
    const attachments = this.images(blocks);
    const messageId = str(m.responseId) ?? base.recordId;
    const text = texts.join('\n');
    // The message's own start time survives every kind of copy (see the header
    // comment); the entry timestamp is the fallback for a message without one.
    const when = num(m.timestamp) ?? base.timestamp;
    switch (role) {
      case 'system':
        events.push(defined({ kind: 'message' as const, ...base, role: 'system' as const, text, injected: true, attachments }));
        this.tools(m.toolsAdded, prefix + 'toolsAdded.', unknownFields, TOOL_FIELDS);
        this.tools(m.toolsRemoved, prefix + 'toolsRemoved.', unknownFields, TOOL_REFERENCE_FIELDS);
        // The sections and tool declarations have no shared field: keep the whole record.
        events.push(meta());
        return true;
      case 'user':
        events.push(defined({ kind: 'message' as const, ...base, role: 'user' as const, text, attachments }));
        return true;
      case 'assistant': {
        const model = str(m.responseModel) || str(m.model) || this.model;
        const provider = str(m.provider);
        for (const b of thoughts) {
          events.push(defined({
            kind: 'reasoning' as const,
            ...base,
            text: str(b.raw.thinking) ?? '',
            encrypted: b.raw.redacted === true || undefined,
            messageId,
          }));
        }
        if (text || (!calls.length && !thoughts.length)) {
          events.push(defined({ kind: 'message' as const, ...base, role: 'assistant' as const, text, model, messageId, attachments }));
        }
        for (const b of calls) {
          const callId = str(b.raw.id) ?? this.syntheticId();
          this.calls.add(callId);
          events.push(defined({
            kind: 'tool_call' as const,
            ...base,
            callId,
            name: str(b.raw.name) ?? '',
            input: b.raw.arguments,
            namespace: str(b.raw.namespace),
            messageId,
          }));
        }
        const deferred = obj(m.deferred);
        if (deferred) unknownFields.push(...unknownKeys(deferred, DEFERRED_FIELDS, prefix + 'deferred.'));
        else if (m.deferred !== undefined) unknownFields.push(prefix + 'deferred:type');
        this.emitUsage(m.usage, prefix + 'usage.', base, events, unknownFields, {
          model,
          provider,
          cacheInInput: cacheInInput(str(m.api), when),
          key: when !== undefined ? `pi:${when}:${provider ?? ''}/${str(m.responseModel) || str(m.model) || ''}:${str(m.responseId) ?? ''}` : undefined,
        });
        const stop = str(m.stopReason);
        const error = str(m.errorMessage);
        if (error || stop === 'error') {
          events.push(defined({ kind: 'agent_error' as const, ...base, message: error ?? 'model call failed', code: stop }));
        }
        return true;
      }
      case 'toolResult': {
        const callId = str(m.toolCallId) ?? this.syntheticId();
        const nested = obj(m.nestedCalls);
        if (nested) {
          unknownFields.push(...unknownKeys(nested, NESTED_CALLS_FIELDS, prefix + 'nestedCalls.'));
          for (const c of arr(nested.calls) ?? []) {
            const call = obj(c);
            if (call) unknownFields.push(...unknownKeys(call, NESTED_CALL_FIELDS, prefix + 'nestedCalls.calls[].'));
            else unknownFields.push(prefix + 'nestedCalls.calls[]:type');
          }
        } else if (m.nestedCalls !== undefined) unknownFields.push(prefix + 'nestedCalls:type');
        events.push(defined({
          kind: 'tool_result' as const,
          ...base,
          callId,
          name: str(m.toolName),
          output: text,
          isError: m.isError === true || undefined,
          orphan: this.calls.has(callId) ? undefined : true,
          attachments,
          details: m.details,
        }));
        this.emitUsage(m.usage, prefix + 'usage.', base, events, unknownFields, {
          key: when !== undefined ? `pi:tool:${when}:${str(m.toolCallId) ?? ''}` : undefined,
        });
        return true;
      }
      case 'custom':
      case 'hookMessage':
        events.push(defined({ kind: 'message' as const, ...base, role: 'user' as const, text, injected: true, attachments }));
        return true;
      default:
        // bashExecution, branchSummary and compactionSummary are context
        // messages Pi generates from other entries, not typed prompts.
        events.push(meta());
        return false;
    }
  }

  /**
   * One billed call. Reports unknown fields and a changed field type as drift.
   * `info.key` is the dedupe key without its counts, which are appended here.
   * Returns false, with no event, for a call with all counts and cost zero.
   */
  private emitUsage(v: unknown, prefix: string, base: Base, events: SessionEvent[], unknownFields: string[], info: { model?: string | undefined; provider?: string | undefined; key?: string | undefined; cacheInInput?: boolean }): boolean {
    const u = obj(v);
    if (!u) {
      if (v !== undefined && v !== null) unknownFields.push(prefix.slice(0, -1) + ':type');
      return false;
    }
    unknownFields.push(...unknownKeys(u, USAGE_FIELDS, prefix));
    checkTypes(u, ['input', 'output', 'cacheRead', 'cacheWrite', 'cacheWrite1h', 'reasoning', 'imageOutput', 'totalTokens'], isNum, prefix, unknownFields);
    const cost = obj(u.cost);
    if (cost) {
      unknownFields.push(...unknownKeys(cost, COST_FIELDS, prefix + 'cost.'));
      checkTypes(cost, ['input', 'output', 'cacheRead', 'cacheWrite', 'total'], isNum, prefix + 'cost.', unknownFields);
      if ('totalFromProvider' in cost && typeof cost.totalFromProvider !== 'boolean') unknownFields.push(prefix + 'cost.totalFromProvider:type');
    } else if (u.cost !== undefined && u.cost !== null) unknownFields.push(prefix + 'cost:type');
    const rawInput = num(u.input) ?? 0;
    const rawCacheRead = num(u.cacheRead) ?? 0;
    const usage: TokenUsage = defined({
      // Older pi-ai builds stored the whole prompt as `input` (see cacheInInput).
      input: info.cacheInInput && rawInput >= rawCacheRead ? rawInput - rawCacheRead : rawInput,
      output: num(u.output) ?? 0,
      cacheRead: num(u.cacheRead) ?? 0,
      cacheWrite: num(u.cacheWrite) ?? 0,
      reasoning: num(u.reasoning),
      cacheWrite1h: num(u.cacheWrite1h),
    });
    const dollars = num(cost?.total);
    // A request that failed before the provider answered: no tokens, no cost, no call.
    if (!usage.input && !usage.output && !usage.cacheRead && !usage.cacheWrite && !dollars) return false;
    const counts = `${usage.input}:${usage.output}:${usage.cacheRead}:${usage.cacheWrite}`;
    events.push(defined({
      kind: 'usage' as const,
      ...base,
      model: info.model,
      provider: info.provider,
      usage,
      cost: dollars !== undefined && dollars > 0 ? dollars : undefined,
      dedupeKey: info.key !== undefined ? `${info.key}:${counts}` : undefined,
    }));
    return true;
  }

  /** Content may be a string (system, user, custom) or an array of blocks. */
  private content(v: unknown, prefix: string, unknownFields: string[]): Block[] {
    const p = prefix.endsWith('.') ? prefix.slice(0, -1) : prefix;
    if (v === undefined || v === null) return [];
    if (typeof v === 'string') return [{ type: 'text', raw: { type: 'text', text: v } }];
    if (!Array.isArray(v)) {
      unknownFields.push(p + ':type');
      return [];
    }
    const out: Block[] = [];
    for (const b of v) {
      if (!isObj(b)) {
        unknownFields.push(p + '[]:type');
        continue;
      }
      const type = str(b.type);
      if (!type || !CONTENT_TYPES.has(type)) {
        unknownFields.push(p + ':' + (type ?? '<untyped>'));
        continue;
      }
      unknownFields.push(...unknownKeys(b, CONTENT_FIELDS[type]!, p + '.'));
      checkTypes(b, ['text', 'textSignature', 'data', 'mimeType', 'thinking', 'thinkingSignature', 'id', 'name', 'namespace', 'argumentsError'], isStr, p + '.', unknownFields);
      out.push({ type, raw: b });
    }
    return out;
  }

  /** Image references, or undefined when there are none (as every other adapter does: no empty list). */
  private images(blocks: Block[]): Attachment[] | undefined {
    const list = blocks.filter((b) => b.type === 'image').map((b) => defined({ type: 'image' as const, mediaType: str(b.raw.mimeType) }));
    return list.length ? list : undefined;
  }

  private tools(v: unknown, prefix: string, unknownFields: string[], known: ReadonlySet<string>): void {
    const list = arr(v);
    if (!list) {
      if (v !== undefined && v !== null) unknownFields.push(prefix.slice(0, -1) + ':type');
      return;
    }
    for (const t of list) {
      if (!isObj(t)) {
        unknownFields.push(prefix + '[]:type');
        continue;
      }
      unknownFields.push(...unknownKeys(t, known, prefix + '[]:'));
    }
  }

  private syntheticId(): string {
    return `pi-synthetic-${++this.synthetic}`;
  }
}

/**
 * The model name from the `"provider/id"` string that Pi 0.6.2 to 0.7.6 wrote
 * as `model` in the header and in `model_change`, before `provider` and
 * `modelId` existed. The id is everything after the first slash, which keeps
 * ids that contain slashes themselves (OpenRouter's `vendor/model`).
 */
function modelFromLegacy(v: unknown): string | undefined {
  const s = str(v);
  if (!s) return undefined;
  const slash = s.indexOf('/');
  return slash > 0 ? s.slice(slash + 1) || undefined : s;
}

/**
 * Releases after which pi-ai subtracts cache reads from `input`, per message
 * `api`. Before them `input` was the provider's whole prompt count and
 * `cacheRead` was its cached part, so the cached tokens were in both:
 * - Google and Vertex: `input: promptTokenCount` until pi-ai 0.63.0, published
 *   2026-03-27T01:30Z (upstream 6d744f02ef, "subtract cached tokens from input
 *   in Google and Vertex"; published 0.62.0 dist/providers/google.js).
 * - OpenAI chat completions and responses: `input: prompt_tokens` and
 *   `input: input_tokens` until pi-ai 0.12.7, published 2025-12-04T02:11Z
 *   (upstream 989af79752).
 * Inference: the cut is the publish time of the fixing release, compared with
 * the message's own time; a user who upgraded later is read with the old rule
 * until the upgrade, which can only under-subtract, never subtract twice,
 * because the subtraction also requires `input >= cacheRead`.
 */
const CACHE_IN_INPUT_UNTIL: Readonly<Record<string, number>> = {
  'google-generative-ai': Date.parse('2026-03-27T01:30:00Z'),
  'google-vertex': Date.parse('2026-03-27T01:30:00Z'),
  'openai-completions': Date.parse('2025-12-04T02:11:00Z'),
  'openai-responses': Date.parse('2025-12-04T02:11:00Z'),
};

function cacheInInput(api: string | undefined, when: number | string | undefined): boolean {
  const until = api !== undefined ? CACHE_IN_INPUT_UNTIL[api] : undefined;
  if (until === undefined || when === undefined) return false;
  const t = typeof when === 'number' ? when : Date.parse(when);
  return Number.isFinite(t) && t < until;
}
