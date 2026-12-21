// The archive's text to Convex (archive-upload.ts, archive-index.ts's
// upload state and chunks; docs/archive-search-plan.md stage 2): only what
// the thread index holds, once it can't change, uploaded and recorded
// before the mark moves; what changes after is dropped and sent again; and
// nothing at all with the experiment off, sync off or an old backend.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { tmpDir } from '../helpers/tmp.ts';
import { ArchiveIndex, maskedEpoch, type ScanCursor } from '../../src/archive-index.ts';
import { Looks, MAX_WAITS } from '../../src/archive-looks.ts';
import { formatArchiveLimits, parseSize } from '../../src/archive-limits.ts';
import { DatabaseSync } from 'node:sqlite';
import { blockText, inflateRaw, packFiles, readHeader } from '../../src/archive-format.ts';
import { ArchiveSearch, formatArchiveSearch, type IndexedThread } from '../../src/archive-search.ts';
import { buildExit, formatBuild, type BuildResult } from '../../src/archive-build.ts';
import { periodOf, plan } from '../../src/archive-periods.ts';
import { partsReader, SegmentReader } from '../../src/archive-segment.ts';
import { ArchiveUploader, formatArchiveUpload, type AddText, type AddTextAnswer, type ArchiveTextBackend, type BuiltChunk, type DropAnswer, type TextMark, type TextSource, type TextThreadAnswer } from '../../src/archive-upload.ts';
import { KnownValues } from '../../src/secret-values.ts';
import { redactSecrets, SCRUB_RULES_VERSION } from '../../src/redaction.ts';
import { nullLogger } from '../../src/log.ts';

const T0 = Date.parse('2026-12-01T00:00:00Z');
const A = '11111111-aaaa-4000-8000-000000000001';
const B = '22222222-bbbb-4000-8000-000000000002';
const SECRET = 'Zq7xW9pL2mN4vB8kR3tY';
const LATER = 'Wp4kD7nQ2xV9sL3mT8zC';

type Ev = Record<string, unknown> & { type: string };
class Thread {
  seq = 0;
  readonly dir: string;
  readonly id: string;
  constructor(dir: string, id: string) {
    this.dir = dir;
    this.id = id;
    fs.mkdirSync(path.join(dir, id, 'blobs'), { recursive: true });
  }
  get file(): string {
    return path.join(this.dir, this.id, 'events.ndjson');
  }
  add(...evs: Ev[]): number {
    for (const e of evs) {
      this.seq++;
      fs.appendFileSync(this.file, JSON.stringify({ seq: this.seq, ts: new Date(T0 + this.seq * 60_000).toISOString(), threadId: this.id, ...e }) + '\n');
    }
    return this.seq;
  }
}
// A thread's file written anew the way the runner does it (runner/moves.ts):
// a file of its own, renamed over the old, so a new inode on every system.
// (Deleted and then made again, Linux hands the old inode straight back, and
// the same bytes are then the same file: nothing to read again.)
function replaceFile(file: string, bytes: Buffer): void {
  fs.writeFileSync(`${file}.tmp`, bytes);
  fs.renameSync(`${file}.tmp`, file);
}
const user = (text: string): Ev => ({ type: 'user.message', text, images: [] });
const agent = (text: string): Ev => ({ type: 'assistant.text', itemId: `a${Math.random()}`, text });
const call = (itemId: string, name: string, input: Record<string, unknown>): Ev => ({ type: 'tool.call', itemId, name, kind: 'command', title: name, input });
const result = (itemId: string, text: string, extra: Record<string, unknown> = {}): Ev => ({ type: 'tool.result', itemId, ok: true, text, truncated: false, images: [], ...extra });
const diff = (itemId: string, file: string, line: string): Ev => ({ type: 'edit.diff', itemId, path: file, hunks: [{ oldStart: 1, oldLines: 0, newStart: 1, newLines: 1, lines: [`+${line}`] }] });
const turnEnd: Ev = { type: 'turn.completed', turnId: 't' };

// An index as the worker keeps one (archive-worker.ts): the values it masks
// with, noted with their epochs, and a piece its scrub masked a known value
// in said so (as the newest epoch: the worker's answer when it can't tell which).
// A value gone is forgotten at once unless a test says how long it's waited for.
function openIndex(dbFile: string, threadsDir: string, known: KnownValues, o: { holdMs?: number; now?: () => number } = {}): ArchiveIndex {
  let masked = 0;
  const index: ArchiveIndex = new ArchiveIndex({
    dbFile,
    threadsDir,
    holdMs: o.holdMs ?? 0,
    ...(o.now ? { now: o.now } : {}),
    scrub: (t) => {
      const m = known.mask(t);
      if (m !== t) masked = index.valuesEpoch();
      return redactSecrets(m).text;
    },
    mask: (t, b, a) => known.maskBetween(t, b, a),
    maskedBy: () => {
      const e = masked;
      masked = 0;
      return e;
    },
  });
  index.noteValues(known.values());
  // Read to the end unless a test asks for a slice: the upload waits for a
  // thread read whole, and a busy machine can stop a slice short.
  const catchUp = index.catchUp.bind(index);
  index.catchUp = (id, cuts, maxMs) => {
    if (maxMs !== undefined) return catchUp(id, cuts, maxMs);
    let events = 0;
    for (;;) {
      const r = catchUp(id, cuts);
      events += r.events;
      if (r.done) return { done: true, events };
    }
  };
  return index;
}
function setup(values: string[] = []) {
  const home = tmpDir();
  const threadsDir = path.join(home, 'threads');
  const known = new KnownValues({ env: {}, folders: false });
  known.adopt(values);
  const dbFile = path.join(home, 'archive-search', 'index.db');
  const index = openIndex(dbFile, threadsDir, known);
  return { home, threadsDir, index, known, dbFile };
}
// A value learned: the worker's copy and the index's epochs, as a values message does.
function learn(index: ArchiveIndex, known: KnownValues, values: string[]): void {
  known.adopt(values);
  index.noteValues(values);
}
// Every look due (archive-worker.ts's pump, all at once), a slice of
// `maxMs` at a time: how many slices it took.
function scanAll(index: ArchiveIndex, known: KnownValues, maxMs = 60_000): number {
  let slices = 0;
  for (let c = index.scanNext(); c; c = index.scanNext()) {
    const matcher = new KnownValues({ env: {}, folders: false });
    matcher.adopt(known.values().filter((v) => (index.epochOf(v) ?? 0) > c!.cov));
    const found = (t: string, b: string, a: string) => matcher.maskBetween(t, b, a) !== t;
    while (!c.done) {
      c = index.scanStep(found, c, maxMs);
      assert.ok(++slices < 100_000, 'a look that never ends');
    }
  }
  return slices;
}
const stateOf = (index: ArchiveIndex, id: string) => index.uploadState().find((s) => s.id === id);

// Every block of a stretch's files, as Convex would read them back.
function blocksOf(files: Uint8Array[]) {
  return files.flatMap((f) => {
    const h = readHeader(f);
    assert.ok('header' in h);
    return h.blocks.map((b) => ({ seq: b.seq, piece: b.piece, kind: b.kind, tool: b.tool, text: blockText(f.subarray(b.start, b.end)) }));
  });
}
// An event's text in the files, its pieces joined, by seq.
const textsOf = (files: Uint8Array[]) => {
  const out = new Map<number, string>();
  for (const b of blocksOf(files)) out.set(b.seq, (out.get(b.seq) ?? '') + b.text);
  return out;
};

// ---- what the index says can go

test('a stretch is settled up to the oldest tool still running; a turn\'s end lets a stuck one go', () => {
  const { index, threadsDir } = setup();
  const t = new Thread(threadsDir, A);
  t.add(user('hello'), agent('working'), call('c1', 'Bash', { command: 'make' }), agent('meanwhile'));
  index.catchUp(A);
  assert.equal(stateOf(index, A)!.settled, 2, 'up to the call');
  t.add(result('c1', 'built'));
  index.catchUp(A);
  assert.equal(stateOf(index, A)!.settled, 5);
  // A background job that never answers: its turn's end gives it out as known.
  t.add(call('c2', 'Bash', { command: 'sleep 999', run_in_background: true }));
  index.catchUp(A);
  assert.equal(stateOf(index, A)!.settled, 5);
  t.add(turnEnd);
  index.catchUp(A);
  assert.equal(stateOf(index, A)!.settled, 7);
});

test("a stretch's blocks are exactly the index's text: withheld tools empty and named, secrets scrubbed, a blob whole, nothing unfinished", () => {
  const { index, threadsDir } = setup([SECRET]);
  const t = new Thread(threadsDir, A);
  const blob = Array.from({ length: 30_000 }, (_, i) => `line ${i} of the build log`).join('\n');
  fs.writeFileSync(path.join(threadsDir, A, 'blobs', 'r1.txt'), blob);
  t.add(user(`my key is ${SECRET} café ☕`), call('e', 'Bash', { command: 'env' }), result('e', `HOME=/x\nTOKEN=${SECRET}`), call('r', 'Bash', { command: 'cat log' }), result('r', blob.slice(0, 100), { truncated: true, blobPath: '/elsewhere/r1.txt' }));
  t.add(call('open', 'Bash', { command: 'still going' }));
  index.catchUp(A);
  const s = stateOf(index, A)!;
  assert.equal(s.settled, 5);
  const c = index.chunk(A, 0, s.settled, { maxChars: 1 << 30, maxBlock: 9 << 20 })!;
  assert.equal(c.toSeq, 5);
  const files = packFiles({ rules: SCRUB_RULES_VERSION, threadId: A, fromSeq: 0, toSeq: 5 }, c.blocks, 9 << 20);
  const texts = textsOf(files);
  // Each event as the index's own read gives it.
  for (const e of index.range(A, 0, 5, 1 << 30).events) assert.equal(texts.get(e.seq), e.text, `seq ${e.seq}`);
  const all = [...texts.values()].join('\n');
  assert.ok(!all.includes(SECRET));
  assert.ok(all.includes('café ☕'));
  assert.ok(all.includes('line 29999 of the build log'), 'the blob whole');
  assert.ok(!all.includes('still going'), 'not finished, not in');
  const kinds = blocksOf(files).map((b) => b.kind);
  assert.ok(kinds.includes('withheld:environment dump') || kinds.some((k) => k.startsWith('withheld:')), kinds.join());
  assert.ok(blocksOf(files).filter((b) => b.kind.startsWith('withheld')).every((b) => b.text === ''));
});

test('a stretch closes between events at about the size asked, every piece of one event together', () => {
  const { index, threadsDir } = setup();
  const t = new Thread(threadsDir, A);
  for (let i = 0; i < 20; i++) t.add(agent(`event ${i} `.padEnd(1000, 'x')));
  index.catchUp(A);
  const first = index.chunk(A, 0, 20, { maxChars: 5000, maxBlock: 9 << 20 })!;
  assert.equal(first.full, true);
  assert.deepEqual([first.fromSeq, first.toSeq], [0, 5]);
  const rest = index.chunk(A, 6, 20, { maxChars: 1 << 30, maxBlock: 9 << 20 })!;
  assert.deepEqual([rest.toSeq, rest.full, rest.blocks.length], [20, false, 15]);
  // A piece too big for a file goes as a note saying so, not cut silently.
  const tiny = index.chunk(A, 1, 1, { maxChars: 1 << 30, maxBlock: 10 })!;
  assert.match(new TextDecoder().decode(inflateRaw(tiny.blocks[0]!.z!)), /too big for one archive file/);
});

test('what changes after it was in is marked to redo: a tool withheld at last, a rewind, the file rewritten; a move-in note is seen', () => {
  const { index, threadsDir } = setup();
  const t = new Thread(threadsDir, A);
  t.add(user('start'), call('p', 'apply_patch', { patch: 'x' }), turnEnd);
  index.catchUp(A);
  assert.equal(stateOf(index, A)!.redo, undefined);
  // The patch, given out at its turn's end, turns out to write a secret file.
  t.add(diff('p', '/repo/.env', 'K=v'));
  index.catchUp(A);
  assert.equal(stateOf(index, A)!.redo, 2);
  index.clearRedo(A, 2);
  assert.equal(stateOf(index, A)!.redo, undefined);
  t.add({ type: 'thread.rewound', fromSeq: 1, toSeq: 3 });
  index.catchUp(A);
  assert.equal(stateOf(index, A)!.redo, 1);
  index.clearRedo(A, 1);
  // Rewritten under it: what this runner uploaded, again (from its move-in note: the upload's to say).
  fs.writeFileSync(t.file, '');
  t.seq = 0;
  t.add(user('Moved from the laptop'), { type: 'system.note', text: 'Moved from Laptop to Mini, in /x.' }, user('after'));
  index.catchUp(A);
  assert.equal(stateOf(index, A)!.redo, undefined);
  assert.equal(stateOf(index, A)!.again, 1);
  assert.equal(stateOf(index, A)!.whole, true);
  assert.equal(stateOf(index, A)!.movedIn, 2);
  index.clearRedo(A, undefined, 1);
  assert.equal(stateOf(index, A)!.again, undefined);
});

// ---- the uploader, against a backend that behaves as convex/archive.ts

// As convex/archive.ts has it: a page of files a dropText, stretches whole.
const DROP_ROWS = 200;

type Row = { threadId: string; fromSeq: number; toSeq: number; part: number; storageId: string; sha256: string };
type Mark = TextMark & { holes?: { from: number; to: number }[] };
// What a 151 backend answers: no `high`, a drop to nothing deletes the mark, no re-send tickets.
// A re-send, as archiveFiles.ts isResendOf has it: past what's held, up to `high`.
const isResend = (m: Mark | undefined, toSeq: number) => Boolean(m && toSeq > m.throughSeq && toSeq <= (m.high ?? -1));

class FakeBackend {
  files = new Map<string, Uint8Array>();
  rows: Row[] = [];
  stored = new Map<string, Mark>();
  urls: string[] = [];
  calls: string[] = [];
  fail?: string;
  // Threads no longer this runner's (dropText refuses them), and whether the owner allows it at all.
  notMine = new Set<string>();
  allowed = true;
  // An upload the route turns away for good (413), by the bytes.
  refuseUpload?: (bytes: Uint8Array) => boolean;
  // Uploads no stretch named, deleted by discard.
  discarded: string[] = [];
  // API 152 (high, keep, resend, the limit); false: as 151 answers.
  v152 = true;
  // The deployment's text and its limit, as usage says them; `full`: new text refused (at the limit).
  total = 0;
  limit = 700;
  full = false;
  // Tickets asked as re-sends, and those Convex took as such (by its own mark).
  resends: string[] = [];
  // Each stretch stored adds its bytes to the deployment's total.
  grow = false;
  // The route turning away every upload's body as over (a 429, finishTextUpload's 'later').
  routeFull = false;
  // Sizes said with tickets (152).
  sizes: (number | undefined)[] = [];
  private n = 0;
  rev = 0;
  async uploadUrl(resend?: { threadId: string; toSeq: number }, bytes?: number): Promise<string> {
    this.calls.push(resend ? 'uploadUrl resend' : 'uploadUrl');
    this.sizes.push(bytes);
    if (!this.allowed) throw Object.assign(new Error('not allowed'), { data: { kind: 'forbidden' } });
    if (this.fail === 'later') throw Object.assign(new Error('at the cap'), { data: { kind: 'retryLater' } });
    if (this.fail === 'rateLimited') throw Object.assign(new Error('600 an hour'), { data: { kind: 'rateLimited' } });
    const m = resend && this.v152 ? this.stored.get(resend.threadId) : undefined;
    const again = isResend(m, resend?.toSeq ?? -1);
    if (again) this.resends.push(`${resend!.threadId} ${resend!.toSeq}`);
    if (this.full && !again) throw Object.assign(new Error('at the limit'), { data: { kind: 'retryLater' } });
    const url = `https://site.example/archive/upload?ticket=${++this.n}`;
    this.urls.push(url);
    return url;
  }
  async upload(url: string, bytes: Uint8Array): Promise<string> {
    this.calls.push('upload');
    if (this.fail === 'network') throw new Error('fetch failed');
    if (this.routeFull) throw Object.assign(new Error('upload refused: HTTP 429'), { data: { kind: 'retryLater' } });
    if (this.refuseUpload?.(bytes)) throw Object.assign(new Error('upload refused: HTTP 413'), { data: { kind: 'tooMany' } });
    const id = `s${url.split('=')[1]}`;
    this.files.set(id, bytes);
    return id;
  }
  async addText(a: AddText): Promise<AddTextAnswer> {
    this.calls.push(`addText ${a.fromSeq}${a.gap ? ' gap' : ''}`);
    const discard = () => a.files.forEach((f) => this.files.delete(f.storageId));
    if (!this.allowed) return (discard(), { notAllowed: true });
    if (this.closedAdd) return (discard(), { closed: true });
    if (this.notMine.has(a.threadId)) return (discard(), { refused: "not this runner's thread" });
    const m = this.stored.get(a.threadId);
    const expected = (m?.throughSeq ?? -1) + 1;
    const overlaps = this.rows.some((r) => r.threadId === a.threadId && r.toSeq >= a.fromSeq);
    if ((m && a.fromSeq < expected) || (a.fromSeq > expected && !a.gap) || overlaps) return (discard(), { stale: true, throughSeq: m?.throughSeq ?? -1, ...(m ? { rev: m.rev ?? 0, holes: m.holes ?? [] } : {}) });
    if (this.full && a.files.length && !(this.v152 && isResend(m, a.toSeq))) return (discard(), { over: true });
    for (const [part, f] of a.files.entries()) this.rows.push({ threadId: a.threadId, fromSeq: a.fromSeq, toSeq: a.toSeq, part, storageId: f.storageId, sha256: f.sha256 });
    const holes = a.fromSeq > expected ? [...(m?.holes ?? []), { from: expected, to: a.fromSeq - 1 }] : m?.holes;
    if (this.grow) this.total += a.files.reduce((n, f) => n + (this.files.get(f.storageId)?.length ?? 0), 0);
    const high = a.files.length ? Math.max(m?.high ?? -1, a.toSeq) : m?.high;
    const h = this.v152 && high !== undefined ? { high } : {};
    // The deployment's revision, one more a stretch (stage 3).
    const rev = ++this.rev;
    this.stored.set(a.threadId, { threadId: a.threadId, throughSeq: a.toSeq, rules: a.rules, rev, ...(holes ? { holes } : {}), ...h });
    return { ok: true, throughSeq: a.toSeq, rev, holes: holes ?? [], ...h, usage: this.usage() };
  }
  usage() {
    return { bytes: 0, files: this.rows.length, total: this.total, ...(this.v152 ? { textTotal: this.total, limit: this.limit } : {}), cap: this.limit, allowance: this.limit };
  }
  async dropText(threadId: string, fromSeq: number, keep?: boolean): Promise<DropAnswer> {
    this.calls.push(`dropText ${fromSeq}`);
    if (keep) this.kept.push(threadId);
    if (this.notMine.has(threadId)) return { refused: "not this runner's thread" };
    const mine = this.rows.filter((r) => r.threadId === threadId && r.toSeq >= fromSeq).sort((x, y) => y.fromSeq - x.fromSeq || y.part - x.part);
    let low = Infinity;
    let more = false;
    let last: number | undefined;
    let top = -1;
    const gone = new Set<Row>();
    for (const r of mine) {
      if (gone.size >= DROP_ROWS && r.fromSeq !== last) {
        more = true;
        break;
      }
      top = Math.max(top, r.toSeq);
      gone.add(r);
      this.files.delete(r.storageId);
      low = Math.min(low, r.fromSeq);
      last = r.fromSeq;
    }
    this.rows = this.rows.filter((r) => !gone.has(r));
    const m = this.stored.get(threadId);
    if (!m) return { throughSeq: -1, more };
    const through = Math.max(-1, Math.min(m.throughSeq, low - 1, more ? Infinity : fromSeq - 1));
    const top2 = Math.max(m.high ?? -1, top);
    if (through < 0 && !(keep && this.v152 && top2 >= 0)) {
      this.stored.delete(threadId);
      return { throughSeq: -1, more };
    }
    const high = this.v152 && top2 >= 0 ? { high: top2 } : {};
    this.stored.set(threadId, { ...m, throughSeq: through, ...high });
    // The mark's own, as markOut gives them (stage 3).
    return { throughSeq: through, more, ...high, ...(m.rev !== undefined ? { rev: m.rev, holes: m.holes ?? [] } : {}) };
  }
  // Threads dropped with `keep`.
  kept: string[] = [];
  marksCalls = 0;
  async marksPage(): Promise<{ marks: TextMark[]; usage: { bytes: number; files: number; cap: number; allowance: number } }> {
    this.marksCalls++;
    return { marks: [...this.stored.values()].map((m) => ({ threadId: m.threadId, throughSeq: m.throughSeq, ...(m.rules !== undefined ? { rules: m.rules } : {}), ...(this.v152 && m.high !== undefined ? { high: m.high } : {}), ...(m.rev !== undefined ? { rev: m.rev } : {}) })), usage: this.usageAlone() };
  }
  usageCalls = 0;
  usageAlone() {
    return { ...this.usage(), files: 0, allowance: this.allowed ? this.limit : 0 };
  }
  // Every thread closed (being cleared): asked about, and never uploaded.
  closedAll = false;
  // Closed only to addText (cleared after the question).
  closedAdd = false;
  asked: string[] = [];
  async thread(threadId: string): Promise<TextThreadAnswer> {
    this.calls.push('thread');
    this.asked.push(threadId);
    if (this.closedAll) return { closed: true };
    if (this.notMine.has(threadId)) return { refused: "not this runner's thread" };
    const m = this.stored.get(threadId);
    return { throughSeq: m?.throughSeq ?? -1, ...(m?.rules !== undefined ? { rules: m.rules } : {}), ...(m?.high !== undefined && this.v152 ? { high: m.high } : {}) };
  }
  async discard(ids: string[]): Promise<void> {
    this.calls.push('discard');
    for (const id of ids) {
      if (this.rows.some((r) => r.storageId === id)) continue;
      this.files.delete(id);
      this.discarded.push(id);
    }
  }
  get api(): ArchiveTextBackend {
    return {
      uploadUrl: (r, n) => this.uploadUrl(r, n),
      upload: (u, b) => this.upload(u, b),
      addText: (a) => this.addText(a),
      dropText: (t, f, k) => this.dropText(t, f, k),
      marks: () => this.marksPage(),
      thread: (t) => this.thread(t),
      discard: (ids) => this.discard(ids),
      ...(this.v152 ? { usage: async () => (this.usageCalls++, this.usageAlone()) } : {}),
    };
  }
  // The text Convex holds of a thread, by seq.
  texts(threadId: string): Map<number, string> {
    return textsOf(this.rows.filter((r) => r.threadId === threadId).sort((a, b) => a.fromSeq - b.fromSeq || a.part - b.part).map((r) => this.files.get(r.storageId)!));
  }
}

// An index of its own as the uploader's source, as the worker answers.
function source(index: ArchiveIndex, excluded?: () => string[]): TextSource {
  return {
    // A test's own list of private threads, or the index's (all of them may have text in Convex).
    state: async () => {
      const ex = excluded ? excluded() : index.excludedIds();
      const holdMs = index.holdLeft();
      return { threads: index.uploadState(), excluded: ex, uncleared: excluded ? ex : index.unclearedIds(), ...(holdMs !== undefined ? { holdMs } : {}) };
    },
    refusal: async (id, r) => index.noteRefusal(id, r),
    chunk: async (a) => {
      const c = index.chunk(a.threadId, a.from, a.to, { maxChars: a.maxChars, maxBlock: a.maxBlock, maxBytes: a.maxFile, maxEvent: a.maxEvent });
      if (!c) return undefined;
      const files = c.blocks.length ? packFiles({ rules: SCRUB_RULES_VERSION, threadId: a.threadId, fromSeq: c.fromSeq, toSeq: c.toSeq, ...(c.cut ? { cut: c.cut } : {}) }, c.blocks, a.maxFile) : [];
      return { fromSeq: c.fromSeq, toSeq: c.toSeq, files, events: new Set(c.blocks.map((b) => b.seq)).size, chars: c.chars, full: c.full, rules: SCRUB_RULES_VERSION } satisfies BuiltChunk;
    },
    clearRedo: async (id, redo, again) => index.clearRedo(id, redo, again),
    cleared: async (id) => index.noteCleared(id),
    sent: async (marks, doubt) => {
      for (const [id, through] of marks) index.noteSent(id, through, doubt);
    },
    confirm: async (marks, o) => index.confirm(marks, o),
  };
}

type Limits = { chunkChars?: number; maxFile?: number; maxEvent?: number };
function uploader(o: { index: ArchiveIndex; backend: () => ArchiveTextBackend | 'tooOld' | undefined; on?: () => boolean; clock?: { t: number }; excluded?: () => string[]; limits?: Limits; isPrivate?: (id: string) => boolean; mine?: () => Set<string>; source?: TextSource }) {
  const clock = o.clock ?? { t: T0 };
  return new ArchiveUploader({
    on: o.on ?? (() => true),
    backend: o.backend,
    source: o.source ?? source(o.index, o.excluded),
    sha256: (b) => crypto.createHash('sha256').update(b).digest('hex'),
    log: nullLogger,
    now: () => clock.t,
    ...(o.limits ? { limits: o.limits } : {}),
    ...(o.isPrivate ? { isPrivate: o.isPrivate } : {}),
    ...(o.mine ? { mine: o.mine } : {}),
  });
}

test('what has settled goes up, the mark moving only once it is recorded; a second look sends nothing', async () => {
  const { index, threadsDir } = setup();
  const t = new Thread(threadsDir, A);
  t.add(user('upload me'), agent('sure'), call('c', 'Bash', { command: 'ls' }));
  index.catchUp(A);
  const be = new FakeBackend();
  const u = uploader({ index, backend: () => be.api });
  await u.run();
  assert.equal(be.stored.get(A)!.throughSeq, 2);
  assert.deepEqual([...be.texts(A).values()], ['upload me', 'sure']);
  const before = be.calls.length;
  await u.run();
  assert.equal(be.calls.length, before, 'nothing new');
  t.add(result('c', 'a.txt'), turnEnd);
  index.catchUp(A);
  await u.run();
  assert.equal(be.stored.get(A)!.throughSeq, 5);
  assert.match(be.texts(A).get(3)!, /^Bash/);
  assert.equal(u.status().state, 'up');
  assert.match(formatArchiveUpload(u.status()), /archive upload: 2 files/);
});

test('a failed upload leaves the mark, and after a sleep goes again with a fresh URL; over the cap it pauses and says so', async () => {
  const { index, threadsDir } = setup();
  const t = new Thread(threadsDir, A);
  t.add(user('one'), user('two'));
  index.catchUp(A);
  const be = new FakeBackend();
  const clock = { t: T0 };
  const u = uploader({ index, backend: () => be.api, clock });
  be.fail = 'network';
  await u.run();
  assert.equal(be.stored.get(A), undefined);
  assert.equal(u.status().state, 'error');
  // Asleep for hours (a ticket lasts one): the next look is a new URL.
  be.fail = undefined;
  await u.run();
  assert.equal(be.urls.length, 1, 'waits out its backoff');
  clock.t += 3 * 3600_000;
  await u.run();
  assert.equal(be.urls.length, 2);
  assert.notEqual(be.urls[0], be.urls[1]);
  assert.equal(be.stored.get(A)!.throughSeq, 2);
  // Over the cap: paused a while, tb status says so, then tries again.
  t.add(user('three'));
  index.catchUp(A);
  be.fail = 'later';
  await u.run();
  assert.equal(u.status().state, 'over');
  assert.match(formatArchiveUpload(u.status()), /new text paused at the archive's limit/);
  be.fail = undefined;
  clock.t += 60_000;
  await u.run();
  assert.equal(be.stored.get(A)!.throughSeq, 2, 'still paused');
  clock.t += 20 * 60_000;
  await u.run();
  assert.equal(be.stored.get(A)!.throughSeq, 3);
});

test('a restart goes on from the mark in Convex, not from the start', async () => {
  const { index, threadsDir } = setup();
  const t = new Thread(threadsDir, A);
  t.add(user('one'), user('two'));
  index.catchUp(A);
  const be = new FakeBackend();
  await uploader({ index, backend: () => be.api }).run();
  t.add(user('three'));
  index.catchUp(A);
  const again = uploader({ index, backend: () => be.api });
  await again.run();
  assert.equal(be.marksCalls, 2, 'each read the marks first');
  assert.deepEqual(be.rows.map((r) => [r.fromSeq, r.toSeq]), [
    [0, 2],
    [3, 3],
  ]);
});

test("nothing is called with the experiment off, sync not connected, or a backend too old for it", async () => {
  const { index, threadsDir } = setup();
  new Thread(threadsDir, A).add(user('quiet'));
  index.catchUp(A);
  const be = new FakeBackend();
  const off = uploader({ index, backend: () => be.api, on: () => false });
  await off.run();
  assert.equal(off.status().state, 'off');
  const notYet = uploader({ index, backend: () => undefined });
  await notYet.run();
  const old = uploader({ index, backend: () => 'tooOld' });
  await old.run();
  assert.equal(old.status().state, 'tooOld');
  assert.match(formatArchiveUpload(old.status()), /backend is too old/);
  assert.deepEqual(be.calls, []);
  assert.equal(be.marksCalls, 0);
});

test('a change after upload is dropped from there and sent again; a private thread leaves Convex; older rules go again', async () => {
  const { index, threadsDir } = setup();
  const t = new Thread(threadsDir, A);
  t.add(user('before'), call('p', 'apply_patch', { patch: 'the patch text' }), turnEnd, user('after'));
  index.catchUp(A);
  const be = new FakeBackend();
  let excluded: string[] = [];
  const u = uploader({ index, backend: () => be.api, excluded: () => excluded });
  await u.run();
  assert.match(be.texts(A).get(2)!, /the patch text/);
  // The patch writes a secret file after all: from its call again, withheld now.
  t.add(diff('p', '/repo/.env', 'K=v'));
  index.catchUp(A);
  await u.run();
  assert.ok(be.calls.includes('dropText 2'));
  assert.equal(be.texts(A).get(2), '');
  assert.ok(![...be.texts(A).values()].join().includes('the patch text'));
  assert.equal(stateOf(index, A)!.redo, undefined, 'seen to');
  assert.equal(be.texts(A).get(1), 'before');
  // Scrubbed under older rules: dropped and sent again.
  be.stored.set(A, { ...be.stored.get(A)!, rules: SCRUB_RULES_VERSION - 1 });
  const fresh = uploader({ index, backend: () => be.api, excluded: () => excluded });
  await fresh.run();
  assert.ok(be.calls.includes('dropText 0'));
  assert.equal(be.stored.get(A)!.rules, SCRUB_RULES_VERSION);
  assert.equal(be.texts(A).get(1), 'before');
  // Its folder made private: nothing of it stays.
  index.exclude(A);
  excluded = [A];
  await fresh.run();
  assert.equal(be.stored.get(A), undefined);
  assert.equal(be.rows.length, 0);
});

test('a thread moved here uploads only what came after its move: the other runner\'s stretch is its own', async () => {
  const { index, threadsDir } = setup();
  const t = new Thread(threadsDir, A);
  t.add(user('on the other runner'), agent('its words'), { type: 'system.note', text: 'Moved from Laptop to Mini, in /x.' }, user('here now'));
  index.catchUp(A);
  const be = new FakeBackend();
  be.stored.set(A, { threadId: A, throughSeq: 1, rules: SCRUB_RULES_VERSION });
  await uploader({ index, backend: () => be.api }).run();
  assert.deepEqual(be.rows.map((r) => [r.fromSeq, r.toSeq]), [[3, 4]]);
  assert.deepEqual([...be.texts(A).keys()], [3, 4]);
  // Past the mark on purpose, so said: the backend records the gap as a hole.
  assert.ok(be.calls.includes('addText 3 gap'));
  assert.deepEqual(be.stored.get(A)!.holes, [{ from: 2, to: 2 }]);
  // With no mark at all (the other runner never uploaded), still only from the note.
  const be2 = new FakeBackend();
  await uploader({ index, backend: () => be2.api }).run();
  assert.deepEqual(be2.rows.map((r) => [r.fromSeq, r.toSeq]), [[3, 4]]);
});

test('a thread being worked on holds its text up to five minutes, unless its turn ends with enough to be worth a file or a stretch is full; what it holds is not built again', async () => {
  const { index, threadsDir } = setup();
  const t = new Thread(threadsDir, A);
  const clock = { t: T0 };
  const be = new FakeBackend();
  const src = source(index);
  let builds = 0;
  const counted: TextSource = { ...src, chunk: (a) => (builds++, src.chunk(a)) };
  const u = uploader({ index, backend: () => be.api, clock, limits: { chunkChars: 40_000 }, source: counted });
  t.add(user('go'));
  index.catchUp(A);
  u.noteEvent(A, 'user.message');
  await u.run();
  assert.equal(be.rows.length, 0, 'a turn going, under five minutes');
  await u.run();
  await u.run();
  assert.equal(builds, 1, 'held, and nothing new: not built again');
  // A short turn that ends: still held (a file of its own would count for more than it is).
  t.add(agent('short answer'), turnEnd);
  index.catchUp(A);
  u.noteEvent(A, 'turn.completed');
  await u.run();
  assert.equal(be.rows.length, 0, 'a short turn ended, held');
  assert.equal(builds, 2, 'built again once there was more');
  clock.t += 5 * 60_000;
  await u.run();
  assert.equal(be.rows.length, 1, 'five minutes on, it goes');
  assert.equal(be.stored.get(A)!.throughSeq, 3);
  // A turn that ends with enough text: at once.
  t.add(user('next'));
  index.catchUp(A);
  u.noteEvent(A, 'user.message');
  t.add(agent('z'.repeat(20_000)), turnEnd);
  index.catchUp(A);
  u.noteEvent(A, 'turn.completed');
  await u.run();
  assert.equal(be.rows.length, 2, 'a turn ended worth a file');
  // A full stretch, mid-turn: at once.
  t.add(user('more'));
  index.catchUp(A);
  u.noteEvent(A, 'user.message');
  t.add(agent('x'.repeat(50_000)), agent('y'));
  index.catchUp(A);
  u.noteEvent(A, 'assistant.text');
  await u.run();
  assert.equal(be.rows.length, 3, 'a full stretch goes at once');
  u.close();
});

test("a thread's file gone: a part-read one's read fails; a whole one with a cut added has it applied to the rows it holds, and one with a cut taken back fails, rather than saying done with it unapplied; neither is clean for a build", () => {
  const { threadsDir, index, dbFile } = setup();
  const t = new Thread(threadsDir, A);
  // Seq 3 says zebracut.
  for (let i = 0; i < 200; i++) t.add(user(i === 1 ? 'words zebracut' : `words ${i}`), agent(`answer ${i}`));
  t.add(turnEnd);
  index.catchUp(A, [], 0);
  assert.ok(!index.uploadState().find((x) => x.id === A)!.whole, 'part read');
  assert.equal(index.cleanForEnd(A, '[]'), false, 'part read: not clean for a build');
  fs.renameSync(t.file, `${t.file}.away`);
  assert.throws(() => index.catchUp(A));
  fs.renameSync(`${t.file}.away`, t.file);
  assert.ok(index.catchUp(A, [], 60_000).done);
  assert.equal(index.cleanForEnd(A, '[]'), true);
  assert.equal(index.cleanForEnd(A, '[{"from":3,"to":3}]'), false, 'other cuts');
  fs.renameSync(t.file, `${t.file}.away`);
  assert.equal(index.cleanForEnd(A, '[]'), false, 'gone');
  assert.ok(index.catchUp(A).done, 'whole, gone, the cuts it was read with: nothing to do');
  const rows = () => {
    const db = new DatabaseSync(dbFile, { readOnly: true });
    try {
      return (db.prepare('SELECT count(*) AS n FROM rows').get() as { n: number }).n;
    } finally {
      db.close();
    }
  };
  const had = rows();
  const found = () => index.search({ query: 'zebracut' }).threads.length;
  assert.equal(found(), 1);
  assert.ok(index.catchUp(A, [{ from: 3, to: 3 }]).done, 'a cut added: applied without the file');
  assert.equal(rows(), had - 1, "its row's gone");
  assert.equal(found(), 0, 'not found by its words');
  assert.equal(stateOf(index, A)!.redo, 3, 'and redone in Convex');
  assert.ok(index.catchUp(A, [{ from: 3, to: 3 }]).done, 'then nothing to do');
  assert.throws(() => index.catchUp(A, []), 'a cut taken back: not done with it unapplied');
  assert.throws(() => index.catchUp(A, [{ from: 3, to: 4 }]), 'a cut widened: its old range is taken back');
  assert.throws(() => index.catchUp(A, [{ from: 2, to: 3 }]), 'two cuts merged: the same');
  // The file back: read on from where it was, the cut row not made again.
  fs.renameSync(`${t.file}.away`, t.file);
  assert.ok(index.catchUp(A, [{ from: 3, to: 3 }], 60_000).done);
  assert.equal(found(), 0, 'not back');
  assert.equal(rows(), had - 1);
  if (process.platform !== 'win32' && process.getuid?.() !== 0) {
    // There but unreadable: an added cut is applied, and the read fails (tried again later).
    fs.chmodSync(t.file, 0o000);
    try {
      assert.throws(() => index.catchUp(A, [{ from: 3, to: 3 }, { from: 5, to: 5 }]), /EACCES/);
      assert.equal(rows(), had - 2, 'the added cut applied first');
      // Tried again, still unreadable: nothing applied twice.
      const x = index as unknown as { removals: number };
      const [redo, removals] = [stateOf(index, A)!.redo, x.removals];
      assert.throws(() => index.catchUp(A, [{ from: 3, to: 3 }, { from: 5, to: 5 }]), /EACCES/);
      assert.deepEqual([stateOf(index, A)!.redo, x.removals, rows()], [redo, removals, had - 2]);
      fs.chmodSync(t.file, 0o644);
      assert.ok(index.catchUp(A, [{ from: 3, to: 3 }, { from: 5, to: 5 }], 60_000).done, 'readable again: read');
    } finally {
      fs.chmodSync(t.file, 0o644);
    }
  }
});

// ---- the whole runner side: workers, index and uploader together

function meta(id: string): IndexedThread {
  return { id, title: id.slice(0, 4), cwd: '/tmp/repo', lastActivityAt: new Date(T0).toISOString() };
}
async function until(f: () => Promise<boolean> | boolean, what: string): Promise<void> {
  for (let i = 0; i < 300; i++) {
    if (await f()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.fail(what);
}

test('the runner side uploads what its index holds, read back the same: never a private thread, nor one whose folder\'s secrets are unread', async () => {
  const home = tmpDir();
  const threadsDir = path.join(home, 'threads');
  const a = new Thread(threadsDir, A);
  a.add(user(`plain words and a key ${SECRET}`), call('c', 'Bash', { command: 'echo hi' }), result('c', 'hi'), turnEnd, user(`a password not known yet ${LATER}`), turnEnd);
  const b = new Thread(threadsDir, B);
  b.add(user('private words'));
  const C = '33333333-cccc-4000-8000-000000000003';
  const c = new Thread(threadsDir, C);
  c.add(user('unread folder words'));
  const known = new KnownValues({ env: {}, folders: false });
  known.adopt([SECRET]);
  known.folderRead = (dir) => dir !== '/tmp/unread';
  const recs = new Map<string, IndexedThread>([
    [A, meta(A)],
    [C, { ...meta(C), cwd: '/tmp/unread' }],
  ]);
  const be = new FakeBackend();
  const s = new ArchiveSearch({
    home,
    log: nullLogger,
    on: () => true,
    known,
    scrub: (t) => t,
    threads: () => [...recs.values()],
    thread: (id) => recs.get(id),
    isPrivate: (id) => id === B,
    ids: () => [A, B, C],
    text: { backend: () => be.api, sha256: (x) => crypto.createHash('sha256').update(x).digest('hex') },
  });
  try {
    s.start();
    await until(async () => (await s.search(B, { query: 'plain' }).catch(() => '')).includes('11111111'), 'indexed');
    await until(async () => {
      await s.uploadNow();
      return (be.stored.get(A)?.throughSeq ?? -1) >= 6;
    }, 'uploaded');
    assert.ok(be.texts(A).get(5)!.includes(LATER), 'not known when it went up');
    // Learned now: the worker looks for it in what went up, and that thread goes again, masked.
    known.adopt([SECRET, LATER]);
    await until(async () => {
      await s.uploadNow();
      const t5 = be.texts(A).get(5);
      return t5 !== undefined && !t5.includes(LATER);
    }, 'sent again masked');
    // Learned a moment before its stretch is built: masked in it, not 5 s later.
    const NEWV = 'Jm6pT3wQ9zR2kV8nX5bL';
    a.add(user(`fresh words ${NEWV}`), turnEnd);
    await s.range(A, { fromSeq: 7 });
    known.adopt([SECRET, LATER, NEWV]);
    await s.uploadNow();
    const fresh = be.texts(A).get(7);
    assert.ok(fresh?.includes('fresh words') && !fresh.includes(NEWV), String(fresh));
    const texts = be.texts(A);
    const read = await s.range(A, { fromSeq: 1 });
    assert.ok(!texts.get(1)!.includes(SECRET), 'scrubbed');
    assert.ok(read.includes(texts.get(1)!.slice(0, 20)), 'what the index holds');
    assert.ok(![...be.stored.keys()].includes(B), 'never the private one');
    assert.ok(![...be.stored.keys()].includes(C), 'nor one whose folder is unread');
    assert.match(String(s.status()?.upload?.state), /up/);
  } finally {
    await s.close();
  }
});

test('tb archive build: against a 153 backend nothing is built and status says why; from 154 it builds what went up, with the numbers Convex gives', async () => {
  const home = tmpDir();
  const threadsDir = path.join(home, 'threads');
  new Thread(threadsDir, A).add(user('plain words about a zebrafish'), agent('noted'), turnEnd);
  const known = new KnownValues({ env: {}, folders: false });
  known.adopt([SECRET]);
  const recs = new Map<string, IndexedThread>([[A, meta(A)]]);
  const be = new FakeBackend();
  const asked: string[][] = [];
  let api: ArchiveTextBackend = be.api;
  const s = new ArchiveSearch({
    home,
    log: nullLogger,
    on: () => true,
    known,
    scrub: (t) => t,
    threads: () => [...recs.values()],
    thread: (id) => recs.get(id),
    isPrivate: () => false,
    ids: () => [A],
    text: { backend: () => api, sha256: (x) => crypto.createHash('sha256').update(x).digest('hex') },
  });
  try {
    s.start();
    await until(async () => {
      await s.uploadNow();
      return (be.stored.get(A)?.throughSeq ?? -1) >= 3;
    }, 'uploaded');
    assert.equal(s.status()?.segments, 'tooOld');
    assert.match(formatArchiveSearch(s.status()!), /archive index segments: none built: the Convex backend is older than API 154/);
    await assert.rejects(s.build(), /older than API 154/);
    api = { ...be.api, runnerId: 'laptop000001', nums: async (ids) => (asked.push(ids), ids.map((threadId) => ({ threadId, num: 7 }))) };
    assert.equal(s.status()?.segments, undefined);
    const keep = path.join(tmpDir(), 'kept');
    const r = await s.build({ keep });
    assert.ok('periods' in r, JSON.stringify(r));
    assert.deepEqual(asked, [[A]]);
    const [p] = r.periods;
    assert.equal(p!.threads, 1);
    assert.ok(!fs.existsSync(path.join(home, 'archive-search', 'build')), 'its temporary files went');
    const seg = await SegmentReader.open(partsReader(async (part, start, end) => new Uint8Array(fs.readFileSync(path.join(keep, `${p!.t0}.${part}`)).subarray(start, end))));
    const z = await seg.lookup('zebrafish');
    assert.deepEqual(z && [...z.hi], [7]);
    assert.equal(seg.header.runnerId, 'laptop000001');
    const out = formatBuild(r);
    assert.ok(!out.includes('zebrafish') && !out.includes('plain'), 'nothing of the text');
    assert.match(out, /1 threads, \d+ rows, \d+ tokens/);
  } finally {
    await s.close();
  }
});

test("tb archive build masks with the values the main thread knows and leaves out threads private as it starts and as it ends; one build at a time; a failed one leaves nothing behind", async () => {
  const home = tmpDir();
  const threadsDir = path.join(home, 'threads');
  const V1 = 'Vq1mR8pX2qL7wN5tZ9bJ';
  const V2 = 'Vq2nT2xQ8pL4vR9mK3zH';
  const ta = new Thread(threadsDir, A);
  ta.add(user(`alpha ${V1} and ${V2}`), agent('noted'), turnEnd);
  new Thread(threadsDir, B).add(user('bravo words'), turnEnd);
  const known = new KnownValues({ env: {}, folders: false });
  const recs = new Map<string, IndexedThread>([[A, meta(A)], [B, meta(B)]]);
  const be = new FakeBackend();
  let failNums = false;
  const api: ArchiveTextBackend = {
    ...be.api,
    runnerId: 'laptop000001',
    nums: async (ids) => {
      if (failNums) throw new Error('offline');
      return ids.map((threadId) => ({ threadId, num: threadId === A ? 1 : threadId === B ? 2 : 3 }));
    },
  };
  // Each of a build's two looks for private threads (as it starts, as it ends), counted by the calls for A.
  let looks = 0;
  let atEnd: (() => void) | undefined;
  let privateNow = new Set<string>();
  const s = new ArchiveSearch({
    home,
    log: nullLogger,
    on: () => true,
    known,
    scrub: (t) => t,
    threads: () => [...recs.values()],
    thread: (id) => recs.get(id),
    isPrivate: (id) => {
      if (id === A && ++looks % 2 === 0) atEnd?.();
      return privateNow.has(id);
    },
    ids: () => [...recs.keys()],
    text: { backend: () => api, sha256: (x) => crypto.createHash('sha256').update(x).digest('hex') },
    limits: { tickMs: 3_600_000 },
  });
  const words = async (r: BuildResult, keep: string, ...ws: string[]) => {
    assert.ok('periods' in r, JSON.stringify(r));
    const p = r.periods.find((x) => !x.empty);
    const seg = p && (await SegmentReader.open(partsReader(async (part, start, end) => new Uint8Array(fs.readFileSync(path.join(keep, `${p.t0}.${part}`)).subarray(start, end)))));
    const out: Record<string, number[]> = {};
    for (const w of ws) out[w] = [...((await seg?.lookup(w))?.hi ?? [])];
    return out;
  };
  // A value Convex's copy of A holds: A is in no segment until the upload
  // has dropped that copy (a redo owed), and masked after.
  // Words only A holds that aren't masked (alongA) are in the segment exactly when A is.
  const maybeA = (hits: Record<string, number[]>, ...alongA: string[]) => {
    assert.ok(hits.alpha!.length === 0 || hits.alpha![0] === 1, JSON.stringify(hits));
    for (const w of alongA) {
      assert.deepEqual(hits[w], hits.alpha, `${w} goes with A: ${JSON.stringify(hits)}`);
      delete hits[w];
    }
    delete hits.alpha;
    return hits;
  };
  const settled = (...vs: string[]) =>
    until(async () => {
      await s.uploadNow();
      const t1 = be.texts(A).get(1);
      return t1 !== undefined && vs.every((v) => !t1.includes(v));
    }, 'sent again masked');
  try {
    s.start();
    await until(async () => {
      await s.uploadNow();
      return (be.stored.get(A)?.throughSeq ?? -1) >= 3 && (be.stored.get(B)?.throughSeq ?? -1) >= 2;
    }, 'uploaded');
    // Learned on the main thread a moment ago, not yet sent to the worker: masked all the same.
    known.adopt([V1]);
    looks = 0;
    let keep = path.join(tmpDir(), 'one');
    assert.deepEqual(maybeA(await words(await s.build({ keep }), keep, 'alpha', V1.toLowerCase(), V2.toLowerCase(), 'bravo'), V2.toLowerCase()), { [V1.toLowerCase()]: [], bravo: [2] });
    await settled(V1);
    keep = path.join(tmpDir(), 'one again');
    assert.deepEqual(await words(await s.build({ keep }), keep, 'alpha', V1.toLowerCase(), V2.toLowerCase(), 'bravo'), { alpha: [1], [V1.toLowerCase()]: [], [V2.toLowerCase()]: [1], bravo: [2] });
    // Learned after the last slice, and B made private then: that build is thrown away, and the next one has neither.
    atEnd = () => {
      atEnd = undefined;
      known.adopt([V1, V2]);
      privateNow = new Set([B]);
    };
    looks = 0;
    keep = path.join(tmpDir(), 'two');
    assert.deepEqual(maybeA(await words(await s.build({ keep }), keep, 'alpha', V2.toLowerCase(), 'bravo')), { [V2.toLowerCase()]: [], bravo: [] });
    await settled(V1, V2);
    keep = path.join(tmpDir(), 'two again');
    assert.deepEqual(await words(await s.build({ keep }), keep, 'alpha', V2.toLowerCase(), 'bravo'), { alpha: [1], [V2.toLowerCase()]: [], bravo: [] });
    // One at a time.
    ta.add(user('charlie'), turnEnd);
    await s.range(A, { fromSeq: 4 });
    await until(async () => {
      await s.uploadNow();
      return (be.stored.get(A)?.throughSeq ?? -1) >= 5;
    }, 'uploaded again');
    const both = await Promise.allSettled([s.build(), s.build()]);
    assert.deepEqual(both.map((x) => x.status).sort(), ['fulfilled', 'rejected']);
    assert.match(String((both.find((x) => x.status === 'rejected') as PromiseRejectedResult).reason), /a build is already running/);
    // The numbers call failing between the snapshot and the run (a new thread has none yet): nothing is left pending.
    const C = '33333333-cccc-4000-8000-000000000003';
    new Thread(threadsDir, C).add(user('delta'), turnEnd);
    recs.set(C, meta(C));
    await s.range(C, { fromSeq: 1 });
    await until(async () => {
      await s.uploadNow();
      return (be.stored.get(C)?.throughSeq ?? -1) >= 1;
    }, 'the new one uploaded');
    failNums = true;
    await assert.rejects(s.build(), /offline/);
    failNums = false;
    const after = await s.build();
    assert.ok('periods' in after, JSON.stringify(after));
  } finally {
    await s.close();
  }
});

test('a value learned while the index worker boots reaches it: the upload and a build mask it', async () => {
  const home = tmpDir();
  const threadsDir = path.join(home, 'threads');
  const V = 'Vq4hN6wP3xK8tM2rL9zB';
  new Thread(threadsDir, A).add(user(`alpha ${V} words`), agent('noted'), turnEnd);
  const known = new KnownValues({ env: {}, folders: false });
  const recs = new Map<string, IndexedThread>([[A, meta(A)]]);
  const be = new FakeBackend();
  const api: ArchiveTextBackend = { ...be.api, runnerId: 'laptop000001', nums: async (ids) => ids.map((threadId) => ({ threadId, num: 1 })) };
  const s = new ArchiveSearch({
    home,
    log: nullLogger,
    on: () => true,
    known,
    scrub: (t) => t,
    threads: () => [...recs.values()],
    thread: (id) => recs.get(id),
    isPrivate: () => false,
    ids: () => [A],
    text: { backend: () => api, sha256: (x) => crypto.createHash('sha256').update(x).digest('hex') },
    limits: { tickMs: 3_600_000 },
  });
  // The index worker made, not ready yet: a value learned and sent then (the 5 s timer, a search).
  const inner = s as unknown as { index: { start: (first: unknown[], init: unknown) => Promise<void> }; sendValues: () => void };
  const start = inner.index.start.bind(inner.index);
  let booted = 0;
  inner.index.start = (first, init) => {
    const p = start(first, init);
    if (!booted++) {
      known.adopt([V]);
      inner.sendValues();
    }
    return p;
  };
  try {
    s.start();
    await until(async () => {
      await s.uploadNow();
      return (be.stored.get(A)?.throughSeq ?? -1) >= 2;
    }, 'uploaded');
    assert.equal(booted, 1);
    const sent = be.texts(A).get(1)!;
    assert.ok(sent.includes('alpha') && !sent.includes(V), 'the upload masks it');
    const keep = path.join(tmpDir(), 'kept');
    const r = await s.build({ keep });
    assert.ok('periods' in r, JSON.stringify(r));
    const p = r.periods.find((x) => !x.empty)!;
    const seg = await SegmentReader.open(partsReader(async (part, start, end) => new Uint8Array(fs.readFileSync(path.join(keep, `${p.t0}.${part}`)).subarray(start, end))));
    assert.deepEqual([...((await seg.lookup('alpha'))?.hi ?? [])], [1]);
    assert.equal(await seg.lookup(V.toLowerCase()), undefined, 'the build masks it');
    // A --keep folder others can open: refused before anything is built (POSIX modes only).
    if (process.platform !== 'win32') {
      const loose = path.join(tmpDir(), 'loose');
      fs.mkdirSync(loose);
      fs.chmodSync(loose, 0o755);
      await assert.rejects(s.build({ keep: loose }), /opened by others/);
      assert.deepEqual(fs.readdirSync(loose), []);
    }
  } finally {
    await s.close();
  }
});

// A thread made private while the index worker is down (its exclude goes
// nowhere), or while it starts and the start fails (its exclude held, then
// dropped): the next worker records it before it answers anything.
for (const when of ['down', 'a start that fails'] as const) {
  test(`a thread made private while the index worker is ${when} is out of it once it starts: its rows, a build at once, and Convex`, async () => {
    const home = tmpDir();
    const threadsDir = path.join(home, 'threads');
    new Thread(threadsDir, A).add(user('alpha words'), turnEnd);
    new Thread(threadsDir, B).add(user('bravo words'), turnEnd);
    const known = new KnownValues({ env: {}, folders: false });
    const recs = new Map<string, IndexedThread>([[A, meta(A)], [B, meta(B)]]);
    const be = new FakeBackend();
    const api: ArchiveTextBackend = { ...be.api, runnerId: 'laptop000001', nums: async (ids) => ids.map((threadId) => ({ threadId, num: threadId === A ? 1 : 2 })) };
    const privateNow = new Set<string>();
    const s = new ArchiveSearch({
      home,
      log: nullLogger,
      on: () => true,
      known,
      scrub: (t) => t,
      threads: () => [...recs.values()],
      thread: (id) => recs.get(id),
      isPrivate: (id) => privateNow.has(id),
      ids: () => [...recs.keys()],
      text: { backend: () => api, sha256: (x) => crypto.createHash('sha256').update(x).digest('hex') },
      limits: { tickMs: 3_600_000 },
    });
    type Side = { ready: boolean; start: (first: unknown[], init: unknown) => Promise<unknown>; stop: (why: string) => Promise<void>; call: <T>(ask: unknown, ms: number) => Promise<T> };
    const inner = s as unknown as { index: Side; exclude: (id: string) => void; ensure: () => Promise<void> };
    try {
      s.start();
      await until(async () => {
        await s.uploadNow();
        return (be.stored.get(A)?.throughSeq ?? -1) >= 1 && (be.stored.get(B)?.throughSeq ?? -1) >= 1;
      }, 'uploaded');
      await inner.index.stop('a test');
      const start = inner.index.start.bind(inner.index);
      let starts = 0;
      let built: Promise<BuildResult> | undefined;
      const keep = path.join(tmpDir(), 'kept');
      inner.index.start = (first, init) => {
        const p = start(first, init);
        if (starts++ === 0 && when === 'a start that fails') {
          privateNow.add(B);
          inner.exclude(B);
          void inner.index.stop('stopped while it started');
          return p;
        }
        // A build the moment it's ready, before anything else the start does.
        return p.then((r) => ((built = s.build({ keep })), r));
      };
      if (when === 'down') {
        privateNow.add(B);
        inner.exclude(B);
      }
      await until(async () => {
        await inner.ensure();
        return inner.index.ready;
      }, 'started again');
      assert.equal(starts, when === 'down' ? 1 : 2);
      const r = await built!;
      assert.ok('periods' in r, JSON.stringify(r));
      const p = r.periods.find((x) => !x.empty)!;
      const seg = await SegmentReader.open(partsReader(async (part, start, end) => new Uint8Array(fs.readFileSync(path.join(keep, `${p.t0}.${part}`)).subarray(start, end))));
      assert.deepEqual([...((await seg.lookup('bravo'))?.hi ?? [])], [], 'the build holds nothing of it');
      assert.deepEqual([...((await seg.lookup('alpha'))?.hi ?? [])], [1]);
      const st = await inner.index.call<{ threads: { id: string }[]; excluded: string[] }>({ kind: 'uploadState' }, 30_000);
      assert.ok(st.excluded.includes(B), "in the worker's excluded table");
      assert.ok(!st.threads.some((t) => t.id === B), 'its rows gone');
      await until(async () => {
        await s.uploadNow();
        return !be.stored.has(B) && be.texts(B).size === 0;
      }, 'its text dropped from Convex');
      assert.ok(be.stored.has(A));
    } finally {
      await s.close();
    }
  });
}

// ---- A4 part 1: what A3's last review left

test('exclude is all or nothing: one that fails half way leaves the thread as it was, so the retry still knows Convex may hold it; once recorded, again writes nothing', () => {
  const { index, threadsDir } = setup();
  new Thread(threadsDir, A).add(user('one'), user('two'));
  index.catchUp(A);
  const inner = index as unknown as { write: (sql: string, ...p: unknown[]) => unknown };
  const write = inner.write.bind(index);
  let failOnce = true;
  let writes = 0;
  inner.write = (sql, ...p) => {
    writes++;
    if (failOnce && sql.startsWith('INSERT OR IGNORE INTO excluded')) {
      failOnce = false;
      throw new Error('disk full');
    }
    return write(sql, ...p);
  };
  assert.throws(() => index.exclude(A), /disk full/);
  assert.ok(index.ids().includes(A), 'its rows still there');
  index.exclude(A);
  assert.ok(!index.ids().includes(A));
  assert.deepEqual(index.unclearedIds(), [A], 'Convex may hold it');
  writes = 0;
  index.exclude(A);
  assert.equal(writes, 0, 'recorded already, nothing left: nothing written');
});

// The runner side with a worker of its own (archive-worker.ts, as it is,
// and `patch` run in it first), for a test that makes it fail.
function patchedWorker(patch: string): URL {
  const dir = tmpDir();
  const src = new URL('../../src/', import.meta.url).href;
  const file = path.join(dir, 'worker.mjs');
  fs.writeFileSync(file, `import fs from 'node:fs';\nimport { ArchiveIndex } from '${src}archive-index.ts';\n${patch}\nawait import('${src}archive-worker.ts');\n`);
  return new URL(`file://${file}`);
}

function sideWith(home: string, recs: Map<string, IndexedThread>, be: FakeBackend, privateNow: Set<string>, extra: Partial<ConstructorParameters<typeof ArchiveSearch>[0]> = {}) {
  const known = extra.known ?? new KnownValues({ env: {}, folders: false });
  const api: ArchiveTextBackend = { ...be.api, runnerId: 'laptop000001', nums: async (ids) => ids.map((threadId) => ({ threadId, num: threadId === A ? 1 : 2 })) };
  const s = new ArchiveSearch({
    home,
    log: extra.log ?? nullLogger,
    on: () => true,
    known,
    scrub: (t) => t,
    // As main.ts's: a thread in a private folder isn't listed.
    threads: () => [...recs.values()].filter((t) => !privateNow.has(t.id)),
    thread: (id) => recs.get(id),
    isPrivate: (id) => privateNow.has(id),
    ids: () => [...recs.keys()],
    text: { backend: () => api, sha256: (x) => crypto.createHash('sha256').update(x).digest('hex') },
    limits: { tickMs: 3_600_000, ...extra.limits },
    ...(extra.script ? { script: extra.script } : {}),
    ...(extra.kept ? { kept: extra.kept } : {}),
  });
  type Side = { ready: boolean; valuesKey: string; worker?: unknown; send: (ask: { kind: string }, ms: number) => Promise<unknown>; stop: (why: string) => Promise<void>; call: <T>(ask: unknown, ms: number) => Promise<T> };
  const inner = s as unknown as { index: Side; query: Side; exclude: (id: string) => void; ensure: () => Promise<void>; sendValues: () => void; notify: ArchiveSearch['notify']; flush: () => Promise<void> };
  return { s, inner, known };
}

test("an exclude a ready index worker couldn't record ends that worker: the next one records it before anything reads the thread", async () => {
  const home = tmpDir();
  const threadsDir = path.join(home, 'threads');
  new Thread(threadsDir, A).add(user('alpha words'), turnEnd);
  new Thread(threadsDir, B).add(user('bravo words'), turnEnd);
  const recs = new Map<string, IndexedThread>([[A, meta(A)], [B, meta(B)]]);
  const be = new FakeBackend();
  const privateNow = new Set<string>();
  const marker = path.join(tmpDir(), 'fail-next-exclude');
  const script = patchedWorker(`const exclude = ArchiveIndex.prototype.exclude;
ArchiveIndex.prototype.exclude = function (id) {
  if (fs.existsSync(${JSON.stringify(marker)})) {
    fs.rmSync(${JSON.stringify(marker)});
    throw new Error('database or disk is full');
  }
  return exclude.call(this, id);
};`);
  const { s, inner } = sideWith(home, recs, be, privateNow, { script });
  try {
    s.start();
    await until(async () => {
      await s.uploadNow();
      return (be.stored.get(B)?.throughSeq ?? -1) >= 1;
    }, 'uploaded');
    const first = inner.index.worker;
    fs.writeFileSync(marker, '');
    privateNow.add(B);
    inner.exclude(B);
    await until(async () => {
      await inner.ensure();
      if (!inner.index.ready || inner.index.worker === first) return false;
      const st = await inner.index.call<{ threads: { id: string }[]; excluded: string[] }>({ kind: 'uploadState' }, 30_000);
      return st.excluded.includes(B) && !st.threads.some((t) => t.id === B);
    }, 'recorded by a new worker');
    assert.ok(!fs.existsSync(marker), 'the failing exclude ran');
  } finally {
    await s.close();
  }
});

test('many threads made private while the index worker was down are taken out a part per call as it starts, and it is ready only once all are', async () => {
  const home = tmpDir();
  const threadsDir = path.join(home, 'threads');
  const C = '33333333-cccc-4000-8000-000000000003';
  for (const id of [A, B, C]) new Thread(threadsDir, id).add(user(`words of ${id.slice(0, 4)}`), turnEnd);
  const recs = new Map<string, IndexedThread>([[A, meta(A)], [B, meta(B)], [C, meta(C)]]);
  const be = new FakeBackend();
  const privateNow = new Set<string>();
  const { s, inner } = sideWith(home, recs, be, privateNow, { limits: { excludeMs: 0 } });
  try {
    s.start();
    await until(async () => {
      await s.uploadNow();
      return [A, B, C].every((id) => (be.stored.get(id)?.throughSeq ?? -1) >= 1);
    }, 'uploaded');
    await inner.index.stop('a test');
    for (const id of [A, B, C]) {
      privateNow.add(id);
      inner.exclude(id);
    }
    const send = inner.index.send.bind(inner.index);
    const asked: string[] = [];
    inner.index.send = (ask, ms) => {
      asked.push(ask.kind);
      // Never ready while one is still to take out.
      if (ask.kind === 'initMore') assert.equal(inner.index.ready, false);
      return send(ask, ms);
    };
    await until(async () => {
      await inner.ensure();
      return inner.index.ready;
    }, 'started again');
    assert.deepEqual(asked.filter((k) => k === 'init' || k === 'initMore'), ['init', 'initMore', 'initMore'], 'one a call (a limit of 0)');
    const st = await inner.index.call<{ threads: { id: string }[]; excluded: string[] }>({ kind: 'uploadState' }, 30_000);
    assert.deepEqual([...st.excluded].sort(), [A, B, C].sort());
    assert.deepEqual(st.threads, []);
  } finally {
    await s.close();
  }
});

test("each worker's values key is its own: a send while the index worker is down changes only the query side's, and the index gets the values once it starts", async () => {
  const home = tmpDir();
  const threadsDir = path.join(home, 'threads');
  const V = 'Vq5mK2wR8xP3tN7zL4bH';
  new Thread(threadsDir, A).add(user(`alpha ${V}`), turnEnd);
  const recs = new Map<string, IndexedThread>([[A, meta(A)]]);
  const be = new FakeBackend();
  const { s, inner, known } = sideWith(home, recs, be, new Set());
  try {
    s.start();
    await until(() => inner.index.ready && inner.query.ready, 'up');
    const before = inner.index.valuesKey;
    await inner.index.stop('a test');
    known.adopt([V]);
    inner.sendValues();
    assert.notEqual(inner.query.valuesKey, before, "the query side's moved on");
    assert.equal(inner.index.valuesKey, '', "the index side's names nothing it wasn't sent");
    await until(async () => {
      await inner.ensure();
      return inner.index.ready;
    }, 'started again');
    assert.equal(inner.index.valuesKey, inner.query.valuesKey);
    await until(async () => {
      await s.uploadNow();
      return (be.stored.get(A)?.throughSeq ?? -1) >= 1;
    }, 'uploaded');
    assert.ok(!be.texts(A).get(1)!.includes(V), 'masked');
  } finally {
    await s.close();
  }
});

test("a withhold the main thread has heard of but not yet sent on (FLUSH_MS) is in before a build's last check: that build is thrown away", async () => {
  const home = tmpDir();
  const threadsDir = path.join(home, 'threads');
  const a = new Thread(threadsDir, A);
  a.add(user('alpha words'), call('p1', 'apply_patch', { patch: 'add moosevalue' }), turnEnd);
  new Thread(threadsDir, B).add(user('bravo words'), turnEnd);
  const recs = new Map<string, IndexedThread>([[A, meta(A)], [B, meta(B)]]);
  const be = new FakeBackend();
  const { s, inner, known } = sideWith(home, recs, be, new Set());
  try {
    s.start();
    await until(async () => {
      await s.uploadNow();
      return (be.stored.get(A)?.throughSeq ?? -1) >= 3 && (be.stored.get(B)?.throughSeq ?? -1) >= 1;
    }, 'uploaded');
    // Heard after the last slice, as the end's values settle: the patch was of a secret file.
    let armed = true;
    const settled = known.settled.bind(known);
    let ends = 0;
    known.settled = async (ms) => {
      if (inner.index.ready && armed && ++ends === 2) {
        armed = false;
        a.add(diff('p1', '/repo/.env', 'SECRET=moosevalue'), result('p1', 'patched'));
        for (const seq of [4, 5]) inner.notify({ method: 'thread.event', params: { threadId: A, event: { seq, type: seq === 4 ? 'edit.diff' : 'tool.result' } } });
      }
      return settled(ms);
    };
    const keep = path.join(tmpDir(), 'kept');
    const r = await s.build({ keep });
    assert.ok(!armed, 'heard at the end');
    assert.ok('periods' in r, JSON.stringify(r));
    const p = r.periods.find((x) => !x.empty)!;
    const seg = await SegmentReader.open(partsReader(async (part, start, end) => new Uint8Array(fs.readFileSync(path.join(keep, `${p.t0}.${part}`)).subarray(start, end))));
    assert.deepEqual([...((await seg.lookup('moosevalue'))?.hi ?? [])], [], 'withheld by the end');
    assert.deepEqual([...((await seg.lookup('bravo'))?.hi ?? [])], [2]);
  } finally {
    await s.close();
  }
});

// ---- A4 part 2: a build fit to run unattended

test("the workers' young generation is held to a few MiB, and nothing else is: what lives is never cut short", async () => {
  const home = tmpDir();
  const { s, inner } = sideWith(home, new Map(), new FakeBackend(), new Set());
  try {
    s.start();
    await until(() => Boolean(inner.index.ready && inner.query.ready), 'both workers up');
    const plain = new Worker('setInterval(() => {}, 1000)', { eval: true });
    await new Promise((r) => plain.once('online', r));
    const plainOld = plain.resourceLimits!.maxOldGenerationSizeMb!;
    await plain.terminate();
    for (const side of [inner.index, inner.query]) {
      const limits = (side.worker as { resourceLimits: { maxYoungGenerationSizeMb: number; maxOldGenerationSizeMb: number } }).resourceLimits;
      assert.ok(limits.maxYoungGenerationSizeMb <= 12, `young ${limits.maxYoungGenerationSizeMb} MiB`);
      assert.equal(limits.maxOldGenerationSizeMb, plainOld, "the old generation is V8's own, as a worker with no limits has it");
    }
  } finally {
    await s.close();
  }
});

test('tb archive build: each period is its own build, its slices in calls that each answer in time; what changes under one period costs only that period; the total line', async () => {
  const home = tmpDir();
  const threadsDir = path.join(home, 'threads');
  new Thread(threadsDir, A).add({ ...user('october words'), ts: '2026-10-15T12:00:00Z' }, { ...turnEnd, ts: '2026-10-15T12:01:00Z' });
  new Thread(threadsDir, B).add(user('december words'), turnEnd);
  const recs = new Map<string, IndexedThread>([[A, meta(A)], [B, meta(B)]]);
  const be = new FakeBackend();
  const privateNow = new Set<string>();
  const { s, inner, known } = sideWith(home, recs, be, privateNow, { limits: { buildAnswerMs: 0, buildSliceMs: 0 } });
  try {
    s.start();
    await until(async () => {
      await s.uploadNow();
      return (be.stored.get(A)?.throughSeq ?? -1) >= 2 && (be.stored.get(B)?.throughSeq ?? -1) >= 2;
    }, 'uploaded');
    const kinds: string[] = [];
    const call = inner.index.call.bind(inner.index);
    inner.index.call = (ask, ms) => (kinds.push((ask as { kind: string }).kind), call(ask, ms));
    // B made private as the second period ends (each try looks twice): that period is built again, the first kept.
    const settled = known.settled.bind(known);
    let looks = 0;
    known.settled = async (ms) => {
      if (kinds.includes('buildPlan') && ++looks === 4) privateNow.add(B);
      return settled(ms);
    };
    const keep = path.join(tmpDir(), 'kept');
    const r = await s.build({ keep });
    assert.ok('periods' in r && r.total, JSON.stringify(r));
    const count = (k: string) => kinds.filter((x) => x === k).length;
    assert.equal(count('buildPlan'), 1);
    assert.equal(count('buildStart'), 3, 'one a period, and the second again');
    assert.equal(count('buildEnd'), 3);
    assert.ok(count('buildMore') >= 3, `${count('buildMore')} calls that went on`);
    assert.deepEqual(
      r.periods.map((p) => [Boolean(p.empty), p.threads]),
      [
        [false, 1],
        [true, 0],
      ],
    );
    assert.deepEqual({ ...r.total, ms: 0, heapPeak: 0 }, { built: 1, empty: 1, retried: 1, aborted: 0, ms: 0, heapPeak: 0 });
    assert.ok(r.total.heapPeak > 1 << 20 && r.total.ms > 0);
    assert.match(formatBuild(r), /^total: 1 built, 1 empty, 0 not built, 1 built again, \d+\.\d s, the index worker's heap and buffers at most \d+\.\d\d MiB$/m);
  } finally {
    await s.close();
  }
});

// ---- A4 round 2: the rule's (d), nothing pending for a thread when its period's build ends

// A worker whose reads of A fail, once or always, or stall, and whose reads
// of any thread are slow and get nowhere, while a file in `dir` says so;
// `more` run in it too.
function readsWorker(dir: string, more = ''): URL {
  return patchedWorker(`const M = ${JSON.stringify(dir)};
${more}
const catchUp = ArchiveIndex.prototype.catchUp;
ArchiveIndex.prototype.catchUp = function (id, cuts, maxMs, ...rest) {
  if (id === ${JSON.stringify(A)}) {
    if (fs.existsSync(M + '/throw')) throw new Error('a read that failed');
    if (fs.existsSync(M + '/throw-once')) {
      fs.rmSync(M + '/throw-once');
      throw new Error('a read that failed once');
    }
    if (fs.existsSync(M + '/stall')) return { done: false, events: 0 };
  }
  if (fs.existsSync(M + '/busy-' + id)) {
    const end = Date.now() + 40;
    while (Date.now() < end);
    return { done: false, events: 0 };
  }
  if (id === ${JSON.stringify(A)} && fs.existsSync(M + '/log')) fs.appendFileSync(M + '/log', JSON.stringify(cuts) + '\\n');
  return catchUp.call(this, id, cuts, maxMs, ...rest);
};`);
}

// A with a patch that turns out to be of a secret file (its word
// moosevalue, withheld once the index reads that), B plain; both uploaded.
async function twoUploaded(extra: Partial<ConstructorParameters<typeof ArchiveSearch>[0]> = {}, more = '') {
  const home = tmpDir();
  const threadsDir = path.join(home, 'threads');
  const a = new Thread(threadsDir, A);
  a.add(user('alpha words'), call('p1', 'apply_patch', { patch: 'add moosevalue' }), turnEnd);
  const b = new Thread(threadsDir, B);
  b.add(user('bravo words'), turnEnd);
  const recs = new Map<string, IndexedThread>([[A, meta(A)], [B, meta(B)]]);
  const be = new FakeBackend();
  const marks = tmpDir();
  const privateNow = new Set<string>();
  const { s, inner, known } = sideWith(home, recs, be, privateNow, { script: readsWorker(marks, more), ...extra });
  s.start();
  await until(async () => {
    await s.uploadNow();
    return (be.stored.get(A)?.throughSeq ?? -1) >= 3 && (be.stored.get(B)?.throughSeq ?? -1) >= 2;
  }, 'uploaded');
  const kinds: string[] = [];
  // `before`: run once, just before the next call of its kind goes (awaited).
  const before = new Map<string, () => unknown>();
  const callWorker = inner.index.call.bind(inner.index);
  inner.index.call = (ask, ms) => {
    const kind = (ask as { kind: string }).kind;
    kinds.push(kind);
    const f = before.get(kind);
    if (!f) return callWorker(ask, ms);
    before.delete(kind);
    return Promise.resolve(f()).then(() => callWorker(ask, ms));
  };
  return {
    s,
    before,
    inner,
    known,
    a,
    b,
    recs,
    home,
    privateNow,
    kinds,
    keep: path.join(tmpDir(), 'kept'),
    mark: (name: string) => fs.writeFileSync(path.join(marks, name), ''),
    // How often A's reads (once `log` is marked) changed the cuts it's read
    // with, each a redo of what they reach in Convex.
    cutChanges: () => {
      const seen = fs.readFileSync(path.join(marks, 'log'), 'utf8').split('\n').filter(Boolean);
      return seen.filter((x, i) => x !== (i ? seen[i - 1] : '[]')).length;
    },
    unmark: (name: string) => fs.rmSync(path.join(marks, name), { force: true }),
    // The patch's file was .env: heard as events, as the runner streams them.
    withholdA: (o: { notify?: boolean } = {}) => {
      const to = a.add(diff('p1', '/repo/.env', 'SECRET=moosevalue'), result('p1', 'patched'));
      if (o.notify !== false) for (const seq of [to - 1, to]) inner.notify({ method: 'thread.event', params: { threadId: A, event: { seq, type: seq === to - 1 ? 'edit.diff' : 'tool.result' } } });
    },
  };
}

// Where a word is in a build's kept segment of the period holding December's events.
async function wordIn(keep: string, r: BuildResult, word: string): Promise<number[]> {
  assert.ok('periods' in r, JSON.stringify(r));
  const p = r.periods.find((x) => !x.empty && x.t0 <= T0 + 60_000 && (x.t1 === null || T0 < x.t1));
  assert.ok(p, `a December period built: ${JSON.stringify(r)}`);
  const seg = await SegmentReader.open(partsReader(async (part, start, end) => new Uint8Array(fs.readFileSync(path.join(keep, `${p.t0}.${part}`)).subarray(start, end))));
  return [...((await seg.lookup(word))?.hi ?? [])];
}

test("(d) a withhold for a thread whose reads are failing is pending at the build's end: it's left out, never built from the rows the read never changed", async () => {
  const c = await twoUploaded();
  try {
    c.mark('throw');
    c.withholdA();
    await until(() => (c.s.status()?.failed ?? 0) >= 1, 'A failed');
    const r = await c.s.build({ keep: c.keep });
    assert.deepEqual(await wordIn(c.keep, r, 'moosevalue'), []);
    assert.deepEqual(await wordIn(c.keep, r, 'bravo'), [2]);
  } finally {
    await c.s.close();
  }
});

test('(d) a withhold written while the index worker was down, its thread in the backfill after the restart: left out', async () => {
  const c = await twoUploaded();
  try {
    c.mark('stall');
    await c.inner.index.stop('a test');
    c.withholdA({ notify: false });
    await until(async () => {
      await c.inner.ensure();
      return c.inner.index.ready;
    }, 'started again');
    const r = await c.s.build({ keep: c.keep });
    assert.deepEqual(await wordIn(c.keep, r, 'moosevalue'), []);
    assert.deepEqual(await wordIn(c.keep, r, 'bravo'), [2]);
  } finally {
    await c.s.close();
  }
});

test('(d) a period whose end aborts three times is given up, and the others still build', async () => {
  const home = tmpDir();
  const threadsDir = path.join(home, 'threads');
  new Thread(threadsDir, A).add(user('alpha words'), turnEnd);
  new Thread(threadsDir, B).add({ ...user('october words'), ts: '2026-10-15T12:00:00Z' }, { ...turnEnd, ts: '2026-10-15T12:01:00Z' });
  const recs = new Map<string, IndexedThread>([[A, meta(A)], [B, meta(B)]]);
  const be = new FakeBackend();
  const { s, inner, known } = sideWith(home, recs, be, new Set());
  try {
    s.start();
    await until(async () => {
      await s.uploadNow();
      return (be.stored.get(A)?.throughSeq ?? -1) >= 2 && (be.stored.get(B)?.throughSeq ?? -1) >= 2;
    }, 'uploaded');
    // A value learned at every end of December's period: each try changed under it.
    let period = 0;
    let last = '';
    const callWorker = inner.index.call.bind(inner.index);
    inner.index.call = (ask, ms) => {
      const x = ask as { kind: string; t0?: number };
      if (x.kind === 'buildStart') period = x.t0!;
      last = x.kind;
      return callWorker(ask, ms);
    };
    const settled = known.settled.bind(known);
    let learned = 0;
    known.settled = async (ms) => {
      if (period > T0 - 31 * 86_400_000 && last === 'buildSettle') {
        known.add(`Lq${++learned}x7wP2mK9vR4tN8zB${learned}`);
        last = 'learned';
      }
      return settled(ms);
    };
    const r = await s.build();
    assert.ok('periods' in r, JSON.stringify(r));
    assert.deepEqual(r.periods.map((p) => new Date(p.t0).toISOString().slice(0, 7)), ['2026-10']);
    assert.equal(r.gaveUp?.length, 1);
    assert.match(formatBuild(r), /not built, the secret values, the private threads or what Convex holds changed during the build \(changed under it three times, or tried eight/);
    assert.equal(r.total!.retried, 2);
    assert.equal(learned, 3);
    assert.equal(buildExit(r), 0, 'October was built');
  } finally {
    await s.close();
  }
});

// Every row the local index holds of a thread, as text (after close).
function localTexts(home: string): string[] {
  const db = new DatabaseSync(path.join(home, 'archive-search', 'index.db'), { readOnly: true });
  try {
    return (db.prepare('SELECT z FROM rows WHERE z IS NOT NULL').all() as { z: Uint8Array }[]).map((r) => new TextDecoder().decode(inflateRaw(r.z)));
  } finally {
    db.close();
  }
}

// What the local index holds, as a build's end must leave it: its rows, and each thread's row.
function indexState(home: string): string {
  const db = new DatabaseSync(path.join(home, 'archive-search', 'index.db'), { readOnly: true });
  try {
    const rows = db.prepare('SELECT count(*) AS n FROM rows').get() as { n: number };
    const threads = db.prepare('SELECT id, n, seq, offset, cuts, size, mtime, ino, redo, again, cov, sent FROM threads ORDER BY id').all();
    return JSON.stringify({ rows: rows.n, threads });
  } finally {
    db.close();
  }
}

// A change to a thread's row, made from outside (what a slice of ordinary work would leave).
function poke(home: string, sql: string, ...args: (string | number)[]): void {
  const db = new DatabaseSync(path.join(home, 'archive-search', 'index.db'));
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    db.prepare(sql).run(...args);
  } finally {
    db.close();
  }
}

// A was left out of the period's build and the period built: B's text in its segment, none of A's.
async function leftOutA(c: Awaited<ReturnType<typeof twoUploaded>>, r: BuildResult): Promise<void> {
  assert.ok('periods' in r && !r.gaveUp && r.total!.retried >= 1, JSON.stringify(r));
  assert.deepEqual(await wordIn(c.keep, r, 'alpha'), [], "none of A's");
  assert.deepEqual(await wordIn(c.keep, r, 'bravo'), [2], "B's");
}

// Heard (a thread.event said), with nothing new in the file: only the main thread knows.
function heardA(c: Awaited<ReturnType<typeof twoUploaded>>): void {
  c.inner.notify({ method: 'thread.event', params: { threadId: A, event: { seq: 3, type: 'assistant.text' } } });
}

// ---- the end checks, it doesn't read (the rule's (d)): each clause of the clean test, a thread
// left out by it alone, and the period built without it.

test('(d) unsure, dirty: heard after the end\'s flush, not yet posted', async () => {
  const c = await twoUploaded();
  try {
    c.before.set('buildSettle', () => heardA(c));
    await leftOutA(c, await c.s.build({ keep: c.keep }));
  } finally {
    await c.s.close();
  }
});

test("(d) unsure, held: its folder unread when the end's flush took it", async () => {
  const c = await twoUploaded();
  try {
    const folderRead = c.known.folderRead.bind(c.known);
    c.before.set('buildSettle', async () => {
      c.known.folderRead = (cwd) => (cwd === '/tmp/held' ? false : folderRead(cwd));
      c.recs.set(A, { ...meta(A), cwd: '/tmp/held' });
      heardA(c);
      await c.inner.flush();
      assert.ok((c.inner as unknown as { held: Set<string> }).held.has(A), 'held');
    });
    await leftOutA(c, await c.s.build({ keep: c.keep }));
  } finally {
    await c.s.close();
  }
});

test('(d) unsure, taken: a flush under way has it and hasn\'t posted it as the end goes', async () => {
  const c = await twoUploaded();
  try {
    let gate = false;
    const settled = c.known.settled.bind(c.known);
    c.known.settled = async (ms) => {
      if (gate) {
        // The flush's wait on the folders, till the end's gone.
        gate = false;
        await until(() => c.kinds.includes('buildEnd'), 'the end sent');
      }
      return settled(ms);
    };
    c.before.set('buildSettle', () => {
      heardA(c);
      gate = true;
      void c.inner.flush();
      assert.ok((c.inner as unknown as { taken: Set<string> }).taken.has(A), 'taken');
    });
    await leftOutA(c, await c.s.build({ keep: c.keep }));
  } finally {
    await c.s.close();
  }
});

for (const how of ['made private in the sweep after its own check', 'moved away, its drop not sent yet'] as const) {
  test(`(d) unlisted: ${how}`, async () => {
    const c = await twoUploaded();
    try {
      let armed = false;
      c.before.set('buildSettle', () => (armed = true));
      c.privateNow.has = (id) => {
        // The end's sweep, at B, after A's check said it wasn't private: A goes now, no exclude or drop sent.
        if (armed && id === B) {
          armed = false;
          c.recs.delete(A);
        }
        return false;
      };
      if (how === 'made private in the sweep after its own check') {
        // Its folder private: all() leaves it out; the next sweep excludes it.
        const has = c.privateNow.has;
        c.privateNow.has = (id) => has(id) || (id === A && !c.recs.has(A));
      }
      await leftOutA(c, await c.s.build({ keep: c.keep }));
    } finally {
      await c.s.close();
    }
  });
}

test('(d) in a queue, live: still being read when the wait to end ran out (answered {settled: false}, and the end goes on)', async () => {
  const c = await twoUploaded({ limits: { buildSettleMs: 300 } });
  const side = c.inner.index as unknown as { post: (ask: unknown) => void };
  const answers: unknown[] = [];
  const callWorker = c.inner.index.call.bind(c.inner.index);
  c.inner.index.call = <T,>(ask: unknown, ms: number): Promise<T> => {
    const p = callWorker<T>(ask, ms);
    return (ask as { kind: string }).kind === 'buildSettle' ? p.then((v) => (answers.push(v), v)) : p;
  };
  try {
    c.before.set('buildSettle', () => {
      c.mark('stall');
      side.post({ kind: 'update', threads: [{ id: A, cuts: [] }] });
    });
    // Let go at the retry (a live thread that never gets on would hold up its slices).
    c.before.set('buildEnd', () => c.before.set('buildStart', () => c.unmark('stall')));
    const r = await c.s.build({ keep: c.keep });
    await leftOutA(c, r);
    assert.deepEqual(answers[0], { settled: false });
    assert.ok(c.kinds.filter((k) => k === 'buildEnd').length >= 2, 'the end went on, then the try again');
  } finally {
    c.unmark('stall');
    await c.s.close();
  }
});

test('(d) in a queue, failed: its read threw since the snapshot', async () => {
  const c = await twoUploaded();
  const side = c.inner.index as unknown as { post: (ask: unknown) => void };
  try {
    c.before.set('buildSettle', () => {
      c.mark('throw-once');
      side.post({ kind: 'update', threads: [{ id: A, cuts: [] }] });
    });
    await leftOutA(c, await c.s.build({ keep: c.keep }));
  } finally {
    await c.s.close();
  }
});

test('(d) in a queue, the backfill: and the wait to end doesn\'t wait for it', async () => {
  const c = await twoUploaded();
  const side = c.inner.index as unknown as { post: (ask: unknown) => void };
  try {
    let t0 = 0;
    c.before.set('buildSettle', () => {
      c.mark('stall');
      // Reconcile's list, with cuts for A the index hasn't read it with: in the backfill, and stuck there.
      side.post({ kind: 'threads', threads: [{ id: A, cuts: [{ from: 2, to: 2 }] }, { id: B, cuts: [] }] });
      t0 = Date.now();
    });
    const r = await c.s.build({ keep: c.keep });
    assert.ok(Date.now() - t0 < 5000, `${Date.now() - t0} ms: not the 10 s wait`);
    await leftOutA(c, r);
  } finally {
    c.unmark('stall');
    await c.s.close();
  }
});

test('(d) in a queue, urgent: read_thread asking for it as the wait to end ran out', async () => {
  const c = await twoUploaded({ limits: { buildSettleMs: 300 } });
  let asked: Promise<unknown> | undefined;
  try {
    c.before.set('buildSettle', () => {
      c.mark('stall');
      asked = c.inner.index.call({ kind: 'catchUp', threadId: A, cuts: [], maxMs: 2000 }, 10_000);
    });
    c.before.set('buildEnd', () => c.before.set('buildStart', () => c.unmark('stall')));
    await leftOutA(c, await c.s.build({ keep: c.keep }));
  } finally {
    c.unmark('stall');
    await asked;
    await c.s.close();
  }
});

for (const how of ['a withheldSeqs cut', 'a rewind', 'read_thread having read it with newer cuts than the list (the reverse)'] as const) {
  test(`(d) read with other cuts than the list: ${how}, made after the end's flush`, async () => {
    const c = await twoUploaded();
    try {
      c.before.set('buildSettle', async () => {
        if (how === 'a withheldSeqs cut') c.recs.set(A, { ...meta(A), withheldSeqs: [2] });
        else if (how === 'a rewind') c.recs.set(A, { ...meta(A), rewinds: [{ from: 2, to: 3 }] });
        // Read with cuts the runner's list doesn't have (as an urgent read with newer ones would leave it).
        else await c.inner.index.call({ kind: 'catchUp', threadId: A, cuts: [{ from: 2, to: 2 }], maxMs: 3000 }, 10_000);
      });
      await leftOutA(c, await c.s.build({ keep: c.keep }));
    } finally {
      await c.s.close();
    }
  });
}

test('(d) part read', async () => {
  const c = await twoUploaded();
  try {
    c.before.set('buildSettle', () => poke(c.home, 'UPDATE threads SET size = -1 WHERE id = ?', A));
    await leftOutA(c, await c.s.build({ keep: c.keep }));
  } finally {
    await c.s.close();
  }
});

for (const col of ['redo', 'again'] as const) {
  test(`(d) owing Convex a ${col}, set during the build`, async () => {
    const c = await twoUploaded();
    try {
      c.before.set('buildSettle', () => poke(c.home, `UPDATE threads SET ${col} = 1 WHERE id = ?`, A));
      await leftOutA(c, await c.s.build({ keep: c.keep }));
    } finally {
      await c.s.close();
    }
  });
}

for (const how of ['gone', 'a retract written, not heard (edit.diff of a secret file)', 'a "Moved from" note written, not heard', 'longer, its mtime as read', 'replaced (a new inode), its size and mtime as read', 'touched (a new mtime)'] as const) {
  test(`(d) its file not as read: ${how}`, async () => {
    const c = await twoUploaded();
    try {
      c.before.set('buildSettle', () => {
        const was = fs.statSync(c.a.file);
        if (how === 'gone') fs.renameSync(c.a.file, `${c.a.file}.away`);
        else if (how === 'a retract written, not heard (edit.diff of a secret file)') c.withholdA({ notify: false });
        else if (how === 'a "Moved from" note written, not heard') c.a.add({ type: 'system.note', text: 'Moved from Laptop to Mini, in /x.' });
        else if (how === 'longer, its mtime as read') {
          c.a.add(agent('more alpha'));
          poke(c.home, 'UPDATE threads SET mtime = ? WHERE id = ?', fs.statSync(c.a.file).mtimeMs, A);
        } else if (how === 'replaced (a new inode), its size and mtime as read') {
          replaceFile(c.a.file, fs.readFileSync(c.a.file));
          assert.equal(fs.statSync(c.a.file).size, was.size);
          poke(c.home, 'UPDATE threads SET mtime = ? WHERE id = ?', fs.statSync(c.a.file).mtimeMs, A);
        } else fs.utimesSync(c.a.file, new Date(), new Date(Date.now() + 5000));
      });
      await leftOutA(c, await c.s.build({ keep: c.keep }));
    } finally {
      if (fs.existsSync(`${c.a.file}.away`)) fs.renameSync(`${c.a.file}.away`, c.a.file);
      await c.s.close();
    }
  });
}

test("(d) a withhold heard after the end's flush (unsure and its file grown) isn't built; nor is a \"Moved from\" note", async () => {
  for (const what of ['withhold', 'note'] as const) {
    const c = await twoUploaded();
    try {
      c.before.set('buildSettle', () => {
        if (what === 'withhold') c.withholdA();
        else {
          const seq = c.a.add({ type: 'system.note', text: 'Moved from Laptop to Mini, in /x.' });
          c.inner.notify({ method: 'thread.event', params: { threadId: A, event: { seq, type: 'system.note' } } });
        }
      });
      await leftOutA(c, await c.s.build({ keep: c.keep }));
    } finally {
      await c.s.close();
    }
  }
});

test("(d) a cut on a thread reconcile held, released into dirty after the end's flush: left out", async () => {
  const c = await twoUploaded();
  try {
    type Inner = { reconcile: () => Promise<void>; held: Set<string>; mark: (id: string) => void };
    const x = c.inner as unknown as Inner;
    const folderRead = c.known.folderRead.bind(c.known);
    let unread = false;
    c.known.folderRead = (cwd) => (unread && cwd === '/tmp/repo-a' ? false : folderRead(cwd));
    c.before.set('buildRun', async () => {
      // The patch's call held back while A's folder can't be read, and the 10 minutes' reconcile then.
      unread = true;
      c.recs.set(A, { ...meta(A), cwd: '/tmp/repo-a', withheldSeqs: [2] });
      await x.reconcile();
      assert.ok(x.held.has(A), 'held');
      unread = false;
    });
    c.before.set('buildSettle', () => {
      // The minute's tick, after the end's flush: held ones back to dirty.
      for (const id of x.held) x.mark(id);
      x.held.clear();
    });
    await leftOutA(c, await c.s.build({ keep: c.keep }));
  } finally {
    await c.s.close();
  }
});

test("(d) a thread written to all through the build is left out, the period built; once quiet a later build has it", async () => {
  const c = await twoUploaded({ limits: { buildAnswerMs: 0, buildSliceMs: 0 } });
  const stream = () => {
    const seq = c.a.add(agent('more streamed words'));
    c.inner.notify({ method: 'thread.event', params: { threadId: A, event: { seq, type: 'assistant.text' } } });
  };
  const busy = setInterval(stream, 3);
  try {
    const r = await c.s.build({ keep: c.keep });
    assert.ok('periods' in r && !r.gaveUp, JSON.stringify(r));
    assert.deepEqual(await wordIn(c.keep, r, 'alpha'), []);
    assert.deepEqual(await wordIn(c.keep, r, 'bravo'), [2]);
    clearInterval(busy);
    // Quiet, read and uploaded: the next build has it.
    await until(async () => {
      await c.inner.flush();
      await c.s.uploadNow();
      return (await c.inner.index.call<{ pending: number }>({ kind: 'status' }, 10_000)).pending === 0;
    }, 'caught up');
    const keep2 = path.join(tmpDir(), 'kept2');
    const r2 = await c.s.build({ keep: keep2 });
    assert.deepEqual(await wordIn(keep2, r2, 'alpha'), [1]);
  } finally {
    clearInterval(busy);
    await c.s.close();
  }
});

test('(d) a try that leaves out threads not left out before is run again without counting, up to eight; then given up', async () => {
  const home = tmpDir();
  const threadsDir = path.join(home, 'threads');
  const ids = Array.from({ length: 10 }, (_, i) => `${String(i).padStart(8, '0')}-cccc-4000-8000-00000000000${i}`.slice(0, 36));
  const recs = new Map<string, IndexedThread>();
  for (const id of ids) {
    new Thread(threadsDir, id).add(user(`words of ${id.slice(0, 8)}`), turnEnd);
    recs.set(id, meta(id));
  }
  const be = new FakeBackend();
  const { s, inner } = sideWith(home, recs, be, new Set());
  const api = (s as unknown as { deps: { text: { backend: () => ArchiveTextBackend } } }).deps.text.backend();
  api.nums = async (asked) => asked.map((threadId) => ({ threadId, num: ids.indexOf(threadId) + 1 }));
  try {
    s.start();
    await until(async () => {
      await s.uploadNow();
      return ids.every((id) => (be.stored.get(id)?.throughSeq ?? -1) >= 2);
    }, 'uploaded');
    // At each end, one more of them heard of and not yet posted.
    let next = 0;
    const callWorker = inner.index.call.bind(inner.index);
    inner.index.call = (ask, ms) => {
      if ((ask as { kind: string }).kind === 'buildSettle') inner.notify({ method: 'thread.event', params: { threadId: ids[next++]!, event: { seq: 2, type: 'assistant.text' } } });
      return callWorker(ask, ms);
    };
    const r = await s.build();
    assert.ok('periods' in r, JSON.stringify(r));
    assert.equal(r.gaveUp?.length, 1, JSON.stringify(r));
    assert.equal(next, 8);
    assert.equal(r.total!.retried, 7);
  } finally {
    await s.close();
  }
});

test('(d) the wait to end: answered as soon as its live threads are read, which the period then has', async () => {
  const c = await twoUploaded();
  const side = c.inner.index as unknown as { post: (ask: unknown) => void };
  try {
    let t0 = 0;
    c.before.set('buildSettle', () => {
      // More of A, its update posted, its read held a moment.
      c.mark('stall');
      c.a.add(agent('more alpha'));
      side.post({ kind: 'update', threads: [{ id: A, cuts: [] }] });
      t0 = Date.now();
      void until(() => c.kinds.includes('buildSettle'), 'asked').then(() => c.unmark('stall'));
    });
    const r = await c.s.build({ keep: c.keep });
    assert.ok(Date.now() - t0 < 5000, `${Date.now() - t0} ms`);
    assert.ok('periods' in r && r.total!.retried === 0, JSON.stringify(r));
    assert.deepEqual(await wordIn(c.keep, r, 'alpha'), [1], 'read, so built');
  } finally {
    c.unmark('stall');
    await c.s.close();
  }
});

test('(d) the wait to end: a buildCancel answers it, and the period is tried again', async () => {
  const c = await twoUploaded();
  const side = c.inner.index as unknown as { post: (ask: unknown) => void };
  try {
    let t0 = 0;
    c.before.set('buildSettle', () => {
      c.mark('stall');
      side.post({ kind: 'update', threads: [{ id: A, cuts: [] }] });
      t0 = Date.now();
      // Cancelled while it waits, then A's read lets go.
      void until(() => c.kinds.includes('buildSettle'), 'asked')
        .then(() => c.inner.index.call({ kind: 'buildCancel' }, 10_000))
        .then(() => c.unmark('stall'));
    });
    const r = await c.s.build({ keep: c.keep });
    assert.ok(Date.now() - t0 < 5000, `${Date.now() - t0} ms: not the 10 s wait`);
    assert.ok('periods' in r && r.total!.retried >= 1, JSON.stringify(r));
  } finally {
    c.unmark('stall');
    await c.s.close();
  }
});

for (const what of ['an exclude', 'a drop', 'a value learned', "Convex saying it holds less of a thread"] as const) {
  test(`(d) ${what} arriving between the wait to end and the end aborts the period, which is built again without it`, async () => {
    const c = await twoUploaded();
    const side = c.inner.index as unknown as { post: (ask: unknown) => void };
    try {
      c.before.set('buildSettle', () => {
        if (what === 'an exclude') side.post({ kind: 'exclude', threadId: A });
        else if (what === 'a drop') side.post({ kind: 'drop', threadId: A });
        else if (what === "Convex saying it holds less of a thread") side.post({ kind: 'confirm', marks: [{ id: A, through: 1, rev: 99, holes: [] }] });
      });
      if (what === 'a value learned') {
        const settled = c.known.settled.bind(c.known);
        let armed = true;
        c.known.settled = async (ms) => {
          if (armed && c.kinds.includes('buildSettle')) {
            armed = false;
            c.known.add('Lq7x7wP2mK9vR4tN8zB1');
          }
          return settled(ms);
        };
      }
      const r = await c.s.build({ keep: c.keep });
      assert.ok('periods' in r && r.total!.retried === 1, JSON.stringify(r));
      assert.deepEqual(await wordIn(c.keep, r, 'bravo'), [2]);
      if (what === 'an exclude' || what === 'a drop') assert.deepEqual(await wordIn(c.keep, r, 'alpha'), []);
    } finally {
      await c.s.close();
    }
  });
}

for (const how of ['aborts', 'finishes'] as const) {
  test(`(d) a build's end that ${how} changes nothing in the index`, async () => {
    const c = await twoUploaded();
    try {
      let at = '';
      c.before.set('buildEnd', () => {
        at = indexState(c.home);
      });
      if (how === 'aborts') c.before.set('buildSettle', () => c.withholdA({ notify: false }));
      const callWorker = c.inner.index.call.bind(c.inner.index);
      let after = '';
      c.inner.index.call = <T,>(ask: unknown, ms: number): Promise<T> => {
        const p = callWorker<T>(ask, ms);
        return (ask as { kind: string }).kind === 'buildEnd' && !after ? p.then((v) => ((after = indexState(c.home)), v)) : p;
      };
      await c.s.build({ keep: c.keep });
      assert.ok(at && after);
      assert.equal(after, at);
    } finally {
      await c.s.close();
    }
  });
}

test("(d) the end reads nothing: an event with a value no one knows yet, written after the end's flush, isn't in the local index", async () => {
  const c = await twoUploaded();
  const V = 'Vq8mK3wR7xP2tN9zL5bH';
  try {
    c.before.set('buildSettle', () => c.a.add(user(`the token is ${V}`)));
    await leftOutA(c, await c.s.build({ keep: c.keep }));
  } finally {
    await c.s.close();
  }
  assert.ok(!localTexts(c.home).some((t) => t.includes(V)));
});

test("(d) a flush that throws at the build's end puts back what it took and fails that try, which is run again", async () => {
  const c = await twoUploaded();
  try {
    let armed = true;
    c.before.set('buildRun', () => {
      armed = false;
      c.withholdA();
      const get = c.recs.get.bind(c.recs);
      c.recs.get = (id) => {
        c.recs.get = get;
        throw new Error(`no record for ${id.slice(0, 4)}`);
      };
    });
    // What it took, put back: A's update goes to the worker after all.
    const posted: string[] = [];
    const side = c.inner.index as unknown as { post: (ask: { kind: string; threads?: { id: string }[] }) => void };
    const post = side.post.bind(side);
    side.post = (ask) => {
      if (!armed && ask.kind === 'update') posted.push(...(ask.threads ?? []).map((t) => t.id));
      post(ask);
    };
    const r = await c.s.build({ keep: c.keep });
    assert.ok('total' in r && r.total!.retried >= 1, JSON.stringify(r));
    assert.ok(posted.includes(A), 'sent after the throw');
    assert.deepEqual(await wordIn(c.keep, r, 'moosevalue'), []);
    assert.deepEqual(await wordIn(c.keep, r, 'bravo'), [2]);
  } finally {
    await c.s.close();
  }
});

test("(d) a thread read_thread is catching up when a period starts is left out", async () => {
  const c = await twoUploaded();
  try {
    // At the start: A's read is under way (stalled) as the snapshot's taken.
    c.mark('stall');
    const asked = c.inner.index.call({ kind: 'catchUp', threadId: A, cuts: [], maxMs: 3000 }, 10_000);
    const watch = setInterval(() => c.kinds.includes('buildStart') && c.unmark('stall'), 10);
    const r = await c.s.build({ keep: c.keep });
    clearInterval(watch);
    await asked;
    assert.deepEqual(await wordIn(c.keep, r, 'alpha'), [], 'left out');
    assert.deepEqual(await wordIn(c.keep, r, 'bravo'), [2]);
  } finally {
    await c.s.close();
  }
});

test("a flush that keeps throwing is tried again less and less often, and said once; one that gets through puts the pace back", async () => {
  const warns: string[] = [];
  const c = await twoUploaded({ log: { ...nullLogger, warn: (m: string) => void warns.push(m) } });
  try {
    const tries: number[] = [];
    const x = c.s as unknown as { flushIds: (ids: string[]) => Promise<void>; flushFails: number };
    const flushIds = x.flushIds.bind(c.s);
    x.flushIds = async () => {
      tries.push(Date.now());
      throw new Error('database or disk is full');
    };
    const seq = c.b.add(agent('more words'));
    c.inner.notify({ method: 'thread.event', params: { threadId: B, event: { seq, type: 'assistant.text' } } });
    await until(() => tries.length >= 2, 'tried twice');
    assert.ok(tries[1]! - tries[0]! >= 3500, `${tries[1]! - tries[0]!} ms apart`);
    assert.equal(warns.filter((w) => w.includes('sending what changed failed')).length, 1);
    // Mended, and a flush asked for (a build's) gets through: the backoff's timer goes, the next event goes in the usual 2 s.
    x.flushIds = flushIds;
    await c.inner.flush();
    assert.equal(x.flushFails, 0);
    const posted: number[] = [];
    const side = c.inner.index as unknown as { post: (ask: { kind: string }) => void };
    const post = side.post.bind(side);
    side.post = (ask) => {
      if (ask.kind === 'update') posted.push(Date.now());
      post(ask);
    };
    const t0 = Date.now();
    const seq2 = c.b.add(agent('still more words'));
    c.inner.notify({ method: 'thread.event', params: { threadId: B, event: { seq: seq2, type: 'assistant.text' } } });
    await until(() => posted.length >= 1, 'posted');
    assert.ok(posted[0]! - t0 < 3500, `${posted[0]! - t0} ms`);
  } finally {
    await c.s.close();
  }
});

test("a build call waiting behind a long catch-up is told it's going on, and its worker isn't ended as stuck", async () => {
  // A call's limit well over a busy turn (40 ms), even on a loaded machine, and the catch-up longer than three of them.
  const callMs = 1500;
  const c = await twoUploaded({ limits: { buildAnswerMs: 0, buildCallMs: callMs } });
  try {
    const worker = c.inner.index.worker;
    c.mark(`busy-${B}`);
    const seq = c.b.add(agent('more words'));
    c.inner.notify({ method: 'thread.event', params: { threadId: B, event: { seq, type: 'assistant.text' } } });
    const t0 = Date.now();
    void until(() => Date.now() - t0 > 3 * callMs && c.kinds.filter((k) => k === 'buildMore').length >= 2, 'busy past three call limits').then(() => c.unmark(`busy-${B}`));
    const r = await c.s.build({ keep: c.keep });
    assert.ok('periods' in r, JSON.stringify(r));
    assert.equal(c.inner.index.worker, worker, 'the same worker');
    assert.ok(c.kinds.filter((k) => k === 'buildMore').length >= 2);
  } finally {
    await c.s.close();
  }
});

test("a period laid out before a UTC midnight is skipped as stale after it, never built as the period that now holds its start", async () => {
  const home = tmpDir();
  const threadsDir = path.join(home, 'threads');
  new Thread(threadsDir, A).add({ ...user('october words'), ts: '2026-10-15T12:00:00Z' }, { ...turnEnd, ts: '2026-10-15T12:01:00Z' });
  new Thread(threadsDir, B).add(user('december words'), turnEnd);
  const recs = new Map<string, IndexedThread>([[A, meta(A)], [B, meta(B)]]);
  const be = new FakeBackend();
  const clock = path.join(tmpDir(), 'shift');
  fs.writeFileSync(clock, '0');
  // The worker's clock, `shift` ms off the real one.
  const script = patchedWorker(`const now = Date.now;
Date.now = () => now() + Number(fs.readFileSync(${JSON.stringify(clock)}, 'utf8'));`);
  const { s, inner } = sideWith(home, recs, be, new Set(), { script });
  try {
    s.start();
    await until(async () => {
      await s.uploadNow();
      return (be.stored.get(A)?.throughSeq ?? -1) >= 2 && (be.stored.get(B)?.throughSeq ?? -1) >= 2;
    }, 'uploaded');
    // Laid out at 23:59:58 on 7 December (the open block 1-7, today the 7th), each built after midnight.
    fs.writeFileSync(clock, String(Date.parse('2026-12-07T23:59:58Z') - Date.now()));
    const kinds: string[] = [];
    const callWorker = inner.index.call.bind(inner.index);
    inner.index.call = (ask, ms) => {
      const kind = (ask as { kind: string }).kind;
      if (kind === 'buildStart' && !kinds.includes('buildStart')) fs.writeFileSync(clock, String(Date.parse('2026-12-08T00:00:30Z') - Date.now()));
      kinds.push(kind);
      return callWorker(ask, ms);
    };
    const r = await s.build();
    assert.ok('periods' in r, JSON.stringify(r));
    assert.deepEqual(
      r.periods.map((p) => new Date(p.t0).toISOString().slice(0, 10)),
      ['2026-10-01'],
    );
    assert.deepEqual(r.gaveUp?.map((g) => [new Date(g.t0).toISOString().slice(0, 10), new Date(g.t1!).toISOString().slice(0, 10), g.stale]), [['2026-12-01', '2026-12-07', true]]);
    assert.equal(kinds.filter((k) => k === 'buildStart').length, 2, 'a stale period is not tried again');
    assert.match(formatBuild(r), /2026-12-01\.\.2026-12-07: not built, laid out differently now/);
    fs.writeFileSync(clock, '0');
  } finally {
    await s.close();
  }
});

test('--keep: a later period failing says which periods\' files are there', async () => {
  const home = tmpDir();
  const threadsDir = path.join(home, 'threads');
  new Thread(threadsDir, A).add({ ...user('october words'), ts: '2026-10-15T12:00:00Z' }, { ...turnEnd, ts: '2026-10-15T12:01:00Z' });
  new Thread(threadsDir, B).add(user('december words'), turnEnd);
  const recs = new Map<string, IndexedThread>([[A, meta(A)], [B, meta(B)]]);
  const be = new FakeBackend();
  const { s } = sideWith(home, recs, be, new Set());
  try {
    s.start();
    await until(async () => {
      await s.uploadNow();
      return (be.stored.get(A)?.throughSeq ?? -1) >= 2 && (be.stored.get(B)?.throughSeq ?? -1) >= 2;
    }, 'uploaded');
    const keep = path.join(tmpDir(), 'kept');
    fs.mkdirSync(keep, { mode: 0o700 });
    fs.writeFileSync(path.join(keep, `${periodOf(plan(Date.now()), T0 + 60_000).t0}.0`), 'in the way');
    const r = await s.build({ keep });
    assert.ok('failed' in r, JSON.stringify(r));
    assert.match(r.failed, /none of this period's were kept \(after 1 period built; the files of 2026-10-01\.\.2026-11-01 are in /);
    assert.equal(buildExit(r), 1);
  } finally {
    await s.close();
  }
});

test("--keep: a later period throwing still says which periods' files are there", async () => {
  const home = tmpDir();
  const threadsDir = path.join(home, 'threads');
  new Thread(threadsDir, A).add({ ...user('october words'), ts: '2026-10-15T12:00:00Z' }, { ...turnEnd, ts: '2026-10-15T12:01:00Z' });
  new Thread(threadsDir, B).add(user('december words'), turnEnd);
  const recs = new Map<string, IndexedThread>([[A, meta(A)], [B, meta(B)]]);
  const be = new FakeBackend();
  const { s } = sideWith(home, recs, be, new Set());
  try {
    s.start();
    await until(async () => {
      await s.uploadNow();
      return (be.stored.get(A)?.throughSeq ?? -1) >= 2 && (be.stored.get(B)?.throughSeq ?? -1) >= 2;
    }, 'uploaded');
    const api = (s as unknown as { deps: { text: { backend: () => ArchiveTextBackend } } }).deps.text.backend();
    const nums = api.nums!;
    let calls = 0;
    api.nums = async (ids) => {
      if (++calls === 2) throw new Error('Convex is unreachable');
      return nums(ids);
    };
    const keep = path.join(tmpDir(), 'kept');
    await assert.rejects(s.build({ keep }), /Convex is unreachable \(the files of 2026-10-01\.\.2026-11-01 are in /);
  } finally {
    await s.close();
  }
});

test("an exclude that fails at every start: tb status says the index can't start and why, and the log says it once", async () => {
  const home = tmpDir();
  const threadsDir = path.join(home, 'threads');
  new Thread(threadsDir, A).add(user('alpha words'), turnEnd);
  const recs = new Map<string, IndexedThread>([[A, meta(A)]]);
  const privateNow = new Set<string>();
  const marker = path.join(tmpDir(), 'fail-excludes');
  const script = patchedWorker(`const exclude = ArchiveIndex.prototype.exclude;
ArchiveIndex.prototype.exclude = function (id) {
  if (fs.existsSync(${JSON.stringify(marker)})) throw new Error('database or disk is full');
  return exclude.call(this, id);
};`);
  const warns: string[] = [];
  const log = { ...nullLogger, warn: (msg: string, ctx?: Record<string, unknown>) => void warns.push(`${msg} ${JSON.stringify(ctx ?? {})}`) };
  const { s, inner } = sideWith(home, recs, new FakeBackend(), privateNow, { script, log });
  try {
    s.start();
    await until(() => inner.index.ready, 'up');
    fs.writeFileSync(marker, '');
    privateNow.add(A);
    inner.exclude(A);
    // Two starts that failed the same way, at least.
    let fails = 0;
    await until(async () => {
      await inner.ensure();
      const st = s.status();
      if (st?.state === 'down' && /taking a private thread out of the index failed: database or disk is full/.test(st.error ?? '')) fails++;
      return fails >= 2 && (inner.index as unknown as { failures: number }).failures >= 3;
    }, 'down, saying why');
    assert.match(formatArchiveSearch(s.status()!), /the index is down \(taking a private thread out of the index failed: database or disk is full\)/);
    assert.equal(warns.filter((w) => w.startsWith('thread index did not start')).length, 1, warns.join('\n'));
  } finally {
    fs.rmSync(marker, { force: true });
    await s.close();
  }
});

// The end of a build: the private sweep, then the look at the folders
// that's due waited for, and the values sent with the end, in that order.
for (const what of ['a thread made private while the values settle', 'a look at the folders due at the end, finding a new value'] as const) {
  test(`tb archive build's end: ${what} is seen, and the build is thrown away and run again`, async () => {
    const home = tmpDir();
    const threadsDir = path.join(home, 'threads');
    const V3 = 'Vq3kP7wM2xR9tL4nB8zJ';
    new Thread(threadsDir, A).add(user(`alpha ${V3}`), turnEnd);
    new Thread(threadsDir, B).add(user('bravo words'), turnEnd);
    const known = new KnownValues({ env: {}, folders: false });
    const recs = new Map<string, IndexedThread>([[A, meta(A)], [B, meta(B)]]);
    const be = new FakeBackend();
    // Set once the snapshot is taken (the numbers are asked for right after it).
    let armed = false;
    let ends = 0;
    const privateNow = new Set<string>();
    const api: ArchiveTextBackend = { ...be.api, runnerId: 'laptop000001', nums: async (ids) => ((armed = true), ids.map((threadId) => ({ threadId, num: threadId === A ? 1 : 2 }))) };
    let looking: Promise<void> | undefined;
    const realSettled = known.settled.bind(known);
    known.settled = async (ms) => {
      if (armed && what === 'a thread made private while the values settle') {
        armed = false;
        ends++;
        privateNow.add(B);
      }
      await looking;
      return realSettled(ms);
    };
    known.refreshIfDue = () => {
      if (!armed || what !== 'a look at the folders due at the end, finding a new value') return;
      armed = false;
      ends++;
      looking = new Promise<void>((r) => setTimeout(r, 50)).then(() => known.adopt([V3]));
    };
    const s = new ArchiveSearch({
      home,
      log: nullLogger,
      on: () => true,
      known,
      scrub: (t) => t,
      threads: () => [...recs.values()].filter((t) => !privateNow.has(t.id)),
      thread: (id) => recs.get(id),
      isPrivate: (id) => privateNow.has(id),
      ids: () => [...recs.keys()],
      text: { backend: () => api, sha256: (x) => crypto.createHash('sha256').update(x).digest('hex') },
      limits: { tickMs: 3_600_000 },
    });
    try {
      s.start();
      await until(async () => {
        await s.uploadNow();
        return (be.stored.get(A)?.throughSeq ?? -1) >= 2 && (be.stored.get(B)?.throughSeq ?? -1) >= 2;
      }, 'uploaded');
      const keep = path.join(tmpDir(), 'kept');
      const r = await s.build({ keep });
      assert.equal(ends, 1);
      assert.ok('periods' in r, JSON.stringify(r));
      const p = r.periods.find((x) => !x.empty)!;
      const seg = await SegmentReader.open(partsReader(async (part, start, end) => new Uint8Array(fs.readFileSync(path.join(keep, `${p.t0}.${part}`)).subarray(start, end))));
      const hi = async (w: string) => [...((await seg.lookup(w))?.hi ?? [])];
      if (what === 'a thread made private while the values settle') assert.deepEqual(await hi('bravo'), [], 'private by the end');
      else assert.deepEqual(await hi(V3.toLowerCase()), [], 'learned by the end');
      // A value learned that Convex's copy of A holds: A waits for the upload's redo.
      if (what === 'a thread made private while the values settle') assert.deepEqual(await hi('alpha'), [1]);
    } finally {
      await s.close();
    }
  });
}

// ---- the stage 2 review's findings (docs/archive-search-plan.md, stage 2)

const LATE = 'Hq3vN8xT2pK7wZ5mR9bY';

test('a value learned after the text was indexed is masked on the way up, never sent as it was kept', async () => {
  const { index, threadsDir, known } = setup();
  new Thread(threadsDir, A).add(user(`the password is ${LATE} ok`), agent('noted'));
  index.catchUp(A);
  known.adopt([LATE]);
  const be = new FakeBackend();
  await uploader({ index, backend: () => be.api }).run();
  const text = be.texts(A).get(1)!;
  assert.ok(!text.includes(LATE), text);
  assert.match(text, /the password is \[REDACTED\] ok/);
});

test('a value learned after the text went up is looked for in what was sent, and that thread dropped and sent again masked', async () => {
  const { index, threadsDir, known } = setup();
  new Thread(threadsDir, A).add(user('nothing here'), user(`the password is ${LATE} ok`), agent('noted'));
  new Thread(threadsDir, B).add(user('another thread'));
  index.catchUp(A);
  index.catchUp(B);
  const be = new FakeBackend();
  const u = uploader({ index, backend: () => be.api });
  await u.run();
  assert.ok(be.texts(A).get(2)!.includes(LATE), 'went up before it was known');
  learn(index, known, [LATE]);
  assert.ok(scanAll(index, known) > 0);
  assert.equal(index.scanNext(), undefined, 'looked at, and remembered');
  assert.equal(stateOf(index, A)!.redo, 2, 'from the event that has it');
  assert.equal(stateOf(index, B)!.redo, undefined);
  await u.run();
  assert.ok(be.calls.includes('dropText 2'));
  assert.ok(![...be.texts(A).values()].join().includes(LATE));
  assert.equal(be.texts(A).get(1), 'nothing here');
  // A slice at a time: where it stopped, it goes on.
  const NEXT = 'Xr5tB2nM8kQ4wP7zL3vJ';
  const t = new Thread(threadsDir, '44444444-dddd-4000-8000-000000000004');
  for (let i = 0; i < 50; i++) t.add(user(`event ${i}`));
  t.add(user(`and ${NEXT}`));
  index.catchUp(t.id);
  index.noteSent(t.id, 51);
  learn(index, known, [LATE, NEXT]);
  const slices = scanAll(index, known, 0);
  assert.ok(slices > 10, `${slices} slices`);
  assert.equal(stateOf(index, t.id)!.redo, 51);
});

test('a drop goes on until the backend says there is no more, a page at a time, before the redo is forgotten', async () => {
  const { index, threadsDir } = setup();
  const t = new Thread(threadsDir, A);
  for (let i = 0; i < 260; i++) t.add(user(`event ${i}`));
  index.catchUp(A);
  const be = new FakeBackend();
  // 260 files already up, one an event (another look's doing).
  for (let seq = 0; seq <= 260; seq++) {
    be.rows.push({ threadId: A, fromSeq: seq, toSeq: seq, part: 0, storageId: `pre${seq}`, sha256: 'x' });
    be.files.set(`pre${seq}`, packFiles({ rules: SCRUB_RULES_VERSION, threadId: A, fromSeq: seq, toSeq: seq }, [], 1 << 20)[0]!);
  }
  be.stored.set(A, { threadId: A, throughSeq: 260, rules: SCRUB_RULES_VERSION });
  t.add({ type: 'thread.rewound', fromSeq: 5, toSeq: 6 });
  index.catchUp(A);
  assert.equal(stateOf(index, A)!.redo, 5);
  const u = uploader({ index, backend: () => be.api });
  await u.run();
  assert.equal(be.calls.filter((c) => c === 'dropText 5').length, 2, 'two pages');
  assert.equal(be.rows.filter((r) => r.storageId.startsWith('pre') && r.toSeq >= 5).length, 0, 'none of what was there from the rewind on');
  assert.equal(stateOf(index, A)!.redo, undefined);
  // And a private one: every page of it.
  index.exclude(A);
  await uploader({ index, backend: () => be.api, excluded: () => [A], mine: () => new Set([A]) }).run();
  assert.equal(be.rows.filter((r) => r.threadId === A).length, 0);
  assert.equal(be.stored.get(A), undefined);
});

test('the cached marks never skip a drop: a private thread, or a redo, whose files came after the marks were read', async () => {
  const { index, threadsDir } = setup();
  const ta = new Thread(threadsDir, A);
  ta.add(user('mine'), user('more'));
  index.catchUp(A);
  const be = new FakeBackend();
  let excluded: string[] = [];
  const u = uploader({ index, backend: () => be.api, excluded: () => excluded, mine: () => new Set([A, B]) });
  await u.run();
  // B moved here with its files (rehomeRows), its folder private here: the cached marks don't have it.
  be.rows.push({ threadId: B, fromSeq: 0, toSeq: 3, part: 0, storageId: 'b0', sha256: 'x' });
  be.stored.set(B, { threadId: B, throughSeq: 3 });
  excluded = [B];
  await u.run();
  assert.equal(be.rows.filter((r) => r.threadId === B).length, 0);
  assert.equal(be.stored.get(B), undefined);
  // A redo whose mark the cache lost (read again since): the drop is asked anyway.
  const v = uploader({ index, backend: () => be.api });
  await v.run();
  be.rows.push({ threadId: A, fromSeq: 3, toSeq: 9, part: 0, storageId: 'a9', sha256: 'x' });
  be.stored.set(A, { threadId: A, throughSeq: 9, rules: SCRUB_RULES_VERSION });
  ta.add({ type: 'thread.rewound', fromSeq: 1, toSeq: 1 });
  index.catchUp(A);
  await v.run();
  assert.equal(be.rows.some((r) => r.storageId === 'a9'), false);
});

test('a thread found private as it is about to go is never uploaded, whatever the sweep has done', async () => {
  const { index, threadsDir } = setup();
  new Thread(threadsDir, A).add(user('private words'));
  index.catchUp(A);
  const be = new FakeBackend();
  await uploader({ index, backend: () => be.api, isPrivate: () => true }).run();
  assert.deepEqual(be.calls, []);
  assert.equal(be.rows.length, 0);
});

test('a runner key not allowed yet waits, plainly, with nothing tried; refused at the URL, the same', async () => {
  const { index, threadsDir } = setup();
  new Thread(threadsDir, A).add(user('hello'));
  index.catchUp(A);
  const be = new FakeBackend();
  be.allowed = false;
  const clock = { t: T0 };
  const u = uploader({ index, backend: () => be.api, clock });
  await u.run();
  assert.equal(u.status().state, 'notAllowed');
  assert.equal(u.status().error, undefined);
  assert.equal(be.calls.filter((c) => c === 'uploadUrl').length, 0);
  assert.match(formatArchiveUpload(u.status()), /hasn't allowed this runner/);
  // Allowed: on after its pause.
  be.allowed = true;
  clock.t += 16 * 60_000;
  await u.run();
  assert.equal(be.stored.get(A)!.throughSeq, 1);
  // With no usage in the marks (an older answer), the URL's refusal pauses it the same way.
  const be2 = new FakeBackend();
  be2.allowed = false;
  const api = { ...be2.api, marks: async () => ({ marks: [] }) };
  const w = uploader({ index, backend: () => api });
  await w.run();
  assert.equal(w.status().state, 'notAllowed');
  assert.equal(be2.calls.filter((c) => c === 'uploadUrl').length, 1);
});

test("one very big event is cut to what one event may take, said in the header, every file under the size; one thread's refusal leaves the rest going", async () => {
  const { index, threadsDir } = setup();
  const t = new Thread(threadsDir, A);
  // About 4 MB that won't compress much, in pieces of about a megabyte.
  const blob = Array.from({ length: 4 }, () => crypto.randomBytes(768 * 1024).toString('base64')).join('\n');
  fs.writeFileSync(path.join(threadsDir, A, 'blobs', 'big.txt'), blob);
  t.add(call('r', 'Bash', { command: 'cat big' }), result('r', blob.slice(0, 100), { truncated: true, blobPath: '/x/big.txt' }), turnEnd);
  while (!index.catchUp(A).done);
  const limits = { maxFile: 1536 * 1024, maxEvent: 2 * 1024 * 1024 };
  const be = new FakeBackend();
  await uploader({ index, backend: () => be.api, limits }).run();
  const files = be.rows.filter((r) => r.threadId === A).map((r) => be.files.get(r.storageId)!);
  assert.ok(files.length >= 2, `${files.length} files`);
  for (const f of files) assert.ok(f.length <= limits.maxFile, `a file of ${f.length}`);
  const headers = files.map((f) => readHeader(f)).map((h) => ('header' in h ? h.header : undefined));
  assert.ok(headers.every((h) => h?.cut?.includes(2)), 'the header says seq 2 was cut');
  assert.match(be.texts(A).get(2)!, /more than the archive takes of one event/);
  // B's refused by the route for good; A, older, still goes.
  const { index: index2, threadsDir: dir2 } = setup();
  new Thread(dir2, A).add(user('older'));
  index2.catchUp(A);
  const b = new Thread(dir2, B);
  b.seq = 5;
  b.add(user('newer, refused'));
  index2.catchUp(B);
  const be2 = new FakeBackend();
  be2.refuseUpload = (bytes) => new TextDecoder().decode(bytes).includes(B);
  const u = uploader({ index: index2, backend: () => be2.api });
  await u.run();
  assert.equal(be2.stored.get(A)!.throughSeq, 1);
  assert.equal(u.status().state, 'up');
  assert.equal(u.status().skipped, 1);
  assert.match(formatArchiveUpload(u.status()), /1 left for an hour/);
});

test('a thread moved here says its gap on purpose, and a rewind across the move-in note leaves a hole said, not sealed', async () => {
  const { index, threadsDir } = setup();
  const t = new Thread(threadsDir, A);
  t.add(user('on the other runner'), agent('its words'), { type: 'system.note', text: 'Moved from Laptop to Mini, in /x.' }, user('here now'));
  index.catchUp(A);
  const be = new FakeBackend();
  // The other runner's file, 0 to 2, carried over by the move.
  be.rows.push({ threadId: A, fromSeq: 0, toSeq: 2, part: 0, storageId: 'theirs', sha256: 'x' });
  be.stored.set(A, { threadId: A, throughSeq: 2, rules: SCRUB_RULES_VERSION });
  const u = uploader({ index, backend: () => be.api });
  await u.run();
  assert.ok(be.calls.includes('addText 3'), be.calls.join());
  // Rewound across the note: the other runner's file goes (it holds the rewound text), and the hole is said.
  t.add({ type: 'thread.rewound', fromSeq: 1, toSeq: 1 }, user('after the rewind'));
  index.catchUp(A);
  await u.run();
  assert.equal(be.rows.some((r) => r.storageId === 'theirs'), false);
  assert.ok(be.calls.includes('addText 3 gap'), be.calls.join());
  assert.deepEqual(be.stored.get(A)!.holes, [{ from: 0, to: 2 }]);
  assert.deepEqual([...be.texts(A).keys()], [3, 4, 6]);
});

// ---- the stage 2 review, round 2 (docs/archive-search-plan.md, stage 2)

test('every drop due goes before anything is sent: at the cap a redo still goes, look after look, and so does a private thread', async () => {
  const { index, threadsDir } = setup();
  const a = new Thread(threadsDir, A);
  a.add(user('a one'), user('a two'));
  const b = new Thread(threadsDir, B);
  b.add(user('b one'), user('b two'));
  index.catchUp(A);
  index.catchUp(B);
  const be = new FakeBackend();
  const clock = { t: T0 };
  const u = uploader({ index, backend: () => be.api, clock, limits: { chunkChars: 1 } });
  // A stretch an event, and each thread asked about first: two looks' share.
  await u.run();
  await u.run();
  assert.equal(be.stored.get(B)!.throughSeq, 2);
  // A, newest (first in line), has more to send; the archive is at its cap.
  a.add(user('a three'));
  index.catchUp(A);
  be.fail = 'later';
  b.add({ type: 'thread.rewound', fromSeq: 2, toSeq: 2 });
  index.catchUp(B);
  await u.run();
  assert.equal(u.status().state, 'over');
  assert.ok(be.calls.includes('dropText 2'), be.calls.join());
  assert.deepEqual([...be.texts(B).keys()], [1]);
  // Paused: the next look sends nothing, but drops what's due.
  b.add({ type: 'thread.rewound', fromSeq: 1, toSeq: 1 });
  index.catchUp(B);
  clock.t += 60_000;
  const urls = be.urls.length;
  await u.run();
  assert.ok(be.calls.includes('dropText 1'));
  assert.equal(be.texts(B).size, 0);
  assert.equal(be.urls.length, urls, 'nothing tried to go');
  assert.equal(u.status().state, 'over');
  index.exclude(A);
  await u.run();
  assert.equal(be.stored.get(A), undefined, 'a private thread, while paused');
});

test('an index made again, with a value learned since the text went up: once Convex says what it holds, that text is looked at for it and redone', async () => {
  const { index, threadsDir, dbFile } = setup();
  new Thread(threadsDir, A).add(user('nothing'), user(`the password is ${LATE} ok`), agent('noted'));
  index.catchUp(A);
  const be = new FakeBackend();
  await uploader({ index, backend: () => be.api }).run();
  assert.ok(be.texts(A).get(2)!.includes(LATE));
  index.close();
  fs.rmSync(path.dirname(dbFile), { recursive: true });
  // Learned while it was stopped: the new index masks it as it's built, so its text can't show it.
  const known = new KnownValues({ env: {}, folders: false });
  known.adopt([LATE]);
  const fresh = openIndex(dbFile, threadsDir, known);
  fresh.catchUp(A);
  assert.equal(fresh.scanNext(), undefined, 'nothing known to be in Convex yet');
  const u = uploader({ index: fresh, backend: () => be.api });
  await u.run();
  // The marks say Convex holds it: looked at, and the piece masked as it went in counts as found.
  assert.ok(scanAll(fresh, known) > 0);
  assert.equal(stateOf(fresh, A)!.redo, 2);
  await u.run();
  assert.ok(be.calls.includes('dropText 2'));
  assert.ok(![...be.texts(A).values()].join().includes(LATE));
  assert.equal(fresh.scanNext(), undefined);
  // A mark for a thread not in the index yet is kept for when it is.
  const C = '33333333-cccc-4000-8000-000000000003';
  new Thread(threadsDir, C).add(user('later in'));
  fresh.noteSent(C, 1);
  fresh.catchUp(C);
  assert.ok(fresh.scanNext(), 'due a look as soon as it is in');
  // Convex holding more than this index sent (another runner's, say): looked at for every value, old ones too.
  const o = setup([SECRET]);
  new Thread(o.threadsDir, A).add(user('plain'), user('plain too'), user(`theirs had ${SECRET}`));
  o.index.catchUp(A);
  o.index.chunk(A, 0, 2, { maxChars: 1 << 30, maxBlock: 9 << 20 });
  assert.equal(o.index.scanNext(), undefined, 'what it sent was masked with it');
  o.index.noteSent(A, 3);
  scanAll(o.index, o.known);
  assert.equal(stateOf(o.index, A)!.redo, 3);
});

test('a value gone and back keeps what was looked at, unless anything was built or looked at without it', () => {
  const { index, threadsDir, known } = setup();
  const t = new Thread(threadsDir, A);
  for (let i = 0; i < 5; i++) t.add(user(`event ${i}`));
  index.catchUp(A);
  index.chunk(A, 0, 5, { maxChars: 1 << 30, maxBlock: 9 << 20 });
  learn(index, known, [LATE]);
  scanAll(index, known);
  assert.equal(index.scanNext(), undefined);
  // Gone for a moment (a file read mid-write), nothing built meanwhile: not looked at again.
  learn(index, known, []);
  learn(index, known, [LATE]);
  assert.equal(index.scanNext(), undefined);
  // Gone while a stretch was built without it: back, the thread is looked at for it again.
  learn(index, known, []);
  t.add(user(`now with ${LATE}`));
  index.catchUp(A);
  index.chunk(A, 6, 6, { maxChars: 1 << 30, maxBlock: 9 << 20 });
  learn(index, known, [LATE]);
  assert.ok(index.scanNext());
  scanAll(index, known);
  assert.equal(stateOf(index, A)!.redo, 6);
  index.clearRedo(A, 6);
  // Gone and back during a look that began with it, a stretch built without it meanwhile: looked at again after.
  const NEXT = 'Xr5tB2nM8kQ4wP7zL3vJ';
  learn(index, known, [LATE, NEXT]);
  let c = index.scanNext()!;
  const matcher = new KnownValues({ env: {}, folders: false });
  matcher.adopt([NEXT]);
  const found = (x: string, b: string, a: string) => matcher.maskBetween(x, b, a) !== x;
  c = index.scanStep(found, c, 0);
  assert.ok(!c.done);
  learn(index, known, [LATE]);
  t.add(user(`and ${NEXT}`));
  index.catchUp(A);
  index.chunk(A, 7, 7, { maxChars: 1 << 30, maxBlock: 9 << 20 });
  learn(index, known, [LATE, NEXT]);
  while (!c.done) c = index.scanStep(found, c, 60_000);
  assert.ok(index.scanNext(), 'due again: the stretch built while it was gone');
  scanAll(index, known);
  assert.equal(stateOf(index, A)!.redo, 7);
});

test("a look stopped mid-event goes on with the piece before it; one cut short by a restart isn't counted, and one finished is", () => {
  const { index, threadsDir, known, dbFile } = setup();
  const t = new Thread(threadsDir, A);
  const blob = Array.from({ length: 120_000 }, (_, i) => `line ${i} of a long log`).join('\n');
  fs.writeFileSync(path.join(threadsDir, A, 'blobs', 'log.txt'), blob);
  t.add(call('r', 'Bash', { command: 'cat log' }), result('r', blob.slice(0, 100), { truncated: true, blobPath: '/x/log.txt' }), turnEnd);
  while (!index.catchUp(A).done);
  index.noteSent(A, 3);
  learn(index, known, [LATE]);
  let c = index.scanNext()!;
  const befores: string[] = [];
  const found = (_x: string, b: string) => (befores.push(b), false);
  // A piece a step.
  c = index.scanStep(found, c, 0);
  c = index.scanStep(found, c, 0);
  c = index.scanStep(found, c, 0);
  assert.ok(befores.length >= 3 && !c.done);
  assert.ok(befores.slice(2).every((b) => b.length > 0), 'the piece before, kept across steps');
  // Stopped there (a restart): the thread is still due.
  index.close();
  const again = openIndex(dbFile, threadsDir, known);
  assert.ok(again.scanNext());
  scanAll(again, known);
  again.close();
  assert.equal(openIndex(dbFile, threadsDir, known).scanNext(), undefined, 'done, and remembered');
});

test("a thread moved here: the other runner's text is looked at for this runner's values at once, and a secret in it drops it, hole and all", async () => {
  const { index, threadsDir, known } = setup([LATE]);
  const t = new Thread(threadsDir, A);
  t.add(user('on the other runner'), user(`their password ${LATE}`), { type: 'system.note', text: 'Moved from Laptop to Mini, in /x.' }, user('here now'));
  index.catchUp(A);
  // No marks read yet: due a look anyway, up to the note.
  assert.ok(index.scanNext());
  const be = new FakeBackend();
  be.rows.push({ threadId: A, fromSeq: 0, toSeq: 2, part: 0, storageId: 'theirs', sha256: 'x' });
  be.stored.set(A, { threadId: A, throughSeq: 2, rules: SCRUB_RULES_VERSION });
  scanAll(index, known);
  assert.equal(stateOf(index, A)!.redo, 2, 'below its move-in note');
  await uploader({ index, backend: () => be.api }).run();
  assert.equal(be.rows.some((r) => r.storageId === 'theirs'), false);
  assert.deepEqual(be.stored.get(A)!.holes, [{ from: 0, to: 2 }]);
  assert.deepEqual([...be.texts(A).keys()], [3, 4]);
});

test("the index built again, or a moved-in thread's file read again, never drops the other runner's text before the note", async () => {
  const { index, threadsDir, known, dbFile } = setup();
  const t = new Thread(threadsDir, A);
  t.add(user('on the other runner'), agent('its words'), { type: 'system.note', text: 'Moved from Laptop to Mini, in /x.' }, user('here now'));
  index.catchUp(A);
  const be = new FakeBackend();
  be.rows.push({ threadId: A, fromSeq: 0, toSeq: 2, part: 0, storageId: 'theirs', sha256: 'x' });
  be.stored.set(A, { threadId: A, throughSeq: 2, rules: SCRUB_RULES_VERSION });
  await uploader({ index, backend: () => be.api }).run();
  assert.deepEqual(be.rows.map((r) => r.fromSeq), [0, 3]);
  // A new index format: built again.
  index.db.prepare("UPDATE meta SET value = 'old' WHERE key = 'format'").run();
  index.close();
  const rebuilt = openIndex(dbFile, threadsDir, known);
  rebuilt.catchUp(A);
  assert.equal(stateOf(rebuilt, A)!.redo, undefined);
  await uploader({ index: rebuilt, backend: () => be.api }).run();
  assert.ok(!be.calls.some((c) => c.startsWith('dropText')), be.calls.join());
  assert.deepEqual(be.rows.map((r) => r.fromSeq), [0, 3]);
  // Its file written anew (a new inode): this runner's own text goes again, from the note.
  replaceFile(t.file, fs.readFileSync(t.file));
  rebuilt.catchUp(A);
  assert.equal(stateOf(rebuilt, A)!.again, 1);
  await uploader({ index: rebuilt, backend: () => be.api }).run();
  assert.ok(be.calls.includes('dropText 3'), be.calls.join());
  assert.ok(!be.calls.includes('dropText 0'));
  assert.ok(be.rows.some((r) => r.storageId === 'theirs'));
  assert.deepEqual([...be.rows.map((r) => r.fromSeq)], [0, 3]);
  assert.equal(stateOf(rebuilt, A)!.again, undefined);
  // Read again but not all of it yet (where its note is isn't known): nothing of it goes, but a drop due still does.
  rebuilt.db.prepare('UPDATE threads SET again = 1, size = -1, redo = 4 WHERE id = ?').run(A);
  const before = be.calls.length;
  await uploader({ index: rebuilt, backend: () => be.api }).run();
  assert.deepEqual(be.calls.slice(before).filter((c) => !c.startsWith('thread')), ['dropText 4']);
  assert.equal(stateOf(rebuilt, A)!.again, 1, 'still to do');
  assert.equal(stateOf(rebuilt, A)!.redo, undefined);
});

test('a private thread is dropped from Convex only if it may have text there: a runner key refused a few times, then cleared by a marks read showing none, not asked again', async () => {
  const { index, threadsDir } = setup();
  new Thread(threadsDir, A).add(user('indexed, then private'));
  index.catchUp(A);
  index.exclude(A);
  // Never indexed: nothing of it can be in Convex.
  index.exclude(B);
  const be = new FakeBackend();
  // A runner key's: Convex has no thread row for either, so both are refused.
  be.notMine = new Set([A, B]);
  const clock = { t: T0 };
  const mine = () => new Set([A, B]);
  const u = uploader({ index, backend: () => be.api, clock, mine });
  await u.run();
  assert.deepEqual(be.calls.filter((c) => c.startsWith('dropText')), ['dropText 0']);
  // A refusal never clears: tried at its minutes until a marks read after it shows no mark of this runner's.
  for (let i = 0; i < 2 * 70; i++) {
    clock.t += 30_000;
    await u.run();
  }
  assert.equal(dropCalls(be), 4, 'refused at once, at a minute, two and five, then cleared by the hourly read');
  assert.equal(index.unclearedIds().includes(A), false);
  clock.t += 3 * 3600_000;
  await uploader({ index, backend: () => be.api, clock, mine }).run();
  assert.equal(dropCalls(be), 4, 'not every hour, nor every start');
  // On the owner's key: dropped once, then cleared for good.
  const o = setup();
  new Thread(o.threadsDir, A).add(user('mine'));
  o.index.catchUp(A);
  const be2 = new FakeBackend();
  await uploader({ index: o.index, backend: () => be2.api }).run();
  o.index.exclude(A);
  await uploader({ index: o.index, backend: () => be2.api }).run();
  await uploader({ index: o.index, backend: () => be2.api }).run();
  assert.equal(be2.calls.filter((c) => c === 'dropText 0').length, 1);
  assert.equal(be2.stored.get(A), undefined);
});

test("nothing of a thread Convex won't take is uploaded; a stretch half up when it fails is deleted at once; a thread's own build failure leaves the rest going", async () => {
  const { index, threadsDir } = setup();
  new Thread(threadsDir, A).add(user('mine'));
  const b = new Thread(threadsDir, B);
  b.seq = 5;
  b.add(user('not mine'));
  index.catchUp(A);
  index.catchUp(B);
  const be = new FakeBackend();
  be.notMine = new Set([B]);
  const u = uploader({ index, backend: () => be.api });
  await u.run();
  assert.equal(be.calls.filter((c) => c === 'upload').length, 1, be.calls.join());
  assert.equal(be.stored.get(A)!.throughSeq, 1);
  // Remembered as refused, to be asked again later: not a fault of the thread's.
  assert.equal(stateOf(index, B)!.refusal!.tries, 1);
  // A stretch in several files, the second turned away: the first is deleted now, not in a day.
  const big = setup();
  const t = new Thread(big.threadsDir, A);
  for (let i = 0; i < 6; i++) t.add(agent(crypto.randomBytes(200 * 1024).toString('base64')));
  while (!big.index.catchUp(A).done);
  const be2 = new FakeBackend();
  let n = 0;
  be2.refuseUpload = () => ++n === 2;
  await uploader({ index: big.index, backend: () => be2.api, limits: { maxFile: 600 * 1024 } }).run();
  assert.equal(be2.discarded.length, 1);
  assert.equal(be2.files.size, 0);
  // Building one thread's stretch fails (a row that won't inflate, a block that won't fit): that thread's, not the rest's.
  const c = setup();
  new Thread(c.threadsDir, A).add(user('fine'));
  new Thread(c.threadsDir, B).add(user('broken'));
  c.index.catchUp(A);
  c.index.catchUp(B);
  const src = source(c.index);
  const be3 = new FakeBackend();
  const w = uploader({ index: c.index, backend: () => be3.api, source: { ...src, chunk: async (a) => (a.threadId === B ? { fault: 'inflate: bad code' } : src.chunk(a)) } });
  await w.run();
  assert.equal(be3.stored.get(A)!.throughSeq, 1);
  assert.equal(w.status().state, 'up');
  assert.match(String(w.status().skipReason), /inflate: bad code/);
});

// ---- review round 3

const NEXT = 'Xr5tB2nM8kQ4wP7zL3vJ';
const moved: Ev = { type: 'system.note', text: 'Moved from Laptop to Mini, in /x.' };

test("an index from stage 1 (no `vm` kept): its own text, uploaded from it, isn't redone for a value learned after, nor a second; another runner's text before a move-in note with anything masked still counts as unknown", async () => {
  const { index, threadsDir, dbFile } = setup([SECRET]);
  new Thread(threadsDir, A).add(user(`my key ${SECRET}`), agent('plain words'), user('more'));
  new Thread(threadsDir, B).add(user('theirs'), user(`their key ${SECRET}`), moved, user('here'));
  index.catchUp(A);
  index.catchUp(B);
  index.close();
  // As stage 1 left it: no `vm`, nothing of the upload's.
  const db = new DatabaseSync(dbFile);
  db.exec('ALTER TABLE rows DROP COLUMN vm; DROP TABLE kept; DROP TABLE vals;');
  for (const c of ['settled', 'redo', 'moved_in', 'sent', 'cov', 'again']) db.exec(`ALTER TABLE threads DROP COLUMN ${c}`);
  db.exec("DELETE FROM meta WHERE key IN ('gen', 'salt')");
  db.close();
  const known = new KnownValues({ env: {}, folders: false });
  known.adopt([SECRET]);
  const up = openIndex(dbFile, threadsDir, known);
  const nulls = () => (up.db.prepare('SELECT count(*) AS c FROM rows WHERE vm IS NULL').get() as { c: number }).c;
  assert.ok(nulls() > 0);
  up.catchUp(A);
  up.catchUp(B);
  assert.ok(nulls() > 0, 'read again to fill in what the upload needs, its rows as they were');
  const be = new FakeBackend();
  be.rows.push({ threadId: B, fromSeq: 0, toSeq: 2, part: 0, storageId: 'theirs', sha256: 'x' });
  be.stored.set(B, { threadId: B, throughSeq: 2, rules: SCRUB_RULES_VERSION });
  const u = uploader({ index: up, backend: () => be.api });
  await u.run();
  assert.deepEqual([...be.texts(A).keys()], [1, 2, 3]);
  const ofA = be.rows.filter((r) => r.threadId === A).map((r) => r.storageId);
  scanAll(up, known);
  assert.equal(stateOf(up, A)!.redo, undefined, 'built from those rows, masked as they are');
  assert.equal(stateOf(up, B)!.redo, 2, "the other runner's, with something masked: it may hold what was masked here");
  // A value learned, and a second: its own text, which holds neither, stays.
  for (const values of [[SECRET, LATE], [SECRET, LATE, NEXT]]) {
    learn(up, known, values);
    assert.ok(up.scanNext(), 'looked at for it');
    scanAll(up, known);
    assert.equal(stateOf(up, A)!.redo, undefined, values.join());
  }
  const drops = be.calls.filter((c) => c.startsWith('dropText')).length;
  await u.run();
  assert.equal(be.calls.filter((c) => c.startsWith('dropText')).length, drops + 1, "only B's");
  assert.deepEqual(be.rows.filter((r) => r.threadId === A).map((r) => r.storageId), ofA);
  assert.equal(be.rows.some((r) => r.storageId === 'theirs'), false);
});

test("a moved-in thread read a slice at a time: nothing of it is asked about, sent or dropped for older rules until all of it is in, then only from its note on", async () => {
  const { index, threadsDir, known, dbFile } = setup();
  const t = new Thread(threadsDir, A);
  t.add(user('on the other runner'), agent(`with ${LATE}, a value only it knew`), user('more of theirs'), moved, user('here now'));
  // The other runner never uploaded it.
  const be = new FakeBackend();
  const u = uploader({ index, backend: () => be.api });
  assert.equal(index.catchUp(A, [], 0).done, false);
  assert.deepEqual([stateOf(index, A)!.whole, stateOf(index, A)!.movedIn], [false, -1]);
  assert.ok(stateOf(index, A)!.settled >= 0);
  await u.run();
  assert.deepEqual(be.calls, [], 'not even asked about');
  while (!index.catchUp(A, [], 0).done);
  await u.run();
  assert.deepEqual(be.rows.map((r) => [r.fromSeq, r.toSeq]), [[4, 5]]);
  assert.ok(![...be.texts(A).values()].join().includes(LATE));
  // Another runner's text there, and this runner's after it, under rules older than this runner's now.
  const be2 = new FakeBackend();
  be2.rows.push({ threadId: A, fromSeq: 0, toSeq: 3, part: 0, storageId: 'theirs', sha256: 'x' });
  be2.stored.set(A, { threadId: A, throughSeq: 3, rules: SCRUB_RULES_VERSION });
  await uploader({ index, backend: () => be2.api }).run();
  be2.stored.set(A, { ...be2.stored.get(A)!, rules: SCRUB_RULES_VERSION - 1 });
  // The rules bumped: the index is built again, a slice at a time.
  index.db.prepare("UPDATE meta SET value = 'old' WHERE key = 'format'").run();
  index.close();
  const rebuilt = openIndex(dbFile, threadsDir, known);
  assert.equal(rebuilt.catchUp(A, [], 0).done, false);
  const before = be2.calls.length;
  const u2 = uploader({ index: rebuilt, backend: () => be2.api });
  await u2.run();
  assert.deepEqual(be2.calls.slice(before), [], "no drop from 0, nothing sent");
  assert.ok(be2.rows.some((r) => r.storageId === 'theirs'));
  while (!rebuilt.catchUp(A, [], 0).done);
  await u2.run();
  assert.ok(be2.calls.includes('dropText 4') && !be2.calls.includes('dropText 0'), be2.calls.join());
  assert.deepEqual(be2.rows.map((r) => [r.storageId === 'theirs', r.fromSeq]), [[true, 0], [false, 4]]);
  assert.equal(be2.stored.get(A)!.rules, SCRUB_RULES_VERSION);
});

test("an index made again under an uploader whose marks are cached: a stretch past what the index knows was sent vouches for nothing before it, which is looked at; told, the uploader reads the marks again", async () => {
  const { index, threadsDir, dbFile } = setup();
  const t = new Thread(threadsDir, A);
  t.add(user('nothing'), user(`the password is ${LATE} ok`), agent('noted'));
  index.catchUp(A);
  const be = new FakeBackend();
  let current = index;
  const src: TextSource = {
    state: () => source(current).state(),
    chunk: (a) => source(current).chunk(a),
    clearRedo: (id, redo, again) => source(current).clearRedo(id, redo, again),
    cleared: (id) => source(current).cleared(id),
    sent: (marks, doubt) => source(current).sent(marks, doubt),
    confirm: (marks, o) => source(current).confirm(marks, o),
    refusal: (id, r) => source(current).refusal(id, r),
  };
  const u = uploader({ index, backend: () => be.api, source: src });
  await u.run();
  assert.ok(be.texts(A).get(2)!.includes(LATE));
  index.close();
  fs.rmSync(path.dirname(dbFile), { recursive: true });
  // Made again with the value known (so its rows mask it), the uploader still holding Convex's mark.
  const known = new KnownValues({ env: {}, folders: false });
  known.adopt([LATE]);
  current = openIndex(dbFile, threadsDir, known);
  t.add(user('one more'));
  current.catchUp(A);
  const marks = be.marksCalls;
  await u.run();
  assert.equal(be.marksCalls, marks, 'the cached marks');
  assert.ok(be.calls.includes('addText 4'));
  scanAll(current, known);
  assert.equal(stateOf(current, A)!.redo, 2, 'what came before the stretch is looked at, and found');
  await u.run();
  assert.ok(![...be.texts(A).values()].join().includes(LATE));
  // Told the index's worker started again: the marks are read again and given to it.
  u.forgetMarks();
  await u.run();
  assert.equal(be.marksCalls, marks + 1);
});

test('a value missing at a start is waited for a few minutes: nothing built without it, a look for a value learned meanwhile still goes on threads looked at for it, and back it keeps its epoch; one gone later is forgotten at once', async () => {
  const clock = { t: T0 };
  const home = tmpDir();
  const threadsDir = path.join(home, 'threads');
  const dbFile = path.join(home, 'archive-search', 'index.db');
  const known = new KnownValues({ env: {}, folders: false });
  known.adopt([SECRET, LATE]);
  const o = { holdMs: 3 * 60_000, now: () => clock.t };
  const index = openIndex(dbFile, threadsDir, known, o);
  new Thread(threadsDir, A).add(user('plain'), user(`now with ${NEXT}`));
  index.catchUp(A);
  const be = new FakeBackend();
  await uploader({ index, backend: () => be.api }).run();
  assert.equal(index.scanNext(), undefined);
  const epoch = index.valuesEpoch();
  index.close();
  // Started again, a folder's values not read yet.
  known.adopt([SECRET]);
  const again = openIndex(dbFile, threadsDir, known, o);
  assert.equal(again.holdLeft(), 3 * 60_000);
  assert.equal(again.chunk(A, 0, 2, { maxChars: 1 << 30, maxBlock: 9 << 20 }), undefined, 'waits for it');
  // A value learned meanwhile (a key rotated): looked for at once in a thread already looked at for the missing one.
  learn(again, known, [SECRET, NEXT]);
  assert.ok(again.scanNext(), 'not held back');
  scanAll(again, known);
  assert.equal(stateOf(again, A)!.redo, 2);
  again.clearRedo(A, 2);
  clock.t += 60_000;
  learn(again, known, [SECRET, LATE, NEXT]);
  assert.equal(again.epochOf(LATE), 1, 'back with its epoch');
  assert.equal(again.holdLeft(), undefined);
  assert.equal(again.scanNext(), undefined, 'nothing to look at again');
  assert.ok(again.chunk(A, 0, 2, { maxChars: 1 << 30, maxBlock: 9 << 20 }));
  // After the first minutes, a value gone holds nothing back: forgotten at the next stretch, and back it's new.
  clock.t += 3 * 60_000;
  learn(again, known, [SECRET, NEXT]);
  assert.equal(again.holdLeft(), undefined);
  assert.ok(again.chunk(A, 0, 2, { maxChars: 1 << 30, maxBlock: 9 << 20 }));
  learn(again, known, [SECRET, LATE, NEXT]);
  assert.ok(again.epochOf(LATE)! > epoch);
  assert.ok(again.scanNext());
});

test("a piece's `vm` names the newest value masked in it: a guess from the values found, checked, and the newest of all when the guess doesn't account for the mask", () => {
  const known = new KnownValues({ env: {}, folders: false });
  known.adopt([SECRET, LATE]);
  const epochs = new Map([[SECRET, 1], [LATE, 2]]);
  const upTo = (e: number) => {
    const m = new KnownValues({ env: {}, folders: false });
    m.adopt([...epochs].filter(([, x]) => x <= e).map(([v]) => v));
    return (t: string) => m.mask(t);
  };
  const of = (text: string) => maskedEpoch(text, known.mask(text), epochs, 2, upTo);
  assert.equal(of(`only ${SECRET} here`), 1);
  assert.equal(of(`both ${SECRET} and ${LATE}`), 2);
  // The older one whole, the newer cut off at the end: not the older one's.
  const cut = `old ${SECRET} and the new one cut off ${LATE.slice(0, 14)}`;
  assert.notEqual(known.mask(cut), upTo(1)(cut));
  assert.equal(of(cut), 2);
  assert.equal(of(`nothing of either ${LATE.slice(0, 14)}`), 2);
});

test("a thread's file read again from the start: its rows are new, so what was looked at in the old ones counts for nothing and it's looked at again", async () => {
  const { index, threadsDir, known } = setup();
  const t = new Thread(threadsDir, A);
  t.add(user('plain'), user('plain too'));
  index.catchUp(A);
  await uploader({ index, backend: () => new FakeBackend().api }).run();
  learn(index, known, [LATE]);
  scanAll(index, known);
  assert.equal(index.scanNext(), undefined);
  replaceFile(t.file, fs.readFileSync(t.file));
  index.catchUp(A);
  assert.equal(stateOf(index, A)!.again, 1);
  assert.ok(index.scanNext(), 'due a look');
});

test("Convex's mark not what was cached (stale): asked again, so its rules and how far it holds are Convex's, and the index hears of it", async () => {
  const { index, threadsDir } = setup();
  const t = new Thread(threadsDir, A);
  t.add(user('one'), user('two'));
  index.catchUp(A);
  const be = new FakeBackend();
  const u = uploader({ index, backend: () => be.api });
  await u.run();
  // Meanwhile Convex came to hold more of it, under older rules (another runner's, an answer lost).
  be.rows.push({ threadId: A, fromSeq: 3, toSeq: 9, part: 0, storageId: 'elsewhere', sha256: 'x' });
  be.stored.set(A, { threadId: A, throughSeq: 9, rules: SCRUB_RULES_VERSION - 1 });
  t.add(user('three'));
  index.catchUp(A);
  await u.run();
  const at = be.calls.indexOf('addText 3');
  assert.ok(at >= 0);
  assert.ok(be.calls.slice(at).includes('thread'), 'asked');
  assert.ok(be.calls.slice(at).includes('dropText 0'), 'its older rules seen, so dropped and sent again');
  assert.equal(be.stored.get(A)!.rules, SCRUB_RULES_VERSION);
  // And what Convex held past what the index sent is looked at (`cov` 0).
  const s = index.db.prepare('SELECT sent, cov FROM threads WHERE id = ?').get(A) as { sent: number; cov: number };
  assert.deepEqual([s.sent >= 9, s.cov], [true, 0]);
});

// ---- review round 4

test("a look that spans slices is tied to the row it began on: a thread dropped, or read again, meanwhile ends it with nothing recorded", () => {
  const { index, threadsDir, known } = setup([LATE]);
  const a = new Thread(threadsDir, A);
  a.add(user('theirs, plain'), user('theirs, plain too'), moved, user('here'));
  index.catchUp(A);
  let c = index.scanNext()!;
  assert.equal(c.id, A);
  const found = (x: string, b: string, af: string) => known.maskBetween(x, b, af) !== x;
  c = index.scanStep(found, c, 0);
  assert.ok(!c.done);
  // Read again from the start, its early text not what was looked at.
  fs.rmSync(a.file);
  a.seq = 0;
  a.add(user(`theirs, with ${LATE}`), user('theirs, plain too'), moved, user('here'));
  index.catchUp(A);
  while (!c.done) c = index.scanStep(found, c, 60_000);
  const cov = (id: string) => (index.db.prepare('SELECT cov FROM threads WHERE id = ?').get(id) as { cov: number }).cov;
  assert.equal(cov(A), 0, 'nothing recorded for the new row');
  scanAll(index, known);
  assert.equal(stateOf(index, A)!.redo, 1);
  // Dropped mid-look, and another thread in: never the old look's.
  const o = setup([LATE]);
  new Thread(o.threadsDir, A).add(user('plain'), user('plain too'), moved, user('here'));
  o.index.catchUp(A);
  let d = o.index.scanNext()!;
  d = o.index.scanStep(found, d, 0);
  o.index.drop(A);
  new Thread(o.threadsDir, B).add(user(`theirs, with ${LATE}`), user('plain'), moved, user('here'));
  o.index.catchUp(B);
  const nums = o.index.db.prepare('SELECT n FROM threads').all() as { n: number }[];
  assert.ok(nums.every((r) => r.n !== d.n), 'its number is never used again');
  while (!d.done) d = o.index.scanStep(found, d, 60_000);
  assert.equal((o.index.db.prepare('SELECT cov FROM threads WHERE id = ?').get(B) as { cov: number }).cov, 0);
  scanAll(o.index, o.known);
  assert.equal(stateOf(o.index, B)!.redo, 1);
});

test('while the index waits for a value at a start, a look sends nothing and asks Convex nothing, only drops; after, it asks about a few threads a look, never all', async () => {
  const clock = { t: T0 };
  const home = tmpDir();
  const threadsDir = path.join(home, 'threads');
  const dbFile = path.join(home, 'archive-search', 'index.db');
  const known = new KnownValues({ env: {}, folders: false });
  known.adopt([SECRET]);
  const o = { holdMs: 3 * 60_000, now: () => clock.t };
  const first = openIndex(dbFile, threadsDir, known, o);
  const a = new Thread(threadsDir, A);
  a.add(user('one'), user('two'));
  first.catchUp(A);
  const be = new FakeBackend();
  await uploader({ index: first, backend: () => be.api, clock }).run();
  const ids = Array.from({ length: 30 }, (_, i) => `44444444-dddd-4000-8000-${String(i).padStart(12, '0')}`);
  for (const id of ids) {
    new Thread(threadsDir, id).add(user(`thread ${id}`));
    first.catchUp(id);
  }
  first.close();
  a.add({ type: 'thread.rewound', fromSeq: 2, toSeq: 2 });
  known.adopt([]);
  const index = openIndex(dbFile, threadsDir, known, o);
  index.catchUp(A);
  const u = uploader({ index, backend: () => be.api, clock });
  const before = be.calls.length;
  await u.run();
  const calls = be.calls.slice(before);
  assert.deepEqual(calls, ['dropText 2'], 'the drop due, nothing else');
  assert.equal(u.status().state, 'held');
  assert.match(formatArchiveUpload(u.status()), /waiting until .* for secret values still being read/);
  clock.t += 3 * 60_000;
  const after = be.calls.length;
  await u.run();
  const asked = be.calls.slice(after).filter((c) => c === 'thread').length;
  assert.ok(asked > 0 && asked <= 8, `${asked} asked`);
  // Every answer one that sends nothing: still a few a look, never all thirty.
  be.closedAll = true;
  const again = be.calls.length;
  await u.run();
  const closed = be.calls.slice(again).filter((c) => c === 'thread').length;
  assert.ok(closed > 0 && closed <= 8, `${closed} asked`);
});

test("stage 1 pieces redacted by a pattern: a thread with no move-in note isn't redone for them; before a note they count, fail-safe", async () => {
  const { index, threadsDir, dbFile } = setup();
  const url = 'https://bob:s3cretpassw0rd@db.example.com/x';
  new Thread(threadsDir, A).add(user(`connect to ${url}`), user('plain'));
  new Thread(threadsDir, B).add(user(`theirs: ${url}`), moved, user('here'));
  index.catchUp(A);
  index.catchUp(B);
  assert.ok(index.range(A, 1, 1, 1000).events[0]!.text.includes('[REDACTED]'), 'a pattern redaction');
  index.close();
  const db = new DatabaseSync(dbFile);
  db.exec('ALTER TABLE rows DROP COLUMN vm');
  db.close();
  // No values known when it first went up: `cov` 0.
  const known = new KnownValues({ env: {}, folders: false });
  const up = openIndex(dbFile, threadsDir, known);
  const be = new FakeBackend();
  be.rows.push({ threadId: B, fromSeq: 0, toSeq: 1, part: 0, storageId: 'theirs', sha256: 'x' });
  be.stored.set(B, { threadId: B, throughSeq: 1, rules: SCRUB_RULES_VERSION });
  await uploader({ index: up, backend: () => be.api }).run();
  learn(up, known, [LATE]);
  scanAll(up, known);
  assert.equal(stateOf(up, A)!.redo, undefined, 'its own text, built from those pieces');
  assert.equal(stateOf(up, B)!.redo, 1, "the other runner's: can't tell a pattern from a value, so dropped");
});

test("a stale answer: what Convex holds is vouched for by none of it, even below what the index had recorded sending", async () => {
  const { index, threadsDir } = setup([SECRET]);
  const t = new Thread(threadsDir, A);
  t.add(user('one'), user('two'));
  index.catchUp(A);
  const be = new FakeBackend();
  const u = uploader({ index, backend: () => be.api });
  await u.run();
  // Convex came to hold 3..4 from elsewhere; the cached mark says 2.
  be.rows.push({ threadId: A, fromSeq: 3, toSeq: 4, part: 0, storageId: 'elsewhere', sha256: 'x' });
  be.stored.set(A, { threadId: A, throughSeq: 4, rules: SCRUB_RULES_VERSION });
  t.add(user('three'), user('four'), user('five'));
  index.catchUp(A);
  await u.run();
  assert.ok(be.calls.includes('addText 3') && be.calls.includes('thread'));
  assert.equal((index.db.prepare('SELECT cov FROM threads WHERE id = ?').get(A) as { cov: number }).cov, 0);
  assert.ok(index.scanNext(), 'looked at');
});

test("a thread whose settled stays below what Convex may hold is still looked at: what's past it is dropped, once", async () => {
  const { index, threadsDir, known } = setup([LATE]);
  // The other runner left a tool open before the move, and said a secret after it.
  const t = new Thread(threadsDir, A);
  t.add(user('theirs'), call('c', 'Bash', { command: 'sleep' }), user(`theirs: ${LATE}`), moved, user('here'));
  index.catchUp(A);
  const s = stateOf(index, A)!;
  assert.ok(s.settled < s.movedIn - 1, `settled ${s.settled}`);
  assert.ok(index.scanNext(), 'due a look');
  scanAll(index, known);
  assert.equal(stateOf(index, A)!.redo, s.settled + 1);
  assert.equal(index.scanNext(), undefined);
  const be = new FakeBackend();
  const u = uploader({ index, backend: () => be.api });
  await u.run();
  const drops = () => be.calls.filter((c) => c === `dropText ${s.settled + 1}`).length;
  assert.equal(drops(), 1);
  // Later events, read; a value learned later; looks and uploads since: no drop again.
  for (let i = 0; i < 3; i++) {
    t.add(user(`more ${i}`));
    index.catchUp(A);
    scanAll(index, known);
    await u.run();
  }
  learn(index, known, [LATE, NEXT]);
  scanAll(index, known);
  await u.run();
  assert.equal(stateOf(index, A)!.redo, undefined);
  assert.equal(drops(), 1);
});

// ---- review round 5

const many = (threadsDir: string, n: number, tag: string) =>
  Array.from({ length: n }, (_, i) => {
    const id = `55555555-${tag}-4000-8000-${String(i).padStart(12, '0')}`;
    new Thread(threadsDir, id).add(user(`thread ${i}`));
    return id;
  });

test("threads Convex won't take: a few asked a look; the refusal is remembered across restarts and asked again after minutes, then a day or more, spread out, or once a thread moves on", async () => {
  const clock = { t: T0 };
  const { index, threadsDir } = setup();
  const ids = many(threadsDir, 30, 'eeee');
  for (const id of ids) index.catchUp(id);
  const be = new FakeBackend();
  be.notMine = new Set(ids);
  const u = uploader({ index, backend: () => be.api, clock });
  await u.run();
  assert.ok(be.asked.length > 0 && be.asked.length <= 4, `${be.asked.length} asked in a backfill look`);
  for (let i = 0; i < 20 && new Set(be.asked).size < 30; i++) {
    clock.t += 10_000;
    const before = be.asked.length;
    await u.run();
    assert.ok(be.asked.length - before <= 4);
  }
  assert.equal(new Set(be.asked).size, 30);
  const waits = () => (index.db.prepare('SELECT tries, until - at AS wait FROM refusals').all() as { tries: number; wait: number }[]);
  // First a few minutes (sync may not have given Convex its row yet), spread out.
  assert.ok(waits().every((w) => w.tries === 1 && w.wait >= 150_000 && w.wait < 300_000), JSON.stringify(waits()));
  // Then half an hour, then a day: a minute at a time until each is past its second.
  for (let i = 0; i < 200 && waits().some((w) => w.tries < 3); i++) {
    clock.t += 60_000;
    await u.run();
  }
  const third = waits();
  assert.equal(third.length, 30);
  assert.ok(third.every((w) => w.tries === 3 && w.wait >= 12 * 3600_000 && w.wait < 24 * 3600_000), JSON.stringify(third));
  assert.ok(Math.max(...third.map((w) => w.wait)) - Math.min(...third.map((w) => w.wait)) > 4 * 3600_000);
  // Hours on, and after a restart: none asked again.
  clock.t += 3 * 3600_000;
  const before = be.asked.length;
  await uploader({ index, backend: () => be.api, clock }).run();
  assert.equal(be.asked.length, before);
  // One with new events: asked again (sync may have given Convex its row).
  const moving = new Thread(threadsDir, ids[0]!);
  moving.seq = 1;
  moving.add(user('more'));
  index.catchUp(ids[0]!);
  const u2 = uploader({ index, backend: () => be.api, clock });
  await u2.run();
  assert.deepEqual(be.asked.slice(before), [ids[0]]);
  assert.equal(stateOf(index, ids[0]!)!.refusal!.tries, 4);
  // Accepted at last: forgotten.
  be.notMine.delete(ids[1]!);
  clock.t += 25 * 3600_000;
  await u2.run();
  assert.equal(stateOf(index, ids[1]!)?.refusal, undefined);
});

test('a fault after an upload uses up the share like any stretch', async () => {
  const { index, threadsDir } = setup();
  const others = many(threadsDir, 6, 'ffff');
  for (const id of others) index.catchUp(id);
  // The newest, first in line: three stretches, the second fails to build.
  const x = new Thread(threadsDir, A);
  x.add(user('one'), user('two'), user('three'), user('four'));
  index.catchUp(A);
  const be = new FakeBackend();
  for (const id of [A, ...others]) be.stored.set(id, { threadId: id, throughSeq: 0, rules: SCRUB_RULES_VERSION });
  be.stored.set(A, { threadId: A, throughSeq: 0, rules: SCRUB_RULES_VERSION });
  const src = source(index);
  let built = 0;
  const u = uploader({ index, backend: () => be.api, limits: { chunkChars: 1 }, source: { ...src, chunk: async (a) => (a.threadId === A && ++built === 2 ? { fault: 'inflate: bad code' } : src.chunk(a)) } });
  await u.run();
  const added = be.calls.filter((c) => c.startsWith('addText')).length;
  assert.equal(added, 4, `${added} stretches in a look of four`);
});

test("after a stale answer the index hears at once, even when that was the look's last stretch", async () => {
  const { index, threadsDir } = setup([SECRET]);
  const t = new Thread(threadsDir, A);
  t.add(user('one'), user('two'));
  index.catchUp(A);
  const be = new FakeBackend();
  // Three newer threads, all up already.
  const newer = ['66666666-aaaa-4000-8000-000000000001', '66666666-aaaa-4000-8000-000000000002', '66666666-aaaa-4000-8000-000000000003'].map((id) => new Thread(threadsDir, id));
  for (const n of newer) {
    for (let i = 0; i < 8; i++) n.add(user(`n ${i}`));
    index.catchUp(n.id);
    be.stored.set(n.id, { threadId: n.id, throughSeq: 8, rules: SCRUB_RULES_VERSION });
  }
  const u = uploader({ index, backend: () => be.api });
  await u.run();
  // Each has one more stretch to send, before A's in line.
  for (const n of newer) {
    n.add(user('one more'));
    index.catchUp(n.id);
  }
  be.rows.push({ threadId: A, fromSeq: 3, toSeq: 4, part: 0, storageId: 'elsewhere', sha256: 'x' });
  be.stored.set(A, { threadId: A, throughSeq: 4, rules: SCRUB_RULES_VERSION });
  t.add(user('three'), user('four'), user('five'));
  index.catchUp(A);
  // Its marks as cached a moment ago: A's still says 2. A's stale stretch is the look's fourth, its last.
  await u.run();
  assert.ok(be.calls.includes('addText 3'));
  assert.equal((index.db.prepare('SELECT cov FROM threads WHERE id = ?').get(A) as { cov: number }).cov, 0);
});

test('a drop of many pages that fails part way: what the pages already dropped lowers what the index holds Convex has', async () => {
  const { index, threadsDir } = setup();
  const t = new Thread(threadsDir, A);
  for (let i = 0; i < 260; i++) t.add(user(`event ${i}`));
  index.catchUp(A);
  const be = new FakeBackend();
  for (let seq = 0; seq <= 260; seq++) {
    be.rows.push({ threadId: A, fromSeq: seq, toSeq: seq, part: 0, storageId: `pre${seq}`, sha256: 'x' });
    be.files.set(`pre${seq}`, packFiles({ rules: SCRUB_RULES_VERSION, threadId: A, fromSeq: seq, toSeq: seq }, [], 1 << 20)[0]!);
  }
  be.stored.set(A, { threadId: A, throughSeq: 260, rules: SCRUB_RULES_VERSION, rev: 1 });
  index.confirm([{ id: A, through: 260, rev: 1 }]);
  t.add({ type: 'thread.rewound', fromSeq: 5, toSeq: 6 });
  index.catchUp(A);
  let calls = 0;
  const api = { ...be.api, dropText: (id: string, f: number, k?: boolean) => (++calls === 2 ? Promise.reject(new Error('offline')) : be.dropText(id, f, k)) };
  await uploader({ index, backend: () => api }).run();
  assert.equal(calls, 2);
  const lowered = be.stored.get(A)!.throughSeq;
  assert.ok(lowered < 260, String(lowered));
  assert.equal(index.confirmedOf(A)!.through, lowered, "the first page's answer");
});

test("a thread being cleared (`closed`): Convex holds nothing of it any more, as after a drop to -1", async () => {
  const { index, threadsDir } = setup();
  new Thread(threadsDir, A).add(user('one'), user('two'), user('three'));
  index.catchUp(A);
  const be = new FakeBackend();
  be.stored.set(A, { threadId: A, throughSeq: 0, rules: SCRUB_RULES_VERSION, rev: 1 });
  index.noteSent(A, 0);
  index.confirm([{ id: A, through: 0, rev: 1 }]);
  be.closedAdd = true;
  await uploader({ index, backend: () => be.api }).run();
  assert.ok(be.calls.includes('addText 1'), be.calls.join());
  assert.equal(index.confirmedOf(A)!.through, -1);
});

test('a thread being cleared is left a few minutes, so the rest of the backfill goes on', async () => {
  const clock = { t: T0 };
  const { index, threadsDir } = setup();
  const ids = many(threadsDir, 12, 'abab');
  for (const id of ids) index.catchUp(id);
  const be = new FakeBackend();
  be.closedAll = true;
  const u = uploader({ index, backend: () => be.api, clock });
  await u.run();
  const first = new Set(be.asked);
  clock.t += 30_000;
  await u.run();
  const second = be.asked.slice(first.size);
  assert.ok(second.length > 0 && second.every((id) => !first.has(id)), 'others asked, not the same ones');
});

test('a look on a thread being written to waits where it is and goes on, never starting over', () => {
  const { index, threadsDir, known } = setup([LATE]);
  const t = new Thread(threadsDir, A);
  for (let i = 0; i < 5; i++) t.add(user(`plain ${i}`));
  index.catchUp(A);
  index.noteSent(A, 5);
  let c = index.scanNext()!;
  const found = (x: string, b: string, af: string) => known.maskBetween(x, b, af) !== x;
  c = index.scanStep(found, c, 0);
  const at = c.next;
  // New events, read a slice at a time: part read.
  for (let i = 0; i < 5; i++) t.add(user(`more ${i}`));
  assert.equal(index.catchUp(A, [], 0).done, false);
  c = index.scanStep(found, c, 60_000);
  assert.deepEqual([c.waiting, c.done, c.next], [true, undefined, at]);
  while (!index.catchUp(A, [], 0).done);
  while (!c.done) c = index.scanStep(found, c, 60_000);
  assert.equal(index.scanNext(), undefined, 'finished, and recorded');
});

// ---- review round 6

test("a look waiting on a thread being written to doesn't hold up the others; it goes on first once its thread is read to the end", () => {
  const { index, threadsDir, known } = setup();
  const a = new Thread(threadsDir, A);
  for (let i = 0; i < 5; i++) a.add(user(`plain ${i}`));
  index.catchUp(A);
  // Went up before the value was known.
  new Thread(threadsDir, B).add(user('nothing'), user(`the password is ${LATE}`));
  index.catchUp(B);
  index.noteSent(A, 5);
  index.noteSent(B, 2);
  learn(index, known, [LATE]);
  const looks = new Looks({
    next: () => index.scanNext(),
    step: (f, c, ms) => index.scanStep(f, c, ms),
    found: (cov) => {
      const m = new KnownValues({ env: {}, folders: false });
      m.adopt(known.values().filter((v) => (index.epochOf(v) ?? 0) > cov));
      return (t, b, af) => m.maskBetween(t, b, af) !== t;
    },
  });
  assert.ok(looks.due());
  assert.equal(looks.step(0), false, "A's look, a piece in");
  // A gets new events, read a slice at a time: part read, its look parks.
  for (let i = 0; i < 5; i++) a.add(user(`more ${i}`));
  assert.equal(index.catchUp(A, [], 0).done, false);
  assert.equal(looks.step(60_000), false);
  assert.ok(looks.nextAt() !== undefined, 'parked');
  // B is looked at meanwhile, and its secret found.
  let steps = 0;
  while (looks.due() && !looks.step(60_000)) assert.ok(++steps < 100);
  assert.equal(stateOf(index, B)!.redo, 2);
  // A read to the end: its look goes on and finishes, and is recorded.
  while (!index.catchUp(A, [], 0).done);
  looks.changed(A);
  assert.ok(looks.due());
  while (!looks.step(60_000)) assert.ok(++steps < 100);
  assert.equal(index.scanNext(), undefined, 'every look through');
});

test("a part-read thread whose file can't be opened says so, to be tried again; one read whole is left as it is", () => {
  const { index, threadsDir } = setup();
  const t = new Thread(threadsDir, A);
  for (let i = 0; i < 5; i++) t.add(user(`event ${i}`));
  index.catchUp(B);
  assert.equal(index.catchUp(A, [], 0).done, false);
  fs.renameSync(t.file, `${t.file}.away`);
  assert.throws(() => index.catchUp(A, [], 0));
  fs.renameSync(`${t.file}.away`, t.file);
  index.catchUp(A);
  fs.renameSync(t.file, `${t.file}.away`);
  assert.equal(index.catchUp(A, [], 0).done, true);
});

test('a thread Convex refused is still dropped on the next look: a redo, or private since', async () => {
  const clock = { t: T0 };
  const { index, threadsDir } = setup();
  const a = new Thread(threadsDir, A);
  a.add(user('one'), user('two'), user('three'));
  new Thread(threadsDir, B).add(user('one'));
  index.catchUp(A);
  index.catchUp(B);
  const be = new FakeBackend();
  be.notMine = new Set([A, B]);
  const u = uploader({ index, backend: () => be.api, clock });
  await u.run();
  assert.deepEqual(new Set(be.asked), new Set([A, B]));
  // Convex has their rows now; A is rewound over what may be up, B made private.
  be.notMine.clear();
  be.stored.set(B, { threadId: B, throughSeq: 1, rules: SCRUB_RULES_VERSION });
  a.add({ type: 'thread.rewound', fromSeq: 2, toSeq: 3 });
  index.catchUp(A);
  index.exclude(B);
  clock.t += 60_000;
  await u.run();
  // A never had text in Convex (nothing built, no mark, not moved here):
  // its redo is done with no call. B, with a mark, is dropped.
  assert.ok(!be.calls.some((c) => c.startsWith('dropText 2')), be.calls.join());
  assert.ok(be.calls.includes('dropText 0'), be.calls.join());
  assert.equal(stateOf(index, A)!.redo, undefined);
  assert.equal(stateOf(index, A)!.refusal?.drop, undefined);
});

test("a drop Convex refuses (not this runner's thread) waits as a refusal does, and goes once it would be taken", async () => {
  const clock = { t: T0 };
  const { index, threadsDir } = setup();
  const a = new Thread(threadsDir, A);
  a.add(user('one'), user('two'), user('three'));
  index.catchUp(A);
  a.add({ type: 'thread.rewound', fromSeq: 2, toSeq: 3 });
  index.catchUp(A);
  // Some of it went up before (so it may be in Convex).
  index.noteSent(A, 3);
  const be = new FakeBackend();
  be.notMine = new Set([A]);
  const u = uploader({ index, backend: () => be.api, clock });
  const drops = () => be.calls.filter((c) => c.startsWith('dropText')).length;
  await u.run();
  assert.equal(drops(), 1);
  assert.equal(stateOf(index, A)!.refusal?.drop, true);
  for (let i = 0; i < 2; i++) {
    clock.t += 10_000;
    await u.run();
  }
  assert.equal(drops(), 1, 'not asked again each look');
  // A few minutes on, still refused: tried again a minute, two and five
  // minutes on (a move completing is picked up), then a day or more.
  for (let i = 0; i < 4; i++) {
    clock.t += 5 * 60_000;
    await u.run();
  }
  assert.equal(drops(), 4);
  assert.ok(stateOf(index, A)!.refusal!.until - clock.t >= 11 * 3600_000);
  // Its wait over, and Convex would take it now: it goes, and the refusal is forgotten.
  be.notMine.clear();
  clock.t += 25 * 3600_000;
  await u.run();
  assert.equal(drops(), 5);
  assert.equal(stateOf(index, A)!.redo, undefined);
  assert.equal(stateOf(index, A)!.refusal, undefined);
});

test('a thread found being cleared as its text goes up is left a few minutes too', async () => {
  const clock = { t: T0 };
  const { index, threadsDir } = setup();
  new Thread(threadsDir, A).add(user('one'), user('two'));
  index.catchUp(A);
  const be = new FakeBackend();
  be.stored.set(A, { threadId: A, throughSeq: 0, rules: SCRUB_RULES_VERSION });
  be.closedAdd = true;
  const u = uploader({ index, backend: () => be.api, clock });
  await u.run();
  const adds = () => be.calls.filter((c) => c.startsWith('addText')).length;
  assert.equal(adds(), 1);
  clock.t += 30_000;
  await u.run();
  assert.equal(adds(), 1);
});

test('an upload that fails as a fault of its thread uses up the share like any stretch', async () => {
  const { index, threadsDir } = setup();
  const others = many(threadsDir, 6, 'cdcd');
  for (const id of others) index.catchUp(id);
  // The newest, first in line: its first upload is turned away.
  new Thread(threadsDir, A).add(user('one'), user('two'), user('three'));
  index.catchUp(A);
  const be = new FakeBackend();
  for (const id of [A, ...others]) be.stored.set(id, { threadId: id, throughSeq: 0, rules: SCRUB_RULES_VERSION });
  let n = 0;
  be.refuseUpload = () => ++n === 1;
  await uploader({ index, backend: () => be.api, limits: { chunkChars: 1 } }).run();
  const added = be.calls.filter((c) => c.startsWith('addText')).length;
  assert.equal(added, 3, `${added} stretches after one turned away, in a look of four`);
});

// ---- stage 3, carry-overs from stage 2's last review

test('a drop refused after questions refused counts on its own: a few minutes at most, and at once when its mark shows', async () => {
  const clock = { t: T0 };
  const { index, threadsDir } = setup();
  const a = new Thread(threadsDir, A);
  a.add(user('one'), user('two'), user('three'));
  index.catchUp(A);
  const be = new FakeBackend();
  be.notMine = new Set([A]);
  const u = uploader({ index, backend: () => be.api, clock });
  for (let i = 0; i < 3; i++) {
    await u.run();
    clock.t += 25 * 3600_000;
  }
  assert.equal(be.asked.length, 3);
  assert.equal(stateOf(index, A)!.refusal!.tries, 3);
  a.add({ type: 'thread.rewound', fromSeq: 2, toSeq: 3 });
  index.catchUp(A);
  index.noteSent(A, 3);
  await u.run();
  const r = stateOf(index, A)!.refusal!;
  assert.deepEqual([r.drop, r.tries], [true, 1]);
  assert.ok(r.until - r.at <= 5 * 60_000, `${r.until - r.at}`);
  // Convex holds it as this runner's now (its mark shows): the next look drops at once.
  be.notMine.clear();
  be.stored.set(A, { threadId: A, throughSeq: 3, rules: SCRUB_RULES_VERSION });
  const drops = be.calls.filter((c) => c.startsWith('dropText')).length;
  clock.t += 10_000;
  await uploader({ index, backend: () => be.api, clock }).run();
  assert.equal(be.calls.filter((c) => c.startsWith('dropText')).length, drops + 1);
  assert.equal(stateOf(index, A)!.redo, undefined);
});

test('a drop accepted after a drop refusal lets the thread send in the same look', async () => {
  const clock = { t: T0 };
  const { index, threadsDir } = setup();
  const a = new Thread(threadsDir, A);
  a.add(user('one'), user('two'), user('three'));
  index.catchUp(A);
  a.add({ type: 'thread.rewound', fromSeq: 2, toSeq: 3 });
  index.catchUp(A);
  index.noteSent(A, 3);
  const be = new FakeBackend();
  be.notMine = new Set([A]);
  const u = uploader({ index, backend: () => be.api, clock });
  await u.run();
  assert.equal(stateOf(index, A)!.refusal?.drop, true);
  // Its refusal still stands, but its mark shows: dropped at once, and sent on in the same look.
  be.notMine.clear();
  be.stored.set(A, { threadId: A, throughSeq: 3, rules: SCRUB_RULES_VERSION });
  clock.t += 10_000;
  const from = be.calls.length;
  await uploader({ index, backend: () => be.api, clock }).run();
  const calls = be.calls.slice(from);
  assert.ok(calls.includes('dropText 2'), calls.join());
  assert.ok(calls.some((c) => c.startsWith('addText')), calls.join());
});

test('a parked look on a thread that never becomes whole gives up, nothing recorded, and is taken up again once it is', () => {
  let whole = true;
  const clock = { t: T0 };
  const cursor = (): ScanCursor => ({ n: 1, id: A, next: 1, cov: 0, epoch: 1 });
  let started = 0;
  const looks = new Looks({
    next: () => (whole ? (started++, cursor()) : undefined),
    step: (_f, c) => (whole ? { ...c, done: true } : { ...c, waiting: true }),
    found: () => () => false,
    now: () => clock.t,
  });
  assert.ok(looks.due());
  whole = false;
  let waits = 0;
  for (; waits < MAX_WAITS + 10; waits++) {
    if (!looks.due()) break;
    looks.step(50);
    clock.t += 1000;
  }
  assert.equal(waits, MAX_WAITS);
  assert.equal(looks.nextAt(), undefined, 'not parked any more');
  clock.t += 60_000;
  assert.equal(looks.due(), false, 'not taken up while part read');
  whole = true;
  looks.changed(A);
  assert.ok(looks.due());
  assert.equal(started, 2);
  assert.equal(looks.step(50), true);
});

test('a rewind with a seq below 0 redoes from 0, and the next look drops from there', async () => {
  const { index, threadsDir } = setup();
  const a = new Thread(threadsDir, A);
  a.add(user('one'), user('two'), user('three'));
  index.catchUp(A);
  const be = new FakeBackend();
  await uploader({ index, backend: () => be.api }).run();
  a.add({ type: 'thread.rewound', fromSeq: -3, toSeq: 1 });
  index.catchUp(A);
  assert.equal(stateOf(index, A)!.redo, 0);
  await uploader({ index, backend: () => be.api }).run();
  assert.ok(be.calls.includes('dropText 0'), be.calls.join());
  assert.equal(stateOf(index, A)!.redo, undefined);
});

// ---- stage 3: the limit (API 152)

test('past 65% of the limit the backfill stops while a live thread goes on, says so, and goes on once the limit is raised', async () => {
  const clock = { t: T0 };
  const { index, threadsDir } = setup();
  new Thread(threadsDir, B).add(user('from before'), user('old'));
  new Thread(threadsDir, A).add(user('being worked on'), turnEnd);
  index.catchUp(A);
  index.catchUp(B);
  const be = new FakeBackend();
  be.total = 500;
  be.limit = 700;
  const u = uploader({ index, backend: () => be.api, clock });
  u.noteEvent(A, 'turn.completed');
  clock.t += 6 * 60_000;
  await u.run();
  assert.ok(be.stored.has(A), 'the live thread went');
  assert.ok(!be.stored.has(B) && !be.asked.includes(B), 'the backfill stopped, not even asked about');
  assert.equal(u.status().state, 'stopped');
  assert.match(formatArchiveUpload(u.status()), /backfill stopped at 65%/);
  assert.match(formatArchiveUpload(u.status()), /MiB of the archive's 0\.0 MiB text limit in use/);
  const reads = be.marksCalls;
  // The owner raises the limit: seen at the next read of the usage (not every mark), within PAUSE_MS.
  be.limit = 7000;
  clock.t += 60_000;
  await u.run();
  assert.ok(!be.stored.has(B));
  clock.t += 15 * 60_000;
  await u.run();
  assert.ok(be.stored.has(B), 'the backfill goes on');
  assert.equal(u.status().state, 'up');
  assert.deepEqual([be.marksCalls, be.usageCalls], [reads, 1]);
});

test('at the limit new text pauses while a redo drops and goes again up to its high; past high waits with the rest', async () => {
  const clock = { t: T0 };
  const { index, threadsDir } = setup();
  const a = new Thread(threadsDir, A);
  for (let i = 0; i < 6; i++) a.add(user(`event ${i}`));
  index.catchUp(A);
  const be = new FakeBackend();
  const u = uploader({ index, backend: () => be.api, clock });
  await u.run();
  assert.equal(be.stored.get(A)!.high, 6);
  // More after it, a redo from 2 (a secret found), another thread new, and the deployment full.
  a.add(user('more'), user('and more'));
  index.catchUp(A);
  index.db.prepare('UPDATE threads SET redo = 2 WHERE id = ?').run(A);
  new Thread(threadsDir, B).add(user('new thread'));
  index.catchUp(B);
  be.full = true;
  for (let i = 0; i < 3; i++) {
    clock.t += 30_000;
    await u.run();
  }
  assert.ok(be.calls.includes('dropText 2'), 'the drop never waits');
  assert.deepEqual(be.resends, [`${A} 6`], 'the re-send went, as one, up to high');
  assert.equal(be.stored.get(A)!.throughSeq, 6, 'nothing past high');
  assert.ok(!be.stored.has(B));
  assert.equal(u.status().state, 'over');
  assert.match(formatArchiveUpload(u.status()), /new text paused at the archive's limit/);
  // Room again: the rest goes once the pause is over.
  be.full = false;
  clock.t += 16 * 60_000;
  await u.run();
  assert.equal(be.stored.get(A)!.throughSeq, 8);
  assert.ok(be.stored.has(B));
});

test('a drop to the start keeps the mark at -1 (152): not asked about again, and a private thread\'s drop still clears it for good', async () => {
  const clock = { t: T0 };
  const { index, threadsDir } = setup();
  const a = new Thread(threadsDir, A);
  for (let i = 0; i < 4; i++) a.add(user(`event ${i}`));
  index.catchUp(A);
  const be = new FakeBackend();
  const u = uploader({ index, backend: () => be.api, clock });
  await u.run();
  assert.equal(be.asked.length, 1);
  index.db.prepare('UPDATE threads SET redo = 0 WHERE id = ?').run(A);
  be.full = true;
  clock.t += 30_000;
  await u.run();
  assert.deepEqual(be.kept, [A]);
  assert.equal(be.asked.length, 1, 'its kept mark is Convex\'s word: not asked again');
  assert.deepEqual(be.resends, [`${A} 4`], 'and what goes again is a re-send, at the limit too');
  // Private now: dropped without keep, and Convex forgets it; marks read again don't bring it back.
  index.exclude(A);
  clock.t += 30_000;
  await u.run();
  assert.equal(be.stored.has(A), false);
  const drops = be.calls.filter((c) => c.startsWith('dropText')).length;
  clock.t += 2 * 3600_000;
  await u.run();
  assert.equal(be.calls.filter((c) => c.startsWith('dropText')).length, drops);
});

test('against a 151 backend: no high, a drop to the start forgets the mark and it goes again as new text; at its cap everything waits but the drops', async () => {
  const clock = { t: T0 };
  const { index, threadsDir } = setup();
  const a = new Thread(threadsDir, A);
  for (let i = 0; i < 4; i++) a.add(user(`event ${i}`));
  index.catchUp(A);
  const be = new FakeBackend();
  be.v152 = false;
  const u = uploader({ index, backend: () => be.api, clock });
  await u.run();
  assert.equal(be.stored.get(A)!.high, undefined);
  index.db.prepare('UPDATE threads SET redo = 0 WHERE id = ?').run(A);
  clock.t += 30_000;
  await u.run();
  assert.equal(be.stored.get(A)!.throughSeq, 4, 'gone, and sent again as new text');
  assert.equal(be.stored.get(A)!.high, undefined);
  index.db.prepare('UPDATE threads SET redo = 0 WHERE id = ?').run(A);
  be.full = true;
  clock.t += 30_000;
  await u.run();
  assert.ok(!be.stored.has(A), 'dropped');
  assert.deepEqual(be.resends, []);
  assert.equal(u.status().state, 'over');
});

test('tb archive limits reads a size as the owner writes it, and says the limit, the use and the 65% line', () => {
  const G = 1024 ** 3;
  assert.deepEqual(['10G', '650M', '650MiB', '1.5g', '2048', ' 1 T '].map(parseSize), [10 * G, 650 * 1024 ** 2, 650 * 1024 ** 2, 1.5 * G, 2048, 1024 * G]);
  for (const bad of ['', 'ten', '10X', '-1G', '1e9', '10ib', '10 iB', 'G']) assert.equal(parseSize(bad), undefined, bad);
  assert.deepEqual(['10b', '10 KB', '3gib'].map(parseSize), [10, 10 * 1024, 3 * G]);
  const text = formatArchiveLimits({ text: 650 * 1024 ** 2, isDefault: true, textTotal: 455 * 1024 ** 2, min: 64 * 1024 ** 2, max: 1024 * G });
  assert.match(text, /650 MiB \(the default\)/);
  assert.match(text, /455 MiB \(70%\)/);
  assert.match(text, /backfill stops at 65% \(422\.5 MiB\)/);
});

// ---- stage 3 A1 review: drops Convex refuses, re-sends at the route, the margin

const dropCalls = (be: FakeBackend) => be.calls.filter((c) => c.startsWith('dropText')).length;

test('a redo of a thread Convex may hold text of still drops: one moved here, or one whose index was made again but whose mark Convex has', async () => {
  const clock = { t: T0 };
  const { index, threadsDir } = setup();
  // Moved here: the other runner's text may be there, whatever this index sent.
  new Thread(threadsDir, A).add(user('before'), { type: 'system.note', text: 'Moved from Laptop to Mini, in /x.' }, user('after'), { type: 'thread.rewound', fromSeq: 0, toSeq: 0 });
  index.catchUp(A);
  // Made again (nothing sent, as it knows), but Convex has this runner's mark.
  new Thread(threadsDir, B).add(user('one'), user('two'), { type: 'thread.rewound', fromSeq: 1, toSeq: 1 });
  index.catchUp(B);
  assert.deepEqual([stateOf(index, B)!.sent, stateOf(index, A)!.redo, stateOf(index, B)!.redo], [-1, 0, 1]);
  assert.ok(stateOf(index, A)!.movedIn > 0);
  const be = new FakeBackend();
  be.stored.set(B, { threadId: B, throughSeq: 1, rules: SCRUB_RULES_VERSION, high: 1 });
  await uploader({ index, backend: () => be.api, clock }).run();
  assert.ok(be.calls.includes('dropText 0'), be.calls.join());
  assert.ok(be.calls.includes('dropText 1'), be.calls.join());
});

test("a drop refused with a mark cached isn't tried every look: at most once a marks read while Convex shows it, and backing off to days once it doesn't", async () => {
  const clock = { t: T0 };
  const { index, threadsDir } = setup();
  const a = new Thread(threadsDir, A);
  a.add(user('one'), user('two'), user('three'));
  index.catchUp(A);
  const be = new FakeBackend();
  const u = uploader({ index, backend: () => be.api, clock });
  await u.run();
  assert.ok(be.stored.has(A));
  // Moved away (Convex's mark still says this runner's until the move moves it), and a redo.
  be.notMine.add(A);
  a.add({ type: 'thread.rewound', fromSeq: 1, toSeq: 2 });
  index.catchUp(A);
  await u.run();
  assert.equal(dropCalls(be), 1);
  for (let i = 0; i < 10; i++) {
    clock.t += 30_000;
    await u.run();
  }
  assert.ok(dropCalls(be) <= 3, `${dropCalls(be)} drops in five minutes`);
  // While Convex shows this runner's mark: once a marks read (hourly, and one more soon after the first refusal).
  for (let i = 0; i < 10 * 120; i++) {
    clock.t += 30_000;
    await u.run();
  }
  assert.ok(dropCalls(be) <= 3 + 2 + 10, `${dropCalls(be)} drops in ten hours`);
  // Convex has no mark of this runner's for it any more: a few minutes' tries are spent, then a day doubling to 16.
  be.stored.delete(A);
  const was = dropCalls(be);
  for (let i = 0; i < 4 * 90; i++) {
    clock.t += 6 * 3600_000;
    await u.run();
  }
  assert.ok(dropCalls(be) - was <= 9, `${dropCalls(be) - was} drops in 90 days`);
  const before = dropCalls(be);
  for (let i = 0; i < 4 * 60; i++) {
    clock.t += 6 * 3600_000;
    await u.run();
  }
  assert.ok(dropCalls(be) - before <= 8, `${dropCalls(be) - before} drops in 60 days`);
});

test('a refused drop whose tries are spent goes at the first marks read that shows its mark once Convex would take it', async () => {
  const clock = { t: T0 };
  const { index, threadsDir } = setup();
  const a = new Thread(threadsDir, A);
  a.add(user('one'), user('two'), user('three'));
  index.catchUp(A);
  const be = new FakeBackend();
  const u = uploader({ index, backend: () => be.api, clock });
  await u.run();
  be.notMine.add(A);
  a.add({ type: 'thread.rewound', fromSeq: 1, toSeq: 2 });
  index.catchUp(A);
  // Refused through its short tries: its next wait is half a day or more.
  for (let i = 0; i < 30; i++) {
    clock.t += 30_000;
    await u.run();
  }
  assert.ok(stateOf(index, A)!.refusal!.tries >= 4 && stateOf(index, A)!.refusal!.until - clock.t > 11 * 3600_000);
  // The move completes: within the hour's marks read, it's dropped.
  be.notMine.clear();
  for (let i = 0; i < 70 * 2 && stateOf(index, A)!.redo !== undefined; i++) {
    clock.t += 30_000;
    await u.run();
  }
  assert.equal(stateOf(index, A)!.redo, undefined, 'dropped within the hour');
  assert.equal(stateOf(index, A)!.refusal, undefined);
});

test('a drop refused for a thread that had a mark reads the marks again a few minutes on, once', async () => {
  const clock = { t: T0 };
  const { index, threadsDir } = setup();
  const a = new Thread(threadsDir, A);
  a.add(user('one'), user('two'), user('three'));
  index.catchUp(A);
  const be = new FakeBackend();
  const u = uploader({ index, backend: () => be.api, clock });
  await u.run();
  const reads = be.marksCalls;
  be.notMine.add(A);
  a.add({ type: 'thread.rewound', fromSeq: 1, toSeq: 2 });
  index.catchUp(A);
  for (let i = 0; i < 40; i++) {
    clock.t += 30_000;
    await u.run();
  }
  assert.equal(be.marksCalls, reads + 1, 'one read ten minutes on, then the hourly ones');
});

test("a private thread whose drop Convex refuses while it holds the thread's mark is tried each marks read, never left a day", async () => {
  const clock = { t: T0 };
  const { index, threadsDir } = setup();
  new Thread(threadsDir, A).add(user('one'), user('two'));
  index.catchUp(A);
  const be = new FakeBackend();
  const u = uploader({ index, backend: () => be.api, clock, mine: () => new Set([A]) });
  await u.run();
  be.notMine.add(A);
  index.exclude(A);
  for (let i = 0; i < 20; i++) {
    clock.t += 30_000;
    await u.run();
  }
  assert.ok(dropCalls(be) <= 4, `${dropCalls(be)} drops in ten minutes`);
  // Hours on, still refused: once a marks read, not every look.
  for (let i = 0; i < 6 * 120; i++) {
    clock.t += 30_000;
    await u.run();
  }
  assert.ok(dropCalls(be) <= 4 + 2 + 6, `${dropCalls(be)} drops in six hours`);
  // Convex would take it now: gone within the hour, and cleared for good.
  be.notMine.clear();
  for (let i = 0; i < 70 * 2 && be.stored.has(A); i++) {
    clock.t += 30_000;
    await u.run();
  }
  assert.equal(be.stored.has(A), false, 'dropped within the hour');
});

test("a private thread's drop refused again and again is never taken as nothing to drop: its minutes' tries go, the extra marks read once", async () => {
  const clock = { t: T0 };
  const { index, threadsDir } = setup();
  new Thread(threadsDir, A).add(user('one'), user('two'));
  index.catchUp(A);
  const be = new FakeBackend();
  const u = uploader({ index, backend: () => be.api, clock, mine: () => new Set([A]) });
  await u.run();
  const reads = be.marksCalls;
  be.notMine.add(A);
  index.exclude(A);
  // Refused at once, then at its one, two and five minutes (spread to half of each): all before nine minutes.
  for (let i = 0; i < 18; i++) {
    await u.run();
    clock.t += 30_000;
  }
  assert.equal(dropCalls(be), 4, 'refused, then tried at a minute, two and five');
  assert.ok(index.unclearedIds().includes(A), 'Convex still holds its text: not cleared');
  // Half an hour on: the one extra read (ten minutes on), not one for each refusal.
  for (let i = 0; i < 42; i++) {
    await u.run();
    clock.t += 30_000;
  }
  assert.equal(be.marksCalls, reads + 1);
  assert.ok(index.unclearedIds().includes(A));
  be.notMine.clear();
  for (let i = 0; i < 70 * 2 && be.stored.has(A); i++) {
    clock.t += 30_000;
    await u.run();
  }
  assert.equal(be.stored.has(A), false);
  assert.equal(index.unclearedIds().includes(A), false, 'cleared once dropped');
});

test("a private thread's drop refusal that ends without its drop (its mark gone from Convex's read) is forgotten: a later one starts at its minutes again", async () => {
  const clock = { t: T0 };
  const { index, threadsDir } = setup();
  new Thread(threadsDir, A).add(user('one'));
  index.catchUp(A);
  const be = new FakeBackend();
  const u = uploader({ index, backend: () => be.api, clock, mine: () => new Set([A]) });
  await u.run();
  const mark = be.stored.get(A)!;
  const look = async (minutes: number) => {
    for (let i = 0; i < minutes * 2; i++) {
      clock.t += 30_000;
      await u.run();
    }
  };
  // Private: dropped and cleared for good.
  index.exclude(A);
  await look(1);
  assert.equal(be.stored.has(A), false);
  assert.equal(index.unclearedIds().includes(A), false);
  // A mark of this runner's for it again in Convex (a move back stuck), refused: through its minutes' tries.
  // Until its first refusal, at the next marks read; then the twelve minutes after.
  const refusedNow = async () => {
    const was = dropCalls(be);
    for (let i = 0; i < 2 * 70 && dropCalls(be) === was; i++) await look(0.5);
    return dropCalls(be);
  };
  be.stored.set(A, mark);
  be.notMine.add(A);
  const first = await refusedNow();
  await look(12);
  assert.ok(dropCalls(be) - first >= 3, `${dropCalls(be) - first}`);
  // Its mark gone from what Convex reads: not due, the refusal over.
  be.stored.delete(A);
  await look(61);
  // Then back again, still refused: a fresh refusal, its minutes again, not a day's wait.
  be.stored.set(A, mark);
  const was = await refusedNow();
  await look(12);
  assert.ok(dropCalls(be) - was >= 3, `${dropCalls(be) - was} calls in the minutes after it showed again`);
});

test('a marks read cut off vouches for nothing for a private thread: a refused drop with no mark read is tried again, not cleared', async () => {
  const clock = { t: T0 };
  const { index, threadsDir } = setup();
  new Thread(threadsDir, A).add(user('one'));
  index.catchUp(A);
  const be = new FakeBackend();
  await uploader({ index, backend: () => be.api, clock }).run();
  index.exclude(A);
  be.notMine.add(A);
  // A runner with more marks than it reads: A's isn't among those read.
  const api = be.api;
  let full = false;
  const cut = () => (full ? api : { ...api, marks: async () => ({ ...(await api.marks()), marks: [], next: 'more' }) });
  const u = uploader({ index, backend: cut, clock, mine: () => new Set([A]) });
  await u.run();
  assert.equal(dropCalls(be), 1);
  assert.ok(index.unclearedIds().includes(A), 'not cleared on a cut-off read');
  clock.t += 2 * 3600_000;
  await u.run();
  assert.equal(dropCalls(be), 2, 'tried again');
  // A complete read after the refusal, none of this runner's for it (Convex says so): cleared with no call.
  be.stored.delete(A);
  full = true;
  clock.t += 2 * 3600_000;
  await u.run();
  assert.equal(dropCalls(be), 2, 'no call');
  assert.equal(index.unclearedIds().includes(A), false);
});

test("an older-rules drop Convex refuses keeps its count and reads the marks early once, not every ten minutes; a question refused after waits as a question", async () => {
  const clock = { t: T0 };
  const { index, threadsDir } = setup();
  new Thread(threadsDir, A).add(user('one'), user('two'), user('three'));
  index.catchUp(A);
  const be = new FakeBackend();
  const u = uploader({ index, backend: () => be.api, clock });
  await u.run();
  // Its mark (as Convex reads it next) under older rules, and the thread on its way to another runner.
  be.stored.set(A, { ...be.stored.get(A)!, rules: SCRUB_RULES_VERSION - 1 });
  be.notMine.add(A);
  clock.t += 61 * 60_000;
  await u.run();
  assert.deepEqual([stateOf(index, A)!.refusal!.drop, stateOf(index, A)!.refusal!.tries], [true, 1]);
  const reads = be.marksCalls;
  for (let i = 0; i < 6 * 60; i++) {
    clock.t += 30_000;
    await u.run();
  }
  assert.ok(be.marksCalls <= reads + 1 + 3, `${be.marksCalls - reads} reads in three hours`);
  const r = stateOf(index, A)!.refusal!;
  assert.equal(r.drop, true, 'still a drop refusal');
  assert.ok(r.tries >= 4, `tries ${r.tries}`);
  // Its mark gone from what Convex reads (moved on), so no drop is due: the
  // thread is asked about, and refused, on the question's own schedule.
  const mark = be.stored.get(A)!;
  be.stored.delete(A);
  const asked = be.asked.length;
  for (let i = 0; i < 40 && be.asked.length === asked; i++) {
    clock.t += 6 * 3600_000;
    await u.run();
  }
  assert.ok(be.asked.length > asked, 'asked');
  const q = stateOf(index, A)!.refusal!;
  assert.deepEqual([q.drop, q.tries], [undefined, 1]);
  assert.ok(q.until - q.at <= 5 * 60_000, 'a question waits as a question does');
  // Back with its older-rules mark: a fresh refusal, with its own early read (the old one was given back), and no more.
  be.stored.set(A, mark);
  for (let i = 0; i < 2 * 120 && !stateOf(index, A)!.refusal?.drop; i++) {
    clock.t += 30_000;
    await u.run();
  }
  assert.equal(stateOf(index, A)!.refusal!.tries, 1);
  const fresh = be.marksCalls;
  for (let i = 0; i < 24; i++) {
    clock.t += 30_000;
    await u.run();
  }
  assert.equal(be.marksCalls, fresh + 1, 'its early read');
  const again = be.marksCalls;
  for (let i = 0; i < 2 * 120; i++) {
    clock.t += 30_000;
    await u.run();
  }
  assert.equal(stateOf(index, A)!.refusal!.drop, true);
  assert.ok(be.marksCalls <= again + 1 + 2, `${be.marksCalls - again} reads in two hours`);
});

test("the upload against a backend with stage 3's groundwork: the new answer fields change nothing, and it never asks for numbers (a build does, from 154)", async () => {
  const run = async (extra: boolean) => {
    const clock = { t: T0 };
    const { index, threadsDir } = setup();
    const a = new Thread(threadsDir, A);
    a.add(user('one'), user('two'), user('three'));
    new Thread(threadsDir, B).add(user('private soon'));
    index.catchUp(A);
    index.catchUp(B);
    const be = new FakeBackend();
    const api = be.api;
    const more = { rev: 7, num: 3, holes: [{ from: 0, to: 0 }] };
    const usage = <U extends { limit?: number; cap: number }>(u: U | undefined) => (u ? { ...u, indexBytes: 4096, indexFiles: 1, indexCeiling: Math.floor(1.1 * (u.limit ?? u.cap)) } : u);
    const used: string[] = [];
    const stage3: ArchiveTextBackend = {
      ...api,
      addText: async (x) => {
        const r = await api.addText(x);
        return 'ok' in r ? { ...r, ...more, usage: usage(r.usage)! } : r;
      },
      dropText: async (t, f, k) => {
        const r = await api.dropText(t, f, k);
        return 'refused' in r ? r : { ...r, rev: 7, num: 3 };
      },
      marks: async (c) => {
        const r = await api.marks(c);
        return { ...r, marks: r.marks.map((m) => ({ ...m, rev: 7, num: 3 })), usage: usage(r.usage) };
      },
      thread: async (t) => {
        const r = await api.thread(t);
        return 'throughSeq' in r ? { ...r, rev: 7, num: 3 } : r;
      },
    };
    // Whatever it reaches for is seen: `nums` is never among it.
    const watched = new Proxy(extra ? stage3 : api, { get: (o, k) => (used.push(String(k)), Reflect.get(o, k)) });
    const u = uploader({ index, backend: () => watched, clock, mine: () => new Set([A, B]) });
    await u.run();
    a.add({ type: 'thread.rewound', fromSeq: 1, toSeq: 2 }, user('four'));
    index.catchUp(A);
    index.exclude(B);
    clock.t += 61 * 60_000;
    await u.run();
    return { calls: be.calls, stored: [...be.stored.values()], texts: [...be.texts(A)], used: [...new Set(used)].sort() };
  };
  const plain = await run(false);
  const stage3 = await run(true);
  assert.deepEqual(stage3, plain);
  assert.ok(!plain.used.includes('nums'), plain.used.join());
  assert.ok(plain.calls.includes('dropText 0') && plain.calls.includes('dropText 1'), plain.calls.join());
  // The runner's Convex client has the call only for a backend of 154 or later: a 153 one is old.
  const sync = fs.readFileSync(new URL('../../src/sync.ts', import.meta.url), 'utf8');
  assert.match(sync, /backendApiVersion >= ARCHIVE_NUMS_API_VERSION \? \{ nums: .*'archive:nums'/);
  assert.match(sync, /const ARCHIVE_NUMS_API_VERSION = 154;/);
});

test("every answer of Convex's reaches the index (confirm): an ok with its stretch, and after a lost answer the next marks read", async () => {
  const clock = { t: T0 };
  const { index, threadsDir } = setup();
  const a = new Thread(threadsDir, A);
  a.add(user('one'), user('two'), user('three'));
  index.catchUp(A);
  const be = new FakeBackend();
  const api = be.api;
  let lose = false;
  const u = uploader({
    index,
    clock,
    backend: () => ({
      ...api,
      addText: async (x) => {
        const r = await api.addText(x);
        if (lose) throw new Error('the answer was lost');
        return r;
      },
    }),
  });
  await u.run();
  assert.deepEqual(index.confirmedOf(A), { through: 3, high: 3, rev: 1, holes: [] });
  assert.equal(index.dirtyPeriods().length, 1, "the ok's stretch");
  index.db.exec('DELETE FROM dirt');
  a.add(user('four'));
  index.catchUp(A);
  lose = true;
  await u.run().catch(() => undefined);
  lose = false;
  assert.equal(index.confirmedOf(A)!.through, 3, 'nothing heard');
  clock.t += 61 * 60_000;
  await u.run();
  assert.deepEqual([index.confirmedOf(A)!.through, index.confirmedOf(A)!.rev], [4, 2]);
  assert.equal(index.dirtyPeriods().length, 1, 'touched by the marks read');
});

test("a re-send the route turns away as over pauses every send, and its body isn't sent again each look", async () => {
  const clock = { t: T0 };
  const { index, threadsDir } = setup();
  const a = new Thread(threadsDir, A);
  for (let i = 0; i < 6; i++) a.add(user(`event ${i}`));
  index.catchUp(A);
  const be = new FakeBackend();
  const u = uploader({ index, backend: () => be.api, clock });
  await u.run();
  assert.ok(be.sizes.every((n) => typeof n === 'number' && n > 0), 'each ticket says its file\'s size');
  index.db.prepare('UPDATE threads SET redo = 2 WHERE id = ?').run(A);
  be.full = true;
  be.routeFull = true;
  const uploads = () => be.calls.filter((c) => c === 'upload').length;
  const was = uploads();
  for (let i = 0; i < 4; i++) {
    clock.t += 30_000;
    await u.run();
  }
  assert.ok(be.calls.includes('dropText 2'));
  assert.equal(uploads(), was + 1, 'the re-send went once, then waited');
  assert.equal(u.status().all, true);
  assert.match(formatArchiveUpload(u.status()), /re-sends too, drops go on/);
  // Room again: once the pause is over, it goes.
  be.full = false;
  be.routeFull = false;
  clock.t += 16 * 60_000;
  await u.run();
  assert.equal(be.stored.get(A)!.throughSeq, 6);
  assert.equal(u.status().all, undefined);
});

test('too many uploads this hour pauses re-sends as well as new text', async () => {
  const clock = { t: T0 };
  const { index, threadsDir } = setup();
  new Thread(threadsDir, A).add(user('one'));
  index.catchUp(A);
  const be = new FakeBackend();
  be.fail = 'rateLimited';
  const u = uploader({ index, backend: () => be.api, clock });
  await u.run();
  assert.deepEqual([u.status().state, u.status().all], ['over', true]);
});

test('a re-send answered stale while new text waits asks again at once, not at the next read of the marks', async () => {
  const clock = { t: T0 };
  const { index, threadsDir } = setup();
  const a = new Thread(threadsDir, A);
  for (let i = 0; i < 7; i++) a.add(user(`event ${i}`));
  index.catchUp(A);
  index.noteSent(A, 6);
  const be = new FakeBackend();
  // Its text dropped (kept mark), the backfill stopped; Convex holds 0..2 again by the time it sends.
  be.stored.set(A, { threadId: A, throughSeq: -1, high: 6, rules: SCRUB_RULES_VERSION });
  be.total = 500;
  be.limit = 700;
  const api = be.api;
  const u = uploader({
    index,
    clock,
    backend: () => ({
      ...api,
      marks: async () => {
        const r = await api.marks();
        be.stored.set(A, { threadId: A, throughSeq: 2, high: 6, rules: SCRUB_RULES_VERSION });
        return r;
      },
    }),
  });
  await u.run();
  clock.t += 30_000;
  await u.run();
  assert.equal(be.stored.get(A)!.throughSeq, 6, be.calls.join());
});

test('the backfill stops as soon as an answer says 65%, not a few stretches later', async () => {
  const { index, threadsDir } = setup();
  const b = new Thread(threadsDir, B);
  for (let i = 0; i < 8; i++) b.add(user(`old event ${i} ${'x'.repeat(200)}`));
  index.catchUp(B);
  const be = new FakeBackend();
  be.stored.set(B, { threadId: B, throughSeq: -1, rules: SCRUB_RULES_VERSION });
  be.limit = 100_000;
  be.total = 64_999;
  be.grow = true;
  await uploader({ index, backend: () => be.api, limits: { chunkChars: 1 } }).run();
  assert.equal(be.calls.filter((c) => c.startsWith('addText')).length, 1);
});

test('against a 151 backend the backfill has no 65% stop', async () => {
  const { index, threadsDir } = setup();
  new Thread(threadsDir, B).add(user('from before'));
  index.catchUp(B);
  const be = new FakeBackend();
  be.v152 = false;
  be.total = 600;
  be.limit = 700;
  await uploader({ index, backend: () => be.api }).run();
  assert.ok(be.stored.has(B));
});

test("a rewind's fractional fromSeq is a whole seq", () => {
  const { index, threadsDir } = setup();
  const t = new Thread(threadsDir, A);
  t.add(user('one'), user('two'), user('three'), { type: 'thread.rewound', fromSeq: 1.5, toSeq: 2 });
  index.catchUp(A);
  assert.equal(stateOf(index, A)!.redo, 1);
});

test("while new text waits, a thread with no mark is asked about once, not hourly, and one with nothing of this runner's to send again isn't", async () => {
  const clock = { t: T0 };
  const { index, threadsDir } = setup();
  // A sent before (sent 2) but Convex has no mark for it; B moved here, never uploaded by this runner.
  new Thread(threadsDir, A).add(user('one'), user('two'), user('three'));
  index.catchUp(A);
  index.noteSent(A, 2);
  new Thread(threadsDir, B).add(user('before'), { type: 'system.note', text: 'Moved from Laptop to Mini, in /x.' }, user('after'));
  index.catchUp(B);
  const be = new FakeBackend();
  // The backfill stopped: only re-sends go.
  be.total = 500;
  be.limit = 700;
  const u = uploader({ index, backend: () => be.api, clock });
  for (let i = 0; i < 6 * 120; i++) {
    await u.run();
    clock.t += 30_000;
  }
  assert.deepEqual(be.asked, [A], `${be.asked.length} questions in six hours`);
});

test('marks cut off at MARK_PAGES vouch for nothing: a redo of a thread never sent still drops', async () => {
  const { index, threadsDir } = setup();
  const a = new Thread(threadsDir, A);
  a.add(user('one'), user('two'), { type: 'thread.rewound', fromSeq: 1, toSeq: 1 });
  index.catchUp(A);
  const be = new FakeBackend();
  const api = be.api;
  // A runner with more marks than the runner reads.
  await uploader({ index, backend: () => ({ ...api, marks: async () => ({ ...(await api.marks()), next: 'more' }) }) }).run();
  assert.ok(be.calls.includes('dropText 1'), be.calls.join());
});

test("a stretch whose uploads are gone before it's recorded is that thread's fault, not the look's", async () => {
  const { index, threadsDir } = setup();
  new Thread(threadsDir, A).add(user('one'));
  new Thread(threadsDir, B).add(user('two'));
  index.catchUp(A);
  index.catchUp(B);
  const be = new FakeBackend();
  const api = be.api;
  const u = uploader({
    index,
    backend: () => ({
      ...api,
      addText: async (a) => {
        if (a.threadId === A) throw Object.assign(new Error("name a file it didn't upload"), { data: { kind: 'forbidden' } });
        return api.addText(a);
      },
    }),
  });
  await u.run();
  assert.ok(be.stored.has(B));
  assert.notEqual(u.status().state, 'error');
  assert.equal(u.status().skipped, 1);
});

// ---- A5: cuts applied in the order they were made

type Posted = { kind: string; threadId?: string; threads?: { id: string; cuts: { from: number; to: number }[] }[]; hold?: string[] };
// Every message the runner side posts to the index worker from now on.
function postsOf(c: Awaited<ReturnType<typeof twoUploaded>>): Posted[] {
  const posted: Posted[] = [];
  const side = c.inner.index as unknown as { post: (ask: Posted) => void };
  const post = side.post.bind(side);
  side.post = (ask) => {
    posted.push(ask);
    post(ask);
  };
  return posted;
}

// `change` made (and awaited) once, as the first wait on the folders' secrets that `when` says is the one ends.
function duringWait(c: Awaited<ReturnType<typeof twoUploaded>>, when: () => boolean, change: () => unknown): () => boolean {
  const settled = c.known.settled.bind(c.known);
  let armed = true;
  c.known.settled = async (ms) => {
    const mine = armed && when();
    const r = await settled(ms);
    if (mine) {
      armed = false;
      await change();
    }
    return r;
  };
  return () => !armed;
}

const CUT = [{ from: 2, to: 2 }];
const cutA = (c: Awaited<ReturnType<typeof twoUploaded>>) => c.recs.set(A, { ...meta(A), withheldSeqs: [2] });

// A's row in the local index: the cuts it was last read with.
function rowCuts(home: string, id: string): string {
  const db = new DatabaseSync(path.join(home, 'archive-search', 'index.db'), { readOnly: true });
  try {
    return (db.prepare('SELECT cuts FROM threads WHERE id = ?').get(id) as { cuts: string | null } | undefined)?.cuts ?? '[]';
  } finally {
    db.close();
  }
}

async function idle(c: Awaited<ReturnType<typeof twoUploaded>>): Promise<void> {
  await until(async () => (await c.inner.index.call<{ pending: number }>({ kind: 'status' }, 10_000)).pending === 0, 'nothing pending');
}

for (const how of ['a cut', 'made private', 'moved to another folder'] as const) {
  test(`A5: ${how} while a flush waits on the folders' secrets: what's posted is as it is after the wait`, async () => {
    const c = await twoUploaded();
    const posted = postsOf(c);
    const x = c.inner as unknown as { taken: Set<string>; dirty: Set<string> };
    try {
      const fired = duringWait(
        c,
        () => x.taken.has(A),
        () => {
          if (how === 'a cut') cutA(c);
          else if (how === 'made private') {
            c.recs.delete(A);
            c.privateNow.add(A);
          } else c.recs.set(A, { ...meta(A), cwd: '/tmp/elsewhere' });
        },
      );
      heardA(c);
      await c.inner.flush();
      assert.ok(fired(), 'changed during the wait');
      const ups = posted.flatMap((p) => (p.kind === 'update' ? (p.threads ?? []) : [])).filter((t) => t.id === A);
      if (how === 'a cut') {
        assert.deepEqual(ups.map((t) => t.cuts), [CUT], 'the cut, never the cuts from before it');
        await idle(c);
        assert.equal(rowCuts(c.home, A), JSON.stringify(CUT));
      } else if (how === 'made private') {
        assert.deepEqual(ups, [], 'not posted');
        assert.ok(posted.some((p) => p.kind === 'exclude' && p.threadId === A), 'out for good');
      } else {
        assert.deepEqual(ups, [], 'not posted with the old folder read');
        assert.ok(x.dirty.has(A), 'marked again, for its new folder');
      }
    } finally {
      await c.s.close();
    }
  });
}

test("A5: a cut made while reconcile waits on the folders' secrets is what its list posts, and a stale list can't undo it", async () => {
  const c = await twoUploaded();
  const posted = postsOf(c);
  const x = c.inner as unknown as { reconcile: () => Promise<void>; reconciling: boolean };
  try {
    // The cut made and sent (its own flush, done) while the list waits: the update's posted before the list.
    const fired = duringWait(
      c,
      () => x.reconciling,
      async () => {
        cutA(c);
        heardA(c);
        await c.inner.flush();
        assert.ok(posted.some((p) => p.kind === 'update' && p.threads!.some((t) => t.id === A)), 'sent first');
      },
    );
    await x.reconcile();
    assert.ok(fired());
    const lists = posted.filter((p) => p.kind === 'threads');
    assert.equal(lists.length, 1);
    assert.deepEqual(lists[0]!.threads!.find((t) => t.id === A)?.cuts, CUT);
    await idle(c);
    assert.equal(rowCuts(c.home, A), JSON.stringify(CUT), 'read with the cut, not put back');
  } finally {
    await c.s.close();
  }
});

test("A5: a thread moved to another folder while reconcile waits is held, not posted as read", async () => {
  const c = await twoUploaded();
  const posted = postsOf(c);
  const x = c.inner as unknown as { reconcile: () => Promise<void>; reconciling: boolean; held: Set<string> };
  try {
    duringWait(
      c,
      () => x.reconciling,
      () => c.recs.set(A, { ...meta(A), cwd: '/tmp/elsewhere' }),
    );
    await x.reconcile();
    const list = posted.find((p) => p.kind === 'threads')!;
    assert.deepEqual(list.hold, [A]);
    assert.ok(x.held.has(A));
  } finally {
    await c.s.close();
  }
});

test("A5: a cut made while read_thread waits on the folders' secrets is what it catches up with", async () => {
  const c = await twoUploaded();
  const asked: { kind: string; cuts?: unknown }[] = [];
  const call = c.inner.index.call.bind(c.inner.index);
  c.inner.index.call = (ask, ms) => (asked.push(ask as { kind: string }), call(ask, ms));
  let reading = false;
  try {
    const fired = duringWait(
      c,
      () => reading,
      () => cutA(c),
    );
    reading = true;
    await c.s.range(A, { fromSeq: 1 });
    assert.ok(fired());
    assert.deepEqual(asked.filter((a) => a.kind === 'catchUp').map((a) => a.cuts), [CUT]);
  } finally {
    await c.s.close();
  }
});

test('A5: read_thread finishing with older cuts leaves a newer update standing: the cut is applied, its redo once', async () => {
  const c = await twoUploaded();
  const side = c.inner.index as unknown as { post: (ask: unknown) => void };
  try {
    await idle(c);
    c.mark('log');
    // read_thread's catch-up asked for with A's cuts as they were, held a moment; the cut's update behind it.
    c.mark('stall');
    const asked = c.inner.index.call<{ done: boolean }>({ kind: 'catchUp', threadId: A, cuts: [], maxMs: 20_000 }, 30_000);
    side.post({ kind: 'update', threads: [{ id: A, cuts: CUT }] });
    await until(async () => (await c.inner.index.call<{ pending: number }>({ kind: 'status' }, 10_000)).pending === 1, 'queued');
    c.unmark('stall');
    assert.ok((await asked).done);
    await idle(c);
    assert.equal(rowCuts(c.home, A), JSON.stringify(CUT), 'the cut applied');
    assert.equal(c.cutChanges(), 1, 'one redo');
  } finally {
    c.unmark('stall');
    await c.s.close();
  }
});

test('A5: read_thread with newer cuts, then the older live entry queued before it: the cuts stay, no second redo', async () => {
  const c = await twoUploaded();
  const side = c.inner.index as unknown as { post: (ask: unknown) => void };
  try {
    await idle(c);
    c.mark('log');
    c.mark('stall');
    side.post({ kind: 'update', threads: [{ id: A, cuts: [] }] });
    const asked = c.inner.index.call<{ done: boolean }>({ kind: 'catchUp', threadId: A, cuts: CUT, maxMs: 20_000 }, 30_000);
    await until(async () => (await c.inner.index.call<{ pending: number }>({ kind: 'status' }, 10_000)).pending === 1, 'queued');
    c.unmark('stall');
    assert.ok((await asked).done);
    await idle(c);
    assert.equal(rowCuts(c.home, A), JSON.stringify(CUT), 'not put back');
    assert.equal(c.cutChanges(), 1, 'one redo');
  } finally {
    c.unmark('stall');
    await c.s.close();
  }
});

for (const how of ['dropped', 'excluded', 'left off the list'] as const) {
  test(`A5: a thread ${how} while queued leaves nothing behind: no queue entry, and a read under way doesn't bring it back`, async () => {
    const c = await twoUploaded();
    const side = c.inner.index as unknown as { post: (ask: unknown) => void };
    try {
      await idle(c);
      c.mark('stall');
      side.post({ kind: 'update', threads: [{ id: A, cuts: CUT }] });
      const asked = c.inner.index.call<{ done: boolean }>({ kind: 'catchUp', threadId: A, cuts: CUT, maxMs: 20_000 }, 30_000);
      if (how === 'left off the list') side.post({ kind: 'threads', threads: [{ id: B, cuts: [] }] });
      else side.post({ kind: how === 'dropped' ? 'drop' : 'exclude', threadId: A });
      // Answered in turn: the worker has had the drop by then.
      assert.equal((await c.inner.index.call<{ pending: number }>({ kind: 'status' }, 10_000)).pending, 0, 'no queue entry');
      c.unmark('stall');
      await asked;
      await idle(c);
      const st = await c.inner.index.call<{ threads: { id: string }[] }>({ kind: 'uploadState' }, 10_000);
      assert.ok(!st.threads.some((t) => t.id === A), 'no row read back in');
    } finally {
      c.unmark('stall');
      await c.s.close();
    }
  });
}

// ---- A5: the small items from A4's last review

test("a flush that throws, all it took left out meanwhile, still leaves a timer for what was heard while it ran", async () => {
  const c = await twoUploaded();
  const posted = postsOf(c);
  try {
    const x = c.s as unknown as { flushIds: (ids: string[]) => Promise<void> };
    const flushIds = x.flushIds.bind(c.s);
    x.flushIds = async () => {
      x.flushIds = flushIds;
      // A made private, and B heard of, while it ran.
      c.privateNow.add(A);
      c.inner.exclude(A);
      const seq = c.b.add(agent('more words'));
      c.inner.notify({ method: 'thread.event', params: { threadId: B, event: { seq, type: 'assistant.text' } } });
      throw new Error('database or disk is full');
    };
    heardA(c);
    await assert.rejects(c.inner.flush(), /disk is full/);
    await until(() => posted.some((p) => p.kind === 'update' && p.threads!.some((t) => t.id === B)), "B's update sent");
  } finally {
    await c.s.close();
  }
});

test('a thread whose last line is half written is built on the first try', async () => {
  const c = await twoUploaded();
  try {
    // Half a line, as the runner may have it mid-write, read past as far as it goes.
    fs.appendFileSync(c.a.file, '{"seq":4,"type":"assistant.te');
    heardA(c);
    await c.inner.flush();
    await idle(c);
    const r = await c.s.build({ keep: c.keep });
    assert.ok('periods' in r && r.total!.retried === 0, JSON.stringify(r));
    assert.deepEqual(await wordIn(c.keep, r, 'alpha'), [1]);
  } finally {
    await c.s.close();
  }
});

test("the wait to end answers at its limit while the pump sleeps after a look that threw (30 s), and its worker isn't ended as stuck", async () => {
  // While `look-throw` is marked: a look is due, and its every step throws.
  const looksAt = new URL('../../src/archive-looks.ts', import.meta.url).href;
  const c = await twoUploaded(
    { limits: { buildSettleMs: 300, stuckMs: 3000 } },
    `const { Looks } = await import('${looksAt}');
const due = Looks.prototype.due;
const step = Looks.prototype.step;
Looks.prototype.due = function () { return fs.existsSync(M + '/look-throw') || due.call(this); };
Looks.prototype.step = function (ms) {
  if (fs.existsSync(M + '/look-throw')) throw new Error('a look that threw');
  return step.call(this, ms);
};`,
  );
  const side = c.inner.index as unknown as { post: (ask: unknown) => void };
  try {
    let asked = 0;
    let answer: unknown;
    let answeredIn = -1;
    const callWorker = c.inner.index.call.bind(c.inner.index);
    c.inner.index.call = <T,>(ask: unknown, ms: number): Promise<T> => {
      const p = callWorker<T>(ask, ms);
      if ((ask as { kind: string }).kind !== 'buildSettle' || asked++) return p;
      const t0 = Date.now();
      return p.then((v) => ((answer = v), (answeredIn = Date.now() - t0), v));
    };
    c.before.set('buildSettle', () => {
      // A live and getting nowhere, so the pump gives the look its turn, which throws and sleeps.
      c.mark('stall');
      c.mark('look-throw');
      side.post({ kind: 'update', threads: [{ id: A, cuts: [] }] });
    });
    // Seen; the rest of the build would wait out the sleep.
    c.before.set('buildEnd', () => c.s.close());
    await c.s.build({ keep: c.keep }).catch(() => undefined);
    // An answer, not the call's time limit ending the worker as stuck.
    assert.deepEqual(answer, { settled: false }, 'answered at its limit');
    assert.ok(answeredIn < 2500, `${answeredIn} ms`);
  } finally {
    c.unmark('stall');
    c.unmark('look-throw');
    await c.s.close();
  }
});

test("a build's end whose check throws still takes its temp files away", async () => {
  const c = await twoUploaded(
    {},
    `const cleanForEnd = ArchiveIndex.prototype.cleanForEnd;
ArchiveIndex.prototype.cleanForEnd = function (id, cuts) {
  if (fs.existsSync(M + '/end-throw')) throw new Error('database disk image is malformed');
  return cleanForEnd.call(this, id, cuts);
};`,
  );
  const dir = path.join(c.home, 'archive-search', 'build');
  try {
    let had: string[] = [];
    c.before.set('buildEnd', () => {
      had = fs.readdirSync(dir);
      c.mark('end-throw');
    });
    await assert.rejects(c.s.build({ keep: c.keep }), /malformed/);
    assert.ok(had.length > 0, 'it had written some');
    assert.deepEqual(fs.existsSync(dir) ? fs.readdirSync(dir) : [], []);
  } finally {
    c.unmark('end-throw');
    await c.s.close();
  }
});

test("(d) a draining runner's thread whose cuts changed in its thread.json (no event heard) is caught at the end", async () => {
  const c = await twoUploaded({ kept: () => [A] });
  try {
    // Its record read afresh from disk each time, as main.ts's keptThread does.
    c.before.set('buildSettle', () => cutA(c));
    await leftOutA(c, await c.s.build({ keep: c.keep }));
  } finally {
    await c.s.close();
  }
});

test("(d) a thread made private while the minute's sweep is under way is still taken out by the end's own sweep", async () => {
  const c = await twoUploaded();
  const x = c.inner as unknown as { sweeping: boolean; excluded: Set<string> };
  try {
    c.before.set('buildSettle', () => {
      x.sweeping = true;
      c.privateNow.add(A);
    });
    await leftOutA(c, await c.s.build({ keep: c.keep }));
    assert.ok(x.excluded.has(A), 'out for good');
  } finally {
    x.sweeping = false;
    await c.s.close();
  }
});

test('a flush that fails on every try gives the period up, and build() answers rather than throwing', async () => {
  const c = await twoUploaded();
  try {
    const x = c.s as unknown as { flushIds: (ids: string[]) => Promise<void> };
    x.flushIds = async () => {
      throw new Error('database or disk is full');
    };
    heardA(c);
    const r = await c.s.build({ keep: c.keep });
    assert.ok('periods' in r && r.gaveUp?.length === 1, JSON.stringify(r));
    assert.match(JSON.stringify(r.gaveUp), /disk is full/);
  } finally {
    await c.s.close();
  }
});

// ---- A5 review: a file that can't be opened, and a failed thread's cuts

const unopenable = { skip: (process.platform === 'win32' && 'file modes are POSIX only') || (process.getuid?.() === 0 && 'root opens a file of mode 000') };

// A thread's row: how much of its file it has read.
function rowSize(home: string, id: string): number | undefined {
  const db = new DatabaseSync(path.join(home, 'archive-search', 'index.db'), { readOnly: true });
  try {
    return (db.prepare('SELECT size FROM threads WHERE id = ?').get(id) as { size: number } | undefined)?.size;
  } finally {
    db.close();
  }
}

for (const row of ['no row', 'a row'] as const) {
  for (const how of ['read_thread', 'the backfill'] as const) {
    test(`a thread whose file can be stat'ed but not opened (${row}), after ${how}: failed, tried again after a wait; the thread behind it read, and the pump idle`, unopenable, async () => {
      const warns: { threadId?: string; tries?: number }[] = [];
      const c = await twoUploaded({ log: { ...nullLogger, warn: (m: string, x?: { threadId?: string; tries?: number }) => void (m.startsWith('indexing a thread failed') && warns.push(x ?? {})) } });
      const side = c.inner.index as unknown as { post: (ask: unknown) => void };
      const C = '33333333-cccc-4000-8000-000000000003';
      let file = '';
      try {
        await idle(c);
        let target = A;
        if (row === 'no row') {
          const t = new Thread(path.join(c.home, 'threads'), C);
          t.add(user('charlie words'), turnEnd);
          target = C;
          file = t.file;
        } else {
          // Grown since it was read, so it's still wanted.
          c.a.add(agent('more alpha'));
          file = c.a.file;
        }
        fs.chmodSync(file, 0o000);
        c.b.add(agent('more bravo'));
        if (how === 'read_thread') {
          const r = await c.inner.index.call<{ done: boolean; error?: string }>({ kind: 'catchUp', threadId: target, cuts: [], maxMs: 5000 }, 10_000);
          assert.ok(!r.done && /EACCES|permission/i.test(r.error ?? ''), JSON.stringify(r));
          side.post({ kind: 'update', threads: [{ id: B, cuts: [] }] });
        } else {
          // The list as reconcile posts it, the unreadable one first in line.
          side.post({ kind: 'threads', threads: [{ id: target, cuts: [] }, ...(target === A ? [] : [{ id: A, cuts: [] }]), { id: B, cuts: [] }] });
        }
        await until(() => rowSize(c.home, B) === fs.statSync(c.b.file).size, 'B read');
        // Only the failed one left, waiting its turn: nothing live or in the backfill to spin on.
        await until(async () => {
          const st = await c.inner.index.call<{ pending: number; failed: number }>({ kind: 'status' }, 10_000);
          return st.failed === 1 && st.pending === 1;
        }, 'failed, nothing else queued');
        assert.deepEqual(warns.filter((w) => w.threadId === target).map((w) => w.tries), [1], 'tried once: its retry is due later');
        // Readable again: read_thread reads it, and it's out of `failed`.
        fs.chmodSync(file, 0o644);
        assert.ok((await c.inner.index.call<{ done: boolean }>({ kind: 'catchUp', threadId: target, cuts: [], maxMs: 5000 }, 10_000)).done);
        await idle(c);
        assert.equal((await c.inner.index.call<{ failed: number }>({ kind: 'status' }, 10_000)).failed, 0);
      } finally {
        if (file) fs.chmodSync(file, 0o644);
        await c.s.close();
      }
    });
  }
}

test("a folder made private while reconcile waits: the thread's excluded (Convex's copy to be taken out) before the list that leaves it out", async () => {
  const c = await twoUploaded();
  const posted = postsOf(c);
  const x = c.inner as unknown as { reconcile: () => Promise<void>; reconciling: boolean; sweepPrivate: () => Promise<void> };
  try {
    duringWait(
      c,
      () => x.reconciling,
      () => c.privateNow.add(A),
    );
    await x.reconcile();
    const kinds = posted.map((p) => (p.threadId === A ? `${p.kind} A` : p.kind));
    assert.ok(kinds.includes('exclude A') && kinds.indexOf('exclude A') < kinds.indexOf('threads'), kinds.join());
    assert.ok(!kinds.includes('drop A'), 'never merely dropped');
    await x.sweepPrivate();
    const st = await c.inner.index.call<{ excluded: string[]; uncleared: string[] }>({ kind: 'uploadState' }, 10_000);
    assert.ok(st.excluded.includes(A), 'out for good');
    assert.ok(st.uncleared.includes(A), 'and what Convex may hold of it to be taken out');
  } finally {
    await c.s.close();
  }
});

test('read_thread of a thread made private while it waits on the folders answers as for a thread it never had', async () => {
  const c = await twoUploaded();
  let reading = false;
  try {
    duringWait(
      c,
      () => reading,
      () => c.privateNow.add(A),
    );
    reading = true;
    await assert.rejects(c.s.range(A, { fromSeq: 1 }), /isn't one this computer's index has/);
  } finally {
    await c.s.close();
  }
});

test("a failed thread whose cuts change is tried again now, its tries kept; once it reads, the cut's in", async () => {
  const warns: { tries?: number }[] = [];
  const c = await twoUploaded({ log: { ...nullLogger, warn: (m: string, x?: { tries?: number }) => void (m.startsWith('indexing a thread failed') && warns.push(x ?? {})) } });
  const side = c.inner.index as unknown as { post: (ask: unknown) => void };
  try {
    await idle(c);
    c.mark('throw');
    side.post({ kind: 'update', threads: [{ id: A, cuts: [] }] });
    await until(() => warns.length === 1, 'failed once');
    // Still failing: tried again at once for the cut, not after the backoff, and counted on.
    side.post({ kind: 'update', threads: [{ id: A, cuts: CUT }] });
    await until(() => warns.length === 2, 'tried again for the cut');
    assert.deepEqual(warns.map((w) => w.tries), [1, 2]);
    c.unmark('throw');
    side.post({ kind: 'update', threads: [{ id: A, cuts: [{ from: 1, to: 1 }, ...CUT] }] });
    await until(() => rowCuts(c.home, A) === JSON.stringify([{ from: 1, to: 1 }, ...CUT]), 'the cut in');
  } finally {
    c.unmark('throw');
    await c.s.close();
  }
});

// ---- A6: what A5's reviews left, and fewer wasted build tries

for (const how of ["the folders' look timed out", 'made private during the catch-up'] as const) {
  test(`read_thread of a thread made private as it waits (${how}) answers as for a thread it never had`, async () => {
    const c = await twoUploaded();
    try {
      if (how === "the folders' look timed out") {
        const settled = c.known.settled.bind(c.known);
        let reading = false;
        c.known.settled = async (ms) => {
          if (!reading) return settled(ms);
          reading = false;
          c.privateNow.add(A);
          return false;
        };
        reading = true;
      } else c.before.set('catchUp', () => c.privateNow.add(A));
      await assert.rejects(c.s.range(A, { fromSeq: 1 }), /isn't one this computer's index has/);
    } finally {
      await c.s.close();
    }
  });
}

type Warned = { m: string; threadId?: string; tries?: number; error?: string };
function failWarns(): { warns: Warned[]; log: typeof nullLogger } {
  const warns: Warned[] = [];
  return { warns, log: { ...nullLogger, warn: (m: string, x?: Omit<Warned, 'm'>) => void (m.startsWith('indexing a thread failed') && warns.push({ m, ...x })) } };
}

test("a failed thread whose new cut comes in reconcile's list first, then the same cut in an update, is tried again now", async () => {
  const { warns, log } = failWarns();
  const c = await twoUploaded({ log });
  const side = c.inner.index as unknown as { post: (ask: unknown) => void };
  try {
    await idle(c);
    c.mark('throw');
    side.post({ kind: 'update', threads: [{ id: A, cuts: [] }] });
    await until(() => warns.length === 1, 'failed once');
    side.post({ kind: 'threads', threads: [{ id: A, cuts: CUT }, { id: B, cuts: [] }] });
    side.post({ kind: 'update', threads: [{ id: A, cuts: CUT }] });
    await until(() => warns.length === 2, 'tried again for the cut, not after the backoff');
    assert.deepEqual(warns.map((w) => w.tries), [1, 2]);
  } finally {
    c.unmark('throw');
    await c.s.close();
  }
});

test('a failed thread sent the same cuts again waits out its backoff', async () => {
  const { warns, log } = failWarns();
  const c = await twoUploaded({ log });
  const side = c.inner.index as unknown as { post: (ask: unknown) => void };
  try {
    await idle(c);
    c.mark('throw');
    side.post({ kind: 'update', threads: [{ id: A, cuts: [] }] });
    await until(() => warns.length === 1, 'failed once');
    side.post({ kind: 'update', threads: [{ id: A, cuts: [] }] });
    // Two rounds of B read after it: a retry made due would have gone by then.
    for (const word of ['more bravo', 'still more bravo']) {
      c.b.add(agent(word));
      side.post({ kind: 'update', threads: [{ id: B, cuts: [] }] });
      await until(() => rowSize(c.home, B) === fs.statSync(c.b.file).size, 'B read');
    }
    assert.equal(warns.length, 1, 'not tried again early');
  } finally {
    c.unmark('throw');
    await c.s.close();
  }
});

test('threads failing the same way are warned in the same words, each id and full error alongside', unopenable, async () => {
  const { warns, log } = failWarns();
  const c = await twoUploaded({ log });
  const side = c.inner.index as unknown as { post: (ask: unknown) => void };
  try {
    await idle(c);
    for (const t of [c.a, c.b]) {
      t.add(agent('more words'));
      fs.chmodSync(t.file, 0o000);
    }
    side.post({ kind: 'update', threads: [{ id: A, cuts: [] }, { id: B, cuts: [] }] });
    await until(() => warns.length === 2, 'both failed');
    assert.equal(warns[0]!.m, warns[1]!.m);
    assert.ok(!warns[0]!.m.includes(A) && !warns[0]!.m.includes('/'), warns[0]!.m);
    assert.deepEqual(new Set(warns.map((w) => w.threadId)), new Set([A, B]));
    assert.ok(warns.every((w) => w.error?.includes(w.threadId!)), 'the full error, its path, alongside');
  } finally {
    for (const t of [c.a, c.b]) fs.chmodSync(t.file, 0o644);
    await c.s.close();
  }
});

test("a thread made private after the sweep looked at it but before reconcile's first look is excluded (Convex's copy to be taken out), not dropped by the list", async () => {
  const c = await twoUploaded();
  const posted = postsOf(c);
  const x = c.inner as unknown as { reconcile: () => Promise<void>; sweepPrivate: () => Promise<void> };
  try {
    const sweep = x.sweepPrivate.bind(c.inner);
    x.sweepPrivate = async () => {
      await sweep();
      c.privateNow.add(A);
    };
    await x.reconcile();
    const kinds = posted.map((p) => (p.threadId === A ? `${p.kind} A` : p.kind));
    assert.ok(kinds.includes('exclude A') && kinds.indexOf('exclude A') < kinds.indexOf('threads'), kinds.join());
    const st = await c.inner.index.call<{ excluded: string[]; uncleared: string[] }>({ kind: 'uploadState' }, 10_000);
    assert.ok(st.excluded.includes(A) && st.uncleared.includes(A));
  } finally {
    await c.s.close();
  }
});

test('a flush excludes a thread private now even while its record is still returned', async () => {
  const c = await twoUploaded();
  const posted = postsOf(c);
  try {
    c.privateNow.add(A);
    heardA(c);
    await c.inner.flush();
    assert.ok(posted.some((p) => p.kind === 'exclude' && p.threadId === A));
    assert.ok(!posted.some((p) => p.kind === 'update' && p.threads!.some((t) => t.id === A)), 'never posted to be read');
  } finally {
    await c.s.close();
  }
});

test("a thread with unread bytes in its file as the period starts is left out at the snapshot: built on the first try", async () => {
  const c = await twoUploaded();
  try {
    await idle(c);
    // Written, not heard and not read.
    c.a.add(agent('more alpha'));
    const r = await c.s.build({ keep: c.keep });
    assert.ok('periods' in r && r.total!.retried === 0, JSON.stringify(r));
    assert.deepEqual(await wordIn(c.keep, r, 'alpha'), []);
    assert.deepEqual(await wordIn(c.keep, r, 'bravo'), [2]);
  } finally {
    await c.s.close();
  }
});
