// Print user and assistant messages and tool names from a local session as Markdown.
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { readEvents, refForFile } from 'agent-session-trail';

export async function main({ path, home, log = console.log } = {}) {
  if (!path) throw new Error('Usage: node examples/session-to-markdown.mjs [--home folder] <session-file>');

  for await (const event of readEvents(await refForFile(resolve(home ?? '.', path)))) {
    if (event.kind === 'message' && !event.injected && ['user', 'assistant'].includes(event.role)) {
      log('## ' + event.role + '\n\n' + event.text + '\n');
    } else if (event.kind === 'tool_call') {
      log('**Tool:** ' + event.name + '\n');
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values, positionals } = parseArgs({
    options: { home: { type: 'string' } },
    allowPositionals: true,
  });
  await main({ ...values, path: positionals[0] });
}
