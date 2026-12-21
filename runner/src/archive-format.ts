// The archive's text files in Convex (docs/archive-search-plan.md, "The
// files"; stage 2, behind the archiveSearch experiment): a stretch of one
// thread's events as the thread index holds them, scrubbed, one compressed
// block per event piece, with a table at the front saying where each block
// is. Nothing is at the end of a file that a reader needs: Convex refuses a
// request for "the last N bytes", so a reader fetches the front, then the
// blocks it wants by byte range.
//
//   "TBTEXT1\n"   8 bytes, never a picture's signature (uploads.ts checks those)
//   u32           the header's length in bytes, big-endian
//   header        UTF-8 JSON (ArchiveHeader)
//   blocks        each piece's text as raw DEFLATE (RFC 1951), one after another
//
// Pure and dependency-free: the runner writes with it and a Convex function
// (the default runtime has no node:zlib) reads with it, so the inflate here
// is plain JavaScript, and bounded: it reads files any allowed runner
// wrote, so a header out of bounds is refused and a block inflates to no
// more than its row says. Nothing deflates here: the blocks are the thread
// index's own compressed copies (archive-index.ts `rows.z`), or, where the
// values known now mask more, the runner's zlib's of the masked text.

/** Bumped when the layout changes: Convex refuses a version it doesn't know. */
export const ARCHIVE_FORMAT = 1;
const MAGIC = 'TBTEXT1\n';
const FRONT = MAGIC.length + 4;

/** One event piece: where it is in the thread, and its text (raw DEFLATE, or none for an empty one). */
export type ArchiveBlock = { seq: number; piece: number; ts: number; kind: string; tool?: string; z: Uint8Array | null; len: number };

// A block's row in the header: [seq, piece, ts, kind (index into kinds),
// tool (index into tools, -1 for none), compressed bytes, characters].
type Row = [number, number, number, number, number, number, number];
export type ArchiveHeader = {
  format: number;
  // SCRUB_RULES_VERSION (redaction.ts) the text was scrubbed under.
  rules: number;
  threadId: string;
  fromSeq: number;
  toSeq: number;
  // One stretch too big for a file goes as several, in order.
  part: number;
  parts: number;
  kinds: string[];
  tools: string[];
  rows: Row[];
  // Seqs whose text was cut short to fit (a note at the cut says so): an
  // event bigger than one stretch may hold (archive-index.ts chunk).
  cut?: number[];
};
export type ArchiveMeta = Pick<ArchiveHeader, 'rules' | 'threadId' | 'fromSeq' | 'toSeq' | 'cut'>;
/** A block as read back: where it is in the file (from the file's first byte). */
export type BlockAt = { seq: number; piece: number; ts: number; kind: string; tool?: string; start: number; end: number; len: number };

// What a reader takes from a file before it reads a block: a header past
// this, or rows, names or sizes out of these bounds, isn't one of ours
// (stage 3 reads them inside Convex, from files any allowed runner wrote).
const MAX_HEADER = 8 * 1024 * 1024;
const MAX_ROWS = 200_000;
const MAX_NAMES = 10_000;
const MAX_NAME = 1000;
/**
 * The most files one stretch may be: the backend's addText refuses more
 * (convex/archive.ts uses this), and packFiles never makes more. A stretch
 * is at most about MAX_FILE + MAX_EVENT bytes (archive-upload.ts), about
 * three files.
 */
export const MAX_PARTS = 16;
/** The most a block's compressed bytes may be. */
const MAX_BLOCK_BYTES = 16 * 1024 * 1024;
/**
 * The most characters one block holds: the runner writes a piece past it
 * as a note saying so (archive-index.ts chunk), and a reader refuses a row
 * that says more. A block inflates to at most 3 bytes a character (UTF-8
 * for UTF-16), so 12 MiB, and a Convex function reading one (stage 3) holds
 * that and the string, well under its 64 MiB.
 */
export const MAX_BLOCK_TEXT = 4 * 1024 * 1024;
const MAX_TEXT_BYTES = 3 * MAX_BLOCK_TEXT;

const enc = new TextEncoder();

function header(meta: ArchiveMeta, part: number, parts: number, blocks: ArchiveBlock[]): Uint8Array {
  const kinds: string[] = [];
  const tools: string[] = [];
  const at = (list: string[], s: string) => {
    let i = list.indexOf(s);
    if (i < 0) i = list.push(s) - 1;
    return i;
  };
  const rows = blocks.map((b): Row => [b.seq, b.piece, b.ts, at(kinds, b.kind), b.tool === undefined ? -1 : at(tools, b.tool), b.z?.length ?? 0, b.len]);
  const h: ArchiveHeader = { format: ARCHIVE_FORMAT, rules: meta.rules, threadId: meta.threadId, fromSeq: meta.fromSeq, toSeq: meta.toSeq, part, parts, kinds, tools, rows, ...(meta.cut?.length ? { cut: meta.cut } : {}) };
  return enc.encode(JSON.stringify(h));
}

function file(meta: ArchiveMeta, part: number, parts: number, blocks: ArchiveBlock[]): Uint8Array {
  const h = header(meta, part, parts, blocks);
  const size = FRONT + h.length + blocks.reduce((n, b) => n + (b.z?.length ?? 0), 0);
  const out = new Uint8Array(size);
  out.set(enc.encode(MAGIC), 0);
  new DataView(out.buffer).setUint32(MAGIC.length, h.length);
  out.set(h, FRONT);
  let at = FRONT + h.length;
  for (const b of blocks) {
    if (!b.z?.length) continue;
    out.set(b.z, at);
    at += b.z.length;
  }
  return out;
}

// A header row's share of the file, for splitting before the header is written.
const ROW_BYTES = 64;

/**
 * The files for one stretch of a thread, each at most `maxBytes` (checked
 * on the bytes written, not estimated): blocks in order, a new file when
 * the next would pass it. A block that can't fit in a file of its own is
 * the caller's to cut first (it throws). Same blocks, same bytes.
 */
export function packFiles(meta: ArchiveMeta, blocks: ArchiveBlock[], maxBytes: number): Uint8Array[] {
  const groups: ArchiveBlock[][] = [];
  let cur: ArchiveBlock[] = [];
  let size = FRONT + 512;
  for (const b of blocks) {
    const add = (b.z?.length ?? 0) + ROW_BYTES + 3 * (b.kind.length + (b.tool?.length ?? 0));
    if (cur.length && size + add > maxBytes) {
      groups.push(cur);
      cur = [];
      size = FRONT + 512;
    }
    cur.push(b);
    size += add;
  }
  if (cur.length || !groups.length) groups.push(cur);
  // The estimate is only that (a long thread id, escaped names): a file
  // over the size is split in two until each fits.
  // Fitted with part numbers as long as they can be (MAX_PARTS), so the
  // real ones never make a file longer than the one that fitted.
  const fitted: ArchiveBlock[][] = [];
  const fit = (g: ArchiveBlock[]) => {
    if (file(meta, MAX_PARTS - 1, MAX_PARTS, g).length <= maxBytes) return void fitted.push(g);
    if (g.length < 2) throw new Error(`a block of ${g[0]?.z?.length ?? 0} bytes can't fit in a file of ${maxBytes}`);
    const half = g.length >> 1;
    fit(g.slice(0, half));
    fit(g.slice(half));
  };
  for (const g of groups) fit(g);
  if (fitted.length > MAX_PARTS) throw new Error(`${fitted.length} files for one stretch, over ${MAX_PARTS}`);
  const files = fitted.map((g, i) => file(meta, i, fitted.length, g));
  // Part numbers are a few bytes: still checked, as the route refuses a byte over.
  for (const f of files) if (f.length > maxBytes) throw new Error(`a file of ${f.length} bytes is over ${maxBytes}`);
  return files;
}

const isCount = (n: unknown, max = Number.MAX_SAFE_INTEGER): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 && n <= max;
const isNames = (a: unknown): a is string[] => Array.isArray(a) && a.length <= MAX_NAMES && a.every((s) => typeof s === 'string' && s.length <= MAX_NAME);

function checkHeader(h: unknown): ArchiveHeader {
  const bad = (what: string): never => {
    throw new Error(`not an archive text file: ${what}`);
  };
  if (!h || typeof h !== 'object' || Array.isArray(h)) bad('no header');
  const x = h as Record<string, unknown>;
  if (x.format !== ARCHIVE_FORMAT) throw new Error(`archive text format ${String(x.format)} isn't known here`);
  if (!isCount(x.rules) || typeof x.threadId !== 'string' || x.threadId.length > 100) bad('rules or thread');
  if (!isCount(x.fromSeq) || !isCount(x.toSeq) || x.fromSeq > x.toSeq) bad('seqs');
  if (!isCount(x.parts, MAX_PARTS) || x.parts < 1 || !isCount(x.part) || x.part >= x.parts) bad('parts');
  if (!isNames(x.kinds) || !isNames(x.tools)) bad('names');
  if (x.cut !== undefined && !(Array.isArray(x.cut) && x.cut.length <= MAX_ROWS && x.cut.every((n) => isCount(n)))) bad('cut');
  const kinds = x.kinds as string[];
  const tools = x.tools as string[];
  if (!Array.isArray(x.rows) || x.rows.length > MAX_ROWS) bad('rows');
  for (const r of x.rows as unknown[]) {
    if (!Array.isArray(r) || r.length !== 7) bad('a row');
    const [seq, piece, ts, kind, tool, z, len] = r as unknown[];
    if (!isCount(seq) || !isCount(piece) || !isCount(ts) || !isCount(kind, kinds.length - 1) || !(tool === -1 || isCount(tool, tools.length - 1)) || !isCount(z, MAX_BLOCK_BYTES) || !isCount(len, MAX_BLOCK_TEXT)) bad('a row');
  }
  return h as ArchiveHeader;
}

/**
 * The header, or how many bytes from the front it needs to read it. Throws
 * on a file that isn't one, or whose header is out of bounds; with
 * `fileSize` (the stored file's), on blocks that don't end at its end.
 */
export function readHeader(bytes: Uint8Array, fileSize?: number): { header: ArchiveHeader; blocks: BlockAt[] } | { need: number } {
  if (bytes.length < FRONT) return { need: FRONT };
  for (let i = 0; i < MAGIC.length; i++) if (bytes[i] !== MAGIC.charCodeAt(i)) throw new Error('not an archive text file');
  const n = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(MAGIC.length);
  if (n > MAX_HEADER) throw new Error(`not an archive text file: a header of ${n} bytes`);
  if (bytes.length < FRONT + n) return { need: FRONT + n };
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes.subarray(FRONT, FRONT + n)));
  } catch {
    throw new Error('not an archive text file: its header is not JSON');
  }
  const header = checkHeader(parsed);
  let at = FRONT + n;
  const blocks = header.rows.map(([seq, piece, ts, kind, tool, z, len]): BlockAt => {
    const b: BlockAt = { seq, piece, ts, kind: header.kinds[kind]!, ...(tool >= 0 ? { tool: header.tools[tool]! } : {}), start: at, end: at + z, len };
    at += z;
    return b;
  });
  if (fileSize !== undefined && at !== fileSize) throw new Error(`not an archive text file: its blocks end at ${at}, the file at ${fileSize}`);
  return { header, blocks };
}

/**
 * A block's text from its bytes (`file.subarray(start, end)`, or a range
 * fetch of them). With `len` (its header row's), it inflates to no more
 * than that many characters can take.
 */
export function blockText(z: Uint8Array, len?: number): string {
  // A byte-order mark at the start is the text's own (a file read whole), kept as the index has it.
  return z.length ? new TextDecoder('utf-8', { ignoreBOM: true }).decode(inflateRaw(z, len === undefined ? MAX_TEXT_BYTES : Math.min(MAX_TEXT_BYTES, 3 * len))) : '';
}

// ---- Raw DEFLATE (RFC 1951), inflate only, in plain JavaScript.

type Tree = { counts: Uint16Array; symbols: Uint16Array };
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

function tree(lengths: ArrayLike<number>, from: number, n: number): Tree {
  const counts = new Uint16Array(16);
  const symbols = new Uint16Array(n);
  for (let i = 0; i < n; i++) counts[lengths[from + i]!]++;
  counts[0] = 0;
  const offs = new Uint16Array(16);
  for (let i = 1; i < 16; i++) offs[i] = offs[i - 1]! + counts[i - 1]!;
  for (let i = 0; i < n; i++) if (lengths[from + i]) symbols[offs[lengths[from + i]!]++] = i;
  return { counts, symbols };
}

let fixed: { lit: Tree; dist: Tree } | undefined;
function fixedTrees(): { lit: Tree; dist: Tree } {
  if (fixed) return fixed;
  const l = new Uint8Array(288);
  l.fill(8, 0, 144);
  l.fill(9, 144, 256);
  l.fill(7, 256, 280);
  l.fill(8, 280, 288);
  fixed = { lit: tree(l, 0, 288), dist: tree(new Uint8Array(30).fill(5), 0, 30) };
  return fixed;
}

/** Inflates raw DEFLATE data, to at most `maxOut` bytes. Throws on data that isn't, or that would be more. */
export function inflateRaw(src: Uint8Array, maxOut = MAX_TEXT_BYTES): Uint8Array {
  let pos = 0;
  let bitBuf = 0;
  let bitCnt = 0;
  let out = new Uint8Array(Math.min(maxOut, Math.max(1024, src.length * 4)));
  let n = 0;
  const need = (k: number) => {
    if (n + k <= out.length) return;
    if (n + k > maxOut) throw new Error(`inflate: more than ${maxOut} bytes`);
    let size = Math.max(1024, out.length * 2);
    while (size < n + k) size *= 2;
    size = Math.min(maxOut, size);
    const grown = new Uint8Array(size);
    grown.set(out.subarray(0, n));
    out = grown;
  };
  const bits = (k: number): number => {
    while (bitCnt < k) {
      if (pos >= src.length) throw new Error('inflate: data ends early');
      bitBuf |= src[pos++]! << bitCnt;
      bitCnt += 8;
    }
    const v = bitBuf & ((1 << k) - 1);
    bitBuf >>>= k;
    bitCnt -= k;
    return v;
  };
  const decode = (t: Tree): number => {
    let code = 0;
    let first = 0;
    let index = 0;
    for (let len = 1; len < 16; len++) {
      code |= bits(1);
      const count = t.counts[len]!;
      if (code - first < count) return t.symbols[index + code - first]!;
      index += count;
      first = (first + count) << 1;
      code <<= 1;
    }
    throw new Error('inflate: bad code');
  };
  for (;;) {
    const last = bits(1);
    const type = bits(2);
    if (type === 0) {
      bitBuf = 0;
      bitCnt = 0;
      if (pos + 4 > src.length) throw new Error('inflate: data ends early');
      const len = src[pos]! | (src[pos + 1]! << 8);
      const nlen = src[pos + 2]! | (src[pos + 3]! << 8);
      if ((len ^ 0xffff) !== nlen) throw new Error('inflate: bad stored block');
      pos += 4;
      if (pos + len > src.length) throw new Error('inflate: data ends early');
      need(len);
      out.set(src.subarray(pos, pos + len), n);
      n += len;
      pos += len;
    } else if (type === 1 || type === 2) {
      let lit: Tree;
      let dist: Tree;
      if (type === 1) ({ lit, dist } = fixedTrees());
      else {
        const hlit = bits(5) + 257;
        const hdist = bits(5) + 1;
        const hclen = bits(4) + 4;
        const cl = new Uint8Array(19);
        for (let i = 0; i < hclen; i++) cl[CL_ORDER[i]!] = bits(3);
        const clTree = tree(cl, 0, 19);
        const lengths = new Uint8Array(hlit + hdist);
        for (let i = 0; i < hlit + hdist; ) {
          const sym = decode(clTree);
          if (sym < 16) lengths[i++] = sym;
          else {
            let rep: number;
            let val = 0;
            if (sym === 16) {
              if (!i) throw new Error('inflate: bad lengths');
              val = lengths[i - 1]!;
              rep = 3 + bits(2);
            } else if (sym === 17) rep = 3 + bits(3);
            else rep = 11 + bits(7);
            if (i + rep > hlit + hdist) throw new Error('inflate: bad lengths');
            lengths.fill(val, i, i + rep);
            i += rep;
          }
        }
        lit = tree(lengths, 0, hlit);
        dist = tree(lengths, hlit, hdist);
      }
      for (;;) {
        const sym = decode(lit);
        if (sym < 256) {
          need(1);
          out[n++] = sym;
        } else if (sym === 256) break;
        else {
          const li = sym - 257;
          if (li >= 29) throw new Error('inflate: bad length');
          const len = LEN_BASE[li]! + bits(LEN_EXTRA[li]!);
          const di = decode(dist);
          if (di >= 30) throw new Error('inflate: bad distance');
          const d = DIST_BASE[di]! + bits(DIST_EXTRA[di]!);
          if (d > n) throw new Error('inflate: distance too far back');
          need(len);
          for (let i = 0; i < len; i++, n++) out[n] = out[n - d]!;
        }
      }
    } else throw new Error('inflate: bad block type');
    if (last) return out.subarray(0, n);
  }
}

/**
 * The first seq of a thread this runner may send or build from: a thread
 * moved here starts at its move-in note (`moved_in`, -1 for none); what
 * came before was the other runner's to scrub and upload (the upload's
 * firstToSend and the build both go by this).
 */
export function firstOwnSeq(movedIn: number): number {
  return Math.max(0, movedIn);
}
