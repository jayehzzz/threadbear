// The archive's index segments built and put on their own (archive-schedule.ts
// and ArchiveSearch.scheduleNow; docs/archive-search-plan.md, stage 3, S7):
// what's due when, from what the index stores and Convex holds, and end to
// end under a clock the test moves: the runner's side, its real worker,
// the text backend's fake (archive-text-backend.ts) and Convex's own segment
// functions (segment-backend.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { setEnvironmentData, Worker } from 'node:worker_threads';
import { tmpDir } from '../helpers/tmp.ts';
import { FakeBackend } from '../helpers/archive-text-backend.ts';
import { convexSegments } from '../helpers/segment-backend.ts';
import { ArchiveIndex } from '../../src/archive-index.ts';
import { Peers, writeDrainInfo, type PeerClient } from '../../src/handover.ts';
import { ArchiveSearch, formatArchiveSearch, keptThreadIds, type IndexedThread, type IndexState } from '../../src/archive-search.ts';
import { dayStart, layout, periodOf, periodSpan, plan, UNDATED_END, type Period } from '../../src/archive-periods.ts';
import { formatIndex, formatRecheck, progressOf, type Behind, type IndexStatus } from '../../src/archive-progress.ts';
import { nextDue, roomLeft, SHARED, waits, type Last, type PeriodState } from '../../src/archive-schedule.ts';
import type { Live, LiveSegment } from '../../src/archive-put.ts';
import { BACKFILL_SHARE, indexFree as freeOf, OLDER_SHARE, type Free } from '../../src/archive-limits.ts';
import { partsReader, SegmentReader } from '../../src/archive-segment.ts';
import type { ArchiveTextBackend, UploadStatus } from '../../src/archive-upload.ts';
import { KnownValues } from '../../src/secret-values.ts';
import { nullLogger } from '../../src/log.ts';
import { PATIENCE_MS } from '../helpers/patience.ts';
import { ThreadStore, type ThreadRecord } from '../../src/store.ts';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const A = '11111111-aaaa-4000-8000-000000000001';
const B = '22222222-bbbb-4000-8000-000000000002';
const span = periodSpan;
const spans = (ps: readonly Period[]) => ps.map(span);

// ---- what's due (pure)

const NOW = Date.UTC(2026, 11, 22, 0, 16);
// plan(NOW)'s periods, all covered and clean, and Convex holding each.
const MIB = 1024 * 1024;
const put = (at: number, mib = 1): Last => ({ at, fails: 0, dseq: 0, needs: mib * MIB, put: at });
const ANY: Free = { recent: Infinity, older: Infinity };
type Q = { periods: PeriodState[]; live: Live; free: Free };
function quiet(now = NOW): Q {
  const periods = plan(now).map((p): PeriodState => ({ ...p, covered: true, held: true, last: put(now - 7 * DAY) }));
  return { periods, live: { segments: periods.map((p, i) => ({ id: `s${i}`, t0: p.t0, t1: p.t1, bytes: MIB })), more: false }, free: ANY };
}
const at = (q: { periods: PeriodState[] }, name: string) => q.periods.find((p) => span(p) === name)!;
const due = (q: Q, now = NOW) => {
  const d = nextDue(q.periods, q, now);
  return d && span(d.period);
};
const TODAY = '2026-12-22..now';
const BLOCK = '2026-12-15..2026-12-22';
const NOV = '2026-11-01..2026-12-01';
const OCT = '2026-10-01..2026-11-01';

test('S7: nothing dirty and everything covered: nothing due, ever', () => {
  const q = quiet();
  for (let h = 0; h < 24 * 7; h++) assert.equal(due(q, NOW + h * HOUR), undefined);
});

test('S7: the open hour, dirty: every 10 minutes, 3 a MiB once it is over that, an hour at the most', () => {
  for (const [mib, minutes] of [[1, 10], [3, 10], [5, 15], [10, 30], [19, 57]] as const) {
    const q = quiet();
    Object.assign(at(q, TODAY), { dirt: { since: NOW, at: NOW }, last: put(NOW, mib) });
    assert.equal(due(q, NOW + minutes * MIN - 1), undefined, `${mib} MiB, just before`);
    assert.equal(due(q, NOW + minutes * MIN), TODAY, `${mib} MiB`);
  }
});

test('S7: a build that found nothing to put, just now: new text in today goes at once', () => {
  const q = quiet();
  at(q, TODAY).dirt = { since: NOW, at: NOW };
  at(q, TODAY).last = put(NOW - MIN);
  assert.equal(due(q), undefined);
  at(q, TODAY).last = put(NOW - MIN, 0);
  assert.equal(due(q), TODAY);
});

test('S7: a drop: two minutes quiet or ten since it, whichever is first, the oldest first, before today; no sooner than 15 minutes after its last put', () => {
  const q = quiet();
  const drop = (name: string, since: number, last: number) => Object.assign(at(q, name), { dirt: { since, at: last, drop: { since, seq: 9 } } });
  drop(NOV, NOW, NOW);
  assert.equal(due(q, NOW + 2 * MIN - 1), undefined);
  assert.equal(due(q, NOW + 2 * MIN), NOV);
  // Touched all the while: ten minutes after the first.
  drop(NOV, NOW, NOW + 10 * MIN - 1);
  assert.equal(due(q, NOW + 10 * MIN - 1), undefined);
  assert.equal(due(q, NOW + 10 * MIN), NOV);
  drop(OCT, NOW - MIN, NOW);
  Object.assign(at(q, TODAY), { dirt: { since: NOW, at: NOW } });
  assert.equal(due(q, NOW + 10 * MIN), OCT, 'the older drop');
  at(q, OCT).dirt = undefined;
  // Nothing in Convex reaches into it: nothing to hurry for (the first run is newest first).
  at(q, NOV).held = false;
  assert.equal(due(q, NOW + 10 * MIN), TODAY);
  at(q, NOV).held = true;
  at(q, NOV).last = put(NOW);
  assert.equal(due(q, NOW + 14 * MIN), TODAY);
  assert.equal(due(q, NOW + 15 * MIN), NOV);
  // In today too: its text sent again is waited for.
  at(q, NOV).dirt = undefined;
  drop(TODAY, NOW, NOW);
  assert.equal(due(q, NOW + 2 * MIN - 1), undefined);
  assert.equal(due(q, NOW + 2 * MIN), TODAY);
});

test("S7: more text in an older period: an hour after the last of it, six after the first however busy; one Convex has no segment of: 15 minutes and 2 hours, newest first, at once if nothing's touching it", () => {
  const q = quiet();
  at(q, NOV).dirt = { since: NOW, at: NOW };
  assert.equal(due(q, NOW + HOUR - 1), undefined);
  assert.equal(due(q, NOW + HOUR), NOV);
  at(q, NOV).dirt = { since: NOW, at: NOW + 6 * HOUR - 1 };
  assert.equal(due(q, NOW + 6 * HOUR - 1), undefined);
  assert.equal(due(q, NOW + 6 * HOUR), NOV);
  at(q, NOV).dirt = undefined;
  at(q, OCT).covered = false;
  assert.equal(due(q, NOW), OCT, 'nothing touching it');
  at(q, BLOCK).covered = false;
  assert.equal(due(q, NOW), BLOCK, 'the newest first');
  at(q, OCT).covered = true;
  at(q, BLOCK).dirt = { since: NOW, at: NOW };
  assert.equal(due(q, NOW + 15 * MIN - 1), undefined);
  assert.equal(due(q, NOW + 15 * MIN), BLOCK);
  at(q, BLOCK).dirt = { since: NOW, at: NOW + 2 * HOUR - 1 };
  assert.equal(due(q, NOW + 2 * HOUR - 1), undefined);
  assert.equal(due(q, NOW + 2 * HOUR), BLOCK);
});

test('S7: no try within 15 minutes of the last, doubling to 6 hours as it fails (10 minutes to an hour when it was none of its own); a drop since cuts it to the least; a clock set back holds nothing up', () => {
  const ends = (l: Last, bounds?: [number, number], drop?: number) => {
    for (let m = 0; ; m += 5) if (!waits(l, NOW + m * MIN, drop, bounds)) return m;
  };
  const l = (fails: number): Last => ({ at: NOW, fails, dseq: 7 });
  assert.deepEqual([0, 1, 2, 3, 5, 6, 40].map((n) => ends(l(n))), [15, 15, 30, 60, 240, 360, 360]);
  assert.deepEqual([1, 2, 3, 4, 40].map((n) => ends(l(n), SHARED)), [10, 20, 40, 60, 60]);
  assert.deepEqual([ends(l(5), undefined, 7), ends(l(5), undefined, 8)], [240, 15], 'a drop it knew of, and one since');
  assert.equal(waits(l(5), NOW - 1), false);
  const q = quiet();
  // The last put, or the dirt, ahead of a clock set back: long ago, not to come.
  Object.assign(at(q, NOV), { dirt: { since: NOW, at: NOW, drop: { since: NOW, seq: 8 } }, last: put(NOW + DAY) });
  assert.equal(due(q, NOW + 2 * MIN), NOV);
});

test("S7: room: what a period needs less what it replaces, against what is free, less of it before this week; one too big for a segment never; by its last build's size, unless something was dropped since", () => {
  const q = quiet();
  q.free = { recent: 5 * MIB, older: 2 * MIB };
  const sized = (name: string, mib: number) => Object.assign(at(q, name), { covered: false, last: { at: NOW - DAY, fails: 0, dseq: 7, needs: mib * MIB } });
  // Each has 1 MiB live.
  sized(NOV, 3);
  assert.equal(due(q), NOV);
  sized(NOV, 3.1);
  assert.equal(due(q), undefined);
  sized(BLOCK, 6);
  assert.equal(due(q), BLOCK, 'this week has more');
  sized(BLOCK, 6.1);
  assert.equal(due(q), undefined);
  // The very next answer: nothing is kept of the last.
  q.free = { recent: 5.2 * MIB, older: 2 * MIB };
  assert.equal(due(q), BLOCK);
  q.free = { recent: -9 * MIB, older: -9 * MIB };
  sized(BLOCK, 1);
  assert.equal(due(q), BLOCK, 'no more than it replaces: whatever is free');
  at(q, BLOCK).covered = true;
  // Never built, or not since a drop: tried if there is any room, or it replaces something.
  at(q, NOV).dirt = { since: 0, at: 0, drop: { since: 0, seq: 8 } };
  assert.equal(due(q), NOV);
  q.live.segments = q.live.segments.filter((s) => s.t0 !== at(q, NOV).t0);
  assert.equal(due(q), undefined);
  q.free = { recent: MIB, older: 1 };
  assert.equal(due(q), NOV);
  at(q, NOV).dirt!.drop!.seq = 7;
  assert.equal(due(q), undefined, 'a drop that build saw');
  // Too big, whatever is free.
  q.free = ANY;
  assert.equal(due(q), NOV);
  sized(NOV, 65);
  assert.equal(due(q), undefined);
  // A put and what it needs first, together.
  const old = { id: 'old', t0: Date.UTC(2026, 11, 16), t1: null, bytes: MIB };
  const r = quiet();
  r.live.segments = [...r.live.segments.filter((s) => s.t1 !== null), old].sort((x, y) => x.t0 - y.t0);
  Object.assign(at(r, BLOCK), { covered: false, last: { ...put(0), needs: 4 * MIB } });
  Object.assign(at(r, TODAY), { last: { ...put(0), needs: 3 * MIB } });
  r.free = { recent: 5 * MIB, older: 0 };
  assert.deepEqual(spans(nextDue(r.periods, r, NOW)!.order), [TODAY, BLOCK]);
  r.free = { recent: 5 * MIB - 1, older: 0 };
  assert.equal(due(r), undefined);
});

test('S7: what is free by the archive\'s usage: text and index together to 92% of the limit, 85% before this week; what is leaving Convex counts for nothing', () => {
  const u = (total: number, leaving = 0) => freeOf({ total, limit: 1000, leaving });
  assert.deepEqual(u(0), { recent: 920, older: 850 });
  assert.deepEqual(u(900), { recent: 20, older: -50 });
  assert.deepEqual(u(900, 60), { recent: 80, older: 10 });
  assert.deepEqual([freeOf(undefined), freeOf({ total: 5 })], [ANY, ANY]);
  assert.deepEqual(roomLeft({ t0: NOW, t1: null }, 30, [{ id: 'a', t0: NOW, t1: null, bytes: 50 }], { recent: 5, older: 1 }, NOW), { recent: 25, older: 21 });
});

test('S7: text and an index as big as it, whichever goes first: neither waits for the other, and text already at 65% from before leaves room for the newest weeks', () => {
  for (const had of [0, 650])
    for (const first of ['text', 'index']) {
      let [text, index] = [had, 0];
      const free = () => freeOf({ total: text + index, limit: 1000 });
      const backfill = () => text < BACKFILL_SHARE * 1000 && ++text;
      const older = () => index < text && free().older >= 1 && ++index;
      const both = first === 'text' ? [backfill, older] : [older, backfill];
      for (let i = 0; i < 2000; i++) both[i % 2]!();
      assert.deepEqual([text, index], had ? [650, 200] : [450, 425], first);
      // Then what's new: both, to 92%; then text alone.
      while (free().recent >= 1) text + index < 919 ? (text++, index++) : index++;
      assert.equal(text + index, 920);
    }
});

test('S7: a period needing a newer one put first brings only that one, and is passed over while that one waits', () => {
  const q = quiet();
  // Yesterday's today still live, reaching past the block's end; today's own segment live as well: nothing needed.
  q.live.segments.push({ id: 'old', t0: Date.UTC(2026, 11, 21), t1: null });
  q.live.segments.sort((x, y) => x.t0 - y.t0);
  at(q, BLOCK).covered = false;
  assert.deepEqual(spans(nextDue(q.periods, q, NOW)!.order), [BLOCK]);
  // None of today's: today before it.
  q.live.segments = q.live.segments.filter((s) => s.t0 !== Date.UTC(2026, 11, 22));
  assert.deepEqual(spans(nextDue(q.periods, q, NOW)!.order), [TODAY, BLOCK]);
  const failed = (dseq: number): Last => ({ at: NOW - 16 * MIN, fails: 4, dseq });
  at(q, TODAY).last = failed(0);
  assert.equal(due(q), undefined);
  // A drop in the older one ends the newer one's wait after a failure, not its lack of room.
  Object.assign(at(q, BLOCK), { dirt: { since: 0, at: 0, drop: { since: 0, seq: 5 } } });
  at(q, TODAY).last = { ...put(0), needs: 5 };
  q.free = { recent: 4, older: 4 };
  assert.equal(due(q), undefined);
  q.free = ANY;
  at(q, TODAY).last = failed(5);
  assert.equal(due(q), undefined, 'one it knew of');
  at(q, TODAY).last = failed(4);
  assert.deepEqual(spans(nextDue(q.periods, q, NOW)!.order), [TODAY, BLOCK]);
  // More text alone doesn't.
  at(q, BLOCK).dirt = { since: 0, at: 0 };
  assert.equal(due(q), undefined);
});

test('S7: how pressing one is goes before how lately it was tried; but one whose put got no answer goes after the others until one of them is put', () => {
  const q = quiet();
  for (const p of [NOV, OCT]) at(q, p).covered = false;
  // Tried since its last put, and its wait over: still the first.
  at(q, NOV).last = { at: NOW - HOUR, fails: 1, dseq: 0, put: NOW - DAY };
  assert.equal(due(q), NOV);
  Object.assign(at(q, TODAY), { dirt: { since: 0, at: 0, drop: { since: 0, seq: 5 } }, last: { ...put(NOW - DAY), at: NOW - HOUR, fails: 1 } });
  assert.equal(due(q), TODAY);
  Object.assign(at(q, TODAY).last!, { lost: NOW - HOUR });
  assert.equal(due(q), NOV);
  // That one got none either: the third, whatever each is.
  at(q, NOV).last!.lost = NOW - 30 * MIN;
  assert.equal(due(q), OCT);
  at(q, OCT).last!.lost = NOW - 20 * MIN;
  assert.equal(due(q), TODAY, 'each has had its turn');
  // One put since: Convex answers. One that had nothing to put says nothing of that.
  at(q, OCT).last = { ...put(NOW - 25 * MIN), needs: 0 };
  at(q, NOV).covered = true;
  at(q, BLOCK).covered = false;
  assert.equal(due(q), BLOCK);
  at(q, OCT).last = put(NOW - 25 * MIN);
  assert.equal(due(q), TODAY);
});

test("S7: Convex holding more live segments than it lists: only periods wholly within the list, so the ones left over there go and the list is whole again", () => {
  // A year and a half of a today a day, never replaced: 550 live, the oldest 512 listed.
  let all = Array.from({ length: 550 }, (_, i) => ({ id: `d${i}`, t0: dayStart(NOW) - (549 - i) * DAY, t1: null as number | null }));
  const list = (): Live => ({ segments: all.slice(0, 512), more: all.length > 512 });
  const periods = plan(NOW).map((p): PeriodState => ({ ...p, covered: false, held: true }));
  let n = 0;
  const partial = list().more;
  assert.ok(partial);
  for (let i = 0; i < 500; i++) {
    const live = list();
    const d = nextDue(periods, { live, free: ANY }, NOW);
    if (!d) break;
    for (const p of d.order) {
      if (live.more) assert.ok(p.t1 !== null && p.t1 <= live.segments.at(-1)!.t0, span(p));
      const gone = all.filter((s) => s.t0 >= p.t0 && (p.t1 === null || s.t0 < p.t1));
      assert.ok(gone.length <= 64, 'no more than a put may replace');
      all = [...all.filter((s) => !gone.includes(s)), { id: `n${n++}`, ...p }].sort((x, y) => x.t0 - y.t0);
      periods.find((x) => x.t0 === p.t0)!.covered = true;
    }
  }
  assert.deepEqual(spans(all), spans(plan(NOW)), 'exactly the layout');
});

// ---- periods cut smaller

test('S7: a month too big keeps its week blocks, a week its first four days and last three, those two and two, or two and one, today as it is for a day too big, undated text whole; what holds a big span is big; no gap or overlap; a clock set back changes nothing of today', () => {
  const now = Date.UTC(2027, 0, 3, 9);
  const dec = Date.UTC(2026, 11, 1);
  const day = { t0: Date.UTC(2026, 11, 8), t1: Date.UTC(2026, 11, 9) };
  const of = (at: number, ...big: { t0: number; t1: number }[]) => once(layout(at, big).flatMap((p) => (p.t0 >= dec ? [folded(p, at)] : [])));
  const month = { t0: dec, t1: Date.UTC(2027, 0, 1) };
  // Periods in December, each up to the next.
  const days = (...at: number[]) => at.slice(1).map((d, i) => span({ t0: Date.UTC(2026, 11, at[i]!), t1: Date.UTC(2026, 11, d) }));
  const six = (d: number) => [0, 6, 12, 18].map((h) => span({ t0: Date.UTC(2026, 11, d, h), t1: Date.UTC(2026, 11, d, h + 6) }));
  const blocks = ['2026-12-01..2026-12-08', '2026-12-08..2026-12-15', '2026-12-15..2026-12-22', '2026-12-22..2026-12-29', '2026-12-29..2027-01-01'];
  assert.deepEqual(of(now, month).slice(0, 5), blocks);
  // The blocks it had while it was open, so their segments stay.
  assert.deepEqual(of(Date.UTC(2026, 11, 31, 9)).slice(0, 4), blocks.slice(0, 4));
  assert.equal(layout(now, [{ t0: Date.UTC(2026, 1, 1), t1: Date.UTC(2026, 2, 1) }]).length, plan(now).length + 3, 'February has no fifth');
  // A day: its week cut down to it and it into blocks of six hours, the month's others whole.
  assert.deepEqual(of(now, day), [blocks[0], ...six(8), ...days(9, 10, 12, 15), ...blocks.slice(2), '2027-01-01..2027-01-03', '2027-01-03..now']);
  const week = (from: number, to: number) => ({ t0: Date.UTC(2026, 11, from), t1: Date.UTC(2026, 11, to) });
  assert.deepEqual(of(now, week(8, 15)), [blocks[0], ...days(8, 12, 15), ...blocks.slice(2), '2027-01-01..2027-01-03', '2027-01-03..now']);
  assert.deepEqual(of(now, week(12, 15)).slice(1, 5), days(8, 12, 14, 15).concat(blocks[2]!));
  assert.deepEqual(of(now, week(29, 32)).slice(4, 6), ['2026-12-29..2026-12-31', '2026-12-31..2027-01-01']);
  // The open week, big from its second, fourth or fifth day on: what's closed of it stays as it is laid out,
  // and its last days go together only once they're over.
  const open = (big: number, to: number) => of(Date.UTC(2026, 11, to, 9), week(8, big)).slice(1, to < 15 ? -1 : 1 + 7).filter((x) => x < '2026-12-15');
  assert.deepEqual([9, 10, 11, 12, 13, 14, 15].map((to) => open(13, to)), [days(8, 9), days(8, 10), days(8, 11), days(8, 12), days(8, 12, 13), days(8, 12, 13, 14), days(8, 12, 15)]);
  assert.deepEqual([10, 11, 12, 13].map((to) => open(10, to)), [days(8, 9, 10), days(8, 9, 10, 11), days(8, 9, 10, 12), days(8, 9, 10, 12, 13)]);
  assert.deepEqual([12, 13, 14, 15].map((to) => open(12, to)), [days(8, 10, 12), days(8, 10, 12, 13), days(8, 10, 12, 13, 14), days(8, 10, 12, 15)]);
  const today = { t0: Date.UTC(2027, 0, 3), t1: Date.UTC(2027, 0, 4) };
  const all = layout(now, [day, today, { t0: 0, t1: Date.UTC(2024, 0, 1) }]);
  assert.deepEqual(all, layout(now, [day]), 'undated text is never cut, nor today for all of it being too big');
  assert.equal(all[0]!.t0, 0);
  for (let i = 1; i < all.length; i++) assert.equal(all[i]!.t0, all[i - 1]!.t1);
  // The clock set back before a big day.
  assert.deepEqual(layout(Date.UTC(2026, 11, 7, 9), [day, today]), plan(Date.UTC(2026, 11, 7, 9)));
  assert.deepEqual(layout(now), plan(now));
});

test('S9: one Convex holds all of in smaller segments: last of all, 15 minutes after any but today was tried, newest first; with new text or a drop, as any older period is', () => {
  const q = quiet();
  for (const p of [NOV, OCT]) Object.assign(at(q, p), { covered: false, inParts: true });
  assert.equal(due(q), NOV);
  const today = at(q, TODAY);
  Object.assign(today, { dirt: { since: NOW, at: NOW } });
  assert.equal(due(q), TODAY);
  Object.assign(today, { dirt: undefined, last: put(NOW) });
  assert.equal(due(q), NOV, "today's own puts don't hold it up");
  const tried = (at: number) => nextDue(q.periods, q, at, NOW)?.period;
  assert.equal(tried(NOW + 15 * MIN - 1), undefined);
  assert.equal(span(tried(NOW + 15 * MIN)!), NOV);
  assert.equal(nextDue(q.periods, q, NOW)!.join, true);
  at(q, NOV).dirt = { since: NOW, at: NOW };
  assert.equal(due(q, NOW + 15 * MIN), OCT, 'new text: when the last of it is an hour old');
  assert.equal(due(q, NOW + HOUR), NOV);
  Object.assign(at(q, BLOCK), { covered: false });
  assert.equal(due(q, NOW + HOUR), BLOCK, 'what Convex lacks before either');
  at(q, BLOCK).covered = true;
  at(q, NOV).dirt = { since: NOW, at: NOW, drop: { since: NOW, seq: 3 } };
  assert.equal(due(q, NOW + 2 * MIN), NOV);
  // Said as behind only for what its segments lack.
  at(q, NOV).dirt = undefined;
  assert.deepEqual(progressOf(q.periods, q, NOW).behind, []);
  at(q, NOV).dirt = { since: NOW, at: NOW };
  assert.deepEqual(progressOf(q.periods, q, NOW).behind.map(span), [NOV]);
  assert.equal(nextDue(q.periods, q, NOW + HOUR)!.join, undefined);
});

test('S9: a put that got no answer, of today or a drop: no join goes before it; one that can\'t go, for its wait, no room, or being past what Convex lists, holds no join off; among joins, one that got none goes last', () => {
  const q = quiet();
  for (const p of [NOV, OCT]) Object.assign(at(q, p), { covered: false, inParts: true });
  const lost = (name: string, more: object) => Object.assign(at(q, name), { last: { ...put(NOW - HOUR), lost: NOW - 10 * MIN }, ...more });
  lost(TODAY, { dirt: { since: NOW - MIN, at: NOW - MIN } });
  assert.equal(due(q), TODAY);
  // It can't go now.
  Object.assign(at(q, TODAY).last!, { at: NOW - MIN, fails: 1 });
  assert.equal(due(q), NOV);
  Object.assign(at(q, TODAY).last!, { at: NOW - HOUR, fails: 0, needs: 9 * MIB });
  assert.equal(due(q), TODAY);
  q.free = { recent: MIB, older: 0 };
  assert.equal(due(q), NOV);
  at(q, TODAY).last!.needs = 65 * MIB;
  q.free = ANY;
  assert.equal(due(q), NOV);
  // The 513th went in, with no answer: only joining the older ones makes the list whole.
  at(q, TODAY).last!.needs = MIB;
  q.live = { segments: q.live.segments.slice(0, -1), more: true };
  assert.equal(due(q), NOV);
  q.live = quiet().live;
  at(q, TODAY).dirt = undefined;
  lost(BLOCK, { dirt: { since: NOW - HOUR, at: NOW - HOUR, drop: { since: NOW - HOUR, seq: 3 } } });
  assert.equal(due(q), BLOCK);
  at(q, BLOCK).dirt = undefined;
  assert.equal(due(q), NOV);
  at(q, NOV).last = { ...put(0), lost: NOW - MIN };
  assert.equal(due(q), OCT);
});

test('S9: when one before today was last tried: any of them, one no longer laid out too; not today, nor a time ahead of the clock', () => {
  const o = openIndex();
  const d = (n: number) => Date.UTC(2026, 11, n);
  assert.equal(o.index.lastTried(), 0);
  o.index.setLast({ t0: d(22), t1: null }, put(NOW - MIN));
  o.index.setLast(undefined, { at: NOW - MIN, fails: 1, dseq: 0 });
  assert.equal(o.index.lastTried(), 0);
  o.index.setLast({ t0: d(9), t1: d(13) }, { at: NOW - 5 * MIN, fails: 0, dseq: 0, needs: 65 * MIB });
  o.index.setLast({ t0: d(2), t1: d(3) }, put(NOW - 9 * MIN));
  o.index.setLast({ t0: d(4), t1: d(5) }, put(NOW + HOUR));
  assert.equal(o.index.lastTried(), NOW - 5 * MIN);
});

// ---- today in parts (S9)

test('S9: today by the clock 15 minutes ago: its closed six hours, the closed hours of the open six, and the open hour; no gap or overlap at any minute, and each part once laid out stays till it joins the next size up', () => {
  const at = (h: number, m: number) => spans(plan(Date.UTC(2026, 11, 22, h, m))).slice(39);
  assert.deepEqual(at(0, 14), ['2026-12-15..2026-12-21', '2026-12-21..2026-12-21T06:00', '2026-12-21T06:00..2026-12-21T12:00', '2026-12-21T12:00..2026-12-21T18:00', ...[18, 19, 20, 21, 22].map((h) => `2026-12-21T${h}:00..2026-12-21T${h + 1}:00`), '2026-12-21T23:00..now'].slice(1));
  assert.deepEqual(at(0, 15), [TODAY]);
  assert.deepEqual(at(1, 14), [TODAY]);
  assert.deepEqual(at(1, 15), ['2026-12-22..2026-12-22T01:00', '2026-12-22T01:00..now']);
  assert.deepEqual(at(6, 14).length, 6);
  assert.deepEqual(at(6, 15), ['2026-12-22..2026-12-22T06:00', '2026-12-22T06:00..now']);
  assert.deepEqual(at(13, 30), ['2026-12-22..2026-12-22T06:00', '2026-12-22T06:00..2026-12-22T12:00', '2026-12-22T12:00..2026-12-22T13:00', '2026-12-22T13:00..now']);
  let was = plan(Date.UTC(2026, 11, 27));
  for (let t = Date.UTC(2026, 11, 27); t < Date.UTC(2027, 0, 3); t += 5 * MIN) {
    const now = plan(t);
    for (let i = 1; i < now.length; i++) assert.equal(now[i]!.t0, now[i - 1]!.t1);
    assert.ok(now.at(-1)!.t1 === null && t - 15 * MIN - now.at(-1)!.t0 < HOUR);
    // Each of before is whole in one of now.
    for (const p of was) assert.ok(p.t1 === null || now.some((q) => q.t0 <= p.t0 && (q.t1 === null || q.t1 >= p.t1!)), `${span(p)} at ${new Date(t).toISOString()}`);
    was = now;
  }
});

test('S9: a day too big is its six hours each, one of those too big its hours, whatever holds it later; an hour stays whole, and the open one is never noted as too big', () => {
  const d = (n: number, h = 0) => Date.UTC(2026, 11, n, h);
  const of = (now: number, ...big: Period[]) => spans(layout(now, big as { t0: number; t1: number }[]).filter((p) => p.t0 >= d(22) && p.t0 < d(23)));
  const six = ['2026-12-22..2026-12-22T06:00', '2026-12-22T06:00..2026-12-22T12:00', '2026-12-22T12:00..2026-12-22T18:00', '2026-12-22T18:00..2026-12-23'];
  const hours = [6, 7, 8, 9, 10, 11].map((h) => span({ t0: d(22, h), t1: d(22, h + 1) }));
  const later = Date.UTC(2027, 1, 5);
  assert.deepEqual(of(later, { t0: d(22), t1: d(23) }), six);
  for (const big of [{ t0: d(22, 6), t1: d(22, 12) }, { t0: d(22, 7), t1: d(22, 8) }]) {
    assert.deepEqual(of(later, big), [six[0], ...hours, ...six.slice(2)]);
    assert.deepEqual(of(d(22, 13) + 20 * MIN, big), [six[0], ...hours, '2026-12-22T12:00..2026-12-22T13:00', '2026-12-22T13:00..now']);
  }
  const o = openIndex();
  o.clock.now = d(22, 13) + 20 * MIN;
  assert.equal(o.index.noteBig({ t0: d(22, 13), t1: null }), false);
  assert.equal(o.index.db.prepare('SELECT count(*) AS n FROM seg_big').get()!.n, 0);
  assert.equal(o.index.noteBig({ t0: d(22, 6), t1: d(22, 12) }), true);
  assert.equal(o.index.noteBig({ t0: d(22, 7), t1: d(22, 8) }), false);
  o.index.close();
});

// Its parts at 13:20: two of six hours, 12:00 to 13:00, and the open hour; all but `name` as they are.
const AFTER = Date.UTC(2026, 11, 22, 13, 20);
const HOUR12 = '2026-12-22T12:00..2026-12-22T13:00';
const SIX = '2026-12-22T06:00..2026-12-22T12:00';
const OPEN = '2026-12-22T13:00..now';

test('S9: a closed part of today: 15 minutes after the last of its new text, 30 after the first, 3 a MiB since its own last put, an hour at the most; no wait for the first upload of one; the open hour before it, whatever its size', () => {
  const now = AFTER;
  const first = (p: Partial<PeriodState>, name = HOUR12, busy = false) => {
    const q = quiet(now);
    Object.assign(at(q, name), p);
    for (let m = 0; m <= 90; m++) {
      if (busy) at(q, name).dirt = { since: now, at: now + m * MIN };
      if (due(q, now + m * MIN) === name) return m;
    }
    return undefined;
  };
  const dirt = { since: now, at: now };
  assert.equal(first({ dirt }), 15);
  assert.equal(first({ dirt }, HOUR12, true), 30, 'touched all the while');
  assert.equal(first({ dirt, last: put(now, 8) }), 24);
  assert.equal(first({ dirt, last: put(now, 8) }, SIX), 24);
  assert.equal(first({ dirt, last: put(now, 60) }), 60);
  assert.equal(first({ dirt, covered: false, last: undefined }), 0, 'not in Convex yet: at once');
  // As it was put with others, or while it was open.
  assert.equal(first({ dirt, covered: false, last: put(now, 60) }), 0);
  // A drop: quiet for two minutes, and its time, or 15 minutes if that's less.
  assert.equal(first({ dirt: { ...dirt, drop: { since: now, seq: 5 } } }), 2);
  assert.equal(first({ dirt: { ...dirt, drop: { since: now, seq: 5 } }, last: put(now, 8) }), 15);
  // One part's put holds no other up.
  const q = quiet(now);
  Object.assign(at(q, SIX), { last: put(now, 60) });
  Object.assign(at(q, HOUR12), { dirt: { since: now - HOUR, at: now - HOUR } });
  assert.equal(due(q, now), HOUR12);
  Object.assign(at(q, OPEN), { dirt, last: put(now - 11 * MIN, 1) });
  assert.equal(due(q, now), OPEN);
  Object.assign(at(q, OPEN), { covered: false, last: undefined, dirt: undefined });
  at(q, HOUR12).covered = false;
  assert.equal(due(q, now), OPEN, 'newest first');
});

test('S9: no wait after a try that was put; one after a failure, one that never ended, or one too big or with no room, whatever was put before it', () => {
  const last = (x: Partial<Last>): Last => ({ at: NOW, fails: 0, dseq: 0, ...x });
  assert.equal(waits(last({ needs: 1, put: NOW }), NOW), false);
  assert.equal(waits(last({ needs: 0, put: NOW }), NOW), false);
  assert.equal(waits(last({ fails: 1, put: NOW - HOUR }), NOW), true);
  assert.equal(waits(last({ needs: 65 * MIB, put: NOW - HOUR }), NOW + 15 * MIN - 1), true);
  assert.equal(waits(last({ needs: 65 * MIB, put: NOW - HOUR }), NOW + 15 * MIN), false);
  assert.equal(waits(last({}), NOW), true);
});

test("S9: a drop in a part of today goes ahead of its pace once an hour, the first 15 minutes after its last put; its own hours only", () => {
  const q = quiet(AFTER);
  const drop = (name: string, last: Last) => Object.assign(at(q, name), { dirt: { since: AFTER, at: AFTER, drop: { since: AFTER, seq: 9 } }, last });
  // 28 MiB: an hour.
  for (const name of [SIX, HOUR12, OPEN]) {
    drop(name, put(AFTER, 28));
    assert.equal(due(q, AFTER + 15 * MIN - 1), undefined, name);
    assert.deepEqual(nextDue(q.periods, q, AFTER + 15 * MIN)!.early, true, name);
    drop(name, { ...put(AFTER, 28), early: AFTER - 15 * MIN });
    assert.equal(due(q, AFTER + 44 * MIN), undefined, name);
    assert.equal(due(q, AFTER + 45 * MIN), name);
    // In its own time, however lately one went before it.
    drop(name, { ...put(AFTER, 28), early: AFTER + 40 * MIN });
    assert.equal(due(q, AFTER + 59 * MIN), undefined, name);
    const { early, period } = nextDue(q.periods, q, AFTER + 60 * MIN)!;
    assert.deepEqual([early, span(period)], [undefined, name]);
    // Nothing live reaches into it: only text, at its pace.
    drop(name, put(AFTER, 28));
    at(q, name).held = false;
    assert.equal(due(q, AFTER + 45 * MIN), undefined, name);
    Object.assign(at(q, name), { held: true, dirt: undefined });
  }
});

test('S9: something taken out of a part, or an older period, each minute for hours: put again no sooner than its pace each time, but once an hour', () => {
  for (const [name, mib, pace] of [[HOUR12, 1, 15], [HOUR12, 12, 36], [SIX, 40, 60], [BLOCK, 60, 15], [NOV, 60, 15]] as const) {
    const q = quiet(AFTER);
    const p = at(q, name);
    const puts: number[] = [];
    const ahead: number[] = [];
    for (let m = 0; m < 600; m++) {
      const now = AFTER + m * MIN;
      const since = p.dirt?.since ?? now;
      p.dirt = { since, at: now, drop: { since, seq: m } };
      const d = nextDue(q.periods, q, now);
      if (!d || span(d.period) !== name) continue;
      puts.push(m);
      if (d.early) ahead.push(m);
      const { early } = d.early ? { early: now } : (p.last ?? {});
      p.dirt = undefined;
      p.last = { ...put(now, mib), dseq: m, ...(early === undefined ? {} : { early }) };
    }
    const what = `${name} of ${mib} MiB: ${puts.join()}, ahead ${ahead.join()}`;
    assert.ok(puts.length >= 9 && puts.slice(1).every((m, i) => m - puts[i]! === pace || (ahead.includes(m) && m - puts[i]! >= 15)), what);
    assert.ok(ahead.slice(1).every((m, i) => m - ahead[i]! >= 60), what);
    assert.equal(ahead.length > 0, pace > 15, what);
  }
});

test('S9: no room for a closed hour while the open one still goes: said of that hour alone; a try going now is known by both its ends', () => {
  const q = quiet(AFTER);
  const [hour, open] = [at(q, HOUR12), at(q, OPEN)];
  // The hour was the open one: its segment is still live, and now two are wanted for it.
  q.live.segments = q.live.segments.filter((s) => s.t0 < hour.t0);
  q.live.segments.push({ id: 'old', t0: hour.t0, t1: null, bytes: 4 * MIB });
  Object.assign(hour, { covered: false, dirt: { since: AFTER, at: AFTER, drop: { since: AFTER, seq: 9 } }, last: { at: AFTER - MIN, fails: 0, dseq: 9, needs: 4 * MIB } });
  Object.assign(open, { covered: false, dirt: { since: AFTER, at: AFTER }, last: { at: 0, fails: 0, dseq: 9, needs: 2 * MIB } });
  q.free = { recent: MIB, older: 0 };
  const got = (going?: Period) => progressOf(q.periods, q, AFTER, undefined, going).behind.map((b) => [span(b), b.why, b.on && span(b.on)]);
  assert.equal(due(q, AFTER), undefined);
  assert.deepEqual(got(), [[OPEN, 'room', undefined], [HOUR12, 'room', OPEN]]);
  q.free = { recent: 2 * MIB, older: 0 };
  assert.equal(due(q, AFTER), OPEN);
  // Begun, so a failure till it ends; going, it isn't, but only as itself, not as another starting there.
  q.free = ANY;
  Object.assign(hour, { last: { at: AFTER, fails: 1, dseq: 9, was: { at: 0, fails: 0, dseq: -1 } } });
  open.covered = true;
  open.dirt = undefined;
  q.live.segments.push({ id: 'new', t0: open.t0, t1: null, bytes: MIB });
  assert.deepEqual(got(), [[HOUR12, 'failed', undefined]]);
  assert.deepEqual(got({ t0: hour.t0, t1: null }), [[HOUR12, 'failed', undefined]]);
  assert.deepEqual(got({ t0: hour.t0, t1: hour.t1 }), [[HOUR12, undefined, undefined]]);
  // By the clock here.
  const none = { n: 0, names: [] };
  const s: IndexStatus = { progress: progressOf(q.periods, q, AFTER), leftOut: { held: none, part: none, again: none, noNum: 0, refused: none, unread: none, stuck: none }, sent: { since: AFTER, puts: 0, bytes: 0 } };
  inZone('Asia/Shanghai', () => assert.match(formatIndex(s, AFTER), /failed, will try again: 20:00 to 21:00 \(uploaded before\)/));
});

test('S9: when the open hour next goes: its pace, or the end of its hour if that is sooner', () => {
  const q = quiet(AFTER);
  const next = (last: Last) => {
    Object.assign(at(q, OPEN), { dirt: { since: AFTER, at: AFTER }, last });
    return (progressOf(q.periods, q, AFTER).next! - AFTER) / MIN;
  };
  assert.deepEqual([next(put(AFTER)), next(put(AFTER, 10)), next(put(AFTER, 60))], [10, 30, 55]);
});

test('S9: an index from before hours: when a too-big span was found is not known, and is kept from then on', () => {
  let o = openIndex();
  o.index.db.exec('DROP TABLE seg_big; CREATE TABLE seg_big(t0 INTEGER NOT NULL, t1 INTEGER NOT NULL, PRIMARY KEY(t0, t1))');
  o.index.db.prepare('INSERT INTO seg_big VALUES (?, ?)').run(Date.UTC(2026, 11, 8), Date.UTC(2026, 11, 15));
  o = o.again();
  assert.equal(o.index.lastTried(), 0);
  assert.ok(spans(o.index.periods()).includes('2026-12-08..2026-12-12'));
  o.index.noteBig({ t0: Date.UTC(2026, 11, 8), t1: Date.UTC(2026, 11, 12) });
  assert.equal(o.index.lastTried(), NOW);
  // Today's own say nothing of when an older one was tried.
  o.clock.now = AFTER;
  o.index.noteBig({ t0: Date.UTC(2026, 11, 22, 6), t1: Date.UTC(2026, 11, 22, 12) });
  o.index.setLast({ t0: Date.UTC(2026, 11, 22, 12), t1: Date.UTC(2026, 11, 22, 13) }, put(AFTER));
  assert.equal(o.index.lastTried(), NOW);
  o.index.close();
});

// ---- what the index stores

const user = (text: string) => ({ type: 'user.message', text, images: [] });
const turnEnd = { type: 'turn.completed', turnId: 't' };
class Thread {
  seq = 0;
  file: string;
  id: string;
  constructor(dir: string, id: string) {
    this.id = id;
    this.file = path.join(dir, id, 'events.ndjson');
    fs.mkdirSync(path.join(dir, id, 'blobs'), { recursive: true });
  }
  add(ts: number, ...evs: Record<string, unknown>[]): number {
    for (const e of evs) fs.appendFileSync(this.file, JSON.stringify({ seq: ++this.seq, ts: new Date(ts).toISOString(), threadId: this.id, ...e }) + '\n');
    return this.seq;
  }
}
function openIndex() {
  const home = tmpDir();
  const threadsDir = path.join(home, 'threads');
  const clock = { now: NOW };
  const dbFile = path.join(home, 'archive-search', 'index.db');
  const known = new KnownValues({ env: {}, folders: false });
  const make = () => {
    const x = new ArchiveIndex({ dbFile, threadsDir, scrub: (t) => t, holdMs: 0, clock: () => clock.now });
    x.noteValues(known.values());
    return x;
  };
  return opened();
  function opened() {
    const index = make();
    const catchUp = (id: string, cuts: { from: number; to: number }[] = []) => {
      while (!index.catchUp(id, cuts, 1000).done);
    };
    const state = (name: string, live: Period[] = []) => index.periodStates(live).periods.find((p) => span(p) === name)!;
    // Closed, and opened again.
    const again = (between?: () => void) => (index.close(), between?.(), opened());
    return { index, dbFile, threadsDir, clock, catchUp, state, make, again };
  }
}

test("S7: dirt's kind: more text is grew; a cut, a mark lowered, a stretch sent again, a thread gone are drops; a drop is never made grew by a later touch, only by a build that began after it being put", () => {
  const o = openIndex();
  const t = new Thread(o.threadsDir, A);
  const day = Date.UTC(2026, 11, 22);
  t.add(day + HOUR, user('one'), user('two'), user('three'), user('four'), user('five'), user('six'));
  o.catchUp(A);
  const confirm = (through: number, rev: number, stretch?: { from: number; to: number }) => o.index.confirm([{ id: A, through, rev, holes: [] }], stretch ? { stretch: { id: A, ...stretch } } : {});
  const drop = () => Boolean(o.state(TODAY).dirt?.drop);
  confirm(2, 1);
  assert.deepEqual([Boolean(o.state(TODAY).dirt), drop()], [true, false]);
  confirm(4, 2, { from: 3, to: 4 });
  assert.equal(drop(), false, 'only more of it');
  const done = () => o.index.buildDone([{ ...o.state(TODAY), bytes: 1 }], o.index.lastTouch());
  // The same stretch again (a drop's answer lost): a segment may hold it as it was.
  confirm(4, 3, { from: 3, to: 4 });
  assert.equal(drop(), true);
  confirm(4, 4, { from: 5, to: 5 });
  assert.equal(drop(), true);
  done();
  assert.equal(o.state(TODAY).dirt, undefined);
  confirm(2, 5);
  assert.equal(drop(), true, 'less of it held');
  const seen = o.index.lastTouch();
  const dropAt = o.state(TODAY).dirt!.drop!.since;
  // More text since: still a drop, its first time kept.
  o.clock.now += 5 * MIN;
  confirm(3, 6, { from: 3, to: 3 });
  assert.deepEqual([drop(), o.state(TODAY).dirt!.drop!.since, o.state(TODAY).dirt!.at], [true, dropAt, o.clock.now]);
  // A build from before that touch, put: what's left is only more text, waited for from the put on.
  o.clock.now += 5 * MIN;
  o.index.buildDone([{ ...o.state(TODAY), bytes: 1 }], seen);
  assert.deepEqual([o.state(TODAY).dirt!.since, drop()], [o.clock.now, false]);
  // Another drop after it is a new one, from now.
  o.clock.now += 5 * MIN;
  confirm(2, 7);
  assert.equal(o.state(TODAY).dirt!.drop!.since, o.clock.now);
  done();
  // Some of it held before and some new, in one answer: a drop.
  confirm(4, 8, { from: 2, to: 4 });
  assert.equal(drop(), true);
  done();
  o.index.noteSent(A, 4);
  // Its first number: only that. Another in its place: segments have the old one.
  o.index.confirm([{ id: A, through: 4, rev: 8, holes: [], num: 1 }]);
  assert.deepEqual([Boolean(o.state(TODAY).dirt), drop()], [true, false]);
  done();
  o.index.confirm([{ id: A, through: 4, rev: 8, holes: [], num: 2 }]);
  assert.equal(drop(), true);
  done();
  // A cut, and the thread gone.
  o.catchUp(A, [{ from: 1, to: 1 }]);
  assert.equal(drop(), true);
  done();
  o.index.drop(A);
  assert.equal(drop(), true);
  // Convex holding nothing of one it did.
  const u = new Thread(o.threadsDir, B);
  u.add(day + HOUR, user('other'));
  o.catchUp(B);
  o.index.confirm([{ id: B, through: 1, rev: 9, holes: [] }]);
  done();
  o.index.confirm([], { complete: true });
  assert.equal(drop(), true);
});

test('S7: a dirt row from before S7 has no kind: it counts as a drop, from long ago, and stays one as more text touches it', () => {
  let o = openIndex();
  const day = Math.floor(NOW / DAY);
  o.index.db.prepare('INSERT INTO dirt(day, dseq) VALUES (?, 5)').run(day);
  o.index.db.exec("UPDATE meta SET value = '5' WHERE key = 'dseq'");
  o = o.again();
  assert.deepEqual(o.state(TODAY).dirt, { since: 0, at: 0, drop: { since: 0, seq: 5 } });
  const t = new Thread(o.threadsDir, A);
  t.add(NOW, user('one'));
  o.catchUp(A);
  o.index.confirm([{ id: A, through: 1, rev: 1, holes: [] }]);
  assert.deepEqual(o.state(TODAY).dirt, { since: 0, at: NOW, drop: { since: 0, seq: 5 } });
});

// The dirt as a runner from before S9 kept it: its own statements.
function dirtByHour() {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE dirt(day INTEGER PRIMARY KEY, dseq INTEGER NOT NULL, kind TEXT, dropped INTEGER, since INTEGER, at INTEGER, drop_at INTEGER)');
  return { db, ...onDays(db, HOUR) };
}
// `unit`: of an hour, the same by the hour.
function onDays(db: DatabaseSync, unit = DAY) {
  const range = (p: Period) => [p.t0 === 0 ? -1 : Math.floor(p.t0 / unit), p.t1 === null ? Number.MAX_SAFE_INTEGER : p.t1 === UNDATED_END ? 0 : Math.floor(p.t1 / unit)];
  return {
    touch(touched: { ts: number; how: 'num' | 'grew' | 'drop' }[], dseq: number, now: number) {
      const days = new Map<number, 'num' | 'grew' | 'drop'>();
      const more = ['num', 'grew', 'drop'];
      for (const { ts, how } of touched) {
        const day = ts < UNDATED_END ? -1 : Math.floor(ts / unit);
        if (more.indexOf(how) > more.indexOf(days.get(day) ?? '')) days.set(day, how);
      }
      // A number alone, new to an hour: as long ago as its day's last touch.
      const long = (h: number) => (h < 0 || unit === DAY ? undefined : (db.prepare('SELECT max(coalesce(at, 0)) AS at FROM dirt WHERE day BETWEEN ? AND ?').get(h - (h % 24), h - (h % 24) + 23) as { at: number | null }).at) ?? now;
      const rows = [...days].map(([day, how]) => ({ day, how, at: how === 'num' ? long(day) : now }));
      for (const { day, how, at } of rows) {
        const drop = how === 'drop';
        db.prepare(
          `INSERT INTO dirt(day, dseq, kind, dropped, since, at, drop_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(day) DO UPDATE SET
            drop_at = CASE WHEN excluded.kind = 'drop' AND kind = 'grew' THEN excluded.drop_at ELSE drop_at END,
            dropped = CASE WHEN excluded.kind = 'drop' THEN excluded.dropped WHEN kind IS NULL THEN coalesce(dropped, dseq) ELSE dropped END,
            kind = CASE WHEN excluded.kind = 'grew' AND kind = 'grew' THEN 'grew' ELSE 'drop' END,
            dseq = excluded.dseq, at = CASE WHEN ? THEN coalesce(at, 0) ELSE excluded.at END`,
        ).run(day, dseq, drop ? 'drop' : 'grew', drop ? dseq : null, now, at, drop ? now : null, how === 'num' ? 1 : 0);
      }
    },
    done(p: Period, dseq: number) {
      const [from, to] = range(p) as [number, number];
      db.prepare('DELETE FROM dirt WHERE day >= ? AND day < ? AND dseq <= ?').run(from, to, dseq);
      db.prepare("UPDATE dirt SET kind = 'grew', dropped = NULL, drop_at = NULL WHERE day >= ? AND day < ? AND kind = 'drop' AND dropped <= ?").run(from, to, dseq);
    },
    // As periodStates has it. `put`: when the period was last put.
    dirt(p: Period, put = 0): PeriodState['dirt'] {
      const d = db
        .prepare(
          "SELECT max(dseq) AS dseq, min(coalesce(since, 0)) AS since, max(coalesce(at, 0)) AS at, min(CASE WHEN kind IS NOT 'grew' THEN coalesce(drop_at, 0) END) AS dropAt, max(CASE WHEN kind IS NOT 'grew' THEN coalesce(dropped, dseq) END) AS dropped FROM dirt WHERE day >= ? AND day < ?",
        )
        .get(...range(p)) as { dseq: number | null; since: number; at: number; dropAt: number | null; dropped: number | null };
      return d.dseq === null ? undefined : { since: Math.max(d.since, put), at: d.at, ...(d.dropped !== null ? { drop: { since: Math.max(d.dropAt ?? 0, put), seq: d.dropped } } : {}) };
    },
  };
}
type Private = { touchTs: (ts: number, how: string) => void; flushTouch: () => void };

test("S9: dirt by the hour, over weeks of touches, builds, midnights, restarts and older runners in between: just what the old statements keep, by the hour; but text a put left still counts from that put once its period is another, and a day an older runner touched is all as dirty as it was, or more", () => {
  let later = 0;
  let more = 0;
  for (let seed = 1; seed <= 6; seed++) {
    let x = seed * 7919;
    const r = (n: number) => (x = (Math.imul(x, 1_664_525) + 1_013_904_223) >>> 0) % n;
    let o = openIndex();
    const old = dirtByHour();
    let live: LiveSegment[] = [];
    let builds = 0;
    // When each hour was last put, and as part of what.
    const puts = new Map<number, { as: string; at: number }>();
    // The days an older runner touched, till they're clean.
    const loose = new Set<number>();
    const hoursIn = (db: DatabaseSync, table: string, col: string, from: number, to: number) => (db.prepare(`SELECT ${col} AS h FROM ${table} WHERE ${col} >= ? AND ${col} < ?`).all(from, to) as { h: number }[]).map((x) => x.h);
    const from = (p: Period) => (p.t0 === 0 ? -1 : p.t0 / HOUR);
    const to = (p: Period) => (p.t1 === UNDATED_END ? 0 : p.t1 === null ? Number.MAX_SAFE_INTEGER : p.t1 / HOUR);
    const dayOf = (hour: number) => (hour < 0 ? -1 : Math.floor(hour / 24));
    const some = () => {
      const how = (['num', 'grew', 'grew', 'grew', 'drop'] as const)[r(5)]!;
      const ts = [o.clock.now, o.clock.now, o.clock.now - r(3 * DAY), o.clock.now - r(80 * DAY), Date.UTC(2020, 1, 1), o.clock.now + r(2 * DAY)][r(6)]!;
      return { ts, how };
    };
    const touch = () => {
      const all = Array.from({ length: 1 + r(4) }, some);
      const inner = o.index as unknown as Private;
      for (const t of all) inner.touchTs(t.ts, t.how);
      inner.flushTouch();
      old.touch(all, o.index.lastTouch(), o.clock.now);
    };
    const isPut = (p: Period, seen: number) => {
      old.done(p, seen);
      for (const h of hoursIn(old.db, 'dirt', 'day', from(p), to(p))) puts.set(h, { as: span(p), at: o.clock.now });
      live = [...live.filter((q) => q.t0 < p.t0 || (p.t1 !== null && q.t0 >= p.t1)), { id: `s${builds++}`, ...p, bytes: MIB }].sort((a, b) => a.t0 - b.t0);
    };
    // The older one has the index for a while: its own statements, on its own table, today one period.
    const away = () => {
      const db = new DatabaseSync(o.dbFile);
      const its = onDays(db);
      let dseq = Number((db.prepare("SELECT value FROM meta WHERE key = 'dseq'").get() as { value: string }).value);
      for (let i = r(6); i >= 0; i--) {
        o.clock.now += (1 + r(200)) * MIN;
        const all = Array.from({ length: 1 + r(4) }, some);
        const seen = dseq;
        if (r(3)) {
          its.touch(all, ++dseq, o.clock.now);
          old.touch(all, dseq, o.clock.now);
          for (const { ts } of all) loose.add(ts < UNDATED_END ? -1 : Math.floor(ts / DAY));
        }
        if (r(2)) continue;
        const today = dayStart(o.clock.now);
        const p = [...plan(o.clock.now).filter((q) => q.t0 < today), { t0: today, t1: null }].findLast((q) => q.t0 <= Math.max(0, some().ts))!;
        its.done(p, seen);
        db.prepare('DELETE FROM seg_tries WHERE t0 >= ? AND t0 < ?').run(p.t0, p.t1 ?? Number.MAX_SAFE_INTEGER);
        db.prepare('INSERT INTO seg_tries(t0, t1, at, fails, dseq, needs, put) VALUES (?, ?, ?, 0, ?, 1, ?)').run(p.t0, p.t1, o.clock.now, seen, o.clock.now);
        isPut(p, seen);
      }
      db.prepare("UPDATE meta SET value = ? WHERE key = 'dseq'").run(String(dseq));
      db.close();
    };
    const midnight = (t: number | null) => t === null || t % DAY === 0;
    for (let m = 0; m < 700; m++) {
      o.clock.now += (1 + r(40)) * MIN;
      if (r(3)) touch();
      if (!r(60)) o = o.again();
      if (m % 40 === 39) o = o.again(away);
      for (const day of loose) if (!hoursIn(o.index.db, 'dirt_hour', 'hour', day < 0 ? -1 : day * 24, day < 0 ? 0 : day * 24 + 24).length) loose.delete(day);
      // Every period has text, so one Convex has nothing of is due.
      const periods = o.index.periodStates(live).periods.map((p): PeriodState => ({ ...p, covered: p.covered && live.some((s) => s.t0 === p.t0) }));
      const mirror = onDays(o.index.db);
      for (const p of periods) {
        const { dirt } = p;
        const was = old.dirt(p, p.last?.put);
        const at = `seed ${seed}, step ${m}, ${span(p)}`;
        // Its day rows, as an older runner would find them.
        if (midnight(p.t0) && midnight(p.t1)) assert.deepEqual(mirror.dirt(p, p.last?.put), dirt, at);
        const its = hoursIn(o.index.db, 'dirt_hour', 'hour', from(p), to(p));
        if (its.some((h) => loose.has(dayOf(h)))) {
          assert.ok(!was || (dirt && (!was.drop || (dirt.drop && dirt.drop.seq >= was.drop.seq))), at);
          if (!was) more++;
          continue;
        }
        const but = (d: typeof was) => d && { at: d.at, seq: d.drop?.seq };
        assert.deepEqual(but(dirt), but(was), at);
        const most = Math.max(0, ...its.flatMap((h) => puts.get(h) ?? []).flatMap((x) => (x.as === span(p) ? [] : [x.at])));
        for (const [is, had] of [[dirt?.since, was?.since], [dirt?.drop?.since, was?.drop?.since]]) {
          if (is === had) continue;
          assert.ok(is! > had! && is! <= most, `${at}: ${is} for ${had}, put ${most}`);
          later++;
        }
      }
      const next = nextDue(periods, { live: { segments: live, more: false }, free: ANY }, o.clock.now);
      // Built and put, more coming meanwhile.
      for (const p of next?.order ?? []) {
        const seen = o.index.lastTouch();
        if (!r(3)) touch();
        o.clock.now += r(3) * MIN;
        o.index.buildDone([{ ...p, bytes: 1 + r(30) * MIB }], seen);
        isPut(p, seen);
      }
    }
    assert.ok(builds > 150, `${builds} builds`);
    o.index.close();
  }
  assert.ok(later > 10 && more > 10, `${later} times later, ${more} times more`);
});

test('S9: a dirty day, one from before S7 too, whose times are not kept, so long ago: a number since changes nothing of that; what comes as it is built counts from its put, across midnight too', () => {
  for (const [how, was] of [['grew', 0], ['drop', 0], ['grew', NOW - 5 * HOUR], ['drop', NOW - 5 * HOUR]] as const) {
    let o = openIndex();
    const day = Date.UTC(2026, 11, 21);
    if (was) o.index.db.prepare("INSERT INTO dirt(day, dseq, kind, dropped, since, at, drop_at) VALUES (?1, 5, 'drop', 5, ?2, ?2, ?2)").run(day / DAY, was);
    else o.index.db.prepare('INSERT INTO dirt(day, dseq) VALUES (?, 5)').run(day / DAY);
    o.index.db.exec("UPDATE meta SET value = '5' WHERE key = 'dseq'");
    o = o.again();
    const touch = (as: string) => {
      const inner = o.index as unknown as Private;
      inner.touchTs(day + 9 * HOUR, as);
      inner.flushTouch();
    };
    const got = () => o.index.periodStates([]).periods.find((p) => p.t0 <= day && p.t1! > day)!.dirt;
    touch('num');
    assert.deepEqual(got(), { since: was, at: was, drop: { since: was, seq: 5 } });
    const seen = o.index.lastTouch();
    touch(how);
    o.clock.now += MIN;
    // Put as it was laid out while it was today: no try of its period as it is now.
    o.index.buildDone([{ t0: day, t1: day + DAY, bytes: 1 }], seen);
    const at = o.clock.now;
    assert.deepEqual(got(), { since: at, at: at - MIN, ...(how === 'drop' ? { drop: { since: at, seq: seen + 1 } } : {}) });
    o.index.close();
  }
});

test('S9: to a runner from before S9 and back, again and again: its table has all that was touched, and what it built, touched or left is taken in at the next open', () => {
  let o = openIndex();
  const d = (n: number, h = 0) => Date.UTC(2026, 11, n, h);
  const touch = (...all: { ts: number; how: 'num' | 'grew' | 'drop' }[]) => {
    const inner = o.index as unknown as Private;
    for (const t of all) inner.touchTs(t.ts, t.how);
    inner.flushTouch();
  };
  const hours = () => (o.index.db.prepare('SELECT hour, dseq, kind FROM dirt_hour ORDER BY hour').all() as { hour: number; dseq: number; kind: string }[]).map((x) => `${x.hour < 0 ? 'undated' : new Date(x.hour * HOUR).toISOString().slice(5, 13)} ${x.dseq} ${x.kind}`);
  touch({ ts: d(5, 3), how: 'grew' }, { ts: d(9, 4), how: 'drop' }, { ts: 5, how: 'grew' });
  touch({ ts: d(9, 6), how: 'grew' }, { ts: d(17, 1), how: 'drop' });
  const mine = ['undated 1 grew', '12-05T03 1 grew', '12-09T04 1 drop', '12-09T06 2 grew', '12-17T01 2 drop'];
  assert.deepEqual(hours(), mine);
  // Opened again with nothing between: nothing more is dirty.
  o = o.again();
  assert.deepEqual(hours(), mine);
  // The older one: it sees them all, builds the 8th to the 14th, and touches the 17th, the 20th and undated text.
  let old = onDays(o.index.db);
  const week = { t0: d(8), t1: d(15) };
  assert.deepEqual(old.dirt(week), { since: NOW, at: NOW, drop: { since: NOW, seq: 1 } });
  assert.deepEqual(old.dirt({ t0: d(17), t1: d(18) }), { since: NOW, at: NOW, drop: { since: NOW, seq: 2 } });
  old.done(week, 2);
  old.touch([{ ts: d(17, 9), how: 'grew' }, { ts: d(20, 9), how: 'drop' }, { ts: 5, how: 'grew' }], 3, NOW);
  o.index.db.exec("UPDATE meta SET value = '3' WHERE key = 'dseq'");
  o = o.again();
  const all = (day: number, what: string) => Array.from({ length: 24 }, (_, h) => `12-${day}T${String(h).padStart(2, '0')} ${what}`);
  assert.deepEqual(hours(), ['undated 3 grew', '12-05T03 1 grew', ...all(17, '3 drop'), ...all(20, '3 drop')]);
  // One hour of the 17th built since: the older runner still has the day as a drop, and loses it once all are.
  o.index.buildDone([{ t0: d(17, 1), t1: d(17, 2) }], 3);
  old = onDays(o.index.db);
  assert.equal(old.dirt({ t0: d(17), t1: d(18) })?.drop?.seq, 2);
  o.index.buildDone([{ t0: d(17), t1: d(18) }], 3);
  assert.equal(old.dirt({ t0: d(17), t1: d(18) }), undefined);
  o = o.again();
  assert.deepEqual(hours(), ['undated 3 grew', '12-05T03 1 grew', ...all(20, '3 drop')]);
  o.index.close();
});

test("S7: covered: a period's own segment and no other; one that stops short with no text after it; none, with no words or no text", () => {
  const o = openIndex();
  const t = new Thread(o.threadsDir, A);
  t.add(Date.UTC(2026, 11, 16), user('one'));
  t.add(Date.UTC(2026, 11, 20), user('two'));
  o.catchUp(A);
  const d = (n: number) => Date.UTC(2026, 11, n);
  const covered = (live: Period[]) => o.state(BLOCK, live).covered;
  assert.equal(covered([]), false);
  assert.equal(covered([{ t0: d(15), t1: d(22) }]), true);
  assert.equal(covered([{ t0: d(15), t1: d(22) }, { t0: d(21), t1: null }]), false, 'an old today left over');
  assert.equal(covered([{ t0: d(15), t1: d(21) }]), true, 'no text on the 21st');
  assert.equal(covered([{ t0: d(15), t1: d(20) }]), false, 'text on the 20th');
  assert.equal(covered([{ t0: d(15), t1: null }]), false);
  assert.equal(o.state(NOV).covered, true, 'no text at all');
  assert.equal(o.state(NOV, [{ t0: Date.UTC(2026, 10, 3), t1: Date.UTC(2026, 10, 4) }]).covered, false, 'something to retire');
  // Reached into (what's dropped may still be found) by one from before it too.
  const held = (live: Period[]) => o.state(BLOCK, live).held;
  assert.deepEqual([held([]), held([{ t0: d(1), t1: null }]), held([{ t0: d(1), t1: d(15) }]), held([{ t0: d(22), t1: null }]), held([{ t0: d(16), t1: d(17) }])], [false, true, false, false, true]);
  o.index.setLast(o.state(BLOCK), { at: 1, fails: 2, dseq: 0, early: 5 });
  o.index.buildDone([{ ...o.state(BLOCK), bytes: 0 }], o.index.lastTouch());
  assert.equal(covered([]), true, 'built, and it had no words');
  assert.deepEqual(o.index.lastOf(o.state(BLOCK)), { at: NOW, fails: 0, dseq: o.index.lastTouch(), needs: 0, put: NOW, early: 5 });
});

test('S9: in parts: smaller segments within the period, with no text between them, before or after; never one that runs out of it, nor a period covered', () => {
  const o = openIndex();
  const t = new Thread(o.threadsDir, A);
  for (const day of [16, 18, 20]) t.add(Date.UTC(2026, 11, day), user('words'));
  o.catchUp(A);
  const d = (n: number) => Date.UTC(2026, 11, n);
  const seg = (from: number, to: number | null) => ({ t0: d(from), t1: to === null ? null : d(to) });
  const got = (...live: Period[]) => o.state(BLOCK, live).inParts;
  assert.equal(got(seg(15, 17), seg(17, 19), seg(19, 22)), true);
  assert.equal(got(seg(20, 21), seg(16, 17), seg(18, 19)), true, 'in any order, none where there is no text');
  assert.equal(got(seg(16, 19), seg(18, 21)), true, 'over each other');
  assert.equal(got(seg(16, 21), seg(18, 19)), true, 'one within another');
  assert.equal(got(), undefined);
  assert.equal(got(seg(18, 21)), undefined, 'text before');
  assert.equal(got(seg(16, 17), seg(20, 21)), undefined, 'text between');
  assert.equal(got(seg(16, 19)), undefined, 'text after');
  assert.equal(got(seg(16, 19), seg(20, null)), undefined);
  assert.equal(got(seg(16, 19), seg(20, 23)), undefined);
  assert.equal(got(seg(15, 22)), undefined, 'covered');
  assert.equal(o.state(TODAY, [seg(22, 23)]).inParts, undefined);
});

test("S7: a revision lower than the one known: taken only from Convex's marks read whole (its count gone back), as a drop; one of a thread it has no text of goes too", () => {
  const o = openIndex();
  const t = new Thread(o.threadsDir, A);
  t.add(NOW, user('one'), user('two'));
  o.catchUp(A);
  const newest = () => (o.index.db.prepare('SELECT max(rev) AS r FROM confirmed').get() as { r: number }).r;
  o.index.confirm([{ id: A, through: 2, rev: 900, holes: [] }, { id: B, through: -1, rev: 950, holes: [] }]);
  o.index.buildDone([{ ...o.state(TODAY), bytes: 1 }], o.index.lastTouch());
  o.index.confirm([{ id: A, through: 2, rev: 3, holes: [] }]);
  assert.deepEqual([newest(), o.state(TODAY).dirt], [950, undefined], 'an older answer, come late');
  o.index.confirm([{ id: A, through: 2, rev: 3, holes: [] }], { complete: true });
  assert.equal(newest(), 3);
  assert.ok(o.state(TODAY).dirt?.drop, 'all of it again');
});

test('S7: what is known of a period stands while its period grows by days with no text, not once there is some', () => {
  const o = openIndex();
  const d = (n: number) => Date.UTC(2026, 11, n);
  new Thread(o.threadsDir, A).add(d(18), user('one'));
  o.catchUp(A);
  const l: Last = { at: NOW, fails: 2, dseq: 3, needs: 5, put: NOW - 1 };
  o.index.setLast({ t0: d(15), t1: d(17) }, l);
  assert.deepEqual(o.index.lastOf({ t0: d(15), t1: d(18) }), l);
  assert.equal(o.index.lastOf({ t0: d(15), t1: d(19) }), undefined);
});

// ---- end to end

const meta = (id: string): IndexedThread => ({ id, title: id.slice(0, 4), cwd: '/tmp/repo', lastActivityAt: new Date(0).toISOString() });
async function until(f: () => Promise<boolean> | boolean, what: string): Promise<void> {
  const end = Date.now() + PATIENCE_MS;
  while (Date.now() < end) {
    if (await f()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.fail(what);
}

// `span`: a part of the day it was put in as that day's `..now`, as most of
// these tests are about other things than how today is laid out; `exact`: as put.
type Put = { t0: number; span: string; exact: string; at: number; words: boolean; replaced: number; t1: number | null };
const folded = (p: Period, now: number): string => (p.t0 >= dayStart(now) ? span({ t0: dayStart(now), t1: null }) : span(p));
// One after another the same, once.
const once = (names: readonly string[]) => names.filter((x, i) => x !== names[i - 1]);
type Extra = { start?: number; tickMs?: number; maxSegment?: number; kept?: () => string[]; handingOver?: () => string | undefined; disk?: true; answers?: string };
// A kept thread's thread.json, as the runner that keeps it writes it.
const record = (home: string, id: string, more: Partial<ThreadRecord> = {}) => fs.writeFileSync(path.join(home, 'threads', id, 'thread.json'), JSON.stringify({ ...meta(id), status: 'idle', permissionMode: 'ask', ...more }));
// The runner's side over a clock that runs on from `start`, moved by
// `advance`: how far ahead it is is in memory the worker shares (not in a file:
// Windows doesn't let one be replaced while the worker reads it).
async function runner(extra: Extra = {}) {
  const home = tmpDir();
  const threadsDir = path.join(home, 'threads');
  const workerFile = path.join(tmpDir(), 'worker.mjs');
  const shared = new BigInt64Array(new SharedArrayBuffer(16));
  setEnvironmentData(workerFile, shared.buffer);
  let ahead = (extra.start ?? NOW) - Date.now();
  const write = () => void Atomics.store(shared, 0, BigInt(ahead));
  write();
  const now = () => Date.now() + ahead;
  const src = new URL('../../src/', import.meta.url).href;
  // While its second number is 1, the worker reads a long file a little at a time, longer than a slice for each.
  fs.writeFileSync(workerFile, `import fs from 'node:fs';\nimport { getEnvironmentData } from 'node:worker_threads';\nconst ahead = new BigInt64Array(getEnvironmentData(${JSON.stringify(workerFile)}));\nconst real = Date.now;\nDate.now = () => real() + Number(Atomics.load(ahead, 0));\nconst read = fs.readSync;\nfs.readSync = (fd, buf, at, len, pos) => {\n  if (len <= 65536 || Atomics.load(ahead, 1) !== 1n) return read(fd, buf, at, len, pos);\n  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 120);\n  return read(fd, buf, at, 65536, pos);\n};\nawait import('${src}archive-worker.ts');\n`);
  const cs = await convexSegments();
  const be = new FakeBackend();
  const recs = new Map<string, IndexedThread>([[A, meta(A)], [B, meta(B)]]);
  const secret = new Set<string>();
  const stuck = new Set<string>();
  const threads: Record<string, Thread> = { [A]: new Thread(threadsDir, A), [B]: new Thread(threadsDir, B) };
  const puts: Put[] = [];
  const said: string[] = [];
  const told: string[] = [];
  const sw = { on: true, sync: true, segments: true, owner: true, tooOld: false, nums: true };
  cs.hooks.put = (a) => (puts.push({ t0: a.span.t0, t1: a.span.t1, span: folded(a.span, now()), exact: span(a.span), at: now(), words: Boolean(a.segment), replaced: a.replaces.length }), undefined);
  const kinds: string[] = [];
  const known = { now: new KnownValues({ env: {}, folders: false, ...(extra.answers ? { answersDir: extra.answers } : {}) }) };
  // `disk`: B isn't this runner's, but the older one's, read from its files as main.ts does.
  const store = new ThreadStore(home);
  if (extra.disk) {
    recs.delete(B);
    record(home, B);
  }
  const load = (id: string) => (extra.disk && !recs.has(id) ? store.load(id) : undefined);
  const keptRec = (id: string): IndexedThread | undefined => {
    const rec = extra.kept?.().includes(id) ? load(id) : undefined;
    return rec && !rec.wasPrivate ? { ...meta(id), ...(rec.rewinds ? { rewinds: rec.rewinds } : {}) } : undefined;
  };
  const keptIds = () => (extra.disk ? extra.kept!().filter((id) => !recs.has(id)) : []);
  const make = () => {
    const s = new ArchiveSearch({
      home,
      log: { ...nullLogger, info: (m: string) => void (m.includes('put into Convex') && told.push(m)), warn: (m: string, x?: object) => void said.push(`${m} ${JSON.stringify(x ?? {})}`) },
      on: () => sw.on,
      known: known.now,
      scrub: (t) => t.replaceAll('hunter2', '[masked]'),
      stuck: () => [...stuck],
      threads: () => [...recs.values(), ...keptIds().flatMap((id) => keptRec(id) ?? [])],
      thread: (id) => (secret.has(id) ? undefined : (recs.get(id) ?? keptRec(id))),
      ids: () => [...recs.keys(), ...keptIds()],
      isPrivate: (id) => (secret.has(id) ? true : !extra.disk || recs.has(id) ? false : ((r) => r && Boolean(r.wasPrivate))(load(id))),
      now,
      script: new URL(`file://${workerFile}`),
      limits: { tickMs: extra.tickMs ?? 3_600_000, putRetryMs: 0, ...(extra.maxSegment ? { buildMaxSegment: extra.maxSegment } : {}) },
      ...(extra.kept ? { kept: extra.kept } : {}),
      ...(extra.handingOver ? { handingOver: extra.handingOver } : {}),
      text: {
        backend: (): ArchiveTextBackend | 'tooOld' | undefined =>
          !sw.sync ? undefined : sw.tooOld ? 'tooOld' : { ...be.api, runnerId: 'laptop000001', usage: cs.usage, nums: async (ids) => (sw.nums ? ids.map((threadId) => ({ threadId, num: threadId === A ? 1 : 2 })) : Promise.reject(new Error('no answer'))), ...(sw.segments && sw.owner ? { segments: cs.api } : {}), ...(sw.owner ? {} : { segmentsOwnerOnly: true as const }) },
        sha256: (x) => crypto.createHash('sha256').update(x).digest('hex'),
      },
    });
    const inner = s as unknown as { index: { ready: boolean; call: <T>(ask: unknown, ms: number) => Promise<T> }; ensure: () => Promise<void> };
    return { s, inner };
  };
  const c = { ...make(), secret, stuck, known, cs, be, recs, puts, said, told, sw, kinds, now };
  const up = async () => {
    c.s.start();
    await until(() => c.inner.index.ready, 'the worker up');
    const call = c.inner.index.call.bind(c.inner.index);
    c.inner.index.call = (ask, ms) => (kinds.push((ask as { kind: string }).kind), call(ask, ms));
  };
  await up();
  const advance = (ms: number) => ((ahead += ms), write());
  // What's in Convex of the thread's text: all of it.
  const uploaded = async (id: string) => {
    await until(async () => {
      await c.s.range(id, { fromSeq: Math.max(1, threads[id]!.seq - 1) });
      await c.s.uploadNow();
      return (be.stored.get(id)?.throughSeq ?? -1) >= threads[id]!.seq;
    }, 'uploaded');
    // But one whose file can't be read (atRandom).
    await until(async () => ((x) => x.pending === x.failed)(await c.inner.index.call<{ pending: number; failed: number }>({ kind: 'status' }, 10_000)), 'nothing pending');
  };
  return Object.assign(c, {
    home,
    threads,
    advance,
    slowly: (on: boolean) => void Atomics.store(shared, 1, on ? 1n : 0n),
    uploaded,
    // Words said now (or at `ts`) and uploaded.
    say: async (id: string, words: string, ts = now()) => {
      threads[id]!.add(ts, user(words), turnEnd);
      await uploaded(id);
    },
    // The time going on for `ms`, the schedule asked every `step`: the puts made.
    pass: async (ms = 0, step = 5 * MIN) => {
      const from = puts.length;
      await c.s.scheduleNow();
      for (let t = 0; t < ms; t += step) {
        advance(step);
        await c.s.scheduleNow();
      }
      return puts.slice(from);
    },
    live: async () => once((await cs.live()).segments.map((s) => folded(s, now()))),
    exactly: async () => spans((await cs.live()).segments),
    builds: () => kinds.filter((k) => k === 'buildStart').length,
    // `between`: what something else does to the index.
    restart: async (between?: (db: DatabaseSync) => void) => {
      await c.s.close();
      if (between) {
        const db = new DatabaseSync(path.join(home, 'archive-search', 'index.db'));
        between(db);
        db.close();
      }
      Object.assign(c, make());
      await up();
    },
    // The live segments that answer for a word, one name each: today twice is two files with it.
    find: async (word: string) => (await holders(word)).map((x) => folded(x, now())),
    holders,
    reader,
  });
  async function reader(id: string): Promise<SegmentReader> {
    const files = cs.b.rows('archiveSegmentFiles').filter((f) => f.segmentId === id).sort((p, q) => p.part - q.part);
    return SegmentReader.open(partsReader(async (part, start, end) => new Uint8Array(cs.blobs.get(files[part]!.storageId)!.subarray(start, end))));
  }
  async function holders(word: string) {
    const out: LiveSegment[] = [];
    for (const x of (await cs.live()).segments) if (await (await reader(x.id)).lookup(word)) out.push(x);
    return out;
  }
}
type Runner = Awaited<ReturnType<typeof runner>>;
async function using(extra: Extra, f: (c: Runner) => Promise<void>): Promise<void> {
  const c = await runner(extra);
  try {
    await f(c);
  } finally {
    await c.s.close();
  }
}
const spanOf = (ps: Put[]) => once(ps.map((p) => p.span));
const minutesApart = (ps: Put[]) => ps.slice(1).map((p, i) => Math.round((p.at - ps[i]!.at) / MIN));

test('S7: the first run puts every period with text, newest first; then the open hour every 10 minutes while there is new text, each hour once more when it is over, and nothing while there is none', () =>
  using({}, async (c) => {
    c.threads[A]!.add(Date.UTC(2026, 9, 5), user('october'));
    c.threads[A]!.add(Date.UTC(2026, 10, 5), user('november'));
    c.threads[A]!.add(Date.UTC(2026, 11, 9), user('second'));
    c.threads[A]!.add(Date.UTC(2026, 11, 16), user('block'));
    await c.say(A, 'today');
    // Its text is still arriving: Convex hears of nothing yet but today.
    assert.deepEqual(spanOf(await c.pass()), [TODAY]);
    const first = await c.pass(20 * MIN);
    assert.deepEqual(spanOf(first), [BLOCK, '2026-12-08..2026-12-15', NOV, OCT]);
    assert.deepEqual(await c.live(), [OCT, NOV, '2026-12-08..2026-12-15', BLOCK, TODAY]);
    for (const w of ['october', 'november', 'second', 'block', 'today']) assert.equal((await c.find(w)).length, 1, w);
    // Busy: a message every 5 minutes for two hours, 01:15 and 02:15 among them.
    const at = c.puts.length;
    for (let i = 0; i < 24; i++) {
      await c.say(A, `busy${i}`);
      await c.pass(5 * MIN);
    }
    const busy = c.puts.slice(at);
    assert.ok(busy.every((p) => p.span === TODAY && p.replaced <= 1));
    const open = busy.filter((p) => p.exact.endsWith('..now'));
    assert.ok(minutesApart(open).every((m) => m >= 10 && m <= 15), JSON.stringify(minutesApart(open)));
    assert.deepEqual(busy.filter((p) => !open.includes(p)).map((p) => p.exact), ['2026-12-22..2026-12-22T01:00', '2026-12-22T01:00..2026-12-22T02:00']);
    await c.pass(65 * MIN);
    assert.deepEqual(await c.find('busy23'), [TODAY]);
    assert.ok(c.cs.calls.filter((x) => x === 'liveSegments').length <= c.puts.length + 6, 'asked after a put, not each minute');
    const built = c.builds();
    assert.deepEqual(await c.pass(2 * HOUR, 15 * MIN), []);
    assert.equal(c.builds(), built, 'nor built');
  }));

test('S7: a quiet week, three restarts in it and every midnight: nothing is built, and Convex is asked what it holds now and then only', () =>
  using({ start: Date.UTC(2026, 11, 8, 12) }, async (c) => {
    c.threads[A]!.add(Date.UTC(2026, 10, 5), user('november'));
    c.threads[A]!.add(Date.UTC(2026, 11, 3), user('week'));
    await c.say(A, 'today');
    await c.pass(DAY, 30 * MIN);
    assert.deepEqual(await c.live(), [NOV, '2026-12-01..2026-12-08', '2026-12-08..2026-12-09'], 'yesterday in its block, today none');
    const built = c.builds();
    const listed = () => c.cs.calls.filter((x) => x === 'liveSegments').length;
    const before = listed();
    const from = { index: c.cs.calls.length, text: c.be.calls.length };
    for (let i = 0; i < 4; i++) {
      // The upload's own looks go on too (Convex's marks read again each hour).
      for (let h = 0; h < 48; h++) {
        assert.deepEqual(await c.pass(HOUR, HOUR), []);
        await c.s.uploadNow();
      }
      if (i < 3) await c.restart();
    }
    assert.equal(c.builds(), built);
    assert.ok(listed() - before <= 24 * 8 + 3, `${listed() - before} listings`);
    assert.deepEqual([...new Set(c.cs.calls.slice(from.index))].sort(), ['liveSegments', 'usage'], 'nothing written');
    assert.deepEqual(c.be.calls.slice(from.text), [], 'nor any text');
    assert.deepEqual(c.said.filter((m) => m.includes('not put')), []);
  }));

test('S7: a midnight, a week block and a month end each converge to exactly the layout, no old today left, and everything stays findable', () =>
  using({ start: Date.UTC(2026, 11, 5, 12) }, async (c) => {
    const words: string[] = [];
    for (let day = 5; day <= 34; day++) {
      const w = `day${day}`;
      words.push(w);
      await c.say(day % 2 ? A : B, w);
      await c.pass(12 * HOUR, 3 * HOUR);
      // Newest first, so nothing said is out of Convex at any midnight.
      if (day % 7 === 0) for (const x of words) assert.ok((await c.find(x)).length >= 1, `${x} on day ${day}`);
      await c.pass(12 * HOUR, 3 * HOUR);
      assert.ok((await c.cs.live()).segments.length <= 7, spans((await c.cs.live()).segments).join());
    }
    await c.pass(6 * HOUR, HOUR);
    assert.deepEqual(await c.live(), ['2026-12-01..2027-01-01', '2027-01-01..2027-01-04'], 'December merged, its blocks gone');
    for (const w of words) assert.equal((await c.find(w)).length, 1, w);
    const built = c.builds();
    assert.deepEqual(await c.pass(12 * HOUR, HOUR), []);
    assert.equal(c.builds(), built);
  }));

test('S7: catching up after days asleep: newest first, no step leaving anything unfindable', () =>
  using({ start: Date.UTC(2026, 11, 14, 20, 30) }, async (c) => {
    c.threads[A]!.add(Date.UTC(2026, 11, 3), user('week'));
    await c.say(A, 'before');
    await c.pass(HOUR, 15 * MIN);
    // Asleep over a week end and three midnights.
    c.advance(3 * DAY);
    await c.say(B, 'after');
    const had = ['week', 'before'];
    const hook = c.cs.hooks.put!;
    c.cs.hooks.put = async (a, n) => {
      for (const w of had) assert.ok((await c.find(w)).length, `${w} before putting ${span(a.span)}`);
      return hook(a, n);
    };
    const puts = await c.pass(40 * MIN, 10 * MIN);
    assert.deepEqual(spanOf(puts), ['2026-12-17..now', '2026-12-08..2026-12-15']);
    assert.deepEqual(await c.live(), ['2026-12-01..2026-12-08', '2026-12-08..2026-12-15', '2026-12-17..now']);
    for (const w of [...had, 'after']) assert.equal((await c.find(w)).length, 1, w);
  }));

// The words of A's first event in an older period cut out of it (a rewind), and gone from Convex.
async function cutFirst(c: Runner, to = 1): Promise<void> {
  c.recs.set(A, { ...c.recs.get(A)!, rewinds: [{ from: 1, to }] });
  await c.s.range(A, { fromSeq: to + 1 });
  await c.uploaded(A);
}

test('S7: something taken out of an older period is out of its segment within 15 minutes, whatever else goes on; more text there waits for an hour of quiet', () =>
  using({}, async (c) => {
    c.threads[A]!.add(Date.UTC(2026, 10, 5), user('secretword'), user('november'));
    await c.say(A, 'today');
    await c.pass(20 * MIN);
    assert.deepEqual(await c.find('secretword'), [NOV]);
    const from = c.now();
    await cutFirst(c);
    const puts = await c.pass(15 * MIN, MIN);
    const nov = puts.filter((p) => p.span === NOV);
    assert.equal(nov.length, 1, JSON.stringify(puts));
    assert.ok(nov[0]!.at - from <= 15 * MIN, `${(nov[0]!.at - from) / MIN} minutes`);
    assert.deepEqual(await c.find('secretword'), []);
    assert.deepEqual(await c.find('november'), [NOV]);
    await c.pass(HOUR);
    // More, late: quiet for an hour first.
    await c.say(B, 'latecomer', Date.UTC(2026, 10, 6));
    assert.deepEqual(await c.pass(55 * MIN), []);
    assert.deepEqual(spanOf(await c.pass(10 * MIN)), [NOV]);
    assert.deepEqual(await c.find('latecomer'), [NOV]);
  }));

test('S7: Convex refusing a period: tried again after 15 minutes, then 30, 60; a drop in it since is tried without waiting; the others go on; said once', () =>
  using({}, async (c) => {
    c.threads[A]!.add(Date.UTC(2026, 10, 5), user('secretword'), user('november'));
    await c.say(A, 'today');
    const count = c.cs.hooks.put!;
    let refuse = true;
    c.cs.hooks.put = (a, n) => (void count(a, n), refuse && span(a.span) === NOV ? { answer: { refused: 'front', message: 'no' } } : undefined);
    await c.pass(4 * HOUR + 15 * MIN);
    const nov = () => c.puts.filter((p) => p.span === NOV);
    assert.deepEqual(minutesApart(nov()).slice(0, 4), [15, 30, 60, 120]);
    assert.ok(c.puts.some((p) => p.span === TODAY));
    assert.equal(c.said.filter((m) => m.includes(NOV)).length, 1, c.said.join('\n'));
    // Well inside a long wait, which a drop ends.
    refuse = false;
    const n = nov().length;
    await cutFirst(c);
    await c.pass(15 * MIN);
    assert.equal(nov().length, n + 1);
    assert.deepEqual(await c.find('secretword'), []);
  }));

// The index in Convex, as much as leaves periods before this week `free` bytes (today and the week 31.5 MiB more).
async function indexFree(c: Runner, free: number, files = 1): Promise<void> {
  const row = c.cs.b.rows('archiveUsage').find((u) => u.runnerId === 'other0000001');
  const mine = (await c.cs.live()).segments.reduce((n, s) => n + (s.bytes ?? 0), 0);
  const fields = { bytes: 0, files, indexBytes: Math.floor(OLDER_SHARE * 450 * MIB) - free - mine };
  if (row) await c.cs.b.ctx.db.patch(row._id, fields);
  else await c.cs.b.ctx.db.insert('archiveUsage', { runnerId: 'other0000001', ...fields });
}
// A segment of a few words: a front and two dictionary slots.
const LEAST = 6 * 1024;
const reasons = (c: Runner, what: string) => c.said.filter((m) => m.includes(what)).length;
const refusal = (kind: string) => ({ throw: Object.assign(new Error(kind), { data: { kind } }) });

test('S7: no room in Convex: the newest go, today and this week have more to grow into, live text still goes; then nothing is built or sent for days, until there is room; a drop in one Convex holds goes all the same', () =>
  using({ start: Date.UTC(2026, 11, 22, 18, 16) }, async (c) => {
    for (const m of [8, 9, 10]) c.threads[A]!.add(Date.UTC(2026, m, 5), user('secretword'), user(`month${m}`));
    await c.say(A, 'today');
    // Room before this week for one segment once today has gone.
    await indexFree(c, 2.5 * LEAST);
    await c.pass(20 * MIN);
    assert.deepEqual(await c.live(), [NOV, TODAY]);
    assert.equal(await c.cs.textRoom(60 * MIB), true, 'new text has the end of it');
    assert.equal(reasons(c, 'no room in Convex'), 2, c.said.join('\n'));
    assert.equal(reasons(c, "under 92% of the archive's limit (85% for weeks before this one)"), 2);
    // Today goes on, its old segments no less room for the others while they wait to be purged.
    for (let i = 0; i < 3; i++) {
      await c.say(A, `more${i}`);
      assert.deepEqual(spanOf(await c.pass(10 * MIN)), [TODAY]);
    }
    // Its hour put as one, over.
    await c.pass(80 * MIN);
    // A little more: still too little.
    const some = c.builds();
    await indexFree(c, 0.7 * LEAST);
    await c.pass(65 * MIN);
    assert.equal(c.builds(), some);
    const at = { builds: c.builds(), calls: c.cs.calls.length };
    assert.deepEqual(await c.pass(90 * MIN, 10 * MIN), []);
    assert.equal(c.builds(), at.builds, 'not built to find out');
    const calls = c.cs.calls.slice(at.calls);
    assert.deepEqual([...new Set(calls)].sort(), ['liveSegments', 'usage']);
    assert.ok(calls.filter((x) => x === 'usage').length <= 12, `${calls.length} calls`);
    // Today is in the week block from midnight on; quiet days after change nothing.
    await c.pass(5 * HOUR, HOUR);
    at.builds = c.builds();
    assert.deepEqual(await c.pass(4 * DAY, HOUR), []);
    assert.equal(c.builds(), at.builds);
    // The day "today" was said on, in the week block as far as it goes when it's put.
    const week = '2026-12-22..2026-12-27';
    // Restarted: the same.
    await c.restart();
    await c.pass(2 * HOUR);
    assert.equal(c.builds(), at.builds);
    // November has less now: no more room than it had, so it goes.
    c.recs.set(A, { ...c.recs.get(A)!, rewinds: [{ from: 5, to: 5 }] });
    await c.s.range(A, { fromSeq: 6 });
    await c.uploaded(A);
    assert.deepEqual((await c.pass(15 * MIN)).filter((p) => p.span === NOV).length, 1);
    assert.deepEqual(await c.live(), [NOV, week]);
    // Some made: as much as fits goes, the newest first.
    await indexFree(c, 1.25 * LEAST);
    at.builds = c.builds();
    await c.pass(65 * MIN);
    assert.deepEqual(await c.live(), [OCT, NOV, week]);
    assert.equal(c.builds() - at.builds, 1);
    // The limit raised: the next answer has it.
    await c.cs.b.ctx.db.insert('archiveSettings', { textLimit: 1024 * MIB, updatedAt: 0 });
    await c.pass(65 * MIN);
    assert.equal((await c.live()).length, 4);
  }));

test('S7: a segment of several parts there is no room for: none of it is sent, and it is built once, not every hour', () =>
  using({}, async (c) => {
    let n = 0;
    const words = () => Array.from({ length: 60_000 }, () => crypto.createHash('md5').update(String(n++)).digest('hex').slice(0, 12)).join(' ');
    for (let i = 0; i < 8; i++) c.threads[A]!.add(Date.UTC(2026, 10, 5), user(words()));
    await c.uploaded(A);
    await indexFree(c, 12 * MIB);
    await c.pass(20 * MIN);
    const sent = c.cs.calls.filter((x) => x === 'upload').length;
    assert.equal(sent, 0);
    assert.equal(c.cs.calls.filter((x) => x === 'indexUploadUrl').length, 0, 'nor asked for');
    const built = c.builds();
    await c.pass(6 * HOUR);
    assert.equal(c.builds(), built);
    assert.equal(c.cs.calls.filter((x) => x === 'upload').length, sent);
    // Room, but gone again once its first ticket is given: Convex refuses it, a failure as any other.
    await indexFree(c, 44 * MIB);
    let taken = 0;
    c.cs.hooks.ticket = async () => void (taken++ === 0 && (await indexFree(c, -40 * MIB)));
    await c.pass(65 * MIN);
    assert.ok(taken >= 1);
    assert.equal(c.cs.calls.filter((x) => x === 'upload').length, sent, 'no part before every ticket');
    c.cs.hooks.ticket = undefined;
    const refused = c.builds();
    await c.pass(4 * HOUR);
    assert.equal(c.builds(), refused, 'its size is known now');
    await indexFree(c, 44 * MIB);
    await c.pass(65 * MIN);
    assert.equal((await c.live())[0], NOV);
  }));

test("S7: refused for something the usage doesn't say (the files there may be): tried again as any failure is, and goes once there is room", () =>
  using({}, async (c) => {
    await indexFree(c, 40 * MIB, 50_000);
    c.threads[A]!.add(Date.UTC(2026, 10, 5), user('november'));
    await c.uploaded(A);
    await c.pass(6 * HOUR);
    assert.ok(c.builds() >= 4 && c.builds() <= 6, `${c.builds()} builds`);
    assert.equal(reasons(c, 'not put into Convex'), 1);
    await indexFree(c, 40 * MIB, 100);
    assert.equal((await c.pass(4 * HOUR)).length, 1);
  }));

test('S7: a put that takes no more room goes though today has none; one that needs today put first waits with it, its old segment kept, and goes once there is room', () =>
  using({ start: Date.UTC(2026, 11, 21, 22, 16) }, async (c) => {
    c.threads[A]!.add(Date.UTC(2026, 10, 5), user('novsecret'), user('november'), user('monday'));
    c.threads[B]!.add(Date.UTC(2026, 11, 21, 22), user('daysecret'), user('monday'));
    await c.uploaded(A);
    await c.uploaded(B);
    await c.pass(20 * MIN);
    assert.deepEqual(await c.live(), [NOV, '2026-12-21..now']);
    c.advance(2 * HOUR);
    await indexFree(c, -31.5 * MIB);
    await c.say(B, 'tuesday');
    await cutFirst(c);
    c.recs.set(B, { ...c.recs.get(B)!, rewinds: [{ from: 1, to: 1 }] });
    await c.s.range(B, { fromSeq: 2 });
    await c.uploaded(B);
    await c.pass(2 * HOUR);
    assert.deepEqual(await c.find('novsecret'), []);
    assert.deepEqual(await c.live(), [NOV, '2026-12-21T22:00..now']);
    assert.deepEqual(await c.find('monday'), [NOV, '2026-12-21T22:00..now']);
    await indexFree(c, 0);
    await c.pass(65 * MIN);
    assert.deepEqual(await c.live(), [NOV, BLOCK, TODAY]);
    assert.deepEqual(await c.find('daysecret'), []);
  }));

test('S7: a week cut smaller with room for only some of its pieces beside it: the old segment stays till the rest have room, and nothing is unfindable', () =>
  using({ start: Date.UTC(2026, 11, 28, 12), maxSegment: SMALL }, async (c) => {
    fifty(c, 'x', 16);
    await c.say(A, 'today');
    await c.pass(20 * MIN);
    fifty(c, 'y', 18);
    fifty(c, 'z', 20);
    await c.uploaded(A);
    // For one piece's segment, not two.
    await indexFree(c, 38_000);
    await c.pass(3 * HOUR);
    assert.deepEqual(await c.live(), [BLOCK, '2026-12-19..2026-12-22', '2026-12-28..now']);
    assert.ok((await c.find('xword0')).length);
    await indexFree(c, 200_000);
    await c.pass(65 * MIN);
    assert.deepEqual(await c.live(), ['2026-12-15..2026-12-17', '2026-12-17..2026-12-19', '2026-12-19..2026-12-22', '2026-12-28..now']);
    for (const w of ['xword0', 'yword0', 'zword0', 'today']) assert.equal((await c.find(w)).length, 1, w);
  }));

test("S7: no more upload URLs for hours: every period waits, today's own wait no longer for it; once there are, today goes within the hour", () =>
  using({}, async (c) => {
    await c.say(A, 'first');
    await c.say(A, 'today');
    let spent = true;
    c.cs.hooks.ticket = () => (spent ? refusal('rateLimited') : undefined);
    await c.pass();
    assert.equal(c.builds(), 1);
    await c.pass(8 * HOUR);
    assert.ok(c.builds() >= 8 && c.builds() <= 11, `${c.builds()} builds`);
    // A drop in what Convex has nothing of hurries nothing.
    const built = c.builds();
    await cutFirst(c);
    await c.pass(15 * MIN);
    assert.ok(c.builds() - built <= 1);
    spent = false;
    assert.equal((await c.pass(65 * MIN)).length, 1);
  }));

test('S7: a link too slow for one period (today, or a drop): the others still go, and it is tried again after them', () =>
  using({}, async (c) => {
    for (const m of [8, 9, 10]) c.threads[A]!.add(Date.UTC(2026, m, 5), user(`month${m}`));
    await c.say(A, 'today');
    c.advance(20 * MIN);
    c.cs.hooks.put = (a) => (a.span.t1 === null ? { throw: new Error('timed out') } : undefined);
    await c.pass(15 * MIN);
    assert.deepEqual(await c.live(), ['2026-09-01..2026-10-01', OCT, NOV]);
    // Something new in one of them, with today always due and always failing.
    await c.say(B, 'late', Date.UTC(2026, 9, 6));
    for (let i = 0; i < 12; i++) {
      await c.say(A, `busy${i}`);
      await c.pass(15 * MIN);
    }
    assert.deepEqual(await c.find('late'), [OCT]);
    c.cs.hooks.put = undefined;
    await c.pass(65 * MIN);
    assert.deepEqual(await c.find('busy11'), [TODAY]);
  }));

test('S7: Convex not answering: every period waits, not each tried in turn, 10 minutes to an hour; then all go', () =>
  using({}, async (c) => {
    for (const m of [7, 8, 9, 10]) c.threads[A]!.add(Date.UTC(2026, m, 5), user(`month${m}`));
    await c.say(A, 'today');
    let down = true;
    c.cs.hooks.ticket = () => (down ? { throw: new Error('fetch failed') } : undefined);
    const built = c.builds();
    await c.pass(5 * MIN);
    assert.equal(c.builds() - built, 1);
    await c.pass(5 * HOUR);
    assert.ok(c.builds() - built <= 10, `${c.builds() - built} builds`);
    down = false;
    await c.pass(65 * MIN);
    assert.equal((await c.live()).length, 5);
  }));

test('S7: a restart in the middle: what was put is not built again, the rest goes on, one begun as the runner stopped after its wait', () =>
  using({}, async (c) => {
    for (const m of [8, 9, 10]) c.threads[A]!.add(Date.UTC(2026, m, 5), user(`month${m}`));
    await c.say(A, 'today');
    c.advance(20 * MIN);
    // Stopped dead as October's parts go up: nothing after it is said to the index.
    let stopped = false;
    const inner = c.inner.index;
    c.cs.hooks.ticket = async () => {
      if (c.puts.length < 2) return undefined;
      stopped = true;
      inner.call = async () => {
        throw new Error('the runner stopped');
      };
      return { throw: new Error('the runner stopped') };
    };
    await c.pass();
    assert.deepEqual(spanOf(c.puts), [TODAY, NOV]);
    assert.ok(stopped);
    c.cs.hooks.ticket = undefined;
    await c.restart();
    const rest = await c.pass(5 * MIN, MIN);
    assert.deepEqual(spanOf(rest), ['2026-09-01..2026-10-01']);
    assert.deepEqual(spanOf(await c.pass(10 * MIN, MIN)), [OCT]);
    assert.deepEqual(await c.pass(20 * MIN), []);
  }));

// Room for a segment of 50 such messages (31 KB), not of 100 (56 KB).
const SMALL = 43_000;
const hundred = (k: string) => Array.from({ length: 100 }, (_, i) => `${k}word${i}`).join(' ');
const fifty = (c: Runner, k: string, day: number) => {
  for (let i = 0; i < 50; i++) c.threads[A]!.add(Date.UTC(2026, 11, day, 1, i), user(hundred(k)));
};

test('S7: a period too big for a segment is cut until each piece fits, all of its text findable; no piece is built again while nothing changes; a month with one keeps its weeks', () =>
  using({ start: Date.UTC(2026, 11, 30, 23), maxSegment: SMALL }, async (c) => {
    c.threads[A]!.add(Date.UTC(2026, 11, 3), user('week'));
    fifty(c, 'x', 9);
    fifty(c, 'y', 11);
    await c.say(A, 'today');
    await c.pass(30 * MIN);
    const all = async () => {
      for (const k of ['x', 'y']) for (const i of [0, 99]) assert.equal((await c.find(`${k}word${i}`)).length, 1, `${k}${i}`);
    };
    await all();
    const weeks = ['2026-12-01..2026-12-08', '2026-12-08..2026-12-10', '2026-12-10..2026-12-12'];
    assert.deepEqual(await c.live(), [...weeks, '2026-12-30..now']);
    let built = c.builds();
    assert.deepEqual(await c.pass(25 * MIN), []);
    assert.equal(c.builds(), built);
    // The month's end: not one segment, and its weeks and pieces stay as they are.
    const puts = await c.pass(3 * DAY, HOUR);
    assert.deepEqual(spanOf(puts), ['2026-12-29..2026-12-31']);
    await all();
    built = c.builds();
    assert.deepEqual(await c.pass(2 * DAY, HOUR), []);
    assert.equal(c.builds(), built);
    assert.deepEqual(c.said, []);
  }));

for (const how of ['by itself', 'asked for'] as const)
  test(`S7: a week already put grows too big, its last days quiet: its pieces go in one pass and the old segment with them, ${how}`, () =>
    using({ start: Date.UTC(2026, 11, 16, 12), maxSegment: SMALL }, async (c) => {
      const week = '2026-12-08..2026-12-15';
      fifty(c, 'x', 9);
      await c.say(A, 'today');
      await c.pass(20 * MIN);
      assert.deepEqual(await c.live(), [week, '2026-12-16..now']);
      fifty(c, 'y', 11);
      await c.uploaded(A);
      if (how === 'asked for') {
        const r = await c.s.build({ upload: true });
        assert.ok('periods' in r && !r.gaveUp, JSON.stringify(r));
      } else await c.pass(70 * MIN);
      assert.deepEqual(await c.live(), ['2026-12-08..2026-12-10', '2026-12-10..2026-12-12', '2026-12-16..now']);
      for (const w of ['xword0', 'xword99', 'yword0', 'yword99']) assert.equal((await c.find(w)).length, 1, w);
      assert.deepEqual(c.said, []);
    }));

// Only these noted as too big, days of December.
function noted(c: Runner, big: [number, number][]): void {
  const db = new DatabaseSync(path.join(c.home, 'archive-search', 'index.db'), { timeout: 10_000 });
  db.exec('DELETE FROM seg_big');
  for (const days of big) db.prepare('INSERT INTO seg_big(t0, t1) VALUES (?, ?)').run(...(days.map((n) => Date.UTC(2026, 11, n)) as [number, number]));
  db.close();
}

test('S9: a build asked for, new text in four days live one by one and too big together: the two with it are joined at once, the two without left for the schedule', () =>
  using({ start: Date.UTC(2026, 11, 22, 12), maxSegment: SMALL }, async (c) => {
    noted(c, [[8, 10], [10, 12]]);
    fifty(c, 'x', 8);
    c.threads[A]!.add(Date.UTC(2026, 11, 9, 2), user('ninth'));
    fifty(c, 'y', 10);
    c.threads[A]!.add(Date.UTC(2026, 11, 11, 2), user('eleventh'));
    await c.say(A, 'today');
    await c.pass(20 * MIN);
    assert.equal((await c.live()).length, 5);
    noted(c, [[8, 15]]);
    await c.say(A, 'late', Date.UTC(2026, 11, 9, 3));
    const r = await c.s.build({ upload: true });
    assert.ok('periods' in r && !r.gaveUp, JSON.stringify(r));
    const at = ['2026-12-08..2026-12-10', '2026-12-10..2026-12-11', '2026-12-11..2026-12-12', TODAY];
    assert.deepEqual(await c.live(), at);
    assert.deepEqual(await c.find('late'), [at[0]]);
    for (const w of ['xword0', 'ninth', 'yword0', 'eleventh', 'today']) assert.equal((await c.find(w)).length, 1, w);
    await c.pass(20 * MIN);
    assert.deepEqual(await c.live(), [at[0], '2026-12-10..2026-12-12', TODAY]);
  }));

// Two weeks live as single days, to be joined; today up too.
async function inDays(c: Runner): Promise<void> {
  noted(c, [8, 10, 12, 15, 17, 19].map((n): [number, number] => [n, n + 2]));
  c.threads[A]!.add(Date.UTC(2026, 11, 9), user('out'));
  for (let n = 8; n < 22; n++) c.threads[A]!.add(Date.UTC(2026, 11, n, 5), user(`day${n}`));
  await c.uploaded(A);
  await c.say(B, 'today');
  await c.pass(20 * MIN);
  assert.ok((await c.live()).length >= 15);
  noted(c, [[8, 15], [15, 22]]);
  c.advance(16 * MIN);
}
// A thread's first message taken out (in inDays A's is `out`, on the 9th).
const cutOut = async (c: Runner, id = A) => {
  c.recs.set(id, { ...c.recs.get(id)!, rewinds: [{ from: 1, to: 1 }] });
  await c.s.range(id, { fromSeq: 2 });
  await c.uploaded(id);
};

for (const what of ['new text in today', 'something taken out of an older period'] as const)
  test(`S9: ${what}, its put with no answer once, and every join failing: it goes at the next chance, before any join`, () =>
    using({}, async (c) => {
      // In the other thread, so nothing of the weeks live as days is touched.
      c.threads[B]!.add(Date.UTC(2026, 10, 5), user('november'), user('stays'));
      await inDays(c);
      let once = true;
      let joins = 0;
      c.cs.hooks.ticket = (a) => {
        if (a.replaces.length > 1) return joins++, { throw: new Error('fetch failed') };
        return once ? { throw: new Error('fetch failed') } : undefined;
      };
      if (what === 'new text in today') await c.say(B, 'more');
      else {
        await cutOut(c, B);
        c.advance(3 * MIN);
      }
      assert.deepEqual(await c.pass(), []);
      assert.equal(tryOf(c, -1)?.fails, 1);
      once = false;
      assert.equal(joins, 0);
      const puts = await c.pass(11 * MIN, MIN);
      assert.ok(spanOf(puts).includes(what === 'new text in today' ? TODAY : NOV), spanOf(puts).join());
      assert.ok(joins <= 1, `${joins} joins tried`);
    }));

test("S9: something taken out of a week live as days while Convex answers nothing: the shared wait is cut short for it, as for one with a segment of its own", () =>
  using({}, async (c) => {
    await inDays(c);
    let down = true;
    c.cs.hooks.ticket = () => (down ? { throw: new Error('fetch failed') } : undefined);
    await c.say(B, 'more');
    await c.pass(80 * MIN, 4 * MIN);
    assert.equal(tryOf(c, -1)?.fails, 4);
    const built = c.builds();
    await cutOut(c);
    await c.pass(12 * MIN, 4 * MIN);
    assert.equal(c.builds() - built, 1);
    // Hours begun meanwhile, with nothing to put, say nothing of Convex: said to fail once.
    assert.equal(reasons(c, 'every period'), 1, c.said.join('\n'));
    // That try failing too counts from it, not on from those before it was taken out.
    assert.equal(tryOf(c, -1)?.fails, 1);
    down = false;
    await c.pass(12 * MIN, 2 * MIN);
    assert.deepEqual(await c.find('out'), []);
  }));

// Fails every put of a join, by what `how` does of one; the rest go as they are.
const joinsFail = (c: Runner, how: (n: number) => unknown = () => undefined) => {
  const at: number[] = [];
  c.cs.hooks.ticket = (a) => (a.replaces.length > 1 && how(at.push(c.now())) !== true ? { throw: new Error('fetch failed') } : undefined);
  return at;
};

test('S9: one blip on a join: noted as its own, and what is taken out a minute later goes as soon as ever', () =>
  using({}, async (c) => {
    c.threads[B]!.add(Date.UTC(2026, 10, 5), user('november'), user('stays'));
    await inDays(c);
    const at = joinsFail(c);
    assert.deepEqual(await c.pass(), []);
    assert.equal(at.length, 1);
    assert.equal(tryOf(c, -1), undefined, 'nothing waits for it');
    const t0 = Date.UTC(2026, 11, 19);
    const { fails, at: tried } = tryOf(c, t0)!;
    assert.equal(fails, 1);
    assert.ok(Math.abs(tried - at[0]!) < MIN);
    const s = await status(c);
    assert.equal(s.failing, undefined);
    assert.match(formatIndex(s, c.now()), /slower: 2026-12-19\.\.2026-12-22 \(failed, will try again: .*fetch failed.*\)$/m);
    c.advance(MIN);
    await cutOut(c, B);
    assert.equal(spanOf(await c.pass(3 * MIN, MIN))[0], NOV);
    assert.deepEqual(await c.find('november'), []);
    assert.equal(at.length, 1, 'the next join 15 minutes after it');
  }));

test('S9: something taken out of a week while a join of it fails, for the third time: 15 minutes, not an hour', () =>
  using({}, async (c) => {
    await inDays(c);
    const week = Date.UTC(2026, 11, 8);
    let cut = false;
    c.cs.hooks.ticket = async (a) => {
      if (a.replaces.length < 2) return undefined;
      if (cut && (c.s as unknown as { going: Period }).going.t0 === week) await cutOut(c);
      return { throw: new Error('fetch failed') };
    };
    await c.pass(8 * HOUR, 5 * MIN);
    const { fails } = tryOf(c, week)!;
    assert.ok(fails >= 3, `${fails}`);
    c.advance(6 * HOUR);
    cut = true;
    for (let i = 0; i < 60 && tryOf(c, week)!.fails !== 1; i++) await c.pass(5 * MIN);
    assert.equal(tryOf(c, week)!.fails, 1);
    cut = false;
    c.cs.hooks.ticket = undefined;
    assert.ok(spanOf(await c.pass(17 * MIN, MIN)).includes('2026-12-08..2026-12-12'));
    assert.deepEqual(await c.find('out'), []);
  }));

test('S9: joins failing while today is quiet, one each 15 minutes: new text goes at once', () =>
  using({}, async (c) => {
    await inDays(c);
    const at = joinsFail(c);
    assert.deepEqual((await c.pass(70 * MIN, MIN)).filter((p) => p.span !== TODAY), []);
    assert.ok(at.length >= 4, `${at.length}`);
    for (const [i, t] of at.slice(1).entries()) assert.ok(t - at[i]! >= 15 * MIN, `${(t - at[i]!) / MIN} minutes`);
    assert.equal(tryOf(c, -1), undefined);
    await c.say(B, 'more');
    assert.deepEqual(spanOf(await c.pass()), [TODAY]);
    assert.equal((await c.find('more')).length, 1);
  }));

test('S9: Convex answering nothing for half an hour, first noticed by a join: nothing but it is noted, and what is new once it answers goes at once', () =>
  using({}, async (c) => {
    await inDays(c);
    const { liveSegments } = c.cs.api;
    let down = false;
    c.cs.api.liveSegments = async () => {
      if (down) throw new Error('fetch failed');
      return liveSegments();
    };
    const at = joinsFail(c);
    // Its second loss, a put since the first, is noted as its own by the put itself.
    for (const more of ['once', 'twice']) {
      // To after a quarter past, so none of today closes meanwhile.
      await c.pass(24 * MIN, 2 * MIN);
      // Asked what it holds while it still answers: it isn't again for an hour.
      c.s.limitSet();
      await c.pass();
      c.advance(16 * MIN);
      const n = at.length;
      down = true;
      assert.deepEqual(await c.pass(30 * MIN, MIN), []);
      assert.ok(at.length > n, more);
      assert.equal(tryOf(c, -1), undefined, more);
      assert.equal(said(c).failing, undefined, more);
      down = false;
      await c.say(B, more);
      assert.deepEqual(spanOf(await c.pass()), [TODAY], more);
    }
  }));

test('S9: a join built, its files gone before its put: one failure, its own, and nothing else is said to fail', () =>
  using({}, async (c) => {
    await inDays(c);
    const { index } = c.inner;
    const call = index.call;
    index.call = async (ask, ms) => {
      const r = await call(ask, ms);
      if ((ask as { kind: string }).kind === 'buildEnd') fs.rmSync(path.join(c.home, 'archive-search', 'put'), { recursive: true });
      return r as never;
    };
    assert.deepEqual(await c.pass(), []);
    assert.equal(said(c).failing, undefined);
    assert.equal(tryOf(c, -1), undefined);
    const db = new DatabaseSync(path.join(c.home, 'archive-search', 'index.db'), { readOnly: true });
    const row = db.prepare('SELECT fails, was FROM seg_tries WHERE t0 = ?').get(Date.UTC(2026, 11, 19));
    db.close();
    assert.deepEqual({ ...row }, { fails: 1, was: null });
  }));

for (const how of ['no more uploads', 'refused altogether'] as const)
  test(`S9: a join failing for what would fail any (${how}): its own too, once; what matters finds the same out for itself`, () =>
    using({}, async (c) => {
      await inDays(c);
      c.cs.hooks.ticket = () => refusal(how === 'no more uploads' ? 'rateLimited' : 'forbidden');
      assert.deepEqual(await c.pass(), []);
      assert.equal(tryOf(c, -1), undefined);
      assert.equal(tryOf(c, Date.UTC(2026, 11, 19))?.fails, 1);
      await c.say(B, 'more');
      assert.deepEqual(await c.pass(), []);
      assert.equal(tryOf(c, -1)?.fails, 1);
    }));

test('S9: a join gets one try at its put, where anything else gets six; one that failed, or has no room, is said in tb status as in the index', () =>
  using({}, async (c) => {
    await inDays(c);
    let tickets = 0;
    c.cs.hooks.ticket = (a) => (tickets++, a.replaces.length > 1 ? { throw: new Error('fetch failed') } : undefined);
    assert.deepEqual(await c.pass(), []);
    assert.equal(tickets, 1);
    // An answer now, but one that's its own trouble.
    c.advance(16 * MIN);
    c.cs.hooks.ticket = undefined;
    c.cs.hooks.put = () => ({ answer: { refused: 'front', message: 'no' } });
    await c.pass();
    const s = await status(c);
    // The newest was the one with no answer, so the next went first.
    const name = '2026-12-15..2026-12-19';
    assert.deepEqual(s.progress!.behind, []);
    assert.deepEqual(s.progress!.joins!.map((b) => [span(b), b.why]), [[name, 'failed']]);
    assert.match(formatIndex(s, c.now()), /^    in the index, but in smaller pieces, which makes searches a little slower: 2026-12-15\.\.2026-12-19 \(failed, will try again: .*front.*\)$/m);
    const noRoom = { ...s, progress: { ...s.progress!, joins: s.progress!.joins!.map((b) => ({ ...b, why: 'room' as const })) } };
    assert.match(formatIndex(noRoom, c.now()), /slower: 2026-12-15\.\.2026-12-19 \(no room\)$/m);
    // Tried again in 15 minutes, one or the other first.
    c.cs.hooks.put = undefined;
    await c.pass(32 * MIN, 4 * MIN);
    assert.ok((await c.live()).includes(name));
    tickets = 0;
    c.cs.hooks.ticket = () => (tickets++, { throw: new Error('fetch failed') });
    await c.say(B, 'more');
    await c.pass();
    assert.equal(tickets, 6);
  }));

test('S9: weeks live as single days, from before: joined one each 15 minutes, newest first, today going on as ever, nothing unfindable at any step; one too big together goes as two and two; then nothing more is built', () =>
  using({ start: Date.UTC(2026, 11, 22, 12), maxSegment: SMALL }, async (c) => {
    const d = (n: number) => Date.UTC(2026, 11, n);
    const big = (...of: [number, number][]) => noted(c, of);
    // Each day by itself, as every week too big was laid out before.
    big(...[1, 3, 5, 8, 10, 12, 15, 17, 19].map((n): [number, number] => [n, n + 2]));
    const words: string[] = [];
    for (let n = 1; n < 22; n++) {
      if (n === 1 || n === 3) fifty(c, n === 1 ? 'x' : 'y', n);
      c.threads[A]!.add(d(n) + HOUR, user(`day${n}`));
      words.push(`day${n}`);
    }
    await c.say(A, 'today');
    words.push('xword0', 'yword99', 'today');
    await c.pass(20 * MIN);
    assert.equal((await c.live()).length, 22);
    big([1, 8], [8, 15], [15, 22]);
    await c.restart();
    const from = c.puts.length;
    const built = c.builds();
    const todays: Put[] = [];
    for (let m = 0; m < 180; m++) {
      if (m % 5 === 0) await c.say(A, `more${m}`);
      const n = c.puts.length;
      await c.pass(MIN, MIN);
      if (m === 50) await c.restart();
      for (const p of c.puts.slice(n)) if (p.span === TODAY) todays.push(p);
      if (c.puts.length > n) for (const w of words) assert.equal((await c.find(w)).length, 1, `${w} in minute ${m}`);
      assert.deepEqual((await status(c)).progress?.behind ?? [], [], `minute ${m}`);
    }
    const joins = c.puts.slice(from).filter((p) => p.span !== TODAY);
    const want = ['2026-12-19..2026-12-22', '2026-12-15..2026-12-19', '2026-12-12..2026-12-15', '2026-12-08..2026-12-12', '2026-12-05..2026-12-08', '2026-12-03..2026-12-05', '2026-12-01..2026-12-03'];
    assert.deepEqual(spanOf(joins), want);
    // The sixth waits 15 minutes for the try before it, too.
    assert.ok(minutesApart(joins).every((x, i) => (i === 4 ? x >= 30 && x <= 34 : x >= 15 && x <= 17)), minutesApart(joins).join());
    const open = todays.filter((p) => p.exact.endsWith('..now'));
    assert.ok(open.length >= 11 && minutesApart(open).every((m) => m <= 17), minutesApart(open).join());
    assert.deepEqual(await c.live(), [...want.reverse(), TODAY]);
    // Four days found too big together, once.
    assert.equal(c.builds() - built, joins.length + 1 + todays.length);
    const after = c.builds();
    await c.pass(8 * HOUR, HOUR);
    assert.ok(c.builds() - after <= 3, 'its hours, then the block of them');
    assert.deepEqual(await c.live(), [...want, TODAY]);
    assert.deepEqual(c.said, []);
  }));

// ---- today in parts, end to end (S9)

// As each put is made, every word Convex had is still there.
const allThere = (c: Runner, had: string[]) => {
  const hook = c.cs.hooks.put!;
  c.cs.hooks.put = async (a, n) => {
    for (const w of had) assert.ok((await c.find(w)).length, `${w} as ${span(a.span)} goes`);
    return hook(a, n);
  };
};

test('S9: said all along over an hour, a block and midnight, a restart at each: each part is put once as it closes, all of it findable at every step, and the pieces go as they join', () =>
  using({ start: Date.UTC(2026, 11, 22, 4, 50) }, async (c) => {
    const had: string[] = [];
    let said: string[] = [];
    allThere(c, had);
    const talk = async (minutes: number, restarts: number[]) => {
      const from = c.puts.length;
      for (let m = 0; m < minutes; m += 5) {
        const w = `w${c.now()}x`;
        await c.say(m % 2 ? A : B, w);
        said.push(w);
        await c.pass(5 * MIN);
        const there = await Promise.all(said.map(async (x) => (await c.find(x)).length > 0));
        had.push(...said.filter((_, i) => there[i]));
        said = said.filter((_, i) => !there[i]);
        assert.ok(said.length <= 3, 'none waits more than 15 minutes');
        if (restarts.includes(m)) await c.restart();
      }
      return c.puts.slice(from).filter((p) => !p.exact.endsWith('..now')).map((p) => p.exact);
    };
    // To 07:20: 04:00, 05:00 and 06:00 over, and the six hours at 06:15.
    const closed = await talk(150, [25, 85]);
    assert.deepEqual(closed, ['2026-12-22T04:00..2026-12-22T05:00', '2026-12-22..2026-12-22T06:00', '2026-12-22T06:00..2026-12-22T07:00']);
    assert.deepEqual(await c.exactly(), ['2026-12-22..2026-12-22T06:00', '2026-12-22T06:00..2026-12-22T07:00', '2026-12-22T07:00..now']);
    // To midnight: the day as one, after what is newer.
    c.advance(Date.UTC(2026, 11, 22, 23, 50) - c.now());
    const over = await talk(40, [20]);
    assert.deepEqual(over.filter((x) => x === '2026-12-22..2026-12-23'), ['2026-12-22..2026-12-23']);
    assert.equal(over.at(-1), '2026-12-22..2026-12-23');
    assert.deepEqual(await c.exactly(), ['2026-12-22..2026-12-23', '2026-12-23..now']);
    await c.pass(10 * MIN);
    for (const w of [...had, ...said]) assert.equal((await c.find(w)).length, 1, w);
    assert.deepEqual(c.said, []);
  }));

test("S9: moving over from a day live as one segment, or waking after hours: the open hour first, then each part back to the first, which takes the day's old segment out; all at once, nothing unfindable, each built once", () =>
  using({}, async (c) => {
    // As a runner from before leaves it: all of today in one, open-ended, from midnight.
    await c.say(A, 'midnight');
    await c.pass();
    assert.deepEqual(await c.exactly(), [TODAY]);
    const had = ['midnight'];
    for (const h of [1, 2, 7, 8]) {
      c.advance(Date.UTC(2026, 11, 22, h, 30) - c.now());
      await c.say(A, `hour${h}`);
      had.push(`hour${h}`);
    }
    allThere(c, ['midnight']);
    const from = c.puts.length;
    await c.pass();
    assert.deepEqual(c.puts.slice(from).map((p) => [p.exact, p.replaced]), [['2026-12-22T08:00..now', 0], ['2026-12-22T07:00..2026-12-22T08:00', 0], ['2026-12-22..2026-12-22T06:00', 1]]);
    for (const w of had) assert.equal((await c.find(w)).length, 1, w);
    const built = c.builds();
    await c.pass(30 * MIN);
    assert.equal(c.builds(), built);
  }));

test("S9: today from an older runner, dirty as a whole: its hours to come are clean once the open one is put, those with no text are built once, and none is said to wait", () =>
  using({ start: Date.UTC(2026, 11, 22, 9, 30) }, async (c) => {
    await c.say(A, 'early', Date.UTC(2026, 11, 22, 6, 5));
    await c.say(A, 'today');
    await c.s.close();
    const db = new DatabaseSync(path.join(c.home, 'archive-search', 'index.db'), { timeout: 10_000 });
    db.exec("DELETE FROM dirt_hour; DELETE FROM seg_tries; DELETE FROM dirt; UPDATE meta SET value = '9' WHERE key = 'dseq'");
    db.prepare("INSERT INTO dirt(day, dseq, kind, since, at) VALUES (?, 9, 'grew', ?, ?)").run(Date.UTC(2026, 11, 22) / DAY, c.now() - 8 * HOUR, c.now());
    const dirty = () => (db.prepare('SELECT count(*) AS n FROM dirt_hour').get() as { n: number }).n;
    try {
      await c.restart();
      assert.equal(dirty(), 24);
      // Convex says what it holds, but takes nothing yet.
      c.cs.hooks.ticket = () => refusal('rateLimited');
      await c.pass();
      assert.deepEqual((await status(c)).progress!.behind.map(span), ['2026-12-22T06:00..2026-12-22T07:00']);
      c.cs.hooks.ticket = undefined;
      const from = c.builds();
      await c.pass(11 * MIN);
      assert.deepEqual(c.puts.map((p) => p.exact), ['2026-12-22T09:00..now', '2026-12-22T06:00..2026-12-22T07:00']);
      assert.equal(c.builds() - from, 5, 'the open hour, 08:00, 07:00, 06:00, and the six before');
      assert.equal(dirty(), 0);
      const built = c.builds();
      // Its hour over at 10:15, after the one begun; 11:00 has nothing to do.
      await c.pass(2 * HOUR);
      assert.equal(c.builds() - built, 2);
      assert.deepEqual((await status(c)).progress!.behind, []);
    } finally {
      db.close();
    }
  }));

test("S9: an hour whose only text is taken out in an outage: said to be behind until it goes, with nothing left to put; Convex taking it ends the wait of all the rest", () =>
  using({ start: Date.UTC(2026, 11, 22, 9, 30) }, async (c) => {
    await c.say(B, 'early', Date.UTC(2026, 11, 22, 7, 5));
    await c.say(A, 'today');
    await c.pass();
    assert.deepEqual(await c.find('early'), [TODAY]);
    c.advance(11 * MIN);
    c.cs.hooks.ticket = c.cs.hooks.put = noAnswer;
    await c.say(A, 'more');
    for (let i = 0; i < 100 && (tryOf(c, -1)?.fails ?? 0) < 4; i++) await c.pass(MIN, MIN);
    c.advance(5 * MIN);
    await cutOut(c, B);
    await c.pass();
    const down = await status(c);
    assert.ok(down.progress!.behind.map(span).includes('2026-12-22T07:00..2026-12-22T08:00'));
    assert.match(down.failing!, /fetch failed/);
    assert.equal(down.wait, 'failed');
    c.cs.hooks.ticket = c.cs.hooks.put = undefined;
    const took = await gone(c, 'early');
    assert.ok(took <= 6, `${took}`);
    // Nothing of it to upload, but Convex answered: the rest goes with it, and nothing's said to fail.
    assert.equal((await c.find('more')).length, 1);
    assert.equal(tryOf(c, -1), undefined);
    const { progress, failing, wait } = await status(c);
    assert.deepEqual([progress!.behind, failing, wait], [[], undefined, undefined]);
  }));

test('S9: today, when it was last uploaded: by whichever part has the newest of it, its hour over too', () =>
  using({}, async (c) => {
    await c.say(A, 'today');
    await c.pass();
    c.advance(70 * MIN);
    const from = c.now();
    await c.pass();
    assert.deepEqual(await c.exactly(), ['2026-12-22..2026-12-22T01:00']);
    const { built } = (await status(c)).progress!;
    assert.ok(typeof built === 'number' && built >= from, String(built));
    // An older part put again says nothing of the newest.
    await c.say(A, 'now');
    await c.pass();
    const newest = (await status(c)).progress!.built as number;
    c.advance(20 * MIN);
    await c.say(A, 'late', Date.UTC(2026, 11, 22, 0, 30));
    c.advance(16 * MIN);
    assert.deepEqual((await c.pass()).map((p) => p.exact), ['2026-12-22..2026-12-22T01:00']);
    assert.equal((await status(c)).progress!.built, newest);
  }));

test("S9: today, when it was last uploaded: known when the open hour's only text is taken out, or its hour ends with newer text not yet in Convex; kept for no more than what's live", () =>
  using({ start: clockAt(9, 20) }, async (c) => {
    await c.say(A, 'first', clockAt(8, 30));
    const seq = await word(c, B, 'now');
    await c.pass();
    const built = async () => {
      const { built } = (await status(c)).progress!;
      assert.ok(typeof built === 'number', String(built));
      return built;
    };
    const before = await built();
    c.advance(12 * MIN);
    await takeOut(c, B, seq);
    await gone(c, 'now');
    assert.deepEqual(await c.exactly(), ['2026-12-22T08:00..2026-12-22T09:00']);
    assert.ok((await built()) - before < MIN, 'when that hour was built');
    // Said at 10:12, still on this Mac only at 10:15.
    await c.say(A, 'last');
    await c.pass();
    c.advance(clockAt(10, 12) - c.now());
    c.threads[A]!.add(c.now(), user('later'));
    await c.s.range(A, { fromSeq: c.threads[A]!.seq });
    c.advance(4 * MIN);
    const from = c.now();
    await c.pass();
    assert.deepEqual((await c.exactly()).slice(1), ['2026-12-22T09:00..2026-12-22T10:00']);
    assert.ok((await built()) >= from);
    const db = new DatabaseSync(path.join(c.home, 'archive-search', 'index.db'), { readOnly: true });
    const kept = JSON.parse((db.prepare("SELECT value FROM meta WHERE key = 'builtAt'").get() as { value: string }).value) as object;
    db.close();
    assert.deepEqual(Object.keys(kept).sort(), (await c.cs.live()).segments.map((x) => x.id).sort());
  }));

test("S9: a part refused as the day moves over from one segment: said to be uploaded before if that one was built after it began, by when it was put if that isn't known", () => {
  const q = quiet(AFTER);
  const [six, open] = [at(q, SIX), at(q, OPEN)];
  const old: LiveSegment = { id: 'old', t0: dayStart(AFTER), t1: null, bytes: MIB };
  q.live.segments = [...q.live.segments.filter((x) => x.t0 < old.t0), old, { id: 'open', t0: open.t0, t1: null }];
  Object.assign(six, { covered: false, last: { at: AFTER, fails: 1, dseq: 0 } });
  const got = (built: Record<string, number>) => progressOf(q.periods, q, AFTER, built).behind.find((b) => b.t0 === six.t0)!.put;
  assert.equal(got({ old: six.t0 + MIN }), true);
  assert.equal(got({ old: six.t0 }), undefined);
  assert.equal(got({}), true);
  old.at = six.t0;
  assert.equal(got({}), undefined);
  assert.equal(got({ old: six.t0 + MIN }), true);
  // An end is where it ends, whenever it was built.
  Object.assign(old, { t1: six.t0 });
  assert.equal(got({ old: AFTER }), undefined);
});

test('S9: tb status, today not put yet but yesterday\'s open segment built since midnight: it has some of today, by when it was built', () => {
  const q = quiet(AFTER);
  const open = dayStart(AFTER);
  const old: LiveSegment = { id: 'old', t0: open - HOUR, t1: null, bytes: MIB };
  q.live.segments = [...q.live.segments.filter((x) => x.t0 < old.t0), old];
  const built = (at?: number) => progressOf(q.periods, q, AFTER, at === undefined ? {} : { old: at }).built;
  assert.equal(built(open + 5 * MIN), open + 5 * MIN);
  assert.equal(built(open), undefined);
  assert.equal(built(), undefined);
  old.at = open + MIN;
  assert.equal(built(), true);
  Object.assign(old, { t1: open });
  assert.equal(built(open + 5 * MIN), undefined);
});

test('S9: a build asked for, of a block too big with an hour too big in it: the hour before, which that one holds back, is said to wait on it by its name', () =>
  using({ start: Date.UTC(2026, 11, 22, 11), maxSegment: SMALL }, async (c) => {
    c.threads[A]!.add(Date.UTC(2026, 11, 22, 0, 10), user('first'));
    fifty(c, 'x', 22);
    await c.uploaded(A);
    await c.pass();
    fifty(c, 'y', 22);
    c.threads[A]!.add(Date.UTC(2026, 11, 22, 0, 20), user('second'));
    await c.uploaded(A);
    const r = await c.s.build({ upload: true });
    assert.ok('periods' in r, JSON.stringify(r));
    assert.deepEqual(r.gaveUp!.map((g) => [span(g), g.tooBig]), [['2026-12-22T01:00..2026-12-22T02:00', true], ['2026-12-22..2026-12-22T01:00', undefined]]);
    assert.match(r.gaveUp![1]!.why, /it waits on a newer period, 2026-12-22T01:00\.\.2026-12-22T02:00$/);
    for (const w of ['first', 'xword0']) assert.deepEqual(await c.find(w), [TODAY]);
  }));

test('S7: an hour too big for a segment, in a block that was put: each built once, the hour named, the block left as it was put until something is taken out of it', () =>
  using({ start: Date.UTC(2026, 11, 22, 11), maxSegment: SMALL }, async (c) => {
    fifty(c, 'x', 22);
    await c.uploaded(A);
    await c.pass();
    assert.deepEqual(await c.exactly(), ['2026-12-22..2026-12-22T06:00']);
    c.advance(HOUR);
    fifty(c, 'y', 22);
    await c.uploaded(A);
    const built = c.builds();
    assert.deepEqual(await c.pass(3 * HOUR), []);
    // It and its hours after the first two, those only to see there's nothing in them: the last first, as each needs those after it.
    assert.equal(c.builds() - built, 6);
    assert.equal(c.said.length, 1);
    assert.match(c.said[0]!, /an hour too big for one index segment.*2026-12-22T01:00\.\.2026-12-22T02:00/);
    // What was kept of the block's last put stands for its first hour's segment still.
    const { fails, needs, put: last } = tryOf(c, Date.UTC(2026, 11, 22))!;
    assert.ok(fails === 0 && needs! < SMALL && last! < c.now() - 3 * HOUR, JSON.stringify([fails, needs]));
    await c.say(A, 'more', Date.UTC(2026, 11, 22, 1, 55));
    await c.pass(3 * HOUR);
    assert.equal(c.builds() - built, 6);
    assert.deepEqual(await c.find('xword0'), [TODAY]);
    await cutFirst(c, 60);
    assert.deepEqual(spanOf(await c.pass(15 * MIN)), [TODAY]);
    for (const w of ['yword0', 'more']) assert.deepEqual(await c.find(w), [TODAY]);
    assert.deepEqual(await c.find('xword0'), []);
  }));

// ---- something taken out of today, held to the time a whole day in one segment took (S7's rules)

// A word said in `id` at `ts` and uploaded; the event it's in.
async function word(c: Runner, id: string, w: string, ts = c.now()): Promise<number> {
  await c.say(id, w, ts);
  return c.threads[id]!.seq - 1;
}
// The index has its thread's cuts as they are, whether or not its file can be read.
function tookOut(c: Runner, id: string): boolean {
  const d = new DatabaseSync(path.join(c.home, 'archive-search', 'index.db'), { timeout: 10_000 });
  const { cuts } = d.prepare('SELECT cuts FROM threads WHERE id = ?').get(id) as { cuts: string | null };
  d.close();
  const sorted = (x: { from: number }[]) => JSON.stringify(x.sort((a, b) => a.from - b.from));
  return sorted(JSON.parse(cuts || '[]')) === sorted(cutsNow(c, id));
}
async function takeOut(c: Runner, id: string, seq: number): Promise<void> {
  cutTo(c, id, seq, seq);
  await c.s.range(id, { fromSeq: seq + 1 });
  await c.uploaded(id);
}
// Minutes till no live segment has it.
async function gone(c: Runner, w: string, most = 130): Promise<number> {
  for (let m = 0; m <= most; m++) {
    await c.pass(0);
    if (!(await c.find(w)).length) return m;
    c.advance(MIN);
  }
  return Infinity;
}
// What's kept of each part put since `from` made as big as `mib` says (their real words are a few).
function sized(c: Runner, mib: (p: Period) => number): void {
  const db = new DatabaseSync(path.join(c.home, 'archive-search', 'index.db'), { timeout: 10_000 });
  try {
    for (const r of db.prepare('SELECT t0, t1 FROM seg_tries WHERE t0 >= ? AND needs > 0 AND needs < 1000000 AND fails = 0').all(dayStart(c.now())) as { t0: number; t1: number | null }[]) db.prepare('UPDATE seg_tries SET needs = ? WHERE t0 = ?').run(Math.round(mib(r) * MIB), r.t0);
  } finally {
    db.close();
  }
}
const clockAt = (h: number, m = 0) => Date.UTC(2026, 11, 22, h, m);

test('S9: something taken out of a part of 20 MiB a minute after it was put: gone 15 minutes after that put, as from a whole day; the next within the hour waits for its pace', () =>
  using({ start: clockAt(12, 10) }, async (c) => {
    const first = await word(c, A, 'secretone', clockAt(7));
    const second = await word(c, A, 'secrettwo', clockAt(8));
    await c.say(A, 'stays', clockAt(9));
    c.advance(6 * MIN);
    await c.pass();
    assert.deepEqual(await c.exactly(), ['2026-12-22T06:00..2026-12-22T12:00']);
    sized(c, () => 20);
    c.advance(MIN);
    await takeOut(c, A, first);
    const took = await gone(c, 'secretone');
    assert.ok(took >= 13 && took <= 15, `${took}`);
    sized(c, () => 20);
    c.advance(MIN);
    await takeOut(c, A, second);
    const next = await gone(c, 'secrettwo');
    assert.ok(next >= 55 && next <= 60, `${next}`);
    assert.equal((await c.find('stays')).length, 1);
  }));

const noAnswer = () => ({ throw: new Error('fetch failed') });
for (const how of ['no answer', 'no more uploads this hour', 'no answer, asleep over the end of six hours', 'no answer, the runner started again in it', 'no answer to anything, just after its first put'] as const)
  test(`S9: an outage begun as an hour ends (${how}), its text still in Convex as the open hour's: something taken out of it as Convex answers again is gone in 10 minutes`, () => {
    const asleep = how.endsWith('six hours');
    return using({ start: asleep ? clockAt(12, 25) : clockAt(4, 25) }, async (c) => {
      const seq = await word(c, A, 'secretone');
      await c.say(A, 'stays');
      if (how.includes('anything')) c.cs.hooks.upload = () => ((c.cs.hooks.live = noAnswer), undefined);
      await c.pass();
      assert.equal((await c.find('secretone')).length, 1);
      c.cs.hooks.ticket = how.startsWith('no more') ? () => refusal('rateLimited') : noAnswer;
      const wait = () => tryOf(c, -1)?.fails ?? 0;
      c.advance((asleep ? clockAt(19, 20) : clockAt(5, 15)) - c.now());
      for (let i = 0; i < 260 && wait() < 5; i++) await c.pass(MIN, MIN);
      assert.equal(wait(), 5);
      if (how.includes('started again')) await c.restart();
      c.cs.hooks.ticket = c.cs.hooks.live = undefined;
      await takeOut(c, A, seq);
      const took = await gone(c, 'secretone');
      assert.ok(took <= 11, `${took}`);
      assert.equal((await c.find('stays')).length, 1);
    });
  });

test('S9: something taken out in an outage of what no live segment ever had: the wait goes on as long as it would', () =>
  using({ start: clockAt(4, 25) }, async (c) => {
    const seq = await word(c, A, 'secretone');
    await c.say(A, 'stays');
    c.cs.hooks.ticket = noAnswer;
    const wait = () => tryOf(c, -1)?.fails ?? 0;
    for (let i = 0; i < 260 && wait() < 5; i++) await c.pass(MIN, MIN);
    c.cs.hooks.ticket = undefined;
    await takeOut(c, A, seq);
    assert.deepEqual(await c.pass(55 * MIN, 5 * MIN), []);
    await c.pass(10 * MIN, 5 * MIN);
    assert.equal((await c.find('stays')).length, 1);
  }));

test("S9: a drop in the newer hour, noted after the last look: the closed hour's too once the newer one is put, by when it was and which, never over a later one of its own; gone with the old segment", () => {
  const o = openIndex();
  const [H, next] = [
    { t0: clockAt(0), t1: clockAt(1) },
    { t0: clockAt(1), t1: null },
  ];
  o.clock.now = clockAt(1, 30);
  new Thread(o.threadsDir, A).add(clockAt(0, 30), user('one'));
  o.catchUp(A);
  const db = o.index.db;
  const hour = (h: number) => clockAt(h) / HOUR;
  const drop = (h: number, dseq: number, at: number) => db.prepare("INSERT OR REPLACE INTO dirt_hour(hour, dseq, kind, dropped, since, at, drop_at) VALUES (?, ?, 'drop', ?, ?, ?, ?)").run(hour(h), dseq, dseq, at, at, at);
  const day = () => (db.prepare('SELECT max(dropped) AS n FROM dirt WHERE day = ?').get(clockAt(0) / DAY) as { n: number | null }).n;
  const old = { id: 'old', ...next, t0: H.t0 };
  const live = [old, { id: 'new', ...next, buildSeq: 1 }];
  db.exec('DELETE FROM dirt_hour');
  drop(1, 7, clockAt(1, 20));
  o.index.buildDone([{ ...next, bytes: 1 }], 7, { buildSeq: 1, at: clockAt(1, 29) }, { live });
  assert.equal(o.state(span(next), live).dirt, undefined);
  assert.deepEqual(o.state(span(H), live).dirt, { since: clockAt(1, 20), at: clockAt(1, 20), drop: { since: clockAt(1, 20), seq: 7 } });
  // One of its own since, and an earlier one again.
  drop(0, 9, clockAt(1, 25));
  drop(1, 8, clockAt(1, 24));
  o.index.dropsReach(live);
  assert.deepEqual(o.state(span(H), live).dirt!.drop, { since: clockAt(1, 25), seq: 9 });
  // Only what the old one reaches into, and nothing once it's gone.
  o.index.buildDone([{ ...H, bytes: 1 }], 9, { buildSeq: 2, at: o.clock.now }, { live: [{ id: 'closed', ...H, buildSeq: 2 }, live[1]!] });
  o.index.dropsReach([{ ...H }, next]);
  assert.equal(o.state(span(H), live).dirt, undefined);
  assert.equal(o.state(span(next), live).dirt!.drop!.seq, 8);
  drop(1, 10, clockAt(1, 26));
  o.index.dropsReach(live);
  assert.equal(day(), 10, "an older runner's days have it too");
  o.index.close();
});

test("S9: a drop in an hour begun after an old open segment was built isn't its, but one of text it was built with, stamped ahead, is", () => {
  const o = openIndex();
  const [H, next] = [
    { t0: clockAt(0), t1: clockAt(1) },
    { t0: clockAt(1), t1: null },
  ];
  o.clock.now = clockAt(0, 50);
  const t = new Thread(o.threadsDir, A);
  t.add(clockAt(0, 30), user('one'));
  t.add(clockAt(2, 5), user('ahead'));
  o.catchUp(A);
  const db = o.index.db;
  // Taken out as its put went up: it's in what was put all the same.
  o.index.catchUp(A, [{ from: 2, to: 2 }]);
  const old = { id: 'old', t0: H.t0, t1: null, buildSeq: 1 };
  db.exec('DELETE FROM dirt_hour');
  o.index.buildDone([{ t0: H.t0, t1: null, bytes: 1 }], 1, { buildSeq: 1, at: clockAt(0, 50), last: clockAt(2, 5) }, { live: [old] });
  o.clock.now = clockAt(3, 30);
  const live = [old, { id: 'new', t0: next.t0, t1: null, buildSeq: 2 }];
  const drop = (h: number, dseq: number) => db.prepare("INSERT OR REPLACE INTO dirt_hour(hour, dseq, kind, dropped, since, at, drop_at) VALUES (?, ?, 'drop', ?, 1, 1, 1)").run(clockAt(h) / HOUR, dseq, dseq);
  const reached = () => (db.prepare('SELECT dropped FROM dirt_hour WHERE hour = ?').get(clockAt(0) / HOUR) as { dropped: number } | undefined)?.dropped;
  drop(3, 7);
  o.index.dropsReach(live);
  assert.equal(reached(), undefined);
  drop(2, 8);
  o.index.dropsReach(live);
  assert.equal(reached(), 8);
  // Another put keeps what was known of it, and forgets it with it.
  db.exec('DELETE FROM dirt_hour');
  o.index.buildDone([{ t0: clockAt(3), t1: null, bytes: 1 }], 9, { buildSeq: 3, at: clockAt(3, 30) }, { live: [old, { id: 'tail', t0: clockAt(3), t1: null, buildSeq: 3 }] });
  drop(2, 10);
  o.index.dropsReach(live);
  assert.equal(reached(), 10);
  // When it was built not known: all since may be its.
  db.exec("DELETE FROM dirt_hour; DELETE FROM meta WHERE key IN ('builtAt', 'heldTo')");
  drop(3, 11);
  o.index.dropsReach(live);
  assert.equal(reached(), 11);
  o.index.close();
});

test('S9: a put after a list cut short forgets nothing of the live segments that were not in it', () => {
  const o = openIndex();
  const [first, today] = [{ id: 'first', t0: Date.UTC(2026, 9, 1), t1: Date.UTC(2026, 10, 1) }, { id: 'today', t0: clockAt(0), t1: null }];
  o.index.buildDone([{ t0: today.t0, t1: null, bytes: 1 }], 1, { buildSeq: 1, at: clockAt(0, 50), last: clockAt(2, 5) }, { live: [first, { ...today, buildSeq: 1 }] });
  const kept = () => [o.index.builtAt(), JSON.parse((o.index.db.prepare("SELECT value FROM meta WHERE key = 'heldTo'").get() as { value: string }).value)];
  o.index.buildDone([{ t0: first.t0, t1: first.t1, bytes: 1 }], 2, { buildSeq: 2, at: clockAt(1) }, { live: [{ ...first, buildSeq: 2 }], more: true });
  assert.deepEqual(kept(), [{ first: clockAt(1), today: clockAt(0, 50) }, { today: clockAt(2, 5) }]);
  // All of them listed, and it isn't there: gone.
  o.index.buildDone([{ t0: first.t0, t1: first.t1, bytes: 1 }], 3, { buildSeq: 3, at: clockAt(2) }, { live: [{ ...first, buildSeq: 3 }] });
  assert.deepEqual(kept(), [{ first: clockAt(2) }, {}]);
  o.index.close();
});

test('S9: text stamped ahead that is taken out as its put goes up: what was put is known to have it', () =>
  using({ start: clockAt(0, 50) }, async (c) => {
    await c.say(B, 'stays');
    const seq = await word(c, A, 'secretone', clockAt(2, 30));
    c.cs.hooks.upload = async () => {
      c.cs.hooks.upload = undefined;
      await takeOut(c, A, seq);
      return undefined;
    };
    await c.pass();
    assert.deepEqual(await c.find('secretone'), [TODAY]);
    const db = new DatabaseSync(path.join(c.home, 'archive-search', 'index.db'), { timeout: 10_000 });
    const held = JSON.parse((db.prepare("SELECT value FROM meta WHERE key = 'heldTo'").get() as { value: string }).value) as Record<string, number>;
    db.close();
    assert.deepEqual(Object.values(held), [clockAt(2, 30)]);
    // The hour it starts in, over by now, isn't left waiting: gone in 15 minutes.
    c.advance(clockAt(1, 16) - c.now());
    const took = await gone(c, 'secretone');
    assert.ok(took <= 16, `${took}`);
  }));

for (const first of ['an hour', 'the whole day, from the version before', 'an hour, and once more after it,'] as const)
  test(`S9: ${first} refused time after time as its newer text goes up, the old open segment still live with some of that: what is taken out of it is gone in 15 minutes`, () =>
    using({ start: first.startsWith('an hour') ? clockAt(1, 2) : clockAt(0, 20) }, async (c) => {
      if (first.startsWith('an hour')) await c.say(A, 'stays', clockAt(0, 30));
      let seq = await word(c, A, 'secretone');
      let old = '';
      // The first part of the day, as it's closed, is refused.
      c.cs.hooks.ticket = (a) => (a.replaces.includes(old) ? refusal('tooMany') : undefined);
      if (first.startsWith('an hour')) {
        assert.deepEqual((await c.pass()).map((p) => p.exact), ['2026-12-22..now']);
      } else {
        // As that version leaves it: all to now in one, from midnight.
        await c.pass();
        c.advance(clockAt(1, 10) - c.now());
        await c.say(A, 'stays');
        seq = await word(c, A, 'secrettwo');
        c.cs.hooks.ticket = undefined;
        await c.pass();
        c.cs.hooks.ticket = (a) => (a.replaces.includes(old) ? refusal('tooMany') : undefined);
      }
      const w = first.startsWith('an hour') ? 'secretone' : 'secrettwo';
      assert.deepEqual(await c.exactly(), ['2026-12-22..now']);
      old = (await c.cs.live()).segments[0]!.id;
      const after = first.includes('once more');
      for (let i = 0; i < 40 && (tryOf(c, clockAt(0))?.fails ?? 0) < (after ? 3 : 4); i++) {
        if (i % 3 === 0) await c.say(B, `more${i}`);
        await c.pass(5 * MIN);
      }
      assert.equal(tryOf(c, clockAt(0))!.fails, after ? 3 : 4);
      assert.equal((await c.find(w)).length, 2, 'in the old one and its own');
      if (after) {
        // Its try comes before the newer hour's put, so what's taken out has to be known as its own by then.
        c.advance(tryOf(c, clockAt(0))!.at + 59 * MIN - c.now());
        await takeOut(c, A, seq);
        await c.pass(3 * MIN, MIN);
        assert.equal(tryOf(c, clockAt(0))!.fails, 1, 'counted from there');
      }
      c.cs.hooks.ticket = undefined;
      if (!after) await takeOut(c, A, seq);
      const took = await gone(c, w);
      assert.ok(took <= 16, `${took}`);
      assert.equal((await c.find('stays')).length, 1);
    }));

// A day at random, over ends of hours and of six, asleep, started again, with
// Convex not answering, taking no more uploads, or refusing all but the open
// hour, in parts up to 28 MiB, a thread's read stopped part way and its file
// not to be read for a while: each word taken out is gone as soon as the
// longest of the waits that may hold it (each run beside the others), by
// what is seen from outside, never by what the runner keeps of its tries. And
// one taken out while a period is being built is in nothing put from it.
//
// And every word once live and not taken out is still live after every step,
// but for what's after a cut in the same thread (it's sent again) and a
// thread whose folder can't be read (left out whole), till each is back; and
// at the end every one is. `more`: also messages held back as they're posted
// (some just before a snapshot), a folder that can't be read for a while,
// text stamped ahead, and puts Convex took whose answer is lost.
async function atRandom(seed: number, more = false): Promise<number[]> {
  let x = seed * 2654435761;
  const rnd = () => ((x = (Math.imul(x ^ (x >>> 15), 2246822519) + 0x9e3779b9) | 0), ((x ^ (x >>> 13)) >>> 0) / 2 ** 32);
  const pick = <T>(xs: readonly T[]) => xs[Math.floor(rnd() * xs.length)]!;
  const perHour = pick([1, 4.6, 20]);
  const out: number[] = [];
  const log: string[] = [];
  await using({ start: clockAt(0, 20) + Math.floor(rnd() * 13) * HOUR }, async (c) => {
    type Word = { id: string; w: string; seq: number; ts: number };
    const said: Word[] = [];
    const say = (t: Word) => `${t.w} (${t.id === A ? 'A' : 'B'} ${t.seq}, ${new Date(t.ts).toISOString().slice(11, 16)})`;
    // All said and not taken out, those live at the last look, and what each segment has.
    const words = new Map<string, Word>();
    const there = new Set<string>();
    // How many messages were held back: never in any segment.
    let backs = 0;
    const has = new Map<string, Map<string, boolean>>();
    const lookFor = async () => {
      const { segments } = await c.cs.live();
      for (const id of has.keys()) if (!segments.some((s) => s.id === id)) has.delete(id);
      const found = new Set<string>();
      for (const s of segments) {
        const known = has.get(s.id) ?? new Map<string, boolean>();
        has.set(s.id, known);
        const lacks = [...words.keys(), ...Array.from({ length: backs }, (_, k) => `held${k}back`)].filter((w) => !known.has(w));
        if (lacks.length) {
          const reader = await c.reader(s.id);
          for (const w of lacks) known.set(w, Boolean(await reader.lookup(w)));
        }
        for (const [w, yes] of known) if (yes) found.add(w);
      }
      assert.deepEqual([...found].filter((w) => w.startsWith('held')), [], `seed ${seed}: held back, and put\n${log.join('\n')}`);
      return found;
    };
    // Said, or gone from Convex with a cut (the stretch it's in, and all after
    // it in its thread): not to be found till it's sent (again), then from the
    // first put of its part after that, which must have it. So for each: what
    // Convex had of it when it went, then how many puts there were as it was sent.
    const again = new Map<string, object | undefined>();
    const due = new Map<string, number>();
    const checked = new Set<string>();
    const rowOf = (t: Word) => c.be.rows.find((r) => r.threadId === t.id && r.fromSeq <= t.seq && t.seq <= r.toSeq);
    const lost = (w: string) => (there.delete(w), due.delete(w), again.set(w, again.has(w) ? again.get(w) : rowOf(words.get(w)!)));
    const cutAt = (id: string, seq: number) => {
      // From the start of the stretch it's in.
      const from = Math.min(seq, ...c.be.rows.filter((r) => r.threadId === id && r.fromSeq <= seq && seq <= r.toSeq).map((r) => r.fromSeq));
      for (const [w, t] of words) if (t.id === id && t.seq >= from) lost(w);
    };
    const gone = (w: string) => (words.delete(w), there.delete(w), again.delete(w), due.delete(w));
    // One held, as the runner's tick tries it again.
    const tried = (id: string) => ((c.s as unknown as { mark: (id: string) => void }).mark(id), flushed(c));
    const sent = async (id: string) => {
      // Nothing said yet: nothing to upload.
      if (!c.threads[id]!.seq) return;
      await c.uploaded(id);
      const mine = [...again].filter(([w]) => words.get(w)?.id === id);
      const has = ([w, was]: (typeof mine)[number]) => ((row) => row && row !== was)(rowOf(words.get(w)!));
      await until(async () => mine.every(has) || (await c.s.uploadNow(), false), 'sent again');
      for (const [w] of mine) (again.delete(w), due.set(w, c.puts.length));
    };
    // Convex's revision for each stretch it holds, by where the stretch starts: a search trusts no segment built before it.
    const revs = new Map<string, number>();
    const add = c.be.addText.bind(c.be);
    c.be.addText = async (a) => {
      const r = await add(a);
      if ('rev' in r && 'ok' in r) revs.set(`${a.threadId} ${a.fromSeq}`, r.rev!);
      return r;
    };
    // Every word said is found by the rules a search in Convex goes by, or covered by what the proof says may be missing.
    const proven = async (now = false) => {
      const s = c.s as unknown as { lookAtIndex: () => Promise<void>; indexState?: IndexState };
      await s.lookAtIndex();
      const proof = s.indexState?.proof;
      if (!proof) return;
      const { segments } = await c.cs.live();
      for (const [w, t] of words) {
        const row = c.be.rows.find((r) => r.threadId === t.id && r.fromSeq <= t.seq && t.seq <= r.toSeq);
        const rev = row && revs.get(`${t.id} ${row.fromSeq}`);
        if (rev !== undefined && segments.some((s) => has.get(s.id)?.get(w) && (s.builtRev ?? -1) >= rev)) continue;
        const covered: boolean = t.ts >= proof.to || proof.gaps.some((g) => t.ts >= g.from && t.ts < g.to) || proof.threads.some((x) => x.id === t.id && t.ts >= x.from);
        assert.ok(covered && !now, `seed ${seed}: ${say(t)} may be missing, and isn't said: ${JSON.stringify(proof)}\n${log.join('\n')}`);
      }
      return proof;
    };
    // Until when A's or B's folder can't be read.
    let shut: { id: string; until: number } | undefined;
    const taken: { w: string; ts: number; at: number }[] = [];
    let down: { how: string; from: number; until: number } | undefined;
    // What Convex last wouldn't take, and since when it does again; when this Mac was last asleep.
    let last = { how: '', until: 0 };
    let woke = 0;
    // Puts sooner after the one before, of the same part, than its size allows: once an hour, for something taken out.
    const ahead: { t0: number; at: number }[] = [];
    const mib = (p: { t0: number; t1: number | null }, at: number) => Math.min(28, perHour * Math.max(0.1, ((p.t1 ?? at) - p.t0) / HOUR));
    let talk = 0.3;
    // A's file not to be read, part way through it, until then.
    let away = 0;
    c.cs.hooks.ticket = () => (down?.how === 'no answer' ? noAnswer() : down?.how === 'no more' ? refusal('rateLimited') : down?.how === 'refused' && (c.s as unknown as { going: Period }).going.t1 !== null ? refusal('tooMany') : undefined);
    const mark = (what: string) => log.push(`${new Date(c.now()).toISOString().slice(11, 16)} ${what}`);
    const { file } = c.threads[A]!;
    const mend = () => {
      if (!away) return;
      fs.rmdirSync(file);
      fs.renameSync(`${file}.was`, file);
      away = 0;
      mark('A read again');
    };
    // One taken out as a build has begun, or is about to end.
    let during: { t: Word; when: string; had: Set<string> } | undefined;
    // Nothing more goes wrong.
    let over = false;
    // How many tries in a row something was cut at.
    let inRow = 0;
    const hook = () => {
      const { index } = c.inner;
      const call = index.call;
      index.call = async (ask, ms) => {
        const { kind } = ask as { kind: string };
        const answer = kind === 'buildRun' && during?.when === 'built' ? await call<never>(ask, ms) : undefined;
        if (during && (kind === during.when || answer) && !taken.some((t) => t.w === during!.t.w)) {
          const { t } = during;
          during.had = new Set((await c.cs.live()).segments.map((s) => s.id));
          cutTo(c, t.id, t.seq, t.seq);
          heard(c, t.id);
          gone(t.w);
          cutAt(t.id, t.seq);
          taken.push({ w: t.w, ts: t.ts, at: c.now() });
          inRow++;
          mark(`out ${say(t)}, at ${during.when}`);
        }
        return answer ?? call(ask, ms);
      };
      if (!more) return;
      // One held back just before a snapshot, its thread not yet read that far.
      const s = c.s as unknown as { sweepForBuild: () => Promise<void> };
      const sweep = s.sweepForBuild.bind(c.s);
      s.sweepForBuild = async () => {
        await sweep();
        // A build is tried three times over: one at each would put it off as a failure does, a quarter of an hour.
        if (!over && rnd() < 0.15 && inRow < 2) (heldBack(), inRow++);
        else inRow = 0;
      };
      const real = c.known.now.folderRead.bind(c.known.now);
      c.known.now.folderRead = (cwd) => !(shut && cwd === `/tmp/${shut.id}`) && real(cwd);
    };
    const heldBack = () => {
      const id = away || shut?.id === A ? B : pick([A, B]);
      if (shut?.id === id) return;
      const t = c.threads[id]!;
      t.add(c.now(), user(`held${backs++}back`));
      cutTo(c, id, t.seq, t.seq);
      heard(c, id);
      mark(`held${backs - 1}back of ${id === A ? 'A' : 'B'} ${t.seq}`);
    };
    if (more) {
      for (const id of [A, B]) c.recs.set(id, { ...c.recs.get(id)!, cwd: `/tmp/${id}` });
      const put = c.cs.hooks.put!;
      c.cs.hooks.put = async (a, n) => {
        const r = await put(a, n);
        if (over || rnd() >= 0.05) return r;
        mark('its answer lost');
        return { lose: true };
      };
    }
    hook();
    let count = 0;
    for (let i = 0, end = c.now() + 6 * HOUR; c.now() < end || taken.length; i++) {
      // More likely when it's hardest: just after a put, or as Convex answers again.
      let likely = 0.03;
      let refused = Infinity;
      if (down && c.now() >= down.until) {
        mark('up');
        likely = 0.7;
        if (down.how === 'refused') refused = down.from;
        last = { how: down.how, until: c.now() };
        down = undefined;
      }
      if (shut && c.now() >= Math.min(shut.until, end)) {
        const { id } = shut;
        shut = undefined;
        mark(`${id === A ? 'A' : 'B'} can be read`);
        await tried(id);
        await sent(id);
        // What was put without it meanwhile is put with it.
        for (const [w, t] of words) if (t.id === id && !there.has(w)) due.set(w, c.puts.length);
      }
      if (away && c.now() >= Math.min(away, end)) {
        mend();
        await sent(A);
      }
      if (c.puts.at(-1) && c.now() - c.puts.at(-1)!.at < 4 * MIN) likely = 0.15;
      if (rnd() < 0.03) talk = pick([0, 0, 0.3]);
      if (c.now() < end) {
        if (rnd() < talk || i < 3) {
          const id = away || shut?.id === A ? B : shut ? A : pick([A, B]);
          const w = `w${i}x`;
          const ts = more && rnd() < 0.1 ? c.now() + Math.floor(rnd() * 3 * HOUR) : rnd() < 0.2 ? Math.max(dayStart(c.now()), c.now() - Math.floor(rnd() * 5 * HOUR)) : c.now();
          const t = { id, w, seq: await word(c, id, w, ts), ts };
          said.push(t);
          count++;
          words.set(w, t);
          due.set(w, c.puts.length);
        }
        if (said.length && rnd() < likely) {
          // After refusals, the first from just after an hour began: the segment of the hour before, still open, has it too.
          const t = said.find((x) => x.ts > refused && x.ts % HOUR < 15 * MIN) ?? pick(said);
          said.splice(said.indexOf(t), 1);
          if (t.id !== shut?.id && (await c.find(t.w)).length) {
            gone(t.w);
            cutAt(t.id, t.seq);
            if (away && t.id === A) {
              cutTo(c, A, t.seq, t.seq);
              // The worker may be at rest, or its folder's secrets read again first: seconds of real time, hours by this clock.
              await until(async () => (heard(c, A), await flushed(c), tookOut(c, A)), 'the cut in the index');
            } else {
              await takeOut(c, t.id, t.seq);
              await sent(t.id);
            }
            taken.push({ w: t.w, ts: t.ts, at: c.now() });
            mark(`out ${say(t)}`);
            // At times its first try is the one that fails.
            if (!down && rnd() < 0.3) {
              down = { how: pick(['no answer', 'no more']), from: c.now(), until: c.now() + (12 + rnd() * 15) * MIN };
              mark(down.how);
            }
          }
        } else if (said.length && rnd() < 0.1) {
          const t = pick(said);
          if (t.id !== shut?.id && (await c.find(t.w)).length) during = { t, when: pick(['buildStart', 'buildRun', 'built']), had: new Set() };
        }
        if (!down && rnd() < 0.03) {
          const how = pick(['no answer', 'no more', 'refused']);
          down = { how, from: c.now(), until: c.now() + (how === 'refused' ? 80 + rnd() * 100 : 10 + rnd() * 140) * MIN };
          if (how === 'refused') talk = 0.3;
          mark(how);
        }
        if (more && rnd() < 0.05) heldBack();
        if (more && !shut && !away && rnd() < 0.02) {
          shut = { id: pick([A, B]), until: c.now() + (5 + rnd() * 100) * MIN };
          mark(`${shut.id === A ? 'A' : 'B'} can't be read`);
        }
        if (!shut && !away && said.some((t) => t.id === A) && rnd() < 0.015) {
          // Something short first: a worker started again reads a thread's file from its start before it goes on.
          await c.say(A, 'before it');
          c.slowly(true);
          c.threads[A]!.add(c.now(), ...Array.from({ length: 1500 }, (_, k) => user(`${'long words here '.repeat(40)}n${k}`)));
          await c.inner.index.call({ kind: 'update', threads: [{ id: A, cuts: cutsNow(c, A) }] }, 10_000);
          await until(async () => !(await wholeNow(c, A)), 'part read');
          fs.renameSync(file, `${file}.was`);
          fs.mkdirSync(file);
          c.slowly(false);
          await until(async () => (await c.inner.index.call<{ failed: number }>({ kind: 'status' }, 60_000)).failed === 1, 'not to be read');
          away = c.now() + (20 + rnd() * 150) * MIN;
          mark('A part read, and no more of it');
        }
        if (rnd() < 0.01) {
          // At times an older runner had it between, which moves an hour's touch and not what its segment lacks (gap_hour), or cleared and touched it.
          await c.restart((db) => (i % 2 ? undefined : db.exec(i % 4 ? 'DELETE FROM gap_hour' : 'UPDATE gap_hour SET dseq = dseq - 1, lo = 9e15')));
          hook();
          mark('started again');
        }
      } else mend();
      const n = c.puts.length;
      await c.pass();
      for (const [k, p] of c.puts.entries()) {
        if (k < n) continue;
        mark(`put ${p.exact.replaceAll('2026-12-22', '')}`);
        const was = c.puts.slice(0, k).findLast((q) => q.exact === p.exact && q.at < p.at);
        if (was && p.at - was.at < Math.min(HOUR, 3 * MIN * mib(p, was.at) + 2 * MIN)) ahead.push({ t0: p.t0, at: p.at });
      }
      if (during) {
        const { t, had } = during;
        if (taken.some((x) => x.w === t.w)) {
          assert.deepEqual((await c.holders(t.w)).filter((s) => !had.has(s.id)).map(span), [], `seed ${seed}: ${t.w} put after it was taken out\n${log.join('\n')}`);
          said.splice(said.indexOf(t), 1);
          if (!(away && t.id === A) && t.id !== shut?.id) await sent(t.id);
        }
        during = undefined;
      }
      const live = await lookFor();
      const mayLack = (w: string) => words.get(w)!.id === shut?.id;
      const putSince = (from: number, w: string) => c.puts.some((p, k) => k >= from && words.get(w)!.ts >= p.t0 && words.get(w)!.ts < (p.t1 ?? Infinity));
      for (const [w, from] of due) {
        if (mayLack(w) || !putSince(from, w)) continue;
        due.delete(w);
        there.add(w);
        checked.add(w);
      }
      for (const w of there) {
        // Put without its thread: one an older segment of another part still has is there only till that goes.
        if (mayLack(w) && (!live.has(w) || putSince(n, w))) there.delete(w);
        else if (!live.has(w)) assert.fail(`seed ${seed}: ${say(words.get(w)!)} not to be found\n${log.join('\n')}`);
      }
      await proven();
      // Said where it can't be read yet: this computer's search tells of that thread, and so does the proof.
      if (shut && i % 3 === 0) {
        const { id } = shut;
        const w = `shut${i}x`;
        c.threads[id]!.add(c.now(), user(w));
        heard(c, id);
        words.set(w, { id, w, seq: c.threads[id]!.seq, ts: c.now() });
        await proven();
      }
      // A tool still going, more said meanwhile, and its end: what it gives out goes in before what came after it.
      if (more && !shut && !away && c.now() < end && rnd() < 0.15) {
        const id = pick([A, B]);
        const w = `open${i}x`;
        const th = c.threads[id]!;
        const ts = Math.max(dayStart(c.now()), c.now() - Math.floor(rnd() * 5 * HOUR));
        const seen = async () => (await c.s.range(id, { fromSeq: th.seq }), await proven());
        th.add(ts, { type: 'tool.call', itemId: w, turnId: 't', name: 'Bash', input: { command: w } });
        words.set(w, { id, w, seq: th.seq, ts });
        await seen();
        if (rnd() < 0.7) {
          th.add(c.now(), { type: 'user.message', text: 'meanwhile', images: [] });
          await seen();
        }
        th.add(c.now(), { type: 'tool.result', itemId: w, turnId: 't', text: 'done', truncated: false, isError: false }, turnEnd);
        await seen();
        mark(`a tool in ${id === A ? 'A' : 'B'} ${words.get(w)!.seq}`);
        heard(c, id);
        await sent(id);
        due.set(w, c.puts.length);
      }
      // This computer's own search too, of the last few said and one other.
      for (const [w, t] of [...[...words].slice(-2), ...[...words].slice(i % (words.size || 1)).slice(0, 1)]) {
        const answer = await c.s.search('another', { query: w, mode: 'exact' });
        assert.ok(answer.startsWith('Events holding') || new RegExp(`indexed \\([^)]*${t.id.slice(0, 8)}`).test(answer), `seed ${seed}: ${say(t)} not found by search_threads, and not said\n${log.join('\n')}`);
      }
      sized(c, (p) => mib(p, c.now()));
      const layout = plan(c.now());
      for (const t of [...taken]) {
        const holds = await c.holders(t.w);
        if (!holds.length) {
          mark(`gone ${t.w}`);
          out.push((c.now() - t.at) / MIN);
          taken.splice(taken.indexOf(t), 1);
          continue;
        }
        // Only a put of the period one starts in takes it out: refused, unless that's the open hour.
        const parts = holds.map((s) => periodOf(layout, s.t0));
        const inOne = (ts: number) => parts.some((p) => ts >= p.t0 && ts < (p.t1 ?? Infinity));
        const closed = parts.some((p) => p.t1 !== null);
        const stops = (how: string) => how && (how !== 'refused' || closed);
        if (down && stops(down.how)) continue;
        const by = Math.max(
          // Quiet, 10 minutes at most, from when it was taken out or this Mac woke.
          Math.max(t.at, woke) + 10 * MIN,
          // 15 minutes after a put of its part.
          ...c.puts.filter((p) => inOne(p.t0)).map((p) => p.at + 15 * MIN),
          // The second out of a part within the hour waits for the hour.
          ...ahead.filter((p) => inOne(p.t0)).map((p) => p.at + HOUR),
          // After failures, as long again as they had gone on since it was taken out.
          stops(last.how) ? last.until + (last.how === 'refused' ? 15 * MIN + Math.max(0, last.until - t.at) : Math.min(HOUR, 10 * MIN + Math.max(0, last.until - t.at))) : 0,
        );
        assert.ok(c.now() <= by + 4 * MIN, `seed ${seed}, ${perHour} MiB an hour: ${t.w} still there\n${log.join('\n')}`);
      }
      const asleep = rnd() < 0.01;
      c.advance((asleep ? 10 + Math.floor(rnd() * 90) : 2) * MIN);
      if (asleep) (mark('awake'), (woke = c.now()));
    }
    // All over: whatever was said is there in the end, and nothing held back ever was.
    mend();
    shut = down = undefined;
    for (const id of [A, B]) {
      await tried(id);
      await sent(id);
    }
    await c.pass(8 * HOUR, 10 * MIN);
    const live = await lookFor();
    assert.deepEqual([...words.values()].filter((t) => !live.has(t.w)).map(say), [], `seed ${seed}: not to be found in the end\n${log.join('\n')}`);
    // Said, and had to be there from a put on: not passed for want of words.
    assert.ok(checked.size >= 3, `seed ${seed}: ${checked.size} of ${count} words looked for`);
    // Nothing's short of anything, and the proof says so, once what went wrong last was tried again.
    over = true;
    await c.pass(2 * HOUR, 10 * MIN);
    await lookFor();
    const proof = await proven(true);
    assert.deepEqual([proof?.threads, proof?.gaps, proof && proof.at - proof.to], [[], [], 0]);
  });
  return out;
}

// Those that found each of what the review did, before it was fixed; `SEEDS=1,2,3` for others.
for (const seed of process.env.SEEDS?.split(',').map(Number) ?? [17, 33, 45, 100])
  test(`S9: what is taken out of today, and what isn't, at random (${seed})`, async () => void (await atRandom(seed)));
for (const seed of process.env.MORE?.split(',').map(Number) ?? [1, 2, 3])
  test(`S9: the same, with messages held back, folders not to be read, text stamped ahead and answers lost (${seed})`, async () => void (await atRandom(seed, true)));

for (const what of ['the experiment', 'sync', 'an older backend (the archive)', 'an older backend (its segments)', 'a runner key', 'a handover'] as const) {
  test(`S7: off by ${what}: no build and no call; on again, it goes on; switched off mid-put, it stops there`, async () => {
    let handing: string | undefined;
    await using({ handingOver: () => handing }, async (c) => {
      const flip = (off: boolean) => {
        if (what === 'the experiment') c.sw.on = !off;
        if (what === 'sync') c.sw.sync = !off;
        if (what === 'an older backend (the archive)') c.sw.tooOld = off;
        if (what === 'an older backend (its segments)') c.sw.segments = !off;
        if (what === 'a runner key') c.sw.owner = !off;
        if (what === 'a handover') handing = off ? 'handing over' : undefined;
      };
      c.threads[A]!.add(Date.UTC(2026, 10, 5), user('november'));
      await c.say(A, 'today');
      c.advance(20 * MIN);
      flip(true);
      const asked = c.kinds.length;
      await c.pass(2 * HOUR);
      assert.deepEqual(c.cs.calls, []);
      assert.deepEqual(c.kinds.slice(asked), [], 'nor the index asked');
      assert.deepEqual(c.said, []);
      flip(false);
      // Off again as today's part goes up: no putSegment, no other period.
      c.cs.hooks.upload = () => (flip(true), undefined);
      await c.pass();
      assert.deepEqual(c.puts, []);
      assert.deepEqual(c.cs.calls, ['liveSegments', 'usage', 'indexUploadUrl', 'upload']);
      flip(false);
      c.cs.hooks.upload = undefined;
      await c.pass(15 * MIN);
      assert.deepEqual(spanOf(c.puts).sort(), [NOV, TODAY], 'being stopped is no failure');
      assert.deepEqual(c.said, []);
    });
  });
}

// Threads an older runner still finishes (S7b). `recs` is their records on
// disk: what that runner changes there is heard only where a test says so.
const cutTo = (c: Runner, id: string, from: number, to: number) => c.recs.set(id, { ...c.recs.get(id)!, rewinds: [...(c.recs.get(id)!.rewinds ?? []), { from, to }] });
const heard = (c: Runner, id: string) => c.s.notify({ method: 'thread.updated', params: { thread: { id } } });
// What the index was told of (every posted change is in before a call's answer).
const flushed = (c: Runner) => (c.s as unknown as { flush: () => Promise<void> }).flush();
// With ticks of its own: whatever pass one began is over and nothing more is
// due. scheduleNow alone returns at once while a tick's pass is on, and the
// clock moved during that one (a slow computer's) makes more hours due.
const rested = async (c: Runner) => {
  const s = c.s as unknown as { scheduled?: Promise<unknown> };
  for (;;) {
    while (s.scheduled) await s.scheduled;
    const built = c.builds();
    await c.s.scheduleNow();
    if (!s.scheduled && c.builds() === built) return;
  }
};

test('S7b: a thread an older runner keeps for hours holds nothing up: the others go up, and its own text as it is sent; the drain ending mid-put changes nothing', async () => {
  let kept = [B];
  await using({ kept: () => kept }, async (c) => {
    c.threads[A]!.add(Date.UTC(2026, 10, 5), user('november'));
    await c.say(B, 'longrun');
    await c.say(A, 'today');
    assert.deepEqual(spanOf(await c.pass(15 * MIN)).sort(), [NOV, TODAY]);
    assert.equal(c.builds(), 2, 'none asked twice for having it to read, its cuts as they were');
    for (let i = 0; i < 4; i++) {
      await c.say(A, `other${i}`);
      if (i === 2) await c.say(B, 'longmore');
      assert.deepEqual(spanOf(await c.pass(20 * MIN)), [TODAY], `other${i}`);
      for (const w of [`other${i}`, 'longrun', ...(i >= 2 ? ['longmore'] : [])]) assert.deepEqual(await c.find(w), [TODAY], w);
    }
    // `tb archive build --upload` too, and taken in while its put goes up.
    await c.say(A, 'last');
    c.cs.hooks.upload = () => ((kept = []), undefined);
    const r = await c.s.build({ upload: true });
    assert.ok('periods' in r && r.periods.length === 1 && !r.gaveUp, JSON.stringify(r));
    c.cs.hooks.upload = undefined;
    for (const w of ['last', 'longrun', 'longmore']) assert.deepEqual(await c.find(w), [TODAY], w);
    // The hours of it over.
    await c.pass(80 * MIN);
    const built = c.builds();
    assert.deepEqual(await c.pass(2 * HOUR), []);
    assert.equal(c.builds(), built);
    assert.deepEqual(c.said, []);
  });
});

test('S7b: idle, a kept thread is looked at each minute and nothing is built again', async () => {
  let looks = 0;
  await using({ kept: () => (looks++, [B]), tickMs: 20 }, async (c) => {
    await c.say(B, 'longrun');
    await until(() => c.puts.length === 1, 'put');
    await rested(c);
    const built = c.builds();
    for (let i = 0; i < 6; i++) {
      c.advance(HOUR / 2);
      const from = looks;
      await until(() => looks >= from + 5, 'five ticks');
      await flushed(c);
      await rested(c);
    }
    // Its hour over, once, after the one begun, which has nothing.
    assert.equal(c.builds(), built + 2);
    assert.deepEqual(c.puts.length, 2);
    assert.deepEqual(await c.find('longrun'), [TODAY]);
  });
});

test("S7b: what's taken out of a kept thread: not in a segment built after it, though its runner never said so; taken out as one is put, or as it's taken in, the period is built again without it", async () => {
  let kept = [B];
  await using({ kept: () => kept }, async (c) => {
    await c.say(A, 'today');
    await c.say(B, 'goneone');
    const one = c.threads[B]!.seq;
    await c.say(B, 'gonetwo');
    const two = c.threads[B]!.seq;
    await c.say(B, 'gonethree');
    const three = c.threads[B]!.seq;
    await c.say(B, 'stays');
    // On disk only, nothing heard.
    cutTo(c, B, 1, one);
    assert.deepEqual(spanOf(await c.pass()), [TODAY]);
    assert.deepEqual(await c.find('today'), [TODAY]);
    assert.deepEqual(await c.find('goneone'), []);
    await c.uploaded(B);
    // While the next goes up: that one has it, the one after doesn't.
    c.cs.hooks.upload = () => {
      if (c.recs.get(B)!.rewinds!.length === 1) cutTo(c, B, one + 1, two);
      return undefined;
    };
    assert.deepEqual(spanOf(await c.pass(15 * MIN)), [TODAY]);
    assert.deepEqual([await c.find('gonetwo'), await c.find('stays')], [[TODAY], [TODAY]]);
    c.cs.hooks.upload = undefined;
    heard(c, B);
    await flushed(c);
    await c.uploaded(B);
    assert.deepEqual(spanOf(await c.pass(20 * MIN)), [TODAY]);
    assert.deepEqual([await c.find('gonetwo'), await c.find('gonethree'), await c.find('stays')], [[], [TODAY], [TODAY]]);
    // Its runner's last cut, heard of only as this one takes it in.
    cutTo(c, B, two + 1, three);
    kept = [];
    heard(c, B);
    await flushed(c);
    await c.uploaded(B);
    assert.deepEqual(spanOf(await c.pass(20 * MIN)), [TODAY]);
    assert.deepEqual([await c.find('gonethree'), await c.find('stays')], [[], [TODAY]]);
    // The hours of it over.
    await c.pass(80 * MIN);
    const built = c.builds();
    assert.deepEqual(await c.pass(2 * HOUR), []);
    assert.equal(c.builds(), built);
  });
});

test('S7b: the older runner itself puts nothing from the moment it gives the index up, a put under way included', async () =>
  using({ kept: () => [] }, async (c) => {
    await c.say(A, 'today');
    let gave: Promise<void> | undefined;
    let settle!: () => void;
    const settled = new Promise<void>((res) => (settle = res));
    c.cs.hooks.upload = () => {
      // Its worker still up, with something posted to it before.
      const call = c.inner.index.call;
      c.inner.index.call = async (ask, ms) => ((ask as { kind: string }).kind === 'status' && (await settled), call(ask, ms));
      gave ??= c.s.stopWriting();
      return undefined;
    };
    await c.pass();
    assert.equal(c.inner.index.ready, true);
    settle();
    await gave;
    assert.deepEqual(c.puts, []);
    assert.deepEqual(c.cs.calls, ['liveSegments', 'usage', 'indexUploadUrl', 'upload']);
    assert.deepEqual(await c.pass(2 * HOUR), []);
    await assert.rejects(c.s.build({ upload: true }), /isn't running here/);
    assert.deepEqual(c.said, []);
  }));

// The real Peers between the older runner (a made-up connection) and the index, as main.ts wires them.
test('S7b: a withhold, new text and a delete on the older runner reach the index as it says them, no look at every thread needed', async () => {
  let peers: Peers | undefined;
  await using({ kept: () => (peers ? keptThreadIds(peers, () => false) : []) }, async (c) => {
    writeDrainInfo(c.home, { pid: 424301, port: 1, version: 'old', since: new Date().toISOString(), threads: [B] });
    let says: (method: string, params: unknown) => void = () => {};
    const row = { id: B, title: 'kept', status: 'running', lastActivityAt: '' };
    const client = {
      call: async (method: string) => (method === 'drain.hello' ? { threads: [B] } : method === 'threads.list' ? { threads: [row] } : {}),
      onNotification: (fn: typeof says) => ((says = fn), () => {}),
      waitClosed: () => new Promise<never>(() => {}),
      close: () => {},
    };
    peers = new Peers({ home: c.home, token: 't', log: nullLogger, alive: () => true, identified: () => true, runner: { adopt: () => undefined, publish: (n) => c.s.notify(n), waitedOnDeleted: () => {} }, sweep: async () => {}, connect: async () => client as unknown as PeerClient });
    try {
      await peers.connectAll();
      peers.startAdopting();
      const text = async () => JSON.stringify(await c.inner.index.call({ kind: 'range', threadId: B, fromSeq: 1, toSeq: c.threads[B]!.seq, maxChars: 10_000 }, 10_000));
      const dirty = async () => (await c.inner.index.call<Period[]>({ kind: 'buildPlan' }, 10_000)).map(span);
      await c.say(B, 'heldword');
      await c.say(B, 'stays');
      assert.deepEqual(spanOf(await c.pass()), [TODAY]);
      assert.deepEqual([await dirty(), (await text()).includes('heldword')], [[], true]);
      // Its record saved, then said (Runner.flush).
      c.recs.set(B, { ...c.recs.get(B)!, withheldSeqs: [1] });
      says('thread.updated', { thread: row });
      await until(async () => !(await text()).includes('heldword'), 'the withhold');
      assert.deepEqual([await dirty(), (await text()).includes('stays')], [[TODAY], true]);
      c.threads[B]!.add(c.now(), user('laterword'));
      says('thread.event', { threadId: B, event: { seq: c.threads[B]!.seq, type: 'user.message' } });
      await until(async () => (await text()).includes('laterword'), 'the new text');
      c.recs.delete(B);
      says('thread.deleted', { threadId: B });
      await until(async () => !(await text()).includes('stays'), 'the delete');
      assert.equal(c.builds(), 1, 'nor a build, which looks too');
    } finally {
      peers.close();
    }
  });
});

test("S7b: a kept thread deleted on its runner, unheard of as that runner went: not in the segment built next, nor in the one it was in", () =>
  using({ kept: () => [B] }, async (c) => {
    c.threads[B]!.add(Date.UTC(2026, 10, 5), user('november'));
    await c.say(B, 'longrun');
    await c.say(A, 'today');
    assert.deepEqual(spanOf(await c.pass()), [TODAY]);
    c.recs.delete(B);
    fs.rmSync(path.join(c.home, 'threads', B), { recursive: true });
    c.advance(20 * MIN);
    // November is the first built since; today, dirty by it, next.
    await c.pass(30 * MIN);
    assert.deepEqual([await c.find('november'), await c.find('longrun'), await c.find('today')], [[], [], [TODAY]]);
  }));

const readSeq = (c: Runner, id: string) => c.inner.index.call<object>({ kind: 'range', threadId: id, fromSeq: 1, toSeq: 1_000, maxChars: 10_000 }, 10_000).then((r) => JSON.stringify(r));
const reconcile = (c: Runner) => (c.s as unknown as { reconcile: () => Promise<void> }).reconcile();
const FIRST = Date.UTC(2026, 10, 5);

for (const how of ['a build', 'a look at every thread'] as const)
  test(`S7b: a kept thread whose record can't be read for a moment, as ${how} comes: held, not taken for deleted, and all of it findable after`, () =>
    using({ kept: () => [B], disk: true }, async (c) => {
      c.threads[B]!.add(FIRST, user('november'), user('gonenov'));
      record(c.home, B, { rewinds: [{ from: 2, to: 2 }] });
      await c.say(B, 'longrun');
      await c.pass(15 * MIN);
      assert.deepEqual([await c.find('november'), await c.find('gonenov'), await c.find('longrun')], [[NOV], [], [TODAY]]);
      // Something else to build: today, with it left out for now.
      await c.say(A, 'other');
      c.advance(20 * MIN);
      fs.writeFileSync(path.join(c.home, 'threads', B, 'thread.json'), '{"id":');
      if (how === 'a build') {
        assert.deepEqual(spanOf(await c.pass()), [TODAY]);
        // What's been taken out of it can't be known.
        assert.deepEqual([await c.find('longrun'), await c.find('other')], [[], [TODAY]]);
      } else await reconcile(c);
      // Still in the index, with the cut it had.
      const text = await readSeq(c, B);
      assert.deepEqual([text.includes('november'), text.includes('gonenov'), text.includes('longrun')], [true, false, true]);
      record(c.home, B, { rewinds: [{ from: 2, to: 2 }] });
      // The minute's look (the tick, an hour here).
      (c.s as unknown as { keptMarked: () => void }).keptMarked();
      await flushed(c);
      await c.s.uploadNow();
      await c.pass(3 * HOUR);
      assert.deepEqual([await c.find('november'), await c.find('gonenov'), await c.find('longrun'), await c.find('other')], [[NOV], [], [TODAY], [TODAY]]);
      assert.equal((await readSeq(c, B)).includes('gonenov'), false);
      const built = c.builds();
      assert.deepEqual(await c.pass(8 * HOUR, 15 * MIN), []);
      assert.equal(c.builds(), built, 'all settled');
    }));

// What happens in the last wait before a build is told what's held.
for (const during of ['a tick', 'a tick, then its record readable again with more cut', 'its record becoming unreadable'] as const)
  test(`S7b: a kept thread whose record can't be read as a build starts, ${during} in one of its waits: left out of the segment`, () =>
    using({ kept: () => [B], disk: true, ...(during.startsWith('a tick') ? { tickMs: 20 } : {}) }, async (c) => {
      c.sw.segments = false;
      await c.say(B, 'longrun');
      await c.say(A, 'other');
      const s = c.s as unknown as { sweepForBuild: () => Promise<void>; keptMarked: () => void };
      const file = path.join(c.home, 'threads', B, 'thread.json');
      if (during.startsWith('a tick')) fs.writeFileSync(file, '{"id":');
      const [sweep, marked] = [s.sweepForBuild.bind(c.s), s.keptMarked.bind(c.s)];
      let looks = 0;
      s.keptMarked = () => (looks++, marked());
      s.sweepForBuild = async () => {
        await sweep();
        if (during.startsWith('a tick')) {
          const from = looks;
          await until(() => looks > from, 'a tick');
          if (during !== 'a tick') record(c.home, B, { rewinds: [{ from: 1, to: 2 }] });
        } else fs.writeFileSync(file, '{"id":');
      };
      c.sw.segments = true;
      await until(async () => (await c.s.scheduleNow(), c.puts.length > 0), 'put');
      assert.deepEqual([await c.find('longrun'), await c.find('other')], [[], [TODAY]]);
    }));

test("S7b: a kept thread made private while its record can't be read: taken out for good once it can, Convex's text with it, never only dropped", () =>
  using({ kept: () => [B], disk: true }, async (c) => {
    await c.say(B, 'secretish');
    fs.writeFileSync(path.join(c.home, 'threads', B, 'thread.json'), '');
    heard(c, B);
    await flushed(c);
    record(c.home, B, { wasPrivate: true });
    await c.pass();
    const s = await c.inner.index.call<{ excluded: string[]; uncleared: string[] }>({ kind: 'uploadState' }, 10_000);
    assert.deepEqual([s.excluded, s.uncleared], [[B], [B]], 'known to have been sent');
    fs.writeFileSync(path.join(c.home, 'threads', B, 'thread.json'), '');
    assert.deepEqual((c.s as unknown as { heldNow: () => string[] }).heldNow(), [], 'out for good, so not held');
    await until(async () => (await c.s.uploadNow(), (be(c).get(B)?.throughSeq ?? -1) < 0), "out of Convex's text");
  }));
const be = (c: Runner) => c.be.stored;

test('S7b: whatever took a thread out of the index and put it back: the periods built without it meanwhile are built again once the index knows what Convex holds of it', () =>
  using({}, async (c) => {
    c.threads[B]!.add(FIRST, user('november'));
    c.threads[A]!.add(FIRST, user('beside'));
    await c.say(B, 'longrun');
    await c.say(A, 'today');
    await c.pass(15 * MIN);
    assert.deepEqual(await c.find('november'), [NOV]);
    await c.inner.index.call({ kind: 'drop', threadId: B }, 10_000);
    heard(c, B);
    (c.s as unknown as { mark: (id: string) => void }).mark(B);
    await flushed(c);
    // Built before Convex's marks are read again (hourly): without it.
    for (let i = 0; i < 40 && (await c.find('november')).length; i++) await c.pass(HOUR, HOUR);
    assert.deepEqual([await c.find('november'), await c.find('beside')], [[], [NOV]]);
    await c.s.uploadNow();
    await c.pass(8 * HOUR, 30 * MIN);
    assert.deepEqual([await c.find('november'), await c.find('longrun')], [[NOV], [TODAY]]);
  }));

test('S7b: `sent` rising touches days only up to what Convex was known to hold already: never for text going up the first time', () => {
  const o = openIndex();
  const t = new Thread(o.threadsDir, A);
  t.add(NOW, user('one'), user('two'), user('three'), user('four'));
  o.catchUp(A);
  const dirty = () => Boolean(o.state(TODAY).dirt);
  const clean = () => o.index.buildDone([{ ...o.state(TODAY), bytes: 1 }], o.index.lastTouch());
  const chunk = (from: number, to: number) => o.index.chunk(A, from, to, { maxChars: 1e6, maxBlock: 1e6 });
  const confirm = (through: number, rev: number) => o.index.confirm([{ id: A, through, rev, holes: [] }]);
  chunk(1, 2);
  assert.equal(dirty(), false);
  confirm(2, 1);
  assert.equal(dirty(), true);
  clean();
  chunk(3, 4);
  o.index.noteSent(A, 3);
  assert.equal(dirty(), false, 'ordinary uploads');
  // Dropped and read in again: Convex has 2 of it, and `sent` knows of none.
  for (const back of [() => chunk(1, 2), () => o.index.noteSent(A, 4)]) {
    o.index.drop(A);
    o.catchUp(A);
    clean();
    back();
    assert.equal(dirty(), true, String(back));
    clean();
    back();
    assert.equal(dirty(), false, 'once');
  }
});

test("S7b: `sent` rising touches nothing from before the thread was moved here: that text is another runner's", () => {
  const o = openIndex();
  const t = new Thread(o.threadsDir, A);
  t.add(Date.UTC(2026, 10, 5), user('theirs'));
  t.add(NOW, { type: 'system.note', text: 'Moved from the laptop' }, user('mine'));
  o.catchUp(A);
  o.index.confirm([{ id: A, through: 3, rev: 1, holes: [] }]);
  o.index.db.prepare('UPDATE threads SET sent = -1').run();
  o.index.db.exec('DELETE FROM dirt; DELETE FROM dirt_hour');
  o.index.noteSent(A, 3);
  assert.deepEqual([Boolean(o.state(NOV).dirt), Boolean(o.state(TODAY).dirt)], [false, true]);
});

test('S7b: a thread that has just left the older runner, a cut or its delete not heard of here, is looked at once more before the next build', async () => {
  for (const seen of [false, true])
    for (const gone of ['', 'deleted', 'let go'] as const) {
      let kept = [B];
      await using({ kept: () => kept }, async (c) => {
        await c.say(B, 'goneone');
        const one = c.threads[B]!.seq;
        await c.say(B, 'stays');
        await c.say(A, 'today');
        if (seen) {
          assert.deepEqual(spanOf(await c.pass()), [TODAY]);
          await c.say(A, 'more');
          c.advance(20 * MIN);
        }
        kept = [];
        if (gone) c.recs.delete(B);
        else cutTo(c, B, 1, one);
        if (gone === 'deleted') fs.rmSync(path.join(c.home, 'threads', B), { recursive: true });
        assert.deepEqual(spanOf(await c.pass()), [TODAY]);
        assert.deepEqual([await c.find('goneone'), await c.find('today')], [[], [TODAY]], `${seen} ${gone}`);
        assert.equal((await readSeq(c, B)).includes('stays'), !gone, 'gone from the index too');
        // Only once: this runner's own from here on.
        await flushed(c);
        const s = c.s as unknown as { keptMarked: () => void; dirty: Set<string> };
        s.keptMarked();
        assert.equal(s.dirty.size, 0);
      });
    }
});

test('S7b: a build waits for the cuts the worker has been sent, however much else is ahead of them', () =>
  using({}, async (c) => {
    const ids = [1, 2, 3, 4, 5].map((n) => `33333333-cccc-4000-8000-00000000000${n}`);
    for (const id of ids) {
      c.recs.set(id, meta(id));
      c.threads[id] = new Thread(path.join(c.home, 'threads'), id);
      await c.say(id, 'goneword');
    }
    await c.say(A, 'today');
    // Never read, and big: a backfill that lasts.
    const big = '44444444-dddd-4000-8000-000000000001';
    c.recs.set(big, meta(big));
    const words = Array.from({ length: 4000 }, (_, i) => user(`filler ${i} ${'x y z '.repeat(200)}`));
    new Thread(path.join(c.home, 'threads'), big).add(Date.UTC(2026, 9, 5), ...words);
    await reconcile(c);
    for (const id of ids) {
      cutTo(c, id, 1, 2);
      heard(c, id);
    }
    const r = await c.s.build({ upload: true });
    assert.ok('periods' in r && !r.gaveUp, JSON.stringify(r));
    assert.ok((await c.inner.index.call<{ pending: number }>({ kind: 'status' }, 10_000)).pending > 0, 'the backfill still going');
    assert.deepEqual([await c.find('today'), await c.find('goneword')], [[TODAY], []]);
    assert.ok(c.kinds.filter((k) => k === 'buildRun').length === c.puts.length, 'none begun and thrown away');
  }));

test("S7b: a cut in a thread whose file can't be read holds nothing up", () =>
  using({}, async (c) => {
    await c.say(B, 'longrun');
    await c.say(B, 'stays');
    await c.say(A, 'today');
    fs.renameSync(c.threads[B]!.file, `${c.threads[B]!.file}.was`);
    fs.mkdirSync(c.threads[B]!.file);
    cutTo(c, B, 1, 1);
    heard(c, B);
    (c.s as unknown as { mark: (id: string) => void }).mark(B);
    await flushed(c);
    await until(async () => (await c.inner.index.call<{ failed: number }>({ kind: 'status' }, 10_000)).failed === 1, 'tried and failed');
    assert.deepEqual(spanOf(await c.pass()), [TODAY]);
    assert.deepEqual([c.builds(), await c.find('today')], [1, [TODAY]]);
    const left = await readSeq(c, B);
    assert.deepEqual([left.includes('longrun'), left.includes('stays')], [false, true], 'only what was cut is out of the index');
  }));

test("S7b: an ask_secret answered on a kept thread is masked in what's indexed next, and one on this runner's own starts no look", async () => {
  const answers = path.join(tmpDir(), '.asked');
  fs.mkdirSync(answers, { mode: 0o700 });
  await using({ kept: () => [B], answers }, async (c) => {
    await c.say(B, 'before');
    await flushed(c);
    fs.writeFileSync(path.join(answers, '0'.repeat(32)), 'zebra-quartz-lantern', { mode: 0o600 });
    const answered = (threadId: string, decision = 'answered') => c.s.notify({ method: 'thread.event', params: { threadId, event: { seq: 99, type: 'approval.resolved', approvalId: 'x', decision } } });
    answered(A);
    answered(B, 'deny');
    await c.known.now.settled();
    assert.equal(c.known.now.values().length, 0);
    answered(B);
    c.threads[B]!.add(c.now(), user('it is zebra-quartz-lantern ok'));
    await flushed(c);
    assert.deepEqual(c.known.now.values(), ['zebra-quartz-lantern']);
    await until(async () => (await readSeq(c, B)).includes('it is'), 'indexed');
    assert.equal((await readSeq(c, B)).includes('zebra-quartz-lantern'), false, 'masked in the rows');
  });
});

test("S7b: an ask_secret answered on a kept thread as its runner went, never heard of, is masked in what's built next", async () => {
  const answers = path.join(tmpDir(), '.asked');
  fs.mkdirSync(answers, { mode: 0o700 });
  let kept = [B];
  await using({ kept: () => kept, answers }, async (c) => {
    await c.say(B, 'before');
    await flushed(c);
    await c.known.now.settled();
    fs.writeFileSync(path.join(answers, '0'.repeat(32)), 'zebra-quartz-lantern', { mode: 0o600 });
    const look = () => (c.s as unknown as { keptMarked: () => void }).keptMarked();
    look();
    await c.known.now.settled();
    assert.deepEqual(c.known.now.values(), [], 'no look while it is kept');
    kept = [];
    c.threads[B]!.add(c.now(), user('it is zebra-quartz-lantern ok'));
    look();
    await flushed(c);
    assert.deepEqual(c.known.now.values(), ['zebra-quartz-lantern']);
    await until(async () => (await readSeq(c, B)).includes('it is'), 'indexed');
    assert.equal((await readSeq(c, B)).includes('zebra-quartz-lantern'), false, 'masked in the rows');
  });
});

test("S7b: a cut in a kept thread nobody told of is found by the minute's look, and the period built again without it", async () => {
  await using({ kept: () => [B], tickMs: 20 }, async (c) => {
    await c.say(B, 'goneone');
    const one = c.threads[B]!.seq;
    await c.say(B, 'stays');
    // The clock moves between passes only: run on during a slow put, its
    // ticket would be out of date, or the next build due already.
    const step = async () => (await rested(c), c.advance(MIN), await rested(c));
    await until(async () => (await step(), (await c.find('stays')).length === 1), 'put');
    assert.deepEqual(await c.find('goneone'), [TODAY]);
    cutTo(c, B, 1, one);
    // The clock stands, so nothing is built (which would look too) till the index has it out.
    const built = c.builds();
    const indexed = () => c.inner.index.call<object>({ kind: 'range', threadId: B, fromSeq: 1, toSeq: one, maxChars: 10_000 }, 10_000);
    assert.ok(JSON.stringify(await indexed()).includes('goneone'));
    await until(async () => !JSON.stringify(await indexed()).includes('goneone'), 'out of the index');
    assert.equal(c.builds(), built);
    await c.uploaded(B);
    await until(async () => (await step(), (await c.find('goneone')).length === 0 && (await c.find('stays')).length === 1), 'built again without it');
  });
});

test('S7: a build asked for and the schedule never run together: it goes after the period the schedule is on, before the next', () =>
  using({}, async (c) => {
    c.threads[A]!.add(Date.UTC(2026, 10, 5), user('november'));
    await c.say(A, 'today');
    c.advance(20 * MIN);
    let during: Promise<void> | undefined;
    c.cs.hooks.upload = async () => {
      during ??= c.s.scheduleNow();
      await during;
      return undefined;
    };
    const r = await c.s.build({ upload: true });
    assert.ok('periods' in r && !r.gaveUp, JSON.stringify(r));
    assert.equal(c.kinds.filter((k) => k === 'buildDue').length, 0);
    assert.deepEqual(await c.pass(20 * MIN), [], 'nothing left for it');
    await c.say(A, 'more');
    await c.say(B, 'more', Date.UTC(2026, 10, 6));
    c.advance(HOUR);
    let asked: ReturnType<typeof c.s.build> | undefined;
    const order: string[] = [];
    c.cs.hooks.upload = () => {
      asked ??= c.s.build({ at: Date.UTC(2026, 11, 1) }).finally(() => order.push('asked'));
      order.push('put');
      return undefined;
    };
    const from = c.kinds.length;
    await c.pass();
    assert.ok('periods' in (await asked!));
    const kinds = c.kinds.slice(from);
    assert.ok(kinds.indexOf('buildPlan') > kinds.indexOf('buildDone') && kinds.includes('buildDone'), kinds.join());
    await c.pass();
    assert.deepEqual(order, ['put', 'asked', 'put']);
  }));

test("S7: never in a start's hold: with a secret value known before not read yet, nothing is asked of Convex; it goes once it is", () =>
  using({}, async (c) => {
    const value = 'Vq5mK2wR8xP3tN7zL4bH';
    c.known.now.adopt([value]);
    await c.say(A, `today ${value}`);
    c.known.now = new KnownValues({ env: {}, folders: false });
    await c.restart();
    const asked = c.cs.calls.length;
    assert.deepEqual(await c.pass(HOUR), []);
    assert.equal(c.cs.calls.length, asked);
    c.known.now.adopt([value]);
    (c.s as unknown as { sendValues(): void }).sendValues();
    assert.deepEqual(spanOf(await c.pass()), [TODAY]);
    assert.deepEqual(await c.find(value.toLowerCase()), []);
  }));

test('S7: the first run after an update, its dirt from before S7: newest first all the same', () =>
  using({}, async (c) => {
    for (const m of [8, 9, 10]) c.threads[A]!.add(Date.UTC(2026, m, 5), user(`month${m}`));
    await c.say(A, 'today');
    await c.s.close();
    const db = new DatabaseSync(path.join(c.home, 'archive-search', 'index.db'), { timeout: 10_000 });
    db.exec('UPDATE dirt SET kind = NULL, dropped = NULL, since = NULL, at = NULL, drop_at = NULL; DROP TABLE dirt_hour');
    db.close();
    await c.restart();
    assert.deepEqual(spanOf(await c.pass()), [TODAY, NOV, OCT, '2026-09-01..2026-10-01']);
  }));

test("S7: a period that keeps failing on Convex's own answers waits by itself, the others going on in the same pass", () =>
  using({}, async (c) => {
    c.threads[A]!.add(Date.UTC(2026, 10, 5), user('november'));
    c.threads[A]!.add(Date.UTC(2026, 11, 16), user('block'));
    await c.say(A, 'today');
    const count = c.cs.hooks.put!;
    c.cs.hooks.put = (a, n) => (void count(a, n), span(a.span) === BLOCK ? { answer: { refused: 'stale', message: 'changed' } } : undefined);
    c.advance(20 * MIN);
    await c.pass();
    assert.deepEqual([...new Set(spanOf(c.puts))], [TODAY, BLOCK, NOV]);
    assert.deepEqual(await c.live(), [NOV, TODAY]);
  }));

test('S7: a newer period Convex refuses: the older one that needs it first is not built for nothing', () =>
  using({ start: Date.UTC(2026, 11, 21, 22, 16) }, async (c) => {
    c.threads[A]!.add(Date.UTC(2026, 11, 21, 22), user('secretword'), user('monday'));
    await c.uploaded(A);
    await c.pass(20 * MIN);
    assert.deepEqual(await c.live(), ['2026-12-21..now']);
    c.advance(2 * HOUR);
    await c.say(B, 'today');
    await cutFirst(c);
    c.advance(5 * MIN);
    const count = c.cs.hooks.put!;
    let refuse = true;
    c.cs.hooks.put = (a, n) => (void count(a, n), refuse ? { answer: { refused: 'front', message: 'no' } } : undefined);
    const built = c.builds();
    // The block's drop is the most pressing, today first for it.
    assert.deepEqual(spanOf(await c.pass()), [TODAY]);
    assert.equal(c.builds() - built, 1);
    const db = new DatabaseSync(path.join(c.home, 'archive-search', 'index.db'), { readOnly: true });
    assert.deepEqual((db.prepare('SELECT t0 FROM seg_tries WHERE fails > 0').all() as { t0: number }[]).map((w) => w.t0), [Date.UTC(2026, 11, 22)], 'only the one refused waits');
    db.close();
    refuse = false;
    assert.deepEqual(spanOf(await c.pass(25 * MIN)), [TODAY, BLOCK]);
    assert.deepEqual(await c.find('secretword'), []);
    assert.deepEqual(await c.find('monday'), [BLOCK]);
  }));

test('S7: a drop coming while a period is built that there turns out to be no room for ends its wait', () =>
  using({}, async (c) => {
    c.threads[A]!.add(Date.UTC(2026, 10, 5), user('secretword'), user('november'));
    await c.say(A, 'today');
    await c.pass(20 * MIN);
    const period = { t0: Date.UTC(2026, 10, 1), t1: Date.UTC(2026, 11, 1) };
    await c.inner.index.call({ kind: 'buildNote', period, how: 'begun' }, 10_000);
    await cutFirst(c);
    await c.inner.index.call({ kind: 'buildNote', period, how: 'excused', needs: 1e12 }, 10_000);
    assert.ok(spanOf(await c.pass(15 * MIN)).includes(NOV));
    assert.deepEqual(await c.find('secretword'), []);
  }));

test('S7: a period cut smaller does not bring back a newer one that was refused before it', () =>
  using({ start: Date.UTC(2026, 11, 14, 12, 16), maxSegment: SMALL }, async (c) => {
    await c.say(B, 'monday');
    await c.pass();
    assert.deepEqual(await c.live(), ['2026-12-14..now']);
    c.advance(8.5 * DAY);
    fifty(c, 'x', 16);
    fifty(c, 'y', 18);
    await c.uploaded(A);
    await c.say(B, 'late', Date.UTC(2026, 11, 14, 13));
    await c.say(B, 'today');
    const count = c.cs.hooks.put!;
    c.cs.hooks.put = (a, n) => (void count(a, n), a.span.t1 === null ? { answer: { refused: 'front', message: 'no' } } : undefined);
    const from = c.puts.length;
    const r = await c.s.build({ upload: true });
    assert.ok('periods' in r, JSON.stringify(r));
    assert.deepEqual(spanOf(c.puts.slice(from)), ['2026-12-23..now', '2026-12-17..2026-12-19', '2026-12-15..2026-12-17']);
    assert.equal(r.gaveUp?.length, 2, JSON.stringify(r.gaveUp));
    // What needs today put first keeps its old segment.
    assert.equal((await c.live())[0], '2026-12-14T12:00..now');
  }));

// The index worker on its own.
// `late`: one look at its clock in 25 comes 60 ms on, as on a busy Mac, so a read of a few lines often stops part way.
function worker(late = false) {
  const src = new URL('../../src/archive-worker.ts', import.meta.url);
  const slow = path.join(tmpDir(), 'worker.mjs');
  if (late) fs.writeFileSync(slow, `const real = Date.now;\nlet n = 0;\nlet on = 0;\nDate.now = () => real() + (++n % 25 ? on : (on += 60));\nawait import('${src.href}');\n`);
  const w = new Worker(late ? pathToFileURL(slow) : src, { workerData: { role: 'index' }, execArgv: [] });
  const waits = new Map<number, (v: unknown) => void>();
  let id = 0;
  w.on('message', (m: { id?: number; value?: unknown }) => (m.id && waits.get(m.id)?.(m.value), waits.delete(m.id ?? 0)));
  const call = (ask: object) => new Promise<unknown>((res) => (waits.set(++id, res), w.postMessage({ ...ask, id })));
  return { call, close: () => w.terminate() };
}

test('S7: a trial build with an older period too big for a segment builds that one cut, and every newer one too, newest first', () =>
  using({ start: Date.UTC(2026, 11, 22, 12), maxSegment: SMALL }, async (c) => {
    c.threads[A]!.add(Date.UTC(2026, 10, 5), user('november'));
    fifty(c, 'x', 9);
    fifty(c, 'y', 11);
    c.threads[A]!.add(Date.UTC(2026, 11, 16), user('block'));
    await c.say(A, 'today');
    const r = await c.s.build();
    assert.ok('periods' in r && !r.gaveUp, JSON.stringify(r));
    assert.deepEqual(once(r.periods.map((p) => folded(p, c.now()))), [TODAY, BLOCK, '2026-12-10..2026-12-12', '2026-12-08..2026-12-10', NOV]);
  }));

const forty = async (late: boolean) => {
  const home = tmpDir();
  const dir = path.join(home, 'threads');
  const ids = Array.from({ length: 41 }, (_, i) => `${String(i).padStart(8, '0')}-aaaa-4000-8000-000000000001`);
  const threads = ids.map((id) => new Thread(dir, id));
  const list = (some: string[]) => some.map((id) => ({ id, cuts: [] }));
  const w = worker(late);
  try {
    await w.call({ kind: 'values', values: [] });
    let up = await w.call({ kind: 'init', dbFile: path.join(home, 'archive-search', 'index.db'), threadsDir: dir });
    while ((up as { more?: true } | undefined)?.more) up = await w.call({ kind: 'initMore' });
    const busy = ids.slice(0, 40);
    for (const t of threads.slice(0, 40)) t.add(NOW, user('begun'));
    await w.call({ kind: 'confirm', marks: [], complete: true });
    await w.call({ kind: 'threads', threads: list(busy) });
    const due = async () => Boolean(((await w.call({ kind: 'buildDue' })) as { look?: true }).look);
    await until(due, 'read once');
    let long = 0;
    let read = 0;
    // No oftener: each round is 40 catch-ups, 2 to 6 ms each on GitHub's
    // Windows, where a round every 6 s took 87 s in all, past its limit of 60.
    for (let s = 20; s <= 3600; s += 20) {
      for (const t of threads.slice(0, 40)) t.add(NOW + s * 1000, user(`said ${s}`));
      void w.call({ kind: 'update', threads: list(busy) });
      // A thread it has never read, 20 minutes in.
      if (s === 1200) threads[40]!.add(NOW, ...Array.from({ length: late ? 500 : 5000 }, (_, i) => user(`${'long words here '.repeat(20)}n${i}`)));
      if (s % 600 === 0) void w.call({ kind: 'threads', threads: list(s < 1200 ? busy : ids) });
      const ok = await due();
      if (s < 1200) assert.ok(ok, `held up at ${s} s`);
      else if (!ok) long = s;
      else read ||= s;
    }
    // Read in its own time, which the seconds above aren't: not once held up again after.
    await until(due, 'the long one read');
    assert.ok(long >= 1200 && (!read || long < read), `held up from 1200 s to ${long} s, read by ${read} s`);
  } finally {
    await w.close();
  }
};
test('S7: 40 threads writing every 20 seconds for an hour, all listed again every ten minutes: the schedule is never held up by them, and a long thread new to the index is read beside them', () => forty(false));
test('S9: the same, their reads often stopped part way', () => forty(true));

// A thread (A) read to its end and in Convex, now part way through a long stretch more, read slowly; `rest` ends it.
async function partWay(c: Runner) {
  c.threads[A]!.add(c.now(), user('longword'));
  c.threads[B]!.add(c.now(), user('out'), user('stays'));
  await c.uploaded(A);
  await c.uploaded(B);
  await c.pass();
  assert.deepEqual([await c.find('longword'), await c.find('out')], [[TODAY], [TODAY]]);
  c.slowly(true);
  c.threads[A]!.add(c.now(), ...Array.from({ length: 6000 }, (_, i) => user(`${'long words here '.repeat(40)}n${i}`)));
  await c.inner.index.call({ kind: 'update', threads: [{ id: A, cuts: [] }] }, 10_000);
  const part = async () => !(await c.inner.index.call<{ threads: { id: string; whole: boolean }[] }>({ kind: 'uploadState' }, 60_000)).threads.find((t) => t.id === A)!.whole;
  await until(part, 'part read');
  // The schedule goes on, A part read all the while and found after each put.
  const go = async (ms: number, step = 2 * MIN) => {
    const from = c.puts.length;
    for (let t = 0; t < ms; t += step) {
      await c.pass(step, step);
      assert.deepEqual(await c.find('longword'), [TODAY]);
    }
    assert.ok(await part(), 'read too soon to tell');
    return c.puts.slice(from);
  };
  const rest = async () => {
    c.slowly(false);
    for (let i = 0; i < 4000 && (await part()); i++) await new Promise((r) => setTimeout(r, 25));
    await c.uploaded(A);
    await c.pass(40 * MIN);
    assert.deepEqual([await c.find('longword'), await c.find('n5999')], [[TODAY], [TODAY]]);
  };
  // More of B, up in Convex, without waiting for A.
  const say = async (words: string) => {
    c.threads[B]!.add(c.now(), user(words), turnEnd);
    await until(async () => {
      await c.s.range(B, { fromSeq: c.threads[B]!.seq - 1 });
      await c.s.uploadNow();
      return (c.be.stored.get(B)?.throughSeq ?? -1) >= c.threads[B]!.seq;
    }, 'uploaded');
  };
  return { go, rest, say, part };
}

test('S9: a thread part read as the threads are listed again, and as periods are built and put: the schedule goes on, and what Convex had of it is found after every put', () =>
  using({}, async (c) => {
    const { go, rest, say } = await partWay(c);
    await c.inner.index.call({ kind: 'threads', threads: [A, B].map((id) => ({ id, cuts: [] })) }, 10_000);
    await say('beside');
    assert.ok((await go(12 * MIN)).length, 'put meanwhile');
    assert.deepEqual(await c.find('beside'), [TODAY]);
    await rest();
  }));

test('S9: something taken out of a period with a thread part read in it: gone as soon as ever, and that thread still found', () =>
  using({}, async (c) => {
    const { go, rest, part } = await partWay(c);
    c.recs.set(B, { ...c.recs.get(B)!, rewinds: [{ from: 1, to: 1 }] });
    await c.s.range(B, { fromSeq: 2 });
    await until(async () => {
      await c.s.uploadNow();
      return c.be.calls.some((x) => x.startsWith('drop')) && (await part());
    }, 'the drop');
    await go(16 * MIN);
    assert.deepEqual(await c.find('out'), []);
    await rest();
    assert.deepEqual(await c.find('stays'), [TODAY]);
  }));

test('S9: the runner started again with a thread part read: the schedule goes on, and what Convex had of it is found after every put', () =>
  using({}, async (c) => {
    const { go, rest, say } = await partWay(c);
    await c.restart();
    await say('beside');
    assert.ok((await go(14 * MIN)).length, 'put meanwhile');
    assert.deepEqual(await c.find('beside'), [TODAY]);
    await rest();
  }));

const cutsNow = (c: Runner, id: string) => (c.recs.get(id)!.rewinds ?? []).map(({ from, to }) => ({ from, to }));
const wholeNow = async (c: Runner, id: string) => (await c.inner.index.call<{ threads: { id: string; whole: boolean }[] }>({ kind: 'uploadState' }, 60_000)).threads.find((t) => t.id === id)!.whole;

for (const [when, how] of [['as it begins', 'not heard of'], ['as it ends', 'heard of']] as const)
    test(`S9: a message cut while its period is built (${when}, ${how}), its thread long to read again: not in what is put`, () =>
      using({}, async (c) => {
        const { say } = await partWay(c);
        await say('more');
        c.advance(15 * MIN);
        const had = c.puts.length;
        const { index } = c.inner;
        const call = index.call;
        index.call = async (ask, ms) => {
          if ((ask as { kind: string }).kind !== 'buildRun') return call(ask, ms);
          index.call = call;
          const answer = when === 'as it ends' ? await call<never>(ask, ms) : undefined;
          cutTo(c, A, 1, 1);
          if (how === 'heard of') heard(c, A);
          return answer ?? call(ask, ms);
        };
        await c.pass();
        assert.ok(c.puts.length > had, 'put all the same');
        assert.equal(await wholeNow(c, A), false, 'read too soon to tell');
        assert.deepEqual([await c.find('longword'), await c.find('more')], [[], [TODAY]]);
        c.slowly(false);
      }));

test("S9: a message cut from a thread part read, whose file then can't be read: gone at the next put, and in no later one", () =>
  using({}, async (c) => {
    const { say } = await partWay(c);
    const { file } = c.threads[A]!;
    fs.renameSync(file, `${file}.was`);
    fs.mkdirSync(file);
    c.slowly(false);
    await until(async () => (await c.inner.index.call<{ failed: number }>({ kind: 'status' }, 60_000)).failed === 1, 'not to be read');
    cutTo(c, A, 1, 1);
    heard(c, A);
    for (let i = 0; i < 6; i++) {
      await say(`beside${i}`);
      await c.pass(20 * MIN);
      assert.deepEqual([await c.find('longword'), await c.find(`beside${i}`)], [[], [TODAY]]);
    }
    assert.equal(await wholeNow(c, A), false);
  }));

test("S9: a cut made while its period is built that can't be sent (its folder's secrets not read): what was built isn't put; its thread is left out till it's sent", () =>
  using({}, async (c) => {
    await word(c, A, 'secretword');
    await c.say(B, 'beside');
    const s = c.s as unknown as { flushIds: (ids: string[]) => Promise<void> };
    const flushIds = s.flushIds.bind(c.s);
    const { index } = c.inner;
    const call = index.call;
    index.call = async (ask, ms) => {
      if ((ask as { kind: string }).kind === 'buildRun' && index.call !== call) {
        index.call = call;
        cutTo(c, A, 1, 1);
        s.flushIds = async (ids) => flushIds(ids.filter((id) => id !== A));
        heard(c, A);
      }
      return call(ask, ms);
    };
    await c.pass();
    assert.deepEqual([await c.find('secretword'), await c.find('beside')], [[], [TODAY]]);
    s.flushIds = flushIds;
    await c.pass(20 * MIN);
    assert.deepEqual(await c.find('secretword'), []);
  }));

test('S9: a message held back as it is posted, just as a build starts: its thread is not put without the rest of its text', () =>
  using({}, async (c) => {
    c.threads[A]!.add(Date.UTC(2026, 10, 5), user('november'));
    await c.say(A, 'morning');
    await c.pass(20 * MIN);
    for (const w of ['november', 'morning']) assert.equal((await c.find(w)).length, 1, w);
    // Both of A's periods due again, for B's text.
    c.threads[B]!.add(Date.UTC(2026, 10, 6), user('beside'));
    await c.say(B, 'more');
    // After the look at what was heard, before the snapshot.
    const s = c.s as unknown as { sweepForBuild: () => Promise<void> };
    const sweep = s.sweepForBuild.bind(c.s);
    let times = 0;
    s.sweepForBuild = async () => {
      await sweep();
      if (times++ > 1) return;
      c.threads[A]!.add(c.now(), user(`heldback${times}`));
      cutTo(c, A, c.threads[A]!.seq, c.threads[A]!.seq);
      heard(c, A);
    };
    for (let i = 0; i < 90; i++) {
      await c.pass(MIN, MIN);
      for (const w of ['november', 'morning']) assert.equal((await c.find(w)).length, 1, `${w} after ${i} minutes`);
    }
    assert.ok(times > 2);
    assert.deepEqual(await c.find('beside'), [NOV]);
    assert.deepEqual([await c.find('heldback1'), await c.find('heldback2')], [[], []]);
  }));

test('S9: the same, held back while a build waits to start', () =>
  using({}, async (c) => {
    await c.say(A, 'morning');
    await c.pass(20 * MIN);
    assert.equal((await c.find('morning')).length, 1);
    await c.say(B, 'more');
    // Told once to wait, and one held back in the look after that wait.
    const call = c.inner.index.call;
    let waits = 0;
    c.inner.index.call = (async (ask: { kind: string }, ms: number) => (ask.kind === 'buildStart' && !waits++ ? { wait: 1 } : call(ask, ms))) as typeof call;
    const s = c.s as unknown as { sweepForBuild: () => Promise<void> };
    const sweep = s.sweepForBuild.bind(c.s);
    let backs = 0;
    s.sweepForBuild = async () => {
      await sweep();
      if (!waits || backs++) return;
      c.threads[A]!.add(c.now(), user('heldback'));
      cutTo(c, A, c.threads[A]!.seq, c.threads[A]!.seq);
      heard(c, A);
    };
    c.advance(16 * MIN);
    await c.pass();
    assert.ok(backs > 1);
    assert.deepEqual([await c.find('more'), await c.find('morning'), await c.find('heldback')], [[TODAY], [TODAY], []]);
  }));

test("S9: a list of live segments cut short says nothing of the rest: what is taken out of any period hurries the shared wait", async () => {
  const w = worker();
  const home = tmpDir();
  const db = path.join(home, 'archive-search', 'index.db');
  const t = new Thread(path.join(home, 'threads'), A);
  t.add(Date.now(), user('one'), user('two'));
  const today = (id: string) => ({ id, t0: Date.UTC(2026, 9, 1), t1: Date.UTC(2026, 10, 1), bytes: 1 });
  const free = { recent: 1e12, older: 1e12 };
  try {
    await w.call({ kind: 'values', values: [] });
    const init = async () => {
      let up = await w.call({ kind: 'init', dbFile: db, threadsDir: path.join(home, 'threads') });
      while ((up as { more?: true } | undefined)?.more) up = await w.call({ kind: 'initMore' });
      await w.call({ kind: 'threads', threads: [{ id: A, cuts: [] }] });
      await w.call({ kind: 'confirm', marks: [{ id: A, through: 2, rev: 1, holes: [] }], complete: true });
      await w.call({ kind: 'sent', marks: [[A, 2]] });
    };
    await init();
    const due = async (look?: object) => ((await w.call({ kind: 'buildDue', ...(look ? { look } : {}) })) as { look?: true; due?: object });
    await until(async () => Boolean((await due()).look), 'read');
    const look = (more: boolean) => ({ live: { segments: [today('x')], more }, free, at: Date.now() });
    // A failure of everyone's five times over, 12 minutes ago, then something taken out.
    const fail = () => {
      const d = new DatabaseSync(db, { timeout: 10_000 });
      d.prepare('INSERT OR REPLACE INTO seg_tries(t0, t1, at, fails, dseq) VALUES (-1, NULL, ?, 5, 0)').run(Date.now() - 12 * MIN);
      d.close();
    };
    await due(look(false));
    const cut = { kind: 'catchUp', threadId: A, cuts: [{ from: 1, to: 1 }], maxMs: 5000 };
    await w.call(cut);
    fail();
    assert.deepEqual(await due(), {}, 'not in any it lists');
    const clear = new DatabaseSync(db, { timeout: 10_000 });
    clear.exec('DELETE FROM seg_tries');
    clear.close();
    await due(look(true));
    fail();
    assert.deepEqual(await due(), { look: true }, 'cut short');
    // Nor once one of those it did list is put (no build here has ended: it says so, having heard what's live).
    await w.call({ kind: 'buildDone', buildSeq: 0, live: [today('x')], more: true }).catch(() => undefined);
    fail();
    assert.deepEqual(await due(), { look: true }, 'a put after it');
    const again = new DatabaseSync(db, { timeout: 10_000 });
    again.exec('DELETE FROM seg_tries');
    again.close();
    await due(look(false));
    fail();
    assert.deepEqual(await due(), {});
    await w.call({ kind: 'putUnsure' });
    assert.deepEqual(await due(), { look: true }, 'a put with no answer');
    await due(look(false));
    fail();
    assert.deepEqual(await due(), {});
    await init();
    await until(async () => Boolean((await due()).look), 'the index opened again');
  } finally {
    await w.close();
  }
});

test("S9: a cut the index can't take out of its rows: its thread is left out whole, and noted; once it can, all but the cut is back", () =>
  using({}, async (c) => {
    c.threads[A]!.add(c.now(), user('secretword'), user('stays'));
    await c.uploaded(A);
    await c.say(B, 'beside');
    await c.pass();
    const db = () => new DatabaseSync(path.join(c.home, 'archive-search', 'index.db'), { timeout: 10_000 });
    const run = (sql: string) => {
      const d = db();
      d.exec(sql);
      d.close();
    };
    run("CREATE TRIGGER no BEFORE DELETE ON rows BEGIN SELECT RAISE(ABORT, 'no'); END");
    cutTo(c, A, 1, 1);
    heard(c, A);
    await flushed(c);
    c.threads[B]!.add(c.now(), user('more'), turnEnd);
    await until(async () => {
      await c.s.range(B, { fromSeq: c.threads[B]!.seq - 1 });
      await c.s.uploadNow();
      return (c.be.stored.get(B)?.throughSeq ?? -1) >= c.threads[B]!.seq;
    }, 'uploaded');
    await c.pass(15 * MIN);
    assert.deepEqual([await c.find('secretword'), await c.find('stays'), await c.find('more')], [[], [], [TODAY]]);
    const d = db();
    assert.deepEqual(d.prepare('SELECT id FROM left_out').all().map((r) => (r as { id: string }).id), [A]);
    d.close();
    assert.ok(c.said.some((m) => m.includes('taking what was cut out of a thread failed')));
    // Listed again every ten minutes: nothing's built again for it, and it's said for what it is.
    const built = c.builds();
    for (let i = 0; i < 36; i++) {
      await c.inner.index.call({ kind: 'threads', threads: [A, B].map((id) => ({ id, cuts: cutsNow(c, id) })) }, 10_000);
      await c.pass(10 * MIN, 10 * MIN);
    }
    assert.ok(c.builds() - built <= 3, `${c.builds() - built} builds`);
    const { leftOut } = await c.inner.index.call<{ leftOut: { held: string[]; cut: { ids: string[] } } }>({ kind: 'indexState' }, 60_000);
    assert.deepEqual([leftOut.held, leftOut.cut.ids], [[], [A]]);
    assert.equal((await status(c)).leftOut.cut?.n, 1);
    run('DROP TRIGGER no');
    c.advance(HOUR);
    await c.inner.index.call({ kind: 'threads', threads: [A, B].map((id) => ({ id, cuts: cutsNow(c, id) })) }, 10_000);
    await c.uploaded(A);
    await c.pass(20 * MIN);
    assert.deepEqual([await c.find('secretword'), await c.find('stays')], [[], [TODAY]]);
  }));

test("S9: a cut the index couldn't take out as a build started, and could by its end: what's put has the rest of its thread", () =>
  using({}, async (c) => {
    c.threads[A]!.add(Date.UTC(2026, 10, 5), user('stays'));
    await c.uploaded(A);
    await c.pass(20 * MIN);
    assert.deepEqual(await c.find('stays'), [NOV]);
    const run = (sql: string) => {
      const d = new DatabaseSync(path.join(c.home, 'archive-search', 'index.db'), { timeout: 10_000 });
      d.exec(sql);
      d.close();
    };
    run(`CREATE TRIGGER no BEFORE UPDATE OF cuts ON threads WHEN NEW.id = '${A}' BEGIN SELECT RAISE(ABORT, 'no'); END`);
    // One held back as it's posted: it takes out no row, so nothing else says the index changed.
    c.threads[A]!.add(c.now(), user('secretword'));
    cutTo(c, A, 2, 2);
    heard(c, A);
    await flushed(c);
    c.threads[B]!.add(Date.UTC(2026, 10, 6), user('more'), turnEnd);
    await until(async () => {
      await c.s.range(B, { fromSeq: c.threads[B]!.seq - 1 });
      await c.s.uploadNow();
      return (c.be.stored.get(B)?.throughSeq ?? -1) >= c.threads[B]!.seq;
    }, 'uploaded');
    const call = c.inner.index.call;
    let on = true;
    let t0 = 0;
    c.inner.index.call = (async (ask: { kind: string; t0?: number }, ms: number) => {
      if (ask.kind === 'buildStart') t0 = ask.t0!;
      if (t0 === Date.UTC(2026, 10, 1) && ask.kind === 'buildEnd' && on) (run('DROP TRIGGER no'), (on = false));
      return call(ask, ms);
    }) as typeof call;
    for (let i = 0; i < 90; i++) {
      await c.pass(MIN, MIN);
      assert.deepEqual(await c.find('stays'), [NOV], `after ${i} minutes`);
    }
    assert.ok(!on);
    assert.deepEqual([await c.find('secretword'), await c.find('more')], [[], [NOV]]);
  }));

test("S9: that Convex lists only some of what's live is told to the index with a put", () =>
  using({}, async (c) => {
    c.threads[A]!.add(Date.UTC(2026, 10, 5), user('november'));
    await c.say(A, 'today');
    await c.pass(20 * MIN);
    c.threads[A]!.add(Date.UTC(2026, 10, 6), user('later'));
    await c.uploaded(A);
    const { segments } = await c.cs.live();
    c.cs.hooks.live = () => ({ answer: { segments, more: true } as never });
    const asks: { kind: string; more?: true }[] = [];
    const call = c.inner.index.call;
    c.inner.index.call = (async (ask: { kind: string }, ms: number) => (asks.push(ask), call(ask, ms))) as typeof call;
    await c.pass(2 * HOUR, 10 * MIN);
    // The first of them go by what it listed before.
    assert.equal(asks.findLast((a) => a.kind === 'buildDone')?.more, true);
  }));

// What the runner sends every ten minutes: all its threads, with their cuts.
const listing = (c: Runner) => c.inner.index.call({ kind: 'threads', threads: [A, B].map((id) => ({ id, cuts: cutsNow(c, id) })) }, 10_000);
const sql = (c: Runner, run: string) => {
  const d = new DatabaseSync(path.join(c.home, 'archive-search', 'index.db'), { timeout: 10_000 });
  d.exec(run);
  d.close();
};
const notes = (c: Runner) => {
  const d = new DatabaseSync(path.join(c.home, 'archive-search', 'index.db'), { timeout: 10_000 });
  const all = d.prepare('SELECT why FROM left_out').all().map((r) => (r as { why: number }).why);
  d.close();
  return all;
};
const ENDS: [string, (c: Runner) => Promise<void>][] = [
  ['applied as a build starts', async (c) => {
    await c.say(B, 'today');
    const call = c.inner.index.call;
    let on = true;
    c.inner.index.call = (async (ask: { kind: string }, ms: number) => {
      if (ask.kind === 'buildStart' && on) (sql(c, 'DROP TRIGGER no'), (on = false));
      return call(ask, ms);
    }) as typeof call;
  }],
  ['taken back', async (c) => {
    // Its rows are as they should be, so nothing of it is sent again.
    c.recs.set(A, { ...c.recs.get(A)!, rewinds: [] });
    heard(c, A);
    await flushed(c);
    sql(c, 'DROP TRIGGER no');
    await c.uploaded(A);
  }],
  // None of these has another build due, so only the listing tries.
  ['applied as the threads are listed', async (c) => {
    sql(c, 'DROP TRIGGER no');
    await listing(c);
  }],
  ['applied, and clearing its note fails the first time', async (c) => {
    sql(c, "CREATE TRIGGER stay BEFORE DELETE ON left_out BEGIN SELECT RAISE(ABORT, 'no'); END; DROP TRIGGER no");
    await listing(c);
    assert.equal(notes(c).length, 1);
    sql(c, 'DROP TRIGGER stay');
    await listing(c);
  }],
  ['applied by a read, and clearing its note fails the first time', async (c) => {
    sql(c, "CREATE TRIGGER stay BEFORE DELETE ON left_out BEGIN SELECT RAISE(ABORT, 'no'); END; DROP TRIGGER no");
    await c.uploaded(A);
    assert.equal(notes(c).length, 1);
    sql(c, 'DROP TRIGGER stay');
    await listing(c);
  }],
  ["applied by a read that then can't open the file", async (c) => {
    fs.renameSync(c.threads[A]!.file, `${c.threads[A]!.file}.was`);
    fs.mkdirSync(c.threads[A]!.file);
    sql(c, 'DROP TRIGGER no');
    heard(c, A);
    await flushed(c);
    await listing(c);
  }],
  ['applied before a restart, its note left', async (c) => {
    sql(c, `DROP TRIGGER no; UPDATE threads SET cuts = '[{"from":2,"to":2}]' WHERE id = '${A}'`);
    await c.restart();
    await listing(c);
  }],
];
for (const [how, end] of ENDS)
  test(`S9: left out of a period its cut isn't in, a thread is built into it again once the cut is ${how}`, () =>
    using({}, async (c) => {
      c.threads[A]!.add(Date.UTC(2026, 10, 5), user('stays'));
      await c.uploaded(A);
      await c.pass(20 * MIN);
      assert.deepEqual(await c.find('stays'), [NOV]);
      sql(c, `CREATE TRIGGER no BEFORE UPDATE OF cuts ON threads WHEN NEW.id = '${A}' BEGIN SELECT RAISE(ABORT, 'no'); END`);
      c.threads[A]!.add(c.now(), user('secretword'));
      cutTo(c, A, 2, 2);
      heard(c, A);
      await flushed(c);
      c.threads[B]!.add(Date.UTC(2026, 10, 6), user('more'), turnEnd);
      await until(async () => {
        await c.s.range(B, { fromSeq: c.threads[B]!.seq - 1 });
        await c.s.uploadNow();
        return (c.be.stored.get(B)?.throughSeq ?? -1) >= c.threads[B]!.seq;
      }, 'uploaded');
      await c.pass(HOUR, 10 * MIN);
      assert.deepEqual([await c.find('more'), await c.find('stays'), notes(c).length], [[NOV], [], 1]);
      await end(c);
      await c.pass(3 * HOUR, 10 * MIN);
      assert.deepEqual([await c.find('more'), await c.find('stays'), notes(c)], [[NOV], [NOV], []]);
      assert.deepEqual(await c.find('secretword'), how === 'taken back' ? [TODAY] : []);
    }));

for (const how of ['', ', nor its hours marked the first time'])
  test(`S9: a word whose cut the index can't take out${how} is out of Convex all the same, with nothing else said; said in tb status, and built for only once`, () =>
    using({}, async (c) => {
      const seq = await word(c, A, 'secretword');
      await c.pass();
      assert.deepEqual(await c.find('secretword'), [TODAY]);
      sql(c, "CREATE TRIGGER no BEFORE DELETE ON rows BEGIN SELECT RAISE(ABORT, 'no'); END");
      if (how) sql(c, "CREATE TRIGGER nor BEFORE INSERT ON dirt_hour BEGIN SELECT RAISE(ABORT, 'no'); END");
      cutTo(c, A, seq, seq);
      heard(c, A);
      await flushed(c);
      await listing(c);
      if (how) {
        sql(c, 'DROP TRIGGER nor');
        await listing(c);
      }
      // Before any build has gone without it, as well.
      const now = async () => ((x) => [x.cut?.n, x.unread.n])((await status(c)).leftOut);
      assert.deepEqual([notes(c), await now()], [[], [1, 0]]);
      const d = new DatabaseSync(path.join(c.home, 'archive-search', 'index.db'), { timeout: 10_000 });
      assert.deepEqual(d.prepare('SELECT DISTINCT kind FROM dirt_hour').all().map((r) => (r as { kind: string }).kind), ['drop']);
      d.close();
      await c.pass(20 * MIN, MIN);
      assert.deepEqual(await c.find('secretword'), []);
      assert.deepEqual([notes(c).length, await now()], [1, [1, 0]]);
      const built = c.builds();
      for (let i = 0; i < 36; i++) {
        await listing(c);
        await c.pass(10 * MIN, 10 * MIN);
      }
      assert.ok(c.builds() - built <= 3, `${c.builds() - built} builds`);
      sql(c, 'DROP TRIGGER no');
      // Said no more once it's in, by the listing or by a read before that.
      if (how) await c.uploaded(A);
      else await listing(c);
      assert.deepEqual([notes(c), (await status(c)).leftOut.cut?.n], [[], 0]);
    }));

test('S9: a note of a thread left out for a cut is one an older runner ends too, and this one never ends as a held one', () => {
  const o = openIndex();
  const t = new Thread(o.threadsDir, A);
  t.add(Date.UTC(2026, 10, 5), user('x'));
  o.catchUp(A);
  o.index.noteSent(A, 1);
  o.index.confirm([{ id: A, through: 1, rev: 1, holes: [] }]);
  const nov = o.index.periods().find((p) => span(p) === NOV)!;
  const why = () => o.index.db.prepare('SELECT why FROM left_out').all().map((r) => (r as { why: number }).why);
  const only = new Set([A]);
  const none = new Set<string>();
  const OLDER = 2;
  o.index.buildSnapshot([nov], none, only);
  assert.ok(why()[0]! & OLDER);
  o.index.leftOutOver('held', [A]);
  assert.equal(why().length, 1);
  assert.deepEqual([o.index.leftOut().held, o.index.leftOut().cut.ids], [[], [A]]);
  // Both: each ends on its own.
  o.index.buildSnapshot([nov], only, none);
  assert.deepEqual([o.index.leftOut().held, o.index.leftOut().cut.ids], [[A], [A]]);
  o.index.leftOutOver('cut', [A]);
  assert.deepEqual([o.index.leftOut().held, o.index.leftOut().cut.ids], [[A], []]);
  assert.ok(why()[0]! & OLDER);
  o.index.leftOutOver('held', [A]);
  assert.deepEqual(why(), []);
  // One an older runner wrote is a held one's; what it leaves of this one's is ended as what it was.
  for (const [was, over] of [[2, 'held'], [4, 'cut'], [8, 'held']] as const) {
    o.index.db.prepare('INSERT INTO left_out VALUES (?, ?, ?, ?)').run(A, nov.t0, nov.t1, was);
    o.index.leftOutOver(over === 'held' ? 'cut' : 'held', [A]);
    assert.equal(why().length, 1);
    o.index.leftOutOver(over, [A]);
    assert.deepEqual(why(), []);
  }
  o.index.close();
});

// A cut the index hasn't been sent, there as each build's snapshot is taken
// (of a message held back and not in the file yet, so it takes out no row).
function cutAtEach(c: Runner, on: () => boolean = () => true) {
  const s = c.s as unknown as { sweepForBuild: () => Promise<void> };
  const sweep = s.sweepForBuild.bind(c.s);
  let seq = 1000;
  s.sweepForBuild = async () => {
    await sweep();
    if (on()) cutTo(c, A, ++seq, seq);
  };
}

test("S9: a cut the index can take out only by a build's end, of a thread with nothing in its period, doesn't make it go again", () =>
  using({}, async (c) => {
    await c.say(A, 'morning');
    await c.pass(20 * MIN);
    c.threads[B]!.add(Date.UTC(2026, 10, 6), user('more'), turnEnd);
    await c.uploaded(B);
    sql(c, "CREATE TRIGGER no BEFORE UPDATE OF cuts ON threads BEGIN SELECT RAISE(ABORT, 'no'); END");
    // Past its end: a row taken out ends a build under way, whoever's it was.
    cutTo(c, A, 1000, 1000);
    heard(c, A);
    await flushed(c);
    const call = c.inner.index.call;
    const november: string[] = [];
    let on = false;
    c.inner.index.call = (async (ask: { kind: string; t0?: number }, ms: number) => {
      if (ask.kind === 'buildStart') on = ask.t0 === Date.UTC(2026, 10, 1);
      if (on && /^build(Start|End|Cancel)$/.test(ask.kind)) november.push(ask.kind);
      if (on && ask.kind === 'buildEnd') sql(c, 'DROP TRIGGER IF EXISTS no');
      return call(ask, ms);
    }) as typeof call;
    await c.pass(2 * HOUR);
    assert.deepEqual([await c.find('more'), november], [[NOV], ['buildStart', 'buildEnd']]);
  }));

test("S9: a cut not sent as a build starts, of a thread with nothing in its period, doesn't make it go again", () =>
  using({}, async (c) => {
    await c.say(A, 'morning');
    await c.pass(20 * MIN);
    c.threads[B]!.add(Date.UTC(2026, 10, 6), user('more'), turnEnd);
    await c.uploaded(B);
    cutAtEach(c);
    const call = c.inner.index.call;
    let starts = 0;
    c.inner.index.call = (async (ask: { kind: string; t0?: number }, ms: number) => {
      if (ask.kind === 'buildStart' && ask.t0 === Date.UTC(2026, 10, 1)) starts++;
      return call(ask, ms);
    }) as typeof call;
    await c.pass(2 * HOUR);
    assert.deepEqual([await c.find('more'), starts], [[NOV], 1]);
  }));

test("S9: with marks of more threads in Convex than are read, a build to put says so, not that it's a minute's wait", () =>
  using({}, async (c) => {
    await c.say(A, 'morning');
    const { api } = c.be;
    let page = 0;
    const marks = async () => ({ ...(await api.marks()), marks: [{ threadId: `t${page++}`, throughSeq: 1 }], next: 'more' });
    Object.defineProperty(c.be, 'api', { value: { ...api, marks } });
    await c.s.close();
    sql(c, "DELETE FROM meta WHERE key = 'marks'");
    await c.restart();
    await until(async () => (await c.s.uploadNow(), page >= 400), 'the marks asked for');
    assert.deepEqual(await c.s.build({ upload: true }), { failed: 'nothing can be put: Convex holds text of more threads than are read here (400)' });
  }));

test("search_threads says a thread that isn't indexed as its folder can't be read, but not to a search of another folder", () =>
  using({}, async (c) => {
    await c.say(A, 'morning');
    c.known.now.folderRead = (cwd) => cwd !== '/tmp/away';
    const C = '33333333-cccc-4000-8000-000000000003';
    new Thread(path.join(c.home, 'threads'), C).add(c.now(), user('evening'));
    c.recs.set(C, { ...meta(C), cwd: '/tmp/away' });
    heard(c, C);
    await flushed(c);
    const ends = async (folder?: string) => (await c.s.search('another', { query: 'evening', mode: 'exact', ...(folder ? { folder } : {}) })).split('\n').filter((l) => /ndexed/.test(l)).join();
    const waits = /^1 thread is still being indexed \(33333333\), so a match may be missing\. Only/;
    assert.match(await ends(), waits);
    assert.match(await ends('/tmp/away'), waits);
    assert.match(await ends('/tmp/repo'), /^Every thread here is indexed\./);
    // Nor is one the worker couldn't read.
    const D = '44444444-dddd-4000-8000-000000000004';
    fs.mkdirSync(path.join(c.home, 'threads', D, 'events.ndjson'), { recursive: true });
    c.recs.set(D, { ...meta(D), cwd: '/tmp/broken' });
    heard(c, D);
    await flushed(c);
    await until(async () => (await ends()).includes("couldn't be indexed"), 'not to be read');
    assert.match(await ends('/tmp/broken'), /^1 thread couldn't be indexed \(44444444\) and will be tried again\. Only/);
    assert.match(await ends('/tmp/repo'), /^Every thread here is indexed\./);
    // One that's private now counts nowhere, though nothing has been told so.
    const missing = async () => ((await status(c)).proof?.threads ?? []).reduce((n, x) => n + x.n, 0);
    await c.pass(20 * MIN);
    assert.equal(await missing(), 2);
    assert.deepEqual((await status(c)).proof!.threads.map((x) => x.why).sort(), ['held', 'new']);
    c.secret.add(C);
    assert.match(await ends('/tmp/away'), /^Every thread here is indexed\./);
    assert.equal(await missing(), 1);
    // Before the index is asked again too.
    c.secret.add(D);
    const now = c.s.status()!.index as IndexStatus;
    assert.deepEqual(now.proof!.threads, []);
  }));

test("nothing is said of what a search in Convex has while it holds more segments than it lists, or hasn't said what text it holds", () =>
  using({}, async (c) => {
    await c.say(A, 'morning');
    const { segments } = await c.cs.live();
    const proof = async (more = false) => (await c.inner.index.call<IndexState>({ kind: 'indexState', look: { live: { segments, more }, free: { recent: Infinity, older: Infinity } }, mine: [] }, 10_000)).proof;
    assert.ok(await proof());
    assert.equal(await proof(true), undefined);
    sql(c, "DELETE FROM meta WHERE key = 'marks'");
    assert.equal(await proof(), undefined);
  }));

test('S9: cuts not sent at any try of any build keep no new text out: the last try goes without their thread, which is built in again', () =>
  using({}, async (c) => {
    await c.say(A, 'morning');
    await c.pass(20 * MIN);
    let on = true;
    cutAtEach(c, () => on);
    for (let i = 0; i < 4; i++) {
      await c.say(B, `new${i}x`);
      await c.pass(12 * MIN, 2 * MIN);
      assert.equal((await c.find(`new${i}x`)).length, 1, `new${i}x`);
    }
    assert.deepEqual(await c.find('morning'), []);
    on = false;
    await c.pass(30 * MIN);
    assert.equal((await c.find('morning')).length, 1);
  }));

test('S9: a removal whose early put fails is tried again as any failure is, 15 minutes on, then 30 and 60; the one that works counts for the hour', () =>
  using({ start: clockAt(12, 10) }, async (c) => {
    const first = await word(c, A, 'secretone', clockAt(7));
    const second = await word(c, A, 'secrettwo', clockAt(8));
    c.advance(6 * MIN);
    await c.pass();
    const at = c.now();
    sized(c, () => 28);
    c.advance(MIN);
    c.cs.hooks.ticket = () => refusal('tooMany');
    await takeOut(c, A, first);
    const tries: number[] = [];
    for (let m = 1; m < 65; m++) {
      const n = c.builds();
      await c.pass();
      if (c.builds() > n) tries.push(Math.round((c.now() - at) / MIN));
      c.advance(MIN);
    }
    assert.deepEqual(tries.slice(0, 3).map((t, i) => t - (tries[i - 1] ?? 0)), [15, 15, 30]);
    assert.equal(tryOf(c, clockAt(6))!.early, null, 'none of them counts');
    // Another out ends the wait: put at once, and that one counts.
    c.cs.hooks.ticket = undefined;
    c.advance(15 * MIN);
    await takeOut(c, A, second);
    assert.ok((await gone(c, 'secrettwo')) <= 11);
    assert.deepEqual(await c.find('secretone'), []);
  }));

test('S9: a put that went in, its answer lost, then no answer at all: what is taken out of it as Convex answers again hurries the shared wait', () =>
  using({ start: clockAt(6, 5) }, async (c) => {
    await c.say(A, 'before', clockAt(5));
    c.advance(11 * MIN);
    await c.pass();
    assert.deepEqual(await c.exactly(), ['2026-12-22..2026-12-22T06:00']);
    const seq = await word(c, A, 'secretone');
    const count = c.cs.hooks.put!;
    c.cs.hooks.put = (a, n) => (void count(a, n), (c.cs.hooks.live = c.cs.hooks.ticket = noAnswer), (c.cs.hooks.put = noAnswer), { lose: true });
    for (let i = 0; i < 260 && (tryOf(c, -1)?.fails ?? 0) < 5; i++) await c.pass(MIN, MIN);
    assert.equal((await c.find('secretone')).length, 1);
    c.cs.hooks.live = c.cs.hooks.ticket = undefined;
    c.cs.hooks.put = count;
    await takeOut(c, A, seq);
    const took = await gone(c, 'secretone');
    assert.ok(took <= 11, `${took}`);
  }));

for (const read of ['every thread read in', 'none read in yet'] as const)
  test(`S9: the index made again, ${read}, before Convex has said what it holds: nothing is put, asked for or not, and nothing is lost there`, () =>
    using({}, async (c) => {
      c.threads[A]!.add(Date.UTC(2026, 10, 5), user('november'));
      await c.say(A, 'today');
      await c.pass(20 * MIN);
      await c.s.close();
      fs.rmSync(path.join(c.home, 'archive-search'), { recursive: true });
      c.slowly(read === 'none read in yet');
      // The day over: laid out otherwise than what's live.
      c.advance(DAY);
      await c.restart();
      if (read === 'every thread read in') await until(async () => ((x) => x.threads === 1 && !x.pending)(await c.inner.index.call<{ pending: number; threads: number }>({ kind: 'status' }, 60_000)), 'read');
      for (const at of [undefined, Date.UTC(2026, 10, 5)]) {
        const r = await c.s.build({ upload: true, ...(at ? { at } : {}) });
        assert.match(JSON.stringify(r), /nothing is put/);
      }
      assert.deepEqual(await c.pass(2 * HOUR), []);
      assert.deepEqual([(await c.find('november')).length, (await c.find('today')).length], [1, 1]);
      if (read === 'every thread read in') assert.match(formatIndex({ ...(await status(c)), progress: undefined } as never), /starts once Convex has said what it holds/);
      c.slowly(false);
      await c.uploaded(A);
      await c.pass(2 * HOUR);
      assert.deepEqual([(await c.find('november')).length, (await c.find('today')).length], [1, 1]);
    }));

test('S9: an hour too big for one segment, the old open one still live in its place: what is taken out of hours begun since does not build it again; what is taken out of it does', () =>
  using({ start: clockAt(1, 50), maxSegment: SMALL }, async (c) => {
    fifty(c, 'x', 22);
    await c.uploaded(A);
    await c.pass();
    assert.equal((await c.cs.live()).segments[0]!.t1, null);
    fifty(c, 'y', 22);
    await c.uploaded(A);
    c.advance(2 * HOUR);
    await c.pass(HOUR);
    const tries = () => tryOf(c, clockAt(1))!.at;
    const was = tries();
    for (let i = 0; i < 6; i++) {
      const seq = await word(c, B, `later${i}`);
      await c.pass(16 * MIN);
      await takeOut(c, B, seq);
      await c.pass(16 * MIN);
      assert.deepEqual(await c.find(`later${i}`), []);
    }
    assert.equal(tries(), was, 'not once');
    await cutFirst(c, 1);
    await c.pass(20 * MIN);
    assert.ok(tries() > was);
  }));

test('S7: nothing is due before the threads are listed, however empty the queue; once they are, it is', () =>
  using({}, async (c) => {
    await c.say(A, 'today');
    await c.s.close();
    const { call, close } = worker();
    try {
      await call({ kind: 'values', values: [] });
      await call({ kind: 'init', dbFile: path.join(c.home, 'archive-search', 'index.db'), threadsDir: path.join(c.home, 'threads') });
      assert.deepEqual(await call({ kind: 'buildDue' }), {});
      await call({ kind: 'threads', threads: [A, B].map((x) => ({ id: x, cuts: [] })) });
      await until(async () => Boolean(((await call({ kind: 'buildDue' })) as { look?: true }).look), 'due once listed');
    } finally {
      await close();
    }
  }));

test('S7: segments gone from Convex some other way are put again, once it is next asked what it holds', () =>
  using({}, async (c) => {
    await c.say(A, 'today');
    await c.pass();
    assert.deepEqual(await c.live(), [TODAY]);
    for (const s of c.cs.b.rows('archiveSegments')) await c.cs.b.ctx.db.delete(s._id);
    assert.deepEqual(await c.live(), []);
    assert.deepEqual(spanOf(await c.pass(7 * HOUR, HOUR)), [TODAY]);
    assert.deepEqual(await c.find('today'), [TODAY]);
  }));

test('S7: while the index still reads threads in (built again, say), no period is built short of them, a drop pending or not; once read, it goes, and nothing is lost from Convex meanwhile', () =>
  using({}, async (c) => {
    const nov = Date.UTC(2026, 10, 5);
    c.threads[B]!.add(nov, ...Array.from({ length: 4000 }, (_, i) => user(`${'long words here '.repeat(40)}n${i}`)));
    await c.uploaded(B);
    c.threads[A]!.add(nov, user('secretword'), user('november'));
    await c.say(A, 'today');
    await c.pass(20 * MIN);
    assert.deepEqual(await c.find('n3999'), [NOV]);
    await cutFirst(c);
    await c.s.close();
    // As a new index format has it: every row to be read again, the drop still pending.
    const db = new DatabaseSync(path.join(c.home, 'archive-search', 'index.db'), { timeout: 10_000 });
    assert.equal((db.prepare("SELECT count(*) AS n FROM dirt WHERE kind = 'drop'").get() as { n: number }).n > 0, true);
    db.exec("UPDATE meta SET value = 'older' WHERE key = 'format'");
    db.close();
    c.slowly(true);
    await c.restart();
    c.advance(HOUR);
    const pending = async () => (await c.inner.index.call<{ pending: number }>({ kind: 'status' }, 60_000)).pending;
    assert.deepEqual(await c.pass(), []);
    // Nor when asked for.
    assert.match(JSON.stringify(await c.s.build({ upload: true })), /still reads threads in/);
    const { wait } = await status(c);
    assert.ok((await pending()) > 0, 'read too soon to tell');
    assert.ok(typeof wait === 'object' && wait.reading > 0, 'and tb status says so (S8)');
    c.slowly(false);
    for (let i = 0; i < 4000 && (await pending()); i++) await new Promise((r) => setTimeout(r, 25));
    assert.equal(await pending(), 0);
    await c.pass(15 * MIN);
    assert.deepEqual(await c.find('n3999'), [NOV]);
    assert.deepEqual(await c.find('secretword'), []);
  }));

test('S7: more live segments than Convex lists: as the oldest go, it is asked again at once, so today is put in the same pass', () =>
  using({}, async (c) => {
    // A year and a half of old todays, on days with no text here.
    for (let i = 520; i > 0; i--) await c.cs.b.ctx.db.insert('archiveSegments', { runnerId: 'laptop000001', put: `o${i}`, replaces: [], t0: Date.UTC(2026, 11, 22) - i * DAY, t1: null, builtRev: 1, buildSeq: 1, parts: 1, bytes: 1, at: 1, front: { format: 1, tokenizer: '', rules: 1, seed: 1, docs: 1, tokens: 1, slots: 1, postingsStart: 1, bytes: 1 } });
    await c.say(A, 'today');
    assert.ok((await c.cs.live()).more);
    const puts = await c.pass();
    assert.ok(spanOf(puts).includes(TODAY), spanOf(puts).join());
    assert.deepEqual(await c.live(), [TODAY]);
  }));

test("S7: Convex's own count of revisions gone back (another deployment): its marks read again put it right, and segments go", () =>
  using({}, async (c) => {
    await c.say(A, 'today');
    await c.inner.index.call({ kind: 'confirm', marks: [{ id: B, through: 1, rev: 2_000_000, holes: [] }] }, 10_000);
    await c.pass(30 * MIN);
    assert.deepEqual(await c.live(), [], 'a revision past any it gave');
    // Its marks, whole: none of B's.
    await c.inner.index.call({ kind: 'confirm', marks: [{ id: A, through: 2, rev: 1, holes: [] }], complete: true }, 10_000);
    await c.pass(HOUR);
    assert.deepEqual(await c.live(), [TODAY]);
  }));

test('S7: Convex out twice: said each time; and a pass that puts nothing says nothing was put', () =>
  using({}, async (c) => {
    c.cs.hooks.live = () => ({ throw: new Error('fetch failed') });
    await c.say(A, 'today');
    const out = () => c.said.filter((m) => m.includes('every period')).length;
    await c.pass(3 * HOUR);
    assert.equal(out(), 1);
    c.cs.hooks.live = undefined;
    await c.pass(65 * MIN);
    assert.deepEqual(await c.live(), [TODAY]);
    assert.equal(c.told.length, 1, c.told.join());
    c.advance(7 * HOUR);
    c.cs.hooks.live = () => ({ throw: new Error('fetch failed') });
    await c.say(A, 'more');
    await c.pass(HOUR);
    assert.equal(out(), 2);
    // Refused: built, and nothing put.
    c.cs.hooks.live = undefined;
    c.cs.hooks.put = () => ({ answer: { refused: 'front', message: 'no' } });
    await c.pass(65 * MIN);
    assert.equal(c.told.length, 1);
  }));

test('S7: a period whose build fails every time, or whose upload never gets an answer: the others go first next time', () =>
  using({}, async (c) => {
    c.threads[A]!.add(Date.UTC(2026, 10, 5), user('november'));
    c.threads[A]!.add(Date.UTC(2026, 9, 5), user('october'));
    c.threads[A]!.add(Date.UTC(2026, 11, 16), user('block'));
    await c.uploaded(A);
    c.advance(20 * MIN);
    c.cs.hooks.put = (a) => (span(a.span) === NOV ? { throw: new Error('timed out') } : undefined);
    await c.pass();
    assert.deepEqual(await c.live(), [BLOCK]);
    await c.pass(12 * MIN);
    assert.deepEqual(await c.live(), [OCT, BLOCK]);
    c.cs.hooks.put = undefined;
    const inner = c.inner.index;
    const call = inner.call;
    const [oct, nov] = [Date.UTC(2026, 9, 1), Date.UTC(2026, 10, 1)];
    const begun: number[] = [];
    inner.call = async (ask, ms) => {
      const a = ask as { kind: string; t0: number };
      if (a.kind === 'buildStart') begun.push(a.t0);
      if (a.kind === 'buildStart' && a.t0 === nov) throw new Error('some fault');
      return call(ask, ms);
    };
    await c.say(A, 'more', Date.UTC(2026, 9, 6));
    c.advance(65 * MIN);
    await c.pass();
    assert.deepEqual(begun, [oct, nov], 'the one that did not go last');
    assert.deepEqual(await c.live(), [OCT, BLOCK]);
    assert.equal(tryOf(c, -1), undefined, 'no other waits for it');
  }));

// What the index has of the last try at the period starting at `t0` (-1: the last failure that was none's own).
function tryOf(c: { home: string }, t0: number) {
  const db = new DatabaseSync(path.join(c.home, 'archive-search', 'index.db'), { readOnly: true });
  try {
    return db.prepare('SELECT at, fails, dseq, needs, put, early, lost FROM seg_tries WHERE t0 = ?').get(t0) as { at: number; fails: number; dseq: number; needs: number | null; put: number | null; early: number | null; lost: number | null } | undefined;
  } finally {
    db.close();
  }
}

test('S7: Convex giving no thread numbers: every period waits, and it counts against none', () =>
  using({}, async (c) => {
    c.threads[A]!.add(Date.UTC(2026, 10, 5), user('november'));
    await c.say(A, 'today');
    c.sw.nums = false;
    c.advance(20 * MIN);
    await c.pass();
    assert.equal(c.builds(), 1);
    assert.deepEqual([tryOf(c, -1)?.fails, tryOf(c, Date.UTC(2026, 11, 22))?.fails], [1, 0]);
    c.sw.nums = true;
    assert.deepEqual(spanOf(await c.pass(10 * MIN)), [NOV, TODAY]);
    assert.equal(tryOf(c, -1), undefined);
    // Refused altogether: the same.
    c.cs.hooks.ticket = () => refusal('forbidden');
    await c.say(A, 'more');
    c.advance(20 * MIN);
    await c.pass();
    assert.deepEqual([tryOf(c, -1)?.fails, tryOf(c, Date.UTC(2026, 11, 22))?.fails], [1, 0]);
  }));

test('S7: Convex not answering, and something taken out: only of what Convex has does it try again sooner; one put, and the next failure is the first again', () =>
  using({}, async (c) => {
    await c.say(B, 'today');
    await c.say(B, 'secretword');
    await c.pass();
    assert.deepEqual(await c.live(), [TODAY]);
    let down = true;
    c.cs.hooks.ticket = () => (down ? { throw: new Error('fetch failed') } : undefined);
    c.threads[A]!.add(Date.UTC(2026, 10, 5), user('november'), user('stays'));
    await c.uploaded(A);
    // Tried after 15 quiet minutes, 10 more and 20 more; then not for 40.
    await c.pass(52 * MIN, 4 * MIN);
    assert.equal(tryOf(c, -1)?.fails, 3);
    const built = c.builds();
    await cutFirst(c);
    await c.pass(16 * MIN, 4 * MIN);
    assert.equal(c.builds(), built);
    c.recs.set(B, { ...c.recs.get(B)!, rewinds: [{ from: 1, to: 1 }] });
    await c.s.range(B, { fromSeq: 2 });
    await c.uploaded(B);
    await c.pass(8 * MIN, 4 * MIN);
    assert.equal(c.builds() - built, 1);
    down = false;
    await c.pass(85 * MIN);
    assert.deepEqual(await c.live(), [NOV, TODAY]);
    assert.equal(tryOf(c, -1), undefined);
  }));

test('S7: switched off while it builds: no failure, and nothing is said', () =>
  using({}, async (c) => {
    await c.say(A, 'today');
    const { index } = c.inner;
    const call = index.call;
    index.call = async (ask, ms) => {
      if ((ask as { kind: string }).kind === 'buildRun') await c.s.close();
      return call(ask, ms);
    };
    await c.pass();
    assert.deepEqual([c.said, c.puts], [[], []]);
  }));

test("S7: a try's note: begun, a failure that stands; excused, all as it was before; its size kept when its build ended", async () => {
  const home = tmpDir();
  const w = worker();
  try {
    await w.call({ kind: 'values', values: [] });
    let up = await w.call({ kind: 'init', dbFile: path.join(home, 'archive-search', 'index.db'), threadsDir: path.join(home, 'threads') });
    while ((up as { more?: true } | undefined)?.more) up = await w.call({ kind: 'initMore' });
    const period = { t0: Date.UTC(2026, 11, 22), t1: null };
    const note = (n: object) => w.call({ kind: 'buildNote', period, ...n });
    const row = () => ({ ...tryOf({ home }, period.t0)! });
    // One before any: nothing of it left but that there was one.
    await note({ how: 'begun' });
    assert.deepEqual([row().fails, row().needs], [1, null]);
    for (const how of ['begun', 'begun', 'excused']) await note({ how });
    assert.equal(row().fails, 2, 'back to the one before it');
    const db0 = new DatabaseSync(path.join(home, 'archive-search', 'index.db'), { timeout: 10_000 });
    await note({ how: 'begun' });
    assert.doesNotMatch((db0.prepare('SELECT was FROM seg_tries').get() as { was: string }).was, /"was"/, 'only the one before');
    db0.exec('DELETE FROM seg_tries');
    db0.close();
    await note({ how: 'begun' });
    await note({ how: 'excused' });
    assert.deepEqual(row(), { at: 0, fails: 0, dseq: -1, needs: null, put: null, early: null, lost: null });
    // Four failures, a size, a put and an early drop, all from before.
    const before = { at: Date.now() - DAY, fails: 4, dseq: -1, needs: 9, put: 3, early: 2, lost: 5 };
    const set = () => {
      const db = new DatabaseSync(path.join(home, 'archive-search', 'index.db'), { timeout: 10_000 });
      db.prepare('UPDATE seg_tries SET at = ?, fails = ?, dseq = ?, needs = ?, put = ?, early = ?, lost = ?, was = NULL WHERE t0 = ?').run(before.at, before.fails, before.dseq, before.needs, before.put, before.early, before.lost, period.t0);
      db.close();
    };
    set();
    await note({ how: 'begun' });
    const begun = row();
    assert.ok(begun.at > before.at && begun.dseq >= 0);
    assert.deepEqual([begun.fails, begun.needs, begun.put, begun.early, begun.lost], [5, null, 3, 2, 5]);
    await note({ how: 'excused' });
    assert.deepEqual(row(), before);
    await note({ how: 'begun' });
    const { at, dseq } = row();
    await note({ how: 'sized', needs: 7 });
    assert.deepEqual(row(), { ...before, at, dseq, fails: 0, needs: 7 });
    // Convex had no room after all: a failure, its size known.
    set();
    await note({ how: 'begun' });
    await note({ how: 'refused', needs: 8 });
    assert.deepEqual([row().fails, row().needs, row().dseq >= 0], [5, 8, true]);
    const was = () => {
      const db = new DatabaseSync(path.join(home, 'archive-search', 'index.db'), { timeout: 10_000 });
      const r = db.prepare('SELECT was FROM seg_tries WHERE t0 = ?').get(period.t0) as { was: string | null };
      db.close();
      return r.was;
    };
    assert.equal(was(), null, 'nothing left to go back to');
    // No answer: as it was, but for when.
    set();
    await note({ how: 'begun' });
    assert.equal(await note({ how: 'lost' }), false);
    assert.ok(row().lost! > 5);
    assert.deepEqual({ ...row(), lost: 5 }, before);
  } finally {
    await w.close();
  }
});

for (const how of ['stopped', 'no more uploads', 'no answer', 'no thread numbers', 'refused altogether', 'values still being read', 'stale', 'no room', 'refused for room', 'a worker lost'] as const)
  test(`S7: a drop in a period that failed before, its build or put ending as ${how}: it goes as soon as that's over`, async () => {
    let handing: string | undefined;
    await using({ handingOver: () => handing }, async (c) => {
      const nov = Date.UTC(2026, 10, 1);
      c.threads[A]!.add(Date.UTC(2026, 10, 5), user('secretword'), user('november'));
      await c.say(A, 'today');
      await c.pass(20 * MIN);
      assert.deepEqual(await c.live(), [NOV, TODAY]);
      const db = new DatabaseSync(path.join(c.home, 'archive-search', 'index.db'), { timeout: 10_000 });
      db.prepare('UPDATE seg_tries SET fails = 6, at = ?1, put = ?1 WHERE t0 = ?2').run(c.now() - 20 * MIN, nov);
      db.close();
      // More text too, of a thread with no number yet: it needs one, and more room than it had.
      for (let i = 0; i < 50; i++) c.threads[B]!.add(Date.UTC(2026, 10, 6), user(hundred('more')));
      await c.uploaded(B);
      await cutFirst(c);
      const before = tryOf(c, nov);
      const { index } = c.inner;
      const call = index.call;
      const settled = c.known.now.settled.bind(c.known.now);
      if (how === 'stopped') c.cs.hooks.upload = () => ((handing = 'handing over'), undefined);
      if (how === 'no more uploads') c.cs.hooks.ticket = () => refusal('rateLimited');
      if (how === 'refused altogether') c.cs.hooks.ticket = () => refusal('forbidden');
      if (how === 'no answer') c.cs.hooks.ticket = () => ({ throw: new Error('fetch failed') });
      if (how === 'no thread numbers') c.sw.nums = false;
      if (how === 'values still being read') c.known.now.settled = async () => false;
      if (how === 'stale') index.call = async (ask, ms) => ((ask as { kind: string }).kind === 'buildStart' ? { stale: true } : call(ask, ms)) as never;
      if (how === 'a worker lost') index.call = async (ask, ms) => ((ask as { kind: string }).kind === 'buildRun' ? Promise.reject(new Error('no answer')) : call(ask, ms));
      // What Convex last said is gone by for an hour: past that it's known before the put.
      if (how.includes('room')) await indexFree(c, -40 * MIB);
      if (how === 'no room') c.advance(HOUR);
      const from = c.kinds.length;
      c.advance(3 * MIN);
      const puts = c.puts.length;
      if (how !== 'stale') await c.pass();
      else {
        // Once: it isn't laid out again as it was, in production.
        const scheduled = c.s.scheduleNow();
        await until(() => c.kinds.slice(from).filter((k) => k === 'buildNote').length >= 2, 'noted');
        index.call = call;
        await scheduled;
      }
      if (how !== 'stale') assert.ok(!spanOf(c.puts.slice(puts)).includes(NOV));
      const after = tryOf(c, nov)!;
      if (how.includes('room')) assert.deepEqual([after.fails, after.needs! > 30_000, after.early], [how === 'no room' ? 0 : 1, true, null]);
      else if (how === 'a worker lost') assert.equal(after.fails, 1, 'its own, the first since the drop');
      else if (how !== 'stale') assert.deepEqual({ ...after, lost: null }, { ...before });
      if (how !== 'stale') assert.equal(after.lost !== null, how === 'no answer' || how === 'no thread numbers');
      const shared = ['no more uploads', 'refused altogether', 'no answer', 'no thread numbers', 'values still being read'].includes(how);
      assert.equal(tryOf(c, -1)?.fails, shared ? 1 : undefined);
      if (how === 'a worker lost') {
        // The same drop, failing on: the waits double again.
        await c.pass(15 * MIN);
        assert.equal(tryOf(c, nov)!.fails, 2);
      }
      handing = undefined;
      c.cs.hooks.upload = c.cs.hooks.ticket = undefined;
      c.sw.nums = true;
      c.known.now.settled = settled;
      index.call = call;
      if (how.includes('room')) await indexFree(c, 40 * MIB);
      await c.pass(how.includes('room') ? 65 * MIN : how === 'a worker lost' ? 30 * MIN : shared ? 10 * MIN : 0);
      assert.deepEqual(await c.find('secretword'), []);
      assert.deepEqual(await c.find('moreword0'), [NOV]);
    });
  });

test('S7: a handover in the middle of a drop, 25 older months waiting: the drop goes first after it', async () => {
  let handing: string | undefined;
  await using({ handingOver: () => handing }, async (c) => {
    c.threads[A]!.add(Date.UTC(2026, 10, 5), user('secretword'), user('november'));
    await c.say(A, 'today');
    await c.pass(20 * MIN);
    for (let m = 1; m <= 25; m++) c.threads[B]!.add(Date.UTC(2026, 10 - m, 5), user(`month${m}`));
    await c.uploaded(B);
    c.advance(20 * MIN);
    await cutFirst(c);
    c.advance(3 * MIN);
    c.cs.hooks.upload = () => ((handing = 'handing over'), undefined);
    const from = c.puts.length;
    await c.pass();
    assert.equal(c.puts.length, from);
    handing = undefined;
    c.cs.hooks.upload = undefined;
    // Today too: the same thread's text there was sent again.
    const puts = spanOf(await c.pass());
    assert.deepEqual(puts.slice(0, 3), [NOV, TODAY, OCT]);
    assert.equal(puts.length, 27);
  });
});

test("S7: a period no put of which is ever answered, while others' are: it backs off as one that fails, not sent again and again", () =>
  using({}, async (c) => {
    c.threads[A]!.add(Date.UTC(2026, 10, 5), user('november'));
    await c.say(A, 'today');
    const count = c.cs.hooks.put!;
    const slow = new Set([NOV]);
    c.cs.hooks.put = (a, n) => (slow.has(span(a.span)) ? { throw: new Error('timed out') } : (count(a, n), undefined));
    const inner = c.inner.index;
    const call = inner.call;
    let tries = 0;
    inner.call = (ask, ms) => {
      const a = ask as { kind: string; t0?: number };
      if (a.kind === 'buildStart' && a.t0 === Date.UTC(2026, 10, 1)) tries++;
      return call(ask, ms);
    };
    for (let i = 0; i < 40; i++) {
      await c.say(A, `busy${i}`);
      await c.pass(15 * MIN);
    }
    assert.ok(c.puts.length >= 35, `${c.puts.length} of today`);
    assert.ok(tries >= 4 && tries <= 8, `${tries} tries in 10 hours`);
    slow.clear();
    await c.pass(6 * HOUR);
    assert.equal((await c.live())[0], NOV);
  }));


test('S7: the runner looks for itself, each tick', () =>
  using({ tickMs: 50 }, async (c) => {
    await c.say(A, 'today');
    await until(async () => (await c.live()).length === 1, 'put with nothing asked');
  }));

test('S7: a build that ends the worker each time is not begun again at every start: it waits as a failure does', () =>
  using({}, async (c) => {
    await c.say(A, 'today');
    const { index } = c.inner as unknown as { index: { stop(why: string): Promise<void>; call: (ask: { kind: string }, ms: number) => Promise<unknown> } };
    const call = index.call;
    index.call = async (ask, ms) => {
      if (ask.kind !== 'buildRun') return call(ask, ms);
      await index.stop('out of memory');
      throw new Error('The thread index stopped (out of memory).');
    };
    await c.pass();
    await c.restart();
    const built = c.builds();
    await c.pass(13 * MIN, MIN);
    assert.equal(c.builds(), built);
    assert.equal((await c.pass(4 * MIN, MIN)).length, 1);
  }));

// ---- what tb status says (S8)

const past = (p: Period, x: object = {}) => ({ t0: p.t0, t1: p.t1, ...x });

test('S8: which periods are behind, and why: no room and a day too big before a wait or a failure, a newer one first, or only its turn; and when what Convex has of today was built', () => {
  const q = quiet();
  const got = () => progressOf(q.periods, q, NOW, { now: NOW - 9 * MIN });
  const behind = () => got().behind;
  q.live.segments.at(-1)!.id = 'now';
  const [today, nov, oct, block] = [TODAY, NOV, OCT, BLOCK].map((x) => at(q, x)) as [PeriodState, PeriodState, PeriodState, PeriodState];
  assert.deepEqual(got(), { open: today.t0, built: NOW - 9 * MIN, behind: [] });
  assert.equal(progressOf(q.periods, q, NOW).built, true, 'put before its time was kept');
  assert.equal(progressOf(q.periods, q, NOW, { then: NOW }).built, true, "another segment's time isn't its");
  Object.assign(today, { dirt: { since: NOW - 5 * MIN, at: NOW }, last: put(NOW - 6 * MIN) });
  assert.deepEqual(behind(), [], 'not for its usual wait');
  // Newer text: due 10 minutes after its last put, by its size when bigger.
  assert.equal(got().next, NOW + 4 * MIN);
  today.last!.needs = 20 * MIB;
  assert.equal(got().next, NOW + 54 * MIN);
  assert.equal(progressOf(q.periods, q, NOW, undefined, today).next, undefined, 'going now');
  // Convex holds none of today: nothing uploaded, whatever a build of it came to (0: empty).
  const live = q.live.segments;
  q.live.segments = live.filter((x) => x.t1 !== null);
  Object.assign(today, { dirt: undefined, last: { ...put(NOW), needs: 0 } });
  assert.deepEqual(got(), { open: today.t0, behind: [] });
  // No room: said at once, not after the wait its try began, nor as a failure when Convex refused it.
  q.free = { recent: 5 * MIB, older: 0 };
  for (const fails of [0, 3]) {
    Object.assign(today, { covered: false, last: { at: NOW - MIN, fails, dseq: 0, needs: 7 * MIB } });
    assert.deepEqual(behind(), [past(today, { why: 'room' })], `${fails}`);
  }
  q.live.segments = live;
  Object.assign(today, { covered: true, last: put(0) });
  // Put a week ago, text since.
  const week = NOW - 7 * DAY;
  nov.dirt = { since: NOW - MIN, at: NOW - MIN };
  assert.deepEqual(behind(), [past(nov, { put: week })]);
  nov.last!.needs = 3 * MIB;
  assert.deepEqual(behind(), [past(nov, { put: week, why: 'room' })]);
  // Something dropped since: it may be any size, so it's tried.
  nov.dirt.drop = { since: NOW - MIN, seq: 3 };
  assert.deepEqual(behind(), [past(nov, { put: week })]);
  nov.dirt = undefined;
  q.live.segments = live.filter((x) => x.t0 !== oct.t0);
  q.free = { recent: 5 * MIB, older: 5 * MIB };
  // A try still going is no failure: as it was before it.
  Object.assign(oct, { covered: false, last: { at: NOW - MIN, fails: 1, dseq: 0, was: { at: 0, fails: 0, dseq: -1 } } });
  assert.deepEqual(progressOf(q.periods, q, NOW, undefined, oct).behind, [past(oct)]);
  assert.deepEqual(behind(), [past(oct, { why: 'failed' })]);
  // Put once, and gone from Convex since.
  oct.last = put(week);
  assert.deepEqual(behind(), [past(oct)]);
  oct.last = { at: NOW - MIN, fails: 2, dseq: 0 };
  assert.deepEqual(behind(), [past(oct, { why: 'failed' })]);
  Object.assign(oct.last, { fails: 0, needs: 65 * MIB });
  assert.deepEqual(behind(), [past(oct, { why: 'tooBig' })]);
  Object.assign(oct, { covered: true });
  // An old today reaches out of the block, so today goes first, and there's no room for that.
  q.live.segments = [...live.filter((x) => x.t1 !== null), { id: 'old', t0: Date.UTC(2026, 11, 16), t1: null, bytes: MIB }].sort((x, y) => x.t0 - y.t0);
  q.free = { recent: MIB, older: 0 };
  Object.assign(block, { covered: false });
  Object.assign(today, { last: { at: 0, fails: 0, dseq: 0, needs: 3 * MIB } });
  assert.deepEqual(behind(), [past(block, { put: week, why: 'room', on: past(today) })]);
  // Its own trouble is what's said, not the newer one's.
  Object.assign(block.last!, { at: NOW - MIN, fails: 1 });
  assert.deepEqual(behind(), [past(block, { put: week, why: 'failed' })]);
  block.last!.needs = 65 * MIB;
  assert.deepEqual(behind(), [past(block, { put: week, why: 'tooBig' })]);
});

// As a computer in that time zone has it.
function inZone(zone: string, f: () => void): void {
  const was = process.env.TZ;
  process.env.TZ = zone;
  try {
    f();
  } finally {
    if (was === undefined) delete process.env.TZ;
    else process.env.TZ = was;
  }
}

test('S8: the lines of tb status: short, in local time, the first few of each kind, and none for what there is none of', () => {
  const NOW = Date.UTC(2026, 11, 22, 12);
  const none = { n: 0, names: [] };
  const open = Date.UTC(2026, 11, 22);
  const s: IndexStatus = { leftOut: { held: none, part: none, again: none, noNum: 0, refused: none, unread: none, stuck: none }, sent: { since: NOW - 3 * HOUR, puts: 1, bytes: 1.5 * MIB } };
  const is = (want: string | string[], zone = 'UTC') => inZone(zone, () => assert.deepEqual(formatIndex(s, NOW).split('\n'), [want].flat()));
  const head = (x: string) => `  search index in Convex: ${x}; 1.5 MiB sent since 09:00, 1 upload done`;
  is(head("Convex hasn't been asked what it holds yet"));
  s.wait = 'start';
  is(head('starts a few minutes after the runner does'));
  s.wait = 'failed';
  is(head("what it holds isn't known yet, as the last try failed (will try again)"));
  s.wait = 'marks';
  is(head("starts once Convex has said what it holds of your threads' text"));
  s.text = { state: 'up', sent: 0, bytes: 0, behind: 0, tooManyMarks: 200_000 };
  is(head("can't start: Convex holds text of more threads than are read here (200,000)"));
  // With something in it from before the index here was made again.
  s.progress = { open, built: NOW - HOUR, behind: [] };
  inZone('UTC', () => assert.match(formatIndex(s, NOW), /\n    nothing goes up: Convex holds text of more threads than are read here \(200,000\)$/m));
  s.wait = undefined;
  inZone('UTC', () => assert.match(formatIndex(s, NOW), /\n    Convex holds text of more threads than are read here \(200,000\), so it may miss some$/m));
  s.progress = undefined;
  s.text = undefined;
  s.leftOut.cut = { n: 2, names: ['One'] };
  s.wait = undefined;
  is([head("Convex hasn't been asked what it holds yet"), "    left out until what was removed from them is out of this computer's index too (tried again every 10 minutes): 2 threads: \"One\", and 1 more"]);
  s.leftOut.cut = undefined;
  s.wait = { reading: 12 };
  is(head("still reading your threads in (12 to go), nothing goes into it until that's done"));
  s.progress = { open, built: NOW - 4 * MIN, behind: [] };
  is([head("today's text last uploaded 11:56 (4 min ago)"), "    still reading your threads in (12 to go), nothing goes into it until that's done"]);
  s.wait = undefined;
  is(head("today's text last uploaded 11:56 (4 min ago)"));
  // Its day started at 08:00 and 16:00 there: the time, not "today".
  s.progress.next = NOW + 9 * MIN;
  is(head("today's text last uploaded 11:56 (4 min ago), newer text goes up next at about 12:09"));
  s.failing = 'x';
  is([head("today's text last uploaded 11:56 (4 min ago)"), '    the last try failed, will try again: x']);
  s.failing = undefined;
  // A wait is said whatever's known.
  s.wait = 'failed';
  is([head("today's text last uploaded 11:56 (4 min ago)"), '    the last try failed, will try again']);
  assert.match(formatRecheck(s), /: checked against the new limit once its wait is over/);
  s.wait = 'start';
  is([head("today's text last uploaded 11:56 (4 min ago)"), '    nothing goes up in the first few minutes after the runner starts']);
  s.wait = undefined;
  assert.equal(formatRecheck(s), '  search index in Convex: checked against the new limit within a minute');
  s.progress.next = undefined;
  is('  search index in Convex: text since 08:00 last uploaded 19:56 (4 min ago); 1.5 MiB sent since 17:00, 1 upload done', 'Asia/Shanghai');
  is('  search index in Convex: text since 2026-12-21 16:00 last uploaded 03:56 (4 min ago); 1.5 MiB sent since 01:00, 1 upload done', 'America/Los_Angeles');
  s.progress = { open, built: true, behind: [] };
  is(head("today's text uploaded, at a time not kept"));
  s.progress = { open, next: NOW - 1, behind: [] };
  is(head('nothing of today uploaded yet, goes up next at about 12:00'));
  s.progress = { open, behind: [] };
  is(head('nothing of today uploaded yet'));
  is('  search index in Convex: nothing since 08:00 uploaded yet; 1.5 MiB sent since 17:00, 1 upload done', 'Asia/Shanghai');
  s.failing = 'fetch failed';
  const day = (d: number, x: Partial<Behind> = {}): Behind => ({ t0: Date.UTC(2026, 10, d), t1: Date.UTC(2026, 10, d + 1), ...x });
  const today = { t0: open, t1: null };
  s.progress.behind = [
    { ...today, why: 'now' },
    ...[1, 2, 3, 4, 5].map((d) => day(d, { why: 'room' })),
    day(6, { put: NOW - 72 * HOUR, why: 'tooBig' }),
    day(7, { put: NOW - 90 * MIN, why: 'failed', reason: 'busy' }),
    day(8, { put: true }),
    day(9, { why: 'room', on: today }),
  ];
  s.leftOut = { held: { n: 5, names: ['One', 'Two', 'Three'] }, part: { n: 1, names: ['Six'] }, again: { n: 1, names: ['Four'] }, noNum: 2, refused: { n: 1, names: ['Seven'] }, unread: { n: 1, names: ['Eight'] }, stuck: { n: 1, names: ['Five'] } };
  is([
    head('nothing of today uploaded yet'),
    '    the last try failed, will try again: fetch failed',
    '    uploading now: today',
    '    no room (tb archive limits raises the limit): 2026-11-01..2026-11-02 (not uploaded yet); 2026-11-02..2026-11-03 (not uploaded yet); 2026-11-03..2026-11-04 (not uploaded yet); 2026-11-04..2026-11-05 (not uploaded yet); and 2 more',
    "    too much text in one hour, so what's new in it can't be searched from other computers: 2026-11-06..2026-11-07 (uploaded 3 days ago)",
    '    failed, will try again: 2026-11-07..2026-11-08 (uploaded 1 h ago, busy)',
    '    waiting for its turn: 2026-11-08..2026-11-09 (uploaded before)',
    '    left out until their folder can be read: 5 threads: "One", "Two", "Three", and 2 more',
    '    still being read: 1 thread: "Six"',
    '    left out until their text is uploaded again: 1 thread: "Four"',
    "    Convex won't take their text yet, asked again later: 1 thread: \"Seven\"",
    "    their file couldn't be read, tried again later: 1 thread: \"Eight\"",
    '    couldn\'t be opened after an update (restarting the runner tries again): 1 thread: "Five"',
    '    not in the search index yet, goes in by itself: 2 threads',
  ]);
  s.progress.behind = [day(9, { why: 'room', on: today })];
  inZone('Asia/Shanghai', () => assert.match(formatIndex(s, NOW), /no room .*: 2026-11-09\.\.2026-11-10 \(not uploaded yet, needs since 08:00 first\)/));
  assert.equal(formatIndex({ none: 'tooOld' }), '  search index in Convex: none from this computer: the Convex backend is too old for it (it deploys with the next update)');
  assert.equal(formatIndex({ none: 'notOwner' }), "  search index in Convex: none from this computer: only the main Mac's goes up yet");
});

test("S8: a text upload that's paused, failing or behind is said beside the index, as what isn't up can't be in it", () => {
  const NOW = Date.UTC(2026, 11, 22, 12);
  const none = { n: 0, names: [] };
  const line = (x: Partial<UploadStatus>) => {
    let out = '';
    inZone('UTC', () => (out = formatIndex({ leftOut: { held: none, part: none, again: none, noNum: 0, refused: none, unread: none, stuck: none }, sent: { since: NOW, puts: 0, bytes: 0 }, text: { state: 'up', sent: 9, bytes: 9, behind: 0, ...x } }, NOW)));
    return out.split('\n').slice(1).map((l) => l.replace("    text upload, which it's built from: ", '')).join('|');
  };
  const retryAt = new Date(NOW + 30 * MIN).toISOString();
  assert.equal(line({}), '');
  assert.equal(line({ behind: 1 }), '1 thread with text not uploaded yet');
  assert.equal(line({ state: 'error', error: 'fetch failed', retryAt, behind: 3 }), 'failing, will try again at 12:30 (fetch failed); 3 threads with text not uploaded yet');
  assert.equal(line({ state: 'over', retryAt }), "new text paused until 12:30 (at the archive storage limit or this computer's allowance)");
  assert.equal(line({ state: 'held', retryAt }), 'waiting until 12:30 for secret values still being read since the start');
  assert.equal(line({ state: 'stopped', skipped: 2, skipReason: 'no record' }), 'threads from before paused, near the archive storage limit; 2 threads left for an hour (no record)');
  for (const state of ['off', 'starting', 'tooOld', 'notAllowed'] as const) assert.notEqual(line({ state }), '', state);
});

// tb status's own words, the worker asked first (as each minute's tick does).
async function status(c: Runner): Promise<IndexStatus> {
  await (c.s as unknown as { lookAtIndex: () => Promise<void> }).lookAtIndex();
  return said(c);
}
function said(c: Runner): IndexStatus {
  const s = c.s.status()!.index;
  assert.ok(s && !('none' in s), JSON.stringify(s));
  return s;
}

test('S8: tb status end to end: when today last went up, what waits for room, and what was sent since midnight, a put that failed counted too', () =>
  using({}, async (c) => {
    c.threads[A]!.add(Date.UTC(2026, 9, 5), user('october'));
    await c.say(A, 'today');
    assert.equal((await status(c)).progress, undefined, 'Convex not asked yet');
    const began = c.now();
    await indexFree(c, 0);
    // Built, then a slow put: the time is the snapshot's.
    const count = c.cs.hooks.put!;
    c.cs.hooks.put = (a, n) => (c.advance(4 * MIN), count(a, n));
    await c.pass();
    c.cs.hooks.put = count;
    const first = await status(c);
    const built = first.progress!.built as number;
    assert.ok(built >= began && built <= c.now() - 4 * MIN, `${built - began}`);
    assert.deepEqual(first.progress!.behind.map((b) => [span(b), b.why, b.put]), [[OCT, 'room', undefined]]);
    const bytes = (await c.cs.live()).segments[0]!.bytes!;
    assert.deepEqual([first.sent.puts, first.sent.bytes], [1, bytes]);
    assert.ok(first.sent.since <= began && first.sent.since > began - HOUR, 'since the start');
    // Said long after and confirmed late: the time stays the build's, a restart after too.
    c.threads[A]!.add(c.now(), user('more'));
    c.advance(40 * MIN);
    await c.uploaded(A);
    assert.equal((await status(c)).progress!.built, built);
    assert.ok(Math.abs((await status(c)).progress!.next! - c.now()) < MIN, 'due');
    await c.restart();
    // Refused once uploaded: sent all the same, and what Convex has is as old as before.
    c.cs.hooks.put = (a, n) => (void count(a, n), { answer: { refused: 'front', message: 'no hunter2' } });
    await c.pass();
    assert.equal(said(c).sent.puts, 0, 'counted from the start');
    const after = await status(c);
    assert.equal(after.progress!.built, built);
    assert.deepEqual(after.progress!.behind.filter((b) => b.t1 === null).map((b) => [b.why, b.reason?.includes('no [masked]')]), [['failed', true]]);
    assert.ok(after.sent.bytes >= bytes, `${after.sent.bytes}`);
    assert.match(formatArchiveSearch(c.s.status()!), /\n {2}search index in Convex: .* last uploaded .*\n(.*\n)*.*2026-10-01\.\.2026-11-01 \(not uploaded yet\)/);
    c.advance(24 * HOUR);
    const next = await status(c);
    assert.deepEqual(next.sent, { since: Date.UTC(2026, 11, 23), puts: 0, bytes: 0 });
    assert.equal(next.progress!.built, undefined, 'a new day, nothing of it up');
    c.sw.sync = false;
    assert.equal(c.s.status()!.index, undefined, 'nothing said while it is off');
  }));

test('S8: a day whose build had no text to put is said as nothing uploaded', () =>
  using({}, async (c) => {
    // Its text isn't in Convex yet, so the build of today is empty.
    await c.s.uploadNow();
    c.threads[A]!.add(c.now(), user('today'));
    await c.s.range(A, { fromSeq: 1 });
    const r = await c.s.build({ upload: true, at: c.now() });
    assert.ok('periods' in r && r.periods[0]!.empty, JSON.stringify(r));
    await c.pass();
    const p = (await status(c)).progress!;
    assert.deepEqual([p.built, p.behind], [undefined, []]);
    const db = new DatabaseSync(path.join(c.home, 'archive-search', 'index.db'), { timeout: 10_000 });
    assert.equal(db.prepare("SELECT value FROM meta WHERE key = 'builtAt'").get(), undefined, 'no time kept for a put that may come after');
    db.close();
  }));

test("S8: what tb archive build put is known to tb status; how much room there is isn't, till the schedule asks", () =>
  using({}, async (c) => {
    c.threads[A]!.add(Date.UTC(2026, 9, 5), user('october'));
    await c.say(A, 'today');
    await c.s.build({ upload: true, at: c.now() });
    assert.equal((await status(c)).progress, undefined, 'the room not asked: nothing said to wait for its turn');
    await indexFree(c, 0);
    await c.pass();
    const before = (await status(c)).progress!;
    assert.deepEqual(before.behind.map((b) => b.why), ['room']);
    // The next day, which the schedule hasn't seen.
    c.advance(13 * HOUR);
    await c.say(A, 'more');
    await c.s.build({ upload: true, at: c.now() });
    const after = (await status(c)).progress!;
    assert.ok((after.built as number) >= (before.built as number) + 13 * HOUR);
    assert.equal(after.behind.find((b) => span(b) === OCT)!.why, 'room');
  }));

test("S8: a period being built and put is said as uploading now, not as failed; tb archive build's too", () =>
  using({}, async (c) => {
    c.threads[A]!.add(Date.UTC(2026, 9, 5), user('october'));
    await c.say(A, 'today');
    const during: string[][] = [];
    let failed = false;
    const count = c.cs.hooks.put!;
    const indexState = () => (c.s as unknown as { indexState: IndexState }).indexState;
    c.cs.hooks.put = async (a, n) => {
      during.push((await status(c)).progress?.behind.map((b) => `${span(b)} ${b.why}`) ?? []);
      failed ||= Boolean(indexState().progress?.behind.some((b) => b.why === 'failed'));
      return count(a, n);
    };
    await c.pass();
    // Said once it's put, not at the next minute's look.
    await until(() => typeof said(c).progress?.built === 'number', 'said');
    await c.pass(20 * MIN);
    assert.deepEqual(during, [[`${TODAY} now`, `${OCT} undefined`], [`${OCT} now`]]);
    assert.equal(failed, false, 'nor by the worker, of what an older one waits for');
    const done = (await status(c)).progress!;
    assert.deepEqual([done.behind, typeof done.built], [[], 'number'], "an older one put since leaves today's time");
    await c.say(A, 'more');
    during.length = 0;
    await c.s.build({ upload: true });
    assert.deepEqual(during, [[`${TODAY} now`]]);
    assert.deepEqual((await status(c)).progress!.behind, []);
  }));

test('S8: "the last try failed" goes once the wait after it is over, with nothing to put, and not for a new limit', () =>
  using({}, async (c) => {
    await c.say(A, 'today');
    await c.pass();
    const live = c.cs.api.liveSegments;
    c.cs.api.liveSegments = () => Promise.reject(new Error('fetch failed for hunter2'));
    c.advance(2 * HOUR);
    await c.pass();
    assert.equal((await status(c)).failing, 'fetch failed for [masked]');
    c.cs.api.liveSegments = live;
    // Convex answers, but nothing goes until the wait is over: still said.
    c.s.limitSet();
    await c.pass();
    const waiting = await status(c);
    assert.deepEqual([waiting.failing, waiting.wait], ['fetch failed for [masked]', 'failed']);
    await c.pass(2 * HOUR);
    assert.deepEqual([(await status(c)).failing, said(c).wait], [undefined, undefined]);
    // Or once a put goes, asked for by hand.
    c.cs.api.liveSegments = () => Promise.reject(new Error('fetch failed'));
    c.advance(2 * HOUR);
    await c.pass();
    c.cs.api.liveSegments = live;
    await c.say(A, 'more');
    assert.equal((await status(c)).failing, 'fetch failed');
    await c.s.build({ upload: true });
    assert.equal(said(c).failing, undefined);
    c.advance(2 * HOUR);
    // Failing since the start: nothing is known, and that's what's said.
    c.cs.api.liveSegments = () => Promise.reject(new Error('fetch failed'));
    await c.restart();
    await c.pass();
    const s = await status(c);
    assert.deepEqual([s.progress, s.wait, s.failing], [undefined, 'failed', 'fetch failed']);
    await c.restart();
    assert.equal((await status(c)).wait, 'failed', 'known after a restart too');
    c.cs.api.liveSegments = live;
  }));

test('S8: a new limit is gone by at the next look, a minute later, and a look on its way as it was set is not kept', () =>
  using({}, async (c) => {
    c.threads[A]!.add(Date.UTC(2026, 9, 5), user('october'));
    await c.say(A, 'today');
    await indexFree(c, 0);
    await c.pass(20 * MIN);
    assert.deepEqual((await status(c)).progress!.behind.map((b) => b.why), ['room']);
    await indexFree(c, 100 * MIB);
    const asked = () => c.cs.calls.filter((x) => x === 'liveSegments').length;
    const from = asked();
    c.s.limitSet();
    assert.equal(asked(), from, 'nothing asked by the command');
    assert.deepEqual(spanOf(await c.pass()), [OCT], 'not an hour later');
  }));

test("S8: why there is no index at all: a key other than the main Mac's, or a backend too old", () =>
  using({}, async (c) => {
    await until(() => c.s.status()?.index !== undefined, "said at the start, not a minute after");
    c.sw.owner = false;
    assert.deepEqual(c.s.status()!.index, { none: 'notOwner' });
    c.sw.owner = true;
    c.sw.segments = false;
    assert.deepEqual(c.s.status()!.index, { none: 'tooOld' });
    assert.match(formatArchiveSearch(c.s.status()!), /\n {2}search index in Convex: none from this computer: the Convex backend is too old/);
    c.sw.segments = true;
    assert.equal((await status(c)).wait, 'marks');
    await c.s.uploadNow();
    assert.equal((await status(c)).wait, undefined);
  }));

test("S8: threads held as their folder can't be read are named at once, one never read in too, with no build since", () =>
  using({}, async (c) => {
    await c.say(A, 'today');
    await c.pass();
    assert.deepEqual((await status(c)).leftOut.held, { n: 0, names: [] });
    let answers = false;
    const read = c.known.now.folderRead.bind(c.known.now);
    c.known.now.folderRead = (cwd) => (cwd === '/tmp/gone' ? answers : read(cwd));
    // A's folder stops answering, and a new thread begins there.
    c.recs.set(A, { ...meta(A), title: 'Old one', cwd: '/tmp/gone' });
    c.recs.set(B, { ...meta(B), title: 'New one', cwd: '/tmp/gone' });
    c.threads[B]!.add(c.now(), user('new'));
    const built = c.builds();
    for (const id of [A, B]) c.s.notify({ method: 'thread.event', params: { threadId: id, event: { seq: 9, type: 'turn.completed' } } });
    await until(() => said(c).leftOut.held.n === 2, 'held');
    assert.deepEqual(said(c).leftOut.held.names.sort(), ['New one', 'Old one']);
    c.secret.add(B);
    assert.deepEqual(said(c).leftOut.held, { n: 2, names: ['Old one'] });
    c.secret.delete(B);
    assert.equal(c.builds(), built);
    answers = true;
    await c.s.scheduleNow();
    for (const id of [A, B]) c.s.notify({ method: 'thread.event', params: { threadId: id, event: { seq: 9, type: 'turn.completed' } } });
    await until(async () => (await status(c)).leftOut.held.n === 0, 'read again');
  }));

test("S8: what's kept of a period without room isn't given as why it failed later, and goes once it's put", () =>
  using({}, async (c) => {
    c.threads[A]!.add(Date.UTC(2026, 9, 5), user('october'));
    await c.say(A, 'today');
    await indexFree(c, 0);
    await c.pass(20 * MIN);
    // Room for some, so it's built before it's known not to fit.
    await indexFree(c, 10);
    c.s.limitSet();
    await c.pass();
    const kept = () => (c.s as unknown as { unputSaid: Map<string, { why?: string }> }).unputSaid;
    assert.ok(kept().has(OCT));
    assert.equal(kept().get(OCT)!.why, undefined);
    await indexFree(c, 100 * MIB);
    c.s.limitSet();
    await c.s.build({ upload: true, at: Date.UTC(2026, 9, 5) });
    assert.equal(kept().has(OCT), false);
  }));

test('S8: a look on its way as a limit is set is thrown away', () =>
  using({}, async (c) => {
    c.threads[A]!.add(Date.UTC(2026, 9, 5), user('october'));
    await c.say(A, 'today');
    await indexFree(c, 0);
    await c.pass(20 * MIN);
    c.advance(2 * HOUR);
    const live = c.cs.api.liveSegments;
    c.cs.api.liveSegments = async () => {
      c.cs.api.liveSegments = live;
      const got = await live();
      await new Promise((r) => setImmediate(r));
      await indexFree(c, 100 * MIB);
      c.s.limitSet();
      return got;
    };
    assert.deepEqual(await c.pass(), []);
    assert.deepEqual(spanOf(await c.pass()), [TODAY, OCT]);
  }));

test("S8: threads Convex won't take, being sent again, or whose file can't be read are said, with names", () =>
  using({}, async (c) => {
    c.recs.set(B, { ...meta(B), title: 'Refused one' });
    await c.say(A, 'today');
    await c.pass();
    c.be.notMine.add(B);
    c.threads[B]!.add(c.now(), user('mine'), turnEnd);
    const refusal = () => (db.prepare('SELECT tries FROM refusals WHERE id = ?').get(B) as { tries: number } | undefined)?.tries;
    const db = new DatabaseSync(path.join(c.home, 'archive-search', 'index.db'), { timeout: 10_000 });
    const ask = (tries: number) => until(async () => (await c.s.range(B, { fromSeq: 1 }), await c.s.uploadNow(), refusal() === tries), `refused ${tries}`);
    await ask(1);
    assert.equal((await status(c)).leftOut.refused.n, 0, "a new thread's first wait isn't said");
    c.advance(10 * MIN);
    await ask(2);
    assert.deepEqual((await status(c)).leftOut.refused, { n: 1, names: ['Refused one'] });
    assert.match(formatArchiveSearch(c.s.status()!), /won't take their text yet, asked again later: 1 thread: "Refused one"/);
    // Read to go up once (`sent` raised), though Convex took none of it: still said. One it holds all of isn't.
    db.prepare('UPDATE threads SET sent = settled WHERE id = ?').run(B);
    db.prepare('INSERT INTO refusals(id, seq, tries, at, until, fordrop) VALUES (?, 1, 2, 0, 0, 0)').run(A);
    assert.deepEqual((await status(c)).leftOut.refused, { n: 1, names: ['Refused one'] });
    db.prepare('UPDATE threads SET sent = -1 WHERE id = ?').run(B);
    db.prepare('DELETE FROM refusals WHERE id = ?').run(A);
    // A drop of A's text to come, then refused: said once, under one or the other.
    db.prepare('UPDATE threads SET redo = 1 WHERE id = ?').run(A);
    const two = async () => ((x) => [x.again.n, x.refused.n])((await status(c)).leftOut);
    assert.deepEqual(await two(), [1, 1]);
    db.prepare('INSERT INTO refusals(id, seq, tries, at, until, fordrop) VALUES (?, 1, 1, 0, 0, 1)').run(A);
    assert.deepEqual(await two(), [0, 2]);
    db.prepare('UPDATE threads SET redo = 99 WHERE id = ?').run(A);
    db.exec('DELETE FROM refusals');
    assert.deepEqual(await two(), [0, 0], 'nothing sent from there on');
    db.prepare('UPDATE threads SET redo = NULL WHERE id = ?').run(A);
    db.close();
    // Its file can't be read.
    const file = path.join(c.home, 'threads', B, 'events.ndjson');
    fs.renameSync(file, `${file}.was`);
    fs.mkdirSync(file);
    c.s.notify({ method: 'thread.event', params: { threadId: B, event: { seq: 9, type: 'turn.completed' } } });
    await until(async () => (await status(c)).leftOut.unread.n === 1, 'unread');
    assert.deepEqual(said(c).leftOut.unread.names, ['Refused one']);
  }));

test('S8: an older period that waits for the one going up is only waiting its turn', () => {
  const q = quiet();
  const [today, block] = [at(q, TODAY), at(q, BLOCK)];
  q.live.segments = [...q.live.segments.filter((x) => x.t1 !== null), { id: 'old', t0: Date.UTC(2026, 11, 16), t1: null, bytes: MIB }].sort((x, y) => x.t0 - y.t0);
  Object.assign(block, { covered: false, last: undefined });
  Object.assign(today, { covered: false, last: { at: NOW - MIN, fails: 1, dseq: 0, was: { at: 0, fails: 0, dseq: -1 } } });
  assert.equal(progressOf(q.periods, q, NOW, undefined, today).behind[0]!.why, undefined);
  assert.deepEqual(progressOf(q.periods, q, NOW).behind.map((b) => b.why), ['failed', 'failed']);
});

test("S8: threads left out are named, never one that's private: its number only", () =>
  using({}, async (c) => {
    c.recs.set(A, { ...meta(A), title: 'Open  one\nhere hunter2' });
    c.recs.set(B, { ...meta(B), title: 'Hidden one' });
    await c.say(A, 'today');
    await c.say(B, 'today too');
    const db = new DatabaseSync(path.join(c.home, 'archive-search', 'index.db'), { timeout: 10_000 });
    // Their numbers not given yet: in no segment, and only counted. One moved here, with nothing of its own but its move-in note, too.
    assert.equal((await status(c)).leftOut.noNum, 2);
    db.prepare('UPDATE threads SET moved_in = sent WHERE id = ?').run(A);
    assert.equal((await status(c)).leftOut.noNum, 2);
    db.prepare('UPDATE threads SET moved_in = -1 WHERE id = ?').run(A);
    // Private since the worker was asked: gone from the next answer, before any sweep.
    c.secret.add(B);
    c.stuck.add(B).add(A);
    const now = c.s.status()!;
    assert.deepEqual(said(c).leftOut.stuck, { n: 2, names: ['Open one here [masked]'] });
    assert.doesNotMatch(JSON.stringify(now) + formatArchiveSearch(now), /Hidden/);
    c.secret.delete(B);
    await c.pass();
    assert.equal((await status(c)).leftOut.noNum, 0, 'numbered by the build');
    // Stuck and held for having no record: said once.
    (c.s as unknown as { held: Set<string> }).held.add(A);
    assert.equal(said(c).leftOut.held.n, 0);
    (c.s as unknown as { held: Set<string> }).held.clear();
    c.stuck.clear();
    db.prepare('UPDATE threads SET again = 1 WHERE id = ?').run(A);
    db.prepare('INSERT INTO left_out(id, t0, t1, why) VALUES (?, 0, 1, 3)').run(A);
    const out = (await status(c)).leftOut;
    assert.deepEqual([out.again, out.part, out.held], [{ n: 1, names: ['Open one here [masked]'] }, { n: 1, names: ['Open one here [masked]'] }, { n: 1, names: ['Open one here [masked]'] }]);
    db.close();
    // The first three of many, and no more records read than that; one with no title.
    c.stuck.clear();
    for (let i = 0; i < 50; i++) {
      c.recs.set(`t${i}`, { ...meta(`t${i}`), title: i ? `T${i}` : ' ' });
      c.stuck.add(`t${i}`);
    }
    const get = c.recs.get.bind(c.recs);
    let reads = 0;
    c.recs.get = (id) => (reads++, get(id));
    assert.deepEqual(said(c).leftOut.stuck, { n: 50, names: ['(untitled)', 'T1', 'T2'] });
    assert.equal(reads, 6, 'three of these, and one each of the three above');
  }));

test("S8: a period not put for another reason than last time is said again; the same reason with other numbers isn't", () =>
  using({}, async (c) => {
    c.threads[A]!.add(Date.UTC(2026, 10, 5), user('november'));
    await c.uploaded(A);
    let message = 'busy [Request ID: 1f2a] at 10';
    c.cs.hooks.put = () => ({ answer: { refused: 'front', message } });
    await c.pass(20 * MIN);
    assert.equal(reasons(c, NOV), 1);
    message = 'busy [Request ID: a93bc] at 2222';
    c.advance(HOUR);
    await c.pass();
    assert.equal(reasons(c, NOV), 1);
    message = 'its first part is damaged';
    c.advance(3 * HOUR);
    await c.pass();
    assert.equal(reasons(c, NOV), 2, c.said.join('\n'));
    assert.equal(reasons(c, 'damaged'), 1);
  }));

test('S8: the read-out is asked for each minute, with nothing else to do', () =>
  using({ tickMs: 20 }, async (c) => {
    await c.say(A, 'today');
    // The pass that puts it over, and one more that finds nothing due.
    await until(async () => (await c.live()).length === 1, 'put');
    await c.s.scheduleNow();
    await c.s.scheduleNow();
    const built = c.builds();
    const asked = () => c.kinds.filter((k) => k === 'indexState').length;
    const from = asked();
    await until(() => asked() > from + 5, 'asked');
    assert.equal(typeof said(c).progress!.built, 'number');
    assert.equal(c.builds(), built);
  }));
