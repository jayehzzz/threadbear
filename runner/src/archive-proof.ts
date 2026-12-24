// What a search of the archive in Convex may miss of this runner's threads
// (docs/archive-search-plan.md, piece C): worked out in the index's worker
// from what's stored, never guessed. A thread's text can be found only when
// its file is read as it is now, all of it is in Convex and none is being
// sent again, it has a number, no segment left it out, and nothing changed
// in its hours since their segment was built. Anything else is said, from
// the time it may be missing. So all text of a thread listed is there but
// from `from` on, all text of any is but in `gaps` and from `to` on, and
// what's dated before its file says (a time set back) may be missed.
import fs from 'node:fs';
import type { StatementSync } from 'node:sqlite';
import { UNDATED_END, type Period } from './archive-periods.ts';
import { firstOwnSeq } from './archive-format.ts';
import type { PeriodState } from './archive-schedule.ts';
import type { BuiltAt, Cut, Hole, Known } from './archive-index.ts';

// `new`: not in this computer's index yet. `unread`: something new in its
// file, or a removal taken back, still to be read. `tool`: a tool call not
// finished, which all after it waits for. `sending`: not in Convex yet, or
// taken out and not back. `refused`: Convex won't take it yet. `number`:
// Convex gave it none yet. `left`: a segment was built without it.
const WHYS = ['new', 'unread', 'tool', 'refused', 'sending', 'number', 'left'] as const;
export type Why = (typeof WHYS)[number];
type Missing = { id: string; why: Why; from: number };
export type Span = { from: number; to: number };
// `at`: when it was worked out; `to`: all text before it is there but what's listed.
// `lost`: events of those threads not indexed whole here either (the search
// on this computer lacks them too); `withheld`: rows left out on purpose, or as they couldn't be checked for secrets.
export type Proof = { at: number; to: number; gaps: Span[]; threads: Missing[]; lost: number; withheld: number };

// What's this new is only a little behind, as today always is: `to` says so, and nothing is listed for it.
const RECENT_MS = 3 * 3_600_000;
const TAIL_BYTES = 64 * 1024;

type Row = { n: number; id: string; seq: number; size: number; ino: string | null; mtime: number; cuts: string; offset: number; settled: number; open_ts: number | null; low_ts: number | null; redo: number | null; again: number; mark: string | null; sent: number; moved_in: number; through: number | null; holes: string | null; num: number | null; refused: number };
// The earliest time of a thread's rows from one seq to another (firstIn),
// kept from call to call, by what it was asked for (`key`: of which rows):
// with much of a thread not sent, that's a read of it all, too long for every minute.
export type Firsts = Map<string, { key: string; to: number; ts: number | undefined }>;
// `mark`: markOf. `maxMs`: how long it may read rows for, before it stops
// unfinished; `statMs`: how long it may look at files for (a slow disk).
// `withheld`: which rows are, in SQL.
export type ProofIndex = { withheld: string; read: (sql: string) => StatementSync; file: (id: string) => string; rowid: (n: number, seq: number) => number; mark: (fd: number, at: number) => string; firsts: Firsts; maxMs: number; statMs: number };
type Pass = ProofIndex & { used: Set<string>; spent: number; looked: number };
class OutOfTime extends Error {}

/** Undefined: not worked out in `db.maxMs`. What was is kept in `db.firsts`, so the next call gets further. */
export function prove(db: ProofIndex, mine: readonly Known[], periods: readonly PeriodState[], live: readonly (Period & { id: string })[], builtAt: BuiltAt, now: number): Proof | undefined {
  try {
    const pass = { ...db, used: new Set<string>(), spent: 0, looked: 0 };
    const proof = proveIn(pass, mine, periods, live, builtAt, now);
    // Those of threads that are gone, or of rows sent since.
    for (const at of db.firsts.keys()) if (!pass.used.has(at)) db.firsts.delete(at);
    return proof;
  } catch (e) {
    if (e instanceof OutOfTime) return undefined;
    throw e;
  }
}

function proveIn(db: Pass, mine: readonly Known[], periods: readonly PeriodState[], live: readonly (Period & { id: string })[], builtAt: BuiltAt, now: number): Proof {
  const rows = new Map(
    (
      db
        .read(
          'SELECT t.n, t.id, t.seq, t.size, t.ino, t.mtime, t.cuts, t.offset, t.settled, t.open_ts, t.low_ts, t.redo, t.again, t.mark, t.sent, t.moved_in, c.through, c.holes, m.num, EXISTS (SELECT 1 FROM refusals f WHERE f.id = t.id) AS refused FROM threads t LEFT JOIN confirmed c ON c.id = t.id LEFT JOIN nums m ON m.id = t.id',
        )
        .all() as Row[]
    ).map((r) => [r.id, r]),
  );
  const left = new Map<string, { t0: number; t1: number | null }[]>();
  for (const r of db.read('SELECT id, t0, t1 FROM left_out').all() as { id: string; t0: number; t1: number | null }[]) left.set(r.id, [...(left.get(r.id) ?? []), r]);
  const lostOf = new Map((db.read(`SELECT id / ${db.rowid(1, 0)} AS n, count(*) AS c FROM lost GROUP BY 1`).all() as { n: number; c: number }[]).map((r) => [r.n, r.c]));
  const withheldOf = new Map((db.read(`SELECT id / ${db.rowid(1, 0)} AS n, count(*) AS c FROM rows WHERE ${db.withheld} GROUP BY 1`).all() as { n: number; c: number }[]).map((r) => [r.n, r.c]));
  let lost = 0;
  let withheld = 0;
  const threads: Missing[] = [];
  for (const t of mine) {
    const r = rows.get(t.id);
    if (r) {
      lost += lostOf.get(r.n) ?? 0;
      withheld += withheldOf.get(r.n) ?? 0;
    }
    if (db.looked > db.statMs) throw new OutOfTime();
    const began = performance.now();
    const news = r ? unread(db, r, t.cuts) : newThread(db.file(t.id));
    db.looked += performance.now() - began;
    const found = r ? [...news, ...unsent(db, r), ...leftOut(db, r, left.get(t.id))] : news;
    if (found.length) threads.push({ id: t.id, why: found.reduce((a, b) => (WHYS.indexOf(b.why) < WHYS.indexOf(a.why) ? b : a)).why, from: Math.min(...found.map((f) => f.from)) });
  }
  const gaps = merged([...uncovered(periods, live, builtAt), ...changed(db)]);
  // What's only a little behind moves the time said, and the rest is listed.
  const recent = now - RECENT_MS;
  const to = Math.min(now, ...[...threads, ...gaps].map((x) => x.from).filter((from) => from >= recent));
  return { at: now, to, gaps: gaps.filter((g) => g.from < to).map((g) => ({ from: g.from, to: Math.min(g.to, to) })), threads: threads.filter((t) => t.from < to), lost, withheld };
}

type Found = { why: Why; from: number }[];

// Not in the index at all: missing, unless there's nothing in its file.
function newThread(file: string): Found {
  try {
    const st = fs.statSync(file);
    // A folder's size is 0 on Windows, but it isn't an empty file.
    if (st.isFile() && !st.size) return [];
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
  }
  return [{ why: 'new', from: 0 }];
}

// What its file has that the index doesn't.
function unread(db: ProofIndex, r: Row, cuts: Cut[] | undefined): Found {
  const out: Found = [];
  const was = r.cuts ? (JSON.parse(r.cuts) as Cut[]) : [];
  // Taken back: what it took out is in no row.
  const back = was.filter((w) => cuts && !cuts.some((c) => c.from === w.from && c.to === w.to));
  if (back.length) out.push({ why: 'unread', from: timeBefore(db, r, Math.min(...back.map((c) => c.from))) });
  let st: fs.Stats;
  try {
    st = fs.statSync(db.file(r.id));
  } catch (e) {
    // Gone: there's no more of it to read.
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? out : [...out, { why: 'unread', from: timeBefore(db, r, r.seq + 1) }];
  }
  if (st.isFile()) {
    // Another file than was read, or less of it: read again from its start.
    if (r.offset > 0 && (String(st.ino) !== r.ino || st.size < r.offset)) return [...out, { why: 'unread', from: 0 }];
    // As it was read, to its end (a last line cut off is still to come).
    const same = st.size === r.size && st.mtimeMs === r.mtime;
    if (same && r.offset === st.size) return out;
    // Written to, but no longer: something in what was read may be other than it was.
    if (st.size === r.size && !same) return [...out, { why: 'unread', from: 0 }];
  }
  return [...out, { why: 'unread', from: firstTime(db, r) ?? timeBefore(db, r, r.seq + 1) }];
}

// What's in the index and not in Convex, or not so that a segment can have it.
function unsent(db: Pass, r: Row): Found {
  const out: Found = [];
  const own = firstOwnSeq(r.moved_in);
  // A tool still going isn't in the index either, only what came before it (which a clock set back can date after it).
  if (r.settled < r.seq) out.push({ why: 'tool', from: Math.min(timeBefore(db, r, r.settled + 1), r.open_ts ?? 0) });
  const through = r.again ? -1 : Math.min(r.through ?? -1, r.sent, r.redo === null ? Infinity : r.redo - 1);
  // To its end, what came after an open tool too: a clock set back gives that any time.
  const from = firstIn(db, r, Math.max(own, through + 1), r.seq, 'sending');
  if (from !== undefined) out.push({ why: r.refused ? 'refused' : 'sending', from });
  if (r.num === null) {
    const first = firstIn(db, r, own, through, 'number');
    if (first !== undefined) out.push({ why: 'number', from: first });
  }
  // Seqs Convex never got, and no segment has.
  for (const h of r.holes ? (JSON.parse(r.holes) as Hole[]) : []) {
    const first = firstIn(db, r, Math.max(own, h.from), h.to, `hole ${h.from}`);
    if (first !== undefined) out.push({ why: 'sending', from: first });
  }
  return out;
}

function leftOut(db: Pass, r: Row, spans: { t0: number; t1: number | null }[] = []): Found {
  return spans.flatMap((s) => {
    const ts = firstIn(db, r, firstOwnSeq(r.moved_in), r.seq, `left ${s.t0}`, s);
    return ts === undefined ? [] : [{ why: 'left' as const, from: ts }];
  });
}

// The earliest time of its rows from one seq to another (of those in a
// period); none: undefined. From its first row on (none of it sent), the
// earliest any may have (0: not known) is near enough, and kept. What was
// found is kept up to the first tool still going, for the next call: with
// the same cuts, a row there keeps its time and none is added. After it
// they're added as tools end, so those are read each time. `what`: what it's asked for, one kept of each.
function firstIn(db: Pass, r: Row, from: number, to: number, what: string, p: { t0: number; t1: number | null } = { t0: 0, t1: null }): number | undefined {
  if (to < from) return undefined;
  if (from === 0 && p.t0 === 0 && p.t1 === null) {
    const any = db.read('SELECT 1 AS x FROM rows WHERE id >= ? AND id < ? LIMIT 1').get(db.rowid(r.n, 0), db.rowid(r.n, to + 1));
    return any && (r.low_ts ?? 0);
  }
  const at = `${r.n} ${what}`;
  const key = `${from} ${p.t1} ${r.ino} ${r.again} ${r.cuts}`;
  const was = db.firsts.get(at);
  db.used.add(at);
  const earliest = (a: number, b: number): number | undefined => {
    if (b < a) return undefined;
    if (db.spent > db.maxMs) throw new OutOfTime();
    const began = performance.now();
    const { ts } = db.read('SELECT min(ts) AS ts FROM rows WHERE id >= ? AND id < ? AND ts >= ? AND ts < ?').get(db.rowid(r.n, a), db.rowid(r.n, b + 1), p.t0 === 0 ? -Number.MAX_SAFE_INTEGER : p.t0, p.t1 ?? Number.MAX_SAFE_INTEGER) as { ts: number | null };
    db.spent += performance.now() - began;
    return ts ?? undefined;
  };
  const either = (a: number | undefined, b: number | undefined) => (a === undefined ? b : b === undefined ? a : Math.min(a, b));
  const upTo = Math.min(to, r.settled);
  let had = was && was.key === key && was.to <= upTo ? was : { key, to: from - 1, ts: undefined };
  if (had.to < upTo) {
    had = { key, to: upTo, ts: either(had.ts, earliest(had.to + 1, upTo)) };
    db.firsts.set(at, had);
  }
  return either(had.ts, earliest(had.to + 1, to));
}

// The time of its last row before a seq, as what's at it came no sooner; 0: none, so any time.
function timeBefore(db: ProofIndex, r: Row, seq: number): number {
  return (db.read('SELECT ts FROM rows WHERE id >= ? AND id < ? ORDER BY id DESC LIMIT 1').get(db.rowid(r.n, 0), db.rowid(r.n, Math.max(0, seq))) as { ts: number } | undefined)?.ts ?? 0;
}

// The time of the first event in a thread's file past what was read of it,
// by the start of its line; 0 if what was read isn't what's there now.
function firstTime(db: ProofIndex, r: Row): number | undefined {
  const at = r.offset;
  try {
    const fd = fs.openSync(db.file(r.id), 'r');
    try {
      if (at > 0 && db.mark(fd, at) !== r.mark) return 0;
      const buf = Buffer.alloc(TAIL_BYTES);
      const head = buf.toString('utf8', 0, fs.readSync(fd, buf, 0, buf.length, at));
      const line = head.slice(0, (head.indexOf('\n') + 1 || head.length + 1) - 1);
      const ts = Date.parse((JSON.parse(line) as { ts?: string }).ts ?? '');
      return Number.isNaN(ts) ? undefined : ts;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

// The time of each period no live segment has whole. One that's still held
// by a segment from before it was laid out (the open hour's, just closed) is
// all there as that was built: what changed since is dirt.
function uncovered(periods: readonly PeriodState[], live: readonly (Period & { id: string })[], builtAt: BuiltAt): Span[] {
  return periods.flatMap((p) => {
    if (p.covered || p.inParts || p.empty) return [];
    const holds = live.some((s) => builtAt[s.id] !== undefined && s.t0 <= p.t0 && (s.t1 === null || (p.t1 !== null && s.t1 >= p.t1)) && (s.t0 === p.t0 || p.last?.put === undefined));
    return holds ? [] : [{ from: p.t0, to: p.t1 ?? Infinity }];
  });
}

// The hours with something their segment lacks, each from the first of it.
function changed(db: ProofIndex): Span[] {
  const rows = db.read('SELECT d.hour, CASE WHEN g.dseq = d.dseq THEN g.lo END AS lo FROM dirt_hour d LEFT JOIN gap_hour g ON g.hour = d.hour').all() as { hour: number; lo: number | null }[];
  return rows.flatMap(({ hour, lo }) => {
    const [from, to] = hour < 0 ? [0, UNDATED_END] : [hour * 3_600_000, (hour + 1) * 3_600_000];
    const first = Math.max(from, lo ?? from);
    return first < to ? [{ from: first, to }] : [];
  });
}

function merged(spans: Span[]): Span[] {
  const out: Span[] = [];
  for (const s of [...spans].sort((a, b) => a.from - b.from)) {
    const last = out.at(-1);
    if (last && s.from <= last.to) last.to = Math.max(last.to, s.to);
    else out.push({ ...s });
  }
  return out;
}
