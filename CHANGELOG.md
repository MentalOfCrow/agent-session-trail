# Changelog

All notable changes to this package are listed here, newest first. Versions follow [Semantic Versioning](https://semver.org/). While the version is 0.x, a release that breaks the public API or the event schema raises the minor version (0.1 to 0.2) and says so under "Breaking"; fixes and additions raise the patch version.

## 0.1.3 (2026-12-13)

### Added

- Crush (charmbracelet/crush), as the agent `crush`. Each project's `crush.db` is found through Crush's project registry (`projects.json` under `CRUSH_GLOBAL_DATA`, `$XDG_DATA_HOME/crush`, `~/.local/share/crush`, or `%LOCALAPPDATA%\crush` on Windows) and `CRUSH_DATA_DIR`; one session per ref, or every session of a database given as a bare path. Messages, reasoning, tool calls and results (with the v1.0.0 `outcome` of a denied, cancelled or interrupted call), shell commands, subagent reports, turns, errors and compaction checkpoints are read into the schema, subagent sessions linked to their parents. Crush stores no token counts per call (its token columns hold the context size at the last step), so every Crush session is marked `usageRecorded: false`; the dollar cost Crush recorded is reported once per top-level session, subagents included. `doctor` checks tables, columns, part types, finish reasons and tool outcomes against Crush v1.0.0 and the values older releases wrote. New options `crushGlobalData` and `crushDataDirs`. Contributed by Flavio Martil (#9, issue #3).
- Pi (earendil-works/pi), as the agent `pi`. Session files under `~/.pi/agent/sessions/<cwd folder>` (`PI_CODING_AGENT_DIR` moves the agent folder; `PI_CODING_AGENT_SESSION_DIR` or the `sessionDir` setting in its `settings.json` names one flat session folder instead) are read into the schema, session format versions 1 to 3, including files written by Pi 0.30.2 and older, which have no version field and name a branch's source in `branchedFrom`. Usage comes from assistant messages (the provider-reported `responseModel` when present), `usage` entries, compactions, branch summaries and tool results; a request that failed with zero tokens is not a call. Calls that forks and branches copy into other files are counted once. `doctor` reports unknown entry types, message roles and fields. New options `piDir` and `piSessionDir`. Contributed by Flavio Martil (#10, issue #1).
- OpenHands CLI (and conversations written by the OpenHands Software Agent SDK), as the agent `openhands`. Conversation folders in `~/.openhands/conversations`, `OPENHANDS_CONVERSATIONS_DIR` or `OPENHANDS_PERSISTENCE_DIR/conversations` are read into the schema, the task tool's subagent conversations included: messages, the assistant's text before each tool call, reasoning (including Responses API reasoning summaries), tool calls and results, ACP tool calls, compactions and errors. Usage comes from the per-call lists in `base_state.json`, each call dated by the event that names its response id, so calls to models LiteLLM cannot price keep their dates. The session id is the conversation folder name, as the CLI prints it. Event times, which OpenHands writes without a time zone, are read in the local zone. `doctor` reports unknown event kinds and fields against the SDK's models. New options `openhandsConversationsDir` and `openhandsPersistenceDir`. Contributed by Flavio Martil (#11, issue #2).
- Mistral Vibe, as the agent `mistral-vibe`, every 2.x and 3.x release. Two layouts are read: 2.x session folders (`<prefix>_<date>_<time>_<id>/` with `messages.jsonl` and `meta.json`, written by Vibe 2.0 to 2.26) and the Unified session store (`unified/<session id>/`, every session of Vibe 2.26 and 3.x: the store's generations, pooled and gzip history chunks, journal and log layout). Sessions are found under `~/.vibe/logs/session`, `VIBE_HOME`, and a `session_logging.save_dir` set in `config.toml`, `VIBE_SESSION_LOGGING__SAVE_DIR` or `VIBE_SESSION_LOGGING`. Usage is one event per session from Vibe's cumulative totals, with cached prompt tokens split out where Vibe records them (2.23.2 and later, and the Unified store); a 2.x folder started by a compaction or rewind counts only its own tokens. `doctor` reports unknown fields, records, history entries and store versions of both layouts. New options `vibeHome` and `vibeSessionDir`. Contributed by dongheun89 (#12, issue #6).
- `--agent` accepts a comma-separated list (`--agent claude-code,codex`) as well as repeats. Parts are trimmed and repeats dropped; an unknown or empty part is an error with exit code 2 that names it. Contributed by allbelab (#28, issue #17).
- `stats --csv`: one header line and one row per date, agent, model and speed, with the price-table notes on standard error. A cost the price table cannot give is left empty, and a text cell that a spreadsheet would read as a formula starts with an apostrophe. `--csv` with `--json` is an error with exit code 2. Contributed by suirindo (#29, issue #19).
- `examples/`: three runnable scripts (cost per day for the last seven days, one session as Markdown, tool calls per agent), each tested against the fixtures; not part of the npm package. Contributed by hub-mayank (#31, issue #27).

### Fixed

- The usage cache ignores a relative `XDG_CACHE_HOME`, as the XDG Base Directory specification requires, and falls back to `~/.cache`. Contributed by Mustikx (#30, issue #22).

### Changed

- `Session.usageRecorded`: a usage event with no tokens, which carries only a cost the agent recorded, no longer clears it. Only Crush emits such events for sessions marked `usageRecorded: false`.

## 0.1.2 (2026-12-10)

### Added

- Kimi Code and the older Kimi CLI (Moonshot), as the agent `kimi-code`. Kimi Code wire logs (`~/.kimi-code/sessions/<workspace>/<session>/agents/<agent>/wire.jsonl`, `KIMI_CODE_HOME`, and the runtime home inside the Kimi desktop app) and Kimi CLI sessions (`~/.kimi/sessions`, `KIMI_SHARE_DIR`: the wire log, or the context file for sessions older than the wire log) are read into the schema, subagents included. Usage comes from each `usage.record` (Kimi Code) or `StatusUpdate` (Kimi CLI); model aliases are resolved to model ids where the file names them. `doctor` reports unknown record types and fields against Kimi Code's generated record manifest and Kimi CLI's wire types. New options `kimiCodeHomes` and `kimiShareDir`. The Kimi Code sign-in models (`kimi-for-coding`, `kimi-for-coding-highspeed`, `k3`) are listed in `UNPRICED_MODELS`.
- Codex: rollouts that Codex compressed to `.jsonl.zst` (rollouts older than seven days) are read on Node 22.15 or later (23.8 or later on Node 23), with Node's built-in zstd decoder and no new dependency. Each file is decompressed as it streams and gives the same events, usage, `doctor` checks and cache entries as the plain rollout. A fork or revert that references a compressed rollout reads its history from it, with the byte offset counted in decompressed bytes. When a plain and a compressed rollout of the same name both exist (for a moment while Codex compresses or restores a file), only the plain one is listed and read. A compressed file cut short inside its zstd frame, or holding anything after it, gives a `read_error` event after the lines decoded before the problem, on every Node version.
- `zstdAvailable()` and `ZSTD_MISSING`. `readLines` decompresses any file whose name ends in `.zst`; on a Node without zstd such a file gives one read error starting with `ZSTD_MISSING`.
- `UsageReport.unreadableNeedingZstd` (and `unreadableNeedingZstd` in `stats --json`), and the `ReadFailure` value `'zstd'`: compressed rollouts that Node 22.13, 22.14 and 23.0 to 23.7 cannot read. `stats` names them in its unreadable line.

### Changed

- On Node 22.13, 22.14 and 23.0 to 23.7, a compressed rollout is still one `read_error` event, counted by `doctor` as not read and not drift; its message and the `doctor` note now name Node 22.15 (23.8 on Node 23) as the version that reads it.

## 0.1.1 (2026-12-05)

### Fixed

- Codex: a rollout that holds its history by reference (`history_base` in its session metadata, written for forks and reverted threads) was read as its own records only, with the history it continues missing. The referenced rollouts are now read up to the reference point, a chain of forks included, and their records come before the rollout's own, marked with the new optional event field `inheritedFrom`. Records are cut by record number where the lines carry one, else by byte offset. Inherited records give no usage events, so usage totals do not change. A referenced rollout that is missing, compressed, too short, has a gap or forms a loop gives one `read_error` unknown event saying why, and the rollout is read with its own records only; `doctor` reports these in a note (`historyNotRead`), not as drift.
- Claude Code: `requestSessionId` on assistant records (written by recent Claude Code versions) is a known field, so `doctor --strict` no longer reports it as drift.

### Changed

- npm keywords name every supported agent.

## 0.1.0 (2026-12-05)

First release.

- Reads session histories of Claude Code, Codex CLI, Gemini CLI, Qwen Code, OpenCode, Kilo (current and the legacy Kilo Code extension), Cline, Roo Code, GitHub Copilot CLI, Continue, Goose and Cursor into one versioned schema (`SCHEMA_VERSION` 1).
- `findSessions`, `readEvents`, `readSession`, `peekSession`, `collectUsage`, `UsageAggregator`, `runDoctor` and the adapter interface.
- Token cost from a pinned LiteLLM price list plus sourced overrides; no network at runtime.
- `agent-session-trail` CLI: `list`, `show`, `stats`, `doctor` (with `--strict` and `--redact`).
- Requires Node 22.13 or later.
