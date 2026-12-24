// A search over index segments (docs/archive-search-plan.md, stage 3, piece
// C): words and filters in, the likeliest events and what they cost out.
// Pure and shared, as archive-segment.ts is: Convex's action gives it the
// live segments' headers and a ranged read of their files, a test a buffer.
//
// It answers with places (runner, thread number, seq, piece), never text.
// What a segment says may since have been removed, so nothing here may be
// shown: the caller reads each place's text as it is now, checks it still
// holds the words (textHolds), and shows only that.
//
// In order, so nothing is read before it's known to be worth it:
//   1. The segments the dates and computers asked for, newest first, each
//      computer's newest few before anyone's older ones.
//   2. A ranked search of several words looks them all up in its biggest
//      segment, and goes on without the ones too common to tell events apart.
//   3. Each word's dictionary entry in each segment: one small read, which
//      says how big its postings are. A small segment is read whole instead.
//      Half of `reads` and of `bytes` at most, newest first.
//   4. Within what's left of `bytes`: the words with most to read go, then the oldest segments.
//   5. The postings, scored as they come and dropped.
// What it left out (words, older text, a segment it couldn't read) is
// always in the answer.
import { cutToken, ftsTokens, minuteOf, isLetter, PART_BYTES, partsReader, SegmentError, SegmentReader, SLOT_BYTES, type PostingsWalk, type SegmentHeader, type TermEntry } from './archive-segment.ts';

/** A live segment: its header (the row's), Convex's time it was committed, and a read of one of its parts. */
export type FindSegment = { id: string; header: SegmentHeader; at: number; readPart: (part: number, start: number, end: number) => Promise<Uint8Array> };

export type FindLimits = {
  // The most reads and bytes of segments, and reads running at once.
  reads: number;
  bytes: number;
  atOnce: number;
  // Bytes of postings read at once, for segments that share no event. Those
  // that may (`together`) are read as one, however big: `bytes` at the most.
  held: number;
  // A segment this small is read whole, in one read, while `bytes` has room for it and for looking the words up in the older ones.
  whole: number;
  // How many of each computer's newest segments come before anyone's older ones.
  floor: number;
  // The most words a ranked search looks up in every segment: the rarest, by its biggest one.
  words: number;
  // The most places answered at once, and of one thread (ranked).
  places: number;
  perThread: number;
};
export const FIND_LIMITS: FindLimits = { reads: 800, bytes: 8 * 1024 * 1024, atOnce: 48, held: 2 * 1024 * 1024, whole: 128 * 1024, floor: 8, words: 32, places: 100, perThread: 4 };

export type FindOptions = {
  query: string;
  // `ranked`: any of the words, best first. `exact`: every word and every "quoted phrase", newest first.
  mode?: 'ranked' | 'exact';
  // Event times, ms since 1970: from `since`, before `until`. Postings say
  // whole minutes, so an event in the same minute as either may be answered.
  since?: number;
  until?: number;
  // Only these computers, and never these threads (by number).
  runners?: ReadonlySet<string>;
  exclude?: ReadonlySet<number>;
  now: number;
  limits?: Partial<FindLimits>;
};

/**
 * An event's piece that held the words when `segment` was built. `old`: a
 * newer segment of the same time, searched too, doesn't have it with them
 * (they've gone from its text, or the event has, or its thread was left out
 * of that one for a while), so it comes after every other.
 */
export type Place = { runnerId: string; segment: string; num: number; seq: number; piece: number; minute: number; score: number; old?: true };
/**
 * How far back a computer's text was searched: all its segments for the dates
 * asked for (neither `from` nor `none`), those from a time on, or nothing
 * that can be said to be searched (`none`: its newest wasn't, it has none for
 * those dates (`segments` 0), or a header of its can't be read, so there's no
 * telling what it covers). It says nothing of text in no segment.
 */
type Reach = { runnerId: string; segments: number; searched: number; from?: number; none?: true };
type FindCost = {
  // Segments the dates and computers asked for; of those, how many were searched.
  segments: number;
  searched: number;
  reads: number;
  bytes: number;
  // Of `reads`: segments read whole, dictionary entries, postings.
  whole: number;
  entries: number;
  postings: number;
  // Postings scored, and the most places kept at once.
  scored: number;
  kept: number;
};
export type FindAnswer = {
  places: Place[];
  // For places whose text no longer holds the words (removed, or moved to
  // another piece), copies of them too: the next best not answered yet, as
  // many as make up what's left of them to `places` (and a thread's to
  // `perThread`). None failed: none. Fewer: that's all that was kept (`unkept`).
  more: (failed: readonly Place[]) => Place[];
  // Matches past what's kept for `more`: with any, one of them could still have been good.
  unkept: number;
  // Events that matched, each once however many of its pieces do (one that
  // two computers have, once for each); and those with only an `old` place.
  matched: number;
  old: number;
  words: string[];
  // Words not searched for: too common, one letter beside longer words, or
  // past MAX_WORDS. An exact search's are still in `need`, so its text check has them.
  leftOut: string[];
  // What the text must hold: a phrase is several words in a row. Ranked: any of them. Exact: all.
  need: string[][];
  reach: Reach[];
  // Its period too, unless its header is what couldn't be read.
  failed: { segment: string; runnerId: string; t0?: number; t1?: number | null; why: string }[];
  cost: FindCost;
};

const MAX_WORDS = 32;
const MIN = 60_000;
// Kept for `more`: so many times what's answered; and of one event, its best few pieces.
const RESERVE = 4;
const PIECES_KEPT = 3;
// What a word's lookup reads (SegmentReader.entry).
const LOOKUP_BYTES = 2 * SLOT_BYTES;
// A word in more than this share of the events is common (as the thread index's search has it).
const COMMON = 0.1;
// FTS5's BM25, as the thread index ranks.
const K1 = 1.2;
const B = 0.75;
// The lean to newer events (archive-docs.ts recencyFactor; a test holds them together).
const RECENCY_BOOST = 0.3;
const RECENCY_HALF_LIFE_MIN = 14 * 24 * 60;

/** A query's words as segments key them, and what the text must hold. */
function parse(query: string, mode: 'ranked' | 'exact'): { words: string[]; need: string[][]; over: string[] } {
  if (mode === 'exact') {
    const need: string[][] = [];
    const rest = query.replace(/"([^"]*)"/g, (_, phrase: string) => {
      const w = ftsTokens(phrase);
      if (w.length) need.push(w);
      return ' ';
    });
    for (const w of new Set(ftsTokens(rest))) if (!need.some((n) => n.includes(w))) need.push([w]);
    if (need.length > MAX_WORDS) throw new Error(`exact mode takes at most ${MAX_WORDS} words and phrases; this has ${need.length}.`);
    const words = [...new Set(need.flat().map(cutToken))];
    return { words: words.slice(0, MAX_WORDS), need, over: words.slice(MAX_WORDS) };
  }
  const all = [...new Set(ftsTokens(query))];
  const long = all.filter((w) => !isLetter(w));
  const use = long.length ? long : all;
  return { words: [...new Set(use.slice(0, MAX_WORDS).map(cutToken))], need: use.slice(0, MAX_WORDS).map((w) => [w]), over: [...use.slice(MAX_WORDS), ...(long.length ? all.filter(isLetter) : [])] };
}

/** Whether a text holds what a search needs (FindAnswer.need), its words cut as the index cuts them, none shortened: `any` of it, or all. */
export function textHolds(text: string, need: readonly string[][], any: boolean): boolean {
  const have = ftsTokens(text);
  const at = new Map<string, number[]>();
  const firsts = new Set(need.map((n) => n[0]!));
  for (const [i, w] of have.entries()) {
    if (!firsts.has(w)) continue;
    const list = at.get(w);
    if (list) list.push(i);
    else at.set(w, [i]);
  }
  const holds = (n: readonly string[]) => (at.get(n[0]!) ?? []).some((i) => n.every((w, k) => have[i + k] === w));
  return any ? need.some(holds) : need.every(holds);
}

/** So much at once: each run waits until its weight fits (or nothing else is running), in the order asked. */
class Gate {
  private used = 0;
  private waiting: { weight: number; go: () => void }[] = [];
  private most: number;
  constructor(most: number) {
    this.most = most;
  }
  async run<T>(weight: number, f: () => Promise<T>): Promise<T> {
    if (this.waiting.length || !this.fits(weight)) await new Promise<void>((go) => this.waiting.push({ weight, go }));
    else this.used += weight;
    try {
      return await f();
    } finally {
      this.used -= weight;
      while (this.waiting.length && this.fits(this.waiting[0]!.weight)) {
        const next = this.waiting.shift()!;
        this.used += next.weight;
        next.go();
      }
    }
  }
  private fits(weight: number): boolean {
    return this.used === 0 || this.used + weight <= this.most;
  }
}

type Seg = {
  s: FindSegment;
  t1: number;
  // Reads one of its parts, counted.
  part: (p: number, start: number, end: number) => Promise<Uint8Array>;
  reader: SegmentReader;
  // To be read whole: its words' postings are then in their entries (`inline`).
  whole: boolean;
  // Each word's entry, once looked up.
  entries: Map<string, TermEntry>;
};

const why = (e: unknown) => (e instanceof Error ? e.message : String(e));
// Reads a stretch takes: one a part it touches.
export const readsOf = (at: number, bytes: number) => Math.floor((at + bytes - 1) / PART_BYTES) - Math.floor(at / PART_BYTES) + 1;

/** Which of two copies of an event's text is newer: built from the later revision, then committed later, then built later. Below 0: `a`. */
function newer(a: FindSegment, b: FindSegment): number {
  return b.header.builtRev - a.header.builtRev || b.at - a.at || b.header.buildSeq - a.header.buildSeq || (a.id < b.id ? -1 : 1);
}

/** The order places are answered in. */
const best = (a: Place, b: Place) => oldLast(a, b) || b.score - a.score || newest(a, b);
const newest = (a: Place, b: Place) => oldLast(a, b) || b.minute - a.minute || b.num - a.num || b.seq - a.seq || b.piece - a.piece || (a.runnerId < b.runnerId ? -1 : a.runnerId > b.runnerId ? 1 : 0);
const oldLast = (a: Place, b: Place) => Number(a.old ?? false) - Number(b.old ?? false);

/** All of them, or the first error once none is still running (so nothing's read or held after it). */
async function every<T>(list: Promise<T>[]): Promise<T[]> {
  const got = await Promise.allSettled(list);
  const failed = got.find((x) => x.status === 'rejected');
  if (failed) throw failed.reason;
  return got.map((x) => (x as PromiseFulfilledResult<T>).value);
}

export async function findInSegments(segments: readonly FindSegment[], o: FindOptions): Promise<FindAnswer> {
  const limits = { ...FIND_LIMITS, ...o.limits };
  const mode = o.mode ?? 'ranked';
  const { words, need, over } = parse(o.query, mode);
  const cost: FindCost = { segments: 0, searched: 0, reads: 0, bytes: 0, whole: 0, entries: 0, postings: 0, scored: 0, kept: 0 };
  const failed: FindAnswer['failed'] = [];
  const leftOut = new Set(over);
  const reads = new Gate(limits.atOnce);

  // 1. What the dates and computers asked for, before any read. A header is
  // checked before its dates are trusted: one that's wrong may cover any.
  const asked: Seg[] = [];
  const bad = new Set<FindSegment>();
  const lost = new Set<string>();
  const fail = (s: FindSegment, e: unknown, period: { t0?: number; t1?: number | null } = { t0: s.header.t0, t1: s.header.t1 }) => {
    if (bad.has(s)) return;
    bad.add(s);
    failed.push({ segment: s.id, runnerId: s.header.runnerId, ...period, why: why(e) });
  };
  const wanted: FindSegment[] = [];
  for (const s of segments) {
    if (o.runners && !o.runners.has(s.header.runnerId)) continue;
    const part = (p: number, start: number, end: number) =>
      reads.run(1, () => {
        cost.reads++;
        cost.bytes += end - start;
        return s.readPart(p, start, end);
      });
    let reader: SegmentReader;
    try {
      reader = SegmentReader.fromHeader(s.header, partsReader(part));
    } catch (e) {
      fail(s, e, {});
      lost.add(s.header.runnerId);
      wanted.push(s);
      continue;
    }
    if ((o.until !== undefined && s.header.t0 >= o.until) || (o.since !== undefined && s.header.t1 !== null && s.header.t1 <= o.since)) continue;
    wanted.push(s);
    if (words.length) asked.push({ s, t1: s.header.t1 ?? Infinity, part, whole: false, reader, entries: new Map() });
  }
  const order = inOrder(asked, limits.floor);

  // 2. The words worth looking up, by the biggest segment.
  let use = words;
  const small = (g: Seg) => g.s.header.bytes <= Math.min(limits.whole, PART_BYTES);
  const lookUp = async (g: Seg, list: readonly string[]) => {
    try {
      if (g.whole) {
        cost.whole++;
        g.entries = await readWhole(g, list);
        return;
      }
      await every(
        list.map(async (w) => {
          const e = await g.reader.entry(w);
          if (e) g.entries.set(w, e);
        }),
      );
    } catch (e) {
      fail(g.s, e);
    }
  };
  // The newest of the biggest, when the caps have room for it as well as others.
  const first = words.length * LOOKUP_BYTES;
  const probe = mode === 'ranked' && words.length > 1 && order.length > 1 && words.length <= limits.reads / 4 && first <= limits.bytes / 4 ? order.reduce((a, b) => (b.s.header.docs > a.s.header.docs ? b : a)) : undefined;
  if (probe) {
    probe.whole = small(probe) && probe.s.header.bytes <= Math.max(first, limits.bytes / 4);
    await lookUp(probe, words);
    if (!bad.has(probe.s)) use = withoutCommon(words, (w) => probe.entries.get(w)?.df ?? 0, probe.s.header.docs);
    // Rarest first; one not there at all may be the rarest of them.
    if (!bad.has(probe.s) && use.length > limits.words) {
      const df = (w: string) => probe.entries.get(w)?.df ?? 0;
      const rarest = new Set([...use].sort((a, b) => df(a) - df(b)).slice(0, limits.words));
      use = use.filter((w) => rarest.has(w));
    }
  }

  // 3. Their entries, as far back as `reads` and `bytes` go with as much again
  // for the postings. One read whole has its postings too, and none to come.
  const looked: Seg[] = [];
  let room = Math.floor((limits.reads - cost.reads) / 2);
  let left = limits.bytes / 2 - cost.bytes;
  let older = order.length - (probe ? 1 : 0);
  for (const g of order) {
    if (g !== probe) {
      older--;
      const lookups = use.length * LOOKUP_BYTES;
      const size = g.s.header.bytes;
      // Reading it whole mustn't take the bytes that the reads left could look older ones up with.
      const spare = left - lookups * Math.min(older, Math.floor((room - 1) / use.length));
      g.whole = small(g) && (size <= lookups || size <= spare);
      const [n, bytes] = g.whole ? [1, size] : [use.length, lookups];
      if (n > room || bytes > left) break;
      room -= n;
      left -= bytes;
    }
    looked.push(g);
  }
  await Promise.all(looked.filter((g) => g !== probe).map((g) => lookUp(g, use)));
  cost.entries = cost.reads - cost.whole;
  let read = looked.filter((g) => !bad.has(g.s));

  // 4. Common words over all of them, then what `bytes` and `reads` allow.
  const df = (w: string) => read.reduce((n, g) => n + (g.entries.get(w)?.df ?? 0), 0);
  if (mode === 'ranked') use = withoutCommon(use, df, read.reduce((n, g) => n + g.s.header.docs, 0));
  // An exact search reads nothing of a segment without every word.
  const reading = (g: Seg) => (mode === 'exact' && !words.every((w) => g.entries.has(w)) ? [] : use.filter((w) => g.entries.has(w)));
  const costOf = (g: Seg, list = reading(g)) => {
    const c = { bytes: 0, reads: 0 };
    for (const w of list) {
      const e = g.entries.get(w)!;
      if (e.inline) continue;
      c.bytes += e.bytes;
      c.reads += readsOf(e.at, e.bytes);
    }
    return c;
  };
  while (read.reduce((n, g) => n + costOf(g).bytes, cost.bytes) > limits.bytes) {
    const there = use.filter((w) => df(w) > 0);
    if (there.length < 2) break;
    const size = new Map(there.map((w) => [w, read.reduce((n, g) => n + (reading(g).includes(w) ? costOf(g, [w]).bytes : 0), 0)]));
    const most = there.reduce((a, b) => (size.get(b)! > size.get(a)! ? b : a));
    use = use.filter((w) => w !== most);
  }
  // Newest first; one that doesn't fit takes no room from those after it.
  let { bytes, reads: count } = cost;
  read = read.filter((g) => {
    const c = costOf(g);
    if (c.reads && (bytes + c.bytes > limits.bytes || count + c.reads > limits.reads)) return false;
    bytes += c.bytes;
    count += c.reads;
    return true;
  });
  for (const w of words) if (!use.includes(w)) leftOut.add(w);

  // 5. The postings, those of segments that may hold the same event together.
  const docs = read.reduce((n, g) => n + g.s.header.docs, 0);
  const tokens = read.reduce((n, g) => n + g.s.header.tokens, 0);
  const idf = new Map(use.map((w) => [w, Math.max(1e-6, Math.log((docs - df(w) + 0.5) / (df(w) + 0.5)))]));
  const average = Math.max(1, tokens) / Math.max(1, docs);
  const lengths = Float64Array.from({ length: 256 }, (_, n) => K1 * (1 - B + (B * (2 ** (n / 8) - 1)) / average));
  const from = o.since === undefined ? 0 : minuteOf(o.since);
  const to = o.until === undefined ? Infinity : minuteOf(o.until);
  const now = o.now / MIN;
  const found = new Found(mode, limits.places, limits.perThread);
  const memory = new Gate(limits.held);
  await Promise.all(
    together(read).map((group) =>
      memory.run(group.reduce((n, g) => n + costOf(g).bytes, 0), async () => {
        const lists = (
          await Promise.all(
            group.map(async (g) => {
              try {
                return await every(reading(g).map(async (w) => ({ g, p: await g.reader.walk(g.entries.get(w)!), idf: idf.get(w)! })));
              } catch (e) {
                fail(g.s, e);
                return [];
              }
            }),
          )
        ).flat();
        // Each one's newer ones of the same time, all of them searched: an
        // exact search needn't read one that hasn't every word to know so.
        const searched = group.filter((g) => !bad.has(g.s));
        const after = new Map(searched.map((g) => [g, covers(searched.filter((x) => newer(x.s, g.s) < 0 && x.s.header.t0 < g.t1 && x.t1 > g.s.header.t0))]));
        merge(lists, (g, at, hits) => {
          const { p: on } = at;
          const minute = on.ts[on.i]!;
          cost.scored += hits.length;
          if (minute < from || minute > to || (mode === 'exact' && hits.length < use.length) || o.exclude?.has(on.num)) return;
          let score = 0;
          for (const { p, idf } of hits) {
            const tf = p.tf[p.i]!;
            score += (idf * tf * (K1 + 1)) / (tf + lengths[p.norm[p.i]!]!);
          }
          score *= 1 + RECENCY_BOOST * 0.5 ** (Math.max(0, now - minute) / RECENCY_HALF_LIFE_MIN);
          const lo = on.lo[on.i]!;
          const old = after.get(g)!(minute * MIN, (minute + 1) * MIN);
          found.add({ runnerId: g.s.header.runnerId, segment: g.s.id, num: on.num, seq: Math.floor(lo / 256), piece: lo % 256, minute, score, ...(old ? { old } : {}) });
        });
      }),
    ),
  );
  cost.postings = cost.reads - cost.whole - cost.entries;

  cost.kept = found.kept;

  const done = new Set(read.map((g) => g.s).filter((s) => !bad.has(s)));
  cost.segments = wanted.length;
  cost.searched = done.size;
  const places = found.more([]);
  return {
    places,
    more: (gone) => found.more(gone),
    unkept: found.unkept,
    matched: found.matched,
    old: found.old,
    words: use,
    leftOut: [...leftOut],
    need: mode === 'ranked' ? need.filter((n) => use.includes(cutToken(n[0]!))) : need,
    reach: reachOf(o.runners ?? new Set(segments.map((x) => x.header.runnerId)), wanted, done, lost, o.until),
    failed,
    cost,
  };
}

/** A small segment read whole: its words' entries with their postings in them, and the rest of it let go. */
async function readWhole(g: Seg, words: readonly string[]): Promise<Map<string, TermEntry>> {
  const all = await g.part(0, 0, g.s.header.bytes);
  if (all.length !== g.s.header.bytes) throw new SegmentError('a segment ends early');
  const reader = SegmentReader.fromHeader(g.s.header, async (start, end) => all.subarray(start, end));
  const out = new Map<string, TermEntry>();
  for (const w of words) {
    const e = await reader.entry(w);
    if (e) out.set(w, e.inline ? e : { df: e.df, bytes: e.bytes, inline: all.slice(e.at, e.at + e.bytes) });
  }
  return out;
}

/** Newest first, but each computer's newest `floor` before anyone's older ones, so a busy one doesn't take all the room. */
function inOrder(segs: readonly Seg[], floor: number): Seg[] {
  const sorted = [...segs].sort((a, b) => (a.t1 === b.t1 ? b.s.header.t0 - a.s.header.t0 || newer(a.s, b.s) : b.t1 - a.t1));
  const nth = new Map<string, number>();
  const rank = new Map<Seg, number>();
  for (const g of sorted) {
    const n = nth.get(g.s.header.runnerId) ?? 0;
    nth.set(g.s.header.runnerId, n + 1);
    rank.set(g, Math.min(n, floor));
  }
  return sorted.sort((a, b) => rank.get(a)! - rank.get(b)!);
}

/** The words that tell events apart: without those in over COMMON of `docs`, when a rarer one is there to go by. */
function withoutCommon(words: string[], df: (w: string) => number, docs: number): string[] {
  const common = (w: string) => df(w) > COMMON * docs;
  return words.some((w) => df(w) > 0 && !common(w)) ? words.filter((w) => !common(w)) : words;
}

/** Segments of one computer whose periods overlap, however far that reaches, as one group: only they can hold the same event. */
function together(segs: readonly Seg[]): Seg[][] {
  const groups: { runnerId: string; end: number; of: Seg[] }[] = [];
  const sorted = [...segs].sort((a, b) => (a.s.header.runnerId === b.s.header.runnerId ? a.s.header.t0 - b.s.header.t0 : a.s.header.runnerId < b.s.header.runnerId ? -1 : 1));
  for (const g of sorted) {
    const last = groups.at(-1);
    if (last && last.runnerId === g.s.header.runnerId && g.s.header.t0 < last.end) {
      last.of.push(g);
      last.end = Math.max(last.end, g.t1);
    } else groups.push({ runnerId: g.s.header.runnerId, end: g.t1, of: [g] });
  }
  return groups.map((g) => g.of);
}

/** Whether a stretch of time is all inside the periods of these. */
function covers(segs: readonly Seg[]): (from: number, to: number) => boolean {
  const spans: [number, number][] = [];
  for (const g of [...segs].sort((a, b) => a.s.header.t0 - b.s.header.t0)) {
    const last = spans.at(-1);
    if (last && g.s.header.t0 <= last[1]) last[1] = Math.max(last[1], g.t1);
    else spans.push([g.s.header.t0, g.t1]);
  }
  return (from, to) => {
    // The last that starts by `from`.
    let lo = 0;
    let hi = spans.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (spans[mid]![0] <= from) lo = mid + 1;
      else hi = mid;
    }
    return lo > 0 && to <= spans[lo - 1]![1];
  };
}

type List = { g: Seg; p: PostingsWalk; idf: number };

const isBefore = (a: PostingsWalk, b: PostingsWalk) => a.num < b.num || (a.num === b.num && a.lo[a.i]! < b.lo[b.i]!);

// A heap of lists, the one whose next event comes first on top: put `l` at `at` or below it.
function sink(heap: List[], at: number, l: List): void {
  for (;;) {
    let next = 2 * at + 1;
    if (next >= heap.length) break;
    if (next + 1 < heap.length && isBefore(heap[next + 1]!.p, heap[next]!.p)) next++;
    if (!isBefore(heap[next]!.p, l.p)) break;
    heap[at] = heap[next]!;
    at = next;
  }
  heap[at] = l;
}

/** Each event's piece once, with the words its newest copy has (`hits`, all of segment `g`; `at` is one of them). */
function merge(lists: readonly List[], each: (g: Seg, at: List, hits: List[]) => void): void {
  const heap = [...lists];
  for (let k = (heap.length >> 1) - 1; k >= 0; k--) sink(heap, k, heap[k]!);
  // The lists on this event, off the heap; and those of its newest copy.
  const on: List[] = [];
  const hits: List[] = [];
  while (heap.length) {
    on.length = 0;
    hits.length = 0;
    do {
      on.push(heap[0]!);
      const last = heap.pop()!;
      if (heap.length) sink(heap, 0, last);
    } while (heap.length && !isBefore(on[0]!.p, heap[0]!.p));
    let { g } = on[0]!;
    for (const l of on) {
      if (l.g !== g && newer(l.g.s, g.s) < 0) {
        g = l.g;
        hits.length = 0;
      }
      if (l.g === g) hits.push(l);
    }
    each(g, hits[0]!, hits);
    for (const l of on) {
      if (!l.p.step()) continue;
      // Up from the end to its place.
      let at = heap.length;
      while (at > 0 && isBefore(l.p, heap[(at - 1) >> 1]!.p)) {
        heap[at] = heap[(at - 1) >> 1]!;
        at = (at - 1) >> 1;
      }
      heap[at] = l;
    }
  }
}

/**
 * The best matches so far, more of them than are answered: a ranked search's
 * by thread, an exact one's newest. Answered an event at a time (its best
 * piece, from one computer), and again without those that failed.
 */
class Found {
  matched = 0;
  old = 0;
  unkept = 0;
  kept = 0;
  private last?: Place;
  private mode: 'ranked' | 'exact';
  private most: number;
  private perThread: number;
  private threads = new Map<number, Place[]>();
  private threaded = 0;
  // An exact search's, and those of the event it's on.
  private list: Place[] = [];
  private pieces: Place[] = [];
  private answered = new Map<string, Place>();
  private failed = new Set<string>();

  constructor(mode: 'ranked' | 'exact', most: number, perThread: number) {
    this.mode = mode;
    this.most = most;
    this.perThread = perThread;
  }

  add(p: Place): void {
    // An event's pieces come one after another.
    const { last } = this;
    const same = last?.num === p.num && last.seq === p.seq && last.runnerId === p.runnerId;
    if (!same) this[p.old ? 'old' : 'matched']++;
    else if (last.old && !p.old) {
      this.old--;
      this.matched++;
    }
    if (!same || !p.old) this.last = p;
    if (this.mode === 'exact') this.addExact(p, same);
    else this.addRanked(p);
    this.kept = Math.max(this.kept, this.list.length + this.pieces.length + this.threaded);
  }

  private addExact(p: Place, same: boolean): void {
    if (!same) this.flush();
    this.pieces.push(p);
    if (this.pieces.length <= PIECES_KEPT) return;
    this.pieces.sort(newest).pop();
    this.unkept++;
  }

  // The event it was on, to the list with the others.
  private flush(): void {
    this.list.push(...this.pieces);
    this.pieces = [];
    if (this.list.length >= 2 * RESERVE * this.most) this.trim();
  }

  private addRanked(p: Place): void {
    const top = this.threads.get(p.num);
    if (!top) {
      this.threads.set(p.num, [p]);
      this.threaded++;
      if (this.threads.size >= 2 * RESERVE * this.most) this.fewer();
      return;
    }
    if (top.length >= RESERVE * this.perThread && best(top.at(-1)!, p) < 0) return void this.unkept++;
    let at = top.length;
    while (at > 0 && best(p, top[at - 1]!) < 0) at--;
    top.splice(at, 0, p);
    // Too many of its event's pieces: the worst of those goes, else the worst of all.
    const its = top.filter((x) => x.seq === p.seq);
    if (its.length > PIECES_KEPT) top.splice(top.indexOf(its.at(-1)!), 1);
    else if (top.length > RESERVE * this.perThread) top.pop();
    else return void this.threaded++;
    this.unkept++;
  }

  more(failed: readonly Place[]): Place[] {
    const key = (p: Place) => `${p.runnerId} ${p.num}:${p.seq}.${p.piece}`;
    const event = (p: Place) => `${p.num}:${p.seq}`;
    for (const p of failed) this.failed.add(key(p));
    this.flush();
    this.trim();
    const good = [...this.answered].flatMap(([k, p]) => (this.failed.has(k) ? [] : [p]));
    const shown = new Set(good.map(event));
    const count = new Map<number, number>();
    for (const p of good) count.set(p.num, (count.get(p.num) ?? 0) + 1);
    const out: Place[] = [];
    for (const p of this.mode === 'exact' ? this.list : [...this.threads.values()].flat().sort(best)) {
      if (good.length + out.length >= this.most) break;
      const n = count.get(p.num) ?? 0;
      if (this.failed.has(key(p)) || shown.has(event(p)) || (this.mode === 'ranked' && n >= this.perThread)) continue;
      out.push(p);
      shown.add(event(p));
      count.set(p.num, n + 1);
      this.answered.set(key(p), p);
    }
    return out;
  }

  // Only the threads whose best are among the best: none of the others' can be answered before all of those.
  private fewer(): void {
    const order = [...this.threads].sort((a, b) => best(a[1][0]!, b[1][0]!));
    for (const [num, list] of order.slice(RESERVE * this.most)) {
      this.threads.delete(num);
      this.threaded -= list.length;
      this.unkept += list.length;
    }
  }

  private trim(): void {
    this.list.sort(newest);
    this.unkept += Math.max(0, this.list.length - RESERVE * this.most);
    this.list.length = Math.min(this.list.length, RESERVE * this.most);
  }
}

/**
 * How far back each computer's text was searched: up to the end of the newest
 * segment that wasn't. None when no searched one goes past that, or it's past
 * what was asked for, or one's dates can't be known (`lost`).
 */
function reachOf(runners: ReadonlySet<string>, wanted: readonly FindSegment[], done: ReadonlySet<FindSegment>, lost: ReadonlySet<string>, until = Infinity): Reach[] {
  const end = (s: FindSegment) => s.header.t1 ?? Infinity;
  return [...runners].sort().map((runnerId) => {
    const its = wanted.filter((s) => s.header.runnerId === runnerId);
    const [yes, not] = [its.filter((s) => done.has(s)), its.filter((s) => !done.has(s))];
    const r = { runnerId, segments: its.length, searched: yes.length };
    if (lost.has(runnerId)) return { ...r, none: true };
    const from = Math.max(-Infinity, ...not.map(end));
    return from >= until || !yes.some((s) => end(s) > from) ? { ...r, none: true } : not.length ? { ...r, from } : r;
  });
}
