// An index segment: the words of one period of one runner's archive text,
// so a search in Convex reads a few ranges of a file instead of every text
// file (docs/archive-search-plan.md, stage 3). Pure and shared: the runner's
// builder (archive-segment-build.ts) writes segments with what's here, and
// Convex's search reads them with SegmentReader through a "read this byte
// range" function (a ranged fetch of file storage there, a buffer in tests).
//
// A segment is front, dictionary and postings, cut into parts of exactly
// PART_BYTES (the last shorter):
//
//   front     "TBSEG1\n", u32 (little-endian) length, the header's JSON,
//             padded to SLOT_BYTES
//   dict      slots + 1 slots of SLOT_BYTES
//   postings
//
// Dictionary: a term lives in its home slot, fnv1a32(seed ‖ term) mod slots,
// or the next one, so one read of two slots (a 4 KiB window) finds it. An
// entry is the term, its df, then its postings inline (only while the entry
// stays INLINE_ENTRY bytes or less) or their offset (from postingsStart) and
// length: never over MAX_ENTRY bytes, so a slot holds at least 13.
//
// Postings, by (num, seq, piece), in groups of one thread's at most
// GROUP_ENTRIES: a header (num - the last group's num, count, the first
// entry's unix minute), then each entry (seq - the last entry's seq << 1 |
// another piece than 0, [piece], the minute - the last minute zigzagged, tf
// (at most 31), norm), all unsigned LEB128 but tf and norm, a byte each. A
// list over SKIP_BYTES starts with a skip table: the group count, then each
// group's num delta and byte length.
import { FTS5_RUNS } from './archive-tokens.ts';

const SEGMENT_MAGIC = 'TBSEG1\n';
export const SEGMENT_FORMAT = 1;
// The tokenizer the words are cut by (segmentTokens): a change to it is a new one.
export const SEGMENT_TOKENIZER = 'fts5-unicode61/1';
// One part's size. Test 1 (billing of ranged reads) may change it, and
// nothing else needs to: every offset is from the segment's start.
export const PART_BYTES = 8 * 1024 * 1024;
const MAX_PARTS = 32;
// The most a segment may be: a build past it fails, and its periods stay dirty.
export const MAX_SEGMENT_BYTES = PART_BYTES * MAX_PARTS;
// The most a segment may be once it's put (the plan's SEG_MAX): one
// definition for both sides, Convex's put (convex/archiveFiles.ts
// PUT_MAX_PARTS, PUT_MAX_BYTES) importing it from here, and a test holding
// them together. A build stops at it (archive-build.ts, S5): a period
// whose segment would pass it isn't built and says so, `tooBig`, and is
// cut smaller (archive-periods.ts, layout). The writer's own limit above bounds what any
// segment may be, read or written.
export const SEG_MAX_PARTS = 8;
export const SEG_MAX_BYTES = PART_BYTES * SEG_MAX_PARTS;
export const SLOT_BYTES = 2048;
export const MAX_ENTRY = 150;
export const INLINE_ENTRY = 100;
export const GROUP_ENTRIES = 128;
export const SKIP_BYTES = 4096;
// Cut words: at this many code points or UTF-8 bytes, whichever comes first.
const MAX_TOKEN_CHARS = 64;
export const MAX_TOKEN_BYTES = 128;
export const MAX_TF = 31;
// A dictionary packing that overflows a slot is tried again this many times,
// each with a new seed and a quarter more slots, then the build fails.
export const MAX_REPACKS = 4;

export type SegmentHeader = {
  format: number;
  tokenizer: string;
  rules: number;
  runnerId: string;
  // The period, ms since 1970 (t1 null: open-ended, today).
  t0: number;
  t1: number | null;
  builtRev: number;
  buildSeq: number;
  seed: number;
  docs: number;
  tokens: number;
  slots: number;
  dictStart: number;
  postingsStart: number;
  bytes: number;
};

// ---- words, as FTS5's unicode61 makes them (archive-tokens.ts)

const RUN_STARTS = new Uint32Array(FTS5_RUNS.length / 3);
for (let i = 0; i < RUN_STARTS.length; i++) RUN_STARTS[i] = FTS5_RUNS[i * 3]!;

function runOf(c: number): number {
  let lo = 0;
  let hi = RUN_STARTS.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (RUN_STARTS[mid]! <= c) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

// The first 128 code points' kind, looked up without a search.
const ASCII_KIND = new Int8Array(128);
for (let c = 0; c < 128; c++) ASCII_KIND[c] = FTS5_RUNS[runOf(c) * 3 + 1]!;

// ASCII word characters fold as toLowerCase folds them (A-Z only), the table says (a test holds it).
function asciiWord(text: string, from: number, to: number): string {
  return text.slice(from, to).toLowerCase();
}

/**
 * ftsTokens a stretch at a time (a build gives a big row in a few slices):
 * feed() the text in order, cut anywhere but inside a surrogate pair, then
 * end().
 */
export class Tokens {
  readonly out: string[] = [];
  private word = '';
  // Each word given to it rather than kept in `out` (a big row's words
  // counted as they come, never all held at once).
  private sink?: (word: string) => void;

  constructor(sink?: (word: string) => void) {
    if (sink) this.sink = sink;
  }

  private push(word: string): void {
    if (this.sink) this.sink(word);
    else this.out.push(word);
  }

  feed(text: string, from = 0, to = text.length): void {
    let word = this.word;
    // A run of ASCII word characters from `start`, taken whole as it ends
    // (sliced and folded at once: no string made a character at a time).
    let start = -1;
    for (let i = from; i < to; i++) {
      let c = text.charCodeAt(i);
      if (c < 128) {
        const kind = ASCII_KIND[c];
        if (kind === 1) {
          if (start < 0) start = i;
          continue;
        }
        if (start >= 0) {
          word += asciiWord(text, start, i);
          start = -1;
        }
        if (kind === 0 && word) {
          this.push(word);
          word = '';
        }
        continue;
      }
      if (start >= 0) {
        word += asciiWord(text, start, i);
        start = -1;
      }
      if (c >= 0xd800 && c < 0xdc00 && i + 1 < to) {
        const lo = text.charCodeAt(i + 1);
        if (lo >= 0xdc00 && lo < 0xe000) {
          c = (c - 0xd800) * 0x400 + (lo - 0xdc00) + 0x10000;
          i++;
        }
      }
      // A lone surrogate is U+FFFD, as it is once in UTF-8 (the index, a segment's terms).
      if (c >= 0xd800 && c <= 0xdfff) c = 0xfffd;
      const r = runOf(c);
      const kind = FTS5_RUNS[r * 3 + 1];
      if (kind === 1) word += String.fromCodePoint(c + FTS5_RUNS[r * 3 + 2]!);
      else if (kind === 0 && word) {
        this.push(word);
        word = '';
      }
    }
    if (start >= 0) word += asciiWord(text, start, to);
    this.word = word;
  }

  end(): string[] {
    if (this.word) this.push(this.word);
    this.word = '';
    return this.out;
  }
}

/** Every word of `text` in order, as the thread index's FTS5 has them (uncut). */
export function ftsTokens(text: string): string[] {
  const t = new Tokens();
  t.feed(text);
  return t.end();
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** A word as a segment keys it: cut at MAX_TOKEN_CHARS or MAX_TOKEN_BYTES, on a code point. */
export function cutToken(word: string): string {
  let chars = 0;
  let bytes = 0;
  let end = 0;
  for (const ch of word) {
    const c = ch.codePointAt(0)!;
    const n = c < 0x80 ? 1 : c < 0x800 ? 2 : c < 0x10000 ? 3 : 4;
    if (chars + 1 > MAX_TOKEN_CHARS || bytes + n > MAX_TOKEN_BYTES) break;
    chars++;
    bytes += n;
    end += ch.length;
  }
  return word.slice(0, end);
}

/**
 * Whether a query word is a single letter or digit (ASCII, as é is e here):
 * nearly every event has them, so a ranked search leaves them out beside
 * longer words. Any other single character may be a word (Chinese, Japanese).
 */
export function isLetter(word: string): boolean {
  return /^[\x00-\x7f]$/.test(word);
}

/** The words a segment keys `text` by, in order, repeats kept. Queries are cut the same way. */
export function segmentTokens(text: string): string[] {
  return ftsTokens(text).map(cutToken);
}

// ---- hashing and numbers

/** FNV-1a, 32 bits, of the seed's four bytes (little-endian) then `bytes`. */
function fnv1a32(seed: number, bytes: Uint8Array): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < 4; i++) {
    h ^= (seed >>> (i * 8)) & 0xff;
    h = Math.imul(h, 0x01000193);
  }
  for (const b of bytes) {
    h ^= b;
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** A packing's seed: another for every build (buildSeq) and every try of one. */
export function seedOf(buildSeq: number, attempt: number): number {
  return fnv1a32(attempt, encoder.encode(`seg:${buildSeq}`));
}

export function homeSlot(seed: number, term: Uint8Array, slots: number): number {
  return fnv1a32(seed, term) % slots;
}

export function utf8(text: string): Uint8Array {
  return encoder.encode(text);
}

/** A ms time as a posting has it: whole minutes since 1970, a time before it as 0. */
export function minuteOf(ts: number): number {
  // Undated (0) for a time that isn't one; the last minute a segment can say for one past it.
  if (!(ts > 0)) return 0;
  return Math.min(MAX_MINUTE, Math.floor(ts / 60_000));
}
// The last minute a posting can hold (a u32), about the year 10136.
const MAX_MINUTE = 0xffffffff;

/** Unsigned LEB128, appended to `out`. */
export function putVar(out: number[], n: number): void {
  if (!Number.isSafeInteger(n) || n < 0) throw new Error(`not a count: ${n}`);
  while (n >= 0x80) {
    out.push((n % 0x80) | 0x80);
    n = Math.floor(n / 0x80);
  }
  out.push(n);
}

export const zigzag = (n: number) => (n < 0 ? -2 * n - 1 : 2 * n);
const unzigzag = (n: number) => (n % 2 ? -(n + 1) / 2 : n / 2);

export class SegmentError extends Error {}
/** A segment past the most it may be (SegmentBuildOptions.maxBytes, SEG_MAX_BYTES for a build): sizes only in its words. */
export class SegmentTooBig extends SegmentError {}

// Reads what a segment holds, never past `end`: a bad segment is an error, never a wrong answer.
class Cursor {
  readonly bytes: Uint8Array;
  at: number;
  readonly end: number;
  constructor(bytes: Uint8Array, at: number, end: number) {
    this.bytes = bytes;
    this.at = at;
    this.end = end;
  }
  byte(): number {
    if (this.at >= this.end) throw new SegmentError('a segment ends early');
    return this.bytes[this.at++]!;
  }
  num(): number {
    let n = 0;
    let scale = 1;
    for (let i = 0; i < 8; i++) {
      const b = this.byte();
      n += (b & 0x7f) * scale;
      if (n > Number.MAX_SAFE_INTEGER) throw new SegmentError('a number too big in a segment');
      if (b < 0x80) return n;
      scale *= 0x80;
    }
    throw new SegmentError('a number too long in a segment');
  }
  take(n: number): Uint8Array {
    if (n < 0 || this.at + n > this.end) throw new SegmentError('a segment ends early');
    const out = this.bytes.subarray(this.at, this.at + n);
    this.at += n;
    return out;
  }
}

// ---- the front

export function frontBytes(h: SegmentHeader): Uint8Array {
  const json = encoder.encode(JSON.stringify(h));
  const magic = encoder.encode(SEGMENT_MAGIC);
  if (magic.length + 4 + json.length > SLOT_BYTES) throw new SegmentError("a segment's header is too long");
  const out = new Uint8Array(SLOT_BYTES);
  out.set(magic, 0);
  new DataView(out.buffer).setUint32(magic.length, json.length, true);
  out.set(json, magic.length + 4);
  return out;
}

/**
 * A segment's header from its first SLOT_BYTES (at least that many bytes):
 * its magic, format and tokenizer known, every field of its kind and in
 * bounds, its period a real one. Throws SegmentError otherwise. Convex's
 * put reads part 0's front with it (convex/archive.ts putSegment).
 */
export function readFront(bytes: Uint8Array): SegmentHeader {
  const magic = encoder.encode(SEGMENT_MAGIC);
  if (bytes.length < SLOT_BYTES || magic.some((b, i) => bytes[i] !== b)) throw new SegmentError('not a segment');
  const len = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(magic.length, true);
  if (len > SLOT_BYTES - magic.length - 4) throw new SegmentError("a segment's header is too long");
  let parsed: unknown;
  try {
    parsed = JSON.parse(decoder.decode(bytes.subarray(magic.length + 4, magic.length + 4 + len)));
  } catch {
    throw new SegmentError("a segment's header isn't JSON");
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new SegmentError("a segment's header isn't an object");
  return checkHeader(parsed as SegmentHeader);
}

function checkHeader(h: SegmentHeader): SegmentHeader {
  const whole = (n: unknown, max = Number.MAX_SAFE_INTEGER) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 && n <= max;
  if (!whole(h.rules) || typeof h.runnerId !== 'string' || !whole(h.builtRev) || !whole(h.buildSeq) || !whole(h.docs) || !whole(h.tokens)) throw new SegmentError("a segment's header has a field of the wrong kind");
  if (h.format !== SEGMENT_FORMAT) throw new SegmentError(`segment format ${String(h.format)} isn't known`);
  if (h.tokenizer !== SEGMENT_TOKENIZER) throw new SegmentError(`segment tokenizer ${String(h.tokenizer)} isn't known`);
  if (!whole(h.slots, 1 << 20) || h.slots < 1 || !whole(h.seed, 0xffffffff) || !whole(h.bytes, MAX_SEGMENT_BYTES)) throw new SegmentError("a segment's header is out of bounds");
  if (h.dictStart !== SLOT_BYTES || h.postingsStart !== SLOT_BYTES * (h.slots + 2) || h.postingsStart > h.bytes) throw new SegmentError("a segment's header is out of bounds");
  if (!whole(h.t0) || (h.t1 !== null && (!whole(h.t1) || h.t1 <= h.t0))) throw new SegmentError("a segment's period is out of bounds");
  return h;
}

// ---- reading

// The bytes from `start` up to `end` of a segment (a ranged read of its parts).
export type ReadRange = (start: number, end: number) => Promise<Uint8Array>;

/** A segment read a range at a time from its parts, each PART_BYTES but the last: one read a part a range touches. */
export function partsReader(readPart: (part: number, start: number, end: number) => Promise<Uint8Array>, partBytes = PART_BYTES): ReadRange {
  return async (start, end) => {
    // All in one part: its bytes as they came, with no copy beside them.
    const first = Math.floor(start / partBytes);
    if (end > start && end <= (first + 1) * partBytes) {
      const got = await readPart(first, start - first * partBytes, end - first * partBytes);
      if (got.length !== end - start) throw new SegmentError('a segment part ends early');
      return got;
    }
    const out = new Uint8Array(end - start);
    for (let at = start; at < end; ) {
      const part = Math.floor(at / partBytes);
      const to = Math.min(end, (part + 1) * partBytes);
      const got = await readPart(part, at - part * partBytes, to - part * partBytes);
      if (got.length !== to - at) throw new SegmentError('a segment part ends early');
      out.set(got, at - start);
      at = to;
    }
    return out;
  };
}

/** A term's postings: parallel arrays, one entry an event's piece the word is in. */
export type Postings = {
  df: number;
  // num (hi) and seq × 256 + piece (lo): the key the action sorts by.
  hi: Uint32Array;
  lo: Uint32Array;
  // Unix minutes.
  ts: Uint32Array;
  tf: Uint8Array;
  norm: Uint8Array;
};

/** A term's dictionary entry (SegmentReader.entry): its postings' bytes, inline or at `at` from the segment's start. */
export type TermEntry = { df: number; bytes: number } & ({ inline: Uint8Array; at?: undefined } | { inline?: undefined; at: number });

export class SegmentReader {
  readonly header: SegmentHeader;
  private read: ReadRange;
  private constructor(header: SegmentHeader, read: ReadRange) {
    this.header = header;
    this.read = read;
  }

  static async open(read: ReadRange): Promise<SegmentReader> {
    return new SegmentReader(readFront(await read(0, SLOT_BYTES)), read);
  }

  /** One opened from a header kept elsewhere (Convex's segment row and its `front`), with no read of its front; held to readFront's checks. */
  static fromHeader(header: SegmentHeader, read: ReadRange): SegmentReader {
    return new SegmentReader(checkHeader({ ...header }), read);
  }

  /**
   * The term's dictionary entry (cut as a query word is), or undefined when
   * the segment hasn't it: how many pieces it's in and how many bytes its
   * postings are, one read, so a search knows what they cost before it
   * reads them (postings()).
   */
  async entry(word: string): Promise<TermEntry | undefined> {
    const term = utf8(cutToken(word));
    if (!term.length) return undefined;
    const h = this.header;
    const slot = homeSlot(h.seed, term, h.slots);
    const start = h.dictStart + slot * SLOT_BYTES;
    const window = await this.read(start, start + 2 * SLOT_BYTES);
    if (window.length !== 2 * SLOT_BYTES) throw new SegmentError('a segment ends early');
    for (let s = 0; s < 2; s++) {
      const c = new Cursor(window, s * SLOT_BYTES, (s + 1) * SLOT_BYTES);
      while (c.at < c.end) {
        const len = c.byte();
        if (len === 0) break;
        if (len > MAX_TOKEN_BYTES) throw new SegmentError('a term too long in a segment');
        const t = c.take(len);
        const df = c.num();
        const x = c.num();
        const n = Math.floor(x / 2);
        const inline = x % 2 === 1 ? c.take(n) : undefined;
        const at = inline ? 0 : h.postingsStart + c.num();
        if (len !== term.length || !t.every((b, i) => b === term[i])) continue;
        if (df < 1 || df > h.docs) throw new SegmentError('a term in more documents than its segment has');
        shortOf(df, n);
        // A copy, so an entry kept doesn't keep its whole window.
        if (inline) return { df, bytes: n, inline: inline.slice() };
        if (at + n > h.bytes) throw new SegmentError('postings past the segment');
        return { df, bytes: n, at };
      }
    }
    return undefined;
  }

  /** An entry's postings: no read when they're inline. */
  async postings(e: TermEntry): Promise<Postings> {
    return decodePostings(await this.bytesOf(e), e.df);
  }

  /** The same a group at a time, every one checked first: a bad one is an error before any is used. */
  async walk(e: TermEntry): Promise<PostingsWalk> {
    const bytes = await this.bytesOf(e);
    for (const w = new PostingsWalk(bytes, e.df); w.step(); );
    return new PostingsWalk(bytes, e.df);
  }

  private async bytesOf(e: TermEntry): Promise<Uint8Array> {
    if (e.inline) return e.inline;
    const bytes = await this.read(e.at, e.at + e.bytes);
    if (bytes.length !== e.bytes) throw new SegmentError('a segment ends early');
    return bytes;
  }

  /** The term's postings, or undefined when the segment hasn't it. */
  async lookup(word: string): Promise<Postings | undefined> {
    const e = await this.entry(word);
    return e && this.postings(e);
  }
}

/**
 * A term's postings one at a time, in key order, a group of them decoded at
 * once: what a search holds of a common word is then its bytes, not three
 * and a half times that more. It starts on the first; `step` goes to the next.
 */
export class PostingsWalk {
  // The one it's on: `num` (hi), and lo, ts, tf and norm at `i`.
  num = 0;
  i = 0;
  readonly lo: Uint32Array;
  readonly ts: Uint32Array;
  readonly tf: Uint8Array;
  readonly norm: Uint8Array;
  readonly df: number;
  private c: Cursor;
  // In this group, and in those before it; the last one's lo.
  private n = 0;
  private before = 0;
  private last = -1;

  constructor(bytes: Uint8Array, df: number) {
    this.df = df;
    this.c = new Cursor(bytes, 0, bytes.length);
    if (bytes.length > SKIP_BYTES) {
      const groups = this.c.num();
      for (let i = 0; i < groups; i++) {
        this.c.num();
        this.c.num();
      }
    }
    shortOf(df, bytes.length);
    const most = Math.min(df, GROUP_ENTRIES);
    this.lo = new Uint32Array(most);
    this.ts = new Uint32Array(most);
    this.tf = new Uint8Array(most);
    this.norm = new Uint8Array(most);
    this.group();
  }

  /** On to the next: false when there's none. */
  step(): boolean {
    return ++this.i < this.n || this.group();
  }

  private group(): boolean {
    const { c, df } = this;
    this.before += this.n;
    this.i = 0;
    this.n = 0;
    if (c.at >= c.end) {
      if (this.before !== df) throw new SegmentError('postings not as many as their count');
      return false;
    }
    const num = this.num + c.num();
    const count = c.num();
    let minute = c.num();
    let seq = 0;
    if (count < 1 || count > GROUP_ENTRIES || this.before + count > df || num > 0xffffffff) throw new SegmentError('a postings group out of bounds');
    let last = num === this.num ? this.last : -1;
    for (let k = 0; k < count; k++) {
      const x = c.num();
      seq += Math.floor(x / 2);
      const piece = x % 2 ? c.num() : 0;
      minute += unzigzag(c.num());
      if (piece > 255 || seq > 0xffffff || minute < 0 || minute > 0xffffffff) throw new SegmentError('a posting out of bounds');
      const lo = seq * 256 + piece;
      if (lo <= last) throw new SegmentError('postings out of order');
      this.lo[k] = last = lo;
      this.ts[k] = minute;
      this.tf[k] = c.byte();
      this.norm[k] = c.byte();
    }
    this.last = last;
    this.num = num;
    this.n = count;
    return true;
  }
}

// At least one, and 4 bytes or more each: checked before anything is made for `df` of them.
function shortOf(df: number, bytes: number): void {
  if (!(df >= 1) || df * 4 > bytes) throw new SegmentError('postings shorter than their count');
}

/** A term's postings, from their bytes (a skip table first when over SKIP_BYTES). */
function decodePostings(bytes: Uint8Array, df: number): Postings {
  const w = new PostingsWalk(bytes, df);
  const p: Postings = { df, hi: new Uint32Array(df), lo: new Uint32Array(df), ts: new Uint32Array(df), tf: new Uint8Array(df), norm: new Uint8Array(df) };
  let i = 0;
  do {
    p.hi[i] = w.num;
    p.lo[i] = w.lo[w.i]!;
    p.ts[i] = w.ts[w.i]!;
    p.tf[i] = w.tf[w.i]!;
    p.norm[i] = w.norm[w.i]!;
    i++;
  } while (w.step());
  return p;
}
