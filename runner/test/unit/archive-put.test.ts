// The put sequence's plan (archive-put.ts): which live segments a put
// replaces, the order periods go in (newest first, R3), and that no step of
// a midnight or a month end leaves time no live segment covers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { leavesGap, putId, putOrder, putPeriod, PutForbidden, replacesFor, type Live, type LiveSegment, type PutAnswer, type SegmentBackend } from '../../src/archive-put.ts';
import { plan, type Period } from '../../src/archive-periods.ts';

const H = 3_600_000;
const seg = (p: Period, i: number): LiveSegment => ({ id: `s${i}`, t0: p.t0, t1: p.t1 });

// Whether the live segments cover [0, ∞) with no hole.
function covered(live: LiveSegment[]): boolean {
  let at = 0;
  for (;;) {
    const reach = live.filter((s) => s.t0 <= at && (s.t1 === null || s.t1 > at)).map((s) => s.t1);
    if (!reach.length) return false;
    if (reach.includes(null)) return true;
    at = Math.max(...(reach as number[]));
  }
}

// Every period of plan(before) live, then plan(after)'s `dirty` put in
// putOrder's order, each replacing exactly the live segments starting in it
// (refused where leavesGap says so): covered after every step.
function rollover(before: number, after: number, dirty: (p: Period) => boolean): { steps: number; live: LiveSegment[] } {
  let live = plan(before).map(seg);
  assert.ok(covered(live));
  const layout = plan(after);
  const order = putOrder(layout.filter(dirty), live, layout);
  for (let i = 1; i < order.length; i++) assert.ok(order[i]!.t0 < order[i - 1]!.t0, 'newest first');
  const done: Period[] = [];
  let n = 100;
  for (const p of order) {
    assert.equal(leavesGap(live, p, done), false, `the order never needs a refusal (${p.t0})`);
    const gone = new Set(replacesFor(live, p));
    live = [...live.filter((s) => !gone.has(s.id)), seg(p, n++)];
    done.push(p);
    assert.ok(covered(live), `covered after putting ${new Date(p.t0).toISOString()}`);
  }
  return { steps: order.length, live };
}

test("S6b: a midnight passing: today's new period and the open block, newest first, cover all time at every step; the old today and open block are gone at the end", () => {
  const before = Date.UTC(2026, 11, 21, 23);
  const after = Date.UTC(2026, 11, 22, 1);
  // Only today dirty: the new today alone (the old today overlaps it, which is allowed).
  const only = rollover(before, after, (p) => p.t1 === null);
  assert.equal(only.steps, 1);
  // Every changed period: the new open block replaces the old block and the old today.
  const all = rollover(before, after, (p) => p.t0 >= Date.UTC(2026, 11, 15));
  assert.deepEqual(
    all.live.filter((s) => s.t0 >= Date.UTC(2026, 11, 15)).sort((a, b) => a.t0 - b.t0).map((s) => [new Date(s.t0).toISOString().slice(0, 10), s.t1 && new Date(s.t1).toISOString().slice(0, 10)]),
    [
      ['2026-12-15', '2026-12-22'],
      ['2026-12-22', null],
    ],
  );
});

test('S6b: a month end passing: the closed month put alone would retire the old today; putOrder puts the new today first, and no step leaves a gap', () => {
  const before = Date.UTC(2026, 10, 30, 23);
  const after = Date.UTC(2026, 11, 1, 1);
  const month = (p: Period) => p.t0 === Date.UTC(2026, 10, 1);
  const r = rollover(before, after, month);
  assert.equal(r.steps, 2, 'the month, and the new today before it');
  // On its own, the month is refused while the old today reaches past it.
  const live = plan(before).map(seg);
  const nov = plan(after).find(month)!;
  assert.equal(leavesGap(live, nov, []), true);
  assert.equal(leavesGap(live, nov, [{ t0: Date.UTC(2026, 11, 1), t1: null }]), false);
  // Every period changed, and a week block boundary (the 8th) too.
  rollover(before, after, () => true);
  rollover(Date.UTC(2026, 11, 7, 23), Date.UTC(2026, 11, 8, 1), () => true);
});

test("S6b: replaces is exactly the live segments starting in the span, sorted; a put's name is fresh and PUT_ID's shape", () => {
  const live: LiveSegment[] = [
    { id: 'b', t0: 10, t1: 20 },
    { id: 'a', t0: 15, t1: null },
    { id: 'c', t0: 5, t1: 12 },
    { id: 'd', t0: 30, t1: 40 },
  ];
  assert.deepEqual(replacesFor(live, { t0: 10, t1: 30 }), ['a', 'b']);
  assert.deepEqual(replacesFor(live, { t0: 10, t1: null }), ['a', 'b', 'd']);
  assert.deepEqual(replacesFor(live, { t0: 0, t1: 5 }), []);
  const names = new Set(Array.from({ length: 50 }, putId));
  assert.equal(names.size, 50);
  for (const n of names) assert.match(n, /^[A-Za-z0-9_-]{1,64}$/);
});

test('S6b: a put that would retire a segment reaching past it is refused until something newer covers that part', () => {
  const live: LiveSegment[] = [
    { id: 'old-week', t0: 0, t1: 10 * H },
    { id: 'old-today', t0: 10 * H, t1: null },
  ];
  assert.equal(leavesGap(live, { t0: 0, t1: 20 * H }, []), true);
  assert.equal(leavesGap([...live, { id: 'new-today', t0: 20 * H, t1: null }], { t0: 0, t1: 20 * H }, []), false);
  assert.equal(leavesGap(live, { t0: 0, t1: 20 * H }, [{ t0: 20 * H, t1: null }]), false, 'a newer period done this run with no words');
  assert.equal(leavesGap(live, { t0: 0, t1: 10 * H }, []), false, 'nothing reaching past it');
  assert.equal(leavesGap(live, { t0: 0, t1: null }, []), false);
});

// A backend that answers putSegment from `answers` in turn and lists `lists`
// in turn, logging each call; `fail` throws for the call it names, once each.
function fakeBackend(answers: (PutAnswer | Error)[], lists: (Live | Error)[] = [], fail: { ticket?: Error[]; upload?: Error[] } = {}) {
  const calls: string[] = [];
  const be: SegmentBackend = {
    liveSegments: async () => {
      calls.push('live');
      const l = lists.shift() ?? { segments: [], more: false };
      if (l instanceof Error) throw l;
      return l;
    },
    indexUploadUrl: async (a) => {
      calls.push(`ticket ${a.put}`);
      const e = fail.ticket?.shift();
      if (e) throw e;
      return `url-${a.put}`;
    },
    upload: async (url) => {
      calls.push(`upload ${url}`);
      const e = fail.upload?.shift();
      if (e) throw e;
      return `stored-${url}`;
    },
    putSegment: async (a) => {
      calls.push(`put ${a.put}`);
      const x = answers.shift() ?? { ok: true, id: 'new' };
      if (x instanceof Error) throw x;
      return x;
    },
  };
  return { be, calls };
}
const kind = (k: string) => Object.assign(new Error(`refused: ${k}`), { data: { kind: k } });
const go = { mayPut: () => undefined, wait: async () => undefined };
const built = { builtRev: 1, buildSeq: 1, parts: [new Uint8Array(8)] };

test('S6b: putPeriod refuses a put that would leave a gap, before any call; Convex taking a put updates the live set, so the older period after it goes', async () => {
  const P = { t0: 0, t1: 10 * H };
  const Q = { t0: 10 * H, t1: null };
  const state = { live: { segments: [{ id: 'old-today', t0: 5 * H, t1: null }], more: false }, done: [] as { t0: number; t1: number | null }[] };
  const { be, calls } = fakeBackend([{ ok: true, id: 'new-today' }, { ok: true, id: 'new-block' }]);
  const gap = await putPeriod(be, P, built, state, go);
  assert.ok(!gap.done && /later part no newer put holds/.test(gap.why), JSON.stringify(gap));
  assert.deepEqual(calls, []);
  // Today first: then the live set has it, and the older period may retire old-today.
  const today = await putPeriod(be, Q, built, state, go);
  assert.ok(today.done && today.id === 'new-today' && today.replaced.length === 0);
  assert.deepEqual(state.live.segments.map((s) => s.id), ['old-today', 'new-today']);
  const block = await putPeriod(be, P, built, state, go);
  assert.ok(block.done && block.id === 'new-block', JSON.stringify(block));
  assert.deepEqual(block.replaced, ['old-today']);
  assert.deepEqual(state.live.segments.map((s) => s.id), ['new-block', 'new-today']);
});

test('S6b: putPeriod after `stale`, Convex listing more live segments than it returns: given up, no further put', async () => {
  const P = { t0: 0, t1: 10 * H };
  const state = { live: { segments: [], more: false } as Live, done: [] };
  const { be, calls } = fakeBackend([{ refused: 'stale', message: 'moved' }], [{ segments: [], more: true }]);
  const out = await putPeriod(be, P, built, state, go);
  assert.ok(!out.done && /more live segments/.test(out.why), JSON.stringify(out));
  assert.equal(calls.filter((c) => c.startsWith('put ')).length, 1);
  assert.equal(calls.at(-1), 'live');
});

test("S6b (B2): an older live today doesn't count as covering what a newer one retired holds past the period: Neon's case is refused", () => {
  const D = (d: number) => Date.UTC(2026, 11, d);
  // Nov 30's today still live (November's put failed), Dec 1's today with
  // future-stamped rows, Dec 2 not put: [Dec 1, Dec 2) would retire Dec 1's today.
  const live: LiveSegment[] = [
    { id: 'nov30', t0: Date.UTC(2026, 10, 30), t1: null },
    { id: 'dec1', t0: D(1), t1: null },
  ];
  assert.equal(leavesGap(live, { t0: D(1), t1: D(2) }, []), true);
  // Once Dec 2 is put (or found empty this run), it goes.
  assert.equal(leavesGap([...live, { id: 'dec2', t0: D(2), t1: null }], { t0: D(1), t1: D(2) }, []), false);
  assert.equal(leavesGap(live, { t0: D(1), t1: D(2) }, [{ t0: D(2), t1: null }]), false);
});

test('S6b (B2): catching up after days of only today being put (several old layouts live), and the first run: newest first never needs a refusal and covers all time at every step', () => {
  // Days of only today put, from Nov 24: an old today a day, all live.
  let live: LiveSegment[] = [];
  let n = 0;
  for (let d = 24; d <= 37; d++) {
    const now = Date.UTC(2026, 10, d, 12);
    const today = plan(now).find((p) => p.t1 === null)!;
    const gone = new Set(replacesFor(live, today));
    live = [...live.filter((s) => !gone.has(s.id)), seg(today, n++)];
  }
  assert.ok(live.length > 5);
  // Then everything as laid out a week on (a month end and two midnights past).
  const layout = plan(Date.UTC(2026, 11, 14, 1));
  const order = putOrder(layout, live, layout);
  const done: Period[] = [];
  for (const p of order) {
    assert.equal(leavesGap(live, p, done), false, new Date(p.t0).toISOString());
    const gone = new Set(replacesFor(live, p));
    live = [...live.filter((s) => !gone.has(s.id)), seg(p, n++)];
    done.push(p);
  }
  // The first run (nothing live): no refusal either.
  const first: Period[] = [];
  for (const p of putOrder(layout, [], layout)) {
    assert.equal(leavesGap([], p, first), false);
    first.push(p);
  }
});

test('S6b (F2, F3): a listing failing after `stale` is a try, not the end of the run; forbidden there stops it; the last try waits for nothing and lists nothing', async () => {
  const P = { t0: 0, t1: 10 * H };
  const state = () => ({ live: { segments: [], more: false } as Live, done: [] as Period[] });
  const stale: PutAnswer = { refused: 'stale', message: 'moved' };
  {
    const { be, calls } = fakeBackend([stale], [new Error('fetch failed')]);
    const out = await putPeriod(be, P, built, state(), go);
    assert.ok(out.done && out.id === 'new', JSON.stringify(out));
    assert.ok(calls.filter((c) => c === 'live').length >= 2);
  }
  {
    // The listing failing again as it's tried at once: still a try, never the end of the run.
    const { be } = fakeBackend([stale], [new Error('fetch failed'), new Error('fetch failed')]);
    const out = await putPeriod(be, P, built, state(), go);
    assert.ok(out.done && out.id === 'new', JSON.stringify(out));
  }
  {
    const { be } = fakeBackend([stale], [kind('forbidden')]);
    await assert.rejects(putPeriod(be, P, built, state(), go), PutForbidden);
  }
  {
    const waits: number[] = [];
    const { be, calls } = fakeBackend(Array.from({ length: 3 }, () => kind('retryLater')));
    const out = await putPeriod(be, P, built, state(), { ...go, tries: 3, retryMs: 1, wait: async (ms) => void waits.push(ms) });
    assert.ok(!out.done && /tried 3 times/.test(out.why));
    assert.deepEqual(waits, [1, 2], 'none after the last');
    assert.equal(calls.filter((c) => c.startsWith('put ')).length, 3);
  }
  {
    const { be, calls } = fakeBackend([stale, stale]);
    const out = await putPeriod(be, P, built, state(), { ...go, tries: 2 });
    assert.ok(!out.done && /tried 2 times \(Convex said stale/.test(out.why), JSON.stringify(out));
    assert.deepEqual(calls.filter((c) => c === 'live'), ['live'], 'listed after the first, not the last');
  }
});

test('S6b (F4): a ticket refused as badArgs because a segment it replaces went since the listing is a replan; one whose replaces still stand is given up; a refused upload (403) is a fresh put', async () => {
  const P = { t0: 0, t1: 10 * H };
  const old: LiveSegment = { id: 'old', t0: H, t1: 2 * H };
  {
    const state = { live: { segments: [old], more: false } as Live, done: [] as Period[] };
    const { be, calls } = fakeBackend([], [{ segments: [], more: false }], { ticket: [kind('badArgs')] });
    const out = await putPeriod(be, P, built, state, go);
    assert.ok(out.done && out.replaced.length === 0 && out.tries === 2, JSON.stringify(out));
    assert.equal(new Set(calls.filter((c) => c.startsWith('ticket ')).map((c) => c.slice(7))).size, 2, 'a fresh name');
  }
  {
    const state = { live: { segments: [old], more: false } as Live, done: [] as Period[] };
    const { be } = fakeBackend([], [{ segments: [old], more: false }], { ticket: [kind('badArgs')] });
    const out = await putPeriod(be, P, built, state, go);
    assert.ok(!out.done && out.refused === 'badArgs' && /refused a ticket/.test(out.why), JSON.stringify(out));
  }
  {
    const state = { live: { segments: [], more: false } as Live, done: [] as Period[] };
    const { be, calls } = fakeBackend([], [], { upload: [kind('tooMany')] });
    const out = await putPeriod(be, P, built, state, go);
    assert.ok(out.done && out.tries === 2, JSON.stringify(out));
    assert.equal(new Set(calls.filter((c) => c.startsWith('ticket ')).map((c) => c.slice(7))).size, 2);
  }
});

test('S7: one listing a try, whatever fails; a listing that failed is read again before anything goes on from the old one', async () => {
  const P = { t0: 0, t1: 10 * H };
  const old: LiveSegment = { id: 'old', t0: H, t1: 2 * H };
  const now: LiveSegment = { id: 'now', t0: H, t1: 2 * H };
  // Stale, then two listings with no answer: each its own try, and the put that goes names what's live now.
  const state = { live: { segments: [old], more: false } as Live, done: [] as Period[] };
  const { be, calls } = fakeBackend([{ refused: 'stale', message: 'moved' }], [new Error('fetch failed'), new Error('fetch failed'), { segments: [now], more: false }]);
  const out = await putPeriod(be, P, built, state, go);
  assert.ok(out.done && out.tries === 4, JSON.stringify(out));
  assert.deepEqual(out.replaced, ['now'], 'never the old set');
  assert.deepEqual(calls.map((c) => c.split(' ')[0]), ['ticket', 'upload', 'put', 'live', 'live', 'live', 'ticket', 'upload', 'put']);
  // Listings that never answer: given up at the budget, nothing sent from the old set.
  const never = fakeBackend([{ refused: 'stale', message: 'moved' }], Array.from({ length: 9 }, () => new Error('fetch failed')));
  const gave = await putPeriod(never.be, P, built, { live: { segments: [old], more: false }, done: [] }, go);
  assert.ok(!gave.done && /tried 6 times/.test(gave.why), JSON.stringify(gave));
  assert.equal(never.calls.filter((c) => c === 'live').length, 5, 'one a try');
  assert.equal(never.calls.filter((c) => c.startsWith('ticket ')).length, 1);
});

test("S7: a ticket's badArgs on the last try isn't said to be the build's fault: whether what it replaces went isn't known", async () => {
  const P = { t0: 0, t1: 10 * H };
  const { be, calls } = fakeBackend([], [], { ticket: [kind('badArgs')] });
  const out = await putPeriod(be, P, built, { live: { segments: [], more: false }, done: [] }, { ...go, tries: 1 });
  assert.ok(!out.done && out.refused === undefined && /tried 1 times \(.*went since the listing/.test(out.why), JSON.stringify(out));
  assert.ok(!calls.includes('live'));
});

test('S7: an upload the route keeps refusing is given up after one fresh put, not every part again at every try', async () => {
  const P = { t0: 0, t1: 10 * H };
  const { be, calls } = fakeBackend([], [], { upload: Array.from({ length: 9 }, () => kind('tooMany')) });
  const out = await putPeriod(be, P, { ...built, parts: [new Uint8Array(8), new Uint8Array(8)] }, { live: { segments: [], more: false }, done: [] }, go);
  assert.ok(!out.done && out.tries === 2 && /again under a fresh put/.test(out.why), JSON.stringify(out));
  assert.equal(calls.filter((c) => c.startsWith('upload ')).length, 2);
});

test('S7: a put that has to wait names the newer period it waits on; a handover stop says it is one', async () => {
  const now = Date.UTC(2026, 11, 22, 1);
  const layout = plan(now);
  const block = layout.find((p) => p.t0 === Date.UTC(2026, 11, 15))!;
  const state = { live: { segments: [{ id: 'old-today', t0: Date.UTC(2026, 11, 21), t1: null }], more: false }, done: [] as Period[] };
  const { be } = fakeBackend([]);
  const out = await putPeriod(be, block, built, state, { ...go, layout });
  assert.ok(!out.done && /waits on a newer period, 2026-12-22\.\.now/.test(out.why), JSON.stringify(out));
  const plain = await putPeriod(be, block, built, state, go);
  assert.ok(!plain.done && /the one holding 2026-12-22/.test(plain.why) && !plain.stopped, JSON.stringify(plain));
  const stop = await putPeriod(be, layout.at(-1)!, built, state, { ...go, mayPut: () => 'handing over' });
  assert.ok(!stop.done && stop.stopped && stop.why === 'handing over', JSON.stringify(stop));
});

test("S7: every ticket of a put before any part goes; one refused for room: nothing sent", async () => {
  const P = { t0: 0, t1: null };
  const big = { builtRev: 1, buildSeq: 1, parts: [new Uint8Array(8), new Uint8Array(8), new Uint8Array(4)] };
  const state = () => ({ live: { segments: [{ id: 'old', t0: 5, t1: null, bytes: 15 }], more: false }, done: [] });
  const full = fakeBackend([], [], { ticket: [undefined as unknown as Error, undefined as unknown as Error, kind('retryLater')] });
  const out = await putPeriod(full.be, P, big, state(), go);
  assert.ok(!out.done && out.room, JSON.stringify(out));
  assert.deepEqual(full.calls.map((c) => c.split(' ')[0]), ['ticket', 'ticket', 'ticket']);
  const ok = fakeBackend([]);
  const st = state();
  assert.ok((await putPeriod(ok.be, P, big, st, go)).done);
  assert.deepEqual(ok.calls.map((c) => c.split(' ')[0]), ['ticket', 'ticket', 'ticket', 'upload', 'upload', 'upload', 'put']);
  assert.deepEqual(st.live.segments.map((s) => s.bytes), [20], 'its size known for the next');
});
