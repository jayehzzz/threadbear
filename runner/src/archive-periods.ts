// The periods the archive's index segments partition event time into
// (docs/archive-search-plan.md, stage 3), in UTC, as `plan(now)` lays them
// out: undated text before 2024, then each closed month, this month's
// closed week blocks (days 1-7, 8-14, 15-21, 22-28, 29 to the end), the open
// week block up to today, and today, open-ended so text stamped in the
// future lands there too. A row's period is decided by its `ts` alone, a
// time before 1970 counting as 0.
export type Period = { t0: number; t1: number | null };

export const UNDATED_END = Date.UTC(2024, 0, 1);
const BLOCK_DAYS = [1, 8, 15, 22, 29];

/** Every period from 1970 on, oldest first, as laid out at `now` (ms since 1970). */
export function plan(now: number): Period[] {
  const d = new Date(Math.max(UNDATED_END, now));
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth();
  const today = Date.UTC(y, m, d.getUTCDate());
  const out: Period[] = [{ t0: 0, t1: UNDATED_END }];
  for (let t = UNDATED_END; t < Date.UTC(y, m, 1); ) {
    const next = Date.UTC(new Date(t).getUTCFullYear(), new Date(t).getUTCMonth() + 1, 1);
    out.push({ t0: t, t1: next });
    t = next;
  }
  const monthEnd = Date.UTC(y, m + 1, 1);
  for (const [i, day] of BLOCK_DAYS.entries()) {
    const t0 = Date.UTC(y, m, day);
    if (t0 >= monthEnd || t0 >= today) break;
    const t1 = Math.min(monthEnd, BLOCK_DAYS[i + 1] !== undefined ? Date.UTC(y, m, BLOCK_DAYS[i + 1]!) : monthEnd);
    // The open block ends at today; a closed one at its own end.
    out.push({ t0, t1: Math.min(t1, today) });
  }
  out.push({ t0: today, t1: null });
  return out;
}

/** The period `ts` is in, in a plan (plan's order). */
export function periodOf(periods: Period[], ts: number): Period {
  const t = Math.max(0, ts);
  let lo = 0;
  let hi = periods.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (periods[mid]!.t0 <= t) lo = mid;
    else hi = mid - 1;
  }
  return periods[lo]!;
}

/**
 * Whether `p` is still one of plan(now)'s periods, exactly. A build lays
 * its periods out once and builds each as laid out: past a UTC midnight or
 * a month end, one that's no longer there (today become yesterday, a
 * week's blocks merged into the month) is skipped as stale, never built
 * as whatever period now holds its start.
 */
export function stillPlanned(p: Period, now: number): boolean {
  return plan(now).some((x) => x.t0 === p.t0 && x.t1 === p.t1);
}

/** A period as a build's lines name it: `undated..2024-01-01`, `2026-12-01..2026-12-08`, `2026-12-19..now`. */
export function periodSpan(p: Period): string {
  const day = (t: number) => new Date(t).toISOString().slice(0, 10);
  return p.t0 === 0 ? `undated..${day(p.t1!)}` : `${day(p.t0)}..${p.t1 === null ? 'now' : day(p.t1)}`;
}
