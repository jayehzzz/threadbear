// Usage history (docs/protocol.md): the token tally read from the CLIs'
// transcripts, the limit samples and usage.stats. Temp folders and a fake
// clock only; nothing reads a real transcript.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { TokenTally, HOUR_MS } from '../../src/token-tally.ts';
import type { TallyAccount } from '../../src/token-tally.ts';
import { UsageHistory, MAX_GAP_MS } from '../../src/usage-history.ts';
import { UsageStore } from '../../src/usage.ts';
import { usageStatsMethods } from '../../src/usage-stats.ts';
import type { AccountUsage } from '../../src/protocol.ts';
import { RpcError } from '../../src/protocol.ts';
import { FakeClock } from '../../src/clock.ts';
import { nullLogger } from '../../src/log.ts';
import { tmpDir } from '../helpers/tmp.ts';

const NOW = Date.parse('2026-10-29T10:30:00.000Z');
const H = (iso: string) => Date.parse(iso);

function assistant(id: string, at: string, usage: { input?: number; output?: number; read?: number; write?: number }): string {
  return JSON.stringify({
    type: 'assistant',
    timestamp: at,
    message: {
      id,
      model: 'claude-x',
      content: [{ type: 'text', text: 'hi "type":"assistant"' }],
      usage: { input_tokens: usage.input ?? 0, output_tokens: usage.output ?? 0, cache_read_input_tokens: usage.read ?? 0, cache_creation_input_tokens: usage.write ?? 0 },
    },
  });
}

function tokenCount(at: string, total: { input: number; cached: number; output: number; write?: number } | null): string {
  return JSON.stringify({
    timestamp: at,
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: total ? { total_token_usage: { input_tokens: total.input, cached_input_tokens: total.cached, cache_write_input_tokens: total.write ?? 0, output_tokens: total.output } } : null,
    },
  });
}

function setup() {
  const home = tmpDir();
  const claudeDir = path.join(home, 'claude-a');
  const codexDir = path.join(home, 'codex-a');
  fs.mkdirSync(path.join(claudeDir, 'projects', 'proj', 'sess', 'subagents'), { recursive: true });
  fs.mkdirSync(path.join(codexDir, 'sessions', '2026', '10', '29'), { recursive: true });
  const accounts: TallyAccount[] = [
    { id: 'claude-a', provider: 'claude', configDir: claudeDir },
    { id: 'codex-a', provider: 'codex', configDir: codexDir },
  ];
  const clock = new FakeClock(NOW);
  const data = path.join(home, 'data');
  fs.mkdirSync(data);
  const make = () => new TokenTally({ dataDir: data, clock, log: nullLogger, accounts: () => accounts });
  return { home, claudeDir, codexDir, accounts, clock, data, make };
}

function hoursOf(t: TokenTally, id: string) {
  return t.rows(0).find((r) => r.accountId === id)?.hours ?? [];
}

test('tally: a streamed Claude message written three times counts once, at its biggest', async () => {
  const s = setup();
  const f = path.join(s.claudeDir, 'projects', 'proj', 'a.jsonl');
  fs.writeFileSync(
    f,
    [
      JSON.stringify({ type: 'user', timestamp: '2026-10-29T09:00:00Z', message: { content: 'hello' } }),
      assistant('m1', '2026-10-29T09:10:00Z', { input: 10, output: 1, read: 100, write: 5 }),
      assistant('m1', '2026-10-29T09:10:01Z', { input: 10, output: 20, read: 100, write: 5 }),
      assistant('m1', '2026-10-29T09:10:02Z', { input: 10, output: 30, read: 100, write: 5 }),
      assistant('m2', '2026-10-29T10:05:00Z', { input: 1, output: 2, read: 3, write: 4 }),
    ].join('\n') + '\n',
  );
  const t = s.make();
  assert.equal(t.isReady(), false);
  await t.pass();
  assert.equal(t.isReady(), true);
  assert.deepEqual(hoursOf(t, 'claude-a'), [
    [H('2026-10-29T09:00:00Z'), 10, 30, 100, 5],
    [H('2026-10-29T10:00:00Z'), 1, 2, 3, 4],
  ]);
});

test('tally: subagent transcripts count, appended lines are read once, a partial line waits', async () => {
  const s = setup();
  const f = path.join(s.claudeDir, 'projects', 'proj', 'sess', 'subagents', 'agent-1.jsonl');
  fs.writeFileSync(f, assistant('m1', '2026-10-29T10:00:00Z', { input: 5, output: 5 }) + '\n');
  const t = s.make();
  await t.pass();
  assert.deepEqual(hoursOf(t, 'claude-a'), [[H('2026-10-29T10:00:00Z'), 5, 5, 0, 0]]);
  // Nothing new: nothing added.
  await t.pass();
  assert.deepEqual(hoursOf(t, 'claude-a'), [[H('2026-10-29T10:00:00Z'), 5, 5, 0, 0]]);
  // Half a line, then the rest of it.
  const line = assistant('m2', '2026-10-29T10:20:00Z', { input: 1, output: 1 });
  fs.appendFileSync(f, line.slice(0, 40));
  await t.pass();
  assert.deepEqual(hoursOf(t, 'claude-a'), [[H('2026-10-29T10:00:00Z'), 5, 5, 0, 0]]);
  fs.appendFileSync(f, line.slice(40) + '\n');
  await t.pass();
  assert.deepEqual(hoursOf(t, 'claude-a'), [[H('2026-10-29T10:00:00Z'), 6, 6, 0, 0]]);
  // A message streamed across two looks only adds its growth.
  fs.appendFileSync(f, assistant('m2', '2026-10-29T10:20:01Z', { input: 1, output: 9 }) + '\n');
  await t.pass();
  assert.deepEqual(hoursOf(t, 'claude-a'), [[H('2026-10-29T10:00:00Z'), 6, 14, 0, 0]]);
});

test('tally: what it read survives a restart, and a file cut short is read again', async () => {
  const s = setup();
  const f = path.join(s.claudeDir, 'projects', 'proj', 'a.jsonl');
  fs.writeFileSync(f, assistant('m1', '2026-10-29T10:00:00Z', { input: 5 }) + '\n' + assistant('m2', '2026-10-29T10:01:00Z', { input: 5 }) + '\n');
  const t1 = s.make();
  await t1.pass();
  await t1.flushed();
  const t2 = s.make();
  assert.equal(t2.isReady(), true, 'ready is kept');
  await t2.pass();
  assert.deepEqual(hoursOf(t2, 'claude-a'), [[H('2026-10-29T10:00:00Z'), 10, 0, 0, 0]], 'not counted twice');
  fs.writeFileSync(f, assistant('m3', '2026-10-29T10:02:00Z', { input: 1 }) + '\n');
  await t2.pass();
  assert.deepEqual(hoursOf(t2, 'claude-a'), [[H('2026-10-29T10:00:00Z'), 11, 0, 0, 0]]);
});

test('tally: a version 2 cache preserves model totals and file cursors after upgrade', async () => {
  const s = setup();
  const f = path.join(s.claudeDir, 'projects', 'proj', 'a.jsonl');
  fs.writeFileSync(f, assistant('m1', '2026-10-29T10:00:00Z', { input: 11, output: 3 }) + '\n');
  const t1 = s.make();
  await t1.pass();
  await t1.flushed();
  const cacheFile = path.join(s.data, 'token-tally.json');
  const cache = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
  cache.version = 2;
  fs.writeFileSync(cacheFile, JSON.stringify(cache));
  const t2 = s.make();
  assert.equal(t2.isReady(), true);
  await t2.pass();
  assert.deepEqual(hoursOf(t2, 'claude-a'), [[H('2026-10-29T10:00:00Z'), 11, 3, 0, 0]]);
  assert.equal(t2.modelRows(0)[0].model, 'claude-x');
  fs.appendFileSync(f, assistant('m2', '2026-10-29T10:02:00Z', { input: 2 }) + '\n');
  await t2.pass();
  assert.deepEqual(hoursOf(t2, 'claude-a'), [[H('2026-10-29T10:00:00Z'), 13, 3, 0, 0]]);
  assert.deepEqual(t2.lifetimeRows().models, [{ accountId: 'claude-a', model: 'claude-x', counts: [13, 3, 0, 0] }]);
});

test('tally: version 4 cache reconstructs lifetime once and keeps new appended counts', async () => {
  const s = setup();
  const transcript = path.join(s.claudeDir, 'projects', 'proj', 'a.jsonl');
  fs.writeFileSync(transcript, assistant('m1', '2026-10-29T09:00:00Z', { input: 10, output: 2 }) + '\n');
  const first = s.make();
  await first.pass();
  await first.flushed();
  const cacheFile = path.join(s.data, 'token-tally.json');
  const cache = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
  cache.version = 4;
  delete cache.lifetime;
  fs.writeFileSync(cacheFile, JSON.stringify(cache));

  const upgraded = s.make();
  await upgraded.pass();
  assert.deepEqual(upgraded.lifetimeRows(), {
    since: H('2026-10-29T09:00:00Z'),
    models: [{ accountId: 'claude-a', model: 'claude-x', counts: [10, 2, 0, 0] }],
  });
  fs.appendFileSync(transcript, assistant('m2', '2026-10-29T10:00:00Z', { input: 4, output: 1 }) + '\n');
  await upgraded.pass();
  await upgraded.flushed();
  const restarted = s.make();
  await restarted.pass();
  assert.deepEqual(restarted.lifetimeRows().models, [{ accountId: 'claude-a', model: 'claude-x', counts: [14, 3, 0, 0] }]);
  assert.equal(JSON.parse(fs.readFileSync(cacheFile, 'utf8')).version, 5);
});

test('tally: Codex counts each total less the last, with cached input as cache reads', async () => {
  const s = setup();
  const f = path.join(s.codexDir, 'sessions', '2026', '10', '29', 'rollout-x-abc.jsonl');
  fs.writeFileSync(
    f,
    [
      JSON.stringify({ timestamp: '2026-10-29T09:00:00Z', type: 'turn_context', payload: { model: 'gpt-x' } }),
      tokenCount('2026-10-29T09:10:00Z', { input: 1000, cached: 600, output: 50 }),
      tokenCount('2026-10-29T09:10:01Z', null),
      tokenCount('2026-10-29T10:10:00Z', { input: 3000, cached: 2500, output: 80 }),
    ].join('\n') + '\n',
  );
  const t = s.make();
  await t.pass();
  assert.deepEqual(hoursOf(t, 'codex-a'), [
    [H('2026-10-29T09:00:00Z'), 400, 50, 600, 0],
    [H('2026-10-29T10:00:00Z'), 100, 30, 1900, 0],
  ]);
  // Archived: the same session moves to archived_sessions and grows.
  const archived = path.join(s.codexDir, 'archived_sessions', 'rollout-x-abc.jsonl');
  fs.mkdirSync(path.dirname(archived), { recursive: true });
  fs.renameSync(f, archived);
  fs.appendFileSync(archived, tokenCount('2026-10-29T10:20:00Z', { input: 3100, cached: 2500, output: 90 }) + '\n');
  await t.pass();
  assert.deepEqual(hoursOf(t, 'codex-a'), [
    [H('2026-10-29T09:00:00Z'), 400, 50, 600, 0],
    [H('2026-10-29T10:00:00Z'), 200, 40, 1900, 0],
  ]);
});

test('tally: old files are skipped on the first read, old hours are dropped, rows filter by time', async () => {
  const s = setup();
  const old = path.join(s.claudeDir, 'projects', 'proj', 'old.jsonl');
  fs.writeFileSync(old, assistant('o1', '2026-07-01T10:00:00Z', { input: 99 }) + '\n');
  const oldTime = new Date('2026-07-01T10:00:00Z');
  fs.utimesSync(old, oldTime, oldTime);
  const f = path.join(s.claudeDir, 'projects', 'proj', 'a.jsonl');
  fs.writeFileSync(f, assistant('a1', '2026-07-20T10:00:00Z', { input: 7 }) + '\n' + assistant('a2', '2026-10-29T08:00:00Z', { input: 3 }) + '\n');
  const t = s.make();
  await t.pass();
  // 07-20 is more than 92 days before 10-29: its hour isn't kept.
  assert.deepEqual(hoursOf(t, 'claude-a'), [[H('2026-10-29T08:00:00Z'), 3, 0, 0, 0]]);
  assert.deepEqual(t.lifetimeRows(), {
    since: H('2026-10-29T08:00:00Z'),
    models: [{ accountId: 'claude-a', model: 'claude-x', counts: [3, 0, 0, 0] }],
  });
  s.clock.advance(93 * 24 * HOUR_MS);
  await t.pass();
  assert.deepEqual(t.rows(0), [], 'everything is older than 92 days now');
  assert.equal(t.lifetimeRows().models[0].counts[0], 3, 'lifetime survives chart pruning');
  await t.flushed();
  const t2 = s.make();
  await t2.pass();
  assert.deepEqual(t2.rows(0), []);
  assert.deepEqual(t2.lifetimeRows(), t.lifetimeRows(), 'all-time survives restart and reread');
  // rows(since) keeps an hour that ends after `since`.
  const s2 = setup();
  fs.writeFileSync(path.join(s2.claudeDir, 'projects', 'proj', 'b.jsonl'), assistant('b1', '2026-10-29T08:59:00Z', { input: 1 }) + '\n' + assistant('b2', '2026-10-29T10:00:00Z', { input: 2 }) + '\n');
  const t3 = s2.make();
  await t3.pass();
  assert.deepEqual(t3.rows(H('2026-10-29T09:30:00Z'))[0].hours, [[H('2026-10-29T10:00:00Z'), 2, 0, 0, 0]]);
});

test('tally: two logins on the same folder count it once; a stopped tally writes nothing', async () => {
  const s = setup();
  s.accounts.push({ id: 'claude-b', provider: 'claude', configDir: s.claudeDir });
  fs.writeFileSync(path.join(s.claudeDir, 'projects', 'proj', 'a.jsonl'), assistant('m1', '2026-10-29T10:00:00Z', { input: 5 }) + '\n');
  const t = s.make();
  await t.pass();
  assert.deepEqual(t.rows(0).map((r) => r.accountId), ['claude-a']);
  const s2 = setup();
  const t2 = s2.make();
  t2.stopWriting();
  await t2.pass();
  await t2.flushed();
  assert.equal(fs.existsSync(path.join(s2.data, 'token-tally.json')), false);
});

function usage(fiveHour: number, weekly: number, readAt = NOW, extra: Partial<AccountUsage> = {}): AccountUsage {
  return {
    windows: [
      { kind: 'five_hour', title: '5-hour', remainingPercent: fiveHour },
      { kind: 'weekly', title: 'Weekly', remainingPercent: weekly },
      { kind: 'weekly_model', title: 'Weekly Fable', remainingPercent: 50 },
    ],
    readAt: new Date(readAt).toISOString(),
    source: 'tokenStats',
    ...extra,
  };
}

test('history: keeps a sample on a move of half a point, a reset, or every 30 minutes', () => {
  const home = tmpDir();
  const clock = new FakeClock(NOW);
  const h = new UsageHistory({ dataDir: home, clock, log: nullLogger });
  h.observe('a', usage(80, 50, clock.now()));
  clock.advance(60_000);
  h.observe('a', usage(79.8, 50, clock.now())); // too small for either
  clock.advance(60_000);
  h.observe('a', usage(79.4, 49, clock.now())); // both moved
  clock.advance(60_000);
  h.observe('a', usage(100, 49, clock.now())); // a reset
  clock.advance(MAX_GAP_MS);
  h.observe('a', usage(100, 49, clock.now())); // flat, but 30 minutes on with a fresh readAt
  h.observe('a', undefined);
  const rows = h.rows(0);
  assert.deepEqual(
    rows.map((r) => [r.kind, r.samples.map((s) => s[1])]),
    [
      ['five_hour', [80, 79.4, 100, 100]],
      ['weekly', [50, 49, 49]],
      // A model's own week goes out with its title, after the main two.
      ['weekly_model', [50, 50]],
    ],
  );
  assert.equal(rows[2].title, 'Weekly Fable');
  assert.equal(rows[0].samples[1][0], NOW + 120_000);
  // Saved (a few seconds after a burst) and read back.
  clock.advance(10_000);
  const again = new UsageHistory({ dataDir: home, clock, log: nullLogger });
  assert.deepEqual(again.rows(0), rows);
  // Older than 8 days goes.
  clock.advance(9 * 24 * HOUR_MS);
  again.observe('a', usage(90, 40, clock.now()));
  assert.deepEqual(again.rows(0).map((r) => r.samples.length), [1, 1, 1]);
});

test('history: skips flat-line samples when readAt is stale, but still records resets', () => {
  const home = tmpDir();
  const clock = new FakeClock(NOW);
  const h = new UsageHistory({ dataDir: home, clock, log: nullLogger });
  const initialReadAt = clock.now();
  h.observe('codex-main', usage(43, 43, initialReadAt));
  // Another account polls 30m and 60m later while codex-main keeps the old readAt.
  clock.advance(MAX_GAP_MS);
  h.observe('codex-main', usage(43, 43, initialReadAt));
  clock.advance(MAX_GAP_MS);
  h.observe('codex-main', usage(43, 43, initialReadAt));
  // A stale-flagged reading does not stamp flat points either.
  h.observe('codex-main', usage(43, 43, clock.now(), { stale: true }));
  assert.deepEqual(
    h.rows(0).find((r) => r.kind === 'five_hour')?.samples,
    [[initialReadAt, 43]],
    'no fabricated flat samples while unpolled',
  );
  // A window reset still records even without a new live reading.
  clock.advance(MAX_GAP_MS);
  const resetAt = clock.now();
  h.observe('codex-main', usage(100, 43, initialReadAt));
  assert.deepEqual(
    h.rows(0).find((r) => r.kind === 'five_hour')?.samples,
    [[initialReadAt, 43], [resetAt, 100]],
  );
  assert.deepEqual(
    h.rows(0).find((r) => r.kind === 'weekly')?.samples,
    [[initialReadAt, 43]],
  );
});

test('history: UsageStore feeds it, and a draining runner writes nothing', () => {
  const home = tmpDir();
  const clock = new FakeClock(NOW);
  const history = new UsageHistory({ dataDir: home, clock, log: nullLogger });
  const store = new UsageStore({ limitsFile: path.join(home, 'none.json'), dataDir: home, clock, log: nullLogger, history });
  const account = { id: 'claude-a', provider: 'claude' as const, configDir: '/tmp/x' };
  store.usageFor(account);
  store.record('claude-a', { windows: [{ kind: 'five_hour', title: '5-hour', remainingPercent: 70 }, { kind: 'weekly', title: 'Weekly', remainingPercent: 60 }] });
  assert.deepEqual(history.rows(0).map((r) => [r.kind, r.samples.map((s) => s[1])]), [['five_hour', [70]], ['weekly', [60]]]);
  store.stopWriting();
  clock.advance(60_000);
  store.record('claude-a', { windows: [{ kind: 'five_hour', title: '5-hour', remainingPercent: 60 }] });
  clock.advance(60_000);
  assert.equal(fs.existsSync(path.join(home, 'usage-history.json')), false);
  assert.deepEqual(history.rows(0)[0].samples.map((s) => s[1]), [70, 60], 'still kept in memory');
});

test('tally: a token-tally.json kept for 15 days is read again from scratch, so 90 days fill in', async () => {
  const s = setup();
  const f = path.join(s.claudeDir, 'projects', 'proj', 'long.jsonl');
  fs.writeFileSync(f, assistant('l1', '2026-09-20T10:00:00Z', { input: 5 }) + '\n' + assistant('l2', '2026-10-29T08:00:00Z', { input: 3 }) + '\n');
  const st = fs.statSync(f);
  // What a runner from before 9 Dec 2026 left: the file read to its end,
  // the September line left out as older than 15 days, and no keepDays.
  fs.writeFileSync(path.join(s.data, 'token-tally.json'), JSON.stringify({
    version: 1,
    ready: true,
    hours: { 'claude-a': [[H('2026-10-29T08:00:00Z'), 3, 0, 0, 0]] },
    files: { [fs.realpathSync(f)]: { account: 'claude-a', size: st.size, mtimeMs: st.mtimeMs, offset: st.size } },
  }));
  const t = s.make();
  assert.equal(t.isReady(), false, 'not ready until the longer read is done');
  await t.pass();
  assert.equal(t.isReady(), true);
  assert.deepEqual(hoursOf(t, 'claude-a'), [
    [H('2026-09-20T10:00:00Z'), 5, 0, 0, 0],
    [H('2026-10-29T08:00:00Z'), 3, 0, 0, 0],
  ]);
  await t.flushed();
  // Kept with keepDays now, so the next start doesn't read it all again or count it twice.
  const t2 = s.make();
  assert.equal(t2.isReady(), true);
  await t2.pass();
  assert.deepEqual(hoursOf(t2, 'claude-a'), hoursOf(t, 'claude-a'));
});

test('usage.stats: the shape, days filtering both, and bad days', async () => {
  const s = setup();
  fs.writeFileSync(
    path.join(s.claudeDir, 'projects', 'proj', 'a.jsonl'),
    assistant('m1', '2026-10-25T10:00:00Z', { input: 5 }) + '\n' + assistant('m2', '2026-10-29T10:00:00Z', { input: 1, output: 2 }) + '\n',
  );
  const tally = s.make();
  await tally.pass();
  const history = new UsageHistory({ dataDir: s.data, clock: s.clock, log: nullLogger });
  history.observe('claude-a', usage(80, 50));
  const m = usageStatsMethods({ tally, history, clock: s.clock })['usage.stats'];
  const all = m({}) as { generatedAt: string; ready: boolean; tokens: unknown; models: unknown; lifetime: { since: number | null; models: unknown[] }; limits: unknown };
  assert.equal(all.generatedAt, new Date(NOW).toISOString());
  assert.equal(all.ready, true);
  assert.deepEqual(all.tokens, [{ accountId: 'claude-a', hours: [[H('2026-10-25T10:00:00Z'), 5, 0, 0, 0], [H('2026-10-29T10:00:00Z'), 1, 2, 0, 0]] }]);
  assert.deepEqual(all.models, [{ accountId: 'claude-a', model: 'claude-x', hours: [[H('2026-10-25T10:00:00Z'), 5, 0, 0, 0], [H('2026-10-29T10:00:00Z'), 1, 2, 0, 0]] }]);
  assert.deepEqual(all.lifetime, { since: H('2026-10-25T10:00:00Z'), models: [{ accountId: 'claude-a', model: 'claude-x', counts: [6, 2, 0, 0] }] });
  assert.deepEqual(all.limits, [
    { accountId: 'claude-a', kind: 'five_hour', samples: [[NOW, 80]] },
    { accountId: 'claude-a', kind: 'weekly', samples: [[NOW, 50]] },
    { accountId: 'claude-a', kind: 'weekly_model', title: 'Weekly Fable', samples: [[NOW, 50]] },
  ]);
  const one = m({ days: 1 }) as { tokens: { hours: unknown[] }[]; models: { hours: unknown[] }[]; lifetime: unknown };
  assert.equal(one.tokens[0].hours.length, 1);
  assert.equal(one.models[0].hours.length, 1);
  assert.deepEqual(one.lifetime, all.lifetime, 'all-time stays independent of chart day filter');
  for (const days of [0, 93, 2.5, '3']) {
    assert.throws(() => m({ days }), (e: unknown) => e instanceof RpcError && e.code === -32602);
  }
});

test('usage.refresh: triggers token tally and limit refresh, validates force, and caps slow waits', async () => {
  const s = setup();
  const f = path.join(s.claudeDir, 'projects', 'proj', 'a.jsonl');
  fs.writeFileSync(f, assistant('m1', '2026-10-29T10:00:00Z', { input: 5 }) + '\n');
  const tally = s.make();
  const history = new UsageHistory({ dataDir: s.data, clock: s.clock, log: nullLogger });
  const calls: { force?: boolean }[] = [];
  const methods = usageStatsMethods({
    tally,
    history,
    clock: s.clock,
    refreshTokens: () => tally.pass(),
    refreshLimits: async (opts) => {
      calls.push(opts ?? {});
      history.observe('codex-a', usage(90, 80, s.clock.now()));
    },
  });
  const res = (await methods['usage.refresh']({ days: 7, force: true })) as { ready: boolean; tokens: { accountId: string }[]; limits: { accountId: string }[] };
  assert.equal(res.ready, true);
  assert.equal(res.tokens.length, 1);
  assert.equal(res.limits.length, 3);
  assert.deepEqual(calls, [{ force: true }]);
  await assert.rejects(
    async () => methods['usage.refresh']({ force: 'yes' }),
    (e: unknown) => e instanceof RpcError && e.code === -32602,
  );

  // A hung limit refresh does not block usage.refresh beyond refreshWaitMs.
  const slowMethods = usageStatsMethods({
    tally,
    history,
    clock: s.clock,
    refreshWaitMs: 500,
    refreshLimits: () => new Promise(() => {}),
  });
  const pending = slowMethods['usage.refresh']({}) as Promise<{ ready: boolean }>;
  s.clock.advance(500);
  const done = await pending;
  assert.equal(done.ready, true);
});

test('tally: Codex tracks model switches across turn_context and survives restart', async () => {
  const s = setup();
  const f = path.join(s.codexDir, 'sessions', '2026', '10', '29', 'rollout-models.jsonl');
  fs.writeFileSync(
    f,
    [
      JSON.stringify({ timestamp: '2026-10-29T09:00:00Z', type: 'turn_context', payload: { model: 'gpt-6.1-sol' } }),
      tokenCount('2026-10-29T09:10:00Z', { input: 1000, cached: 600, output: 50 }),
      JSON.stringify({ timestamp: '2026-10-29T10:00:00Z', type: 'turn_context', payload: { model: 'gpt-6.2-sol' } }),
      tokenCount('2026-10-29T10:10:00Z', { input: 3000, cached: 2500, output: 80 }),
    ].join('\n') + '\n',
  );
  const t1 = s.make();
  await t1.pass();
  await t1.flushed();
  assert.deepEqual(t1.modelRows(0), [
    { accountId: 'codex-a', model: 'gpt-6.1-sol', hours: [[H('2026-10-29T09:00:00Z'), 400, 50, 600, 0]] },
    { accountId: 'codex-a', model: 'gpt-6.2-sol', hours: [[H('2026-10-29T10:00:00Z'), 100, 30, 1900, 0]] },
  ]);
  // After restart, an appended token_count keeps the remembered model.
  fs.appendFileSync(f, tokenCount('2026-10-29T10:20:00Z', { input: 3200, cached: 2600, output: 90 }) + '\n');
  const t2 = s.make();
  await t2.pass();
  assert.deepEqual(t2.modelRows(0), [
    { accountId: 'codex-a', model: 'gpt-6.1-sol', hours: [[H('2026-10-29T09:00:00Z'), 400, 50, 600, 0]] },
    { accountId: 'codex-a', model: 'gpt-6.2-sol', hours: [[H('2026-10-29T10:00:00Z'), 200, 40, 2000, 0]] },
  ]);
});

test('tally: Gemini keeps older Antigravity token counts and ignores transcript_full.jsonl', async () => {
  const s = setup();
  const agyDir = path.join(s.home, 'threadbear-acp');
  const standaloneDir = path.join(s.home, 'antigravity');
  const logDir1 = path.join(agyDir, 'brain', 'conv-1', '.system_generated', 'logs');
  const logDir2 = path.join(standaloneDir, 'brain', 'conv-2', '.system_generated', 'logs');
  fs.mkdirSync(logDir1, { recursive: true });
  fs.mkdirSync(logDir2, { recursive: true });
  s.accounts.push({ id: 'antigravity-main', provider: 'antigravity', configDir: path.join(s.home, 'antigravity-acp') });
  // Newer format: PLANNER_RESPONSE carries `model` directly.
  const lines1 = [
    JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: '2026-10-29T09:00:00Z', content: 'hi' }),
    JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-10-29T09:05:00Z', model: 'gemini-4-neon-high', input_tokens: 1000, cache_read_tokens: 4000, output_tokens: 200 }),
  ].join('\n') + '\n';
  fs.writeFileSync(path.join(logDir1, 'transcript.jsonl'), lines1);
  // transcript_full.jsonl must be ignored so tokens are never double-counted.
  fs.writeFileSync(path.join(logDir1, 'transcript_full.jsonl'), lines1);
  // Older format in standalone ~/.gemini/antigravity: USER_INPUT settings line names the model.
  fs.writeFileSync(
    path.join(logDir2, 'transcript.jsonl'),
    [
      JSON.stringify({
        step_index: 0,
        type: 'USER_INPUT',
        created_at: '2026-10-29T10:00:00Z',
        content: '<USER_REQUEST>hello</USER_REQUEST><USER_SETTINGS_CHANGE>The user changed setting `Model Selection` from None to Gemini 4 Argon (Medium).</USER_SETTINGS_CHANGE>',
      }),
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-10-29T10:02:00Z', input_tokens: 500, cache_read_tokens: 1500, output_tokens: 80 }),
    ].join('\n') + '\n',
  );
  const t = s.make();
  await t.pass();
  assert.deepEqual(hoursOf(t, 'antigravity-main'), [
    [H('2026-10-29T09:00:00Z'), 1000, 200, 4000, 0],
    [H('2026-10-29T10:00:00Z'), 500, 80, 1500, 0],
  ]);
  assert.deepEqual(
    t.modelRows(0).filter((r) => r.accountId === 'antigravity-main'),
    [
      { accountId: 'antigravity-main', model: 'gemini-4-argon-medium', hours: [[H('2026-10-29T10:00:00Z'), 500, 80, 1500, 0]] },
      { accountId: 'antigravity-main', model: 'gemini-4-neon-high', hours: [[H('2026-10-29T09:00:00Z'), 1000, 200, 4000, 0]] },
    ],
  );
});

test('tally: Antigravity CLI account counts transcripts across antigravity-cli and legacy profile folders', async () => {
  const s = setup();
  const writeTranscript = (profile: string, conv: string, at: string, input: number, output: number) => {
    const dir = path.join(s.home, profile, 'brain', conv, '.system_generated', 'logs');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'transcript.jsonl'),
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', created_at: at, model: 'gemini-4-neon-high', input_tokens: input, output_tokens: output }) + '\n',
    );
  };
  writeTranscript('antigravity-cli', 'c-cli', '2026-10-29T08:05:00Z', 100, 10);
  writeTranscript('antigravity-acp', 'c-acp', '2026-10-29T09:05:00Z', 200, 20);
  writeTranscript('threadbear-acp', 'c-tb', '2026-10-29T10:05:00Z', 300, 30);
  writeTranscript('antigravity', 'c-app', '2026-10-29T11:05:00Z', 400, 40);
  s.accounts.push({ id: 'antigravity-main', provider: 'antigravity', configDir: path.join(s.home, 'antigravity-cli') });
  const t = s.make();
  await t.pass();
  assert.deepEqual(hoursOf(t, 'antigravity-main'), [
    [H('2026-10-29T08:00:00Z'), 100, 10, 0, 0],
    [H('2026-10-29T09:00:00Z'), 200, 20, 0, 0],
    [H('2026-10-29T10:00:00Z'), 300, 30, 0, 0],
    [H('2026-10-29T11:00:00Z'), 400, 40, 0, 0],
  ]);
});

test('tally: versioned Antigravity settings names survive a v3 cache rebuild without duplicating other providers', async () => {
  const s = setup();
  const agyDir = path.join(s.home, 'threadbear-acp');
  const logsDir = path.join(agyDir, 'brain', 'conv-decimal', '.system_generated', 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  s.accounts.push({ id: 'antigravity-main', provider: 'antigravity', configDir: agyDir });
  const transcript = path.join(logsDir, 'transcript.jsonl');
  const settings = (model: string) => `<USER_SETTINGS_CHANGE>The user changed setting \`Model Selection\` from None to ${model}. No need to comment on this change.</USER_SETTINGS_CHANGE>`;
  fs.writeFileSync(transcript, [
    JSON.stringify({ type: 'USER_INPUT', content: settings('Gemini 3.8 Flash (High)'), created_at: '2026-10-29T09:00:00Z' }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: '2026-10-29T09:05:00Z', input_tokens: 100, output_tokens: 20 }),
    // An unrelated quotation outside a settings tag must not change the model.
    JSON.stringify({ type: 'USER_INPUT', content: 'The phrase `Model Selection` from None to Fake Model. is in my prompt.', created_at: '2026-10-29T09:10:00Z' }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: '2026-10-29T09:15:00Z', input_tokens: 25, output_tokens: 5 }),
    JSON.stringify({ type: 'USER_INPUT', content: settings('Claude Opus 5.5 (High)'), created_at: '2026-10-29T10:00:00Z' }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: '2026-10-29T10:05:00Z', input_tokens: 50, output_tokens: 10 }),
  ].join('\n') + '\n');
  fs.writeFileSync(path.join(s.claudeDir, 'projects', 'proj', 'a.jsonl'), assistant('m1', '2026-10-29T10:00:00Z', { input: 12 }) + '\n');
  fs.writeFileSync(path.join(s.codexDir, 'sessions', '2026', '10', '29', 'rollout-c.jsonl'), [
    JSON.stringify({ timestamp: '2026-10-29T10:00:00Z', type: 'turn_context', payload: { model: 'gpt-6.1-sol' } }),
    tokenCount('2026-10-29T10:05:00Z', { input: 40, cached: 0, output: 3 }),
  ].join('\n') + '\n');

  const expectedModels = ['claude-opus-5.5-high', 'gemini-3.8-flash-high'];
  const t1 = s.make();
  await t1.pass();
  await t1.flushed();
  assert.deepEqual(t1.modelRows(0).filter((r) => r.accountId === 'antigravity-main').map((r) => r.model), expectedModels);
  const totalBefore = hoursOf(t1, 'antigravity-main');
  const codexBefore = hoursOf(t1, 'codex-a');
  const claudeBefore = hoursOf(t1, 'claude-a');

  const cacheFile = path.join(s.data, 'token-tally.json');
  const cache = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
  cache.version = 3;
  cache.models['antigravity-main']['gemini-3'] = cache.models['antigravity-main']['gemini-3.8-flash-high'];
  cache.models['antigravity-main']['claude-opus-5'] = cache.models['antigravity-main']['claude-opus-5.5-high'];
  delete cache.models['antigravity-main']['gemini-3.8-flash-high'];
  delete cache.models['antigravity-main']['claude-opus-5.5-high'];
  fs.writeFileSync(cacheFile, JSON.stringify(cache));

  const t2 = s.make();
  await t2.pass();
  await t2.flushed();
  assert.deepEqual(t2.modelRows(0).filter((r) => r.accountId === 'antigravity-main').map((r) => r.model), expectedModels);
  assert.deepEqual(hoursOf(t2, 'antigravity-main'), totalBefore);
  assert.deepEqual(hoursOf(t2, 'codex-a'), codexBefore);
  assert.deepEqual(hoursOf(t2, 'claude-a'), claudeBefore);
  assert.equal(JSON.parse(fs.readFileSync(cacheFile, 'utf8')).version, 5);

  // Every transcript cursor was rebuilt and another pass must be idempotent.
  await t2.pass();
  assert.deepEqual(hoursOf(t2, 'antigravity-main'), totalBefore);
});

function createOpencodeV2Db(file: string): DatabaseSync {
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE session_message (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      type TEXT NOT NULL,
      seq INTEGER NOT NULL,
      time_created INTEGER NOT NULL,
      time_updated INTEGER NOT NULL,
      data TEXT NOT NULL
    );
    CREATE INDEX session_message_time_created_idx ON session_message (time_created);
  `);
  return db;
}

function insertV2(
  db: DatabaseSync,
  o: {
    id: string;
    type?: string;
    at: string;
    provider?: string;
    model?: string;
    cost?: number;
    tokens?: { input?: number; output?: number; reasoning?: number; read?: number; write?: number };
    done?: boolean;
  },
): void {
  const ts = Date.parse(o.at);
  const data: Record<string, unknown> = {
    time: o.done === false ? { created: ts } : { created: ts, completed: ts + 1000 },
    ...(o.provider || o.model ? { model: { providerID: o.provider ?? '', id: o.model ?? '' } } : {}),
    ...(o.cost !== undefined ? { cost: o.cost } : {}),
    ...(o.tokens
      ? {
          tokens: {
            input: o.tokens.input ?? 0,
            output: o.tokens.output ?? 0,
            reasoning: o.tokens.reasoning ?? 0,
            cache: { read: o.tokens.read ?? 0, write: o.tokens.write ?? 0 },
          },
        }
      : {}),
    ...(o.done === false ? {} : { finish: 'stop' }),
  };
  db.prepare('INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
    o.id,
    'ses_1',
    o.type ?? 'assistant',
    1,
    ts,
    ts,
    JSON.stringify(data),
  );
}

test('tally: OpenCode v2 db counts tokens and spend, catches streaming completion, survives restart and prunes', async () => {
  const home = tmpDir();
  const dbFile = path.join(home, 'opencode.db');
  const dataDir = path.join(home, 'data');
  fs.mkdirSync(dataDir);
  const db = createOpencodeV2Db(dbFile);
  insertV2(db, { id: 'u1', type: 'user', at: '2026-10-29T09:00:00Z', cost: 99 });
  insertV2(db, { id: 'a1', at: '2026-10-29T09:10:00Z', provider: 'google', model: 'gemini-4-neon', cost: 1.25, tokens: { input: 100, output: 20, reasoning: 30, read: 500, write: 10 } });
  insertV2(db, { id: 'a2', at: '2026-10-29T09:20:00Z', provider: 'opencode', model: 'seaglass-alpha-free', cost: 0, tokens: { input: 40, output: 10 } });
  // Streaming message with no cost or tokens yet.
  insertV2(db, { id: 'a3', at: '2026-10-29T10:05:00Z', provider: 'google', model: 'gemini-4-neon', done: false });
  // Message older than 92 days is ignored.
  insertV2(db, { id: 'old', at: '2026-07-10T10:00:00Z', provider: 'google', model: 'gemini-4-neon', cost: 50, tokens: { input: 999 } });
  db.close();

  const accounts: TallyAccount[] = [{ id: 'opencode-main', provider: 'opencode', configDir: path.join(home, 'cfg') }];
  const clock = new FakeClock(NOW);
  const make = () => new TokenTally({ dataDir, clock, log: nullLogger, accounts: () => accounts, opencodeDb: dbFile });

  const t1 = make();
  await t1.pass();
  assert.deepEqual(hoursOf(t1, 'opencode-main'), [[H('2026-10-29T09:00:00Z'), 140, 60, 500, 10]]);
  assert.deepEqual(t1.spendRows(0), [
    {
      accountId: 'opencode-main',
      hours: [
        [H('2026-10-29T09:00:00Z'), 'google', 'gemini-4-neon', 1.25, 660],
        [H('2026-10-29T09:00:00Z'), 'opencode', 'seaglass-alpha-free', 0, 50],
      ],
    },
  ]);

  // Streaming message finishes and a new message lands in the WAL.
  const db2 = new DatabaseSync(dbFile);
  const a3Ts = Date.parse('2026-10-29T10:05:00Z');
  db2
    .prepare('UPDATE session_message SET time_updated = ?, data = ? WHERE id = ?')
    .run(
      a3Ts + 5000,
      JSON.stringify({
        time: { created: a3Ts, completed: a3Ts + 5000 },
        model: { providerID: 'google', id: 'gemini-4-neon' },
        cost: 2.5,
        tokens: { input: 200, output: 50, reasoning: 10, cache: { read: 1000, write: 0 } },
        finish: 'stop',
      }),
      'a3',
    );
  insertV2(db2, { id: 'a4', at: '2026-10-29T10:15:00Z', provider: 'opencode', model: 'grok-4.7', cost: 0.75, tokens: { input: 10, output: 5 } });
  db2.close();

  await t1.pass();
  await t1.flushed();
  assert.deepEqual(hoursOf(t1, 'opencode-main'), [
    [H('2026-10-29T09:00:00Z'), 140, 60, 500, 10],
    [H('2026-10-29T10:00:00Z'), 210, 65, 1000, 0],
  ]);

  // Survives a restart without double-counting, and usage.stats filters spend by days.
  const t2 = make();
  await t2.pass();
  assert.deepEqual(t2.spendRows(0), [
    {
      accountId: 'opencode-main',
      hours: [
        [H('2026-10-29T09:00:00Z'), 'google', 'gemini-4-neon', 1.25, 660],
        [H('2026-10-29T09:00:00Z'), 'opencode', 'seaglass-alpha-free', 0, 50],
        [H('2026-10-29T10:00:00Z'), 'google', 'gemini-4-neon', 2.5, 1260],
        [H('2026-10-29T10:00:00Z'), 'opencode', 'grok-4.7', 0.75, 15],
      ],
    },
  ]);

  const history = new UsageHistory({ dataDir, clock, log: nullLogger });
  const stats = usageStatsMethods({ tally: t2, history, clock })['usage.stats']({ days: 1 }) as { spend?: unknown };
  assert.deepEqual(stats.spend, t2.spendRows(NOW - 24 * HOUR_MS));

  // Prunes after 92 days.
  clock.advance(93 * 24 * HOUR_MS);
  await t2.pass();
  assert.deepEqual(t2.spendRows(0), []);
});

test('tally: OpenCode v1 message table fallback and missing db do not throw', async () => {
  const home = tmpDir();
  const dataDir = path.join(home, 'data');
  fs.mkdirSync(dataDir);
  const accounts: TallyAccount[] = [{ id: 'opencode-main', provider: 'opencode', configDir: path.join(home, 'cfg') }];
  const clock = new FakeClock(NOW);

  // Missing db is a quiet no-op.
  const missing = new TokenTally({ dataDir, clock, log: nullLogger, accounts: () => accounts, opencodeDb: path.join(home, 'nope.db') });
  await missing.pass();
  assert.deepEqual(missing.spendRows(0), []);

  // Legacy v1 message table.
  const dbFile = path.join(home, 'v1.db');
  const db = new DatabaseSync(dbFile);
  db.exec(`
    CREATE TABLE message (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      time_created INTEGER NOT NULL,
      time_updated INTEGER NOT NULL,
      data TEXT NOT NULL
    );
  `);
  const ts = Date.parse('2026-10-29T10:00:00Z');
  db.prepare('INSERT INTO message VALUES (?, ?, ?, ?, ?)').run(
    'm1',
    's1',
    ts,
    ts,
    JSON.stringify({ role: 'assistant', providerID: 'google', modelID: 'gemini-4-neon', cost: 0.42, tokens: { input: 10, output: 5, reasoning: 2, cache: { read: 20, write: 0 } }, time: { completed: ts + 100 } }),
  );
  db.prepare('INSERT INTO message VALUES (?, ?, ?, ?, ?)').run('m2', 's1', ts + 1, ts + 1, JSON.stringify({ role: 'user', cost: 99 }));
  db.close();

  const v1 = new TokenTally({ dataDir, clock, log: nullLogger, accounts: () => accounts, opencodeDb: dbFile });
  await v1.pass();
  assert.deepEqual(hoursOf(v1, 'opencode-main'), [[H('2026-10-29T10:00:00Z'), 10, 7, 20, 0]]);
  assert.deepEqual(v1.spendRows(0), [{ accountId: 'opencode-main', hours: [[H('2026-10-29T10:00:00Z'), 'google', 'gemini-4-neon', 0.42, 37]] }]);
});

test('usage.refresh runs token tally and limit refresh in parallel, caps wait, and validates force', async () => {
  const home = tmpDir();
  const dataDir = path.join(home, 'data');
  fs.mkdirSync(dataDir);
  const clock = new FakeClock(NOW);
  const tally = new TokenTally({ dataDir, clock, log: nullLogger, accounts: () => [] });
  const history = new UsageHistory({ dataDir, clock, log: nullLogger });
  const calls: string[] = [];
  const methods = usageStatsMethods({
    tally,
    history,
    clock,
    refreshWaitMs: 500,
    refreshTokens: async () => { calls.push('tokens'); },
    refreshLimits: async (opts) => { calls.push(`limits:${opts?.force ? 'force' : 'soft'}`); },
  });
  await assert.rejects(() => Promise.resolve(methods['usage.refresh']({ force: 'yes' })), /force must be a boolean/);
  const res = await methods['usage.refresh']({ days: 7, force: true }) as { generatedAt: string };
  assert.equal(typeof res.generatedAt, 'string');
  assert.deepEqual(calls, ['tokens', 'limits:force']);

  // Caps wait at refreshWaitMs when a refresh hangs.
  const slow = usageStatsMethods({
    tally,
    history,
    clock,
    refreshWaitMs: 500,
    refreshLimits: () => new Promise(() => {}),
  });
  const pending = Promise.resolve(slow['usage.refresh']({}));
  clock.advance(500);
  const timedOut = await pending as { generatedAt: string };
  assert.equal(typeof timedOut.generatedAt, 'string');
});

test('UsageHistory: does not stamp synthetic flat-line points for stale or unpolled readings', () => {
  const home = tmpDir();
  const clock = new FakeClock(NOW);
  const history = new UsageHistory({ dataDir: home, clock, log: nullLogger });
  const initialReadAt = new Date(NOW).toISOString();
  history.observe('codex-main', {
    windows: [{ kind: 'weekly', title: 'Weekly', remainingPercent: 80 }],
    readAt: initialReadAt,
    source: 'live',
  });
  // An hour later, another account changed so observe() runs with codex-main's old readAt.
  clock.advance(60 * 60_000);
  history.observe('codex-main', {
    windows: [{ kind: 'weekly', title: 'Weekly', remainingPercent: 80 }],
    readAt: initialReadAt,
    source: 'live',
  });
  // Stale reading with a fresh readAt is also not stamped as a flat line.
  history.observe('codex-main', {
    windows: [{ kind: 'weekly', title: 'Weekly', remainingPercent: 80 }],
    readAt: new Date(clock.now()).toISOString(),
    source: 'tokenStats',
    stale: true,
  });
  assert.equal(history.rows(0)[0]?.samples.length, 1, 'no synthetic flat points stamped');

  // Fresh reading at the same percent DOES stamp a flat-line point.
  history.observe('codex-main', {
    windows: [{ kind: 'weekly', title: 'Weekly', remainingPercent: 80 }],
    readAt: new Date(clock.now()).toISOString(),
    source: 'live',
  });
  assert.equal(history.rows(0)[0]?.samples.length, 2, 'fresh flat-line sample kept');
});

// A protobuf message: [field, whole number | nested message] pairs.
function pb(fields: [number, number | Buffer][]): Buffer {
  const varint = (n: number): number[] => {
    const out: number[] = [];
    while (n >= 128) {
      out.push((n % 128) + 128);
      n = Math.floor(n / 128);
    }
    out.push(n);
    return out;
  };
  const parts: Buffer[] = [];
  for (const [field, value] of fields) {
    if (typeof value === 'number') parts.push(Buffer.from([...varint(field * 8), ...varint(value)]));
    else parts.push(Buffer.from([...varint(field * 8 + 2), ...varint(value.length)]), value);
  }
  return Buffer.concat(parts);
}

// An Antigravity gen_metadata row, as token-tally-acp.ts reads it.
function agyRow(at: string, u: { input: number; thinking: number; answer: number; read: number; output?: number } | null): Buffer {
  const when = pb([[4, pb([[1, Math.floor(H(at) / 1000)], [2, 5]])], [10, pb([[1, 1372], [4, 256000]])]]);
  const call: [number, number | Buffer][] = [[2, pb([[2, 4], [3, Buffer.from('a prompt, never read')]])], [3, 326], [9, when]];
  if (u) call.push([17, pb([[2, pb([[2, u.input], [3, u.output ?? u.thinking + u.answer], [5, u.read], [9, u.thinking], [10, u.answer]])], [5, 3]])]);
  return pb([[3, pb([[1, 326]])], [1, pb(call)], [10, 1]]);
}

test('tally: Grok counts each ended turn once from usage.json, with cached input as cache reads', async () => {
  const home = tmpDir();
  const dataDir = path.join(home, 'data');
  fs.mkdirSync(dataDir);
  const session = path.join(home, '.grok', 'sessions', '%2Ftmp%2Fwork', 's1');
  fs.mkdirSync(session, { recursive: true });
  // A session where no turn has ended has no usage.json.
  fs.mkdirSync(path.join(home, '.grok', 'sessions', '%2Ftmp%2Fwork', 's2'));
  const turn = (n: number, at: string, input: number, output: number, read: number) => ({ turnNumber: n, endedAt: at, inputTokens: input, outputTokens: output, cachedReadTokens: read, cacheCreationTokens: 0, reasoningTokens: 1, totalTokens: input + output });
  const file = path.join(session, 'usage.json');
  fs.writeFileSync(file, JSON.stringify({ sessionId: 's1', turns: [turn(1, '2026-10-29T09:10:00.5+00:00', 1000, 50, 900)] }));
  const accounts: TallyAccount[] = [{ id: 'grok-main', provider: 'grok', configDir: path.join(home, '.grok') }];
  const clock = new FakeClock(NOW);
  const make = () => new TokenTally({ dataDir, clock, log: nullLogger, accounts: () => accounts });
  const t = make();
  await t.pass();
  assert.deepEqual(hoursOf(t, 'grok-main'), [[H('2026-10-29T09:00:00Z'), 100, 50, 900, 0]]);
  await t.pass();
  assert.deepEqual(hoursOf(t, 'grok-main'), [[H('2026-10-29T09:00:00Z'), 100, 50, 900, 0]], 'an unchanged file is not counted again');
  // Half written: nothing is counted or lost, and the next look reads it.
  fs.writeFileSync(file, '{"turns": [');
  await t.pass();
  fs.writeFileSync(file, JSON.stringify({ sessionId: 's1', turns: [turn(1, '2026-10-29T09:10:00Z', 1000, 50, 900), turn(2, '2026-10-29T10:05:00Z', 300, 20, 0)] }));
  await t.pass();
  await t.flushed();
  const want = [
    [H('2026-10-29T09:00:00Z'), 100, 50, 900, 0],
    [H('2026-10-29T10:00:00Z'), 300, 20, 0, 0],
  ];
  assert.deepEqual(hoursOf(t, 'grok-main'), want);
  const t2 = make();
  await t2.pass();
  assert.deepEqual(hoursOf(t2, 'grok-main'), want, 'a restart counts nothing twice');
});

test('tally: Antigravity counts each model call once, waits for a call still running, skips what does not add up', async () => {
  const home = tmpDir();
  const dataDir = path.join(home, 'data');
  fs.mkdirSync(dataDir);
  const acp = path.join(home, '.gemini', 'antigravity-acp');
  const cli = path.join(home, '.gemini', 'antigravity-cli', 'conversations');
  fs.mkdirSync(path.join(acp, 'conversations'), { recursive: true });
  fs.mkdirSync(cli, { recursive: true });
  const open = (file: string): DatabaseSync => {
    const db = new DatabaseSync(file);
    db.exec('PRAGMA journal_mode = WAL; CREATE TABLE IF NOT EXISTS gen_metadata (idx integer, data blob, size integer NOT NULL DEFAULT 0, PRIMARY KEY (idx));');
    return db;
  };
  const put = (db: DatabaseSync, idx: number, row: Buffer) => db.prepare('INSERT OR REPLACE INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)').run(idx, row, row.length);
  const a = path.join(acp, 'conversations', 'a.db');
  const db = open(a);
  put(db, 0, agyRow('2026-10-29T09:10:00Z', { input: 100, thinking: 30, answer: 20, read: 900 }));
  // Output that isn't thinking plus answer: not the layout this knows.
  put(db, 1, agyRow('2026-10-29T09:20:00Z', { input: 7, thinking: 1, answer: 1, read: 0, output: 99 }));
  // The last call has no counts yet.
  put(db, 2, agyRow('2026-10-29T09:30:00Z', null));
  // `agy`'s own conversations count too; a file that isn't one is left alone.
  const b = open(path.join(cli, 'b.db'));
  put(b, 0, agyRow('2026-10-29T10:10:00Z', { input: 5, thinking: 0, answer: 2, read: 0 }));
  b.close();
  fs.writeFileSync(path.join(cli, 'junk.db'), 'not sqlite');
  // Some conversations also log per-model usage in a transcript.
  const transcript = path.join(acp, 'brain', 'same-call', '.system_generated', 'logs', 'transcript.jsonl');
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(transcript, JSON.stringify({
    type: 'PLANNER_RESPONSE', created_at: '2026-10-29T11:10:00Z',
    model: 'gemini-example', input_tokens: 8, output_tokens: 3,
  }) + '\n');
  const duplicate = open(path.join(acp, 'conversations', 'same-call.db'));
  put(duplicate, 0, agyRow('2026-10-29T11:10:00Z', { input: 8, thinking: 0, answer: 3, read: 0 }));
  duplicate.close();
  const accounts: TallyAccount[] = [{ id: 'antigravity-main', provider: 'antigravity', configDir: acp }];
  const clock = new FakeClock(NOW);
  const make = () => new TokenTally({ dataDir, clock, log: nullLogger, accounts: () => accounts });
  const t = make();
  await t.pass();
  const first = [
    [H('2026-10-29T09:00:00Z'), 100, 50, 900, 0],
    [H('2026-10-29T10:00:00Z'), 5, 2, 0, 0],
    [H('2026-10-29T11:00:00Z'), 8, 3, 0, 0],
  ];
  assert.deepEqual(hoursOf(t, 'antigravity-main'), first);
  assert.deepEqual(t.modelRows(0).find((row) => row.model === 'gemini-example')?.hours, [first[2]]);
  // b.db was closed with nothing in a write-ahead log: reading it left no file beside it.
  assert.deepEqual(fs.readdirSync(cli).sort(), ['b.db', 'junk.db']);
  // The running call ends, and another follows it.
  put(db, 2, agyRow('2026-10-29T09:30:00Z', { input: 10, thinking: 2, answer: 3, read: 40 }));
  put(db, 3, agyRow('2026-10-29T10:20:00Z', { input: 1, thinking: 0, answer: 1, read: 0 }));
  await t.pass();
  await t.flushed();
  const want = [
    [H('2026-10-29T09:00:00Z'), 110, 55, 940, 0],
    [H('2026-10-29T10:00:00Z'), 6, 3, 0, 0],
    [H('2026-10-29T11:00:00Z'), 8, 3, 0, 0],
  ];
  assert.deepEqual(hoursOf(t, 'antigravity-main'), want);
  db.close();
  const t2 = make();
  await t2.pass();
  assert.deepEqual(hoursOf(t2, 'antigravity-main'), want, 'a restart counts nothing twice');
});
