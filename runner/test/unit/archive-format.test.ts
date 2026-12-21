// The archive's text files (archive-format.ts; docs/archive-search-plan.md
// stage 2): the table at the front, one block per event piece, files split
// to a size, and the plain-JavaScript inflate a Convex function reads with.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { ARCHIVE_FORMAT, blockText, inflateRaw, MAX_BLOCK_TEXT, MAX_PARTS, packFiles, readHeader, type ArchiveBlock } from '../../src/archive-format.ts';
import { hasImageSignature } from '../../src/image-budget.ts';

const META = { rules: 7, threadId: '11111111-aaaa-4000-8000-000000000001', fromSeq: 10, toSeq: 40 };
const z = (s: string) => new Uint8Array(zlib.deflateRawSync(s, { level: 6 }));
const block = (seq: number, text: string, piece = 0, kind = 'agent', tool?: string): ArchiveBlock => ({ seq, piece, ts: 1_700_000_000_000 + seq, kind, ...(tool ? { tool } : {}), z: text ? z(text) : null, len: text.length });

// Every block of every file, read as a reader in Convex would: the header
// from the front, then each block by its byte range alone.
function readBack(files: Uint8Array[]) {
  return files.flatMap((f) => {
    const h = readHeader(f);
    assert.ok('header' in h);
    return h.blocks.map((b) => ({ ...b, text: blockText(f.subarray(b.start, b.end)), part: h.header.part, parts: h.header.parts }));
  });
}

test('a round trip: header at the front, each block readable from its range alone, kinds and tools kept, empty events too', () => {
  const blocks = [block(10, '\ufeffhello world'), block(11, '', 0, 'withheld:secret file', 'Bash'), block(12, 'ls -la\nfile.txt', 0, 'call', 'Bash'), block(12, '', 1, 'call', 'Bash'), block(13, 'café ☕ 𝄞 日本語 "quotes" \\ \u0000 end', 0, 'result', 'Read')];
  const files = packFiles(META, blocks, 10 * 1024 * 1024);
  assert.equal(files.length, 1);
  const f = files[0]!;
  assert.equal(new TextDecoder().decode(f.subarray(0, 8)), 'TBTEXT1\n');
  assert.equal(hasImageSignature(f), false, 'never taken for a picture by the upload route');
  // The front alone says it needs more, then reads the header with no block bytes.
  assert.deepEqual(readHeader(f.subarray(0, 4)), { need: 12 });
  const n = new DataView(f.buffer, f.byteOffset).getUint32(8);
  assert.deepEqual(readHeader(f.subarray(0, 20)), { need: 12 + n });
  const h = readHeader(f.subarray(0, 12 + n));
  assert.ok('header' in h);
  assert.equal(h.header.format, ARCHIVE_FORMAT);
  assert.equal(h.header.rules, 7);
  assert.deepEqual([h.header.fromSeq, h.header.toSeq, h.header.part, h.header.parts], [10, 40, 0, 1]);
  const back = readBack(files);
  assert.deepEqual(
    back.map((b) => [b.seq, b.piece, b.kind, b.tool, b.text, b.len, b.ts]),
    blocks.map((b, i) => [b.seq, b.piece, b.kind, b.tool, ['\ufeffhello world', '', 'ls -la\nfile.txt', '', blocks[4]!.z ? 'café ☕ 𝄞 日本語 "quotes" \\ \u0000 end' : ''][i], b.len, b.ts]),
  );
  // Blocks lie end to end, the last ending at the file's end: nothing after them.
  for (let i = 1; i < back.length; i++) assert.equal(back[i]!.start, back[i - 1]!.end);
  assert.equal(back.at(-1)!.end, f.length);
  // The same blocks give the same bytes, and so the same sha256.
  const again = packFiles(META, blocks.map((b) => ({ ...b })), 10 * 1024 * 1024);
  assert.equal(crypto.createHash('sha256').update(again[0]!).digest('hex'), crypto.createHash('sha256').update(f).digest('hex'));
});

test('a stretch too big for one file goes as several in order, a block never split, a multi-megabyte event across files', () => {
  // An event of 6 MB of text that doesn't compress (a blob's pieces), and small ones either side.
  const rnd = (n: number) => crypto.randomBytes(n).toString('base64');
  const big = Array.from({ length: 6 }, () => rnd(750 * 1024));
  const blocks = [block(1, 'before'), ...big.map((t, i) => block(2, t, i, 'result', 'Bash')), block(3, 'after')];
  const files = packFiles({ ...META, fromSeq: 1, toSeq: 3 }, blocks, 2 * 1024 * 1024);
  assert.ok(files.length >= 3, `${files.length} files`);
  for (const f of files) assert.ok(f.length <= 2 * 1024 * 1024, `a file of ${f.length}`);
  const back = readBack(files);
  assert.deepEqual(back.map((b) => b.part), back.map((b) => b.part).sort((a, b) => a - b));
  assert.ok(back.every((b) => b.parts === files.length));
  assert.deepEqual(back.map((b) => `${b.seq}.${b.piece}`), blocks.map((b) => `${b.seq}.${b.piece}`));
  assert.equal(back.filter((b) => b.seq === 2).map((b) => b.text).join(''), big.join(''), 'the event whole, across its files');
  assert.equal(back[0]!.text, 'before');
  assert.equal(back.at(-1)!.text, 'after');
  // One block bigger than a file is the caller's to cut first.
  assert.throws(() => packFiles(META, [block(1, rnd(3 * 1024 * 1024))], 2 * 1024 * 1024), /can't fit/);
});

test('an empty stretch is one file with no blocks; a file that is not one is refused', () => {
  const [f] = packFiles(META, [], 1024 * 1024);
  const h = readHeader(f!);
  assert.ok('header' in h);
  assert.deepEqual(h.blocks, []);
  assert.throws(() => readHeader(new TextEncoder().encode('\x89PNG\r\n\x1a\n....')), /not an archive text file/);
  const other = new Uint8Array(f!);
  const n = new DataView(other.buffer).getUint32(8);
  const doc = JSON.parse(new TextDecoder().decode(other.subarray(12, 12 + n)));
  doc.format = 9;
  const bumped = new TextEncoder().encode(JSON.stringify(doc).padEnd(n));
  other.set(bumped, 12);
  assert.throws(() => readHeader(other), /format 9 isn't known/);
});

test("the plain-JavaScript inflate reads what zlib writes: every level, stored blocks, long runs, unicode, and refuses garbage", () => {
  const samples = [
    '',
    'a',
    'abc'.repeat(100_000),
    crypto.randomBytes(300_000).toString('latin1'),
    'café ☕ 𝄞 日本語 '.repeat(5000),
    JSON.stringify(Array.from({ length: 2000 }, (_, i) => ({ i, path: `/Users/x/dev/file${i}.ts`, ok: i % 3 === 0 }))),
  ];
  for (const s of samples) {
    const raw = Buffer.from(s, 'utf8');
    for (const level of [0, 1, 6, 9]) {
      const out = inflateRaw(new Uint8Array(zlib.deflateRawSync(raw, { level })));
      assert.ok(Buffer.from(out).equals(raw), `length ${raw.length} at level ${level}`);
    }
  }
  // Huffman only and fixed codes (Z_FIXED) too.
  const text = Buffer.from('the quick brown fox '.repeat(3000));
  assert.ok(Buffer.from(inflateRaw(new Uint8Array(zlib.deflateRawSync(text, { strategy: zlib.constants.Z_HUFFMAN_ONLY })))).equals(text));
  assert.ok(Buffer.from(inflateRaw(new Uint8Array(zlib.deflateRawSync(text, { strategy: zlib.constants.Z_FIXED })))).equals(text));
  assert.throws(() => inflateRaw(new Uint8Array([0xff, 0xff, 0xff])));
  assert.throws(() => inflateRaw(new Uint8Array(zlib.deflateRawSync(text)).subarray(0, 40)), /ends early|bad/);
});

test('what a reader in Convex takes on trust is bounded: an inflate past its size stops, a header out of bounds is refused', () => {
  // A block of zeros that would inflate to 100 MB: stopped at the cap, or at what its row's length allows.
  const bomb = new Uint8Array(zlib.deflateRawSync(Buffer.alloc(100 * 1024 * 1024)));
  assert.throws(() => inflateRaw(bomb), /more than/);
  assert.throws(() => blockText(bomb, 1000), /more than 3000 bytes/);
  assert.equal(blockText(z('café'), 4), 'café', 'its own length is room enough');
  // A header length past any real one.
  const front = new Uint8Array(12);
  front.set(new TextEncoder().encode('TBTEXT1\n'));
  new DataView(front.buffer).setUint32(8, 0xffffffff);
  assert.throws(() => readHeader(front), /a header of 4294967295 bytes/);
  // Fields out of bounds, or rows that don't add up.
  const [f] = packFiles(META, [block(10, 'hello')], 1 << 20);
  const n = new DataView(f!.buffer, f!.byteOffset).getUint32(8);
  const doc = JSON.parse(new TextDecoder().decode(f!.subarray(12, 12 + n)));
  const withHeader = (h: unknown) => {
    const body = new TextEncoder().encode(JSON.stringify(h));
    const out = new Uint8Array(12 + body.length);
    out.set(f!.subarray(0, 8));
    new DataView(out.buffer).setUint32(8, body.length);
    out.set(body, 12);
    return out;
  };
  for (const bad of [
    { ...doc, rows: 'x' },
    { ...doc, rows: [[10, 0, 1, 5, -1, 3, 5]] },
    { ...doc, rows: [[10, 0, 1, 0, 7, 3, 5]] },
    { ...doc, rows: [[10, 0, 1, 0, -1, -3, 5]] },
    { ...doc, rows: [[10, 0, 1, 0, -1, 1e12, 5]] },
    { ...doc, kinds: [1] },
    { ...doc, part: 3, parts: 2 },
    { ...doc, fromSeq: 9, toSeq: 2 },
  ]) {
    assert.throws(() => readHeader(withHeader(bad)), /not an archive text file/, JSON.stringify(bad).slice(0, 120));
  }
  // Blocks that end anywhere but at the stored file's end.
  assert.ok('header' in readHeader(f!, f!.length));
  assert.throws(() => readHeader(f!, f!.length + 1), /blocks end at/);
});

test('every file is under the size by its bytes, not the estimate: names that grow in JSON split the stretch further', () => {
  // Kinds of control characters, six bytes each once JSON-escaped.
  const blocks = Array.from({ length: 50 }, (_, i) => block(i, crypto.randomBytes(400).toString('base64'), 0, `${'\u0001'.repeat(200)}${i}`));
  const max = 64 * 1024;
  const files = packFiles(META, blocks, max);
  for (const f of files) assert.ok(f.length <= max, `a file of ${f.length}`);
  assert.deepEqual(readBack(files).map((b) => b.seq), blocks.map((b) => b.seq));
});

test('ten files or more: part numbers of two digits never make a file longer than the one that fitted; a row past what a block may hold is refused', () => {
  // Twelve blocks a file each, the limit at and just past one block's file
  // with one-digit part numbers: every file under it, or the block said not
  // to fit (the runner cuts it first), never a file built over the limit.
  const text = crypto.randomBytes(3000).toString('base64');
  const blocks = Array.from({ length: 12 }, (_, i) => block(10 + i, text));
  const one = packFiles(META, blocks.slice(0, 1), 1 << 20)[0]!.length;
  let fitted = 0;
  for (let max = one; max <= one + 8; max++) {
    let files: Uint8Array[];
    try {
      files = packFiles(META, blocks, max);
    } catch (e) {
      assert.match((e as Error).message, /can't fit/);
      continue;
    }
    fitted++;
    assert.equal(files.length, 12);
    for (const f of files) assert.ok(f.length <= max, `a file of ${f.length} over ${max}`);
  }
  assert.ok(fitted > 0);
  // Past MAX_BLOCK_TEXT characters in a row: refused, as a Convex function couldn't hold it.
  const [f] = packFiles(META, [block(10, 'hello')], 1 << 20);
  const n = new DataView(f!.buffer, f!.byteOffset).getUint32(8);
  const doc = JSON.parse(new TextDecoder().decode(f!.subarray(12, 12 + n)));
  const body = new TextEncoder().encode(JSON.stringify({ ...doc, rows: [[10, 0, 1, 0, -1, 7, MAX_BLOCK_TEXT + 1]] }));
  const out = new Uint8Array(12 + body.length);
  out.set(f!.subarray(0, 8));
  new DataView(out.buffer).setUint32(8, body.length);
  out.set(body, 12);
  assert.throws(() => readHeader(out), /a row/);
  const bomb = new Uint8Array(zlib.deflateRawSync(Buffer.alloc(20 * 1024 * 1024)));
  assert.throws(() => blockText(bomb, MAX_BLOCK_TEXT * 2), new RegExp(`more than ${3 * MAX_BLOCK_TEXT} bytes`), 'never past 3 bytes a character of the most a block holds');
});

test("a stretch is at most MAX_PARTS files, the backend's own limit: as many fit, one more is refused before anything goes", () => {
  const text = crypto.randomBytes(3000).toString('base64');
  const one = packFiles(META, [block(10, text)], 1 << 20)[0]!.length;
  // A block a file, part numbers of two digits: room for those.
  const at = (n: number) => packFiles(META, Array.from({ length: n }, (_, i) => block(10 + i, text)), one + 16);
  const files = at(MAX_PARTS);
  assert.equal(files.length, MAX_PARTS);
  assert.deepEqual(files.map((f) => (readHeader(f) as { header: { parts: number } }).header.parts), Array(MAX_PARTS).fill(MAX_PARTS));
  assert.throws(() => at(MAX_PARTS + 1), new RegExp(`${MAX_PARTS + 1} files for one stretch, over ${MAX_PARTS}`));
});
