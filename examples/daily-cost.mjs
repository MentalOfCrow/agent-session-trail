// Print the recorded or estimated USD cost for each of the last seven UTC days.
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { collectUsage } from 'agent-session-trail';

const DAY_MS = 86_400_000;
const day = (ms) => new Date(ms).toISOString().slice(0, 10);

export async function main(options = {}) {
  const { now = Date.now(), log = console.log, ...locations } = options;
  const since = day(now - 6 * DAY_MS);
  const until = day(now);
  const { rows } = await collectUsage({ ...locations, since, until, utc: true, workers: 1 });
  const totals = new Map();
  for (const row of rows) totals.set(row.date, (totals.get(row.date) ?? 0) + row.cost);

  for (let offset = 6; offset >= 0; offset--) {
    const date = day(now - offset * DAY_MS);
    log(date + ' USD ' + (totals.get(date) ?? 0).toFixed(6));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({ options: { home: { type: 'string' } } });
  await main(values);
}
