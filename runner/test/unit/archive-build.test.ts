// The runner's side of stage 3's index segments: the periods
// (archive-periods.ts), what Convex holds as the index records it
// (ArchiveIndex.confirm), the periods each cause touches, and `ze`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import zlib from 'node:zlib';
import path from 'node:path';
import { tmpDir } from '../helpers/tmp.ts';
import { ArchiveIndex, isLeftOutNote, leftOutNote, type Confirm } from '../../src/archive-index.ts';
import { MAX_BLOCK, MAX_EVENT } from '../../src/archive-limits.ts';
import { buildDir, buildExit, formatBuild, SegmentBuild, type BuildResult, type PeriodBuilt } from '../../src/archive-build.ts';
import { partsReader, SegmentReader, segmentTokens } from '../../src/archive-segment.ts';
import { firstOwnSeq } from '../../src/archive-format.ts';
import { periodOf, periodSpan, plan, stillPlanned, UNDATED_END } from '../../src/archive-periods.ts';
import { KnownValues } from '../../src/secret-values.ts';
import { redactSecrets } from '../../src/redaction.ts';

const NOW = Date.UTC(2026, 11, 19, 15, 30);
const A = '11111111-aaaa-4000-8000-000000000001';
const B = '22222222-bbbb-4000-8000-000000000002';
const SECRET = 'Zq7xW9pL2mN4vB8kR3tY';

type Ev = Record<string, unknown> & { type: string };
class Thread {
  seq = 0;
  readonly file: string;
  constructor(dir: string, id: string) {
    fs.mkdirSync(path.join(dir, id, 'blobs'), { recursive: true });
    this.file = path.join(dir, id, 'events.ndjson');
  }
  // Each event a day apart from `from`, unless it says its own ts.
  add(from: number, ...evs: Ev[]): number {
    for (const e of evs) {
      this.seq++;
      fs.appendFileSync(this.file, JSON.stringify({ seq: this.seq, ts: new Date(from + this.seq * 86_400_000).toISOString(), ...e }) + '\n');
    }
    return this.seq;
  }
}
const user = (text: string): Ev => ({ type: 'user.message', text, images: [] });

function open(o: { values?: string[]; holdMs?: number; dbFile?: string; threadsDir?: string; clock?: { t: number }; scrub?: (t: string) => string } = {}) {
  const home = tmpDir();
  const threadsDir = o.threadsDir ?? path.join(home, 'threads');
  const dbFile = o.dbFile ?? path.join(home, 'index.db');
  const known = new KnownValues({ env: {}, folders: false });
  known.adopt(o.values ?? []);
  const clock = o.clock ?? { t: NOW };
  // As the worker's: a piece its scrub masked a known value in says so
  // (`vm`, the newest epoch), which a rebuild keeps it by (S1b).
  let masked = 0;
  const index: ArchiveIndex = new ArchiveIndex({
    dbFile,
    threadsDir,
    holdMs: o.holdMs ?? 0,
    clock: () => clock.t,
    now: () => clock.t,
    scrub:
      o.scrub ??
      ((t) => {
        const m = known.mask(t);
        if (m !== t) masked = index.valuesEpoch();
        return redactSecrets(m).text;
      }),
    maskSpans: (t, b, a) => known.maskSpans(t, b, a),
    maskedBy: () => {
      const e = masked;
      masked = 0;
      return e;
    },
  });
  index.noteValues(known.values());
  const catchUp = (id: string) => {
    while (!index.catchUp(id, [], 1000).done);
  };
  return { home, threadsDir, dbFile, index, known, catchUp, clock };
}

// As piece B records a put: every period clean (nothing else clears dirt).
const clean = (index: ArchiveIndex) => index.db.exec('DELETE FROM dirt');
const dirty = (index: ArchiveIndex) => index.dirtyPeriods().map((p) => new Date(p.t0).toISOString().slice(0, 10));

test("periods: undated before 2024, closed months, this month's closed week blocks, the open block, today; -5, 0 and the future land in undated, undated and today", () => {
  const p = plan(NOW);
  const iso = (t: number | null) => (t === null ? null : new Date(t).toISOString().slice(0, 10));
  assert.deepEqual(p[0], { t0: 0, t1: UNDATED_END });
  assert.deepEqual([iso(p[1]!.t0), iso(p[1]!.t1)], ['2024-01-01', '2024-02-01']);
  assert.deepEqual(
    p.slice(-4).map((x) => [iso(x.t0), iso(x.t1)]),
    [
      ['2026-12-01', '2026-12-08'],
      ['2026-12-08', '2026-12-15'],
      ['2026-12-15', '2026-12-19'],
      ['2026-12-19', null],
    ],
  );
  assert.equal(p.length, 1 + 35 + 3 + 1, 'undated, 35 months, two closed blocks and the open one, today');
  for (let i = 1; i < p.length; i++) assert.equal(p[i]!.t0, p[i - 1]!.t1, 'no gaps, no overlaps');
  assert.equal(periodOf(p, -5).t0, 0);
  assert.equal(periodOf(p, 0).t0, 0);
  assert.equal(periodOf(p, NOW + 400 * 86_400_000).t1, null);
  // As a build's lines name them.
  assert.deepEqual([p[0]!, p[1]!, p.at(-2)!, p.at(-1)!].map(periodSpan), ['undated..2024-01-01', '2024-01-01..2024-02-01', '2026-12-15..2026-12-19', '2026-12-19..now']);
  // The first of a month: no blocks, last month closed. A block's first day: the block before is closed, none open.
  assert.deepEqual(plan(Date.UTC(2026, 11, 1, 9)).slice(-2).map((x) => iso(x.t0)), ['2026-11-01', '2026-12-01']);
  assert.deepEqual(plan(Date.UTC(2026, 11, 29, 9)).slice(-2).map((x) => [iso(x.t0), iso(x.t1)]), [['2026-12-22', '2026-12-29'], ['2026-12-29', null]]);
});

test('marks read before the rows are in, a build in between: the rows going in at or below the mark touch their periods', () => {
  const { index, threadsDir, catchUp } = open();
  index.confirm([{ id: A, through: 3, rev: 1 }]);
  assert.deepEqual(dirty(index), [], 'no rows yet: nothing to touch');
  const t = new Thread(threadsDir, A);
  t.add(Date.UTC(2026, 9, 1), user('one'), user('two'), user('three'), user('four'), user('five'));
  catchUp(A);
  // Seqs 1 to 3 (October 2nd to 4th) are what Convex holds: October's touched; 4 and 5 are past the mark.
  assert.deepEqual(dirty(index), ['2026-10-01']);
  clean(index);
  t.add(Date.UTC(2026, 11, 10), user('six'));
  catchUp(A);
  assert.deepEqual(dirty(index), [], 'past the mark: nothing Convex holds yet');
});

test("a thread's file read again (a new n): what Convex holds stays, and the delete and the inserts touch", () => {
  const { index, threadsDir, catchUp } = open();
  const t = new Thread(threadsDir, A);
  t.add(Date.UTC(2026, 9, 1), user('one'), user('two'));
  catchUp(A);
  index.confirm([{ id: A, through: 2, rev: 4 }]);
  clean(index);
  const n = (index.db.prepare('SELECT n FROM threads WHERE id = ?').get(A) as { n: number }).n;
  // Rewritten under it: another file, its first events another day.
  fs.writeFileSync(`${t.file}.tmp`, '');
  fs.renameSync(`${t.file}.tmp`, t.file);
  t.seq = 0;
  t.add(Date.UTC(2026, 10, 1), user('one again'), user('two again'));
  catchUp(A);
  assert.notEqual((index.db.prepare('SELECT n FROM threads WHERE id = ?').get(A) as { n: number }).n, n);
  assert.deepEqual(index.confirmedOf(A), { through: 2, rev: 4, holes: [] });
  assert.deepEqual(dirty(index), ['2026-10-01', '2026-11-01'], "the old rows' month (deleted) and the new ones' (inserted)");
});

test('a thread gone from a complete marks read goes to -1, touching all it held; a read cut off lowers nothing', () => {
  const { index, threadsDir, catchUp } = open();
  new Thread(threadsDir, A).add(Date.UTC(2026, 9, 1), user('one'), user('two'));
  new Thread(threadsDir, B).add(Date.UTC(2026, 10, 1), user('three'));
  catchUp(A);
  catchUp(B);
  index.confirm([
    { id: A, through: 2, rev: 1 },
    { id: B, through: 1, rev: 2 },
  ]);
  clean(index);
  index.confirm([{ id: B, through: 1, rev: 2 }]);
  assert.equal(index.confirmedOf(A)!.through, 2, 'not every mark read: says nothing of A');
  index.confirm([{ id: B, through: 1, rev: 2 }], { complete: true });
  assert.equal(index.confirmedOf(A)!.through, -1);
  assert.deepEqual(dirty(index), ['2026-10-01']);
});

test('holes changing touch the seqs whose state changed; a rev past the one known touches all it holds; the same answer again touches nothing', () => {
  const { index, threadsDir, catchUp } = open();
  new Thread(threadsDir, A).add(Date.UTC(2026, 6, 1), ...Array.from({ length: 70 }, (_, i) => user(`event ${i}`)));
  catchUp(A);
  index.confirm([{ id: A, through: 70, rev: 5 }]);
  clean(index);
  index.confirm([{ id: A, through: 70, rev: 5 }]);
  assert.deepEqual(dirty(index), []);
  // Seqs 33 to 35 (August 2nd to 4th) become a hole.
  index.confirm([{ id: A, through: 70, rev: 5, holes: [{ from: 33, to: 35 }] }]);
  assert.deepEqual(dirty(index), ['2026-08-01']);
  clean(index);
  // Mixed now (two joined): its state changed again.
  index.confirm([{ id: A, through: 70, rev: 5, holes: [{ from: 33, to: 35, mixed: true }] }]);
  assert.deepEqual(dirty(index), ['2026-08-01']);
  clean(index);
  // A rev this runner doesn't know of (a re-send it never heard about): everything up to the mark.
  index.confirm([{ id: A, through: 70, rev: 9, holes: [{ from: 33, to: 35, mixed: true }] }]);
  assert.deepEqual(dirty(index), ['2026-07-01', '2026-08-01', '2026-09-01']);
});

test('a lost dropText(T, 0) answer, then the same stretch sent again to the same mark: touched by the ok, and by the rev on a marks read', () => {
  const { index, threadsDir, catchUp } = open();
  new Thread(threadsDir, A).add(Date.UTC(2026, 9, 1), user('one'), user('two'), user('three'));
  catchUp(A);
  index.confirm([{ id: A, through: 3, rev: 1 }]);
  clean(index);
  // The drop's answer never came: the index still says 3. The re-send's ok says 3 again.
  index.confirm([{ id: A, through: 3, rev: 2 }], { stretch: { id: A, from: 0, to: 3 } });
  assert.deepEqual(dirty(index), ['2026-10-01'], 'by the ok, though the mark is where it was');
  clean(index);
  // Or that answer lost too: the next marks read sees its rev.
  index.confirm([{ id: A, through: 3, rev: 3 }]);
  assert.deepEqual(dirty(index), ['2026-10-01'], 'by the rev');
});

test("a row is known clean of the values known as it went in (`ze`), unless one was gone then", () => {
  const { index, threadsDir, catchUp } = open({ values: [SECRET] });
  new Thread(threadsDir, A).add(Date.UTC(2026, 9, 1), user(`key ${SECRET}`));
  catchUp(A);
  const ze = () => (index.db.prepare('SELECT ze FROM rows ORDER BY id').all() as { ze: number }[]).map((r) => r.ze);
  assert.deepEqual(ze(), [index.valuesEpoch()]);
  // A value gone (held for a while at a start): a row in now is known clean of nothing.
  const held = open({ values: [SECRET], holdMs: 60_000 });
  held.index.close();
  const again = open({ dbFile: held.dbFile, threadsDir: held.threadsDir, holdMs: 60_000 });
  new Thread(held.threadsDir, B).add(Date.UTC(2026, 9, 1), user('later'));
  again.catchUp(B);
  assert.deepEqual((again.index.db.prepare('SELECT ze FROM rows').all() as { ze: number }[]).map((r) => r.ze), [0]);
});

test('an index from before stage 3 opens without a rebuild: rows keep their text, `ze` 0, the new tables made', () => {
  const { index, threadsDir, catchUp, dbFile } = open();
  new Thread(threadsDir, A).add(Date.UTC(2026, 9, 1), user('one'));
  catchUp(A);
  // As stage 2 left it.
  index.db.exec('DROP INDEX rows_ts; DROP TABLE confirmed; DROP TABLE nums; DROP TABLE dirt; ALTER TABLE rows DROP COLUMN ze');
  index.close();
  const { index: again } = open({ dbFile, threadsDir });
  assert.deepEqual((again.db.prepare('SELECT ze FROM rows').all() as { ze: number }[]).map((r) => r.ze), [0]);
  assert.ok(again.db.prepare("SELECT 1 AS x FROM sqlite_master WHERE name = 'rows_ts'").get());
  assert.equal(again.search({ query: 'one' }).threads.length, 1, 'not built again');
});

// ---- the build (archive-build.ts)

const C = '33333333-cccc-4000-8000-000000000003';
const NUMS: Record<string, number> = { [A]: 1, [B]: 2 };

// What the upload's answers do: `sent` as it went up, then Convex's mark.
function held(index: ArchiveIndex, marks: Confirm[]): void {
  for (const m of marks) index.noteSent(m.id, m.through);
  index.confirm(marks);
}

type Built = { r: BuildResult; dir: string; keep: string; buildGen: number };
// A build as the worker runs it, a slice of `sliceMs` at a time (0: one piece
// of work a slice), `between` after each; the segments kept to read back.
// `atEnd`: after the last slice, before the end's check (finish).
function build(index: ArchiveIndex, dbFile: string, o: { at?: number; now?: number; nums?: Record<string, number>; sliceMs?: number; between?: (slice: number) => void; atEnd?: () => void; limits?: { maxBlock: number; maxEvent: number } } = {}): Built {
  const periods = o.at !== undefined ? [periodOf(plan(o.now ?? NOW), o.at)] : index.dirtyPeriods(o.now ?? NOW);
  const snap = index.buildSnapshot(periods);
  if ('wait' in snap) throw new Error(`held for ${snap.wait} ms`);
  for (const p of snap.periods) for (const t of p.threads) t.num ??= (o.nums ?? NUMS)[t.id];
  const keep = path.join(tmpDir(), 'kept');
  const dir = buildDir(dbFile);
  const b = new SegmentBuild(index, snap, { dir, runnerId: 'laptop000001', ...(o.limits ? { limits: o.limits } : {}) });
  for (let i = 0; ; i++) {
    const r = b.step(o.sliceMs ?? 1000);
    if (r && 'ready' in r) {
      o.atEnd?.();
      return { r: b.finish(keep), dir, keep, buildGen: snap.buildGen };
    }
    if (r) return { r, dir, keep, buildGen: snap.buildGen };
    o.between?.(i);
  }
}
const periodsOf = (r: BuildResult): PeriodBuilt[] => {
  assert.ok('periods' in r, JSON.stringify(r));
  return r.periods;
};
async function reader(keep: string, t0: number): Promise<SegmentReader> {
  return SegmentReader.open(
    partsReader(async (part, start, end) => {
      const f = fs.readFileSync(path.join(keep, `${t0}.${part}`));
      return new Uint8Array(f.subarray(start, end));
    }),
  );
}
// Each posting as "num:seq".
async function hits(seg: SegmentReader, word: string): Promise<string[]> {
  const p = await seg.lookup(word);
  return p ? [...p.hi].map((hi, i) => `${hi}:${Math.floor(p.lo[i]! / 256)}`) : [];
}
const maxZe = (index: ArchiveIndex) => (index.db.prepare('SELECT max(ze) AS z FROM rows').get() as { z: number }).z;

test("a build takes only what Convex holds: up to the mark, in no hole (a mixed one neither), no private thread, none without a number; its files go", async () => {
  const { index, threadsDir, catchUp, dbFile } = open();
  const OCT = Date.UTC(2026, 9, 1);
  new Thread(threadsDir, A).add(OCT, user('alpha one'), user('bravo two'), user('charlie three'), user('delta four'), user('echo five'));
  new Thread(threadsDir, B).add(OCT, user('foxtrot private'));
  new Thread(threadsDir, C).add(OCT, user('golf numberless'));
  for (const id of [A, B, C]) catchUp(id);
  held(index, [
    { id: A, through: 4, rev: 1, holes: [{ from: 2, to: 2 }, { from: 3, to: 3, mixed: true }] },
    { id: B, through: 1, rev: 1 },
    { id: C, through: 1, rev: 1 },
  ]);
  index.exclude(B);
  const { r, dir, keep, buildGen } = build(index, dbFile, { sliceMs: 0 });
  const [oct] = periodsOf(r);
  assert.equal(periodsOf(r).length, 1);
  assert.deepEqual([oct!.t0, oct!.threads, oct!.noNum], [OCT, 2, 1], 'A, and C left out with no number; B gone with its rows');
  assert.ok(!fs.existsSync(dir), 'the temporary files went');
  assert.ok(fs.existsSync(path.join(keep, `${OCT}.0`)));
  const seg = await reader(keep, OCT);
  assert.deepEqual(await hits(seg, 'alpha'), ['1:1']);
  assert.deepEqual(await hits(seg, 'bravo'), [], 'in a plain hole');
  assert.deepEqual(await hits(seg, 'charlie'), [], 'a mixed hole may not hold it');
  assert.deepEqual(await hits(seg, 'delta'), ['1:4']);
  assert.deepEqual(await hits(seg, 'echo'), [], 'past the mark');
  assert.deepEqual(await hits(seg, 'foxtrot'), []);
  assert.deepEqual(await hits(seg, 'golf'), []);
  // Exact search equals a scan of what went in.
  const rows = index.db.prepare('SELECT id, z FROM rows WHERE id >> 32 = (SELECT n FROM threads WHERE id = ?) ORDER BY id').all(A) as { id: number; z: Uint8Array }[];
  for (const word of ['one', 'two', 'three', 'four', 'five']) {
    const scan = rows
      .filter((x) => [1, 4].includes(Math.floor((x.id % 2 ** 32) / 256)) && segmentTokens(index.rowText(x.id)!.raw).includes(word))
      .map((x) => `1:${Math.floor((x.id % 2 ** 32) / 256)}`);
    assert.deepEqual(await hits(seg, word), scan, word);
  }
  assert.ok(maxZe(index) <= buildGen);
  assert.deepEqual(dirty(index), ['2026-10-01'], "thrown away (piece B records a put): still dirty");
});

test('values changing between two slices stop the build: nothing kept, and no `ze` above the build\'s epoch', () => {
  const { index, threadsDir, catchUp, dbFile, known } = open({ values: [SECRET] });
  new Thread(threadsDir, A).add(Date.UTC(2026, 9, 1), ...Array.from({ length: 600 }, (_, i) => user(`row ${i} words`)));
  catchUp(A);
  held(index, [{ id: A, through: 600, rev: 1 }]);
  // Rows with ze 0 (from before stage 3), so the build masks and stamps them.
  index.db.exec('UPDATE rows SET ze = 0');
  const LATER = 'Pw4nX8qL3zT6vK9mB2rY';
  const { r, dir, keep, buildGen } = build(index, dbFile, {
    sliceMs: 0,
    between: (i) => {
      if (i !== 1) return;
      known.adopt([SECRET, LATER]);
      index.noteValues(known.values());
    },
  });
  assert.ok('aborted' in r, JSON.stringify(r));
  assert.ok(!fs.existsSync(dir) && !fs.existsSync(keep));
  assert.ok(maxZe(index) <= buildGen);
  assert.ok((index.db.prepare('SELECT count(*) AS c FROM rows WHERE ze = ?').get(buildGen) as { c: number }).c > 0, 'the rows masked before it stopped are stamped, at the epoch they were masked with');
  assert.ok(index.valuesEpoch() > buildGen);
});

test('a value gone at a start holds the build; once forgotten it builds; back again, the rows a build found clean are masked for it', async () => {
  const V = 'Vk3mR8pX2qL7wN5tZ9bJ';
  const W = 'Wd6nT2xQ8pL4vR9mK3zH';
  const first = open({ values: [V, W], holdMs: 60_000 });
  first.index.close();
  const clock = { t: NOW };
  const { index, threadsDir, catchUp, dbFile, known } = open({ dbFile: first.dbFile, threadsDir: first.threadsDir, values: [W], holdMs: 60_000, clock });
  const OCT = Date.UTC(2026, 9, 1);
  // In while V is gone: the scrub doesn't know it, so it's kept as written.
  new Thread(threadsDir, A).add(OCT, user(`plain ${V} words`));
  catchUp(A);
  held(index, [{ id: A, through: 1, rev: 1 }]);
  assert.ok('wait' in index.buildSnapshot([{ t0: OCT, t1: Date.UTC(2026, 10, 1) }]), 'held while a value is gone');
  clock.t += 61_000;
  const one = build(index, dbFile);
  assert.deepEqual(await hits(await reader(one.keep, OCT), V.toLowerCase()), ['1:1'], 'not a value known now');
  // Back: newer than the build that found the row clean, so masked.
  known.adopt([W, V]);
  index.noteValues(known.values());
  assert.ok(index.valuesEpoch() > one.buildGen);
  const two = build(index, dbFile);
  const seg = await reader(two.keep, OCT);
  assert.deepEqual(await hits(seg, V.toLowerCase()), []);
  assert.deepEqual(await hits(seg, 'plain'), ['1:1']);
  assert.equal(periodsOf(two.r)[0]!.masked, 1);
});

test('a random sweep: wherever a row says it is clean of the values known (`ze` ≥ the newest), masking it changes nothing', () => {
  // mulberry32
  let seed = 7;
  const rand = (n: number) => {
    seed = (seed + 0x6d2b79f5) | 0;
    let x = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) % n;
  };
  const pool = Array.from({ length: 12 }, (_, i) => `Sv${i}q7xW9pL2mN4vB8kR3t${i}`);
  const { index, threadsDir, catchUp, dbFile, known } = open({ values: [] });
  const t = new Thread(threadsDir, A);
  let checked = 0;
  for (let round = 0; round < 40; round++) {
    const op = rand(4);
    if (op === 0) {
      known.adopt(pool.filter(() => rand(3) === 0));
      index.noteValues(known.values());
    } else if (op === 1) {
      t.add(Date.UTC(2026, 9, 1), ...Array.from({ length: 1 + rand(4) }, () => user(`text ${rand(3) ? 'plain' : pool[rand(pool.length)]} and ${rand(3) ? 'words' : pool[rand(pool.length)]}`)));
      catchUp(A);
      held(index, [{ id: A, through: t.seq, rev: round }]);
    } else {
      const change = op === 3;
      build(index, dbFile, {
        sliceMs: 0,
        between: () => {
          if (!change || rand(2)) return;
          known.adopt(pool.filter(() => rand(2) === 0));
          index.noteValues(known.values());
        },
      });
    }
    const newest = (index.db.prepare('SELECT max(epoch) AS e FROM vals WHERE present = 1').get() as { e: number | null }).e ?? 0;
    for (const r of index.db.prepare('SELECT id, z, ze FROM rows WHERE z IS NOT NULL').all() as { id: number; z: Uint8Array; ze: number }[]) {
      if (r.ze < newest) continue;
      const raw = index.rowText(r.id)!.raw;
      assert.equal(known.mask(raw), raw, `round ${round}`);
      checked++;
    }
  }
  assert.ok(checked > 20, `${checked} rows checked`);
});

test("a left-out note is never in a segment, and the note and its test agree", async () => {
  assert.ok(isLeftOutNote(leftOutNote(false, 12, 'it has more pieces than an event can')));
  assert.ok(isLeftOutNote(leftOutNote(true, 0, 'nowhere in it could be cut without maybe splitting a secret')));
  assert.ok(!isLeftOutNote(`say ${leftOutNote(false, 1, 'x')}`));
  // A scrub that makes runs of k one k: nowhere in the blob cuts cleanly, so most of it is a note.
  const { index, threadsDir, catchUp, dbFile } = open({ scrub: (x) => x.replace(/k{2,}/g, 'k') });
  const OCT = Date.UTC(2026, 9, 1);
  const t = new Thread(threadsDir, A);
  fs.writeFileSync(path.join(threadsDir, A, 'blobs', 'r1.txt'), 'k'.repeat(6 * 1024 * 1024));
  t.add(OCT, { type: 'tool.call', itemId: 'r1', name: 'Bash', kind: 'command', title: 'Bash', input: { command: 'cat zebrafish' } }, { type: 'tool.result', itemId: 'r1', ok: true, text: 'kkk', truncated: true, blobPath: 'r1.txt', images: [] });
  catchUp(A);
  held(index, [{ id: A, through: 2, rev: 1 }]);
  const notes = (index.db.prepare('SELECT id, z FROM rows WHERE z IS NOT NULL').all() as { id: number; z: Uint8Array }[]).filter((r) => isLeftOutNote(index.rowText(r.id)!.raw));
  assert.equal(notes.length, 1, 'the note is a row of its own');
  const { r, keep } = build(index, dbFile);
  const seg = await reader(keep, OCT);
  assert.deepEqual(await hits(seg, 'zebrafish'), ['1:1']);
  for (const word of ['rest', 'output', 'nowhere', 'splitting']) assert.deepEqual(await hits(seg, word), [], word);
  assert.equal(periodsOf(r)[0]!.docs, 1, 'the call alone: the note is all there is of the result');
});

// ---- review round 1: what a segment may hold (archive-build.ts, the rule)

const call = (itemId: string, name: string, input: Record<string, unknown>): Ev => ({ type: 'tool.call', itemId, name, kind: 'command', title: name, input });
const result = (itemId: string, text: string): Ev => ({ type: 'tool.result', itemId, ok: true, text, truncated: false, images: [] });
const diff = (itemId: string, file: string, line: string): Ev => ({ type: 'edit.diff', itemId, path: file, hunks: [{ oldStart: 1, oldLines: 0, newStart: 1, newLines: 1, lines: [`+${line}`] }] });
const turnEnd: Ev = { type: 'turn.completed', turnId: 't' };
const OCT = Date.UTC(2026, 9, 1);

// A thread of 40 events in October, held by Convex to its end, built a piece of work a slice.
function busy() {
  const o = open();
  const t = new Thread(o.threadsDir, A);
  t.add(OCT, ...Array.from({ length: 40 }, (_, i) => user(`plain words ${i}`)));
  o.catchUp(A);
  held(o.index, [{ id: A, through: 40, rev: 1 }]);
  return { ...o, t };
}

for (const [what, cause] of [
  ['a rewind', (o: ReturnType<typeof busy>) => (o.t.add(OCT, { type: 'thread.rewound', fromSeq: 30, toSeq: 40 }), o.catchUp(A))],
  ['a cut', (o: ReturnType<typeof busy>) => { while (!o.index.catchUp(A, [{ from: 35, to: 36 }], 1000).done); }],
  ['a thread dropped', (o: ReturnType<typeof busy>) => o.index.drop(A)],
  ["Convex's mark lowered", (o: ReturnType<typeof busy>) => o.index.confirm([{ id: A, through: 20, rev: 2 }])],
  ['a hole', (o: ReturnType<typeof busy>) => o.index.confirm([{ id: A, through: 40, rev: 1, holes: [{ from: 38, to: 39 }] }])],
] as const) {
  test(`${what} between two slices stops the build: nothing of it is kept`, () => {
    const o = busy();
    const { r, keep } = build(o.index, o.dbFile, { sliceMs: 0, between: (i) => i === 3 && cause(o) });
    assert.ok('aborted' in r, JSON.stringify(r));
    assert.ok(!fs.existsSync(keep));
  });
}

test('a tool withheld at last (given out at its turn end, then a diff of a secret file) between two slices stops the build', () => {
  const o = open();
  const t = new Thread(o.threadsDir, A);
  t.add(OCT, ...Array.from({ length: 20 }, (_, i) => user(`plain words ${i}`)), call('p1', 'apply_patch', { patch: 'add moosevalue' }), turnEnd);
  o.catchUp(A);
  held(o.index, [{ id: A, through: t.seq, rev: 1 }]);
  const { r } = build(o.index, o.dbFile, {
    sliceMs: 0,
    between: (i) => {
      if (i !== 2) return;
      t.add(OCT, diff('p1', '/repo/.env', 'SECRET=moosevalue'), result('p1', 'patched'));
      o.catchUp(A);
    },
  });
  assert.ok('aborted' in r, JSON.stringify(r));
});

test('rows going in, or the mark rising, between slices change nothing: the build is an older view, still true', async () => {
  const o = busy();
  const { r, keep } = build(o.index, o.dbFile, {
    sliceMs: 0,
    between: (i) => {
      if (i !== 3) return;
      o.t.add(OCT, user('newer zebrafish'));
      o.catchUp(A);
      held(o.index, [{ id: A, through: 41, rev: 2 }]);
    },
  });
  const seg = await reader(keep, OCT);
  assert.deepEqual(await hits(seg, 'plain'), Array.from({ length: 30 }, (_, i) => `1:${i + 1}`));
  assert.deepEqual(await hits(seg, 'zebrafish'), [], 'past the snapshot');
  assert.equal(periodsOf(r).length, 2, 'October and November');
});

test('a thread made private between two slices, or between the last slice and the end, stops the build', () => {
  for (const when of ['between', 'atEnd'] as const) {
    const o = busy();
    new Thread(o.threadsDir, B).add(OCT, user('other'));
    o.catchUp(B);
    held(o.index, [{ id: B, through: 1, rev: 1 }]);
    const { r } = build(o.index, o.dbFile, { sliceMs: 0, ...(when === 'between' ? { between: (i: number) => i === 3 && o.index.exclude(B) } : { atEnd: () => o.index.exclude(B) }) });
    assert.ok('aborted' in r, `${when}: ${JSON.stringify(r)}`);
  }
});

test('a value learned after the last slice (sent before the end) stops the build', () => {
  const o = busy();
  const { r } = build(o.index, o.dbFile, {
    atEnd: () => {
      o.known.adopt(['Pw4nX8qL3zT6vK9mB2rY']);
      o.index.noteValues(o.known.values());
    },
  });
  assert.ok('aborted' in r, JSON.stringify(r));
});

test("a moved-in thread: nothing before its move-in note is in a segment, read back from it; the upload's first seq is the same", async () => {
  const o = open();
  const t = new Thread(o.threadsDir, A);
  t.add(OCT, user('theirs before'), user('theirs again'), { type: 'system.note', text: 'Moved from the laptop' }, user('mine after'));
  o.catchUp(A);
  held(o.index, [{ id: A, through: 4, rev: 1 }]);
  const { keep } = build(o.index, o.dbFile);
  const seg = await reader(keep, OCT);
  assert.deepEqual(await hits(seg, 'theirs'), []);
  assert.deepEqual(await hits(seg, 'mine'), ['1:4']);
  assert.deepEqual(await hits(seg, 'laptop'), ['1:3'], 'the note is its own');
  assert.equal(firstOwnSeq(o.index.uploadState().find((x) => x.id === A)!.movedIn), 3);
});

// A thread whose file is only part read, a line a call.
function partRead(o: ReturnType<typeof open>, id: string, lines: number): void {
  for (let i = 0; i < lines; i++) o.index.catchUp(id, [], 0);
  assert.equal(o.index.uploadState().find((x) => x.id === id)!.whole, false);
}

test('a thread only part read when the build starts is in no segment: its move-in note, a rewind or a withhold may be in the part not read', async () => {
  for (const what of ['moved in', 'rewound', 'withheld'] as const) {
    const o = open();
    new Thread(o.threadsDir, B).add(OCT, user('other words'));
    o.catchUp(B);
    const t = new Thread(o.threadsDir, A);
    if (what === 'moved in') t.add(OCT, user('theirs before'), user('theirs again'), { type: 'system.note', text: 'Moved from the laptop' }, user('mine after'));
    else if (what === 'rewound') t.add(OCT, user('theirs before'), user('theirs again'), { type: 'thread.rewound', fromSeq: 1, toSeq: 2 }, user('mine after'));
    else t.add(OCT, call('p1', 'apply_patch', { patch: 'add theirs' }), turnEnd, diff('p1', '/repo/.env', 'SECRET=theirs'), result('p1', 'patched'));
    partRead(o, A, 2);
    held(o.index, [{ id: A, through: t.seq, rev: 1 }, { id: B, through: 1, rev: 1 }]);
    const { r, keep } = build(o.index, o.dbFile);
    const seg = await reader(keep, OCT);
    assert.deepEqual(await hits(seg, 'theirs'), [], `${what}: its words`);
    assert.deepEqual(await hits(seg, 'other'), ['2:1'], `${what}: the whole one`);
    assert.equal(periodsOf(r)[0]!.threads, 1, `${what}: threads`);
  }
});

test('a newer move-in note on a whole thread (moved away and back) between two slices stops the build', () => {
  const o = busy();
  const { r } = build(o.index, o.dbFile, {
    sliceMs: 0,
    between: (i) => {
      if (i !== 3) return;
      o.t.add(OCT, { type: 'system.note', text: 'Moved from the laptop' });
      o.catchUp(A);
    },
  });
  assert.ok('aborted' in r, JSON.stringify(r));
});

test('a thread with something owed to Convex (a rewind not dropped yet, a file read again) is in no segment until the upload has done it', async () => {
  for (const what of ['redo', 'again'] as const) {
    const o = busy();
    new Thread(o.threadsDir, B).add(OCT, user('other words'));
    o.catchUp(B);
    held(o.index, [{ id: B, through: 1, rev: 1 }]);
    if (what === 'redo') {
      o.t.add(OCT, { type: 'thread.rewound', fromSeq: 39, toSeq: 40 });
      o.catchUp(A);
    } else {
      fs.writeFileSync(o.t.file, '');
      o.t.seq = 0;
      o.t.add(OCT, ...Array.from({ length: 30 }, (_, i) => user(`plain words again ${i}`)));
      o.catchUp(A);
    }
    const st = o.index.uploadState().find((x) => x.id === A)!;
    assert.ok(what === 'redo' ? st.redo !== undefined : st.again, what);
    const { r, keep } = build(o.index, o.dbFile);
    const seg = await reader(keep, OCT);
    assert.deepEqual(await hits(seg, 'plain'), [], `${what}: its words`);
    assert.deepEqual(await hits(seg, 'other'), ['2:1'], `${what}: the other`);
    assert.equal(periodsOf(r)[0]!.threads, 1, `${what}: threads`);
  }
});

test('once the upload has done what was owed (redo, again), the days of all a build may take of the thread are touched, so a period built without it is built again', () => {
  const o = busy();
  o.t.add(OCT, { type: 'thread.rewound', fromSeq: 39, toSeq: 40 });
  o.catchUp(A);
  const st = o.index.uploadState().find((x) => x.id === A)!;
  assert.ok(st.redo !== undefined);
  clean(o.index);
  o.index.clearRedo(A, st.redo);
  assert.deepEqual(dirty(o.index), ['2026-10-01', '2026-11-01'], 'seqs 1 to 38 still there, 31 on in November');
  clean(o.index);
  o.index.clearRedo(A, st.redo);
  assert.deepEqual(dirty(o.index), [], 'nothing cleared: nothing touched');
});

test("S4b: a build left to its own limits takes the ones the upload gives chunk (archive-upload.ts: MAX_BLOCK and MAX_EVENT)", () => {
  const o = busy();
  const snap = o.index.buildSnapshot(o.index.dirtyPeriods(NOW));
  assert.ok(!('wait' in snap));
  const b = new SegmentBuild(o.index, snap, { dir: buildDir(o.dbFile), runnerId: 'r' });
  assert.deepEqual((b as unknown as { limits: unknown }).limits, { maxBlock: MAX_BLOCK, maxEvent: MAX_EVENT });
});

test('a --keep folder loosened during the build is refused as the files go in', { skip: process.platform === 'win32' && 'file modes are POSIX only; Windows has no 0600/0700' }, () => {
  const o = busy();
  const snap = o.index.buildSnapshot(o.index.dirtyPeriods(NOW));
  assert.ok(!('wait' in snap));
  for (const p of snap.periods) for (const x of p.threads) x.num = 1;
  const b = new SegmentBuild(o.index, snap, { dir: buildDir(o.dbFile), runnerId: 'r' });
  while (!b.step(1000));
  const loose = path.join(tmpDir(), 'loose');
  fs.mkdirSync(loose);
  fs.chmodSync(loose, 0o755);
  const f = b.finish(loose);
  assert.ok('failed' in f && /opened by others/.test(f.failed), JSON.stringify(f));
  assert.deepEqual(fs.readdirSync(loose), []);
});

test('a newer move-in note touches the days of what Convex holds that is now before it, so a period built before is built again', () => {
  const o = busy();
  clean(o.index);
  o.t.add(Date.UTC(2026, 11, 1), { type: 'system.note', text: 'Moved from the laptop' });
  o.catchUp(A);
  assert.ok(dirty(o.index).includes('2026-10-01'), JSON.stringify(dirty(o.index)));
});

test('the move-in note never moves back: a lower seq after it, or the state read again, leaves it where it was', () => {
  const o = open();
  const t = new Thread(o.threadsDir, A);
  t.add(OCT, user('one'), user('two'), { type: 'system.note', text: 'Moved from the laptop' });
  fs.appendFileSync(t.file, JSON.stringify({ seq: 2, ts: new Date(OCT).toISOString(), type: 'system.note', text: 'Moved from the desktop' }) + '\n');
  o.catchUp(A);
  const movedIn = () => o.index.uploadState().find((x) => x.id === A)!.movedIn;
  assert.equal(movedIn(), 3);
  // Its state forgotten, read again from the start up to where it was.
  (o.index as unknown as { states: Map<string, unknown> }).states.clear();
  t.seq = 3;
  t.add(OCT, user('three'));
  o.catchUp(A);
  assert.equal(movedIn(), 3);
});

test("only an answer about this runner's own mark changes what the index holds Convex has: a stale or mid-move one without rev leaves the mark and its holes", () => {
  const o = open();
  new Thread(o.threadsDir, A).add(OCT, ...Array.from({ length: 10 }, (_, i) => user(`w ${i}`)));
  o.catchUp(A);
  o.index.confirm([{ id: A, through: 9, rev: 3, holes: [{ from: 2, to: 4 }] }]);
  const was = o.index.confirmedOf(A);
  // addText's stale answer about another runner's mark, a mid-move textThread or dropText: throughSeq and nothing else.
  o.index.confirm([{ id: A, through: 7 }]);
  o.index.confirm([{ id: A, through: 12 }]);
  assert.deepEqual(o.index.confirmedOf(A), was);
  // Our own mark, holes not spoken of: they stay.
  o.index.confirm([{ id: A, through: 9, rev: 3 }]);
  assert.deepEqual(o.index.confirmedOf(A)!.holes, [{ from: 2, to: 4 }]);
  // Nothing held at all (no mark): only ever less.
  o.index.confirm([{ id: A, through: -1 }]);
  assert.equal(o.index.confirmedOf(A)!.through, -1);
});

test('dirt is by day: across a UTC midnight and a month end a build takes the periods of the day it runs, never the layout of the day of the touch', () => {
  const clock = { t: Date.UTC(2026, 11, 18, 23, 0) };
  const o = open({ clock });
  const t = new Thread(o.threadsDir, A);
  // Seq 1 on Dec 18, seq 2 on Nov 30 (each its own ts).
  fs.appendFileSync(t.file, JSON.stringify({ seq: 1, ts: new Date(Date.UTC(2026, 11, 18, 22)).toISOString(), type: 'user.message', text: 'late', images: [] }) + '\n');
  fs.appendFileSync(t.file, JSON.stringify({ seq: 2, ts: new Date(Date.UTC(2026, 10, 30, 22)).toISOString(), type: 'user.message', text: 'month end', images: [] }) + '\n');
  o.catchUp(A);
  held(o.index, [{ id: A, through: 2, rev: 1 }]);
  const iso = (x: number | null) => (x === null ? null : new Date(x).toISOString().slice(0, 10));
  const span = (now: number) => o.index.dirtyPeriods(now).map((p) => [iso(p.t0), iso(p.t1)]);
  assert.deepEqual(span(clock.t), [['2026-11-01', '2026-12-01'], ['2026-12-18', null]], 'that day: Dec 18 is today');
  assert.deepEqual(span(Date.UTC(2026, 11, 19, 1)), [['2026-11-01', '2026-12-01'], ['2026-12-15', '2026-12-19']], 'past midnight: its week block');
  assert.deepEqual(span(Date.UTC(2027, 0, 1, 1)), [['2026-11-01', '2026-12-01'], ['2026-12-01', '2027-01-01']], 'past the month end: its month');
  const { r } = build(o.index, o.dbFile, { now: Date.UTC(2027, 0, 1, 1) });
  assert.deepEqual(periodsOf(r).map((p) => [iso(p.t0), iso(p.t1)]), [['2026-11-01', '2026-12-01'], ['2026-12-01', '2027-01-01']]);
});

test('a period with no words to index writes no segment, and says it is empty', () => {
  const o = open();
  new Thread(o.threadsDir, A).add(OCT, user('alpha'));
  o.catchUp(A);
  held(o.index, [{ id: A, through: 1, rev: 1 }]);
  const { r, keep } = build(o.index, o.dbFile, { nums: {} });
  const [p] = periodsOf(r);
  assert.deepEqual([p!.empty, p!.noNum, p!.parts, p!.bytes], [true, 1, 0, 0]);
  assert.deepEqual(fs.existsSync(keep) ? fs.readdirSync(keep) : [], []);
});

test('kept segments are 0600 in a 0700 folder; a move that fails leaves none of the set there, and says so', { skip: process.platform === 'win32' && 'file modes are POSIX only; Windows has no 0600/0700' }, () => {
  const o = busy();
  const { r, keep } = build(o.index, o.dbFile);
  assert.ok('kept' in r);
  assert.equal(fs.statSync(keep).mode & 0o777, 0o700);
  for (const f of fs.readdirSync(keep)) assert.equal(fs.statSync(path.join(keep, f)).mode & 0o777, 0o600);
  // The build folder too, while a build runs.
  const snap = o.index.buildSnapshot(o.index.dirtyPeriods(NOW));
  assert.ok(!('wait' in snap));
  for (const p of snap.periods) for (const t of p.threads) t.num = 1;
  const b = new SegmentBuild(o.index, snap, { dir: buildDir(o.dbFile), runnerId: 'r' });
  assert.equal(fs.statSync(buildDir(o.dbFile)).mode & 0o777, 0o700);
  while (!b.step(1000));
  // A file of that name in the way: nothing moved.
  const dest = path.join(tmpDir(), 'k');
  fs.mkdirSync(dest, { mode: 0o700 });
  fs.writeFileSync(path.join(dest, `${OCT}.0`), 'mine');
  const f = b.finish(dest);
  assert.ok('failed' in f && /none of this period's were kept/.test(f.failed), JSON.stringify(f));
  assert.deepEqual(fs.readdirSync(dest), [`${OCT}.0`]);
  assert.equal(fs.readFileSync(path.join(dest, `${OCT}.0`), 'utf8'), 'mine');
  assert.ok(!fs.existsSync(buildDir(o.dbFile)));
});

test('--keep across volumes: each file is made 0600 from the start and the build folder emptied', { skip: process.platform === 'win32' && 'file modes are POSIX only; Windows has no 0600/0700' }, (t) => {
  const o = busy();
  const run = () => {
    const snap = o.index.buildSnapshot(o.index.dirtyPeriods(NOW));
    assert.ok(!('wait' in snap));
    for (const p of snap.periods) for (const x of p.threads) x.num = 1;
    const b = new SegmentBuild(o.index, snap, { dir: buildDir(o.dbFile), runnerId: 'r' });
    while (!b.step(1000));
    return b;
  };
  // Another volume: rename can't, so each file is written anew. Every file
  // seen as it's first there is 0600, even from a looser one in the build folder.
  const b = run();
  for (const x of fs.readdirSync(buildDir(o.dbFile))) fs.chmodSync(path.join(buildDir(o.dbFile), x), 0o644);
  const keep = path.join(tmpDir(), 'far');
  const seen: number[] = [];
  const realOpen = fs.openSync;
  t.mock.method(fs, 'renameSync', () => {
    throw Object.assign(new Error('cross-device link'), { code: 'EXDEV' });
  });
  // Each file made in the folder, as it's first there (and after, before anything could change it).
  t.mock.method(fs, 'openSync', (p: string, flags: string, mode?: number) => {
    const fd = realOpen(p, flags, mode);
    if (String(p).startsWith(keep)) seen.push(fs.fstatSync(fd).mode & 0o777);
    return fd;
  });
  const k = b.finish(keep);
  t.mock.restoreAll();
  assert.ok('kept' in k, JSON.stringify(k));
  assert.ok(seen.length > 0 && seen.every((m) => m === 0o600), JSON.stringify(seen));
  for (const x of fs.readdirSync(keep)) assert.equal(fs.statSync(path.join(keep, x)).mode & 0o777, 0o600);
  assert.ok(fs.readdirSync(keep).length > 0);
  assert.ok(!fs.existsSync(buildDir(o.dbFile)));
});

test("a build reads a row's text in one piece of zlib's output when it's ASCII, and reads it right when it isn't", () => {
  const { threadsDir, index, catchUp } = open();
  const t = new Thread(threadsDir, A);
  const ascii = 'plain words '.repeat(4000);
  const wide = 'grüße 🦊 '.repeat(4000);
  t.add(NOW - 10 * 86_400_000, user(ascii), user(wide));
  catchUp(A);
  const sizes: number[] = [];
  const inflate = zlib.inflateRawSync;
  zlib.inflateRawSync = ((buf: zlib.InputType, o?: zlib.ZlibOptions) => (sizes.push(o?.chunkSize ?? zlib.constants.Z_DEFAULT_CHUNK), inflate(buf, o))) as typeof zlib.inflateRawSync;
  try {
    const rows = index.db.prepare('SELECT id, len FROM rows WHERE z IS NOT NULL ORDER BY id').all() as { id: number; len: number }[];
    const texts = rows.map((r) => index.rowText(r.id)!.raw);
    assert.ok(texts.join('').includes(ascii.slice(0, 20_000)) && texts.join('').includes(wide.slice(0, 20_000)));
    for (const [i, r] of rows.entries()) assert.ok(sizes[i]! >= r.len, `row ${i}: ${r.len} characters, output in ${sizes[i]}-byte pieces`);
  } finally {
    zlib.inflateRawSync = inflate;
  }
});

test("a period laid out before a UTC midnight or a month end is stale after it: today, the open block and a week's blocks; a closed month isn't", () => {
  const at = (iso: string) => Date.parse(iso);
  const before = at('2026-12-07T23:59:59Z');
  const p = plan(before);
  const iso = (x: { t0: number; t1: number | null }) => `${new Date(x.t0).toISOString().slice(0, 10)}..${x.t1 === null ? 'now' : new Date(x.t1).toISOString().slice(0, 10)}`;
  const after = at('2026-12-08T00:00:01Z');
  assert.deepEqual(p.filter((x) => !stillPlanned(x, after)).map(iso), ['2026-12-01..2026-12-07', '2026-12-07..now']);
  assert.ok(p.every((x) => stillPlanned(x, before)));
  // A month end: every block of November and today merge into the month.
  const nov = plan(at('2026-11-30T23:59:59Z'));
  const dec = at('2026-12-01T00:00:01Z');
  assert.deepEqual(nov.filter((x) => !stillPlanned(x, dec)).map(iso), ['2026-11-01..2026-11-08', '2026-11-08..2026-11-15', '2026-11-15..2026-11-22', '2026-11-22..2026-11-29', '2026-11-29..2026-11-30', '2026-11-30..now']);
  assert.ok(stillPlanned({ t0: at('2026-10-01T00:00:00Z'), t1: at('2026-11-01T00:00:00Z') }, dec), 'a closed month stays');
});

test("tb archive build's exit code: 1 when it failed, or built nothing and gave a period up; 0 otherwise", () => {
  const built = { t0: 0, t1: 1, threads: 1 } as PeriodBuilt;
  const empty = { ...built, empty: true } as PeriodBuilt;
  const gaveUp = [{ t0: 1, t1: 2, why: 'changed' }];
  assert.equal(buildExit({ failed: 'x' }), 1);
  assert.equal(buildExit({ buildSeq: 0, periods: [], gaveUp }), 1);
  assert.equal(buildExit({ buildSeq: 1, periods: [empty], gaveUp }), 1);
  assert.equal(buildExit({ buildSeq: 1, periods: [built], gaveUp }), 0);
  assert.equal(buildExit({ buildSeq: 1, periods: [empty] }), 0);
  assert.equal(buildExit({ buildSeq: 0, periods: [] }), 0);
});

test("a row whose text runs past the length recorded for it throws, allocating nothing for it", () => {
  const { threadsDir, index, catchUp } = open();
  new Thread(threadsDir, A).add(NOW - 10 * 86_400_000, user('plain words '.repeat(2000)));
  catchUp(A);
  const row = index.db.prepare('SELECT id, len FROM rows WHERE z IS NOT NULL ORDER BY len DESC LIMIT 1').get() as { id: number; len: number };
  assert.ok(index.rowText(row.id)!.raw.length > 10_000);
  const sizes: number[] = [];
  const inflate = zlib.inflateRawSync;
  zlib.inflateRawSync = ((buf: zlib.InputType, o?: zlib.ZlibOptions) => (sizes.push(o?.maxOutputLength ?? Infinity), inflate(buf, o))) as typeof zlib.inflateRawSync;
  try {
    index.db.prepare('UPDATE rows SET len = 100 WHERE id = ?').run(row.id);
    assert.throws(() => index.rowText(row.id), /runs past the 100 characters recorded for it/);
    assert.ok(sizes.every((n) => n <= 364), `at most 3 bytes a character: ${sizes}`);
  } finally {
    zlib.inflateRawSync = inflate;
  }
});

test("a row of 3-byte characters, of astral ones and of a lone surrogate, each at its cap, inflates whole", () => {
  const { threadsDir, index, catchUp } = open();
  const texts = ['€'.repeat(30_000), '😀'.repeat(20_000), `${'\ud800'.repeat(10_000)}x`];
  new Thread(threadsDir, A).add(NOW - 10 * 86_400_000, ...texts.map((t) => user(t)));
  catchUp(A);
  const rows = index.db.prepare('SELECT id FROM rows WHERE z IS NOT NULL ORDER BY id').all() as { id: number }[];
  const got = rows.map((r) => index.rowText(r.id)!.raw).join('');
  for (const t of texts) assert.ok(got.includes(t.slice(0, 5000).replace(/\ud800/g, '\ufffd')), `${t.slice(0, 2)}… read back`);
});

test("tb archive build's exit code when every period it gave up was only stale: 0, and it says to run it again", () => {
  const r: BuildResult = { buildSeq: 0, periods: [], gaveUp: [{ t0: Date.UTC(2026, 11, 1), t1: Date.UTC(2026, 11, 7), why: 'laid out differently now', stale: true }] };
  assert.equal(buildExit(r), 0);
  assert.match(formatBuild(r), /periods changed while it ran \(a UTC midnight or a month end\): run it again for them/);
  assert.equal(buildExit({ ...r, gaveUp: [...r.gaveUp!, { t0: 0, t1: 1, why: 'changed' }] }), 1);
  assert.match(formatBuild({ buildSeq: 1, periods: [], kept: '/k' }), /the kept files are as the build ended: anything withheld since isn't taken out of them/);
});

test('S1: a build applies the spans a row keeps whether or not it is known clean, stamps it clean by the values known now alone, and masks a wider value learned later whole', async () => {
  // Another value known throughout, so there's something to be clean of.
  const W = 'Wd6nT2xQ8pL4vR9mK3zH';
  const first = open({ values: [W] });
  const OCT = Date.UTC(2026, 9, 1);
  const wide = `orgpart-${SECRET}-tailpart`;
  new Thread(first.threadsDir, A).add(OCT, user(`plain ${SECRET} words`), user(`connect ${wide} now`));
  first.catchUp(A);
  // Learned after it went in: masked as it went up, then forgotten (its .env gone).
  first.known.adopt([W, SECRET]);
  first.index.noteValues(first.known.values());
  first.index.chunk(A, 0, 2, { maxChars: 1 << 30, maxBlock: 9 << 20 });
  first.index.confirm([{ id: A, through: 2, rev: 1 }]);
  first.index.close();
  const { index, dbFile, known } = open({ dbFile: first.dbFile, threadsDir: first.threadsDir, values: [W] });
  index.scanNext();
  const one = build(index, dbFile, { at: OCT });
  let seg = await reader(one.keep, OCT);
  assert.deepEqual(await hits(seg, SECRET.toLowerCase()), [], 'kept masked');
  assert.deepEqual(await hits(seg, 'plain'), ['1:1']);
  assert.deepEqual(await hits(seg, 'tailpart'), ['1:2'], 'Convex holds it so too');
  assert.equal(periodsOf(one.r)[0]!.masked, 0, 'known clean of every value known now, so not masked: the kept spans applied all the same');
  // A wider value, holding the one masked: found in the text as it went in, masked whole, and not stamped clean.
  known.adopt([W, wide]);
  index.noteValues(known.values());
  const three = build(index, dbFile, { at: OCT });
  seg = await reader(three.keep, OCT);
  assert.deepEqual([await hits(seg, 'orgpart'), await hits(seg, 'tailpart'), await hits(seg, 'connect')], [[], [], ['1:2']]);
  const ze = index.db.prepare('SELECT ze FROM rows ORDER BY id').all().map((r) => r.ze as number);
  assert.equal(ze[0], three.buildGen, 'none known now in it: stamped clean, its kept spans or not');
  assert.ok(ze[1]! < three.buildGen, 'the wider one in it: not');
});

test('S1b: a build after a rebuild masks a value known as its piece went in and one learned since, both forgotten since', async () => {
  const L = 'Lq3vN8kT5wX2rM7pB4zJ';
  const first = open({ values: [SECRET] });
  const OCT = Date.UTC(2026, 9, 1);
  new Thread(first.threadsDir, A).add(OCT, user(`plain ${SECRET} words`), user(`later ${L} here`), user('other text'));
  first.catchUp(A);
  // L learned after it went in: masked as it went up.
  first.known.adopt([SECRET, L]);
  first.index.noteValues(first.known.values());
  first.index.chunk(A, 0, 3, { maxChars: 1 << 30, maxBlock: 9 << 20 });
  first.index.confirm([{ id: A, through: 3, rev: 1 }]);
  // Built again, both forgotten (their .env gone).
  first.index.db.prepare("UPDATE meta SET value = 'old' WHERE key = 'format'").run();
  first.index.close();
  const { index, dbFile, catchUp } = open({ dbFile: first.dbFile, threadsDir: first.threadsDir, values: [] });
  catchUp(A);
  index.scanNext();
  const b = build(index, dbFile, { at: OCT });
  const seg = await reader(b.keep, OCT);
  assert.deepEqual([await hits(seg, SECRET.toLowerCase()), await hits(seg, L.toLowerCase())], [[], []]);
  assert.deepEqual([await hits(seg, 'plain'), await hits(seg, 'later'), await hits(seg, 'other')], [['1:1'], ['1:2'], ['1:3']]);
});

const OCT4 = Date.UTC(2026, 9, 1);
const sentWords = (z: Uint8Array | null) => (z ? zlib.inflateRawSync(z).toString('utf8') : '');

test('S4b: a piece too big to go up (10 MiB of text in one) is sent as a note and is in no segment; the rest of its thread is', async () => {
  const { index, threadsDir, catchUp, dbFile } = open({ scrub: (x) => x });
  const big = `zebrafinch ${'abcdefghij klmnopqrst '.repeat(500_000)} hummingbird`;
  assert.ok(big.length > 10 * 1024 * 1024);
  new Thread(threadsDir, A).add(OCT4, call('r1', 'Bash', { command: 'cat swallowtail' }), result('r1', big));
  catchUp(A);
  held(index, [{ id: A, through: 2, rev: 1 }]);
  const sent = index.chunk(A, 0, 2, { maxChars: 1 << 30, maxBlock: MAX_BLOCK, maxEvent: MAX_EVENT })!;
  assert.match(sentWords(sent.blocks.find((b) => b.seq === 2)!.z), /too big for one archive file/);
  const { keep } = build(index, dbFile);
  const seg = await reader(keep, OCT4);
  assert.deepEqual(await hits(seg, 'swallowtail'), ['1:1']);
  for (const word of ['zebrafinch', 'hummingbird', 'klmnopqrst']) assert.deepEqual(await hits(seg, word), [], word);
});

test("S4b: an event of whole pieces, one too big, one cut short and the rest after it: the build indexes exactly the pieces chunk sends whole", async () => {
  const { index, threadsDir, catchUp, dbFile } = open({ scrub: (x) => x });
  // Regions of about a piece each: plain lines (they compress well), random ones (they don't), plain again.
  const rnd = (i: number) => {
    let x = (i * 2654435761) >>> 0;
    let out = '';
    for (let k = 0; k < 60; k++) {
      x = (x * 1103515245 + 12345) >>> 0;
      out += String.fromCharCode(97 + (x >>> 16) % 26);
    }
    return out;
  };
  const lines: string[] = [];
  for (const [mark, n, random] of [['mka', 30_000, false], ['mkb', 20_000, true], ['mkc', 30_000, false], ['mkd', 30_000, false], ['mke', 30_000, false]] as const) {
    for (let i = 0; i < n; i++) lines.push(random ? `${mark}${i} ${rnd(i)} ${rnd(i + 7)}` : `${mark}${i} line of the log ${i % 50}`);
  }
  fs.mkdirSync(path.join(threadsDir, A, 'blobs'), { recursive: true });
  fs.writeFileSync(path.join(threadsDir, A, 'blobs', 'log.txt'), lines.join('\n'));
  new Thread(threadsDir, A).add(OCT4, call('r1', 'Bash', { command: 'cat log' }), { type: 'tool.result', itemId: 'r1', ok: true, text: lines[0], truncated: true, blobPath: '/x/log.txt', images: [] }, user('afterwards kingfisher'));
  catchUp(A);
  held(index, [{ id: A, through: 3, rev: 1 }]);
  const n = (index.db.prepare('SELECT n FROM threads WHERE id = ?').get(A) as { n: number }).n;
  const pieces = index.db.prepare('SELECT id, length(z) AS zb FROM rows WHERE id BETWEEN ? AND ? ORDER BY id').all(n * 2 ** 32 + 2 * 256, n * 2 ** 32 + 2 * 256 + 255) as { id: number; zb: number }[];
  assert.ok(pieces.length >= 5, `${pieces.length} pieces`);
  // Limits between the plain pieces' size and the random one's, and an event cap that trips part way.
  // (About 160 KB a plain piece compressed, 350 KB one holding the random lines.)
  const plain = pieces.filter((p) => p.zb < 250_000).map((p) => p.zb);
  assert.ok(plain.length >= 3 && plain.length < pieces.length, pieces.map((p) => p.zb).join());
  const maxBlock = Math.max(...plain) + 1;
  const maxEvent = plain[0]! + plain[1]! + 1000 + Math.floor(plain[2]! / 2);
  const sent = index.chunk(A, 0, 3, { maxChars: 1 << 30, maxBlock, maxEvent })!;
  // The event after one cut short starts afresh: sent whole.
  assert.equal(sentWords(sent.blocks.find((b) => b.seq === 3)!.z), 'afterwards kingfisher');
  const fate = (piece: number) => {
    const b = sent.blocks.find((x) => x.seq === 2 && x.piece === piece);
    if (!b) return 'rest';
    const t = sentWords(b.z);
    return /too big for one archive file/.test(t) ? 'tooBig' : /more than the archive takes of one event/.test(t) ? 'cut' : 'whole';
  };
  const fates: string[] = pieces.map((p) => fate(p.id % 256));
  for (const f of ['whole', 'tooBig', 'cut', 'rest']) assert.ok(fates.includes(f), `${f} in ${fates.join()}`);
  const { keep } = build(index, dbFile, { limits: { maxBlock, maxEvent } });
  const seg = await reader(keep, OCT4);
  for (const [k, p] of pieces.entries()) {
    const raw = index.rowText(p.id)!.raw;
    const marks = raw.match(/\bmk[a-e]\d+\b/g)!;
    const word = marks[Math.floor(marks.length / 2)]!;
    assert.deepEqual(await hits(seg, word), fates[k] === 'whole' ? ['1:2'] : [], `piece ${p.id % 256} (${fates[k]}): ${word}`);
  }
  assert.deepEqual(await hits(seg, 'kingfisher'), ['1:3'], 'and indexed');
});

test('S4b with S1b: two pieces of a kept event made one as it goes in again (no clean place for a value across their cut) take their fate as one piece: too big, sent as a note and in no segment', async () => {
  const V = 'Kq7Zm2Xw9Rt4Lp8Nv3Bc6Hj5';
  const noise = (n: number, seed: string) => {
    let out = '';
    for (let i = 0; out.length < n; i++) out += crypto.createHash('sha256').update(`${seed}${i}`).digest('base64').replace(/[^A-Za-z0-9]/g, '');
    return out.slice(0, n);
  };
  const first = open({ values: [SECRET] });
  fs.mkdirSync(path.join(first.threadsDir, A, 'blobs'), { recursive: true });
  fs.writeFileSync(path.join(first.threadsDir, A, 'blobs', 'b.txt'), `${SECRET} small`);
  new Thread(first.threadsDir, A).add(OCT4, call('r1', 'Bash', { command: 'cat swallowtail' }), { type: 'tool.result', itemId: 'r1', ok: true, text: 'x', truncated: true, blobPath: '/x/b.txt', images: [] }, user('afterwards kingfisher'));
  first.catchUp(A);
  first.index.db.prepare("UPDATE meta SET value = 'old' WHERE key = 'format'").run();
  first.index.close();
  const { index, catchUp, dbFile } = open({ dbFile: first.dbFile, threadsDir: first.threadsDir, values: [SECRET, V] });
  // Its blob's text as kept: two pieces, V across their cut in a run with no space.
  const was = index.db.prepare('SELECT id, kind, tool, ts FROM kept_text WHERE seq = 2').get() as { id: string; kind: string; tool: string | null; ts: number };
  index.db.prepare('DELETE FROM kept_text WHERE seq = 2').run();
  for (const [i, text] of [`alphabird ${noise(1000, 'a')}${V.slice(0, 8)}`, `${V.slice(8)}${noise(1000, 'b')} omegabird`].entries()) {
    index.db.prepare('INSERT INTO kept_text(id, seq, piece, count, kind, tool, ts, vm, note, bad, text) VALUES (?, 2, ?, 2, ?, ?, ?, 0, 0, 0, ?)').run(was.id, i, was.kind, was.tool, was.ts, zlib.deflateRawSync(text));
  }
  catchUp(A);
  const n = (index.db.prepare('SELECT n FROM threads WHERE id = ?').get(A) as { n: number }).n;
  const rows = index.db.prepare('SELECT id, length(z) AS zb FROM rows WHERE id BETWEEN ? AND ? ORDER BY id').all(n * 2 ** 32 + 2 * 256, n * 2 ** 32 + 2 * 256 + 255) as { id: number; zb: number }[];
  assert.equal(rows.length, 1, 'made one');
  held(index, [{ id: A, through: 3, rev: 1 }]);
  // The one piece just over the limit.
  const limits = { maxBlock: rows[0]!.zb - 1, maxEvent: MAX_EVENT };
  const sent = index.chunk(A, 0, 3, { maxChars: 1 << 30, ...limits })!;
  assert.match(sentWords(sent.blocks.find((b) => b.seq === 2)!.z), /too big for one archive file/);
  const { keep } = build(index, dbFile, { limits });
  const seg = await reader(keep, OCT4);
  for (const word of ['alphabird', 'omegabird']) assert.deepEqual(await hits(seg, word), [], word);
  assert.deepEqual(await hits(seg, 'kingfisher'), ['1:3']);
});

test('S4b: a fate is decided on the text as sent: a value learned since, masked longer, takes a piece past what a reader takes, so neither sends nor indexes it', async () => {
  const V = 'kq7Zp2Wx';
  const { index, threadsDir, catchUp, dbFile, known } = open({ scrub: (x) => x });
  // Under the length a reader takes as it went in (4,194,304), past it with each value masked as [REDACTED].
  const text = `kestrel ${`${V} abcdefgh `.repeat(222_000)}`;
  assert.ok(text.length < 4 * 1024 * 1024 && text.length + 2 * 222_000 > 4 * 1024 * 1024);
  new Thread(threadsDir, A).add(OCT4, call('r1', 'Bash', { command: 'cat osprey' }), result('r1', text));
  catchUp(A);
  held(index, [{ id: A, through: 2, rev: 1 }]);
  known.adopt([V]);
  index.noteValues([V]);
  const sent = index.chunk(A, 0, 2, { maxChars: 1 << 30, maxBlock: MAX_BLOCK, maxEvent: MAX_EVENT })!;
  assert.match(sentWords(sent.blocks.find((b) => b.seq === 2)!.z), /too big for one archive file/);
  const { keep } = build(index, dbFile);
  const seg = await reader(keep, OCT4);
  assert.deepEqual(await hits(seg, 'osprey'), ['1:1']);
  assert.deepEqual(await hits(seg, 'kestrel'), [], 'as sent: a note');
});

test('S4b: a row whose spans would not read (UNREADABLE) is all masked to both callers: its fate taken on "[REDACTED]", whole though its own text is past the limit, and none of its words indexed', async () => {
  const noise = (n: number) => {
    let out = '';
    for (let i = 0; out.length < n; i++) out += crypto.createHash('sha256').update(`u${i}`).digest('base64').replace(/[^A-Za-z0-9]/g, '');
    return out.slice(0, n);
  };
  for (const first of ['build', 'chunk'] as const) {
    const { index, threadsDir, catchUp, dbFile } = open({ scrub: (x) => x });
    new Thread(threadsDir, A).add(OCT4, user('osprey words'), user(`kingfisher ${noise(4000)}`));
    catchUp(A);
    held(index, [{ id: A, through: 2, rev: 1 }]);
    const n = (index.db.prepare('SELECT n FROM threads WHERE id = ?').get(A) as { n: number }).n;
    const id = n * 2 ** 32 + 2 * 256;
    index.db.prepare("UPDATE rows SET spans = 'not json' WHERE id = ?").run(id);
    const zb = (index.db.prepare('SELECT length(z) AS zb FROM rows WHERE id = ?').get(id) as { zb: number }).zb;
    // Its own text too big for a file; "[REDACTED]" isn't.
    const limits = { maxBlock: zb - 1, maxEvent: MAX_EVENT };
    const chunked = () => {
      const sent = index.chunk(A, 0, 2, { maxChars: 1 << 30, ...limits })!;
      assert.equal(sentWords(sent.blocks.find((b) => b.seq === 2)!.z), '[REDACTED]', first);
    };
    if (first === 'chunk') chunked();
    const { keep } = build(index, dbFile, { limits });
    if (first === 'build') chunked();
    const seg = await reader(keep, OCT4);
    assert.deepEqual(await hits(seg, 'kingfisher'), [], first);
    assert.deepEqual(await hits(seg, 'redacted'), ['1:2'], `${first}: whole, as sent`);
    assert.deepEqual(await hits(seg, 'osprey'), ['1:1']);
  }
});

test("S4b: a thread's first number touches the days Convex holds of it but those of the build numbering it; a changed number touches them all; one left out of a build with none leaves its period clean", () => {
  const { index, threadsDir, catchUp } = open();
  const NOV = Date.UTC(2026, 10, 15);
  const t = new Thread(threadsDir, A);
  t.add(OCT4, user('alpha october'));
  t.add(NOV, user('alpha november'));
  catchUp(A);
  held(index, [{ id: A, through: 2, rev: 1 }]);
  const P = periodOf(plan(NOW), OCT4);
  const Q = periodOf(plan(NOW), NOV);
  assert.notDeepEqual(P, Q);
  clean(index);
  // Left out of P's build with no number: nothing touched, P goes clean.
  index.noteNums([], { building: { ids: new Set([A]), periods: [P] } });
  assert.deepEqual(dirty(index), []);
  // Numbered inside Q's build: P, built without it, is touched; Q, indexing it now, isn't.
  index.noteNums([{ threadId: A, num: 1 }], { building: { ids: new Set([A]), periods: [Q] } });
  assert.deepEqual(dirty(index), ['2026-10-01']);
  clean(index);
  // The same number again: nothing.
  index.noteNums([{ threadId: A, num: 1 }]);
  index.confirm([{ id: A, through: 2, rev: 1, num: 1 }]);
  assert.deepEqual(dirty(index), []);
  // A changed number (Convex cleared it and numbered it again): every day, a build's own too.
  index.noteNums([{ threadId: A, num: 7 }], { building: { ids: new Set([A]), periods: [Q] } });
  assert.deepEqual(dirty(index), ['2026-10-01', '2026-11-01']);
  clean(index);
  index.confirm([{ id: A, through: 2, rev: 1, num: 8 }]);
  assert.deepEqual(dirty(index), ['2026-10-01', '2026-11-01']);
  // A first number from a marks read, outside any build: all it holds.
  const C = '33333333-cccc-4000-8000-000000000003';
  new Thread(threadsDir, C).add(OCT4, user('charlie words'));
  catchUp(C);
  held(index, [{ id: C, through: 1, rev: 1 }]);
  clean(index);
  index.confirm([{ id: C, through: 1, rev: 1, num: 3 }]);
  assert.deepEqual(dirty(index), ['2026-10-01']);
  // Numbered in a build of the newest period, the one with no end yet: that one spared too.
  const D = '44444444-dddd-4000-8000-000000000004';
  const LATE = NOW - 3_600_000;
  const R = periodOf(plan(NOW), LATE);
  assert.equal(R.t1, null);
  const d = new Thread(threadsDir, D);
  d.add(OCT4, user('delta october'));
  d.add(LATE, user('delta now'));
  catchUp(D);
  held(index, [{ id: D, through: 2, rev: 1 }]);
  clean(index);
  index.noteNums([{ threadId: D, num: 4 }], { building: { ids: new Set([D]), periods: [R] } });
  assert.deepEqual(dirty(index), ['2026-10-01']);
});

test("S4b: a moved-in thread's first number touches only the days of what this runner holds: not its earlier period's, the other runner's", () => {
  const { index, threadsDir, catchUp } = open();
  const SEP = Date.UTC(2026, 8, 10);
  const t = new Thread(threadsDir, A);
  t.add(SEP, user('theirs before'), user('theirs again'));
  t.add(OCT4, { type: 'system.note', text: 'Moved from the laptop' }, user('mine after'));
  catchUp(A);
  held(index, [{ id: A, through: 4, rev: 1 }]);
  assert.equal(firstOwnSeq(index.uploadState().find((x) => x.id === A)!.movedIn), 3);
  clean(index);
  index.noteNums([{ threadId: A, num: 1 }]);
  assert.deepEqual(dirty(index), ['2026-10-01']);
  // Nor past what Convex holds of it.
  const B2 = '44444444-dddd-4000-8000-000000000004';
  const b = new Thread(threadsDir, B2);
  b.add(OCT4, user('held'));
  b.add(Date.UTC(2026, 10, 15), user('not sent yet'));
  catchUp(B2);
  held(index, [{ id: B2, through: 1, rev: 1 }]);
  clean(index);
  index.noteNums([{ threadId: B2, num: 2 }]);
  assert.deepEqual(dirty(index), ['2026-10-01']);  // Nor past what this runner sent, though Convex's mark is further (another's text, or before a rebuild).
  const E = '55555555-eeee-4000-8000-000000000005';
  const e = new Thread(threadsDir, E);
  e.add(OCT4, user('sent'));
  e.add(Date.UTC(2026, 10, 15), user('not by us'));
  catchUp(E);
  index.noteSent(E, 1);
  index.confirm([{ id: E, through: 2, rev: 1 }]);
  clean(index);
  index.noteNums([{ threadId: E, num: 5 }]);
  assert.deepEqual(dirty(index), ['2026-10-01']);
});