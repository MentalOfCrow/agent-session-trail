import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SessionBuilder } from '../src/read.js';
import type { SessionRef } from '../src/schema.js';

const ref: SessionRef = { agent: 'goose', id: 's1', file: '/work/sessions.db', size: 1, modifiedAt: '2026-01-01T00:00:00.000Z' };

test('SessionBuilder orders timestamps by instant when agents mix offsets', () => {
  const b = new SessionBuilder(ref);
  // 06:00Z sorts first as a string, but 10:00+05:00 (05:00Z) is earlier, and
  // 07:30+00:00 is later than 07:00Z although "+" sorts before "Z".
  b.add({ kind: 'turn', line: 1, phase: 'start', timestamp: '2026-01-01T06:00:00Z' });
  b.add({ kind: 'turn', line: 2, phase: 'start', timestamp: '2026-01-01T10:00:00+05:00' });
  b.add({ kind: 'turn', line: 3, phase: 'end', timestamp: '2026-01-01T07:00:00Z' });
  b.add({ kind: 'turn', line: 4, phase: 'end', timestamp: '2026-01-01T07:30:00+00:00' });
  const s = b.result();
  assert.equal(s.startedAt, '2026-01-01T10:00:00+05:00');
  assert.equal(s.endedAt, '2026-01-01T07:30:00+00:00');
});

test('SessionBuilder keeps a timestamp that does not parse, in string order', () => {
  const b = new SessionBuilder(ref);
  b.add({ kind: 'turn', line: 1, phase: 'start', timestamp: 'b-not-a-date' });
  b.add({ kind: 'turn', line: 2, phase: 'start', timestamp: 'a-not-a-date' });
  const s = b.result();
  assert.equal(s.startedAt, 'a-not-a-date');
  assert.equal(s.endedAt, 'b-not-a-date');
});

test('SessionBuilder: a usage event with only a recorded cost keeps usageRecorded false; one with tokens clears it', () => {
  const b = new SessionBuilder(ref);
  b.add({ kind: 'session_info', line: 1, usageRecorded: false });
  b.add({ kind: 'usage', line: 2, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, cost: 0.5 });
  b.add({ kind: 'session_info', line: 3, usageRecorded: false });
  assert.equal(b.result().usageRecorded, false);
  assert.equal(b.result().recordedCost, 0.5);
  b.add({ kind: 'usage', line: 4, usage: { input: 10, output: 1, cacheRead: 0, cacheWrite: 0 } });
  b.add({ kind: 'session_info', line: 5, usageRecorded: false });
  assert.equal(b.result().usageRecorded, undefined);
});
