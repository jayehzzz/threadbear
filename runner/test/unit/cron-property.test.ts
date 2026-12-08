// Property tests for schedules' cron (src/cron.ts) against a brute-force
// oracle that shares no code with it: random crons, in zones with odd offsets
// and daylight saving, from random moments, many near a clock change.
//
// Bug family "a schedule runs twice, never, or at the wrong time":
//   af1f8fa83  the original cron and daylight-saving rules (a wall time skipped
//              by a jump runs at the first minute after it; one that happens
//              twice runs once, the first time)
//   c061c0240  cron retries stable across manual runs and claim races
//   a67830dad  deduplicate scheduled deliveries (the run's id is its due time,
//              so nextRun has to be a pure function of the cron and the time)
//
// PROP_RUNS=5000 for a deep pass; a failure prints PROP_REPLAY to rerun it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nextRun, nextRuns, parseCron } from '../../src/cron.ts';
import { array, chain, check, elementOf, frequency, int, map, oneOf, record, tuple, type Gen } from '../helpers/prop.ts';

const MIN = 60_000;
const QUARTER = 15 * MIN;
const ZONES = ['UTC', 'America/New_York', 'Australia/Sydney', 'Australia/Lord_Howe', 'Asia/Kathmandu', 'America/St_Johns', 'Pacific/Chatham', 'Europe/London'];

// ---- the oracle's own clock: offsets from Intl, at quarter-hour steps (every
// zone above changes offset on a quarter hour of UTC) ----

const fmts = new Map<string, Intl.DateTimeFormat>();
const offsets = new Map<string, number>();
function offset(t: number, zone: string): number {
  const q = Math.floor(t / QUARTER) * QUARTER;
  const key = `${zone} ${q}`;
  let off = offsets.get(key);
  if (off === undefined) {
    let f = fmts.get(zone);
    if (!f) fmts.set(zone, (f = new Intl.DateTimeFormat('en-GB', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' })));
    const p = Object.fromEntries(f.formatToParts(new Date(q)).map((x) => [x.type, Number(x.value)]));
    off = Date.UTC(p.year!, p.month! - 1, p.day!, p.hour!, p.minute!) - q;
    offsets.set(key, off);
  }
  return off;
}
// The wall clock at t, as a UTC calendar number.
const wall = (t: number, zone: string) => t + offset(t, zone);

// Clock changes in 2026-27, found by scanning, for moments near them.
const changes: { zone: string; at: number }[] = [];
for (const zone of ZONES) {
  const DAY = 24 * 60 * MIN;
  for (let t = Date.UTC(2026, 0, 1); t < Date.UTC(2028, 0, 1); t += DAY) {
    if (offset(t, zone) === offset(t + DAY, zone)) continue;
    let lo = t;
    let hi = t + DAY;
    while (hi - lo > QUARTER) {
      const mid = lo + Math.floor((hi - lo) / 2 / QUARTER) * QUARTER;
      if (offset(mid, zone) === offset(lo, zone)) lo = mid;
      else hi = mid;
    }
    changes.push({ zone, at: hi });
  }
}

// ---- crons, built as fields we know the meaning of ----

type Field = { text: string; set: Set<number>; star: boolean };
const range = (lo: number, hi: number, step = 1) => {
  const s = new Set<number>();
  for (let n = lo; n <= hi; n += step) s.add(n);
  return s;
};

function field(min: number, max: number, names?: string[], weekday = false): Gen<Field> {
  const top = weekday ? 6 : max;
  // How a number is written: digits, a name, or 7 for Sunday.
  const spell = (n: number): Gen<string> => {
    const ways: Gen<string>[] = [map(int(0, 0), () => String(n))];
    if (names) ways.push(map(int(0, 0), () => names[n - (min === 1 ? 1 : 0)]!));
    if (weekday && n === 0) ways.push(map(int(0, 0), () => '7'));
    return oneOf(...ways);
  };
  const item: Gen<Field> = frequency<Field>(
    [3, chain(int(min, top), (n) => map(spell(n), (s) => ({ text: s, set: new Set([n]), star: false })))],
    [2, chain(tuple(int(min, top), int(0, top - min)), ([a, d]) => {
      const b = Math.min(top, a + d);
      return map(tuple(spell(a), spell(b)), ([sa, sb]) => ({ text: `${sa}-${b === 0 && weekday ? '0' : sb}`, set: range(a, b), star: false }));
    })],
    [1, chain(tuple(int(min, top), int(0, top - min), int(1, 9)), ([a, d, step]) => {
      const b = Math.min(top, a + d);
      return map(int(0, 0), () => ({ text: `${a}-${b}/${step}`, set: range(a, b, step), star: false }));
    })],
    [1, map(tuple(int(min, top), int(1, 9)), ([a, step]) => ({ text: `${a}/${step}`, set: range(a, max, step), star: false }))],
    // A weekday range ending in 7, Sunday at the end of the week: "5-7" is
    // Friday to Sunday, "7-7" Sunday alone (it was every day: review panel, 4 Dec).
    [weekday ? 1 : 0, map(tuple(int(0, 7), int(1, 3)), ([a, step]) => ({ text: `${a}-7${step > 1 ? `/${step}` : ''}`, set: new Set([...range(a, 7, step)].map((n) => n % 7)), star: false }))],
  );
  const restricted = map(array(item, { min: 1, max: 3 }), (items) => ({
    text: items.map((i) => i.text).join(','),
    set: new Set(items.flatMap((i) => [...i.set].map((n) => (weekday ? n % 7 : n)))),
    star: false,
  }));
  return frequency<Field>(
    [3, map(int(0, 0), () => ({ text: '*', set: range(min, top), star: true }))],
    [1, map(int(1, 9), (step) => ({ text: `*/${step}`, set: range(min, top, step), star: true }))],
    [4, restricted],
  );
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

type Cron = { mi: Field; h: Field; d: Field; mo: Field; wd: Field };
// Busy minutes and hours, so most crons run within the oracle's horizon.
const cronGen: Gen<Cron> = record({
  mi: frequency([3, field(0, 59)], [1, map(int(0, 59), (n) => ({ text: String(n), set: new Set([n]), star: false }))]),
  h: field(0, 23),
  d: frequency([4, map(int(0, 0), () => ({ text: '*', set: range(1, 31), star: true }))], [1, field(1, 31)]),
  mo: frequency([4, map(int(0, 0), () => ({ text: '*', set: range(1, 12), star: true }))], [1, field(1, 12, MONTHS)]),
  wd: frequency([3, map(int(0, 0), () => ({ text: '*', set: range(0, 6), star: true }))], [1, field(0, 7, DAYS, true)]),
});
const cronText = (c: Cron) => [c.mi, c.h, c.d, c.mo, c.wd].map((f) => f.text).join(' ');

// Standard cron's day rule: either day field when both are restricted.

function matches(c: Cron, wallMs: number): boolean {
  const d = new Date(wallMs);
  if (!c.mi.set.has(d.getUTCMinutes()) || !c.h.set.has(d.getUTCHours()) || !c.mo.set.has(d.getUTCMonth() + 1)) return false;
  const dom = c.d.set.has(d.getUTCDate());
  const dow = c.wd.set.has(d.getUTCDay());
  if (!c.d.star && !c.wd.star) return dom || dow;
  if (!c.d.star) return dom;
  if (!c.wd.star) return dow;
  // "*/2" is no restriction for the either rule, but still steps.
  return dom && dow;
}

// Does the cron run at minute t? A wall minute runs the first time it shows;
// minutes a jump skips run at the first minute after it.
function runsAt(c: Cron, t: number, zone: string): boolean {
  const w = wall(t, zone);
  const before = wall(t - MIN, zone);
  if (w - before > MIN) {
    for (let s = before + MIN; s < w; s += MIN) if (matches(c, s)) return true;
  }
  if (!matches(c, w)) return false;
  // Seen before: some earlier minute had this wall time (the clocks went back).
  for (let k = 1; k <= 180; k++) if (wall(t - k * MIN, zone) === w) return false;
  return true;
}

const HORIZON = 3 * 24 * 60 * MIN;

const momentGen: Gen<{ zone: string; after: number }> = frequency(
  [3, chain(int(0, changes.length - 1), (i) => map(tuple(int(-36 * 60, 36 * 60), elementOf(0, 0, 0, 1, 30_000, 59_999)), ([m, ms]) => ({ zone: changes[i]!.zone, after: changes[i]!.at + m * MIN + ms })))],
  // Right up against a change: the minutes either side of the jump.
  [1, chain(int(0, changes.length - 1), (i) => map(tuple(int(-3, 2), elementOf(0, 1, 30_000, 59_999)), ([m, ms]) => ({ zone: changes[i]!.zone, after: changes[i]!.at + m * MIN + ms })))],
  [1, map(tuple(elementOf(...ZONES), int(0, 2 * 365 * 24 * 60), elementOf(0, 0, 17_123)), ([zone, m, ms]) => ({ zone, after: Date.UTC(2026, 0, 1) + m * MIN + ms }))],
);

test('nextRun is the first run a brute-force minute scan finds, never at or before the moment', async () => {
  await check('nextRun vs scan', tuple(cronGen, momentGen), ([c, { zone, after }]) => {
    const got = nextRun(parseCron(cronText(c)), after, zone);
    let want: number | undefined;
    const first = Math.floor(after / MIN) * MIN + MIN;
    for (let t = first; t < first + HORIZON; t += MIN) {
      if (runsAt(c, t, zone)) {
        want = t;
        break;
      }
    }
    const show = (t: number | undefined) => (t === undefined ? 'none' : `${new Date(t).toISOString()} (wall ${new Date(wall(t, zone)).toISOString().slice(0, 16)})`);
    if (want !== undefined) assert.equal(got, want, `${cronText(c)} in ${zone} after ${show(after)}: got ${show(got)}, want ${show(want)}`);
    else if (got !== undefined) {
      assert.ok(got >= first + HORIZON, `${cronText(c)}: got ${show(got)}, the scan found nothing before it`);
      assert.ok(runsAt(c, got, zone), `${cronText(c)}: ${show(got)} isn't a run`);
    }
  }, { runs: 150 });
});

test('nextRuns is strictly increasing and each one is nextRun of the one before', async () => {
  await check('nextRuns chain', tuple(cronGen, momentGen), ([c, { zone, after }]) => {
    const spec = parseCron(cronText(c));
    const list = nextRuns(spec, after, zone, 6);
    let t = after;
    for (const n of list) {
      assert.ok(n > t, `not after ${new Date(t).toISOString()}`);
      assert.equal(n % MIN, 0, 'on a whole minute');
      assert.equal(nextRun(spec, t, zone), n);
      t = n;
    }
    // Six, or as many as there are: fewer only when no run follows the last
    // (an empty list passed before: review panel, 4 Dec).
    assert.ok(list.length <= 6);
    if (list.length < 6) assert.equal(nextRun(spec, t, zone), undefined, `${list.length} runs, but another at ${t}`);
  }, { runs: 150 });
});

test('a cron reads the same however each field is spelled', async () => {
  await check('spellings', cronGen, (c) => {
    const spec = parseCron(cronText(c));
    const sorted = (s: Set<number>) => [...s].sort((a, b) => a - b);
    assert.deepEqual(sorted(spec.minutes), sorted(c.mi.set));
    assert.deepEqual(sorted(spec.hours), sorted(c.h.set));
    assert.deepEqual(sorted(spec.days), sorted(c.d.set));
    assert.deepEqual(sorted(spec.months), sorted(c.mo.set));
    assert.deepEqual(sorted(spec.weekdays), sorted(c.wd.set));
    assert.equal(spec.daysRestricted, !c.d.star);
    assert.equal(spec.weekdaysRestricted, !c.wd.star);
  });
});

// Was a bug (cross-lab review, 4 Dec): Date.UTC takes a year below 100 as
// 19xx, so a run asked for from the year 99 came in 1999, or not at all.
test('nextRun in a year below 100 stays in that year', () => {
  const next = (expr: string, at: string) => new Date(nextRun(parseCron(expr)!, Date.parse(at), 'UTC')!).toISOString();
  assert.equal(next('* * * * *', '0099-02-28T12:00:00Z'), '0099-02-28T12:01:00.000Z');
  assert.equal(next('0 0 * * *', '0050-01-01T00:00:00Z'), '0050-01-02T00:00:00.000Z');
  assert.equal(next('1 0 * * *', '0050-01-01T00:00:00Z'), '0050-01-01T00:01:00.000Z');
  assert.equal(next('0 0 1 3 *', '0099-02-28T12:00:00Z'), '0099-03-01T00:00:00.000Z');
  // Intl says 1 BC for the year 0.
  assert.equal(next('* * * * *', '0000-01-01T00:00:00Z'), '0000-01-01T00:01:00.000Z');
});

// Was a bug (review panel, 4 Dec): "7-7" read as 0-7, every day.
test('a weekday range of Sunday written 7-7 is Sunday alone', () => {
  for (const text of ['0 9 * * 7-7', '0 9 * * 7-7/1', '0 9 * * 7']) assert.deepEqual([...parseCron(text).weekdays], [0], text);
  assert.deepEqual([...parseCron('0 9 * * 5-7').weekdays].sort(), [0, 5, 6]);
});
