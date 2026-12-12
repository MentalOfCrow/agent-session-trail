import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { test } from 'node:test';
import { crush } from '../src/adapters/crush.js';
import { crushGlobalData, crushProjects } from '../src/adapters/crush-find.js';
import { detectAgent, findSessions } from '../src/discover.js';
import { runDoctor } from '../src/doctor.js';
import { readEvents, readSession } from '../src/read.js';
import type { SessionRef } from '../src/schema.js';
import { UsageAggregator } from '../src/stats.js';
import { sqliteTest, CLAUDE_MAIN, CODEX_MAIN, FIXTURES, NO_HOME, buildDb, collect, ofKind, native } from './helpers.js';

const C = FIXTURES + 'crush/';
const MAIN = '11111111-1111-4111-8111-111111111111';
const SUB = '22222222-2222-4222-8222-222222222222';
const OLD = '33333333-3333-4333-8333-333333333333';
const QWEN_MAIN = FIXTURES + 'qwen/projects/-work-demo/chats/ffffffff-6666-4666-8666-666666666666.jsonl';
const DRIFT_SQL = FIXTURES + 'drift/crush-drift.sql';
const VERSION = 'schema-20261201000001';

/** A Crush data folder and its registry in a temp dir, built from hand-written SQL. */
async function dataDir(extraSql = 'sessions.sql'): Promise<{ root: string; data: string; db: string; global: string }> {
  const root = await mkdtemp(join(tmpdir(), 'agent-session-trail-crush-'));
  const data = join(root, 'demo', '.crush');
  await mkdir(data, { recursive: true });
  const db = join(data, 'crush.db');
  const sql = (await readFile(C + 'schema.sql', 'utf8')) + (await readFile(isAbsolute(extraSql) ? extraSql : C + extraSql, 'utf8'));
  await buildDb(db, sql);
  const global = join(root, 'global');
  await mkdir(global, { recursive: true });
  await writeFile(join(global, 'projects.json'), JSON.stringify({ projects: [{ path: '/work/demo', data_dir: data, last_accessed: '2026-11-20T10:00:00Z' }] }));
  return { root, data, db, global };
}

async function found(options: Parameters<typeof findSessions>[0]): Promise<SessionRef[]> {
  const out: SessionRef[] = [];
  for await (const r of findSessions({ agents: ['crush'], ...options })) out.push(r);
  return out;
}

const problems = (reports: { status: string; unknownFields: string[] }[]) =>
  reports.filter((r) => r.status === 'unknown' || r.status === 'invalid' || r.unknownFields.length);

const iso = (seconds: number) => new Date(seconds * 1000).toISOString();
const ZERO = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

test('crush: global data folder and project data dirs from the registry, options and env', async () => {
  assert.equal(crushGlobalData({ crushGlobalData: '/g', home: '/h', env: {} }), '/g');
  // Crush joins CRUSH_GLOBAL_DATA as given (GlobalConfigData): no resolve against the working directory.
  assert.equal(crushGlobalData({ env: { CRUSH_GLOBAL_DATA: '/gd' }, home: NO_HOME }), native('/gd'));
  assert.equal(crushGlobalData({ env: { XDG_DATA_HOME: '/xdg' }, home: NO_HOME }), native('/xdg/crush'));
  assert.equal(
    crushGlobalData({ env: {}, home: '/h' }),
    process.platform === 'win32' ? native('/h/AppData/Local/crush') : native('/h/.local/share/crush'),
  );
  assert.equal(crushGlobalData({ env: { LOCALAPPDATA: '/lad' }, home: '/h' }), process.platform === 'win32' ? native('/lad/crush') : native('/h/.local/share/crush'));

  const registry = await crushProjects({ crushGlobalData: C, env: {}, home: NO_HOME });
  assert.deepEqual(registry.map((p) => [p.project, p.dataDir]), [
    ['/work/demo', native('/work/demo/.crush')],
    ['/work/other', resolve('/work/other', 'custom-crush')],
  ]);
  const viaEnv = await crushProjects({ crushGlobalData: C, env: { CRUSH_DATA_DIR: '/extra' }, home: NO_HOME });
  assert.deepEqual(viaEnv.map((p) => p.dataDir), [native('/extra'), native('/work/demo/.crush'), resolve('/work/other', 'custom-crush')]);
  // CRUSH_DATA_DIR counts without any registry (no projects.json under the global folder).
  const noRegistry = await crushProjects({ env: { CRUSH_DATA_DIR: '/extra' }, home: NO_HOME });
  assert.deepEqual(noRegistry.map((p) => p.dataDir), [native('/extra')]);
  assert.deepEqual(await crushProjects({ env: {}, home: NO_HOME }), []);
  assert.equal((await crushProjects({ crushDataDirs: ['/a'], env: {}, home: NO_HOME })).length, 1);
});

sqliteTest('crush: discovery lists one ref per session with the registry project and subagent links', async () => {
  const { data, db, global } = await dataDir();
  const refs = await found({ crushGlobalData: global, home: NO_HOME, env: {} });
  assert.deepEqual(refs.map((r) => [r.id, r.file === db, r.project, r.parentSessionId]), [
    [MAIN, true, '/work/demo', undefined],
    [SUB, true, '/work/demo', MAIN],
    [OLD, true, '/work/demo', undefined],
  ]);
  assert.deepEqual(refs[1]!.subagent, {});
  assert.deepEqual(refs.map((r) => r.modifiedAt), [iso(1795000100), iso(1795000200), iso(1794000100)]);

  assert.deepEqual((await found({ crushGlobalData: global, home: NO_HOME, env: {}, includeSubagents: false })).map((r) => r.id), [MAIN, OLD]);
  assert.deepEqual((await found({ crushGlobalData: global, home: NO_HOME, env: {}, modifiedSince: new Date(1795000200 * 1000 + 1) })), []);
  assert.deepEqual((await found({ crushDataDirs: [data], home: NO_HOME, env: {} })).map((r) => r.id), [MAIN, SUB, OLD]);
  assert.deepEqual((await found({ home: NO_HOME, env: { CRUSH_DATA_DIR: data } })).map((r) => r.id), [MAIN, SUB, OLD]);
  assert.deepEqual(await found({ home: NO_HOME, env: {} }), []);
});

sqliteTest('crush: messages in write order, parts, tools, turns, compaction and the recorded cost', async () => {
  const { global } = await dataDir();
  const ref = (await found({ crushGlobalData: global, home: NO_HOME, env: {} }))[0]!;
  const { events, reports } = await collect(ref);
  assert.deepEqual(problems(reports), []);
  assert.ok(reports.every((r) => r.agentVersion === VERSION));
  // Rows sharing one created_at second come in insertion (rowid) order, not id order.
  assert.deepEqual(reports.map((r) => r.type), [
    'session', 'message:user', 'message:assistant', 'message:tool', 'message:assistant', 'message:user',
    'message:user', 'message:assistant', 'message:assistant', 'message:user', 'message:assistant', 'message:tool',
    'message:user', 'message:user', 'message:assistant',
  ]);

  const info = ofKind(events, 'session_info')[0]!;
  assert.deepEqual([info.sessionId, info.title, info.timestamp, info.usageRecorded, info.cwd], [MAIN, 'Add a health check', iso(1795000000), false, '/work/demo']);
  assert.equal(info.parentSessionId, undefined);

  assert.deepEqual(ofKind(events, 'message').map((m) => [m.line, m.role, m.text, !!m.injected, !!m.compactSummary]), [
    [2, 'user', 'Add a health check route.', false, false],
    [3, 'assistant', 'Running the tests.', false, false],
    [5, 'assistant', 'Added GET /health.', false, false],
    [6, 'user', 'Now add readiness.', true, false],
    [7, 'user', '$ ls\ntotal 0\n(exit code 0)', true, false],
    [8, 'assistant', '', false, false],
    [9, 'assistant', 'Summary: added a health route.', true, true],
    [10, 'user', 'explore: Found the route table.', true, false],
    [11, 'assistant', '', false, false],
    [13, 'user', '$ git status\nclean\n(exit code 0)', true, false],
    [14, 'user', 'Ship it.', false, false],
    [15, 'assistant', '', false, false],
  ]);
  const messages = ofKind(events, 'message');
  assert.deepEqual(messages[0]!.attachments, [{ type: 'image', source: 'https://example.test/diagram.png' }]);
  assert.deepEqual(messages[3]!.attachments, [{ type: 'file', mediaType: 'text/plain', source: '/work/demo/spec.txt' }]);
  assert.equal(messages[1]!.model, 'claude-sonnet-4-5');
  assert.equal(messages[2]!.model, 'claude-sonnet-4-5-20250929');
  assert.deepEqual(ofKind(events, 'reasoning').map((r) => [r.text, !!r.encrypted]), [['Check the tests first.', false]]);

  // Each tool result follows its call.
  assert.deepEqual(ofKind(events, 'tool_call').map((c) => [c.callId, c.name, c.input]), [
    ['call_1', 'bash', { cmd: 'npm test' }],
    ['call_2', 'bash', { cmd: 'rm build' }],
  ]);
  const results = ofKind(events, 'tool_result');
  assert.deepEqual(results.map((r) => [r.callId, r.name, r.output, !!r.isError, !!r.orphan]), [
    ['call_1', 'bash', '12 passing', false, false],
    ['call_2', 'bash', 'User denied permission', true, false],
  ]);
  assert.deepEqual(results[0]!.details, { name: 'bash', metadata: { ok: true } });
  assert.deepEqual(results[1]!.details, { name: 'bash', outcome: 'denied' });
  for (const id of ['call_1', 'call_2']) {
    const call = events.findIndex((e) => e.kind === 'tool_call' && e.callId === id);
    const result = events.findIndex((e) => e.kind === 'tool_result' && e.callId === id);
    assert.ok(call >= 0 && call < result, id);
  }

  // One turn per user turn, not per model step: the tool_use step and the checkpoint end none. Durations run
  // from the turn's first user row (not a shell command) to the finish time.
  assert.deepEqual(ofKind(events, 'turn').map((t) => [t.line, t.phase, t.durationMs, t.reason]), [
    [5, 'end', 6000, undefined],
    [8, 'end', 10000, 'error'],
    [11, 'end', 2000, undefined],
    [15, 'aborted', 1000, 'canceled'],
  ]);
  assert.deepEqual(ofKind(events, 'agent_error').map((e) => [e.code, e.message]), [['error', 'Out of credits']]);
  assert.deepEqual(ofKind(events, 'compaction').map((c) => [c.line, c.summary]), [[9, 'Summary: added a health route.']]);
  assert.deepEqual(ofKind(events, 'meta').map((m) => m.type), ['session']);

  // prompt_tokens and completion_tokens are the last step's context size (here a post-compaction estimate), never
  // usage. Only the cost, which includes the subagent's, is reported: one event, no tokens.
  const usage = ofKind(events, 'usage');
  assert.deepEqual(usage.map((u) => [u.line, u.usage, u.cost, u.model, u.provider, u.dedupeKey, u.timestamp]), [
    [1, ZERO, 0.15, 'claude-sonnet-4-5', 'anthropic', `crush:${MAIN}`, iso(1795000100)],
  ]);

  const { session } = await readSession(ref);
  assert.equal(session.agent, 'crush');
  assert.deepEqual(session.models, ['claude-sonnet-4-5', 'claude-sonnet-4-5-20250929']);
  assert.deepEqual(session.usage, ZERO);
  assert.equal(session.usageRecorded, false);
  assert.ok(Math.abs(session.recordedCost! - 0.15) < 1e-9);
  assert.equal(session.counts.userMessages, 2);
  assert.equal(session.counts.assistantMessages, 6);
  assert.equal(session.counts.compactions, 1);
});

sqliteTest('crush: a subagent session reports no cost of its own and a canceled turn', async () => {
  const { global } = await dataDir();
  const { session, events } = await readSession((await found({ crushGlobalData: global, home: NO_HOME, env: {} }))[1]!, { keepEvents: true });
  assert.equal(session.id, SUB);
  assert.equal(session.parentSessionId, MAIN);
  assert.deepEqual(session.subagent, {});
  assert.deepEqual(session.models, ['gpt-5.1']);
  assert.deepEqual(ofKind(events!, 'usage'), []);
  assert.equal(session.recordedCost, undefined);
  assert.equal(session.usageRecorded, false);
  assert.deepEqual(ofKind(events!, 'tool_result').map((r) => [r.callId, r.name, r.output]), [['s2_call', 'grep_search', 'server.ts:12']]);
  assert.deepEqual(ofKind(events!, 'turn').map((t) => [t.phase, t.durationMs, t.reason]), [['aborted', 10000, 'canceled']]);
});

sqliteTest('crush: rows written by older releases read without drift', async () => {
  const { global } = await dataDir();
  const ref = (await found({ crushGlobalData: global, home: NO_HOME, env: {} }))[2]!;
  const { events, reports } = await collect(ref);
  assert.equal(ref.id, OLD);
  assert.deepEqual(problems(reports), []);
  assert.deepEqual(ofKind(events, 'tool_call').map((c) => [c.callId, c.name]), [['old_call', 'ls']]);
  assert.deepEqual(ofKind(events, 'turn').map((t) => [t.phase, t.durationMs, t.reason]), [['end', 5000, 'permission_denied']]);
  // A flat-rate model records no cost: no usage event at all.
  assert.deepEqual(ofKind(events, 'usage'), []);
  assert.equal(ofKind(events, 'session_info')[0]!.usageRecorded, false);
});

sqliteTest('crush: a bare database path reads every session; stats count the root cost once', async () => {
  const { db, root } = await dataDir();
  assert.equal(await detectAgent(db), 'crush');
  assert.equal(crush.claims!('/h/demo/.crush/crush.db'), true);
  assert.equal(crush.claims!('/h/goose/sessions/sessions.db'), false);

  const { events } = await collect(db);
  assert.deepEqual(ofKind(events, 'session_info').map((i) => [i.sessionId, i.line]), [[MAIN, 1], [SUB, 16], [OLD, 21]]);
  assert.equal(ofKind(events, 'usage').length, 1);
  const whole = await readSession(db);
  assert.equal(whole.session.usageRecorded, false);
  // A bare `<dir>/.crush/crush.db` is filed under `<dir>`.
  assert.equal(whole.session.cwd, join(root, 'demo'));

  // Read twice: the second copy is a duplicate. The total is the root's recorded cost, with the subagent's
  // 0.012 counted once (inside the root's 0.15), not 0.162.
  const agg = new UsageAggregator({ utc: true });
  for (let i = 0; i < 2; i++) for await (const e of readEvents(db)) if (e.kind === 'usage') agg.add('crush', e);
  assert.equal(agg.duplicates, 1);
  const rows = agg.result();
  assert.equal(rows.reduce((n, r) => n + r.calls, 0), 1);
  assert.ok(Math.abs(rows.reduce((n, r) => n + r.recordedCost, 0) - 0.15) < 1e-9);
  assert.ok(Math.abs(rows.reduce((n, r) => n + r.cost, 0) - 0.15) < 1e-9);
  const fp = await crush.fingerprint!({ agent: 'crush', id: '*', file: db, size: 0, modifiedAt: '' });
  assert.match(fp!.key, /^\d+:[\d.]+\|(-|\d+:[\d.]+)$/);
});

sqliteTest('crush: no other agent\'s file or database is taken for Crush', async () => {
  assert.equal(await detectAgent(CLAUDE_MAIN), 'claude-code');
  assert.equal(await detectAgent(CODEX_MAIN), 'codex');
  assert.equal(await detectAgent(QWEN_MAIN), 'qwen-code');
  const files: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    for (const e of await readdir(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) await walk(p);
      else if (!e.name.endsWith('.sql')) files.push(p);
    }
  };
  await walk(FIXTURES);
  assert.ok(files.length > 30);
  for (const f of files) assert.notEqual(await detectAgent(f), 'crush', f);

  // The other SQLite stores, built from their fixtures under the names their agents give them.
  const root = await mkdtemp(join(tmpdir(), 'agent-session-trail-crush-others-'));
  const gooseDb = join(root, 'goose', 'sessions', 'sessions.db');
  await mkdir(join(root, 'goose', 'sessions'), { recursive: true });
  await buildDb(gooseDb, (await readFile(FIXTURES + 'goose/schema-18.sql', 'utf8')) + (await readFile(FIXTURES + 'goose/sessions.sql', 'utf8')));
  assert.equal(await detectAgent(gooseDb), 'goose');
  const openCodeDb = join(root, 'opencode', 'opencode.db');
  await mkdir(join(root, 'opencode'), { recursive: true });
  await buildDb(openCodeDb, await readFile(FIXTURES + 'opencode/schema-v1.sql', 'utf8'));
  assert.notEqual(await detectAgent(openCodeDb), 'crush');
  const cursorDb = join(root, 'Cursor', 'User', 'globalStorage', 'state.vscdb');
  await mkdir(join(root, 'Cursor', 'User', 'globalStorage'), { recursive: true });
  await buildDb(cursorDb, await readFile(FIXTURES + 'cursor/global.sql', 'utf8'));
  assert.notEqual(await detectAgent(cursorDb), 'crush');
});

sqliteTest('crush: broken files, other schemas and missing sessions become unknown events', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-session-trail-crush-bad-'));
  const data = join(dir, '.crush');
  await mkdir(data, { recursive: true });
  const notDb = join(data, 'crush.db');
  await writeFile(notDb, 'this is not a database');
  const bad = await collect(notDb);
  assert.deepEqual(bad.events.map((e) => e.kind), ['unknown']);
  assert.equal(ofKind(bad.events, 'unknown')[0]!.reason, 'read_error');
  assert.deepEqual(bad.reports.map((r) => r.status), ['invalid']);

  const other = join(dir, 'other.db');
  await buildDb(other, 'CREATE TABLE notes (id INTEGER);');
  const o = await collect(other, { agent: 'crush' });
  assert.equal(ofKind(o.events, 'unknown')[0]!.detail, 'no sessions table: not a Crush session database');

  const { db } = await dataDir();
  const gone = await collect({ agent: 'crush', id: 'missing', file: db, size: 0, modifiedAt: '' });
  assert.equal(ofKind(gone.events, 'unknown')[0]!.detail, 'session missing not found');
});

sqliteTest('crush: doctor is clean on a v1.0.0 database and reports drift', async () => {
  const { global } = await dataDir();
  const ok = await runDoctor({ crushGlobalData: global, home: NO_HOME, env: {}, agents: ['crush'] });
  assert.equal(ok.clean, true);
  const a = ok.agents[0]!;
  assert.equal(a.files, 3);
  assert.equal(a.orphanToolResults, 0);
  assert.equal(a.unansweredToolCalls, 0);
  assert.equal(a.sessionsWithoutUsage, 3);
  assert.deepEqual(a.versions.map((v) => v.version), [VERSION]);

  const drift = await dataDir(DRIFT_SQL);
  const report = await runDoctor({ files: [drift.db] });
  assert.equal(report.clean, false);
  const c = report.agents.find((x) => x.agent === 'crush')!;
  const v = c.versions.find((x) => x.version === VERSION)!;
  assert.deepEqual(v.unknownTypes, { 'message:narrator': 1 });
  assert.deepEqual(Object.keys(v.unknownFields).sort(), [
    'message:tool part:tool_result.outcome:vanished',
    'message:user part:finish.reason:teleport',
    'message:user part:hologram',
    'message:user part:text.emotion',
    'session column:messages.mood',
    'session column:sessions.warp_factor',
    'session table:telemetry',
  ]);
  const { events } = await collect(drift.db);
  assert.ok(ofKind(events, 'unknown').every((e) => e.raw !== undefined), 'nothing dropped');
  assert.equal(ofKind(events, 'unknown').length, 2);
});
