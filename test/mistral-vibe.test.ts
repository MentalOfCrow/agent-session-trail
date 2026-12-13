import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { mistralVibe } from '../src/adapters/mistral-vibe.js';
import { detectAgent, findSessions, refForFile } from '../src/discover.js';
import { runDoctor } from '../src/doctor.js';
import { readSession } from '../src/read.js';
import type { SessionEvent, SessionRef, UsageEvent } from '../src/schema.js';
import { collectUsage } from '../src/usage.js';
import { collect, FIXTURES, isolatedEnv, NO_HOME, ofKind } from './helpers.js';

const HOME = join(FIXTURES, 'mistral-vibe');
const VIBE = join(HOME, '.vibe');
const ROOT = join(VIBE, 'logs', 'session');
const MAIN = join(ROOT, 'session_20261120_090000_11111111');
const FILE = join(MAIN, 'messages.jsonl');
const PARENT = join(ROOT, 'session_20261121_100000_88888888');
const CHILD = join(ROOT, 'session_20261121_101500_99999999');
const CUSTOM_ROOT = join(FIXTURES, 'mistral-vibe-custom', 'sessions');
const CUSTOM = join(CUSTOM_ROOT, 'work_20261122_080000_abababab');
const UNIFIED = join(ROOT, 'unified');
const A = '44444444-4444-4444-8444-444444444444';
const B = '55555555-5555-4555-8555-555555555555';
const C = '66666666-6666-4666-8666-666666666666';
const D = '77777777-7777-4777-8777-777777777777';
const DRIFT = join(FIXTURES, 'drift', 'mistral-vibe', 'session_20261120_090500_22222222');
const UNIFIED_DRIFT = join(FIXTURES, 'drift', 'mistral-vibe', 'unified', '12121212-1212-4212-8212-121212121212');
const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));

const base = { agents: ['mistral-vibe'] as const, env: {} };
async function refs(options: Parameters<typeof findSessions>[0]): Promise<SessionRef[]> {
  const found = [];
  for await (const ref of findSessions(options)) found.push(ref);
  return found;
}
const usageOf = (events: SessionEvent[]): UsageEvent['usage'][] => ofKind(events, 'usage').map((u) => u.usage);
/** A copy of the fixture home in a temporary folder, for tests that change files. */
function copyHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agent-session-trail-vibe-'));
  cpSync(HOME, dir, { recursive: true });
  return dir;
}

test('Vibe finds both layouts by their full session ids; home, VIBE_HOME and a session folder are equivalent', async () => {
  const defaults = await refs({ ...base, home: HOME });
  assert.deepEqual(defaults.map(({ file, id }) => [file, id]), [
    [FILE, '11111111-1111-4111-8111-111111111111'],
    [join(PARENT, 'messages.jsonl'), '88888888-8888-4888-8888-0000000000aa'],
    [join(CHILD, 'messages.jsonl'), '99999999-9999-4999-8999-0000000000aa'],
    [join(UNIFIED, A), A],
    [join(UNIFIED, B), B],
    [join(UNIFIED, C), C],
    [join(UNIFIED, D), D],
  ]);
  assert.deepEqual(await refs({ ...base, home: NO_HOME, env: { VIBE_HOME: VIBE } }), defaults);
  assert.deepEqual(await refs({ ...base, home: NO_HOME, vibeHome: VIBE }), defaults);
  assert.deepEqual(await refs({ ...base, home: NO_HOME, vibeSessionDir: ROOT }), defaults);
  assert.deepEqual(await refs({ ...base, home: NO_HOME }), []);
  assert.deepEqual(await refs({ ...base, home: HOME, modifiedSince: new Date(Date.now() + 86_400_000) }), []);
});

test('Vibe reads a custom session_logging.save_dir and session_prefix from config.toml and the environment', async () => {
  const home = mkdtempSync(join(tmpdir(), 'agent-session-trail-vibe-config-'));
  mkdirSync(join(home, '.vibe'));
  const expected = [[join(CUSTOM, 'messages.jsonl'), 'abababab-abab-4bab-8bab-abababababab']];
  const found = async (options: Parameters<typeof findSessions>[0]) => (await refs(options)).map(({ file, id }) => [file, id]);
  assert.deepEqual(await found({ ...base, home }), [], 'known negative: nothing without the setting');
  writeFileSync(join(home, '.vibe', 'config.toml'), `active_model = "devstral"\n\n[session_logging]\nsave_dir = ${JSON.stringify(CUSTOM_ROOT)}\nsession_prefix = "work"\n`);
  assert.deepEqual(await found({ ...base, home }), expected);
  writeFileSync(join(home, '.vibe', 'config.toml'), `session_logging.save_dir = '${CUSTOM_ROOT}'\n`);
  assert.deepEqual(await found({ ...base, home }), expected);
  writeFileSync(join(home, '.vibe', 'config.toml'), `[other]\nsave_dir = ${JSON.stringify(CUSTOM_ROOT)}\n`);
  assert.deepEqual(await found({ ...base, home }), [], 'save_dir of another table is not the session folder');
  assert.deepEqual(await found({ ...base, home: NO_HOME, env: { VIBE_SESSION_LOGGING__SAVE_DIR: CUSTOM_ROOT } }), expected);
  assert.deepEqual(await found({ ...base, home: NO_HOME, env: { VIBE_SESSION_LOGGING: JSON.stringify({ save_dir: CUSTOM_ROOT }) } }), expected);
  assert.deepEqual(await found({ ...base, home: NO_HOME, vibeSessionDir: CUSTOM_ROOT }), expected);
});

test('bare Vibe folders and their files resolve to one session, without claiming other agents', async () => {
  for (const path of [MAIN, FILE, join(MAIN, 'meta.json'), CUSTOM]) {
    assert.equal(await detectAgent(path), 'mistral-vibe', path);
    assert.equal(mistralVibe.claims!(path), true, path);
  }
  assert.equal((await refForFile(join(MAIN, 'meta.json'))).file, FILE);
  for (const path of [join(UNIFIED, A), join(UNIFIED, A, 'CURRENT'), join(UNIFIED, A, 'meta.json')]) {
    assert.equal(await detectAgent(path), 'mistral-vibe', path);
    const ref = await refForFile(path);
    assert.deepEqual([ref.file, ref.id], [join(UNIFIED, A), A]);
  }
  for (const dir of ['claude', 'codex', 'qwen', 'kimi', 'goose', 'cursor', 'gemini', 'cline', 'continue', 'copilot', 'roo', 'kilocode']) {
    assert.notEqual(await detectAgent(join(FIXTURES, dir)), 'mistral-vibe', dir);
  }
});

test('Vibe 2.x normalizes metadata, roles, reasoning, tool calls and one usage event', async () => {
  const { events, reports } = await collect(FILE);
  assert.deepEqual(reports.map(({ type, unknownFields }) => [type, unknownFields]), [
    ['metadata', []], ['user', []], ['assistant', []], ['tool', []], ['assistant', []],
  ]);
  const [info, usage, prompt, reasoning, call, result, response] = events;
  assert.deepEqual(info, {
    kind: 'session_info', line: 1, timestamp: '2026-11-20T09:00:00Z', sessionId: '11111111-1111-4111-8111-111111111111',
    cwd: '/work/demo', title: 'Add a health check', gitBranch: 'demo', gitCommit: 'abcdef0123456789', usageRecorded: true,
  });
  assert.deepEqual(usage, { kind: 'usage', line: 1, timestamp: '2026-11-20T09:01:00Z',
    usage: { input: 1000, output: 200, cacheRead: 0, cacheWrite: 0 }, dedupeKey: 'mistral-vibe:11111111-1111-4111-8111-111111111111' });
  assert.deepEqual(prompt, { kind: 'message', line: 1, role: 'user', messageId: 'user-1', text: 'Add a health check' });
  assert.deepEqual(reasoning, { kind: 'reasoning', line: 2, messageId: 'assistant-1', text: 'Check the example configuration.' });
  assert.deepEqual(call, { kind: 'tool_call', line: 2, callId: 'call-1', messageId: 'assistant-1', name: 'read_file', input: { path: 'demo.txt' } });
  assert.deepEqual(result, { kind: 'tool_result', line: 3, callId: 'call-1', name: 'read_file', output: 'Example content' });
  assert.deepEqual(response, { kind: 'message', line: 4, role: 'assistant', messageId: 'assistant-2', text: 'The health check is ready.' });
});

test('Vibe 2.x compaction child counts only its own tokens: the carried parent totals are subtracted', async () => {
  const parent = await collect(join(PARENT, 'messages.jsonl'));
  const child = await collect(join(CHILD, 'messages.jsonl'));
  // 2.23.2+ stats: cached tokens are a subset of the prompt total.
  assert.deepEqual(usageOf(parent.events), [{ input: 600, output: 100, cacheRead: 400, cacheWrite: 0 }]);
  assert.deepEqual(usageOf(child.events), [{ input: 300, output: 80, cacheRead: 300, cacheWrite: 0 }]);
  assert.equal(ofKind(child.events, 'session_info')[0]!.parentSessionId, '88888888-8888-4888-8888-0000000000aa');
  // The whole family adds up to the child's cumulative totals, counted once.
  const report = await collectUsage({ ...base, home: HOME });
  const total = report.rows.reduce((t, r) => ({ input: t.input + r.usage.input, output: t.output + r.usage.output, cacheRead: t.cacheRead + r.usage.cacheRead }), { input: 0, output: 0, cacheRead: 0 });
  // Fixture totals: 2.x 1000/200/0 + parent and child 900/180/700; Unified A 3000/900/5000, B 1200/150/0, C 500/80/200, D 800/90/100.
  assert.deepEqual(total, { input: 1000 + 900 + 3000 + 1200 + 500 + 800, output: 200 + 180 + 900 + 150 + 80 + 90, cacheRead: 700 + 5000 + 200 + 100 });
});

test('Vibe 2.x child keeps its full totals when they are fresh (a fork) or the parent is gone', async () => {
  const home = copyHome();
  const root = join(home, '.vibe', 'logs', 'session');
  const childMeta = join(root, 'session_20261121_101500_99999999', 'meta.json');
  const meta = JSON.parse(readFileSync(childMeta, 'utf8')) as { stats: Record<string, number> };
  // A fork starts from fresh stats: fewer steps than its parent although more tokens.
  meta.stats.steps = 2;
  writeFileSync(childMeta, JSON.stringify(meta, null, 2));
  const fork = await collect(join(root, 'session_20261121_101500_99999999', 'messages.jsonl'));
  assert.deepEqual(usageOf(fork.events), [{ input: 900, output: 180, cacheRead: 700, cacheWrite: 0 }]);
  meta.stats.steps = 9;
  writeFileSync(childMeta, JSON.stringify(meta, null, 2));
  renameSync(join(root, 'session_20261121_100000_88888888'), join(root, 'removed'));
  const orphan = await collect(join(root, 'session_20261121_101500_99999999', 'messages.jsonl'));
  assert.deepEqual(usageOf(orphan.events), [{ input: 900, output: 180, cacheRead: 700, cacheWrite: 0 }]);
});

test('Vibe 2.x fingerprint covers the parent folder whose totals are subtracted', async () => {
  const home = copyHome();
  const root = join(home, '.vibe', 'logs', 'session');
  const ref = await refForFile(join(root, 'session_20261121_101500_99999999'));
  const before = await mistralVibe.fingerprint!(ref);
  const parentMeta = join(root, 'session_20261121_100000_88888888', 'meta.json');
  writeFileSync(parentMeta, readFileSync(parentMeta, 'utf8') + '\n\n');
  const after = await mistralVibe.fingerprint!(ref);
  assert.ok(before && after);
  assert.notEqual(before.key, after.key);
});

test('Vibe 2.26 shapes: cached split, in-place compaction, encrypted reasoning payloads and images', async () => {
  const { events, reports } = await collect(join(CUSTOM, 'messages.jsonl'));
  assert.deepEqual(reports.flatMap((r) => r.unknownFields), []);
  assert.deepEqual(reports.map((r) => r.type), ['metadata', 'user', 'assistant', 'user:compaction', 'assistant']);
  assert.deepEqual(usageOf(events), [{ input: 500, output: 300, cacheRead: 1500, cacheWrite: 0 }]);
  assert.deepEqual(ofKind(events, 'compaction').map((c) => [c.line, c.recordId]), [[3, 'c-compaction-1']]);
  assert.equal(ofKind(events, 'message').some((m) => m.text.startsWith('Earlier requests')), false, 'the compaction envelope is not a user message');
  assert.deepEqual(ofKind(events, 'reasoning'), [{ kind: 'reasoning', line: 2, text: '', messageId: 'c-assistant-1', encrypted: true }]);
  assert.deepEqual(ofKind(events, 'message')[0]!.attachments, [{ type: 'image', mediaType: 'image/png', source: '/work/custom/screen.png' }]);
});

test('show finds a Vibe session by the full id it reports', () => {
  const r = spawnSync(process.execPath, [CLI, 'show', '11111111-1111-4111-8111-111111111111'], { env: isolatedEnv({ VIBE_HOME: VIBE, TZ: 'UTC' }), encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Title: Add a health check/);
  const u = spawnSync(process.execPath, [CLI, 'show', A, '--json'], { env: isolatedEnv({ VIBE_HOME: VIBE, TZ: 'UTC' }), encoding: 'utf8' });
  assert.equal(u.status, 0, u.stderr);
  assert.equal((JSON.parse(u.stdout) as { session: { id: string } }).session.id, A);
});

test('Unified store: generation, gzip and plain chunks, journal deltas, torn tail', async () => {
  const { events, reports } = await collect(join(UNIFIED, A));
  assert.deepEqual(reports.filter((r) => r.unknownFields.length || r.status === 'invalid' || r.status === 'unknown'), []);
  assert.deepEqual(events[0], {
    kind: 'session_info', line: 1, timestamp: '2026-11-25T09:00:00.000Z', sessionId: A, cwd: '/work/demo',
    gitBranch: 'demo', gitCommit: 'abcdef0123456789', title: 'Fix the build', model: 'devstral-2',
  });
  assert.deepEqual(ofKind(events, 'message').map((m) => [m.role, m.text]), [
    ['user', 'Fix the build'], ['assistant', 'Running the build.'], ['assistant', 'The Makefile needs a build target.'],
  ], 'the context entry a remove_entry op dropped is gone');
  assert.deepEqual(ofKind(events, 'reasoning').map((r) => r.text), ['Read the build script first.']);
  assert.deepEqual(ofKind(events, 'tool_call').map((c) => [c.callId, c.name, c.input]), [['call-1', 'read_file', { path: 'build.sh' }], ['call-2', 'bash', { command: 'make' }]]);
  assert.deepEqual(ofKind(events, 'tool_result').map((r) => [r.callId, r.output, r.isError]), [
    ['call-1', 'echo build', undefined], ['call-2', 'make exited with 2\nmissing target', true],
  ]);
  assert.deepEqual(ofKind(events, 'compaction').map((c) => c.trigger), ['auto']);
  assert.deepEqual(ofKind(events, 'meta').map((m) => m.type), ['journal:core_input', 'checkpoint:model_change']);
  assert.deepEqual(ofKind(events, 'usage'), [{
    kind: 'usage', line: 1, timestamp: '2026-11-25T09:00:09.000Z',
    usage: { input: 3000, output: 900, cacheRead: 5000, cacheWrite: 0 }, dedupeKey: 'mistral-vibe:' + A,
  }]);
  assert.equal(ofKind(events, 'unknown').length, 0, 'the torn last journal line is not a record');
  const { session } = await readSession(join(UNIFIED, A));
  assert.equal(session.id, A);
  assert.equal(session.counts.compactions, 1);
});

test('Unified store: a subagent written by an early store minor, and a whole-snapshot record', async () => {
  const { events, reports } = await collect(join(UNIFIED, B));
  assert.deepEqual(reports.filter((r) => r.unknownFields.length || r.status === 'invalid'), []);
  const info = ofKind(events, 'session_info')[0]!;
  assert.deepEqual([info.sessionId, info.parentSessionId, info.subagent, info.cwd], [B, A, { depth: 1 }, '/work/demo']);
  assert.deepEqual(ofKind(events, 'message').map((m) => m.text), ['List the targets in the Makefile.', 'There is no build target.']);
  assert.deepEqual(usageOf(events), [{ input: 1200, output: 150, cacheRead: 0, cacheWrite: 0 }]);
});

test('Unified store: a log session (minor 12) reads its last checkpoint and the records after it', async () => {
  const { events, reports } = await collect(join(UNIFIED, C));
  assert.deepEqual(reports.filter((r) => r.unknownFields.length || r.status === 'invalid'), []);
  assert.deepEqual(ofKind(events, 'message').map((m) => [m.role, m.text, m.attachments]), [
    ['user', 'What is a log session?', [{ type: 'image', mediaType: 'image/png' }]],
    ['assistant', 'A log session appends records to one file.', undefined],
  ]);
  assert.deepEqual(usageOf(events), [{ input: 500, output: 80, cacheRead: 200, cacheWrite: 0 }]);
  assert.equal(ofKind(events, 'session_info')[0]!.title, 'Explain the log layout');
});

test('Unified store: a target-runtime session counts the usage its meta.json saved', async () => {
  const { events } = await collect(join(UNIFIED, D));
  assert.deepEqual(usageOf(events), [{ input: 800, output: 90, cacheRead: 100, cacheWrite: 0 }]);
  assert.deepEqual(ofKind(events, 'meta').map((m) => m.type), ['target-runtime']);
});

test('Unified store: damage is reported and what can be read still is', async () => {
  const home = copyHome();
  const dir = join(home, '.vibe', 'logs', 'session', 'unified', A);
  // A missing chunk: the history stops, the token totals of the envelope still count.
  const gz = join(dir, 'chunks', '7a0c52b1ee3d4451842145059331cb5c6d27753fec332ea87ed22ee5197e7804.json.gz');
  renameSync(gz, gz + '.gone');
  const cut = await collect(dir);
  assert.ok(ofKind(cut.events, 'unknown').some((u) => u.reason === 'read_error' && u.type === 'chunk'));
  assert.deepEqual(usageOf(cut.events), [{ input: 3000, output: 900, cacheRead: 5000, cacheWrite: 0 }]);
  // A broken pointer: no store, no meta.json usage for this session either, so usage is unknown.
  writeFileSync(join(dir, 'CURRENT'), '{not json');
  const broken = await collect(dir);
  assert.ok(ofKind(broken.events, 'unknown').some((u) => u.type === 'pointer'));
  assert.equal(ofKind(broken.events, 'session_info')[0]!.usageRecorded, false);
  assert.deepEqual(usageOf(broken.events), []);
});

test('Vibe doctor reports drift in both layouts and is clean on the fixtures', async () => {
  const legacy = await collect(DRIFT);
  assert.deepEqual(legacy.reports[0]?.unknownFields.sort(), ['future_metadata', 'stats.future_token_metric', 'stats.session_prompt_tokens:type']);
  assert.deepEqual(legacy.reports[1]?.unknownFields, ['future_flag']);
  assert.equal(legacy.reports[2]?.status, 'unknown');
  assert.equal(legacy.reports[3]?.status, 'invalid');
  assert.equal(legacy.events.some(({ kind }) => kind === 'usage'), false);
  assert.equal(legacy.events.some((event) => event.kind === 'message' && event.injected && event.text === 'Resume testing.'), true);

  const drift = await runDoctor({ files: [UNIFIED_DRIFT] });
  assert.equal(drift.clean, false);
  const v = drift.agents.find((a) => a.agent === 'mistral-vibe')!.versions[0]!;
  assert.deepEqual(Object.keys(v.unknownTypes).sort(), ['journal:future_record', 'message:narrator', 'widget']);
  assert.deepEqual(Object.keys(v.unknownFields).sort(), [
    'checkpoint:teleport kind:teleport',
    'journal:projection_delta payload.delta[].op:future_op',
    'message:user block:hologram',
    'message:user futureEntryField',
    'metadata future_meta',
    'metadata token_usage.future_tokens',
    'pointer store_format_minor:13',
    'projection future_projection',
    'projection snapshot.futureState',
    'projection snapshot.session.tokenUsage.futureTokens',
  ]);
  const clean = await runDoctor({ ...base, home: HOME });
  assert.equal(clean.clean, true, JSON.stringify(clean.agents[0]?.versions));
  assert.equal(clean.agents[0]!.files, 7);
  const custom = await runDoctor({ ...base, home: NO_HOME, vibeSessionDir: CUSTOM_ROOT });
  assert.equal(custom.clean, true, JSON.stringify(custom.agents[0]?.versions));
});

test('Vibe 2.x subagent folders under agents/ are found, linked to their parent, and counted once', async () => {
  const home = copyHome();
  const main = join(home, '.vibe', 'logs', 'session', 'session_20261120_090000_11111111');
  const sub = join(main, 'agents', 'explore_20261120_090100_cccccccc');
  mkdirSync(sub, { recursive: true });
  writeFileSync(join(sub, 'meta.json'), JSON.stringify({
    session_id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', start_time: '2026-11-20T09:01:00Z', end_time: '2026-11-20T09:01:30Z',
    environment: { working_directory: '/work/demo' }, parent_session_id: null,
    stats: { session_prompt_tokens: 300, session_completion_tokens: 40, session_total_llm_tokens: 340 },
    total_messages: 2,
  }, null, 2));
  writeFileSync(join(sub, 'messages.jsonl'), '{"role":"user","message_id":"u","content":"Find the routes"}\n{"role":"assistant","message_id":"a","content":"Found them."}\n');
  const found = await refs({ ...base, home });
  const subRef = found.find((r) => r.id === 'cccccccc-cccc-4ccc-8ccc-cccccccccccc')!;
  assert.ok(subRef, 'subagent listed');
  assert.equal(subRef.parentSessionId, '11111111-1111-4111-8111-111111111111');
  assert.deepEqual(subRef.subagent, { type: 'explore' });
  assert.ok(found.findIndex((r) => r.id === '11111111-1111-4111-8111-111111111111') < found.indexOf(subRef));
  const { events } = await collect(subRef);
  assert.deepEqual(usageOf(events).map((u) => [u.input, u.output]), [[300, 40]]);
  assert.equal((await refs({ ...base, home, includeSubagents: false })).some((r) => r.id === subRef.id), false);
  assert.equal(await detectAgent(join(sub, 'messages.jsonl')), 'mistral-vibe');
  assert.deepEqual((await mistralVibe.refFor(sub)).parentSessionId, '11111111-1111-4111-8111-111111111111');
});
