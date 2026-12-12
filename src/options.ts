import type { AgentId } from './schema.js';

/**
 * Where and what to search. Every field is optional; agents ignore the ones
 * that are not theirs. Each agent's default location also honours the
 * environment variable the agent itself reads (listed per field).
 */
export interface FindOptions {
  /** Agents to look for. Default: all registered. */
  agents?: readonly AgentId[];
  /**
   * Home folder that every default location is resolved against. Default
   * `os.homedir()`. Tests point it at an empty folder to keep real history out.
   */
  home?: string;
  /**
   * Claude Code config directories (each holding `projects/`). Default: the
   * comma-separated CLAUDE_CONFIG_DIR, else `~/.config/claude` and `~/.claude`.
   */
  claudeDirs?: readonly string[];
  /** Codex home (holding `sessions/`). Default: CODEX_HOME, else `~/.codex`. */
  codexHome?: string;
  /** Gemini CLI home (holding `tmp/` and `projects.json`). Default: `$GEMINI_CLI_HOME/.gemini`, else `~/.gemini`. */
  geminiHome?: string;
  /** Qwen Code home (holding `projects/` or `tmp/`). Default: QWEN_HOME, else `~/.qwen`. */
  qwenHome?: string;
  /** OpenCode data folder (holding `opencode.db` and legacy `storage/`). Default: `$XDG_DATA_HOME/opencode`, else `~/.local/share/opencode`. */
  opencodeDataDir?: string;
  /** Kilo data folder (holding `kilo.db`). Default: `$XDG_DATA_HOME/kilo`, else `~/.local/share/kilo`. Legacy Kilo Code task folders are found through `vscodeUserDirs`. */
  kiloDataDir?: string;
  /** Cline SDK root (holding `data/`). Default: CLINE_DIR, else `~/.cline`. */
  clineDir?: string;
  /**
   * VS Code-family user folders whose `User/globalStorage` may hold the task
   * folders of Cline (legacy), Roo Code and legacy Kilo Code, and whose
   * `User/settings.json` may move Roo's and Kilo Code's storage. Default:
   * VS Code, Insiders, VSCodium, Cursor, Windsurf and other forks, for this OS.
   */
  vscodeUserDirs?: readonly string[];
  /**
   * Roo Code storage folders (each holding `tasks/`) besides the editors'
   * globalStorage folders. Default: `roo-cline.customStoragePath` from each
   * editor's user settings (user and profile settings only, not workspace).
   */
  rooStorageDirs?: readonly string[];
  /** Legacy Kilo Code storage folders, as `rooStorageDirs`. Default: `kilo-code.customStoragePath` from user settings. */
  kiloCodeStorageDirs?: readonly string[];
  /** Copilot CLI home (holding `session-state/`). Default: COPILOT_HOME, else `~/.copilot`. */
  copilotHome?: string;
  /** Continue global folder (holding `sessions/`). Default: CONTINUE_GLOBAL_DIR, else `~/.continue`. */
  continueDir?: string;
  /** Goose data folders to probe (each holding `sessions/`). Default: `$GOOSE_PATH_ROOT/data`, else the known per-OS locations. */
  gooseDataDirs?: readonly string[];
  /**
   * Crush per-project data folders (each holding `crush.db`). Default: the
   * `data_dir` values in the global `projects.json` registry, plus
   * `CRUSH_DATA_DIR` when set.
   */
  crushDataDirs?: readonly string[];
  /**
   * Crush global data folder (holding `projects.json`). Default:
   * `CRUSH_GLOBAL_DATA`, else `$XDG_DATA_HOME/crush`, else `~/.local/share/crush`
   * (`%LOCALAPPDATA%\crush` on Windows).
   */
  crushGlobalData?: string;
  /**
   * Cursor user folders (each holding `User/globalStorage/state.vscdb`).
   * Default: `~/Library/Application Support/Cursor`, `$XDG_CONFIG_HOME/Cursor`
   * (else `~/.config/Cursor`) and `%APPDATA%\Cursor` (else
   * `~/AppData/Roaming/Cursor`); every one is probed.
   */
  cursorUserDirs?: readonly string[];
  /** Cursor Agent CLI and Agents Window folder (holding `projects/` and `chats/`). Default `~/.cursor`. */
  cursorHome?: string;
  /**
   * Kimi Code homes (each holding `sessions/`). Default: KIMI_CODE_HOME,
   * else `~/.kimi-code`, plus the home of the runtime inside the Kimi
   * desktop app (`kimi-desktop/daimon-share/daimon/runtime/kimi-code/home`
   * under `~/Library/Application Support`, `~/.config`, `~/.local/share` and
   * `%APPDATA%`); every one is probed.
   */
  kimiCodeHomes?: readonly string[];
  /** The older Kimi CLI's share folder (holding `sessions/` and `kimi.json`). Default: KIMI_SHARE_DIR, else `~/.kimi`. */
  kimiShareDir?: string;
  /** Pi's agent folder (holding `sessions/` and `settings.json`). Default: PI_CODING_AGENT_DIR, else `~/.pi/agent`. */
  piDir?: string;
  /**
   * Pi's session folder when it is not the per-cwd folder under `sessions/`.
   * Default: PI_CODING_AGENT_SESSION_DIR, else `sessionDir` from
   * `settings.json` in `piDir`. Pi writes session files directly in it.
   */
  piSessionDir?: string;
  /** OpenHands conversations folder. Default: OPENHANDS_CONVERSATIONS_DIR, else OPENHANDS_PERSISTENCE_DIR/conversations, else `~/.openhands/conversations`. */
  openhandsConversationsDir?: string;
  /** OpenHands persistence folder (holding `conversations/`). Default: OPENHANDS_PERSISTENCE_DIR, else `~/.openhands`. */
  openhandsPersistenceDir?: string;
  /** Mistral Vibe home (holding `config.toml` and `logs/session/`). Default: VIBE_HOME, else `~/.vibe`. */
  vibeHome?: string;
  /**
   * Mistral Vibe's session folder (`session_logging.save_dir`), holding 2.x
   * session folders and the Unified store `unified/`. Default: VIBE_SESSION_LOGGING__SAVE_DIR,
   * VIBE_SESSION_LOGGING or `[session_logging] save_dir` in `<vibeHome>/config.toml`,
   * plus `<vibeHome>/logs/session`. When set, only this folder is read.
   */
  vibeSessionDir?: string;
  /** Include archived sessions (Codex `archived_sessions/`). Default true. */
  includeArchived?: boolean;
  /** Include subagent transcripts. Default true. */
  includeSubagents?: boolean;
  /** Only sessions modified at or after this time. */
  modifiedSince?: Date;
  /** Environment to read the variables from. Default `process.env`. */
  env?: Record<string, string | undefined>;
}
