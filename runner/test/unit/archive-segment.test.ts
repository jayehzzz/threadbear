// The index segment's format (archive-segment.ts) and its writer
// (archive-segment-build.ts): words as FTS5 makes them, cut words, a
// dictionary that packs or fails in a bounded number of tries, and a
// segment read back through a range reader finding exactly what a scan does.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { cutToken, ftsTokens, Tokens, MAX_ENTRY, MAX_REPACKS, MAX_TOKEN_BYTES, partsReader, readFront, segmentTokens, SegmentReader, SegmentError, SLOT_BYTES, utf8, type ReadRange } from '../../src/archive-segment.ts';
import { SegmentWriter } from '../../src/archive-segment-build.ts';
import { FTS5_SQLITE } from '../../src/archive-tokens.ts';

// The thread index's own FTS5 table, as stage 1 makes it, and the words it keeps of each text.
function fts5(texts: string[]): string[][] {
  const db = new DatabaseSync(':memory:');
  db.exec("CREATE VIRTUAL TABLE d USING fts5(body, tokenize='unicode61'); CREATE VIRTUAL TABLE v USING fts5vocab(d, 'instance');");
  const ins = db.prepare('INSERT INTO d(rowid, body) VALUES (?, ?)');
  texts.forEach((t, i) => ins.run(i + 1, t));
  const out: string[][] = texts.map(() => []);
  for (const r of db.prepare('SELECT doc, term FROM v ORDER BY doc, offset').iterate() as Iterable<{ doc: number; term: string }>) out[r.doc - 1]!.push(r.term);
  db.close();
  return out;
}

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

test("words are FTS5's: awkward text, and a sweep of random code points, against this Node's SQLite", () => {
  const awkward = [
    'Café CAFÉ naïve Ångström e\u0301 cafe\u0301x',
    'ǅungla Ǆ ǆ İstanbul ı I straße STRASSE ẞ ﬁle',
    'Ⅻ ½ ² ① 日本語テキスト 한국어 😀emoji😀x 👍🏽',
    '\uE000priv\uE001 a_b a-b a.b 3.14 snake_case_name kebab-case',
    'Ωmega ΣΊΣΥΦΟΣ x\u200By zero\u200Dwidth कि hindi ʼapost ʻokina',
    'ⓐⓑ ｆｕｌｌ ＷＩＤＴＨ ﾊﾝｶｸ Đ đ Ł ł Ø ø Æ œ \u0301alone \u20DD',
    '𝔘𝔫𝔦𝔠𝔬𝔡𝔢 𝟙𝟚 Ǳ ǲ ǳ /usr/local/bin:$PATH https://x.example/a?b=c#d',
    "it's \"quoted\" (paren) [bracket] {brace} <tag/> @mention #hash $var %pct ^caret &amp *star",
    'x'.repeat(300) + ' ' + '\u{1F600}'.repeat(5) + 'ok',
  ];
  const r = rng(7);
  const sweep: string[] = [];
  for (let i = 0; i < 400; i++) {
    let s = '';
    for (let k = 0; k < 30; k++) {
      let c = Math.floor(r() * 0x30000);
      if (c >= 0xd800 && c <= 0xdfff) c = 0x41;
      s += r() < 0.2 ? ' ' : String.fromCodePoint(c);
    }
    sweep.push(s);
  }
  const all = [...awkward, ...sweep];
  const want = fts5(all);
  all.forEach((t, i) => assert.deepEqual(ftsTokens(t), want[i], JSON.stringify(t)));
});

test('words read a stretch at a time (a big row over several slices) are the words read at once, wherever the stretches end', () => {
  const text = 'Héllo wörld 😀 deploy-ready\u{1F600}x ÀB_c 12.5 日本語 ' + 'k'.repeat(70_000) + ' zebrafish 😀end';
  const whole = ftsTokens(text);
  for (const step of [1, 2, 3, 7, 64, 1000]) {
    const t = new Tokens();
    for (let at = 0; at < text.length; ) {
      let to = Math.min(text.length, at + step);
      if (to < text.length && (text.charCodeAt(to) & 0xfc00) === 0xdc00) to++;
      t.feed(text, at, to);
      at = to;
    }
    assert.deepEqual(t.end(), whole, String(step));
  }
  // And a writer's adding(), slice by slice, keys the same words as add().
  const one = new SegmentWriter({ runnerId: 'r', rules: 1, t0: 0, t1: null, builtRev: 0, buildSeq: 1 });
  const two = new SegmentWriter({ runnerId: 'r', rules: 1, t0: 0, t1: null, builtRev: 0, buildSeq: 1 });
  one.thread(1);
  two.thread(1);
  one.add(1, 0, 0, text);
  const g = two.adding(1, 0, 0, text);
  let yields = 0;
  while (!g.next().done) yields++;
  assert.ok(yields >= 1);
  const bytes = (w: SegmentWriter) => {
    const out: Uint8Array[] = [];
    w.finish((b) => out.push(Uint8Array.from(b)));
    return Buffer.concat(out);
  };
  assert.deepEqual(bytes(two), bytes(one));
});

test(`every code point is treated as this Node's FTS5 treats it (the table was made from SQLite ${FTS5_SQLITE}; on a difference, run runner/scripts/fts5-tokens.mjs)`, () => {
  // Each as "a<c>b", a thousand to a text: the table's whole range in about 1,100 texts.
  const texts: string[] = [];
  let cur: string[] = [];
  for (let c = 0; c < 0x110000; c++) {
    // SQLite 3.54.1 made the noncharacters U+FFFE and U+FFFF separators;
    // 3.54.0 keeps them in a word. Never in real text: either will do.
    if ((c >= 0xd800 && c <= 0xdfff) || c === 0xfffe || c === 0xffff) continue;
    cur.push(`a${String.fromCodePoint(c)}b`);
    if (cur.length === 1000) {
      texts.push(cur.join(' '));
      cur = [];
    }
  }
  if (cur.length) texts.push(cur.join(' '));
  const want = fts5(texts);
  let wrong = 0;
  texts.forEach((t, i) => {
    const got = ftsTokens(t);
    if (got.length !== want[i]!.length || got.some((w, k) => w !== want[i]![k])) wrong++;
  });
  assert.equal(wrong, 0, `${wrong} of ${texts.length} texts differ from SQLite ${process.versions.sqlite}'s FTS5`);
});

test('a word is cut at 64 characters or 128 UTF-8 bytes, on a code point; one character is a word', () => {
  assert.equal(cutToken('a'.repeat(90)), 'a'.repeat(64));
  const four = '\u{10400}'.repeat(64);
  const cut = cutToken(four);
  assert.equal(utf8(cut).length, MAX_TOKEN_BYTES);
  assert.equal([...cut].length, 32);
  assert.equal(cutToken('é'.repeat(70)).length, 64);
  assert.deepEqual(segmentTokens('a b 1 x'), ['a', 'b', '1', 'x']);
});

// A segment in memory, read back the way Convex reads one: a range at a time, across parts.
function build(docs: { num: number; seq: number; piece: number; ts: number; text: string }[], o: Partial<ConstructorParameters<typeof SegmentWriter>[0]> = {}) {
  const w = new SegmentWriter({ runnerId: 'r1', rules: 1, t0: 0, t1: null, builtRev: 9, buildSeq: 1, ...o });
  let num = -1;
  for (const d of docs) {
    if (d.num !== num) w.thread((num = d.num));
    w.add(d.seq, d.piece, d.ts, d.text);
  }
  const chunks: Uint8Array[] = [];
  const out = w.finish((b) => chunks.push(Uint8Array.from(b)));
  const bytes = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const c of chunks) {
    bytes.set(c, at);
    at += c.length;
  }
  return { bytes, ...out };
}

function reader(bytes: Uint8Array, partBytes: number): { read: ReadRange; reads: () => number } {
  let n = 0;
  return {
    read: partsReader(async (part, start, end) => {
      n++;
      const base = part * partBytes;
      if (base + end > bytes.length + 2 * SLOT_BYTES) throw new Error('read past the end');
      // Past the end reads as zeros (a dictionary window at the last slot never is).
      const out = new Uint8Array(end - start);
      out.set(bytes.subarray(base + start, Math.min(bytes.length, base + end)));
      return out;
    }, partBytes),
    reads: () => n,
  };
}

test('a segment read back through the range reader finds every word of a random corpus, and nothing else: exact search equals a scan', async () => {
  const r = rng(11);
  const vocab = Array.from({ length: 3000 }, (_, i) => (i % 7 === 0 ? `w${i}é` : i % 11 === 0 ? '\u{10400}'.repeat(40 + (i % 30)) : `word${i}`));
  const docs: { num: number; seq: number; piece: number; ts: number; text: string }[] = [];
  for (let num = 1; num <= 60; num += 1 + Math.floor(r() * 3)) {
    for (let seq = 0; seq < 40; seq++) {
      const pieces = r() < 0.1 ? 3 : 1;
      for (let piece = 0; piece < pieces; piece++) {
        const n = 1 + Math.floor(r() * 30);
        const words = Array.from({ length: n }, () => vocab[Math.floor(Math.pow(r(), 3) * vocab.length)]!);
        // One word in nearly every document: a list long enough for its skip table.
        if (r() < 0.9) words.push('common');
        docs.push({ num, seq: seq * 3, piece, ts: [-5, 0, Date.UTC(2026, 11, 1) + seq * 61_000][seq % 3]!, text: words.join(r() < 0.5 ? ' ' : ', ') });
      }
    }
  }
  const { bytes, header, stats } = build(docs);
  assert.equal(header.bytes, bytes.length);
  assert.ok(stats.packings >= 1 && stats.packings <= MAX_REPACKS + 1);
  // A scan: each word's (num, seq, piece) and its count.
  const scan = new Map<string, Map<string, number>>();
  for (const d of docs) {
    for (const w of segmentTokens(d.text)) {
      const m = scan.get(w) ?? new Map<string, number>();
      const k = `${d.num}/${d.seq}/${d.piece}/${Math.floor(Math.max(0, d.ts) / 60_000)}`;
      m.set(k, (m.get(k) ?? 0) + 1);
      scan.set(w, m);
    }
  }
  // Small parts, so windows and lists cross them.
  const { read, reads } = reader(bytes, 64 * 1024);
  const seg = await SegmentReader.open(read);
  assert.deepEqual(seg.header, header);
  for (const [w, want] of scan) {
    const p = await seg.lookup(w);
    assert.ok(p, w);
    const got = new Map<string, number>();
    for (let i = 0; i < p.df; i++) got.set(`${p.hi[i]}/${Math.floor(p.lo[i]! / 256)}/${p.lo[i]! % 256}/${p.ts[i]}`, p.tf[i]!);
    assert.deepEqual(got, new Map([...want].map(([k, n]) => [k, Math.min(31, n)])), w);
  }
  for (const w of ['absent', 'word3000', 'wordx', 'z']) assert.equal(await seg.lookup(w), undefined, w);
  assert.ok(scan.get('common')!.size * 4 > 4096, 'a list past SKIP_BYTES');
  assert.ok(reads() > 0);
  // Every dictionary entry is 150 bytes or less (a cut word of 4-byte characters is the longest).
  const dict = bytes.subarray(header.dictStart, header.postingsStart);
  for (let s = 0; s <= header.slots; s++) {
    let at = s * SLOT_BYTES;
    const end = at + SLOT_BYTES;
    while (at < end && dict[at] !== 0) {
      const start = at;
      const len = dict[at]!;
      at += 1 + len;
      const num = () => {
        let x = 0;
        let scale = 1;
        for (;;) {
          const b = dict[at++]!;
          x += (b & 0x7f) * scale;
          if (b < 0x80) return x;
          scale *= 128;
        }
      };
      num();
      const x = num();
      if (x % 2) at += Math.floor(x / 2);
      else num();
      assert.ok(at - start <= MAX_ENTRY, `an entry of ${at - start} bytes`);
    }
  }
});

test('a dictionary that overflows its slots repacks at most 4 times with new seeds, then the build fails; the next build has other seeds', () => {
  const docs = Array.from({ length: 400 }, (_, i) => ({ num: 1, seq: i, piece: 0, ts: 0, text: `term${i} other${i}` }));
  let tries = 0;
  const seeds = new Set<number>();
  // Every term at home in slot 0: nothing can pack.
  const home = (seed: number) => {
    tries++;
    seeds.add(seed);
    return 0;
  };
  assert.throws(() => build(docs, { home, slots: 4 }), SegmentError);
  assert.equal(seeds.size, MAX_REPACKS + 1, 'a new seed each try');
  const first = new Set(seeds);
  seeds.clear();
  assert.throws(() => build(docs, { home, slots: 4, buildSeq: 2 }), SegmentError);
  assert.ok([...seeds].every((s) => !first.has(s)), "the next build's seeds are others");
  assert.ok(tries <= 2 * (MAX_REPACKS + 1) * 800);
  // With room, it packs on the first try or a repack.
  assert.ok(build(docs).stats.packings <= MAX_REPACKS + 1);
});

test('times before 1970 are minute 0; a document with no words takes no place', async () => {
  const { bytes } = build([
    { num: 3, seq: 0, piece: 0, ts: -5, text: 'early' },
    { num: 3, seq: 1, piece: 0, ts: 0, text: '  ,.; ' },
    { num: 3, seq: 2, piece: 1, ts: 125_000, text: 'early later' },
  ]);
  const seg = await SegmentReader.open(reader(bytes, 1 << 20).read);
  const p = (await seg.lookup('early'))!;
  assert.deepEqual([...p.hi, ...p.lo, ...p.ts], [3, 3, 0, 2 * 256 + 1, 0, 2]);
  assert.equal(seg.header.docs, 2);
});

test('a bad segment is an error, never an answer', async () => {
  const { bytes } = build([{ num: 1, seq: 0, piece: 0, ts: 0, text: 'hello world' }]);
  const broken = Uint8Array.from(bytes);
  broken[0] = 0;
  await assert.rejects(SegmentReader.open(reader(broken, 1 << 20).read), SegmentError);
  const cut = bytes.subarray(0, 100);
  await assert.rejects(SegmentReader.open(async () => cut), SegmentError);
});

test('whatever time the writer is given (far future, NaN, negative, infinite), the reader reads it back, clamped into its range', async () => {
  const r = rng(11);
  const odd = [Number.NaN, -Infinity, Infinity, -5, 0, 1, Date.parse('+020000-01-01T00:00:00.000Z'), 9e15, Number.MAX_VALUE, Number.MIN_SAFE_INTEGER];
  const docs = Array.from({ length: 300 }, (_, i) => ({ num: 1 + Math.floor(i / 50), seq: i % 50, piece: 0, ts: i < odd.length ? odd[i]! : (r() - 0.2) * 1e16, text: `when ${i}` }));
  const { bytes } = build(docs);
  const seg = await SegmentReader.open(reader(bytes, 1 << 20).read);
  const p = (await seg.lookup('when'))!;
  assert.equal(p.df, 300);
  const want = docs.map((d) => (!(d.ts > 0) ? 0 : Math.min(0xffffffff, Math.floor(d.ts / 60_000))));
  assert.deepEqual([...p.ts], want);
  assert.equal(p.ts[0], 0, 'NaN: undated');
  assert.equal(p.ts[6], 0xffffffff, 'the year 20000, past the top: the top');
});

test("the writer refuses a negative or fractional seq, piece or thread, and takes a lone surrogate as U+FFFD, as the index's UTF-8 has it", () => {
  const w = new SegmentWriter({ runnerId: 'r1', rules: 1, t0: 0, t1: null, builtRev: 0, buildSeq: 1 });
  assert.throws(() => w.thread(-1), SegmentError);
  assert.throws(() => w.thread(1.5), SegmentError);
  w.thread(1);
  assert.throws(() => w.add(1, -1, 0, 'x'), SegmentError);
  assert.throws(() => w.add(-1, 0, 0, 'x'), SegmentError);
  assert.throws(() => w.add(1.5, 0, 0, 'x'), SegmentError);
  assert.deepEqual(ftsTokens('a\uD800b c\uDC00'), ftsTokens('a\uFFFDb c\uFFFD'));
  assert.deepEqual(ftsTokens('\uD800\u0301\uDC00'), ftsTokens('\uFFFD\u0301\uFFFD'), 'never two lone halves joined');
});

test("a corrupt term count or a front header that isn't an object of the right fields is a SegmentError, before anything big is made", async () => {
  const docs = Array.from({ length: 200 }, (_, i) => ({ num: 1, seq: i, piece: 0, ts: 0, text: i === 7 ? 'rare' : `common${i % 3}` }));
  const { bytes, header } = build(docs);
  const term = new TextEncoder().encode('rare');
  const dict = bytes.subarray(header.dictStart, header.postingsStart);
  let at = -1;
  for (let i = 0; i + 5 < dict.length && at < 0; i++) if (dict[i] === 4 && term.every((b, k) => dict[i + 1 + k] === b)) at = header.dictStart + i + 5;
  assert.ok(at > 0 && bytes[at] === 1, 'its df, one byte');
  // More postings than its bytes could hold, or none.
  for (const df of [127, 0]) {
    const bad = Uint8Array.from(bytes);
    bad[at] = df;
    const seg = await SegmentReader.open(reader(bad, 1 << 20).read);
    await assert.rejects(seg.lookup('rare'), SegmentError, String(df));
  }
  // The front's JSON: null, not an object, or a field of the wrong kind.
  const front = (json: string) => {
    const out = Uint8Array.from(bytes);
    const magic = 'TBSEG1\n'.length;
    const j = new TextEncoder().encode(json);
    out.fill(0, magic, SLOT_BYTES);
    new DataView(out.buffer).setUint32(magic, j.length, true);
    out.set(j, magic + 4);
    return out;
  };
  for (const json of ['null', '[]', '7', JSON.stringify({ ...header, runnerId: 5 }), JSON.stringify({ ...header, docs: -1 }), JSON.stringify({ ...header, rules: '1' })]) {
    await assert.rejects(SegmentReader.open(reader(front(json), 1 << 20).read), SegmentError, json.slice(0, 30));
  }
  await SegmentReader.open(reader(front(JSON.stringify(header)), 1 << 20).read);
});

test("a reader opened from a stored header (Convex's segment row) reads what one opened from the front does, without reading the front; a bad header is refused the same", async () => {
  const { bytes } = build([
    { num: 1, seq: 0, piece: 0, ts: 0, text: 'hello world' },
    { num: 2, seq: 4, piece: 0, ts: 60_000, text: 'world again' },
  ]);
  const header = readFront(bytes.subarray(0, SLOT_BYTES));
  const opened = await SegmentReader.open(reader(bytes, 1 << 20).read);
  assert.deepEqual(header, opened.header);
  const r = reader(bytes, 1 << 20);
  const stored = SegmentReader.fromHeader(header, async (start, end) => {
    assert.ok(start >= SLOT_BYTES, 'the front is never read');
    return r.read(start, end);
  });
  assert.deepEqual(await stored.lookup('world'), await opened.lookup('world'));
  assert.equal(await stored.lookup('absent'), undefined);
  for (const bad of [{ ...header, tokenizer: 'other' }, { ...header, postingsStart: header.postingsStart + 1 }, { ...header, t1: header.t0 }, { ...header, slots: 0 }]) {
    assert.throws(() => SegmentReader.fromHeader(bad, r.read), SegmentError);
  }
  assert.throws(() => readFront(bytes.subarray(0, SLOT_BYTES - 1)), SegmentError);
});
