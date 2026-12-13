import { existsSync, readdirSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { envValue, homeOf, list, makeRef, refAt } from '../fsutil.js';
import type { FindOptions } from '../options.js';
import type { SessionRef } from '../schema.js';

/**
 * Where OpenHands keeps conversations.
 *
 * OpenHands-CLI 283c6ac3 (openhands_cli/locations.py):
 *   `$OPENHANDS_CONVERSATIONS_DIR`, else
 *   `$OPENHANDS_PERSISTENCE_DIR/conversations`, else
 *   `~/.openhands/conversations`, on every OS. A leading `~` is expanded.
 * Each conversation is a folder named by its id as 32 hex digits without
 * dashes (`conversation_id.hex`, software-agent-sdk v1.28.1
 * conversation/base.py), holding `base_state.json` and an `events/` folder
 * (conversation/persistence_const.py). The SDK writes the state after every
 * change, so the folder is a session once that file exists; the event log
 * may be empty at the very start.
 *
 * Subagents: the CLI's task tool (TaskToolSet, openhands_cli/utils.py) runs
 * each task as its own conversation under `<conversation>/subagents/<hex>/`
 * (openhands-tools task/manager.py `_SUBAGENTS_DIR`), with the same layout.
 * They are listed as subagents of the folder they sit in. A subagent's calls
 * are also copied into its parent's `stats` (as the usage id `task:<id>`),
 * so each subagent is yielded before its parent: `UsageAggregator` keeps the
 * first copy of a call, and the subagent's own copy is the one its events
 * date (openhands.ts).
 */
export function openhandsConversationsDir(options: Pick<FindOptions, 'openhandsConversationsDir' | 'openhandsPersistenceDir' | 'env' | 'home'> = {}): string {
  if (options.openhandsConversationsDir) return options.openhandsConversationsDir;
  const conversations = envValue(options, 'OPENHANDS_CONVERSATIONS_DIR');
  if (conversations) return expandHome(conversations, options);
  return join(openhandsPersistenceDir(options), 'conversations');
}

export function openhandsPersistenceDir(options: Pick<FindOptions, 'openhandsPersistenceDir' | 'env' | 'home'> = {}): string {
  if (options.openhandsPersistenceDir) return options.openhandsPersistenceDir;
  const env = envValue(options, 'OPENHANDS_PERSISTENCE_DIR');
  return env ? expandHome(env, options) : join(homeOf(options), '.openhands');
}

function expandHome(path: string, options: Pick<FindOptions, 'home'>): string {
  return path === '~' || path.startsWith('~/') ? join(homeOf(options), path.slice(1)) : resolve(path);
}

export const OPENHANDS_BASE_STATE = 'base_state.json';
export const OPENHANDS_EVENTS = 'events';
export const OPENHANDS_SUBAGENTS = 'subagents';
/** How the store names one event file (`event-{index:05d}-{event_id}.json`). The index may grow past five digits. */
export const OPENHANDS_EVENT_FILE = /^event-(\d+)-[0-9a-fA-F-]{8,}\.json$/;

export async function* findOpenHands(options: FindOptions): AsyncGenerator<SessionRef> {
  const root = openhandsConversationsDir(options);
  for (const name of await folders(root)) {
    const dir = join(root, name);
    if (options.includeSubagents !== false) {
      for (const sub of await folders(join(dir, OPENHANDS_SUBAGENTS))) {
        const subDir = join(dir, OPENHANDS_SUBAGENTS, sub);
        const ref = await makeRef('openhands', join(subDir, OPENHANDS_BASE_STATE), sub, { file: subDir, ...subagentOf(name, sub) }, options.modifiedSince);
        if (ref) yield ref;
      }
    }
    const ref = await makeRef('openhands', join(dir, OPENHANDS_BASE_STATE), name, { file: dir }, options.modifiedSince);
    if (ref) yield ref;
  }
}

/** Sub-folder names in name order (readdir order differs across file systems). */
async function folders(dir: string): Promise<string[]> {
  return (await list(dir)).filter((e) => e.dir).map((e) => e.name).sort();
}

function subagentOf(parent: string, id: string): Pick<SessionRef, 'parentSessionId' | 'subagent'> {
  return { parentSessionId: parent, subagent: { agentId: id } };
}

/** Whether a path names an OpenHands conversation folder, its state file, its events folder or one event file. */
function conversationDir(path: string): string | undefined {
  const name = basename(path);
  if (name === OPENHANDS_BASE_STATE) return dirname(path);
  if (OPENHANDS_EVENT_FILE.test(name)) return dirname(dirname(path));
  if (name === OPENHANDS_EVENTS) return dirname(path);
  try {
    return statSync(path).isDirectory() ? path : undefined;
  } catch {
    return undefined;
  }
}

export async function openhandsRefFor(path: string): Promise<SessionRef> {
  const dir = conversationDir(path);
  if (dir && existsSync(join(dir, OPENHANDS_BASE_STATE))) {
    const id = basename(dir);
    const parent = dirname(dir);
    // `<parent conversation>/subagents/<id>`: a task's own conversation.
    const extra = basename(parent) === OPENHANDS_SUBAGENTS && existsSync(join(dirname(parent), OPENHANDS_BASE_STATE))
      ? subagentOf(basename(dirname(parent)), id)
      : {};
    return refAt('openhands', dir, id, extra);
  }
  if (dir) {
    // A conversations folder: the conversation whose state was written last.
    let newest: { dir: string; ms: number } | undefined;
    for (const name of await folders(dir)) {
      const d = join(dir, name);
      let ms: number;
      try {
        ms = statSync(join(d, OPENHANDS_BASE_STATE)).mtimeMs;
      } catch {
        continue;
      }
      if (!newest || ms > newest.ms) newest = { dir: d, ms };
    }
    if (newest) return refAt('openhands', newest.dir, basename(newest.dir), {});
  }
  return refAt('openhands', path, basename(path), {});
}

export const openhandsClaims = (path: string): boolean =>
  basename(path) === OPENHANDS_BASE_STATE ||
  OPENHANDS_EVENT_FILE.test(basename(path)) ||
  /[\\/]\.openhands[\\/]conversations([\\/]|$)/.test(path) ||
  /[\\/]conversations[\\/][^\\/]+[\\/]base_state\.json$/.test(path) ||
  /[\\/]conversations[\\/][^\\/]+[\\/]events[\\/]event-\d+-[0-9a-fA-F-]{8,}\.json$/.test(path);

/**
 * A conversation folder carries no head bytes. A file is OpenHands when it
 * names the state (`base_state`) or an event (`kind`); the state's first
 * fields (`persistence_dir`, `leaf_event_id`) are usually within the first
 * 4 KiB, while `stats` can push `usage_to_metrics` past it.
 */
const OPENHANDS_HEAD = /"(usage_to_metrics|persistence_dir|leaf_event_id)"\s*:/;
const OPENHANDS_KIND = /"kind"\s*:\s*"(MessageEvent|SystemPromptEvent|ActionEvent|ObservationEvent|AgentErrorEvent|UserRejectObservation|TokenEvent|Condensation|CondensationRequest|CondensationSummaryEvent|ConversationStateUpdateEvent|HookExecutionEvent|LLMCompletionLogEvent|MessageEditEvent|ReactionEvent|StreamingDeltaEvent|SecurityAnalysisEvent|ACPToolCallEvent|PauseEvent|InterruptEvent|ConversationErrorEvent|AskUserAnswerEvent)"/;
export const openhandsSniff = (head: string, path: string): boolean => {
  if (OPENHANDS_HEAD.test(head) || OPENHANDS_KIND.test(head)) return true;
  if (OPENHANDS_EVENT_FILE.test(basename(path))) return true;
  try {
    if (!statSync(path).isDirectory()) return false;
    if (existsSync(join(path, OPENHANDS_BASE_STATE)) || existsSync(join(path, OPENHANDS_EVENTS))) return true;
    // A conversations folder (the default one typed without its trailing
    // slash, or a custom OPENHANDS_CONVERSATIONS_DIR): a child folder holds a
    // conversation. openhandsRefFor then opens the one written last.
    return readdirSync(path, { withFileTypes: true }).some((e) => e.isDirectory() && existsSync(join(path, e.name, OPENHANDS_BASE_STATE)));
  } catch {
    return false;
  }
};
