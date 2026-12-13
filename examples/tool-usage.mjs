// Print how many times each tool was called in the sessions of one agent.
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { AGENTS, findSessions, readEvents } from 'agent-session-trail';

export async function main({ agent = 'claude-code', log = console.log, ...locations } = {}) {
  if (!AGENTS.includes(agent)) throw new Error('Unknown agent: ' + agent);
  const counts = new Map();
  for await (const session of findSessions({ ...locations, agents: [agent] })) {
    for await (const event of readEvents(session)) {
      if (event.kind === 'tool_call') counts.set(event.name, (counts.get(event.name) ?? 0) + 1);
    }
  }

  for (const [name, count] of [...counts].sort(([a], [b]) => a.localeCompare(b))) {
    log(name + ': ' + count);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({ options: { home: { type: 'string' }, agent: { type: 'string' } } });
  await main(values);
}
