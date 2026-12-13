// The CLI as a user meets it: what it prints for hostile or private content,
// which arguments it refuses, and how doctor writes paths.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { PathRewriter } from '../src/redact.js';
import { CLAUDE_DIR, CODEX_HOME, FIXTURES, HAS_SQLITE, NO_HOME, isolatedEnv, sqliteTest } from './helpers.js';

const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));

function run(env: Record<string, string>, ...args: string[]) {
  const r = spawnSync(process.execPath, [CLI, ...args], { env: isolatedEnv({ TZ: 'UTC', ...env }), encoding: 'utf8' });
  return { code: r.status, out: r.stdout, err: r.stderr };
}
const fixtures = (...args: string[]) => run({ CLAUDE_CONFIG_DIR: CLAUDE_DIR, CODEX_HOME }, ...args);

const ESC = '\u001b';
const BEL = '\u0007';
const CSI8 = '\u009b'; // the 8-bit form of ESC [
const HOSTILE_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';

/** A Claude Code home whose one session carries terminal escape sequences in its title and prompt. */
function hostileHome(): string {
  const dir = join(mkdtempSync(join(tmpdir(), 'agent-session-trail-escape-')), 'claude');
  const project = join(dir, 'projects', '-work-demo');
  mkdirSync(project, { recursive: true });
  const base = { isSidechain: false, userType: 'external', cwd: '/work/demo', sessionId: HOSTILE_ID, version: '2.0.14', gitBranch: '' };
  const lines = [
    { ...base, parentUuid: null, type: 'user', uuid: 'eeee0001-0000-4000-8000-000000000001', timestamp: '2026-01-01T00:00:00.000Z',
      message: { role: 'user', content: `Read ${ESC}]52;c;aGVsbG8=${BEL} then ${ESC}[2J and ${CSI8}31m done` } },
    { type: 'custom-title', customTitle: `${ESC}]0;spoofed${BEL}Title`, sessionId: HOSTILE_ID },
  ];
  writeFileSync(join(project, `${HOSTILE_ID}.jsonl`), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return dir;
}

test('list and show never write terminal control characters from session content', () => {
  const env = { CLAUDE_CONFIG_DIR: hostileHome(), CODEX_HOME: join(NO_HOME, 'codex') };
  for (const args of [['list'], ['show', HOSTILE_ID], ['show', HOSTILE_ID, '--full'], ['show', HOSTILE_ID, '--json'], ['show', HOSTILE_ID, '--ndjson']]) {
    const r = run(env, ...args);
    assert.equal(r.code, 0, `${args.join(' ')}: ${r.err}`);
    for (const c of [ESC, BEL, CSI8]) assert.ok(!r.out.includes(c), `${args.join(' ')} printed U+${c.charCodeAt(0).toString(16).padStart(4, '0')} raw`);
  }
  const shown = run(env, 'show', HOSTILE_ID).out;
  assert.match(shown, /Title: \\u001b\]0;spoofed\\u0007Title/);
  assert.match(shown, /\\u001b\]52;c;aGVsbG8=\\u0007/);
  assert.match(shown, /\\u009b31m/);
  // The escaped JSON is still valid JSON holding the original characters.
  const json = JSON.parse(run(env, 'show', HOSTILE_ID, '--json').out) as { session: { title: string } };
  assert.equal(json.session.title, `${ESC}]0;spoofed${BEL}Title`);
});

test('list and show never write Unicode direction controls or line separators from session content', () => {
  // A title that displays as "report-exe.txt" in a terminal that honours the
  // override, and a prompt with every other invisible direction control.
  const RLO = '\u202e';
  const others = ['\u061c', '\u200e', '\u200f', '\u2028', '\u2029', '\u202a', '\u202b', '\u202c', '\u202d', '\u2066', '\u2067', '\u2068', '\u2069'];
  const dir = join(mkdtempSync(join(tmpdir(), 'agent-session-trail-bidi-')), 'claude');
  const project = join(dir, 'projects', '-work-demo');
  mkdirSync(project, { recursive: true });
  const id = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const base = { isSidechain: false, userType: 'external', cwd: '/work/demo', sessionId: id, version: '2.0.14', gitBranch: '' };
  const title = `report-${RLO}txt.exe \u05e9\u05dc\u05d5\u05dd`;
  writeFileSync(join(project, `${id}.jsonl`), [
    { ...base, parentUuid: null, type: 'user', uuid: 'dddd0001-0000-4000-8000-000000000001', timestamp: '2026-01-01T00:00:00.000Z', message: { role: 'user', content: `Open ${others.join('x')} now` } },
    { type: 'custom-title', customTitle: title, sessionId: id },
  ].map((l) => JSON.stringify(l)).join('\n') + '\n');
  const env = { CLAUDE_CONFIG_DIR: dir, CODEX_HOME: join(NO_HOME, 'codex') };
  for (const args of [['list'], ['show', id], ['show', id, '--full'], ['show', id, '--json'], ['show', id, '--ndjson']]) {
    const r = run(env, ...args);
    assert.equal(r.code, 0, `${args.join(' ')}: ${r.err}`);
    for (const c of [RLO, ...others]) assert.ok(!r.out.includes(c), `${args.join(' ')} printed U+${c.charCodeAt(0).toString(16).padStart(4, '0')} raw`);
  }
  // The override is made visible; the Hebrew word after it is text and is printed as it is.
  assert.match(run(env, 'show', id).out, /Title: report-\\u202etxt\.exe \u05e9\u05dc\u05d5\u05dd/);
  assert.match(run(env, 'show', id, '--full').out, /\\u061cx\\u200ex\\u200fx\\u2028x\\u2029x\\u202ax/);
  // Escaped JSON is still valid JSON holding the original characters.
  const json = JSON.parse(run(env, 'show', id, '--json').out) as { session: { title: string } };
  assert.equal(json.session.title, title);
});

test('options a command does not take, extra arguments and impossible dates are refused', () => {
  const refused: [string[], RegExp][] = [
    [['list', '--limt', '3'], /list has no option --limt/],
    [['list', 'extra'], /unexpected argument "extra" for list/],
    [['list', '--agent', '--json'], /--agent needs a value/],
    [['list', '-x'], /unknown option -x/],
    [['show', '1111', '--strict'], /show has no option --strict/],
    [['stats', '--since', '2026-13-45'], /--since needs a real date/],
    [['stats', '--until', '2026-02-30'], /--until needs a real date/],
    [['doctor', '--limit', '3'], /doctor has no option --limit/],
    [['list', '--limit='], /--limit needs a whole number/],
    [['list', '--limit', '1.5'], /--limit needs a whole number/],
    [['list', '--json=false'], /--json takes no value/],
  ];
  for (const [args, message] of refused) {
    const r = fixtures(...args);
    assert.equal(r.code, 2, `${args.join(' ')} exited ${r.code}: ${r.out}`);
    assert.match(r.err, message);
  }
  assert.equal(fixtures('stats', '--since', '2024-02-29', '--json').code, 0, 'a leap day is a real date');
  assert.equal(fixtures('list', '--limit=2', '--json').code, 0);
});

/** A home with Claude Code history under a project folder that names a person and a client. */
function privateHome(): { home: string; project: string } {
  const home = mkdtempSync(join(tmpdir(), 'agent-session-trail-home-'));
  const project = join(home, '.claude', 'projects', '-Users-someone-secret-project');
  mkdirSync(project, { recursive: true });
  const id = '77777777-7777-4777-8777-777777777777';
  const user = { parentUuid: null, isSidechain: false, userType: 'external', cwd: '/work/demo', sessionId: id, version: '2.0.14', gitBranch: '',
    type: 'user', uuid: 'ffff0001-0000-4000-8000-000000000001', timestamp: '2026-01-01T00:00:00.000Z', message: { role: 'user', content: 'Start.' } };
  writeFileSync(join(project, `${id}.jsonl`), JSON.stringify(user) + '\n{"broken json\n');
  return { home, project };
}

test('doctor text output writes the home folder as ~; JSON keeps full paths', () => {
  const { home } = privateHome();
  const env = { HOME: home, USERPROFILE: home, CODEX_HOME: join(NO_HOME, 'codex') };
  const text = run(env, 'doctor');
  assert.equal(text.code, 0, text.err);
  assert.match(text.out, /invalid: invalid_json at ~[\\/]\.claude[\\/]projects[\\/]-Users-someone-secret-project[\\/]77777777-7777-4777-8777-777777777777\.jsonl:2/);
  assert.ok(!text.out.includes(home), 'no full home path in the text output');
  const json = run(env, 'doctor', '--json');
  const report = JSON.parse(json.out) as { agents: { invalidLines: { file: string }[] }[] };
  assert.ok(report.agents[0]!.invalidLines[0]!.file.startsWith(home), 'JSON keeps the path a program can open');
});

test('doctor --redact replaces every path with the agent and a short hash, in text and JSON', () => {
  const { home } = privateHome();
  const env = { HOME: home, USERPROFILE: home, CODEX_HOME: join(NO_HOME, 'codex') };
  for (const args of [['doctor', '--redact'], ['doctor', '--redact', '--json']]) {
    const r = run(env, ...args);
    assert.equal(r.code, 0, r.err);
    assert.ok(!r.out.includes(home), `${args.join(' ')}: home path printed`);
    assert.ok(!r.out.includes('secret-project'), `${args.join(' ')}: project folder printed`);
    assert.ok(!r.out.includes('.claude'), `${args.join(' ')}: agent folder printed`);
    assert.match(r.out, /claude-code:[0-9a-f]{8}/);
  }
});

test('path rewriting: quoted paths with spaces, bare paths, home only at a segment boundary', () => {
  const redact = new PathRewriter('redact', '/home/al');
  const file = '/home/al/Library/Application Support/Cursor/User/globalStorage/state.vscdb';
  const detail = `ENOENT: no such file or directory, open '/home/al/My Files/x.json'; also ${file}-wal and /var/data/y.db`;
  const out = redact.text('cursor', detail, [file]);
  assert.ok(!/\/home|My Files|Application Support|\/var\/data/.test(out), out);
  assert.match(out, /open 'cursor:[0-9a-f]{8}'/);
  assert.match(out, /also cursor:[0-9a-f]{8}-wal and cursor:[0-9a-f]{8}$/);
  assert.equal(redact.path('cursor', file), redact.path('cursor', file), 'one path, one token');
  assert.notEqual(redact.path('cursor', file), redact.path('cursor', '/home/al/other.db'));

  const home = new PathRewriter('home', '/home/al');
  assert.equal(home.text('codex', '/home/al/.codex/x.jsonl and /home/alice/y', []), '~/.codex/x.jsonl and /home/alice/y');
  assert.equal(new PathRewriter('home', '/').text('codex', '/etc/x', []), '/etc/x', 'a home of / changes nothing');
});

test('show asks for a path when an id names more than one session; list shows - for folder sizes', () => {
  // The same Cline task in an editor's storage (a remote-server user folder,
  // found under any OS's home) and in the Cline SDK data folder.
  const home = mkdtempSync(join(tmpdir(), 'agent-session-trail-dupe-'));
  cpSync(join(FIXTURES, 'cline/vscode/Code'), join(home, '.vscode-server', 'data'), { recursive: true });
  const env = { HOME: home, USERPROFILE: home, CLINE_DIR: join(FIXTURES, 'cline/dotcline'), CODEX_HOME: join(NO_HOME, 'codex') };
  const listed = JSON.parse(run(env, 'list', '--json', '--limit', '0', '--agent', 'cline').out) as { sessions: { ref: { id: string } }[] };
  const copies = listed.sessions.filter((s) => s.ref.id === '1733000000000').length;
  assert.equal(copies, 2, 'the fixture holds the task twice');
  const r = run(env, 'show', '1733000000000');
  assert.equal(r.code, 2);
  assert.match(r.err, /is the id of 2 sessions; give the path/);
  assert.match(r.err, /saoudrizwan\.claude-dev/);
  assert.match(r.err, /dotcline/);

  const text = run(env, 'list', '--agent', 'cline', '--limit', '0', '--no-peek').out;
  const row = text.split('\n').find((l) => l.includes('1733000000000') && l.includes('cline'));
  assert.ok(row && /\s-\s*$/.test(row), `a task folder's size prints as -: ${row}`);
});

test('doctor --strict exits 1 when a SQLite store could not be checked', { skip: HAS_SQLITE && 'this Node has node:sqlite' }, () => {
  const data = join(mkdtempSync(join(tmpdir(), 'agent-session-trail-strict-')), 'goose');
  mkdirSync(join(data, 'data', 'sessions'), { recursive: true });
  writeFileSync(join(data, 'data', 'sessions', 'sessions.db'), 'SQLite format 3\0');
  const r = run({ GOOSE_PATH_ROOT: data, CODEX_HOME: join(NO_HOME, 'codex') }, 'doctor', '--strict', '--agent', 'goose');
  assert.equal(r.code, 1, r.out + r.err);
  assert.match(r.err, /--strict: 1 SQLite store not checked/);
});

sqliteTest('the CLI does not print Node\'s SQLite experimental warning, in the main thread or the workers', async () => {
  const { buildDb } = await import('./helpers.js');
  const { readFile } = await import('node:fs/promises');
  const root = mkdtempSync(join(tmpdir(), 'agent-session-trail-warn-'));
  const data = join(root, 'opencode');
  mkdirSync(data, { recursive: true });
  const sql = async (name: string) => readFile(join(FIXTURES, 'opencode', name), 'utf8');
  await buildDb(join(data, 'opencode.db'), (await sql('schema-v1.sql')) + (await sql('v1.sql')));
  const env = { XDG_DATA_HOME: root, CODEX_HOME: join(NO_HOME, 'codex'), AGENT_SESSION_TRAIL_CACHE_DIR: join(root, 'cache') };
  for (const args of [['list', '--agent', 'opencode'], ['stats', '--agent', 'opencode', '--workers', '2', '--no-cache'], ['doctor', '--agent', 'opencode']]) {
    const r = run(env, ...args);
    assert.equal(r.code, 0, `${args.join(' ')}: ${r.err}`);
    assert.ok(!/ExperimentalWarning|SQLite is an experimental/.test(r.err), `${args.join(' ')}: ${r.err}`);
  }
});

test('values from session content cannot add lines to show or stats output', () => {
  const dir = join(mkdtempSync(join(tmpdir(), 'agent-session-trail-forge-')), 'claude');
  const project = join(dir, 'projects', '-work-demo');
  mkdirSync(project, { recursive: true });
  const id = 'abababab-abab-4bab-8bab-abababababab';
  const base = { isSidechain: false, userType: 'external', cwd: '/work/demo', sessionId: id, version: '2.0.14\nTokens: in 0, out 0', gitBranch: '' };
  const model = 'claude-x\n2026-11-01  codex  gpt-5  1  999,999';
  writeFileSync(join(project, `${id}.jsonl`), [
    { ...base, parentUuid: null, type: 'user', uuid: 'abab0001-0000-4000-8000-000000000001', timestamp: '2026-01-01T00:00:00.000Z', message: { role: 'user', content: 'Start.' } },
    { ...base, parentUuid: 'abab0001-0000-4000-8000-000000000001', type: 'assistant', uuid: 'abab0002-0000-4000-8000-000000000002', timestamp: '2026-01-01T00:00:01.000Z', requestId: 'req_ab',
      message: { id: 'msg_ab', type: 'message', role: 'assistant', model, content: [{ type: 'text', text: 'Done.' }], usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } },
  ].map((l) => JSON.stringify(l)).join('\n') + '\n');
  const env = { CLAUDE_CONFIG_DIR: dir, CODEX_HOME: join(NO_HOME, 'codex') };
  const shown = run(env, 'show', id);
  assert.equal(shown.code, 0, shown.err);
  assert.equal(shown.out.split('\n').filter((l) => l.startsWith('Tokens:')).length, 1, shown.out);
  assert.ok(!shown.out.split('\n').some((l) => l.startsWith('2026-11-01')), shown.out);
  const stats = run(env, 'stats', '--no-cache', '--utc');
  assert.equal(stats.code, 0, stats.err);
  assert.ok(!stats.out.split('\n').some((l) => /^2026-11-01\s+codex/.test(l)), stats.out);
});

test('stats CSV keeps a synthetic model with comma, quote and newline in one field', () => {
  const dir = join(mkdtempSync(join(tmpdir(), 'agent-session-trail-csv-')), 'claude');
  const project = join(dir, 'projects', '-work-demo');
  mkdirSync(project, { recursive: true });
  const id = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
  const model = 'demo, "preview"\nnext';
  writeFileSync(join(project, id + '.jsonl'), JSON.stringify({
    type: 'assistant', sessionId: id, uuid: 'eeee0002-0000-4000-8000-000000000002',
    timestamp: '2026-01-01T00:00:01.000Z', version: '2.0.14', cwd: '/work/demo', requestId: 'req_csv',
    message: { id: 'msg_csv', type: 'message', role: 'assistant', model, content: [{ type: 'text', text: 'Done.' }], usage: { input_tokens: 1234, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } },
  }) + '\n');
  const csv = run({ CLAUDE_CONFIG_DIR: dir }, 'stats', '--agent', 'claude-code', '--csv', '--no-cache', '--utc');
  assert.equal(csv.code, 0, csv.err);
  assert.equal(csv.out.split('\n').length, 3);
  assert.match(csv.out, /2026-01-01,claude-code,"demo, ""preview""\\nnext",,1,1234,5,0,0,,0,1\n$/);
  assert.match(csv.err, /Not priced:/);
});

test('stats CSV shows a model name that looks like a formula as text', () => {
  const dir = join(mkdtempSync(join(tmpdir(), 'agent-session-trail-csv-formula-')), 'claude');
  const project = join(dir, 'projects', '-work-demo');
  mkdirSync(project, { recursive: true });
  const id = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
  writeFileSync(join(project, id + '.jsonl'), JSON.stringify({
    type: 'assistant', sessionId: id, uuid: 'ffff0002-0000-4000-8000-000000000002',
    timestamp: '2026-01-01T00:00:01.000Z', version: '2.0.14', cwd: '/work/demo', requestId: 'req_formula',
    message: { id: 'msg_formula', type: 'message', role: 'assistant', model: '=HYPERLINK("http://example.invalid","x")', content: [{ type: 'text', text: 'Done.' }], usage: { input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } },
  }) + '\n');
  const csv = run({ CLAUDE_CONFIG_DIR: dir }, 'stats', '--agent', 'claude-code', '--csv', '--no-cache', '--utc');
  assert.equal(csv.code, 0, csv.err);
  assert.match(csv.out, /^2026-01-01,claude-code,"'=HYPERLINK\(""http:\/\/example\.invalid"",""x""\)",,1,10,1,0,0,,0,1$/m);
});

test('doctor prints a file name with a newline in it on one line', { skip: process.platform === 'win32' && 'Windows file names cannot hold a newline' }, () => {
  const home = mkdtempSync(join(tmpdir(), 'agent-session-trail-doctor-name-'));
  const day = join(home, 'sessions', '2026', '11', '20');
  mkdirSync(day, { recursive: true });
  writeFileSync(join(day, 'rollout-2026-11-20T10-00-00-x\n  note: FORGED LINE\n.jsonl'), '{"broken json\n');
  const r = run({ CODEX_HOME: home, CLAUDE_CONFIG_DIR: join(NO_HOME, 'claude') }, 'doctor', '--agent', 'codex');
  assert.ok(!r.out.split('\n').some((l) => l.trim() === 'note: FORGED LINE'), r.out);
  assert.match(r.out, /\\n  note: FORGED LINE\\n\.jsonl/);
});

sqliteTest('Crush through the CLI: show prints the recorded cost, stats counts the root cost once, doctor is clean', async () => {
  const { buildDb } = await import('./helpers.js');
  const { readFile } = await import('node:fs/promises');
  const root = mkdtempSync(join(tmpdir(), 'agent-session-trail-crush-cli-'));
  const data = join(root, 'demo', '.crush');
  mkdirSync(data, { recursive: true });
  await buildDb(join(data, 'crush.db'), (await readFile(FIXTURES + 'crush/schema.sql', 'utf8')) + (await readFile(FIXTURES + 'crush/sessions.sql', 'utf8')));
  const env = { CRUSH_DATA_DIR: data, CODEX_HOME: join(NO_HOME, 'codex'), AGENT_SESSION_TRAIL_CACHE_DIR: join(root, 'cache') };

  const show = run(env, 'show', '11111111-1111-4111-8111-111111111111');
  assert.equal(show.code, 0, show.err);
  assert.match(show.out, /Tokens: not recorded in the files \(unknown, not zero\)/);
  assert.match(show.out, /usage claude-sonnet-4-5: recorded cost \$0\.15, no token counts/);

  const stats = run(env, 'stats', '--agent', 'crush', '--utc', '--json');
  assert.equal(stats.code, 0, stats.err);
  const rows = (JSON.parse(stats.out) as { rows: { calls: number; recordedCost: number }[] }).rows;
  assert.equal(rows.reduce((n, r) => n + r.calls, 0), 1);
  assert.ok(Math.abs(rows.reduce((n, r) => n + r.recordedCost, 0) - 0.15) < 1e-9, stats.out);

  const doctor = run(env, 'doctor', '--strict', '--agent', 'crush');
  assert.equal(doctor.code, 0, doctor.out + doctor.err);
  assert.match(doctor.out, /sessions with no token counts on disk 3/);
});
