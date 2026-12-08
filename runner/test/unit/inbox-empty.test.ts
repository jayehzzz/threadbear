// "Or if inbox empties" (src/inbox-empty.ts; runner/hibernation.ts,
// checkInboxEmpty). Mike, 3 Dec 2026: put a thread off till tomorrow, but
// have it come back as soon as he's cleared everything else.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeHarness, tick } from '../helpers/fakes.ts';
import { NEW_WATCH, SETTLE_MS, elsewhereInInbox, inboxStep, type InboxWatch, type Sleeper } from '../../src/inbox-empty.ts';

const T0 = Date.parse('2026-12-03T01:00:00Z');
const A: Sleeper = { id: 'a', snoozedAt: '2026-12-03T00:10:00Z' };
const B: Sleeper = { id: 'b', snoozedAt: '2026-12-03T00:05:00Z' };

// Steps through looks at the Inbox: [time offset, count].
function run(looks: [number, number | undefined][], sleepers: Sleeper[], from: InboxWatch = NEW_WATCH) {
  let w = from;
  const woke: string[] = [];
  let recheckAt: number | undefined;
  for (const [dt, count] of looks) {
    const step = inboxStep(w, { now: T0 + dt, count, sleepers: sleepers.filter((s) => !woke.includes(s.id)) });
    w = step.watch;
    recheckAt = step.recheckAt;
    if (step.wake) woke.push(step.wake);
  }
  return { woke, watch: w, recheckAt };
}

test('put away with the Inbox already empty, or as its last thread, it waits for the Inbox to fill and empty again', () => {
  assert.deepEqual(run([[0, 0], [SETTLE_MS * 3, 0]], [A]).woke, []);
  assert.deepEqual(run([[0, 0], [1000, 2], [2000, 0], [2000 + SETTLE_MS, 0]], [A]).woke, ['a']);
});

test('the Inbox has to stay empty a while: a moment empty wakes nothing', () => {
  const r = run([[0, 1], [1000, 0], [2000, 1], [2000 + SETTLE_MS, 1]], [A]);
  assert.deepEqual(r.woke, []);
  const settling = run([[0, 1], [1000, 0]], [A]);
  assert.equal(settling.recheckAt, T0 + 1000 + SETTLE_MS, 'a look booked for when it has settled');
  assert.deepEqual(run([[0, 1], [1000, 0], [SETTLE_MS, 0]], [A]).woke, [], 'not before');
});

test('one wakes at a time, the one put away longest ago, and the next waits for the Inbox to empty again', () => {
  const first = run([[0, 3], [1000, 0], [1000 + SETTLE_MS, 0]], [A, B]);
  assert.deepEqual(first.woke, ['b']);
  // Still armed, so it goes next time the Inbox (with b in it) empties.
  const next = run([[0, 1], [500, 0], [500 + SETTLE_MS, 0]], [A], first.watch);
  assert.deepEqual(next.woke, ['a']);
});

test("not knowing what's in the Inbox wakes nothing, and forgets nothing", () => {
  assert.deepEqual(run([[0, 1], [1000, undefined], [1000 + SETTLE_MS, undefined]], [A]).woke, []);
  assert.deepEqual(run([[0, 1], [1000, undefined], [2000, 0], [2000 + SETTLE_MS, 0]], [A]).woke, ['a']);
});

test("another Mac's row counts by its wait state, starred and archived ones never", () => {
  const now = T0;
  const row = { needsYou: false, unread: false };
  assert.equal(elsewhereInInbox({ ...row, waitState: 'done' }, now), true);
  assert.equal(elsewhereInInbox({ ...row, waitState: 'working' }, now), false);
  assert.equal(elsewhereInInbox({ ...row, waitState: 'hibernating' }, now), false);
  assert.equal(elsewhereInInbox({ ...row, waitState: 'aNewState' }, now), true, 'drawn in the Inbox, as the app does');
  assert.equal(elsewhereInInbox({ ...row, waitState: 'needsYou', starredAt: 'x' }, now), false);
  assert.equal(elsewhereInInbox({ ...row, waitState: 'done', archivedAt: 'x' }, now), false);
  // An older runner's row, with no wait state.
  assert.equal(elsewhereInInbox({ ...row, unread: true }, now), true);
  assert.equal(elsewhereInInbox({ ...row, unread: true, snoozedUntil: new Date(now + 1000).toISOString() }, now), false);
});

// Two threads in the Inbox: Mike puts one off till tomorrow or the Inbox
// emptying, then archives the other.
async function setup() {
  const h = makeHarness();
  h.runner.schedulesFor = () => [];
  const make = (text: string) => {
    const { thread } = h.runner.create({ text, accountId: 'claude-3' });
    const s = h.adapter.last;
    s.init();
    s.text(`m${text}`, 'Done.');
    s.result();
    return thread.id;
  };
  const later = make('Write the release notes');
  const other = make('Fix the flaky test');
  await tick();
  return { h, later, other };
}

const tomorrow = (h: ReturnType<typeof makeHarness>) => new Date(h.clock.now() + 86_400_000).toISOString();
const notes = (h: ReturnType<typeof makeHarness>, id: string) => h.events(id).filter((e) => e.type === 'system.note').map((e) => String(e.text));
const asleep = (h: ReturnType<typeof makeHarness>, id: string) => h.runner.list(['snoozed']).some((t) => t.id === id);

test('archiving the last other thread wakes it, once the Inbox has stayed empty, saying why', async () => {
  const { h, later, other } = await setup();
  const t = h.runner.update({ threadId: later, snoozedUntil: tomorrow(h), wakeOnEmptyInbox: true }).thread;
  assert.equal(t.wakeOnEmptyInbox, true);
  assert.match(notes(h, later).at(-1) ?? '', / or your Inbox empties\.$/);
  await tick();
  h.runner.update({ threadId: other, archived: true });
  await tick();
  assert.ok(asleep(h, later), 'not straight away');
  h.clock.advance(SETTLE_MS);
  await tick();
  assert.ok(!asleep(h, later), 'woke');
  assert.match(notes(h, later).at(-1) ?? '', /^Woke up.*: your Inbox emptied\.$/);
  assert.equal(h.runner.get(later).wakeOnEmptyInbox, undefined);
});

test('hibernating the last thread in the Inbox leaves it asleep', async () => {
  const { h, later, other } = await setup();
  h.runner.update({ threadId: other, archived: true });
  await tick();
  h.runner.update({ threadId: later, snoozedUntil: tomorrow(h), wakeOnEmptyInbox: true });
  await tick();
  h.clock.advance(SETTLE_MS * 2);
  await tick();
  assert.ok(asleep(h, later));
});

test("an agent's snooze, or one with no time, can't ask for it", async () => {
  const { h, later } = await setup();
  h.runner.update({ threadId: later, snoozedUntil: tomorrow(h), wakeOnEmptyInbox: true, byAgent: true });
  assert.equal(h.runner.get(later).wakeOnEmptyInbox, undefined);
  h.runner.update({ threadId: later, snoozedUntil: 'restart', wakeOnEmptyInbox: true });
  assert.equal(h.runner.get(later).wakeOnEmptyInbox, undefined);
});

test('a starred thread is not the Inbox', async () => {
  const { h, later, other } = await setup();
  h.runner.update({ threadId: later, snoozedUntil: tomorrow(h), wakeOnEmptyInbox: true });
  await tick();
  h.runner.update({ threadId: other, starred: true });
  await tick();
  h.clock.advance(SETTLE_MS);
  await tick();
  assert.ok(!asleep(h, later), 'woke with only a starred thread left');
});

test("another Mac's thread in the Inbox keeps it asleep, and nothing wakes before those rows are in", async () => {
  const { h, later, other } = await setup();
  let elsewhere: number | undefined = 1;
  h.runner.inboxElsewhere = () => elsewhere;
  h.runner.update({ threadId: later, snoozedUntil: tomorrow(h), wakeOnEmptyInbox: true });
  await tick();
  h.runner.update({ threadId: other, archived: true });
  await tick();
  h.clock.advance(SETTLE_MS);
  await tick();
  assert.ok(asleep(h, later));
  elsewhere = undefined;
  h.runner.checkInboxEmpty();
  h.clock.advance(SETTLE_MS);
  await tick();
  assert.ok(asleep(h, later));
  elsewhere = 0;
  h.runner.checkInboxEmpty();
  h.clock.advance(SETTLE_MS);
  await tick();
  assert.ok(!asleep(h, later));
});

test('deleting the last other thread wakes it too', async () => {
  const { h, later, other } = await setup();
  h.runner.update({ threadId: later, snoozedUntil: tomorrow(h), wakeOnEmptyInbox: true });
  await tick();
  h.runner.delete(other);
  await tick();
  h.clock.advance(SETTLE_MS);
  await tick();
  assert.ok(!asleep(h, later));
});
