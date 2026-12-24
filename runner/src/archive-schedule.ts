// When the archive's index segments are built and put on their own
// (docs/archive-search-plan.md, stage 3, S7): which period is due now. Pure:
// it goes by what the index stores (ArchiveIndex.periodStates: each period's
// dirt and its last try) and what Convex says it holds and has room for, so
// a restart, a raised limit or a new deployment only changes the next
// answer. The runner's side (archive-search.ts, scheduleNow) asks a minute
// apart, and builds and puts one at a time.
//
// A period is due when, most pressing first:
// - something a segment of it may hold was taken out or masked (a drop):
//   once it's been quiet two minutes (a drop is mostly sent again, masked,
//   straight after) or waited ten, the oldest first;
// - it's the tail (the open hour) and there is new text: every 10 minutes,
//   less often as it grows (PER_MIB_MS), as each build uploads the whole of
//   it again;
// - Convex has no segment that is exactly it (the first run, a midnight, a
//   week block's or a month's end, a period cut smaller): newest first, a
//   part of today at once;
// - it has new text: an hour after the last of it, or six after the first;
//   a closed part of today, 15 minutes and 30;
// - Convex has all of it, in smaller segments (a month that fits in one, a
//   layout from before): put as one, so that a search reads fewer. Nothing
//   is missing meanwhile, so one goes 15 minutes after any but today's was
//   last tried, newest first, and today's text never waits for more than one.
//   One that fails holds nothing else up, whatever it failed for.
// One Convex has goes again no sooner than its pace after its last put (paceOf),
// so nothing that keeps touching a period builds it over and over. A drop goes
// 15 minutes after that put, ahead of a longer pace, but at most once an hour.
// One whose put got no answer goes after the others (but joins) until one is put,
// so a period Convex never answers for (a slow link) doesn't hold them up.
// Left out are:
// - one whose last try wasn't put, for 15 minutes, doubling to 6 hours as it fails;
// - one that doesn't fit (roomLeft), or is too big for a segment, by the size
//   its last try came to: with no drop since, it's no smaller now;
// - one that needs a newer one put first (putOrder) that is left out.
import { allListed, inPeriod, putOrder, type Live, type LiveSegment } from './archive-put.ts';
import type { Free } from './archive-limits.ts';
import { closesAt, dayStart, type Period } from './archive-periods.ts';
import { SEG_MAX_BYTES } from './archive-segment.ts';

const MIN = 60_000;
const HOUR = 60 * MIN;
// A part of today's: longer the bigger it is, so each uploads at most about
// 20 MiB an hour however busy, up to PACE_MOST_MS. The least: the tail's, and any other period's.
const PER_MIB_MS = 3 * MIN;
const PACE_MOST_MS = HOUR;
const TAIL_MS = 10 * MIN;
const AGAIN_MS = 15 * MIN;
const DROP_QUIET_MS = 2 * MIN;
const DROP_MOST_MS = 10 * MIN;
const NEW_QUIET_MS = 15 * MIN;
const NEW_MOST_MS = 2 * HOUR;
const GREW_QUIET_MS = HOUR;
const GREW_MOST_MS = 6 * HOUR;
const PART_QUIET_MS = 15 * MIN;
const PART_MOST_MS = 30 * MIN;
const JOIN_MS = 15 * MIN;
// How pressing joining what Convex has in parts is: after everything (pressing).
const JOIN = 4;
// How far back a week block of today's week can start.
const RECENT_MS = 7 * 24 * HOUR;
// A wait after a try, the least and the most: a period's own, and every
// period's after a failure that was none's own (Convex not answering).
const OWN: [number, number] = [15 * MIN, 6 * HOUR];
export const SHARED: [number, number] = [10 * MIN, HOUR];

// The last try at a period (or, for all of them, the last failure that was
// none's own): when it began, how many failed in a row, the last touch then
// (a drop with a later one came since), the size its build came to (0: no
// words; none: it never ended), when it was last put (or there was nothing
// to), when a drop last had it put ahead of its pace, and when a put of it
// last got no answer. `was`: all of it as it was before the try (none: there
// was none), to go back to if that ends through no fault of the period's.
export type Last = { at: number; fails: number; dseq: number; needs?: number; put?: number; early?: number; lost?: number; was?: Last };
// A period's dirt since its last put: its first touch and its last, and,
// if anything was taken out, when that was first and its last touch's number.
export type DirtOf = { since: number; at: number; drop?: { since: number; seq: number } };
// `covered`: Convex holds exactly its segment, or none and there's nothing
// to put. `inParts`: it's not covered, but smaller ones within it hold all of
// its text between them. `held`: some live segment reaches into it, so what was dropped may still be found.
// `empty`: dirty, but with no text here or in Convex (an hour of a day marked whole): built once, to say so, and never sent.
export type PeriodState = Period & { covered: boolean; inParts?: true; held: boolean; empty?: true; dirt?: DirtOf; last?: Last };

// How long ago `t` was; a time ahead of the clock (it was set back) counts as long ago.
const age = (t: number | undefined, now: number) => (t === undefined || t > now ? Infinity : now - t);

/** Whether it's too soon after its last try, one that wasn't put (what was goes by its pace, pressing); `drop`: the newest drop's number, if any (one since cuts it to the least). */
export function waits(l: Last | undefined, now: number, drop = -1, [least, most] = OWN): boolean {
  if (!l || (!l.fails && (l.put ?? -1) >= l.at)) return false;
  return age(l.at, now) < (drop > l.dseq ? least : Math.min(most, least * 2 ** Math.max(0, Math.min(20, l.fails - 1))));
}

/**
 * What's free once `p`, `needs` bytes of it, is put in the place of the live
 * segments starting in it; undefined: it doesn't fit. One that takes no
 * more room than those always does, and one of a size not known (none) when
 * there are any, or any room. Before this week less is free, so today and
 * the week have room to grow (archive-limits.ts).
 */
export function roomLeft(p: Period, needs: number | undefined, live: readonly LiveSegment[], free: Free, now: number): Free | undefined {
  const old = live.reduce((n, s) => n + (inPeriod(s.t0, p) ? (s.bytes ?? 0) : 0), 0);
  const more = needs === undefined ? Number(!old) : needs - old;
  const recent = p.t0 >= Math.floor(now / (24 * HOUR)) * 24 * HOUR - RECENT_MS;
  if (more > 0 && more > (recent ? free.recent : free.older)) return undefined;
  return { recent: free.recent - more, older: free.older - more };
}

/** When Convex last took a segment, by what's kept of these: it answers, whatever a put got since. */
export const lastPut = (periods: readonly PeriodState[]): number => Math.max(0, ...periods.map((p) => (p.last?.needs === 0 ? 0 : (p.last?.put ?? 0))));

const joins = (d: { at: readonly [number, number] }) => d.at[0] === JOIN;

// The least from a put of it to the next: none if it had no words, or isn't
// laid out as it was put (the first of a period waits for nothing).
function paceOf(s: PeriodState, today: boolean): number {
  if (!s.last?.needs || (s.t1 !== null && !s.covered)) return 0;
  const least = s.t1 === null ? TAIL_MS : AGAIN_MS;
  return today ? Math.min(PACE_MOST_MS, Math.max(least, (s.last.needs / 2 ** 20) * PER_MIB_MS)) : least;
}

// How pressing it is now (0 first; undefined: not due), its place among
// those as pressing, and whether it's a drop going before its pace is up.
// `tried`: when one before today was last tried.
function pressing(s: PeriodState, now: number, tried = 0): { at: [number, number]; early?: true } | undefined {
  const d = s.dirt;
  const today = s.t0 >= dayStart(now);
  const put = age(s.last?.put, now);
  const soon = d !== undefined && put < paceOf(s, today);
  if (soon && !(d.drop && s.held && put >= AGAIN_MS && age(s.last?.early, now) >= HOUR)) return undefined;
  if (d?.drop && s.held) return age(d.at, now) >= DROP_QUIET_MS || age(d.drop.since, now) >= DROP_MOST_MS ? { at: [0, d.drop.since], ...(soon ? { early: true as const } : {}) } : undefined;
  if (s.t1 === null && d) return { at: [1, 0] };
  const quiet = (ms: number, most: number) => !d || age(d.at, now) >= ms || age(d.since, now) >= most;
  if (s.inParts && !d) return age(tried, now) >= JOIN_MS ? { at: [JOIN, -s.t0] } : undefined;
  if (!s.covered && !s.inParts) return today || quiet(NEW_QUIET_MS, NEW_MOST_MS) ? { at: [2, -s.t0] } : undefined;
  return d && (today ? quiet(PART_QUIET_MS, PART_MOST_MS) : quiet(GREW_QUIET_MS, GREW_MOST_MS)) ? { at: [3, -s.t0] } : undefined;
}

/** When the tail next goes, asked of the schedule minute by minute from `now`, or its hour is closed, if that's sooner; undefined: not within its longest wait. */
export function nextAt(s: PeriodState, now: number): number | undefined {
  for (let t = now; t <= now + PACE_MOST_MS; t += MIN) if (t >= closesAt(s.t0) || (pressing(s, t) && !waits(s.last, t, s.dirt?.drop?.seq))) return t;
  return undefined;
}

// Why one can't go now: too big for one segment, no room, or tried too lately.
export type Blocked = 'tooBig' | 'room' | 'again';
type Room = { live: Live; free: Free };

/**
 * The first of `order` (periods put one after another) that can't be put
 * now, and why; undefined: all may. `drop`: the number of the drop they're
 * put for, if one, which cuts short the wait of what has to go first, too.
 * Not `timed`: as if none had to wait after its last try (archive-progress.ts).
 */
export function blocker(order: readonly Period[], periods: readonly PeriodState[], { live, free }: Room, now: number, drop = -1, timed = true): { p: PeriodState; why: Blocked } | undefined {
  let left = free;
  for (const q of order) {
    const p = periods.find((x) => x.t0 === q.t0)!;
    const own = p.dirt?.drop?.seq ?? -1;
    // Not built since a drop: it may be any size.
    const needs = p.last && own <= p.last.dseq ? p.last.needs : undefined;
    if ((needs ?? 0) > SEG_MAX_BYTES) return { p, why: 'tooBig' };
    if (!allListed(live, p) || (timed && waits(p.last, now, Math.max(own, drop)))) return { p, why: 'again' };
    const then = roomLeft(p, needs, live.segments, left, now);
    if (!then) return { p, why: 'room' };
    left = then;
  }
  return undefined;
}

/**
 * The most pressing period due now, with any newer one its put needs put
 * first (putOrder: newest first, `period` last), or undefined. Of a list
 * with `more` live segments than Convex gives at once, only periods wholly
 * within what it did give are due (allListed): their puts retire what's
 * left over, until the list is whole again. `tried`: when one before today
 * was last tried. `join`: Convex has all of it already.
 */
export function nextDue(periods: readonly PeriodState[], look: Room, now: number, tried = 0): { period: Period; order: Period[]; early?: true; join?: true } | undefined {
  const answered = lastPut(periods);
  const due = periods
    .flatMap((s) => {
      const p = pressing(s, now, tried);
      return p ? [{ s, ...p, yields: Number((s.last?.lost ?? 0) > answered) }] : [];
    })
    // Joins after all the others, those that got no answer too: a join that fails holds up nothing (archive-search.ts).
    .sort((a, b) => Number(joins(a)) - Number(joins(b)) || a.yields - b.yields || a.at[0] - b.at[0] || a.at[1] - b.at[1]);
  const bare = (p: Period): Period => ({ t0: p.t0, t1: p.t1 });
  for (const { s, at, early } of due) {
    const order = putOrder([s], look.live.segments, periods);
    if (!blocker(order, periods, look, now, (at[0] === 0 && s.dirt?.drop?.seq) || -1)) return { period: bare(s), order: order.map(bare), ...(early ? { early } : {}), ...(at[0] === JOIN ? { join: true as const } : {}) };
  }
  return undefined;
}
