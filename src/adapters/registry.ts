import type { AgentId } from '../schema.js';
import { claudeCode } from './claude-code.js';
import { cline } from './cline.js';
import { codex } from './codex.js';
import { continueAgent } from './continue.js';
import { copilotCli } from './copilot-cli.js';
import { crush } from './crush.js';
import { cursor } from './cursor.js';
import { geminiCli } from './gemini-cli.js';
import { kimiCode } from './kimi-code.js';
import { mistralVibe } from './mistral-vibe.js';
import { goose } from './goose.js';
import { kilo } from './kilo.js';
import { opencode } from './opencode.js';
import { pi } from './pi.js';
import { openhands } from './openhands.js';
import { qwenCode } from './qwen-code.js';
import { rooCode } from './roo-code.js';
import type { Adapter } from './types.js';

/**
 * Registered adapters. Order matters for bare paths: adapters with a
 * specific `claims` or `sniff` come first; the last one is the fallback.
 * Qwen Code writes Claude-Code-like JSONL, so it must sniff before Claude
 * Code, which stays last. Pi sniffs on its own session header and comes
 * before the fallback too. Roo Code and legacy Kilo Code (inside `kilo`)
 * task folders share Cline's file names, so both claim by their extension
 * id in the path and must come before Cline. A new agent adds its AgentId
 * to schema.ts and its adapter here.
 */
export const ADAPTERS: readonly Adapter[] = [codex, geminiCli, qwenCode, pi, opencode, kilo, rooCode, cline, copilotCli, continueAgent, goose, crush, cursor, kimiCode, openhands, mistralVibe, claudeCode];

export function adapterFor(agent: AgentId): Adapter {
  const a = ADAPTERS.find((x) => x.agent === agent);
  if (!a) throw new Error(`no adapter for agent "${agent}"`);
  return a;
}
