import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CLAUDE_DIR, CLAUDE_MAIN, NO_HOME } from './helpers.js';

async function example(name: string): Promise<{ main: (options: Record<string, unknown>) => Promise<void> }> {
  return import(new URL('../../examples/' + name + '.mjs', import.meta.url).href);
}

test('daily-cost prints the last seven days and the fixture total', async () => {
  const output: string[] = [];
  const { main } = await example('daily-cost');
  await main({
    home: NO_HOME, claudeDirs: [CLAUDE_DIR], agents: ['claude-code'],
    now: Date.parse('2026-11-20T12:00:00Z'), log: (line: string) => output.push(line),
  });
  assert.equal(output.length, 7);
  assert.equal(output[0], '2026-11-14 USD 0.000000');
  assert.equal(output[6], '2026-11-20 USD 0.033268');
});

test('session-to-markdown prints message headings and tool names', async () => {
  const output: string[] = [];
  const { main } = await example('session-to-markdown');
  await main({ path: CLAUDE_MAIN, log: (line: string) => output.push(line) });
  assert.ok(output.includes('## user\n\nAdd a health check endpoint to the server.\n'));
  assert.ok(output.includes('**Tool:** Read\n'));
});

test('tool-usage counts tool calls across an agent’s fixture sessions', async () => {
  const output: string[] = [];
  const { main } = await example('tool-usage');
  await main({
    home: NO_HOME, claudeDirs: [CLAUDE_DIR], agent: 'claude-code',
    log: (line: string) => output.push(line),
  });
  assert.ok(output.includes('Read: 1'));
  assert.ok(output.includes('Bash: 1'));
});
