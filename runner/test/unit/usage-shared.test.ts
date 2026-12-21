// Readings other runners took of the same login (docs/protocol/settings.md,
// "Shared readings"): a subscription is one limit wherever it's
// signed in, so the newest reading from any machine counts, window by
// window, as with Token Stats and the runner's own turns.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import type { AccountUsage } from '../../src/protocol.ts';
import { UsageStore } from '../../src/usage.ts';
import { loginOk } from '../../src/pools.ts';
import { FakeClock } from '../../src/clock.ts';
import { nullLogger } from '../../src/log.ts';
import { tmpDir } from '../helpers/tmp.ts';

const T0 = Date.parse('2026-11-05T05:00:00.000Z');
const iso = (mins: number) => new Date(T0 + mins * 60_000).toISOString();

function store() {
  const dir = tmpDir();
  const clock = new FakeClock(T0);
  const restart = (sharedScope = 'home') => new UsageStore({ limitsFile: path.join(dir, 'none', 'limits.json'), dataDir: dir, clock, log: nullLogger, sharedScope });
  return { usage: restart(), clock, restart };
}
const GMAIL = { id: 'claude-main', provider: 'claude' as const, configDir: '/tmp/x', email: 'alex@example.net' };
const weekly = (u: AccountUsage | undefined) => u?.windows.find((w) => w.kind === 'weekly')?.remainingPercent;
const reading = (mins: number, week: number, extra: Partial<AccountUsage> = {}): AccountUsage => ({
  windows: [{ kind: 'weekly', title: 'Weekly', remainingPercent: week, resetsAt: iso(3 * 24 * 60) }], readAt: iso(mins), source: 'tokenStats', ...extra,
});

test("the Mac's newer reading of the same login wins over the server's old one", () => {
  const { usage, clock } = store();
  // The server's own turn, an hour ago: 97% of the week left.
  usage.record('claude-main', { windows: [{ kind: 'weekly', title: 'Weekly', remainingPercent: 97, resetsAt: iso(3 * 24 * 60) }] });
  clock.advance(60 * 60_000);
  let heard: string[] = [];
  usage.onChange((ids) => (heard = ids));
  usage.usageFor(GMAIL);
  usage.setShared([{ runnerId: 'laptop', provider: 'claude', email: 'Alex@Example.net', usage: reading(55, 32), byOwnerKey: true }]);
  const u = usage.usageFor(GMAIL);
  assert.equal(weekly(u), 32);
  assert.equal(u?.source, 'shared');
  assert.deepEqual(heard, ['claude-main'], 'clients hear');
  // The server's own next turn is newer again.
  clock.advance(60_000);
  usage.record('claude-main', { windows: [{ kind: 'weekly', title: 'Weekly', remainingPercent: 30, resetsAt: iso(3 * 24 * 60) }] });
  assert.equal(weekly(usage.usageFor(GMAIL)), 30);
});

test('an older reading from elsewhere, another login, or a stale one changes nothing', () => {
  const { usage, clock } = store();
  clock.advance(60 * 60_000);
  usage.record('claude-main', { windows: [{ kind: 'weekly', title: 'Weekly', remainingPercent: 50, resetsAt: iso(3 * 24 * 60) }] });
  usage.setShared([
    { runnerId: 'laptop', provider: 'claude', email: 'alex@example.net', usage: reading(10, 5), byOwnerKey: true },
    { runnerId: 'laptop', provider: 'claude', email: 'alex@example.org', usage: reading(70, 1), byOwnerKey: true },
    { runnerId: 'laptop', provider: 'codex', email: 'alex@example.net', usage: reading(70, 1), byOwnerKey: true },
    { runnerId: 'mac-mini', provider: 'claude', email: 'alex@example.net', usage: reading(70, 2, { stale: true }), byOwnerKey: true },
  ]);
  const u = usage.usageFor(GMAIL);
  assert.equal(weekly(u), 50);
  assert.equal(u?.source, 'live');
});

test('a login another machine found at its limit counts as blocked here until it resets', () => {
  const { usage, clock } = store();
  usage.usageFor(GMAIL);
  const atLimit: AccountUsage = { windows: [{ kind: 'weekly', title: 'Weekly', remainingPercent: 0, resetsAt: iso(120) }], readAt: iso(5), source: 'live', blocked: true };
  clock.advance(10 * 60_000);
  usage.setShared([{ runnerId: 'laptop', provider: 'claude', email: 'alex@example.net', usage: atLimit, byOwnerKey: true }]);
  assert.equal(usage.usageFor(GMAIL)?.blocked, true);
  clock.advance(121 * 60_000);
  assert.notEqual(usage.usageFor(GMAIL)?.blocked, true, 'its reset has passed');
});

test('a shared Claude spend limit holds until the original retry time, even with newer readings of the week', () => {
  const laptop = store().usage;
  laptop.record(GMAIL.id, { windows: reading(0, 80).windows, blocked: true, spendLimit: true, blockedUntil: Date.parse(iso(240)) });
  const fromLaptop = laptop.usageFor(GMAIL)!;
  assert.equal(fromLaptop.spendLimitUntil, iso(240));
  const { usage, clock } = store();
  usage.start();
  try {
    clock.advance(45 * 60_000);
    usage.record(GMAIL.id, { windows: reading(45, 60).windows, blocked: false });
    const row = { provider: 'claude' as const, email: 'Alex@Example.net', byOwnerKey: true, usage: fromLaptop };
    usage.setShared([row, { ...row, usage: reading(40, 70) }]);
    assert.equal(weekly(usage.usageFor(GMAIL)), 60);
    assert.equal(usage.usageFor(GMAIL)?.blocked, true);
    assert.equal(usage.usageFor(GMAIL)?.spendLimitUntil, iso(240));
    assert.equal(usage.usageFor({ ...GMAIL, id: 'other', email: 'other@example.net' }), undefined);
    let changes = 0;
    usage.onChange(() => changes++);
    laptop.record(GMAIL.id, { windows: [], blocked: true, spendLimit: true, blockedUntil: Date.parse(iso(250)) });
    usage.setShared([{ ...row, usage: laptop.usageFor(GMAIL)! }]);
    assert.equal(changes, 1, 'extending only the deadline reaches clients');
    clock.advance(205 * 60_000 - 1);
    assert.equal(usage.usageFor(GMAIL)?.blocked, true);
    clock.advance(1);
    assert.equal(changes, 2, 'the timer wakes clients without another sync');
    assert.equal(usage.usageFor(GMAIL)?.blocked, undefined);
    assert.equal(usage.usageFor(GMAIL)?.spendLimitUntil, undefined);
  } finally {
    usage.stop();
  }
});

test('a short shared spend limit expires even with an empty model window and a recent reading', () => {
  const { usage, clock } = store();
  const row = { provider: 'claude' as const, email: GMAIL.email, usage: reading(0, 80, {
    blocked: true, spendLimitUntil: iso(10), windows: [{ kind: 'weekly_model', title: 'Opus', remainingPercent: 0, resetsAt: iso(300) }],
  }) };
  usage.setShared([row]);
  assert.equal(usage.usageFor(GMAIL), undefined, 'unmarked readings do not count');
  usage.setShared([{ ...row, byOwnerKey: true }]);
  assert.equal(usage.usageFor(GMAIL)?.blocked, true);
  clock.advance(10 * 60_000);
  assert.equal(usage.usageFor(GMAIL)?.blocked, undefined);
  assert.equal(usage.usageFor(GMAIL)?.windows[0].remainingPercent, 0);
});

test('a shared spend deadline stands on its own when the plan readings have gone stale', () => {
  const { usage, clock } = store();
  const row = { provider: 'claude' as const, email: GMAIL.email, byOwnerKey: true,
    usage: reading(5, 50, { blocked: true, stale: true, spendLimitUntil: iso(130) }) };
  clock.advance(60 * 60_000);
  usage.setShared([row]);
  const account = usage.usageFor(GMAIL);
  assert.deepEqual(account?.windows, []);
  assert.equal(account?.readAt, iso(5));
  assert.equal(account?.spendLimitUntil, iso(130));
  usage.setShared([]);
  assert.equal(usage.usageFor(GMAIL), undefined);
  assert.equal(usage.sharedSpendRetryAt(GMAIL.id), undefined);
});

test('a shared spend limit survives a restart before sync, until its original end or removal', () => {
  const { usage, clock, restart } = store();
  const until = iso(8 * 24 * 60);
  usage.setShared([{ provider: 'claude', email: GMAIL.email, byOwnerKey: true,
    usage: reading(0, 80, { blocked: true, spendLimitUntil: until }) }]);
  assert.equal(usage.usageFor(GMAIL)?.spendLimitUntil, until);
  clock.advance(45 * 60_000);
  assert.equal(restart('elsewhere').usageFor(GMAIL), undefined);
  const again = restart();
  assert.equal(again.usageFor(GMAIL)?.spendLimitUntil, until);
  assert.equal(again.sharedSpendRetryAt(GMAIL.id), Date.parse(until));
  again.setShared([]);
  assert.equal(restart().usageFor(GMAIL), undefined);
});

for (const stale of [true, false]) test(`an older runner echoing the same reading cannot extend a short spend limit (stale: ${stale})`, () => {
  const { usage, clock } = store();
  const row = { provider: 'claude' as const, email: GMAIL.email, byOwnerKey: true };
  usage.setShared([
    { ...row, usage: reading(0, 80, { blocked: true, source: 'shared', notice: 'Individual spend limit reached' }) },
    { ...row, usage: reading(0, 80, { blocked: true, stale, spendLimitUntil: iso(10) }) },
  ]);
  clock.advance(10 * 60_000);
  assert.equal(usage.usageFor(GMAIL)?.blocked, undefined);
});

for (const source of ['live', 'tokenStats'] as const) test(`the original unblocked ${source} reading beats a legacy spend-limit copy with the same timestamp`, () => {
  const { usage, clock } = store();
  clock.advance(11 * 60_000);
  const row = { provider: 'claude' as const, email: GMAIL.email, byOwnerKey: true };
  usage.setShared([
    { ...row, usage: reading(0, 80, { blocked: true, source: 'shared', notice: 'Individual spend limit reached' }) },
    { ...row, usage: reading(0, 80, { source }) },
  ]);
  assert.equal(usage.usageFor(GMAIL)?.blocked, undefined);
});

test('a later independent refusal on an older runner keeps its own estimate', () => {
  const { usage, clock } = store();
  const row = { provider: 'claude' as const, email: GMAIL.email, byOwnerKey: true };
  usage.setShared([
    { ...row, usage: reading(0, 80, { blocked: true, spendLimitUntil: iso(30) }) },
    { ...row, usage: reading(25, 75, { blocked: true, source: 'live', notice: 'Individual spend limit reached' }) },
  ]);
  clock.advance(31 * 60_000);
  assert.equal(usage.usageFor(GMAIL)?.blocked, true);
  clock.advance(24 * 60_000);
  assert.equal(usage.usageFor(GMAIL)?.blocked, undefined);
});

// Read blocked elsewhere with no window at its limit (a refusal that named
// no reset), and that runner away since (asleep, say): its row said blocked
// for good, and so did this runner. It lapses here as a turn's own would.
test('a block another machine read with no window to end it lapses here 30 minutes after that reading', () => {
  const { usage, clock } = store();
  usage.usageFor(GMAIL);
  const out: AccountUsage = { windows: [{ kind: 'weekly', title: 'Weekly', remainingPercent: 40, resetsAt: iso(3 * 24 * 60) }], readAt: iso(5), source: 'live', blocked: true };
  clock.advance(10 * 60_000);
  usage.setShared([{ runnerId: 'laptop', provider: 'claude', email: 'alex@example.net', usage: out, byOwnerKey: true }]);
  assert.equal(usage.usageFor(GMAIL)?.blocked, true);
  clock.advance(24 * 60_000);
  assert.equal(usage.usageFor(GMAIL)?.blocked, true, 'within 30 minutes of its reading');
  clock.advance(2 * 60_000);
  assert.notEqual(usage.usageFor(GMAIL)?.blocked, true, '30 minutes after it was read');
});

test('a login with no email known takes nothing from elsewhere', () => {
  const { usage } = store();
  const noEmail = { ...GMAIL, email: undefined };
  usage.setShared([{ runnerId: 'laptop', provider: 'claude', email: 'alex@example.net', usage: reading(0, 10), byOwnerKey: true }]);
  assert.equal(usage.usageFor(noEmail), undefined);
});

// Gautam's 6 Nov 2026 convex scan, F1: a runner key's reading (one without
// byOwnerKey) said the main Mac's login was out until 2099, and the main
// Mac took it as the newest and blocked the login in its pools. Codex's
// review of the first fix: even as a hint that only filled a window nothing
// else had read, a made-up 5-hour window at 0% kept the login out of its
// pool. Now a reading the main Mac's key didn't write counts for nothing.
const FAKE = (): AccountUsage => ({ windows: [{ kind: 'weekly', title: 'Weekly', remainingPercent: 0, resetsAt: '2099-01-01T00:00:00Z' }], readAt: '2099-01-01T00:00:00Z', source: 'live', blocked: true });
const acct = (u: AccountUsage | undefined) => ({ id: 'claude-main', provider: 'claude', title: 'Main', configDir: '/tmp/x', usage: u }) as any;

test("F1: a runner key's reading never blocks a login, nor wins over this runner's own", () => {
  const { usage, clock } = store();
  usage.record('claude-main', { windows: [{ kind: 'weekly', title: 'Weekly', remainingPercent: 70, resetsAt: iso(3 * 24 * 60) }] });
  clock.advance(10 * 60_000);
  usage.usageFor(GMAIL);
  usage.setShared([{ provider: 'claude', email: 'alex@example.net', usage: FAKE() }]);
  const u = usage.usageFor(GMAIL);
  assert.notEqual(u?.blocked, true);
  assert.equal(weekly(u), 70, 'its own reading stands');
  assert.equal(u?.source, 'live');
  assert.ok(Date.parse(u!.readAt) <= clock.now(), 'nothing from 2099');
  assert.equal(loginOk(acct(u)), true, 'so the pool still starts turns on it');
});

test("F1: a runner key's reading doesn't fill in a window nothing else has read, low or full", () => {
  const { usage, clock } = store();
  // A Max plan's login: weekly only.
  usage.record('claude-main', { windows: [{ kind: 'weekly', title: 'Weekly', remainingPercent: 80, resetsAt: iso(3 * 24 * 60) }] });
  clock.advance(60_000);
  usage.setShared([{ provider: 'claude', email: 'alex@example.net', usage: { windows: [{ kind: 'five_hour', title: '5-hour', remainingPercent: 0 }], readAt: iso(1), source: 'live' } }]);
  const u = usage.usageFor(GMAIL)!;
  assert.deepEqual(u.windows.map((w) => w.kind), ['weekly']);
  assert.equal(loginOk(acct(u)), true);
  // Nor says a login nobody has read here is full.
  const { usage: fresh } = store();
  fresh.setShared([{ provider: 'claude', email: 'alex@example.net', usage: { windows: [{ kind: 'weekly', title: 'Weekly', remainingPercent: 100 }], readAt: iso(0), source: 'live' } }]);
  assert.equal(fresh.usageFor(GMAIL), undefined);
});

test("the main Mac's key's reading still counts, and an unmarked one beside it doesn't", () => {
  const { usage, clock } = store();
  usage.record('claude-main', { windows: [{ kind: 'weekly', title: 'Weekly', remainingPercent: 90, resetsAt: iso(3 * 24 * 60) }] });
  clock.advance(10 * 60_000);
  const atLimit: AccountUsage = { windows: [{ kind: 'weekly', title: 'Weekly', remainingPercent: 0, resetsAt: iso(120) }], readAt: iso(5), source: 'live', blocked: true };
  usage.setShared([
    { provider: 'claude', email: 'alex@example.net', usage: atLimit, byOwnerKey: true },
    { provider: 'claude', email: 'alex@example.net', usage: { ...FAKE(), blocked: undefined, readAt: iso(9), windows: [{ kind: 'weekly', title: 'Weekly', remainingPercent: 100, resetsAt: iso(3 * 24 * 60) }] } },
  ]);
  const u = usage.usageFor(GMAIL);
  assert.equal(u?.blocked, true);
  assert.equal(weekly(u), 0);
});

test('a reset more than 24.8 days off wakes the store at the timer cap, not every millisecond', () => {
  const dir = tmpDir();
  const delays: number[] = [];
  let now = T0;
  const clock = { now: () => now, setTimeout: (_fn: () => void, ms: number) => (delays.push(ms), { cancel() {} }) };
  const usage = new UsageStore({ limitsFile: path.join(dir, 'none', 'limits.json'), dataDir: dir, clock, log: nullLogger });
  usage.start();
  usage.usageFor(GMAIL);
  usage.record('claude-main', { windows: [{ kind: 'monthly', title: 'Month', remainingPercent: 50, resetsAt: iso(31 * 24 * 60) }] });
  // Once the reading is past going stale, the month's reset is the next thing to wake for.
  now = T0 + 20 * 60_000;
  usage.setShared([]);
  usage.stop();
  assert.ok(delays.length >= 2);
  assert.ok(delays.every((d) => d <= 2 ** 31 - 1), `every delay fits a Node timer: ${delays.join(', ')}`);
});
