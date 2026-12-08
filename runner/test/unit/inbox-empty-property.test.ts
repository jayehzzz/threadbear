// Property tests for hibernating until the Inbox empties (src/inbox-empty.ts
// inboxStep) and the wait state behind every section (src/wait-state.ts):
// random runs of looks at the Inbox, with sleepers coming and going, checked
// against the contract in inbox-empty.ts's header comment; random thread
// records checked against waitStateOf's stated precedence.
//
// Bug family "hibernation and inbox-empty wakes":
//   8a1da2555  Runner: hibernate until a time or the Inbox emptying, whichever
//              comes first
//   ec7d1a6f4  Inbox-empty wakes: skip stale wait states, look on delete, retry
//              a failed wake, count draining threads (the retry puts back the
//              watch from before the step, so a step mustn't change it)
//   75d9e3778  An agent's snooze running out while a schedule is booked stays
//              under Hibernating
//   36b0dcbc4  No Hibernating flash while a wake waits to start
//   199d29e34  Busy threads go under Running even with an unread reply
//   66a74f7d7  Queued message from Mike puts its thread under Running at once
//
// PROP_RUNS=5000 for a deep pass; a failure prints PROP_REPLAY to rerun it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NEW_WATCH, SETTLE_MS, inboxStep, type InboxWatch, type Sleeper } from '../../src/inbox-empty.ts';
import { WAIT_STATES, allowed, sectionOf, waitStateOf, type WaitInputs, type WaitState } from '../../src/wait-state.ts';
import { array, bool, check, constant, elementOf, frequency, int, map, record, tuple, type Gen } from '../helpers/prop.ts';

// ---------------------------------------------------------------- inboxStep

const T0 = Date.parse('2026-12-03T01:00:00Z');
const IDS = ['a', 'b', 'c', 'd', 'e'] as const;

// When each was put away: ties, ones with none, and ones that aren't a date.
const snoozedAt: Gen<string | undefined> = frequency<string | undefined>(
  [6, map(int(0, 4), (m) => new Date(T0 - 3_600_000 + m * 60_000).toISOString())],
  [1, constant(undefined)],
  [1, constant('not a date')],
);

type Look = {
  // Time since the last look: often 0, often around SETTLE_MS.
  dt: number;
  count: number | undefined;
  // Which sleeper (if any) is put away or woken by hand before this look.
  toggle?: (typeof IDS)[number];
};

const look: Gen<Look> = record<Look>({
  dt: frequency([2, constant(0)], [3, int(1, 3000)], [3, elementOf(SETTLE_MS - 1, SETTLE_MS, SETTLE_MS + 1)], [2, int(0, 3 * SETTLE_MS)]),
  count: frequency<number | undefined>([2, constant(undefined)], [5, constant(0)], [3, int(1, 4)]),
  toggle: frequency<(typeof IDS)[number] | undefined>([3, constant(undefined)], [2, elementOf(...IDS)]),
});

type Scenario = { stamps: (string | undefined)[]; start: number; looks: Look[] };
const scenario: Gen<Scenario> = record<Scenario>({
  stamps: tuple(snoozedAt, snoozedAt, snoozedAt, snoozedAt, snoozedAt),
  // Which sleepers are already asleep at the first look (a bitmask).
  start: int(0, 31),
  looks: array(look, { min: 1, max: 40 }),
});

type Trace = { now: number; count: number | undefined; sleepers: Sleeper[]; before: InboxWatch; wake?: string; recheckAt?: number; watch: InboxWatch };

const copyWatch = (w: InboxWatch) => ({ emptySince: w.emptySince, armed: [...w.armed].sort() });

// Drives inboxStep as hibernation.ts does: a woken thread stops sleeping.
function drive(s: Scenario): Trace[] {
  const asleep = new Set<string>(IDS.filter((_, i) => s.start & (1 << i)));
  let w = NEW_WATCH;
  let now = T0;
  const out: Trace[] = [];
  for (const l of s.looks) {
    now += l.dt;
    if (l.toggle) {
      if (asleep.has(l.toggle)) asleep.delete(l.toggle);
      else asleep.add(l.toggle);
    }
    const sleepers = IDS.filter((id) => asleep.has(id)).map((id) => ({ id, ...(s.stamps[IDS.indexOf(id)] !== undefined ? { snoozedAt: s.stamps[IDS.indexOf(id)] } : {}) }));
    const before = w;
    const beforeCopy = copyWatch(before);
    const step = inboxStep(w, { now, count: l.count, sleepers });
    // A failed wake puts `before` back (ec7d1a6f4): the step mustn't have changed it.
    assert.deepEqual(copyWatch(before), beforeCopy, 'the step left the watch it was given as it was');
    out.push({ now, count: l.count, sleepers, before, wake: step.wake, recheckAt: step.recheckAt, watch: step.watch });
    w = step.watch;
    if (step.wake) asleep.delete(step.wake);
  }
  return out;
}

// The order hibernation.ts wakes in, from the header: the one put away
// longest ago; no time (or no date) goes last; ties by id.
function putAwayKey(s: Sleeper): [number, string] {
  const t = s.snoozedAt === undefined ? NaN : Date.parse(s.snoozedAt);
  return [Number.isNaN(t) ? Infinity : t, s.id];
}
const wakesFirst = (a: Sleeper, b: Sleeper) => {
  const [ta, ia] = putAwayKey(a);
  const [tb, ib] = putAwayKey(b);
  return ta < tb || (ta === tb && ia < ib);
};

// The contract, from the trace alone (not the watch): who is armed (seen the
// Inbox full while asleep, and asleep at every look since, not woken since),
// and when the current run of empty looks started (reset by a full look, a
// look that can't tell, or a wake).
function contract(trace: Trace[]) {
  const armed = new Set<string>();
  let runStart: number | undefined;
  return trace.map((t) => {
    const ids = new Set(t.sleepers.map((s) => s.id));
    for (const id of [...armed]) if (!ids.has(id)) armed.delete(id);
    const was = { armed: new Set(armed), runStart };
    if (t.count === undefined) runStart = undefined;
    else if (t.count > 0) {
      for (const id of ids) armed.add(id);
      runStart = undefined;
    } else runStart ??= t.now;
    const ready = t.sleepers.filter((s) => armed.has(s.id));
    const settled = t.count === 0 && runStart !== undefined && t.now >= runStart + SETTLE_MS;
    const expectWake = settled && ready.length ? ready.reduce((a, b) => (wakesFirst(b, a) ? b : a)).id : undefined;
    if (expectWake) {
      armed.delete(expectWake);
      runStart = undefined;
    }
    return { was, runStart: t.count === 0 ? (was.runStart ?? t.now) : undefined, ready, expectWake };
  });
}

test('inbox-empty: a woken thread is asleep at that look, and nothing wakes on a look that cannot tell or that sees the Inbox full', async () => {
  await check('wake safety', scenario, (s) => {
    for (const t of drive(s)) {
      if (t.wake === undefined) continue;
      assert.equal(typeof t.wake, 'string');
      assert.ok(t.sleepers.some((x) => x.id === t.wake), `${t.wake} wasn't asleep`);
      assert.equal(t.count, 0, 'woke on a look that saw the Inbox empty');
    }
  }, { runs: 300 });
});

test('inbox-empty: a wake only comes once the Inbox has stayed empty for SETTLE_MS, to one that saw it full while asleep', async () => {
  await check('settled and armed', scenario, (s) => {
    const trace = drive(s);
    const c = contract(trace);
    trace.forEach((t, i) => {
      if (t.wake === undefined) return;
      const runStart = c[i]!.runStart!;
      assert.ok(t.now - runStart >= SETTLE_MS, `woke ${t.now - runStart} ms into an empty run`);
      assert.ok(c[i]!.was.armed.has(t.wake), 'woke one put away (or put away again) since the Inbox was last full');
    });
  }, { runs: 300 });
});

test('inbox-empty: the one woken is the one put away longest ago, and none is missed once the Inbox has settled', async () => {
  let wakes = 0;
  let multi = 0;
  await check('order and liveness', scenario, (s) => {
    const trace = drive(s);
    const c = contract(trace);
    trace.forEach((t, i) => assert.equal(t.wake, c[i]!.expectWake, `look ${i} at +${t.now - T0} ms, count ${t.count}`));
    wakes += trace.filter((t) => t.wake).length;
    multi += trace.filter((t, i) => t.wake && c[i]!.ready.length > 1).length;
  }, { runs: 300 });
  // The runs reach what they check: wakes, and wakes with a choice to make.
  assert.ok(wakes > 50 && multi > 10, `${wakes} wakes, ${multi} with a choice`);
});

test('inbox-empty: one put away while the Inbox was already empty waits for it to fill and empty again', async () => {
  // A run that starts with the Inbox empty and nobody asleep, puts one to
  // sleep, and never sees the Inbox full: nothing ever wakes.
  const neverFull = map(scenario, (s) => ({ ...s, start: 0, looks: s.looks.map((l) => ({ ...l, count: l.count === undefined ? undefined : 0 })) }));
  await check('no full, no wake', neverFull, (s) => {
    for (const t of drive(s)) assert.equal(t.wake, undefined);
  }, { runs: 200 });
});

test('inbox-empty: a look booked for recheckAt, with nothing changed, wakes one', async () => {
  await check('recheck lands', scenario, (s) => {
    for (const t of drive(s)) {
      if (t.recheckAt === undefined) continue;
      assert.equal(t.count, 0);
      assert.ok(t.recheckAt > t.now, 'booked for later');
      assert.equal(t.wake, undefined);
      const again = inboxStep(t.watch, { now: t.recheckAt, count: 0, sleepers: t.sleepers });
      assert.ok(again.wake !== undefined, 'the booked look woke nobody');
    }
  }, { runs: 200 });
});

test('inbox-empty: a wake retried from the watch before it (ec7d1a6f4) wakes the same one', async () => {
  await check('retry', scenario, (s) => {
    for (const t of drive(s)) {
      if (t.wake === undefined) continue;
      const retry = inboxStep(t.before, { now: t.now, count: 0, sleepers: t.sleepers });
      assert.equal(retry.wake, t.wake);
    }
  }, { runs: 200 });
});

// ---------------------------------------------------------------- waitStateOf

const NOW = Date.parse('2026-12-04T10:00:00Z');
const FUTURE = new Date(NOW + 3_600_000).toISOString();
const PAST = new Date(NOW - 3_600_000).toISOString();

type Opts = { now: number; scheduled: boolean; helpers?: number; queued?: boolean; coordinator?: boolean };
type Case = { t: WaitInputs; o: Opts; starred: boolean };

const opt = <T,>(g: Gen<T>): Gen<T | undefined> => frequency<T | undefined>([1, constant(undefined)], [1, g]);
const drop = <T extends object>(o: T): T => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;

const inputs: Gen<WaitInputs> = map(
  record({
    status: elementOf('idle', 'running', 'starting', 'waiting', 'error', 'stopped'),
    needsYou: bool,
    needs: opt(elementOf<'you' | 'nothing'>('you', 'nothing')),
    asks: opt(array(map(opt(bool), (ticked) => drop({ ticked })), { max: 3 })),
    asksAfterJobs: opt(constant(true as const)),
    pendingReviews: opt(int(0, 2)),
    background: opt(array(map(elementOf('shell', 'agent', 'other', 'workflow'), (kind) => ({ kind })), { max: 2 })),
    snoozedUntil: opt(elementOf(FUTURE, PAST, 'not a date')),
    snoozedUntilRestart: opt(bool),
    wakeWhen: opt(map(tuple(opt(constant('ci green')), opt(constant(true as const))), ([topic, agent]) => drop({ topic, agent }))),
    waitingOn: opt(array(map(opt(constant(true as const)), (done) => drop({ done })), { max: 2 })),
    awaitingAppRestart: opt(constant(true as const)),
    awaitingRuns: opt(constant(true as const)),
    looseEnds: opt(map(array(elementOf('unlanded', 'pr', 'job'), { max: 2 }), (kinds) => ({ ends: kinds.map((kind) => ({ kind })) }))),
    waitingForRoom: opt(constant({ until: FUTURE })),
    archivedAt: opt(constant(PAST)),
  }),
  (r) => drop(r) as WaitInputs,
);

const waitCase: Gen<Case> = record<Case>({
  t: inputs,
  o: map(record({ scheduled: bool, helpers: opt(int(0, 2)), queued: opt(bool), coordinator: opt(bool) }), (o) => drop({ now: NOW, ...o }) as Opts),
  starred: bool,
});

const snoozedNow = (t: WaitInputs) => Boolean(t.snoozedUntilRestart) || (t.snoozedUntil !== undefined && Date.parse(t.snoozedUntil) > NOW);
const turnRunning = (t: WaitInputs) => t.status === 'running' || t.status === 'starting';

test('wait state: archived wins over everything, and is the only state drawn under Archived', async () => {
  await check('archived', waitCase, ({ t, o, starred }) => {
    const s = waitStateOf(t, o);
    assert.ok(s in WAIT_STATES, s);
    assert.notEqual(s, 'sending', 'the runner never sends sending');
    assert.equal(s === 'archived', Boolean(t.archivedAt));
    assert.equal(sectionOf(s, starred) === 'archived', Boolean(t.archivedAt), 'starred never lifts an archived thread');
    assert.equal(sectionOf(s, starred), s !== 'archived' && starred ? 'starred' : WAIT_STATES[s].section);
  }, { runs: 300 });
});

test('wait state: a snooze still to run is put away (never the Inbox), and which kind follows waitingOn, app restart, then landing', async () => {
  await check('snoozed', waitCase, ({ t, o }) => {
    if (t.archivedAt || !snoozedNow(t)) return;
    const s = waitStateOf(t, o);
    assert.notEqual(WAIT_STATES[s].section, 'inbox');
    const want: WaitState = t.waitingOn?.some((w) => !w.done)
      ? 'onThreads'
      : t.awaitingAppRestart
        ? 'appRestart'
        : t.awaitingRuns || (t.wakeWhen?.agent && t.wakeWhen.topic && t.looseEnds?.ends.some((e) => e.kind === 'unlanded'))
          ? 'landing'
          : 'hibernating';
    assert.equal(s, want);
    // A queued message, a helper or a schedule doesn't wake it early (75d9e3778, 36b0dcbc4).
    assert.equal(waitStateOf(t, { ...o, queued: true, helpers: 2, scheduled: true }), want);
  }, { runs: 300 });
});

test('wait state: a snooze that has run out (or is not a date) counts as none', async () => {
  await check('past snooze', waitCase, ({ t, o }) => {
    if (t.snoozedUntilRestart || t.snoozedUntil === undefined || snoozedNow(t)) return;
    const { snoozedUntil: _gone, ...without } = t;
    assert.equal(waitStateOf(t, o), waitStateOf(without, o));
  }, { runs: 300 });
});

test('wait state: awake, a card goes first, then a queued message of Mike\'s (unless out of usage), and a running turn is never the Inbox', async () => {
  await check('awake precedence', waitCase, ({ t, o }) => {
    if (t.archivedAt || snoozedNow(t)) return;
    const s = waitStateOf(t, o);
    if (t.status === 'waiting') return assert.equal(s, 'card');
    if (o.queued && !t.waitingForRoom) assert.equal(s, 'working', '66a74f7d7');
    if (o.queued && t.waitingForRoom) assert.equal(s, waitStateOf(t, { ...o, queued: false }), 'out of usage, a queued message changes nothing');
    // 199d29e34: busy goes under Running even with an unread reply.
    if (turnRunning(t)) assert.equal(s, 'working');
    // Background work keeps it Running, unless the asks it ended with don't wait for that work.
    if (t.background?.length) assert.ok(['card', 'working', 'job', 'needsYou'].includes(s), s);
    if (t.background?.length && s === 'needsYou') assert.ok(t.needs === 'you' && !t.background.some((b) => b.kind === 'agent' || b.kind === 'other' || (t.asksAfterJobs && b.kind === 'shell')));
  }, { runs: 300 });
});

test('wait state: idle with nothing running, an unread reply or an open ask is the Inbox, and nothing for Mike goes by schedule, usage, coordinator', async () => {
  await check('idle precedence', waitCase, ({ t, o }) => {
    if (t.archivedAt || snoozedNow(t) || t.status === 'waiting' || turnRunning(t) || t.background?.length) return;
    if (o.queued && !t.waitingForRoom) return;
    const s = waitStateOf(t, o);
    if ((t.pendingReviews ?? 0) > 0) return assert.equal(s, 'review');
    const asksOpen = t.needs === 'you' && ((t.asks ?? []).length === 0 || t.asks!.some((a) => a.ticked !== true));
    if (t.needsYou || asksOpen) return assert.equal(s, 'needsYou');
    if ((o.helpers ?? 0) > 0) return assert.equal(s, 'job', 'a helper at work beats a booked schedule');
    if (t.status === 'idle' && t.needs !== 'you' && !t.waitingForRoom && o.scheduled) return assert.equal(s, 'scheduled');
    if (t.waitingForRoom) return assert.equal(s, 'limit');
    if (t.status === 'idle' && t.needs !== 'you' && o.coordinator) return assert.equal(s, 'hibernating');
    assert.equal(s, 'done');
  }, { runs: 300 });
});

test('wait state: archiving is a move the table allows from any state the rule gives', async () => {
  await check('archive move', waitCase, ({ t, o }) => {
    const s = waitStateOf(t, o);
    assert.ok(allowed(s, 'archived'));
    assert.ok(allowed(s, s));
  }, { runs: 100 });
});

// Not checked: that a one-field change only makes moves `allowed` lists. The
// table isn't enforced (wait-state.ts: a move it doesn't list is logged, as
// summaries are made a batch at a time and a quick turn can skip a step).
