// The quilt (src/quilt.ts, docs/protocol/quilt.md): which squares are earned,
// that they're kept for good, and what each client is told.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { FakeClock } from '../../src/clock.ts';
import { nullLogger } from '../../src/log.ts';
import { moveSquare, Quilt, quiltMethods, workOut, type QuiltDeps, type QuiltAnswer, type QuiltThread } from '../../src/quilt.ts';
import type { Notification, ThreadActivity } from '../../src/runner.ts';
import type { Account, PersistedEvent } from '../../src/protocol.ts';
import { tmpDir } from '../helpers/tmp.ts';

const DAY = 86_400_000;
const T = (n: string) => `threadbear.${n}`;
// Local times, as the rules go by the computer's own days and hours.
const local = (day: number, hour = 12, minute = 0) => new Date(2026, 9, day, hour, minute).getTime();
const NOW = local(80); // 19 Dec 2026, midday

let made = 0;
function thread(at: number, more: Partial<QuiltThread> = {}): QuiltThread {
  const iso = new Date(at).toISOString();
  return { id: `t${made++}`, provider: 'claude', createdAt: iso, lastActivityAt: iso, ...more };
}
const many = (n: number, at: number, more: Partial<QuiltThread> = {}) => Array.from({ length: n }, (_, i) => thread(at + i * 1000, more));
const robot = { startedBy: { kind: 'schedule' } } as Partial<QuiltThread>;

const work = (threads: QuiltThread[], o: { now?: number; threads?: number; days?: Record<string, number> } = {}) =>
  workOut({ threads, now: o.now ?? NOW, countGiven: o.threads ?? 0, days: o.days ?? {} });
const earnedIn = (w: ReturnType<typeof work>) => [...w.earned.keys()].map((id) => id.replace('threadbear.', '')).sort();

// ---- the rules -------------------------------------------------------------

test('quilt: thread squares go by every thread but samples, or the count the app gives', () => {
  const threads = [...many(60, local(1)), ...many(39, local(1, 13), robot), thread(local(1, 14), { sample: true })];
  assert.deepEqual(earnedIn(work(threads)), []);
  assert.deepEqual(work(threads).progress.get(T('threads-100')), { have: 99, of: 100 });
  const hundredth = thread(local(2), robot);
  const w = work([...threads, hundredth]);
  assert.deepEqual(earnedIn(w), ['threads-100']);
  assert.equal(w.earned.get(T('threads-100')), hundredth.createdAt, 'earned when the 100th was started');
  const given = work(threads, { threads: 5000 });
  assert.deepEqual(earnedIn(given), ['threads-100', 'threads-1000', 'threads-5000']);
  assert.equal(given.stats.threads, 5000);
  assert.deepEqual(given.progress.get(T('threads-10000')), { have: 5000, of: 10000 });
});

test('quilt: a run of days counts threads the user started, up to today or yesterday', () => {
  const run = Array.from({ length: 30 }, (_, i) => thread(local(20 + i)));
  const at = (day: number) => work(run, { now: local(day) });
  assert.equal(at(49).stats.daysInARow, 30);
  assert.equal(at(50).stats.daysInARow, 30, 'today has none yet');
  assert.equal(at(51).stats.daysInARow, 0, 'broken');
  assert.deepEqual(earnedIn(at(51)), ['days-30'], 'a past run still earned it');
  assert.equal(at(51).earned.get(T('days-30')), run[29]!.createdAt);
  assert.deepEqual(at(50).progress.get(T('days-100')), { have: 30, of: 100 });
  const gap = run.map((t, i) => (i === 12 ? { ...t, ...robot } : t));
  assert.deepEqual(earnedIn(work(gap, { now: local(49) })), [], "a schedule's thread doesn't keep a run going");
  assert.equal(work(gap, { now: local(49) }).stats.daysInARow, 17);
});

test('quilt: days whose threads were deleted still count, from the ledger', () => {
  const w = work([thread(local(41))], { now: local(41), days: { '2026-11-09': 3, '2026-11-08': 120 } });
  assert.equal(w.stats.daysInARow, 3);
  assert.equal(w.stats.mostInADay, 120);
  assert.equal(w.days['2026-11-10'], 1);
});

test('quilt: a busy day, five agents, 3 am, a month later and max effort', () => {
  assert.deepEqual(earnedIn(work([...many(99, local(3)), ...many(5, local(3, 18), robot)])), ['threads-100'], 'only the ones they started');
  assert.deepEqual(earnedIn(work(many(100, local(3)))), ['day-100', 'threads-100']);

  const agents = (['claude', 'codex', 'grok', 'opencode', 'antigravity'] as const).map((provider, i) => thread(local(3, 10 + i), { provider }));
  assert.deepEqual(earnedIn(work(agents)), ['agents-5']);
  assert.deepEqual(work(agents.slice(1)).progress.get(T('agents-5')), { have: 4, of: 5 });

  assert.deepEqual(earnedIn(work([thread(local(3, 3, 59))])), ['night']);
  assert.deepEqual(earnedIn(work([thread(local(3, 4)), thread(local(3, 2, 59)), thread(local(4, 3), robot)])), []);

  const old = thread(local(3), { lastActivityAt: new Date(local(3) + 30 * DAY).toISOString() });
  assert.deepEqual(earnedIn(work([old])), ['month']);
  assert.equal(work([old]).earned.get(T('month')), old.lastActivityAt);
  assert.deepEqual(earnedIn(work([{ ...old, lastActivityAt: new Date(local(3) + 30 * DAY - 1).toISOString() }])), []);

  assert.deepEqual(earnedIn(work([thread(local(3), { effortInUse: 'max' })])), ['max']);
  assert.deepEqual(earnedIn(work([thread(local(3), { effort: 'max' })])), ['max'], 'an agent that never says its effort');
  assert.deepEqual(earnedIn(work([thread(local(3), { effort: 'max', effortInUse: 'high' })])), []);
});

test("quilt: a thread with a date that can't be read is passed over", () => {
  assert.deepEqual(earnedIn(work([thread(local(3)), { ...thread(local(3)), createdAt: 'soon' }])), []);
});

test('quilt: a square only ever moves on', () => {
  const earned = moveSquare(undefined, 'earn', 'A');
  assert.deepEqual(earned, { at: 'A' });
  assert.deepEqual(moveSquare(undefined, 'earnQuietly', 'A', 'B'), { at: 'A', shownAt: 'B', seenAt: 'B' });
  const shown = moveSquare(earned, 'show', 'B');
  assert.deepEqual(shown, { at: 'A', shownAt: 'B' });
  assert.deepEqual(moveSquare(shown, 'see', 'C'), { at: 'A', shownAt: 'B', seenAt: 'C' });
  assert.deepEqual(moveSquare(earned, 'see', 'C'), { at: 'A', shownAt: 'C', seenAt: 'C' });
  // Nothing to do: undefined, so nothing is saved or sent.
  assert.equal(moveSquare(earned, 'earn', 'Z'), undefined);
  assert.equal(moveSquare(shown, 'show', 'Z'), undefined);
  assert.equal(moveSquare(undefined, 'show', 'Z'), undefined);
  assert.equal(moveSquare(undefined, 'see', 'Z'), undefined);
});

// ---- the store -------------------------------------------------------------

function setup(o: { threads?: QuiltThread[]; dir?: string; on?: boolean; now?: number; idle?: number; events?: Record<string, object[]>; file?: string } = {}) {
  const dir = o.dir ?? tmpDir();
  const file = path.join(dir, 'quilt.json');
  if (o.file !== undefined) fs.writeFileSync(file, o.file);
  const clock = new FakeClock(o.now ?? NOW);
  const s = {
    dir, file, clock,
    threads: o.threads ?? [],
    on: o.on ?? true,
    idle: o.idle as number | undefined,
    idleAsked: 0,
    inbox: undefined as number | undefined,
    sent: [] as QuiltAnswer[],
  };
  for (const [id, events] of Object.entries(o.events ?? {})) {
    fs.writeFileSync(path.join(dir, `${id}.ndjson`), events.map((e) => `${JSON.stringify(e)}\n`).join(''));
  }
  const deps: QuiltDeps = {
    file, clock, log: nullLogger,
    on: () => s.on,
    threads: () => s.threads,
    eventsFile: (id) => path.join(dir, `${id}.ndjson`),
    inboxCount: () => s.inbox,
    idleMs: () => {
      s.idleAsked++;
      return Promise.resolve(s.idle);
    },
    publish: (n) => {
      if (n.method === 'quilt.updated') s.sent.push(n.params);
    },
  };
  const make = () => new Quilt(deps);
  const quilt = make();
  const m = quiltMethods(quilt);
  const get = (threads?: number) => m['quilt.get']!({ ...(threads !== undefined ? { threads } : {}) }) as Extract<QuiltAnswer, { on: true }>;
  const square = (n: string) => get().squares.find((x) => x.id === T(n))!;
  const tell = (n: object) => quilt.hear(n as Notification);
  const event = (e: object, threadId = 't') => tell({ method: 'thread.event', params: { threadId, event: { seq: 1, ts: new Date(clock.now()).toISOString(), ...e } as PersistedEvent } });
  const turnEnd = (more: object = {}) => quilt.turnEnded({ kind: 'turn.end', threadId: 't', outcome: 'completed', edited: [], ...more } as ThreadActivity);
  return Object.assign(s, { quilt, make, m, get, square, tell, event, turnEnd, saved: () => JSON.parse(fs.readFileSync(file, 'utf8')) });
}
const settle = () => new Promise((r) => setImmediate(r));

test('quilt: off, it answers only that and records nothing', async () => {
  const s = setup({ on: false, threads: many(100, local(3)), idle: 9e9 });
  assert.deepEqual(s.m['quilt.get']!({ threads: 5000 }), { on: false });
  assert.deepEqual(s.m['quilt.shown']!({ ids: [T('threads-100')] }), { on: false });
  s.event({ type: 'user.message', text: 'x', images: [], origin: 'phone' });
  s.turnEnd();
  s.tell({ method: 'thread.updated', params: { thread: { id: 'new' } } });
  s.clock.advance(60_000);
  await settle();
  assert.equal(fs.existsSync(s.file), false);
  assert.equal(s.idleAsked, 0);
  assert.deepEqual(s.sent, []);
});

test('quilt: the first time, past squares arrive seen but the highest thread count, which the app celebrates', () => {
  const s = setup({ threads: many(100, local(3)) });
  const q = s.get(5000);
  assert.equal(q.squares.length, 16);
  assert.deepEqual(q.squares.slice(0, 4).map((x) => x.id), ['threads-100', 'threads-1000', 'threads-5000', 'threads-10000'].map(T));
  assert.ok(s.square('threads-100').seenAt);
  assert.ok(s.square('threads-1000').seenAt);
  assert.ok(s.square('day-100').seenAt);
  const top = s.square('threads-5000');
  assert.ok(top.at && !top.shownAt && !top.seenAt);
  assert.deepEqual(s.square('threads-10000'), { id: T('threads-10000'), progress: { have: 5000, of: 10000 } });
  assert.deepEqual(s.square('inbox'), { id: T('inbox') }, 'nothing to count: no progress');
});

test('quilt: shown, then seen, are kept over a restart, and ids that mean nothing are ignored', () => {
  const s = setup({ threads: many(100, local(3)) });
  s.get();
  const before = s.sent.length;
  const shown = s.m['quilt.shown']!({ ids: [T('threads-100'), T('inbox'), 'someone.else', 7] }) as Extract<QuiltAnswer, { on: true }>;
  assert.ok(shown.squares[0]!.shownAt && !shown.squares[0]!.seenAt);
  assert.equal(shown.squares.find((x) => x.id === T('inbox'))!.at, undefined);
  assert.equal(s.sent.length, before + 1);
  assert.deepEqual(s.sent.at(-1), shown, 'every client hears what quilt.get answers');
  s.m['quilt.shown']!({ ids: [T('threads-100')] });
  assert.equal(s.sent.length, before + 1, 'nothing changed: nothing sent');
  s.m['quilt.seen']!({ ids: [T('threads-100')] });
  const again = quiltMethods(s.make())['quilt.get']!({}) as Extract<QuiltAnswer, { on: true }>;
  assert.ok(again.squares[0]!.shownAt && again.squares[0]!.seenAt);
  assert.throws(() => s.m['quilt.seen']!({ ids: 'all' }), /ids/);
  assert.throws(() => s.m['quilt.get']!({ threads: -1 }), /threads/);
});

test('quilt: deleting threads, or a smaller count from the app, loses nothing', () => {
  const s = setup({ threads: many(100, local(80, 9)) });
  s.get(1000);
  s.threads = [];
  const q = s.get(3);
  assert.equal(q.stats.threads, 1000);
  assert.equal(q.stats.mostInADay, 100);
  assert.equal(q.stats.daysInARow, 1);
  assert.ok(s.square('day-100').at && s.square('threads-1000').at);
});

test('quilt: a new thread earns a square, celebrated once and told to every client', () => {
  const s = setup({ threads: many(99, local(3)) });
  s.get();
  s.threads = [...s.threads, thread(local(80))];
  s.tell({ method: 'thread.updated', params: { thread: { id: s.threads.at(-1)!.id } } });
  assert.equal(s.sent.length, 0, 'worked out a moment later, not on every event');
  s.clock.advance(5_000);
  assert.equal(s.sent.length, 1);
  assert.ok(s.square('threads-100').at && !s.square('threads-100').shownAt);
  // Before the app got to it, the count it gives passes the next one too.
  s.get(1000);
  assert.ok(s.square('threads-100').seenAt, 'only the highest is left to celebrate');
  assert.ok(!s.square('threads-1000').shownAt);
});

test('quilt: a message from the phone and a patch written in a thread earn theirs', () => {
  const s = setup();
  s.get();
  s.event({ type: 'user.message', text: 'x', images: [] });
  s.event({ type: 'user.message', text: 'x', images: [], origin: 'schedule' });
  s.event({ type: 'tool.call', itemId: 'a', name: 'Read', kind: 'read', title: '', input: { file_path: '/r/.threadbear/patches/a.ts' } });
  s.event({ type: 'tool.call', itemId: 'a', name: 'Edit', kind: 'edit', title: '', input: { file_path: '/r/src/a.ts', new_string: '.threadbear/patches/a.ts' } });
  assert.equal(s.sent.length, 0);
  s.event({ type: 'user.message', text: 'x', images: [], origin: 'phone' });
  s.event({ type: 'tool.call', itemId: 'a', name: 'Write', kind: 'write', title: '', input: { file_path: '/r/.threadbear/patches/a.ts' } });
  assert.equal(s.sent.length, 2);
  assert.ok(s.square('away').at && s.square('plugin').at && !s.square('away').shownAt);
});

test("quilt: a week's allowance running out, not the 5-hour one", () => {
  const s = setup();
  const accounts = (windows: object[], stale?: true) => s.tell({ method: 'accounts.updated', params: { accounts: [{ id: 'a', usage: { windows, readAt: '', source: 'live', ...(stale ? { stale } : {}) } } as unknown as Account, { id: 'b' }] } });
  const later = new Date(NOW + DAY).toISOString();
  accounts([{ kind: 'weekly', title: 'Weekly', remainingPercent: 0, resetsAt: later }]);
  s.get();
  assert.equal(s.square('allowance').at, undefined, 'nothing counts before the app has asked for the quilt');
  accounts([{ kind: 'five_hour', title: '5-hour', remainingPercent: 0, resetsAt: later }, { kind: 'weekly', title: 'Weekly', remainingPercent: 1.5, resetsAt: later }]);
  accounts([{ kind: 'weekly', title: 'Weekly', remainingPercent: 0, resetsAt: new Date(NOW - 1).toISOString() }]);
  accounts([{ kind: 'weekly', title: 'Weekly', remainingPercent: 0, resetsAt: later }], true);
  assert.equal(s.square('allowance').at, undefined);
  accounts([{ kind: 'weekly', title: 'Weekly', remainingPercent: 0.4, resetsAt: later }]);
  assert.ok(s.square('allowance').at);
});

test('quilt: a turn finishing overnight counts with the computer untouched for two hours', async () => {
  const at = async (hour: number, idle: number | undefined, outcome = 'completed') => {
    const s = setup({ now: local(80, hour), ...(idle !== undefined ? { idle } : {}) });
    s.get();
    s.turnEnd({ outcome });
    await settle();
    return { earned: Boolean(s.square('asleep').at), asked: s.idleAsked };
  };
  assert.deepEqual(await at(3, 2 * 3_600_000), { earned: true, asked: 1 });
  assert.deepEqual(await at(0, 2 * 3_600_000), { earned: true, asked: 1 });
  assert.deepEqual(await at(3, 2 * 3_600_000 - 1), { earned: false, asked: 1 });
  assert.deepEqual(await at(3, undefined), { earned: false, asked: 1 }, "a machine that can't say");
  assert.deepEqual(await at(6, 9e9), { earned: false, asked: 0 });
  assert.deepEqual(await at(23, 9e9), { earned: false, asked: 0 });
  assert.deepEqual(await at(3, 9e9, 'failed'), { earned: false, asked: 0 });
});

test('quilt: the Inbox emptied, once it stays so for ten seconds', () => {
  const s = setup();
  s.get();
  const look = (n: number | undefined) => {
    s.inbox = n;
    s.tell({ method: 'thread.updated', params: { thread: { id: 't' } } });
    s.clock.advance(1_500);
  };
  look(0);
  s.clock.advance(60_000);
  assert.equal(s.square('inbox').at, undefined, 'it was never full');
  look(3);
  look(0);
  look(1);
  s.clock.advance(60_000);
  assert.equal(s.square('inbox').at, undefined, 'something came back');
  look(0);
  s.clock.advance(5_000);
  assert.equal(s.square('inbox').at, undefined);
  s.clock.advance(6_000);
  assert.ok(s.square('inbox').at);
});

test('quilt: the one-time look through old events finds the first phone message and patch, quietly', async () => {
  const [a, b, c] = [thread(local(1), { id: 'a' }), thread(local(2), { id: 'b' }), thread(local(3), { id: 'c' })];
  const ts = (d: number) => new Date(local(d)).toISOString();
  const phone = (d: number) => ({ seq: 1, ts: ts(d), type: 'user.message', text: 'hi', images: [], origin: 'phone' });
  const s = setup({
    threads: [c!, a!, b!],
    events: {
      a: [
        // Both only quoted: a reply about the phone, and a file whose text names a patch.
        { seq: 1, ts: ts(1), type: 'assistant.text', itemId: 'm', text: '{"origin":"phone"} in .threadbear/patches/x.ts' },
        { seq: 2, ts: ts(1), type: 'tool.call', itemId: 'i', name: 'mcp__x__y', kind: 'mcp', title: '', input: { origin: 'phone' } },
        { seq: 3, ts: ts(1), type: 'assistant.text', itemId: 'm', text: 'x'.repeat(3_000_000) },
        phone(9),
      ],
      b: [phone(4), { seq: 2, ts: ts(5), type: 'edit.diff', itemId: 'e', path: '/r/.threadbear/patches/x.ts', hunks: [] }],
      // c has no events file at all.
    },
  });
  s.get();
  await s.quilt.scanned();
  assert.equal(s.square('away').at, ts(4), "the earliest, not the oldest thread's");
  assert.equal(s.square('plugin').at, ts(5));
  assert.ok(s.square('away').seenAt && s.square('plugin').seenAt, 'from the past: nothing to celebrate');
  assert.equal(s.saved().scanned, true);
  // Done once: a later start doesn't read them again.
  fs.writeFileSync(path.join(s.dir, 'a.ndjson'), '');
  const again = s.make();
  again.start();
  await again.scanned();
  assert.equal((again.answer() as Extract<QuiltAnswer, { on: true }>).squares.find((x) => x.id === T('away'))!.at, ts(4));
});

test("quilt: a look through old events that was cut short isn't recorded as done", async () => {
  const s = setup({ threads: [thread(local(1), { id: 'a' })], events: { a: [{ seq: 1, ts: '2026-10-02T00:00:00.000Z', type: 'user.message', text: '', images: [], origin: 'phone' }] } });
  s.get();
  s.quilt.stop();
  await s.quilt.scanned();
  assert.notEqual(s.saved().scanned, true);
  const again = s.make();
  again.start();
  s.clock.advance(120_000);
  await again.scanned();
  assert.equal(s.saved().scanned, true);
  assert.ok(s.saved().squares[T('away')].seenAt);
});

test("quilt: a newer runner's ledger keeps what this one doesn't know", () => {
  const theirs = { version: 9, sewnBy: 'bear', threads: 100, days: { '2026-12-01': 4 }, squares: { 'acme.walkies': { at: '2026-12-01T00:00:00.000Z', colour: 'red' }, [T('threads-100')]: { at: '2026-12-01T00:00:00.000Z', shownAt: '2026-12-01T00:00:00.000Z', note: 1 }, [T('inbox')]: 'yes' } };
  const s = setup({ file: JSON.stringify(theirs) });
  assert.equal(s.get().squares.length, 16, "a square this runner can't describe isn't sent");
  s.m['quilt.seen']!({ ids: [T('threads-100'), 'acme.walkies'] });
  const now = s.saved();
  assert.equal(now.version, 9);
  assert.equal(now.sewnBy, 'bear');
  assert.deepEqual(now.squares['acme.walkies'], theirs.squares['acme.walkies']);
  assert.equal(now.squares[T('threads-100')].note, 1);
  assert.ok(now.squares[T('threads-100')].seenAt);
  assert.equal(now.squares[T('threads-100')].at, '2026-12-01T00:00:00.000Z');
});

test("quilt: a ledger that can't be read is put aside, not written over", () => {
  const s = setup({ file: '{"squares": {', threads: many(100, local(3)) });
  assert.ok(s.square('threads-100').at);
  const aside = fs.readdirSync(s.dir).filter((f) => f.startsWith('quilt.json.unreadable'));
  assert.equal(aside.length, 1);
  assert.equal(fs.readFileSync(path.join(s.dir, aside[0]!), 'utf8'), '{"squares": {');
});

test('quilt: switching it on or off tells every client, and keeps what was earned', () => {
  const s = setup({ threads: many(100, local(3)) });
  s.get(5000);
  s.sent.length = 0;
  s.on = false;
  s.tell({ method: 'settings.updated', params: {} });
  s.tell({ method: 'settings.updated', params: {} });
  assert.deepEqual(s.sent, [{ on: false }]);
  s.on = true;
  s.tell({ method: 'settings.updated', params: {} });
  assert.equal(s.sent.length, 2);
  assert.deepEqual(s.sent[1], s.get());
  assert.ok(s.square('threads-5000').at);
  // Edited into runner.json by hand: noticed when an app next asks.
  s.on = false;
  assert.deepEqual(s.m['quilt.get']!({}), { on: false });
  assert.deepEqual(s.sent.slice(2), [{ on: false }]);
});

test('quilt: switched on after the app asked, the count it gave stands', () => {
  const s = setup({ on: false, threads: many(1000, local(3)) });
  s.m['quilt.get']!({ threads: 5000 });
  s.on = true;
  s.tell({ method: 'settings.updated', params: {} });
  const q = s.sent.at(-1) as Extract<QuiltAnswer, { on: true }>;
  assert.deepEqual(q.squares.filter((x) => x.at && !x.shownAt).map((x) => x.id), [T('threads-5000')]);
});

test('quilt: something going wrong in it never reaches the runner', async () => {
  const s = setup({ threads: many(100, local(3)), now: local(80, 3) });
  s.get();
  Object.defineProperty(s, 'threads', { get: () => { throw new Error('broken'); } });
  Object.defineProperty(s, 'inbox', { get: () => { throw new Error('broken'); } });
  Object.defineProperty(s, 'idle', { get: () => { throw new Error('broken'); } });
  s.tell({ method: 'thread.updated', params: { thread: { id: 'x' } } });
  s.tell({ method: 'accounts.updated', params: { accounts: 'no' } });
  s.turnEnd();
  s.clock.advance(60_000);
  await settle();
  s.quilt.stop();
  s.event({ type: 'user.message', text: 'x', images: [], origin: 'phone' });
  assert.equal(s.saved().squares[T('away')], undefined, 'and once stopped it does nothing');
});
