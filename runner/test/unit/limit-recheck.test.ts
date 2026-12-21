// A login whose last reading says it's out of room is read again now and
// then (src/limit-recheck.ts). On 17 Nov 2026 Mike's codex-main still read
// "0% left, back tomorrow" a day after he used a reset in Codex: readings
// only came from Threadbear's own Codex turns, and pools skip a login at
// 0%, so nothing ever read it again until the old reset time.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FakeClock } from '../../src/clock.ts';
import { nullLogger } from '../../src/log.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AFTER_TURN_DELAY_MS, AFTER_TURN_GAP_MS, dueForRecheck, FAILED_RETRY_MS, FIRST_RECHECK_MS, FORCE_REFRESH_COOLDOWN_MS, LimitRecheck, READ_DEADLINE_MS, RECHECK_MS, SOFT_REFRESH_MS } from '../../src/limit-recheck.ts';
import { parseAgyUsage } from '../../src/adapters/acp/agy-usage.ts';
import { limitsFromAccount, limitsFromRateLimits } from '../../src/adapters/codex/normalize.ts';
import { CODEX_LIMITS_POLL_MS, CodexAdapter, mergeCodexIdentity } from '../../src/adapters/codex/adapter.ts';
import { makeHarness } from '../helpers/fakes.ts';
import { accountRoom, UsageStore } from '../../src/usage.ts';
import type { Account, UsageWindow } from '../../src/protocol.ts';
import type { AgentAdapter } from '../../src/adapters/types.ts';
import type { UsageReading } from '../../src/usage.ts';

const T0 = Date.parse('2026-11-17T00:00:00.000Z');

function codex(id: string, o: { week?: number; blocked?: boolean; readAt?: number; signedOut?: boolean; provider?: 'claude' | 'codex' } = {}): Account {
  const windows: UsageWindow[] = o.week === undefined ? [] : [{ kind: 'weekly', title: 'Weekly', remainingPercent: o.week, resetsAt: '2026-11-18T07:36:48.000Z' }];
  return {
    id,
    provider: o.provider ?? 'codex',
    title: id,
    configDir: `/tmp/${id}`,
    ...(o.signedOut ? { signedOut: true } : {}),
    usage: { windows, readAt: new Date(o.readAt ?? T0 - 2 * 86_400_000).toISOString(), source: 'live', ...(o.blocked ? { blocked: true } : {}) },
  } as Account;
}

test("a login that read 0% two days ago is due; one with room, or read just now, or signed out isn't", () => {
  assert.equal(dueForRecheck(codex('codex-main', { week: 0 }), true, T0, undefined), true);
  assert.equal(dueForRecheck(codex('codex-main', { week: 40, blocked: true }), true, T0, undefined), true, 'blocked whatever its percent');
  assert.equal(dueForRecheck(codex('codex-main', { week: 40 }), true, T0, undefined), false);
  assert.equal(dueForRecheck(codex('codex-main', { week: 0, readAt: T0 - 60_000 }), true, T0, undefined), false);
  assert.equal(dueForRecheck(codex('codex-main', { week: 0, signedOut: true }), true, T0, undefined), false);
  assert.equal(dueForRecheck(codex('codex-main', { week: 0 }), false, T0, undefined), false, 'a provider that can only read in a turn');
  assert.equal(dueForRecheck(codex('codex-main', { week: 0 }), true, T0, T0 - 60_000), false, 'tried a minute ago');
  assert.equal(dueForRecheck(codex('codex-main', { week: 0 }), true, T0, T0 - RECHECK_MS), true);
});

function setup(accounts: Account[], answer: () => Promise<unknown>) {
  const clock = new FakeClock(T0);
  const reads: string[] = [];
  const recorded: { id: string; reading: UsageReading }[] = [];
  const adapter = { provider: 'codex', readLimits: async (a: Account) => (reads.push(a.id), answer()) } as unknown as AgentAdapter;
  const r = new LimitRecheck({ clock, log: nullLogger, accounts: () => accounts, adapters: { codex: adapter }, record: (id, reading) => recorded.push({ id, reading }) });
  return { clock, reads, recorded, r };
}

const settle = () => new Promise((res) => setImmediate(res));

test('a reset made outside Threadbear lifts the login on the next look', async () => {
  const accounts = [codex('codex-main', { week: 0 }), codex('codex-1', { week: 60 }), codex('claude-1', { week: 0, provider: 'claude' })];
  const fresh = { kind: 'limits', windows: [{ kind: 'weekly', title: 'Weekly', remainingPercent: 100 }], blocked: false, resets: { available: 1 } };
  const { clock, reads, recorded, r } = setup(accounts, async () => fresh);
  r.start();
  clock.advance(FIRST_RECHECK_MS);
  await settle();
  assert.deepEqual(reads, ['codex-main'], 'only the Codex login that reads as out');
  assert.deepEqual(recorded, [{ id: 'codex-main', reading: { windows: fresh.windows, full: true, blocked: false, resets: { available: 1 } } }]);
  r.stop();
});

test('a login still out is asked again every ten minutes, not more', async () => {
  const accounts = [codex('codex-main', { week: 0 })];
  const { clock, reads, r } = setup(accounts, async () => null);
  r.start();
  clock.advance(FIRST_RECHECK_MS);
  await settle();
  clock.advance(RECHECK_MS - 1);
  await settle();
  assert.equal(reads.length, 1);
  clock.advance(1);
  await settle();
  assert.equal(reads.length, 2);
  r.stop();
  clock.advance(RECHECK_MS * 3);
  await settle();
  assert.equal(reads.length, 2, 'nothing after stop');
});

test("a read that fails is logged and doesn't stop the next one", async () => {
  const accounts = [codex('codex-main', { week: 0 }), codex('codex-2', { week: 0 })];
  const { clock, reads, r } = setup(accounts, async () => {
    throw new Error('app-server went away');
  });
  r.start();
  clock.advance(FIRST_RECHECK_MS);
  await settle();
  assert.deepEqual(reads, ['codex-main', 'codex-2']);
  r.stop();
});

// From Codex's review of this fix (17 Nov 2026).

test('a read that comes back after a newer reading landed is dropped', async () => {
  const accounts = [codex('codex-main', { week: 0 })];
  let answer!: (v: unknown) => void;
  const { clock, recorded, r } = setup(accounts, () => new Promise((res) => (answer = res)));
  r.start();
  clock.advance(FIRST_RECHECK_MS);
  await settle();
  // Use a reset (or a turn) records a newer reading meanwhile.
  accounts[0] = { ...accounts[0]!, usage: { ...accounts[0]!.usage!, windows: [{ kind: 'weekly', title: 'Weekly', remainingPercent: 100 }], readAt: new Date(clock.now()).toISOString() } };
  answer({ kind: 'limits', windows: [{ kind: 'weekly', title: 'Weekly', remainingPercent: 0 }], blocked: true });
  await settle();
  assert.deepEqual(recorded, [], 'the older 0% would have undone the reset');
  r.stop();
});

test('stop() partway through a pass starts no more reads', async () => {
  const accounts = [codex('codex-main', { week: 0 }), codex('codex-2', { week: 0 })];
  let answer!: (v: unknown) => void;
  const { clock, reads, recorded, r } = setup(accounts, () => new Promise((res) => (answer = res)));
  r.start();
  clock.advance(FIRST_RECHECK_MS);
  await settle();
  r.stop();
  answer({ kind: 'limits', windows: [], blocked: false });
  await settle();
  assert.deepEqual(reads, ['codex-main']);
  assert.deepEqual(recorded, []);
});

test("a read that never answers doesn't hold up the others, or the next pass", async () => {
  const accounts = [codex('codex-main', { week: 0 }), codex('codex-2', { week: 0 })];
  const { clock, reads, r } = setup(accounts, () => new Promise(() => {}));
  r.start();
  clock.advance(FIRST_RECHECK_MS);
  await settle();
  assert.deepEqual(reads, ['codex-main']);
  clock.advance(READ_DEADLINE_MS);
  await settle();
  assert.deepEqual(reads, ['codex-main', 'codex-2']);
  clock.advance(READ_DEADLINE_MS);
  await settle();
  // codex-main failed READ_DEADLINE_MS earlier, so its retry arrives first.
  clock.advance(FAILED_RETRY_MS - READ_DEADLINE_MS);
  await settle();
  assert.equal(reads.length, 3, 'first failure gets a quicker retry');
  clock.advance(READ_DEADLINE_MS);
  await settle();
  assert.equal(reads.length, 4, 'second account retries on its own schedule');
  clock.advance(READ_DEADLINE_MS);
  await settle();
  // Second consecutive failure backs off to the regular RECHECK_MS pass
  // (scheduled RECHECK_MS after the first pass finished, before the retries).
  clock.advance(RECHECK_MS - FAILED_RETRY_MS - READ_DEADLINE_MS);
  await settle();
  assert.equal(reads.length, 5, 'the next regular pass came round');
  r.stop();
});

test("Codex's real answer, through the real parser and usage store, lifts a login that read 0%", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'limit-recheck-'));
  try {
    const clock = new FakeClock(T0);
    const store = new UsageStore({ limitsFile: path.join(dir, 'limits.json'), dataDir: dir, clock, log: nullLogger });
    const known = { id: 'codex-main', provider: 'codex' as const, title: 'codex-main', configDir: path.join(dir, '.codex') };
    // What it read on 15 Nov: used up and blocked.
    clock.advance(-2 * 86_400_000);
    store.record('codex-main', limitsFromRateLimits({ ordinaryUsageAllowed: false, rateLimits: { limitId: 'codex', primary: { usedPercent: 100, windowDurationMins: 10080, resetsAt: Date.parse('2026-11-18T07:36:48Z') / 1000 }, rateLimitReachedType: 'primary' } } as never)! as never);
    clock.advance(2 * 86_400_000);
    const accounts = () => [{ ...known, usage: store.usageFor(known) } as Account];
    assert.equal(accounts()[0]!.usage!.blocked, true);
    // What Codex said on 17 Nov after the reset (its real shape).
    const now = { ordinaryUsageAllowed: true, rateLimits: { limitId: 'codex', primary: { usedPercent: 4, windowDurationMins: 10080, resetsAt: Date.parse('2026-11-23T03:07:41Z') / 1000 }, secondary: null, rateLimitReachedType: null } };
    const adapter = { provider: 'codex', readLimits: async () => limitsFromRateLimits(now as never) } as unknown as AgentAdapter;
    const r = new LimitRecheck({ clock, log: nullLogger, accounts, adapters: { codex: adapter }, record: (id, reading) => store.record(id, reading) });
    r.start();
    clock.advance(FIRST_RECHECK_MS);
    await settle();
    r.stop();
    const after = accounts()[0]!;
    assert.equal(after.usage!.blocked, undefined, 'the block lifts');
    assert.equal(accountRoom(after), 96);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('mergeCodexIdentity attaches account/read email and plan, and email switch clears ranDry even with less room', () => {
  const rl = limitsFromRateLimits({
    ordinaryUsageAllowed: true,
    rateLimits: { limitId: 'codex', primary: { usedPercent: 86, windowDurationMins: 10080, resetsAt: Date.parse('2026-11-23T03:07:41Z') / 1000 }, secondary: null, rateLimitReachedType: null },
  } as never);
  const id = limitsFromAccount({ account: { type: 'chatgpt', email: 'personal@example.com', planType: 'pro' } });
  const merged = mergeCodexIdentity(rl, id)!;
  assert.equal(merged.email, 'personal@example.com');
  assert.equal(merged.plan, 'Pro');
  assert.equal(merged.windows[0]!.remainingPercent, 14);
  assert.deepEqual(mergeCodexIdentity(null, id), id);

  // Runner.recordReading: work account ran dry at 69% weekly; switching to personal
  // with 14% weekly must still lift ranDry instead of re-blocking with work's deadline.
  const h = makeHarness();
  const clock = new FakeClock(T0);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'limit-recheck-switch-'));
  try {
    const store = new UsageStore({ limitsFile: path.join(dir, 'limits.json'), dataDir: dir, clock, log: nullLogger });
    const acct: Account = { id: 'codex-main', provider: 'codex', title: 'Codex · work@example.com', email: 'work@example.com', configDir: path.join(dir, '.codex') };
    // Runner.recordReading: work account ran dry at 69% weekly; switching to personal
    // with 14% weekly must still lift ranDry instead of re-blocking with work's deadline,
    // even if safeAccounts() already reports personal@example.com (e.g. from limits.json).
    h.runner.markRanDry({ ...acct, usage: { windows: [{ kind: 'weekly', title: 'Weekly', remainingPercent: 69 }], readAt: new Date(T0).toISOString(), source: 'live' } });
    h.runner.accounts = { list: () => [{ ...acct, email: 'personal@example.com', usage: store.usageFor(acct) }] } as never;
    store.record('codex-main', { email: 'work@example.com', blocked: true, windows: [{ kind: 'five_hour', title: '5-hour', remainingPercent: 0 }, { kind: 'weekly', title: 'Weekly', remainingPercent: 69 }] });

    h.runner.recordReading(store, 'codex-main', { email: 'personal@example.com', plan: 'Pro', blocked: false, windows: [{ kind: 'weekly', title: 'Weekly', remainingPercent: 14 }] });
    assert.equal(h.runner.ranDry.has('codex-main'), false);
    assert.equal(h.runner.dryRoom.has('codex-main'), false);
    assert.equal(h.runner.dryEmail.has('codex-main'), false);
    const updated = store.usageFor({ ...acct, email: undefined })!;
    assert.equal(updated.blocked, undefined);
    assert.deepEqual(updated.windows.map((w) => [w.kind, w.remainingPercent]), [['weekly', 14]]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---- Gemini: its turns carry no reading, so it's read by polling
// (23 Nov 2026: Mike's Gemini login showed in Usage with no figures).

const POLL = 10 * 60_000;

function gemini(o: { week?: number; readAt?: number; signedOut?: boolean } = {}): Account {
  return {
    id: 'antigravity-main',
    provider: 'antigravity',
    title: 'Gemini',
    configDir: '/tmp/.gemini/antigravity-acp',
    ...(o.signedOut ? { signedOut: true } : {}),
    ...(o.week === undefined ? {} : { usage: { windows: [{ kind: 'weekly', title: 'Weekly', remainingPercent: o.week }], readAt: new Date(o.readAt ?? T0).toISOString(), source: 'live' } }),
  } as Account;
}

const AGY_SAMPLE = `### Quota Limits
- **Gemini Models**
  - **Weekly Limit Remaining:** 55% remaining (resets Nov 28, 2026, 08:49 UTC)
  - **Five Hour Limit Remaining:** 91% remaining (resets Nov 23, 2026, 09:35 UTC)
`;

function geminiSetup(accounts: Account[]) {
  const clock = new FakeClock(T0);
  const reads: string[] = [];
  const recorded: { id: string; reading: UsageReading }[] = [];
  const answer = { kind: 'limits', windows: parseAgyUsage(AGY_SAMPLE)!.windows, blocked: false, plan: 'Google AI Ultra' };
  const adapter = { provider: 'antigravity', limitsPollMs: POLL, readLimits: async (a: Account) => (reads.push(a.id), answer) } as unknown as AgentAdapter;
  const r = new LimitRecheck({ clock, log: nullLogger, accounts: () => accounts, adapters: { antigravity: adapter }, record: (id, reading) => recorded.push({ id, reading }) });
  return { clock, reads, recorded, r };
}

test('a polled login is due with no reading, or one a poll old, whatever its room; not signed out', () => {
  assert.equal(dueForRecheck(gemini(), true, T0, undefined, { pollMs: POLL }), true, 'never read');
  assert.equal(dueForRecheck(gemini({ week: 80, readAt: T0 - POLL }), true, T0, undefined, { pollMs: POLL }), true, 'room, but old');
  assert.equal(dueForRecheck(gemini({ week: 80, readAt: T0 - 60_000 }), true, T0, undefined, { pollMs: POLL }), false, 'read a minute ago');
  assert.equal(dueForRecheck(gemini(), true, T0, T0 - 60_000, { pollMs: POLL }), false, 'tried a minute ago');
  assert.equal(dueForRecheck(gemini({ signedOut: true }), true, T0, undefined, { pollMs: POLL }), false);
  // A reading taken a few seconds into the last pass still counts as a pass old.
  assert.equal(dueForRecheck(gemini({ week: 80, readAt: T0 - POLL + 7_000 }), true, T0, T0 - POLL, { pollMs: POLL }), true);
});

test('Gemini is read a minute after start, then every poll, with its plan', async () => {
  const accounts = [gemini()];
  const { clock, reads, recorded, r } = geminiSetup(accounts);
  r.start();
  clock.advance(FIRST_RECHECK_MS);
  await settle();
  assert.deepEqual(reads, ['antigravity-main']);
  assert.equal(recorded[0]!.reading.plan, 'Google AI Ultra');
  assert.deepEqual(recorded[0]!.reading.windows.map((w) => [w.kind, w.remainingPercent]), [['weekly', 55], ['five_hour', 91]]);
  assert.equal(recorded[0]!.reading.blocked, false);
  // What the store now says, as the accounts list would.
  accounts[0] = gemini({ week: 55, readAt: clock.now() });
  clock.advance(RECHECK_MS);
  await settle();
  assert.equal(reads.length, 2, 'read again a poll later, with room');
  r.stop();
});

test("a polled reading's email is recorded, so a Cursor login is named by its account like Claude's and Codex's", async () => {
  const clock = new FakeClock(T0);
  const recorded: { id: string; reading: UsageReading }[] = [];
  const cursor: Account = { id: 'cursor-main', provider: 'cursor', title: 'Cursor', configDir: '/x' };
  const answer = { kind: 'limits', windows: [{ kind: 'weekly', title: 'Weekly', remainingPercent: 97 }], plan: 'Super', email: 'someone@example.com' };
  const adapter = { provider: 'cursor', limitsPollMs: POLL, readLimits: async () => answer } as unknown as AgentAdapter;
  const r = new LimitRecheck({ clock, log: nullLogger, accounts: () => [cursor], adapters: { cursor: adapter }, record: (id, reading) => recorded.push({ id, reading }) });
  r.start();
  clock.advance(FIRST_RECHECK_MS);
  await settle();
  assert.equal(recorded[0]?.reading.email, 'someone@example.com');
  assert.equal(recorded[0]?.reading.plan, 'Super');
  r.stop();
});

test('a Gemini turn ending brings a read a few seconds later, but not more than once every two minutes', async () => {
  const accounts = [gemini({ week: 80 })];
  const { clock, reads, r } = geminiSetup(accounts);
  r.start();
  r.afterTurn('antigravity-main');
  clock.advance(AFTER_TURN_DELAY_MS - 1);
  await settle();
  assert.equal(reads.length, 0);
  clock.advance(1);
  await settle();
  assert.equal(reads.length, 1);
  accounts[0] = gemini({ week: 70, readAt: clock.now() });
  // Another turn ends 10 seconds later: its read waits for the gap.
  clock.advance(10_000);
  r.afterTurn('antigravity-main');
  r.afterTurn('antigravity-main');
  clock.advance(AFTER_TURN_GAP_MS - 10_000 - 1);
  await settle();
  assert.equal(reads.length, 1);
  clock.advance(1);
  await settle();
  assert.equal(reads.length, 2, 'one read for both turns, once the gap is up');
  clock.advance(AFTER_TURN_GAP_MS * 2);
  await settle();
  assert.equal(reads.length, 2, 'nothing more without another turn');
  r.stop();
});

test("a turn on a login that's read from its turns (Claude, Codex) brings no extra read", async () => {
  const accounts = [codex('codex-main', { week: 50 })];
  const { clock, reads, r } = setup(accounts, async () => null);
  r.afterTurn('codex-main');
  r.afterTurn('nobody');
  clock.advance(AFTER_TURN_GAP_MS);
  await settle();
  assert.deepEqual(reads, []);
  r.stop();
});

test("a signed-out Gemini login is never read, and a turn on it doesn't keep asking", async () => {
  const accounts = [gemini({ signedOut: true })];
  const { clock, reads, r } = geminiSetup(accounts);
  r.start();
  r.afterTurn('antigravity-main');
  clock.advance(FIRST_RECHECK_MS);
  await settle();
  clock.advance(RECHECK_MS);
  await settle();
  assert.deepEqual(reads, []);
  assert.equal(clock.pending(), 1, 'only the regular pass is waiting');
  r.stop();
});

test("Gemini at its limit is read again whatever its room, so the next reading after the reset lifts the block", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'limit-recheck-'));
  try {
    const clock = new FakeClock(Date.parse('2026-11-23T05:00:00Z'));
    const store = new UsageStore({ limitsFile: path.join(dir, 'limits.json'), dataDir: dir, clock, log: nullLogger });
    const known = { id: 'antigravity-main', provider: 'antigravity' as const, title: 'Gemini', configDir: path.join(dir, 'agy') };
    // Its Claude and GPT week is at its limit too, and resets later.
    const out = AGY_SAMPLE.replace('91% remaining', '0% remaining') + `- **Claude and GPT models**
  - **Weekly Limit Remaining:** 0% remaining (resets Nov 30, 2026, 05:08 UTC)
`;
    let answer = out;
    const accounts = () => [{ ...known, usage: store.usageFor(known) } as Account];
    const adapter = { provider: 'antigravity', limitsPollMs: POLL, readLimits: async () => ({ kind: 'limits', ...parseAgyUsage(answer)! }) } as unknown as AgentAdapter;
    const r = new LimitRecheck({ clock, log: nullLogger, accounts, adapters: { antigravity: adapter }, record: (id, reading) => store.record(id, reading) });
    r.start();
    clock.advance(FIRST_RECHECK_MS);
    await settle();
    assert.equal(accounts()[0]!.usage!.blocked, true);
    // The 5-hour window resets at 9:35; the next poll after says so.
    answer = AGY_SAMPLE + `- **Claude and GPT models**
  - **Weekly Limit Remaining:** 0% remaining (resets Nov 30, 2026, 05:08 UTC)
`;
    clock.advance(Date.parse('2026-11-23T09:36:00Z') - clock.now());
    await settle();
    clock.advance(RECHECK_MS);
    await settle();
    r.stop();
    assert.equal(accounts()[0]!.usage!.blocked, undefined, 'lifted within a poll of the reset');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Gemini's block ends at its own window's reset, not at the Claude and GPT group's later one, even with no reading after", async () => {
  // Codex's merge review, 24 Nov 2026: the store took the block's end from
  // every window at its limit, so a read failing after the 5-hour reset
  // left Gemini blocked until the Claude and GPT week reset days later.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'limit-recheck-'));
  try {
    const clock = new FakeClock(Date.parse('2026-11-23T05:00:00Z'));
    const store = new UsageStore({ limitsFile: path.join(dir, 'limits.json'), dataDir: dir, clock, log: nullLogger });
    const known = { id: 'antigravity-main', provider: 'antigravity' as const, title: 'Gemini', configDir: path.join(dir, 'agy') };
    const out = parseAgyUsage(AGY_SAMPLE.replace('91% remaining', '0% remaining') + `- **Claude and GPT models**
  - **Weekly Limit Remaining:** 0% remaining (resets Nov 30, 2026, 05:08 UTC)
`)!;
    assert.deepEqual(out.aside, ['Weekly Claude and GPT']);
    store.record(known.id, out);
    assert.equal(store.usageFor(known)?.blocked, true);
    clock.advance(Date.parse('2026-11-23T09:36:00Z') - clock.now());
    assert.equal(store.usageFor(known)?.blocked, undefined, 'its 5-hour window reset at 9:35');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a regular pass that comes round while an after-turn read is out runs straight after it, not a whole interval later", async () => {
  const clock = new FakeClock(T0);
  const reads: string[] = [];
  const accounts = [gemini({ week: 80 }), codex('codex-main', { week: 0 })];
  let release!: () => void;
  const slow = { kind: 'limits', windows: parseAgyUsage(AGY_SAMPLE)!.windows, blocked: false };
  const agy = { provider: 'antigravity', limitsPollMs: POLL, readLimits: (a: Account) => (reads.push(a.id), new Promise((res) => (release = () => res(slow)))) } as unknown as AgentAdapter;
  const cdx = { provider: 'codex', readLimits: async (a: Account) => (reads.push(a.id), null) } as unknown as AgentAdapter;
  const r = new LimitRecheck({ clock, log: nullLogger, accounts: () => accounts, adapters: { antigravity: agy, codex: cdx }, record: () => undefined });
  r.start();
  clock.advance(FIRST_RECHECK_MS - AFTER_TURN_DELAY_MS - 1);
  r.afterTurn('antigravity-main');
  clock.advance(AFTER_TURN_DELAY_MS);
  await settle();
  assert.deepEqual(reads, ['antigravity-main'], 'the after-turn read is out');
  clock.advance(1); // the regular pass's time
  await settle();
  release();
  await settle();
  clock.advance(0);
  await settle();
  assert.deepEqual(reads, ['antigravity-main', 'codex-main'], "Codex's recheck ran right after");
  r.stop();
});

test('a first read that lands after its login signed out is dropped', async () => {
  const accounts = [gemini()];
  let answer!: (v: unknown) => void;
  const clock = new FakeClock(T0);
  const recorded: string[] = [];
  const agy = { provider: 'antigravity', limitsPollMs: POLL, readLimits: () => new Promise((res) => (answer = res)) } as unknown as AgentAdapter;
  const r = new LimitRecheck({ clock, log: nullLogger, accounts: () => accounts, adapters: { antigravity: agy }, record: (id) => recorded.push(id) });
  r.start();
  clock.advance(FIRST_RECHECK_MS);
  await settle();
  accounts[0] = gemini({ signedOut: true });
  answer({ kind: 'limits', windows: [], blocked: false });
  await settle();
  assert.deepEqual(recorded, []);
  r.stop();
});

test("a regular pass just after a turn ended doesn't swallow that turn's own read", async () => {
  const accounts = [gemini({ week: 80, readAt: T0 - POLL })];
  const { clock, reads, r } = geminiSetup(accounts);
  r.start();
  clock.advance(FIRST_RECHECK_MS - 2_000);
  r.afterTurn('antigravity-main'); // 2 s before the regular pass
  clock.advance(2_000);
  await settle();
  assert.equal(reads.length, 1, 'the regular pass read it');
  accounts[0] = gemini({ week: 79, readAt: clock.now() });
  clock.advance(AFTER_TURN_GAP_MS);
  await settle();
  assert.equal(reads.length, 2, "and the turn's own read still came, once the gap was up");
  r.stop();
});

test('a transient failure retries once after FAILED_RETRY_MS and recovers; persistent failures back off to RECHECK_MS', async () => {
  const accounts = [gemini({ week: 80, readAt: T0 - POLL })];
  const clock = new FakeClock(T0);
  const reads: number[] = [];
  let failTimes = 1;
  const recorded: UsageReading[] = [];
  const adapter = {
    provider: 'antigravity',
    limitsPollMs: POLL,
    readLimits: async () => {
      reads.push(clock.now());
      if (failTimes-- > 0) throw new Error('timed out after wake');
      return { kind: 'limits', windows: [{ kind: 'weekly', title: 'Weekly', remainingPercent: 75 }], blocked: false };
    },
  } as unknown as AgentAdapter;
  const r = new LimitRecheck({ clock, log: nullLogger, accounts: () => accounts, adapters: { antigravity: adapter }, record: (_id, reading) => recorded.push(reading) });
  r.start();
  clock.advance(FIRST_RECHECK_MS);
  await settle();
  assert.equal(reads.length, 1);
  assert.equal(recorded.length, 0);
  // Not before FAILED_RETRY_MS.
  clock.advance(FAILED_RETRY_MS - 1);
  await settle();
  assert.equal(reads.length, 1);
  // Retries at FAILED_RETRY_MS and succeeds.
  clock.advance(1);
  await settle();
  assert.equal(reads.length, 2);
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0]!.windows[0]!.remainingPercent, 75);
  r.stop();
});

test('CodexAdapter enables periodic limits polling at CODEX_LIMITS_POLL_MS', () => {
  const adapter = new CodexAdapter({ codexBinary: () => 'codex', registry: {} as never, log: nullLogger });
  assert.equal(adapter.limitsPollMs, CODEX_LIMITS_POLL_MS);
  assert.equal(CODEX_LIMITS_POLL_MS, RECHECK_MS);
});

test('refreshNow reads eligible stale logins in parallel, respects soft vs force cooldowns, and reuses in-flight reads', async () => {
  const accounts = [
    codex('codex-main', { week: 43, readAt: T0 - 5 * 60_000 }),
    gemini({ week: 90, readAt: T0 - 10_000 }), // fresh (10s old)
    codex('codex-out', { week: 50, readAt: T0 - 5 * 60_000, signedOut: true }),
  ];
  const clock = new FakeClock(T0);
  const reads: string[] = [];
  let releaseCodex!: (v: unknown) => void;
  const cdx = {
    provider: 'codex',
    limitsPollMs: POLL,
    readLimits: (a: Account) => {
      reads.push(a.id);
      return new Promise((res) => (releaseCodex = res));
    },
  } as unknown as AgentAdapter;
  const agy = {
    provider: 'antigravity',
    limitsPollMs: POLL,
    readLimits: async (a: Account) => {
      reads.push(a.id);
      return { kind: 'limits', windows: [{ kind: 'weekly', title: 'Weekly', remainingPercent: 88 }], blocked: false };
    },
  } as unknown as AgentAdapter;
  const recorded: string[] = [];
  const r = new LimitRecheck({
    clock,
    log: nullLogger,
    accounts: () => accounts,
    adapters: { codex: cdx, antigravity: agy },
    record: (id) => recorded.push(id),
  });
  // Soft refresh skips fresh Gemini (10s < SOFT_REFRESH_MS) and signed-out Codex, reads stale Codex.
  const p1 = r.refreshNow({ force: false });
  // A second overlapping call reuses the in-flight read instead of spawning another.
  const p2 = r.refreshNow({ force: false });
  assert.deepEqual(reads, ['codex-main']);
  releaseCodex({ kind: 'limits', windows: [{ kind: 'weekly', title: 'Weekly', remainingPercent: 40 }], blocked: false });
  await Promise.all([p1, p2]);
  assert.deepEqual(recorded, ['codex-main']);
  accounts[0] = codex('codex-main', { week: 40, readAt: clock.now() });

  // Forced refresh right away skips codex-main (within FORCE_REFRESH_COOLDOWN_MS) but reads fresh Gemini (never tried).
  await r.refreshNow({ force: true });
  assert.deepEqual(reads, ['codex-main', 'antigravity-main']);

  // After FORCE_REFRESH_COOLDOWN_MS, forced refresh reads codex-main even though its reading is < SOFT_REFRESH_MS old.
  clock.advance(FORCE_REFRESH_COOLDOWN_MS);
  const p3 = r.refreshNow({ force: true });
  assert.equal(reads.filter((id) => id === 'codex-main').length, 2);
  releaseCodex({ kind: 'limits', windows: [{ kind: 'weekly', title: 'Weekly', remainingPercent: 39 }], blocked: false });
  await p3;

  // After SOFT_REFRESH_MS, soft refresh reads stale accounts again.
  clock.advance(SOFT_REFRESH_MS);
  const p4 = r.refreshNow({ force: false });
  assert.equal(reads.filter((id) => id === 'codex-main').length, 3);
  releaseCodex(null);
  await p4;
});

test('a first failed limit read retries once after FAILED_RETRY_MS, then backs off to RECHECK_MS', async () => {
  const accounts = [codex('codex-main', { week: 0 })];
  const clock = new FakeClock(T0);
  let calls = 0;
  const recorded: UsageReading[] = [];
  const adapter = {
    provider: 'codex',
    readLimits: async () => {
      calls++;
      if (calls <= 2) throw new Error('offline after sleep');
      return { kind: 'limits', windows: [{ kind: 'weekly', title: 'Weekly', remainingPercent: 80 }], blocked: false };
    },
  } as unknown as AgentAdapter;
  const r = new LimitRecheck({ clock, log: nullLogger, accounts: () => accounts, adapters: { codex: adapter }, record: (_id, reading) => recorded.push(reading) });
  r.start();
  clock.advance(FIRST_RECHECK_MS);
  await settle();
  assert.equal(calls, 1);

  // Quick retry after 2 minutes.
  clock.advance(FAILED_RETRY_MS);
  await settle();
  assert.equal(calls, 2, 'retries once quickly after first failure');

  // Second failure does not trigger another 2-minute retry; waits for RECHECK_MS.
  clock.advance(FAILED_RETRY_MS);
  await settle();
  assert.equal(calls, 2, 'backs off after second failure');

  clock.advance(RECHECK_MS);
  await settle();
  clock.advance(RECHECK_MS);
  await settle();
  assert.equal(calls, 3);
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].full, true);
  r.stop();
});

test('refreshNow reads eligible logins in parallel, respects soft vs force cooldowns, and keeps adapter `this` binding', async () => {
  const clock = new FakeClock(T0);
  const accounts = [
    codex('codex-stale', { week: 50, readAt: T0 - SOFT_REFRESH_MS - 1_000 }),
    codex('codex-fresh', { week: 80, readAt: T0 - 5_000 }),
    codex('codex-out', { week: 0, signedOut: true }),
  ];
  const reads: string[] = [];
  class BoundCodexAdapter {
    readonly provider = 'codex' as const;
    private readonly nextPct = 77;
    async readLimits(account: Account) {
      reads.push(account.id);
      return {
        kind: 'limits' as const,
        windows: [{ kind: 'weekly' as const, title: 'Weekly', remainingPercent: this.nextPct }],
        blocked: false,
      };
    }
  }
  const recorded: { id: string; pct: number | undefined; full: boolean | undefined }[] = [];
  const r = new LimitRecheck({
    clock,
    log: nullLogger,
    accounts: () => accounts,
    adapters: { codex: new BoundCodexAdapter() as unknown as AgentAdapter },
    record: (id, reading) => recorded.push({ id, pct: reading.windows[0]?.remainingPercent, full: reading.full }),
  });

  // Soft refresh reads stale login only (skips fresh and signedOut).
  await r.refreshNow({ force: false });
  assert.deepEqual(reads, ['codex-stale']);
  assert.deepEqual(recorded, [{ id: 'codex-stale', pct: 77, full: true }]);

  // Immediate soft refresh is cooled down.
  await r.refreshNow({ force: false });
  assert.deepEqual(reads, ['codex-stale']);

  // Force refresh reads fresh login too, skips recently tried stale login until cooldown elapses.
  await r.refreshNow({ force: true });
  assert.deepEqual(reads, ['codex-stale', 'codex-fresh']);

  clock.advance(FORCE_REFRESH_COOLDOWN_MS);
  await r.refreshNow({ force: true });
  assert.deepEqual(reads, ['codex-stale', 'codex-fresh', 'codex-stale', 'codex-fresh']);
});

// THREADBEAR-3T (8 Dec 2026): codex-1's sign-in ran out while it was held out
// of room, so no turn noticed. Every recheck warned "couldn't read a login's
// limits again" with Codex's 401, and the login still showed as signed in.
test("a read refused for the login's sign-in counts it signed out, with no warning and no quick retry", async () => {
  const accounts = [codex('codex-1', { week: 0, blocked: true }), codex('codex-main', { week: 0 })];
  const clock = new FakeClock(T0);
  const reads: string[] = [];
  const warned: string[] = [];
  const refused: { id: string; error: string }[] = [];
  const err = 'CodexRpcError: failed to fetch codex rate limits: GET https://chatgpt.com/backend-api/wham/usage failed: 401 Unauthorized';
  const adapter = {
    provider: 'codex',
    readLimits: async (a: Account) => {
      reads.push(a.id);
      throw new Error(a.id === 'codex-1' ? err : 'app-server went away');
    },
  } as unknown as AgentAdapter;
  const log = { ...nullLogger, warn: (msg: string, f?: { accountId?: string }) => warned.push(`${f?.accountId}: ${msg}`) };
  const r = new LimitRecheck({
    clock,
    log,
    accounts: () => accounts,
    adapters: { codex: adapter },
    record: () => {},
    // The runner's: Codex's own sign-in errors (isCodexAuthError).
    refused: (a, error) => {
      if (!error.includes('401')) return false;
      refused.push({ id: a.id, error });
      return true;
    },
  });
  r.start();
  clock.advance(FIRST_RECHECK_MS);
  await settle();
  assert.deepEqual(reads, ['codex-1', 'codex-main']);
  assert.deepEqual(refused.map((x) => x.id), ['codex-1']);
  assert.match(refused[0]!.error, /401 Unauthorized/);
  assert.deepEqual(warned, ["codex-main: couldn't read a login's limits again"], 'only the other failure warns');
  // No two-minute retry for the refused one; the other still gets its own.
  clock.advance(FAILED_RETRY_MS);
  await settle();
  assert.deepEqual(reads, ['codex-1', 'codex-main', 'codex-main']);
  r.stop();
});

test("a refused read that comes back after a turn's reading landed doesn't sign the login out", async () => {
  const accounts = [codex('codex-1', { week: 0, blocked: true })];
  let fail!: () => void;
  const { clock, r } = (() => {
    const clock = new FakeClock(T0);
    const adapter = { provider: 'codex', readLimits: () => new Promise((_, rej) => (fail = () => rej(new Error('CodexRpcError: 401 Unauthorized')))) } as unknown as AgentAdapter;
    const r = new LimitRecheck({ clock, log: nullLogger, accounts: () => accounts, adapters: { codex: adapter }, record: () => {}, refused: () => (refusals++, true) });
    return { clock, r };
  })();
  let refusals = 0;
  r.start();
  clock.advance(FIRST_RECHECK_MS);
  await settle();
  // A turn on it worked meanwhile, and recorded its reading.
  accounts[0] = { ...accounts[0]!, usage: { ...accounts[0]!.usage!, readAt: new Date(clock.now()).toISOString() } };
  fail();
  await settle();
  assert.equal(refusals, 0);
  r.stop();
});

test("a refusal the runner didn't record (a sign-in since the read started) still gets the quick retry", async () => {
  const accounts = [codex('codex-1', { week: 0, blocked: true })];
  const clock = new FakeClock(T0);
  let reads = 0;
  const adapter = { provider: 'codex', readLimits: async () => (reads++, Promise.reject(new Error('CodexRpcError: 401 Unauthorized'))) } as unknown as AgentAdapter;
  const r = new LimitRecheck({ clock, log: nullLogger, accounts: () => accounts, adapters: { codex: adapter }, record: () => {}, refused: () => false });
  r.start();
  clock.advance(FIRST_RECHECK_MS);
  await settle();
  clock.advance(FAILED_RETRY_MS);
  await settle();
  assert.equal(reads, 2);
  r.stop();
});

// agy's usage says when a login out in both groups is back (agy-usage.ts):
// the reading carries it, as no deciding window does.
test("a read's blockedUntil goes into the reading it records", async () => {
  const clock = new FakeClock(T0);
  const recorded: { id: string; blocked?: boolean; blockedUntil?: number }[] = [];
  const adapter = {
    provider: 'antigravity',
    limitsPollMs: POLL,
    readLimits: async () => ({ kind: 'limits' as const, windows: [{ kind: 'weekly' as const, title: 'Weekly', remainingPercent: 0 }], blocked: true, blockedUntil: T0 + 3_600_000, aside: ['Weekly'] }),
  } as unknown as AgentAdapter;
  const r = new LimitRecheck({ clock, log: nullLogger, accounts: () => [gemini({ week: 80 })], adapters: { antigravity: adapter }, record: (id, reading) => recorded.push({ id, blocked: reading.blocked, blockedUntil: reading.blockedUntil }) });
  await r.refreshNow({ force: true });
  assert.deepEqual(recorded, [{ id: 'antigravity-main', blocked: true, blockedUntil: T0 + 3_600_000 }]);
  r.stop();
});

test('Claude polls even with room and refreshes on demand, skipping post-turn reads and protecting newer token readings', async () => {
  const clock = new FakeClock(T0);
  const login = { ...codex('interactive', { provider: 'claude', week: 70 }), email: 'one@example.org' };
  const token = { ...login, id: 'token', yearToken: {}, email: 'One@example.org' };
  const accounts = [login, token, { ...token, id: 'other', email: 'two@example.org' }, { ...token, id: 'ended', planEnded: true }];
  const reads: string[] = [];
  const recorded: string[] = [];
  const adapter = { provider: 'claude', limitsPollMs: RECHECK_MS, readLimits: async (a: Account) => {
    reads.push(a.id);
    if (a.yearToken) return null;
    return { kind: 'limits', windows: login.usage!.windows, email: login.email, blocked: false };
  } } as unknown as AgentAdapter;
  const r = new LimitRecheck({ clock, log: nullLogger, accounts: () => accounts, adapters: { claude: adapter }, record: (id) => recorded.push(id) });
  r.start();
  clock.advance(FIRST_RECHECK_MS);
  await settle();
  assert.deepEqual(recorded, ['interactive', 'token']);
  r.afterTurn(login.id);
  clock.advance(AFTER_TURN_GAP_MS + AFTER_TURN_DELAY_MS);
  await settle();
  assert.equal(reads.filter(id => id === login.id).length, 1);
  const pending = r.refreshNow({ force: true });
  token.usage = { ...token.usage!, readAt: new Date(clock.now()).toISOString() };
  await pending;
  assert.deepEqual(recorded, ['interactive', 'token', 'interactive']);
  clock.advance(RECHECK_MS - AFTER_TURN_GAP_MS - AFTER_TURN_DELAY_MS);
  await settle();
  assert.equal(reads.filter(id => id === login.id).length, 2, 'the forced read is still fresh');
  clock.advance(RECHECK_MS);
  await settle();
  assert.equal(reads.filter(id => id === login.id).length, 3);
  r.stop();
});
