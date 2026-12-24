// The search over index segments (archive-find.ts): against a plain scan of
// the same events, at random, over layouts as a runner leaves them (parts,
// overlaps, leftovers, two at the same revision); what it reads, what it
// leaves out to keep to its limits, and that it says so.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findInSegments, FIND_LIMITS, readsOf, textHolds, type FindLimits, type FindOptions, type FindSegment, type Place } from '../../src/archive-find.ts';
import { recencyFactor } from '../../src/archive-docs.ts';
import { ftsTokens, minuteOf, PART_BYTES, SegmentReader } from '../../src/archive-segment.ts';
import { SegmentWriter } from '../../src/archive-segment-build.ts';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const T0 = Date.UTC(2026, 9, 1);
const NOW = Date.UTC(2026, 11, 23, 12);

function rng(seed: number): () => number {
  let s = seed;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Doc = { num: number; seq: number; piece: number; ts: number; text: string };
type Made = FindSegment & { docs: Doc[]; asked: { part: number; start: number; end: number }[] };
let made = 0;
// A segment of `docs`, in memory; `broken`: every read of it fails.
function segment(docs: Doc[], o: { runnerId?: string; t0?: number; t1?: number | null; builtRev?: number; buildSeq?: number; at?: number; broken?: boolean } = {}): Made {
  const w = new SegmentWriter({ runnerId: o.runnerId ?? 'a', rules: 1, t0: o.t0 ?? T0, t1: o.t1 === undefined ? T0 + 30 * DAY : o.t1, builtRev: o.builtRev ?? 1, buildSeq: o.buildSeq ?? 1 });
  const sorted = [...docs].sort((x, y) => x.num - y.num || x.seq - y.seq || x.piece - y.piece);
  let num = -1;
  for (const d of sorted) {
    if (d.num !== num) w.thread((num = d.num));
    w.add(d.seq, d.piece, d.ts, d.text);
  }
  const chunks: Buffer[] = [];
  const { header } = w.finish((b) => void chunks.push(Buffer.from(b)));
  const bytes = Buffer.concat(chunks);
  const asked: Made['asked'] = [];
  return {
    id: `s${made++}`,
    header,
    at: o.at ?? 1,
    docs: sorted,
    asked,
    readPart: async (part, start, end) => {
      asked.push({ part, start, end });
      await new Promise((r) => setImmediate(r));
      if (o.broken) throw new Error('its file is gone');
      const out = new Uint8Array(end - start);
      out.set(bytes.subarray(part * PART_BYTES + start, Math.min(bytes.length, part * PART_BYTES + end)));
      return out;
    },
  };
}
const FREE: Partial<FindLimits> = { reads: 1e9, bytes: 1e12, places: 1e6, perThread: 1e6 };
const find = (segs: readonly FindSegment[], query: string, o: Partial<FindOptions> = {}) => findInSegments(segs, { query, now: NOW, ...o });
const where = (p: { runnerId: string; num: number; seq: number; piece: number }) => `${p.runnerId} ${p.num}:${p.seq}.${p.piece}`;
const count = (list: readonly string[], w: string) => list.filter((x) => x === w).length;

// The same by reading every event of every segment: each event's piece by its
// newest copy with any of the words (every one, exact), `old` when a newer
// segment of its time hasn't it with them. An exact search takes a copy with
// only some of them as the event's text now, if that segment has every word
// somewhere (it's not read otherwise, so an older copy may be answered, `old`).
type Hit = { segment: string; score: number; minute: number; old: boolean };
function scan(segs: readonly Made[], words: string[], o: { exact?: boolean; since?: number; until?: number } = {}): Map<string, Hit> {
  const docs = segs.reduce((n, s) => n + s.header.docs, 0);
  const average = segs.reduce((n, s) => n + s.header.tokens, 0) / docs;
  const df = new Map(words.map((w) => [w, segs.reduce((n, s) => n + s.docs.filter((d) => ftsTokens(d.text).includes(w)).length, 0)]));
  const newestFirst = [...segs].sort((a, b) => b.header.builtRev - a.header.builtRev || b.at - a.at || b.header.buildSeq - a.header.buildSeq);
  const everyWord = new Map(segs.map((s) => [s, words.every((w) => s.docs.some((d) => ftsTokens(d.text).includes(w)))]));
  const best = new Map<string, { s: Made; d: Doc; old: boolean }>();
  for (const runnerId of new Set(segs.map((s) => s.header.runnerId))) {
    const its = newestFirst.filter((s) => s.header.runnerId === runnerId);
    const times = new Map(its.flatMap((s) => s.docs.map((d) => [where({ runnerId, ...d }), d.ts])));
    for (const [k, ts] of times) {
      let old = false;
      for (const s of its.filter((x) => x.header.t0 <= ts && (x.header.t1 === null || ts < x.header.t1))) {
        const d = s.docs.find((x) => where({ runnerId, ...x }) === k);
        const has = words.filter((w) => d && ftsTokens(d.text).includes(w)).length;
        if (d && (o.exact ? has === words.length : has)) {
          best.set(k, { s, d, old });
          break;
        }
        if (o.exact && has && everyWord.get(s)) break;
        old = true;
      }
    }
  }
  const out = new Map<string, Hit>();
  for (const [k, { s, d, old }] of best) {
    const list = ftsTokens(d.text);
    const minute = minuteOf(d.ts);
    if (minute < (o.since === undefined ? 0 : minuteOf(o.since)) || minute > (o.until === undefined ? Infinity : minuteOf(o.until))) continue;
    // A length is kept as a power of 2^(1/8), as the segment has it.
    const length = 2 ** (Math.round(8 * Math.log2(list.length + 1)) / 8) - 1;
    let score = 0;
    for (const w of words) {
      const tf = Math.min(31, count(list, w));
      if (tf) score += (Math.max(1e-6, Math.log((docs - df.get(w)! + 0.5) / (df.get(w)! + 0.5))) * tf * 2.2) / (tf + 1.2 * (0.25 + (0.75 * length) / average));
    }
    out.set(k, { segment: s.id, score: score * recencyFactor(NOW - minute * MIN), minute, old });
  }
  return out;
}

const VOCAB = Array.from({ length: 400 }, (_, i) => `word${i}`);
// Two computers' text as a runner leaves it: whole periods, the last in parts, some rebuilt with the old one left or its text changed since, an open one.
function corpus(seed: number): { segs: Made[]; r: () => number } {
  const r = rng(seed);
  const segs: Made[] = [];
  for (const runnerId of ['a', 'b']) {
    const docs: Doc[] = [];
    for (let num = 1; num <= 25; num++)
      for (let seq = 0, ts = T0 + r() * 10 * DAY; seq < 12; seq++, ts += r() * 2 * DAY)
        for (let piece = 0; piece < (r() < 0.1 ? 3 : 1); piece++) docs.push({ num, seq, piece, ts, text: Array.from({ length: 1 + Math.floor(r() * 40) }, () => VOCAB[Math.floor(r() ** 3 * VOCAB.length)]!).join(' ') });
    const cuts = [0, 7, 14, 17, 20, 21, 21.25, 21.5];
    const period = (i: number) => ({ t0: T0 + cuts[i]! * DAY, t1: i + 1 < cuts.length ? T0 + cuts[i + 1]! * DAY : null });
    const inside = (p: { t0: number; t1: number | null }) => docs.filter((d) => d.ts >= p.t0 && d.ts < (p.t1 ?? Infinity));
    let buildSeq = 0;
    for (let i = 0; i < cuts.length; i++) {
      const p = period(i);
      const has = inside(p);
      if (has.length) segs.push(segment(has, { runnerId, ...p, builtRev: 5, buildSeq: ++buildSeq, at: buildSeq }));
      // One with no end from before, or a wider one, still live beside it: at the same revision, or an older with other text.
      if (r() < 0.5) {
        const wide = { t0: p.t0, t1: r() < 0.5 ? null : (p.t1 ?? p.t0) + 3 * DAY };
        const older = r() < 0.5;
        const was = inside(wide).filter(() => r() < 0.8).map((d) => (older && r() < 0.5 ? { ...d, text: `${d.text} ${VOCAB[Math.floor(r() * 50)]!}` } : d));
        if (was.length) segs.push(segment(was, { runnerId, ...wide, builtRev: older ? 4 : 5, buildSeq: r() < 0.5 ? 0 : ++buildSeq, at: r() < 0.5 ? 0 : 99 }));
      }
    }
  }
  return { segs: segs.sort(() => r() - 0.5), r };
}

for (const seed of [1, 2, 3, 4])
  test(`a search over segments finds what a scan of their events does, each once, by its newest copy, with the same scores (${seed})`, async () => {
    const { segs, r } = corpus(seed);
    let olds = 0;
    for (let i = 0; i < 40; i++) {
      const words = [...new Set(Array.from({ length: 1 + Math.floor(r() * 4) }, () => VOCAB[Math.floor(r() ** 2 * VOCAB.length)]!))];
      const exact = r() < 0.4;
      const since = r() < 0.4 ? T0 + r() * 20 * DAY : undefined;
      const until = r() < 0.3 ? (since ?? T0) + r() * 20 * DAY : undefined;
      const runners = r() < 0.3 ? new Set(['b']) : undefined;
      const small = r() < 0.5;
      const got = await find(segs, words.join(' '), { mode: exact ? 'exact' : 'ranked', ...(since ? { since } : {}), ...(until ? { until } : {}), ...(runners ? { runners } : {}), limits: { ...FREE, whole: small ? FIND_LIMITS.whole : 0, held: r() < 0.5 ? 1 : FIND_LIMITS.held } });
      const asked = segs.filter((s) => (!runners || runners.has(s.header.runnerId)) && (until === undefined || s.header.t0 < until) && (since === undefined || s.header.t1 === null || s.header.t1 > since));
      const want = scan(asked, got.words, { exact, ...(since ? { since } : {}), ...(until ? { until } : {}) });
      const say = `${words.join(' ')}${exact ? ' exact' : ''}`;
      // Answered once each: an event's best piece, or an exact search's newest, whichever computer has it.
      const event = (k: string) => k.replace(/^\S+ |\.\d+$/g, '');
      const value = (w: { score: number; minute: number; old?: boolean }) => (exact ? w.minute : w.score) - (w.old ? 1e9 : 0);
      const top = new Map<string, number>();
      for (const [k, w] of want) top.set(event(k), Math.max(top.get(event(k)) ?? -Infinity, value(w)));
      const matched = (some: [string, Hit][]) => new Set(some.map(([k]) => k.replace(/\.\d+$/, '')));
      const sure = matched([...want].filter(([, w]) => !w.old));
      assert.deepEqual([got.matched, got.old], [sure.size, matched([...want]).size - sure.size], say);
      olds += got.old;
      assert.deepEqual(got.places.map((p) => event(where(p))).sort(), [...top.keys()].sort(), say);
      assert.equal(got.unkept, 0);
      assert.deepEqual([...got.words, ...got.leftOut].sort(), [...words].sort());
      if (exact) assert.deepEqual(got.leftOut, []);
      for (const p of got.places) {
        const w = want.get(where(p))!;
        assert.ok(value(p) > top.get(event(where(p)))! - 1e-6, `${say}: ${where(p)}`);
        assert.equal(p.segment, w.segment, `${say}: ${where(p)}`);
        assert.deepEqual([p.minute, p.old ?? false], [w.minute, w.old]);
        assert.ok(Math.abs(p.score - w.score) < 1e-6 * Math.max(1, Math.abs(w.score)), `${say}: ${p.score}, not ${w.score}`);
      }
      const key = value;
      for (let k = 1; k < got.places.length; k++) assert.ok(key(got.places[k - 1]!) >= key(got.places[k]!), 'in order');
      assert.ok(got.reach.every((x) => x.from === undefined && !x.none && x.searched === x.segments));
      assert.equal(got.cost.segments, asked.length);
      if (small) assert.equal(got.cost.reads, asked.length, 'each read whole, once');
    }
    assert.ok(olds > 0, 'some only an older copy has');
  });

test('of two copies the newer is the one built from the later revision, then committed later, then built later; the minutes of `since` and `until` are in', async () => {
  const of = (o: { builtRev: number; at: number; buildSeq: number }) => segment([{ num: 1, seq: 1, piece: 0, ts: T0 + 5 * MIN, text: 'apple' }], o);
  const pick = async (a: Made, b: Made) => {
    for (const list of [[a, b], [b, a]]) assert.equal((await find(list, 'apple')).places[0]!.segment, b.id);
  };
  await pick(of({ builtRev: 1, at: 9, buildSeq: 9 }), of({ builtRev: 2, at: 1, buildSeq: 1 }));
  await pick(of({ builtRev: 2, at: 1, buildSeq: 9 }), of({ builtRev: 2, at: 2, buildSeq: 1 }));
  await pick(of({ builtRev: 2, at: 1, buildSeq: 1 }), of({ builtRev: 2, at: 1, buildSeq: 2 }));
  const one = [of({ builtRev: 1, at: 1, buildSeq: 1 })];
  const matched = async (o: Partial<FindOptions>) => (await find(one, 'apple', o)).matched;
  assert.deepEqual([await matched({ since: T0 + 5 * MIN }), await matched({ since: T0 + 5 * MIN + 59_000 }), await matched({ since: T0 + 6 * MIN })], [1, 1, 0]);
  assert.deepEqual([await matched({ until: T0 + 5 * MIN }), await matched({ until: T0 + 4 * MIN + 59_000 })], [1, 0]);
});

// One event for each of `n` words (or list), minutes apart, from `t0`.
const events = (t0: number, texts: string[], num = 1): Doc[] => texts.map((text, i) => ({ num, seq: i + 1, piece: 0, ts: t0 + i * MIN, text }));
// A word in so many events that its postings aren't kept beside it in the dictionary.
const many = (word: string, n: number) => Array.from({ length: n }, (_, i) => `${word} x${i}`);
const RANGED = { whole: 0 };

test('what a search reads: a word a segment, then the postings of those there; an exact one none where a word is missing', async () => {
  const both = segment(events(T0, [...many('apple', 60), ...many('pear', 60), ...many('fig', 900)]));
  const one = segment(events(T0 + 30 * DAY, [...many('apple', 60), ...many('fig', 900)]), { t0: T0 + 30 * DAY, t1: T0 + 60 * DAY });
  const cost = async (query: string, mode: 'ranked' | 'exact') => {
    const { cost: c } = await find([both, one], query, { mode, limits: RANGED });
    assert.equal(c.reads, c.entries + c.postings + c.whole);
    return [c.entries, c.postings];
  };
  assert.deepEqual(await cost('apple pear', 'ranked'), [4, 3]);
  assert.deepEqual(await cost('apple pear', 'exact'), [4, 2]);
  assert.deepEqual(await cost('nowhere', 'ranked'), [2, 0]);
  assert.deepEqual(await cost('', 'ranked'), [0, 0]);
  // A segment's lookup apart from its postings.
  const reader = SegmentReader.fromHeader(both.header, (s, e) => both.readPart(0, s, e));
  both.asked.length = 0;
  const entry = (await reader.entry('apple'))!;
  assert.deepEqual([entry.df, both.asked.length], [60, 1]);
  assert.equal((await reader.postings(entry)).df, 60);
  assert.equal(both.asked.length, 2);
  assert.equal(await reader.entry('nowhere'), undefined);
});

test('a ranked search leaves out words too common to tell events apart, before their postings are read, and says which; alone, they are searched', async () => {
  const texts = Array.from({ length: 400 }, (_, i) => `the ${i % 40 ? 'other' : 'zebra'} x${i}`);
  const segs = [segment(events(T0, texts)), segment(events(T0 + 30 * DAY, texts), { t0: T0 + 30 * DAY, t1: T0 + 60 * DAY })];
  const got = await find(segs, 'the other zebra', { limits: { ...RANGED, ...FREE } });
  assert.deepEqual([got.words, got.leftOut, got.need], [['zebra'], ['the', 'other'], [['zebra']]]);
  // The biggest one is asked for all three, the other for the one left.
  assert.equal(got.cost.entries, 4);
  assert.equal(got.matched, 20);
  const alone = await find(segs, 'the', { limits: { ...RANGED, ...FREE } });
  assert.deepEqual([alone.words, alone.matched], [['the'], 800]);
  const exact = await find(segs, 'the zebra', { mode: 'exact', limits: { ...RANGED, ...FREE } });
  assert.deepEqual([exact.words, exact.matched, exact.leftOut], [['the', 'zebra'], 20, []]);
  // No more words than `words`: the rarest, one not in the biggest segment among them.
  const few = await find([segment(events(T0, [...many('apple', 30), ...many('pear', 20), ...many('fig', 10), ...many('other', 900)])), segs[1]!], 'apple pear fig nowhere', { limits: { ...RANGED, words: 2 } });
  assert.deepEqual([few.words, few.leftOut], [['fig', 'nowhere'], ['apple', 'pear']]);
});

// A computer's months, newest last, each with the same words.
const months = (runnerId: string, n: number, texts: string[], more: { broken?: number } = {}) =>
  Array.from({ length: n }, (_, i) => segment(events(T0 + i * DAY, texts), { runnerId, t0: T0 + i * DAY, t1: i === n - 1 ? null : T0 + (i + 1) * DAY, broken: more.broken === i }));

test("reads run out: the newest segments are searched, each computer's newest few before anyone's older ones, and how far back is said for each", async () => {
  const texts = [...many('apple', 60), ...many('other', 700)];
  const segs = [...months('busy', 40, texts), ...months('quiet', 5, texts).map((s) => ({ ...s, header: { ...s.header, t0: s.header.t0 - 100 * DAY, t1: s.header.t1 === null ? T0 - 90 * DAY : s.header.t1 - 100 * DAY } }))];
  const got = await find(segs, 'apple', { limits: { ...RANGED, reads: 40, floor: 5 } });
  assert.ok(got.cost.reads <= 40, String(got.cost.reads));
  assert.equal(got.cost.searched, 20);
  assert.deepEqual(got.reach, [
    { runnerId: 'busy', segments: 40, searched: 15, from: T0 + 25 * DAY },
    { runnerId: 'quiet', segments: 5, searched: 5 },
  ]);
  assert.equal(got.matched, 20 * 60);
  // Without the floor the quiet one's, all older, would have none.
  const none = await find(segs, 'apple', { limits: { ...RANGED, reads: 40, floor: 0 } });
  assert.deepEqual(none.reach[1], { runnerId: 'quiet', segments: 5, searched: 0, none: true });
});

test('bytes run out: the commonest words go first, then the oldest segments; both are said, and no more is read than the limit', async () => {
  // Both in more than a tenth of the events, so neither is left out for that. The oldest has few, all in its lookups.
  const segs = months('a', 5, [...many('apple', 4000), ...many('pear', 6000), ...many('other', 1000)]);
  segs[0] = segment(events(T0, ['apple', 'pear', ...many('other', 1000)]), { t0: T0, t1: T0 + DAY });
  const all = await find(segs, 'apple pear', { limits: { ...RANGED, ...FREE } });
  assert.deepEqual([all.words, all.cost.searched], [['apple', 'pear'], 5]);
  const entries = all.cost.entries * 4096;
  const apple = (await find(segs, 'apple', { limits: { ...RANGED, ...FREE } })).cost.bytes - entries / 2;
  // Room for the rarer word's in all four, then in two of them; the oldest has nothing more to read.
  const search = async (bytes: number) => {
    assert.ok(bytes > 2 * entries && bytes < all.cost.bytes, 'only the postings are too much');
    const got = await find(segs, 'apple pear', { limits: { ...RANGED, bytes } });
    assert.ok(got.cost.bytes <= bytes);
    return [got.words, got.leftOut, got.cost.searched, got.reach[0]!.from];
  };
  assert.deepEqual(await search(entries + apple), [['apple'], ['pear'], 5, undefined]);
  assert.deepEqual(await search(entries + 0.7 * apple), [['apple'], ['pear'], 3, T0 + 3 * DAY]);
});

test('reads run out on the postings: no more than the limit, and the oldest looked up go unsearched', async () => {
  const segs = months('a', 6, [...many('apple', 80), ...many('pear', 80), ...many('other', 1800)]);
  // Two for the first look, six of the twelve left for three more segments, and six for postings.
  const got = await find(segs, 'apple pear', { limits: { ...RANGED, reads: 14 } });
  assert.deepEqual([got.cost.entries, got.cost.postings, got.cost.reads], [8, 6, 14]);
  assert.equal(got.cost.searched, 3);
  assert.equal(got.matched, 3 * 160);
  assert.deepEqual(got.reach[0]!.from, T0 + 3 * DAY);
  // The first look is at the newest of the biggest, so it's one of those searched.
  const odd = await find(segs, 'apple pear', { limits: { ...RANGED, reads: 13 } });
  assert.deepEqual([odd.cost.reads, odd.cost.searched], [12, 3]);
});

// `n` segments small enough to be read whole, each with `needle` in one event.
const small = (n: number, o: { runnerId?: string; t0?: number; kib?: number } = {}) =>
  Array.from({ length: n }, (_, i) => {
    const t0 = (o.t0 ?? T0) + i * HOUR;
    // Each its own thread's.
    return segment(events(t0, ['the needle', ...Array.from({ length: 24 * (o.kib ?? 40) }, (_, k) => `f${i}x${k}a f${i}x${k}b`)], i + 1), { runnerId: o.runnerId ?? 'a', t0, t1: t0 + HOUR });
  });

test('many small segments: read whole only while there is room to look the words up in the rest, so none goes unsearched for want of bytes', async () => {
  const segs = small(60);
  const size = segs[0]!.header.bytes;
  assert.ok(size > 3 * 4096 && size < FIND_LIMITS.whole, String(size));
  const total = segs.reduce((n, s) => n + s.header.bytes, 0);
  for (const query of ['needle', 'needle nowhere'])
    for (const share of [0.1, 0.3, 0.6, 1, 1.5, 2.5]) {
      const got = await find(segs, query, { limits: { places: 100, perThread: 100, bytes: total * share } });
      const say = `${query} ${share}`;
      assert.ok(got.cost.bytes <= total * share, say);
      assert.ok(got.cost.searched > 0 && got.matched === got.cost.searched, say);
      const oldest = segs[60 - got.cost.searched]!;
      assert.deepEqual(got.reach, [{ runnerId: 'a', segments: 60, searched: got.cost.searched, ...(got.cost.searched < 60 ? { from: oldest.header.t0 } : {}) }], say);
      // The newest are the ones read.
      assert.equal(Math.min(...got.places.map((p) => p.minute)), minuteOf(oldest.header.t0), say);
      // All of them wherever half the bytes would look the words up in each, however many could be read whole.
      const lookups = got.words.length * 60 * 4096;
      if (lookups * 2.5 < total * share) assert.equal(got.cost.searched, 60, say);
      if (share === 1) assert.ok(got.cost.whole > 0 && got.cost.whole < 60, say);
      if (share > 2) assert.equal(got.cost.whole, 60, say);
    }
});

test('a segment read whole is let go of once its words are read: only their postings are kept', async () => {
  // Its postings in the file, not in its dictionary.
  const seg = segment(events(T0, [...many('needle', 60), ...Array.from({ length: 900 }, (_, k) => `f${k}a f${k}b`)]));
  let kept = 0;
  const walk = SegmentReader.prototype.walk;
  SegmentReader.prototype.walk = function (e) {
    kept = e.inline!.buffer.byteLength;
    return walk.call(this, e);
  };
  try {
    const got = await find([seg], 'needle');
    assert.deepEqual([got.cost.whole, got.cost.reads, got.matched], [1, 1, 60]);
  } finally {
    SegmentReader.prototype.walk = walk;
  }
  assert.ok(kept >= 240 && kept < 1000, `${kept} of ${seg.header.bytes} bytes`);
});

test("one computer's many small old segments beside another's big new ones: each is searched or said not to be", async () => {
  const old = small(70, { runnerId: 'old', t0: T0 - 100 * DAY });
  const big = months('new', 12, ['the needle', ...many('needle', 60), ...many('other', 1500)]);
  for (const bytes of [200_000, 500_000, 2_000_000, FIND_LIMITS.bytes]) {
    const got = await find([...old, ...big], 'needle', { limits: { bytes } });
    assert.ok(got.cost.bytes <= bytes);
    const [a, b] = [got.reach.find((x) => x.runnerId === 'new')!, got.reach.find((x) => x.runnerId === 'old')!];
    assert.ok(a.searched >= Math.min(8, 12) && b.searched >= 8, `${bytes}: ${a.searched}, ${b.searched}`);
    assert.equal(got.matched, a.searched * 61 + b.searched);
    assert.equal(b.from, b.searched === 70 ? undefined : old[70 - b.searched]!.header.t0);
  }
});

test("a segment that can't be read doesn't fail the search: it's named, and its computer's text said to be searched only since", async () => {
  const segs = months('a', 5, many('apple', 60), { broken: 2 });
  for (const limits of [RANGED, {}]) {
    const got = await find(segs, 'apple', { limits });
    assert.equal(got.matched, 4 * 60);
    assert.deepEqual(got.failed.map((f) => [f.segment, f.why]), [[segs[2]!.id, 'its file is gone']]);
    assert.deepEqual(got.reach, [{ runnerId: 'a', segments: 5, searched: 4, from: T0 + 3 * DAY }]);
  }
  // The open one: nothing newest is known of, so nothing's claimed.
  const open = await find(months('a', 3, many('apple', 60), { broken: 2 }), 'apple');
  assert.deepEqual(open.reach, [{ runnerId: 'a', segments: 3, searched: 2, none: true }]);
});

test('no more reads at once, nor bytes of postings held, than allowed', async () => {
  let [now, most] = [0, 0];
  const segs = months('a', 30, [...many('apple', 200), ...many('pear', 200), ...many('other', 4000)]).map((s) => ({
    ...s,
    readPart: async (part: number, start: number, end: number) => {
      most = Math.max(most, ++now);
      try {
        return await s.readPart(part, start, end);
      } finally {
        now--;
      }
    },
  }));
  const free = await find(segs, 'apple pear', { limits: { ...RANGED, ...FREE, atOnce: 7 } });
  assert.equal(most, 7);
  // Held a byte: one group's postings at a time (both words of a segment). They're read once every lookup is.
  const lookups = segs.length * 2;
  let [asked, reading, together] = [0, 0, 0];
  const counted = segs.map((s) => ({
    ...s,
    readPart: async (part: number, start: number, end: number) => {
      if (++asked <= lookups) return s.readPart(part, start, end);
      together = Math.max(together, ++reading);
      return s.readPart(part, start, end).finally(() => reading--);
    },
  }));
  const held = await find(counted, 'apple pear', { limits: { ...RANGED, ...FREE, atOnce: 60, held: 1 } });
  assert.deepEqual(held.places, free.places);
  assert.equal(held.cost.reads, free.cost.reads);
  assert.equal(together, 2);
});

test("a segment whose postings can't be read is named, and not counted as searched", async () => {
  const segs = months('a', 4, [...many('apple', 80), ...many('other', 900)]);
  let n = 0;
  const bad = { ...segs[1]!, readPart: async (p: number, a: number, b: number) => {
    if (n++) throw new Error('gone since');
    return segs[1]!.readPart(p, a, b);
  } };
  const got = await find([segs[0]!, bad, segs[2]!, segs[3]!], 'apple', { limits: RANGED });
  assert.deepEqual([got.failed.map((f) => f.why), got.cost.searched, got.matched], [['gone since'], 3, 240]);
  assert.deepEqual(got.reach, [{ runnerId: 'a', segments: 4, searched: 3, from: T0 + 2 * DAY }]);
});

test('the places answered: at most so many, and so many of a thread, an event once however many of its pieces match; an exact search has the newest', async () => {
  const docs = Array.from({ length: 10 }, (_, t) => Array.from({ length: 10 }, (_, i) => [0, 1].map((piece): Doc => ({ num: t + 1, seq: i, piece, ts: T0 + (t * 10 + i) * MIN, text: `apple ${'x '.repeat(i)}` })))).flat(2);
  const segs = [segment([...docs, ...events(T0, many('other', 3000), 50)])];
  const got = await find(segs, 'apple', { limits: { places: 25, perThread: 2 } });
  assert.deepEqual([got.places.length, got.matched], [20, 100]);
  const per = new Map<number, Place[]>();
  for (const p of got.places) per.set(p.num, [...(per.get(p.num) ?? []), p]);
  for (const list of per.values()) assert.ok(list.length === 2 && new Set(list.map((p) => p.seq)).size === list.length);
  const exact = await find(segs, 'apple', { mode: 'exact', limits: { places: 25, perThread: 3 } });
  assert.deepEqual(exact.places.slice(0, 3).map((p) => [p.num, p.seq, p.piece]), [[10, 9, 1], [10, 8, 1], [10, 7, 1]]);
  assert.equal(exact.places.length, 25);
  assert.ok((await find(segs, 'apple', { exclude: new Set([3]), limits: FREE })).places.every((p) => p.num !== 3));
});

test("an exact search's phrases: every word looked up, the order left to the text", async () => {
  const got = await find([segment(events(T0, ['red blue green', 'blue red', 'red', 'green']))], '"red blue" green', { mode: 'exact' });
  assert.deepEqual([got.need, got.words], [[['red', 'blue'], ['green']], ['red', 'blue', 'green']]);
  assert.deepEqual(got.places.map((p) => p.seq), [1]);
  assert.equal(textHolds('Red, BLUE and green', got.need, false), true);
  assert.equal(textHolds('blue red green', got.need, false), false);
  assert.equal(textHolds('red red blue', got.need, false), false);
  assert.equal(textHolds('red red blue', got.need, true), true);
  assert.equal(textHolds('', got.need, true), false);
  await assert.rejects(find([], Array.from({ length: 33 }, (_, i) => `w${i}`).join(' '), { mode: 'exact' }), /at most 32/);
  // A word longer than segments keep: looked up shortened, and the text asked for all of it.
  const long = 'q'.repeat(200);
  const found = await find([segment(events(T0, [long, `${long}z`]))], long, { mode: 'exact' });
  assert.equal(found.places.length, 2);
  assert.deepEqual([textHolds(long, found.need, false), textHolds(`${long}z`, found.need, false)], [true, false]);
});

test('single letters beside longer words are left out and said to be; one that is a word in Chinese or Japanese is looked up', async () => {
  const segs = [segment(events(T0, ['猫 b', 'photo of a b', 'plan b', '猫 photo', 'ab photo', ...many('other', 200)]))];
  const got = await find(segs, '猫 b photo');
  assert.deepEqual([got.words, got.leftOut, got.need], [['猫', 'photo'], ['b'], [['猫'], ['photo']]]);
  assert.deepEqual(got.places.map((p) => p.seq).sort(), [1, 2, 4, 5]);
  assert.deepEqual((await find(segs, '猫')).places.map((p) => p.seq).sort(), [1, 4]);
  // On its own a letter is looked up, and an exact search has it anyway.
  const alone = await find(segs, 'b');
  assert.deepEqual([alone.words, alone.leftOut, alone.matched], [['b'], [], 3]);
  const exact = await find(segs, 'plan b', { mode: 'exact' });
  assert.deepEqual([exact.words, exact.leftOut, exact.matched], [['plan', 'b'], [], 1]);
  // Two letters are a word.
  assert.deepEqual((await find(segs, 'ab nowhere')).leftOut, []);
});

test('words past the most a search takes are left out, and said to be', async () => {
  const list = Array.from({ length: 35 }, (_, i) => `w${i}`);
  const segs = [segment(events(T0, list))];
  const got = await find(segs, `${list.join(' ')} b`);
  assert.deepEqual([got.words.length, got.leftOut, got.need.length, got.matched], [32, ['w32', 'w33', 'w34', 'b'], 32, 32]);
  // An exact search's phrase keeps them in what the text must hold.
  const exact = await find([segment(events(T0, [list.join(' ')]))], `"${list.join(' ')}"`, { mode: 'exact' });
  assert.deepEqual([exact.words.length, exact.leftOut, exact.need[0]!.length, exact.matched], [32, ['w32', 'w33', 'w34'], 35, 1]);
});

test('more, for places whose text no longer holds the words: the next best, to the same limits, each once, and what was not kept is counted', async () => {
  const docs = [1, 2, 3].flatMap((num) => Array.from({ length: 12 }, (_, i): Doc => ({ num, seq: i, piece: 0, ts: T0 + (num * 100 + i) * MIN, text: `apple ${'x '.repeat(i)}` })));
  const segs = [segment([...docs, ...events(T0, many('other', 900), 50)])];
  const id = (p: Place) => `${p.num}:${p.seq}`;
  const got = await find(segs, 'apple', { limits: { places: 6, perThread: 2 } });
  assert.deepEqual([got.places.length, got.matched, got.unkept], [6, 36, 3 * 4]);
  assert.deepEqual(got.more([]), [], 'full already');
  // Full by `places`, with a thread that has none in it.
  const four = await find(segs, 'apple', { limits: { places: 4, perThread: 2 } });
  assert.deepEqual([four.places.length, four.more([]), four.more(four.places.slice(0, 1)).length, four.more([])], [4, [], 1, []]);
  // Thread 1's two are gone: its next two take their place.
  const gone = got.places.filter((p) => p.num === 1);
  const next = got.more(gone);
  assert.deepEqual(next.map((p) => p.num), [1, 1]);
  // By score: the shortest texts first.
  assert.deepEqual([...gone, ...next].map((p) => p.seq).sort(), [0, 1, 2, 3]);
  const seen = new Set([...got.places, ...next].map(id));
  assert.equal(seen.size, 8);
  // All gone, again and again: every one kept is answered once, then no more.
  let last = [...got.places, ...next];
  for (let list = got.more(last); list.length; list = got.more(list)) {
    assert.ok(list.length <= 6);
    for (const p of list) {
      assert.ok(!seen.has(id(p)), id(p));
      seen.add(id(p));
    }
    last = list;
  }
  assert.equal(seen.size, 3 * 8);
  // Exact: the newest, then those before them.
  const exact = await find(segs, 'apple', { mode: 'exact', limits: { places: 5 } });
  assert.deepEqual([exact.places.map(id), exact.unkept], [['3:11', '3:10', '3:9', '3:8', '3:7'], 16]);
  assert.deepEqual(exact.more([]), []);
  // As copies: it's the place that counts, not the object.
  assert.deepEqual(exact.more(exact.places.slice(0, 2).map((p) => ({ ...p }))).map(id), ['3:6', '3:5']);
  assert.deepEqual(exact.more(exact.places.slice(0, 2)), [], 'the same ones again');
});

test("more: when an event's best piece fails, its next piece or the other computer's copy may still do", async () => {
  const at = (piece: number, text: string): Doc => ({ num: 1, seq: 1, piece, ts: T0 + MIN, text });
  const pieces = segment([at(0, 'apple'), at(1, 'apple x x x'), ...events(T0, many('other', 50), 9)]);
  const got = await find([pieces], 'apple');
  assert.deepEqual([got.places.map((p) => p.piece), got.matched], [[0], 1]);
  assert.deepEqual(got.more(got.places).map((p) => p.piece), [1]);
  // A thread moved between computers: answered once, counted for each.
  const both = await find([segment([at(0, 'apple')], { runnerId: 'a' }), segment([at(0, 'apple')], { runnerId: 'b' })], 'apple');
  assert.deepEqual([both.places.length, both.matched], [1, 2]);
  const other = both.more(both.places);
  assert.deepEqual([other.length, new Set([...both.places, ...other].map((p) => p.runnerId)).size], [1, 2]);
  assert.deepEqual(both.more(other), []);
  // Of an event of many pieces a few are kept, so it doesn't push its thread's others out.
  const long = await find([segment([...Array.from({ length: 40 }, (_, i) => at(i, 'apple')), { num: 1, seq: 2, piece: 0, ts: T0, text: `apple ${'x '.repeat(50)}` }])], 'apple', { limits: { perThread: 2 } });
  assert.deepEqual([long.places.map((p) => p.seq), long.unkept], [[1, 2], 37]);
  const newestLong = [...Array.from({ length: 45 }, (_, i): Doc => ({ num: 60, seq: 1, piece: i, ts: T0 + DAY, text: 'apple' })), ...Array.from({ length: 50 }, (_, i): Doc => ({ num: i + 1, seq: 1, piece: 0, ts: T0 + i * MIN, text: 'apple' }))];
  const exact = await find([segment(newestLong)], 'apple', { mode: 'exact', limits: { places: 10 } });
  assert.deepEqual([exact.places.length, exact.matched, exact.unkept], [10, 51, 42 + 53 - 40]);
  assert.deepEqual(exact.places.slice(0, 2).map((p) => [p.num, p.piece]), [[60, 44], [50, 0]]);
  assert.deepEqual(exact.more(exact.places.slice(0, 1)).map((p) => [p.num, p.piece]), [[60, 43]]);
});

test('how far back: never from later than what was asked for, and a computer with nothing in segments is said to have none searched', async () => {
  const texts = many('apple', 60);
  // The open one can't be read, nor can the last whole day.
  const segs = months('a', 5, texts, { broken: 3 });
  const reach = async (o: Partial<FindOptions>, query = 'apple') => (await find(segs, query, o)).reach;
  assert.deepEqual(await reach({}), [{ runnerId: 'a', segments: 5, searched: 4, from: T0 + 4 * DAY }]);
  // Asked for up to midday of the day that can't be read.
  assert.deepEqual(await reach({ until: T0 + 3.5 * DAY }), [{ runnerId: 'a', segments: 4, searched: 3, none: true }]);
  assert.deepEqual(await reach({ until: T0 + 4 * DAY }), [{ runnerId: 'a', segments: 4, searched: 3, none: true }]);
  assert.deepEqual(await reach({ until: T0 + 4 * DAY + MIN }), [{ runnerId: 'a', segments: 5, searched: 4, from: T0 + 4 * DAY }]);
  // The same when a wider one was searched past it.
  const wide = segment(events(T0, texts), { t1: T0 + 30 * DAY });
  assert.deepEqual((await find([...segs, wide], 'apple', { until: T0 + 3.5 * DAY })).reach, [{ runnerId: 'a', segments: 5, searched: 4, none: true }]);
  // One asked for that has none, and one with none for those dates.
  assert.deepEqual(await reach({ runners: new Set(['b', 'a']), until: T0 + 2 * DAY }), [{ runnerId: 'a', segments: 2, searched: 2 }, { runnerId: 'b', segments: 0, searched: 0, none: true }]);
  assert.deepEqual(await reach({ until: T0 - DAY }), [{ runnerId: 'a', segments: 0, searched: 0, none: true }]);
  // No words: nothing searched.
  assert.deepEqual(await reach({}, '!!'), [{ runnerId: 'a', segments: 5, searched: 0, none: true }]);
  assert.deepEqual(await reach({ until: T0 + 2 * DAY }, ''), [{ runnerId: 'a', segments: 2, searched: 0, none: true }]);
});

test("what only an older segment still has comes after everything a newer one confirms, and isn't counted with it", async () => {
  const at = (num: number, ts: number, text: string): Doc => ({ num, seq: 1, piece: 0, ts, text });
  const gone = Array.from({ length: 100 }, (_, i) => at(i + 1, T0 + 2 * HOUR + i * MIN, 'apple'));
  const live = Array.from({ length: 10 }, (_, i) => at(i + 201, T0 + i * MIN, `apple ${'x '.repeat(30)}`));
  const older = segment([...gone, ...live], { t1: null, builtRev: 1 });
  // From an hour on, without what was removed there.
  const newer = segment([at(300, T0 + 3 * HOUR, 'other')], { t0: T0 + HOUR, t1: null, builtRev: 2 });
  for (const mode of ['ranked', 'exact'] as const) {
    const got = await find([older, newer], 'apple', { mode, limits: { places: 20 } });
    assert.deepEqual([got.matched, got.old, got.places.length], [10, 100, 20], mode);
    assert.ok(got.places.slice(0, 10).every((p) => p.num > 200 && !p.old), mode);
    assert.ok(got.places.slice(10).every((p) => p.num <= 100 && p.old), mode);
    // The newer one not searched: nothing says they're gone.
    const alone = await find([older, { ...newer, readPart: async () => Promise.reject(new Error('gone')) }], 'apple', { mode, limits: { places: 20 } });
    assert.deepEqual([alone.matched, alone.old], [110, 0], mode);
  }
  // Nor when it's only its postings that can't be read.
  let reads = 0;
  const half = segment([at(300, T0 + 3 * HOUR, 'other'), ...many('apple', 80).map((t, i) => at(400 + i, T0 + 4 * HOUR, t)), ...many('other', 900).map((t, i) => at(500 + i, T0 + 4 * HOUR, t))], { t0: T0 + HOUR, t1: null, builtRev: 2 });
  const failing = { ...half, readPart: async (p: number, a: number, b: number) => (reads++ ? Promise.reject(new Error('gone')) : half.readPart(p, a, b)) };
  const got = await find([older, failing], 'apple', { limits: RANGED });
  assert.deepEqual([got.failed.length, got.matched, got.old], [1, 110, 0]);
  // An exact search, a word gone from the event's newest text.
  const was = segment([at(1, T0 + MIN, 'rare apple')], { builtRev: 1 });
  const now = segment([at(1, T0 + MIN, 'apple')], { builtRev: 2 });
  const [p] = (await find([was, now], 'rare apple', { mode: 'exact' })).places;
  assert.deepEqual([p!.segment, p!.old], [was.id, true]);
  // The newer one has both words, elsewhere: it's read, and the event as it is now hasn't them.
  const both = segment([at(1, T0 + MIN, 'apple'), at(2, T0 + MIN, 'rare')], { builtRev: 2 });
  assert.deepEqual((await find([was, both], 'rare apple', { mode: 'exact' })).places, []);
  // One of another time says nothing of it; nor does an older one.
  const later = segment([at(9, T0 + 2 * DAY, 'other')], { t0: T0 + DAY, t1: T0 + 3 * DAY, builtRev: 3 });
  const wide = segment([at(1, T0 + MIN, 'apple')], { t1: T0 + 2 * DAY, builtRev: 2 });
  const old = segment([at(8, T0 + MIN, 'other')], { builtRev: 1 });
  assert.deepEqual((await find([wide, later, old], 'apple')).places.map((x) => x.old), [undefined]);
  // An event with one piece confirmed is counted as that.
  const two = [0, 1].map((piece): Doc => ({ num: 1, seq: 1, piece, ts: T0 + MIN, text: 'apple' }));
  for (const left of [0, 1]) {
    const got = await find([segment(two, { builtRev: 1 }), segment([two[left]!], { builtRev: 2 })], 'apple');
    assert.deepEqual([got.matched, got.old, got.places.map((x) => x.piece)], [1, 0, [left]]);
  }
});

test("a segment whose header is wrong is named, whatever dates were asked for, and nothing's claimed of its computer", async () => {
  const good = months('a', 3, many('apple', 60));
  const other = segment(events(T0, ['apple']), { runnerId: 'b' });
  for (const wrong of [{ t1: NaN }, { t1: 0 }, { t0: -1 }, { docs: -1 }])
    for (const o of [{}, { since: T0 + DAY }, { until: T0 + DAY }]) {
      const damaged = { ...good[1]!, id: 'damaged', header: { ...good[1]!.header, ...wrong } };
      const got = await find([...good, damaged, other], 'apple', o);
      const say = JSON.stringify([wrong, o]);
      assert.deepEqual(got.failed.map((f) => [f.segment, f.runnerId, f.t0, f.t1]), [['damaged', 'a', undefined, undefined]], say);
      assert.deepEqual(got.reach.map((r) => [r.runnerId, r.from, r.none]), [['a', undefined, true], ['b', undefined, undefined]], say);
      assert.ok(got.matched > 0);
    }
});

test('none searched, or not the newest, is said as none, not as a time', async () => {
  const texts = many('apple', 60);
  const closed = (broken: number[]) => [0, 1, 2].map((i) => segment(events(T0 + i * DAY, texts), { t0: T0 + i * DAY, t1: T0 + (i + 1) * DAY, broken: broken.includes(i) }));
  const reach = async (broken: number[]) => (await find(closed(broken), 'apple')).reach[0]!;
  assert.deepEqual(await reach([0, 1, 2]), { runnerId: 'a', segments: 3, searched: 0, none: true });
  assert.deepEqual(await reach([2]), { runnerId: 'a', segments: 3, searched: 2, none: true });
  assert.deepEqual(await reach([1]), { runnerId: 'a', segments: 3, searched: 2, from: T0 + 2 * DAY });
});

test('a file shorter than its header says is an error, read whole or not', async () => {
  const seg = segment(events(T0, [...many('apple', 80), ...many('other', 400)]));
  const short = { ...seg, readPart: async (p: number, a: number, b: number) => (await seg.readPart(p, a, b)).subarray(0, b - a - 1) };
  for (const limits of [RANGED, {}]) {
    const got = await find([short], 'apple', { limits });
    assert.deepEqual([got.matched, got.failed.length, got.reach[0]!.none], [0, 1, true]);
    assert.match(got.failed[0]!.why, /ends early/);
  }
});

test('the first look, at the common words, keeps to the caps too', async () => {
  const segs = months('a', 6, [...many('apple', 80), ...many('pear', 80), ...many('other', 1800)]);
  const query = `apple pear ${Array.from({ length: 14 }, (_, i) => `w${i}`).join(' ')}`;
  assert.ok(segs[0]!.header.bytes > 40_000 && segs[0]!.header.bytes < FIND_LIMITS.whole);
  for (const limits of [{ reads: 10 }, { reads: 40 }, { bytes: 40_000 }, { bytes: 100_000 }, { bytes: 200_000 }, { reads: 100 }]) {
    for (const [words, whole] of [[query, 0], [query, FIND_LIMITS.whole], ['apple pear', 0], ['apple pear', FIND_LIMITS.whole]] as const) {
      const got = await find(segs, words, { limits: { whole, ...limits } });
      const say = JSON.stringify([limits, whole]);
      assert.ok(got.cost.reads <= (limits.reads ?? Infinity) && got.cost.bytes <= (limits.bytes ?? Infinity), `${say}: ${got.cost.reads} reads, ${got.cost.bytes} bytes`);
      assert.equal(got.reach[0]!.searched, got.cost.searched);
      if (!got.cost.searched) assert.equal(got.reach[0]!.none, true, say);
    }
  }
});

test('when bytes run out the word with most to read goes, not the one most segments have', async () => {
  const seg = (i: number, texts: string[]) => segment(events(T0 + i * DAY, texts), { t0: T0 + i * DAY, t1: T0 + (i + 1) * DAY });
  // Both words in the first; the second has only pear, a great many, so an exact search reads none of it.
  const segs = [seg(0, [...many('apple pear', 100), ...many('apple', 9000)]), seg(1, many('pear', 20_000))];
  const bytes = 4 * 4096 + 5000;
  const got = await find(segs, 'apple pear', { mode: 'exact', limits: { ...RANGED, bytes: Math.max(bytes, 2 * 4 * 4096) } });
  assert.deepEqual([got.leftOut, got.cost.searched], [['apple'], 2]);
  assert.ok(got.places.length > 0);
});

test('a word in very many threads: no more of them kept than could be answered, and the best are the same', async () => {
  const r = rng(7);
  const docs = Array.from({ length: 3000 }, (_, i): Doc => ({ num: i + 1, seq: 1, piece: 0, ts: T0 + Math.floor(r() * 1e4) * MIN, text: `apple ${'x '.repeat(Math.floor(r() * 60))}` }));
  const segs = [segment([...docs, ...events(T0, many('other', 100), 5000)])];
  const id = (p: Place) => p.num;
  const all = await find(segs, 'apple', { limits: FREE });
  const got = await find(segs, 'apple', { limits: { places: 20 } });
  assert.deepEqual(got.places.map(id), all.places.slice(0, 20).map(id));
  assert.deepEqual([got.matched, all.matched, all.unkept], [3000, 3000, 0]);
  const next = got.more(got.places);
  assert.deepEqual(next.map(id), all.places.slice(20, 40).map(id));
  let kept = 40;
  for (let list = got.more(next); list.length; list = got.more(list)) kept += list.length;
  assert.ok(kept >= 80 && kept <= 160, String(kept));
  assert.equal(kept + got.unkept, 3000);
});

test('an exact search with very many matches keeps no more than a few times what it answers', async () => {
  const segs = [segment(events(T0, many('apple', 5000)))];
  for (const mode of ['exact', 'ranked'] as const) {
    const got = await find(segs, 'apple', { mode, limits: { places: 10 } });
    assert.ok(got.cost.kept <= 90, `${mode}: ${got.cost.kept}`);
    assert.equal(got.matched, 5000);
  }
  assert.equal((await find(segs, 'apple', { limits: FREE })).cost.kept, 5000);
});

test('a word common over all the segments, though not in the biggest, is left out as one common there is', async () => {
  const big = segment(events(T0, [...many('often', 5), ...many('rare', 5), ...many('other', 900)]));
  const others = [1, 2, 3].map((i) => segment(events(T0 + 30 * DAY * i, [...many('often', 400), 'rare'], i + 1), { t0: T0 + 30 * DAY * i, t1: T0 + 30 * DAY * (i + 1) }));
  const got = await find([big, ...others], 'often rare');
  assert.deepEqual([got.words, got.leftOut, got.matched], [['rare'], ['often'], 8]);
});

test('an event in the minute a newer segment ends in may be past its end: not `old`', async () => {
  const at = (ts: number, text: string): Doc => ({ num: 1, seq: 1, piece: 0, ts, text });
  const older = segment([at(T0 + 5 * MIN + 40_000, 'apple')], { builtRev: 1 });
  const newer = (t1: number) => segment([at(T0, 'other')], { t1, builtRev: 2 });
  const old = async (...segs: Made[]) => (await find([older, ...segs], 'apple')).places[0]!.old;
  assert.equal(await old(newer(T0 + 5 * MIN + 30_000)), undefined);
  assert.equal(await old(newer(T0 + 6 * MIN)), true);
  // The second of two with a gap between them, and in the gap.
  const early = segment([at(T0, 'other')], { t1: T0 + 2 * MIN, builtRev: 2 });
  assert.equal(await old(early, segment([at(T0 + 6 * MIN, 'other')], { t0: T0 + 5 * MIN, builtRev: 2 })), true);
  assert.equal(await old(early, segment([at(T0 + 7 * MIN, 'other')], { t0: T0 + 6 * MIN, builtRev: 2 })), undefined);
  // A short one inside a long one.
  assert.equal(await old(newer(T0 + 9 * MIN), segment([at(T0 + MIN, 'other')], { t0: T0 + MIN, t1: T0 + 2 * MIN, builtRev: 2 })), true);
  // Two that meet in it have it all between them.
  assert.equal(await old(newer(T0 + 5 * MIN + 30_000), segment([at(T0 + 6 * MIN, 'other')], { t0: T0 + 5 * MIN + 30_000, builtRev: 3 })), true);
});

test('a stretch of postings is a read for each part it touches', () => {
  const at = (from: number, bytes: number) => readsOf(from, bytes);
  assert.deepEqual([at(0, PART_BYTES), at(PART_BYTES - 1, 1), at(PART_BYTES - 1, 2), at(PART_BYTES, 5), at(5, 2 * PART_BYTES)], [1, 1, 2, 1, 3]);
});

test("a segment whose postings don't fit takes no room from those after it, and of two with the same span the newer comes first", async () => {
  const huge = segment(events(T0 + 10 * DAY, many('foo', 9000)), { runnerId: 'a', t0: T0 + 10 * DAY, t1: null });
  const others = months('b', 5, [...many('foo', 60), ...many('other', 800)]);
  const got = await find([huge, ...others], 'foo', { limits: { ...RANGED, bytes: 50_000 } });
  assert.deepEqual(got.reach, [{ runnerId: 'a', segments: 1, searched: 0, none: true }, { runnerId: 'b', segments: 5, searched: 5 }]);
  assert.ok(got.cost.bytes <= 50_000);
  const [old, now] = [1, 2].map((builtRev) => segment(events(T0, many('foo', 60)), { t1: null, builtRev }));
  for (const list of [[old!, now!], [now!, old!]]) {
    const one = await find(list, 'foo', { limits: { ...RANGED, reads: 2 } });
    assert.deepEqual([one.cost.searched, one.places[0]!.segment], [1, now!.id]);
  }
});

test('an old segment with no end over many others costs little more than they do', async () => {
  // Steps counted, not time: how often a list is looked at for each posting.
  const words = Array.from({ length: 8 }, (_, i) => `w${i}`);
  const segs = Array.from({ length: 60 }, (_, d) => segment(Array.from({ length: 60 }, (_, i): Doc => ({ num: d * 10 + Math.floor(i / 10) + 1, seq: i % 10, piece: 0, ts: T0 + d * HOUR + i * MIN, text: words.join(' ') })), { t0: T0 + d * HOUR, t1: T0 + (d + 1) * HOUR, builtRev: 2 }));
  const left = segment([{ num: 9999, seq: 1, piece: 0, ts: T0, text: 'w0' }], { t1: null });
  const walk = SegmentReader.prototype.walk;
  let looks = 0;
  SegmentReader.prototype.walk = async function (e) {
    const w = await walk.call(this, e);
    let { num } = w;
    return Object.defineProperty(w, 'num', { get: () => (looks++, num), set: (n: number) => (num = n) });
  };
  try {
    const got = await find([...segs, left], words.join(' '), { limits: FREE });
    assert.deepEqual([got.cost.searched, got.matched, got.old, got.cost.scored], [61, 3600, 1, 60 * 60 * 8 + 1]);
    // 481 lists at once: looked at each time, it would be over 1,000.
    assert.ok(looks / got.cost.scored < 80, `${looks / got.cost.scored} for each posting`);
  } finally {
    SegmentReader.prototype.walk = walk;
  }
});
