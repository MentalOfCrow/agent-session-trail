import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pi } from '../src/adapters/pi.js';
import { parentIdFromPath, piDir } from '../src/adapters/pi-find.js';
import { detectAgent, findSessions } from '../src/discover.js';
import { runDoctor } from '../src/doctor.js';
import { readEvents, readSession } from '../src/read.js';
import type { SessionRef } from '../src/schema.js';
import { UsageAggregator } from '../src/stats.js';
import { CLAUDE_MAIN, CODEX_MAIN, FIXTURES, NO_HOME, collect, native, ofKind, slashed } from './helpers.js';

const ROOT = FIXTURES + 'pi';
const AGENT_DIR = ROOT + '/agent';
const SESSIONS = AGENT_DIR + '/sessions';
const CUSTOM = ROOT + '/custom-sessions';
const MAIN = `${SESSIONS}/--work-demo--/2026-11-20T10-00-00-000Z_11111111-1111-4111-8111-111111111111.jsonl`;
const FORK = `${SESSIONS}/--work-demo--/2026-11-21T09-00-00-000Z_22222222-2222-4222-8222-222222222222.jsonl`;
const V2 = `${SESSIONS}/--legacy--/2025-01-02T03-04-05-000Z_44444444-4444-4444-8444-444444444444.jsonl`;
// Version 1 as Pi wrote it: no `version`, no entry ids. V1 has the starting
// model in its header (Pi 0.25 and older); V1_BRANCH is an old-style branch of
// it (each copied message in a new entry with a new entry timestamp);
// V1_MIGRATED is a branch of it that a later Pi migrated and rewrote as
// version 3 (fresh random entry ids, `branchedFrom` kept, `version` last).
const OLD = `${SESSIONS}/--work-old--`;
const V1 = `${OLD}/2025-12-20T10-00-00-000Z_55555555-5555-4555-8555-555555555555.jsonl`;
const V1_BRANCH = `${OLD}/2025-12-20T11-00-00-000Z_66666666-6666-4666-8666-666666666666.jsonl`;
const V1_MIGRATED = `${OLD}/2025-12-21T09-00-00-000Z_77777777-7777-4777-8777-777777777777.jsonl`;
const CUSTOM_SESSION = `${CUSTOM}/2026-12-01T08-00-00-000Z_33333333-3333-4333-8333-333333333333.jsonl`;
const DRIFT = FIXTURES + 'drift/pi-drift.jsonl';
const ALL = [MAIN, FORK, V2, V1, V1_BRANCH, V1_MIGRATED, CUSTOM_SESSION];

async function aggregate(files: string[]): Promise<UsageAggregator> {
  const agg = new UsageAggregator();
  for (const f of files) {
    const ref = await pi.refFor(f);
    for await (const e of readEvents(ref)) if (e.kind === 'usage') agg.add('pi', e);
  }
  return agg;
}

test('pi: every record type, message roles and content blocks map without drift', async () => {
  const { events, reports } = await collect(MAIN, { agent: 'pi' });
  assert.equal(reports.length, 19);
  assert.deepEqual(reports.filter((r) => r.status === 'unknown' || r.status === 'invalid' || r.unknownFields.length), []);
  assert.ok(reports.every((r) => r.agentVersion === '3'));
  assert.deepEqual(reports.filter((r) => r.status === 'passthrough').map((r) => r.type), [
    'thinking_level_change', 'context_edit', 'custom', 'label', 'message',
  ]);

  const info = ofKind(events, 'session_info');
  assert.equal(info[0]!.sessionId, '11111111-1111-4111-8111-111111111111');
  assert.equal(info[0]!.cwd, '/work/demo');
  assert.equal(info[0]!.agentVersion, '3');
  assert.ok(info.some((i) => i.model === 'gpt-4o'));
  assert.ok(info.some((i) => i.title === 'Health check'));

  const msgs = ofKind(events, 'message');
  assert.deepEqual(msgs.map((m) => [m.role, m.text, m.injected]), [
    ['system', 'You are a coding assistant.', true],
    ['user', 'Add a health check', undefined],
    ['assistant', 'I will read server.ts.', undefined],
    ['user', 'Injected context for the next turn.', true],
    ['assistant', 'Retrying.', undefined],
    ['user', 'Hook context.', true],
    ['assistant', '', undefined],
  ]);
  assert.equal(msgs[1]!.attachments?.[0]?.mediaType, 'image/png');
  assert.ok(msgs.filter((m) => m !== msgs[1]).every((m) => m.attachments === undefined), 'no empty attachment lists');
  assert.equal(msgs[2]!.model, 'claude-sonnet-4-5');
  assert.equal(msgs[2]!.messageId, 'resp_1');
  assert.equal(msgs[4]!.model, 'gpt-4o');
  assert.deepEqual(ofKind(events, 'reasoning').map((r) => [r.text, r.encrypted]), [['Check the server.', undefined]]);
  assert.deepEqual(ofKind(events, 'tool_call').map((c) => [c.callId, c.name, c.input]), [['call_1', 'read', { path: 'server.ts' }]]);
  const result = ofKind(events, 'tool_result')[0]!;
  assert.deepEqual([result.callId, result.name, result.output, result.orphan, result.isError], ['call_1', 'read', 'export const app = 1;', undefined, undefined]);
  assert.deepEqual(result.details, { lines: 1 });
  assert.deepEqual(ofKind(events, 'agent_error').map((e) => [e.message, e.code]), [
    ['Provider timed out.', 'error'],
    ['Request was aborted.', 'aborted'],
  ]);

  const compaction = ofKind(events, 'compaction')[0]!;
  assert.equal(compaction.summary, 'User discussed the health check.');
  assert.equal(compaction.preTokens, 50000);
  // Meta keeps the Pi-only fields of the records that also normalise into events.
  const metas = ofKind(events, 'meta');
  assert.deepEqual(metas.map((m) => m.type).sort(), [
    'branch_summary', 'compaction', 'context_edit', 'custom', 'label', 'message', 'message',
    'model_change', 'session_info', 'thinking_level_change', 'usage',
  ]);
  assert.equal((metas.find((m) => m.type === 'model_change')!.raw as { modelId: string }).modelId, 'gpt-4o');
});

test('pi: usage rule, dollar cost only when recorded, models, and no call for a failed request', async () => {
  const { events } = await collect(MAIN, { agent: 'pi' });
  const usage = ofKind(events, 'usage');
  // Seven usage objects in the file; the aborted request's all-zero one is not a call.
  assert.equal(usage.length, 6);
  assert.deepEqual(usage[0]!.usage, { input: 4000, output: 200, cacheRead: 8000, cacheWrite: 100, reasoning: 50, cacheWrite1h: 50 });
  assert.equal(usage[0]!.model, 'claude-sonnet-4-5');
  assert.equal(usage[0]!.provider, 'anthropic');
  assert.equal(usage[0]!.cost, 0.046);
  assert.equal(usage[0]!.dedupeKey, 'pi:1763634003000:anthropic/claude-sonnet-4-5:resp_1:4000:200:8000:100');
  // Tool, compaction and branch summary usage: Pi files them without a model.
  assert.deepEqual(usage.map((u) => u.model), ['claude-sonnet-4-5', undefined, 'claude-sonnet-4-5', undefined, undefined, 'gpt-4o']);
  assert.equal(usage[1]!.dedupeKey, 'pi:tool:1763634004000:call_1:50:5:0:0');
  assert.deepEqual(usage[2]!.usage, { input: 0, output: 0, cacheRead: 50000, cacheWrite: 0 });
  assert.equal(usage[2]!.cost, 0.015);
  assert.equal(usage[2]!.dedupeKey, 'pi:usage:2026-11-20T10:08:00.000Z:cache_warm:anthropic/claude-sonnet-4-5:0:0:50000:0');
  assert.equal(usage[3]!.dedupeKey, 'pi:compaction:2026-11-20T10:10:00.000Z:100:10:0:0');
  assert.equal(usage[4]!.dedupeKey, 'pi:branch_summary:2026-11-20T10:15:00.000Z:20:5:0:0');
  // A failed call that still reported tokens is kept; its zero cost is not a recorded dollar amount.
  assert.deepEqual(usage[5]!.usage, { input: 10, output: 0, cacheRead: 0, cacheWrite: 0 });
  assert.equal(usage[5]!.cost, undefined);
  assert.ok(Math.abs(usage.reduce((n, u) => n + (u.cost ?? 0), 0) - 0.0626) < 1e-9);

  const { session } = await readSession(MAIN);
  assert.equal(session.id, '11111111-1111-4111-8111-111111111111');
  assert.equal(session.title, 'Health check');
  assert.deepEqual(session.models, ['claude-sonnet-4-5', 'gpt-4o']);
  assert.equal(session.counts.userMessages, 1);
  assert.equal(session.counts.assistantMessages, 3);
  assert.equal(session.counts.toolCalls, 1);
  assert.equal(session.counts.toolResults, 1);
  assert.equal(session.counts.compactions, 1);
  assert.deepEqual(session.usage, { input: 4180, output: 220, cacheRead: 58000, cacheWrite: 100, reasoning: 50, cacheWrite1h: 50 });
  assert.ok(Math.abs((session.recordedCost ?? 0) - 0.0626) < 1e-9);

  // responseModel, the concrete model the provider reported, wins over the requested alias.
  const fork = ofKind((await collect(FORK, { agent: 'pi' })).events, 'usage');
  assert.equal(fork.at(-1)!.model, 'anthropic/claude-sonnet-4.5');
  assert.equal(fork.at(-1)!.provider, 'openrouter');
  const reply = ofKind((await collect(FORK, { agent: 'pi' })).events, 'message').at(-1)!;
  assert.equal(reply.model, 'anthropic/claude-sonnet-4.5');
});

test('pi: copied calls count once; unrelated calls sharing an entry id both count', async () => {
  // FORK copies MAIN's assistant call and tool usage verbatim (same entry ids).
  const forked = await aggregate([MAIN, FORK]);
  assert.equal(forked.duplicates, 2);
  assert.equal(forked.result().reduce((n, r) => n + r.calls, 0), 7);

  // CUSTOM_SESSION is an unrelated session whose entry ids (8 hex characters,
  // unique only within one file) happen to equal MAIN's: its call is its own.
  const unrelated = await aggregate([MAIN, CUSTOM_SESSION]);
  assert.equal(unrelated.duplicates, 0);
  assert.equal(unrelated.result().reduce((n, r) => n + r.calls, 0), 7);

  // Version 1: the source, an old-style branch (new entry timestamps, no ids)
  // and a migrated branch (fresh random ids) hold one copied call three times.
  const v1 = await aggregate([V1, V1_BRANCH, V1_MIGRATED]);
  assert.equal(v1.duplicates, 2);
  assert.equal(v1.result().reduce((n, r) => n + r.calls, 0), 4);
  const keys = new Set<string>();
  for (const f of [V1, V1_BRANCH, V1_MIGRATED]) {
    for (const u of ofKind((await collect(f, { agent: 'pi' })).events, 'usage')) keys.add(u.dedupeKey!);
  }
  assert.equal(keys.size, 4);

  // doctor sees the same copies.
  const report = await runDoctor({ agents: ['pi'], piDir: AGENT_DIR, home: NO_HOME, env: {} });
  assert.equal(report.agents[0]!.copiedCalls, 4);
  assert.equal(report.agents[0]!.sessionsWithCopies, 3);
});

test('pi: version 1 files as Pi wrote them, v2 files, and fork headers naming their parent session', async () => {
  const v2 = await collect(V2, { agent: 'pi' });
  assert.deepEqual(v2.reports.map((r) => [r.type, r.status, r.agentVersion]), [
    ['session', 'mapped', '2'], ['message', 'mapped', '2'], ['message', 'mapped', '2'],
  ]);
  assert.deepEqual(ofKind(v2.events, 'message').map((m) => [m.role, m.text]), [
    ['user', 'List the scripts.'], ['user', 'build, test, lint.'],
  ]);
  assert.ok(ofKind(v2.events, 'message')[1]!.injected);

  // No `version` in the header: version 1, with the header's starting model.
  const v1 = await collect(V1, { agent: 'pi' });
  assert.deepEqual(v1.reports.filter((r) => r.status === 'unknown' || r.status === 'invalid' || r.unknownFields.length), []);
  assert.ok(v1.reports.every((r) => r.agentVersion === '1'));
  const info = ofKind(v1.events, 'session_info');
  assert.deepEqual([info[0]!.sessionId, info[0]!.cwd, info[0]!.model], ['55555555-5555-4555-8555-555555555555', '/work/old', 'claude-sonnet-4-5']);
  assert.deepEqual(ofKind(v1.events, 'message').map((m) => [m.role, m.text]), [
    ['user', 'List the scripts.'], ['assistant', 'Reading package.json.'], ['assistant', 'One script: build.'], ['assistant', ''],
  ]);
  assert.deepEqual(ofKind(v1.events, 'tool_result').map((r) => [r.callId, r.orphan]), [['toolu_01', undefined]]);
  assert.equal(ofKind(v1.events, 'compaction')[0]!.preTokens, 7280);
  assert.equal(ofKind(v1.events, 'usage').length, 2, 'the failed request with zero usage is not a call');
  assert.deepEqual(ofKind(v1.events, 'agent_error').map((e) => e.message), ['Connection error.']);
  for (const u of ofKind(v1.events, 'usage')) assert.ok(u.dedupeKey, 'version 1 calls are keyed without entry ids');

  // `branchedFrom` (version 1) and `parentSession` (version 2 on) both name the parent.
  for (const f of [V1_BRANCH, V1_MIGRATED]) {
    const { events, reports } = await collect(f, { agent: 'pi' });
    assert.deepEqual(reports.filter((r) => r.unknownFields.length), [], f);
    assert.equal(ofKind(events, 'session_info')[0]!.parentSessionId, '55555555-5555-4555-8555-555555555555', f);
  }
  assert.equal((await collect(V1_MIGRATED, { agent: 'pi' })).reports[0]!.agentVersion, '3');
  const fork = await collect(FORK, { agent: 'pi' });
  assert.equal(ofKind(fork.events, 'session_info')[0]!.parentSessionId, '11111111-1111-4111-8111-111111111111');
  assert.equal(ofKind(fork.events, 'session_info')[0]!.cwd, '/work/demo');
  assert.equal((await readSession(FORK)).session.parentSessionId, '11111111-1111-4111-8111-111111111111');
  // A parent path written on Windows still names its id on every OS.
  assert.equal(parentIdFromPath('C:\\Users\\dev\\.pi\\agent\\sessions\\--C--work--\\2026-01-01T00-00-00-000Z_abc.jsonl'), 'abc');
});

test('pi: discovery in cwd folders, a custom session folder, env vars and settings', async () => {
  const refs: SessionRef[] = [];
  for await (const r of findSessions({ agents: ['pi'], piDir: AGENT_DIR, home: NO_HOME, env: {} })) refs.push(r);
  assert.deepEqual(refs.map((r) => r.id).sort(), [
    '11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222',
    '44444444-4444-4444-8444-444444444444', '55555555-5555-4555-8555-555555555555',
    '66666666-6666-4666-8666-666666666666', '77777777-7777-4777-8777-777777777777',
  ]);
  assert.deepEqual(refs.map((r) => r.project).sort(), [
    '--legacy--', '--work-demo--', '--work-demo--', '--work-old--', '--work-old--', '--work-old--',
  ]);
  const main = refs.find((r) => r.id === '11111111-1111-4111-8111-111111111111')!;
  assert.equal(main.file, native(MAIN));
  assert.deepEqual(await pi.refFor(main.file), main);

  const viaEnv: SessionRef[] = [];
  for await (const r of findSessions({ agents: ['pi'], home: NO_HOME, env: { PI_CODING_AGENT_DIR: AGENT_DIR } })) viaEnv.push(r);
  assert.deepEqual(viaEnv.map((r) => r.id).sort(), refs.map((r) => r.id).sort());
  assert.equal(piDir({ home: NO_HOME, env: {} }), native(NO_HOME + '/.pi/agent'));
  assert.equal(piDir({ home: NO_HOME, env: { PI_CODING_AGENT_DIR: AGENT_DIR } }), native(AGENT_DIR));
  assert.equal(piDir({ home: NO_HOME, env: { PI_CODING_AGENT_DIR: '~/pi-agent' } }), native(NO_HOME + '/pi-agent'));

  const customOpts: SessionRef[] = [];
  for await (const r of findSessions({ agents: ['pi'], piSessionDir: CUSTOM, home: NO_HOME, env: {} })) customOpts.push(r);
  assert.deepEqual(customOpts.map((r) => [r.id, r.file]), [['33333333-3333-4333-8333-333333333333', native(CUSTOM_SESSION)]]);
  assert.equal(customOpts[0]!.project, undefined);
  const customEnv: SessionRef[] = [];
  for await (const r of findSessions({ agents: ['pi'], env: { PI_CODING_AGENT_SESSION_DIR: CUSTOM }, home: NO_HOME })) customEnv.push(r);
  assert.deepEqual(customEnv.map((r) => r.id), ['33333333-3333-4333-8333-333333333333']);

  const temp = mkdtempSync(join(tmpdir(), 'agent-session-trail-pi-settings-'));
  writeFileSync(join(temp, 'settings.json'), JSON.stringify({ sessionDir: CUSTOM }));
  const fromSettings: SessionRef[] = [];
  for await (const r of findSessions({ agents: ['pi'], piDir: temp, home: NO_HOME, env: {} })) fromSettings.push(r);
  assert.deepEqual(fromSettings.map((r) => r.id), ['33333333-3333-4333-8333-333333333333']);
  const envWins: SessionRef[] = [];
  for await (const r of findSessions({ agents: ['pi'], piDir: temp, home: NO_HOME, env: { PI_CODING_AGENT_SESSION_DIR: CUSTOM } })) envWins.push(r);
  assert.deepEqual(envWins.map((r) => r.id), ['33333333-3333-4333-8333-333333333333']);

  const none: SessionRef[] = [];
  for await (const r of findSessions({ agents: ['pi'], home: NO_HOME, env: {} })) none.push(r);
  assert.equal(none.length, 0);
});

/** Every file under `dir`, recursively. */
function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]));
}

test('pi: bare paths detect as pi; every other agent\'s fixtures stay with their adapters', async () => {
  // Fixture paths have no `.pi/agent/sessions`, so these go through the sniff, version 1 headers included.
  for (const f of [...ALL, DRIFT]) assert.equal(await detectAgent(f), 'pi', f);
  assert.equal(await detectAgent(CLAUDE_MAIN), 'claude-code');
  assert.equal(await detectAgent(CODEX_MAIN), 'codex');
  const others = walk(FIXTURES).filter((f) => !slashed(f).includes('/fixtures/pi/') && !f.endsWith('pi-drift.jsonl'));
  assert.ok(others.length > 50, 'known positive: the walk finds the other agents\' fixtures');
  for (const f of others) assert.notEqual(await detectAgent(f), 'pi', f);
  assert.equal(pi.claims!('/home/u/.pi/agent/sessions/--work--/a.jsonl'), true);
  assert.equal(pi.claims!('C:\\Users\\u\\.pi\\agent\\sessions\\--C--work--\\a.jsonl'), true);
  assert.equal(pi.claims!('/home/u/.claude/projects/-x/a.jsonl'), false);
  assert.equal(pi.sniff!('{"type":"session_meta","id":"a","timestamp":"t","cwd":"c","version":3}', ''), false);
  assert.equal(pi.sniff!('{"type":"session","id":"a","timestamp":"t","cwd":"c"}', ''), true);
  assert.equal(pi.sniff!('{"type":"session","id":"a","timestamp":"t","cwd":"c","version":"3"}', ''), false);
});

test('pi: doctor reports drift and is clean on the fixtures', async () => {
  const drift = await runDoctor({ files: [DRIFT] });
  assert.equal(drift.clean, false);
  const v = drift.agents.find((a) => a.agent === 'pi')!.versions.find((x) => x.version === '9')!;
  assert.deepEqual(Object.keys(v.unknownTypes), ['warp_drive']);
  assert.deepEqual(Object.keys(v.unknownFields).sort(), [
    'message message.content:hologram',
    'message message.usage.audioTokenCount',
    'message message.usage.input:type',
    'message mood',
    'session futureField',
  ]);
  const clean = await runDoctor({ agents: ['pi'], piDir: AGENT_DIR, home: NO_HOME, env: {} });
  assert.equal(clean.clean, true);
  assert.equal(clean.agents[0]!.files, 6);
  assert.deepEqual(clean.agents[0]!.versions.map((v) => v.version).sort(), ['1', '2', '3']);
  assert.equal(clean.agents[0]!.orphanToolResults, 0);
});

test('pi: invalid lines and malformed records become unknown events, never a throw', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-session-trail-pi-bad-'));
  const f = join(dir, 'bad.jsonl');
  writeFileSync(f, '{"type":"session","version":3,"id":"s","timestamp":"2026-11-20T10:00:00.000Z","cwd":"/work/demo"}\n{"type":"message","timestamp":"t","message":5}\n{"type":"message","timestamp":"t","message":{"role":"alien","content":"x"}}\nnull\n{broken\n');
  const { events, reports } = await collect(f, { agent: 'pi' });
  assert.deepEqual(reports.map((r) => r.status), ['mapped', 'unknown', 'unknown', 'invalid', 'invalid']);
  assert.deepEqual(ofKind(events, 'unknown').map((e) => e.reason), ['malformed_record', 'unknown_content_type', 'not_an_object', 'invalid_json']);
});

test('pi: older pi-ai cache rule, legacy model strings, kept user attachments, addedToolNames and system meta', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-session-trail-pi-old-'));
  const file = join(dir, '2025-11-12T10-00-00-000Z_88888888-8888-4888-8888-888888888888.jsonl');
  const usage = { input: 10000, output: 100, cacheRead: 9000, cacheWrite: 0, totalTokens: 19100, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
  const assistant = (id: string, api: string, model: string, iso: string) => JSON.stringify({
    type: 'message', id, parentId: null, timestamp: iso,
    message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }], api, provider: 'p', model, usage, stopReason: 'stop', timestamp: Date.parse(iso) },
  });
  const lines = [
    JSON.stringify({ type: 'session', id: '88888888-8888-4888-8888-888888888888', timestamp: '2025-11-12T10:00:00.000Z', cwd: '/work/old', model: 'openrouter/vendor/model-a' }),
    JSON.stringify({ type: 'message', id: 'b1', parentId: null, timestamp: '2025-11-12T10:00:01.000Z', message: { role: 'system', content: 'Be brief.', sections: { preamble: 'x' }, toolsAdded: [{ name: 'read', description: 'Read', parameters: {} }], timestamp: 1762941601000 } }),
    JSON.stringify({ type: 'message', id: 'b2', parentId: 'b1', timestamp: '2025-11-12T10:00:02.000Z', message: { role: 'user', content: 'see file', attachments: [{ id: 'f', type: 'image', fileName: 'a.png', mimeType: 'image/png', size: 5, content: 'aGVsbG8=' }], timestamp: 1762941602000 } }),
    JSON.stringify({ type: 'model_change', id: 'b3', parentId: 'b2', timestamp: '2025-11-12T10:00:03.000Z', model: 'openai/gpt-4o' }),
    assistant('c1', 'openai-completions', 'gpt-4o', '2025-11-12T10:00:04.000Z'),
    assistant('c2', 'openai-responses', 'gpt-4o', '2025-12-05T10:00:00.000Z'),
    assistant('c3', 'google-generative-ai', 'gemini-2.5-pro', '2026-02-01T10:00:00.000Z'),
    assistant('c4', 'google-vertex', 'gemini-2.5-pro', '2026-04-01T10:00:00.000Z'),
    assistant('c5', 'anthropic-messages', 'claude-sonnet-4-5', '2025-11-12T10:00:05.000Z'),
    JSON.stringify({ type: 'message', id: 'c6', parentId: 'c5', timestamp: '2026-11-20T10:00:00.000Z', message: { role: 'toolResult', toolCallId: 'x', toolName: 'ext', content: [], addedToolNames: ['extra'], isError: false, timestamp: 1795000000000 } }),
  ];
  writeFileSync(file, lines.join('\n') + '\n');
  const { events } = await collect(await pi.refFor(file));
  // Before each fixing release the cached tokens were inside `input`; after it they are not.
  assert.deepEqual(ofKind(events, 'usage').map((u) => u.usage.input), [1000, 10000, 1000, 10000, 10000]);
  assert.deepEqual(ofKind(events, 'usage').map((u) => u.usage.cacheRead), [9000, 9000, 9000, 9000, 9000]);
  const infos = ofKind(events, 'session_info').filter((e) => e.model !== undefined).map((e) => e.model);
  assert.deepEqual(infos, ['vendor/model-a', 'gpt-4o']);
  const system = events.findIndex((e) => e.kind === 'message' && e.role === 'system');
  assert.equal(events[system + 1]!.kind, 'meta');
  assert.ok(!ofKind(events, 'message').some((m) => JSON.stringify(m).includes('aGVsbG8=')));
  const report = await runDoctor({ files: [file] });
  assert.equal(report.clean, true, JSON.stringify(report.agents[0]?.versions));
});

test('pi: a custom session folder adds to the default folders, each file once', async () => {
  const both: SessionRef[] = [];
  for await (const r of findSessions({ agents: ['pi'], piDir: AGENT_DIR, piSessionDir: CUSTOM, home: NO_HOME, env: {} })) both.push(r);
  assert.equal(both.length, 7);
  assert.ok(both.some((r) => r.id === '33333333-3333-4333-8333-333333333333'));
  const inside: SessionRef[] = [];
  for await (const r of findSessions({ agents: ['pi'], piDir: AGENT_DIR, piSessionDir: SESSIONS + '/--work-demo--', home: NO_HOME, env: {} })) inside.push(r);
  assert.equal(inside.length, 6);
  assert.equal(new Set(inside.map((r) => r.file)).size, 6);
});
