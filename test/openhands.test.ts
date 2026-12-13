import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { openhands, openhandsTime } from '../src/adapters/openhands.js';
import { detectAgent, findSessions, refForFile } from '../src/discover.js';
import { runDoctor } from '../src/doctor.js';
import { readSession } from '../src/read.js';
import type { SessionRef, UsageEvent } from '../src/schema.js';
import { UsageAggregator } from '../src/stats.js';
import { CLAUDE_MAIN, CODEX_MAIN, FIXTURES, NO_HOME, collect, isolatedEnv, ofKind, slashed } from './helpers.js';

// Fixtures follow what software-agent-sdk v1.28.1 writes (the SDK OpenHands-CLI
// 283c6ac3 pins): compact JSON, no nulls, `kind` last, TextContent lists,
// tool-specific observation fields, naive local timestamps, and folders named
// by the conversation id as 32 hex digits.
const OPENHANDS = FIXTURES + 'openhands';
const ROOT = OPENHANDS + '/conversations';
const SID = 'aaaaaaaa000040008000000000000001';
const MAIN = `${ROOT}/${SID}`;
const STATE = `${MAIN}/base_state.json`;
const SUB_ID = 'cccccccc000040008000000000000003';
const SUB = `${MAIN}/subagents/${SUB_ID}`;
const ACP_ID = 'bbbbbbbb000040008000000000000002';
const ACP = `${ROOT}/${ACP_ID}`;
const DRIFT = FIXTURES + 'drift/openhands-drift';

/** A naive fixture time (`datetime.now().isoformat()`) read in this machine's zone, as the reader does. */
const local = (day: number, h: number, m: number, s: number, ms = 0): string => new Date(2026, 11, day, h, m, s, ms).toISOString();
const epoch = (seconds: number): string => new Date(seconds * 1000).toISOString();

async function discover(options: Parameters<typeof findSessions>[0]): Promise<SessionRef[]> {
  const out: SessionRef[] = [];
  for await (const r of findSessions({ agents: ['openhands'], home: NO_HOME, env: {}, ...options })) out.push(r);
  return out;
}

function tempConversation(id: string, state: object, events: object[]): string {
  const dir = join(mkdtempSync(join(tmpdir(), 'agent-session-trail-openhands-')), 'conversations', id);
  mkdirSync(join(dir, 'events'), { recursive: true });
  writeFileSync(join(dir, 'base_state.json'), JSON.stringify(state));
  events.forEach((e, i) => writeFileSync(join(dir, 'events', `event-${String(i).padStart(5, '0')}-${(e as { id: string }).id}.json`), JSON.stringify(e)));
  return dir;
}

const usage = (prompt: number, completion: number, responseId: string) => ({
  model: 'local/qwen3-coder', prompt_tokens: prompt, completion_tokens: completion, cache_read_tokens: 0, cache_write_tokens: 0,
  reasoning_tokens: 0, context_window: 0, per_turn_token: prompt + completion, response_id: responseId,
});
const action = (n: number, responseId: string, time: string) => ({
  id: `60000000-0000-4000-8000-00000000000${n}`, timestamp: time, source: 'agent', thought: [], thinking_blocks: [],
  action: { command: 'ls', is_input: false, reset: false, kind: 'TerminalAction' }, tool_name: 'terminal', tool_call_id: `call_${n}`,
  tool_call: { id: `call_${n}`, name: 'terminal', arguments: '{"command": "ls"}', origin: 'completion' },
  llm_response_id: responseId, security_risk: 'LOW', kind: 'ActionEvent',
});

test('openhands: record kinds, messages, reasoning, tool calls and results of a CLI conversation', async () => {
  const { events, reports } = await collect(MAIN);
  assert.deepEqual(reports.map((r) => r.type), [
    'base_state', 'SystemPromptEvent', 'ConversationStateUpdateEvent', 'MessageEvent', 'ActionEvent', 'ObservationEvent',
    'ActionEvent', 'ActionEvent', 'ObservationEvent', 'AgentErrorEvent', 'Condensation', 'ActionEvent', 'ObservationEvent',
    'ActionEvent', 'UserRejectObservation', 'ActionEvent', 'ObservationEvent', 'MessageEvent', 'MessageEvent',
    'ConversationStateUpdateEvent', 'PauseEvent',
  ]);
  // Tool-specific observation fields (`command`, `exit_code`, `metadata`, the
  // class name in `kind`) and the deprecated `enable_truncation` are not drift.
  assert.deepEqual(reports.filter((r) => r.status === 'unknown' || r.status === 'invalid' || r.unknownFields.length), []);

  const info = ofKind(events, 'session_info')[0]!;
  assert.deepEqual([info.line, info.sessionId, info.cwd, info.model, info.usageRecorded, info.parentSessionId], [1, SID, '/work/demo', 'anthropic/claude-sonnet-4-5-20250929', true, undefined]);

  // `thought` (the response's visible text) is the assistant's own words.
  assert.deepEqual(ofKind(events, 'message').map((m) => [m.role, m.text, m.injected, m.messageId]), [
    ['system', 'You are OpenHands agent, a helpful coding assistant.', undefined, undefined],
    ['system', '<REPOSITORY_INFO>The repository at /work/demo is a Node service.</REPOSITORY_INFO>', true, undefined],
    ['user', 'Add a health check endpoint.', undefined, undefined],
    ['user', '<EXTRA_INFO>Skill testing: run npm test before finishing.</EXTRA_INFO>', true, undefined],
    ['assistant', "I'll read server.ts first.", undefined, 'chatcmpl-0001'],
    ['assistant', 'Adding the route, then running the tests.', undefined, 'chatcmpl-0002'],
    ['assistant', 'Added GET /health; the tests pass.', undefined, 'chatcmpl-0005'],
    ['user', 'Should the route be documented?', undefined, undefined],
    ['assistant', 'Yes, in the README.', undefined, 'chatcmpl-0006'],
  ]);
  // A data URL keeps its media type, never the bytes; a web URL is its source.
  assert.deepEqual(ofKind(events, 'message')[2]!.attachments, [{ type: 'image', mediaType: 'image/png' }, { type: 'image', source: 'https://example.com/mockup.png' }]);
  assert.ok(!JSON.stringify(events).includes('base64,'));

  // Reasoning from reasoning_content, a Responses API item on an ActionEvent and
  // inside an LLM message, and a redacted thinking block.
  assert.deepEqual(ofKind(events, 'reasoning').map((r) => [r.text, r.encrypted, r.messageId]), [
    ['The routes live in server.ts.', undefined, 'chatcmpl-0001'],
    ['Delegate the slow test run to a subagent.', undefined, 'chatcmpl-0003'],
    ['', true, 'chatcmpl-0004'],
    ['A one-line README note is enough.', undefined, 'chatcmpl-0006'],
  ]);
  assert.deepEqual(ofKind(events, 'tool_call').map((c) => [c.callId, c.name, c.toolType]), [
    ['toolu_01', 'terminal', 'TerminalAction'],
    ['toolu_02', 'file_editor', 'FileEditorAction'],
    ['toolu_03', 'terminal', 'TerminalAction'],
    ['call_task_1', 'task', 'TaskAction'],
    ['toolu_04', 'terminal', 'TerminalAction'],
    ['toolu_05', 'finish', 'FinishAction'],
  ]);
  assert.deepEqual(ofKind(events, 'tool_call')[0]!.input, { command: 'cat server.ts', security_risk: 'LOW', summary: 'Read the server file' });
  assert.deepEqual(ofKind(events, 'tool_result').map((r) => [r.callId, r.name, r.output, r.isError, r.orphan]), [
    ['toolu_01', 'terminal', 'export const app = 1;', false, undefined],
    ['toolu_02', 'file_editor', 'The file /work/demo/server.ts has been edited.', false, undefined],
    ['toolu_03', 'terminal', 'Command timed out after 30 seconds.', true, undefined],
    ['call_task_1', 'task', 'Tests pass.', false, undefined],
    ['toolu_04', 'terminal', 'Keep the build folder.', true, undefined],
    ['toolu_05', 'finish', 'Added GET /health; the tests pass.', false, undefined],
  ]);
  assert.equal(ofKind(events, 'compaction')[0]!.summary, 'Read server.ts and added a /health route.');
  assert.deepEqual(ofKind(events, 'meta').map((m) => m.type), ['ConversationStateUpdateEvent', 'ConversationStateUpdateEvent', 'PauseEvent']);

  // Naive local times are read in this machine's zone and written as instants.
  assert.equal(ofKind(events, 'message')[2]!.timestamp, local(1, 10, 0, 1, 3));
  assert.equal(ofKind(events, 'tool_call')[0]!.timestamp, local(1, 10, 0, 5, 400));
});

test('openhands: event times without a zone are local; with a zone, as written', () => {
  assert.equal(openhandsTime('2026-06-16T05:39:18.809928'), new Date(2026, 5, 16, 5, 39, 18, 809).toISOString());
  assert.equal(openhandsTime('2026-06-16T05:39:18'), new Date(2026, 5, 16, 5, 39, 18).toISOString());
  assert.equal(openhandsTime('2026-06-16T05:39:18.809928+02:00'), '2026-06-16T03:39:18.809Z');
  assert.equal(openhandsTime('2026-06-16T05:39:18Z'), '2026-06-16T05:39:18.000Z');
  assert.equal(openhandsTime('2026-02-30T05:39:18'), undefined);
  assert.equal(openhandsTime('yesterday'), undefined);
});

test('openhands: usage is dated by the event that names its response id, cost only when every call was priced', async () => {
  const { events } = await collect(MAIN);
  const usage = ofKind(events, 'usage');
  assert.deepEqual(usage.map((u) => [u.dedupeKey, u.line, u.timestamp, u.model, u.usage, u.cost]), [
    ['openhands:chatcmpl-0001', 5, local(1, 10, 0, 5, 400), 'anthropic/claude-sonnet-4-5-20250929', { input: 1000, output: 300, cacheRead: 0, cacheWrite: 5000 }, undefined],
    // Two parallel calls of one response: the usage comes once, with the first.
    ['openhands:chatcmpl-0002', 7, local(1, 10, 0, 10, 600), 'anthropic/claude-sonnet-4-5-20250929', { input: 1000, output: 400, cacheRead: 5000, cacheWrite: 1000 }, undefined],
    // The condenser's one call was priced: its cost pairs.
    ['openhands:chatcmpl-cond-1', 11, local(1, 10, 0, 50, 900), 'anthropic/claude-sonnet-4-5-20250929', { input: 3000, output: 150, cacheRead: 0, cacheWrite: 0 }, 0.0115],
    ['openhands:chatcmpl-0003', 12, local(1, 10, 1, 0), 'anthropic/claude-sonnet-4-5-20250929', { input: 1000, output: 250, cacheRead: 3000, cacheWrite: 0, reasoning: 120 }, undefined],
    ['openhands:chatcmpl-0004', 14, local(1, 10, 2, 10), 'anthropic/claude-sonnet-4-5-20250929', { input: 500, output: 60, cacheRead: 1000, cacheWrite: 0 }, undefined],
    ['openhands:chatcmpl-0005', 16, local(1, 10, 2, 30), 'anthropic/claude-sonnet-4-5-20250929', { input: 400, output: 50, cacheRead: 1200, cacheWrite: 0 }, undefined],
    ['openhands:chatcmpl-0006', 19, local(1, 10, 3, 5), 'anthropic/claude-sonnet-4-5-20250929', { input: 900, output: 200, cacheRead: 0, cacheWrite: 0 }, undefined],
    // The subagent's calls copied into the parent: no event here names them;
    // the lists pair, so their cost entries date them.
    ['openhands:msg_sub_0001', 1, epoch(1796119270.1), 'anthropic/claude-haiku-4-5-20251001', { input: 500, output: 100, cacheRead: 0, cacheWrite: 1500 }, 0.0025],
    ['openhands:msg_sub_0002', 1, epoch(1796119290.2), 'anthropic/claude-haiku-4-5-20251001', { input: 1000, output: 80, cacheRead: 1500, cacheWrite: 0 }, 0.0008],
  ]);
});

test('openhands: a model LiteLLM cannot price (no costs) still dates every call', async () => {
  const dir = tempConversation('eeeeeeee000040008000000000000005', {
    id: 'eeeeeeee-0000-4000-8000-000000000005', agent: { llm: { model: 'litellm_proxy/local/qwen3-coder' }, kind: 'Agent' },
    workspace: { working_dir: '/work/demo', kind: 'LocalWorkspace' },
    stats: { usage_to_metrics: { agent: {
      model_name: 'litellm_proxy/local/qwen3-coder', accumulated_cost: 0.0, costs: [], response_latencies: [],
      token_usages: [usage(100, 10, 'r1'), usage(200, 20, 'r2')],
    } } },
  }, [action(1, 'r1', '2026-12-03T09:00:00.000001'), action(2, 'r2', '2026-12-03T09:05:00.000002')]);
  const usageEvents = ofKind((await collect(dir)).events, 'usage');
  assert.deepEqual(usageEvents.map((u) => [u.timestamp, u.cost, u.usage.input]), [
    [new Date(2026, 11, 3, 9, 0, 0).toISOString(), undefined, 100],
    [new Date(2026, 11, 3, 9, 5, 0).toISOString(), undefined, 200],
  ]);
  const agg = new UsageAggregator({ since: '2026-12-03', until: '2026-12-03' });
  for (const u of usageEvents) agg.add('openhands', u);
  assert.equal(agg.undatedOutsideWindow, 0);
  assert.equal(agg.result().reduce((n, r) => n + r.calls, 0), 2);
});

test('openhands: list and show agree on the session id (the folder name)', async () => {
  const refs = await discover({ openhandsConversationsDir: ROOT, includeSubagents: false });
  assert.deepEqual(refs.map((r) => r.id), [SID, ACP_ID]);
  for (const ref of refs) {
    const { session } = await readSession(ref);
    assert.equal(session.id, ref.id);
    assert.equal((await refForFile(ref.file)).id, ref.id);
  }
});

test('openhands: subagents are discovered under their parent, each call counted once and dated', async () => {
  const refs = await discover({ openhandsConversationsDir: ROOT });
  assert.deepEqual(refs.map((r) => [slashed(r.file.slice(OPENHANDS.length)), r.id, r.parentSessionId, r.subagent?.agentId, r.project]), [
    [`/conversations/${SID}/subagents/${SUB_ID}`, SUB_ID, SID, SUB_ID, undefined],
    [`/conversations/${SID}`, SID, undefined, undefined, undefined],
    [`/conversations/${ACP_ID}`, ACP_ID, undefined, undefined, undefined],
  ]);
  const sub = await readSession(refs[0]!);
  assert.equal(sub.session.parentSessionId, SID);
  assert.deepEqual(ofKind((await collect(refs[0]!)).events, 'usage').map((u) => [u.dedupeKey, u.timestamp]), [
    ['openhands:msg_sub_0001', local(1, 10, 1, 10)],
    ['openhands:msg_sub_0002', local(1, 10, 1, 30)],
  ]);
  assert.equal((await refForFile(`${SUB}/base_state.json`)).parentSessionId, SID);

  const agg = new UsageAggregator({ since: '2026-12-01', until: '2026-12-01' });
  for (const ref of refs) for (const e of ofKind((await collect(ref)).events, 'usage')) agg.add('openhands', e);
  assert.equal(agg.duplicates, 2);
  assert.equal(agg.undatedOutsideWindow, 0);
  assert.equal(agg.result().reduce((n, r) => n + r.calls, 0), 9);
});

test('openhands: ACP tool calls, ACP usage under one session id, and every other kind', async () => {
  const { events, reports } = await collect(ACP);
  assert.deepEqual(reports.map((r) => [r.type, r.status]), [
    ['base_state', 'mapped'], ['MessageEvent', 'mapped'], ['ACPToolCallEvent', 'mapped'], ['TokenEvent', 'passthrough'],
    ['ACPToolCallEvent', 'mapped'], ['ACPToolCallEvent', 'mapped'], ['MessageEvent', 'mapped'],
    ['HookExecutionEvent', 'passthrough'], ['LLMCompletionLogEvent', 'passthrough'], ['StreamingDeltaEvent', 'passthrough'],
    ['MessageEditEvent', 'passthrough'], ['ReactionEvent', 'passthrough'], ['SecurityAnalysisEvent', 'passthrough'],
    ['AskUserAnswerEvent', 'passthrough'], ['CondensationRequest', 'passthrough'], ['CondensationSummaryEvent', 'passthrough'],
    ['InterruptEvent', 'passthrough'], ['ConversationErrorEvent', 'mapped'],
  ]);
  assert.deepEqual(reports.filter((r) => r.unknownFields.length), []);
  // The "started" and the terminal event of one call are one call and one result.
  assert.deepEqual(ofKind(events, 'tool_call').map((c) => [c.callId, c.name, c.toolType, c.input]), [
    ['exec_1', 'npm test', 'execute', { command: 'npm test' }],
    ['read_1', 'Read .env', 'read', { path: '/work/demo/.env' }],
  ]);
  assert.deepEqual(ofKind(events, 'tool_result').map((r) => [r.callId, r.output, r.isError, r.line]), [
    ['exec_1', '3 passing', undefined, 5],
    ['read_1', 'Permission denied.', true, 6],
  ]);
  assert.deepEqual(ofKind(events, 'agent_error').map((e) => [e.code, e.message]), [['ACPPromptError', 'Connection closed.']]);
  assert.equal(ofKind(events, 'compaction').length, 0);

  // Both turns carry the ACP session id as their response id: keyed apart.
  const usageEvents = ofKind(events, 'usage');
  assert.deepEqual(usageEvents.map((u) => [u.dedupeKey, u.cost, u.timestamp]), [
    [`openhands:${ACP_ID}:acp-managed:0`, 0.006, epoch(1796202009)],
    [`openhands:${ACP_ID}:acp-managed:1`, 0.004, epoch(1796202012)],
  ]);
  const agg = new UsageAggregator();
  for (const u of usageEvents) agg.add('openhands', u);
  assert.equal(agg.result().reduce((n, r) => n + r.calls, 0), 2);
});

test('openhands: session totals', async () => {
  const { session } = await readSession(MAIN);
  assert.equal(session.agent, 'openhands');
  assert.equal(session.id, SID);
  assert.equal(session.cwd, '/work/demo');
  assert.deepEqual(session.models, ['anthropic/claude-sonnet-4-5-20250929', 'anthropic/claude-haiku-4-5-20251001']);
  assert.deepEqual(session.usage, { input: 9300, output: 1590, cacheRead: 11700, cacheWrite: 7500, reasoning: 120 });
  assert.equal(session.recordedCost, 0.0148);
  assert.deepEqual(session.counts, {
    events: 39, userMessages: 2, assistantMessages: 4, toolCalls: 6, toolResults: 6, compactions: 1, unknown: 0,
  });
});

test('openhands: discovery through the conversations and persistence folders', async () => {
  assert.deepEqual((await discover({ env: { OPENHANDS_CONVERSATIONS_DIR: ROOT }, includeSubagents: false })).map((r) => r.id), [SID, ACP_ID]);
  assert.deepEqual((await discover({ env: { OPENHANDS_PERSISTENCE_DIR: OPENHANDS }, includeSubagents: false })).map((r) => r.id), [SID, ACP_ID]);
  assert.deepEqual((await discover({ openhandsPersistenceDir: OPENHANDS, includeSubagents: false })).map((r) => r.id), [SID, ACP_ID]);
  assert.equal((await discover({})).length, 0);
});

test('openhands: a conversations folder as a bare path opens the conversation written last', async () => {
  const root = join(mkdtempSync(join(tmpdir(), 'agent-session-trail-openhands-')), 'conversations');
  for (const [id, seconds] of [['a0', 3000], ['f0', 1000], ['b0', 2000]] as const) {
    mkdirSync(join(root, id), { recursive: true });
    writeFileSync(join(root, id, 'base_state.json'), '{}');
    utimesSync(join(root, id, 'base_state.json'), seconds, seconds);
  }
  assert.equal((await openhands.refFor(root)).id, 'a0');
  // Typed as a bare path, with or without the trailing slash, it is detected as OpenHands.
  assert.equal(await detectAgent(root), 'openhands');
  assert.equal(await detectAgent(root + '/'), 'openhands');
});

test('openhands: bare paths detect the conversation, state file and event file; no other fixture is claimed', async () => {
  for (const p of [MAIN, STATE, `${MAIN}/events/event-00000-20000000-0000-4000-8000-000000000001.json`, SUB, ACP]) {
    assert.equal(await detectAgent(p), 'openhands', p);
  }
  assert.equal((await refForFile(STATE)).id, SID);
  assert.equal(await detectAgent(DRIFT), 'openhands');
  assert.equal(await detectAgent(CLAUDE_MAIN), 'claude-code');
  assert.equal(await detectAgent(CODEX_MAIN), 'codex');
  const others: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (p.startsWith(join(OPENHANDS)) || p.startsWith(join(DRIFT))) continue;
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.(jsonl?|txt)$/.test(name)) others.push(p);
    }
  };
  walk(FIXTURES);
  assert.ok(others.length > 50, `${others.length} fixtures`);
  for (const p of others) assert.notEqual(await detectAgent(p), 'openhands', p);
  assert.equal(openhands.claims!('/home/u/.openhands/conversations/x/base_state.json'), true);
  assert.equal(openhands.claims!('/home/u/.claude/projects/-x/a.jsonl'), false);
});

test('openhands: doctor reports drift and is clean on the fixtures', async () => {
  const drift = await runDoctor({ files: [DRIFT] });
  assert.equal(drift.clean, false);
  const v = drift.agents.find((a) => a.agent === 'openhands')!.versions[0]!;
  assert.deepEqual(Object.keys(v.unknownTypes).sort(), ['MysteryEvent']);
  assert.deepEqual(Object.keys(v.unknownFields).sort(), [
    'MessageEvent llm_message.content:hologram',
    'MessageEvent llm_message.future_message',
    'MessageEvent new_field',
    'base_state future_state',
    'base_state stats.usage_to_metrics.agent.future_metric',
    'base_state stats.usage_to_metrics.agent.token_usages[].future_tokens',
  ]);
  const clean = await runDoctor({ agents: ['openhands'], openhandsConversationsDir: ROOT, home: NO_HOME, env: {} });
  assert.equal(clean.clean, true);
  const report = clean.agents[0]!;
  assert.equal(report.files, 3);
  assert.equal(report.orphanToolResults, 0);
  assert.equal(report.unansweredToolCalls, 0);
  assert.equal(report.copiedCalls, 2);
});

test('openhands: nulls written by another serializer are not drift', async () => {
  // The SDK's own recorded log writes None fields as null (exclude_none off).
  const dir = tempConversation('ffffffff000040008000000000000006', {
    id: 'ffffffff-0000-4000-8000-000000000006', agent: { llm: { model: 'gpt-5.5' } }, workspace: { working_dir: '/work/demo' },
    max_budget_per_run: null, stats: { usage_to_metrics: {} },
  }, [{
    ...action(1, 'r1', '2026-12-03T09:00:00.000001'), parent_id: null, reasoning_content: null, responses_reasoning_item: null,
    critic_result: null, summary: null,
    tool_call: { id: 'call_1', responses_item_id: null, name: 'terminal', arguments: '{}', origin: 'completion' },
  }]);
  const { reports } = await collect(dir);
  assert.deepEqual(reports.flatMap((r) => r.unknownFields), []);
});

test('openhands: an event file over the size cap is an unknown record', async () => {
  const dir = tempConversation('aaaaaaaa000040008000000000000009', { id: 'x', stats: { usage_to_metrics: {} } }, []);
  writeFileSync(join(dir, 'events', 'event-00000-20000000-0000-4000-8000-000000000001.json'), '{"kind":"PauseEvent","pad":"' + 'x'.repeat(1000) + '"}');
  const { events, reports } = await collect(dir, { maxLineBytes: 300 });
  assert.deepEqual(reports.map((r) => r.status), ['mapped', 'invalid']);
  assert.equal(ofKind(events, 'unknown')[0]!.reason, 'line_too_long');
});

test('openhands: a repeated response id across sessions counts once', async () => {
  const agg = new UsageAggregator();
  for (const ref of [await openhands.refFor(MAIN), await openhands.refFor(MAIN)]) {
    for (const x of ofKind((await collect(ref)).events, 'usage')) agg.add('openhands', x as UsageEvent);
  }
  assert.equal(agg.duplicates, 9);
  assert.equal(agg.result().reduce((n, r) => n + r.calls, 0), 9);
});

test('openhands: the CLI shows a conversation by its id with or without dashes, as OpenHands prints both', () => {
  const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
  const show = (id: string) => spawnSync(process.execPath, [cli, 'show', id, '--json'], { env: isolatedEnv({ OPENHANDS_CONVERSATIONS_DIR: ROOT, TZ: 'UTC' }), encoding: 'utf8' });
  for (const id of [SID, 'aaaaaaaa-0000-4000-8000-000000000001', 'AAAAAAAA-0000-4000-8000-000000000001', 'aaaaaaaa0000']) {
    const r = show(id);
    assert.equal(r.status, 0, `${id}: ${r.stderr}`);
    assert.equal((JSON.parse(r.stdout) as { session: { id: string } }).session.id, SID);
  }
  assert.notEqual(show('aaaaaaaa-0000-4000-8000-000000000009').status, 0);
});
