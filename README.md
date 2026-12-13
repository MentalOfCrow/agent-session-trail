# agent-session-trail

agent-session-trail is a TypeScript library that reads the session histories coding agents leave on disk and returns them in one versioned schema: sessions, messages, reasoning, tool calls and results, token usage, compactions and errors. It has no runtime dependencies.

Tools that track cost, build memory or audit agent work each parse these files themselves today, and each parser breaks when an agent changes its format. This library is meant to be the shared parser: one place where a format change is fixed, and a `doctor` command that reports the change the day it ships.

Status: version 0.1.2. The API may change before 1.0 (see [Stability](#stability)).

What the package provides:

- Seventeen agents behind one schema.
- A `doctor` command that reports, per agent and agent version, every record type and field the adapters do not know, with `--strict` for CI and `--redact` for pasting a report into a public issue (`--redact` replaces every path with the agent name and a short hash).
- Token usage mapped to one rule for every agent, including agents that changed their own rule over time (the adapters apply the rule in force when each record was written).
- Model calls copied into resumed and forked sessions are counted once.

## Install

```
npm install agent-session-trail
npx agent-session-trail doctor
```

Installing the package provides the `agent-session-trail` command. `npx agent-session-trail doctor` runs it without installing. It ships as an ESM package. CommonJS projects can load it with `require()` on supported Node versions. TypeScript types are included, and consumers do not need `@types/node`.

## Agents

| Agent | Where it reads | Format | Verified against |
|---|---|---|---|
| Claude Code | `~/.claude/projects`, `CLAUDE_CONFIG_DIR` | JSONL | Real files, Claude Code 2.1.285 to 2.1.337 |
| Codex CLI | `~/.codex/sessions`, `archived_sessions`, `CODEX_HOME` | JSONL | Real files, Codex 0.128.0 to 0.158.0-alpha |
| Gemini CLI | `~/.gemini/tmp/<project>/chats` | JSONL event log, legacy JSON | Published source and fixtures |
| Qwen Code | `~/.qwen/projects/<project>/chats` | JSONL | Published source and fixtures |
| OpenCode | `~/.local/share/opencode` | SQLite (v1 and v2 schemas), legacy JSON | Published source and fixtures |
| Kilo | `~/.local/share/kilo`; the legacy Kilo Code extension's `globalStorage/kilocode.kilo-code` | SQLite (OpenCode v1 schema); JSON task folders | Published source and fixtures |
| Cline | VS Code-family `globalStorage/saoudrizwan.claude-dev`, `~/.cline/data` | JSON task folders, SQLite index | Published source and fixtures |
| Roo Code | VS Code-family `globalStorage/rooveterinaryinc.roo-cline`, a storage folder set in its user settings | JSON task folders | Published source and fixtures |
| GitHub Copilot CLI | `~/.copilot/session-state` | JSONL | SDK schema, other parsers and fixtures |
| Continue | `~/.continue/sessions` | JSON | Published types and fixtures |
| Goose | `sessions/sessions.db` in its data folders | SQLite | Published DDL and fixtures |
| Cursor | `User/globalStorage/state.vscdb` in Cursor's user folder; `~/.cursor` for the Agent CLI | SQLite key-value rows; JSONL transcripts | Other parsers and fixtures |
| Mistral Vibe | `~/.vibe/logs/session`, `VIBE_HOME`, `session_logging.save_dir` from `config.toml` or `VIBE_SESSION_LOGGING__SAVE_DIR` | 2.x session folders (`meta.json` and `messages.jsonl`); the Unified session store (`unified/<id>`, every session since 2.26) | Published source and fixtures |
| Kimi Code | `~/.kimi-code/sessions`, `KIMI_CODE_HOME`, the Kimi desktop app's runtime home; `~/.kimi/sessions` and `KIMI_SHARE_DIR` for the older Kimi CLI | JSONL wire logs; JSONL context files | Published source and fixtures |
| Crush | `crush.db` in each project's data folder (default `<project>/.crush`), listed in `projects.json` under `~/.local/share/crush` (`CRUSH_GLOBAL_DATA`, `XDG_DATA_HOME`, `%LOCALAPPDATA%` on Windows); `CRUSH_DATA_DIR` | SQLite | Published source and fixtures |
| Pi | `~/.pi/agent/sessions`, `PI_CODING_AGENT_DIR`; one session folder from `PI_CODING_AGENT_SESSION_DIR` or the `sessionDir` setting | JSONL tree (session format versions 1 to 3) | Published source and fixtures |
| OpenHands | `~/.openhands/conversations`, `OPENHANDS_CONVERSATIONS_DIR`, `OPENHANDS_PERSISTENCE_DIR` | JSON state file and one JSON file per event | Published source and fixtures |

Every location honours the environment variable the agent itself reads, and every default resolves under a `home` option, so tests and tools can point the library at any folder. [docs/formats.md](docs/formats.md) holds the per-agent source trail: where each agent stores history, its record shapes, the source files that write them and other parsers.

## Limits

Only Claude Code and Codex CLI have been read against real files. The other adapters follow each agent's published source at pinned commits and are tested on hand-made files. Token rules for the older history of those agents are the most likely place for an error. Reports from people who use those agents are the most useful contribution, made with `agent-session-trail doctor --redact` (see [CONTRIBUTING.md](CONTRIBUTING.md)).

Cursor keeps no usable token counts on disk: current builds write every count as zero and the Agent CLI writes none. agent-session-trail reports Cursor usage only where a real count exists, never estimates it, and marks every other session `usageRecorded: false` (unknown, not free). Cursor is closed source, so its adapter is reverse-engineered from open parsers and is the most likely to drift.

Mistral Vibe stores one cumulative token total per session, not per call, so its usage is one event per session at the session's last save and carries no model. 2.x session folders started by a compaction or a rewind carry the earlier folder's totals: the reader subtracts the parent folder's totals when it finds that folder (Vibe 2.9 and later name it). Sessions of Vibe's experimental target runtime keep their transcript in a format that is not read; their token totals come from `meta.json` (Vibe 3.2.3 and later). Subagents of Vibe 2.5 to 2.26 are found in the `agents/` folder inside their parent's session folder. Vibe deletes a Unified subagent's folder when the subagent is closed, and the parent's totals never include a subagent's, so a closed subagent's usage is not on disk. With Anthropic-style providers Vibe folds cache writes into its prompt total and stores no split, so those tokens count as input.

Kimi Code records the model alias from its config (`kimi-code/kimi-for-coding`) on each call. The model id comes from the same file where it names one (a request record, or the model steps of the turn); otherwise the alias stays. The models of the Kimi Code sign-in (`kimi-for-coding`, `kimi-for-coding-highspeed`, `k3`) have no published per-token rate, so `stats` lists their calls as unpriced. Sessions that Kimi Code imported from the older Kimi CLI, and Kimi CLI sessions older than its wire log, hold no token counts and are marked `usageRecorded: false`.

Crush keeps no token counts of its calls on disk. The `prompt_tokens` and `completion_tokens` columns of a Crush session hold the size of the context at its last step (reset to an estimate after a compaction), not totals, so every Crush session is marked `usageRecorded: false`. The dollar cost Crush recorded is a total and is reported: one usage event per top-level session, with no tokens, carrying the cost of the session and of its subagents (Crush adds a subagent's cost to its parent's, so subagent sessions report none). `stats` therefore shows Crush cost but no Crush tokens, and counts one call per session. Models on a flat-rate plan record no cost.

Pi stores usage on each assistant message, plus `usage` entries, compactions, branch summaries and tool results. Pi names no model for the last three, so neither does agent-session-trail: `stats` uses the dollars Pi recorded and lists them as unpriced when it recorded none. A request that failed before the provider answered is stored with zero tokens and is not counted as a call. Forks and branches copy earlier calls into new files; each copy is counted once, including in session files from Pi 0.30.2 and older.

OpenHands writes event times without a time zone. agent-session-trail reads them in the zone of the machine it runs on, so a conversation copied from a machine in another zone shows times shifted by the difference. A model call is dated by the event it produced; a call no event names (a subagent's call copied into its parent, title generation) is dated by its cost entry when OpenHands priced every call of that model, and is otherwise undated. Calls of a subagent are stored both in its own folder and in its parent's totals, and count once.

## Requirements

Node 22.13 or later, the first release where Node's built-in `node:sqlite` loads without a flag. Agents that store history in SQLite (OpenCode, Kilo, Goose, Crush, Cursor) are read with it. CI runs Node 22, 24 and 26.

On a Node without `node:sqlite`, each database becomes one `unknown` event with the reason, `doctor` lists it as not checked rather than drift, and nothing throws. Cline SDK sessions, Roo Code and legacy Kilo Code tasks still read without their SQLite indexes (Cline's index, and VS Code's task list `state.vscdb` for a Roo or Kilo task's title and folder). Node 22 prints an `ExperimentalWarning` when `node:sqlite` first loads. The CLI hides that warning, and a program using the library sees it unless it filters it.

Codex compresses rollouts older than seven days to `.jsonl.zst`. These are read with Node's built-in zstd decoder (`zlib.createZstdDecompress`), present from Node 22.15 and 23.8. The file is decompressed as it streams and read like the plain rollout, in `list`, `show`, `stats`, `doctor` and the library alike; when both a plain and a compressed rollout of the same name exist, the plain one is read. A compressed rollout is expected to hold one complete zstd frame, as Codex writes it. A file cut short inside its frame, or holding anything after it, yields the lines decoded before the problem and then one `read_error` event, on every Node version (Node 22 and 23 would otherwise end a cut frame without an error). On Node 22.13, 22.14 and 23.0 to 23.7, each compressed rollout becomes one `unknown` event of reason `read_error` saying it needs Node 22.15 or later (23.8 or later on Node 23), `doctor` counts it as not read rather than drift, and `collectUsage` counts it in `unreadable` and `unreadableNeedingZstd`. `zstdAvailable()` reports which case applies. `readLines` decompresses any file whose name ends in `.zst`.

Platform status uses three labels: Tested (run in CI on every commit), Experimental and Unsupported.

| Platform | Status |
|---|---|
| macOS | Tested |
| Linux | Tested |
| Windows | Tested |

## Example

```ts
import { findSessions, readSession, collectUsage } from 'agent-session-trail';

for await (const ref of findSessions({ agents: ['claude-code', 'codex'] })) {
  const { session } = await readSession(ref);
  console.log(session.agent, session.id, session.cwd, session.models, session.usage);
}

const { rows } = await collectUsage({ since: '2026-11-01' });
for (const r of rows) {
  // A row whose calls all lack a price has no cost to show: 0.00 would read as free.
  const cost = r.unpricedCalls === r.calls ? 'unpriced' : r.cost.toFixed(2);
  console.log(r.date, r.agent, r.model, r.calls, cost);
}
```

`readEvents(ref)` streams the events of one session instead of folding them. For JSONL agents memory is bounded by the largest record. For agents that store whole JSON documents, and for event logs that must be replayed (Gemini CLI), memory is bounded by the largest session file.

**Examples:** See [the runnable source examples](examples/) for daily cost, session Markdown, and tool counts. Run `npm install` in the checkout first.

## Schema

Types live in `src/schema.ts`. `SCHEMA_VERSION` is 1. It changes only on a breaking change (a renamed or removed field, a changed meaning). New optional fields and new event kinds keep the version, so consumers must ignore event kinds they do not know.

- `SessionRef`: returned by discovery from directory listings and file stats only (`agent`, `id`, `file`, `size`, `modifiedAt`, and for subagents `parentSessionId` and `subagent`). `file` is a file, a session folder or a database. `id` picks one session in a database.
- `SessionEvent`: one of eleven kinds, each with its source `line` (a line number, or the ordinal of a record in a JSON file or table) and, when known, `timestamp` and `recordId`. An event read from another session that this one holds by reference (a Codex fork or revert, below) carries `inheritedFrom` (that session's id and file), and its `line` counts lines of that file.

| Kind | Holds |
|---|---|
| `session_info` | Session id, working folder, git branch, agent version, model, title, parent session; sent again when a value changes |
| `message` | Role, text, model, attachments; `injected` when the agent wrote it rather than a person |
| `reasoning` | Readable reasoning or its summary; `encrypted` when only encrypted content exists |
| `tool_call` | Call id, tool name, parsed input |
| `tool_result` | Call id, output text, error flag, structured details |
| `usage` | Token counts of one model call, model, provider, recorded cost, `dedupeKey` |
| `compaction` | Context compaction or truncation, with the summary when stored |
| `turn` | Turn start, end or abort |
| `agent_error` | An error the agent recorded |
| `meta` | A record the adapter recognises but does not normalise, kept whole in `raw` |
| `unknown` | A record the adapter does not understand, with the reason and the raw record |

- `Session`: a summary folded from the events by `SessionBuilder` (times, working folder, models, agent versions, counts per kind, token totals and recorded cost). `usageRecorded` is `false` when the agent stores no token counts for the session (Cursor), so zero is not read as free.

Nothing is dropped: invalid JSON, oversized lines, I/O errors, database errors and adapter bugs become `unknown` events with the raw data.

### Token usage

Every adapter maps usage to the same fields, whatever the agent writes:

- `input`: input tokens neither read from nor written to the prompt cache.
- `cacheRead`, `cacheWrite`: cache reads and writes. `cacheWrite1h` is the one-hour subset of `cacheWrite`.
- `output`: output tokens including reasoning. `reasoning` is the subset when reported.
- `cost`: set only when the agent recorded a US dollar amount.

Agents disagree on whether their input count includes cached tokens (Codex does, Claude Code does not, Cline depends on the provider, Roo Code and Kilo Code changed the rule in November 2025). OpenCode and Kilo changed what their output count includes in April 2026. Where an agent changed its rule, the adapter applies the one in force when each record was written, by the build that wrote the session when the store records it and by date otherwise. Each adapter's header comment states the rule it applies and the source it was read from.

Agents copy earlier model calls into resumed and forked sessions. Each usage event carries a `dedupeKey`, prefixed with the agent, and `collectUsage` counts each call once. OpenCode 1.x forks copy messages under new ids with no link back, so its key is built from the message content (creation time, model, provider, working folder, token counts and cost).

Codex needs more than the key. A subagent of a forked session can record a call under a different session than its parent's file does, so one call can carry two keys. Codex usage events therefore also carry `dedupeOwner` (the session the key names) and `lineage` (the sessions the file ties together), and two keys with equal running totals count as one call when their owners belong to one family. `collectUsage` handles this. A program that feeds `UsageAggregator` itself calls `link` for every event before the first `add`; a program that removes duplicates by `dedupeKey` alone counts some Codex calls twice.

Codex stamps the lines it copies into a fork with the time of the fork. When the session a call was copied from is also read, the call is counted once, on the day of the original. When it is not (it was deleted, or lies outside the files being read), the copy is counted on a day only if its original turn began and ended on that day. Otherwise, and for Codex releases before 0.119, which record no turn times, it is counted as undated: `stats` leaves it out of a `--since` or `--until` window and says how many calls it left out. A turn a subagent inherited without its start is undated in the same way when its parent's file is not read. So is a subagent's first call when Codex wrote the subagent's whole file in one flush and the file holds a settings line of its own, because nothing in such a file separates the turns it inherited from its own.

One kind of Codex history is still counted twice: a session that holds turns copied through a fork or subagent whose own file is not read, when no other file on disk ties that missing session to its source. The turns from before the missing session began are then counted again.

Codex can also write a fork, or a thread rewound with a revert, as a rollout that holds no copies: its session metadata has a `history_base` naming an earlier rollout and the record it stops at (`end_ordinal_exclusive`, with a byte offset `end_byte_offset`). Reading such a rollout yields its own session metadata, then the referenced rollout's records up to that point, marked `inheritedFrom`, then its own records. A chain of references (a fork of a fork) is followed to the first rollout, each part cut at its own reference point. Rollouts whose lines carry record numbers are cut by number, because a rewrite of the file can leave the byte offset stale; rollouts without them are cut at the byte offset, which must end a line. Inherited records give no usage events, because the referenced file holds those calls and counts them, so totals are the same as when the reference was not followed. `Session` leaves inherited records out of its start and end times. A referenced rollout that Codex compressed is read through zstd, and its byte offset counts bytes of the decompressed text. When a referenced rollout is missing, compressed on a Node without zstd, shorter than the reference, missing a record before the reference, or part of a loop of references, the rollout is read with its own records only and yields one `unknown` event of reason `read_error` saying why; `doctor` counts these in a note and they are not drift. Not handled: Codex's state database, which it asks first for a rollout's location (this library searches the `sessions` and `archived_sessions` folders by file name), and the `attached_thread` flag, under which Codex hides the inherited part in its own history view (here it is returned, marked).

### Cost

`collectUsage` and `UsageAggregator` price tokens from a table generated from LiteLLM's public price list at a pinned commit (`PRICE_SOURCE`). Each token class has its own price. Prompt-length tiers apply to the whole call when the prompt (input plus cache reads and writes) is over the model's threshold: Claude Haiku 5.5 over 100,000 tokens, Gemini and Claude Sonnet 4.5 over 200,000, OpenAI GPT-5.4 and later over 272,000. A positive cost recorded by the agent is used instead of the table.

Prices LiteLLM lacks are kept by hand in `src/pricing-overrides.ts` (exported as `PRICE_OVERRIDES`), each with the provider page it came from and the date. Models with no published rate (Codex's `codex-auto-review` and `gpt-5-codex-mini`) are listed as unpriced with the reason in `UNPRICED_MODELS`, never estimated.

A call the provider served in its fast mode carries `speed: 'fast'` and is priced at that mode's published rates. A speed with no known rate is counted as unpriced, never priced at the standard rate. Of the two values, only `standard` has been seen in real Claude Code files; `fast` follows the provider's API documentation.

The table holds one price per model. A call made before a model's price changed is priced at the later rate. Off-peak discounts are not applied: DeepSeek V4 calls are priced at the full rate at every hour.

## Drift detection

`doctor` reads every session and reports, per agent and agent version, every record type, field, table and column the adapter does not know, and every count whose type changed. It also counts model calls copied between sessions.

```
$ agent-session-trail doctor --strict
claude-code: 3 files, 38 records
  recognised 100.00% (mapped 32, passthrough 6), unknown 0, invalid 0
  tool results without a call 0, tool calls without a result 0
  note: 1 model call in 1 session repeats a call from earlier sessions (resumed and forked sessions copy earlier messages); stats counts each once

codex: 5 files, 58 records
  recognised 100.00% (mapped 49, passthrough 9), unknown 0, invalid 0
  tool results without a call 0, tool calls without a result 0

Clean: every record and field recognised.
```

With `--strict` it exits 1 when anything is unknown, when a SQLite store could not be checked without `node:sqlite`, or when a compressed Codex rollout could not be read without zstd, so it can run in CI or on a schedule against real history. Text output writes the home folder as `~`, and JSON keeps full paths. `--redact` applies to both. The same report is available via `runDoctor()` and `DoctorAggregator`. Each adapter has drift fixtures under `test/fixtures/drift/` and a test that `doctor` reports them.

## Usage cache

The usage cache stores token counts, models, timestamps, call ids and the path of each session's file (no message text), keyed by file, size, modification time, adapter fingerprint and a hash of the library code. The library writes it only when asked (`cache: true`); the CLI asks unless given `--no-cache`. A session whose files were modified in the last three seconds is read but not stored yet, because size and modification time cannot tell apart two writes of equal size inside one tick of the file system's clock. Results with and without the cache, and with and without workers, are identical; the tests check this.

The cache file is `~/Library/Caches/agent-session-trail/usage-v1.json` on macOS, `$XDG_CACHE_HOME/agent-session-trail/usage-v1.json` (default `~/.cache`; relative `XDG_CACHE_HOME` values are ignored) on Linux and `%LOCALAPPDATA%\agent-session-trail\Cache\usage-v1.json` on Windows; `AGENT_SESSION_TRAIL_CACHE_DIR` sets another folder. On macOS and Linux the file is created with mode 0600 and a new folder with mode 0700. Windows has no file modes: the file takes the access list of its folder. The default folder is inside the user's profile; a folder set by hand keeps whatever access it already has.

## CLI

```
agent-session-trail list [--agent <a[,a...]>] [--limit <n>] [--subagents] [--no-peek] [--json]
agent-session-trail show <id|path> [--json | --ndjson] [--full] [--meta] [--utc]
agent-session-trail stats [--agent <a[,a...]>] [--since YYYY-MM-DD] [--until YYYY-MM-DD] [--utc] [--json | --csv] [--no-cache] [--workers <n>]
agent-session-trail doctor [--agent <a[,a...]>] [--file <path>]... [--json] [--strict] [--redact]
```

`--agent` can be given more than once or as a comma-separated list (`--agent claude-code,codex`); repeats are ignored.

`show` takes a session id, a file, a folder, or `<database>#<sessionId>` for agents that keep many sessions in one database.
Text output uses local time by default. Use `show <id|path> --utc` to display the session range and event times in UTC. JSON and NDJSON output stay unchanged.

Stats CSV contains one header and one row per date, agent, model and speed. Unpriced rows have an empty cost. Diagnostics go to standard error. A text cell starting with `=`, `+`, `-` or `@` gets a leading apostrophe, so a spreadsheet shows it as text. When opening the CSV in a spreadsheet, import text columns as text to preserve model names.

## Safety

agent-session-trail is read-only on agent files and databases and makes no network connections. The only file it writes is its own usage cache (see [Usage cache](#usage-cache)). Session content printed by `list` and `show` has terminal control characters escaped. A hostile or broken file becomes `unknown` events, never an exception.

A SQLite store in WAL mode (OpenCode, Kilo, Goose, Crush) is read through its `-wal` and `-shm` files when they exist, as any SQLite reader does: that is how the agent leaves them while it runs. When neither exists, on Node 22.15 or later the store is opened as immutable and neither is created. Node 22.13 and 22.14 cannot open it that way, so SQLite creates both there. When only one of the two exists, SQLite creates the other. Side files are never deleted.

## Adding an agent

An adapter is one object (`src/adapters/types.ts`):

```ts
interface Adapter {
  agent: AgentId;
  find(options: FindOptions): AsyncIterable<SessionRef>;      // cheap: listings and stats
  refFor(path: string): Promise<SessionRef>;                   // a path named by the user
  read(ref: SessionRef, ctx: ReadContext): AsyncIterable<SessionEvent>;
  claims?(path: string): boolean;                              // pick this adapter for a bare path
  sniff?(head: string, path: string): boolean;                 // or decide from the first 4 KiB
  fingerprint?(ref: SessionRef): Promise<Fingerprint | undefined>;  // what the usage cache keys on
}
```

The contract for `read`: never throw on content, keep anything not understood as an `unknown` event with its raw data, call `ctx.report()` once per source record (what `doctor` aggregates), and keep memory bounded. JSONL agents build `read` from `readJsonl` and a per-file `RecordParser`. JSON and SQLite helpers are in `src/jsondoc.ts` and `src/sqlite.ts`.

Steps for a new agent:

1. Add its id to `AgentId` and `AGENTS` in `src/schema.ts`, and its location options to `FindOptions` in `src/options.ts`, resolved under `options.home` and the agent's environment variables.
2. Write `src/adapters/<agent>.ts` with a header comment naming the agent's source files (with a commit) or the parser learned from, the usage rule, the dedupe key and every inference.
3. Write `src/adapters/<agent>-catalog.ts` listing every record type and field the adapter knows so `doctor` can report the rest.
4. Register it in `src/adapters/registry.ts`. Order matters for bare paths: adapters that claim a specific path or shape go before fallbacks.
5. Add synthetic fixtures and tests: discovery, every record type, the usage rule, a drift fixture under `test/fixtures/drift/`, and a check that bare paths of other agents' fixtures still go to their own adapter.

## Verification status

| Adapter | Read against a real file | Format source |
|---|---|---|
| Claude Code | Yes, versions 2.1.285 to 2.1.337 | Real files and older public shapes |
| Codex CLI | Yes, versions 0.128.0 to 0.158.0-alpha | Real files and older public shapes |
| Gemini CLI | No | google-gemini/gemini-cli source |
| Qwen Code | No | QwenLM/qwen-code source |
| OpenCode | No | anomalyco/opencode source, v1 and v2 schemas |
| Kilo | No | Kilo-Org/kilocode source |
| Cline | No | cline/cline source, legacy and SDK formats |
| Roo Code | No | RooCodeInc/Roo-Code source (archived 2026-05) |
| Kilo Code (legacy extension) | No | Kilo-Org/kilocode-legacy (4.x and 5.x, last tag v5.16.2) |
| GitHub Copilot CLI | No | Generated SDK schema, ccusage and other parsers |
| Continue | No | continuedev/continue types |
| Goose | No | aaif-goose/goose DDL and source |
| Cursor | No | Reverse-engineered: codeburn and jazzyalex/agent-sessions parsers; token counts are zero in current builds |
| Mistral Vibe | No | mistralai/mistral-vibe source: record fields at every release tag from 2.0.0 to 3.2.3, the 2.x writer at 2.9.6 and 2.26.1, the Unified session store at 2.26.1 and 3.2.3 |
| Kimi Code and Kimi CLI | No | MoonshotAI/kimi-code source and its generated wire record manifest; MoonshotAI/kimi-cli source |
| Crush | No | charmbracelet/crush source at v1.0.0, and the message types of older releases |
| Pi | No | earendil-works/pi source and session format docs |
| OpenHands | No | OpenHands/OpenHands-CLI source; OpenHands/software-agent-sdk v1.28.1 source and its recorded test files |

## Stability

Before 1.0, a breaking change bumps the minor version (0.1 to 0.2) and is called out in [CHANGELOG.md](CHANGELOG.md) under "Breaking". Fixes and additions raise the patch version. `SCHEMA_VERSION` is separate and changes only on a breaking schema change (see [Schema](#schema)). The public API is what the package exports.

## Development

```
npm install     # also builds dist/
npm test        # compiles src and test, runs node --test
npm run build
node dist/cli.js doctor --strict
```

CI runs the tests on Linux, macOS and Windows on Node 22, 24 and 26, plus Node 22.13.0 (lowest supported) and Node 22.12.0 (no `node:sqlite`) on Linux. The repository is at https://github.com/yashgupta-11/agent-session-trail. See [CONTRIBUTING.md](CONTRIBUTING.md) for fixture rules and [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) for the code of conduct (Contributor Covenant 3.0).

## Sources and credits

The adapters contain no code copied from other projects. File layouts, record shapes and token rules came from the agents' published sources and other open parsers, listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md), with commits in each adapter's header comment and [docs/formats.md](docs/formats.md). The price table is generated from LiteLLM's public price list (MIT), whose notice is in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## License

MIT. See [LICENSE](LICENSE).

