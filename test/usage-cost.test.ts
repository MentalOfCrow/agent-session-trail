import assert from 'node:assert/strict';
import { appendFile, cp, mkdir, mkdtemp, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { PRICES, PRICE_OVERRIDES, PRICE_SOURCE, UNPRICED_MODELS, costOf, findPrice, priceCall, type ModelPrice } from '../src/pricing.js';
import { UsageAggregator } from '../src/stats.js';
import { codeHashFor, collectUsage, usageCacheDir } from '../src/usage.js';
import { CLAUDE_DIR, CODEX_HOME, FIXTURES, NO_HOME, settle } from './helpers.js';

test('price table records its source and date', () => {
  assert.match(PRICE_SOURCE.commit, /^[0-9a-f]{40}$/);
  assert.match(PRICE_SOURCE.date, /^\d{4}-\d{2}-\d{2}$/);
  assert.ok(PRICE_SOURCE.url.includes(PRICE_SOURCE.commit));
});

test('cost: each token class at its own price, one-hour cache writes higher', () => {
  const p: ModelPrice = { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5, cacheWrite1h: 8 };
  // 1000*4 + 2000*20 + 10000*0.2 + (3000-1000)*5 + 1000*8 = 64,000 per million
  assert.equal(costOf({ input: 1000, output: 2000, cacheRead: 10000, cacheWrite: 3000, cacheWrite1h: 1000 }, p), 0.064);
  // Missing cache prices fall back to the input price; missing one-hour price to the write price.
  assert.equal(costOf({ input: 0, output: 0, cacheRead: 1_000_000, cacheWrite: 1_000_000, cacheWrite1h: 500_000 }, { input: 2, output: 8 }), 4);
});

test('cost: prompts over 200k tokens use the long-context tier when the model has one', () => {
  const p: ModelPrice = { input: 1.25, output: 10, cacheRead: 0.125, tier: { above: 200_000, input: 2.5, output: 15, cacheRead: 0.25 } };
  const short = costOf({ input: 150_000, output: 1000, cacheRead: 50_000, cacheWrite: 0 }, p);
  const long = costOf({ input: 150_000, output: 1000, cacheRead: 60_000, cacheWrite: 0 }, p);
  assert.equal(Number(short.toFixed(6)), Number(((150_000 * 1.25 + 1000 * 10 + 50_000 * 0.125) / 1e6).toFixed(6)));
  assert.equal(Number(long.toFixed(6)), Number(((150_000 * 2.5 + 1000 * 15 + 60_000 * 0.25) / 1e6).toFixed(6)));
  // No tier prices: flat.
  assert.equal(costOf({ input: 300_000, output: 0, cacheRead: 0, cacheWrite: 0 }, { input: 1, output: 1 }), 0.3);
});

test('model names as agents write them find their price', () => {
  const key = (m: string) => findPrice(m)?.key;
  assert.equal(key('claude-sonnet-4-5'), 'claude-sonnet-4-5');
  assert.equal(key('anthropic/claude-sonnet-4-5'), 'claude-sonnet-4-5');
  assert.equal(key('claude-sonnet-4.5'), 'claude-sonnet-4-5');
  assert.equal(key('us.anthropic.claude-sonnet-4-5-20250929-v1:0'), 'claude-sonnet-4-5-20250929');
  assert.equal(key('claude-sonnet-4-5@20250929'), 'claude-sonnet-4-5');
  assert.equal(key('models/gemini-2.5-pro'), 'gemini-2.5-pro');
  assert.equal(key('openrouter/google/gemini-2.5-pro'), 'gemini-2.5-pro');
  assert.equal(key('GPT-5'), 'gpt-5');
  assert.equal(key('gpt-5-2025-08-07'), 'gpt-5-2025-08-07');
  assert.equal(findPrice('codex-auto-review'), undefined);
  assert.equal(priceCall(undefined, { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }), undefined);
});

test('aggregator: a recorded cost wins, zero means price the tokens, unknown models are counted', () => {
  const agg = new UsageAggregator({ utc: true });
  const usage = { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 };
  const ts = '2026-11-20T10:00:00.000Z';
  agg.add('opencode', { timestamp: ts, model: 'gpt-5', usage, cost: 0.5 });
  agg.add('opencode', { timestamp: ts, model: 'gpt-5', usage, cost: 0 });
  agg.add('opencode', { timestamp: ts, model: 'no-such-model', usage });
  const [gpt, none] = [agg.result().find((r) => r.model === 'gpt-5')!, agg.result().find((r) => r.model === 'no-such-model')!];
  assert.equal(gpt.recordedCost, 0.5);
  assert.equal(gpt.cost, 0.5 + findPrice('gpt-5')!.price.input);
  assert.equal(gpt.unpricedCalls, 0);
  assert.equal(none.cost, 0);
  assert.equal(none.unpricedCalls, 1);
});

test('aggregator: a call with no timestamp is in no date window, whichever end is given, and is counted as left out', () => {
  const usage = { input: 1000, output: 10, cacheRead: 0, cacheWrite: 0 };
  const feed = (options: ConstructorParameters<typeof UsageAggregator>[0]) => {
    const agg = new UsageAggregator({ utc: true, ...options });
    agg.add('codex', { timestamp: '2026-11-20T10:00:00.000Z', model: 'gpt-5', usage });
    agg.add('codex', { model: 'gpt-5', usage });
    agg.add('codex', { timestamp: 'not a time', model: 'gpt-5', usage });
    return { dates: agg.result().map((r) => [r.date, r.calls]), left: agg.undatedOutsideWindow };
  };
  assert.deepEqual(feed({}), { dates: [['2026-11-20', 1], ['unknown', 2]], left: 0 }, 'no window: kept, dated unknown');
  assert.deepEqual(feed({ since: '2026-11-01' }), { dates: [['2026-11-20', 1]], left: 2 });
  assert.deepEqual(feed({ until: '2026-11-30' }), { dates: [['2026-11-20', 1]], left: 2 });
  assert.deepEqual(feed({ since: '2026-11-01', until: '2026-11-30' }), { dates: [['2026-11-20', 1]], left: 2 });
});

async function fixtureCopy(): Promise<{ root: string; env: Record<string, string>; cache: string }> {
  const root = await mkdtemp(join(tmpdir(), 'agent-session-trail-usage-'));
  await cp(CLAUDE_DIR, join(root, 'claude'), { recursive: true });
  await cp(CODEX_HOME, join(root, 'codex'), { recursive: true });
  // Copies are a moment old; the cache keeps only sessions that have been
  // quiet for a few seconds, as nearly all real history has.
  await settle(root);
  return { root, env: { CLAUDE_CONFIG_DIR: join(root, 'claude'), CODEX_HOME: join(root, 'codex') }, cache: join(root, 'cache') };
}

test('collectUsage: workers and cache give the same rows as a plain sequential read', async () => {
  const { env, cache } = await fixtureCopy();
  const base = { env, home: NO_HOME, utc: true };
  const plain = await collectUsage({ ...base, workers: 0 });
  assert.ok(plain.rows.length > 3 && plain.duplicates === 1);
  assert.ok(plain.rows.some((r) => r.cost > 0));
  const parallel = await collectUsage({ ...base, workers: 3 });
  assert.deepEqual(parallel.rows, plain.rows);
  assert.equal(parallel.duplicates, plain.duplicates);
  const cold = await collectUsage({ ...base, workers: 3, cache });
  assert.deepEqual(cold.rows, plain.rows);
  assert.equal(cold.read, cold.sessions);
  const file = join(cache, 'usage-v1.json');
  // POSIX file modes do not exist on Windows: Node reports 0o666 for any
  // writable file there whatever was asked for, and access is decided by the
  // folder's access list instead (see UsageCache.save). So the mode is
  // checked where modes are real, and everything else in this test runs on
  // every system.
  if (process.platform !== 'win32') assert.equal((await stat(file)).mode & 0o777, 0o600, 'cache is private to the owner');
  assert.deepEqual((await readdir(cache)).sort(), ['usage-v1.json'], 'no temporary file is left beside the cache');
  assert.ok(!(await readFile(file, 'utf8')).includes('Health check'), 'cache holds no message text');
  const warm = await collectUsage({ ...base, cache });
  assert.equal(warm.read, 0, 'nothing changed, nothing read');
  assert.deepEqual(warm.rows, plain.rows);
  assert.equal(warm.duplicates, plain.duplicates);
});

test('collectUsage: a changed session is read again, a corrupt cache is ignored', async () => {
  const { env, cache } = await fixtureCopy();
  const base = { env, home: NO_HOME, utc: true, cache, workers: 0 };
  await collectUsage(base);
  const codexFile = join(env.CODEX_HOME!, 'sessions/2026/11/20/rollout-2026-11-20T11-00-00-33333333-3333-4333-8333-333333333333.jsonl');
  const line = {
    timestamp: '2026-11-20T11:30:00.000Z',
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: {
        total_token_usage: { input_tokens: 999999, cached_input_tokens: 0, output_tokens: 999999, reasoning_output_tokens: 0, total_tokens: 1999998 },
        last_token_usage: { input_tokens: 1000, cached_input_tokens: 0, output_tokens: 10, reasoning_output_tokens: 0, total_tokens: 1010 },
        model_context_window: 272000,
      },
      rate_limits: null,
    },
  };
  await appendFile(codexFile, JSON.stringify(line) + '\n');
  const after = await collectUsage(base);
  assert.equal(after.read, 1, 'only the changed file');
  assert.equal((await collectUsage(base)).read, 1, 'and again, because a file written a moment ago is not cached yet');
  const fresh = await collectUsage({ ...base, cache: false });
  assert.deepEqual(after.rows, fresh.rows);
  await writeFile(join(cache, 'usage-v1.json'), '{not json');
  const recovered = await collectUsage(base);
  assert.equal(recovered.read, recovered.sessions);
  assert.deepEqual(recovered.rows, fresh.rows);
});

test('collectUsage finds nothing in an empty home', async () => {
  const r = await collectUsage({ home: NO_HOME, env: { CLAUDE_CONFIG_DIR: FIXTURES + 'none', CODEX_HOME: FIXTURES + 'none' } });
  assert.deepEqual(r.rows, []);
  assert.equal(r.sessions, 0);
});

test('cost: Claude Haiku 5.5 bills the whole call at the higher rate card when the prompt is over 100,000 tokens (Anthropic pricing page, 2026-12-04)', () => {
  // Under: $0.10 input, $0.125 5m write, $0.20 1h write, $0.01 cache hit, $0.50 output.
  const under = priceCall('claude-haiku-5-5', { input: 40_000, output: 2_000, cacheRead: 50_000, cacheWrite: 10_000, cacheWrite1h: 4_000 })!;
  assert.equal(Number(under.toFixed(9)), Number(((40_000 * 0.1 + 2_000 * 0.5 + 50_000 * 0.01 + 6_000 * 0.125 + 4_000 * 0.2) / 1e6).toFixed(9)));
  // Over (100,001 prompt tokens): $0.50, $0.625, $1, $0.05, $2.50, on every token of the call, cache hits included.
  const over = priceCall('claude-haiku-5-5', { input: 40_001, output: 2_000, cacheRead: 50_000, cacheWrite: 10_000, cacheWrite1h: 4_000 })!;
  assert.equal(Number(over.toFixed(9)), Number(((40_001 * 0.5 + 2_000 * 2.5 + 50_000 * 0.05 + 6_000 * 0.625 + 4_000 * 1) / 1e6).toFixed(9)));
  // Exactly 100,000 stays on the lower card ("over 100,000").
  const edge = priceCall('claude-haiku-5-5', { input: 100_000, output: 0, cacheRead: 0, cacheWrite: 0 })!;
  assert.equal(Number(edge.toFixed(9)), 0.01);
});

test('cost: OpenAI GPT-5.5 prompts over 272k tokens use its long-context rates from the table', () => {
  const t = PRICES['gpt-5.5']!.tier!;
  assert.deepEqual([t.above, t.input, t.output, t.cacheRead], [272_000, 10, 45, 1]);
  assert.equal(priceCall('gpt-5.5', { input: 300_000, output: 1_000, cacheRead: 0, cacheWrite: 0 }), (300_000 * 10 + 1_000 * 45) / 1e6);
});

test('price overrides: each has a source and date; Sonnet 4.5 long context, retired Opus 4.1 and Sonnet 4 priced; codex-auto-review unpriced with a reason', () => {
  for (const o of PRICE_OVERRIDES) {
    assert.match(o.source, /^https:\/\//);
    assert.match(o.date, /^\d{4}-\d{2}-\d{2}$/);
    for (const m of o.models) assert.ok(PRICES[m], m);
  }
  // Sonnet 4.5 over 200k: $6 input, $22.50 output, cache multipliers on top.
  assert.equal(priceCall('claude-sonnet-4-5-20250929', { input: 150_000, output: 1_000, cacheRead: 60_000, cacheWrite: 0 }), (150_000 * 6 + 1_000 * 22.5 + 60_000 * 0.6) / 1e6);
  assert.equal(priceCall('claude-sonnet-4-5', { input: 150_000, output: 1_000, cacheRead: 50_000, cacheWrite: 0 }), (150_000 * 3 + 1_000 * 15 + 50_000 * 0.3) / 1e6);
  // Generated fields stay where the override adds only a tier.
  assert.equal(PRICES['claude-sonnet-4-5']!.cacheWrite1h, 6);
  assert.equal(findPrice('claude-opus-4-1-20250805')?.price.input, 15);
  assert.equal(findPrice('claude-sonnet-4-20250514')?.price.output, 15);
  assert.equal(findPrice('claude-opus-4-20250514')?.key, 'claude-opus-4-20250514');
  assert.equal(findPrice('codex-auto-review'), undefined);
  assert.match(UNPRICED_MODELS['codex-auto-review']!.reason, /no per-token rate/);
});

test('retired models are priced from their providers\' archived pages; one OpenAI never priced is listed with its reason', () => {
  const rate = (m: string) => {
    const p = findPrice(m)?.price;
    return p && [p.input, p.output, p.cacheRead, p.cacheWrite, p.cacheWrite1h];
  };
  assert.deepEqual(rate('claude-3-7-sonnet-20250219'), [3, 15, 0.3, 3.75, 6]);
  assert.deepEqual(rate('claude-3-5-sonnet-20241022'), [3, 15, 0.3, 3.75, 6]);
  assert.deepEqual(rate('claude-3-5-sonnet-20240620'), [3, 15, 0.3, 3.75, 6]);
  assert.deepEqual(rate('claude-3-5-haiku-20241022'), [0.8, 4, 0.08, 1, 1.6]);
  assert.deepEqual(rate('claude-3-opus-20240229'), [15, 75, 1.5, 18.75, 30]);
  assert.deepEqual(rate('claude-3-haiku-20240307'), [0.25, 1.25, 0.03, 0.3, 0.5]);
  assert.deepEqual(rate('claude-3-sonnet-20240229'), [3, 15, undefined, undefined, undefined]);
  assert.deepEqual(rate('us.anthropic.claude-3-7-sonnet-20250219-v1:0'), [3, 15, 0.3, 3.75, 6], 'the Bedrock spelling finds it too');
  assert.deepEqual(rate('codex-mini-latest'), [1.5, 6, 0.375, undefined, undefined]);
  assert.deepEqual(rate('gemini-2.0-flash'), [0.1, 0.4, 0.025, undefined, undefined]);
  // Gemini 1.5 Pro over 128k and Gemini 3 Pro Preview over 200k prompt tokens: the higher rate for the whole call.
  assert.equal(priceCall('gemini-1.5-pro', { input: 100_000, output: 1000, cacheRead: 28_000, cacheWrite: 0 }), (100_000 * 1.25 + 1000 * 5 + 28_000 * 0.3125) / 1e6);
  assert.equal(priceCall('gemini-1.5-pro-002', { input: 100_000, output: 1000, cacheRead: 28_001, cacheWrite: 0 }), (100_000 * 2.5 + 1000 * 10 + 28_001 * 0.625) / 1e6);
  assert.equal(priceCall('models/gemini-1.5-flash', { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 }), 0.15);
  assert.equal(priceCall('gemini-3-pro-preview', { input: 200_001, output: 1000, cacheRead: 0, cacheWrite: 0 }), (200_001 * 4 + 1000 * 18) / 1e6);
  assert.equal(findPrice('gemini-2.5-pro-preview-05-06')?.price.cacheRead, 0.31);
  // No provider page names these: they stay unpriced rather than guessed.
  assert.equal(findPrice('gemini-2.5-pro-preview-06-05'), undefined);
  assert.equal(findPrice('gpt-5-codex-mini'), undefined);
  assert.match(UNPRICED_MODELS['gpt-5-codex-mini']!.reason, /never listed a per-token rate/);
});

test('fast mode: priced at the fast rates with the model\'s cache multipliers on top; never at the standard rate when no fast rate is known', () => {
  const usage = { input: 100_000, output: 100_000, cacheRead: 0, cacheWrite: 0 };
  assert.equal(priceCall('claude-opus-5-5', usage), 2.4);
  assert.equal(priceCall('claude-opus-5-5', usage, undefined, 'standard'), 2.4);
  assert.equal(priceCall('claude-opus-5-5', usage, undefined, 'fast'), 4.8);
  assert.equal(priceCall('claude-fable-5-2', usage, undefined, 'fast'), 9.6);
  assert.equal(priceCall('claude-opus-5', usage, undefined, 'fast'), 6);
  assert.equal(priceCall('claude-opus-4-7', usage, undefined, 'fast'), 18);
  // Cache: Opus 5.5 reads at 0.05x, writes at 1.25x and 2x of the $8 fast input rate; Fable 5.2 reads at 0.025x of $16.
  const cached = { input: 0, output: 0, cacheRead: 1_000_000, cacheWrite: 2_000_000, cacheWrite1h: 1_000_000 };
  assert.equal(priceCall('claude-opus-5-5', cached, undefined, 'fast'), 0.4 + 10 + 16);
  assert.equal(priceCall('claude-fable-5-2', { ...cached, cacheWrite: 0, cacheWrite1h: 0 }, undefined, 'fast'), 0.4);
  // Fast mode costs the same over 200k input tokens.
  assert.equal(priceCall('claude-opus-5-5', { input: 300_000, output: 0, cacheRead: 0, cacheWrite: 0 }, undefined, 'fast'), 2.4);
  // A model with no fast rate, and a speed nothing is known about: no price.
  assert.equal(priceCall('claude-haiku-5-5', usage, undefined, 'fast'), undefined);
  assert.ok(priceCall('claude-haiku-5-5', usage) !== undefined, 'the model itself is priced');
  assert.equal(priceCall('claude-opus-5-5', usage, undefined, 'turbo'), undefined);

  const agg = new UsageAggregator({ utc: true });
  const ts = '2026-11-20T10:00:00.000Z';
  agg.add('claude-code', { timestamp: ts, model: 'claude-opus-5-5', usage });
  agg.add('claude-code', { timestamp: ts, model: 'claude-opus-5-5', usage, speed: 'fast' });
  agg.add('claude-code', { timestamp: ts, model: 'claude-opus-5-5', usage, speed: 'turbo' });
  agg.add('claude-code', { timestamp: ts, model: 'claude-opus-5-5', usage, speed: 'standard' });
  assert.deepEqual(agg.result().map((r) => [r.model, r.speed, r.calls, r.cost, r.unpricedCalls]), [
    ['claude-opus-5-5', undefined, 2, 4.8, 0],
    ['claude-opus-5-5', 'fast', 1, 4.8, 0],
    ['claude-opus-5-5', 'turbo', 1, 0, 1],
  ]);
});

test('every override reaches each spelling of its models the table holds: the undated name and its dated snapshots', () => {
  let snapshots = 0;
  for (const o of PRICE_OVERRIDES) {
    for (const model of o.models) {
      const keys = Object.keys(PRICES).filter((k) => k === model || (k.startsWith(model + '-') && /^\d{8}$/.test(k.slice(model.length + 1))));
      assert.ok(keys.includes(model), model);
      for (const key of keys) {
        if (key !== model) snapshots++;
        for (const [field, value] of Object.entries(o.price)) {
          assert.deepEqual((PRICES[key] as unknown as Record<string, unknown>)[field], value, `${key} lacks ${field} of the override for ${model}`);
        }
        // What a caller sees: the name as an agent wrote it finds those rates.
        assert.equal(findPrice(key)?.key, key);
      }
    }
  }
  assert.ok(snapshots >= 4, `the table holds dated snapshots of overridden models (${snapshots} checked)`);
  // The case that showed it: fast mode on Opus 4.6 and 4.7 under their dated names.
  const usage = { input: 100_000, output: 100_000, cacheRead: 0, cacheWrite: 0 };
  assert.equal(priceCall('claude-opus-4-6-20260205', usage, undefined, 'fast'), 18);
  assert.equal(priceCall('claude-opus-4-7-20260416', usage, undefined, 'fast'), 18);
  assert.equal(priceCall('claude-opus-4-7', usage, undefined, 'fast'), 18);
});

test('Qwen models: several prompt-length steps, each billing the whole call, and reasoning output at its own price where the model has one', () => {
  const call = (prompt: number, output = 1000, cacheRead = 0) => ({ input: prompt - cacheRead, output, cacheRead, cacheWrite: 0 });
  // qwen3-coder-plus: $1 / $5 up to 32k, $1.80 / $9 to 128k, $3 / $15 to 256k, $6 / $60 above; cache reads at a tenth of input.
  assert.equal(priceCall('qwen3-coder-plus', call(32_000)), (32_000 * 1 + 1000 * 5) / 1e6, 'exactly 32,000 stays in the first step');
  assert.equal(priceCall('qwen3-coder-plus', call(32_001)), (32_001 * 1.8 + 1000 * 9) / 1e6);
  assert.equal(priceCall('qwen3-coder-plus', call(128_001, 1000, 100_000)), (28_001 * 3 + 1000 * 15 + 100_000 * 0.3) / 1e6, 'the step is chosen by the whole prompt, cache reads included');
  assert.equal(priceCall('qwen3-coder-plus', call(300_000)), (300_000 * 6 + 1000 * 60) / 1e6);
  assert.equal(priceCall('qwen3-coder-plus', call(2_000_000)), (2_000_000 * 6 + 1000 * 60) / 1e6, 'over the last range: the last step');
  assert.equal(priceCall('qwen3-max', call(50_000)), (50_000 * 2.4 + 1000 * 12) / 1e6);
  // qwen-plus-latest bills reasoning output at $4 (and $12 over 256k) and the rest of the output at $1.20 (and $3.60).
  assert.equal(priceCall('qwen-plus-latest', { input: 10_000, output: 3000, cacheRead: 0, cacheWrite: 0, reasoning: 2000 }), (10_000 * 0.4 + 1000 * 1.2 + 2000 * 4) / 1e6);
  assert.equal(priceCall('qwen-plus-latest', { input: 300_000, output: 3000, cacheRead: 0, cacheWrite: 0, reasoning: 2000 }), (300_000 * 1.2 + 1000 * 3.6 + 2000 * 12) / 1e6);
  // A model with no reasoning price bills reasoning as output, as before.
  assert.equal(priceCall('gpt-5', { input: 0, output: 3000, cacheRead: 0, cacheWrite: 0, reasoning: 2000 }), (3000 * 10) / 1e6);
  // The single-tier models are untouched by the several-step rule.
  assert.equal(priceCall('gemini-2.5-pro', call(200_001)), (200_001 * 2.5 + 1000 * 15) / 1e6);
  for (const m of ['qwen3-coder-flash', 'qwen3-max', 'qwen-flash', 'qwen3.5-plus', 'qwen3.7-plus']) assert.ok(findPrice(m), m);
  // Steps are listed lowest first in the generated table.
  for (const [name, p] of Object.entries(PRICES)) {
    const steps = (p.tiers ?? []).map((t) => t.above);
    assert.deepEqual(steps, [...steps].sort((a, b) => a - b), name);
    assert.ok(!(p.tier && p.tiers), `${name} has one kind of tier`);
  }
});

test('code hash: in the package folder every adapter counts; in a bundle only the bundle file does', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-session-trail-codehash-'));
  // The package layout: usage.js next to usage-worker.js and adapters/registry.js.
  const pkg = join(root, 'pkg');
  await mkdir(join(pkg, 'adapters'), { recursive: true });
  await writeFile(join(pkg, 'usage.js'), 'u');
  await writeFile(join(pkg, 'usage-worker.js'), 'w');
  await writeFile(join(pkg, 'adapters', 'registry.js'), 'r');
  await writeFile(join(pkg, 'adapters', 'codex.js'), 'v1');
  const before = codeHashFor(join(pkg, 'usage.js'));
  await writeFile(join(pkg, 'adapters', 'codex.js'), 'v2');
  assert.notEqual(codeHashFor(join(pkg, 'usage.js')), before, 'an adapter change invalidates the cache');

  // A consumer's build folder with the library bundled into one file: the
  // consumer's other files are not read, and the bundle itself is.
  const app = join(root, 'app');
  await mkdir(app);
  await writeFile(join(app, 'bundle.js'), 'library code v1');
  await writeFile(join(app, 'other.js'), 'consumer code v1');
  const bundled = codeHashFor(join(app, 'bundle.js'));
  await writeFile(join(app, 'other.js'), 'consumer code v2');
  assert.equal(codeHashFor(join(app, 'bundle.js')), bundled);
  await writeFile(join(app, 'bundle.js'), 'library code v2');
  assert.notEqual(codeHashFor(join(app, 'bundle.js')), bundled);
});

test('usage cache folder: AGENT_SESSION_TRAIL_CACHE_DIR, else a agent-session-trail folder in the OS cache folder', () => {
  assert.equal(usageCacheDir({ AGENT_SESSION_TRAIL_CACHE_DIR: ' /work/cache ' }), '/work/cache');
  assert.match(usageCacheDir({ XDG_CACHE_HOME: '/work/xdg', LOCALAPPDATA: '/work/local' }), /agent-session-trail/);
});

test('usage cache ignores a relative XDG_CACHE_HOME on Linux', () => {
  const platform = process.platform;
  Object.defineProperty(process, 'platform', { value: 'linux' });
  try {
    assert.equal(usageCacheDir({ XDG_CACHE_HOME: 'cache' }), join(homedir(), '.cache', 'agent-session-trail'));
    assert.equal(usageCacheDir({ XDG_CACHE_HOME: '/work/cache' }), join('/work/cache', 'agent-session-trail'));
    assert.equal(usageCacheDir({ XDG_CACHE_HOME: '' }), join(homedir(), '.cache', 'agent-session-trail'));
  } finally {
    Object.defineProperty(process, 'platform', { value: platform });
  }
});
