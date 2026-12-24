// Writes an index segment (archive-segment.ts has the format). Pure: the
// runner's build (archive-build.ts) gives it one period's documents, thread
// by thread in num order and each thread's in key order, and takes the bytes
// back a slice at a time.
//
// Memory: each term's postings are encoded as its groups close, into a
// shared arena of ARENA_BLOCK blocks, so what's held is about the size of
// the postings themselves plus the dictionary's terms.
import {
  GROUP_ENTRIES,
  homeSlot,
  INLINE_ENTRY,
  MAX_ENTRY,
  MAX_REPACKS,
  MAX_SEGMENT_BYTES,
  MAX_TF,
  minuteOf,
  putVar,
  SEGMENT_FORMAT,
  SEGMENT_TOKENIZER,
  SegmentError,
  SegmentTooBig,
  seedOf,
  cutToken,
  Tokens,
  SKIP_BYTES,
  SLOT_BYTES,
  frontBytes,
  utf8,
  zigzag,
  type SegmentHeader,
} from './archive-segment.ts';

const ARENA_BLOCK = 4 * 1024 * 1024;
// Slots for a dictionary: enough that slots are at most 60% full by bytes
// (1229 of 2048) and hold at most 45 terms each. One is enough for a few
// words (what doesn't fit goes to the extra slot after it), so the smallest
// segment is 6 KiB. No reader assumes a number: the header says it.
const FILL_BYTES = 1229;
const FILL_TERMS = 45;

type Term = {
  df: number;
  // Closed groups: [arena ref, byte length, num] for each.
  groups: number[];
  // The last closed group's num, and the open group's entries (this
  // thread's), four numbers each (key, minute, tf, norm); null when none,
  // as most terms are most of the time.
  lastNum: number;
  open: number[] | null;
};

export type SegmentBuildOptions = {
  runnerId: string;
  rules: number;
  t0: number;
  t1: number | null;
  builtRev: number;
  buildSeq: number;
  // The most the segment may be (MAX_SEGMENT_BYTES if not given): past it,
  // finishing throws SegmentTooBig, or adding does as soon as the postings
  // alone are past it.
  maxBytes?: number;
  // For tests: the home slot of a term (the format's own otherwise), and the slots to start from.
  home?: (seed: number, term: Uint8Array, slots: number) => number;
  slots?: number;
};

// finishing() yields after this many terms, and this many bytes written.
const YIELD_TERMS = 4096;
const YIELD_BYTES = 1 << 20;
const YIELD_CHARS = 1 << 16;
const YIELD_SLOTS = 1024;

export type SegmentStats = { docs: number; tokens: number; terms: number; slots: number; packings: number; dictFill: number; bytes: number; postingsBytes: number };
type Finished = { header: SegmentHeader; stats: SegmentStats };

// A document's length as BM25 uses it, in a byte: 8 × log2(1 + its words).
const normOf = (tokens: number) => Math.min(255, Math.round(8 * Math.log2(1 + tokens)));

export class SegmentWriter {
  private terms = new Map<string, Term>();
  private touched: Term[] = [];
  private arena: Uint8Array[] = [];
  private used = ARENA_BLOCK;
  // Bytes of postings put in the arena so far: every one of them is in the
  // segment as it is (an inline entry's or the postings'), so a segment
  // is at least this big.
  private stored = 0;
  private num = -1;
  private docs = 0;
  private tokens = 0;
  private lastKey = -1;
  private o: SegmentBuildOptions;

  constructor(o: SegmentBuildOptions) {
    this.o = o;
  }

  /** Documents with words so far (none: an empty segment, never written). */
  get documents(): number {
    return this.docs;
  }

  /** Postings so far: the arena's size, for the size cap. */
  get bytes(): number {
    return this.arena.length * ARENA_BLOCK;
  }

  /** The next thread's documents follow (nums only ever rise). */
  thread(num: number): void {
    if (!Number.isSafeInteger(num) || num <= this.num || num > 0xffffffff) throw new SegmentError('threads out of order');
    this.flush();
    this.num = num;
    this.lastKey = -1;
  }

  /** One piece of an event: its words (none: left out). */
  add(seq: number, piece: number, ts: number, text: string): void {
    const g = this.adding(seq, piece, ts, text);
    while (!g.next().done);
  }

  /** add() a little at a time: it yields after each YIELD_CHARS of text read for words. */
  *adding(seq: number, piece: number, ts: number, text: string): Generator<void, void> {
    if (!Number.isSafeInteger(seq) || !Number.isSafeInteger(piece) || seq < 0 || piece < 0 || piece > 255 || seq > 0xffffff) throw new SegmentError('a document out of bounds');
    const key = seq * 256 + piece;
    if (this.num < 0 || key <= this.lastKey) throw new SegmentError('documents out of order');
    this.lastKey = key;
    // Each word counted as it's read (cut as a query word is).
    const tf = new Map<string, number>();
    let count = 0;
    const tokens = new Tokens((w) => {
      const cut = cutToken(w);
      tf.set(cut, (tf.get(cut) ?? 0) + 1);
      count++;
    });
    for (let at = 0; at < text.length; ) {
      let to = Math.min(text.length, at + YIELD_CHARS);
      // Never between the halves of a surrogate pair.
      if (to < text.length && (text.charCodeAt(to) & 0xfc00) === 0xdc00) to++;
      tokens.feed(text, at, to);
      at = to;
      if (at < text.length) yield;
    }
    tokens.end();
    if (!count) return;
    const norm = normOf(count);
    const minute = minuteOf(ts);
    this.docs++;
    this.tokens += count;
    for (const [w, n] of tf) {
      let t = this.terms.get(w);
      if (!t) {
        t = { df: 0, groups: [], lastNum: 0, open: null };
        this.terms.set(w, t);
      }
      if (!t.open) {
        t.open = [];
        this.touched.push(t);
      }
      t.df++;
      t.open.push(key, minute, Math.min(MAX_TF, n), norm);
      if (t.open.length >= GROUP_ENTRIES * 4) this.close(t);
    }
  }

  // This thread's entries of each term it had, as groups in the arena.
  private flush(): void {
    for (const t of this.touched) if (t.open) this.close(t);
    this.touched = [];
  }

  private close(t: Term): void {
    const e = t.open!;
    const out: number[] = [];
    putVar(out, this.num - t.lastNum);
    putVar(out, e.length / 4);
    putVar(out, e[1]!);
    let seq = 0;
    let minute = e[1]!;
    for (let i = 0; i < e.length; i += 4) {
      const s = Math.floor(e[i]! / 256);
      const piece = e[i]! % 256;
      putVar(out, (s - seq) * 2 + (piece ? 1 : 0));
      if (piece) putVar(out, piece);
      putVar(out, zigzag(e[i + 1]! - minute));
      out.push(e[i + 2]!, e[i + 3]!);
      seq = s;
      minute = e[i + 1]!;
    }
    t.groups.push(this.put(out), out.length, this.num);
    t.lastNum = this.num;
    t.open = null;
  }

  private put(bytes: number[]): number {
    // Past the most the segment may be already: it would be refused at the
    // end, so it's refused now, before more is read and held. Never one that
    // fits (the segment holds every byte stored, and more).
    const most = Math.min(this.o.maxBytes ?? MAX_SEGMENT_BYTES, MAX_SEGMENT_BYTES);
    if (this.stored + bytes.length > most) throw new SegmentTooBig(`the period's postings alone are past ${most} bytes`);
    this.stored += bytes.length;
    if (this.used + bytes.length > ARENA_BLOCK) {
      if (this.bytes + ARENA_BLOCK > MAX_SEGMENT_BYTES) throw new SegmentTooBig(`the period's postings are past ${MAX_SEGMENT_BYTES} bytes`);
      this.arena.push(new Uint8Array(ARENA_BLOCK));
      this.used = 0;
    }
    const block = this.arena.length - 1;
    this.arena[block]!.set(bytes, this.used);
    const ref = block * ARENA_BLOCK + this.used;
    this.used += bytes.length;
    return ref;
  }

  private slice(ref: number, len: number): Uint8Array {
    const block = Math.floor(ref / ARENA_BLOCK);
    const at = ref % ARENA_BLOCK;
    return this.arena[block]!.subarray(at, at + len);
  }

  /**
   * The segment, given to `write` in order (front, dictionary, postings),
   * and what it came to. Throws SegmentError when the dictionary won't
   * pack in MAX_REPACKS + 1 tries, SegmentTooBig when it's past `maxBytes`.
   */
  finish(write: (bytes: Uint8Array) => void): Finished {
    const g = this.finishing(write);
    for (;;) {
      const r = g.next();
      if (r.done) return r.value;
    }
  }

  /**
   * finish() a little at a time: it yields after each small piece of work
   * (a few thousand terms, a packing, a megabyte written), so a build's
   * slice stops in time (archive-build.ts).
   */
  *finishing(write: (bytes: Uint8Array) => void): Generator<void, Finished> {
    this.flush();
    yield;
    // Each term's place in the postings, and its dictionary entry (whose
    // bytes start with the term). In the map's order: the format needs no
    // order, so nothing is sorted. Each term goes from the map as its entry
    // is made, so the two are never both whole.
    let entries: Uint8Array[] | null = [];
    const lists: { groups: number[]; skip: number[] }[] = [];
    let offset = 0;
    let dictBytes = 0;
    let n = 0;
    for (const [w, t] of this.terms) {
      if (++n % YIELD_TERMS === 0) yield;
      this.terms.delete(w);
      const term = utf8(w);
      let len = 0;
      for (let i = 1; i < t.groups.length; i += 3) len += t.groups[i]!;
      const skip: number[] = [];
      if (len > SKIP_BYTES) {
        putVar(skip, t.groups.length / 3);
        let num = 0;
        for (let i = 0; i < t.groups.length; i += 3) {
          putVar(skip, t.groups[i + 2]! - num);
          putVar(skip, t.groups[i + 1]!);
          num = t.groups[i + 2]!;
        }
      }
      const total = skip.length + len;
      const head: number[] = [term.length, ...term];
      putVar(head, t.df);
      const inline = head.length + 5 + total <= INLINE_ENTRY;
      putVar(head, total * 2 + (inline ? 1 : 0));
      let entry: Uint8Array;
      if (inline) {
        const body = new Uint8Array(head.length + total);
        body.set(head, 0);
        let at = head.length;
        for (let i = 0; i < t.groups.length; i += 3) {
          body.set(this.slice(t.groups[i]!, t.groups[i + 1]!), at);
          at += t.groups[i + 1]!;
        }
        entry = body;
      } else {
        putVar(head, offset);
        entry = Uint8Array.from(head);
        lists.push({ groups: t.groups, skip });
        offset += total;
      }
      if (entry.length > MAX_ENTRY) throw new SegmentError(`a dictionary entry of ${entry.length} bytes`);
      entries.push(entry);
      dictBytes += entry.length;
    }
    const terms = entries.length;
    let slots = this.o.slots ?? Math.max(1, Math.ceil(dictBytes / FILL_BYTES), Math.ceil(terms / FILL_TERMS));
    const home = this.o.home ?? homeSlot;
    let packed: Uint8Array | undefined;
    let seed = 0;
    let packings = 0;
    for (let attempt = 0; attempt <= MAX_REPACKS && !packed; attempt++) {
      if (attempt) slots = Math.ceil(slots * 1.25) | 1;
      seed = seedOf(this.o.buildSeq, attempt);
      packings++;
      packed = yield* pack(entries, slots, (term) => home(seed, term, slots));
      yield;
    }
    entries = null;
    if (!packed) throw new SegmentError(`the dictionary didn't pack in ${packings} tries`);
    const postingsStart = SLOT_BYTES * (slots + 2);
    const bytes = postingsStart + offset;
    const most = Math.min(this.o.maxBytes ?? MAX_SEGMENT_BYTES, MAX_SEGMENT_BYTES);
    if (bytes > most) throw new SegmentTooBig(`the segment would be ${bytes} bytes, past ${most}`);
    const header: SegmentHeader = {
      format: SEGMENT_FORMAT,
      tokenizer: SEGMENT_TOKENIZER,
      rules: this.o.rules,
      runnerId: this.o.runnerId,
      t0: this.o.t0,
      t1: this.o.t1,
      builtRev: this.o.builtRev,
      buildSeq: this.o.buildSeq,
      seed,
      docs: this.docs,
      tokens: this.tokens,
      slots,
      dictStart: SLOT_BYTES,
      postingsStart,
      bytes,
    };
    write(frontBytes(header));
    write(packed);
    let since = 0;
    for (const { groups, skip } of lists) {
      if (skip.length) write(Uint8Array.from(skip));
      for (let i = 0; i < groups.length; i += 3) {
        write(this.slice(groups[i]!, groups[i + 1]!));
        since += groups[i + 1]!;
        if (since >= YIELD_BYTES) {
          since = 0;
          yield;
        }
      }
    }
    return { header, stats: { docs: this.docs, tokens: this.tokens, terms, slots, packings, dictFill: dictBytes / (slots * SLOT_BYTES), bytes, postingsBytes: offset } };
  }
}

// One pass: slot i takes what slot i-1 passed on (it must all fit), then
// its own entries, and passes on what doesn't fit to i+1 (the last slot's
// to the extra one). Undefined when a slot can't hold what it was passed.
function* pack(entries: Uint8Array[], slots: number, home: (term: Uint8Array) => number): Generator<void, Uint8Array | undefined> {
  const own: Uint8Array[][] = Array.from({ length: slots }, () => []);
  for (let i = 0; i < entries.length; i++) {
    if (i && i % YIELD_TERMS === 0) yield;
    const e = entries[i]!;
    own[home(e.subarray(1, 1 + e[0]!))]!.push(e);
  }
  yield;
  const out = new Uint8Array((slots + 1) * SLOT_BYTES);
  let passed: Uint8Array[] = [];
  for (let i = 0; i <= slots; i++) {
    if (i && i % YIELD_SLOTS === 0) yield;
    let at = i * SLOT_BYTES;
    const end = at + SLOT_BYTES;
    for (const e of passed) {
      if (at + e.length > end) return undefined;
      out.set(e, at);
      at += e.length;
    }
    passed = [];
    for (const e of own[i] ?? []) {
      if (at + e.length <= end) {
        out.set(e, at);
        at += e.length;
      } else passed.push(e);
    }
    // Done with: let it go as the pass moves on.
    if (i < slots) own[i] = [];
  }
  return passed.length ? undefined : out;
}
