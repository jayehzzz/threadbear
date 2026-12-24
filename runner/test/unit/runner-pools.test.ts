// Pools in the runner (docs/protocol/settings.md, "Pools"), with fake adapters and
// the fake clock: picking a pool and login on create (the named model's
// provider decides), the move before a turn, the move after a usageLimit
// failure and its carry-on, the wait and its timer (across a restart),
// the spill to another provider, pinned threads, threads.update poolId,
// and pools.list / pools.save.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { CODEX_FLAGS, FakeAccounts, FakeAdapter, makeHarness, tick, tmpDir, withCodex } from '../helpers/fakes.ts';
import { checkSummary } from '../helpers/protocol-check.ts';
import { readRunnerJson, writeRunnerJson } from '../../src/config.ts';
import type { Account, ModelChoice, Pool, Provider } from '../../src/protocol.ts';
import { RpcError } from '../../src/protocol.ts';
import { MODEL_LIST_TIMEOUT_MS } from '../../src/adapters/types.ts';
import { CallerGate } from '../../src/rpc-gate.ts';
import { resetTime, UsageStore, type UsageReading } from '../../src/usage.ts';
import { noteCard } from '../../src/note-card.ts';
import { Scheduler } from '../../src/schedules.ts';
import { nullLogger } from '../../src/log.ts';
import { shortWhen } from '../../src/place-notes.ts';
import { discoverAccounts } from '../../src/accounts.ts';
import { keptForPool, reviewPicker } from '../../src/runner/lab-review.ts';
import { keptFrom } from '../../src/runner/pools.ts';
import { CARRY_ON_BACK, CARRY_ON_MOVED, CARRY_ON_SIGNED_OUT, type SignInSink, type UsageSink } from '../../src/runner.ts';

const MIN = 60_000;
const START = Date.parse('2026-10-26T12:00:00.000Z');

// Usage with a 5-hour window at `pct`, resetting `resetsIn` minutes after
// the fake clock's start.
function room(pct: number, resetsIn?: number, blocked = false): Account['usage'] {
  return {
    windows: [{ kind: 'five_hour', title: '5-hour', remainingPercent: pct, ...(resetsIn !== undefined ? { resetsAt: new Date(START + resetsIn * MIN).toISOString() } : {}) }],
    readAt: new Date(START).toISOString(),
    source: 'live',
    ...(blocked ? { blocked: true } : {}),
  };
}

function poolHarness(o: { accounts?: Account[]; pools?: Pool[]; copy?: boolean; experiments?: Record<string, boolean>; recordRefusal?: boolean; adapters?: Record<string, FakeAdapter> } = {}) {
  const fake = new FakeAccounts(o.accounts ?? withCodex());
  const records: [string, UsageReading][] = [];
  const usage: UsageSink = { record: (id, r) => void records.push([id, r]) };
  // The registry's SignInState, as far as the runner sees it: a refusal
  // marks the login signed out in the list, a turn that worked clears it.
  const signInLog: string[] = [];
  const signIn: SignInSink = {
    noteRefused: (id) => {
      signInLog.push(`refused ${id}`);
      if (o.recordRefusal !== false) fake.base = fake.base.map((a) => (a.id === id ? { ...a, signedOut: true } : a));
      return true;
    },
    noteWorked: (id) => void signInLog.push(`worked ${id}`),
    onChange: () => () => {},
  };
  const copies: string[][] = [];
  const home = tmpDir();
  if (o.experiments) fs.writeFileSync(path.join(home, 'runner.json'), JSON.stringify({ experiments: o.experiments }));
  const h = makeHarness(home, o.pools ? { pools: o.pools } : {}, {
    accounts: fake,
    usage,
    signIn,
    ...(o.adapters ? { adapters: o.adapters } : {}),
    copyTranscript: (fc, tc, f, t, sid) => (copies.push([fc, tc, f, t, sid]), o.copy ?? true),
  });
  const setUsage = (id: string, usage: Account['usage']) => {
    fake.base = fake.base.map((a) => (a.id === id ? { ...a, usage } : a));
  };
  return { ...h, fake, records, copies, setUsage, signInLog };
}

const notes = (h: { events(id: string): any[] }, id: string): string[] => h.events(id).filter((e) => e.type === 'system.note').map((e) => e.text);
const userMessages = (h: { events(id: string): any[] }, id: string) => h.events(id).filter((e) => e.type === 'user.message');
const limit = (s: { result: (...a: any[]) => void }) => s.result('failed', undefined, "You've hit your usage limit", { errorKind: 'usageLimit' });

// ------------------------------------------------------- create

test('a new thread with nothing named is a pool thread on the login with the most room', () => {
  const h = poolHarness();
  h.setUsage('claude-main', room(40));
  h.setUsage('claude-3', room(90));
  const hello = h.runner.hello();
  assert.deepEqual(hello.pools.map((p) => [p.id, p.accountIds]), [
    ['claude', ['claude-main', 'claude-3']],
    ['codex', ['codex-main']],
  ]);
  assert.equal(hello.defaults.poolId, 'claude');
  const { thread } = h.runner.create({ text: 'x' });
  assert.deepEqual(checkSummary(thread), []);
  assert.equal(thread.poolId, 'claude');
  assert.equal(thread.accountId, 'claude-3');
  // An accountId pins, and wins over a poolId.
  const pinned = h.runner.create({ text: 'y', accountId: 'claude-main', poolId: 'codex' }).thread;
  assert.equal(pinned.poolId, undefined);
  assert.equal(pinned.accountId, 'claude-main');
  assert.throws(() => h.runner.create({ text: 'z', poolId: 'nope' }), (e: RpcError) => e.code === -32602 && /No pool called nope/.test(e.message));
});

test('naming a model picks its provider: claude-opus-5-5 with no account never lands on Codex', () => {
  const h = poolHarness();
  // Codex was last used, so its pool is the default.
  writeRunnerJson(h.home, { defaults: { accountId: 'codex-main' } });
  assert.equal(h.runner.hello().defaults.poolId, 'codex');
  const opus = h.runner.create({ text: 'x', model: 'claude-opus-5-5' }).thread;
  assert.equal(opus.provider, 'claude');
  assert.equal(opus.poolId, 'claude');
  assert.equal(opus.model, 'claude-opus-5-5', 'the model is kept');
  assert.equal(h.adapter.last.opts.model, 'claude-opus-5-5');
  assert.deepEqual(notes(h, opus.id), []);
  // Nothing named: the default pool, Codex.
  const plain = h.runner.create({ text: 'y' }).thread;
  assert.equal(plain.provider, 'codex');
  assert.equal(plain.poolId, 'codex');
  // A Codex model from a Claude default goes the other way.
  writeRunnerJson(h.home, { defaults: { accountId: 'claude-3' } });
  const luna = h.runner.create({ text: 'z', model: 'gpt-6-luna' }).thread;
  assert.equal(luna.provider, 'codex');
  assert.equal(luna.model, 'gpt-6-luna');
});

test("a mixed pool's new thread goes on the provider the picker's pick was under", () => {
  const h = poolHarness({ pools: [{ id: 'mix', title: 'Mix', accountIds: ['claude-main', 'codex-main'] }] });
  assert.equal(h.runner.create({ text: 'x', poolId: 'mix' }).thread.provider, 'claude', 'none named: the pool\'s first');
  const codex = h.runner.create({ text: 'y', poolId: 'mix', provider: 'codex' }).thread;
  assert.equal(codex.provider, 'codex');
  assert.equal(codex.accountId, 'codex-main');
  // Only with a pool: a provider alone doesn't pick one.
  assert.equal(h.runner.create({ text: 'z', provider: 'codex' }).thread.provider, 'claude');
});

function listedLogin(id: string, provider: Provider, models?: ModelChoice[], pct = 90): Account {
  return { id, provider, title: id, configDir: `/tmp/${id}`, ...(models ? { models } : {}), usage: room(pct) };
}

function modelChoice(id: string, model = id): ModelChoice {
  return { id, model, title: id };
}

function fableRoom(pct: number): NonNullable<Account['usage']> {
  const general = room(90)!;
  return { ...general, windows: [...general.windows, { kind: 'weekly_model', title: 'Weekly Fable', remainingPercent: pct, resetsAt: new Date(START + 60 * MIN).toISOString() }] };
}

test('an opted-in schedule skips the exhausted Fable quota on overlapping Claude catalogs', () => {
  const models = [modelChoice('fable', 'claude-fable-5-2'), modelChoice('opus', 'claude-opus-5-5')];
  const accounts = ['first', 'second'].map((id) => ({ ...listedLogin(id, 'claude', models), usage: fableRoom(0) }));
  const h = poolHarness({ accounts, pools: [{ id: 'main', title: 'Main', accountIds: accounts.map((a) => a.id) }] });
  h.cfg.defaults.models = { claude: 'opus' };
  h.runner.create({ text: 'Weekly review', origin: 'schedule', poolId: 'main', model: 'fable', modelFallback: true });
  assert.equal(h.adapter.last.opts.model, 'opus');
  h.cfg.defaults.models = { claude: 'fable' };
  h.runner.create({ text: 'Second weekly review', origin: 'schedule', poolId: 'main', model: 'fable', modelFallback: true });
  assert.equal(h.adapter.last.opts.model, 'opus', 'the configured default cannot send it straight back to exhausted Fable');
});

test('an opted-in schedule can switch models on its existing login after Fable alone runs dry', async () => {
  const models = [modelChoice('fable', 'claude-fable-5-2'), modelChoice('opus', 'claude-opus-5-5')];
  const accounts = [{ ...listedLogin('first', 'claude', models), usage: fableRoom(80) }];
  const h = poolHarness({ accounts, pools: [{ id: 'main', title: 'Main', accountIds: ['first'] }] });
  h.cfg.defaults.models = { claude: 'opus' };
  const { thread } = h.runner.create({ text: 'Weekly review', origin: 'schedule', poolId: 'main', model: 'fable', modelFallback: true });
  h.adapter.last.init();
  h.setUsage('first', fableRoom(0));
  limit(h.adapter.last);
  await tick();
  assert.equal(h.runner.get(thread.id).model, 'opus');
  assert.equal(h.adapter.last.opts.model, 'opus');
  assert.equal(h.records.some(([, r]) => r.blocked), false, 'Fable cannot exhaust the whole login');
});

test("a scheduled fallback can use the CLI default without retrying an unlisted configured model", () => {
  const accounts = [{ ...listedLogin('first', 'claude', [modelChoice('opus')]), defaultModel: 'opus' }];
  const h = poolHarness({ accounts, pools: [{ id: 'main', title: 'Main', accountIds: ['first'] }] });
  h.cfg.defaults.models = { claude: 'fable' };
  const { thread } = h.runner.create({ text: 'Weekly review', origin: 'schedule', poolId: 'main', model: 'fable', modelFallback: true });
  assert.equal(h.adapter.last.opts.model, undefined);
  assert.match(notes(h, thread.id).join('\n'), /unavailable in the schedule's pool/);
  assert.doesNotMatch(notes(h, thread.id).join('\n'), /isn't a Claude model/);
});

test('a scheduled fallback can use the CLI default after a stale model limit has reset', () => {
  const usage = fableRoom(0);
  usage.windows.at(-1)!.resetsAt = new Date(START - MIN).toISOString();
  const accounts = [{ ...listedLogin('first', 'claude', [modelChoice('opus')]), usage }];
  const h = poolHarness({ accounts, pools: [{ id: 'main', title: 'Main', accountIds: ['first'] }] });
  h.cfg.defaults.models = {};
  h.cfg.defaults.model = undefined;
  h.runner.create({ text: 'Weekly review', origin: 'schedule', poolId: 'main', model: 'fable', modelFallback: true });
  assert.equal(h.adapter.last.opts.model, undefined);
});

test('a scheduled fallback waits for a login that can run once its general quota resets', () => {
  const usage = room(0, 10)!;
  const accounts = [
    { ...listedLogin('dead', 'claude', [modelChoice('fable')]), signedOut: true },
    { ...listedLogin('opus-only', 'claude', [modelChoice('opus')]), usage: { ...usage, windows: [...usage.windows, { kind: 'weekly_model' as const, title: 'Weekly Opus', remainingPercent: 0, resetsAt: new Date(START + 60 * MIN).toISOString() }] } },
    { ...listedLogin('codex-main', 'codex', [modelChoice('gpt-6-luna')]), usage },
  ];
  const h = poolHarness({ accounts, pools: [{ id: 'main', title: 'Main', accountIds: accounts.map((a) => a.id) }] });
  h.cfg.defaults.models = { claude: 'opus', codex: 'gpt-6-luna' };
  const { thread } = h.runner.create({ text: 'Weekly review', origin: 'schedule', poolId: 'main', model: 'fable', modelFallback: true });
  assert.equal(thread.accountId, 'codex-main');
});

for (const status of ['signedOut', 'planEnded'] as const) test(`an opted-in schedule waits on a usable login when the Fable login is ${status}`, async () => {
  const accounts = [
    { ...listedLogin('dead', 'claude', [modelChoice('fable')]), [status]: true },
    { ...listedLogin('limited', 'claude', [modelChoice('opus')]), usage: room(0, 10) },
  ];
  const h = poolHarness({ accounts, pools: [{ id: 'main', title: 'Main', accountIds: accounts.map((a) => a.id) }] });
  h.cfg.defaults.models = { claude: 'opus' };
  const { thread } = h.runner.create({ text: 'Weekly review', origin: 'schedule', poolId: 'main', model: 'fable', modelFallback: true });
  assert.equal(thread.accountId, 'limited');
  assert.equal(h.adapter.sessions.length, 0);
  assert.equal(h.runner.get(thread.id).waitingForRoom?.accountId, 'limited');
  h.setUsage('limited', room(90));
  h.clock.advance(11 * MIN);
  await tick();
  assert.equal(h.runner.get(thread.id).waitingForRoom, undefined);
  assert.equal(h.adapter.last.opts.model, 'opus');
});

for (const provider of ['claude', 'codex'] as const) test(`an opted-in schedule prefers Fable and falls back to ${provider} when it runs dry`, async (t) => {
  const accounts = [
    listedLogin('claude-fable', 'claude', [modelChoice('fable')]),
    listedLogin('claude-other', 'claude', [modelChoice('opus')], provider === 'claude' ? 90 : 0),
    listedLogin('codex-main', 'codex', [modelChoice('gpt-6-luna')]),
    listedLogin('claude-outside', 'claude', [modelChoice('fable')]),
  ];
  const h = poolHarness({ accounts, pools: [
    { id: 'main', title: 'Main', accountIds: ['claude-fable', 'claude-other', 'codex-main'] },
    { id: 'other', title: 'Other', accountIds: ['claude-outside'] },
  ] });
  h.cfg.defaults.models = { claude: 'opus', codex: 'gpt-6-luna' };
  const sched = new Scheduler({ runner: h.runner, home: h.home, clock: h.clock, log: nullLogger });
  sched.start();
  t.after(() => sched.stop());
  const sc = await sched.create({ text: 'Write the weekly review', cron: '@weekly', poolId: 'main', provider: 'claude', model: 'fable' });
  await sched.update({ scheduleId: sc.id, modelFallback: true });
  const run = async () => {
    const result = await sched.runNow(sc.id);
    assert.ok(result.threadId);
    return result.threadId;
  };
  const first = await run();
  assert.equal(h.adapter.last.opts.account.id, 'claude-fable');
  assert.equal(h.adapter.last.opts.model, 'fable');
  h.adapter.last.init();
  limit(h.adapter.last);
  await tick();
  const expectedAccount = provider === 'claude' ? 'claude-other' : 'codex-main';
  const expectedModel = provider === 'claude' ? 'opus' : 'gpt-6-luna';
  const fallback = provider === 'claude' ? h.adapter : h.codex;
  assert.equal(h.runner.get(first).accountId, expectedAccount);
  assert.equal(fallback.last.opts.model, expectedModel);

  const next = await run();
  assert.equal(h.runner.get(next).accountId, expectedAccount);
  assert.equal(fallback.last.opts.model, expectedModel);
  assert.equal(sched.find(sc.id).model, 'fable', 'each run starts from the same preference');

  await sched.update({ scheduleId: sc.id, modelFallback: false });
  assert.equal(h.runner.get(await run()).accountId, 'claude-fable', 'an exact schedule cannot spill to another model');

  h.setUsage('claude-other', room(0));
  h.setUsage('codex-main', room(0));
  await sched.update({ scheduleId: sc.id, modelFallback: true });
  const waiting = h.runner.get(await run());
  assert.equal(waiting.accountId, 'claude-fable');
  assert.equal(waiting.model, 'fable', 'keep the preference if nobody in the pool can start');
});

test('a preferred scheduled model falls back after an auth refusal even if the account still looks signed in', async () => {
  const accounts = [
    listedLogin('claude-fable', 'claude', [modelChoice('fable')]),
    listedLogin('codex-main', 'codex', [modelChoice('gpt-6-luna')]),
  ];
  const h = poolHarness({ accounts, pools: [{ id: 'main', title: 'Main', accountIds: accounts.map((account) => account.id) }], recordRefusal: false });
  const { thread } = h.runner.create({ text: 'Write the weekly review', origin: 'schedule', poolId: 'main', model: 'fable', modelFallback: true });
  h.adapter.last.init();
  h.adapter.last.result('failed', undefined, 'Sign in required', { errorKind: 'auth' });
  await tick();
  assert.equal(h.runner.get(thread.id).accountId, 'codex-main');
});

function opusLimit() {
  const general = room(90, 7 * 24 * 60)!;
  return { ...general, windows: [...general.windows, { kind: 'weekly_model' as const, title: 'Weekly Opus', remainingPercent: 0, resetsAt: new Date(START + 5 * MIN).toISOString() }] };
}

test('a deferred schedule prompt stays within its original permission ceiling', async (t) => {
  const accounts = [{ ...listedLogin('first', 'claude', [modelChoice('fable')]), usage: fableRoom(0) }];
  const h = poolHarness({ accounts, pools: [{ id: 'main', title: 'Main', accountIds: ['first'] }] });
  const scheduler = new Scheduler({ runner: h.runner, home: h.home, clock: h.clock, log: nullLogger });
  scheduler.start();
  t.after(() => scheduler.stop());
  const schedule = await scheduler.create({
    text: 'Weekly review', at: new Date(START + MIN).toISOString(), poolId: 'main',
    model: 'fable', modelFallback: true, permissionMode: 'ask',
  });
  h.clock.advance(MIN);
  await tick();
  const threadId = scheduler.find(schedule.id).lastRun?.threadId;
  assert.ok(threadId);
  assert.ok(h.runner.get(threadId).waitingForRoom);
  assert.equal(h.store.load(threadId)?.queue[0]?.ceiling, 'ask');
  h.runner.update({ threadId, permissionMode: 'full' });
  h.clock.advance(60 * MIN);
  await tick();
  assert.equal(h.adapter.sessions.length, 0);
  assert.equal(h.runner.get(threadId).needsYou, true);
});

for (const legacy of [false, true]) test(`a Full scheduled prompt ${legacy ? 'without its original ceiling is held' : 'keeps its ceiling'} across restart`, async () => {
  const accounts = [{ ...listedLogin('first', 'claude', [modelChoice('fable')]), usage: fableRoom(0) }];
  const h = poolHarness({ accounts, pools: [{ id: 'main', title: 'Main', accountIds: ['first'] }] });
  const { thread } = h.runner.create({ text: 'Weekly review', origin: 'schedule', poolId: 'main', model: 'fable', modelFallback: true, permissionMode: 'full' });
  if (legacy) {
    const record = h.store.load(thread.id)!;
    delete record.scheduleStartCeiling;
    h.store.save(record);
  }
  const restarted = h.restart();
  restarted.clock.advance(61 * MIN);
  await tick();
  assert.equal(restarted.adapter.sessions.length, legacy ? 0 : 1);
  if (legacy) assert.equal(restarted.runner.get(thread.id).needsYou, true);
});

for (const model of ['claude-fable-5-2', 'fable']) test(`a schedule waits for general room on ${model} while the catalog is unavailable`, async () => {
  const accounts = [{ ...listedLogin('first', 'claude', [modelChoice('fable', 'claude-fable-5-2')]), defaultModel: 'opus' }];
  const h = poolHarness({ accounts, pools: [{ id: 'main', title: 'Main', accountIds: ['first'] }] });
  const { thread } = h.runner.create({ text: 'Weekly review', origin: 'schedule', poolId: 'main', model, modelFallback: true });
  h.adapter.last.init(undefined, 'claude-fable-5-2');
  h.fake.base = accounts.map(a => ({ ...a, models: undefined }));
  const opus = { ...opusLimit().windows[1], resetsAt: new Date(START + 7 * 24 * 60 * MIN).toISOString() };
  h.setUsage('first', { ...room(0, 10)!, windows: [...room(0, 10)!.windows, opus] });
  limit(h.adapter.last);
  await tick();
  assert.equal(h.runner.get(thread.id).waitingForRoom?.until, new Date(START + 11 * MIN).toISOString());
  h.setUsage('first', { ...room(90)!, windows: [...room(90)!.windows, opus] });
  h.clock.advance(11 * MIN);
  await tick();
  assert.equal(h.runner.get(thread.id).waitingForRoom, undefined);
  assert.equal(h.runner.get(thread.id).model, model);
  assert.equal(h.adapter.last.sent.at(-1)?.text, CARRY_ON_BACK);
});

test('an opted-in schedule honors a timed five-hour block ahead of a later weekly reset', async () => {
  const usage = { ...room(90)!, windows: [
    { kind: 'weekly' as const, title: 'Weekly', remainingPercent: 90, resetsAt: new Date(START + 7 * 24 * 60 * MIN).toISOString() },
    fableRoom(90).windows[1],
  ] };
  const accounts = [{ ...listedLogin('first', 'claude', [modelChoice('fable')]), usage }];
  const h = poolHarness({ accounts, pools: [{ id: 'main', title: 'Main', accountIds: ['first'] }] });
  const { thread } = h.runner.create({ text: 'Weekly review', origin: 'schedule', poolId: 'main', model: 'fable', modelFallback: true });
  h.adapter.last.init();
  h.adapter.last.result('failed', undefined, "You've hit your 5-hour limit", { errorKind: 'usageLimit' });
  await tick();
  assert.equal(h.runner.get(thread.id).waitingForRoom?.until, new Date(START + 31 * MIN).toISOString());
  h.clock.advance(31 * MIN);
  await tick();
  assert.equal(h.runner.get(thread.id).waitingForRoom, undefined);
  assert.equal(h.adapter.last.sent.at(-1)?.text, CARRY_ON_BACK);
});

test('a repeating schedule skips every tick while its previous prompt waits for quota', async (t) => {
  const exhausted = fableRoom(0);
  exhausted.windows[1].resetsAt = new Date(START + 210 * MIN).toISOString();
  const accounts = [{ ...listedLogin('first', 'claude', [modelChoice('fable')]), usage: exhausted }];
  const h = poolHarness({ accounts, pools: [{ id: 'main', title: 'Main', accountIds: ['first'] }] });
  const scheduler = new Scheduler({ runner: h.runner, home: h.home, clock: h.clock, log: nullLogger });
  scheduler.start();
  t.after(() => scheduler.stop());
  const schedule = await scheduler.create({ text: 'Hourly review', cron: '0 * * * *', timezone: 'UTC', poolId: 'main', model: 'fable', modelFallback: true });
  for (let i = 0; i < 3; i++) {
    h.clock.advance(60 * MIN);
    await tick();
    assert.equal(h.runner.list().length, 1);
  }
  assert.equal(scheduler.find(schedule.id).lastRun?.outcome, 'skipped');
  h.clock.advance(31 * MIN);
  await tick();
  assert.equal(h.adapter.sessions.length, 1);
  h.clock.advance(29 * MIN);
  await tick();
  assert.equal(h.runner.list().length, 1, 'the resumed run is still going');
});

test('a quiet scheduled check does not lose track of a resumed run', async (t) => {
  const exhausted = fableRoom(0);
  exhausted.windows[1].resetsAt = new Date(START + 150 * MIN).toISOString();
  const accounts = [{ ...listedLogin('first', 'claude', [modelChoice('fable')]), usage: exhausted }];
  const h = poolHarness({ accounts, pools: [{ id: 'main', title: 'Main', accountIds: ['first'] }] });
  let checks = 0;
  const scheduler = new Scheduler({
    runner: h.runner, home: h.home, clock: h.clock, log: nullLogger,
    runCheck: async () => ({ ok: true, output: ++checks === 2 ? '' : `News ${checks}` }),
  });
  scheduler.start();
  t.after(() => scheduler.stop());
  const schedule = await scheduler.create({
    text: 'Hourly review', check: 'look', cron: '0 * * * *', timezone: 'UTC',
    poolId: 'main', model: 'fable', modelFallback: true,
  });
  h.clock.advance(60 * MIN);
  await tick();
  assert.equal(h.runner.list().length, 1);
  const firstId = h.runner.list()[0].id;
  // While the deferred run waits for room, the next tick skips without running the check.
  h.clock.advance(60 * MIN);
  await tick();
  const deferredSkip = scheduler.find(schedule.id).lastRun;
  assert.equal(deferredSkip?.outcome, 'skipped');
  assert.equal(deferredSkip?.threadId, firstId);
  assert.equal(checks, 1);
  h.clock.advance(31 * MIN);
  await tick();
  assert.equal(h.adapter.sessions.length, 1);
  h.clock.advance(29 * MIN);
  await tick();
  assert.equal(h.runner.list().length, 1);
  assert.equal(h.adapter.sessions.length, 1);
  // Finish the thread, then run a genuinely quiet check (clearing lastRun.threadId).
  h.adapter.last.init();
  h.adapter.last.result();
  await tick();
  h.clock.advance(60 * MIN);
  await tick();
  const quiet = scheduler.find(schedule.id).lastRun;
  assert.equal(quiet?.outcome, 'skipped');
  assert.equal(quiet?.threadId, undefined);
  assert.equal(checks, 2);
  // Resuming the thread after a quiet check is still tracked as active.
  h.runner.send(firstId, 'Follow-up');
  await tick();
  h.clock.advance(60 * MIN);
  await tick();
  assert.equal(h.runner.list().length, 1);
  assert.equal(checks, 2);
  assert.equal(scheduler.find(schedule.id).lastRun?.threadId, firstId);
});

test('archiving the latest scheduled run does not make an older turn the latest run', async (t) => {
  const accounts = [listedLogin('first', 'claude', [modelChoice('fable')])];
  const h = poolHarness({ accounts, pools: [{ id: 'main', title: 'Main', accountIds: ['first'] }] });
  const scheduler = new Scheduler({ runner: h.runner, home: h.home, clock: h.clock, log: nullLogger });
  scheduler.start();
  t.after(() => scheduler.stop());
  const schedule = await scheduler.create({
    text: 'Hourly review', cron: '0 * * * *', timezone: 'UTC', poolId: 'main', model: 'fable', modelFallback: true,
  });
  h.clock.advance(60 * MIN);
  await tick();
  h.adapter.last.init();
  h.clock.advance(MIN);
  const { threadId } = await scheduler.runNow(schedule.id);
  assert.ok(threadId);
  h.adapter.last.init();
  h.adapter.last.result();
  await tick();
  h.runner.update({ threadId, archived: true });
  h.clock.advance(59 * MIN);
  await tick();
  assert.equal(scheduler.find(schedule.id).lastRun?.outcome, 'sent');
  assert.equal(h.adapter.sessions.length, 3);
});

for (const change of ['model', 'cross-provider pool'] as const) test(`a deferred prompt rechecks quota after a ${change} change`, async () => {
  const usage = opusLimit();
  usage.windows.push(fableRoom(0).windows[1]);
  const accounts = [
    { ...listedLogin('first', 'claude', [modelChoice('fable'), modelChoice('opus')]), usage },
    { ...listedLogin('codex', 'codex', [modelChoice('gpt-6-luna')]), usage: room(0, 10) },
  ];
  const h = poolHarness({ accounts, pools: [
    { id: 'main', title: 'Main', accountIds: ['first'] },
    { id: 'codex', title: 'Codex', accountIds: ['codex'] },
  ] });
  const { thread } = h.runner.create({ text: 'Weekly review', origin: 'schedule', poolId: 'main', model: 'fable', modelFallback: true });
  h.runner.update({ threadId: thread.id, ...(change === 'model' ? { model: 'opus' } : { poolId: 'codex' }) });
  assert.equal(h.adapter.sessions.length + h.codex.sessions.length, 0);
  const minutes = change === 'model' ? 6 : 11;
  assert.equal(h.runner.get(thread.id).waitingForRoom?.until, new Date(START + minutes * MIN).toISOString());
  if (change === 'cross-provider pool') h.setUsage('codex', room(90));
  h.clock.advance(minutes * MIN);
  await tick();
  const adapter = change === 'model' ? h.adapter : h.codex;
  assert.equal(adapter.sessions.length, 1);
  if (change === 'model') assert.equal(adapter.last.opts.model, 'opus');
});

test('an explicitly selected picker model remains subject to its own quota without the catalog when strict', async () => {
  const usage = opusLimit();
  usage.windows.push(fableRoom(0).windows[1]);
  const accounts = [{ ...listedLogin('first', 'claude', [modelChoice('fable'), modelChoice('opus')]), defaultModel: 'opus', usage }];
  const h = poolHarness({ accounts, pools: [{ id: 'main', title: 'Main', accountIds: ['first'] }] });
  const { thread } = h.runner.create({ text: 'Weekly review', origin: 'schedule', poolId: 'main', model: 'fable', modelFallback: true });
  h.runner.update({ threadId: thread.id, model: 'fable' });
  // Pool threads fall back by default, so this waits for Opus (6m) rather than Fable (61m).
  assert.equal(h.runner.get(thread.id).waitingForRoom?.until, new Date(START + 6 * MIN).toISOString());
  h.runner.threads.get(thread.id)!.rec.modelFallback = false;
  h.runner.armRoomTimer();
  // Re-evaluate as strict: now subject to Fable's own quota even without the catalog.
  h.runner.threads.get(thread.id)!.rec.waitingForRoom = { until: new Date(START + 61 * MIN).toISOString(), accountId: 'first' };
  h.fake.base = accounts.map(a => ({ ...a, models: undefined }));
  const updated = fableRoom(0);
  updated.windows[1].resetsAt = new Date(START + 120 * MIN).toISOString();
  h.setUsage('first', updated);
  h.clock.advance(61 * MIN);
  await tick();
  assert.equal(h.adapter.sessions.length, 0);
  assert.equal(h.runner.get(thread.id).waitingForRoom?.until, new Date(START + 121 * MIN).toISOString());
  h.clock.advance(60 * MIN);
  await tick();
  assert.equal(h.adapter.last.opts.model, 'fable');
});

for (const removal of ['unqueue', 'delete'] as const) test(`removing a deferred prompt by ${removal} releases the next message`, async (t) => {
  const accounts = [{ ...listedLogin('first', 'claude', [modelChoice('fable')]), usage: fableRoom(0) }];
  const h = poolHarness({ accounts, pools: [{ id: 'main', title: 'Main', accountIds: ['first'] }] });
  const scheduler = new Scheduler({ runner: h.runner, home: h.home, clock: h.clock, log: nullLogger });
  scheduler.start();
  t.after(() => scheduler.stop());
  const schedule = await scheduler.create({ text: 'Weekly review', cron: '@weekly', poolId: 'main', model: 'fable', modelFallback: true });
  const { threadId, turnId } = await scheduler.runNow(schedule.id);
  assert.ok(threadId && turnId);
  h.runner.send(threadId, 'Actually check Y');
  h.setUsage('first', fableRoom(90));
  if (removal === 'unqueue') assert.equal(h.runner.unqueue(threadId, turnId), true);
  else await scheduler.delete(schedule.id);
  await tick();
  assert.equal(h.runner.get(threadId).waitingForRoom, undefined);
  assert.deepEqual(userMessages(h, threadId).map(e => e.text), ['Actually check Y']);
});

for (const mode of ['pool', 'new pinned login', 'confirm agent pin'] as const) test(`a user move to a ${mode} releases an earlier agent hold`, async () => {
  const accounts = [
    { ...listedLogin('first', 'claude', [modelChoice('fable')]), usage: fableRoom(0) },
    listedLogin('second', 'claude', [modelChoice('fable')]),
    listedLogin('third', 'claude', [modelChoice('fable')]),
  ];
  const h = poolHarness({ accounts, pools: accounts.map(a => ({ id: a.id, title: a.title, accountIds: [a.id] })) });
  const { thread } = h.runner.create({ text: 'Weekly review', origin: 'schedule', poolId: 'first', model: 'fable', modelFallback: true });
  h.runner.update({ threadId: thread.id, ...(mode === 'confirm agent pin' ? { accountId: 'third' } : { poolId: 'second' }), byAgent: true });
  assert.equal(h.adapter.sessions.length, 0);
  const destination = mode === 'pool' ? { poolId: 'third' } : mode === 'new pinned login'
    ? { poolId: null, accountId: 'third' } : { accountId: 'third' };
  h.runner.update({ threadId: thread.id, ...destination });
  await tick();
  assert.equal(h.adapter.last.opts.account.id, 'third');
  assert.deepEqual(userMessages(h, thread.id).map(e => e.text), ['Weekly review']);
});

test('a scheduled run can wait out a peer quota after auth fails on its fallback model', async () => {
  const accounts = [
    { ...listedLogin('first', 'claude', [modelChoice('fable'), modelChoice('opus')]), usage: fableRoom(80) },
    { ...listedLogin('peer', 'claude', [modelChoice('opus')]), usage: room(0, 10) },
  ];
  const h = poolHarness({ accounts, pools: [{ id: 'main', title: 'Main', accountIds: accounts.map((a) => a.id) }] });
  const { thread } = h.runner.create({ text: 'Weekly review', origin: 'schedule', poolId: 'main', model: 'fable', modelFallback: true });
  h.adapter.last.init();
  h.setUsage('first', fableRoom(0));
  limit(h.adapter.last);
  await tick();
  assert.equal(h.adapter.last.opts.model, 'opus');
  h.adapter.last.init();
  h.adapter.last.result('failed', undefined, 'Sign in required', { errorKind: 'auth' });
  await tick();
  assert.deepEqual(h.runner.get(thread.id).waitingForRoom, { accountId: 'peer', until: new Date(START + 11 * MIN).toISOString() });
  h.setUsage('peer', room(90));
  h.clock.advance(11 * MIN);
  await tick();
  assert.equal(h.adapter.last.opts.account.id, 'peer');
});

test('auth recovery waits for a signed-in peer’s model quota', async () => {
  const accounts = [
    listedLogin('first', 'claude', [modelChoice('fable')]),
    { ...listedLogin('peer', 'claude', [modelChoice('opus')]), defaultModel: 'opus', usage: opusLimit() },
  ];
  const h = poolHarness({ accounts, pools: [{ id: 'main', title: 'Main', accountIds: accounts.map((a) => a.id) }] });
  const { thread } = h.runner.create({ text: 'Weekly review', origin: 'schedule', poolId: 'main', model: 'fable', modelFallback: true });
  h.adapter.last.init();
  h.adapter.last.result('failed', undefined, 'Sign in required', { errorKind: 'auth' });
  await tick();
  assert.deepEqual(h.runner.get(thread.id).waitingForRoom, { accountId: 'peer', until: new Date(START + 6 * MIN).toISOString() });
  h.clock.advance(6 * MIN);
  await tick();
  assert.equal(h.adapter.last.opts.account.id, 'peer');
  assert.equal(h.runner.get(thread.id).waitingForRoom, undefined);
});

test('a schedule holds its original prompt until the only usable login’s model quota resets', async () => {
  const accounts = [
    { ...listedLogin('first', 'claude', [modelChoice('fable')]), signedOut: true },
    { ...listedLogin('peer', 'claude', [modelChoice('opus')]), defaultModel: 'opus', usage: opusLimit() },
  ];
  const h = poolHarness({ accounts, pools: [{ id: 'main', title: 'Main', accountIds: accounts.map((a) => a.id) }] });
  const { thread, turnId } = h.runner.create({ text: 'Weekly review', origin: 'schedule', poolId: 'main', model: 'fable', modelFallback: true });
  assert.equal(h.adapter.sessions.length, 0);
  assert.deepEqual(h.runner.get(thread.id).waitingForRoom, { accountId: 'peer', until: new Date(START + 6 * MIN).toISOString() });
  const restarted = h.restart();
  assert.equal(restarted.adapter.sessions.length, 0);
  assert.deepEqual(restarted.runner.get(thread.id).waitingForRoom, h.runner.get(thread.id).waitingForRoom);
  restarted.clock.advance(6 * MIN);
  await tick();
  assert.equal(restarted.adapter.last.opts.account.id, 'peer');
  assert.deepEqual(userMessages(restarted, thread.id).map((e) => [e.turnId, e.text]), [[turnId, 'Weekly review']]);
  assert.equal(h.records.some(([, reading]) => reading.blocked), false);
});

test('a scheduled run can use the known CLI default while the catalog and configured default are unavailable', async () => {
  const accounts = [
    { ...listedLogin('first', 'claude', [modelChoice('fable')]), usage: fableRoom(80), defaultModel: 'claude-sonnet-5-5' },
  ];
  const h = poolHarness({ accounts, pools: [{ id: 'main', title: 'Main', accountIds: ['first'] }] });
  h.cfg.defaults.models = { claude: 'opus' };
  const { thread } = h.runner.create({ text: 'Weekly review', origin: 'schedule', poolId: 'main', model: 'fable', modelFallback: true });
  h.adapter.last.init();
  h.fake.base = accounts.map((a) => ({ ...a, models: undefined, usage: { ...fableRoom(0), windows: [...fableRoom(0).windows, opusLimit().windows[1]] } }));
  limit(h.adapter.last);
  await tick();
  assert.equal(h.adapter.sessions.length, 2);
  assert.equal(h.adapter.last.opts.model, undefined, 'use the login’s known Sonnet default');
  assert.equal(h.runner.get(thread.id).waitingForRoom, undefined);
});

test('moving a quota-deferred run to a pool with room sends its queued prompt', async () => {
  const accounts = [
    { ...listedLogin('first', 'claude', [modelChoice('fable')]), usage: fableRoom(0) },
    listedLogin('second', 'claude', [modelChoice('fable')]),
  ];
  const h = poolHarness({ accounts, pools: [
    { id: 'main', title: 'Main', accountIds: ['first'] },
    { id: 'other', title: 'Other', accountIds: ['second'] },
  ] });
  const { thread, turnId } = h.runner.create({ text: 'Weekly review', origin: 'schedule', poolId: 'main', model: 'fable', modelFallback: true });
  assert.equal(h.adapter.sessions.length, 0);
  h.runner.update({ threadId: thread.id, poolId: 'other' });
  await tick();
  assert.equal(h.adapter.last.opts.account.id, 'second');
  assert.deepEqual(userMessages(h, thread.id).map(e => [e.turnId, e.text]), [[turnId, 'Weekly review']]);
});

for (const stale of [false, true]) test(`deleting a new-thread schedule takes back its deferred prompt across restart${stale ? ' with a stale record' : ''}`, async (t) => {
  const accounts = [{ ...listedLogin('first', 'claude', [modelChoice('fable')]), usage: fableRoom(0) }];
  const h = poolHarness({ accounts, pools: [{ id: 'main', title: 'Main', accountIds: ['first'] }] });
  const scheduler = new Scheduler({ runner: h.runner, home: h.home, clock: h.clock, log: nullLogger });
  scheduler.start();
  t.after(() => scheduler.stop());
  const schedule = await scheduler.create({ text: 'Weekly review', cron: '@weekly', poolId: 'main', model: 'fable', modelFallback: true });
  const { threadId } = await scheduler.runNow(schedule.id);
  assert.ok(threadId);
  assert.ok(h.runner.get(threadId).waitingForRoom);
  const before = h.store.load(threadId)!;
  await scheduler.delete(schedule.id);
  if (stale) h.store.save(before);
  const restarted = h.restart();
  restarted.clock.advance(61 * MIN);
  await tick();
  assert.equal(restarted.runner.get(threadId).waitingForRoom, undefined);
  assert.equal(restarted.adapter.sessions.length, 0);
});

for (const change of ['message', 'paused', 'unpool', 'pin same', 'agent pin', 'agent pin same', 'agent pool move'] as const) {
  test(`a deferred schedule keeps its prompt in order on ${change}`, async () => {
    const accounts = [
      { ...listedLogin('first', 'claude', [modelChoice('opus')]), defaultModel: 'opus', usage: opusLimit() },
      listedLogin('second', 'claude', [modelChoice('opus')]),
    ];
    const h = poolHarness({ accounts, pools: [
      { id: 'main', title: 'Main', accountIds: ['first'] },
      { id: 'other', title: 'Other', accountIds: ['second'] },
    ] });
    const { thread } = h.runner.create({ text: 'Weekly review', origin: 'schedule', poolId: 'main', model: 'fable', modelFallback: true });
    if (change === 'paused') h.runner.update({ threadId: thread.id, carryOnAtReset: false });
    if (change === 'unpool') h.runner.update({ threadId: thread.id, poolId: null });
    if (change === 'pin same') h.runner.update({ threadId: thread.id, accountId: 'first' });
    if (change === 'agent pin') h.runner.update({ threadId: thread.id, accountId: 'second', byAgent: true });
    if (change === 'agent pin same') h.runner.update({ threadId: thread.id, accountId: 'first', byAgent: true });
    if (change === 'agent pool move') h.runner.update({ threadId: thread.id, poolId: 'other', byAgent: true });
    assert.equal(h.adapter.sessions.length, 0);
    if (change === 'message') {
      h.runner.send(thread.id, 'One more thing');
      assert.equal(h.adapter.sessions.length, 0);
      h.clock.advance(6 * MIN);
    } else {
      h.setUsage('first', room(90));
      h.runner.send(thread.id, 'One more thing');
    }
    await tick();
    assert.deepEqual(userMessages(h, thread.id).map(e => e.text), ['Weekly review']);
    h.adapter.last.init();
    h.adapter.last.result();
    await tick();
    assert.deepEqual(userMessages(h, thread.id).map(e => e.text), ['Weekly review', 'One more thing']);
  });
}

test('an agent move does not release a deferred prompt with an older message behind it', async () => {
  const accounts = [
    { ...listedLogin('first', 'claude', [modelChoice('fable')]), usage: fableRoom(0) },
    listedLogin('second', 'claude', [modelChoice('fable')]),
  ];
  const h = poolHarness({ accounts, pools: [
    { id: 'main', title: 'Main', accountIds: ['first'] },
    { id: 'other', title: 'Other', accountIds: ['second'] },
  ] });
  const { thread } = h.runner.create({ text: 'Weekly review', origin: 'schedule', poolId: 'main', model: 'fable', modelFallback: true });
  h.runner.send(thread.id, 'Queued earlier');
  h.runner.update({ threadId: thread.id, poolId: 'other', byAgent: true });
  assert.equal(h.adapter.sessions.length, 0);
  const changes = notes(h, thread.id).filter(note => note.startsWith('Login changed by an agent on '));
  assert.equal(changes.length, 1);
  assert.match(changes[0]!, /first → second/);
  h.runner.send(thread.id, 'Go ahead');
  assert.equal(h.adapter.last.opts.account.id, 'second');
  assert.deepEqual(userMessages(h, thread.id).map(e => e.text), ['Weekly review']);
});

test('a fallback uses the model reported by the active CLI to recognise a separate limit', async () => {
  const h = poolHarness({
    accounts: [listedLogin('first', 'claude')],
    pools: [{ id: 'main', title: 'Main', accountIds: ['first'] }],
  });
  h.fake.learn = () => false;
  const { thread } = h.runner.create({ text: 'Weekly review', origin: 'schedule', poolId: 'main', model: 'fable', modelFallback: true });
  h.adapter.last.init(undefined, 'claude-opus-5-5');
  h.setUsage('first', opusLimit());
  limit(h.adapter.last);
  await tick();
  assert.equal(h.records.some(([, reading]) => reading.blocked), false);
  assert.equal(h.runner.get(thread.id).waitingForRoom?.until, new Date(START + 6 * MIN).toISOString());
});

test('a scheduled start waits for both quotas before switching from an exhausted CLI default', async () => {
  const models = [modelChoice('opus'), modelChoice('sonnet')];
  const modelWindows = [
    { ...opusLimit().windows[1], resetsAt: new Date(START + 10 * MIN).toISOString() },
    { kind: 'weekly_model' as const, title: 'Weekly Sonnet', remainingPercent: 0, resetsAt: new Date(START + 2 * MIN).toISOString() },
  ];
  const account = { ...listedLogin('first', 'claude', models), defaultModel: 'opus' };
  const h = poolHarness({ accounts: [account], pools: [{ id: 'main', title: 'Main', accountIds: ['first'] }] });
  h.setUsage('first', { ...room(0, 4)!, windows: [...room(0, 4)!.windows, ...modelWindows] });
  const { thread } = h.runner.create({ text: 'Weekly review', origin: 'schedule', poolId: 'main', model: 'fable', modelFallback: true });
  assert.equal(h.adapter.sessions.length, 0);
  assert.equal(h.runner.get(thread.id).waitingForRoom?.until, new Date(START + 5 * MIN).toISOString());
  h.setUsage('first', { ...room(90)!, windows: [...room(90)!.windows, ...modelWindows] });
  h.clock.advance(5 * MIN);
  await tick();
  assert.equal(h.adapter.last.opts.model, 'sonnet');
  // Its weekly Opus window is what ran out: the amber "Out of" note says so.
  const back = shortWhen(START + 10 * MIN, Intl.DateTimeFormat().resolvedOptions().timeZone);
  assert.equal(notes(h, thread.id).at(-1)!, `Out of Opus: now on sonnet.\nfirst ran out of its weekly Opus allowance. The pool carried on with sonnet on the same login.\nModel: opus → sonnet.\nOpus back: ${back}.`);
});

test('deleting a schedule during a model probe prevents its first thread from starting', async (t) => {
  const open = new FakeAdapter('opencode');
  let finishProbe!: (models: ModelChoice[]) => void;
  open.models = () => new Promise((resolve) => { finishProbe = resolve; });
  const h = makeHarness(undefined, { pools: [{ id: 'main', title: 'Main', accountIds: ['open'] }] }, {
    adapters: { opencode: open },
    accounts: new FakeAccounts([{ ...listedLogin('open', 'opencode'), usage: room(0, 10) }]),
  });
  const scheduler = new Scheduler({ runner: h.runner, home: h.home, clock: h.clock, log: nullLogger });
  scheduler.start();
  t.after(() => scheduler.stop());
  const schedule = await scheduler.create({ text: 'Weekly review', cron: '@weekly', poolId: 'main', model: 'unknown-model', modelFallback: true });
  const running = scheduler.runNow(schedule.id);
  await tick();
  assert.ok(finishProbe);
  assert.equal(h.runner.list().length, 0);
  await scheduler.delete(schedule.id);
  finishProbe([modelChoice('unknown-model')]);
  await assert.rejects(running, /schedule was deleted/);
  assert.equal(h.runner.list().length, 0);
});

test('a named model uses the login listing it even when another login of that provider has more room', () => {
  const cases = [
    ['codex', 'gpt-luna', 'gpt-sol'],
    ['claude', 'claude-fable', 'claude-opus'],
    ['grok', 'grok-4.7', 'grok-4.5'],
    ['antigravity', 'gemini-pro', 'gemini-flash'],
    ['opencode', 'gpt-open', 'open/other'],
  ] as const;
  for (const [provider, wanted, other] of cases) {
    const adapter = new FakeAdapter(provider);
    const h = makeHarness(undefined, {}, {
      adapters: { [provider]: adapter },
      accounts: new FakeAccounts([
        listedLogin('more-room', provider, [modelChoice(other)]),
        listedLogin('unknown-list', provider),
        listedLogin('offers-model', provider, [modelChoice(wanted)], 35),
      ]),
    });
    const thread = h.runner.create({ text: 'Start', model: wanted }).thread;
    assert.equal(thread.accountId, 'offers-model', provider);
    assert.equal(thread.poolId, provider);
    assert.equal(thread.model, wanted);
    assert.equal(adapter.last.opts.model, wanted);
  }
});

test('an OpenCode pool or picker hint disambiguates model ids shared with direct logins', () => {
  const gpt = modelChoice('gpt-shared');
  const claude = modelChoice('claude-shared');
  const open = new FakeAdapter('opencode');
  const h = makeHarness(undefined, { pools: [
    { id: 'mixed', title: 'Mixed', accountIds: ['claude', 'codex', 'open'] },
    { id: 'open', title: 'Open', accountIds: ['open'] },
  ] }, {
    adapters: { claude: new FakeAdapter(), codex: new FakeAdapter('codex'), opencode: open },
    accounts: new FakeAccounts([
      listedLogin('claude', 'claude', [claude]),
      listedLogin('codex', 'codex', [gpt]),
      listedLogin('open', 'opencode', [claude, gpt]),
    ]),
  });
  for (const [choice, direct] of [[gpt, 'codex'], [claude, 'claude']] as const) {
    assert.equal(h.runner.create({ text: 'Mobile', model: choice.id }).thread.accountId, direct);
    for (const selection of [{ poolId: 'open' }, { poolId: 'mixed', provider: 'opencode' as const }, { accountId: 'open' }]) {
      const thread = h.runner.create({ text: 'Mac', model: choice.id, ...selection }).thread;
      assert.equal(thread.accountId, 'open');
      assert.equal(thread.model, choice.id);
      assert.equal(open.last.opts.model, choice.id);
    }
  }
  h.runner.noteRanDry('open');
  const outOfRoom = h.runner.create({ text: 'Mac', poolId: 'mixed', provider: 'opencode', model: gpt.id }).thread;
  assert.equal(outOfRoom.accountId, 'claude', 'falls back to another login with room in the pool instead of starting dry');
});

test('an implicit model pick can leave a pool of the right provider that has no login offering it', () => {
  const h = poolHarness({
    accounts: [listedLogin('default', 'codex', [modelChoice('gpt-default')]), listedLogin('elsewhere', 'codex', [modelChoice('gpt-special')])],
    pools: [
      { id: 'default', title: 'Default', accountIds: ['default'] },
      { id: 'elsewhere', title: 'Elsewhere', accountIds: ['elsewhere'] },
    ],
  });
  const thread = h.runner.create({ text: 'Start', model: 'gpt-special' }).thread;
  assert.equal(thread.poolId, 'elsewhere');
  assert.equal(thread.accountId, 'elsewhere');
  assert.equal(thread.model, 'gpt-special');
  const named = h.runner.create({ text: 'Start', poolId: 'default', model: 'gpt-special' }).thread;
  assert.equal(named.poolId, 'default');
  assert.equal(named.accountId, 'default');
  assert.equal(named.model, undefined);
});

test('model selection keeps folder and pool order, skips out-of-room matches and honors an explicit pool', () => {
  const cwd = tmpDir();
  const wanted = modelChoice('fable', 'claude-fable-full');
  const regular = listedLogin('regular', 'claude', [wanted], 60);
  const folder = listedLogin('folder', 'claude', [wanted], 10);
  const noModel = listedLogin('no-model', 'claude', [modelChoice('sonnet')]);
  const otherProvider = listedLogin('codex', 'codex', [modelChoice('gpt-sol')]);
  const h = poolHarness({
    accounts: [regular, folder, noModel, otherProvider],
    pools: [
      { id: 'regular', title: 'Regular', accountIds: ['no-model', 'regular'] },
      { id: 'folder', title: 'Folder', accountIds: ['no-model', 'codex', 'folder'], folders: [cwd] },
      { id: 'also', title: 'Also', accountIds: ['regular'] },
    ],
  });
  writeRunnerJson(h.home, { defaults: { poolId: 'also' } });
  const request = { text: 'Start', cwd, model: wanted.model };
  assert.equal(h.runner.create(request).thread.poolId, 'folder', 'folder wins over saved pool and room elsewhere');
  assert.equal(h.adapter.last.opts.account.id, 'folder');
  h.setUsage('folder', room(0, 30, true));
  const startsElsewhere = h.runner.create(request).thread;
  assert.equal(startsElsewhere.poolId, 'regular', 'the first other eligible pool wins');
  assert.equal(startsElsewhere.accountId, 'regular');
  const stays = h.runner.create({ ...request, poolId: 'folder' }).thread;
  assert.equal(stays.poolId, 'folder');
  assert.equal(stays.accountId, 'no-model', 'falls back to a login with room in the named pool instead of starting dry');
});

test('matching logins keep room and last-used preference, including when a login signs out', () => {
  const wanted = modelChoice('claude-fable');
  const first = listedLogin('first', 'claude', [wanted], 40);
  const preferred = listedLogin('preferred', 'claude', [wanted], 40);
  const mostRoom = listedLogin('most-room', 'claude', [wanted], 90);
  const h = poolHarness({ accounts: [first, preferred, { ...mostRoom, signedOut: true }] });
  writeRunnerJson(h.home, { defaults: { accountId: 'preferred' } });
  const request = { text: 'Start', model: wanted.id };
  assert.equal(h.runner.create(request).thread.accountId, 'preferred');
  h.setUsage('preferred', room(0.5));
  assert.equal(h.runner.create(request).thread.accountId, 'first');
});

test('unlisted native models try an unprobed login before falling back to the pool default', () => {
  const cold = listedLogin('cold', 'codex', undefined, 20);
  const warm = listedLogin('warm', 'codex', [modelChoice('gpt-listed')]);
  const h = poolHarness({ accounts: [...withCodex().filter((a) => a.provider === 'claude'), warm, cold] });
  const request = { text: 'Start', model: 'gpt-before-probe' };
  const first = h.runner.create(request).thread;
  assert.equal(first.accountId, 'cold');
  assert.equal(first.model, 'gpt-before-probe');
  h.fake.base = h.fake.base.map((a) => a.id === 'cold' ? { ...a, models: [modelChoice('gpt-different')] } : a);
  const fallback = h.runner.create(request).thread;
  assert.equal(fallback.accountId, 'claude-main');
  assert.equal(fallback.model, undefined);
  assert.match(notes(h, fallback.id)[0], /gpt-before-probe isn't a Claude model/);
});

test('a cold OpenCode list defers ambiguous names and retries a failed probe without creating a thread', async () => {
  const open = new FakeAdapter('opencode');
  let finishProbe!: (models: ModelChoice[]) => void;
  let probes = 0;
  open.models = async () => {
    if (++probes === 1) throw new Error('CLI not ready');
    return new Promise((resolve) => { finishProbe = resolve; });
  };
  const claude = new FakeAdapter();
  const codex = new FakeAdapter('codex');
  const h = makeHarness(undefined, {}, {
    adapters: { claude, codex, opencode: open },
    accounts: new FakeAccounts([
      listedLogin('claude', 'claude', [modelChoice('opus', 'claude-open')]),
      listedLogin('claude-cold', 'claude'),
      listedLogin('codex', 'codex', [modelChoice('gpt-other')]),
      listedLogin('open', 'opencode'),
    ]),
  });
  await tick();
  const requests = ['gpt-open', 'claude-open', 'claude-cold-open'].map((model) => ({ text: 'Start', model }));
  const starts = [...requests, { ...requests[0], accountId: 'open' }].map((request) => h.runner.createAfterModelProbe(request));
  await tick();
  assert.equal(probes, 2);
  assert.equal(h.runner.list().length, 0);
  assert.equal(claude.sessions.length + codex.sessions.length + open.sessions.length, 0);
  finishProbe(requests.map(({ model }) => modelChoice(model)));
  const created = await Promise.all(starts);
  assert.deepEqual(created.map(({ thread }) => thread.accountId), ['open', 'open', 'open', 'open']);
  assert.deepEqual(created.map(({ thread }) => thread.model), [...requests.map((r) => r.model), requests[0].model]);
  assert.equal(open.sessions.length, 4);
});

test("a model another login lists by alias still starts when an ACP model list won't load", async () => {
  const cursor = new FakeAdapter('cursor');
  let probes = 0;
  cursor.models = async () => {
    probes++;
    throw new Error('The agent exited (code 1)');
  };
  const claude = new FakeAdapter();
  const h = makeHarness(undefined, {}, {
    adapters: { claude, cursor },
    accounts: new FakeAccounts([
      listedLogin('claude', 'claude', [modelChoice('opus', 'claude-opus-5-5')]),
      listedLogin('cursor', 'cursor'),
    ]),
  });
  await tick();
  const { thread } = await h.runner.createAfterModelProbe({ text: 'Start', model: 'claude-opus-5-5', origin: 'schedule' });
  assert.ok(probes >= 1);
  assert.equal(thread.accountId, 'claude');
  assert.equal(cursor.sessions.length, 0);
});

test("a signed-out alias match does not bypass a failed ACP model probe", async () => {
  const cursor = new FakeAdapter('cursor');
  cursor.models = async () => { throw new Error('The agent exited (code 1)'); };
  const claude = new FakeAdapter();
  const h = makeHarness(undefined, {}, {
    adapters: { claude, cursor },
    accounts: new FakeAccounts([
      { ...listedLogin('claude', 'claude', [modelChoice('opus', 'claude-opus-5-5')]), signedOut: true },
      listedLogin('cursor', 'cursor'),
    ]),
  });
  await tick();
  await assert.rejects(
    h.runner.createAfterModelProbe({ text: 'Start', model: 'claude-opus-5-5', origin: 'schedule' }),
    (e: RpcError) => e.code === -32020 && /model lists/.test(e.message),
  );
  assert.equal(claude.sessions.length, 0);
  assert.equal(cursor.sessions.length, 0);
});

test('a create waits for the OpenCode deadline before returning busy without a thread', async () => {
  const open = new FakeAdapter('opencode');
  open.models = async () => new Promise(() => {});
  const h = makeHarness(undefined, {}, {
    adapters: { claude: new FakeAdapter(), opencode: open },
    accounts: new FakeAccounts([listedLogin('claude', 'claude'), listedLogin('open', 'opencode')]),
  });
  const create = h.runner.createAfterModelProbe({ text: 'Start', model: 'gpt-open' });
  let failed = false;
  const rejects = assert.rejects(create, (e: RpcError) => {
    failed = true;
    return e.code === -32020 && /model lists/.test(e.message);
  });
  await tick();
  assert.equal(failed, false);
  h.clock.advance(MODEL_LIST_TIMEOUT_MS);
  await rejects;
  assert.equal(h.runner.list().length, 0);
  assert.equal(open.sessions.length, 0);
});

test('a successfully fetched empty list offers no models', () => {
  const h = poolHarness({
    accounts: [listedLogin('empty', 'codex', []), listedLogin('cold', 'codex', undefined, 10)],
  });
  const thread = h.runner.create({ text: 'Start', model: 'gpt-unlisted' }).thread;
  assert.equal(thread.accountId, 'cold');
  const pinned = h.runner.create({ text: 'Start', accountId: 'empty', model: 'gpt-unlisted' }).thread;
  assert.equal(pinned.model, undefined);
});

test('an unlisted ACP model is never passed through to Claude', () => {
  const grok = new FakeAdapter('grok');
  const accounts = new FakeAccounts([listedLogin('claude', 'claude'), listedLogin('grok', 'grok')]);
  const h = makeHarness(undefined, {}, { adapters: { claude: new FakeAdapter(), grok }, accounts });
  const request = { text: 'Start', model: 'grok-4' };
  assert.throws(() => h.runner.create(request), /model lists/);
  const pinned = h.runner.create({ ...request, accountId: 'claude' }).thread;
  assert.equal(pinned.model, undefined);
  accounts.learn('grok', { models: [modelChoice(request.model)] });
  assert.equal(h.runner.create(request).thread.accountId, 'grok');
  accounts.learn('grok', { models: [] });
  const stale = h.runner.create(request).thread;
  assert.equal(stale.accountId, 'claude');
  assert.equal(stale.model, undefined);
  assert.match(notes(h, stale.id)[0], /grok-4 isn't a Claude model/);
});

test('an exact picker id beats a resolved alias on a login of the same provider', () => {
  const h = poolHarness({ accounts: [
    listedLogin('alias', 'codex', [modelChoice('gpt-mini', 'gpt-special')]),
    listedLogin('exact', 'codex', [modelChoice('gpt-special', 'gpt-special-version')], 20),
  ] });
  const thread = h.runner.create({ text: 'Start', model: 'gpt-special' }).thread;
  assert.equal(thread.accountId, 'exact');
  assert.equal(h.codex.last.opts.model, 'gpt-special');
});

test('an unpooled login can run a named model after pooled matches are considered', () => {
  const model = modelChoice('gpt-special');
  const h = poolHarness({
    accounts: [
      listedLogin('pooled', 'codex', [model]),
      listedLogin('unpooled', 'codex', [model]),
      { ...listedLogin('noted', 'codex', [model]), note: 'Work only' },
      { ...listedLogin('signed-out', 'codex', [model]), signedOut: true },
    ],
    pools: [{ id: 'default', title: 'Default', accountIds: ['pooled'] }],
  });
  const request = { text: 'Start', model: model.id };
  assert.equal(h.runner.create(request).thread.accountId, 'pooled');
  h.fake.learn('pooled', { models: [modelChoice('gpt-other')] });
  const thread = h.runner.create(request).thread;
  assert.equal(thread.accountId, 'unpooled');
  assert.equal(thread.poolId, undefined);
  assert.equal(thread.model, model.id);
  assert.equal(h.runner.create({ ...request, poolId: 'default' }).thread.accountId, 'pooled');
  h.cfg.pools = [{ id: 'empty', title: 'Empty', accountIds: ['gone'] }];
  assert.equal(h.runner.create(request).thread.accountId, 'unpooled', 'works when there are no usable pools');
  h.cfg.pools = [{ id: 'default', title: 'Default', accountIds: ['pooled'] }];
  h.fake.base = h.fake.base.filter((a) => a.id !== 'unpooled');
  assert.equal(h.runner.create(request).thread.accountId, 'pooled', 'respects signed-out and work-only logins');
});

test("a folder named in a pool's folders starts its threads there; a named pool is remembered", () => {
  const convex = tmpDir();
  const pools: Pool[] = [
    { id: 'claude', title: 'Claude', accountIds: ['claude-main'] },
    { id: 'work', title: 'Work', accountIds: ['claude-3'], folders: [convex] },
    { id: 'codex', title: 'Codex', accountIds: ['codex-main'] },
  ];
  const h = poolHarness({ pools });
  const inside = path.join(convex, 'app');
  fs.mkdirSync(inside);
  const t = h.runner.create({ text: 'x', cwd: inside }).thread;
  assert.equal(t.poolId, 'work');
  assert.equal(t.accountId, 'claude-3');
  assert.equal(readRunnerJson(h.home).defaults?.poolId, undefined, "a folder's pool isn't a choice");
  h.runner.create({ text: 'y', poolId: 'codex' });
  assert.equal(readRunnerJson(h.home).defaults?.poolId, 'codex');
  assert.equal(h.runner.hello().defaults.poolId, 'codex');
  assert.equal(h.runner.create({ text: 'z' }).thread.poolId, 'codex');
});

test("a pool kept for certain folders is named for that thread only, never the default elsewhere", () => {
  const convex = tmpDir();
  const pools: Pool[] = [
    { id: 'claude', title: 'Claude', accountIds: ['claude-main'] },
    { id: 'work', title: 'Work', accountIds: ['claude-3'], folders: [convex] },
  ];
  const h = poolHarness({ pools });
  const elsewhere = tmpDir();
  const named = h.runner.create({ text: 'x', cwd: elsewhere, poolId: 'work' }).thread;
  assert.equal(named.poolId, 'work', 'naming it still works for this thread');
  assert.equal(readRunnerJson(h.home).defaults?.poolId, undefined, "it isn't saved as the default");
  assert.equal(h.runner.create({ text: 'y', cwd: elsewhere }).thread.poolId, 'claude');
  h.runner.create({ text: 'z', cwd: elsewhere, accountId: 'claude-3' });
  assert.equal(readRunnerJson(h.home).defaults?.accountId, undefined, "a login only it holds isn't the default login");
  // Saved before this fix: ignored outside its folders, kept in them.
  writeRunnerJson(h.home, { defaults: { poolId: 'work', accountId: 'claude-3' } });
  assert.equal(h.runner.hello().defaults.poolId, 'claude');
  assert.equal(h.runner.create({ text: 'w', cwd: elsewhere }).thread.poolId, 'claude');
  assert.equal(h.runner.create({ text: 'v', cwd: convex }).thread.poolId, 'work');
  assert.equal(h.runner.hello().defaults.accountId, 'claude-main', "its login isn't the default login either");
  // Naming a model doesn't spill over into it when the usual pool is out of room.
  h.setUsage('claude-main', room(0, 60, true));
  h.setUsage('claude-3', room(90));
  const modelled = h.runner.create({ text: 'u', cwd: elsewhere, model: 'claude-opus-5-5' }).thread;
  assert.equal(modelled.poolId, 'claude');
  assert.equal(modelled.accountId, 'claude-main');
});

// ------------------------------------------------------- before a turn

test('before a turn: a login under the minimum moves the thread, carrying the transcript between Claude logins', async () => {
  const h = poolHarness();
  h.setUsage('claude-main', room(40));
  h.setUsage('claude-3', room(90));
  const { thread } = h.runner.create({ text: 'x' });
  const s = h.adapter.last;
  s.init();
  s.result();
  // claude-3 drops under 1%: the next message moves first.
  h.setUsage('claude-3', room(0.5, 130));
  h.runner.send(thread.id, 'next');
  await tick();
  const s2 = h.adapter.last;
  assert.notEqual(s2, s);
  assert.equal(s2.opts.account.id, 'claude-main');
  assert.equal(s2.opts.resume, true, 'resumes the carried transcript');
  assert.equal(s2.opts.sessionId, s.opts.sessionId);
  assert.equal(s2.sent[0].text, 'next', 'no handoff note');
  assert.deepEqual(h.copies, [['/tmp/three', '/tmp/main', h.cfg.defaults.cwd, h.cfg.defaults.cwd, s.opts.sessionId]]);
  const n = notes(h, thread.id);
  assert.match(n[0], /^Moved to main@example\.com: three@example\.com hit its 5-hour limit, back at /);
  assert.equal(n[1], 'Resumed the session on main@example.com, with the whole conversation.');
  assert.equal(h.runner.get(thread.id).accountId, 'claude-main');
  assert.equal(h.runner.get(thread.id).poolId, 'claude', 'still a pool thread');
});

test('before a later turn, an explicit picker id moves only to a login offering that picker id', async () => {
  const wanted = modelChoice('gpt-special', 'gpt-special-version');
  const h = poolHarness({ accounts: [
    listedLogin('initial', 'codex', [wanted]),
    listedLogin('alias', 'codex', [modelChoice('gpt-mini', wanted.id)], 80),
    listedLogin('matching', 'codex', [wanted], 40),
  ] });
  const { thread } = h.runner.create({ text: 'Start', model: wanted.id });
  h.codex.last.init();
  h.codex.last.result();
  h.setUsage('initial', room(0));
  h.runner.send(thread.id, 'Next');
  await tick();
  assert.equal(h.runner.get(thread.id).accountId, 'matching');
  assert.equal(h.codex.last.opts.model, wanted.id);
});

test('an explicit OpenCode model in a mixed pool spills to Codex on usage limit instead of waiting', async () => {
  const open = new FakeAdapter('opencode');
  const codex = new FakeAdapter('codex');
  const id = 'gpt-shared';
  const accounts = new FakeAccounts([
    listedLogin('codex', 'codex', [modelChoice(id)]),
    { ...listedLogin('open', 'opencode', [modelChoice(id)]), usage: room(80, 60) },
  ]);
  const h = makeHarness(undefined, { pools: [{ id: 'mix', title: 'Mix', accountIds: ['codex', 'open'] }] }, {
    adapters: { codex, opencode: open }, accounts,
  });
  const thread = h.runner.create({ text: 'Start', poolId: 'mix', provider: 'opencode', model: id }).thread;
  open.last.init();
  accounts.base[1] = { ...accounts.base[1], usage: room(0, 60, true) };
  limit(open.last);
  await tick();
  assert.equal(h.runner.get(thread.id).accountId, 'codex');
  assert.equal(h.runner.get(thread.id).waitingForRoom, undefined);
  assert.equal(codex.sessions.length, 1);

  // A strict schedule (modelFallback: false) still waits on its exact model across restart.
  accounts.base[1] = { ...accounts.base[1], usage: room(80, 60) };
  const strict = h.runner.create({ text: 'Strict', origin: 'schedule', poolId: 'mix', provider: 'opencode', model: id, modelFallback: false }).thread;
  open.last.init();
  accounts.base[1] = { ...accounts.base[1], usage: room(0, 60, true) };
  limit(open.last);
  await tick();
  assert.equal(h.runner.get(strict.id).accountId, 'open');
  assert.equal(h.runner.get(strict.id).waitingForRoom?.accountId, 'open');
  assert.equal(codex.sessions.length, 1);
  h.runner.flush();
  const restarted = h.restart();
  restarted.clock.advance(62 * MIN);
  await tick();
  assert.equal(restarted.runner.get(strict.id).accountId, 'open');
  assert.ok(restarted.runner.get(strict.id).waitingForRoom);
  accounts.base[1] = { ...accounts.base[1], usage: room(90) };
  restarted.runner.accountsChanged();
  restarted.clock.advance(31 * MIN);
  await tick();
  assert.equal(restarted.runner.get(strict.id).waitingForRoom, undefined);
  assert.equal(restarted.runner.get(strict.id).accountId, 'open');
  assert.equal(open.last.opts.model, id);
  assert.equal(codex.sessions.length, 1);
});

test('a refused Claude login skips logins missing its explicit model', async () => {
  const wanted = modelChoice('claude-special');
  const h = poolHarness({ accounts: [
    listedLogin('initial', 'claude', [wanted]),
    listedLogin('unsupported', 'claude', [modelChoice('sonnet')], 80),
    listedLogin('matching', 'claude', [wanted], 40),
  ] });
  const { thread } = h.runner.create({ text: 'Start', model: wanted.id });
  h.adapter.last.init();
  h.adapter.last.result('failed', undefined, 'Sign in required', { errorKind: 'auth' });
  await tick();
  assert.equal(h.runner.get(thread.id).accountId, 'matching');
  assert.equal(h.adapter.last.opts.model, wanted.id);
});

for (const action of ['send', 'limit', 'auth'] as const) {
  for (const selection of ['create', 'update'] as const) {
    test(`an Opus choice made at ${selection} before catalogs load still moves after ${action}`, async () => {
      const h = poolHarness({ accounts: [
        listedLogin('initial', 'claude'),
        listedLogin('resolved-only', 'claude', undefined, 80),
        listedLogin('matching', 'claude', undefined, 40),
      ] });
      const thread = h.runner.create({ text: 'Start', ...(selection === 'create' ? { model: 'opus' } : {}) }).thread;
      h.adapter.last.init();
      if (selection === 'update') h.runner.update({ threadId: thread.id, model: 'opus' });
      const opus = modelChoice('opus', 'claude-opus-4-6');
      h.runner.learnAccount('initial', { models: [opus] });
      h.runner.learnAccount('resolved-only', { models: [modelChoice('other-picker-id', 'opus')] });
      h.runner.learnAccount('matching', { models: [opus] });
      if (action === 'send') {
        h.adapter.last.result();
        h.setUsage('initial', room(0));
        h.runner.send(thread.id, 'Next');
      } else if (action === 'limit') {
        limit(h.adapter.last);
      } else {
        h.adapter.last.result('failed', undefined, 'Sign in required', { errorKind: 'auth' });
      }
      await tick();
      assert.equal(h.runner.get(thread.id).accountId, 'matching');
      assert.equal(h.adapter.last.opts.model, 'opus');
    });
  }
}

test('choosing a model on an existing pool thread changes login, and clearing it restores default spillover', async () => {
  const wanted = modelChoice('gpt-special');
  const h = poolHarness({
    accounts: [
      listedLogin('general', 'codex', [modelChoice('gpt-general')]),
      listedLogin('special', 'codex', [wanted], 40),
    ],
  });
  const { thread } = h.runner.create({ text: 'Start' });
  h.codex.last.init();
  h.codex.last.result();
  await tick();
  const selected = h.runner.update({ threadId: thread.id, model: wanted.id }).thread;
  assert.equal(selected.accountId, 'special');
  assert.equal(selected.model, wanted.id);
  h.runner.update({ threadId: thread.id, model: null });
  h.setUsage('special', room(0));
  h.runner.send(thread.id, 'Next');
  await tick();
  assert.equal(h.runner.get(thread.id).accountId, 'general');
  assert.equal(h.codex.last.opts.model, undefined);
});

test('before a turn: a failed copy falls back to the handoff note; a login with room stays put', async () => {
  const h = poolHarness({ copy: false });
  h.setUsage('claude-main', room(40));
  h.setUsage('claude-3', room(90));
  const { thread } = h.runner.create({ text: 'x' });
  h.adapter.last.init();
  h.adapter.last.text('m1:0', 'Done.');
  h.adapter.last.result();
  // A login with less room than another but over the minimum keeps the thread.
  h.setUsage('claude-3', room(20));
  h.runner.send(thread.id, 'a');
  await tick();
  assert.equal(h.adapter.sessions.length, 1, 'same live CLI');
  h.adapter.last.result();
  h.setUsage('claude-3', room(0, 60, true));
  h.runner.send(thread.id, 'b');
  await tick();
  const s2 = h.adapter.last;
  assert.equal(s2.opts.account.id, 'claude-main');
  assert.equal(s2.opts.resume, false);
  assert.match(s2.sent[0].text, /^\[Threadbear handoff\] This conversation moved from the three@example\.com login to main@example\.com/);
  assert.match(notes(h, thread.id)[0], /three@example\.com hit its 5-hour limit, back at /);
});

test('a pinned thread never moves: at its limit it waits for its own login and carries on there', async () => {
  const h = poolHarness();
  h.setUsage('claude-main', room(90));
  const { thread } = h.runner.create({ text: 'x', accountId: 'claude-3' });
  assert.equal(thread.poolId, undefined);
  h.adapter.last.init();
  h.setUsage('claude-3', room(0, 60, true));
  limit(h.adapter.last);
  await tick();
  assert.equal(h.adapter.sessions.length, 1, 'no carry-on yet');
  const t = h.runner.get(thread.id);
  assert.deepEqual(checkSummary(t), []);
  assert.deepEqual(t.waitingForRoom, { until: new Date(START + 61 * MIN).toISOString(), accountId: 'claude-3' });
  assert.match(notes(h, thread.id).at(-1)!, /^three@example\.com hit its usage limit\. Carrying on at .* when three@example\.com is back\.$/);
  assert.deepEqual(h.records, [], 'not marked by the pool code');
  // Its login resets: it carries on there, never on claude-main.
  h.setUsage('claude-3', room(100, 360));
  h.clock.advance(62 * MIN);
  await tick();
  assert.equal(h.runner.get(thread.id).waitingForRoom, undefined);
  assert.equal(h.adapter.last.opts.account.id, 'claude-3');
  assert.equal(h.adapter.last.sent.at(-1)?.text, CARRY_ON_BACK);
  assert.equal(h.runner.get(thread.id).accountId, 'claude-3');
  assert.deepEqual(notes(h, thread.id).filter((t) => t.startsWith('Moved')), []);
});

test('a pinned wait whose login is still out waits again; a message from Alex ends it', async () => {
  const h = poolHarness();
  const { thread } = h.runner.create({ text: 'x', accountId: 'claude-3' });
  h.adapter.last.init();
  h.setUsage('claude-3', room(0, 30, true));
  limit(h.adapter.last);
  await tick();
  h.clock.advance(32 * MIN);
  await tick();
  assert.match(notes(h, thread.id).at(-1)!, /^three@example\.com is still at its limit\. Carrying on at /);
  assert.ok(h.runner.get(thread.id).waitingForRoom);
  assert.equal(h.adapter.sessions.length, 1);
  h.runner.send(thread.id, 'try now');
  await tick();
  assert.equal(h.runner.get(thread.id).waitingForRoom, undefined);
  assert.equal(h.adapter.last.sent.at(-1)?.text, 'try now');
});

test('carryOnAtReset: off ends the wait and stops the next one; on again waits while still stuck', async () => {
  const h = poolHarness();
  const { thread } = h.runner.create({ text: 'x', accountId: 'claude-3' });
  h.adapter.last.init();
  h.setUsage('claude-3', room(0, 60, true));
  limit(h.adapter.last);
  await tick();
  assert.ok(h.runner.get(thread.id).waitingForRoom);
  // Off: the wait ends, with a note, and the summary says so.
  const off = h.runner.update({ threadId: thread.id, carryOnAtReset: false }).thread;
  assert.deepEqual(checkSummary(off), []);
  assert.equal(off.carryOnAtReset, false);
  assert.equal(off.waitingForRoom, undefined);
  assert.match(notes(h, thread.id).at(-1)!, /^Won't carry on by itself\./);
  h.clock.advance(62 * MIN);
  await tick();
  assert.equal(h.adapter.sessions.length, 1, 'nothing at the reset');
  // On again while the last turn still stands at the limit: it waits.
  h.setUsage('claude-3', room(0, 120, true));
  const on = h.runner.update({ threadId: thread.id, carryOnAtReset: true }).thread;
  assert.equal(on.carryOnAtReset, undefined);
  assert.deepEqual(on.waitingForRoom, { until: new Date(START + 121 * MIN).toISOString(), accountId: 'claude-3' });
  // Off, then a turn that hits the limit doesn't wait at all.
  h.runner.update({ threadId: thread.id, carryOnAtReset: false });
  h.runner.send(thread.id, 'again');
  await tick();
  h.adapter.last.init();
  limit(h.adapter.last);
  await tick();
  assert.equal(h.runner.get(thread.id).waitingForRoom, undefined);
  // A pool thread with nothing left doesn't wait either.
  const p = h.runner.create({ text: 'y', poolId: 'claude' }).thread;
  h.runner.update({ threadId: p.id, carryOnAtReset: false });
  h.setUsage('claude-main', room(0, 60, true));
  h.adapter.last.init();
  limit(h.adapter.last);
  await tick();
  assert.equal(h.runner.get(p.id).waitingForRoom, undefined);
  // But it says so, with the same amber note a pinned one gets.
  assert.match(notes(h, p.id).find((n) => n.startsWith('Out of')) ?? notes(h, p.id).join('\n'), /^Out of .+: (back |stopped)[^\n]*\n.*It won't carry on by itself/);
});

test('a pinned thread that won\'t carry on says when it\'s back, though its reading showed room', async () => {
  const h = poolHarness();
  const { thread } = h.runner.create({ text: 'x', accountId: 'claude-3' });
  h.runner.update({ threadId: thread.id, carryOnAtReset: false });
  h.adapter.last.init();
  h.setUsage('claude-3', room(80, 300));
  h.adapter.last.result('failed', undefined, "You've hit your usage limit. Resets in 2h.", { errorKind: 'usageLimit' });
  await tick();
  assert.equal(h.runner.get(thread.id).waitingForRoom, undefined);
  const out = notes(h, thread.id).find((n) => n.startsWith('Out of'));
  assert.ok(out, notes(h, thread.id).join('\n'));
  assert.match(out!.split('\n')[0]!, /^Out of .+: back /);
  assert.match(out!, /send a message once it's back, or move it\./);
});

// ------------------------------------------------------- during a turn

test('a turn that hits the limit marks the login, moves and carries on; the carry-on hitting it too with nothing left waits', async () => {
  const h = poolHarness();
  h.setUsage('claude-main', room(80, 300));
  h.setUsage('claude-3', room(40, 120));
  const { thread } = h.runner.create({ text: 'Fix the tests' });
  assert.equal(thread.accountId, 'claude-main');
  const s = h.adapter.last;
  s.init();
  limit(s);
  await tick();
  // Marked blocked until its window resets, moved, and carried on.
  assert.equal(h.records.length, 1);
  assert.equal(h.records[0][0], 'claude-main');
  assert.equal(h.records[0][1].blocked, true);
  assert.equal(h.records[0][1].blockedUntil, START + 300 * MIN);
  const s2 = h.adapter.last;
  assert.notEqual(s2, s);
  assert.equal(s2.opts.account.id, 'claude-3');
  assert.equal(s2.opts.resume, true);
  assert.equal(s2.sent[0].text, CARRY_ON_MOVED);
  const carry = userMessages(h, thread.id).at(-1);
  assert.equal(carry.origin, 'runner');
  assert.match(notes(h, thread.id)[0], /^Out of room: now on three@example\.com\.\nmain@example\.com hit its 5-hour limit\. The pool carried on with three@example\.com\.\n/);
  // The new login fails the same way straight away: both are marked, so
  // no loop back to main, a wait.
  s2.init();
  limit(s2);
  await tick();
  assert.equal(h.adapter.sessions.length, 2, 'no third session');
  const t = h.runner.get(thread.id);
  assert.deepEqual(checkSummary(t), []);
  assert.equal(t.waitingForRoom?.accountId, 'claude-3', 'claude-3 is back first');
  assert.equal(t.waitingForRoom?.until, new Date(START + 121 * MIN).toISOString());
  assert.match(notes(h, thread.id).at(-1)!, /^Every login in Claude is out of room\. Carrying on at .* when three@example\.com is back\.$/);
  // At that time it looks again: claude-3 has reset, so it stays and carries on.
  h.setUsage('claude-3', room(100, 420));
  h.clock.advance(122 * MIN);
  await tick();
  assert.equal(h.runner.get(thread.id).waitingForRoom, undefined);
  assert.equal(h.adapter.last.sent.at(-1)?.text, CARRY_ON_BACK);
  assert.equal(h.adapter.last.opts.account.id, 'claude-3');
});

// The runner with a real UsageStore on its clock, the logins' usage read
// from it, for what the store makes of the runner's readings.
function storeHarness() {
  const dataDir = tmpDir();
  let store: UsageStore | undefined;
  const fake = new FakeAccounts();
  const listed = fake.list.bind(fake);
  fake.list = () =>
    listed().map((a) => {
      const usage = store?.usageFor(a);
      return usage ? { ...a, usage } : a;
    });
  const usage: UsageSink = {
    record: (id, r) => store!.record(id, r),
    blockedUntil: (id) => store!.blockedUntil(id),
    sharedSpendRetryAt: (id) => store!.sharedSpendRetryAt(id),
    spendLimitHeld: (id) => store!.spendLimitHeld(id),
  };
  const h = makeHarness(tmpDir(), {}, { accounts: fake, usage });
  store = new UsageStore({ limitsFile: path.join(dataDir, 'limits.json'), dataDir, clock: h.clock, log: nullLogger });
  return { h, store, fake, blocked: (id: string) => store.usageFor(fake.get(id)!)?.blocked };
}

test('the runner waits for the shared Claude retry time even when its own block ends sooner', async () => {
  const { h, store, fake } = storeHarness();
  const id = 'claude-3';
  const email = 'three@example.com';
  fake.base = fake.base.map((a) => a.id === id ? { ...a, email } : a);
  const { thread } = h.runner.create({ text: 'x', accountId: id });
  h.adapter.last.init();
  h.adapter.last.result('failed', undefined, "You've hit your individual spend limit", { errorKind: 'usageLimit' });
  await tick();
  assert.equal(h.runner.get(thread.id).waitingForRoom?.until, new Date(START + 31 * MIN).toISOString());
  const until = START + 240 * MIN;
  store.setShared([{ provider: 'claude', email, byOwnerKey: true, usage: {
    windows: [{ kind: 'weekly', title: 'Weekly', remainingPercent: 80, resetsAt: new Date(START + 1440 * MIN).toISOString() }],
    source: 'live', readAt: new Date(START).toISOString(), blocked: true, spendLimitUntil: new Date(until).toISOString(),
  } }]);
  h.runner.armRoomTimer();
  assert.equal(h.runner.get(thread.id).waitingForRoom?.until, new Date(until + MIN).toISOString());
  assert.equal(h.runner.dryUntil(id), until);
  // If the peer stops sharing, the original local check stands.
  const peer = fake.get(id)!.usage!;
  store.setShared([]);
  h.runner.armRoomTimer();
  assert.equal(h.runner.get(thread.id).waitingForRoom?.until, new Date(START + 31 * MIN).toISOString());
  store.setShared([{ provider: 'claude', email, byOwnerKey: true, usage: peer }]);
  h.runner.armRoomTimer();
  h.clock.advance(31 * MIN);
  await tick();
  assert.equal(h.runner.get(thread.id).waitingForRoom?.until, new Date(until + MIN).toISOString());
  assert.equal(h.runner.dryUntil(id), until);
  assert.equal(fake.get(id)?.usage?.blocked, true);
  h.clock.advance(209 * MIN);
  assert.equal(h.runner.dryUntil(id), undefined);
  assert.equal(fake.get(id)?.usage?.blocked, undefined);
  assert.equal(h.adapter.last.sent.length, 1);
  h.clock.advance(MIN);
  await tick();
  assert.equal(h.adapter.last.sent.at(-1)?.text, CARRY_ON_BACK);
});

for (const delayMs of [0, 240 * MIN + 10_000, 250 * MIN]) test(`a queued schedule revises its weekly estimate after a spend retry sync delayed by ${delayMs} ms`, async (t) => {
  const { h, store, fake } = storeHarness();
  const email = 'three@example.com';
  fake.base = [{ ...listedLogin('claude-3', 'claude', [modelChoice('opus')]), email }];
  const readAt = new Date(START).toISOString();
  const row = { provider: 'claude' as const, email, byOwnerKey: true };
  const usage = {
    windows: [{ kind: 'weekly' as const, title: 'Weekly', remainingPercent: 80, resetsAt: new Date(START + 1440 * MIN).toISOString() }],
    source: 'live' as const, readAt, blocked: true, notice: 'Individual spend limit reached',
  };
  store.setShared([{ ...row, usage }]);
  const { thread } = h.runner.create({ text: 'Weekly review', origin: 'schedule', poolId: 'claude', model: 'opus', modelFallback: true });
  assert.equal(h.runner.get(thread.id).waitingForRoom?.until, new Date(START + 1441 * MIN).toISOString());
  store.start();
  t.after(() => store.stop());
  store.onChange(() => h.runner.accountsChanged());
  h.clock.advance(delayMs);
  store.setShared([{ ...row, usage: { ...usage, spendLimitUntil: new Date(START + 240 * MIN).toISOString() } }]);
  if (delayMs < 241 * MIN) {
    assert.equal(h.runner.get(thread.id).waitingForRoom?.until, new Date(START + 241 * MIN).toISOString());
    h.clock.advance(241 * MIN - delayMs);
  }
  await tick();
  assert.equal(h.adapter.last.sent.at(-1)?.text, 'Weekly review');
});

test('the new retry time can change which login a pool waits for, but cannot override a longer local limit', () => {
  const { h, store, fake } = storeHarness();
  const email = 'three@example.com';
  const id = 'claude-3';
  fake.base = [
    { ...listedLogin(id, 'claude', [modelChoice('opus')]), email },
    { ...listedLogin('other', 'claude', [modelChoice('opus')]), usage: room(0, 600) },
  ];
  const row = { provider: 'claude' as const, email, byOwnerKey: true };
  const usage = room(80, 1440, true)!;
  store.setShared([{ ...row, usage }]);
  const { thread } = h.runner.create({ text: 'Review', origin: 'schedule', poolId: 'claude', model: 'opus', modelFallback: true });
  assert.equal(h.runner.get(thread.id).waitingForRoom?.accountId, 'other');
  store.setShared([{ ...row, usage: { ...usage, spendLimitUntil: new Date(START + 120 * MIN).toISOString() } }]);
  h.runner.armRoomTimer();
  assert.deepEqual(h.runner.get(thread.id).waitingForRoom, { accountId: id, until: new Date(START + 121 * MIN).toISOString() });
  store.record(id, { blocked: true, spendLimit: true, blockedUntil: START + 360 * MIN, windows: [] });
  h.runner.armRoomTimer();
  assert.equal(h.runner.get(thread.id).waitingForRoom?.until, new Date(START + 361 * MIN).toISOString());
});

test('Claude individual spend limit with a full week retries after the unknown wait', async () => {
  const { h, store, fake } = storeHarness();
  const id = 'claude-3';
  const week = { kind: 'weekly' as const, title: 'Weekly', remainingPercent: 100, resetsAt: new Date(START + 7 * 86400000).toISOString() };
  store.record(id, { windows: [week] });
  const { thread } = h.runner.create({ text: 'x', accountId: id });
  const session = h.adapter.last;
  session.init();
  session.result('failed', undefined, "You've hit your individual spend limit", { errorKind: 'usageLimit' });
  await tick();
  assert.equal(store.blockedUntil(id), START + 30 * MIN);
  assert.equal(h.runner.get(thread.id).waitingForRoom?.until, new Date(START + 31 * MIN).toISOString());
  assert.equal(store.usageFor(fake.get(id)!)?.notice, 'Individual spend limit reached');
  h.clock.advance(32 * MIN);
  await tick();
  assert.equal(store.usageFor(fake.get(id)!)?.notice, undefined);
  assert.equal(h.adapter.last.sent.at(-1)?.text, CARRY_ON_BACK);
  // Refused again on that try: the next wait is an hour, not another half.
  const again = h.clock.now();
  h.adapter.last.result('failed', undefined, "You've hit your individual spend limit", { errorKind: 'usageLimit' });
  await tick();
  assert.equal(store.blockedUntil(id), again + 60 * MIN);
  assert.equal(h.runner.get(thread.id).waitingForRoom?.until, new Date(again + 61 * MIN).toISOString());
  // A reset the refusal names stands, even 30 minutes after a longer wait.
  h.clock.advance(62 * MIN);
  await tick();
  const named = h.clock.now();
  h.adapter.last.result('failed', undefined, "You've hit your individual spend limit. Your limit resets in 30 minutes.", { errorKind: 'usageLimit' });
  await tick();
  assert.equal(store.blockedUntil(id), named + 30 * MIN);
});

// Codex's review of the spend-limit backoff, 10 Dec 2026: three ways the
// wait ended early or never started.
test("a Claude spend limit's wait holds through another session's allowed reading and a window resetting sooner", async () => {
  const { h, store, fake } = storeHarness();
  const id = 'claude-3';
  const week = { kind: 'weekly' as const, title: 'Weekly', remainingPercent: 100, resetsAt: new Date(START + 7 * 86400000).toISOString() };
  store.record(id, { windows: [week] });
  h.runner.create({ text: 'x', accountId: id });
  const refused = h.adapter.last;
  refused.init();
  h.runner.create({ text: 'y', accountId: id });
  const other = h.adapter.last;
  other.init();
  refused.result('failed', undefined, "You've hit your individual spend limit", { errorKind: 'usageLimit' });
  await tick();
  assert.equal(store.blockedUntil(id), START + 30 * MIN);
  // A background plan read can neither wake a waiting thread nor extend
  // its wait to a weekly reset, even when a second read shows more room.
  for (const remainingPercent of [0, 100]) {
    h.runner.recordReading(store, id, { windows: [{ ...week, remainingPercent }], blocked: remainingPercent === 0 });
    assert.equal(store.blockedUntil(id), START + 30 * MIN);
    assert.equal(h.runner.readBack.has(id), false);
    assert.equal(store.usageFor(fake.get(id)!)?.windows[0]?.remainingPercent, remainingPercent);
  }
  // The other session's reading is of the plan's windows, not the cap.
  other.out({ kind: 'limits', windows: [week], blocked: false });
  await tick();
  assert.equal(store.blockedUntil(id), START + 30 * MIN);
  assert.equal(store.usageFor(fake.get(id)!)?.notice, 'Individual spend limit reached');
  // Nor does a 5-hour window out for ten minutes cut it to those ten.
  other.out({ kind: 'limits', windows: [{ kind: 'five_hour', title: '5-hour', remainingPercent: 0, resetsAt: new Date(START + 10 * MIN).toISOString() }], blocked: true });
  await tick();
  assert.equal(store.blockedUntil(id), START + 30 * MIN);
  h.clock.advance(11 * MIN);
  assert.equal(store.usageFor(fake.get(id)!)?.notice, 'Individual spend limit reached');
});

test('a Claude spend limit takes the whole login out, even with the turn\'s model window at its limit', async () => {
  for (const pooled of [false, true]) {
    const accounts = [listedLogin('first', 'claude', [modelChoice('opus')]), listedLogin('second', 'claude', [modelChoice('opus')])];
    const h = poolHarness({ accounts, pools: [{ id: 'main', title: 'Main', accountIds: ['first', 'second'] }] });
    const { thread } = h.runner.create({ text: 'x', model: 'opus', ...(pooled ? { poolId: 'main', modelFallback: true, origin: 'schedule' as const } : { accountId: 'first' }) });
    const on = h.runner.get(thread.id).accountId;
    assert.equal(Boolean(h.runner.get(thread.id).poolId), pooled);
    const s = h.adapter.last;
    s.init();
    // Weekly Opus read as out since the turn started; the week has room.
    h.setUsage(on, opusLimit());
    s.result('failed', undefined, "You've hit your individual spend limit", { errorKind: 'usageLimit' });
    await tick();
    assert.equal(h.runner.dryUntil(on), START + 30 * MIN, pooled ? 'pool thread' : 'pinned thread');
    // A pool thread still moves on to the login with room.
    assert.equal(h.runner.get(thread.id).accountId, pooled ? 'second' : 'first');
  }
});

// F1 in spec/notes/login-pools.md: a rejection with no window stored a block
// with no end, markRanDry skipped a login already blocked, and a reading
// while it was dry wiped the end it had. A Claude login is never rechecked,
// so it stayed out for good.
test('a Claude block no window explains still ends: at the reset its CLI named, else 30 minutes on', async () => {
  const { h, store, fake, blocked } = storeHarness();
  const { thread } = h.runner.create({ text: 'Fix the tests' });
  const first = thread.accountId;
  const other = first === 'claude-main' ? 'claude-3' : 'claude-main';
  const s = h.adapter.last;
  s.init();
  // Rejected, no window it could read, but a reset named: it ends then.
  s.out({ kind: 'limits', windows: [], blocked: true, blockedUntil: START + 60 * MIN });
  limit(s);
  await tick();
  assert.equal(store.blockedUntil(first), START + 60 * MIN);
  // The turn running dry doesn't cut that to its own 30 minutes, here or
  // through a later reading while it's held out.
  assert.equal(h.runner.dryUntil(first), START + 60 * MIN);
  s.out({ kind: 'limits', windows: [], blocked: true });
  assert.equal(store.blockedUntil(first), START + 60 * MIN);
  // Moved, and the carry-on finds the other login out with no reset named:
  // the documented 30 minutes.
  const s2 = h.adapter.last;
  assert.equal(s2.opts.account.id, other);
  s2.init();
  s2.out({ kind: 'limits', windows: [], blocked: true });
  limit(s2);
  await tick();
  assert.equal(store.blockedUntil(other), START + 30 * MIN);
  // Another reading with no end while it's held out keeps that end.
  s2.out({ kind: 'limits', windows: [], blocked: true });
  assert.equal(store.blockedUntil(other), START + 30 * MIN);
  assert.equal(blocked(first), true);
  assert.equal(blocked(other), true);
  h.clock.advance(61 * MIN);
  await tick();
  assert.equal(blocked(first), undefined, 'back at the reset its CLI named');
  assert.equal(blocked(other), undefined, 'back 30 minutes on');
  // A block with no end from anywhere else: markRanDry gives it its own.
  store.record(first, { windows: [], blocked: true });
  assert.equal(store.blockedUntil(first), undefined);
  h.runner.markRanDry(fake.get(first)!);
  assert.equal(store.blockedUntil(first), h.clock.now() + 30 * MIN);
});

// The end markRanDry takes can be a reset days off, and Claude's login is
// never rechecked: its own CLI saying it's allowed again brings it back.
test('a Claude login held out until a named reset days off is back once its CLI says it is allowed', async () => {
  const { h, store, fake, blocked } = storeHarness();
  const first = 'claude-3';
  h.runner.create({ text: 'Fix the tests', accountId: first });
  const s = h.adapter.last;
  s.init();
  const days = START + 6 * 24 * 60 * MIN;
  s.out({ kind: 'limits', windows: [], blocked: true, blockedUntil: days });
  h.runner.markRanDry(fake.get(first)!);
  await tick();
  assert.equal(h.runner.dryUntil(first), days);
  s.out({ kind: 'limits', windows: [], blocked: false });
  assert.equal(h.runner.dryUntil(first), undefined);
  assert.equal(store.blockedUntil(first), undefined);
  assert.equal(blocked(first), undefined);
});

// A pinned thread's login isn't marked dry, so each reading sets its end: a
// later rejection naming no reset cut an end days off to 30 minutes.
test('a later rejection that names no reset keeps the end an earlier one named', () => {
  const { h, store } = storeHarness();
  h.runner.create({ text: 'x', accountId: 'claude-3' });
  const s = h.adapter.last;
  s.init();
  const days = START + 6 * 24 * 60 * MIN;
  s.out({ kind: 'limits', windows: [], blocked: true, blockedUntil: days });
  s.out({ kind: 'limits', windows: [], blocked: true });
  assert.equal(store.blockedUntil('claude-3'), days);
});

// A pinned thread never marks its login (markRanDry is the pool's), so a
// refusal that named no reset left it blocked with no end: each wait found
// it still out and waited again, for good.
test('a pinned thread whose login was refused with no reset named carries on there 30 minutes later', async () => {
  const { h, store, blocked } = storeHarness();
  const { thread } = h.runner.create({ text: 'x', accountId: 'claude-3' });
  assert.equal(thread.poolId, undefined);
  const s = h.adapter.last;
  s.init();
  s.out({ kind: 'limits', windows: [], blocked: true });
  limit(s);
  await tick();
  assert.equal(h.runner.get(thread.id).waitingForRoom?.accountId, 'claude-3');
  assert.equal(store.blockedUntil('claude-3'), START + 30 * MIN);
  h.clock.advance(32 * MIN);
  await tick();
  assert.equal(blocked('claude-3'), undefined);
  assert.equal(h.runner.get(thread.id).waitingForRoom, undefined, 'not waiting again');
  assert.equal(h.adapter.last.sent.at(-1)?.text, CARRY_ON_BACK);
  assert.equal(h.adapter.last.opts.account.id, 'claude-3');
});

test('a turn refused as signed out marks the login, moves the pool thread and carries on; a pinned thread stays put (14 Nov)', async () => {
  const h = poolHarness();
  h.setUsage('claude-main', room(80, 300));
  h.setUsage('claude-3', room(40, 120));
  const { thread } = h.runner.create({ text: 'Nightly retro' });
  assert.equal(thread.accountId, 'claude-main');
  const s = h.adapter.last;
  s.init();
  s.result('failed', undefined, 'Failed to authenticate: this login reached its time limit and cannot be renewed.', { errorKind: 'auth' });
  await tick();
  assert.deepEqual(h.signInLog, ['refused claude-main']);
  assert.equal(h.records.length, 0, 'not a usage limit');
  const s2 = h.adapter.last;
  assert.notEqual(s2, s);
  assert.equal(s2.opts.account.id, 'claude-3');
  assert.equal(s2.sent[0].text, CARRY_ON_SIGNED_OUT);
  assert.match(notes(h, thread.id)[0] ?? '', /^Moved to three@example\.com: main@example\.com is signed out\. Switched by the pool on .+\.$/);
  s2.init();
  s2.result();
  await tick();
  assert.deepEqual(h.signInLog, ['refused claude-main', 'worked claude-3']);
  // A new thread never starts on the signed-out login, room or not.
  h.setUsage('claude-main', room(100, 300));
  assert.equal(h.runner.create({ text: 'y' }).thread.accountId, 'claude-3');
  // Pinned to it: no move, the banner's sign-in is the way on.
  const pinned = h.runner.create({ text: 'z', accountId: 'claude-main' }).thread;
  const p = h.adapter.last;
  p.init();
  p.result('failed', undefined, 'Not logged in', { errorKind: 'auth' });
  await tick();
  assert.equal(h.adapter.last, p);
  assert.equal(h.runner.get(pinned.id).accountId, 'claude-main');
  assert.equal(h.runner.get(pinned.id).status, 'error');
});

test('a refused Codex login marks signedOut, moves its pool thread to another login, and stops cleanly if every login is signed out', async () => {
  const two: Account = { id: 'codex-2', provider: 'codex', title: 'codex-two@example.com', configDir: '/tmp/codex-two' };
  const pools: Pool[] = [{ id: 'codex', title: 'Codex', accountIds: ['codex-main', 'codex-2'] }];
  const h = poolHarness({ accounts: [...withCodex(), two], pools });
  h.setUsage('codex-main', room(80, 300));
  h.setUsage('codex-2', room(60, 300));
  const { thread } = h.runner.create({ text: 'x', poolId: 'codex' });
  const first = h.runner.get(thread.id).accountId;
  const second = first === 'codex-main' ? 'codex-2' : 'codex-main';
  const s1 = h.codex.last;
  s1.init();
  s1.result('failed', undefined, 'Your access token could not be refreshed because your refresh token was already used. Please log out and sign in again.', { errorKind: 'auth' });
  await tick();
  assert.deepEqual(h.signInLog, [`refused ${first}`]);
  const s2 = h.codex.last;
  assert.notEqual(s2, s1, 'moved to the other Codex login');
  assert.equal(s2.opts.account.id, second);
  assert.ok(s2.sent[0].text.endsWith(CARRY_ON_SIGNED_OUT));
  assert.equal(h.runner.get(thread.id).accountId, second);
  // If the second login is also signed out, it stops cleanly without bouncing back.
  s2.init();
  s2.result('failed', undefined, '401 Unauthorized', { errorKind: 'auth' });
  await tick();
  assert.deepEqual(h.signInLog, [`refused ${first}`, `refused ${second}`]);
  const notices = h.events(thread.id).filter((e) => e.type === 'error').map((e) => e.loginNotice);
  assert.deepEqual(notices, [first, second].map((id) => `Login unavailable on this runner. Sign in to Codex there to use ${id} again.`));
  assert.equal(h.codex.last, s2, 'no bounce loop when all logins are signed out');
  assert.equal(h.runner.get(thread.id).accountId, second);
  assert.equal(h.runner.get(thread.id).status, 'error');

  // Even without SignInState recording refusals, failover never bounces A -> B -> A.
  const hNoSignIn = poolHarness({ accounts: [...withCodex(), two], pools, recordRefusal: false });
  hNoSignIn.setUsage('codex-main', room(80, 300));
  hNoSignIn.setUsage('codex-2', room(60, 300));
  const { thread: t2 } = hNoSignIn.runner.create({ text: 'y', poolId: 'codex' });
  const a1 = hNoSignIn.codex.last;
  a1.init();
  a1.result('failed', undefined, 'Unauthorized', { errorKind: 'auth' });
  await tick();
  const a2 = hNoSignIn.codex.last;
  assert.notEqual(a2, a1);
  a2.init();
  a2.result('failed', undefined, 'Unauthorized', { errorKind: 'auth' });
  await tick();
  assert.equal(hNoSignIn.codex.last, a2, 'no bounce loop even when SignInState is not tracking refusals');
  assert.equal(hNoSignIn.runner.get(t2.id).status, 'error');

  // Local slash commands (/model) never talk to the CLI and must not clear a sign-in refusal.
  const pinned = h.runner.create({ text: 'z', accountId: first }).thread;
  const p = h.codex.last;
  p.init();
  p.result('failed', undefined, 'Unauthorized', { errorKind: 'auth' });
  await tick();
  const logBefore = h.signInLog.length;
  h.runner.send(pinned.id, '/model');
  await tick();
  assert.deepEqual(h.signInLog.slice(logBefore), [], 'local command must not call noteWorked');
});

test('Antigravity\'s Third-party quota banner puts its Claude and GPT quota out until the reset, moves the Claude thread and leaves Gemini running there', async () => {
  const agyModels = [modelChoice('gemini-4-neon', 'gemini-4-neon'), modelChoice('claude-opus-5-5', 'claude-opus-5-5')];
  const DAY = 24 * 60 * MIN;
  // What the ACP adapter makes of the banner (acp-adapter.test.ts).
  const said = 'antigravity-main is out of its Claude and GPT quota on Antigravity, so Antigravity stopped partway through (Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 77h19m34s).';
  // Logins whose usage comes from a real UsageStore, with room in both
  // groups, as antigravity-main's reading had when the turn started (21 Dec 2026).
  const harness = (ids: string[], gemini: number[]) => {
    const dir = tmpDir();
    const adapter = new FakeAdapter('antigravity');
    const bases = ids.map((id) => listedLogin(id, 'antigravity', agyModels));
    let store!: UsageStore;
    const fake = new FakeAccounts(bases);
    fake.list = () => bases.map((b) => ({ ...b, usage: store.usageFor(b) }));
    fake.get = (id) => fake.list().find((a) => a.id === id);
    const h = makeHarness(tmpDir(), { pools: [{ id: 'main', title: 'Main', accountIds: ids }] }, { accounts: fake, adapters: { antigravity: adapter } });
    store = new UsageStore({ limitsFile: path.join(dir, 'limits.json'), dataDir: dir, clock: h.clock, log: nullLogger });
    ids.forEach((id, i) => store.record(id, {
      windows: [
        { kind: 'five_hour', title: '5-hour', remainingPercent: gemini[i]!, resetsAt: new Date(START + 2 * 60 * MIN).toISOString() },
        { kind: 'weekly', title: 'Weekly', remainingPercent: gemini[i]!, resetsAt: new Date(START + 6 * DAY).toISOString() },
        { kind: 'weekly_model', title: 'Weekly Claude and GPT', remainingPercent: gemini[i]!, resetsAt: new Date(START + 6 * DAY).toISOString() },
        // Less room in the 5-hour than the weekly, so a reading with the
        // 5-hour back is more room in the group than when it ran out.
        { kind: 'other', title: '5-hour Claude and GPT', remainingPercent: gemini[i]! - 20 },
      ],
      blocked: false,
      aside: ['Weekly Claude and GPT', '5-hour Claude and GPT'],
    }));
    (h.runner as unknown as { usage: UsageStore }).usage = store;
    return { h, adapter, store, bases };
  };

  // Another login in the pool has Claude room: the thread moves there on its
  // own model and carries on.
  const { h, adapter, store, bases } = harness(['antigravity-main', 'antigravity-2'], [93, 50]);
  const { thread } = h.runner.create({ text: 'Write the intro script', poolId: 'main', model: 'claude-opus-5-5' });
  assert.equal(h.runner.get(thread.id).accountId, 'antigravity-main');
  adapter.last.init();
  adapter.last.result('failed', undefined, said, { errorKind: 'usageLimit' });
  await tick();
  const resetAt = h.clock.now() + (77 * 60 + 19) * MIN + 34_000;
  assert.equal(h.runner.groupDry.get('antigravity-main')?.get('claude_gpt')?.until, resetAt, 'Claude and GPT quota out until the reset the banner names');
  assert.equal(h.runner.groupDry.get('antigravity-main')?.has('gemini'), false);
  assert.equal(h.runner.ranDry.has('antigravity-main'), false, 'the login as a whole is not out');
  const usage = store.usageFor(bases[0]!);
  assert.equal(usage?.blocked, undefined);
  assert.deepEqual(usage?.windows.find((w) => w.title === 'Weekly Claude and GPT'), { kind: 'weekly_model', title: 'Weekly Claude and GPT', remainingPercent: 0, resetsAt: new Date(resetAt).toISOString() }, 'Usage shows the Claude and GPT quota out until then');
  assert.equal(usage?.windows.find((w) => w.title === 'Weekly')?.remainingPercent, 93, 'and Gemini\'s as it was');
  const moved = h.runner.get(thread.id);
  assert.equal(moved.accountId, 'antigravity-2', 'the Claude thread moves to a login with room');
  assert.equal(adapter.last.opts.model, 'claude-opus-5-5');
  assert.ok(adapter.last.sent[0].text.endsWith(CARRY_ON_MOVED), 'and carries on there');
  // One amber note says what ran out, written as the pool moved it (Mike's
  // design A, 21 Dec 2026), never "Moved to" or "Model changed".
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  assert.deepEqual(notes(h, thread.id).filter((n) => n.startsWith('Out of') || n.startsWith('Moved') || n.startsWith('Model changed')), [
    `Out of Claude: now on antigravity-2.\nYour Google login ran out of its Claude allowance (Google keeps it separate from Gemini's). The pool carried on with antigravity-2.\nLogin: antigravity-main → antigravity-2.\nClaude back: ${shortWhen(resetAt, zone)}.`,
  ]);
  // A Claude turn isn't sent to antigravity-main while its quota is out,
  // though it has the more room...
  const { thread: again } = h.runner.create({ text: 'Another Opus job', poolId: 'main', model: 'claude-opus-5-5' });
  assert.equal(again.accountId, 'antigravity-2');
  assert.equal(adapter.last.opts.model, 'claude-opus-5-5');
  // ...but a Gemini turn still runs there.
  const { thread: gem } = h.runner.create({ text: 'A Gemini job', poolId: 'main', model: 'gemini-4-neon' });
  assert.equal(gem.accountId, 'antigravity-main');
  assert.equal(adapter.last.opts.model, 'gemini-4-neon');
  // A reading with the 5-hour Claude window back and the weekly as stale as
  // before doesn't end the hold on the weekly.
  h.runner.recordReading(store, 'antigravity-main', {
    windows: [
      { kind: 'five_hour', title: '5-hour', remainingPercent: 93, resetsAt: new Date(START + 2 * 60 * MIN).toISOString() },
      { kind: 'weekly', title: 'Weekly', remainingPercent: 93, resetsAt: new Date(START + 6 * DAY).toISOString() },
      { kind: 'weekly_model', title: 'Weekly Claude and GPT', remainingPercent: 93, resetsAt: new Date(START + 6 * DAY).toISOString() },
      { kind: 'other', title: '5-hour Claude and GPT', remainingPercent: 100 },
    ],
    full: true,
    blocked: false,
    aside: ['Weekly Claude and GPT', '5-hour Claude and GPT'],
  });
  assert.equal(h.runner.groupDry.get('antigravity-main')?.get('claude_gpt')?.until, resetAt);
  assert.equal(h.runner.create({ text: 'A third Opus job', poolId: 'main', model: 'claude-opus-5-5' }).thread.accountId, 'antigravity-2');
  // Nor does the 5-hour running out and coming back again.
  const claudeReading = (fiveHour: number) => ({
    windows: [
      { kind: 'five_hour' as const, title: '5-hour', remainingPercent: 93, resetsAt: new Date(START + 2 * 60 * MIN).toISOString() },
      { kind: 'weekly' as const, title: 'Weekly', remainingPercent: 93, resetsAt: new Date(START + 6 * DAY).toISOString() },
      { kind: 'weekly_model' as const, title: 'Weekly Claude and GPT', remainingPercent: 93, resetsAt: new Date(START + 6 * DAY).toISOString() },
      { kind: 'other' as const, title: '5-hour Claude and GPT', remainingPercent: fiveHour },
    ],
    full: true,
    blocked: false,
    aside: ['Weekly Claude and GPT', '5-hour Claude and GPT'],
  });
  h.runner.recordReading(store, 'antigravity-main', claudeReading(0));
  h.runner.recordReading(store, 'antigravity-main', claudeReading(100));
  assert.equal(h.runner.groupDry.get('antigravity-main')?.get('claude_gpt')?.until, resetAt);
  // Nor a reading without the weekly in it.
  const noWeekly = claudeReading(100);
  h.runner.recordReading(store, 'antigravity-main', { ...noWeekly, windows: noWeekly.windows.filter((w) => w.title !== 'Weekly Claude and GPT') });
  assert.equal(h.runner.groupDry.get('antigravity-main')?.get('claude_gpt')?.until, resetAt);

  // With no other login with Claude room, the pool's model fallback carries
  // on in Gemini on the same login (docs/protocol/settings.md, "Where it
  // moves"), never Claude there.
  const solo = harness(['antigravity-main'], [93]);
  const { thread: t2 } = solo.h.runner.create({ text: 'Write the intro script', poolId: 'main', model: 'claude-opus-5-5' });
  solo.adapter.last.init();
  solo.adapter.last.result('failed', undefined, said, { errorKind: 'usageLimit' });
  await tick();
  assert.equal(solo.h.runner.ranDry.has('antigravity-main'), false);
  assert.equal(solo.h.runner.get(t2.id).accountId, 'antigravity-main');
  assert.equal(solo.adapter.last.opts.model, 'gemini-4-neon');
  assert.ok(solo.adapter.last.sent[0].text.endsWith(CARRY_ON_MOVED));
  // Thread 92d74ade: the note named the raw id and blamed Gemini, and only
  // after Mike's next message. Now it's the switch's own, by display names.
  const soloReset = solo.h.clock.now() + (77 * 60 + 19) * MIN + 34_000;
  assert.deepEqual(notes(solo.h, t2.id).filter((n) => n.startsWith('Out of') || n.startsWith('Moved') || n.startsWith('Model changed')), [
    `Out of Claude: now on gemini-4-neon.\nYour Google login ran out of its Claude allowance (Google keeps it separate from Gemini's). The pool carried on with gemini-4-neon on the same login.\nModel: claude-opus-5-5 → gemini-4-neon.\nClaude back: ${shortWhen(soloReset, zone)}.`,
  ]);

  // The same words on a turn sent on a Gemini model hold the whole login
  // out, so it can't carry on in Gemini there into the same refusal.
  const odd = harness(['antigravity-main'], [93]);
  odd.h.runner.create({ text: 'A Gemini job', poolId: 'main', model: 'gemini-4-neon' });
  odd.adapter.last.init();
  odd.adapter.last.result('failed', undefined, said, { errorKind: 'usageLimit' });
  await tick();
  assert.equal(odd.h.runner.groupDry.has('antigravity-main'), false);
  assert.equal(odd.h.runner.ranDry.get('antigravity-main'), odd.h.clock.now() + (77 * 60 + 19) * MIN + 34_000);

  // The adapter's own words for it now (no banner in them) are read the same.
  const ownWords = 'antigravity-main is out of its Claude and GPT quota on Antigravity, so Antigravity stopped partway through (it resets in 77h19m34s).';

  // A message queued as the quota ran out: the move comes before its turn,
  // with the same amber note, never "Moved to".
  const q = harness(['antigravity-main', 'antigravity-2'], [93, 50]);
  const { thread: tq } = q.h.runner.create({ text: 'Write the intro script', poolId: 'main', model: 'claude-opus-5-5' });
  q.adapter.last.init();
  q.h.runner.send(tq.id, 'And the outro', [], { queue: true });
  q.adapter.last.result('failed', undefined, ownWords, { errorKind: 'usageLimit' });
  await tick();
  const qReset = q.h.clock.now() + (77 * 60 + 19) * MIN + 34_000;
  assert.equal(q.h.runner.groupDry.get('antigravity-main')?.get('claude_gpt')?.until, qReset);
  assert.equal(q.h.runner.get(tq.id).accountId, 'antigravity-2', 'its queued message runs on a login with room');
  assert.deepEqual(notes(q.h, tq.id).filter((n) => n.startsWith('Out of') || n.startsWith('Moved') || n.startsWith('Model changed')), [
    `Out of Claude: now on antigravity-2.\nYour Google login ran out of its Claude allowance (Google keeps it separate from Gemini's). The pool carried on with antigravity-2.\nLogin: antigravity-main → antigravity-2.\nClaude back: ${shortWhen(qReset, zone)}.`,
  ]);

  // The same with its model held to (a strict schedule): its login is off
  // the list for that model, which is still the limit's doing.
  const sq = harness(['antigravity-main', 'antigravity-2'], [93, 50]);
  const { thread: ts } = sq.h.runner.create({ text: 'Write the intro script', origin: 'schedule', poolId: 'main', model: 'claude-opus-5-5', modelFallback: false });
  sq.adapter.last.init();
  sq.h.runner.send(ts.id, 'And the outro', [], { queue: true });
  sq.adapter.last.result('failed', undefined, ownWords, { errorKind: 'usageLimit' });
  await tick();
  assert.equal(sq.h.runner.get(ts.id).accountId, 'antigravity-2');
  const strictNotes = notes(sq.h, ts.id).filter((n) => n.startsWith('Out of') || n.startsWith('Moved'));
  assert.equal(strictNotes.length, 1, strictNotes.join('\n---\n'));
  assert.match(strictNotes[0]!, /^Out of Claude: now on antigravity-2\./);

  // Pinned, with Carry on by itself off: no move and no wait, but the same
  // amber note, saying when it's back (the phones and the website had only
  // the banner before, as the reply).
  const pin = harness(['antigravity-main'], [93]);
  const { thread: tp } = pin.h.runner.create({ text: 'Write the intro script', accountId: 'antigravity-main', model: 'claude-opus-5-5' });
  pin.h.runner.update({ threadId: tp.id, carryOnAtReset: false });
  pin.adapter.last.init();
  pin.adapter.last.result('failed', undefined, ownWords, { errorKind: 'usageLimit' });
  await tick();
  const pReset = pin.h.clock.now() + (77 * 60 + 19) * MIN + 34_000;
  assert.equal(pin.h.runner.get(tp.id).waitingForRoom, undefined);
  assert.equal(pin.h.runner.get(tp.id).accountId, 'antigravity-main');
  assert.deepEqual(notes(pin.h, tp.id).filter((n) => n.startsWith('Out of') || n.startsWith('Moved')), [
    `Out of Claude: back ${resetTime(new Date(pReset).toISOString(), pin.h.clock.now())}.\nYour Google login ran out of its Claude allowance (Google keeps it separate from Gemini's). It won't carry on by itself: send a message once it's back, or move it.\nModel: claude-opus-5-5.\nClaude back: ${shortWhen(pReset, zone)}.`,
  ]);
  const card = noteCard(notes(pin.h, tp.id).find((n) => n.startsWith('Out of'))!);
  assert.equal(card.kind, 'model');
  assert.equal(card.warning, true);
  assert.deepEqual(card.facts?.map((f) => f.label), ['Model', 'Claude back']);
});

// Mike, 22 Dec 2026: "When my Google login runs out of Claude, move Opus
// threads to a Claude login instead of switching them to Gemini".
test('a thread on Claude through a Google login keeps its model on a Claude login when Google\'s Claude quota runs out, and only then goes to Gemini', async () => {
  const DAY = 24 * 60 * MIN;
  const said = 'antigravity-main is out of its Claude and GPT quota on Antigravity, so Antigravity stopped partway through (Third-party quota reached. Resets in 77h19m34s).';
  const titled = (id: string, model: string, title: string): ModelChoice => ({ id, model, title, effortLevels: ['low', 'medium', 'high', 'max'] });
  const google = [titled('gemini-4-neon', 'gemini-4-neon', 'Gemini Neon'), titled('claude-opus-5-5', 'claude-opus-5-5', 'Claude Opus 5.5')];
  const claudeModels = [titled('sonnet', 'claude-sonnet-5-5', 'Sonnet 5.5'), titled('opus', 'claude-opus-5-5', 'Opus 5.5')];
  const usage = (weekly: number, resetDays: number, more: NonNullable<Account['usage']>['windows'] = []): NonNullable<Account['usage']> => ({
    readAt: new Date(START).toISOString(), source: 'live',
    windows: [{ kind: 'weekly', title: 'Weekly', remainingPercent: weekly, resetsAt: new Date(START + resetDays * DAY).toISOString() }, ...more],
  });
  const googleLogin = (id: string, claudeLeft: number): Account => ({ ...listedLogin(id, 'antigravity', google), title: 'Gemini', defaultModel: 'gemini-4-neon',
    usage: usage(93, 6, [
      { kind: 'five_hour', title: '5-hour', remainingPercent: 93, resetsAt: new Date(START + 2 * 60 * MIN).toISOString() },
      { kind: 'weekly_model', title: 'Weekly Claude and GPT', remainingPercent: claudeLeft, resetsAt: new Date(START + 3 * DAY).toISOString() },
      { kind: 'other', title: '5-hour Claude and GPT', remainingPercent: 100 },
    ]) });
  const claudeLogin = (id: string, u: NonNullable<Account['usage']>, models = claudeModels): Account => ({ ...listedLogin(id, 'claude', models), usage: u });
  const setup = (accounts: Account[], accountIds = accounts.map((a) => a.id)) => {
    const agy = new FakeAdapter('antigravity');
    const claude = new FakeAdapter('claude');
    // Usage from a real UsageStore, so a limit a turn hits shows in the next look.
    const dir = tmpDir();
    let store!: UsageStore;
    const fake = new FakeAccounts(accounts);
    fake.list = () => accounts.map((b) => ({ ...b, usage: store.usageFor(b) }));
    fake.get = (id) => fake.list().find((x) => x.id === id);
    const h = makeHarness(tmpDir(), { pools: [{ id: 'main', title: 'Main', accountIds }] }, { accounts: fake, adapters: { antigravity: agy, claude } });
    store = new UsageStore({ limitsFile: path.join(dir, 'limits.json'), dataDir: dir, clock: h.clock, log: nullLogger });
    for (const x of accounts) store.record(x.id, { windows: x.usage!.windows, blocked: false, ...(x.provider === 'antigravity' ? { aside: ['Weekly Claude and GPT', '5-hour Claude and GPT'] } : {}) });
    (h.runner as unknown as { usage: UsageStore }).usage = store;
    // What a thread new to Claude would get: not what this one was on.
    h.cfg.defaults.models = { claude: 'sonnet' };
    return { h, agy, claude };
  };
  const start = (o: ReturnType<typeof setup>, more: Partial<Parameters<typeof o.h.runner.create>[0]> = {}) =>
    o.h.runner.create({ text: 'Write the intro script', poolId: 'main', provider: 'antigravity', model: 'claude-opus-5-5', effort: 'max', ...more }).thread;
  const runOut = async (o: ReturnType<typeof setup>) => {
    o.agy.last.init();
    o.agy.last.result('failed', undefined, said, { errorKind: 'usageLimit' });
    await tick();
  };
  const outNotes = (o: ReturnType<typeof setup>, id: string) => notes(o.h, id).filter((n) => /^(?:Out of|Moved|Model changed)/.test(n));

  // At the limit: the Claude login the pool would pick (soonest weekly
  // reset with room), on Opus at the thread's own effort.
  const a = setup([claudeLogin('claude-4', usage(0, 1)), googleLogin('antigravity-main', 60), claudeLogin('claude-1', usage(54, 5)), claudeLogin('claude-3', usage(74, 2))]);
  const t1 = start(a);
  assert.equal(t1.accountId, 'antigravity-main');
  await runOut(a);
  const moved = a.h.runner.get(t1.id);
  assert.deepEqual([moved.accountId, moved.provider, moved.model, moved.effort], ['claude-3', 'claude', 'opus', 'max']);
  assert.equal(a.claude.last.opts.model, 'opus');
  assert.ok(a.claude.last.sent[0].text.endsWith(CARRY_ON_MOVED), 'and carries on there');
  const resetAt = a.h.clock.now() + (77 * 60 + 19) * MIN + 34_000;
  assert.deepEqual(outNotes(a, t1.id), [
    `Out of Claude on Google: now on claude-3.\nYour Google login ran out of its Claude allowance (Google keeps it separate from Gemini's). The pool carried on with Opus 5.5 on claude-3, with a summary of the thread so far.\nLogin: Gemini (Claude Opus 5.5) → claude-3 (Opus 5.5).\nClaude on Google back: ${shortWhen(resetAt, Intl.DateTimeFormat().resolvedOptions().timeZone)}.`,
  ]);

  // A message queued as the limit hit: the next turn's own check moves it.
  const q = setup([googleLogin('antigravity-main', 60), claudeLogin('claude-3', usage(74, 2))]);
  const tq = start(q);
  q.agy.last.init();
  q.h.runner.send(tq.id, 'And a title', [], { queue: true });
  q.agy.last.result('failed', undefined, said, { errorKind: 'usageLimit' });
  await tick();
  assert.deepEqual([q.h.runner.get(tq.id).accountId, q.h.runner.get(tq.id).model], ['claude-3', 'opus']);
  assert.match(outNotes(q, tq.id)[0]!, /^Out of Claude on Google: now on claude-3\./);

  // Its reading says the quota is out already: the first turn starts there.
  const r = setup([googleLogin('antigravity-main', 0), claudeLogin('claude-3', usage(74, 2))]);
  const tr = start(r);
  assert.deepEqual([r.h.runner.get(tr.id).accountId, r.h.runner.get(tr.id).model], ['claude-3', 'opus']);
  assert.equal(r.agy.sessions.length, 0);
  assert.ok(notes(r.h, tr.id).includes("Your Google login can't run Claude right now, so this thread runs on claude-3."));
  // The same when only the pool and the model are named (the phones).
  const bare = r.h.runner.get(start(r, { provider: undefined }).id);
  assert.deepEqual([bare.accountId, bare.model], ['claude-3', 'opus']);
  // A strict schedule waits for its own login, as before.
  assert.equal(start(r, { origin: 'schedule', modelFallback: false }).provider, 'antigravity');
  // A Gemini thread there stays put.
  assert.equal(start(r, { model: 'gemini-4-neon' }).accountId, 'antigravity-main');

  // Another Google login with Claude left comes before a Claude login.
  const two = setup([googleLogin('antigravity-main', 60), googleLogin('antigravity-2', 0), claudeLogin('claude-3', usage(74, 2))]);
  const t2 = start(two);
  await runOut(two);
  assert.equal(two.h.runner.get(t2.id).accountId, 'claude-3', 'not the Google login whose Claude is out too');
  const spare = setup([googleLogin('antigravity-main', 60), googleLogin('antigravity-2', 50), claudeLogin('claude-3', usage(74, 2))]);
  const t3 = start(spare);
  const first = t3.accountId;
  await runOut(spare);
  assert.equal(spare.h.runner.get(t3.id).provider, 'antigravity');
  assert.notEqual(spare.h.runner.get(t3.id).accountId, first);

  // Also for a queued message on a thread whose model was the runner's
  // default, not picked: Opus on the spare, not Gemini where it is.
  const spareQ = setup([googleLogin('antigravity-main', 60), googleLogin('antigravity-2', 50), claudeLogin('claude-3', usage(74, 2))]);
  const t8 = start(spareQ);
  const from = t8.accountId;
  delete spareQ.h.runner.threads.get(t8.id)!.rec.explicitModel;
  spareQ.agy.last.init();
  spareQ.h.runner.send(t8.id, 'And a title', [], { queue: true });
  spareQ.agy.last.result('failed', undefined, said, { errorKind: 'usageLimit' });
  await tick();
  const onSpare = spareQ.h.runner.get(t8.id);
  assert.deepEqual([onSpare.provider, onSpare.accountId !== from, onSpare.model], ['antigravity', true, 'claude-opus-5-5']);

  // On its login's default (Opus), a spare Google login that defaults to
  // Gemini can't run it.
  const byDefault = setup([{ ...googleLogin('antigravity-main', 60), defaultModel: 'claude-opus-5-5' }, googleLogin('antigravity-2', 60), claudeLogin('claude-3', usage(74, 2))]);
  const t5 = byDefault.h.runner.create({ text: 'Write the intro script', accountId: 'antigravity-main' }).thread;
  byDefault.h.runner.threads.get(t5.id)!.rec.poolId = 'main';
  assert.equal(byDefault.h.runner.get(t5.id).model, undefined);
  await runOut(byDefault);
  assert.deepEqual([byDefault.h.runner.get(t5.id).accountId, byDefault.h.runner.get(t5.id).model], ['claude-3', 'opus']);

  // A Claude login that no longer lists that version takes the family's own row.
  const newer = setup([googleLogin('antigravity-main', 60), claudeLogin('claude-3', usage(74, 2), [titled('opus', 'claude-opus-5-6', 'Opus 5.6')])]);
  const t4 = start(newer);
  await runOut(newer);
  assert.equal(newer.h.runner.get(t4.id).model, 'opus');
  // Listed only with its long context: that row.
  const long = setup([googleLogin('antigravity-main', 60), claudeLogin('claude-3', usage(74, 2), [titled('sonnet', 'claude-sonnet-5-5', 'Sonnet 5.5'), titled('claude-opus-5-6[1m]', 'claude-opus-5-6[1m]', 'Opus 5.6 (1M)')])]);
  const t6 = start(long);
  await runOut(long);
  assert.equal(long.h.runner.get(t6.id).model, 'claude-opus-5-6[1m]');
  // Google has no Gemini left either and Opus is out on the Claude login:
  // another Claude model there, and the note still says whose Claude ran out.
  const noOpus = usage(74, 2, [{ kind: 'weekly_model', title: 'Weekly Opus', remainingPercent: 0, resetsAt: new Date(START + 2 * DAY).toISOString() }]);
  const dryGoogle = googleLogin('antigravity-main', 60);
  dryGoogle.usage!.windows = dryGoogle.usage!.windows.map((w) => (w.title === 'Weekly' ? { ...w, remainingPercent: 0 } : w));
  const other = setup([dryGoogle, claudeLogin('claude-3', noOpus)]);
  const t7 = start(other);
  await runOut(other);
  assert.deepEqual([other.h.runner.get(t7.id).accountId, other.h.runner.get(t7.id).model], ['claude-3', 'sonnet']);
  assert.match(outNotes(other, t7.id)[0]!, /^Out of Claude on Google: now on claude-3\./);

  // No Claude login can run Opus (no room, its Weekly Opus out, signed out,
  // or not in this pool): Gemini on the same login, as before.
  const opusOut = usage(74, 2, [{ kind: 'weekly_model', title: 'Weekly Opus', remainingPercent: 0, resetsAt: new Date(START + 2 * DAY).toISOString() }]);
  const cases: [string, Account, string[]?][] = [
    ['no room', claudeLogin('claude-3', usage(0, 2))],
    ['Weekly Opus out', claudeLogin('claude-3', opusOut)],
    ['signed out', { ...claudeLogin('claude-3', usage(74, 2)), signedOut: true }],
    ['outside the pool', claudeLogin('claude-2', usage(74, 2)), ['antigravity-main']],
  ];
  for (const [why, login, ids] of cases) {
    const g = setup([googleLogin('antigravity-main', 60), login], ids);
    const t = start(g);
    await runOut(g);
    const now = g.h.runner.get(t.id);
    // No model of its own: the login's default, Gemini Neon.
    assert.deepEqual([now.accountId, now.model ?? 'gemini-4-neon'], ['antigravity-main', 'gemini-4-neon'], why);
    assert.match(outNotes(g, t.id)[0]!, /^Out of Claude: now on Gemini Neon\./, why);
  }
});

test('Antigravity usageLimit with relative reset time blocks for that duration and fails over in the pool', async () => {
  const agy: Account = { id: 'antigravity-main', provider: 'antigravity', title: 'Gemini', configDir: '/tmp/agy' };
  const claudeAdapter = new FakeAdapter('claude');
  const codexAdapter = new FakeAdapter('codex');
  const agyAdapter = new FakeAdapter('antigravity');
  const pools: Pool[] = [{ id: 'main', title: 'Main', accountIds: ['antigravity-main', 'claude-main'] }];
  const h = poolHarness({ accounts: [agy, ...withCodex()], pools, adapters: { claude: claudeAdapter, codex: codexAdapter, antigravity: agyAdapter } });
  const { thread } = h.runner.create({ text: 'nightly retro', poolId: 'main', provider: 'antigravity' });
  assert.equal(thread.accountId, 'antigravity-main');
  const s1 = agyAdapter.last;
  s1.init();
  const limitMsg = 'antigravity-main is out of Gemini usage, so Gemini stopped before doing anything (Usage Limit Reached: You have reached your current quota for this period. Your limit will reset in 2 days, 17 hours).';
  s1.result('failed', undefined, limitMsg, { errorKind: 'usageLimit' });
  await tick();
  const expectedUntil = h.clock.now() + (2 * 24 + 17) * 3600_000;
  assert.equal(h.runner.ranDry.get('antigravity-main'), expectedUntil);
  assert.equal(h.runner.get(thread.id).accountId, 'claude-main');
  assert.ok(claudeAdapter.last.sent[0].text.endsWith(CARRY_ON_MOVED));

  // Pinned Antigravity thread also honors the message's reset duration for waitingForRoom
  // even with no prior ranDry or usage windows.
  h.runner.ranDry.clear();
  const pinned = h.runner.create({ text: 'pinned retro', accountId: 'antigravity-main' }).thread;
  const p1 = agyAdapter.last;
  p1.init();
  p1.result('failed', undefined, limitMsg, { errorKind: 'usageLimit' });
  await tick();
  assert.equal(h.runner.get(pinned.id).waitingForRoom?.until, new Date(expectedUntil + MIN).toISOString());
});

test('a scheduled run moved off a signed-out login keeps its way back to the archive', async () => {
  const h = poolHarness();
  h.setUsage('claude-main', room(80, 300));
  h.setUsage('claude-3', room(40, 120));
  const { thread } = h.runner.create({ text: 'Check for a reply' });
  let s = h.adapter.last;
  s.init();
  s.result();
  await tick();
  h.runner.update({ threadId: thread.id, archived: true });
  h.runner.send(thread.id, 'Check for a reply', [], { origin: 'schedule', scheduleId: 'sch_1' });
  assert.equal(h.runner.get(thread.id).archivedAt, undefined, 'out for the run');
  s = h.adapter.last;
  s.init();
  s.result('failed', undefined, 'Not logged in', { errorKind: 'auth' });
  await tick();
  const s2 = h.adapter.last;
  assert.notEqual(s2, s);
  assert.equal(s2.opts.account.id, 'claude-3');
  s2.init();
  s2.out({ kind: 'event', event: { type: 'tool.call', itemId: 'e1', name: 'mcp__threadbear__end_turn', kind: 'mcp', title: 'end_turn', input: { needs: 'nothing' } } });
  s2.text('m1', 'Nothing new.');
  s2.result();
  await tick();
  assert.ok(h.runner.get(thread.id).archivedAt, 'the carried-on run found nothing, so back it goes');
});

test("a nested thread moved off a signed-out login doesn't hand its starter the held reports early", async () => {
  const h = poolHarness({ experiments: { nestedThreads: true } });
  h.setUsage('claude-main', room(80, 300));
  h.setUsage('claude-3', room(40, 120));
  const parent = h.runner.create({ text: 'Port the app', accountId: 'claude-3' }).thread.id;
  h.adapter.last.init();
  h.adapter.last.result();
  await tick();
  const started = { kind: 'thread' as const, label: 'Agent', threadId: parent };
  const a = h.runner.create({ text: 'Build the pane', startedBy: started }).thread.id;
  const sa = h.adapter.last;
  sa.init();
  const b = h.runner.create({ text: 'Wire sign-in', accountId: 'claude-3', startedBy: started }).thread.id;
  h.adapter.last.init();
  const before = userMessages(h, parent).length;
  assert.equal(h.runner.send(parent, `[Sent by the agent in the thread "${h.runner.get(b).title}" (${b.slice(0, 8)})]\n\nHalfway there.`).held, true);
  assert.equal(h.runner.get(a).accountId, 'claude-main');
  sa.result('failed', undefined, 'Not logged in', { errorKind: 'auth' });
  await tick();
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(h.adapter.last.opts.account.id, 'claude-3', 'a carried on on the other login');
  assert.equal(userMessages(h, parent).length, before, 'still held: a is still working');
});

test('a schedule pinned to a signed-out login runs on a pool holding it, and says so (16 Nov)', () => {
  const two: Account = { id: 'claude-2', provider: 'claude', title: 'work@example.com', configDir: '/tmp/two' };
  const pools: Pool[] = [
    { id: 'claude', title: 'Claude', accountIds: ['claude-main', 'claude-3'] },
    { id: 'work', title: 'Work', accountIds: ['claude-2'] },
  ];
  const h = poolHarness({ accounts: [...withCodex(), two], pools });
  h.setUsage('claude-main', room(80));
  h.setUsage('claude-3', room(60));
  h.fake.base = h.fake.base.map((a) => (a.id === 'claude-main' || a.id === 'claude-2' ? { ...a, signedOut: true } : a));
  const { thread } = h.runner.create({ text: 'Nightly retro', accountId: 'claude-main', model: 'opus', origin: 'schedule', scheduleId: 's1' });
  assert.equal(thread.accountId, 'claude-3');
  assert.equal(thread.poolId, 'claude');
  assert.equal(h.adapter.last.opts.account.id, 'claude-3');
  const note = h.events(thread.id).find((e) => e.type === 'system.note' && e.login);
  assert.match(note?.text ?? '', /^Moved to three@example\.com: main@example\.com is signed out\. Switched by the pool on .+\.$/);
  // Alone in its pool (Convex work only): nowhere else to go, so it stays
  // pinned and its banner offers the sign-in.
  const alone = h.runner.create({ text: 'Daily brief', accountId: 'claude-2', origin: 'schedule', scheduleId: 's2' }).thread;
  assert.equal(alone.accountId, 'claude-2');
  assert.equal(alone.poolId, undefined);
  // Mike pinning a thread himself is his call: no stand-in.
  const mine = h.runner.create({ text: 'x', accountId: 'claude-main' }).thread;
  assert.equal(mine.accountId, 'claude-main');
  // Signed in: the schedule's own login, as pinned.
  h.fake.base = h.fake.base.map((a) => (a.id === 'claude-main' ? { ...a, signedOut: undefined } : a));
  assert.equal(h.runner.create({ text: 'y', accountId: 'claude-main', origin: 'schedule', scheduleId: 's1' }).thread.accountId, 'claude-main');
});

test('before a turn: a pool thread on a signed-out login moves first', async () => {
  const h = poolHarness();
  h.setUsage('claude-main', room(80));
  h.setUsage('claude-3', room(90));
  const { thread } = h.runner.create({ text: 'x' });
  assert.equal(thread.accountId, 'claude-3');
  const s = h.adapter.last;
  s.init();
  s.result();
  h.fake.base = h.fake.base.map((a) => (a.id === 'claude-3' ? { ...a, signedOut: true } : a));
  h.runner.send(thread.id, 'next');
  await tick();
  assert.equal(h.adapter.last.opts.account.id, 'claude-main');
  assert.match(notes(h, thread.id)[0] ?? '', /^Moved to main@example\.com: three@example\.com is signed out\. Switched by the pool on .+\.$/);
});

test('a carry-on that runs dry too moves on again while another login in the pool has room', async () => {
  const one: Account = { id: 'claude-1', provider: 'claude', title: 'one@example.com', configDir: '/tmp/one' };
  const pools: Pool[] = [{ id: 'claude', title: 'Claude', accountIds: ['claude-main', 'claude-3', 'claude-1'] }];
  const h = poolHarness({ accounts: [...withCodex(), one], pools });
  h.setUsage('claude-main', room(80, 300));
  h.setUsage('claude-3', room(60, 120));
  h.setUsage('claude-1', room(40, 200));
  const { thread } = h.runner.create({ text: 'x', poolId: 'claude' });
  const first = h.runner.get(thread.id).accountId;
  h.adapter.last.init();
  limit(h.adapter.last);
  await tick();
  const second = h.adapter.last;
  assert.notEqual(second.opts.account.id, first);
  second.init();
  limit(second);
  await tick();
  // Mike, 12 Nov: it should just carry on while the pool has a login with room.
  const third = h.adapter.last;
  assert.equal(h.adapter.sessions.length, 3);
  const used = new Set([first, second.opts.account.id, third.opts.account.id]);
  assert.equal(used.size, 3, 'each login once');
  assert.equal(third.sent[0].text, CARRY_ON_MOVED);
  assert.equal(h.runner.get(thread.id).waitingForRoom, undefined);
  // The last one dry too: now it waits.
  third.init();
  limit(third);
  await tick();
  assert.equal(h.adapter.sessions.length, 3, 'no fourth session');
  assert.ok(h.runner.get(thread.id).waitingForRoom);
});

test('a waiting pool thread carries on as soon as a login with room joins the pool, not at its wait time', async () => {
  // 12 Nov: a thread's turn hit its limit on a draining runner that had
  // started before a new login joined the pool, so it set a wait for 1 pm
  // though that login had 81% left, and the runner that took it over kept
  // the wait.
  const h = poolHarness();
  h.setUsage('claude-main', room(60, 200));
  h.setUsage('claude-3', room(0.2, 90));
  const { thread } = h.runner.create({ text: 'x', poolId: 'claude' });
  h.adapter.last.init();
  limit(h.adapter.last);
  await tick();
  assert.ok(h.runner.get(thread.id).waitingForRoom, 'nothing has room yet');
  assert.equal(h.adapter.sessions.length, 1);
  // A new login turns up with room, and is added to the pool.
  const four: Account = { id: 'claude-4', provider: 'claude', title: 'four@example.com', configDir: '/tmp/four', usage: room(81, 300) };
  h.fake.base = [...h.fake.base, four];
  h.runner.rescanAccounts();
  await h.runner.savePools([{ id: 'claude', title: 'Claude', accountIds: ['claude-main', 'claude-3', 'claude-4'] }, { id: 'codex', title: 'Codex', accountIds: ['codex-main'] }]);
  await tick();
  const t = h.runner.get(thread.id);
  assert.equal(t.waitingForRoom, undefined, 'the wait ended early');
  assert.equal(t.accountId, 'claude-4');
  assert.equal(h.adapter.last.opts.account.id, 'claude-4');
  assert.equal(h.adapter.last.sent.at(-1)?.text, CARRY_ON_MOVED);
});

test('a waiting pool thread carries on as soon as a usage reading shows a login has room again', async () => {
  const h = poolHarness();
  h.setUsage('claude-main', room(60, 200));
  h.setUsage('claude-3', room(0.2, 90));
  const { thread } = h.runner.create({ text: 'x', poolId: 'claude' });
  h.adapter.last.init();
  limit(h.adapter.last);
  await tick();
  assert.ok(h.runner.get(thread.id).waitingForRoom);
  // claude-3's 5-hour window reset early, as far as the wait's guess went.
  h.setUsage('claude-3', room(100, 400));
  h.runner.sendAccounts();
  await tick();
  assert.equal(h.runner.get(thread.id).waitingForRoom, undefined);
  assert.equal(h.adapter.last.opts.account.id, 'claude-3');
});

test("an early carry-on leaves the login the wait is for to the timer, with its minute's grace", async () => {
  const h = poolHarness();
  h.setUsage('claude-main', room(60, 200));
  h.setUsage('claude-3', room(0.2, 90));
  const { thread } = h.runner.create({ text: 'x', poolId: 'claude' });
  h.adapter.last.init();
  limit(h.adapter.last);
  await tick();
  assert.equal(h.runner.get(thread.id).waitingForRoom?.until, new Date(START + 91 * MIN).toISOString());
  // At claude-3's reset the usage store says it's full again, but the
  // provider can still refuse for a few seconds: not yet.
  h.clock.advance(90 * MIN);
  h.setUsage('claude-3', room(100, 390));
  h.runner.sendAccounts();
  await tick();
  assert.equal(h.adapter.sessions.length, 1, 'not at the reset itself');
  h.clock.advance(1 * MIN);
  await tick();
  assert.equal(h.adapter.sessions.length, 2);
  assert.equal(h.adapter.last.opts.account.id, 'claude-3');
});

test('a snoozed waiting thread keeps its wait when a login has room, and carries on when the wait comes due', async () => {
  const h = poolHarness();
  h.setUsage('claude-main', room(60, 200));
  h.setUsage('claude-3', room(0.2, 90));
  const { thread } = h.runner.create({ text: 'x', poolId: 'claude' });
  h.adapter.last.init();
  limit(h.adapter.last);
  await tick();
  const w = h.runner.get(thread.id).waitingForRoom;
  assert.ok(w);
  h.runner.update({ threadId: thread.id, snoozedUntil: new Date(START + 60 * MIN).toISOString() });
  h.setUsage('claude-3', room(100, 400));
  h.runner.sendAccounts();
  await tick();
  assert.deepEqual(h.runner.get(thread.id).waitingForRoom, w, 'kept while snoozed');
  assert.equal(h.adapter.sessions.length, 1);
  h.clock.advance(92 * MIN);
  await tick();
  assert.equal(h.runner.get(thread.id).waitingForRoom, undefined);
  assert.equal(h.adapter.last.opts.account.id, 'claude-3');
});

test("the limit box's Continue now on: a login named with carryOn pins the thread there and carries on at once", async () => {
  const h = poolHarness();
  h.setUsage('claude-main', room(60, 200));
  h.setUsage('claude-3', room(0.2, 90));
  const { thread } = h.runner.create({ text: 'x', poolId: 'claude' });
  h.adapter.last.init();
  limit(h.adapter.last);
  await tick();
  assert.ok(h.runner.get(thread.id).waitingForRoom);
  const one: Account = { id: 'claude-1', provider: 'claude', title: 'one@example.com', configDir: '/tmp/one', usage: room(70, 300) };
  h.fake.base = [...h.fake.base, one];
  h.runner.update({ threadId: thread.id, accountId: 'claude-1', carryOn: true });
  await tick();
  const t = h.runner.get(thread.id);
  assert.equal(t.poolId, undefined, 'pinned');
  assert.equal(t.waitingForRoom, undefined);
  assert.equal(h.adapter.last.opts.account.id, 'claude-1');
  assert.equal(h.adapter.last.sent.at(-1)?.text, CARRY_ON_MOVED);
  assert.equal(userMessages(h, thread.id).at(-1).origin, 'runner');
  // Once it's going, carryOn on another switch does nothing more.
  const sessions = h.adapter.sessions.length;
  h.runner.update({ threadId: thread.id, accountId: 'claude-main', carryOn: true });
  await tick();
  assert.equal(h.adapter.sessions.length, sessions);
});

test('the model menu after a limit: moving to Codex carries on at once, on the model picked (Ian, 13 Nov)', async () => {
  const h = poolHarness();
  h.setUsage('claude-main', room(0.2, 200));
  h.setUsage('claude-3', room(0.2, 90));
  const { thread } = h.runner.create({ text: 'x', poolId: 'claude' });
  h.adapter.last.init();
  h.adapter.last.text('m1:0', 'Half done.');
  limit(h.adapter.last);
  await tick();
  assert.ok(h.runner.get(thread.id).waitingForRoom, 'the whole Claude pool is out');
  // The Swift picker's two calls: pinned with the model, then into the pool.
  h.runner.update({ threadId: thread.id, accountId: 'codex-main', model: 'gpt-6-luna' });
  h.runner.update({ threadId: thread.id, poolId: 'codex' });
  await tick();
  const t = h.runner.get(thread.id);
  assert.equal(t.poolId, 'codex');
  assert.equal(t.waitingForRoom, undefined);
  assert.equal(h.codex.sessions.length, 1);
  assert.equal(h.codex.last.opts.model, 'gpt-6-luna');
  assert.match(h.codex.last.sent[0].text, /^\[Threadbear handoff\][\s\S]*Half done\.[\s\S]*Carry on from where you left off\.$/);
  assert.ok(!notes(h, thread.id).some((n) => /takes over from your next message/.test(n)), 'no "next message" note when it carries on now');
});

test('a move with nothing to carry on, or carrying on turned off, says the new model starts with the next message', async () => {
  const h = poolHarness();
  const { thread } = h.runner.create({ text: 'x', poolId: 'claude' });
  h.adapter.last.init();
  h.adapter.last.result();
  await tick();
  h.runner.update({ threadId: thread.id, poolId: 'codex' });
  await tick();
  assert.equal(h.codex.sessions.length, 0, 'nothing runs till Alex writes');
  assert.match(notes(h, thread.id).at(-1)!, /takes over from your next message\.$/);

  // At a limit with "Carry on by itself: No", the menu doesn't override it.
  h.setUsage('claude-main', room(0.2, 200));
  h.setUsage('claude-3', room(0.2, 90));
  const other = h.runner.create({ text: 'y', poolId: 'claude' }).thread;
  h.adapter.last.init();
  limit(h.adapter.last);
  await tick();
  h.runner.update({ threadId: other.id, carryOnAtReset: false });
  h.runner.update({ threadId: other.id, poolId: 'codex' });
  await tick();
  assert.equal(h.codex.sessions.length, 0);
  assert.match(notes(h, other.id).at(-1)!, /takes over from your next message\.$/);
});

test("an agent's move after a limit never starts a turn by itself: the thread may have more access than the agent", async () => {
  const h = poolHarness();
  h.setUsage('claude-main', room(0.2, 200));
  h.setUsage('claude-3', room(0.2, 90));
  const { thread } = h.runner.create({ text: 'x', poolId: 'claude' });
  h.adapter.last.init();
  limit(h.adapter.last);
  await tick();
  h.runner.update({ threadId: thread.id, poolId: 'codex', byAgent: true });
  await tick();
  assert.equal(h.codex.sessions.length, 0);
  assert.match(notes(h, thread.id).at(-1)!, /takes over from your next message\.$/);
});

test('a pool with both providers: a Codex model picked from the menu goes to its Codex login and carries on there', async () => {
  const pools: Pool[] = [{ id: 'claude', title: 'Claude', accountIds: ['claude-main'] }, { id: 'mixed', title: 'Mixed', accountIds: ['codex-main', 'claude-3'] }];
  const h = poolHarness({ pools });
  h.setUsage('claude-main', room(0.2, 200));
  h.setUsage('claude-3', room(80, 200));
  const { thread } = h.runner.create({ text: 'x', poolId: 'claude' });
  h.adapter.last.init();
  limit(h.adapter.last);
  await tick();
  // GPUI's one call: the pool and the model.
  h.runner.update({ threadId: thread.id, poolId: 'mixed', model: 'gpt-6-luna' });
  await tick();
  const t = h.runner.get(thread.id);
  assert.equal(t.accountId, 'codex-main');
  assert.equal(t.model, 'gpt-6-luna');
  assert.equal(h.codex.sessions.length, 1);
});

test('a turn the CLI starts after a limit stop ends it: a move later starts nothing', async () => {
  const h = poolHarness();
  h.setUsage('claude-main', room(0.2, 200));
  h.setUsage('claude-3', room(0.2, 90));
  const { thread } = h.runner.create({ text: 'x', poolId: 'claude' });
  const s = h.adapter.last;
  s.init();
  limit(s);
  await tick();
  // A background job finishes and the CLI answers it by itself.
  s.out({ kind: 'cliTurn', note: 'Background command "sleep 5" completed (exit code 0)' });
  s.result('completed', 0, undefined, { own: true });
  await tick();
  h.runner.update({ threadId: thread.id, poolId: 'codex' });
  await tick();
  assert.equal(h.codex.sessions.length, 0);
});

test("a mixed pool that already has the thread's Claude login: a Codex pick still moves it to Codex", async () => {
  const pools: Pool[] = [{ id: 'mixed', title: 'Mixed', accountIds: ['claude-3', 'codex-main'] }];
  const h = poolHarness({ pools });
  h.setUsage('claude-3', room(80, 200));
  const { thread } = h.runner.create({ text: 'x', model: 'claude-opus-5-5' });
  h.adapter.last.init();
  h.adapter.last.result();
  await tick();
  // GPUI's default row: no model, the column's provider.
  h.runner.update({ threadId: thread.id, poolId: 'mixed', model: null, provider: 'codex' });
  assert.equal(h.runner.get(thread.id).accountId, 'codex-main');
  assert.equal(h.runner.get(thread.id).provider, 'codex');
});

test('a turn the CLI starts after a limit stop also ends the wait for room: its timer starts nothing later', async () => {
  const h = poolHarness();
  h.setUsage('claude-main', room(0.2, 200));
  h.setUsage('claude-3', room(0.2, 90));
  const { thread } = h.runner.create({ text: 'x', poolId: 'claude' });
  const s = h.adapter.last;
  s.init();
  limit(s);
  await tick();
  assert.ok(h.runner.get(thread.id).waitingForRoom);
  s.out({ kind: 'cliTurn', note: 'Background command "sleep 5" completed (exit code 0)' });
  assert.equal(h.runner.get(thread.id).waitingForRoom, undefined);
  s.result('completed', 0, undefined, { own: true });
  await tick();
  const sent = s.sent.length;
  h.setUsage('claude-3', room(100, 400));
  h.clock.advance(300 * MIN);
  await tick();
  assert.equal(h.adapter.sessions.length, 1);
  assert.equal(s.sent.length, sent, 'no carry-on from the old wait');
});

test("the caller gate marks any agent's move, Full access's too, so it never carries on by itself", () => {
  const h = poolHarness();
  const full = h.runner.create({ text: 'x', permissionMode: 'full' }).thread;
  const ask = h.runner.create({ text: 'y', permissionMode: 'ask' }).thread;
  const gate = new CallerGate({ runner: h.runner });
  assert.equal(gate.check(full.id, 'threads.update', { threadId: ask.id, poolId: 'codex' }).byAgent, true);
  assert.equal(gate.check(ask.id, 'threads.update', { threadId: ask.id, poolId: 'codex' }).byAgent, true);
  assert.equal(gate.check(full.id, 'threads.update', { threadId: ask.id, title: 'z' }).byAgent, undefined);
});

// Daybreak 121 (13 Nov 2026): the full sync question's thread could set it
// whatever its mode, from words any same-mode thread could send it. Now no
// thread short of Full may; Mike's pick on its card sets it (full-sync-answer.test.ts).
test("no thread short of Full sets full sync, the question's own included", () => {
  const h = poolHarness();
  const asking = h.runner.create({ text: 'q', permissionMode: 'ask' }).thread;
  const auto = h.runner.create({ text: 'o', permissionMode: 'auto' }).thread;
  const gate = new CallerGate({ runner: h.runner });
  assert.throws(() => gate.check(asking.id, 'settings.update', { fullSync: true }));
  assert.throws(() => gate.check(auto.id, 'settings.update', { fullSync: true }));
  assert.throws(() => gate.check(asking.id, 'settings.update', { defaultCwd: '/' }));
});

test("an agent's move ends the thread's wait for room, so the old timer can't carry it on later either", async () => {
  const h = poolHarness();
  h.setUsage('claude-main', room(0.2, 200));
  h.setUsage('claude-3', room(0.2, 90));
  const { thread } = h.runner.create({ text: 'x', poolId: 'claude' });
  h.adapter.last.init();
  limit(h.adapter.last);
  await tick();
  assert.ok(h.runner.get(thread.id).waitingForRoom);
  h.runner.update({ threadId: thread.id, poolId: 'codex', byAgent: true });
  assert.equal(h.runner.get(thread.id).waitingForRoom, undefined);
  h.clock.advance(300 * MIN);
  await tick();
  assert.equal(h.codex.sessions.length, 0);
});

test('after a restart an early carry-on moves to the login with room, never back to the one that ran dry', async () => {
  const pools: Pool[] = [{ id: 'claude', title: 'Claude', accountIds: ['claude-main', 'claude-3', 'claude-1'] }, { id: 'codex', title: 'Codex', accountIds: ['codex-main'] }];
  const h = poolHarness({ pools });
  h.setUsage('claude-main', room(60, 200));
  h.setUsage('claude-3', room(0.2, 90));
  const { thread } = h.runner.create({ text: 'x', poolId: 'claude' });
  h.adapter.last.init();
  limit(h.adapter.last);
  await tick();
  assert.ok(h.runner.get(thread.id).waitingForRoom);
  // A new runner forgets what ran dry, and a reading from another of
  // main's sessions says it has room (a model's own limit, say).
  const h2 = h.restart();
  await tick();
  assert.equal(h2.adapter.sessions.length, 0, 'not back onto main');
  const one: Account = { id: 'claude-1', provider: 'claude', title: 'one@example.com', configDir: '/tmp/one', usage: room(81, 300) };
  h.fake.base = [...h.fake.base, one];
  h2.runner.sendAccounts();
  await tick();
  assert.equal(h2.adapter.sessions.length, 1);
  assert.equal(h2.adapter.last.opts.account.id, 'claude-1');
  assert.equal(h2.runner.get(thread.id).accountId, 'claude-1');
});

test('nothing in the pool has room: the thread waits, and the wait outlives a restart', async () => {
  const h = poolHarness();
  h.setUsage('claude-main', room(60, 200));
  h.setUsage('claude-3', room(0.2, 90));
  const { thread } = h.runner.create({ text: 'x' });
  h.adapter.last.init();
  limit(h.adapter.last);
  await tick();
  const w = h.runner.get(thread.id).waitingForRoom;
  assert.deepEqual(w, { until: new Date(START + 91 * MIN).toISOString(), accountId: 'claude-3' });
  assert.match(notes(h, thread.id).at(-1)!, /^Every login in Claude is out of room\. Carrying on at .* when three@example\.com is back\.$/);
  assert.equal(h.adapter.sessions.length, 1);
  // The UsageStore keeps the block across the restart; the fake stands in.
  h.setUsage('claude-main', room(60, 200, true));
  // A new runner on the same data dir (its clock starts at START again).
  const h2 = h.restart();
  assert.deepEqual(h2.runner.get(thread.id).waitingForRoom, w, 'kept in thread.json');
  h2.clock.advance(80 * MIN);
  await tick();
  assert.equal(h2.adapter.sessions.length, 0, 'not yet');
  // claude-3 resets; the new runner carries on by itself.
  h.fake.base = h.fake.base.map((a) => (a.id === 'claude-3' ? { ...a, usage: room(100) } : a));
  h2.clock.advance(12 * MIN);
  await tick();
  assert.equal(h2.adapter.sessions.length, 1);
  assert.equal(h2.adapter.last.opts.account.id, 'claude-3');
  assert.equal(h2.adapter.last.sent[0].text, CARRY_ON_MOVED);
  assert.equal(h2.runner.get(thread.id).waitingForRoom, undefined);
});

test('a wait that finds no room waits again; a message from Alex ends it and goes through the before-a-turn check', async () => {
  const h = poolHarness();
  h.setUsage('claude-main', room(0, 30, true));
  h.setUsage('claude-3', room(0.3));
  const { thread } = h.runner.create({ text: 'x', accountId: undefined });
  h.adapter.last.init();
  limit(h.adapter.last);
  await tick();
  // No reset time for claude-3, claude-main's block resets at 30 min.
  assert.equal(h.runner.get(thread.id).waitingForRoom?.accountId, 'claude-main');
  h.clock.advance(32 * MIN);
  await tick();
  // Still blocked (the reading says so, and it was marked).
  assert.match(notes(h, thread.id).at(-1)!, /^Still no room in Claude\. Carrying on at /);
  assert.ok(h.runner.get(thread.id).waitingForRoom);
  assert.equal(h.adapter.sessions.length, 1);
  // Alex sends something: the wait ends and the turn starts on the best there is.
  h.setUsage('claude-main', room(70));
  h.runner.send(thread.id, 'try now');
  await tick();
  assert.equal(h.runner.get(thread.id).waitingForRoom, undefined);
  assert.equal(h.adapter.last.opts.account.id, 'claude-main');
  assert.equal(h.adapter.last.sent.at(-1)?.text, 'try now');
});

test('spill: with no Claude login left, a mixed pool moves the thread to Codex as a handoff, and it stays there', async () => {
  const pools: Pool[] = [{ id: 'mixed', title: 'Mixed', accountIds: ['claude-3', 'codex-main'] }];
  const h = poolHarness({ pools });
  h.cfg.defaults.models = { codex: 'gpt-6-luna' };
  h.setUsage('claude-3', room(50, 60));
  h.cfg.defaults.model = 'claude-opus-5-5';
  const { thread } = h.runner.create({ text: 'x' });
  assert.equal(thread.poolId, 'mixed');
  assert.equal(thread.provider, 'claude');
  h.adapter.last.init();
  h.adapter.last.text('m1:0', 'Half done.');
  limit(h.adapter.last);
  await tick();
  const t = h.runner.get(thread.id);
  assert.equal(t.provider, 'codex');
  assert.equal(t.accountId, 'codex-main');
  assert.equal(t.model, 'gpt-6-luna', "the provider's default model");
  const cx = h.codex.last;
  assert.equal(cx.opts.resume, false);
  assert.match(cx.sent[0].text, /^\[Threadbear handoff\][\s\S]*Half done\.[\s\S]*Carry on from where you left off\.$/);
  assert.match(notes(h, thread.id)[0], /^Out of room: now on Codex · main@example\.com\.\nthree@example\.com hit its 5-hour limit\. The pool carried on with GPT-6-Luna on Codex · main@example\.com, with a summary of the thread so far\.\nLogin: three@example\.com \(claude-opus-5-5\) → Codex · main@example\.com \(GPT-6-Luna\)\.\nthree@example\.com back: .+\.$/);
  assert.equal(h.copies.length, 0, 'no transcript copy across providers');
  // Claude has room again later: the thread doesn't move back by itself.
  cx.init('019a-1', 'gpt-6-luna');
  cx.result();
  h.setUsage('claude-3', room(100));
  h.clock.advance(120 * MIN);
  h.runner.send(thread.id, 'more');
  await tick();
  assert.equal(h.runner.get(thread.id).provider, 'codex');
  // The idle CLI was released meanwhile; the next one resumes on Codex.
  assert.equal(h.codex.last.opts.account.id, 'codex-main');
  assert.equal(h.codex.last.opts.resume, true);
  assert.equal(h.adapter.sessions.length, 1, 'no Claude session since');
});

// ------------------------------------------------------- update and pools.*

test('threads.update poolId: null pins, a pool moves onto one of its logins, accountId pins, unknown is -32602', async () => {
  const h = poolHarness();
  const { thread } = h.runner.create({ text: 'x' });
  h.adapter.last.init();
  h.adapter.last.result();
  assert.equal(thread.poolId, 'claude');
  assert.equal(h.runner.update({ threadId: thread.id, poolId: null }).thread.poolId, undefined);
  // Into Codex's pool: its current login isn't there, so it moves now.
  const moved = h.runner.update({ threadId: thread.id, poolId: 'codex' }).thread;
  assert.equal(moved.poolId, 'codex');
  assert.equal(moved.accountId, 'codex-main');
  assert.equal(moved.provider, 'codex');
  // Back into Claude's: the Codex login isn't in it either.
  const back = h.runner.update({ threadId: thread.id, poolId: 'claude' }).thread;
  assert.equal(back.provider, 'claude');
  assert.equal(back.poolId, 'claude');
  // Already in it: stays where it is.
  const was = back.accountId;
  assert.equal(h.runner.update({ threadId: thread.id, poolId: 'claude' }).thread.accountId, was);
  const pinned = h.runner.update({ threadId: thread.id, accountId: 'claude-3' }).thread;
  assert.equal(pinned.poolId, undefined);
  assert.throws(() => h.runner.update({ threadId: thread.id, poolId: 'nope' }), (e: RpcError) => e.code === -32602);
});

test('pools.save replaces the list in runner.json, checks it, and tells clients; an empty list goes back to the built-in ones', async () => {
  const h = poolHarness();
  assert.equal(h.runner.listPools().pools[0].builtIn, true);
  const mine: Pool[] = [{ id: 'all', title: 'All', accountIds: ['claude-3', 'codex-main'], folders: ['~/dev'], builtIn: true }];
  const saved = (await h.runner.savePools(mine)).pools;
  assert.deepEqual(saved, [{ id: 'all', title: 'All', accountIds: ['claude-3', 'codex-main'], folders: ['~/dev'] }]);
  assert.deepEqual(readRunnerJson(h.home).pools, saved);
  assert.deepEqual(h.runner.listPools().pools, saved);
  assert.deepEqual(h.runner.hello().pools, saved);
  const told = h.notes.filter((n) => n.method === 'pools.updated');
  assert.equal(told.length, 1);
  assert.deepEqual((told[0] as any).params.pools, saved);
  await assert.rejects(() => h.runner.savePools([{ id: 'x', title: 'X', accountIds: ['claude-9'] }]), (e: RpcError) => e.code === -32602 && /claude-9/.test(e.message));
  await assert.rejects(() => h.runner.savePools([{ id: 'x', title: 'X', accountIds: [] }]), (e: RpcError) => e.code === -32602);
  await h.runner.savePools([]);
  assert.equal(readRunnerJson(h.home).pools, undefined);
  assert.equal(h.runner.listPools().pools[0].id, 'claude');
});

test('a new login changes the built-in pools and clients hear pools.updated', () => {
  const h = poolHarness({ accounts: [withCodex()[0]] });
  h.fake.base = withCodex();
  h.runner.rescanAccounts();
  const told = h.notes.filter((n) => n.method === 'pools.updated');
  assert.equal(told.length, 1);
  assert.deepEqual((told[0] as any).params.pools.map((p: Pool) => p.id), ['claude', 'codex']);
});

test('noted logins get a pool of their own and are never picked for another', () => {
  const accounts = [...withCodex(), { id: 'claude-2', provider: 'claude' as const, title: 'two@example.com', configDir: '/tmp/two', note: 'Work only' }];
  const h = poolHarness({ accounts });
  h.setUsage('claude-2', room(100));
  h.setUsage('claude-main', room(0, 60, true));
  h.setUsage('claude-3', room(0, 60, true));
  const pools = h.runner.listPools().pools;
  assert.deepEqual(pools.find((p) => p.id === 'work')?.accountIds, ['claude-2']);
  const t = h.runner.create({ text: 'x', poolId: 'claude' }).thread;
  assert.notEqual(t.accountId, 'claude-2');
});

test('unhinted new threads prefer a main provider while explicit backup providers stay selectable', () => {
  const h = poolHarness({ pools: [{ id: 'main', title: 'Main', accountIds: ['claude-main', 'codex-main'], backup: { 'claude-main': true } }] });
  assert.equal(h.runner.pickForNew({ poolId: 'main', cwd: '/x' })?.accountId, 'codex-main');
  assert.equal(h.runner.pickForNew({ poolId: 'main', cwd: '/x', provider: 'claude' })?.accountId, 'claude-main');
  h.setUsage('codex-main', room(0, 30, true));
  assert.equal(h.runner.pickForNew({ poolId: 'main', cwd: '/x' })?.accountId, 'claude-main');
});

test('a hidden Codex login needs to be shown again, not another sign-in', () => {
  const h = poolHarness({ accounts: [] });
  h.cfg.hiddenLogins = ['codex-main'];
  h.runner.ownName = 'Cloud';
  assert.throws(() => h.runner.create({ text: 'start', accountId: 'codex-main' }), /Login unavailable on Cloud. .*codex-main.*hidden/);
});

test('refused Codex credentials give remote readers safe guidance without the provider error', async () => {
  const h = poolHarness();
  h.runner.ownName = 'Cloud';
  const { thread } = h.runner.create({ text: 'turn', accountId: 'codex-main' });
  h.codex.last.init();
  h.codex.last.result('failed', undefined, 'refresh token expired, private detail', { errorKind: 'auth' });
  await tick();
  const error = h.events(thread.id).find((e) => e.type === 'error');
  assert.equal(error.loginNotice, 'Login unavailable on Cloud. Sign in to Codex there, then send your message again.');
  assert.deepEqual(h.signInLog, ['refused codex-main']);
});

test('a missing Codex login names the runner and lets the same thread retry after sign-in', async () => {
  const h = poolHarness();
  h.runner.ownName = 'Cloud';
  const { thread } = h.runner.create({ text: 'first', accountId: 'codex-main' });
  h.codex.last.init();
  h.codex.last.result();
  const accounts = h.fake.base;
  h.fake.base = accounts.filter((a) => a.id !== 'codex-main');
  h.runner.rescanAccounts();
  await tick();
  h.runner.send(thread.id, 'second', [], { origin: 'phone' });
  await tick();
  assert.equal(h.runner.get(thread.id).status, 'error');
  const errors = h.events(thread.id).filter((e) => e.type === 'error');
  assert.deepEqual(errors.map((e) => e.message), ['Login unavailable on Cloud. Sign in to Codex there, then send your message again.']);
  assert.equal(errors[0].loginNotice, errors[0].message);
  assert.equal(h.codex.sessions.length, 1);
  h.fake.base = accounts;
  h.runner.rescanAccounts();
  h.runner.send(thread.id, 'retry');
  await tick();
  assert.equal(h.codex.sessions.length, 2);
  h.codex.last.init();
  h.codex.last.result();
  assert.equal(h.runner.get(thread.id).status, 'idle');
});

test('a removed login releases its live CLI session and cannot run further turns', async () => {
  const h = poolHarness();
  const { thread } = h.runner.create({ text: 'first', accountId: 'claude-3' });
  const s = h.adapter.last;
  s.init();
  s.result();
  assert.equal(s.ended, false);
  // Shared login taken back and rescanned: idle session is released right away.
  h.fake.base = h.fake.base.filter((a) => a.id !== 'claude-3');
  h.runner.rescanAccounts();
  await tick();
  assert.equal(s.ended, true, 'idle CLI session released on rescan');
  // Next message fails cleanly instead of reusing the revoked session.
  h.runner.send(thread.id, 'second');
  await tick();
  assert.equal(s.sent.length, 1, 'old CLI never received the second turn');
  assert.equal(h.runner.get(thread.id).status, 'error');
});

test('deliver drops a live session whose login disappeared even before a rescan', async () => {
  const h = poolHarness();
  const { thread } = h.runner.create({ text: 'first', accountId: 'claude-3' });
  const s = h.adapter.last;
  s.init();
  s.result();
  // Account removed without calling rescanAccounts yet.
  h.fake.base = h.fake.base.filter((a) => a.id !== 'claude-3');
  h.runner.send(thread.id, 'second');
  await tick();
  assert.equal(s.ended, true, 'live CLI session released by deliver');
  assert.equal(s.sent.length, 1, 'revoked CLI never got the turn');
  assert.equal(h.runner.get(thread.id).status, 'error');
});

test('an incomplete account scan does not drop live sessions, and a revoked login keeps running background shells until they finish', async () => {
  const h = poolHarness();
  const { thread } = h.runner.create({ text: 'first', accountId: 'claude-3' });
  const s = h.adapter.last;
  s.init();
  s.result();
  // Transient I/O error during account scan: session stays alive.
  (h.fake as { lastScanIncomplete?: boolean }).lastScanIncomplete = true;
  h.fake.base = h.fake.base.filter((a) => a.id !== 'claude-3');
  h.runner.rescanAccounts();
  await tick();
  assert.equal(s.ended, false, 'incomplete scan must not drop live session');

  // Clear incomplete flag, attach a running background shell: rescan marks leave without killing the shell.
  (h.fake as { lastScanIncomplete?: boolean }).lastScanIncomplete = false;
  s.out({ kind: 'tasks', tasks: [{ id: 'sh-1', type: 'local_bash', kind: 'shell', description: 'long build' }] });
  h.runner.rescanAccounts();
  await tick();
  assert.equal(s.ended, false, 'background shell is not killed immediately on rescan');
  // A follow-up message fails cleanly without killing the still-running background shell.
  h.runner.send(thread.id, 'follow-up');
  await tick();
  assert.equal(s.ended, false, 'follow-up on revoked login must not kill running background shell');
  assert.equal(s.sent.length, 1, 'revoked CLI never received the follow-up');
  assert.equal(h.runner.get(thread.id).status, 'error');
  // Once the background shell finishes and its wake grace passes, idle release closes the session.
  s.out({ kind: 'tasks', tasks: [] });
  h.clock.advance(10_000);
  await tick();
  assert.equal(s.ended, true, 'session released once background shell ends');
});

test('a login that reappears before its background shell finishes clears removal-only leave (#17)', async () => {
  const h = poolHarness();
  const original = h.fake.base.find((a) => a.id === 'claude-3')!;
  const { thread } = h.runner.create({ text: 'first', accountId: 'claude-3' });
  const s = h.adapter.last;
  s.init();
  s.result();
  s.out({ kind: 'tasks', tasks: [{ id: 'sh-1', type: 'local_bash', kind: 'shell', description: 'build' }] });
  // Temporarily missing on a complete scan, then reappears before the shell ends.
  h.fake.base = h.fake.base.filter((a) => a.id !== 'claude-3');
  h.runner.rescanAccounts();
  await tick();
  assert.equal(s.ended, false);
  h.fake.base = [...h.fake.base, original];
  h.runner.rescanAccounts();
  await tick();
  // Follow-up message runs on the same CLI without killing the background shell.
  h.runner.send(thread.id, 'continue');
  await tick();
  assert.equal(s.ended, false, 'reappeared login does not kill background shell on follow-up');
  assert.equal(s.sent.length, 2, 'follow-up delivered to existing CLI');
});

test('discoverAccounts flags non-ENOENT I/O errors on individual logins, Codex config.toml, and configured claudeLogins (#9/#16)', () => {
  const root = tmpDir();
  const claudeDir = path.join(root, 'claude-3');
  const codexDir = path.join(root, 'codex-1');
  const extraDir = path.join(tmpDir(), 'custom-claude');
  fs.mkdirSync(claudeDir);
  fs.mkdirSync(codexDir);
  fs.mkdirSync(extraDir);
  const codexToml = path.join(codexDir, 'config.toml');
  fs.writeFileSync(codexToml, 'cli_auth_credentials_store = "keyring"\n');

  const realStat = fs.statSync;
  const realRead = fs.readFileSync;
  const runWithFault = (faultPath: string, kind: 'stat' | 'read', extra?: { id: string; dir: string }[]) => {
    let flagged = false;
    if (kind === 'stat') {
      (fs as { statSync: typeof fs.statSync }).statSync = ((p: fs.PathLike, opts?: fs.StatSyncOptions) => {
        if (String(p) === faultPath) throw Object.assign(new Error('EIO'), { code: 'EIO' });
        return realStat(p, opts as never);
      }) as typeof fs.statSync;
    } else {
      (fs as { readFileSync: typeof fs.readFileSync }).readFileSync = ((p: fs.PathOrFileDescriptor, opts?: unknown) => {
        if (String(p) === faultPath) throw Object.assign(new Error('EIO'), { code: 'EIO' });
        return realRead(p, opts as never);
      }) as typeof fs.readFileSync;
    }
    try {
      discoverAccounts(
        { claudeMainDir: path.join(root, 'missing-main'), claudeMainJson: path.join(root, 'missing.json'), tokenStatsAccountsDir: root, userHome: root, pathEnv: '', ...(extra ? { claudeLogins: extra } : {}) },
        () => {
          flagged = true;
        },
      );
      return flagged;
    } finally {
      (fs as { statSync: typeof fs.statSync }).statSync = realStat;
      (fs as { readFileSync: typeof fs.readFileSync }).readFileSync = realRead;
    }
  };

  assert.equal(runWithFault(claudeDir, 'stat'), true, 'EIO on claude-3 stat flags incomplete');
  assert.equal(runWithFault(codexToml, 'read'), true, 'EIO on Keychain Codex config.toml flags incomplete');
  assert.equal(runWithFault(extraDir, 'stat', [{ id: 'custom', dir: extraDir }]), true, 'EIO on runner.json claudeLogins stat flags incomplete');
});

test('Antigravity CLI per-group quotas: Gemini dry still runs Claude Sonnet, and Claude 5h dry moves Claude Sonnet off antigravity without blocking Gemini', async () => {
  const agyModels = [modelChoice('gemini-4-neon', 'gemini-4-neon'), modelChoice('claude-sonnet-5-5', 'claude-sonnet-5-5')];
  const claudeModels = [modelChoice('claude-sonnet-5-5', 'claude-sonnet-5-5')];
  const agyUsage = (o: { gemW: number; gem5: number; claudeW: number; claude5: number; blocked?: boolean }): NonNullable<Account['usage']> => ({
    readAt: new Date(START).toISOString(),
    source: 'live',
    ...(o.blocked ? { blocked: true } : {}),
    windows: [
      { kind: 'weekly', title: 'Weekly', remainingPercent: o.gemW, resetsAt: new Date(START + 24 * 60 * MIN).toISOString() },
      { kind: 'five_hour', title: '5-hour', remainingPercent: o.gem5, resetsAt: new Date(START + 60 * MIN).toISOString() },
      { kind: 'weekly_model', title: 'Weekly Claude and GPT', remainingPercent: o.claudeW, resetsAt: new Date(START + 48 * 60 * MIN).toISOString() },
      { kind: 'other', title: '5-hour Claude and GPT', remainingPercent: o.claude5, resetsAt: new Date(START + 90 * MIN).toISOString() },
    ],
  });

  // Case 1: Gemini weekly is 0%, Claude and GPT is 100% -> Claude Sonnet still runs on antigravity-main!
  const agyGeminiDry: Account = { ...listedLogin('antigravity-main', 'antigravity', agyModels), usage: agyUsage({ gemW: 0, gem5: 80, claudeW: 100, claude5: 100 }) };
  const agyAdapter1 = new FakeAdapter('antigravity');
  const h1 = poolHarness({ accounts: [agyGeminiDry], pools: [{ id: 'main', title: 'Main', accountIds: ['antigravity-main'] }], adapters: { antigravity: agyAdapter1 } });
  const { thread: tClaude } = h1.runner.create({ text: 'Run Sonnet', origin: 'schedule', poolId: 'main', model: 'claude-sonnet-5-5', modelFallback: true });
  assert.equal(tClaude.accountId, 'antigravity-main');
  assert.equal(agyAdapter1.sessions.length, 1, 'Claude Sonnet starts even when Gemini weekly is 0%');
  assert.equal(agyAdapter1.last.opts.model, 'claude-sonnet-5-5');

  // Case 2: Claude 5h is 0%, Gemini is 84% -> scheduled Claude Sonnet skips dry antigravity and runs on claude-main,
  // while on an antigravity-only pool it waits for Claude 5h's reset instead of sending while dry, and Gemini still runs!
  const agyClaudeDry: Account = { ...listedLogin('antigravity-main', 'antigravity', agyModels), usage: agyUsage({ gemW: 84, gem5: 84, claudeW: 100, claude5: 0 }) };
  const claudeMain: Account = { ...listedLogin('claude-main', 'claude', claudeModels), usage: room(90) };
  const agyAdapter2 = new FakeAdapter('antigravity');
  const claudeAdapter2 = new FakeAdapter('claude');
  const h2 = poolHarness({
    accounts: [agyClaudeDry, claudeMain],
    pools: [{ id: 'main', title: 'Main', accountIds: ['antigravity-main', 'claude-main'] }],
    adapters: { antigravity: agyAdapter2, claude: claudeAdapter2 },
  });
  const { thread: tClaudeDry } = h2.runner.create({ text: 'Run Sonnet', origin: 'schedule', poolId: 'main', model: 'claude-sonnet-5-5', modelFallback: true });
  assert.equal(tClaudeDry.accountId, 'claude-main', 'Claude 5h dry on antigravity picks claude-main');

  const agyAdapter3 = new FakeAdapter('antigravity');
  const h3 = poolHarness({
    accounts: [agyClaudeDry],
    pools: [{ id: 'agy', title: 'Gemini', accountIds: ['antigravity-main'] }],
    adapters: { antigravity: agyAdapter3 },
  });
  // When Claude 5h is dry on antigravity-main while Gemini has 84%, a strict
  // schedule waits for Claude 5h's reset (+1m slack) without marking the whole
  // login blocked, while a normal pool thread falls back to Gemini straight away.
  const { thread: tWait } = h3.runner.create({ text: 'Run Sonnet', origin: 'schedule', poolId: 'agy', model: 'claude-sonnet-5-5', modelFallback: false });
  agyAdapter3.last.init();
  limit(agyAdapter3.last);
  await tick();
  assert.equal(h3.records.some(([, r]) => r.blocked), false, 'Claude 5h limit does not block the whole antigravity login');
  assert.equal(h3.runner.get(tWait.id).waitingForRoom?.until, new Date(START + 91 * MIN).toISOString(), 'waits for Claude 5h reset (+1m slack)');

  const { thread: tGem } = h3.runner.create({ text: 'Run Gemini', poolId: 'agy', model: 'gemini-4-neon' });
  assert.equal(tGem.accountId, 'antigravity-main');
  assert.equal(agyAdapter3.sessions.length, 2, 'Gemini still runs on antigravity-main when only Claude 5h is 0%');

  const { thread: tFallback } = h3.runner.create({ text: 'Run Sonnet fallback', poolId: 'agy', model: 'claude-sonnet-5-5' });
  assert.equal(tFallback.accountId, 'antigravity-main');
  assert.equal(agyAdapter3.last.opts.model, 'gemini-4-neon', 'normal pool thread falls back to Gemini when Claude 5h is 0%');
});

test('Antigravity CLI mid-turn usageLimit before poll updates only exhausts that model group and never blocks the other group (#7)', async () => {
  const agyModels = [modelChoice('gemini-4-neon', 'gemini-4-neon'), modelChoice('claude-sonnet-5-5', 'claude-sonnet-5-5')];
  const HOUR = 60 * MIN;
  const DAY = 24 * HOUR;
  const gemWeekReset = new Date(START + 3 * DAY).toISOString();
  const gem5hReset = new Date(START + 4 * HOUR).toISOString();
  const claudeWeekReset = new Date(START + 6 * DAY).toISOString();
  const claude5hReset = new Date(START + 2 * HOUR).toISOString();

  // Case A (exact round-3 repro): last poll still shows Claude 5h at 3% (Gemini 84% / 3d reset).
  // Claude Sonnet hits usageLimit mid-turn -> must NOT set ranDry or blocked:true for 3 days;
  // waits for Claude 5h (2h + 1m), subsequent poll (Gemini 84%, Claude 5h 0%) keeps blocked off,
  // and Gemini threads still start immediately.
  const storeDirA = tmpDir();
  const agyAdapterA = new FakeAdapter('antigravity');
  const baseA = listedLogin('antigravity-main', 'antigravity', agyModels);
  let usageStoreA!: UsageStore;
  const fakeA = new FakeAccounts([baseA]);
  fakeA.list = () => [{ ...baseA, usage: usageStoreA.usageFor(baseA) }];
  fakeA.get = (id) => (id === baseA.id ? { ...baseA, usage: usageStoreA.usageFor(baseA) } : undefined);
  const hA = makeHarness(tmpDir(), { pools: [{ id: 'agy', title: 'Gemini', accountIds: ['antigravity-main'] }] }, {
    accounts: fakeA,
    adapters: { antigravity: agyAdapterA },
  });
  usageStoreA = new UsageStore({ limitsFile: path.join(storeDirA, 'limits.json'), dataDir: storeDirA, clock: hA.clock, log: nullLogger });
  usageStoreA.record(baseA.id, {
    windows: [
      { kind: 'weekly', title: 'Weekly', remainingPercent: 84, resetsAt: gemWeekReset },
      { kind: 'five_hour', title: '5-hour', remainingPercent: 84, resetsAt: gem5hReset },
      { kind: 'weekly_model', title: 'Weekly Claude and GPT', remainingPercent: 100, resetsAt: claudeWeekReset },
      { kind: 'other', title: '5-hour Claude and GPT', remainingPercent: 3, resetsAt: claude5hReset },
    ],
    blocked: false,
    aside: ['Weekly Claude and GPT', '5-hour Claude and GPT'],
  });
  (hA.runner as unknown as { usage: UsageStore }).usage = usageStoreA;

  const { thread: tClaude } = hA.runner.create({ text: 'Run Sonnet', origin: 'schedule', poolId: 'agy', model: 'claude-sonnet-5-5', modelFallback: false });
  agyAdapterA.last.init();
  limit(agyAdapterA.last);
  await tick();

  assert.equal(hA.runner.ranDry.get(baseA.id), undefined, 'Claude mid-turn limit must not set whole-login ranDry');
  assert.equal(usageStoreA.usageFor(baseA)?.blocked, undefined, 'login must not be marked blocked');
  assert.equal(hA.runner.get(tClaude.id).waitingForRoom?.until, new Date(START + 2 * HOUR + MIN).toISOString(), 'waits for Claude 5h reset (2h + 1m), not Gemini 3d reset');

  // Subsequent `agy usage --json` poll reports Gemini 84% / Claude 5h 0% / blocked:false.
  hA.runner.recordReading(usageStoreA, baseA.id, {
    windows: [
      { kind: 'weekly', title: 'Weekly', remainingPercent: 84, resetsAt: gemWeekReset },
      { kind: 'five_hour', title: '5-hour', remainingPercent: 84, resetsAt: gem5hReset },
      { kind: 'weekly_model', title: 'Weekly Claude and GPT', remainingPercent: 100, resetsAt: claudeWeekReset },
      { kind: 'other', title: '5-hour Claude and GPT', remainingPercent: 0, resetsAt: claude5hReset },
    ],
    full: true,
    blocked: false,
    aside: ['Weekly Claude and GPT', '5-hour Claude and GPT'],
  });
  assert.equal(usageStoreA.usageFor(baseA)?.blocked, undefined, 'post-turn poll keeps login unblocked');
  const { thread: tGemA } = hA.runner.create({ text: 'Run Gemini', poolId: 'agy', model: 'gemini-4-neon' });
  assert.equal(tGemA.accountId, baseA.id);
  assert.equal(agyAdapterA.sessions.length, 2, 'Gemini still runs immediately after Claude mid-turn limit');

  // Case B (reverse repro): Gemini weekly is 3% (3d), Claude is 100%/100%.
  // Gemini hits usageLimit mid-turn -> must NOT block Claude Sonnet threads!
  const storeDirB = tmpDir();
  const agyAdapterB = new FakeAdapter('antigravity');
  const baseB = listedLogin('antigravity-main', 'antigravity', agyModels);
  let usageStoreB!: UsageStore;
  const fakeB = new FakeAccounts([baseB]);
  fakeB.list = () => [{ ...baseB, usage: usageStoreB.usageFor(baseB) }];
  fakeB.get = (id) => (id === baseB.id ? { ...baseB, usage: usageStoreB.usageFor(baseB) } : undefined);
  const hB = makeHarness(tmpDir(), { pools: [{ id: 'agy', title: 'Gemini', accountIds: ['antigravity-main'] }] }, {
    accounts: fakeB,
    adapters: { antigravity: agyAdapterB },
  });
  usageStoreB = new UsageStore({ limitsFile: path.join(storeDirB, 'limits.json'), dataDir: storeDirB, clock: hB.clock, log: nullLogger });
  usageStoreB.record(baseB.id, {
    windows: [
      { kind: 'weekly', title: 'Weekly', remainingPercent: 3, resetsAt: gemWeekReset },
      { kind: 'five_hour', title: '5-hour', remainingPercent: 80, resetsAt: gem5hReset },
      { kind: 'weekly_model', title: 'Weekly Claude and GPT', remainingPercent: 100, resetsAt: claudeWeekReset },
      { kind: 'other', title: '5-hour Claude and GPT', remainingPercent: 100, resetsAt: claude5hReset },
    ],
    blocked: false,
    aside: ['Weekly Claude and GPT', '5-hour Claude and GPT'],
  });
  (hB.runner as unknown as { usage: UsageStore }).usage = usageStoreB;

  const { thread: tGemB } = hB.runner.create({ text: 'Run Gemini', origin: 'schedule', poolId: 'agy', model: 'gemini-4-neon', modelFallback: false });
  agyAdapterB.last.init();
  limit(agyAdapterB.last);
  await tick();

  assert.equal(hB.runner.ranDry.get(baseB.id), undefined, 'Gemini mid-turn limit must not set whole-login ranDry');
  assert.equal(usageStoreB.usageFor(baseB)?.blocked, undefined, 'login must not be marked blocked when Claude still has room');
  assert.equal(hB.runner.get(tGemB.id).waitingForRoom?.until, new Date(START + 3 * DAY + MIN).toISOString(), 'Gemini waits for Gemini weekly reset');

  hB.runner.recordReading(usageStoreB, baseB.id, {
    windows: [
      { kind: 'weekly', title: 'Weekly', remainingPercent: 0, resetsAt: gemWeekReset },
      { kind: 'five_hour', title: '5-hour', remainingPercent: 80, resetsAt: gem5hReset },
      { kind: 'weekly_model', title: 'Weekly Claude and GPT', remainingPercent: 100, resetsAt: claudeWeekReset },
      { kind: 'other', title: '5-hour Claude and GPT', remainingPercent: 100, resetsAt: claude5hReset },
    ],
    full: true,
    blocked: false,
    aside: ['Weekly Claude and GPT', '5-hour Claude and GPT'],
  });
  assert.equal(usageStoreB.usageFor(baseB)?.blocked, undefined, 'post-turn poll keeps login unblocked for Claude');
  const { thread: tClaudeB } = hB.runner.create({ text: 'Run Sonnet', origin: 'schedule', poolId: 'agy', model: 'claude-sonnet-5-5', modelFallback: true });
  assert.equal(tClaudeB.accountId, baseB.id);
  assert.equal(agyAdapterB.sessions.length, 2, 'Claude Sonnet still runs immediately after Gemini mid-turn limit');

  // Case C: both groups dry -> ranDry blocks the login; when Claude recovers (100%) while Gemini stays 0%,
  // recordReading clears ranDry and leaves blocked off so Claude can run.
  usageStoreB.record(baseB.id, {
    windows: [
      { kind: 'weekly', title: 'Weekly', remainingPercent: 0, resetsAt: gemWeekReset },
      { kind: 'five_hour', title: '5-hour', remainingPercent: 80, resetsAt: gem5hReset },
      { kind: 'weekly_model', title: 'Weekly Claude and GPT', remainingPercent: 100, resetsAt: claudeWeekReset },
      { kind: 'other', title: '5-hour Claude and GPT', remainingPercent: 0, resetsAt: claude5hReset },
    ],
    full: true,
    blocked: true,
    blockedUntil: Date.parse(claude5hReset),
    aside: ['Weekly', '5-hour', 'Weekly Claude and GPT', '5-hour Claude and GPT'],
  });
  hB.runner.markRanDry({ ...baseB, usage: usageStoreB.usageFor(baseB) });
  assert.ok((hB.runner.ranDry.get(baseB.id) ?? 0) > hB.clock.now());
  hB.runner.recordReading(usageStoreB, baseB.id, {
    windows: [
      { kind: 'weekly', title: 'Weekly', remainingPercent: 0, resetsAt: gemWeekReset },
      { kind: 'five_hour', title: '5-hour', remainingPercent: 80, resetsAt: gem5hReset },
      { kind: 'weekly_model', title: 'Weekly Claude and GPT', remainingPercent: 100, resetsAt: claudeWeekReset },
      { kind: 'other', title: '5-hour Claude and GPT', remainingPercent: 100, resetsAt: claude5hReset },
    ],
    full: true,
    blocked: false,
    aside: ['Weekly Claude and GPT', '5-hour Claude and GPT'],
  });
  assert.equal(hB.runner.ranDry.get(baseB.id), undefined, 'Claude group recovery lifts whole-login ranDry');
  assert.equal(usageStoreB.usageFor(baseB)?.blocked, undefined, 'login unblocked once Claude group recovers');
});

// ---- agy's two quota groups: the second lab's review of the first version (8 Dec 2026)

const HOUR = 60 * MIN;
const agyBoth = [modelChoice('gemini-4-neon'), modelChoice('claude-sonnet-5-5')];
const agyWindows = (o: { gemW: number; gem5: number; claudeW: number; claude5: number; gemWIn?: number; claude5In?: number }) => [
  { kind: 'weekly' as const, title: 'Weekly', remainingPercent: o.gemW, resetsAt: new Date(START + (o.gemWIn ?? 5 * 24 * HOUR)).toISOString() },
  { kind: 'five_hour' as const, title: '5-hour', remainingPercent: o.gem5, resetsAt: new Date(START + 4 * HOUR).toISOString() },
  { kind: 'weekly_model' as const, title: 'Weekly Claude and GPT', remainingPercent: o.claudeW, resetsAt: new Date(START + 6 * 24 * HOUR).toISOString() },
  { kind: 'other' as const, title: '5-hour Claude and GPT', remainingPercent: o.claude5, resetsAt: new Date(START + (o.claude5In ?? 2 * HOUR)).toISOString() },
];
const agyAside = ['Weekly Claude and GPT', '5-hour Claude and GPT'];

// A runner whose logins read their usage from a real UsageStore, so what it
// records (a group a turn ran out of) is what it next sees.
function agyStore(o: { logins: Account[]; pools: Pool[]; adapters: Record<string, FakeAdapter>; windows: Record<string, UsageReading> }) {
  const dir = tmpDir();
  let store!: UsageStore;
  const fake = new FakeAccounts(o.logins);
  fake.list = () => o.logins.map((a) => ({ ...a, usage: store.usageFor(a) ?? a.usage }));
  fake.get = (id) => fake.list().find((a) => a.id === id);
  const h = makeHarness(tmpDir(), { pools: o.pools }, { accounts: fake, adapters: o.adapters });
  store = new UsageStore({ limitsFile: path.join(dir, 'limits.json'), dataDir: dir, clock: h.clock, log: nullLogger });
  for (const [id, r] of Object.entries(o.windows)) store.record(id, r);
  (h.runner as unknown as { usage: UsageStore }).usage = store;
  return { ...h, store, login: (id: string) => fake.get(id)! };
}

test('a Gemini-only .par never reads a Claude thread by its Claude and GPT group: a Claude thread out of room fails over to it', async () => {
  // The .par lists only Gemini models, though its usage names both groups.
  const par: Account = { ...listedLogin('antigravity-main', 'antigravity', [modelChoice('gemini-4-neon')]), defaultModel: 'gemini-4-neon', usage: { readAt: new Date(START).toISOString(), source: 'live', windows: agyWindows({ gemW: 80, gem5: 80, claudeW: 0, claude5: 0 }) } };
  const claude: Account = { ...listedLogin('claude-main', 'claude', [modelChoice('claude-sonnet-5-5')]), defaultModel: 'claude-sonnet-5-5', usage: room(90) };
  const agyAdapter = new FakeAdapter('antigravity');
  const claudeAdapter = new FakeAdapter('claude');
  const h = poolHarness({ accounts: [claude, par], pools: [{ id: 'main', title: 'Main', accountIds: ['claude-main', 'antigravity-main'] }], adapters: { antigravity: agyAdapter, claude: claudeAdapter } });
  const { thread } = h.runner.create({ text: 'go', poolId: 'main' });
  assert.equal(thread.accountId, 'claude-main');
  h.setUsage('claude-main', room(0, 60));
  claudeAdapter.last.init();
  limit(claudeAdapter.last);
  await tick();
  assert.equal(h.runner.get(thread.id).accountId, 'antigravity-main', 'moved to the .par, by its Gemini room');
});

test("a move to another provider picks an agy group that has room instead of waiting on a dry default", async () => {
  // agy's default is Gemini, which is out; its Claude group has room.
  const agyLogin: Account = { ...listedLogin('antigravity-main', 'antigravity', agyBoth), defaultModel: 'gemini-4-neon', usage: { readAt: new Date(START).toISOString(), source: 'live', windows: agyWindows({ gemW: 0, gem5: 80, claudeW: 100, claude5: 100 }) } };
  const claude: Account = { ...listedLogin('claude-main', 'claude', [modelChoice('claude-sonnet-5-5')]), defaultModel: 'claude-sonnet-5-5', usage: room(90) };
  const agyAdapter = new FakeAdapter('antigravity');
  const claudeAdapter = new FakeAdapter('claude');
  const h = poolHarness({ accounts: [claude, agyLogin], pools: [{ id: 'main', title: 'Main', accountIds: ['claude-main', 'antigravity-main'] }], adapters: { antigravity: agyAdapter, claude: claudeAdapter } });
  const { thread } = h.runner.create({ text: 'go', poolId: 'main' });
  h.setUsage('claude-main', room(0, 60));
  claudeAdapter.last.init();
  limit(claudeAdapter.last);
  await tick();
  const t = h.runner.get(thread.id);
  assert.equal(t.accountId, 'antigravity-main', 'moves to agy on its available Claude group');
  assert.equal(agyAdapter.last.opts.model, 'claude-sonnet-5-5');
  assert.equal(t.waitingForRoom, undefined);
});

test('a Claude thread on agy out in both groups waits for its own group, as the message says, not for Gemini', async () => {
  // Gemini's week is out for 5 days; Sonnet runs out of its 5 hours.
  const agyLogin: Account = { ...listedLogin('antigravity-main', 'antigravity', agyBoth), defaultModel: 'gemini-4-neon' };
  const adapter = new FakeAdapter('antigravity');
  const h = agyStore({ logins: [agyLogin], pools: [{ id: 'agy', title: 'Gemini', accountIds: ['antigravity-main'] }], adapters: { antigravity: adapter }, windows: { 'antigravity-main': { windows: agyWindows({ gemW: 0, gem5: 80, claudeW: 100, claude5: 3 }), full: true, blocked: false, aside: agyAside } } });
  const { thread } = h.runner.create({ text: 'go', poolId: 'agy', model: 'claude-sonnet-5-5' });
  adapter.last.init();
  adapter.last.result('failed', undefined, 'Quota exhausted. Resets in 1h.', { errorKind: 'usageLimit' });
  await tick();
  assert.equal(h.runner.ranDry.get('antigravity-main'), undefined, 'not the whole login');
  assert.equal(h.runner.get(thread.id).waitingForRoom?.until, new Date(START + HOUR + MIN).toISOString(), 'an hour and a minute, not five days');
});

test("a reading taken just after agy's group ran out, still showing the room it refused, doesn't send the thread back", async () => {
  const agyLogin: Account = { ...listedLogin('antigravity-main', 'antigravity', agyBoth), defaultModel: 'gemini-4-neon' };
  const adapter = new FakeAdapter('antigravity');
  const before = { windows: agyWindows({ gemW: 84, gem5: 84, claudeW: 100, claude5: 3 }), full: true, blocked: false, aside: agyAside };
  const h = agyStore({ logins: [agyLogin], pools: [{ id: 'agy', title: 'Gemini', accountIds: ['antigravity-main'] }], adapters: { antigravity: adapter }, windows: { 'antigravity-main': before } });
  const { thread } = h.runner.create({ text: 'go', origin: 'schedule', poolId: 'agy', model: 'claude-sonnet-5-5', modelFallback: false });
  adapter.last.init();
  limit(adapter.last);
  await tick();
  const claude5 = () => h.login('antigravity-main').usage?.windows.find((w) => w.title === '5-hour Claude and GPT')?.remainingPercent;
  assert.equal(claude5(), 0);
  h.runner.recordReading(h.store, 'antigravity-main', { ...before, windows: agyWindows({ gemW: 84, gem5: 84, claudeW: 100, claude5: 3 }) });
  assert.equal(claude5(), 0, 'the same 3% is the room it refused: still out');
  assert.ok(h.runner.get(thread.id).waitingForRoom, 'still waiting');
  h.runner.recordReading(h.store, 'antigravity-main', { ...before, windows: agyWindows({ gemW: 84, gem5: 84, claudeW: 100, claude5: 60 }) });
  assert.equal(claude5(), 60, 'more room than it refused at: back');
});

test("a strict Claude thread on agy waiting for room waits for its group's reset, not 30 minutes, when its wait is worked out again", () => {
  const agyLogin: Account = { ...listedLogin('antigravity-main', 'antigravity', agyBoth), defaultModel: 'gemini-4-neon', usage: { readAt: new Date(START).toISOString(), source: 'live', windows: agyWindows({ gemW: 80, gem5: 80, claudeW: 100, claude5: 0, claude5In: 3 * HOUR }) } };
  const h = poolHarness({ accounts: [agyLogin], pools: [{ id: 'agy', title: 'Gemini', accountIds: ['antigravity-main'] }], adapters: { antigravity: new FakeAdapter('antigravity') } });
  const { thread } = h.runner.create({ text: 'go', origin: 'schedule', poolId: 'agy', model: 'claude-sonnet-5-5', modelFallback: false });
  const rec = h.runner.threads.get(thread.id)!.rec;
  const wait = h.runner.poolRoomWait(rec, h.runner.poolById('agy')!);
  assert.equal(wait.waitUntil, new Date(START + 3 * HOUR + MIN).toISOString());
  assert.equal(wait.accountId, 'antigravity-main');
});

test("a schedule on agy whose default model's group is out runs a model from the other group", () => {
  const agyLogin: Account = { ...listedLogin('antigravity-main', 'antigravity', agyBoth), defaultModel: 'gemini-4-neon', usage: { readAt: new Date(START).toISOString(), source: 'live', windows: agyWindows({ gemW: 0, gem5: 80, claudeW: 100, claude5: 100 }) } };
  const h = poolHarness({ accounts: [agyLogin], pools: [{ id: 'agy', title: 'Gemini', accountIds: ['antigravity-main'] }], adapters: { antigravity: new FakeAdapter('antigravity') } });
  assert.equal(h.runner.scheduleFallbackModel(agyLogin, START), 'claude-sonnet-5-5');
  const out = { ...agyLogin, usage: { ...agyLogin.usage!, windows: agyWindows({ gemW: 0, gem5: 80, claudeW: 0, claude5: 100 }) } };
  assert.equal(h.runner.scheduleFallbackModel(out, START), null, 'both out: nothing to run');
});

// ---- agy's two quota groups: the second lab's second review (8 Dec 2026)

test("a second refusal while agy's group is held doesn't lower the room the hold waits for, so the same stale reading doesn't let it back", async () => {
  const agyLogin: Account = { ...listedLogin('antigravity-main', 'antigravity', agyBoth), defaultModel: 'gemini-4-neon' };
  const adapter = new FakeAdapter('antigravity');
  const before = { windows: agyWindows({ gemW: 80, gem5: 80, claudeW: 100, claude5: 2 }), full: true, blocked: false, aside: agyAside };
  const h = agyStore({ logins: [agyLogin], pools: [{ id: 'agy', title: 'Gemini', accountIds: ['antigravity-main'] }], adapters: { antigravity: adapter }, windows: { 'antigravity-main': before } });
  const { thread: one } = h.runner.create({ text: 'go', origin: 'schedule', poolId: 'agy', model: 'claude-sonnet-5-5', modelFallback: false });
  const first = adapter.last;
  const { thread: two } = h.runner.create({ text: 'go too', origin: 'schedule', poolId: 'agy', model: 'claude-sonnet-5-5', modelFallback: false });
  const second = adapter.last;
  first.init();
  limit(first);
  await tick();
  second.init();
  limit(second);
  await tick();
  const claude5 = () => h.login('antigravity-main').usage?.windows.find((w) => w.title === '5-hour Claude and GPT')?.remainingPercent;
  h.runner.recordReading(h.store, 'antigravity-main', before);
  assert.equal(claude5(), 0, 'the same 2% again: still out');
  assert.ok(h.runner.get(one.id).waitingForRoom);
  assert.ok(h.runner.get(two.id).waitingForRoom);
});

test("an agy group that runs out before any reading is held until its reset, and the reset Google then names for it stands over the guessed one", async () => {
  const agyLogin: Account = { ...listedLogin('antigravity-main', 'antigravity', agyBoth), defaultModel: 'gemini-4-neon' };
  const adapter = new FakeAdapter('antigravity');
  const h = agyStore({ logins: [agyLogin], pools: [{ id: 'agy', title: 'Gemini', accountIds: ['antigravity-main'] }], adapters: { antigravity: adapter }, windows: {} });
  h.runner.create({ text: 'go', poolId: 'agy', model: 'claude-sonnet-5-5' });
  adapter.last.init();
  limit(adapter.last);
  await tick();
  const claude5 = () => h.login('antigravity-main').usage?.windows.find((w) => w.title === '5-hour Claude and GPT');
  // A stale reading, the first there is, still showing 2%.
  h.runner.recordReading(h.store, 'antigravity-main', { windows: agyWindows({ gemW: 80, gem5: 80, claudeW: 100, claude5: 2 }), full: true, blocked: false, aside: agyAside });
  assert.equal(claude5()?.remainingPercent, 0, 'no room known from before: only the reset lets it back');
  // Google says it's out, until 2 hours on.
  h.runner.recordReading(h.store, 'antigravity-main', { windows: agyWindows({ gemW: 80, gem5: 80, claudeW: 100, claude5: 0 }), full: true, blocked: false, aside: agyAside });
  assert.equal(claude5()?.resetsAt, new Date(START + 2 * HOUR).toISOString(), "Google's reset, not 30 minutes");
});

test("a guessed agy group hold ends at an earlier reset Google names, and a reading after it lets the group back", async () => {
  const agyLogin: Account = { ...listedLogin('antigravity-main', 'antigravity', agyBoth), defaultModel: 'gemini-4-neon' };
  const adapter = new FakeAdapter('antigravity');
  const h = agyStore({ logins: [agyLogin], pools: [{ id: 'agy', title: 'Gemini', accountIds: ['antigravity-main'] }], adapters: { antigravity: adapter }, windows: {} });
  h.runner.create({ text: 'go', poolId: 'agy', model: 'claude-sonnet-5-5' });
  adapter.last.init();
  limit(adapter.last);
  await tick();
  const claude5 = () => h.login('antigravity-main').usage?.windows.find((w) => w.title === '5-hour Claude and GPT');
  h.runner.recordReading(h.store, 'antigravity-main', { windows: agyWindows({ gemW: 80, gem5: 80, claudeW: 100, claude5: 0, claude5In: 5 * MIN }), full: true, blocked: false, aside: agyAside });
  assert.equal(claude5()?.resetsAt, new Date(START + 5 * MIN).toISOString(), 'five minutes, not the guessed 30');
  h.clock.advance(6 * MIN);
  h.runner.recordReading(h.store, 'antigravity-main', { windows: agyWindows({ gemW: 80, gem5: 80, claudeW: 100, claude5: 100, claude5In: 5 * HOUR }), full: true, blocked: false, aside: agyAside });
  assert.equal(claude5()?.remainingPercent, 100, 'back after the reset');
});

test("a new thread naming no model is judged on agy by the default it will run: a Claude default with room is picked though Gemini is out", () => {
  const agyLogin: Account = { ...listedLogin('antigravity-main', 'antigravity', agyBoth), defaultModel: 'gemini-4-neon', usage: { readAt: new Date(START).toISOString(), source: 'live', windows: agyWindows({ gemW: 0, gem5: 80, claudeW: 100, claude5: 100 }) } };
  const claude: Account = { ...listedLogin('claude-main', 'claude', [modelChoice('claude-sonnet-5-5')]), defaultModel: 'claude-sonnet-5-5', usage: room(90) };
  const h = poolHarness({ accounts: [agyLogin, claude], pools: [{ id: 'main', title: 'Main', accountIds: ['antigravity-main', 'claude-main'] }], adapters: { antigravity: new FakeAdapter('antigravity'), claude: new FakeAdapter('claude') } });
  h.cfg.defaults.models = { antigravity: 'claude-sonnet-5-5' };
  assert.equal(h.runner.create({ text: 'go', poolId: 'main' }).thread.accountId, 'antigravity-main');
});

test("a schedule naming a Gemini model on a lone agy login whose Gemini is out runs its Claude group now, not after Gemini's reset", () => {
  const agyLogin: Account = { ...listedLogin('antigravity-main', 'antigravity', agyBoth), defaultModel: 'gemini-4-neon', usage: { readAt: new Date(START).toISOString(), source: 'live', windows: agyWindows({ gemW: 0, gem5: 80, claudeW: 80, claude5: 80 }) } };
  const h = poolHarness({ accounts: [agyLogin], pools: [{ id: 'agy', title: 'Gemini', accountIds: ['antigravity-main'] }], adapters: { antigravity: new FakeAdapter('antigravity') } });
  const { thread } = h.runner.create({ text: 'Weekly review', origin: 'schedule', poolId: 'agy', model: 'gemini-4-neon', modelFallback: true });
  const t = h.runner.get(thread.id);
  assert.equal(t.model, 'claude-sonnet-5-5');
  assert.equal(t.waitingForRoom, undefined);
});

test("a schedule's fallback with both of agy's groups out waits for whichever comes back first", () => {
  const agyLogin: Account = { ...listedLogin('antigravity-main', 'antigravity', agyBoth), defaultModel: 'gemini-4-neon', usage: { readAt: new Date(START).toISOString(), source: 'live', windows: agyWindows({ gemW: 0, gem5: 80, claudeW: 100, claude5: 0, claude5In: HOUR }) } };
  const h = poolHarness({ accounts: [agyLogin], pools: [{ id: 'agy', title: 'Gemini', accountIds: ['antigravity-main'] }], adapters: { antigravity: new FakeAdapter('antigravity') } });
  const { thread } = h.runner.create({ text: 'Weekly review', origin: 'schedule', poolId: 'agy', model: 'gemini-4-neon', modelFallback: true });
  const rec = h.runner.threads.get(thread.id)!.rec;
  const wait = h.runner.poolRoomWait(rec, h.runner.poolById('agy')!);
  assert.equal(wait.waitUntil, new Date(START + HOUR + MIN).toISOString(), "Claude's hour, not Gemini's five days");
});

test("a thread whose login is signed out moves to agy by the group of the default it will run there", async () => {
  const agyLogin: Account = { ...listedLogin('antigravity-main', 'antigravity', agyBoth), defaultModel: 'gemini-4-neon', usage: { readAt: new Date(START).toISOString(), source: 'live', windows: agyWindows({ gemW: 0, gem5: 80, claudeW: 100, claude5: 100 }) } };
  const claude: Account = { ...listedLogin('claude-main', 'claude', [modelChoice('claude-sonnet-5-5')]), defaultModel: 'claude-sonnet-5-5', usage: room(90) };
  const claudeAdapter = new FakeAdapter('claude');
  const h = poolHarness({ accounts: [claude, agyLogin], pools: [{ id: 'main', title: 'Main', accountIds: ['claude-main', 'antigravity-main'] }], adapters: { antigravity: new FakeAdapter('antigravity'), claude: claudeAdapter } });
  h.cfg.defaults.models = { antigravity: 'claude-sonnet-5-5' };
  const { thread } = h.runner.create({ text: 'go', poolId: 'main' });
  assert.equal(thread.accountId, 'claude-main');
  claudeAdapter.last.init();
  claudeAdapter.last.result('failed', undefined, 'Sign in required', { errorKind: 'auth' });
  await tick();
  assert.equal(h.runner.get(thread.id).accountId, 'antigravity-main');
});

test("a move to agy whose configured default isn't offered picks an available group instead of waiting", async () => {
  // A retired Claude id as agy's default: Gemini is out, Claude has room -> runs Claude.
  const agyLogin: Account = { ...listedLogin('antigravity-main', 'antigravity', agyBoth), defaultModel: 'gemini-4-neon', usage: { readAt: new Date(START).toISOString(), source: 'live', windows: agyWindows({ gemW: 0, gem5: 80, claudeW: 100, claude5: 100 }) } };
  const claude: Account = { ...listedLogin('claude-main', 'claude', [modelChoice('claude-sonnet-5-5')]), defaultModel: 'claude-sonnet-5-5', usage: room(90) };
  const claudeAdapter = new FakeAdapter('claude');
  const agyAdapter = new FakeAdapter('antigravity');
  const h = poolHarness({ accounts: [claude, agyLogin], pools: [{ id: 'main', title: 'Main', accountIds: ['claude-main', 'antigravity-main'] }], adapters: { antigravity: agyAdapter, claude: claudeAdapter } });
  h.cfg.defaults.models = { antigravity: 'claude-sonnet-4-5' };
  const { thread } = h.runner.create({ text: 'go', poolId: 'main' });
  h.setUsage('claude-main', room(0, 60));
  claudeAdapter.last.init();
  limit(claudeAdapter.last);
  await tick();
  assert.equal(h.runner.get(thread.id).accountId, 'antigravity-main');
  assert.equal(agyAdapter.last.opts.model, 'claude-sonnet-5-5', 'picks the group with room, not exhausted Gemini');
});

// ---- agy: the second lab's third review (8 Dec 2026)

test("a schedule's fallback waiting on a lone agy login with both groups out runs when its Claude group comes back, not 30 minutes on and on", async () => {
  const agyLogin: Account = { ...listedLogin('antigravity-main', 'antigravity', agyBoth), defaultModel: 'gemini-4-neon', usage: { readAt: new Date(START).toISOString(), source: 'live', windows: agyWindows({ gemW: 0, gem5: 80, claudeW: 100, claude5: 0, claude5In: HOUR }) } };
  const adapter = new FakeAdapter('antigravity');
  const h = poolHarness({ accounts: [agyLogin], pools: [{ id: 'agy', title: 'Gemini', accountIds: ['antigravity-main'] }], adapters: { antigravity: adapter } });
  const { thread } = h.runner.create({ text: 'Weekly review', origin: 'schedule', poolId: 'agy', model: 'gemini-4-neon', modelFallback: true });
  assert.equal(h.runner.get(thread.id).waitingForRoom?.until, new Date(START + HOUR + MIN).toISOString());
  // The reading after Claude's reset.
  h.setUsage('antigravity-main', { readAt: new Date(START + HOUR).toISOString(), source: 'live', windows: agyWindows({ gemW: 0, gem5: 80, claudeW: 100, claude5: 100 }) });
  h.clock.advance(HOUR + MIN);
  await tick();
  await tick();
  const t = h.runner.get(thread.id);
  assert.equal(t.waitingForRoom, undefined, 'not waiting again');
  assert.equal(t.model, 'claude-sonnet-5-5');
});

test("an agy turn that hits its limit after the model was changed mid-turn holds the group of the model it ran", async () => {
  const agyLogin: Account = { ...listedLogin('antigravity-main', 'antigravity', agyBoth), defaultModel: 'gemini-4-neon' };
  const adapter = new FakeAdapter('antigravity');
  const h = agyStore({ logins: [agyLogin], pools: [{ id: 'agy', title: 'Gemini', accountIds: ['antigravity-main'] }], adapters: { antigravity: adapter }, windows: { 'antigravity-main': { windows: agyWindows({ gemW: 80, gem5: 3, claudeW: 100, claude5: 80 }), full: true, blocked: false, aside: agyAside } } });
  const { thread } = h.runner.create({ text: 'go', poolId: 'agy', model: 'gemini-4-neon' });
  adapter.last.init();
  h.runner.update({ threadId: thread.id, model: 'claude-sonnet-5-5' });
  limit(adapter.last);
  await tick();
  const pct = (title: string) => h.login('antigravity-main').usage?.windows.find((w) => w.title === title)?.remainingPercent;
  assert.equal(pct('5-hour'), 0, "Gemini's group, which the turn ran on");
  assert.equal(pct('5-hour Claude and GPT'), 80, "Claude's untouched");
});

// ---- agy: the second lab's fourth review (8 Dec 2026)

test("a schedule's follow-up that its fallback moves to agy's Claude group, then runs out, holds Claude's group, not Gemini's", async () => {
  const agyLogin: Account = { ...listedLogin('antigravity-main', 'antigravity', agyBoth), defaultModel: 'gemini-4-neon' };
  const adapter = new FakeAdapter('antigravity');
  const h = agyStore({ logins: [agyLogin], pools: [{ id: 'agy', title: 'Gemini', accountIds: ['antigravity-main'] }], adapters: { antigravity: adapter }, windows: { 'antigravity-main': { windows: agyWindows({ gemW: 80, gem5: 80, claudeW: 100, claude5: 80 }), full: true, blocked: false, aside: agyAside } } });
  const { thread } = h.runner.create({ text: 'Weekly review', origin: 'schedule', poolId: 'agy', model: 'gemini-4-neon', modelFallback: true });
  adapter.last.init();
  adapter.last.result();
  await tick();
  // Gemini runs out meanwhile.
  h.runner.recordReading(h.store, 'antigravity-main', { windows: agyWindows({ gemW: 80, gem5: 0, claudeW: 100, claude5: 80 }), full: true, blocked: false, aside: agyAside });
  h.runner.send(thread.id, 'One more thing');
  await tick();
  assert.equal(h.runner.get(thread.id).model, 'claude-sonnet-5-5', 'its fallback');
  adapter.last.init();
  limit(adapter.last);
  await tick();
  const pct = (title: string) => h.login('antigravity-main').usage?.windows.find((w) => w.title === title)?.remainingPercent;
  assert.equal(pct('5-hour Claude and GPT'), 0, "Claude's group, which the turn ran on");
});

test("a pinned agy thread whose model changed mid-turn waits for the group it ran out of, not the new model's", async () => {
  const agyLogin: Account = { ...listedLogin('antigravity-main', 'antigravity', agyBoth), defaultModel: 'gemini-4-neon' };
  const adapter = new FakeAdapter('antigravity');
  // Gemini's 5 hours back in five minutes; Claude's week, with room, in six days.
  const windows = agyWindows({ gemW: 80, gem5: 3, claudeW: 90, claude5: 100 }).map((w) => (w.title === '5-hour' ? { ...w, resetsAt: new Date(START + 5 * MIN).toISOString() } : w));
  const h = agyStore({ logins: [agyLogin], pools: [], adapters: { antigravity: adapter }, windows: { 'antigravity-main': { windows, full: true, blocked: false, aside: agyAside } } });
  const { thread } = h.runner.create({ text: 'go', accountId: 'antigravity-main', model: 'gemini-4-neon' });
  adapter.last.init();
  h.runner.update({ threadId: thread.id, model: 'claude-sonnet-5-5' });
  limit(adapter.last);
  await tick();
  const until = h.runner.get(thread.id).waitingForRoom?.until;
  assert.ok(until && Date.parse(until) < START + HOUR, `Gemini's few minutes, not Claude's week: ${until}`);
});

test("a schedule's fallback waiting on its own agy login carries on as soon as a reading shows its other group has room", async () => {
  // Both out: Gemini for five days, Claude with no reset known.
  const agyLogin: Account = { ...listedLogin('antigravity-main', 'antigravity', agyBoth), defaultModel: 'gemini-4-neon' };
  const adapter = new FakeAdapter('antigravity');
  const out = agyWindows({ gemW: 0, gem5: 80, claudeW: 100, claude5: 0 }).map((w) => (w.title === '5-hour Claude and GPT' ? { ...w, resetsAt: undefined } : w));
  const h = agyStore({ logins: [agyLogin], pools: [{ id: 'agy', title: 'Gemini', accountIds: ['antigravity-main'] }], adapters: { antigravity: adapter }, windows: { 'antigravity-main': { windows: out, full: true, blocked: true, aside: agyAside } } });
  const { thread } = h.runner.create({ text: 'Weekly review', origin: 'schedule', poolId: 'agy', model: 'gemini-4-neon', modelFallback: true });
  assert.ok(h.runner.get(thread.id).waitingForRoom, 'waiting');
  h.runner.recordReading(h.store, 'antigravity-main', { windows: agyWindows({ gemW: 0, gem5: 80, claudeW: 100, claude5: 100 }), full: true, blocked: false, aside: agyAside });
  await tick();
  await tick();
  assert.equal(h.runner.get(thread.id).waitingForRoom, undefined, 'carried on with Claude');
});

test("a guessed agy group hold ends at the reset of whichever of its group's windows a reading shows out, then lets the group back", async () => {
  const agyLogin: Account = { ...listedLogin('antigravity-main', 'antigravity', agyBoth), defaultModel: 'gemini-4-neon' };
  const adapter = new FakeAdapter('antigravity');
  const h = agyStore({ logins: [agyLogin], pools: [{ id: 'agy', title: 'Gemini', accountIds: ['antigravity-main'] }], adapters: { antigravity: adapter }, windows: {} });
  h.runner.create({ text: 'go', poolId: 'agy', model: 'claude-sonnet-5-5' });
  adapter.last.init();
  limit(adapter.last);
  await tick();
  const claude5 = () => h.login('antigravity-main').usage?.windows.find((w) => w.title === '5-hour Claude and GPT');
  // Its 5 hours have room; its week is out, back in five minutes.
  const weekOut = agyWindows({ gemW: 80, gem5: 80, claudeW: 0, claude5: 100 }).map((w) => (w.title === 'Weekly Claude and GPT' ? { ...w, resetsAt: new Date(START + 5 * MIN).toISOString() } : w));
  h.runner.recordReading(h.store, 'antigravity-main', { windows: weekOut, full: true, blocked: false, aside: agyAside });
  assert.equal(claude5()?.resetsAt, new Date(START + 5 * MIN).toISOString(), "the week's five minutes, not the guessed 30");
  h.clock.advance(6 * MIN);
  h.runner.recordReading(h.store, 'antigravity-main', { windows: agyWindows({ gemW: 80, gem5: 80, claudeW: 100, claude5: 100 }), full: true, blocked: false, aside: agyAside });
  assert.equal(claude5()?.remainingPercent, 100, 'back after the reset');
});

// ---- agy: the second lab's fifth review (8 Dec 2026)

test("an agy limit counts against the model the agent says the prompt went on, not the one the runner asked for", async () => {
  const agyLogin: Account = { ...listedLogin('antigravity-main', 'antigravity', agyBoth), defaultModel: 'gemini-4-neon' };
  const adapter = new FakeAdapter('antigravity');
  const h = agyStore({ logins: [agyLogin], pools: [{ id: 'agy', title: 'Gemini', accountIds: ['antigravity-main'] }], adapters: { antigravity: adapter }, windows: { 'antigravity-main': { windows: agyWindows({ gemW: 80, gem5: 3, claudeW: 100, claude5: 80 }), full: true, blocked: false, aside: agyAside } } });
  h.runner.create({ text: 'go', poolId: 'agy', model: 'claude-sonnet-5-5' });
  adapter.last.init();
  // The switch to Sonnet was refused: the prompt went on Gemini.
  adapter.last.out({ kind: 'promptModel', model: 'gemini-4-neon' });
  limit(adapter.last);
  await tick();
  const pct = (title: string) => h.login('antigravity-main').usage?.windows.find((w) => w.title === title)?.remainingPercent;
  assert.equal(pct('5-hour'), 0, "Gemini's group");
  assert.equal(pct('5-hour Claude and GPT'), 80);
});

test("a pinned agy thread's wait, worked out again after its turn, goes by the thread's model now", async () => {
  const agyLogin: Account = { ...listedLogin('antigravity-main', 'antigravity', agyBoth), defaultModel: 'gemini-4-neon' };
  const adapter = new FakeAdapter('antigravity');
  // Gemini out, back in five minutes; Claude out, back in two hours.
  const windows = agyWindows({ gemW: 80, gem5: 0, claudeW: 100, claude5: 0 }).map((w) => (w.title === '5-hour' ? { ...w, resetsAt: new Date(START + 5 * MIN).toISOString() } : w));
  const h = agyStore({ logins: [agyLogin], pools: [], adapters: { antigravity: adapter }, windows: { 'antigravity-main': { windows, full: true, blocked: true, aside: agyAside } } });
  const { thread } = h.runner.create({ text: 'go', accountId: 'antigravity-main', model: 'gemini-4-neon' });
  adapter.last.init();
  adapter.last.out({ kind: 'promptModel', model: 'gemini-4-neon' });
  limit(adapter.last);
  await tick();
  h.runner.update({ threadId: thread.id, model: 'claude-sonnet-5-5' });
  // Gemini's back; Claude isn't.
  h.clock.advance(6 * MIN);
  h.runner.recordReading(h.store, 'antigravity-main', { windows: agyWindows({ gemW: 80, gem5: 100, claudeW: 100, claude5: 0 }), full: true, blocked: false, aside: agyAside });
  await tick();
  await tick();
  const until = h.runner.get(thread.id).waitingForRoom?.until;
  assert.ok(until && Date.parse(until) <= START + 2 * HOUR + 2 * MIN, `Claude's two hours: ${until}`);
});

test("a guessed agy hold confirmed at 0% with no reset named lets the group back at the next reading with room, and a pinned thread's wait ends with it", async () => {
  const agyLogin: Account = { ...listedLogin('antigravity-main', 'antigravity', agyBoth), defaultModel: 'gemini-4-neon' };
  const adapter = new FakeAdapter('antigravity');
  const h = agyStore({ logins: [agyLogin], pools: [], adapters: { antigravity: adapter }, windows: {} });
  const { thread } = h.runner.create({ text: 'go', accountId: 'antigravity-main', model: 'claude-sonnet-5-5' });
  adapter.last.init();
  limit(adapter.last);
  await tick();
  assert.ok(h.runner.get(thread.id).waitingForRoom, 'waiting');
  const claude5 = () => h.login('antigravity-main').usage?.windows.find((w) => w.title === '5-hour Claude and GPT');
  const noReset = (claude5: number) => agyWindows({ gemW: 80, gem5: 80, claudeW: 100, claude5 }).map((w) => (w.title === '5-hour Claude and GPT' ? { ...w, resetsAt: undefined } : w));
  h.runner.recordReading(h.store, 'antigravity-main', { windows: noReset(0), full: true, blocked: false, aside: agyAside });
  h.clock.advance(5 * MIN);
  h.runner.recordReading(h.store, 'antigravity-main', { windows: noReset(100), full: true, blocked: false, aside: agyAside });
  assert.equal(claude5()?.remainingPercent, 100, 'back');
  await tick();
  await tick();
  assert.equal(h.runner.get(thread.id).waitingForRoom, undefined, 'the pinned thread carried on');
});

// ---- agy: the second lab's sixth review (8 Dec 2026)

test("an agy group held at 0% isn't let back by a reading that shows it a fraction up but still under the room to work in", async () => {
  const agyLogin: Account = { ...listedLogin('antigravity-main', 'antigravity', agyBoth), defaultModel: 'gemini-4-neon' };
  const adapter = new FakeAdapter('antigravity');
  const noReset = (claude5: number) => agyWindows({ gemW: 80, gem5: 80, claudeW: 100, claude5 }).map((w) => (w.title === '5-hour Claude and GPT' ? { ...w, resetsAt: undefined } : w));
  const h = agyStore({ logins: [agyLogin], pools: [{ id: 'agy', title: 'Gemini', accountIds: ['antigravity-main'] }], adapters: { antigravity: adapter }, windows: { 'antigravity-main': { windows: noReset(0), full: true, blocked: false, aside: agyAside } } });
  h.runner.create({ text: 'go', poolId: 'agy', model: 'claude-sonnet-5-5' });
  adapter.last.init();
  limit(adapter.last);
  await tick();
  const claude5 = () => h.login('antigravity-main').usage?.windows.find((w) => w.title === '5-hour Claude and GPT')?.remainingPercent;
  h.runner.recordReading(h.store, 'antigravity-main', { windows: noReset(0.5), full: true, blocked: false, aside: agyAside });
  assert.equal(claude5(), 0, 'half a percent is still out');
  h.runner.recordReading(h.store, 'antigravity-main', { windows: noReset(40), full: true, blocked: false, aside: agyAside });
  assert.equal(claude5(), 40, 'back');
});

test("a pinned agy thread's wait worked out with no turn running goes by its login's default, not a model the last session reported", async () => {
  // Gemini out for four hours, Claude for two; the login runs Claude by default.
  const agyLogin: Account = { ...listedLogin('antigravity-main', 'antigravity', agyBoth), defaultModel: 'claude-sonnet-5-5' };
  const adapter = new FakeAdapter('antigravity');
  const h = agyStore({ logins: [agyLogin], pools: [], adapters: { antigravity: adapter }, windows: { 'antigravity-main': { windows: agyWindows({ gemW: 80, gem5: 80, claudeW: 100, claude5: 100 }), full: true, blocked: false, aside: agyAside } } });
  const { thread } = h.runner.create({ text: 'go', accountId: 'antigravity-main' });
  adapter.last.init();
  adapter.last.result('completed', 0);
  await tick();
  const st = h.runner.threads.get(thread.id)!;
  assert.equal(st.rt.ranWith, undefined, 'no turn');
  st.rt.sessionModel = 'gemini-4-neon';
  // As agy-usage reads both groups out: blocked until the first group's back.
  const out = agyWindows({ gemW: 80, gem5: 0, claudeW: 100, claude5: 0 });
  h.runner.recordReading(h.store, 'antigravity-main', { windows: out, full: true, blocked: true, blockedUntil: START + 2 * HOUR, aside: out.map((w) => w.title) });
  h.runner.waitForOwnLogin(st, 'is at its limit.');
  assert.equal(h.runner.get(thread.id).waitingForRoom?.until, new Date(START + 2 * HOUR + MIN).toISOString(), "Claude's two hours, not Gemini's four");
});

test("a pinned agy thread whose model is changed while it waits on the group it ran out of carries on when that group's hold ends", async () => {
  const agyLogin: Account = { ...listedLogin('antigravity-main', 'antigravity', agyBoth), defaultModel: 'gemini-4-neon' };
  const adapter = new FakeAdapter('antigravity');
  const h = agyStore({ logins: [agyLogin], pools: [], adapters: { antigravity: adapter }, windows: {} });
  const { thread } = h.runner.create({ text: 'go', accountId: 'antigravity-main', model: 'claude-sonnet-5-5' });
  adapter.last.init();
  limit(adapter.last);
  await tick();
  assert.ok(h.runner.get(thread.id).waitingForRoom, 'waiting on the guessed 30 minutes');
  h.runner.update({ threadId: thread.id, model: 'gemini-4-neon' });
  h.clock.advance(5 * MIN);
  const noReset = (claude5: number) => agyWindows({ gemW: 80, gem5: 80, claudeW: 100, claude5 }).map((w) => (w.title === '5-hour Claude and GPT' ? { ...w, resetsAt: undefined } : w));
  h.runner.recordReading(h.store, 'antigravity-main', { windows: noReset(0), full: true, blocked: false, aside: agyAside });
  h.runner.recordReading(h.store, 'antigravity-main', { windows: noReset(100), full: true, blocked: false, aside: agyAside });
  await tick();
  await tick();
  assert.equal(h.runner.get(thread.id).waitingForRoom, undefined, "its wait ended with Claude's hold, not at the guessed 30 minutes");
});

// ---- Pool model fallback by default & Claude Fable-only limit isolation (12 Dec 2026)

test('a normal pool thread on Fable hitting a Fable-only limit keeps the login unblocked, switches to Opus and carries on', async () => {
  const models = [modelChoice('fable', 'claude-fable-5-2'), modelChoice('opus', 'claude-opus-5-5')];
  // Even before usage.json reads Weekly Fable at 0% (e.g. hit during compaction with no rate_limit_event),
  // matching "You've hit your Fable limit" isolates the limit to Weekly Fable and carries on with Opus.
  const accounts = [{ ...listedLogin('claude-1', 'claude', models), defaultModel: 'opus', usage: fableRoom(5) }];
  const h = poolHarness({ accounts, pools: [{ id: 'main', title: 'Main', accountIds: ['claude-1'] }] });
  const { thread } = h.runner.create({ text: 'Check drain', poolId: 'main', model: 'fable' });
  h.adapter.last.init();
  h.adapter.last.result(
    'failed',
    undefined,
    "You've hit your Fable limit · resets Dec 17 at 9am (America/Los_Angeles). Switch to another model.",
    { errorKind: 'usageLimit' },
  );
  await tick();
  assert.equal(h.records.some(([, r]) => r.blocked), false, 'Fable-only limit must never block the whole Claude login');
  const recorded = h.records.find(([, r]) => r.windows.some((w) => w.title === 'Weekly Fable' && w.remainingPercent === 0));
  assert.ok(recorded, 'records Weekly Fable at 0%');
  assert.equal(h.runner.get(thread.id).waitingForRoom, undefined, 'carries on immediately instead of waiting');
  assert.equal(h.runner.get(thread.id).accountId, 'claude-1');
  assert.equal(h.adapter.last.opts.model, undefined, 'switched to CLI default Opus');
  assert.match(notes(h, thread.id).join('\n'), /^Out of Fable: now on opus\.\nclaude-1 ran out of its weekly Fable allowance\. The pool carried on with opus on the same login\.\nModel: fable → opus\.\nFable back: /m);
});

test('a normal pool thread on Fable spills to Codex when every Claude login is out of room', async () => {
  const claudeModels = [modelChoice('fable', 'claude-fable-5-2'), modelChoice('opus', 'claude-opus-5-5')];
  const codexModels = [modelChoice('gpt-6.2-sol')];
  const accounts = [
    { ...listedLogin('claude-1', 'claude', claudeModels), defaultModel: 'opus', usage: room(90, 60) },
    { ...listedLogin('codex-main', 'codex', codexModels), defaultModel: 'gpt-6.2-sol', usage: room(99) },
  ];
  const h = poolHarness({ accounts, pools: [{ id: 'main', title: 'Main', accountIds: ['claude-1', 'codex-main'] }] });
  const { thread } = h.runner.create({ text: 'Run sweep', poolId: 'main', model: 'fable' });
  h.adapter.last.init();
  h.setUsage('claude-1', room(0, 60, true));
  limit(h.adapter.last);
  await tick();
  assert.equal(h.runner.get(thread.id).accountId, 'codex-main', 'spills to Codex instead of waiting for Fable');
  assert.equal(h.runner.get(thread.id).waitingForRoom, undefined);
  assert.equal(h.codex.sessions.length, 1);
});

test('a pool thread already waiting on Fable wakes onto Opus once the Claude login has general room', async () => {
  const models = [modelChoice('fable', 'claude-fable-5-2'), modelChoice('opus', 'claude-opus-5-5')];
  const accounts = [{ ...listedLogin('claude-4', 'claude', models), defaultModel: 'opus', usage: fableRoom(0) }];
  const h = poolHarness({ accounts, pools: [{ id: 'main', title: 'Main', accountIds: ['claude-4'] }] });
  // Simulate a thread saved with waitingForRoom from an older runner before pool fallback existed.
  const { thread } = h.runner.create({ text: 'Watchdog', accountId: 'claude-4', model: 'fable' });
  h.adapter.last.init();
  h.adapter.last.result('failed', undefined, "You've hit your Fable limit", { errorKind: 'usageLimit' });
  await tick();
  const st = h.runner.threads.get(thread.id)!;
  st.rec.poolId = 'main';
  st.rec.waitingForRoom = { until: new Date(START + 61 * MIN).toISOString(), accountId: 'claude-4' };
  h.runner.armRoomTimer();
  await tick();
  assert.equal(h.runner.get(thread.id).waitingForRoom, undefined, 'woke immediately onto Opus');
  assert.equal(h.runner.get(thread.id).model, undefined, 'cleared exhausted Fable for Opus default');
  assert.equal(h.adapter.sessions.length, 2);
});

test('strict schedule across two Fable-exhausted Claude logins waits instead of bouncing', async () => {
  const models = [modelChoice('fable', 'claude-fable-5-2'), modelChoice('opus', 'claude-opus-5-5')];
  const accounts = [
    { ...listedLogin('claude-1', 'claude', models), defaultModel: 'opus', usage: fableRoom(5) },
    { ...listedLogin('claude-2', 'claude', models), defaultModel: 'opus', usage: fableRoom(5) },
  ];
  const h = poolHarness({ accounts, pools: [{ id: 'main', title: 'Main', accountIds: ['claude-1', 'claude-2'] }] });
  const { thread } = h.runner.create({ text: 'Strict Fable', origin: 'schedule', poolId: 'main', model: 'fable', modelFallback: false });
  h.adapter.last.init();
  h.adapter.last.result('failed', undefined, "You've hit your Fable limit", { errorKind: 'usageLimit' });
  await tick();
  // Moved to second Claude login (still Fable).
  assert.equal(h.adapter.sessions.length, 2);
  h.adapter.last.init();
  h.adapter.last.result('failed', undefined, "You've hit your Fable limit", { errorKind: 'usageLimit' });
  await tick();
  // Both logins exhausted for Fable -> waits instead of bouncing back to claude-1.
  assert.equal(h.adapter.sessions.length, 2, 'must not bounce back to first exhausted login');
  assert.ok(h.runner.get(thread.id).waitingForRoom, 'waits for Fable reset');
});

test('a Haiku model limit switches off Haiku instead of looping on the same login', async () => {
  const models = [modelChoice('haiku', 'claude-haiku-4-5'), modelChoice('opus', 'claude-opus-5-5')];
  const accounts = [{ ...listedLogin('claude-1', 'claude', models), defaultModel: 'opus', usage: room(90) }];
  const h = poolHarness({ accounts, pools: [{ id: 'main', title: 'Main', accountIds: ['claude-1'] }] });
  const { thread } = h.runner.create({ text: 'Quick check', poolId: 'main', model: 'haiku' });
  h.adapter.last.init();
  h.adapter.last.result('failed', undefined, "You've hit your Haiku limit", { errorKind: 'usageLimit' });
  await tick();
  assert.equal(h.runner.get(thread.id).model, undefined, 'switched to Opus default instead of retrying Haiku');
  assert.equal(h.adapter.sessions.length, 2);
});

test('a genuine general weekly limit blocks the whole login even when Weekly Fable is already at 0%', async () => {
  const models = [modelChoice('fable', 'claude-fable-5-2'), modelChoice('opus', 'claude-opus-5-5')];
  const accounts = [{ ...listedLogin('claude-1', 'claude', models), defaultModel: 'opus', usage: fableRoom(0) }];
  const h = poolHarness({ accounts, pools: [{ id: 'main', title: 'Main', accountIds: ['claude-1'] }] });
  const { thread } = h.runner.create({ text: 'Strict Fable', origin: 'schedule', poolId: 'main', model: 'fable', modelFallback: false });
  h.adapter.last.init();
  h.adapter.last.result('failed', undefined, "You've hit your weekly limit", { errorKind: 'usageLimit' });
  await tick();
  assert.equal(h.records.some(([, r]) => r.blocked), true, 'general weekly limit blocks the whole login');
  assert.ok(h.runner.get(thread.id).waitingForRoom);
});

test('a pinned Fable thread waits for the Weekly Fable reset rather than the healthy 5-hour window', async () => {
  const models = [modelChoice('fable', 'claude-fable-5-2'), modelChoice('opus', 'claude-opus-5-5')];
  const fableReset = new Date(START + 24 * 60 * MIN).toISOString();
  const usage: NonNullable<Account['usage']> = {
    readAt: new Date(START).toISOString(),
    source: 'live',
    windows: [
      { kind: 'five_hour', title: '5-hour', remainingPercent: 90, resetsAt: new Date(START + 60 * MIN).toISOString() },
      { kind: 'weekly', title: 'Weekly', remainingPercent: 40, resetsAt: fableReset },
      { kind: 'weekly_model', title: 'Weekly Fable', remainingPercent: 0, resetsAt: fableReset },
    ],
  };
  const accounts = [{ ...listedLogin('claude-1', 'claude', models), defaultModel: 'opus', usage }];
  const h = poolHarness({ accounts, pools: [] });
  const { thread } = h.runner.create({ text: 'Pinned Fable', accountId: 'claude-1', model: 'fable' });
  h.adapter.last.init();
  h.adapter.last.result('failed', undefined, "You've hit your Fable limit", { errorKind: 'usageLimit' });
  await tick();
  assert.equal(h.runner.get(thread.id).waitingForRoom?.until, new Date(Date.parse(fableReset) + MIN).toISOString(), 'waits for Fable reset, not 1h 5-hour window');
});

test('a new Fable thread with a Claude provider hint falls back to Opus on Claude before Codex', () => {
  const claudeModels = [modelChoice('fable', 'claude-fable-5-2'), modelChoice('opus', 'claude-opus-5-5')];
  const codexModels = [modelChoice('gpt-6.2-sol')];
  const accounts = [
    { ...listedLogin('codex-main', 'codex', codexModels), defaultModel: 'gpt-6.2-sol', usage: room(99) },
    { ...listedLogin('claude-1', 'claude', claudeModels), defaultModel: 'opus', usage: fableRoom(0) },
  ];
  const h = poolHarness({ accounts, pools: [{ id: 'main', title: 'Main', accountIds: ['codex-main', 'claude-1'] }] });
  const { thread } = h.runner.create({ text: 'Keep Claude', poolId: 'main', provider: 'claude', model: 'fable' });
  assert.equal(thread.accountId, 'claude-1', 'stays on Claude with Opus instead of jumping to Codex');
  assert.equal(h.adapter.last.opts.model, undefined);
});

test('a pinned thread with a timeless 0% Weekly Fable window retries after UNKNOWN_WAIT_MS instead of looping waits forever', async () => {
  const models = [modelChoice('fable', 'claude-fable-5-2'), modelChoice('opus', 'claude-opus-5-5')];
  const usage: NonNullable<Account['usage']> = {
    readAt: new Date(START).toISOString(),
    source: 'live',
    windows: [
      { kind: 'weekly', title: 'Weekly', remainingPercent: 40, resetsAt: new Date(START + 24 * 60 * MIN).toISOString() },
      { kind: 'weekly_model', title: 'Weekly Fable', remainingPercent: 0 },
    ],
  };
  const accounts = [{ ...listedLogin('claude-1', 'claude', models), defaultModel: 'opus', usage }];
  const h = poolHarness({ accounts, pools: [] });
  const { thread } = h.runner.create({ text: 'Pinned timeless', accountId: 'claude-1', model: 'fable' });
  h.adapter.last.init();
  limit(h.adapter.last);
  await tick();
  assert.ok(h.runner.get(thread.id).waitingForRoom, 'waits UNKNOWN_WAIT_MS');
  h.clock.advance(32 * MIN);
  await tick();
  assert.equal(h.runner.get(thread.id).waitingForRoom, undefined, 'retries instead of renewing the wait forever');
  assert.equal(h.adapter.sessions.length, 2);
});

test('switching email in a Claude login folder clears its previous Claude model hold', async () => {
  const models = [modelChoice('fable', 'claude-fable-5-2'), modelChoice('opus', 'claude-opus-5-5')];
  const resetAt = new Date(START + 24 * 60 * MIN).toISOString();
  const base: Account = { ...listedLogin('claude-1', 'claude', models), email: 'old@example.com', defaultModel: 'opus', usage: room(90) };
  const h = poolHarness({ accounts: [base], pools: [{ id: 'main', title: 'Main', accountIds: ['claude-1'] }] });
  h.runner.create({ text: 'Fable', poolId: 'main', model: 'fable' });
  h.adapter.last.init();
  h.adapter.last.result('failed', undefined, "You've hit your Fable limit", { errorKind: 'usageLimit' });
  await tick();
  assert.ok(h.runner.claudeModelDry.has('claude-1'), 'hold recorded for old email');
  let recorded: UsageReading | undefined;
  h.runner.recordReading(
    { record: (_id, r) => { recorded = r; } },
    'claude-1',
    { email: 'new@example.com', windows: [{ kind: 'weekly', title: 'Weekly', remainingPercent: 90, resetsAt: resetAt }, { kind: 'weekly_model', title: 'Weekly Fable', remainingPercent: 95, resetsAt: resetAt }], blocked: false },
  );
  assert.equal(h.runner.claudeModelDry.has('claude-1'), false, 'email switch clears old model hold');
  assert.equal(recorded?.windows.find((w) => w.title === 'Weekly Fable')?.remainingPercent, 95, 'new email keeps healthy Fable room');
});

test('a "5-hour limit reached" message blocks the whole login even when Weekly Fable is already at 0%', async () => {
  const models = [modelChoice('fable', 'claude-fable-5-2'), modelChoice('opus', 'claude-opus-5-5')];
  const accounts = [{ ...listedLogin('claude-1', 'claude', models), defaultModel: 'opus', usage: fableRoom(0) }];
  const h = poolHarness({ accounts, pools: [{ id: 'main', title: 'Main', accountIds: ['claude-1'] }] });
  const { thread } = h.runner.create({ text: 'Strict Fable', origin: 'schedule', poolId: 'main', model: 'fable', modelFallback: false });
  h.adapter.last.init();
  h.adapter.last.result('failed', undefined, '5-hour limit reached', { errorKind: 'usageLimit' });
  await tick();
  assert.equal(h.records.some(([, r]) => r.blocked), true, 'five-hour rejection blocks the whole login');
  assert.ok(h.runner.get(thread.id).waitingForRoom);
});

test('a strict pool schedule with a timeless 0% Weekly Fable window retries after UNKNOWN_WAIT_MS instead of looping waits forever', async () => {
  const models = [modelChoice('fable', 'claude-fable-5-2'), modelChoice('opus', 'claude-opus-5-5')];
  const usage: NonNullable<Account['usage']> = {
    readAt: new Date(START).toISOString(),
    source: 'live',
    windows: [
      { kind: 'weekly', title: 'Weekly', remainingPercent: 40, resetsAt: new Date(START + 24 * 60 * MIN).toISOString() },
      { kind: 'weekly_model', title: 'Weekly Fable', remainingPercent: 0 },
    ],
  };
  const accounts = [{ ...listedLogin('claude-1', 'claude', models), defaultModel: 'opus', usage }];
  const h = poolHarness({ accounts, pools: [{ id: 'main', title: 'Main', accountIds: ['claude-1'] }] });
  const { thread } = h.runner.create({ text: 'Strict timeless', origin: 'schedule', poolId: 'main', model: 'fable', modelFallback: false });
  h.adapter.last.init();
  limit(h.adapter.last);
  await tick();
  assert.ok(h.runner.get(thread.id).waitingForRoom, 'waits UNKNOWN_WAIT_MS');
  h.clock.advance(32 * MIN);
  await tick();
  assert.equal(h.runner.get(thread.id).waitingForRoom, undefined, 'retries instead of renewing the wait forever');
  assert.equal(h.adapter.last.sent.at(-1)?.text, CARRY_ON_BACK);
});

test('a model-scoped Fable message that also mentions "weekly limit" stays Fable-only and switches to Opus', async () => {
  const models = [modelChoice('fable', 'claude-fable-5-2'), modelChoice('opus', 'claude-opus-5-5')];
  const accounts = [{ ...listedLogin('claude-1', 'claude', models), defaultModel: 'opus', usage: fableRoom(5) }];
  const h = poolHarness({ accounts, pools: [{ id: 'main', title: 'Main', accountIds: ['claude-1'] }] });
  const { thread } = h.runner.create({ text: 'Check', poolId: 'main', model: 'fable' });
  h.adapter.last.init();
  h.adapter.last.result('failed', undefined, "You've hit your Fable limit (weekly limit reached)", { errorKind: 'usageLimit' });
  await tick();
  assert.equal(h.records.some(([, r]) => r.blocked), false, 'explicit Fable limit must not block whole login');
  assert.equal(h.runner.get(thread.id).waitingForRoom, undefined);
  assert.equal(h.runner.get(thread.id).model, undefined, 'cleared Fable for CLI default Opus');
  assert.equal(h.adapter.last.opts.model, undefined, 'replacement session runs Opus, not Fable');
  assert.equal(h.adapter.sessions.length, 2);
});

test('a text-only Fable limit naming an absolute reset time uses that reset instead of a 30-minute guess', async () => {
  const models = [modelChoice('fable', 'claude-fable-5-2'), modelChoice('opus', 'claude-opus-5-5')];
  // START is 2026-10-26T12:00:00.000Z (PDT = UTC-7); Oct 29 at 9am America/Los_Angeles is 2026-10-29T16:00:00.000Z.
  const accounts = [{ ...listedLogin('claude-1', 'claude', models), defaultModel: 'opus', usage: room(90) }];
  const h = poolHarness({ accounts, pools: [] });
  const { thread } = h.runner.create({ text: 'Pinned Fable', accountId: 'claude-1', model: 'fable' });
  h.adapter.last.init();
  h.adapter.last.result(
    'failed',
    undefined,
    "You've hit your Fable limit · resets Oct 29 at 9am (America/Los_Angeles). Switch to another model.",
    { errorKind: 'usageLimit' },
  );
  await tick();
  assert.equal(h.runner.get(thread.id).waitingForRoom?.until, '2026-10-29T16:01:00.000Z');
});

// ------------------------------------------------------- folders kept on a pool

// ~/clients kept on Client work (claude-3), with Main (claude-main, Codex)
// beside it.
function keptHarness(keep = true, adapters?: Record<string, FakeAdapter>) {
  const clients = tmpDir();
  const pools: Pool[] = [
    { id: 'main', title: 'Main', accountIds: ['claude-main', 'codex-main'] },
    { id: 'client', title: 'Client work', accountIds: ['claude-3'], folders: [clients], ...(keep ? { keepThreads: true as const } : {}) },
  ];
  const h = poolHarness({ pools, ...(adapters ? { adapters } : {}) });
  return { ...h, clients, pools };
}
const refused = (e: RpcError) => e.code === -32602 && /stays on Client work/.test(e.message);

test("a folder's threads can't be moved off the pool that keeps them, and nothing else changes", () => {
  const h = keptHarness();
  const { id } = h.runner.create({ text: 'x', cwd: h.clients }).thread;
  assert.equal(h.runner.get(id).poolId, 'client');
  for (const change of [{ poolId: 'main' }, { accountId: 'claude-main' }, { accountId: 'codex-main', carryOn: true }, { accountId: 'claude-main', byAgent: true }]) {
    assert.throws(() => h.runner.update({ threadId: id, title: 'Renamed', ...change }), refused, JSON.stringify(change));
  }
  const t = h.runner.get(id);
  assert.deepEqual([t.poolId, t.accountId], ['client', 'claude-3']);
  assert.notEqual(t.title, 'Renamed');
  // Its own pool's login is fine, and so is going back to the pool.
  assert.equal(h.runner.update({ threadId: id, accountId: 'claude-3' }).thread.poolId, undefined);
  assert.equal(h.runner.update({ threadId: id, poolId: 'client' }).thread.poolId, 'client');
});

test('a kept thread stays kept after it moves to another folder', () => {
  const h = keptHarness();
  const { id } = h.runner.create({ text: 'x', cwd: h.clients }).thread;
  h.runner.update({ threadId: id, cwd: tmpDir() });
  assert.throws(() => h.runner.update({ threadId: id, poolId: 'main' }), refused);
});

test('with the switch off, a folder only decides where its threads start', () => {
  const h = keptHarness(false);
  const { id } = h.runner.create({ text: 'x', cwd: h.clients }).thread;
  assert.equal(h.runner.get(id).poolId, 'client');
  assert.equal(h.runner.update({ threadId: id, poolId: 'main' }).thread.poolId, 'main');
  assert.equal(h.runner.create({ text: 'y', cwd: h.clients, accountId: 'claude-main' }).thread.accountId, 'claude-main');
});

test('a new thread in a kept folder runs on its pool whatever login, pool or model was named', () => {
  const h = keptHarness();
  for (const named of [{ accountId: 'claude-main' }, { poolId: 'main' }, { model: 'gpt-6-luna' }, { accountId: 'claude-main', origin: 'schedule' as const, scheduleId: 's1' }]) {
    const { thread } = h.runner.create({ text: 'x', cwd: h.clients, ...named });
    assert.deepEqual([thread.poolId, thread.accountId], ['client', 'claude-3'], JSON.stringify(named));
  }
  const { id } = h.runner.create({ text: 'x', cwd: h.clients, poolId: 'main' }).thread;
  assert.ok(notes(h, id).some((n) => n.includes("kept on Client work")), notes(h, id).join());
  assert.equal(h.runner.create({ text: 'x', cwd: h.clients, accountId: 'claude-3' }).thread.poolId, undefined, 'its own login still pins');
});

test('a kept thread at its limit waits, though another pool has room', async () => {
  const h = keptHarness();
  h.setUsage('claude-main', room(90));
  h.setUsage('claude-3', room(50, 60));
  const { id } = h.runner.create({ text: 'x', cwd: h.clients }).thread;
  h.adapter.last.init();
  h.setUsage('claude-3', room(0, 60, true));
  limit(h.adapter.last);
  await tick();
  const t = h.runner.get(id);
  assert.ok(t.waitingForRoom);
  assert.equal(t.accountId, 'claude-3');
});

test('turning the switch on brings a thread already elsewhere onto the pool at its next turn, room or not', async () => {
  const h = keptHarness(false);
  const { id } = h.runner.create({ text: 'x', cwd: h.clients, accountId: 'claude-main' }).thread;
  h.adapter.last.init();
  h.adapter.last.result('completed');
  await tick();
  h.setUsage('claude-3', room(0, 60, true));
  await h.runner.savePools(h.pools.map((p) => (p.id === 'client' ? { ...p, keepThreads: true } : p)));
  h.runner.send(id, 'more');
  await tick();
  const t = h.runner.get(id);
  assert.deepEqual([t.poolId, t.accountId], ['client', 'claude-3']);
  assert.equal(h.adapter.last.opts.account.id, 'claude-3', 'nothing ran on the old login');
});

test("a worktree of a kept repo is kept, and a kept thread can't go to another machine", async () => {
  const h = keptHarness();
  const slot = tmpDir();
  assert.equal(h.runner.keptPoolFor(slot), undefined);
  assert.equal(h.runner.keptPoolFor(slot, path.join(h.clients, 'acme'))?.pool.id, 'client');
  const { id } = h.runner.create({ text: 'x', cwd: h.clients }).thread;
  await assert.rejects(() => h.runner.describeForMove(id, 0), /can't move to another machine/);
});

test('pools.save from a client that leaves keepThreads out keeps it; false turns it off', async () => {
  const h = keptHarness();
  const kept = () => h.runner.pools().find((p) => p.id === 'client')?.keepThreads;
  const plain = h.pools.map(({ keepThreads: _k, ...p }) => p);
  await h.runner.savePools(plain);
  assert.equal(kept(), true);
  await h.runner.savePools(plain.map((p) => ({ ...p, keepThreads: false })));
  assert.equal(kept(), undefined);
  // With no folders there's nothing to keep.
  await h.runner.savePools([{ id: 'client', title: 'Client work', accountIds: ['claude-3'], keepThreads: true }]);
  assert.equal(kept(), undefined);
});

// Codex's and Gemini's reviews, 22 Dec 2026: ways round the switch.
const turnOn = (h: ReturnType<typeof keptHarness>) => h.runner.savePools(h.pools.map((p) => (p.id === 'client' ? { ...p, keepThreads: true } : p)));
const finishTurn = async (h: ReturnType<typeof keptHarness>) => {
  h.adapter.last.init();
  h.adapter.last.result('completed');
  await tick();
};

test('a thread moved out before its next turn after the switch is still kept', async () => {
  const h = keptHarness(false);
  const { id } = h.runner.create({ text: 'x', cwd: h.clients }).thread;
  await finishTurn(h);
  await turnOn(h);
  h.runner.update({ threadId: id, cwd: tmpDir() });
  assert.throws(() => h.runner.update({ threadId: id, poolId: 'main' }), refused);
});

test('with a turn running elsewhere when the switch goes on, a message waits for the turn that moves it', async () => {
  const h = keptHarness(false);
  const { id } = h.runner.create({ text: 'x', cwd: h.clients, accountId: 'claude-main' }).thread;
  const old = h.adapter.last;
  old.init();
  await turnOn(h);
  h.runner.send(id, 'client secret');
  await tick();
  assert.equal(h.runner.mustGet(id).rec.queue.length, 1);
  old.result('completed');
  await tick();
  assert.equal(h.adapter.last.opts.account.id, 'claude-3');
  assert.ok(h.adapter.last.sent.some((m) => m.text.includes('client secret')));
  assert.ok(!old.sent.some((m) => m.text.includes('client secret')));
});

test('editing a message goes back on the kept pool, not the login it was on', async () => {
  const h = keptHarness(false);
  h.adapter.rewind = async (req) => (h.adapter.rewound.push(req), { fresh: true });
  const { id } = h.runner.create({ text: 'x', cwd: h.clients, accountId: 'claude-main' }).thread;
  await finishTurn(h);
  await turnOn(h);
  await h.runner.editMessage(id, userMessages(h, id)[0].seq, 'y');
  await tick();
  assert.deepEqual(h.adapter.rewound, []);
  assert.equal(h.adapter.last.opts.account.id, 'claude-3');
  assert.ok(h.adapter.last.sent.some((m) => m.text.includes('y')));
});

test("a turn whose gone folder lands it in a kept one runs on that folder's pool", async () => {
  const h = keptHarness();
  h.runner.cfg.defaults.cwd = h.clients;
  const gone = tmpDir();
  const { id } = h.runner.create({ text: 'x', cwd: gone, accountId: 'claude-main' }).thread;
  await finishTurn(h);
  h.runner.releaseSession(h.runner.mustGet(id));
  await tick();
  fs.rmSync(gone, { recursive: true });
  h.runner.send(id, 'more');
  await tick();
  const t = h.runner.get(id);
  assert.deepEqual([t.cwd, t.accountId], [h.clients, 'claude-3']);
  assert.equal(h.adapter.last.opts.account.id, 'claude-3');
});

test('a thread waiting for room elsewhere carries on in the kept pool once the switch is on', async () => {
  const h = keptHarness(false);
  h.setUsage('claude-main', room(50, 60));
  const { id } = h.runner.create({ text: 'x', cwd: h.clients, accountId: 'claude-main' }).thread;
  h.adapter.last.init();
  h.setUsage('claude-main', room(0, 60, true));
  limit(h.adapter.last);
  await tick();
  assert.ok(h.runner.get(id).waitingForRoom);
  h.setUsage('claude-3', room(90));
  await turnOn(h);
  await tick();
  const t = h.runner.get(id);
  assert.equal(t.waitingForRoom, undefined);
  assert.deepEqual([t.poolId, t.accountId], ['client', 'claude-3']);
  assert.equal(h.adapter.last.opts.account.id, 'claude-3');
});

test("a live Codex session isn't taken into a folder kept on another pool", async () => {
  const claude = new FakeAdapter();
  const codex = new FakeAdapter('codex', CODEX_FLAGS);
  const h = keptHarness(true, { claude, codex });
  const { id } = h.runner.create({ text: 'x', cwd: tmpDir(), accountId: 'codex-main' }).thread;
  const s = codex.last;
  s.init();
  h.runner.update({ threadId: id, cwd: h.clients });
  assert.deepEqual(s.cwds, []);
  s.result('completed');
  await tick();
  h.runner.send(id, 'more');
  await tick();
  assert.equal(codex.sessions.length, 1);
  assert.equal(claude.last.opts.account.id, 'claude-3');
});

test('what a kept thread starts is kept too, and only its pool reviews it, wherever it went', () => {
  const h = keptHarness();
  const { id } = h.runner.create({ text: 'x', cwd: h.clients }).thread;
  const away = tmpDir();
  h.runner.update({ threadId: id, cwd: away });
  const { rec } = h.runner.mustGet(id);
  const pick = reviewPicker(h.runner, rec);
  assert.equal(pick('codex'), undefined);
  assert.equal(pick('claude')?.id, 'claude-3');
  assert.equal(keptForPool(h.runner, rec), true);
  const made = h.runner.create({ text: 'y', cwd: away, accountId: 'claude-main', ...keptFrom(h.runner, rec) }).thread;
  assert.deepEqual([made.poolId, made.accountId, made.keptPoolId], ['client', 'claude-3', 'client']);
});

test('a message held for a compaction stays off the old login when the switch goes on meanwhile', async () => {
  const h = keptHarness(false);
  const { id } = h.runner.create({ text: 'x', cwd: h.clients, accountId: 'claude-main' }).thread;
  h.adapter.last.init();
  h.adapter.last.out({ kind: 'context', contextTokens: 450_000 });
  h.adapter.last.result('completed');
  h.clock.advance(180 * MIN);
  h.runner.send(id, 'client secret');
  await tick(8);
  const old = h.adapter.last;
  assert.match(old.sent.at(-1)!.text, /^\/compact /);
  await turnOn(h);
  old.result('completed');
  await tick(8);
  assert.ok(!old.sent.some((m) => m.text.includes('client secret')));
  h.runner.send(id, 'again');
  await tick(8);
  assert.equal(h.adapter.last.opts.account.id, 'claude-3');
});

test('nothing is sent to a live CLI on a login the thread was kept off while its turn got ready', async () => {
  const h = keptHarness(false);
  const { id } = h.runner.create({ text: 'x', cwd: h.clients, accountId: 'claude-main' }).thread;
  await finishTurn(h);
  await turnOn(h);
  const old = h.adapter.last;
  const before = old.sent.length;
  assert.throws(() => h.runner.mustGet(id).rt.session!.send({ text: 'client secret', images: [] }), /now kept on Client work/);
  assert.equal(old.sent.length, before);
});

test('a limit on the old login after the switch goes on takes the thread to the kept pool, not along the old one', async () => {
  for (const named of [{ poolId: 'main' }, { accountId: 'claude-main' }]) {
    const h = keptHarness(false);
    const { id } = h.runner.create({ text: 'x', cwd: h.clients, ...named }).thread;
    const s = h.adapter.last;
    s.init();
    await turnOn(h);
    limit(s);
    await tick();
    const t = h.runner.get(id);
    assert.deepEqual([t.poolId, t.accountId], ['client', 'claude-3'], JSON.stringify(named));
    assert.equal(h.adapter.last.opts.account.id, 'claude-3');
  }
});

test('kept on a pool with no login here, a waiting thread says so once and stops', async () => {
  const h = keptHarness(false);
  const { id } = h.runner.create({ text: 'x', cwd: h.clients, accountId: 'claude-main' }).thread;
  h.adapter.last.init();
  h.setUsage('claude-main', room(0, 60, true));
  limit(h.adapter.last);
  await tick();
  h.fake.base = h.fake.base.filter((a) => a.id !== 'claude-3');
  h.runner.cfg.pools = h.pools.map((p) => (p.id === 'client' ? { ...p, keepThreads: true as const } : p));
  h.runner.armRoomTimer();
  h.runner.armRoomTimer();
  await tick();
  assert.equal(h.runner.get(id).waitingForRoom, undefined);
  assert.equal(notes(h, id).filter((n) => /none of its logins are on this machine/.test(n)).length, 1);
});

test('a kept folder is known through a link, and by its repo before the folder its worktrees sit in', () => {
  const h = keptHarness();
  const link = path.join(tmpDir(), 'link');
  fs.symlinkSync(h.clients, link);
  assert.equal(h.runner.create({ text: 'x', cwd: link, accountId: 'claude-main' }).thread.accountId, 'claude-3');
  const slots = tmpDir();
  h.runner.cfg.pools = [...h.pools, { id: 'other', title: 'Other', accountIds: ['codex-main'], folders: [slots], keepThreads: true }];
  assert.equal(h.runner.keptPoolFor(path.join(slots, 'slot-1'), h.clients)?.pool.id, 'client');
});

test("a kept pool whose only agent isn't installed still keeps its folders", async () => {
  const h = keptHarness();
  h.runner.cfg.pools = [h.pools[0]!, { id: 'grok', title: 'Grok', accountIds: ['grok-main'], folders: [h.clients], keepThreads: true }];
  const refuses = () => assert.throws(() => h.runner.create({ text: 'x', cwd: h.clients }), /kept on Grok, and none of its logins/);
  refuses();
  // Saving the list a client sees, which it isn't in, leaves it be.
  await h.runner.savePools([{ ...h.pools[0]!, title: 'Renamed' }]);
  refuses();
});

test("a worktree of a repo goes by the same folder in the repo, before the repo's own pool", () => {
  const h = keptHarness();
  const repo = fs.realpathSync(tmpDir());
  const slot = path.join(tmpDir(), 'slot-1');
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { stdio: 'ignore' });
  git('init');
  fs.mkdirSync(path.join(repo, 'client'));
  fs.writeFileSync(path.join(repo, 'client', 'a'), 'a');
  git('add', '-A');
  git('commit', '-m', 'a');
  git('worktree', 'add', slot);
  h.runner.cfg.pools = [
    { ...h.pools[0]!, folders: [repo], keepThreads: true },
    { ...h.pools[1]!, folders: [path.join(repo, 'client')] },
  ];
  assert.equal(h.runner.keptPoolFor(path.join(slot, 'client'), repo)?.pool.id, 'client');
  assert.equal(h.runner.keptPoolFor(slot, repo)?.pool.id, 'main');
});

test('the switch goes on mid-turn for a login both pools have: a limit waits in the kept one', async () => {
  const h = keptHarness(false);
  h.runner.cfg.pools = [{ ...h.pools[0]!, accountIds: ['claude-3', 'claude-main', 'codex-main'] }, h.pools[1]!];
  h.setUsage('claude-3', room(90, 60));
  h.setUsage('claude-main', room(10));
  const { id } = h.runner.create({ text: 'x', cwd: h.clients, poolId: 'main' }).thread;
  assert.equal(h.runner.get(id).accountId, 'claude-3');
  h.adapter.last.init();
  h.runner.cfg.pools = h.runner.pools().map((p) => (p.id === 'client' ? { ...p, keepThreads: true as const } : p));
  // A model only the old pool has doesn't take it off either.
  assert.equal(h.runner.update({ threadId: id, model: 'gpt-6-luna' }).thread.accountId, 'claude-3');
  h.setUsage('claude-3', room(0, 60, true));
  const started = h.adapter.sessions.length;
  limit(h.adapter.last);
  await tick();
  const t = h.runner.get(id);
  assert.deepEqual([t.poolId, t.accountId], ['client', 'claude-3']);
  assert.ok(t.waitingForRoom);
  assert.equal(h.adapter.sessions.length, started);
});

test('a limit on the old login waits when the kept pool has no room either', async () => {
  const h = keptHarness(false);
  const { id } = h.runner.create({ text: 'x', cwd: h.clients, accountId: 'claude-main' }).thread;
  h.adapter.last.init();
  h.setUsage('claude-3', room(0, 60, true));
  await turnOn(h);
  limit(h.adapter.last);
  await tick();
  const t = h.runner.get(id);
  assert.deepEqual([t.poolId, t.accountId], ['client', 'claude-3']);
  assert.ok(t.waitingForRoom);
  assert.equal(h.adapter.sessions.length, 1);
});
