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
import zlib from 'node:zlib';
import { Worker } from 'node:worker_threads';
import { tmpDir } from '../helpers/tmp.ts';
import { ArchiveIndex, maskedEpoch, type ScanCursor, type UploadState } from '../../src/archive-index.ts';
import { Looks, MAX_WAITS } from '../../src/archive-looks.ts';
import { formatArchiveLimits, parseSize } from '../../src/archive-limits.ts';
import { DatabaseSync } from 'node:sqlite';
import { inflateRaw, packFiles, readHeader } from '../../src/archive-format.ts';
import { ArchiveSearch, formatArchiveSearch, type IndexedThread } from '../../src/archive-search.ts';
import { buildExit, formatBuild, type BuildResult } from '../../src/archive-build.ts';
import { periodOf, periodSpan, plan } from '../../src/archive-periods.ts';
import { partsReader, SegmentReader } from '../../src/archive-segment.ts';
import { ArchiveUploader, IndexStopped, formatArchiveUpload, type ArchiveTextBackend, type BuiltChunk, type TextSource } from '../../src/archive-upload.ts';
import { applySpans, clipSpans, KnownValues, unionSpans } from '../../src/secret-values.ts';
import { redactSecrets, SCRUB_RULES_VERSION } from '../../src/redaction.ts';
import { nullLogger, type Logger } from '../../src/log.ts';
import { failWords } from '../../src/archive-fail-words.ts';
import type { PutAnswer, SegmentBackend } from '../../src/archive-put.ts';
import { blocksOf, FakeBackend, textsOf } from '../helpers/archive-text-backend.ts';
import { convexSegments, type ConvexSegments } from '../helpers/segment-backend.ts';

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
function openIndex(dbFile: string, threadsDir: string, known: KnownValues, o: { holdMs?: number; now?: () => number; warn?: (m: string) => void; scrub?: (t: string) => string } = {}): ArchiveIndex {
  let masked = 0;
  const index: ArchiveIndex = new ArchiveIndex({
    dbFile,
    threadsDir,
    holdMs: o.holdMs ?? 0,
    ...(o.now ? { now: o.now } : {}),
    ...(o.warn ? { warn: o.warn } : {}),
    scrub: (t) => {
      const m = known.mask(t);
      if (m !== t) masked = index.valuesEpoch();
      return (o.scrub ?? ((x: string) => redactSecrets(x).text))(m);
    },
    maskSpans: (t, b, a) => known.maskSpans(t, b, a),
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
function uploader(o: { index: ArchiveIndex; backend: () => ArchiveTextBackend | 'tooOld' | undefined; on?: () => boolean; clock?: { t: number }; excluded?: () => string[]; limits?: Limits; isPrivate?: (id: string) => boolean; mine?: () => Set<string>; source?: TextSource; log?: Logger }) {
  const clock = o.clock ?? { t: T0 };
  return new ArchiveUploader({
    on: o.on ?? (() => true),
    backend: o.backend,
    source: o.source ?? source(o.index, o.excluded),
    sha256: (b) => crypto.createHash('sha256').update(b).digest('hex'),
    log: o.log ?? nullLogger,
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

test("a look cut off by the index stopped on purpose (a handover, closing) isn't a failure: no warning, no backoff, the marks read again; the index lost still is", async () => {
  const { index, threadsDir } = setup();
  const t = new Thread(threadsDir, A);
  t.add(user('one'), user('two'));
  index.catchUp(A);
  const be = new FakeBackend();
  const warns: string[] = [];
  const log = { ...nullLogger, warn: (m: string) => void warns.push(m) };
  let fail: Error | undefined;
  const inner = source(index);
  const src: TextSource = { ...inner, state: async () => (fail ? Promise.reject(fail) : inner.state()) };
  const make = () => new ArchiveUploader({ on: () => true, backend: () => be.api, source: src, sha256: (x) => crypto.createHash('sha256').update(x).digest('hex'), log, now: () => T0 });
  const u = make();
  fail = new IndexStopped('The thread index stopped (handed over).');
  await u.run();
  assert.deepEqual(warns, [], 'a handover says nothing');
  assert.notEqual(u.status().state, 'error');
  // Going again: the next look goes at once (no backoff), reading the marks again.
  fail = undefined;
  const marksBefore = be.marksCalls;
  await u.run();
  assert.ok(be.marksCalls > marksBefore, 'the marks read again');
  assert.equal(be.stored.get(A)!.throughSeq, 2, 'sent at once');
  // The index lost (a crash, a timeout), not stopped on purpose: still a failure.
  const v = make();
  fail = new Error('not running');
  await v.run();
  assert.deepEqual(warns, ['archive upload failed']);
  assert.equal(v.status().state, 'error');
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

test("a thread's file gone: a part-read one's read fails; a whole one with a cut added has it applied to the rows it holds, and one with a cut taken back fails, rather than saying done with it unapplied", () => {
  const { threadsDir, index, dbFile } = setup();
  const t = new Thread(threadsDir, A);
  // Seq 3 says zebracut.
  for (let i = 0; i < 200; i++) t.add(user(i === 1 ? 'words zebracut' : `words ${i}`), agent(`answer ${i}`));
  t.add(turnEnd);
  index.catchUp(A, [], 0);
  assert.ok(!index.uploadState().find((x) => x.id === A)!.whole, 'part read');
  fs.renameSync(t.file, `${t.file}.away`);
  assert.throws(() => index.catchUp(A));
  fs.renameSync(`${t.file}.away`, t.file);
  assert.ok(index.catchUp(A, [], 60_000).done);
  fs.renameSync(t.file, `${t.file}.away`);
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
  assert.equal(rows(), had - 2, 'what it adds is applied at once');
  assert.throws(() => index.catchUp(A, [{ from: 2, to: 3 }]), 'two cuts merged: the same');
  assert.equal(rows(), had - 3);
  // The file back: read on from where it was, the cut row not made again.
  fs.renameSync(`${t.file}.away`, t.file);
  assert.ok(index.catchUp(A, [{ from: 3, to: 3 }], 60_000).done);
  assert.equal(found(), 0, 'not back');
  assert.equal(rows(), had - 3);
  if (process.platform !== 'win32' && process.getuid?.() !== 0) {
    // There but unreadable: an added cut is applied, and the read fails (tried again later).
    fs.chmodSync(t.file, 0o000);
    try {
      assert.throws(() => index.catchUp(A, [{ from: 3, to: 3 }, { from: 5, to: 5 }]), /EACCES/);
      assert.equal(rows(), had - 4, 'the added cut applied first');
      // Tried again, still unreadable: nothing applied twice.
      const x = index as unknown as { removals: number };
      const [redo, removals] = [stateOf(index, A)!.redo, x.removals];
      assert.throws(() => index.catchUp(A, [{ from: 3, to: 3 }, { from: 5, to: 5 }]), /EACCES/);
      assert.deepEqual([stateOf(index, A)!.redo, x.removals, rows()], [redo, removals, had - 4]);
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

test("a handover under an upload in flight: the index stopped on purpose, nothing said of it", async () => {
  const home = tmpDir();
  const threadsDir = path.join(home, 'threads');
  new Thread(threadsDir, A).add(user('plain words'), agent('noted'), turnEnd);
  const recs = new Map<string, IndexedThread>([[A, meta(A)]]);
  const warns: string[] = [];
  const log = { ...nullLogger, warn: (m: string) => void warns.push(m) };
  // Convex holds the first stretch until the handover is done.
  const be = new FakeBackend();
  let held: (() => void) | undefined;
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const addText = be.addText.bind(be);
  be.addText = async (x) => {
    held?.();
    await gate;
    return addText(x);
  };
  const s = new ArchiveSearch({
    home,
    log,
    on: () => true,
    known: new KnownValues({ env: {}, folders: false }),
    scrub: (t) => t,
    threads: () => [...recs.values()],
    thread: (id) => recs.get(id),
    ids: () => [A],
    text: { backend: () => be.api, sha256: (x) => crypto.createHash('sha256').update(x).digest('hex') },
  });
  try {
    s.start();
    await until(async () => (await s.search(B, { query: 'plain' }).catch(() => '')).includes('11111111'), 'indexed');
    const inFlight = new Promise<void>((r) => (held = r));
    const look = s.uploadNow();
    await inFlight;
    await s.stopWriting();
    release();
    await look;
    // Before IndexStopped: 'archive upload failed' {"error":"not running"}, as on every self-update.
    assert.deepEqual(warns.filter((w) => w === 'archive upload failed'), []);
  } finally {
    release();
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
    assert.deepEqual(s.status()?.index, { none: 'tooOld' });
    assert.match(formatArchiveSearch(s.status()!), /search index in Convex: none from this computer: the Convex backend is too old for it/);
    await assert.rejects(s.build(), /older than API 154/);
    api = { ...be.api, runnerId: 'laptop000001', nums: async (ids) => (asked.push(ids), ids.map((threadId) => ({ threadId, num: 7 }))) };
    assert.deepEqual(s.status()?.index, { none: 'tooOld' }, 'numbers, but no segments yet (API 154 to 168)');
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

test("tb archive build masks with the values the main thread knows and leaves out threads private as it starts; one build at a time; a failed one leaves nothing behind", async () => {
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
  let privateNow = new Set<string>();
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
    let keep = path.join(tmpDir(), 'one');
    assert.deepEqual(maybeA(await words(await s.build({ keep }), keep, 'alpha', V1.toLowerCase(), V2.toLowerCase(), 'bravo'), V2.toLowerCase()), { [V1.toLowerCase()]: [], bravo: [2] });
    await settled(V1);
    keep = path.join(tmpDir(), 'one again');
    assert.deepEqual(await words(await s.build({ keep }), keep, 'alpha', V1.toLowerCase(), V2.toLowerCase(), 'bravo'), { alpha: [1], [V1.toLowerCase()]: [], [V2.toLowerCase()]: [1], bravo: [2] });
    // Learned, and B made private, on the main thread only: the build's start sends the one and sweeps for the other.
    known.adopt([V1, V2]);
    privateNow = new Set([B]);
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

// `stale`: the runner's record of a thread made private is still returned
// for a while (main.ts's lists catch up after the folder's look), so only
// isPrivate says it's private: the fallbacks that check it are what's tested.
type SideExtra = Partial<ConstructorParameters<typeof ArchiveSearch>[0]> & { stale?: boolean; segments?: SegmentBackend; segmentsOwnerOnly?: true };
function sideWith(home: string, recs: Map<string, IndexedThread>, be: FakeBackend, privateNow: Set<string>, extra: SideExtra = {}) {
  const known = extra.known ?? new KnownValues({ env: {}, folders: false });
  const api: ArchiveTextBackend = { ...be.api, runnerId: 'laptop000001', nums: async (ids) => ids.map((threadId) => ({ threadId, num: threadId === A ? 1 : 2 })), ...(extra.segments ? { segments: extra.segments } : {}), ...(extra.segmentsOwnerOnly ? { segmentsOwnerOnly: true as const } : {}) };
  const s = new ArchiveSearch({
    home,
    log: extra.log ?? nullLogger,
    on: () => true,
    known,
    scrub: (t) => t,
    // As main.ts's: a thread in a private folder isn't listed.
    threads: () => [...recs.values()].filter((t) => !privateNow.has(t.id)),
    thread: (id) => (privateNow.has(id) && !extra.stale ? undefined : recs.get(id)),
    isPrivate: (id) => privateNow.has(id),
    ids: () => [...recs.keys()],
    text: { backend: () => api, sha256: (x) => crypto.createHash('sha256').update(x).digest('hex') },
    limits: { tickMs: 3_600_000, ...extra.limits },
    ...(extra.script ? { script: extra.script } : {}),
    ...(extra.handingOver ? { handingOver: extra.handingOver } : {}),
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
  new Thread(threadsDir, A).add(user('december words'), turnEnd);
  new Thread(threadsDir, B).add({ ...user('october words'), ts: '2026-10-15T12:00:00Z' }, { ...turnEnd, ts: '2026-10-15T12:01:00Z' });
  const recs = new Map<string, IndexedThread>([[A, meta(A)], [B, meta(B)]]);
  const be = new FakeBackend();
  const privateNow = new Set<string>();
  const { s, inner } = sideWith(home, recs, be, privateNow, { limits: { buildAnswerMs: 0, buildSliceMs: 0 } });
  try {
    s.start();
    await until(async () => {
      await s.uploadNow();
      return (be.stored.get(A)?.throughSeq ?? -1) >= 2 && (be.stored.get(B)?.throughSeq ?? -1) >= 2;
    }, 'uploaded');
    const kinds: string[] = [];
    const call = inner.index.call.bind(inner.index);
    // B made private and taken out after the second period's snapshot: that period is built again, the first kept.
    inner.index.call = async (ask, ms) => {
      const kind = (ask as { kind: string }).kind;
      kinds.push(kind);
      if (kind === 'buildRun' && kinds.filter((k) => k === 'buildRun').length === 2) {
        privateNow.add(B);
        await (s as unknown as { sweepForBuild: () => Promise<void> }).sweepForBuild();
        // Taken out of the index (its rows gone) before the run goes on: a removal under it.
        await until(async () => (await call<{ excluded: string[] }>({ kind: 'uploadState' }, 10_000)).excluded.includes(B), 'B out');
      }
      return call(ask, ms);
    };
    const keep = path.join(tmpDir(), 'kept');
    const r = await s.build({ keep });
    assert.ok('periods' in r && r.total, JSON.stringify(r));
    const count = (k: string) => kinds.filter((x) => x === k).length;
    assert.equal(count('buildPlan'), 1);
    assert.equal(count('buildStart'), 3, 'one a period, and the second again');
    assert.equal(count('buildEnd'), 2, 'the second stopped at a slice, before its end');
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
// Writes M/name whole, for the test to read. On Windows the swap is refused
// (EPERM, EACCES, EBUSY) while the test has the old file open, so it tries again.
const put = (name, text) => {
  fs.writeFileSync(M + '/' + name + '.tmp', text);
  for (let tries = 0; ; tries++) {
    try { fs.renameSync(M + '/' + name + '.tmp', M + '/' + name); return; } catch (e) {
      if (tries >= 200 || !['EPERM', 'EACCES', 'EBUSY'].includes(e.code)) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    }
  }
};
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
async function twoUploaded(extra: SideExtra = {}, more = '') {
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
    be,
    before,
    inner,
    known,
    a,
    b,
    recs,
    home,
    privateNow,
    kinds,
    marks,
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

test('a period whose end aborts three times is given up, and the others still build', async () => {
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
    // A value learned just before every end of December's period: each try changed under it.
    let period = 0;
    let learned = 0;
    const callWorker = inner.index.call.bind(inner.index);
    inner.index.call = async (ask, ms) => {
      const x = ask as { kind: string; t0?: number };
      if (x.kind === 'buildStart') period = x.t0!;
      if (x.kind === 'buildEnd' && period > T0 - 31 * 86_400_000) await learnNow({ known, inner }, `Lq${++learned}x7wP2mK9vR4tN8zB${learned}`);
      return callWorker(ask, ms);
    };
    const r = await s.build();
    assert.ok('periods' in r, JSON.stringify(r));
    assert.deepEqual(r.periods.map((p) => new Date(p.t0).toISOString().slice(0, 7)), ['2026-10']);
    assert.equal(r.gaveUp?.length, 1);
    assert.match(formatBuild(r), /not built, the secret values, the private threads or what Convex holds changed during the build \(changed under it three times; the next build tries again\)/);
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

// A held (its folder's secrets unread): what the main thread's flush leaves it as.
async function holdA(c: Awaited<ReturnType<typeof twoUploaded>>): Promise<void> {
  const folderRead = c.known.folderRead.bind(c.known);
  c.known.folderRead = (cwd) => (cwd === '/tmp/held' ? false : folderRead(cwd));
  c.recs.set(A, { ...meta(A), cwd: '/tmp/held' });
  heardA(c);
  await c.inner.flush();
  assert.ok((c.inner as unknown as { held: Set<string> }).held.has(A), 'held');
}

// Heard (a thread.event said), with nothing new in the file: only the main thread knows.
function heardA(c: Awaited<ReturnType<typeof twoUploaded>>): void {
  c.inner.notify({ method: 'thread.event', params: { threadId: A, event: { seq: 3, type: 'assistant.text' } } });
}

// A value the main thread learned, sent to the worker now, and the worker past it.
async function learnNow(c: { known: { add: (v: string) => void }; inner: unknown }, v: string): Promise<void> {
  c.known.add(v);
  (c.inner as { sendValuesNow: () => void }).sendValuesNow();
  await (c.inner as { index: { call: <T>(ask: unknown, ms: number) => Promise<T> } }).index.call({ kind: 'status' }, 10_000);
}

// ---- S5: the text-bounded snapshot (archive-build.ts, the invariant). Nothing pending is
// waited for or left out at the end: a build takes, of each thread, what Convex holds of it,
// and its end finishes if nothing was taken away and no value changed under it (guard 3).

test('S5: a held thread (its folder\'s secrets unread) is left out at the snapshot; the period built on the first try', async () => {
  const c = await twoUploaded();
  try {
    await holdA(c);
    const r = await c.s.build({ keep: c.keep });
    assert.ok('periods' in r && !r.gaveUp && r.total!.retried === 0, JSON.stringify(r));
    assert.deepEqual(await wordIn(c.keep, r, 'alpha'), [], "none of A's");
    assert.deepEqual(await wordIn(c.keep, r, 'bravo'), [2], "B's");
  } finally {
    await c.s.close();
  }
});

test('S5: a period whose every thread is held writes no segment, says it is empty, and stays dirty', async () => {
  const c = await twoUploaded();
  try {
    await idle(c);
    const folderRead = c.known.folderRead.bind(c.known);
    c.known.folderRead = (cwd) => (cwd === '/tmp/held' ? false : folderRead(cwd));
    for (const id of [A, B]) {
      c.recs.set(id, { ...meta(id), cwd: '/tmp/held' });
      c.inner.notify({ method: 'thread.event', params: { threadId: id, event: { seq: 2, type: 'assistant.text' } } });
    }
    await c.inner.flush();
    const r = await c.s.build({ keep: c.keep });
    assert.ok('periods' in r && r.total!.retried === 0, JSON.stringify(r));
    const p = r.periods.find((x) => x.t0 <= T0 && (x.t1 === null || T0 < x.t1));
    assert.ok(p?.empty, JSON.stringify(r));
    assert.ok(!fs.existsSync(path.join(c.keep, `${p.t0}.0`)), 'no segment');
    const dirty = await c.inner.index.call<{ t0: number }[]>({ kind: 'buildPlan' }, 10_000);
    assert.ok(dirty.some((x) => x.t0 === p.t0), 'still to build');
  } finally {
    await c.s.close();
  }
});

test('S5: a thread written to all through the build is built on the first try, to what Convex holds of it as the snapshot is taken', async () => {
  const c = await twoUploaded({ limits: { buildAnswerMs: 0, buildSliceMs: 0 } });
  const stream = () => {
    const seq = c.a.add(agent('more streamed words'));
    c.inner.notify({ method: 'thread.event', params: { threadId: A, event: { seq, type: 'assistant.text' } } });
  };
  const busy = setInterval(stream, 3);
  try {
    const r = await c.s.build({ keep: c.keep });
    assert.ok('periods' in r && !r.gaveUp && r.total!.retried === 0, JSON.stringify(r));
    assert.deepEqual(await wordIn(c.keep, r, 'alpha'), [1]);
    assert.deepEqual(await wordIn(c.keep, r, 'streamed'), [], 'past what Convex held');
    assert.deepEqual(await wordIn(c.keep, r, 'bravo'), [2]);
  } finally {
    clearInterval(busy);
    await c.s.close();
  }
});

test('S5: a withhold not yet read (its read failing): the build takes what Convex holds of it, as Convex holds it (rows from a redo: archive-build.test.ts)', async () => {
  const c = await twoUploaded();
  try {
    c.mark('throw');
    c.withholdA();
    await until(() => (c.s.status()?.failed ?? 0) >= 1, 'A failed');
    const r = await c.s.build({ keep: c.keep });
    // Convex holds the patch (seq 2) as it went up: findable until the drop reaches it, then hidden by the show step.
    assert.deepEqual(await wordIn(c.keep, r, 'moosevalue'), [1]);
    assert.deepEqual(await wordIn(c.keep, r, 'alpha'), [1]);
  } finally {
    c.unmark('throw');
    await c.s.close();
  }
});

for (const what of ['an exclude', 'a drop', 'a value learned', "Convex saying it holds less of a thread"] as const) {
  test(`S5: ${what} arriving just before the end aborts the period, which is built again without it`, async () => {
    const c = await twoUploaded();
    const side = c.inner.index as unknown as { post: (ask: unknown) => void };
    try {
      c.before.set('buildEnd', async () => {
        if (what === 'an exclude') side.post({ kind: 'exclude', threadId: A });
        else if (what === 'a drop') side.post({ kind: 'drop', threadId: A });
        else if (what === "Convex saying it holds less of a thread") side.post({ kind: 'confirm', marks: [{ id: A, through: 1, rev: 99, holes: [] }] });
        else await learnNow(c, 'Lq7x7wP2mK9vR4tN8zB1');
      });
      const r = await c.s.build({ keep: c.keep });
      assert.ok('periods' in r && r.total!.retried === 1, JSON.stringify(r));
      assert.deepEqual(await wordIn(c.keep, r, 'bravo'), [2]);
      if (what === 'an exclude' || what === 'a drop') assert.deepEqual(await wordIn(c.keep, r, 'alpha'), []);
    } finally {
      await c.s.close();
    }
  });
}

test('S5: what only adds, arriving just before the end (an event read, a mark raised, a thread held), finishes the build', async () => {
  const c = await twoUploaded();
  const side = c.inner.index as unknown as { post: (ask: unknown) => void };
  let seq = 0;
  try {
    c.before.set('buildEnd', async () => {
      // An event read: sent on and caught up by the worker before the end.
      seq = c.a.add(agent('more alpha'));
      c.inner.notify({ method: 'thread.event', params: { threadId: A, event: { seq, type: 'assistant.text' } } });
      await c.inner.flush();
      await until(async () => (await c.inner.index.call<{ threads: UploadState[] }>({ kind: 'uploadState' }, 10_000)).threads.find((t) => t.id === A)?.seq === seq, 'read by the worker');
      // A mark raised: Convex holding more of A, with a newer rev.
      side.post({ kind: 'confirm', marks: [{ id: A, through: seq, rev: 99, holes: [] }] });
      await holdA(c);
      await idle(c);
    });
    const r = await c.s.build({ keep: c.keep });
    assert.ok(seq > 0, 'the end was reached');
    assert.ok('periods' in r && !r.gaveUp && r.total!.retried === 0, JSON.stringify(r));
    assert.deepEqual(await wordIn(c.keep, r, 'alpha'), [1]);
  } finally {
    await c.s.close();
  }
});

for (const how of ['aborts', 'finishes'] as const) {
  test(`S5: a build's end that ${how} changes nothing in the index`, async () => {
    const c = await twoUploaded();
    const side = c.inner.index as unknown as { post: (ask: unknown) => void };
    try {
      let at = '';
      c.before.set('buildEnd', async () => {
        // Convex holding less of A: a removal, applied before the end's check.
        if (how === 'aborts') {
          side.post({ kind: 'confirm', marks: [{ id: A, through: 1, rev: 99, holes: [] }] });
          await c.inner.index.call({ kind: 'status' }, 10_000);
        }
        at = indexState(c.home);
      });
      const callWorker = c.inner.index.call.bind(c.inner.index);
      let after = '';
      let ended: unknown;
      c.inner.index.call = <T,>(ask: unknown, ms: number): Promise<T> => {
        const p = callWorker<T>(ask, ms);
        return (ask as { kind: string }).kind === 'buildEnd' && !after ? p.then((v) => ((after = indexState(c.home)), (ended = v), v)) : p;
      };
      await c.s.build({ keep: c.keep });
      assert.ok(at && after);
      assert.equal(after, at);
      assert.equal('aborted' in (ended as object), how === 'aborts', JSON.stringify(ended));
    } finally {
      await c.s.close();
    }
  });
}

test("S5: the end reads nothing: an event with a value no one knows yet, written just before it, isn't in the local index or the segment", async () => {
  const c = await twoUploaded();
  const V = 'Vq8mK3wR7xP2tN9zL5bH';
  try {
    c.before.set('buildEnd', () => c.a.add(user(`the token is ${V}`)));
    const r = await c.s.build({ keep: c.keep });
    assert.ok('periods' in r && r.total!.retried === 0, JSON.stringify(r));
    assert.deepEqual(await wordIn(c.keep, r, V.toLowerCase()), []);
    assert.deepEqual(await wordIn(c.keep, r, 'alpha'), [1]);
  } finally {
    await c.s.close();
  }
  assert.ok(!localTexts(c.home).some((t) => t.includes(V)));
});

test("S5, S7: a period too big for one put is cut smaller, each piece tried once; an hour that doesn't fit is given up and said so, and buildExit fails when nothing else was built", async () => {
  const c = await twoUploaded({ limits: { buildMaxSegment: 1 } });
  try {
    const r = await c.s.build({ keep: c.keep });
    // No segment is under a byte: cut down to the hours with words.
    assert.ok('periods' in r && r.gaveUp?.length && r.gaveUp.every((g) => g.tooBig && g.t1! - g.t0 === 3_600_000), JSON.stringify(r));
    assert.ok(r.periods.every((p) => p.empty));
    assert.ok(c.kinds.filter((k) => k === 'buildStart').length <= 9, 'its month, its week, its days');
    assert.equal(r.total!.retried, 0);
    assert.match(formatBuild(r), /not built, its segment would be too big for one put \(the period's postings alone are past 1 bytes\), and an hour isn't cut any smaller$/m);
    assert.equal(buildExit(r), 1);
  } finally {
    await c.s.close();
  }
});

test('S5: a thread read_thread is catching up as a period starts is built, from what Convex holds of it', async () => {
  const c = await twoUploaded();
  try {
    // At the start: A's read is under way (stalled) as the snapshot's taken.
    c.mark('stall');
    const asked = c.inner.index.call({ kind: 'catchUp', threadId: A, cuts: [], maxMs: 3000 }, 10_000);
    const watch = setInterval(() => c.kinds.includes('buildStart') && c.unmark('stall'), 10);
    const r = await c.s.build({ keep: c.keep });
    clearInterval(watch);
    await asked;
    assert.ok('periods' in r && r.total!.retried === 0, JSON.stringify(r));
    assert.deepEqual(await wordIn(c.keep, r, 'alpha'), [1]);
    assert.deepEqual(await wordIn(c.keep, r, 'bravo'), [2]);
  } finally {
    c.unmark('stall');
    await c.s.close();
  }
});

// ---- S6a: clearing dirt (guard 7) and the held set, through the worker

type Callable = { call: <T>(ask: unknown, ms: number) => Promise<T> };
// The worker's own calls, past the test's `before` hooks, and the buildSeq of each build started.
function workerOf(c: Awaited<ReturnType<typeof twoUploaded>>) {
  const call0 = c.inner.index.call.bind(c.inner.index) as Callable['call'];
  const starts: number[] = [];
  c.inner.index.call = (<T,>(ask: unknown, ms: number): Promise<T> =>
    call0<T>(ask, ms).then((v) => {
      if ((ask as { kind: string }).kind === 'buildStart' && v && typeof v === 'object' && 'buildSeq' in v) starts.push((v as { buildSeq: number }).buildSeq);
      return v;
    })) as typeof c.inner.index.call;
  return {
    starts,
    done: (buildSeq: number) => call0<{ clean: number }>({ kind: 'buildDone', buildSeq }, 10_000),
    // Whether December's first period is dirty (buildPlan lists it).
    planned: async () => (await call0<{ t0: number; t1: number | null }[]>({ kind: 'buildPlan' }, 10_000)).some((p) => p.t0 <= T0 && (p.t1 === null || T0 < p.t1)),
    post: (ask: unknown) => (c.inner.index as unknown as { post: (ask: unknown) => void }).post(ask),
    status: () => call0({ kind: 'status' }, 10_000),
  };
}

test('S6a (guard 7): buildDone clears the dirt of the build that last ended finished, once; that period is no longer planned', async () => {
  const c = await twoUploaded();
  try {
    await idle(c);
    const w = workerOf(c);
    const r = await c.s.build({ at: T0 + 60_000 });
    assert.ok('periods' in r && r.total!.retried === 0, JSON.stringify(r));
    assert.ok(await w.planned(), 'dirty until put');
    await assert.rejects(w.done(w.starts[0]! + 1), /no finished build/, 'only its own');
    assert.ok((await w.done(w.starts[0]!)).clean > 0);
    assert.equal(await w.planned(), false);
    await assert.rejects(w.done(w.starts[0]!), /no finished build/, 'once');
  } finally {
    await c.s.close();
  }
});

test("S6a (guard 7): a day touched during the build (Convex holding B again, newer) stays dirty after buildDone: the next build has what touched it", async () => {
  const c = await twoUploaded();
  try {
    await idle(c);
    const w = workerOf(c);
    c.before.set('buildEnd', async () => {
      w.post({ kind: 'confirm', marks: [{ id: B, through: 2, rev: 99, holes: [] }] });
      await w.status();
    });
    const r = await c.s.build({ at: T0 + 60_000 });
    assert.ok('periods' in r && r.total!.retried === 0, JSON.stringify(r));
    await w.done(w.starts[0]!);
    assert.ok(await w.planned(), 'touched after the snapshot');
  } finally {
    await c.s.close();
  }
});

for (const how of ['aborted three times', 'too big', 'cancelled', 'followed by another build'] as const) {
  test(`S6a (guard 7): a build ${how} has no dirt to clear: buildDone refuses it, and its period stays planned`, async () => {
    const c = await twoUploaded(how === 'too big' ? { limits: { buildMaxSegment: 1 } } : {});
    try {
      await idle(c);
      const w = workerOf(c);
      let learned = 0;
      if (how === 'aborted three times') {
        const call = c.inner.index.call.bind(c.inner.index);
        c.inner.index.call = (async (ask: unknown, ms: number) => {
          if ((ask as { kind: string }).kind === 'buildEnd') await learnNow(c, `Lq${++learned}x7wP2mK9vR4tN8zB${learned}`);
          return call(ask, ms);
        }) as typeof c.inner.index.call;
      }
      const r = await c.s.build({ at: T0 + 60_000 });
      if (how === 'aborted three times') assert.ok('periods' in r && r.gaveUp?.length === 1 && learned === 3, JSON.stringify(r));
      else if (how === 'too big') assert.ok('periods' in r && r.gaveUp?.[0]?.tooBig, JSON.stringify(r));
      else assert.ok('periods' in r && !r.gaveUp, JSON.stringify(r));
      if (how === 'cancelled') await c.inner.index.call({ kind: 'buildCancel' }, 10_000);
      if (how === 'followed by another build') {
        const next = await c.inner.index.call<{ buildSeq: number }>({ kind: 'buildStart', t0: r.periods[0]!.t0, t1: r.periods[0]!.t1, held: [] }, 10_000);
        assert.ok(next.buildSeq > w.starts[0]!);
        // The finished one is gone as the next starts, not only at its end.
        await assert.rejects(w.done(w.starts[0]!), /no finished build/);
        await c.inner.index.call({ kind: 'buildCancel' }, 10_000);
      }
      // (Too big: the first, cut into pieces since.)
      await assert.rejects(w.done(w.starts.at(how === 'too big' ? 0 : -1)!), /no finished build/);
      assert.ok(await w.planned());
    } finally {
      await c.s.close();
    }
  });
}

for (const how of ['a flush', 'a reconcile'] as const) {
  test(`S6a: a thread held as its period is built, then readable again (${how} sends it on), has that period built again; while held, the put leaves it clean`, async () => {
    const c = await twoUploaded();
    try {
      await idle(c);
      const w = workerOf(c);
      const folderRead = c.known.folderRead.bind(c.known);
      await holdA(c);
      const r = await c.s.build({ at: T0 + 60_000, keep: c.keep });
      assert.deepEqual(await wordIn(c.keep, r, 'alpha'), [], 'A left out');
      await w.done(w.starts[0]!);
      assert.equal(await w.planned(), false);
      // Still held: a flush holds it again and sends nothing; a reconcile lists it as held.
      heardA(c);
      await c.inner.flush();
      w.post({ kind: 'threads', threads: [A, B].map((id) => ({ id, cuts: [] })), hold: [A] });
      await w.status();
      assert.equal(await w.planned(), false, 'held still: nothing to build');
      c.known.folderRead = folderRead;
      c.recs.set(A, meta(A));
      if (how === 'a flush') {
        heardA(c);
        await c.inner.flush();
      } else w.post({ kind: 'threads', threads: [A, B].map((id) => ({ id, cuts: [] })) });
      await w.status();
      assert.ok(await w.planned(), 'readable: built again, with A');
    } finally {
      await c.s.close();
    }
  });
}

test("S6a (guard 4): the held set is looked at afresh for every thread before a period's snapshot: an idle thread whose folder stopped answering is left out, and held", async () => {
  const c = await twoUploaded();
  try {
    await idle(c);
    const noted: string[] = [];
    const settledAt: number[] = [];
    const noteFolder = c.known.noteFolder.bind(c.known);
    c.known.noteFolder = (dir, once) => (noted.push(String(dir)), noteFolder(dir, once));
    const settled = c.known.settled.bind(c.known);
    c.known.settled = (ms) => (settledAt.push(noted.length), settled(ms));
    // Nothing heard of A: only its folder changed (a stuck disk), so no flush would hold it.
    c.known.folderRead = (cwd) => cwd !== '/tmp/repo-a';
    c.recs.set(A, { ...meta(A), cwd: '/tmp/repo-a' });
    const r = await c.s.build({ at: T0 + 60_000, keep: c.keep });
    assert.deepEqual(await wordIn(c.keep, r, 'alpha'), [], "none of A's");
    assert.deepEqual(await wordIn(c.keep, r, 'bravo'), [2]);
    assert.ok((c.inner as unknown as { held: Set<string> }).held.has(A), 'held, so the tick tries it again');
    // Every thread's folder noted before the look the build waits on (before the first reconcile, none may have been).
    assert.ok(noted.includes('/tmp/repo-a') && noted.includes('/tmp/repo'), JSON.stringify(noted));
    assert.ok(settledAt.length && settledAt[0]! >= 2, JSON.stringify(settledAt));
  } finally {
    await c.s.close();
  }
});

test("S7: a thread that comes to a brand-new folder as a period's build starts (after the values settled) is left out: that folder's values aren't in", async () => {
  const root = tmpDir();
  const fresh = path.join(root, 'home', 'fresh');
  fs.mkdirSync(path.join(fresh, '.git'), { recursive: true });
  const known = new KnownValues({ env: {}, home: path.join(root, 'home') });
  const c = await twoUploaded({ known });
  try {
    await idle(c);
    // The new folder's look, held until the build is over.
    const inner = known as unknown as { lookInFolder(dir: string): Promise<void> };
    const look = inner.lookInFolder.bind(known);
    let letGo = () => {};
    const gate = new Promise<void>((r) => (letGo = r));
    inner.lookInFolder = async (dir) => {
      if (dir === fresh) await gate;
      await look(dir);
    };
    const side = c.s as unknown as { sweepForBuild(): Promise<void> };
    const sweep = side.sweepForBuild.bind(c.s);
    // After valuesSettled and the flush, before the held set is looked at.
    side.sweepForBuild = async () => {
      await sweep();
      c.recs.set(A, { ...meta(A), cwd: fresh });
    };
    const r = await c.s.build({ at: T0 + 60_000, keep: c.keep });
    letGo();
    assert.deepEqual(await wordIn(c.keep, r, 'alpha'), [], "none of A's");
    assert.deepEqual(await wordIn(c.keep, r, 'bravo'), [2]);
  } finally {
    await c.s.close();
  }
});

// ---- S6b: the put sequence (archive-put.ts), end to end: the runner's build
// and worker, the fake text backend, and the segments through Convex's own
// functions and upload route (test/helpers/segment-backend.ts).

// Two threads uploaded, and Convex's segment functions behind them.
async function withConvex(extra: SideExtra = {}) {
  const cs = await convexSegments();
  const c = await twoUploaded({ segments: cs.api, limits: { putRetryMs: 0, ...extra.limits }, ...extra });
  await idle(c);
  return { ...c, cs };
}
const DEC = (x: { t0: number; t1: number | null }) => x.t0 <= T0 && (x.t1 === null || T0 < x.t1);
// Whether December's first period is still dirty (buildPlan lists it).
const decDirty = async (c: Awaited<ReturnType<typeof withConvex>>) => (await c.inner.index.call<{ t0: number; t1: number | null }[]>({ kind: 'buildPlan' }, 10_000)).some(DEC);
// Every word of each live segment's, read back from the stored parts as a search will.
async function liveWords(cs: ConvexSegments, ws: string[]): Promise<string[]> {
  const found = new Set<string>();
  for (const s of (await cs.live()).segments) {
    const files = cs.b.rows('archiveSegmentFiles').filter((f) => f.segmentId === s.id).sort((x, y) => x.part - y.part);
    const seg = await SegmentReader.open(partsReader(async (part, start, end) => new Uint8Array(cs.blobs.get(files[part]!.storageId)!.subarray(start, end))));
    for (const w of ws) if (await seg.lookup(w)) found.add(w);
  }
  return ws.filter((w) => found.has(w));
}

test('S6b: tb archive build --upload puts each dirty period as one segment, clears its dirt, and the words are in Convex', async () => {
  const c = await withConvex();
  try {
    assert.ok(await decDirty(c));
    const r = await c.s.build({ upload: true });
    assert.ok('periods' in r && r.uploaded && !r.gaveUp, JSON.stringify(r));
    const dec = r.periods.find(DEC)!;
    assert.ok(dec.put?.id, JSON.stringify(dec));
    assert.deepEqual((await c.cs.live()).segments.map((x) => x.id), [dec.put.id]);
    assert.deepEqual(await liveWords(c.cs, ['alpha', 'bravo']), ['alpha', 'bravo']);
    assert.equal(await decDirty(c), false);
    assert.match(formatBuild(r), /put into Convex/);
    assert.equal(buildExit(r), 0);
  } finally {
    await c.s.close();
  }
});

// A live segment of the runner's seeded straight into Convex's table (as another put left it).
async function seedSegment(cs: ConvexSegments, t0: number, t1: number | null): Promise<string> {
  return (await cs.b.ctx.db.insert('archiveSegments', { runnerId: 'laptop000001', put: 'seeded', replaces: [], t0, t1, builtRev: 1, buildSeq: 1, parts: 1, bytes: 4096, at: Date.now(), front: { format: 1, tokenizer: 'fts5-unicode61/1', rules: 1, seed: 1, docs: 1, tokens: 1, slots: 1, postingsStart: 6144, bytes: 6144 } })) as string;
}
const putNames = (cs: ConvexSegments) => cs.calls.filter((x) => x.startsWith('putSegment ')).map((x) => x.slice(11));
const decGave = (r: BuildResult) => ('periods' in r ? r.gaveUp?.find(DEC) : undefined);

test('S6b: a removal under the put (Convex holding less of A after the snapshot) leaves the period dirty though the put went', async () => {
  const c = await withConvex();
  const side = c.inner.index as unknown as { post: (ask: unknown) => void };
  try {
    c.cs.hooks.put = async () => {
      side.post({ kind: 'confirm', marks: [{ id: A, through: 1, rev: 999, holes: [] }] });
      await c.inner.index.call({ kind: 'status' }, 10_000);
      return undefined;
    };
    const r = await c.s.build({ upload: true });
    assert.ok('periods' in r && r.periods.find(DEC)?.put?.id, JSON.stringify(r));
    assert.ok(await decDirty(c), 'touched after its snapshot: built again next time');
  } finally {
    await c.s.close();
  }
});

test('S6b: `stale` (a segment put in the span since the live set was read) reads the live set again and puts under a new name, replacing it', async () => {
  const c = await withConvex();
  try {
    let other = '';
    c.cs.hooks.put = async (_a, n) => {
      if (n === 1) other = await seedSegment(c.cs, T0, T0 + 3_600_000);
      return undefined;
    };
    const r = await c.s.build({ upload: true });
    const dec = 'periods' in r ? r.periods.find(DEC) : undefined;
    assert.ok(dec?.put?.id && dec.put.replaced === 1 && dec.put.tries === 2, JSON.stringify(r));
    const names = putNames(c.cs);
    assert.equal(names.length, 2);
    assert.notEqual(names[0], names[1], 'a fresh name');
    assert.equal(c.cs.calls.filter((x) => x === 'liveSegments').length, 2);
    assert.deepEqual((await c.cs.live()).segments.map((x) => x.id), [dec.put.id]);
    assert.ok(c.cs.retired().some((x) => x._id === other));
    assert.equal(await decDirty(c), false);
  } finally {
    await c.s.close();
  }
});

test('S6b: no room for a part (the ticket says retryLater) waits: the period is given up for this run, not tried again in it, its dirt kept', async () => {
  const c = await withConvex();
  try {
    c.cs.hooks.ticket = () => ({ throw: Object.assign(new Error('No room for the archive index now'), { data: { kind: 'retryLater' } }) });
    const r = await c.s.build({ upload: true });
    const g = decGave(r);
    assert.ok(g?.room && g.put, JSON.stringify(r));
    assert.equal(c.cs.calls.filter((x) => x === 'indexUploadUrl').length, 1, 'once');
    assert.deepEqual(putNames(c.cs), []);
    assert.ok(await decDirty(c));
    assert.match(formatBuild(r), /built, not put: no room for it in Convex now .* \(it waits for room; its changes stay to be put\)/);
    assert.equal(buildExit(r), 1);
  } finally {
    await c.s.close();
  }
});

test('S6b: a crash after the put, before buildDone: the period stays dirty, and the next run puts it again, replacing the one before', async () => {
  const c = await withConvex();
  try {
    const call = c.inner.index.call.bind(c.inner.index);
    let crash = true;
    c.inner.index.call = (async (ask: unknown, ms: number) => {
      if ((ask as { kind: string }).kind === 'buildDone' && crash) throw new Error('the runner stopped');
      return call(ask, ms);
    }) as typeof c.inner.index.call;
    const one = await c.s.build({ upload: true });
    const first = 'periods' in one ? one.periods.find(DEC)?.put?.id : undefined;
    assert.ok(first, JSON.stringify(one));
    assert.ok(await decDirty(c));
    crash = false;
    const two = await c.s.build({ upload: true });
    const second = 'periods' in two ? two.periods.find(DEC)?.put : undefined;
    assert.ok(second?.id && second.replaced === 1, JSON.stringify(two));
    assert.deepEqual((await c.cs.live()).segments.map((x) => x.id), [second.id]);
    assert.ok(c.cs.retired().some((x) => x._id === first));
    assert.equal(await decDirty(c), false);
    assert.deepEqual(await liveWords(c.cs, ['alpha', 'bravo']), ['alpha', 'bravo']);
  } finally {
    await c.s.close();
  }
});

test("S6b: a lost answer is asked again under the same name, and Convex's `ok` for it is DONE: one segment", async () => {
  const c = await withConvex();
  try {
    c.cs.hooks.put = (_a, n) => (n === 1 ? { lose: true } : undefined);
    const r = await c.s.build({ upload: true });
    const dec = 'periods' in r ? r.periods.find(DEC)?.put : undefined;
    assert.ok(dec?.id && dec.tries === 2, JSON.stringify(r));
    const names = putNames(c.cs);
    assert.deepEqual(names, [names[0], names[0]]);
    assert.equal((await c.cs.live()).segments.length, 1);
    assert.equal(await decDirty(c), false);
  } finally {
    await c.s.close();
  }
});

test('S6b: a lost answer, then `stale` for the same put, is a replan (never DONE): the live set read again, a fresh put replacing what the lost one put', async () => {
  const c = await withConvex();
  try {
    c.cs.hooks.put = (_a, n) => (n === 1 ? { lose: true } : n === 2 ? { answer: { refused: 'stale', message: 'replaces changed' } } : undefined);
    const r = await c.s.build({ upload: true });
    const dec = 'periods' in r ? r.periods.find(DEC)?.put : undefined;
    assert.ok(dec?.id && dec.tries === 3 && dec.replaced === 1, JSON.stringify(r));
    const names = putNames(c.cs);
    assert.equal(names[0], names[1]);
    assert.notEqual(names[2], names[0]);
    assert.deepEqual((await c.cs.live()).segments.map((x) => x.id), [dec.id]);
    assert.equal(c.cs.retired().length, 1, 'the lost one, replaced');
  } finally {
    await c.s.close();
  }
});

test('S6b: retryLater, gone and the replan are one budget a period a run: a backend that never settles is tried PUT_TRIES times in all, then given up, its dirt kept', async () => {
  const c = await withConvex();
  try {
    c.cs.hooks.put = (_a, n) => (n % 2 ? { throw: Object.assign(new Error("part 0's front couldn't be read"), { data: { kind: 'retryLater' } }) } : { answer: { refused: 'gone', message: 'a part expired' } });
    const r = await c.s.build({ upload: true });
    const g = decGave(r);
    assert.ok(g && /tried 6 times/.test(g.why), JSON.stringify(r));
    assert.equal(putNames(c.cs).length, 6);
    assert.ok(c.cs.calls.filter((x) => x === 'liveSegments').length <= 4);
    assert.ok(await decDirty(c));
  } finally {
    await c.s.close();
  }
});

test("S6b, S7: a day too big for one put is said, never ticketed or put, its dirt kept", async () => {
  const c = await withConvex({ limits: { buildMaxSegment: 1 } });
  try {
    const r = await c.s.build({ upload: true });
    assert.ok('periods' in r && r.gaveUp?.length === 1 && r.gaveUp.every((g) => g.tooBig), JSON.stringify(r));
    assert.deepEqual(c.cs.calls, ['liveSegments']);
    assert.equal((await c.inner.index.call<unknown[]>({ kind: 'buildPlan' }, 10_000)).length, 1, 'still to be put');
  } finally {
    await c.s.close();
  }
});

test('S6b: an older backend (no segment calls) puts nothing: --upload says why before anything is built, and the trial build still works', async () => {
  const c = await twoUploaded();
  try {
    await idle(c);
    await assert.rejects(c.s.build({ upload: true }), /older than API 169/);
    assert.ok(!c.kinds.includes('buildPlan'));
    const r = await c.s.build({ keep: c.keep });
    assert.ok('periods' in r && !r.uploaded);
  } finally {
    await c.s.close();
  }
});

test('S6b: uploading text and building without --upload puts nothing: Convex hears no segment call', async () => {
  const c = await withConvex();
  try {
    await c.s.uploadNow();
    const r = await c.s.build({ keep: c.keep });
    assert.ok('periods' in r && !r.uploaded);
    assert.deepEqual(c.cs.calls, []);
    assert.ok(await decDirty(c));
  } finally {
    await c.s.close();
  }
});

for (const how of ['this runner handing over', 'a handover starting mid-sequence'] as const) {
  test(`S6b: the handover guard: ${how} puts nothing`, async () => {
    let handing: string | undefined;
    const c = await withConvex({ handingOver: () => handing });
    try {
      if (how === 'this runner handing over') handing = 'this runner is handing over to a newer one';
      if (how === 'a handover starting mid-sequence') {
        // During the part's upload, with no error: nothing after it goes, putSegment least of all.
        c.cs.hooks.upload = () => ((handing = 'this runner is handing over to a newer one'), undefined);
        const r = await c.s.build({ upload: true });
        assert.match(decGave(r)?.why ?? '', /built, not put: this runner is handing over/, JSON.stringify(r));
        assert.deepEqual(putNames(c.cs), []);
      } else {
        await assert.rejects(c.s.build({ upload: true }), /nothing is put: /);
        assert.deepEqual(c.cs.calls, []);
      }
      assert.ok(await decDirty(c));
    } finally {
      await c.s.close();
    }
  });
}

for (const when of ["during a put's upload", 'as a put is taken'] as const) {
  test(`S7: a handover starting ${when} ends the build there: no later period is built`, async () => {
    let handing: string | undefined;
    const c = await withConvex({ handingOver: () => handing });
    try {
      const seq = c.b.add({ ...user('november words'), ts: '2026-11-15T12:00:00Z' }, { ...turnEnd, ts: '2026-11-15T12:01:00Z' });
      for (const x of [seq - 1, seq]) c.inner.notify({ method: 'thread.event', params: { threadId: B, event: { seq: x, type: x === seq ? 'turn.completed' : 'user.message' } } });
      await until(async () => {
        await c.s.uploadNow();
        return (c.be.stored.get(B)?.throughSeq ?? -1) >= seq;
      }, 'uploaded');
      await idle(c);
      const hand = () => ((handing = 'this runner is handing over to a newer one'), undefined);
      if (when === 'as a put is taken') c.cs.hooks.put = hand;
      else c.cs.hooks.upload = hand;
      const starts = () => c.kinds.filter((k) => k === 'buildStart').length;
      const before = starts();
      const r = await c.s.build({ upload: true });
      assert.equal(starts() - before, 1, 'December only');
      assert.ok('periods' in r && r.gaveUp?.length === 1 && /handing over/.test(r.gaveUp[0]!.why), JSON.stringify(r));
      assert.equal(r.periods.length, when === 'as a put is taken' ? 1 : 0);
    } finally {
      await c.s.close();
    }
  });
}

// A's thread given `n` words no other has, uploaded: a segment
// of December's period then too big for one part.
async function manyWords(c: Awaited<ReturnType<typeof withConvex>>, n: number): Promise<string[]> {
  // Long ones (the dictionary holds each whole), so fewer make a big segment.
  const words = Array.from({ length: n }, (_, i) => `zq${i.toString(36)}x${crypto.createHash('sha256').update(String(i)).digest('hex').slice(0, 36)}`);
  // A few thousand to an event, each well under a piece's limit.
  const seq = c.a.add(...Array.from({ length: Math.ceil(n / 4000) }, (_, i) => agent(words.slice(i * 4000, (i + 1) * 4000).join(' '))), turnEnd);
  await c.s.range(A, { fromSeq: seq - 1 });
  await until(async () => {
    await c.s.uploadNow();
    return (c.be.stored.get(A)?.throughSeq ?? -1) >= seq;
  }, 'uploaded');
  await idle(c);
  return words;
}

test('S6b: a segment of several parts goes up end to end: a ticket and an upload each, one put naming them in order, its words found', async () => {
  const c = await withConvex();
  try {
    const words = await manyWords(c, 180_000);
    const r = await c.s.build({ upload: true });
    const dec = 'periods' in r ? r.periods.find(DEC) : undefined;
    assert.ok(dec?.put?.id && dec.parts >= 2, JSON.stringify(r).slice(0, 2000));
    assert.equal(c.cs.calls.filter((x) => x === 'upload').length, dec.parts);
    const files = c.cs.b.rows('archiveSegmentFiles').filter((f) => f.segmentId === dec.put!.id);
    assert.equal(files.length, dec.parts);
    assert.deepEqual(await liveWords(c.cs, [words[0]!, words.at(-1)!, 'alpha']), [words[0]!, words.at(-1)!, 'alpha']);
    assert.equal(await decDirty(c), false);
  } finally {
    await c.s.close();
  }
});

test('S6b: the handover guard between the parts of a put: a handover during part 0\'s upload sends no other part and no putSegment', async () => {
  let handing: string | undefined;
  const c = await withConvex({ handingOver: () => handing });
  try {
    await manyWords(c, 180_000);
    c.cs.hooks.upload = () => ((handing = 'this runner is handing over to a newer one'), undefined);
    const r = await c.s.build({ upload: true });
    assert.match(decGave(r)?.why ?? '', /built, not put: this runner is handing over/, JSON.stringify(r).slice(0, 2000));
    assert.deepEqual(c.cs.calls.filter((x) => x === 'upload' || x === 'indexUploadUrl'), ['indexUploadUrl', 'indexUploadUrl', 'upload'], 'its tickets first, then a part at a time');
    assert.deepEqual(putNames(c.cs), []);
    assert.ok(await decDirty(c));
  } finally {
    await c.s.close();
  }
});

test('S6b: the handover guard between a ticket and its upload: a handover during the ticket sends no part and no putSegment', async () => {
  let handing: string | undefined;
  const c = await withConvex({ handingOver: () => handing });
  try {
    c.cs.hooks.ticket = () => ((handing = 'this runner is handing over to a newer one'), undefined);
    const r = await c.s.build({ upload: true });
    assert.match(decGave(r)?.why ?? '', /built, not put: this runner is handing over/, JSON.stringify(r));
    assert.ok(!c.cs.calls.includes('upload'));
    assert.deepEqual(putNames(c.cs), []);
  } finally {
    await c.s.close();
  }
});

test('S6b: `forbidden` stops the whole sequence; `front`, `badArgs` and `tooMany` give the period up (said, dirt kept) and the next goes on', async () => {
  for (const kind of ['forbidden', 'front', 'badArgs', 'tooMany'] as const) {
    const c = await withConvex();
    try {
      // A November event of B's too, uploaded: two periods, December put first.
      const seq = c.b.add({ ...user('november words'), ts: '2026-11-15T12:00:00Z' }, { ...turnEnd, ts: '2026-11-15T12:01:00Z' });
      for (const x of [seq - 1, seq]) c.inner.notify({ method: 'thread.event', params: { threadId: B, event: { seq: x, type: x === seq ? 'turn.completed' : 'user.message' } } });
      await until(async () => {
        await c.s.uploadNow();
        return (c.be.stored.get(B)?.throughSeq ?? -1) >= seq;
      }, 'uploaded');
      await idle(c);
      const spans: number[] = [];
      c.cs.hooks.put = (a, n) => {
        spans.push(a.span.t0);
        if (n > 1) return undefined;
        return kind === 'forbidden' ? { throw: Object.assign(new Error("This runner's key can't put"), { data: { kind: 'forbidden' } }) } : { answer: { refused: kind, message: 'refused' } };
      };
      const r = await c.s.build({ upload: true });
      assert.ok(spans[0]! > spans.at(-1)! || spans.length === 1, 'newest first');
      if (kind === 'forbidden') {
        assert.ok('failed' in r && /refused this runner's segments/.test(r.failed), JSON.stringify(r));
        assert.equal(spans.length, 1, 'nothing after it');
      } else {
        assert.ok('periods' in r, JSON.stringify(r));
        assert.equal(decGave(r)?.refused, kind);
        assert.equal(spans.length, 2, 'the next period goes on');
        assert.ok(r.periods.some((p) => p.put?.id && !DEC(p)), 'November put');
        assert.match(formatBuild(r), /the build or the plan is wrong/);
      }
      assert.ok(await decDirty(c), kind);
    } finally {
      await c.s.close();
    }
  }
});

for (const lost of [false, true]) {
test(`S6b: a period with no words now retires what Convex has for it (a put with no segment${lost ? ', its answer lost' : ''}), and one with nothing to replace puts nothing; both go clean`, async () => {
  const c = await withConvex();
  try {
    // The retire-only put's answer lost (it went in): told so, never "nothing to put".
    if (lost) c.cs.hooks.put = (_a, n) => (n === 2 ? { lose: true } : undefined);
    const one = await c.s.build({ upload: true });
    const first = 'periods' in one ? one.periods.find(DEC)?.put?.id : undefined;
    assert.ok(first);
    // Both threads gone from Convex: the period has nothing to index now.
    const side = c.inner.index as unknown as { post: (ask: unknown) => void };
    side.post({ kind: 'confirm', marks: [], complete: true });
    await c.inner.index.call({ kind: 'status' }, 10_000);
    assert.ok(await decDirty(c));
    const two = await c.s.build({ upload: true });
    const p = 'periods' in two ? two.periods.find(DEC) : undefined;
    assert.ok(p?.empty && p.put && !p.put.id && p.put.replaced === 1, JSON.stringify(two));
    assert.deepEqual((await c.cs.live()).segments, []);
    assert.equal(await decDirty(c), false);
    assert.match(formatBuild(two), /no words, so only retired what it replaced, replacing 1 segment/);
  } finally {
    await c.s.close();
  }
});
}

test('S6b: Convex listing more live segments than it returns: nothing is built or put, and it says so', async () => {
  const c = await withConvex();
  try {
    c.cs.hooks.live = () => ({ answer: { segments: [], more: true } as unknown as PutAnswer });
    const r = await c.s.build({ upload: true });
    assert.ok('failed' in r && /more live index segments/.test(r.failed), JSON.stringify(r));
    assert.ok(!c.kinds.includes('buildStart'));
  } finally {
    await c.s.close();
  }
});

test("S6b: a part's upload with no answer abandons that put for a fresh one (never a second ticket for the same name)", async () => {
  const c = await withConvex();
  try {
    let n = 0;
    c.cs.hooks.upload = () => (++n === 1 ? { lose: true } : undefined);
    const names: string[] = [];
    c.cs.hooks.ticket = (a) => (names.push(a.put), undefined);
    const r = await c.s.build({ upload: true });
    assert.ok('periods' in r && r.periods.find(DEC)?.put?.id, JSON.stringify(r));
    assert.equal(new Set(names).size, 2);
    assert.equal(names.filter((x) => x === names[0]).length, 1, 'the first name once');
  } finally {
    await c.s.close();
  }
});

test("S6b: a midnight passed since a segment was put as today's: the newer periods it reaches into go first (no words there, nothing to put), then the period holding its start retires it with no gap", async () => {
  const c = await withConvex();
  try {
    const old = await seedSegment(c.cs, T0, null);
    const r = await c.s.build({ upload: true });
    assert.ok('periods' in r && !r.gaveUp, JSON.stringify(r));
    const dec = r.periods.find(DEC)!;
    assert.ok(dec.put?.id && dec.put.replaced === 1, JSON.stringify(dec));
    assert.deepEqual((await c.cs.live()).segments.map((x) => x.id), [dec.put.id]);
    assert.ok(c.cs.retired().some((x) => x._id === old));
    // Every period after it as laid out now, newest first, each with nothing to put.
    const after = r.periods.filter((p) => p.t0 > dec.t0);
    assert.ok(after.length && after.every((p) => p.put?.none), JSON.stringify(after));
    assert.deepEqual(r.periods.map((p) => p.t0), [...r.periods.map((p) => p.t0)].sort((x, y) => y - x));
  } finally {
    await c.s.close();
  }
});

test('S6b: --upload with a period (`at`) puts that period alone, and it goes clean', async () => {
  const c = await withConvex();
  try {
    const r = await c.s.build({ at: T0 + 60_000, upload: true });
    assert.ok('periods' in r && r.periods.length === 1 && r.periods[0]!.put?.id && !r.gaveUp, JSON.stringify(r));
    assert.ok(DEC(r.periods[0]!));
    assert.equal(await decDirty(c), false);
  } finally {
    await c.s.close();
  }
});

test("S6b: a runner on a key of its own (Convex at 169) is told only the main Mac's runner puts segments yet, not that the backend is old", async () => {
  const c = await twoUploaded({ segmentsOwnerOnly: true });
  try {
    await assert.rejects(c.s.build({ upload: true }), /only the main Mac's runner \(on the owner key\) puts index segments/);
  } finally {
    await c.s.close();
  }
});

test("S6b (B3): a folder read during the wait at a build's start, with a new value: the build waits for that value in the worker, so the segment doesn't hold it", async () => {
  const V = 'Kp9vN3xT7wQ2mR5zL8bY';
  const c = await twoUploaded();
  try {
    // A's words with V, uploaded before anyone knew V was a secret.
    const seq = c.a.add(user(`the token is ${V}`), turnEnd);
    await c.s.range(A, { fromSeq: seq - 1 });
    await until(async () => {
      await c.s.uploadNow();
      return (c.be.stored.get(A)?.throughSeq ?? -1) >= seq;
    }, 'uploaded');
    await holdA(c);
    const call = c.inner.index.call.bind(c.inner.index);
    let waited = false;
    c.inner.index.call = (async (ask: unknown, ms: number) => {
      if ((ask as { kind: string }).kind === 'buildStart' && !waited) {
        waited = true;
        // During the wait: A's folder read, finding V; the tick lets the held set go.
        c.known.folderRead = () => true;
        c.known.add(V);
        (c.inner as unknown as { held: Set<string> }).held.clear();
        return { wait: 0 };
      }
      return call(ask, ms);
    }) as typeof c.inner.index.call;
    const r = await c.s.build({ at: T0 + 60_000, keep: c.keep });
    assert.ok(waited && 'periods' in r, JSON.stringify(r));
    assert.deepEqual(await wordIn(c.keep, r, V.toLowerCase()), []);
  } finally {
    await c.s.close();
  }
});

test('S6b: a thread whose folder is gone (a deleted worktree) is not held: its folder counts as read, with no values, and it is built', async () => {
  const known = new KnownValues({ env: {}, folders: true, home: tmpDir(), folderMs: 30_000 });
  const c = await twoUploaded({ known });
  try {
    const gone = path.join(tmpDir(), 'deleted-worktree');
    c.recs.set(A, { ...meta(A), cwd: gone });
    const r = await c.s.build({ at: T0 + 60_000, keep: c.keep });
    assert.ok('periods' in r && !r.gaveUp, JSON.stringify(r));
    assert.equal(known.folderRead(gone), true);
    assert.equal((c.inner as unknown as { held: Set<string> }).held.has(A), false);
    assert.deepEqual(await wordIn(c.keep, r, 'alpha'), [1]);
  } finally {
    await c.s.close();
  }
});

// ---- S6b fold-ins through the worker and the build's start

test('S6b: noting threads readable again failing (a full disk) never stops what the message itself does: an update is read, a reconcile goes on, and it is said', async () => {
  const warns: string[] = [];
  const c = await twoUploaded(
    { log: { ...nullLogger, warn: (m: string) => void warns.push(m) } },
    `const over = ArchiveIndex.prototype.leftOutOver;
ArchiveIndex.prototype.leftOutOver = function (why, ids) {
  if (fs.existsSync(M + '/unheld-throws')) throw new Error('disk full');
  return over.call(this, why, ids);
};`,
  );
  try {
    await idle(c);
    c.mark('unheld-throws');
    const w = workerOf(c);
    const seq = c.a.add(agent('more alpha'));
    c.inner.notify({ method: 'thread.event', params: { threadId: A, event: { seq, type: 'assistant.text' } } });
    await c.inner.flush();
    await until(async () => (await c.inner.index.call<{ threads: UploadState[] }>({ kind: 'uploadState' }, 10_000)).threads.find((t) => t.id === A)?.seq === seq, 'read by the worker');
    w.post({ kind: 'threads', threads: [A, B].map((id) => ({ id, cuts: [] })) });
    await w.status();
    await until(async () => warns.filter((m) => /^noting threads a build can take again failed \(tried again when they are next listed\): disk full$/.test(m)).length >= 2, 'said for both');
  } finally {
    await c.s.close();
  }
});

test("S6b: a build's held set is taken again after a wait at its start: a thread held during the wait is left out", async () => {
  const c = await twoUploaded();
  try {
    await idle(c);
    const helds: string[][] = [];
    const call = c.inner.index.call.bind(c.inner.index);
    c.inner.index.call = (async (ask: unknown, ms: number) => {
      const a = ask as { kind: string; held?: string[] };
      if (a.kind === 'buildStart') {
        helds.push([...a.held!]);
        if (helds.length === 1) {
          // Held while the build waits: its folder stopped answering.
          c.known.folderRead = (cwd) => cwd !== '/tmp/held';
          c.recs.set(A, { ...meta(A), cwd: '/tmp/held' });
          return { wait: 0 };
        }
      }
      return call(ask, ms);
    }) as typeof c.inner.index.call;
    const r = await c.s.build({ at: T0 + 60_000, keep: c.keep });
    assert.deepEqual(helds, [[], [A]]);
    assert.deepEqual(await wordIn(c.keep, r, 'alpha'), [], 'A left out');
    assert.deepEqual(await wordIn(c.keep, r, 'bravo'), [2]);
  } finally {
    await c.s.close();
  }
});

test('S6b: the secret values still being read as a build starts gives that try up, and the period is tried again (not a failed build)', async () => {
  const c = await twoUploaded();
  try {
    await idle(c);
    const settled = c.known.settled.bind(c.known);
    let n = 0;
    c.known.settled = (ms) => (++n === 1 ? Promise.resolve(false) : settled(ms));
    const r = await c.s.build({ at: T0 + 60_000 });
    assert.ok('periods' in r && !r.gaveUp && r.total!.retried === 1, JSON.stringify(r));
  } finally {
    await c.s.close();
  }
});

test('S6b: the index opened again forgets the build that ended finished: buildDone refuses it, and its period stays dirty', async () => {
  const c = await twoUploaded();
  try {
    await idle(c);
    const w = workerOf(c);
    const r = await c.s.build({ at: T0 + 60_000 });
    assert.ok('periods' in r && !r.gaveUp, JSON.stringify(r));
    let a = await c.inner.index.call<{ more?: boolean }>({ kind: 'init', dbFile: path.join(c.home, 'archive-search', 'index.db'), threadsDir: path.join(c.home, 'threads') }, 10_000);
    for (let i = 0; a && a.more; i++) {
      assert.ok(i < 10);
      a = await c.inner.index.call<{ more?: boolean }>({ kind: 'initMore' }, 10_000);
    }
    await assert.rejects(w.done(w.starts[0]!), /no finished build/);
    assert.ok(await w.planned());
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

test("a period laid out before 00:15 UTC, as the day closes, is skipped as stale after it, never built as the period that now holds its start", async () => {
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
    // Laid out as 7 December is still today (the open block 1-7), just before 00:15, each built after it.
    fs.writeFileSync(clock, String(Date.parse('2026-12-08T00:14:58Z') - Date.now()));
    const kinds: string[] = [];
    const callWorker = inner.index.call.bind(inner.index);
    inner.index.call = (ask, ms) => {
      const kind = (ask as { kind: string }).kind;
      if (kind === 'buildStart' && !kinds.includes('buildStart')) fs.writeFileSync(clock, String(Date.parse('2026-12-08T00:15:30Z') - Date.now()));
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
    fs.writeFileSync(path.join(keep, `${periodOf(plan(Date.now()), Date.UTC(2026, 9, 15)).t0}.0`), 'in the way');
    const r = await s.build({ keep });
    assert.ok('failed' in r, JSON.stringify(r));
    assert.ok(r.failed.includes(`none of this period's were kept (after 1 period built; the files of ${periodSpan(periodOf(plan(Date.now()), T0 + 60_000))} are in `), r.failed);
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
    await assert.rejects(s.build({ keep }), (e: Error) => e.message.includes(`Convex is unreachable (the files of ${periodSpan(periodOf(plan(Date.now()), T0 + 60_000))} are in `));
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

test('past 45% of the limit the backfill stops while a live thread goes on, says so, and goes on once the limit is raised', async () => {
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
  assert.match(formatArchiveUpload(u.status()), /backfill stopped, text is at 45% of the archive's limit or more/);
  assert.match(formatArchiveUpload({ state: 'up', sent: 1, bytes: 0, behind: 0, usage: { bytes: 0, files: 0, total: 3 * 1024 ** 2, textTotal: 1024 ** 2, limit: 9 * 1024 ** 2, cap: 9 * 1024 ** 2, allowance: 0 } }), /; 1\.0 MiB of text and 2\.0 MiB of search index in use, of the archive's 9\.0 MiB storage limit$/);
  assert.match(formatArchiveUpload(u.status()), /MiB of the archive's 0\.0 MiB storage limit in use/);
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

test("S7: the backfill goes by the text alone: a search index as big as it doesn't hold it up", async () => {
  const { index, threadsDir } = setup();
  new Thread(threadsDir, B).add(user('from before'));
  index.catchUp(B);
  const be = new FakeBackend();
  Object.assign(be, { total: 300, index: 380, limit: 700 });
  const u = uploader({ index, backend: () => be.api });
  await u.run();
  assert.ok(be.stored.has(B));
  assert.equal(u.status().state, 'up');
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

test('tb archive limits reads a size as the owner writes it, and says the limit, the use and where each part stops', () => {
  const G = 1024 ** 3;
  assert.deepEqual(['10G', '650M', '650MiB', '1.5g', '2048', ' 1 T '].map(parseSize), [10 * G, 650 * 1024 ** 2, 650 * 1024 ** 2, 1.5 * G, 2048, 1024 * G]);
  for (const bad of ['', 'ten', '10X', '-1G', '1e9', '10ib', '10 iB', 'G']) assert.equal(parseSize(bad), undefined, bad);
  assert.deepEqual(['10b', '10 KB', '3gib'].map(parseSize), [10, 10 * 1024, 3 * G]);
  const text = formatArchiveLimits({ text: 650 * 1024 ** 2, isDefault: true, textTotal: 455 * 1024 ** 2, min: 64 * 1024 ** 2, max: 1024 * G });
  assert.match(text, /650 MiB \(the default\)/);
  assert.match(text, /455 MiB \(70%\)/);
  assert.match(text, /backfill stops with text at 45% \(292\.5 MiB\)\. .*new index stops at 92% \(85% for weeks before this one\)/);
  // A backend that says the index too.
  const both = formatArchiveLimits({ text: 650 * 1024 ** 2, isDefault: true, textTotal: 455 * 1024 ** 2, indexTotal: 65 * 1024 ** 2, min: 64 * 1024 ** 2, max: 1024 * G });
  assert.match(both, /^in use: 520 MiB \(80%\): 455 MiB of text, 65 MiB of search index$/m);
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
    const usage = <U extends { limit?: number; cap: number }>(u: U | undefined) => (u ? { ...u, indexBytes: 4096, indexFiles: 1 } : u);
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
  index.db.exec('DELETE FROM dirt; DELETE FROM dirt_hour');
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

test('the backfill stops as soon as an answer says 45%, not a few stretches later', async () => {
  const { index, threadsDir } = setup();
  const b = new Thread(threadsDir, B);
  for (let i = 0; i < 8; i++) b.add(user(`old event ${i} ${'x'.repeat(200)}`));
  index.catchUp(B);
  const be = new FakeBackend();
  be.stored.set(B, { threadId: B, throughSeq: -1, rules: SCRUB_RULES_VERSION });
  be.limit = 100_000;
  be.total = 44_999;
  be.grow = true;
  await uploader({ index, backend: () => be.api, limits: { chunkChars: 1 } }).run();
  assert.equal(be.calls.filter((c) => c.startsWith('addText')).length, 1);
});

test('against a 151 backend the backfill has no stop', async () => {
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

test("Convex holding marks of more threads than are read at once is said, once in the log and in the status, until they're all read", async () => {
  const { index, threadsDir } = setup();
  new Thread(threadsDir, A).add(user('one'));
  index.catchUp(A);
  const { api } = new FakeBackend();
  const clock = { t: T0 };
  let [full, page] = [false, 0];
  const many = async () => ({ ...(await api.marks()), marks: [{ threadId: `t${page++}`, throughSeq: 1 }], ...(full ? {} : { next: 'more' }) });
  const said: string[] = [];
  const u = uploader({ index, backend: () => ({ ...api, marks: many }), clock, log: { ...nullLogger, warn: (m: string) => void said.push(m) } });
  await u.run();
  assert.deepEqual([page, u.status().tooManyMarks, index.marksRead()], [400, 400, false]);
  clock.t += 2 * 3600_000;
  await u.run();
  assert.equal(page, 800);
  assert.equal(said.filter((m) => m.includes('more threads than are read at once')).length, 1);
  full = true;
  clock.t += 2 * 3600_000;
  await u.run();
  assert.deepEqual([u.status().tooManyMarks, index.marksRead()], [undefined, true]);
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

test("a build's end whose check throws still takes its temp files away", async () => {
  const c = await twoUploaded(
    {},
    `const buildMark = ArchiveIndex.prototype.buildMark;
ArchiveIndex.prototype.buildMark = function () {
  if (fs.existsSync(M + '/end-throw')) throw new Error('database disk image is malformed');
  return buildMark.call(this);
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
  const c = await twoUploaded({ stale: true });
  let reading = false;
  try {
    duringWait(
      c,
      () => reading,
      () => c.privateNow.add(A),
    );
    reading = true;
    c.kinds.length = 0;
    await assert.rejects(c.s.range(A, { fromSeq: 1 }), /isn't one this computer's index has/);
    // Not read on for it once private: its record still returned, only isPrivate says so.
    assert.ok(!c.kinds.includes('catchUp'), c.kinds.join());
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
    const c = await twoUploaded({ stale: true });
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
  const c = await twoUploaded({ stale: true });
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

test("S5: an active thread, unread bytes in its file as the period starts, is built on the first try, to what Convex holds of it", async () => {
  const c = await twoUploaded();
  try {
    await idle(c);
    // Written, not heard and not read.
    c.a.add(agent('more alpha'));
    const r = await c.s.build({ keep: c.keep });
    assert.ok('periods' in r && r.total!.retried === 0, JSON.stringify(r));
    assert.deepEqual(await wordIn(c.keep, r, 'alpha'), [1]);
    assert.deepEqual(await wordIn(c.keep, r, 'more'), [], 'not read, nor in Convex');
    assert.deepEqual(await wordIn(c.keep, r, 'bravo'), [2]);
  } finally {
    await c.s.close();
  }
});

// ---- B0: piece A's small leftovers

test('a failed thread whose cut came while it was held is tried again as soon as it is not, not after the backoff', async () => {
  const { warns, log } = failWarns();
  const c = await twoUploaded({ log });
  const side = c.inner.index as unknown as { post: (ask: unknown) => void };
  try {
    await idle(c);
    c.mark('throw');
    side.post({ kind: 'update', threads: [{ id: A, cuts: [] }] });
    await until(() => warns.length === 1, 'failed once');
    // The cut comes while A is held (its folder's secrets unread): not tried for it yet.
    side.post({ kind: 'threads', threads: [{ id: A, cuts: CUT }, { id: B, cuts: [] }], hold: [A] });
    for (const word of ['more bravo', 'still more bravo']) {
      c.b.add(agent(word));
      side.post({ kind: 'update', threads: [{ id: B, cuts: [] }] });
      await until(() => rowSize(c.home, B) === fs.statSync(c.b.file).size, 'B read');
    }
    assert.equal(warns.length, 1, 'held: not tried');
    // Its folder read: the same cuts again, and now it's due.
    side.post({ kind: 'threads', threads: [{ id: A, cuts: CUT }, { id: B, cuts: [] }] });
    await until(() => warns.length === 2, 'tried as the hold lifts');
    assert.deepEqual(warns.map((w) => w.tries), [1, 2]);
    c.unmark('throw');
    side.post({ kind: 'update', threads: [{ id: A, cuts: [{ from: 1, to: 1 }, ...CUT] }] });
    await until(() => rowCuts(c.home, A) === JSON.stringify([{ from: 1, to: 1 }, ...CUT]), 'the cut in');
  } finally {
    c.unmark('throw');
    await c.s.close();
  }
});

test("a read failure's words: SQLite's own name for what went wrong, and paths taken out whole, spaces and all", () => {
  const home = tmpDir();
  const file = path.join(home, 'x.db');
  const one = new DatabaseSync(file);
  const two = new DatabaseSync(file, { timeout: 0 });
  const caught = (f: () => unknown) => {
    try {
      f();
    } catch (e) {
      return e;
    }
    assert.fail('it should have thrown');
  };
  try {
    one.exec('CREATE TABLE t(x)');
    const syntax = caught(() => one.exec('bad sql'));
    const syntax2 = caught(() => one.exec('worse sql here'));
    one.exec('BEGIN EXCLUSIVE');
    const locked = caught(() => two.exec('INSERT INTO t VALUES (1)'));
    one.exec('COMMIT');
    assert.equal(failWords(syntax), 'ERR_SQLITE_ERROR: SQL logic error');
    assert.equal(failWords(syntax2), failWords(syntax), 'the same kind of failure, the same words');
    assert.equal(failWords(locked), 'ERR_SQLITE_ERROR: database is locked', 'never masked by another SQLite error');
  } finally {
    one.close();
    two.close();
  }
  // An errno error: its code.
  assert.equal(failWords(Object.assign(new Error(`EMFILE: too many open files, open '${home}/${A}/events.ndjson'`), { code: 'EMFILE' })), 'EMFILE');
  // Not errno: its message, every path in it said as <path>.
  const data = '/Users/someone/Library/Application Support/Threadbear';
  const roots = [data, `${data}/threads`, '/Users/someone'];
  const words = (id: string) => failWords(new Error(`couldn't read ${data}/threads/${id}/events.ndjson: a bad line`), roots);
  assert.equal(words(A), words(B));
  assert.equal(words(A), "couldn't read <path>: a bad line");
  // A colon ending a path is the sentence's: the words after it stay, a slash in them or not.
  assert.equal(failWords(new Error("couldn't read /Users/someone/file: disk I/O error"), roots), "couldn't read <path>: disk I/O error");
  assert.equal(failWords(new Error(`${data}/x.db: read/write failed`), roots), '<path>: read/write failed');
  // A folder named with a colon and a space, the index's file in it: passed in, taken out whole.
  const db = '/Users/someone/Foo: Bar/x.db';
  assert.equal(failWords(new Error(`${db}: disk I/O error`), [...roots, db]), '<path>: disk I/O error');
  assert.equal(failWords(new Error(`${db} permission denied`), [...roots, db]), '<path> permission denied');
  // Two paths, the second one not passed in: each its own, the words between them kept.
  assert.equal(failWords(new Error(`${data}/x.db: cannot open /other/file: EACCES`), [...roots, `${data}/x.db`]), '<path>: cannot open <path>: EACCES');
  const quoted = (id: string) => failWords(new Error(`no file at '/tmp/a folder/${id}/blobs/x', so not read`));
  assert.equal(quoted(A), quoted(B));
  assert.equal(quoted(A), "no file at '<path>', so not read");
});

test('a private thread never indexed is excluded with nothing for Convex to clear: no drop is ever asked for it', async () => {
  const c = await twoUploaded();
  const C = '33333333-cccc-4000-8000-000000000003';
  try {
    await idle(c);
    // This runner's, private before anything listed it (so never indexed, maybe = 0).
    c.privateNow.add(C);
    c.recs.set(C, meta(C));
    await (c.inner as unknown as { reconcile: () => Promise<void> }).reconcile();
    const st = await c.inner.index.call<{ excluded: string[]; uncleared: string[] }>({ kind: 'uploadState' }, 10_000);
    assert.ok(st.excluded.includes(C), 'out for good');
    assert.ok(!st.uncleared.includes(C), 'nothing of it Convex may hold');
    c.be.calls.length = 0;
    await c.s.uploadNow();
    assert.ok(!c.be.calls.some((x) => x.startsWith('dropText')), c.be.calls.join());
  } finally {
    await c.s.close();
  }
});

for (const how of ['gone', 'replaced'] as const) {
  test(`S5: a thread whose file is ${how} as the period starts is built on the first try, from what Convex holds of it`, async () => {
    const c = await twoUploaded();
    try {
      await idle(c);
      if (how === 'gone') fs.rmSync(c.a.file);
      else {
        // The same bytes in a new file put in its place.
        fs.copyFileSync(c.a.file, `${c.a.file}.new`);
        fs.renameSync(`${c.a.file}.new`, c.a.file);
      }
      const r = await c.s.build({ keep: c.keep });
      assert.ok('periods' in r && r.total!.retried === 0, JSON.stringify(r));
      assert.deepEqual(await wordIn(c.keep, r, 'alpha'), [1]);
      assert.deepEqual(await wordIn(c.keep, r, 'bravo'), [2]);
    } finally {
      await c.s.close();
    }
  });
}

test("read_thread of a thread moved to another folder while it waits: that folder's secrets are waited for, then it's caught up", async () => {
  const c = await twoUploaded();
  const asked: { kind: string; threadId?: string }[] = [];
  const call = c.inner.index.call.bind(c.inner.index);
  c.inner.index.call = (ask, ms) => (asked.push(ask as { kind: string }), call(ask, ms));
  const noted: string[] = [];
  const noteFolder = c.known.noteFolder.bind(c.known);
  c.known.noteFolder = (cwd, once) => (noted.push(cwd ?? ''), noteFolder(cwd, once));
  let reading = false;
  try {
    const fired = duringWait(
      c,
      () => reading,
      () => c.recs.set(A, { ...meta(A), cwd: '/tmp/elsewhere' }),
    );
    reading = true;
    await c.s.range(A, { fromSeq: 1 });
    assert.ok(fired());
    assert.deepEqual(noted.slice(-2), ['/tmp/repo', '/tmp/elsewhere'], 'its new folder looked at too');
    assert.deepEqual(asked.filter((a) => a.kind === 'catchUp').map((a) => a.threadId), [A], 'caught up after');
  } finally {
    await c.s.close();
  }
});

test('a held thread is flushed by a thread.updated only when its cuts changed since it was held', async () => {
  const c = await twoUploaded();
  const x = c.inner as unknown as { held: Set<string>; dirty: Set<string> };
  try {
    await idle(c);
    const folderRead = c.known.folderRead.bind(c.known);
    c.known.folderRead = (cwd) => (cwd === '/tmp/held' ? false : folderRead(cwd));
    c.recs.set(A, { ...meta(A), cwd: '/tmp/held' });
    heardA(c);
    await c.inner.flush();
    assert.ok(x.held.has(A), 'held');
    const updated = () => c.inner.notify({ method: 'thread.updated', params: { thread: { id: A } } });
    // A cut while it's held: flushed, and held again with it (the worker still has the cuts from before).
    c.recs.set(A, { ...meta(A), cwd: '/tmp/held', withheldSeqs: [2] });
    updated();
    assert.ok(x.dirty.has(A), 'a new cut: flushed');
    await c.inner.flush();
    assert.ok(x.held.has(A) && !x.dirty.has(A), 'held again');
    // Updates that leave the cuts as they were held with: left to the tick, however often they come.
    updated();
    updated();
    assert.ok(!x.dirty.has(A), 'the same cuts: not flushed again');
  } finally {
    await c.s.close();
  }
});

// ---- S1: where values were masked is kept with each row (docs/archive-search-plan.md, stage 3)

const CHUNK = { maxChars: 1 << 30, maxBlock: 9 << 20 };
type RowNow = { id: number; seq: number; piece: number; raw: string; shown: string; spans: [number, number][] };
// Every row of a thread: its text as it went in, as shown (rowText, what a build and the readers show), and its spans kept.
function rowsOf(index: ArchiveIndex, id: string): RowNow[] {
  const t = index.db.prepare('SELECT n FROM threads WHERE id = ?').get(id) as { n: number };
  const rows = index.db.prepare('SELECT id FROM rows WHERE id BETWEEN ? AND ? ORDER BY id').all(t.n * 2 ** 32, t.n * 2 ** 32 + 2 ** 32 - 1) as { id: number }[];
  return rows.map((r) => {
    const x = index.rowText(r.id);
    return { id: r.id, seq: Math.floor((r.id % 2 ** 32) / 256), piece: r.id % 256, raw: x?.raw ?? '', shown: x?.masked() ?? '', spans: x?.kept ?? [] };
  });
}
// The index with only `keep` of its values (a restart after an .env lost the rest): those gone are forgotten at its next stretch, look or pass.
function forgetAll(index: ArchiveIndex, dbFile: string, threadsDir: string, keep: string[] = []): ArchiveIndex {
  index.close();
  const known = new KnownValues({ env: {}, folders: false });
  known.adopt(keep);
  const after = openIndex(dbFile, threadsDir, known);
  after.scanNext();
  return after;
}
// Every thread's pass (archive-worker.ts's pump, all at once), `maxMs` a slice: how many slices.
function passAll(index: ArchiveIndex, maxMs = 60_000): number {
  let steps = 0;
  let threads = 0;
  for (let c = index.spansNext(); c; c = index.spansNext()) {
    assert.ok(++threads < 50, 'a thread passed again and again');
    while (!c.done) {
      c = index.spansStep(c, maxMs);
      assert.ok(++steps < 100_000, 'a pass that never ends');
    }
    if (c.stopped) break;
  }
  return steps;
}
// As an index from before S1 left its rows: no spans, every thread owing the pass.
function asBeforeS1(index: ArchiveIndex): void {
  index.db.exec('UPDATE rows SET spans = NULL; UPDATE threads SET spn = -1');
}
const owes = (index: ArchiveIndex, id: string) => (index.db.prepare('SELECT spn < max(sent, 0) AS owed FROM threads WHERE id = ?').get(id) as { owed: number }).owed === 1;
const sentText = (b: { z: Uint8Array | null }) => (b.z ? new TextDecoder().decode(inflateRaw(b.z)) : '');

test('S1: spans give exactly what masking gives, a value at a time or several, overlapping ones as one, never half a surrogate pair', () => {
  const k = new KnownValues({ env: {}, folders: false });
  const wide = `orgpart-${SECRET}-tailpart`;
  k.adopt([SECRET, LATER]);
  const text = `a ${SECRET} b ${LATER}${LATER} c ${wide} d ${SECRET.slice(0, 12)}`;
  const spans = k.maskSpans(text);
  assert.equal(applySpans(text, spans), k.mask(text));
  assert.equal(k.mask(text), `a [REDACTED] b [REDACTED][REDACTED] c orgpart-[REDACTED]-tailpart d [REDACTED]`, 'two side by side stay two; a cut-off one masked');
  for (const [b, a] of [['x '.repeat(30), ''], ['', ' y'.repeat(30)], [`pre ${SECRET.slice(0, 9)}`, `${LATER.slice(0, 7)} post`]]) assert.equal(applySpans(text, k.maskSpans(text, b, a)), k.maskBetween(text, b, a));
  // A wider value learned later, over one already masked: one span, one "[REDACTED]".
  const w = new KnownValues({ env: {}, folders: false });
  w.adopt([wide]);
  const both = unionSpans(k.maskSpans(text), w.maskSpans(text));
  assert.match(applySpans(text, both), / c \[REDACTED\] d /);
  assert.deepEqual(unionSpans(both, k.maskSpans(text)), both, 'idempotent');
  assert.deepEqual(unionSpans(w.maskSpans(text), k.maskSpans(text)), both, 'either order');
  // A value that starts on the low half of a pair is widened to the whole pair.
  const s = new KnownValues({ env: {}, folders: false });
  const astral = '\u{1F600}';
  const v = `${astral.slice(1)}Kd8pQ2xL7vR4mT9n`;
  s.adopt([v]);
  const t2 = `go ${astral}Kd8pQ2xL7vR4mT9n end`;
  assert.deepEqual(s.maskSpans(t2), [[3, 21]]);
  assert.equal(applySpans(t2, s.maskSpans(t2)), 'go [REDACTED] end');
});

test('S1: a value masked as its stretch went up stays masked once forgotten (search, snippets, range, what a build reads, a re-send), the rows kept as they went in', () => {
  const { index, threadsDir, known, dbFile } = setup();
  new Thread(threadsDir, A).add(user(`the token is ${SECRET} ok`), agent('done'));
  index.catchUp(A);
  learn(index, known, [SECRET]);
  const c = index.chunk(A, 0, 2, CHUNK)!;
  assert.ok(!c.blocks.some((b) => sentText(b).includes(SECRET)), 'masked on the way up');
  const after = forgetAll(index, dbFile, threadsDir);
  const rows = rowsOf(after, A);
  assert.ok(rows.some((r) => r.raw.includes(SECRET)), 'kept as it went in');
  for (const r of rows) assert.ok(!r.shown.includes(SECRET), `row ${r.seq} shown raw`);
  assert.match(rows[0]!.shown, /the token is \[REDACTED\] ok/);
  assert.equal(after.search({ query: SECRET }).threads.length, 0, 'not in the FTS5 words');
  assert.equal(after.search({ query: SECRET, mode: 'exact' }).threads.length, 0);
  const hit = after.search({ query: 'token' });
  assert.equal(hit.threads.length, 1, 'the rest still found');
  assert.ok(!JSON.stringify(hit).includes(SECRET), 'nor in a snippet');
  assert.ok(!after.range(A, 0, 2, 1 << 20).events.some((e) => e.text.includes(SECRET)), 'nor in range');
  // Sent again (a redo from a value found earlier, a cut, a rules bump): nothing knows it now, and it's masked all the same.
  const again = after.chunk(A, 0, 2, CHUNK)!;
  assert.ok(!again.blocks.some((b) => sentText(b).includes(SECRET)), 'a re-send masks it');
  assert.deepEqual(rowsOf(after, A), rows, 'nothing changed');
});

test('S1: every piece as it went up is its text with its spans applied, a long blob included; a piece masking leaves alone keeps none', () => {
  const { index, threadsDir, known } = setup();
  const t = new Thread(threadsDir, A);
  const blob = Array.from({ length: 150_000 }, (_, i) => (i % 997 === 0 ? `line ${i} key=${SECRET}` : `line ${i} of a long log`)).join('\n');
  fs.writeFileSync(path.join(threadsDir, A, 'blobs', 'log.txt'), blob);
  t.add(user('plain'), call('r', 'Bash', { command: 'cat log' }), result('r', blob.slice(0, 100), { truncated: true, blobPath: '/x/log.txt' }), turnEnd);
  while (!index.catchUp(A).done);
  learn(index, known, [SECRET]);
  const c = index.chunk(A, 0, stateOf(index, A)!.settled, CHUNK)!;
  const rows = rowsOf(index, A);
  const pieces = c.blocks.filter((b) => b.z);
  assert.ok(pieces.length > 3, 'several pieces');
  for (const b of pieces) {
    const row = rows.find((r) => r.seq === b.seq && r.piece === b.piece)!;
    assert.equal(applySpans(row.raw, row.spans), sentText(b), `seq ${b.seq} piece ${b.piece}`);
    assert.equal(row.spans.length > 0, row.raw !== sentText(b), `spans only where masking changed it (seq ${b.seq} piece ${b.piece})`);
  }
  assert.ok(rows.some((r) => !r.spans.length && r.raw));
  assert.ok(rows.some((r) => r.spans.length));
});

test('S1: a piece too big for a file, and the rest of an event cut short, keep their spans, not the note that went up in their place', () => {
  const { index, threadsDir, known, dbFile } = setup();
  new Thread(threadsDir, A).add(user(`a key ${SECRET} and then some more words to pass ten bytes`));
  index.catchUp(A);
  learn(index, known, [SECRET]);
  const c = index.chunk(A, 1, 1, { maxChars: 1 << 30, maxBlock: 10 })!;
  assert.match(sentText(c.blocks[0]!), /too big for one archive file/);
  assert.match(rowsOf(forgetAll(index, dbFile, threadsDir), A)[0]!.shown, /^a key \[REDACTED\] and then/);
  // An event past maxEvent: the piece that trips it and every one after go as one note; each is kept masked.
  const { index: i2, threadsDir: d2, known: k2, dbFile: f2 } = setup();
  const blob = Array.from({ length: 150_000 }, (_, i) => (i % 500 === 0 ? `line ${i} key=${SECRET}` : `line ${i} of a long log ${i * 7919}`)).join('\n');
  const t = new Thread(d2, B);
  fs.writeFileSync(path.join(d2, B, 'blobs', 'log.txt'), blob);
  t.add(call('r', 'Bash', { command: 'cat log' }), result('r', blob.slice(0, 100), { truncated: true, blobPath: '/x/log.txt' }), turnEnd);
  while (!i2.catchUp(B).done);
  learn(i2, k2, [SECRET]);
  const big = i2.chunk(B, 0, stateOf(i2, B)!.settled, { ...CHUNK, maxEvent: 20_000 })!;
  assert.equal(big.cut?.length, 1);
  const ev = big.cut![0]!;
  const sentPieces = big.blocks.filter((b) => b.seq === ev).length;
  const rows = rowsOf(forgetAll(i2, f2, d2), B).filter((r) => r.seq === ev);
  assert.ok(rows.length > sentPieces + 1, 'pieces after the cut went as no block of their own');
  assert.ok(rows.slice(sentPieces).some((r) => r.raw.includes(SECRET)));
  assert.ok(rows.every((r) => !r.shown.includes(SECRET)), 'every piece of it kept masked, the ones after the cut too');
});

test('S1: a stretch whose recording fails keeps nothing: its spans, words and `sent` together, or none of them', () => {
  const { index, threadsDir, known } = setup();
  new Thread(threadsDir, A).add(user(`one ${SECRET}`), user(`two ${SECRET}`));
  index.catchUp(A);
  learn(index, known, [SECRET]);
  const x = index as unknown as { keepSpans: (...a: unknown[]) => boolean };
  const real = x.keepSpans.bind(index);
  let calls = 0;
  x.keepSpans = (...a) => {
    const r = real(...a);
    if (++calls === 2) throw new Error('disk full');
    return r;
  };
  assert.throws(() => index.chunk(A, 0, 2, CHUNK), /disk full/);
  assert.ok(rowsOf(index, A).every((r) => !r.spans.length), 'the first piece rolled back too');
  assert.equal(stateOf(index, A)!.sent, -1);
  assert.equal(index.search({ query: 'one' }).threads.length, 1);
  x.keepSpans = real;
  index.chunk(A, 0, 2, CHUNK);
  assert.ok(rowsOf(index, A).every((r) => r.spans.length) && stateOf(index, A)!.sent === 2);
  assert.ok(!owes(index, A), '`spn` followed `sent`');
});

test('S1 (review A): an answer lost and a value learned before the retry, which Convex answers stale: the look still finds it, as it reads the rows as they went in', () => {
  const { index, threadsDir, known } = setup();
  new Thread(threadsDir, A).add(user('first, plain'), user(`pasted ${LATER}`));
  index.catchUp(A);
  learn(index, known, [SECRET]);
  index.chunk(A, 0, 2, CHUNK); // Convex took it, LATER raw; its answer was lost.
  learn(index, known, [SECRET, LATER]);
  index.chunk(A, 0, 2, CHUNK); // The retry, masked with LATER, which Convex answers stale: it keeps the first copy.
  assert.ok(rowsOf(index, A)[1]!.spans.length, 'the retry kept its spans');
  index.noteSent(A, 2, true);
  assert.ok(scanAll(index, known) > 0);
  assert.equal(stateOf(index, A)!.redo, 2, 'found: dropped and sent again');
});

test('S1 (the overlap case): a value holding one already masked, learned in either order, is found by the look and masked whole, also once both are forgotten', () => {
  const wide = `orgpart-${SECRET}-tailpart`;
  for (const order of [[[SECRET], [SECRET, wide]], [[wide], [wide, SECRET]]]) {
    const { index, threadsDir, known, dbFile } = setup();
    new Thread(threadsDir, A).add(user(`connect with ${wide} now`), user('next'));
    index.catchUp(A);
    learn(index, known, order[0]!);
    index.chunk(A, 0, 2, CHUNK);
    learn(index, known, order[1]!);
    assert.ok(scanAll(index, known) > 0);
    assert.equal(stateOf(index, A)!.redo, 1, `${order[0]}: found`);
    const again = index.chunk(A, 1, 2, CHUNK)!;
    assert.equal(sentText(again.blocks[0]!), 'connect with [REDACTED] now');
    const after = forgetAll(index, dbFile, threadsDir);
    assert.equal(rowsOf(after, A)[0]!.shown, 'connect with [REDACTED] now');
    assert.equal(after.search({ query: 'tailpart' }).threads.length, 0);
    assert.equal(sentText(after.chunk(A, 1, 2, CHUNK)!.blocks[0]!), 'connect with [REDACTED] now');
  }
});

test('S1: the look keeps the spans of what it finds at once, so a value forgotten before its stretch goes again stays masked', () => {
  const { index, threadsDir, known, dbFile } = setup();
  new Thread(threadsDir, A).add(user('plain'), user(`pasted ${LATER} here`));
  index.catchUp(A);
  learn(index, known, [SECRET]);
  index.chunk(A, 0, 2, CHUNK);
  learn(index, known, [SECRET, LATER]);
  scanAll(index, known);
  assert.equal(stateOf(index, A)!.redo, 2);
  assert.ok(rowsOf(index, A)[1]!.spans.length, 'kept as found');
  assert.equal(index.search({ query: LATER }).threads.length, 0, 'out of the words');
  // Forgotten before the upload got to send it again: sent masked all the same.
  const after = forgetAll(index, dbFile, threadsDir, [SECRET]);
  assert.equal(sentText(after.chunk(A, 2, 2, CHUNK)!.blocks[0]!), 'pasted [REDACTED] here');
});

test('S1 (review B): the pass may stop anywhere, between the halves of a value across two pieces included; killed there it begins again, and the same again changes nothing', () => {
  const { index, threadsDir, known, dbFile } = setup();
  const t = new Thread(threadsDir, A);
  const blob = Array.from({ length: 150_000 }, (_, i) => `line ${i} of a long log ${i * 31}`).join('\n');
  fs.writeFileSync(path.join(threadsDir, A, 'blobs', 'log.txt'), blob);
  t.add(call('r', 'Bash', { command: 'cat log' }), result('r', blob.slice(0, 100), { truncated: true, blobPath: '/x/log.txt' }), turnEnd);
  while (!index.catchUp(A).done);
  // A value made of the end of one piece and the start of the next (learned after the cut, so the cut didn't avoid it).
  const all0 = rowsOf(index, A);
  const ev = all0.find((r) => r.piece === 2)!.seq;
  const rows0 = all0.filter((r) => r.seq === ev);
  const split = rows0[0]!.raw.slice(-12) + rows0[1]!.raw.slice(0, 12);
  learn(index, known, [split]);
  index.chunk(A, 0, stateOf(index, A)!.settled, CHUNK);
  asBeforeS1(index);
  // One row a slice, then the worker gone after the first piece.
  let c = index.spansStep(index.spansNext()!, 0);
  while (!c.done && c.next <= rows0[0]!.id) c = index.spansStep(c, 0);
  assert.ok(!c.done);
  index.close();
  const again = openIndex(dbFile, threadsDir, known);
  const mid = rowsOf(again, A).filter((r) => r.seq === ev);
  assert.ok(mid[0]!.spans.length && !mid[1]!.spans.length, 'stopped between the two halves');
  assert.ok(!mid[1]!.shown.includes(split.slice(12)), 'the second half masked on read meanwhile, from its neighbour as it went in');
  assert.ok(owes(again, A));
  passAll(again, 0);
  assert.ok(!owes(again, A));
  const done = rowsOf(again, A).filter((r) => r.seq === ev);
  assert.ok(done[0]!.spans.length && done[1]!.spans.length);
  // Forgotten: both halves stay masked, as read and as sent again.
  const after = forgetAll(again, dbFile, threadsDir);
  const gone = rowsOf(after, A).filter((r) => r.seq === ev);
  assert.ok(!gone[0]!.shown.includes(split.slice(0, 12)) && !gone[1]!.shown.includes(split.slice(12)), 'both halves kept masked');
  const sent = after.chunk(A, ev, ev, CHUNK)!.blocks.map(sentText).join('');
  assert.ok(!sent.includes(split.slice(0, 12)) && !sent.includes(split.slice(12)));
  // Once more from the start: the same.
  after.db.exec('UPDATE threads SET spn = -1');
  const before = rowsOf(after, A);
  passAll(after);
  assert.deepEqual(rowsOf(after, A), before);
});

test("S1: the pass gives every row of a thread from before the spans of the values known now, whatever was sent of it, and can't hide a value learned later from the look", () => {
  const { index, threadsDir, known } = setup();
  new Thread(threadsDir, A).add(...[1, 2, 3, 4, 5].map((i) => user(`event ${i} ${SECRET} end`)));
  new Thread(threadsDir, B).add(user(`b ${SECRET}`));
  index.catchUp(A);
  index.catchUp(B);
  learn(index, known, [SECRET]);
  asBeforeS1(index);
  // A sent to 4, a redo at 3 and a move-in note at 2; B never sent, part read.
  index.db.prepare('UPDATE threads SET sent = 4, redo = 3, moved_in = 2, cov = ? WHERE id = ?').run(index.epochOf(SECRET)!, A);
  index.db.prepare('UPDATE threads SET size = -1 WHERE id = ?').run(B);
  assert.ok(owes(index, A) && owes(index, B));
  passAll(index);
  assert.ok(rowsOf(index, A).every((r) => r.spans.length) && rowsOf(index, B).every((r) => r.spans.length), 'every row');
  assert.ok(!owes(index, A) && !owes(index, B));
  // A value holding the one masked by the pass: found in the rows as they went in.
  index.db.prepare('UPDATE threads SET redo = NULL WHERE id = ?').run(A);
  learn(index, known, [SECRET, `event 4 ${SECRET}`]);
  scanAll(index, known);
  assert.equal(stateOf(index, A)!.redo, 4);
});

test('S1: every thread already in owes the pass, as does one a runner from before S1 puts in or sends more of; one this runner puts in owes none; adding it is one transaction', () => {
  const { index, threadsDir, known, dbFile } = setup([SECRET]);
  new Thread(threadsDir, A).add(user('a'));
  new Thread(threadsDir, B).add(user('b'));
  index.catchUp(A);
  index.catchUp(B);
  assert.ok(!owes(index, A) && !owes(index, B), 'put in here');
  index.chunk(A, 0, 1, CHUNK);
  assert.equal(index.spansNext(), undefined, 'chunk keeps up: nothing owed');
  // A runner from before S1 sends more of A (its chunk raises `sent` alone), and puts C in (no `spn` in its insert).
  index.db.prepare('UPDATE threads SET sent = 5 WHERE id = ?').run(A);
  assert.equal(index.spansNext()!.id, A);
  index.db.prepare("INSERT INTO threads(n, id, sent, cov) VALUES (999, 'cccccccc-cccc-4000-8000-000000000003', -1, 0)").run();
  assert.ok(owes(index, 'cccccccc-cccc-4000-8000-000000000003'));
  index.db.exec("DELETE FROM threads WHERE n = 999");
  // An index from before: no `spn` nor `spans`.
  index.db.exec('ALTER TABLE threads DROP COLUMN spn; ALTER TABLE rows DROP COLUMN spans');
  index.close();
  const held = openIndex(dbFile, threadsDir, new KnownValues({ env: {}, folders: false }), { holdMs: 60_000 });
  assert.deepEqual(held.db.prepare('SELECT id, spn FROM threads ORDER BY id').all().map((r) => [r.id, r.spn]), [[A, -1], [B, -1]]);
  assert.equal(held.spansNext(), undefined, 'not during the hold: a value only late back would be passed over');
  held.close();
  const open = openIndex(dbFile, threadsDir, known);
  assert.ok(passAll(open) > 0);
  assert.equal(open.spansNext(), undefined);
  open.close();
});

test('S1: a row put in again (a tool withheld at last, a file read again) starts with no spans', () => {
  const { index, threadsDir, known } = setup();
  const t = new Thread(threadsDir, A);
  t.add(user(`a ${SECRET}`), call('p', 'apply_patch', { patch: `x ${SECRET}` }), turnEnd);
  index.catchUp(A);
  learn(index, known, [SECRET]);
  index.chunk(A, 0, 3, CHUNK);
  const spansOf = (seq: number) => rowsOf(index, A).filter((r) => r.seq === seq).map((r) => r.spans.length);
  assert.deepEqual([spansOf(1), spansOf(2)], [[1], [1]]);
  // The patch, given out at its turn's end, writes a secret file: put in again, withheld.
  t.add(diff('p', '/repo/.env', 'K=v'));
  index.catchUp(A);
  assert.equal(stateOf(index, A)!.redo, 2);
  assert.equal((index.db.prepare('SELECT count(*) AS c FROM rows WHERE spans IS NOT NULL').get() as { c: number }).c, 1, 'only seq 1 keeps its spans');
  // Rewritten under it: read again from the start, every row new.
  fs.writeFileSync(t.file, '');
  t.seq = 0;
  t.add(user(`a ${SECRET}`), user('b'));
  index.catchUp(A);
  assert.equal(rowsOf(index, A).length, 2);
  assert.equal((index.db.prepare('SELECT count(*) AS c FROM rows WHERE spans IS NOT NULL').get() as { c: number }).c, 0);
});

async function withSearch(home: string, ids: string[], known: KnownValues, f: () => Promise<void>, limits: { spansAskMs?: number } = {}): Promise<void> {
  const recs = new Map<string, IndexedThread>(ids.map((id) => [id, meta(id)]));
  const s = new ArchiveSearch({ home, log: nullLogger, on: () => true, known, scrub: (t) => t, threads: () => [...recs.values()], thread: (id) => recs.get(id), isPrivate: () => false, ids: () => ids, limits });
  try {
    s.start();
    await f();
  } finally {
    await s.close();
  }
}
const owedOf = (dbFile: string, threadsDir: string, id: string) => {
  const r = new ArchiveIndex({ dbFile, threadsDir, scrub: (t) => t, readOnly: true });
  try {
    return (r.db.prepare('SELECT spn < max(sent, 0) AS owed FROM threads WHERE id = ?').get(id) as { owed: number } | undefined)?.owed;
  } finally {
    r.close();
  }
};

test('S1: the worker runs the pass on its own, and a thread whose pass fails holds up no other', async () => {
  const home = tmpDir();
  const threadsDir = path.join(home, 'threads');
  const dbFile = path.join(home, 'archive-search', 'index.db');
  const known = new KnownValues({ env: {}, folders: false });
  const index = openIndex(dbFile, threadsDir, known);
  new Thread(threadsDir, A).add(user(`old ${SECRET}`), agent('noted'));
  new Thread(threadsDir, B).add(user(`old ${SECRET}`), agent('noted'));
  index.catchUp(A);
  index.catchUp(B);
  learn(index, known, [SECRET]);
  // Sent, and looked at for it: no look due.
  index.db.prepare('UPDATE threads SET sent = 2, cov = ?').run(index.epochOf(SECRET)!);
  asBeforeS1(index);
  // A's row can't be read (the first thread the pass takes): B is done all the same.
  index.db.prepare("UPDATE rows SET z = x'00ff00ff' WHERE id = (SELECT min(id) FROM rows)").run();
  index.close();
  await withSearch(home, [A, B], known, async () => {
    await until(() => owedOf(dbFile, threadsDir, B) === 0, 'B passed');
    assert.equal(owedOf(dbFile, threadsDir, A), 1, 'A passed over, still owed');
  });
});

test('S1: range pages by the text as it went in; a kept span across a page edge is masked on both pages, nothing of it shown', () => {
  const { index, threadsDir, known, dbFile } = setup();
  const text = `head ${'x'.repeat(41)} ${SECRET} tail words`;
  new Thread(threadsDir, A).add(user(text));
  index.catchUp(A);
  learn(index, known, [SECRET]);
  index.chunk(A, 0, 1, CHUNK);
  const after = forgetAll(index, dbFile, threadsDir);
  const pages: string[] = [];
  let offset = 0;
  for (;;) {
    const r = after.range(A, 1, 1, 7, offset);
    pages.push(r.events[0]!.text);
    if (r.nextOffset === undefined) break;
    offset = r.nextOffset;
  }
  assert.ok(pages.length > 4);
  const all = pages.join('');
  for (let i = 0; i + 4 <= SECRET.length; i++) assert.ok(!all.includes(SECRET.slice(i, i + 4)), `none of it: ${SECRET.slice(i, i + 4)}`);
  assert.ok(pages.filter((p) => p.includes('[REDACTED]')).length >= 2, 'on each page it falls on');
  assert.equal(all.replace(/(\[REDACTED\])+/g, '[REDACTED]'), text.replace(SECRET, '[REDACTED]'), 'pages neither overlap nor skip');
});

test('S1: a stretch sent again from a value found earlier in it masks a later piece from its text as it went in, so a wider value over one masked before goes whole', () => {
  const { index, threadsDir, known } = setup();
  const wide = `orgpart-${SECRET}-tailpart`;
  new Thread(threadsDir, A).add(user(`first ${LATER}`), user(`connect with ${wide} now`));
  index.catchUp(A);
  learn(index, known, [SECRET]);
  index.chunk(A, 0, 2, CHUNK);
  learn(index, known, [SECRET, LATER, wide]);
  scanAll(index, known);
  assert.equal(stateOf(index, A)!.redo, 1, 'found at seq 1, where the look stops');
  const seq2 = rowsOf(index, A)[1]!;
  assert.equal(applySpans(seq2.raw, seq2.spans), 'connect with orgpart-[REDACTED]-tailpart now', 'seq 2 not looked at yet');
  const again = index.chunk(A, 1, 2, CHUNK)!;
  assert.deepEqual(again.blocks.map(sentText), ['first [REDACTED]', 'connect with [REDACTED] now']);
});

// ---- S1c: S1's follow-ups (docs/archive-search-plan.md, stage 3)

// A thread with one event in several pieces (a long blob): the event's seq and its rows.
function longEvent(threadsDir: string, index: ArchiveIndex, id: string) {
  const t = new Thread(threadsDir, id);
  const blob = Array.from({ length: 150_000 }, (_, i) => `line ${i} of a long log ${i * 31}`).join('\n');
  fs.writeFileSync(path.join(threadsDir, id, 'blobs', 'log.txt'), blob);
  t.add(call('r', 'Bash', { command: 'cat log' }), result('r', blob.slice(0, 100), { truncated: true, blobPath: '/x/log.txt' }), turnEnd);
  while (!index.catchUp(id).done);
  const all = rowsOf(index, id);
  const ev = all.find((r) => r.piece === 2)!.seq;
  return { t, ev, rows: all.filter((r) => r.seq === ev) };
}

test('S1c: a value across two pieces that the look finds leaves the thread owing the pass, which masks the other piece, so forgotten before the re-send it stays masked, read here and sent again', () => {
  const { index, threadsDir, known, dbFile } = setup();
  const { ev, rows } = longEvent(threadsDir, index, A);
  const split = rows[0]!.raw.slice(-12) + rows[1]!.raw.slice(0, 12);
  // Sent before the value was known: it went up raw. Then learned, and found by the look.
  index.chunk(A, 0, stateOf(index, A)!.settled, CHUNK);
  index.noteSent(A, stateOf(index, A)!.settled, true);
  learn(index, known, [split]);
  scanAll(index, known);
  assert.equal(stateOf(index, A)!.redo, ev);
  assert.ok(rowsOf(index, A).filter((r) => r.seq === ev)[0]!.spans.length, 'the piece found in, kept as found');
  assert.ok(owes(index, A), 'owes the pass again');
  assert.equal(index.spansNext()?.id, A);
  passAll(index);
  assert.ok(!owes(index, A));
  const found = rowsOf(index, A).filter((r) => r.seq === ev);
  assert.ok(found[0]!.spans.length && found[1]!.spans.length, 'both pieces kept');
  // Forgotten before the upload sent it again.
  const after = forgetAll(index, dbFile, threadsDir);
  const gone = rowsOf(after, A).filter((r) => r.seq === ev);
  assert.ok(!gone[0]!.shown.includes(split.slice(0, 12)) && !gone[1]!.shown.includes(split.slice(12)), 'both halves masked as read here');
  const sent = after.chunk(A, ev, ev, CHUNK)!.blocks.map(sentText).join('');
  assert.ok(!sent.includes(split.slice(0, 12)) && !sent.includes(split.slice(12)), 'and as sent again');
});

test('S1c: spans clipped to nothing are none, never a span of no length', () => {
  assert.deepEqual(clipSpans([[0, 10]], 5, 5), []);
  assert.deepEqual(clipSpans([[0, 10]], 6, 4), []);
  assert.equal(applySpans('', clipSpans([[0, 10]], 5, 5)), '');
  assert.deepEqual(clipSpans([[0, 10]], 5, 8), [[0, 3]]);
});

test("S1c: spans as S1's writers store them read back as stored: one to the text's end, one widened round a surrogate pair, none", () => {
  const { index, threadsDir, known } = setup();
  const astral = '\u{1F600}';
  const v = `${astral.slice(1)}Kd8pQ2xL7vR4mT9n`;
  new Thread(threadsDir, A).add(user(`ends with ${SECRET}`), user(`go ${astral}Kd8pQ2xL7vR4mT9n end`), user('none here'));
  index.catchUp(A);
  learn(index, known, [SECRET, v]);
  index.chunk(A, 0, 3, CHUNK);
  const stored = (seq: number) => (index.db.prepare('SELECT spans FROM rows WHERE id = ?').get(rowsOf(index, A).find((r) => r.seq === seq)!.id) as { spans: string | null }).spans;
  assert.equal(stored(1), JSON.stringify([10, 10 + SECRET.length]), "to the text's end");
  assert.equal(stored(2), JSON.stringify([3, 21]), 'widened round the pair');
  for (const seq of [1, 2]) assert.deepEqual(rowsOf(index, A)[seq - 1]!.spans.flat(), JSON.parse(stored(seq)!));
  index.db.prepare('UPDATE rows SET spans = ? WHERE id = ?').run('[]', rowsOf(index, A)[2]!.id);
  assert.deepEqual(rowsOf(index, A)[2]!.spans, []);
  assert.equal(rowsOf(index, A)[2]!.shown, 'none here');
});

test("S1c: a row whose spans can't be read is masked whole wherever it's shown or sent, said once, and breaks no search; stored out of order they're merged", () => {
  const warned: string[] = [];
  const { threadsDir, known, dbFile } = setup();
  const index = openIndex(dbFile, threadsDir, known, { warn: (m) => warned.push(m) });
  new Thread(threadsDir, A).add(user('first words here'), user('second words here'), user('third words here'));
  index.catchUp(A);
  const id = (seq: number) => rowsOf(index, A).find((r) => r.seq === seq)!.id;
  const set = (seq: number, spans: string) => index.db.prepare('UPDATE rows SET spans = ? WHERE id = ?').run(spans, id(seq));
  for (const bad of ['', 'not json', '{"a":1}', '[1,2,3]', '[[1,2]]', '[5,2]', '[-1,2]', '[1.5,2]', '"x"']) {
    set(1, bad);
    assert.equal(rowsOf(index, A)[0]!.shown, '[REDACTED]', bad);
    assert.equal(index.range(A, 1, 1, 1 << 20).events[0]!.text, '[REDACTED]', `${bad}: range`);
    assert.doesNotThrow(() => index.search({ query: 'words' }), `${bad}: search`);
    assert.ok(index.chunk(A, 1, 1, CHUNK)!.blocks.every((b) => sentText(b) === '[REDACTED]'), `${bad}: sent`);
  }
  assert.equal(warned.length, 1, 'said once');
  // The first writer to have it (here a re-send) writes it over as the whole piece, its words masked too.
  set(3, 'not json');
  assert.equal(index.search({ query: 'third' }).threads.length, 1, 'its old words');
  index.chunk(A, 3, 3, CHUNK);
  assert.equal(index.search({ query: 'third' }).threads.length, 0, 'masked in the words');
  assert.deepEqual(rowsOf(index, A)[2]!.spans, [[0, 'third words here'.length]]);
  assert.equal(rowsOf(index, A)[2]!.shown, '[REDACTED]');
  // Out of order and overlapping: merged, as if stored that way.
  set(2, '[7,12,0,6,3,5]');
  assert.equal(rowsOf(index, A)[1]!.shown, '[REDACTED] [REDACTED] here');
});

test('S1c: a stretch sent past a gap leaves the thread owing the pass: the seqs between had no spans kept', () => {
  const { index, threadsDir } = setup([SECRET]);
  new Thread(threadsDir, A).add(...[1, 2, 3, 4, 5].map((i) => user(`event ${i}`)));
  index.catchUp(A);
  index.chunk(A, 0, 1, CHUNK);
  assert.ok(!owes(index, A));
  index.chunk(A, 4, 5, CHUNK);
  assert.ok(owes(index, A), 'seqs 2 and 3 are behind `sent` with no spans');
  passAll(index);
  assert.ok(!owes(index, A));
  // Following on, it keeps up.
  new Thread(threadsDir, B).add(user('b1'), user('b2'));
  index.catchUp(B);
  index.chunk(B, 0, 1, CHUNK);
  index.chunk(B, 2, 2, CHUNK);
  assert.ok(!owes(index, B));
});

test('S1c: a thread sending more while its pass is under way owes no second pass: the pass ends through what was sent meanwhile', () => {
  const { index, threadsDir, dbFile } = setup([SECRET]);
  const t = new Thread(threadsDir, A);
  t.add(...[1, 2, 3].map((i) => user(`event ${i} ${SECRET}`)));
  index.catchUp(A);
  index.chunk(A, 0, 3, CHUNK);
  asBeforeS1(index);
  let c = index.spansStep(index.spansNext()!, 0);
  assert.ok(!c.done);
  // New events, read and sent while the pass is part way.
  t.add(user(`event 4 ${SECRET}`), user('event 5'));
  index.catchUp(A);
  index.chunk(A, 4, 5, CHUNK);
  while (!c.done) c = index.spansStep(c, 0);
  assert.ok(!owes(index, A), 'not owed again');
  assert.equal(index.spansNext(), undefined);
  // Every row up to `sent` has its spans: forgotten, none shows it.
  for (const r of rowsOf(forgetAll(index, dbFile, threadsDir), A)) assert.ok(!r.shown.includes(SECRET), `seq ${r.seq}`);
});

test("S1c: a thread moved here keeps owing the pass for the other runner's text, which nothing sends again: two rows holding a value, or one the look can't reach past an open tool, are masked once forgotten", () => {
  const moved = { type: 'system.note', text: 'Moved from Laptop to Mini, in /x.' } as Ev;
  // Two rows of theirs holding it: the look stops at the first.
  {
    const { index, threadsDir, known, dbFile } = setup();
    new Thread(threadsDir, A).add(user(`theirs ${SECRET}`), user('theirs too'), user(`again ${SECRET}`), moved, user('mine'));
    index.catchUp(A);
    learn(index, known, [SECRET]);
    assert.equal(stateOf(index, A)!.movedIn, 4);
    assert.ok(owes(index, A));
    scanAll(index, known);
    assert.equal(stateOf(index, A)!.redo, 1, 'found at the first');
    passAll(index);
    const after = forgetAll(index, dbFile, threadsDir);
    for (const r of rowsOf(after, A)) assert.ok(!r.shown.includes(SECRET), `seq ${r.seq} shown raw`);
    assert.equal(after.search({ query: 'again' }).threads.length, 1);
    assert.ok(!JSON.stringify(after.search({ query: 'again' })).includes(SECRET));
    assert.equal(after.search({ query: SECRET }).threads.length, 0, 'not in the words');
  }
  // One past a tool still open: the look reads no further than it.
  {
    const { index, threadsDir, known, dbFile } = setup();
    new Thread(threadsDir, A).add(call('o', 'Bash', { command: 'sleep' }), user(`theirs ${SECRET}`), moved, user('mine'));
    index.catchUp(A);
    learn(index, known, [SECRET]);
    scanAll(index, known);
    assert.ok(owes(index, A));
    passAll(index);
    const after = forgetAll(index, dbFile, threadsDir);
    assert.ok(rowsOf(after, A).every((r) => !r.shown.includes(SECRET)));
  }
});

// The index opened again without `SECRET` (forgotten) and built again: its format another (`renumber`: its thread numbers near their end instead).
function rebuiltForgetting(index: ArchiveIndex, dbFile: string, threadsDir: string, renumber = false): ArchiveIndex {
  if (renumber) index.db.prepare("UPDATE meta SET value = ? WHERE key = 'nextn'").run(String(2 ** 21));
  else index.db.prepare("UPDATE meta SET value = 'old' WHERE key = 'format'").run();
  index.close();
  return openIndex(dbFile, threadsDir, new KnownValues({ env: {}, folders: false }));
}
// The seq of each piece a rebuild kept of a thread (kept_text), in order.
const carriedFor = (index: ArchiveIndex, id: string) => (index.db.prepare('SELECT seq FROM kept_text WHERE id = ? ORDER BY seq, piece').all(id) as { seq: number }[]).map((r) => r.seq);
// Each of a thread's rows: whether its text is one a rebuild kept (frozen).
const frozenOf = (index: ArchiveIndex, id: string) => rowsOf(index, id).map((r) => (index.db.prepare('SELECT frozen FROM rows WHERE id = ?').get(r.id) as { frozen: number }).frozen);
// A row's kind as kept.
const kindOf = (index: ArchiveIndex, rowid: number) => (index.db.prepare('SELECT kind FROM rows WHERE id = ?').get(rowid) as { kind: string }).kind;

for (const how of ['a format bump', 'thread numbers near their end'] as const) {
  test(`S1b: the index built again (${how}) keeps where each piece was masked: a value masked and forgotten since stays masked, read here and sent`, () => {
    const { index, threadsDir, known, dbFile } = setup();
    new Thread(threadsDir, A).add(user(`a key ${SECRET}`), user('plain words'), user(`again ${SECRET} here`));
    index.catchUp(A);
    learn(index, known, [SECRET]);
    index.chunk(A, 0, 3, CHUNK);
    assert.ok(rowsOf(index, A).filter((r) => r.spans.length).length === 2);
    const after = rebuiltForgetting(index, dbFile, threadsDir, how !== 'a format bump');
    assert.deepEqual(carriedFor(after, A), [1, 3], 'kept for the two pieces');
    after.catchUp(A);
    assert.deepEqual(carriedFor(after, A), [], 'taken as they went in');
    const rows = rowsOf(after, A);
    assert.equal(rows.length, 3);
    for (const r of rows) assert.ok(!r.shown.includes(SECRET), `seq ${r.seq} shown raw`);
    // Their text as it was shown, masks and all, never the file's; spans none.
    assert.deepEqual(frozenOf(after, A), [1, 0, 1]);
    assert.deepEqual(rows.map((r) => r.raw), ['a key [REDACTED]', 'plain words', 'again [REDACTED] here']);
    assert.deepEqual(rows.map((r) => r.spans.length), [0, 0, 0]);
    assert.equal(after.search({ query: SECRET }).threads.length, 0, 'not in the words');
    assert.equal(after.search({ query: 'again' }).threads.length, 1);
    assert.ok(after.chunk(A, 0, 3, CHUNK)!.blocks.every((b) => !sentText(b).includes(SECRET)), 'not sent');
    // Built again a second time before... nothing left to carry but what's in: the same again.
    const twice = rebuiltForgetting(after, dbFile, threadsDir);
    twice.catchUp(A);
    assert.ok(rowsOf(twice, A).every((r) => !r.shown.includes(SECRET)));
  });
}

test('S1b: every piece of a long blob is kept across a rebuild, not only its first', () => {
  const { index, threadsDir, known, dbFile } = setup();
  const t = new Thread(threadsDir, A);
  const blob = Array.from({ length: 150_000 }, (_, i) => (i % 997 === 0 ? `line ${i} key=${SECRET}` : `line ${i} of a long log`)).join('\n');
  fs.writeFileSync(path.join(threadsDir, A, 'blobs', 'log.txt'), blob);
  t.add(user('plain'), call('r', 'Bash', { command: 'cat log' }), result('r', blob.slice(0, 100), { truncated: true, blobPath: '/x/log.txt' }), turnEnd);
  while (!index.catchUp(A).done);
  learn(index, known, [SECRET]);
  index.chunk(A, 0, stateOf(index, A)!.settled, CHUNK);
  const masked = rowsOf(index, A).filter((r) => r.spans.length);
  assert.ok(masked.filter((r) => r.piece > 0).length >= 2, 'pieces past the first masked');
  const was = rowsOf(index, A).filter((r) => r.seq === masked[0]!.seq).map((r) => r.piece);
  const after = rebuiltForgetting(index, dbFile, threadsDir);
  while (!after.catchUp(A).done);
  const rows = rowsOf(after, A);
  const blobRows = rows.filter((r) => r.seq === masked[0]!.seq);
  assert.deepEqual(blobRows.map((r) => r.piece), was);
  assert.ok(frozenOf(after, A).filter((_, i) => rows[i]!.seq === masked[0]!.seq).every((f) => f === 1), 'every piece of the event');
  for (const r of rows) assert.ok(!r.shown.includes(SECRET), `seq ${r.seq} piece ${r.piece}`);
});

test('S1b: what a rebuild kept survives another rebuild before the thread is read again; spans that cannot be read mask the whole piece; a piece kept that will not inflate withholds its event; a file written over takes none of it', () => {
  const { index, threadsDir, known, dbFile } = setup();
  const t = new Thread(threadsDir, A);
  t.add(user(`a key ${SECRET}`), user('plain words'));
  new Thread(threadsDir, B).add(user(`b key ${SECRET}`));
  index.catchUp(A);
  index.catchUp(B);
  learn(index, known, [SECRET]);
  index.chunk(A, 0, 2, CHUNK);
  index.chunk(B, 0, 1, CHUNK);
  let after = rebuiltForgetting(index, dbFile, threadsDir);
  // Built again once more before A or B is read: still kept.
  after = rebuiltForgetting(after, dbFile, threadsDir);
  assert.deepEqual([carriedFor(after, A), carriedFor(after, B)], [[1], [1]]);
  // Spans that couldn't be read when it was built again: kept as the whole piece, as they were shown.
  {
    const x = setup();
    new Thread(x.threadsDir, A).add(user('first words'), user('second words'));
    x.index.catchUp(A);
    x.index.db.prepare("UPDATE rows SET spans = 'not json' WHERE id = ?").run(rowsOf(x.index, A)[0]!.id);
    const y = rebuiltForgetting(x.index, x.dbFile, x.threadsDir);
    y.catchUp(A);
    assert.deepEqual(rowsOf(y, A).map((r) => r.shown), ['[REDACTED]', 'second words']);
  }
  // A piece kept that won't inflate (or one missing): the event goes in
  // withheld, nothing of the file's text read for it.
  for (const how of ['bad', 'missing'] as const) {
    const x = setup([SECRET]);
    new Thread(x.threadsDir, A).add(user(`k ${SECRET}`), user('plain'));
    x.index.catchUp(A);
    const y = rebuiltForgetting(x.index, x.dbFile, x.threadsDir);
    if (how === 'bad') y.db.prepare('UPDATE kept_text SET bad = 1, text = NULL WHERE seq = 1').run();
    else y.db.prepare('UPDATE kept_text SET count = 2 WHERE seq = 1').run();
    y.catchUp(A);
    const rows = rowsOf(y, A);
    assert.deepEqual(rows.map((r) => r.shown), ['', 'plain'], how);
    assert.equal(kindOf(y, rows[0]!.id), 'withheld:the secret check failed');
  }
  // B's file written over (other text) while the runner was stopped: not the
  // file read, so nothing kept of it is used, and it's read again from the
  // start as a rewritten one is (`again`): its text the new file's.
  fs.rmSync(path.join(threadsDir, B), { recursive: true });
  new Thread(threadsDir, B).add(user(`the key is now ${SECRET}`));
  after.catchUp(B);
  assert.deepEqual(carriedFor(after, B), [], 'taken');
  assert.equal(rowsOf(after, B)[0]!.shown, `the key is now ${SECRET}`, 'not covered: another file is other text');
  assert.equal(stateOf(after, B)!.again, 1);
  after.catchUp(A);
  assert.ok(rowsOf(after, A).every((r) => !r.shown.includes(SECRET)));
});

test('S1b: what was kept of a piece across a rebuild goes with a cut, a drop and an exclude before it is read again', () => {
  const { index, threadsDir, known, dbFile } = setup();
  for (const id of [A, B]) new Thread(threadsDir, id).add(user(`one ${SECRET}`), user(`two ${SECRET}`), user(`three ${SECRET}`));
  const C = '33333333-cccc-4000-8000-000000000003';
  new Thread(threadsDir, C).add(user(`c ${SECRET}`));
  for (const id of [A, B, C]) index.catchUp(id);
  learn(index, known, [SECRET]);
  for (const id of [A, B, C]) index.chunk(id, 0, 3, CHUNK);
  const after = rebuiltForgetting(index, dbFile, threadsDir);
  assert.deepEqual([A, B, C].map((id) => carriedFor(after, id)), [[1, 2, 3], [1, 2, 3], [1]]);
  // A cut (a withheld seq): its piece's go with it; the rest are taken as they go in.
  after.catchUp(A, [{ from: 2, to: 2 }]);
  assert.deepEqual(carriedFor(after, A), []);
  assert.deepEqual(rowsOf(after, A).map((r) => r.seq), [1, 3]);
  assert.ok(rowsOf(after, A).every((r) => !r.shown.includes(SECRET)));
  // Dropped and excluded before they're read: all of theirs go.
  after.drop(B);
  after.exclude(C);
  assert.deepEqual([carriedFor(after, B), carriedFor(after, C)], [[], []]);
  after.catchUp(B);
  assert.ok(rowsOf(after, B).every((r) => r.shown.includes(SECRET)), 'dropped: not covered');
});

test('S1b: a thread read again from the start (`again`) part way through its first read after a rebuild: the rest of what was kept goes', () => {
  const { index, threadsDir, known, dbFile } = setup();
  const events = Array.from({ length: 40 }, (_, i) => user(`event ${i} ${SECRET}`));
  new Thread(threadsDir, A).add(...events);
  index.catchUp(A);
  learn(index, known, [SECRET]);
  index.chunk(A, 0, 40, CHUNK);
  const after = rebuiltForgetting(index, dbFile, threadsDir);
  assert.equal(carriedFor(after, A).length, 40);
  // A slice of it read (no time to read it all).
  const slice = ArchiveIndex.prototype.catchUp.call(after, A, [], 0);
  assert.ok(!slice.done);
  const left = carriedFor(after, A).length;
  assert.ok(left > 0 && left < 40, String(left));
  // Its file replaced (the same words, a new file): read again from the start, the rest of what was kept gone with it.
  // The old one kept till the new one is made, so the new one's inode differs (Linux reuses a freed one at once).
  fs.renameSync(path.join(threadsDir, A), path.join(threadsDir, 'gone'));
  new Thread(threadsDir, A).add(...events);
  fs.rmSync(path.join(threadsDir, 'gone'), { recursive: true });
  after.catchUp(A);
  assert.deepEqual(carriedFor(after, A), []);
  assert.ok(rowsOf(after, A).every((r) => r.shown.includes(SECRET)), 'not covered: read again, it goes in with none');
});

test("S1b: a thread moved here whose pass has run, then a value learned while a redo is pending (a tool left open before the note): the look stops short, so the pass is owed again, and the row past the open tool is masked once forgotten", () => {
  const moved = { type: 'system.note', text: 'Moved from Laptop to Mini, in /x.' } as Ev;
  const { index, threadsDir, known, dbFile } = setup();
  new Thread(threadsDir, A).add(call('o', 'Bash', { command: 'sleep' }), user(`theirs ${SECRET}`), moved, user('mine'));
  index.catchUp(A);
  // Its pass has run, and a look for no value yet has set the redo past the open tool.
  passAll(index);
  assert.ok(!owes(index, A));
  learn(index, known, ['an unrelated value Wq3r']);
  scanAll(index, known);
  assert.equal(stateOf(index, A)!.redo, 1, 'redo pending from the open tool');
  passAll(index);
  assert.ok(!owes(index, A));
  // Now the value: the look reads no further than the open tool, finds nothing there, and still leaves the pass owed.
  learn(index, known, ['an unrelated value Wq3r', SECRET]);
  const c = index.scanNext()!;
  let step = c;
  while (!step.done) step = index.scanStep(() => false, step, 60_000);
  assert.equal(step.found, true, 'the worker is told to pass it now');
  assert.ok(owes(index, A), 'owes the pass');
  passAll(index);
  const after = forgetAll(index, dbFile, threadsDir);
  assert.ok(rowsOf(after, A).every((r) => !r.shown.includes(SECRET)), JSON.stringify(rowsOf(after, A).map((r) => r.shown)));
  // A look that reads up to `sent` and finds nothing leaves no pass owed.
  {
    const { index: i2, threadsDir: d2, known: k2 } = setup();
    new Thread(d2, B).add(user('plain'), user('words'));
    i2.catchUp(B);
    i2.chunk(B, 0, 2, CHUNK);
    passAll(i2);
    learn(i2, k2, [SECRET]);
    let s2 = i2.scanNext()!;
    while (!s2.done) s2 = i2.scanStep(() => false, s2, 60_000);
    assert.equal(s2.found, undefined);
    assert.ok(!owes(i2, B));
  }
});

test('S1c: a value found at one event and held by a later one, forgotten before the re-send: the pass the find leaves owed masks the later one, read here and sent again', () => {
  const { index, threadsDir, known, dbFile } = setup();
  // B, put in first, owes the pass from before S1.
  new Thread(threadsDir, B).add(user('b'));
  index.catchUp(B);
  index.chunk(B, 0, 1, CHUNK);
  new Thread(threadsDir, A).add(user(`first ${SECRET}`), user('plain'), user(`later ${SECRET}`));
  index.catchUp(A);
  index.chunk(A, 0, 3, CHUNK);
  index.noteSent(A, 3, true);
  index.db.prepare('UPDATE threads SET spn = -1 WHERE id = ?').run(B);
  learn(index, known, [SECRET]);
  scanAll(index, known);
  assert.equal(stateOf(index, A)!.redo, 1);
  assert.equal(index.spansNext()?.id, A, 'owed by a find: first in line');
  passAll(index);
  const after = forgetAll(index, dbFile, threadsDir);
  assert.ok(rowsOf(after, A).every((r) => !r.shown.includes(SECRET)), 'read here');
  assert.ok(!after.chunk(A, 1, 3, CHUNK)!.blocks.map(sentText).join('').includes(SECRET), 'sent again');
});

test('S1c: a find while the thread is part way through its pass leaves it owing another', () => {
  const { index, threadsDir, known } = setup();
  new Thread(threadsDir, A).add(user(`one ${LATER}`), user('two'), user(`three ${SECRET}`));
  index.catchUp(A);
  index.chunk(A, 0, 3, CHUNK);
  learn(index, known, [SECRET]);
  scanAll(index, known);
  let c = index.spansStep(index.spansNext()!, 0);
  // LATER learned after the pass went past nothing of it yet, found by the look meanwhile.
  learn(index, known, [SECRET, LATER]);
  scanAll(index, known);
  while (!c.done) c = index.spansStep(c, 0);
  assert.ok(owes(index, A) && c.again, 'owed again, and said so');
  passAll(index);
  assert.ok(!owes(index, A) && index.spansNext() === undefined, 'once, not for ever');
});

test('S1c: a thread dropped or made private part way through its pass stops it, and the next thread goes on', () => {
  for (const how of ['drop', 'exclude'] as const) {
    const { index, threadsDir, known } = setup();
    new Thread(threadsDir, A).add(...[1, 2, 3].map((i) => user(`a ${i} ${SECRET}`)));
    new Thread(threadsDir, B).add(user(`b ${SECRET}`));
    index.catchUp(A);
    index.catchUp(B);
    learn(index, known, [SECRET]);
    asBeforeS1(index);
    let c = index.spansStep(index.spansNext()!, 0);
    assert.equal(c.id, A);
    assert.ok(!c.done);
    index[how](A);
    c = index.spansStep(c, 0);
    assert.ok(c.done && c.stopped, how);
    const next = index.spansNext()!;
    assert.equal(next.id, B, `${how}: the next thread`);
    passAll(index);
    assert.ok(!owes(index, B) && rowsOf(index, B).every((r) => r.spans.length));
  }
});

test('S1c: a failure part way through adding the spans columns adds neither; the next open adds both, every thread owing the pass', () => {
  const { index, threadsDir, known, dbFile } = setup([SECRET]);
  new Thread(threadsDir, A).add(user(`a ${SECRET}`));
  index.catchUp(A);
  index.db.exec('ALTER TABLE threads DROP COLUMN spn; ALTER TABLE rows DROP COLUMN spans');
  index.close();
  const exec = DatabaseSync.prototype.exec;
  DatabaseSync.prototype.exec = function (sql: string) {
    if (/ADD COLUMN spn/.test(sql)) throw new Error('disk full');
    return exec.call(this, sql);
  };
  try {
    assert.throws(() => openIndex(dbFile, threadsDir, known), /disk full/);
  } finally {
    DatabaseSync.prototype.exec = exec;
  }
  const db = new DatabaseSync(dbFile);
  try {
    const cols = (t: string) => (db.prepare(`PRAGMA table_info(${t})`).all() as { name: string }[]).map((c) => c.name);
    assert.ok(!cols('rows').includes('spans') && !cols('threads').includes('spn'), 'neither column');
  } finally {
    db.close();
  }
  const again = openIndex(dbFile, threadsDir, known);
  assert.deepEqual(again.db.prepare('SELECT spn FROM threads').all().map((r) => r.spn), [-1], 'owing the pass');
  again.db.prepare('UPDATE threads SET sent = 1').run();
  assert.ok(owes(again, A));
  passAll(again);
  assert.ok(!owes(again, A));
});

// How often the worker's pass has asked for a thread owing it (patched in).
const ASKS = `
const spansNext = ArchiveIndex.prototype.spansNext;
let asks = 0;
ArchiveIndex.prototype.spansNext = function (...a) {
  put('asks', String(++asks));
  return spansNext.apply(this, a);
};
`;
const asksOf = (c: { marks: string }) => Number(fs.existsSync(path.join(c.marks, 'asks')) ? fs.readFileSync(path.join(c.marks, 'asks'), 'utf8') : 0);
const owedIn = (home: string, id: string) => {
  const db = new DatabaseSync(path.join(home, 'archive-search', 'index.db'), { readOnly: true });
  try {
    return (db.prepare('SELECT spn < max(sent, 0) AS owed FROM threads WHERE id = ?').get(id) as { owed: number }).owed;
  } finally {
    db.close();
  }
};

test('S1c: the worker, idle with nothing owed, asks again by itself after its wait and passes a thread that owes it since', async () => {
  const c = await twoUploaded({ limits: { spansAskMs: 100 } }, ASKS);
  try {
    await idle(c);
    const n = asksOf(c);
    // Nothing sent to it: its own wake.
    await until(() => asksOf(c) >= n + 2, 'asked again');
    // A runner from before S1 sent more of A meanwhile.
    poke(c.home, 'UPDATE threads SET spn = -1 WHERE id = ?', A);
    await until(() => owedIn(c.home, A) === 0, 'passed at its next ask');
  } finally {
    await c.s.close();
  }
});

// The worker's timers (patched in): how many it's made, and how many are waiting.
const TIMERS = `
const realSet = globalThis.setTimeout, realClear = globalThis.clearTimeout;
const waiting = new Set();
let made = 0, short = 0;
const say = () => {
  put('timers', JSON.stringify({ made, short, waiting: waiting.size }));
};
globalThis.setTimeout = (f, ms, ...a) => {
  made++;
  if (ms <= 10) short++;
  const t = realSet(() => { waiting.delete(t); say(); f(...a); }, ms);
  waiting.add(t);
  say();
  return t;
};
globalThis.clearTimeout = (t) => { waiting.delete(t); realClear(t); say(); };
`;
const timersOf = (c: { marks: string }) => JSON.parse(fs.readFileSync(path.join(c.marks, 'timers'), 'utf8')) as { made: number; short: number; waiting: number };

test('S1c: an idle worker woken by each message leaves no timer behind', async () => {
  const c = await twoUploaded({}, TIMERS);
  try {
    await idle(c);
    const before = timersOf(c).waiting;
    for (let i = 0; i < 20; i++) await c.inner.index.call({ kind: 'status' }, 10_000);
    assert.ok(timersOf(c).waiting <= before + 1, JSON.stringify([before, timersOf(c)]));
  } finally {
    await c.s.close();
  }
});

test("S1c: a build keeps the pass out till it's ended, its wait for its end included, and the worker doesn't wake for the pass meanwhile", async () => {
  // Asked for at every turn: the pass would go, and its wake be due, at once.
  const c = await twoUploaded({ limits: { spansAskMs: 1 } }, TIMERS);
  const side = c.inner.index as unknown as { post: (ask: unknown) => void };
  try {
    await idle(c);
    c.before.set('buildEnd', async () => {
      // Ready, waiting for its end: A owes the pass.
      poke(c.home, 'UPDATE threads SET spn = -1 WHERE id = ?', A);
      const was = timersOf(c).short;
      // The worker reads B twice meanwhile, idle between.
      for (const word of ['more bravo', 'still more bravo']) {
        c.b.add(agent(word));
        side.post({ kind: 'update', threads: [{ id: B, cuts: [] }] });
        await until(() => rowSize(c.home, B) === fs.statSync(c.b.file).size, 'B read');
      }
      assert.equal(owedIn(c.home, A), 1, 'not passed during the build');
      assert.equal(timersOf(c).short - was, 0, 'no wake for the pass');
    });
    await c.s.build({ keep: c.keep });
    assert.ok(!c.before.has('buildEnd'), 'the check ran');
    await until(() => owedIn(c.home, A) === 0, 'passed once it ended');
  } finally {
    await c.s.close();
  }
});

test('S1c (B0): a held thread moved to a folder that reads is flushed at once; one deleted or made private while held is held no more', async () => {
  const c = await twoUploaded();
  const x = c.inner as unknown as { held: Set<string>; dirty: Set<string>; heldKeys: Map<string, string> };
  try {
    await idle(c);
    const folderRead = c.known.folderRead.bind(c.known);
    c.known.folderRead = (cwd) => (cwd === '/tmp/held' ? false : folderRead(cwd));
    const updated = () => c.inner.notify({ method: 'thread.updated', params: { thread: { id: A } } });
    const holdA = async () => {
      c.recs.set(A, { ...meta(A), cwd: '/tmp/held', withheldSeqs: [2] });
      heardA(c);
      await c.inner.flush();
      assert.ok(x.held.has(A), 'held');
    };
    await holdA();
    // Moved to a folder whose secrets are read, its cuts as they were held: flushed, and held no more.
    c.recs.set(A, { ...meta(A), withheldSeqs: [2] });
    updated();
    assert.ok(x.dirty.has(A), 'moved: flushed');
    await c.inner.flush();
    assert.ok(!x.held.has(A) && !x.heldKeys.has(A), 'readable: held no more');
    // Again, now with no cut since it was last posted (its cuts as posted): its folder alone changed.
    await holdA();
    c.recs.set(A, { ...meta(A), withheldSeqs: [2] });
    updated();
    assert.ok(x.dirty.has(A), 'moved, no cut: flushed');
    await c.inner.flush();
    assert.ok(!x.held.has(A));
    // Deleted while held.
    await holdA();
    c.recs.delete(A);
    c.inner.notify({ method: 'thread.deleted', params: { threadId: A } });
    assert.ok(!x.held.has(A) && !x.heldKeys.has(A), 'deleted: held no more');
    // Moved away (gone from this runner's list) while held: dropped, held no more. Heard as the thread changing, not an event.
    await holdA();
    c.recs.delete(A);
    updated();
    await c.inner.flush();
    assert.ok(!x.held.has(A) && !x.heldKeys.has(A), 'moved away: held no more');
    // Made private while held: excluded, held no more.
    await holdA();
    c.privateNow.add(A);
    updated();
    await c.inner.flush();
    assert.ok(!x.held.has(A) && !x.heldKeys.has(A), 'private: held no more');
  } finally {
    await c.s.close();
  }
});

test("S1c (B0): a failed thread tried with its held cut (read_thread's catch-up) is owed no other try for it when the hold lifts", async () => {
  const { warns, log } = failWarns();
  const c = await twoUploaded({ log });
  const side = c.inner.index as unknown as { post: (ask: unknown) => void };
  try {
    await idle(c);
    c.mark('throw');
    side.post({ kind: 'update', threads: [{ id: A, cuts: [] }] });
    await until(() => warns.length === 1, 'failed once');
    side.post({ kind: 'threads', threads: [{ id: A, cuts: CUT }, { id: B, cuts: [] }], hold: [A] });
    // read_thread catches it up with that cut, and it fails again.
    await c.inner.index.call({ kind: 'catchUp', threadId: A, cuts: CUT, maxMs: 5_000 }, 10_000);
    assert.equal(warns.length, 2);
    // The hold lifts, the same cuts: not tried again before its backoff.
    side.post({ kind: 'threads', threads: [{ id: A, cuts: CUT }, { id: B, cuts: [] }] });
    for (const word of ['more bravo', 'still more bravo']) {
      c.b.add(agent(word));
      side.post({ kind: 'update', threads: [{ id: B, cuts: [] }] });
      await until(() => rowSize(c.home, B) === fs.statSync(c.b.file).size, 'B read');
    }
    assert.equal(warns.length, 2, 'no extra try');
    // Dropped and back, failing afresh: a cut held before the drop is forgotten with it.
    side.post({ kind: 'threads', threads: [{ id: A, cuts: [] }, { id: B, cuts: [] }], hold: [A] });
    side.post({ kind: 'drop', threadId: A });
    side.post({ kind: 'update', threads: [{ id: A, cuts: [] }] });
    await until(() => warns.length === 3, 'failed afresh');
    side.post({ kind: 'threads', threads: [{ id: A, cuts: [] }, { id: B, cuts: [] }] });
    c.b.add(agent('yet more bravo'));
    side.post({ kind: 'update', threads: [{ id: B, cuts: [] }] });
    await until(() => rowSize(c.home, B) === fs.statSync(c.b.file).size, 'B read');
    assert.equal(warns.length, 3, 'no extra try');
  } finally {
    c.unmark('throw');
    await c.s.close();
  }
});

test("S1c (B0): a failure's words: no SQLite words gives the bare code; a quoted path with the other quote in it, a bracketed one, and one under home with a space are taken out whole", () => {
  assert.equal(failWords(Object.assign(new Error('statement has been finalized'), { code: 'ERR_SQLITE_ERROR' })), 'ERR_SQLITE_ERROR');
  assert.equal(failWords(Object.assign(new Error(`at /tmp/${A}`), { code: 'ERR_SQLITE_ERROR', errstr: '' })), 'ERR_SQLITE_ERROR');
  assert.equal(failWords(new Error(`no file at "/tmp/Bob's folder/${A}/x", so not read`)), 'no file at "<path>", so not read');
  assert.equal(failWords(new Error(`bad entry [/tmp/a/${A}/x] in list`)), 'bad entry [<path>] in list');
  const roots = ['/Users/someone/Library/Application Support/Threadbear', '/Users/someone'];
  // The paths the caller works with, each taken out whole, spaces and all.
  const folder = (dir: string) => [...roots, dir];
  assert.equal(failWords(new Error(`couldn't read /Users/someone/My Projects/${A}/f: a bad line`), folder(`/Users/someone/My Projects/${A}`)), "couldn't read <path>: a bad line");
  assert.equal(failWords(new Error(`couldn't read /Users/someone/a and /tmp/b`), roots), "couldn't read <path> and <path>");
  assert.equal(failWords(new Error(`couldn't read /Users/someone/My Cool Project/${A}/f: bad`), folder(`/Users/someone/My Cool Project/${A}`)), "couldn't read <path>: bad");
  assert.equal(failWords(new Error(`couldn't read C:\\Users\\Alice\\My Projects\\${A}\\events.ndjson: bad`), [`C:\\Users\\Alice\\My Projects\\${A}`]), "couldn't read <path>: bad");
  // Quoted and starting with one passed in: whole, the space in it too.
  assert.equal(failWords(new Error(`no file at '/Users/someone/My Projects/x', so not read`), roots), "no file at '<path>', so not read");
  // One the caller didn't know of, with a space: the words after the space stay (not covered).
  assert.equal(failWords(new Error(`couldn't read /Users/someone/My Projects/${A}/f: bad`), roots), `couldn't read <path> Projects/${A}/f: bad`);
});

test("S1c (B0): read_thread of a thread moved folder at every wait stops after three, catches nothing up, and serves what's indexed, saying it's still being indexed", async () => {
  const c = await twoUploaded();
  const asked: { kind: string }[] = [];
  const callWorker = c.inner.index.call.bind(c.inner.index);
  c.inner.index.call = (ask, ms) => (asked.push(ask as { kind: string }), callWorker(ask, ms));
  const settled = c.known.settled.bind(c.known);
  let reading = false;
  let moves = 0;
  c.known.settled = async (ms) => {
    const r = await settled(ms);
    if (reading) c.recs.set(A, { ...meta(A), cwd: `/tmp/move${++moves}` });
    return r;
  };
  try {
    await idle(c);
    reading = true;
    const out = await c.s.range(A, { fromSeq: 1 });
    reading = false;
    assert.equal(moves, 3, 'three waits');
    assert.ok(!asked.some((a) => a.kind === 'catchUp'), 'nothing caught up');
    assert.match(out, /alpha words/);
    assert.match(out, /still being indexed/);
  } finally {
    await c.s.close();
  }
});

test("S1c: the query worker's word on a row whose spans can't be read reaches the log", async () => {
  const said: string[] = [];
  const c = await twoUploaded({ log: { ...nullLogger, warn: (m: string) => void said.push(m) } });
  try {
    await idle(c);
    poke(c.home, "UPDATE rows SET spans = 'not json' WHERE id = (SELECT min(id) FROM rows)");
    const out = await c.s.range(A, { fromSeq: 1 });
    assert.match(out, /\[REDACTED\]/);
    await until(() => said.some((m) => m.includes('spans that cannot be read')), 'logged');
  } finally {
    await c.s.close();
  }
});

const indexRow = (home: string, id: string) => {
  const db = new DatabaseSync(path.join(home, 'archive-search', 'index.db'), { readOnly: true });
  try {
    return db.prepare('SELECT cov, spn, sent FROM threads WHERE id = ?').get(id) as { cov: number; spn: number; sent: number } | undefined;
  } finally {
    db.close();
  }
};

test("S1b: a find asks for the pass at once, not at the pass's next ask a minute (here ten) on", async () => {
  const c = await twoUploaded({ limits: { spansAskMs: 600_000 } });
  const side = c.inner.index as unknown as { post: (ask: unknown) => void };
  const V = 'Zr8kT2qWm5xN7vB3pL9c';
  try {
    await idle(c);
    c.a.add(user(`a key ${V}`));
    side.post({ kind: 'update', threads: [{ id: A, cuts: [] }] });
    await until(() => rowSize(c.home, A) === fs.statSync(c.a.file).size, 'A read');
    await c.s.uploadNow();
    assert.equal(owedIn(c.home, A), 0);
    c.known.add(V);
    // Found (its `cov` raised, the pass owed), then passed well before the ask's ten minutes.
    await until(() => {
      const r = indexRow(c.home, A);
      return Boolean(r && r.cov > 0 && r.spn >= Math.max(r.sent, 0));
    }, 'found and passed');
  } finally {
    await c.s.close();
  }
});

test('S1b: a thread passed over, after its wait, gets its three passes again (not passed over at the first); one owed again once is counted once in the log', async () => {
  const said: string[] = [];
  // Every pass of A ends with it owed again; the worker's clock jumps past the wait on cue.
  const stuck = `${ASKS}
const realNow = Date.now;
Date.now = () => realNow() + (fs.existsSync(M + '/later') ? 11 * 60_000 : 0);
const spansStep = ArchiveIndex.prototype.spansStep;
let passes = 0;
ArchiveIndex.prototype.spansStep = function (c, ...a) {
  const r = spansStep.call(this, c, ...a);
  if (r.done && !r.stopped && c.id === ${JSON.stringify(A)}) {
    this.db.prepare('UPDATE threads SET spn = -1 WHERE n = ?').run(c.n);
    fs.writeFileSync(M + '/passes.tmp', String(++passes));
    fs.renameSync(M + '/passes.tmp', M + '/passes');
    return { ...r, again: true };
  }
  return r;
};`;
  const c = await twoUploaded({ log: { ...nullLogger, warn: (m: string) => void said.push(m) }, limits: { spansAskMs: 1 } }, stuck);
  const passes = () => Number(fs.existsSync(path.join(c.marks, 'passes')) ? fs.readFileSync(path.join(c.marks, 'passes'), 'utf8') : 0);
  try {
    await idle(c);
    poke(c.home, 'UPDATE threads SET spn = -1 WHERE id = ?', A);
    await until(() => passes() >= 3 && said.some((m) => m.includes('still owed after 3 passes in a row')), 'passed over');
    assert.equal(passes(), 3);
    fs.writeFileSync(path.join(c.marks, 'later'), '');
    await until(() => passes() >= 6, 'three passes again after the wait');
    // Passed over again (its wait doubled, past the jump): no seventh meanwhile.
    for (const word of ['more bravo', 'still more bravo']) {
      c.b.add(agent(word));
      (c.inner.index as unknown as { post: (ask: unknown) => void }).post({ kind: 'update', threads: [{ id: B, cuts: [] }] });
      await until(() => rowSize(c.home, B) === fs.statSync(c.b.file).size, 'B read');
    }
    assert.equal(passes(), 6);
  } finally {
    await c.s.close();
  }
  // Owed again once, then done: one thread in the log, not two.
  const said2: string[] = [];
  const once = `${ASKS}
const spansStep = ArchiveIndex.prototype.spansStep;
let again = 1;
ArchiveIndex.prototype.spansStep = function (c, ...a) {
  const r = spansStep.call(this, c, ...a);
  if (r.done && !r.stopped && c.id === ${JSON.stringify(A)} && again-- > 0) {
    this.db.prepare('UPDATE threads SET spn = -1 WHERE n = ?').run(c.n);
    return { ...r, again: true };
  }
  return r;
};`;
  const d = await twoUploaded({ log: { ...nullLogger, warn: (m: string) => void said2.push(m) }, limits: { spansAskMs: 1 } }, once);
  try {
    await idle(d);
    said2.length = 0;
    poke(d.home, 'UPDATE threads SET spn = -1 WHERE id = ?', A);
    await until(() => said2.some((m) => m.startsWith('kept where values were masked')), 'logged');
    assert.match(said2.find((m) => m.startsWith('kept where values were masked'))!, / of 1 threads /);
  } finally {
    await d.s.close();
  }
});

test('S1c: a thread its pass never gets done (owed again at the end, time after time) is passed over after a few, not passed for ever', async () => {
  const said: string[] = [];
  // Every pass of A ends with it owed again, as if its `spn` couldn't move.
  const stuck = `${ASKS}
const spansStep = ArchiveIndex.prototype.spansStep;
let passes = 0;
ArchiveIndex.prototype.spansStep = function (c, ...a) {
  const r = spansStep.call(this, c, ...a);
  if (r.done && !r.stopped && c.id === ${JSON.stringify(A)}) {
    this.db.prepare('UPDATE threads SET spn = -1 WHERE n = ?').run(c.n);
    put('passes', String(++passes));
    return { ...r, again: true };
  }
  return r;
};`;
  const c = await twoUploaded({ log: { ...nullLogger, warn: (m: string) => void said.push(m) }, limits: { spansAskMs: 1 } }, stuck);
  const passes = () => Number(fs.existsSync(path.join(c.marks, 'passes')) ? fs.readFileSync(path.join(c.marks, 'passes'), 'utf8') : 0);
  const side = c.inner.index as unknown as { post: (ask: unknown) => void };
  try {
    await idle(c);
    poke(c.home, 'UPDATE threads SET spn = -1 WHERE id = ?', A);
    await until(() => said.some((m) => m.includes('still owed after 3 passes in a row')), 'passed over');
    const n = passes();
    assert.equal(n, 3);
    // The worker goes on (B read twice), and A isn't passed again meanwhile.
    for (const word of ['more bravo', 'still more bravo']) {
      c.b.add(agent(word));
      side.post({ kind: 'update', threads: [{ id: B, cuts: [] }] });
      await until(() => rowSize(c.home, B) === fs.statSync(c.b.file).size, 'B read');
    }
    assert.equal(passes(), n);
  } finally {
    await c.s.close();
  }
});

// ---- S1b round 2: the carry made safe to stop, and every known value a span (rows.z the shape rules only)

// The index opened again with `keep` of its values only, built again (its format another).
function rebuiltKeeping(index: ArchiveIndex, dbFile: string, threadsDir: string, keep: string[], format = 'old'): ArchiveIndex {
  index.db.prepare("UPDATE meta SET value = ? WHERE key = 'format'").run(format);
  index.close();
  const known = new KnownValues({ env: {}, folders: false });
  known.adopt(keep);
  return openIndex(dbFile, threadsDir, known);
}
// An index opened as the worker opens one: its rebuild's carry a slice (`carryMs`) a call.
function openSliced(dbFile: string, threadsDir: string, carryMs: number): ArchiveIndex {
  const x = new ArchiveIndex({ dbFile, threadsDir, scrub: (t) => redactSecrets(t).text, sliced: true });
  x.openMore(carryMs);
  return x;
}
const tableNames = (index: ArchiveIndex) => (index.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((r) => r.name);

test("S1b: a row whose text won't inflate is carried as one that won't: the index opens, its event goes in withheld, and the rest is carried", () => {
  const { index, threadsDir, known, dbFile } = setup();
  new Thread(threadsDir, A).add(user(`one ${SECRET}`), user(`two ${SECRET}`));
  index.catchUp(A);
  learn(index, known, [SECRET]);
  index.chunk(A, 0, 2, CHUNK);
  index.db.prepare('UPDATE rows SET z = ? WHERE id = ?').run(Buffer.from('not deflate at all: a damaged row'), rowsOf(index, A)[0]!.id);
  const after = rebuiltForgetting(index, dbFile, threadsDir);
  assert.ok(after.open);
  assert.deepEqual(carriedFor(after, A), [1, 2]);
  after.catchUp(A);
  const rows = rowsOf(after, A);
  assert.equal(kindOf(after, rows[0]!.id), 'withheld:the secret check failed', 'never the raw text');
  assert.ok(rows.every((r) => !r.shown.includes(SECRET)));
});

test('S1b: a rebuild carries a batch at a time, each kept as it ends, so a start stopped part way goes on where it was; the old tables go in a call of their own', () => {
  const { index, threadsDir, dbFile } = setup([SECRET]);
  new Thread(threadsDir, A).add(...Array.from({ length: 1200 }, (_, i) => user(`event ${i} ${SECRET}`)));
  index.catchUp(A);
  index.db.prepare("UPDATE meta SET value = 'old' WHERE key = 'format'").run();
  index.close();
  // Each start one batch (no time for more: an event), then stopped.
  const counts: number[] = [];
  let x: ArchiveIndex | undefined;
  for (let start = 0; start < 3; start++) {
    x = openSliced(dbFile, threadsDir, 0);
    assert.ok(!x.open, `start ${start}: still carrying`);
    counts.push(carriedFor(x, A).length);
    if (start < 2) x.close();
  }
  assert.deepEqual(counts, [1, 2, 3]);
  // With time for it, the rest in one call; the old tables in the next.
  assert.ok(!x!.openMore(60_000));
  assert.equal(carriedFor(x!, A).length, 1200);
  assert.ok(tableNames(x!).includes('rows'), 'carried all, the old rows not yet dropped');
  assert.ok(x!.openMore(0));
  assert.ok(x!.open);
  assert.equal((x!.db.prepare('SELECT count(*) AS c FROM rows').get() as { c: number }).c, 0, 'built again');
  x!.close();
});

test("S1b: a carry batch over rows few of which are carried stops at its time, not after reading them all (a stage 1 index's rows each read)", () => {
  const { index, threadsDir, dbFile } = setup([SECRET]);
  new Thread(threadsDir, A).add(...Array.from({ length: 2000 }, (_, i) => user(i === 1999 ? `last ${SECRET}` : `event ${i} plain`)));
  index.catchUp(A);
  // From stage 1: no row says whether a value was masked in it, so each is read.
  index.db.exec('UPDATE rows SET vm = NULL');
  index.db.prepare("UPDATE meta SET value = 'old' WHERE key = 'format'").run();
  index.close();
  const x = openSliced(dbFile, threadsDir, 0);
  const at = Number((x.db.prepare("SELECT value FROM meta WHERE key = 'carryAt'").get() as { value: string }).value);
  const n = (x.db.prepare('SELECT n FROM threads WHERE id = ?').get(A) as { n: number }).n;
  assert.ok(at % 2 ** 32 < 2000 * 256, `stopped part way: at seq ${Math.floor((at % 2 ** 32) / 256)}`);
  assert.ok(at > n * 2 ** 32, 'got on');
  assert.deepEqual(carriedFor(x, A), []);
  while (!x.openMore(60_000));
  x.close();
  const after = openIndex(dbFile, threadsDir, new KnownValues({ env: {}, folders: false }));
  after.catchUp(A);
  assert.ok(!rowsOf(after, A).at(-1)!.shown.includes(SECRET), 'the one masked kept');
});

for (const how of ['thread numbers near their end', 'a table dropped and not the next'] as const) {
  test(`S1b: a rebuild stopped part way (${how}) goes on at the next start, never an index half built that looks whole`, () => {
    const { index, threadsDir, dbFile } = setup();
    new Thread(threadsDir, A).add(user('alpha words'), user('bravo words'));
    index.catchUp(A);
    index.db.prepare("UPDATE meta SET value = ? WHERE key = 'nextn'").run(String(2 ** 21));
    index.close();
    // Stopped once its carry was done, before the old tables went: `nextn` already gone.
    const x = openSliced(dbFile, threadsDir, 0);
    assert.ok(!x.open);
    assert.equal(x.db.prepare("SELECT value FROM meta WHERE key = 'nextn'").get(), undefined);
    if (how === 'a table dropped and not the next') x.db.exec('DROP TABLE docs_v; DROP TABLE docs');
    x.close();
    // Not read meanwhile (the query worker), its format the same as built.
    assert.throws(() => new ArchiveIndex({ dbFile, threadsDir, scrub: (t) => t, readOnly: true }), /not built yet/);
    // Nor with a rebuild marked under a format it takes (an older runner's index, about to be built again).
    {
      const d = new DatabaseSync(dbFile);
      const was = (d.prepare("SELECT value FROM meta WHERE key = 'format'").get() as { value: string }).value;
      d.prepare("UPDATE meta SET value = ? WHERE key = 'format'").run(`4/${SCRUB_RULES_VERSION}`);
      assert.throws(() => new ArchiveIndex({ dbFile, threadsDir, scrub: (t) => t, readOnly: true }), /not built yet/);
      d.prepare("UPDATE meta SET value = ? WHERE key = 'format'").run(was);
      d.close();
    }
    const after = openIndex(dbFile, threadsDir, new KnownValues({ env: {}, folders: false }));
    assert.equal((after.db.prepare('SELECT count(*) AS c FROM rows').get() as { c: number }).c, 0, 'built again, not the old rows kept');
    after.catchUp(A);
    assert.equal((after.db.prepare('SELECT n FROM threads WHERE id = ?').get(A) as { n: number }).n, 1, 'numbered from 1');
    assert.deepEqual(threadsIn(after.search({ query: 'bravo' })), [A]);
  });
}
const threadsIn = (a: ReturnType<ArchiveIndex['search']>) => a.threads.map((t) => t.threadId);

test("S1b: what a rebuild kept for a piece that doesn't come back goes once its thread's read ends, and a thread not this runner's at the first list loses all of its", () => {
  const { index, threadsDir, dbFile } = setup([SECRET]);
  const C = '33333333-cccc-4000-8000-000000000003';
  const t = new Thread(threadsDir, A);
  t.add(user(`one ${SECRET}`), user(`two ${SECRET}`), user(`three ${SECRET}`));
  new Thread(threadsDir, B).add(user(`b ${SECRET}`));
  new Thread(threadsDir, C).add(user(`c ${SECRET}`));
  for (const id of [A, B, C]) index.catchUp(id);
  const after = rebuiltForgetting(index, dbFile, threadsDir);
  assert.deepEqual([carriedFor(after, A), carriedFor(after, B), carriedFor(after, C)], [[1, 2, 3], [1], [1]]);
  // An event that doesn't come back as it was kept (here one kept for a seq the file never had): read to its end, it goes.
  after.db.prepare("INSERT INTO kept_text(id, seq, piece, count, kind, tool, ts, vm, note, bad, text) VALUES (?, 9, 0, 1, 'user', NULL, 0, 0, 0, 0, NULL)").run(A);
  void t;
  after.catchUp(A);
  assert.deepEqual(carriedFor(after, A), [], 'gone with the read');
  assert.ok(rowsOf(after, A).every((r) => !r.shown.includes(SECRET)));
  // B deleted while the runner was stopped: the first list after the open doesn't have it. C, not read yet, keeps its.
  after.keepTextOf(new Set([A, C]));
  assert.deepEqual([carriedFor(after, B), carriedFor(after, C)], [[], [1]]);
  assert.equal(after['carrying'], true);
  after.keepTextOf(new Set([A]));
  assert.equal(after['carrying'], false, 'none left: no piece looks any more');
});

test('S1b: the worker lets go of what a rebuild kept for a thread its first list leaves out', async () => {
  const { index, threadsDir, known, dbFile, home } = setup([SECRET]);
  new Thread(threadsDir, A).add(user(`a ${SECRET} marmot`));
  new Thread(threadsDir, B).add(user(`b ${SECRET}`));
  index.catchUp(A);
  index.catchUp(B);
  index.db.prepare("UPDATE meta SET value = 'old' WHERE key = 'format'").run();
  index.close();
  const db = () => new DatabaseSync(dbFile, { readOnly: true });
  const keptIds = () => {
    const d = db();
    try {
      return (d.prepare('SELECT DISTINCT id FROM kept_text').all() as { id: string }[]).map((r) => r.id);
    } finally {
      d.close();
    }
  };
  assert.deepEqual(keptIds(), [], 'none before the rebuild');
  await withSearch(home, [A], known, async () => {
    // Built again and A read (the list comes first).
    await until(() => {
      const d = db();
      try {
        return !['old', 'rebuilding'].includes((d.prepare("SELECT value FROM meta WHERE key = 'format'").get() as { value: string }).value) && Boolean(d.prepare('SELECT 1 FROM threads WHERE id = ? AND size >= 0').get(A));
      } catch {
        // Its tables dropped and not made again yet.
        return false;
      } finally {
        d.close();
      }
    }, 'built again, A read');
    assert.deepEqual(keptIds(), [], "B's let go of, A's taken");
  });
});

test("S1b: a drop's taking of what was kept is in its transaction: one that fails keeps it", () => {
  const { index, threadsDir, dbFile } = setup([SECRET]);
  new Thread(threadsDir, A).add(...Array.from({ length: 40 }, (_, i) => user(`event ${i} ${SECRET}`)));
  index.catchUp(A);
  const after = rebuiltForgetting(index, dbFile, threadsDir);
  ArchiveIndex.prototype.catchUp.call(after, A, [], 0);
  const left = carriedFor(after, A).length;
  assert.ok(left > 0 && left < 40);
  (after as unknown as { dropThread: () => void }).dropThread = () => {
    throw new Error('disk I/O error');
  };
  assert.throws(() => after.drop(A), /disk I\/O error/);
  assert.equal(carriedFor(after, A).length, left);
  delete (after as unknown as { dropThread?: unknown }).dropThread;
  after.drop(A);
  assert.deepEqual(carriedFor(after, A), [], 'a drop that ends takes it');
});

test("S1b: a slice of a thread's first read after a rebuild that fails keeps what was kept for its pieces", () => {
  const { index, threadsDir, dbFile } = setup([SECRET]);
  new Thread(threadsDir, A).add(user(`one ${SECRET}`), user(`two ${SECRET}`), user(`three ${SECRET}`));
  index.catchUp(A);
  const after = rebuiltForgetting(index, dbFile, threadsDir);
  // Every piece in (and what was kept for it taken), then the slice's end fails.
  (after as unknown as { saveCount: () => void }).saveCount = () => {
    throw new Error('disk I/O error');
  };
  assert.throws(() => after.catchUp(A), /disk I\/O error/);
  assert.deepEqual(carriedFor(after, A), [1, 2, 3], 'taken, then given back');
});

test("S1b: a cut at a thread's first read after a rebuild takes what was kept of every piece of its event, not only the first", () => {
  const { index, threadsDir, dbFile } = setup([SECRET]);
  const t = new Thread(threadsDir, A);
  const blob = Array.from({ length: 150_000 }, (_, i) => (i % 997 === 0 ? `line ${i} key=${SECRET}` : `line ${i} of a long log`)).join('\n');
  fs.writeFileSync(path.join(threadsDir, A, 'blobs', 'log.txt'), blob);
  t.add(user('plain'), call('r', 'Bash', { command: 'cat log' }), result('r', blob.slice(0, 100), { truncated: true, blobPath: '/x/log.txt' }), ...Array.from({ length: 40 }, (_, i) => user(`after ${i} ${SECRET}`)));
  while (!index.catchUp(A).done);
  const pieces = rowsOf(index, A).filter((r) => r.seq === 3).length;
  assert.ok(pieces >= 3, `${pieces} pieces`);
  const after = rebuiltForgetting(index, dbFile, threadsDir);
  assert.equal(carriedFor(after, A).filter((s) => s === 3).length, pieces);
  ArchiveIndex.prototype.catchUp.call(after, A, [{ from: 3, to: 3 }], 0);
  assert.deepEqual(carriedFor(after, A).filter((s) => s === 3), [], 'every piece of the cut event');
  assert.ok(carriedFor(after, A).some((s) => s > 3), 'the rest not read yet');
});

test("S1b: a piece with a value forgotten and another still known keeps both masked across a rebuild (its text kept doesn't change with the values known)", () => {
  const { index, threadsDir, known, dbFile } = setup();
  const V2 = 'Kd8wQ3zX7mR2pT9vL4nB';
  new Thread(threadsDir, A).add(user(`env ${SECRET} and ${V2} end`), user('plain words'));
  index.catchUp(A);
  learn(index, known, [SECRET, V2]);
  index.chunk(A, 0, 2, CHUNK);
  const after = rebuiltKeeping(index, dbFile, threadsDir, [V2]);
  after.catchUp(A);
  const [row] = rowsOf(after, A);
  assert.equal(row!.shown, 'env [REDACTED] and [REDACTED] end');
  assert.equal(after.search({ query: SECRET }).threads.length, 0);
  assert.ok(after.chunk(A, 0, 2, CHUNK)!.blocks.every((b) => !sentText(b).includes(SECRET)), 'not sent');
});

test('S1b: a value known as a piece first went in, forgotten since, stays masked across a rebuild: read here, searched and sent', () => {
  const { index, threadsDir, dbFile } = setup([SECRET]);
  new Thread(threadsDir, A).add(user(`a key ${SECRET} here`), user('plain words'));
  index.catchUp(A);
  // Masked as it went in, as main keeps it.
  assert.equal(rowsOf(index, A)[0]!.raw, 'a key [REDACTED] here');
  assert.deepEqual(rowsOf(index, A)[0]!.spans, []);
  const after = rebuiltForgetting(index, dbFile, threadsDir);
  after.catchUp(A);
  assert.deepEqual(rowsOf(after, A).map((r) => r.shown), ['a key [REDACTED] here', 'plain words']);
  assert.equal(after.search({ query: SECRET }).threads.length, 0, 'not in the words');
  assert.deepEqual(threadsIn(after.search({ query: 'key' })), [A]);
  assert.ok(after.chunk(A, 0, 2, CHUNK)!.blocks.every((b) => !sentText(b).includes(SECRET)), 'not sent');
});

// A blob of two pieces or more with V (a value with a line end in it) just before the first cut.
const SEAM_V = 'shortpre\nsecondpart1234567';
const seamBlob = () => {
  const filler = (n: number) => 'word '.repeat(Math.ceil(n / 5)).slice(0, n);
  return `${filler(1024 * 1024 - 20)}${SEAM_V} ${filler(1024 * 1024)}`;
};
const blobIn = (threadsDir: string, text: string) => {
  const t = new Thread(threadsDir, A);
  fs.writeFileSync(path.join(threadsDir, A, 'blobs', 'b.txt'), text);
  t.add(call('r', 'Bash', { command: 'cat b' }), result('r', 'x', { truncated: true, blobPath: '/x/b.txt' }), turnEnd);
  return t;
};
const noneOf = (x: ArchiveIndex, words: string[]) => {
  for (const r of rowsOf(x, A)) for (const w of words) assert.ok(!r.shown.includes(w), `piece ${r.piece} shows ${w}`);
  for (const w of words) assert.equal(x.search({ query: w.replace(/\W/g, ' ').trim().split(' ')[0]! }).threads.length, 0, w);
  assert.ok(x.chunk(A, 0, 3, CHUNK)!.blocks.every((b) => words.every((w) => !sentText(b).includes(w))), 'not sent');
};

for (const how of ['forgotten', 'forgotten, and the shape rules bumped', 'built again twice'] as const) {
  test(`S1b: a known value near a blob's cut is masked as on main as it goes in (never cut through), and stays masked after a rebuild with it ${how}, the blob's cuts kept as they were`, () => {
    const { index, threadsDir, dbFile } = setup([SEAM_V]);
    blobIn(threadsDir, seamBlob());
    while (!index.catchUp(A).done);
    const before = rowsOf(index, A).filter((r) => r.seq === 2);
    assert.ok(before.length >= 2);
    noneOf(index, ['shortpre', 'secondpart1234567']);
    index.db.prepare("UPDATE meta SET value = 'old' WHERE key = 'format'").run();
    index.close();
    // Without the value, the blob would be cut through it now.
    const scrub = how === 'forgotten, and the shape rules bumped' ? (t: string) => redactSecrets(t).text.replace(/\bword word\b/g, '[REDACTED]') : undefined;
    let after = openIndex(dbFile, threadsDir, new KnownValues({ env: {}, folders: false }), scrub ? { scrub } : {});
    while (!after.catchUp(A).done);
    if (how === 'built again twice') {
      after = rebuiltForgetting(after, dbFile, threadsDir);
      while (!after.catchUp(A).done);
    }
    const rows = rowsOf(after, A).filter((r) => r.seq === 2);
    assert.equal(rows.length, before.length, 'its pieces as they were');
    if (!scrub) assert.deepEqual(rows.map((r) => r.raw.length), before.map((r) => r.raw.length));
    noneOf(after, ['shortpre', 'secondpart1234567']);
  });
}

test("S1b: a value learned after a rebuild that runs across a kept blob's cut is masked whole as the pieces go in (the cut looked at, and moved, as a blob's is)", () => {
  const filler = (n: number) => 'word '.repeat(Math.ceil(n / 5)).slice(0, n);
  const { index, threadsDir, known, dbFile } = setup([SECRET]);
  // SECRET in the first piece, so the event is kept; V2 found across the cut only once known.
  const V2 = 'alphaQ7wZ3 betaR8xK2m';
  // V2's own space the last before the first piece's end (where blobPieces cuts), its next past it.
  const head = `${SECRET} `;
  blobIn(threadsDir, `${head}${filler(1024 * 1024 - 15 - head.length - 1)} ${V2} ${filler(1024 * 1024)}`);
  while (!index.catchUp(A).done);
  const cutAt = rowsOf(index, A).filter((r) => r.seq === 2).findIndex((r) => r.raw.endsWith('alphaQ7wZ3 '));
  assert.ok(cutAt >= 0, 'cut between its two words');
  void known;
  index.db.prepare("UPDATE meta SET value = 'old' WHERE key = 'format'").run();
  index.close();
  // Carried knowing nothing of V2 (so nothing masks it there); learned before the thread is read again.
  const k2 = new KnownValues({ env: {}, folders: false });
  const after = openIndex(dbFile, threadsDir, k2);
  learn(after, k2, [V2]);
  while (!after.catchUp(A).done);
  const rows = rowsOf(after, A);
  // As kept: no span, nothing to mask it at a look; masked in the text itself.
  for (const r of rows) assert.ok(!r.raw.includes('alphaQ7wZ3') && !r.raw.includes('betaR8xK2m'), `piece ${r.piece}`);
  assert.equal(after.search({ query: 'betaR8xK2m' }).threads.length, 0);
  // Its vm says a value was masked in it as it went in.
  const masked = rows.filter((r) => r.seq === 2 && r.piece > 0 && r.raw.includes('[REDACTED]'));
  assert.ok(masked.length > 0);
  for (const r of masked) assert.ok((after.db.prepare('SELECT vm FROM rows WHERE id = ?').get(r.id) as { vm: number }).vm > 0, `piece ${r.piece}`);
});

// A blob event's kept text as `pieces` (a string, or a note of ours), read
// again knowing `values` (none of it masked as kept): its rows as they went in.
function keptIn(pieces: (string | { note: string })[], values: string[], count = pieces.length, o: { vms?: (number | null)[]; later?: string[] } = {}): ArchiveIndex {
  const { index, threadsDir, dbFile } = setup([SECRET]);
  blobIn(threadsDir, `${SECRET} small`);
  while (!index.catchUp(A).done);
  index.db.prepare("UPDATE meta SET value = 'old' WHERE key = 'format'").run();
  index.close();
  const k = new KnownValues({ env: {}, folders: false });
  k.adopt([SECRET, ...values]);
  const after = openIndex(dbFile, threadsDir, k);
  const was = after.db.prepare('SELECT id, kind, tool, ts FROM kept_text WHERE seq = 2').get() as { id: string; kind: string; tool: string | null; ts: number };
  after.db.prepare('DELETE FROM kept_text WHERE seq = 2').run();
  pieces.forEach((p, i) => {
    const text = typeof p === 'string' ? p : p.note;
    after.db.prepare('INSERT INTO kept_text(id, seq, piece, count, kind, tool, ts, vm, note, bad, text) VALUES (?, 2, ?, ?, ?, ?, ?, ?, ?, 0, ?)').run(was.id, i, count, was.kind, was.tool, was.ts, o.vms ? o.vms[i]! : 0, typeof p === 'string' ? 0 : 1, zlib.deflateRawSync(text));
  });
  if (o.later) learn(after, k, [SECRET, ...values, ...o.later]);
  while (!after.catchUp(A).done);
  return after;
}
function keptAs(pieces: (string | { note: string })[], values: string[]): RowNow[] {
  const rows = rowsOf(keptIn(pieces, values), A).filter((r) => r.seq === 2);
  assert.ok(rows.length > 0 && rows.length <= pieces.length, 'from its kept text');
  for (const r of rows) assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]|\uFFFD/.test(r.raw), `piece ${r.piece}: half a character`);
  return rows;
}
const noPart = (rows: RowNow[], parts: string[]) => {
  for (const r of rows) for (const p of parts) assert.ok(!r.raw.includes(p), `piece ${r.piece} keeps ${p}: ${r.raw.slice(-80)}`);
};
const CUT_V = 'Kq7Zm2Xw9Rt4Lp8Nv3Bc6Hj5';
// An event's text, its pieces as one.
const joined = (rows: RowNow[]) => rows.map((r) => r.raw).join('');

for (const h of [11, 12, 16]) test(`S1b: a value learned since, across a kept cut with ${h} characters of it before (${h >= 12 ? 'the first piece alone masks them as a value cut off' : 'too few to be one cut off'}), is masked whole: the cut moved back to a clean place`, () => {
  const rows = keptAs([`lead words ${CUT_V.slice(0, h)}`, `${CUT_V.slice(h)} tail words`], [CUT_V]);
  assert.equal(joined(rows), 'lead words [REDACTED] tail words');
});

test('S1b: a token cut short at a kept cut (the first piece alone masks it as one) is masked whole: the shape rule seen over the cut', () => {
  const rows = keptAs(['lead words sk-abcdEFGH12', 'IJKLmnop3456qrst more words'], []);
  noPart(rows, ['abcdEFGH12', 'IJKLmnop3456qrst']);
  assert.equal(joined(rows), 'lead words [REDACTED] more words');
});

test('S1b: a private key across a kept cut (the first piece alone masks it as one with no end) is masked whole', () => {
  const body1 = 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASC';
  const body2 = 'Zx81PqLw0RtYb7NcVm2KdJh5GsFa9UeQ';
  const rows = keptAs([`key:\n-----BEGIN PRIVATE KEY-----\n${body1}\n`, `${body2}\n-----END PRIVATE KEY-----\nafter words`], []);
  noPart(rows, [body1, body2, 'END PRIVATE']);
  assert.ok(joined(rows).startsWith('key:\n') && joined(rows).endsWith('after words'));
});

test('S1b: a value in a run with no space in it, across a kept cut with nowhere clean near it, is masked whole, the two pieces made one and the run either side kept', () => {
  const rows = keptAs([`${'q'.repeat(100)}${CUT_V.slice(0, 8)}`, `${CUT_V.slice(8)}${'q'.repeat(100)}`], [CUT_V]);
  assert.equal(rows.length, 1, 'made one');
  assert.equal(joined(rows), `${'q'.repeat(100)}[REDACTED]${'q'.repeat(100)}`);
  // Made one (a token the shape rules mask, no value), its vm the newer of the two kept (-1: the newest epoch as it goes in), not only the first's.
  const x = keptIn([`${'q'.repeat(100)}/sk-abcdEFGH12`, `IJKLmnop3456qrst/${'q'.repeat(100)}`], [], 2, { vms: [0, -1], later: [LATER] });
  const one = rowsOf(x, A).filter((r) => r.seq === 2);
  assert.deepEqual(one.map((r) => r.raw), [`${'q'.repeat(100)}/[REDACTED]/${'q'.repeat(100)}`]);
  assert.equal((x.db.prepare('SELECT vm FROM rows WHERE id = ?').get(one[0]!.id) as { vm: number }).vm, x.epochOf(LATER));
});

for (const [vms, want] of [[[null, 0], null], [[0, null], null], [[null, 3], 3]] as const) test(`S1b: two kept pieces made one, their vm ${JSON.stringify(vms)}, go in as the look reads more warily (${JSON.stringify(want)})`, () => {
  const x = keptIn([`${'q'.repeat(100)}/sk-abcdEFGH12`, `IJKLmnop3456qrst/${'q'.repeat(100)}`], [], 2, { vms: [...vms] });
  const one = rowsOf(x, A).filter((r) => r.seq === 2);
  assert.equal(one.length, 1);
  assert.equal((x.db.prepare('SELECT vm FROM rows WHERE id = ?').get(one[0]!.id) as { vm: number | null }).vm, want);
});

test('S1b: a credential a rule only knows by the words before it, those words in the piece before a kept cut, is masked in the piece after', () => {
  const rows = keptAs(['curl -H "Authorization: Basic', ' dXNlcjpwYXNzd29yZDEyMzQ1Ng== " more words'], []);
  noPart(rows, ['dXNlcjpwYXNzd29yZDEyMzQ1Ng']);
  assert.equal(joined(rows), 'curl -H "Authorization: Basic [REDACTED] " more words');
});

test('S1b: a value that starts with [ and ends with ] across a kept cut is masked whole: not a bracket of it left either side', () => {
  const V = '[Zr8Kq2Lm7Xw4Np]';
  const rows = keptAs([`lead ${V.slice(0, 6)}`, `${V.slice(6)} tail`], [V]);
  assert.equal(joined(rows), 'lead [REDACTED] tail');
});

test('S1b: a value with a character of two halves (an emoji) at a kept cut, and such characters where the cut is looked at from, never has a half kept', () => {
  const V = 'Zr8Kq2😀Lm7Xw4Np';
  // An emoji over where the look at the cut starts (64 KiB before it) and over where it ends (64 KiB after).
  const l = `${'w '.repeat(100)}😀${'w '.repeat(32760)}x lead ${V.slice(0, 8)}`;
  const r = `${V.slice(8)} ${'w '.repeat(32763)}😀${'w '.repeat(100)}`;
  assert.equal(l.charCodeAt(l.length - 64 * 1024), 0xde00, 'the look starts inside it');
  assert.equal(r.charCodeAt(64 * 1024 - 1), 0xd83d, 'and ends inside the other');
  const rows = keptAs([l, r], [V]);
  noPart(rows, ['Zr8Kq2', 'Lm7Xw4Np']);
  assert.ok(joined(rows).includes('x lead [REDACTED] w '));
  assert.equal(joined(rows).length, l.length + r.length - V.length + '[REDACTED]'.length);
});

test('S1b: a note of ours between two kept text pieces is never part of a cut: the pieces either side are not one text, and the note stays as it was', () => {
  const note = "Lm7Xw4Np: the rest isn't in the thread index";
  const rows = keptAs([`lead Zr8Kq2`, { note }, `${'Zr8Kq2'}Lm7Xw4Np tail`], ['Zr8Kq2Lm7Xw4Np']);
  assert.equal(rows[1]!.raw, note);
  assert.deepEqual([rows[0]!.raw, rows[2]!.raw], ['lead Zr8Kq2', '[REDACTED] tail']);
});

test('S1b: a kept event with a piece more than it says it has goes in withheld, none of its pieces put in', () => {
  const x = keptIn(['one piece', 'two piece', 'three piece'], [], 2);
  const rows = rowsOf(x, A).filter((r) => r.seq === 2);
  assert.equal(rows.length, 1);
  assert.equal(kindOf(x, rows[0]!.id), 'withheld:the secret check failed');
});

test("S1b: a piece kept by a rebuild with nothing else to say it's masked (its spans unreadable, no values ever known) is kept again by the next", () => {
  const V = 'Pn4qT8vX2kM7wR3zL9cB';
  const { index, threadsDir, dbFile } = setup();
  new Thread(threadsDir, A).add(user(`k ${V}`));
  index.catchUp(A);
  index.db.prepare('UPDATE rows SET spans = ? WHERE id = ?').run('not spans at all', rowsOf(index, A)[0]!.id);
  let after = rebuiltForgetting(index, dbFile, threadsDir);
  after.catchUp(A);
  assert.equal(rowsOf(after, A)[0]!.raw, '[REDACTED]', 'the whole piece');
  after = rebuiltForgetting(after, dbFile, threadsDir);
  after.catchUp(A);
  assert.equal(rowsOf(after, A)[0]!.raw, '[REDACTED]', 'still');
});

// Text no rule or value takes, with no space in it.
const noSpace = (n: number, seed: string) => {
  let out = '';
  for (let i = 0; out.length < n; i++) out += crypto.createHash('sha256').update(`${seed}${i}`).digest('base64').replace(/[^A-Za-z0-9]/g, '');
  return out.slice(0, n);
};
const words = (n: number) => 'word '.repeat(Math.ceil(n / 5)).slice(0, n);
const knownOf = (values: string[]) => {
  const k = new KnownValues({ env: {}, folders: false });
  k.adopt(values);
  return k;
};

test('S1b: a long value that starts well before a kept cut is seen whole wherever the cut is moved to: never called clean with only its end in view', () => {
  // As the review found it, as long as a known value can be (KnownValues' pattern takes about 32,000): V1 (30,000 characters, one space in it)
  // from 3,000 before where the old look began, a value across the cut after it. The long token below is the one that needs the whole SEAM.
  const V1 = `${noSpace(29_000, 'v1a')} ${noSpace(999, 'v1b')}`;
  const P = 100_000;
  const l = `${SECRET} ${words(P - SECRET.length - 1)}${V1}${'x'.repeat(38_526)}${CUT_V.slice(0, 10)}`;
  assert.equal(l.length - 64 * 1024, P + 3000);
  const rows = keptAs([l, `${CUT_V.slice(10)} tail words`], [V1, CUT_V]);
  noPart(rows, [V1.slice(29_001), V1.slice(0, 40), CUT_V.slice(10)]);
});

test('S1b: a long token a shape rule takes, starting well before a kept cut and running across it, is masked whole', () => {
  // From 3,000 before where the old look began; a value across the cut, so it's moved, into the token.
  const T = noSpace(68_519, 'tok');
  const P = 100_000;
  const l = `${words(P)}Bearer ${T}${CUT_V.slice(0, 10)}`;
  assert.equal(l.length - 64 * 1024, P + 3000);
  const rows = keptAs([l, `${CUT_V.slice(10)} tail words`], [CUT_V]);
  noPart(rows, [T.slice(-200), T.slice(0, 40), CUT_V.slice(10)]);
});

for (const closed of [true, false]) test(`S1b: a private key${closed ? '' : ' with no end'} across both cuts of a short middle piece (most of it masked already) is masked whole, the cuts judged on the text either side, not the pieces`, () => {
  const line = (i: number) => noSpace(64, `pem${i}`);
  const body = (from: number, n: number) => Array.from({ length: n }, (_, i) => line(from + i)).join('\n');
  const p0 = `${words(200_000)}\nkey:\n-----BEGIN PRIVATE KEY-----\n${body(0, 20)}\n`;
  // Masked already, closed (no key with no end runs over a mask).
  const p1 = `${closed ? '[REDACTED]\n'.repeat(300) : ''}${body(20, 5)}\n`;
  const p2 = `${body(25, 20)}\n${closed ? '-----END PRIVATE KEY-----\n' : ''}after words ${words(1000)}`;
  assert.ok(p1.length < 64 * 1024);
  const rows = keptAs([p0, p1, p2], []);
  noPart(rows, Array.from({ length: 45 }, (_, i) => line(i)));
  assert.equal(rows.length, 2, 'the second cut moved back to the first: dropped, never a piece of nothing');
  // As the whole text scrubbed as one.
  assert.equal(joined(rows), redactSecrets(knownOf([SECRET]).mask(p0 + p1 + p2)).text);
});

test('S1b: a kept event of three pieces whose first cut has nowhere clean near it (made one) and whose second needs moving is cut right at both', () => {
  const rows = keptAs([`${'q'.repeat(100)}/sk-abcdEFGH12`, `IJKLmnop3456qrst/${'q'.repeat(100)} mid words ${CUT_V.slice(0, 14)}`, `${CUT_V.slice(14)} end`], [CUT_V]);
  assert.equal(rows.length, 2);
  assert.equal(joined(rows), `${'q'.repeat(100)}/[REDACTED]/${'q'.repeat(100)} mid words [REDACTED] end`);
});

test('S1b: three kept pieces, a value across each cut, have each masked whole', () => {
  const V1 = 'Aa1Bb2Cc3Dd4Ee5Ff6';
  const V2 = 'Gg7Hh8Ii9Jj0Kk1Ll2';
  // The middle piece a SEAM long at least, so neither cut is dropped.
  const rows = keptAs([`${words(1000)} ${V1.slice(0, 13)}`, `${V1.slice(13)} mid ${SECRET} ${words(70_000)} ${V2.slice(0, 5)}`, `${V2.slice(5)} end`], [V1, V2]);
  assert.equal(rows.length, 3, 'each cut moved, none dropped');
  assert.equal(joined(rows), `${words(1000)} [REDACTED] mid [REDACTED] ${words(70_000)} [REDACTED] end`);
});

// A kept event's rows' vm, in order.
const vmsOf = (x: ArchiveIndex) => rowsOf(x, A).filter((r) => r.seq === 2).map((r) => (x.db.prepare('SELECT vm FROM rows WHERE id = ?').get(r.id) as { vm: number | null }).vm);

test('S1b follow-up: a middle piece shorter than SEAM is never one alone: a rule that needs text either side of it (a key body between two END lines) masks it as the whole text does', () => {
  const A1 = '-----END PRIVATE KEY-----\n';
  const B1 = 'Zx81PqLw0RtYb7NcVm2KdJh5GsFa9UeQ\n';
  const rows = keptAs([A1, B1, A1], []);
  noPart(rows, ['Zx81PqLw0RtYb7NcVm2KdJh5GsFa9UeQ']);
  assert.equal(joined(rows), redactSecrets(A1 + B1 + A1).text);
  assert.equal(rows.length, 2, 'the cut less than SEAM after the one before dropped');
});

test('S1b follow-up: a cut moved to the run\'s very end leaves no piece of nothing after it', () => {
  const x = keptIn(['-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC', '\n'], [], 2, { vms: [4, 7] });
  const rows = rowsOf(x, A).filter((r) => r.seq === 2);
  assert.equal(rows.length, 1);
  assert.equal(joined(rows), redactSecrets('-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n').text);
  assert.deepEqual(vmsOf(x), [7]);
});

for (const pieces of [[''], ['', ''], ['', 'some words here']] as const) test(`S1b follow-up: kept pieces ${JSON.stringify(pieces)} (an empty one, or a first that is) keep their vm as they go in`, () => {
  const x = keptIn([...pieces], [], pieces.length, { vms: pieces.map(() => 6) });
  const rows = rowsOf(x, A).filter((r) => r.seq === 2);
  assert.equal(joined(rows), pieces.join(''));
  assert.equal(rows.length, 1, 'a first cut at the run\'s start dropped');
  assert.deepEqual(vmsOf(x), [6]);
});

test('S1b follow-up: a run of one kept piece goes in as itself, scrubbed', () => {
  const rows = keptAs([`lead ${CUT_V} tail`], [CUT_V]);
  assert.deepEqual(rows.map((r) => r.raw), ['lead [REDACTED] tail']);
});

test('S1b follow-up: a cut cleanCut moves on by one (a key with no end takes the line end after it) is put there', () => {
  const key = '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC';
  const rows = keptAs([`${words(1000)}\nkey:\n${key}`, `\nmore words ${words(70_000)}`], []);
  assert.equal(rows.length, 2, 'moved, not dropped');
  assert.ok(rows[0]!.raw.endsWith('key:\n[REDACTED PRIVATE KEY]'), rows[0]!.raw.slice(-40));
  assert.ok(rows[1]!.raw.startsWith('more words'), rows[1]!.raw.slice(0, 20));
  assert.equal(joined(rows), redactSecrets(`${words(1000)}\nkey:\n${key}\nmore words ${words(70_000)}`).text);
});

test('S1b follow-up: a moved cut gives the piece after it the vm of both it takes text from', () => {
  const x = keptIn([`${words(1000)} ${CUT_V.slice(0, 13)}`, `${CUT_V.slice(13)} tail ${words(1000)}`], [CUT_V], 2, { vms: [50, 0] });
  const rows = rowsOf(x, A).filter((r) => r.seq === 2);
  assert.equal(rows.length, 2, 'moved, not dropped');
  assert.ok(rows[1]!.raw.startsWith('[REDACTED] tail'));
  assert.deepEqual(vmsOf(x), [50, 50]);
});

test("S1b: a known value with a token the shape rules mask inside it is masked whole, not only that token", () => {
  const W = `pfxalpha-sk-${'A'.repeat(20)}`;
  assert.equal(redactSecrets(W).text, 'pfxalpha-[REDACTED]', 'the shape rules take only the token');
  const { index, threadsDir } = setup([W]);
  new Thread(threadsDir, A).add(user(`url ${W} end`));
  index.catchUp(A);
  assert.equal(rowsOf(index, A)[0]!.shown, 'url [REDACTED] end');
  assert.equal(index.search({ query: 'pfxalpha' }).threads.length, 0);
});

test("S1b: a call's input field that ends with the start of a known value cut off has it masked, as scrubbing each field did", () => {
  const V = 'Mx4tR8wQ2zK7nB3vP9cL';
  const { index, threadsDir } = setup([V]);
  new Thread(threadsDir, A).add(call('c', 'Bash', { command: `curl -H ${V.slice(0, 14)}`, note: 'more words' }), result('c', 'ok'), turnEnd);
  index.catchUp(A);
  const shown = rowsOf(index, A).map((r) => r.shown).join('\n');
  assert.ok(shown.includes('more words'), shown);
  assert.ok(!shown.includes(V.slice(0, 14)), shown);
});

for (const format of ['4/2', 'none recorded'] as const) test(`S1b: an index built again (older rules, 4/2; or its format none recorded) keeps every mask it had: the values known as it went in and those learned since, both forgotten`, () => {
  const { index, threadsDir, dbFile } = setup();
  index.close();
  // As a FORMAT 4 index kept its rows: the values known as a piece went in masked in its text, `vm` saying so.
  const v4known = new KnownValues({ env: {}, folders: false });
  v4known.adopt([SECRET]);
  const v4 = new ArchiveIndex({ dbFile, threadsDir, scrub: (t) => redactSecrets(v4known.mask(t)).text, maskSpans: (t, b, a) => v4known.maskSpans(t, b, a) });
  v4.noteValues([SECRET]);
  new Thread(threadsDir, A).add(user(`first ${SECRET} then ${LATER} last`), user(`only ${LATER} here`), user('plain words'), user(`solo ${SECRET} end`));
  v4.catchUp(A, [], 60_000);
  v4.db.exec('UPDATE rows SET vm = 1 WHERE id % 4294967296 IN (256, 1024)');
  v4known.adopt([SECRET, LATER]);
  v4.noteValues([SECRET, LATER]);
  v4.chunk(A, 0, 4, CHUNK);
  assert.equal(rowsOf(v4, A)[0]!.raw, `first [REDACTED] then ${LATER} last`, 'as FORMAT 4 kept it');
  // Of a format not known: taken as masked as it went in, as FORMAT 4 is.
  if (format === 'none recorded') v4.db.exec("DELETE FROM meta WHERE key = 'format'");
  const after = rebuiltKeeping(v4, dbFile, threadsDir, [], format === '4/2' ? '4/2' : undefined);
  after.catchUp(A);
  assert.deepEqual(
    rowsOf(after, A).map((r) => r.shown),
    ['first [REDACTED] then [REDACTED] last', 'only [REDACTED] here', 'plain words', 'solo [REDACTED] end'],
  );
  assert.equal(after.search({ query: SECRET }).threads.length + after.search({ query: LATER }).threads.length, 0);
});

test("S1b: a look for a new value doesn't find one masked as its piece went in (its `vm`), so nothing is sent again for it", () => {
  const { index, threadsDir, known } = setup([SECRET]);
  new Thread(threadsDir, A).add(user(`a key ${SECRET}`), user('plain'));
  index.catchUp(A);
  index.chunk(A, 0, 2, CHUNK);
  index.noteSent(A, 2);
  learn(index, known, [SECRET, LATER]);
  scanAll(index, known);
  assert.equal(stateOf(index, A)!.redo, undefined);
});

test("S1b: a thread passed over leaves none of its passes' rows in the next count: the log says only those of threads counted", async () => {
  const said: string[] = [];
  // Every pass of A ends with it owed again, each said to have kept spans in five rows.
  const stuck = `${ASKS}
const spansStep = ArchiveIndex.prototype.spansStep;
let passes = 0;
ArchiveIndex.prototype.spansStep = function (c, ...a) {
  const r = spansStep.call(this, c, ...a);
  if (r.done && !r.stopped && c.id === ${JSON.stringify(A)}) {
    this.db.prepare('UPDATE threads SET spn = -1 WHERE n = ?').run(c.n);
    return { ...r, again: true, wrote: 5 };
  }
  return r;
};`;
  const c = await twoUploaded({ log: { ...nullLogger, warn: (m: string) => void said.push(m) }, limits: { spansAskMs: 1 } }, stuck);
  try {
    await idle(c);
    said.length = 0;
    poke(c.home, 'UPDATE threads SET spn = -1 WHERE id = ?', A);
    await until(() => said.some((m) => m.includes('still owed after 3 passes in a row')), 'passed over');
    poke(c.home, 'UPDATE threads SET spn = -1 WHERE id = ?', B);
    await until(() => said.some((m) => m.startsWith('kept where values were masked')), 'logged');
    assert.match(said.find((m) => m.startsWith('kept where values were masked'))!, / in 0 rows of 1 threads /);
  } finally {
    await c.s.close();
  }
});

test("S1b: the worker masks a known value whole when the shape rules take a token inside it", async () => {
  const home = tmpDir();
  const threadsDir = path.join(home, 'threads');
  const W = `pfxalpha-sk-${'B'.repeat(20)}`;
  new Thread(threadsDir, A).add(user(`url ${W} end`), user('plain marmot'));
  const known = new KnownValues({ env: {}, folders: false });
  known.adopt([W]);
  const found = (word: string) => {
    try {
      const index = new ArchiveIndex({ dbFile: path.join(home, 'archive-search', 'index.db'), threadsDir, scrub: (t) => t, readOnly: true });
      try {
        return index.search({ query: word }).threads.length;
      } finally {
        index.close();
      }
    } catch {
      return 0;
    }
  };
  await withSearch(home, [A], known, async () => {
    await until(() => found('marmot') === 1, 'read');
  });
  assert.equal(found('pfxalpha'), 0, 'not in the words');
});

test('S1b: the worker keeps a value known as a piece went in masked across a rebuild once it is forgotten', async () => {
  const home = tmpDir();
  const threadsDir = path.join(home, 'threads');
  const dbFile = path.join(home, 'archive-search', 'index.db');
  new Thread(threadsDir, A).add(user(`a key ${SECRET} here`), user('plain marmot'));
  const found = (word: string) => {
    try {
      const index = new ArchiveIndex({ dbFile, threadsDir, scrub: (t) => t, readOnly: true });
      try {
        return index.search({ query: word }).threads.length;
      } finally {
        index.close();
      }
    } catch {
      return -1;
    }
  };
  const known = new KnownValues({ env: {}, folders: false });
  known.adopt([SECRET]);
  await withSearch(home, [A], known, async () => {
    await until(() => found('marmot') === 1, 'read');
  });
  assert.equal(found(SECRET), 0);
  // Built again with the value gone from the runner's values (its .env changed).
  poke(home, "UPDATE meta SET value = 'old' WHERE key = 'format'");
  await withSearch(home, [A], new KnownValues({ env: {}, folders: false }), async () => {
    await until(() => found('marmot') === 1, 'read again');
  });
  assert.equal(found(SECRET), 0, 'still masked');
});

// ---- S1b: main's insert (known values masked first), kept through a rebuild

for (const how of ['a tool result', "a cut tool result's whole text (a blob)"] as const) test(`S1b: a NAME=value line whose value a shape rule takes only the head of is masked whole as it goes in (${how}), as masking the value first did: never shown, searched or sent, nor once forgotten`, () => {
  const V = 'Xk9#mQ2$vL7p(aB3';
  const { index, threadsDir, dbFile } = setup([V]);
  // (Not `cat .env`: a secret file's read is withheld whole.) Its lines printed by a deploy script.
  const out = `DB_PASSWORD=${V}\nOTHER=plainword\n`;
  const t = new Thread(threadsDir, A);
  if (how === 'a tool result') t.add(call('c', 'Bash', { command: './deploy.sh --print-config' }), result('c', out), turnEnd);
  else {
    fs.writeFileSync(path.join(threadsDir, A, 'blobs', 'o.txt'), `${'log line\n'.repeat(50)}${out}`);
    t.add(call('c', 'Bash', { command: './deploy.sh --print-config' }), result('c', 'log line', { truncated: true, blobPath: '/x/o.txt' }), turnEnd);
  }
  index.catchUp(A);
  assert.ok(rowsOf(index, A).every((r) => !r.raw.includes('aB3')), 'masked whole as it went in (known values first)');
  const shownIn = (x: ArchiveIndex) => rowsOf(x, A).map((r) => r.shown).join('\n');
  assert.ok(shownIn(index).includes('DB_PASSWORD=[REDACTED]\nOTHER=plainword'), shownIn(index));
  assert.equal(index.search({ query: 'aB3' }).threads.length, 0, 'not in the words');
  assert.ok(index.chunk(A, 0, 3, CHUNK)!.blocks.every((b) => !sentText(b).includes('aB3')), 'not sent');
  const after = rebuiltForgetting(index, dbFile, threadsDir);
  after.catchUp(A);
  assert.ok(!shownIn(after).includes('aB3'), shownIn(after));
  assert.equal(after.search({ query: 'aB3' }).threads.length, 0);
});

test("S1b: values that are the shape rules' own pattern once those mask them (a Basic header, a key and a dot, a name=value, a DSN) mask nothing else and send nothing again", () => {
  const values = ['Basic dXNlcjpwYXNzMTIzNDU2Nzg=', 'sk-1111111111111111.', 'password=supersecret1234', 'postgres://postgres:secretpw123@localhost:5432/app'];
  const { index, threadsDir, known } = setup();
  // Other credentials of the same shapes: the text kept has the same masked patterns.
  const texts = ['Authorization: Basic b3RoZXI6b3RoZXJwYXNzd29yZA==', 'the key sk-2222222222222222.', 'set password=anotherone5678 here', 'postgres://postgres:otherpass456@localhost:5432/app'];
  new Thread(threadsDir, A).add(...texts.map(user));
  index.catchUp(A);
  index.chunk(A, 0, texts.length, CHUNK);
  index.noteSent(A, texts.length);
  const before = rowsOf(index, A).map((r) => r.shown);
  assert.ok(before.some((t) => t.includes('Basic [REDACTED]')) && before.some((t) => t.includes('[REDACTED].')));
  learn(index, known, values);
  scanAll(index, known);
  assert.equal(stateOf(index, A)!.redo, undefined, 'nothing sent again');
  assert.deepEqual(rowsOf(index, A).map((r) => r.shown), before, 'nothing masked that was shown');
  assert.ok(index.chunk(A, 0, texts.length, CHUNK)!.blocks.every((b, i) => sentText(b) === before[i]), 'sent as before');
});

test("S1b: a scrub-rules bump keeps a masked event's masks and adds the new rules' own: its text the one kept, scrubbed again", () => {
  const { index, threadsDir, known, dbFile } = setup();
  new Thread(threadsDir, A).add(user(`order 1234567 then ${SECRET} end`), user('plain words'));
  index.catchUp(A);
  learn(index, known, [SECRET]);
  index.chunk(A, 0, 2, CHUNK);
  assert.deepEqual(rowsOf(index, A)[0]!.spans.length, 1, 'kept');
  index.db.prepare("UPDATE meta SET value = 'old' WHERE key = 'format'").run();
  index.close();
  // New rules mask digit runs too: the piece's text comes out different (another hash), the value forgotten.
  const after = openIndex(dbFile, threadsDir, new KnownValues({ env: {}, folders: false }), { scrub: (t) => redactSecrets(t).text.replace(/\d{5,}/g, '[REDACTED]') });
  after.catchUp(A);
  // The text kept, scrubbed again under the new rules: masking only added.
  assert.equal(rowsOf(after, A)[0]!.raw, 'order [REDACTED] then [REDACTED] end');
  assert.deepEqual(rowsOf(after, A).map((r) => r.shown), ['order [REDACTED] then [REDACTED] end', 'plain words']);
  assert.equal(after.search({ query: SECRET }).threads.length, 0);
});

test('S1b: what a rebuild keeps of a piece never holds a value raw: one learned since and not yet in its spans is masked in it too', () => {
  const { index, threadsDir, known, dbFile } = setup();
  new Thread(threadsDir, A).add(user(`one ${SECRET} two ${LATER} three`), user('plain words'));
  index.catchUp(A);
  learn(index, known, [SECRET]);
  index.chunk(A, 0, 2, CHUNK);
  // LATER learned, its pass not run: not in the piece's spans yet.
  learn(index, known, [SECRET, LATER]);
  assert.deepEqual(rowsOf(index, A)[0]!.spans.length, 1);
  const after = rebuiltKeeping(index, dbFile, threadsDir, [SECRET, LATER]);
  const kept = after.db.prepare('SELECT text FROM kept_text WHERE id = ?').all(A) as { text: Uint8Array }[];
  assert.equal(kept.length, 1);
  assert.equal(new TextDecoder().decode(inflateRaw(kept[0]!.text)), 'one [REDACTED] two [REDACTED] three');
});

test("S1b: a plain line that ends with the start of a known value is shown as main showed it (only a call's input field's end, or the text's, is a value cut off)", () => {
  const V = 'Mx4tR8wQ2zK7nB3vP9cL';
  const { index, threadsDir } = setup([V]);
  new Thread(threadsDir, A).add(user(`line one ends ${V.slice(0, 14)}\nnext line`), call('c', 'Bash', { command: `curl -H ${V.slice(0, 14)}`, note: 'more words' }), result('c', 'ok'), turnEnd);
  index.catchUp(A);
  const [msg, input] = rowsOf(index, A);
  assert.equal(msg!.shown, `line one ends ${V.slice(0, 14)}\nnext line`);
  assert.ok(!input!.shown.includes(V.slice(0, 14)) && input!.shown.includes('more words'), input!.shown);
});

// ---- S1b round 2: the worker's `vm`, and a rebuild through the worker

// An ArchiveSearch on `home` (nothing uploads), its worker patched (`patch`
// runs in it first), and its index side, to call and to start again at once.
function patchedSearch(home: string, ids: string[], known: KnownValues, patch: string, limits: { excludeMs?: number; spansAskMs?: number } = {}) {
  const recs = new Map<string, IndexedThread>(ids.map((id) => [id, meta(id)]));
  const s = new ArchiveSearch({ home, log: nullLogger, on: () => true, known, scrub: (t) => t, threads: () => [...recs.values()], thread: (id) => recs.get(id), isPrivate: () => false, ids: () => ids, limits, script: patchedWorker(patch) });
  const side = (s as unknown as { index: { call: <T>(ask: unknown, ms: number) => Promise<T>; post: (ask: unknown) => void; failures: number; error?: string; retryAt: number; failed: (why: string) => void } }).index;
  // A start that failed is tried again at once, not after the backoff.
  side.failed = function (why: string) {
    this.failures++;
    this.error = why;
    this.retryAt = 0;
  };
  return { s, side, pushValues: () => (s as unknown as { sendValues: () => void }).sendValues() };
}
// What the index file says, read on its own; undefined while there's none to read.
function readDb<T>(home: string, f: (db: DatabaseSync) => T): T | undefined {
  const file = path.join(home, 'archive-search', 'index.db');
  if (!fs.existsSync(file)) return undefined;
  // Not until the worker has made it a WAL database (its header says so):
  // opened before, it holds the file and the worker's switch to WAL fails,
  // its init with it (a second init, flaky under load).
  const head = Buffer.alloc(20);
  const fd = fs.openSync(file, 'r');
  try {
    if (fs.readSync(fd, head, 0, 20, 0) < 20 || head[18] !== 2) return undefined;
  } finally {
    fs.closeSync(fd);
  }
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    return f(db);
  } catch {
    return undefined;
  } finally {
    db.close();
  }
}
const redoIn = (home: string, id: string) => readDb(home, (db) => (db.prepare('SELECT redo FROM threads WHERE id = ?').get(id) as { redo: number | null } | undefined)?.redo);
const readWhole = (home: string, file: string, id: string) => readDb(home, (db) => (db.prepare('SELECT size FROM threads WHERE id = ?').get(id) as { size: number } | undefined)?.size === fs.statSync(file).size) === true;
// Its looks held while `hold` is in `marks`.
// Its hold at the start for a value gone (ArchiveIndex.holdLeft) over at once.
const holdLooks = (marks: string) => `const M = ${JSON.stringify(marks)};
ArchiveIndex.prototype.holdLeft = () => undefined;
const scanNext = ArchiveIndex.prototype.scanNext;
ArchiveIndex.prototype.scanNext = function (...a) {
  return fs.existsSync(M + '/hold') ? undefined : scanNext.apply(this, a);
};`;
// The worker's clock an hour on as its first backfill slice ends (a Mac asleep, say).
const JUMP = `const realNow = Date.now;
let jumped = 0;
Date.now = () => realNow() + jumped;
const catchUp = ArchiveIndex.prototype.catchUp;
ArchiveIndex.prototype.catchUp = function (...a) {
  const r = catchUp.apply(this, a);
  jumped ||= 3600_000;
  return r;
};`;

test('S7: the clock jumping as a thread is read in (a Mac asleep) does not leave the others unread as long again', async () => {
  const home = tmpDir();
  const threads = [A, B].map((id) => new Thread(path.join(home, 'threads'), id));
  for (const t of threads) t.add(user('marmot words'));
  const known = new KnownValues({ env: {}, folders: false });
  known.adopt([LATER]);
  const { s } = patchedSearch(home, [A, B], known, JUMP);
  try {
    s.start();
    await until(() => threads.every((t) => readWhole(home, t.file, t.id)), 'both read');
  } finally {
    await s.close();
  }
});

const MOVED_IN = { type: 'system.note', text: 'Moved from Laptop to Mini, in /x.' } as unknown as Ev;

for (const how of ['a value known as it went in, forgotten before the look', "a value cut off at a call's input field's end, not the text's"] as const) {
  test(`S1b: the worker's \`vm\`: in a thread moved here, a piece masked as it went in (${how}) is sent again, as the other runner's copy may hold it`, async () => {
    const home = tmpDir();
    const threadsDir = path.join(home, 'threads');
    const marks = tmpDir();
    fs.writeFileSync(path.join(marks, 'hold'), '');
    const V = 'Mx4tR8wQ2zK7nB3vP9cL';
    const t = new Thread(threadsDir, A);
    if (how === 'a value known as it went in, forgotten before the look') t.add(user(`a key ${V} here`), user('marmot words'), MOVED_IN, user('here now'));
    else t.add(call('c', 'Bash', { command: `curl -H ${V.slice(0, 14)}`, note: 'marmot words' }), result('c', 'ok'), MOVED_IN, user('here now'));
    const known = new KnownValues({ env: {}, folders: false });
    known.adopt([V]);
    const { s, side, pushValues } = patchedSearch(home, [A], known, holdLooks(marks));
    try {
      s.start();
      await until(() => readWhole(home, t.file, A), 'read');
      // The look for a value it doesn't find in the text: V forgotten, or (cut off mid-text) not found there whole.
      if (how === 'a value known as it went in, forgotten before the look') {
        known.adopt([LATER]);
        pushValues();
        await side.call({ kind: 'status' }, 10_000);
      }
      fs.rmSync(path.join(marks, 'hold'));
      side.post({ kind: 'sent', marks: [] });
      await until(() => redoIn(home, A) === 1, 'sent again from the piece');
    } finally {
      await s.close();
    }
  });
}

// An index from before this one at `home`: `n` events each with SECRET in
// it, masked as they went in (FORMAT 4's way), its format 4's; `preS1`:
// from before S1 too, with no `spans` or `spn` column at all.
function olderIndex(home: string, n: number, preS1: boolean): Thread {
  const threadsDir = path.join(home, 'threads');
  const dbFile = path.join(home, 'archive-search', 'index.db');
  const v4known = new KnownValues({ env: {}, folders: false });
  v4known.adopt([SECRET]);
  const v4 = new ArchiveIndex({ dbFile, threadsDir, scrub: (t) => redactSecrets(v4known.mask(t)).text, maskSpans: (t, b, a) => v4known.maskSpans(t, b, a) });
  v4.noteValues([SECRET]);
  const t = new Thread(threadsDir, A);
  t.add(...Array.from({ length: n }, (_, i) => user(`event ${i} key ${SECRET} marmot`)));
  v4.catchUp(A, [], 600_000);
  v4.db.exec('UPDATE rows SET vm = 1');
  if (preS1) v4.db.exec('ALTER TABLE rows DROP COLUMN spans; ALTER TABLE threads DROP COLUMN spn');
  // Built under older rules: this one builds it again.
  v4.db.prepare("UPDATE meta SET value = '4/2' WHERE key = 'format'").run();
  v4.close();
  return t;
}
// Every index call made while it wasn't open, the init and initMore that
// came to the index worker, and (`kill` in `marks`) each initMore ending it
// as it comes.
const rebuildWatch = (marks: string) => `const M = ${JSON.stringify(marks)};
const openOf = Object.getOwnPropertyDescriptor(ArchiveIndex.prototype, 'open').get;
for (const name of ['spansNext', 'spansStep', 'scanNext', 'scanStep', 'catchUp', 'stats', 'noteValues', 'needs', 'ids', 'keepTextOf', 'uploadState', 'search', 'range', 'exclude', 'drop', 'holdLeft', 'dirtyPeriods']) {
  const f = ArchiveIndex.prototype[name];
  ArchiveIndex.prototype[name] = function (...a) {
    if (!openOf.call(this)) fs.appendFileSync(M + '/touched', name + '\\n');
    return f.apply(this, a);
  };
}
const { parentPort, workerData } = await import('node:worker_threads');
parentPort.on('message', (m) => {
  if (workerData?.role === 'query' || (m.kind !== 'init' && m.kind !== 'initMore')) return;
  fs.appendFileSync(M + '/kinds', m.kind + '\\n');
  if (m.kind === 'initMore' && fs.existsSync(M + '/kill')) process.exit(1);
});`;

for (const from of ['FORMAT 4', 'from before S1 (no spn column)', 'a new database'] as const) {
  for (const kill of [false, true]) {
    test(`S1b: a rebuild through the worker${kill ? ', the worker ended between every two of its messages,' : ''} (${from}): nothing but init and initMore touches the index till it's open, a slice a message, and it opens with every mask kept`, async () => {
      const home = tmpDir();
      const marks = tmpDir();
      if (kill) fs.writeFileSync(path.join(marks, 'kill'), '');
      let t: Thread;
      if (from === 'a new database') {
        t = new Thread(path.join(home, 'threads'), A);
        t.add(user('event key marmot'));
      } else t = olderIndex(home, 3, from !== 'FORMAT 4');
      const ids = [A];
      // SECRET forgotten since (or never known here): only what was kept masks it.
      const known = new KnownValues({ env: {}, folders: false });
      known.adopt([LATER]);
      const { s } = patchedSearch(home, ids, known, rebuildWatch(marks), { excludeMs: 0, spansAskMs: 1 });
      try {
        s.start();
        await until(() => readDb(home, (db) => (db.prepare("SELECT value FROM meta WHERE key = 'format'").get() as { value: string }).value) === `4/${SCRUB_RULES_VERSION}` && readWhole(home, t.file, t.id), 'opened, and read');
        const kinds = fs.readFileSync(path.join(marks, 'kinds'), 'utf8').split('\n').filter(Boolean);
        // Three masked events, a slice each (no time for more), the end of the
        // carry found, then the drop in a call of its own.
        const slices = from === 'a new database' ? 2 : 5;
        if (kill) assert.deepEqual(kinds, Array.from({ length: slices * 2 - 1 }, (_, i) => (i % 2 ? 'initMore' : 'init')), 'each worker one slice, ended before the next');
        else assert.deepEqual(kinds, ['init', ...Array.from({ length: slices - 1 }, () => 'initMore')]);
        assert.ok(!fs.existsSync(path.join(marks, 'touched')), fs.existsSync(path.join(marks, 'touched')) ? fs.readFileSync(path.join(marks, 'touched'), 'utf8') : '');
        assert.equal(readDb(home, (db) => (db.prepare("SELECT value FROM meta WHERE key = 'format'").get() as { value: string }).value), `4/${SCRUB_RULES_VERSION}`);
        // Searched from another thread (a search leaves out its own).
        assert.ok((await s.search(B, { query: 'marmot' })).includes(A.slice(0, 8)), 'searchable');
        assert.ok(!(await s.search(B, { query: SECRET })).includes(A.slice(0, 8)), 'the value not in the words');
        assert.ok(!(await s.range(A, { fromSeq: 1, toSeq: 3 })).includes(SECRET), 'nor shown');
      } finally {
        await s.close();
      }
    });
  }
}

test("S1b: a rebuild's format is one no runner takes, so an older one builds afresh; finding that older runner's index after, with the marks it left, the carry begins again from it", () => {
  const home = tmpDir();
  const dbFile = path.join(home, 'archive-search', 'index.db');
  const threadsDir = path.join(home, 'threads');
  olderIndex(home, 40, false);
  // A rebuild begun, one batch carried, stopped.
  const x = openSliced(dbFile, threadsDir, 0);
  assert.ok(!x.open);
  const meta = (k: string) => (x.db.prepare('SELECT value FROM meta WHERE key = ?').get(k) as { value: string } | undefined)?.value;
  assert.equal(meta('format'), 'rebuilding', "no runner's format: an older runner builds it from scratch");
  assert.deepEqual([meta('rebuild'), meta('carryAt')], ['4/2', String((x.db.prepare('SELECT max(seq) * 256 + 255 + (SELECT n FROM threads WHERE id = ?) * 4294967296 AS m FROM kept_text').get(A) as { m: number }).m)]);
  x.close();
  // The older runner did (as olderIndex builds one), knowing nothing of the
  // marks, which it leaves; the carry had even got to its end.
  for (const dir of ['archive-search', 'threads']) fs.rmSync(path.join(home, dir), { recursive: true });
  olderIndex(home, 40, false);
  const db = new DatabaseSync(dbFile);
  // It built its own (its format its own), the marks left.
  db.exec("UPDATE meta SET value = '4/2' WHERE key = 'format'; INSERT INTO meta(key, value) VALUES ('rebuild', '4/2'), ('carryAt', 'done')");
  db.close();
  const after = openIndex(dbFile, threadsDir, new KnownValues({ env: {}, folders: false }));
  assert.ok(after.open);
  assert.equal(carriedFor(after, A).length, 40, 'carried again, from that index');
  after.catchUp(A);
  assert.ok(rowsOf(after, A).every((r) => !r.shown.includes(SECRET)));
});

// The index worker on its own, asked as ArchiveSearch asks it: each call's answer.
function bareWorker(script: URL = new URL('../../src/archive-worker.ts', import.meta.url)) {
  const w = new Worker(script, { workerData: { role: 'index' }, execArgv: [] });
  let next = 1;
  const waits = new Map<number, { res: (v: unknown) => void; rej: (e: Error) => void }>();
  w.on('message', (m: { id?: number; ok?: boolean; value?: unknown; error?: string }) => {
    const r = m.id ? waits.get(m.id) : undefined;
    if (!r) return;
    waits.delete(m.id!);
    if (m.ok) r.res(m.value);
    else r.rej(new Error(m.error));
  });
  return {
    call: <T>(ask: Record<string, unknown>) =>
      new Promise<T>((res, rej) => {
        const id = next++;
        waits.set(id, { res: res as (v: unknown) => void, rej });
        w.postMessage({ ...ask, id });
      }),
    post: (ask: Record<string, unknown>) => w.postMessage({ ...ask, id: 0 }),
    close: () => w.terminate(),
  };
}

test("S1b: a rebuild's last slice (the old tables dropped, the index opened) is its call's only work: the private threads to take out go in the next", async () => {
  const home = tmpDir();
  olderIndex(home, 2, false);
  const C = '33333333-cccc-4000-8000-000000000003';
  const w = bareWorker();
  try {
    w.post({ kind: 'values', values: [] });
    const answers: unknown[] = [await w.call({ kind: 'init', dbFile: path.join(home, 'archive-search', 'index.db'), threadsDir: path.join(home, 'threads'), exclude: [C], excludeMs: 0 })];
    while ((answers.at(-1) as { more?: boolean }).more) {
      answers.push(await w.call({ kind: 'initMore' }));
      assert.ok(answers.length < 10);
    }
    // Two events, a slice each; the end of the carry; the drop and the open; then the excludes.
    assert.deepEqual(answers, [{ more: true }, { more: true }, { more: true }, { more: true }, [C]]);
  } finally {
    await w.close();
  }
});

test("S1b: what a rebuild keeps of a blob's piece masks a value learned since that runs across its cut, read with the piece next to it (a note of ours left as it is)", () => {
  const V = 'shortpre\nsecondpart1234567';
  const filler = (n: number) => 'word '.repeat(Math.ceil(n / 5)).slice(0, n);
  // SECRET in each piece, so each has spans to keep.
  const blob = `${SECRET} ${filler(1024 * 1024 - 50)}${V} ${SECRET} ${filler(1024 * 1024)}`;
  const { index, threadsDir, known, dbFile } = setup([SECRET]);
  const t = new Thread(threadsDir, A);
  fs.writeFileSync(path.join(threadsDir, A, 'blobs', 'b.txt'), blob);
  t.add(call('r', 'Bash', { command: 'cat b' }), result('r', 'x', { truncated: true, blobPath: '/x/b.txt' }), turnEnd);
  while (!index.catchUp(A).done);
  const at = rowsOf(index, A).findIndex((r) => r.raw.endsWith('shortpre\n'));
  assert.ok(at >= 0, 'the value across a cut');
  // Learned since; its pass not run, so no piece's spans have it.
  learn(index, known, [SECRET, V]);
  const after = rebuiltKeeping(index, dbFile, threadsDir, [SECRET, V]);
  const olds = (after.db.prepare('SELECT text FROM kept_text WHERE id = ? AND seq = 2 ORDER BY piece').all(A) as { text: Uint8Array }[]).map((r) => new TextDecoder().decode(inflateRaw(r.text)));
  assert.ok(olds.length >= 2);
  for (const o of olds) assert.ok(!o.includes('shortpre') && !o.includes('secondpart1234567') && !o.includes(SECRET), o.slice(-60));
});

// ---- S1b round 4 (F): the text kept across a rebuild, its `vm`, its notes, its file

test("S1b: a carried piece's `vm`: a value masked only as the rebuild carried it counts as masked as it went in, so the look sends the thread again (Convex's copy may hold it raw)", () => {
  const { index, threadsDir, known, dbFile } = setup();
  new Thread(threadsDir, A).add(user(`k ${SECRET} end`), user('plain words'));
  index.catchUp(A);
  // Sent before the value was known, then learned; the look not run yet.
  index.chunk(A, 0, 2, CHUNK);
  index.noteSent(A, 2);
  learn(index, known, [SECRET]);
  assert.equal(stateOf(index, A)!.redo, undefined);
  const after = rebuiltKeeping(index, dbFile, threadsDir, [SECRET]);
  after.catchUp(A);
  assert.equal(rowsOf(after, A)[0]!.raw, 'k [REDACTED] end', 'masked in the text kept: nothing for the look to find');
  const k = new KnownValues({ env: {}, folders: false });
  k.adopt([SECRET]);
  scanAll(after, k);
  assert.equal(stateOf(after, A)!.redo, 1, 'sent again from the piece');
});

test("S1b: a carried piece's `vm`: with spans, at least the old index's newest epoch; a stage 1 piece's NULL kept; a value learned since and masked as it goes in counted", () => {
  const { index, threadsDir, known, dbFile } = setup();
  new Thread(threadsDir, A).add(user(`k ${SECRET} end`), user(`stage one ${SECRET.slice(0, 4)} [REDACTED] x`), user('plain'));
  index.catchUp(A);
  learn(index, known, [SECRET]);
  learn(index, known, [SECRET, 'Zq8vN4xW2mK7pT3rB9cL']);
  index.chunk(A, 0, 3, CHUNK);
  const ids = rowsOf(index, A).map((r) => r.id);
  index.db.prepare('UPDATE rows SET vm = NULL WHERE id = ?').run(ids[1]!);
  const gen = index.valuesEpoch();
  index.db.prepare("UPDATE meta SET value = 'old' WHERE key = 'format'").run();
  index.close();
  // SECRET forgotten, so carrying masks nothing its spans didn't: spans only.
  const k = new KnownValues({ env: {}, folders: false });
  k.adopt([LATER]);
  const x = openIndex(dbFile, threadsDir, k);
  // LATER in the stage 1 piece as kept (as if learned since it went in).
  x.db.prepare('UPDATE kept_text SET text = ? WHERE seq = 2').run(zlib.deflateRawSync(`stage one ${LATER} [REDACTED] x`));
  x.catchUp(A);
  const vms = rowsOf(x, A).map((r) => (x.db.prepare('SELECT vm FROM rows WHERE id = ?').get(r.id) as { vm: number | null }).vm);
  assert.equal(vms[0], gen, 'spans: the old newest epoch');
  assert.ok(vms[1]! > 0, 'a value masked as it went in again counted');
  assert.equal(rowsOf(x, A)[1]!.raw, 'stage one [REDACTED] [REDACTED] x');
  assert.equal(vms[2], 0, 'not carried');
});

test("S1b: a stage 1 piece with no value masked keeps a NULL `vm` through a rebuild", () => {
  const { index, threadsDir, dbFile } = setup();
  new Thread(threadsDir, A).add(user('a [REDACTED] b'), user('plain'));
  index.catchUp(A);
  index.db.exec('UPDATE rows SET vm = NULL');
  const after = rebuiltForgetting(index, dbFile, threadsDir);
  assert.deepEqual(carriedFor(after, A), [1], 'only the one with a mask in it');
  after.catchUp(A);
  const vms = rowsOf(after, A).map((r) => (after.db.prepare('SELECT vm FROM rows WHERE id = ?').get(r.id) as { vm: number | null }).vm);
  assert.deepEqual(vms, [null, 0]);
});

test('S1b: a row masked by the shape rules alone is not kept: it is made again under the rules of then', () => {
  const { index, threadsDir, dbFile } = setup();
  new Thread(threadsDir, A).add(user(`token sk-${'A'.repeat(24)} here`), user('plain'));
  index.catchUp(A);
  assert.ok(rowsOf(index, A)[0]!.raw.includes('[REDACTED]'));
  const after = rebuiltForgetting(index, dbFile, threadsDir);
  assert.deepEqual(carriedFor(after, A), []);
  after.catchUp(A);
  assert.deepEqual(frozenOf(after, A), [0, 0]);
});

test('S1b: frozen text is scrubbed again with a value learned since the carry, and counted in its `vm`', () => {
  const { index, threadsDir, known, dbFile } = setup();
  new Thread(threadsDir, A).add(user(`one ${SECRET} two ${LATER} three`));
  index.catchUp(A);
  learn(index, known, [SECRET]);
  index.chunk(A, 0, 1, CHUNK);
  index.db.prepare("UPDATE meta SET value = 'old' WHERE key = 'format'").run();
  index.close();
  // Carried knowing nothing; LATER learned before the thread is read again.
  const k = new KnownValues({ env: {}, folders: false });
  const after = openIndex(dbFile, threadsDir, k);
  assert.equal(new TextDecoder().decode(inflateRaw((after.db.prepare('SELECT text FROM kept_text').get() as { text: Uint8Array }).text)), `one [REDACTED] two ${LATER} three`);
  learn(after, k, [LATER]);
  after.catchUp(A);
  const [row] = rowsOf(after, A);
  assert.equal(row!.raw, 'one [REDACTED] two [REDACTED] three');
  assert.ok((after.db.prepare('SELECT vm FROM rows WHERE id = ?').get(row!.id) as { vm: number }).vm > 0);
});

test('S1b: an event part read when the rebuild carries is kept as far as it was read; the rest goes in as it would have', () => {
  const { index, threadsDir, known, dbFile } = setup();
  const t = new Thread(threadsDir, A);
  t.add(...Array.from({ length: 30 }, (_, i) => user(`event ${i} ${SECRET}`)));
  index.catchUp(A);
  learn(index, known, [SECRET]);
  index.chunk(A, 0, 30, CHUNK);
  // More written, read part way (a slice) when it's built again.
  t.add(...Array.from({ length: 30 }, (_, i) => user(`more ${i} ${SECRET}`)));
  ArchiveIndex.prototype.catchUp.call(index, A, [], 0);
  const read = rowsOf(index, A).length;
  assert.ok(read > 30 && read < 60, String(read));
  const after = rebuiltKeeping(index, dbFile, threadsDir, [SECRET]);
  assert.equal(carriedFor(after, A).length, read);
  after.catchUp(A);
  assert.equal(rowsOf(after, A).length, 60);
  assert.ok(rowsOf(after, A).every((r) => !r.shown.includes(SECRET)));
  assert.deepEqual(frozenOf(after, A), Array.from({ length: 60 }, (_, i) => (i < read ? 1 : 0)));
});

test("S1b: a thread's file copied (another inode, the same bytes) still takes what was kept: only how far it was read and its mark are asked", () => {
  const { index, threadsDir, known, dbFile } = setup();
  const t = new Thread(threadsDir, A);
  t.add(user(`k ${SECRET}`), user('plain'));
  index.catchUp(A);
  learn(index, known, [SECRET]);
  index.chunk(A, 0, 2, CHUNK);
  const after = rebuiltForgetting(index, dbFile, threadsDir);
  const bytes = fs.readFileSync(t.file);
  fs.renameSync(t.file, `${t.file}.old`);
  fs.writeFileSync(t.file, bytes);
  fs.rmSync(`${t.file}.old`);
  after.catchUp(A);
  assert.equal(rowsOf(after, A)[0]!.shown, 'k [REDACTED]');
  assert.equal(stateOf(after, A)!.again ?? 0, 0);
});

test("S1b: a thread's file cut short while the runner was stopped takes nothing kept, and is redone as a rewritten one is", () => {
  const { index, threadsDir, known, dbFile } = setup();
  const t = new Thread(threadsDir, A);
  t.add(user(`k ${SECRET}`), user(`more ${SECRET}`));
  index.catchUp(A);
  learn(index, known, [SECRET]);
  index.chunk(A, 0, 2, CHUNK);
  const after = rebuiltForgetting(index, dbFile, threadsDir);
  const lines = fs.readFileSync(t.file, 'utf8').split('\n');
  fs.writeFileSync(t.file, `${lines[0]}\n`);
  after.catchUp(A);
  assert.deepEqual(carriedFor(after, A), []);
  assert.equal(stateOf(after, A)!.again, 1);
});

// A thread A with text kept, its file then cut short; the index not read since the rebuild.
function keptThenCut() {
  const { index, threadsDir, known, dbFile } = setup();
  const t = new Thread(threadsDir, A);
  t.add(user(`k ${SECRET}`), user(`more ${SECRET}`));
  index.catchUp(A);
  learn(index, known, [SECRET]);
  index.chunk(A, 0, 2, CHUNK);
  const after = rebuiltForgetting(index, dbFile, threadsDir);
  const lines = fs.readFileSync(t.file, 'utf8').split('\n');
  fs.writeFileSync(t.file, `${lines[0]}\n`);
  return after;
}

for (const how of ['reading its mark', 'doing what it said'] as const) test(`S1b: a failure ${how} as a kept thread's row first goes in leaves the file's check to be done again: the next read still takes nothing kept and redoes it`, () => {
  const after = keptThenCut();
  const real = { readSync: fs.readSync, write: (after as unknown as { write: (...a: unknown[]) => unknown }).write };
  let failed = false;
  if (how === 'reading its mark') {
    (fs as { readSync: unknown }).readSync = (...a: Parameters<typeof fs.readSync>) => {
      if (!failed) {
        failed = true;
        throw new Error('EIO: as the disk failed');
      }
      return real.readSync(...a);
    };
  } else {
    (after as unknown as { write: unknown }).write = function (this: ArchiveIndex, sql: string, ...p: unknown[]) {
      if (!failed && sql.startsWith('UPDATE threads SET again')) {
        failed = true;
        throw new Error('as the disk filled');
      }
      return real.write.call(this, sql, ...p);
    };
  }
  try {
    assert.throws(() => after.catchUp(A));
  } finally {
    (fs as { readSync: unknown }).readSync = real.readSync;
  }
  assert.ok(failed);
  after.catchUp(A);
  assert.deepEqual(carriedFor(after, A), []);
  assert.equal(stateOf(after, A)!.again, 1);
  assert.equal(rowsOf(after, A).length, 1);
});

test("S1b: a read that fails after a kept thread's row went in keeps the file's check: the file rewritten before the retry takes nothing kept", () => {
  const { index, threadsDir, known, dbFile } = setup();
  const t = new Thread(threadsDir, A);
  t.add(user(`k ${SECRET}`), user(`more ${SECRET}`));
  index.catchUp(A);
  learn(index, known, [SECRET]);
  index.chunk(A, 0, 2, CHUNK);
  const after = rebuiltForgetting(index, dbFile, threadsDir);
  const real = (after as unknown as { saveCount: (...a: unknown[]) => unknown }).saveCount;
  let failed = false;
  // The read's own transaction fails, after the thread's row went in.
  (after as unknown as { saveCount: unknown }).saveCount = function (this: ArchiveIndex, ...a: unknown[]) {
    if (!failed) {
      failed = true;
      throw new Error('as the disk filled');
    }
    return real.apply(this, a);
  };
  assert.throws(() => after.catchUp(A));
  assert.ok(failed);
  assert.equal((after.db.prepare('SELECT offset FROM threads WHERE id = ?').get(A) as { offset: number }).offset, 0, 'its row in, nothing read');
  const lines = fs.readFileSync(t.file, 'utf8').split('\n');
  fs.writeFileSync(t.file, `${lines[0]}\n`);
  after.catchUp(A);
  assert.deepEqual(carriedFor(after, A), []);
  assert.equal(stateOf(after, A)!.again, 1);
});

// A thread of 60 events kept by a rebuild, then read part way: the index, how far it got, and its file.
function keptPartRead() {
  const { index, threadsDir, dbFile } = setup([SECRET]);
  const t = new Thread(threadsDir, A);
  t.add(...Array.from({ length: 60 }, (_, i) => user(`event ${i} ${SECRET}`)));
  index.catchUp(A);
  const x = rebuiltKeeping(index, dbFile, threadsDir, [SECRET]);
  ArchiveIndex.prototype.catchUp.call(x, A, [], 0);
  const off = (x.db.prepare('SELECT offset FROM threads WHERE id = ?').get(A) as { offset: number }).offset;
  const kept = (x.db.prepare('SELECT off FROM kept_file WHERE id = ?').get(A) as { off: number }).off;
  assert.ok(off > 0 && off < kept, `${off} ${kept}`);
  return { x, t, off };
}

for (const where of ['before where its read got', 'between where its read got and where the kept text ends', 'nowhere: it only grew'] as const) test(`S1b follow-up: a part read thread with text kept, its file rewritten ${where}: ${where.startsWith('nowhere') ? 'still takes what was kept' : 'takes nothing kept, and is redone once'}`, () => {
  const { x, t, off } = keptPartRead();
  const bytes = fs.readFileSync(t.file, 'utf8');
  if (where.startsWith('before')) fs.writeFileSync(t.file, bytes.replace('event 0 ', 'EVENT 0 '));
  else if (where.startsWith('between')) fs.writeFileSync(t.file, bytes.slice(0, off) + bytes.slice(off).replaceAll('event', 'EVENT'));
  else t.add(user('one more'));
  x.catchUp(A);
  const rows = rowsOf(x, A);
  if (where.startsWith('nowhere')) {
    assert.equal(stateOf(x, A)!.again ?? 0, 0);
    assert.equal(rows.length, 61);
    assert.deepEqual(frozenOf(x, A), Array.from({ length: 61 }, (_, i) => (i < 60 ? 1 : 0)));
  } else {
    assert.equal(stateOf(x, A)!.again, 1, 'once');
    assert.deepEqual(carriedFor(x, A), []);
    assert.ok(rows.at(-1)!.raw.startsWith('EVENT') || rows[0]!.raw.startsWith('EVENT'), 'from the file');
  }
  assert.ok(rows.every((r) => !r.raw.includes(SECRET)));
});

test('S1b follow-up: once the last thread with text kept is read to its end, nothing more looks for kept text', () => {
  const { index, threadsDir, dbFile } = setup([SECRET]);
  new Thread(threadsDir, A).add(user(`k ${SECRET}`));
  index.catchUp(A);
  const x = rebuiltForgetting(index, dbFile, threadsDir);
  const carrying = () => (x as unknown as { carrying: boolean }).carrying;
  assert.ok(carrying());
  x.catchUp(A);
  assert.equal(carrying(), false);
});

test('S1b follow-up: a thread read to its end while another still has text kept, or a read that stops part way, leaves the index looking for kept text', () => {
  const { index, threadsDir, dbFile } = setup([SECRET]);
  new Thread(threadsDir, A).add(user(`k ${SECRET}`));
  new Thread(threadsDir, B).add(...Array.from({ length: 20 }, (_, i) => user(`event ${i} ${SECRET}`)));
  index.catchUp(A);
  index.catchUp(B);
  const x = rebuiltForgetting(index, dbFile, threadsDir);
  const carrying = () => (x as unknown as { carrying: boolean }).carrying;
  assert.ok(carrying());
  x.catchUp(A);
  assert.ok(carrying(), "B's still kept");
  // B a line a call: stopped part way, not done.
  const r = x.catchUp(B, [], 0);
  assert.equal(r.done, false);
  assert.ok(carrying(), 'B part read');
  while (!x.catchUp(B).done);
  assert.equal(carrying(), false);
});

test("S1b: built again a second time while part read, a thread's file check still covers all it has kept: the file rewritten past where it got takes nothing kept", () => {
  const { index, threadsDir, dbFile } = setup([SECRET]);
  const t = new Thread(threadsDir, A);
  t.add(...Array.from({ length: 60 }, (_, i) => user(`event ${i} ${SECRET}`)));
  index.catchUp(A);
  const first = rebuiltKeeping(index, dbFile, threadsDir, [SECRET]);
  assert.equal(carriedFor(first, A).length, 60);
  ArchiveIndex.prototype.catchUp.call(first, A, [], 0);
  const off = (first.db.prepare('SELECT offset FROM threads WHERE id = ?').get(A) as { offset: number }).offset;
  const read = rowsOf(first, A).length;
  assert.ok(read > 0 && read < 60, String(read));
  const second = rebuiltKeeping(first, dbFile, threadsDir, [SECRET]);
  // Rewritten past where it got: the bytes up to there the same.
  const bytes = fs.readFileSync(t.file, 'utf8');
  fs.writeFileSync(t.file, bytes.slice(0, off) + bytes.slice(off).replaceAll('event', 'EVENT'));
  second.catchUp(A);
  assert.deepEqual(carriedFor(second, A), []);
  assert.equal(stateOf(second, A)!.again, 1);
  assert.ok(rowsOf(second, A).at(-1)!.raw.startsWith('EVENT'), 'from the file');
});

test("S1b: a rebuild begun again from scratch over an older runner's index carries each event afresh: no piece of a carry before left with it", () => {
  const { index, threadsDir, dbFile } = setup([SECRET]);
  new Thread(threadsDir, A).add(user(`k ${SECRET}`));
  index.catchUp(A);
  // A piece number from the carry before that this one doesn't have.
  index.db.prepare("INSERT INTO kept_text(id, seq, piece, count, kind, tool, ts, vm, note, bad, text) VALUES (?, 1, 3, 4, 'user', NULL, 0, 0, 0, 0, NULL)").run(A);
  index.db.prepare("UPDATE meta SET value = 'old' WHERE key = 'format'").run();
  index.close();
  const k = new KnownValues({ env: {}, folders: false });
  k.adopt([SECRET]);
  const after = openIndex(dbFile, threadsDir, k);
  assert.deepEqual(carriedFor(after, A), [1]);
  after.catchUp(A);
  const row = rowsOf(after, A)[0]!;
  assert.equal(kindOf(after, row.id), 'user');
  assert.equal(row.shown, 'k [REDACTED]');
});

test("S1b: a file's check is kept only for a thread with text kept, and one left with its text gone is still taken as its thread is read", () => {
  const { index, threadsDir, dbFile } = setup([SECRET]);
  new Thread(threadsDir, A).add(user(`k ${SECRET}`));
  new Thread(threadsDir, B).add(user('plain words'));
  index.catchUp(A);
  index.catchUp(B);
  // One left from a rebuild before, its thread's text gone since.
  index.db.prepare("INSERT INTO kept_file(id, off, mark) VALUES (?, 1, 'x')").run(B);
  const after = rebuiltForgetting(index, dbFile, threadsDir);
  const files = () => (after.db.prepare('SELECT id FROM kept_file ORDER BY id').all() as { id: string }[]).map((r) => r.id);
  assert.deepEqual(files(), [A], 'none for B');
  after.db.exec('DELETE FROM kept_text');
  after.close();
  const again = openIndex(dbFile, threadsDir, new KnownValues({ env: {}, folders: false }));
  again.catchUp(A);
  assert.deepEqual((again.db.prepare('SELECT id FROM kept_file').all() as { id: string }[]).map((r) => r.id), [], 'taken');
});

test('S1b: the hold for a value gone starts as a rebuilt index opens, not before its carry', () => {
  const clock = { t: T0 };
  const { index, threadsDir, known, dbFile } = setup();
  new Thread(threadsDir, A).add(user(`k ${SECRET}`));
  index.catchUp(A);
  learn(index, known, [SECRET, LATER]);
  index.db.prepare("UPDATE meta SET value = 'old' WHERE key = 'format'").run();
  index.close();
  const k = new KnownValues({ env: {}, folders: false });
  k.adopt([SECRET]);
  const x = new ArchiveIndex({ dbFile, threadsDir, scrub: (t) => redactSecrets(k.mask(t)).text, maskSpans: (t, b, a) => k.maskSpans(t, b, a), sliced: true, holdMs: 3 * 60_000, now: () => clock.t });
  // A carry slow enough to use up the hold.
  clock.t += 10 * 60_000;
  while (!x.openMore(60_000));
  x.noteValues([SECRET]);
  assert.equal(x.holdLeft(), 3 * 60_000);
});

test('S1b follow-up: a rebuild begun again over pieces a carry before left carries the event afresh across many slices, none of the old left', () => {
  const { index, threadsDir, dbFile, known } = setup([SECRET]);
  blobIn(threadsDir, `${SECRET} ${Array.from({ length: 300_000 }, (_, i) => `w${i}`).join(' ')} ${SECRET} end`);
  while (!index.catchUp(A).done);
  const pieces = rowsOf(index, A).filter((r) => r.seq === 2).length;
  assert.ok(pieces >= 2);
  index.db.prepare("INSERT INTO kept_text(id, seq, piece, count, kind, tool, ts, vm, note, bad, text) VALUES (?, 2, 40, 41, 'result', NULL, 0, 0, 0, 0, NULL)").run(A);
  index.db.prepare("UPDATE meta SET value = 'old' WHERE key = 'format'").run();
  index.close();
  const open = () => new ArchiveIndex({ dbFile, threadsDir, scrub: (t) => redactSecrets(known.mask(t)).text, maskSpans: (t, b, a) => known.maskSpans(t, b, a), sliced: true });
  let x = open();
  let starts = 0;
  for (; !x.openMore(0) && starts < 50; starts++) {
    x.close();
    x = open();
  }
  assert.ok(starts > pieces, 'a piece a slice');
  assert.deepEqual((x.db.prepare('SELECT piece FROM kept_text WHERE seq = 2 ORDER BY piece').all() as { piece: number }[]).map((r) => r.piece), Array.from({ length: pieces }, (_, i) => i));
  x.noteValues([SECRET]);
  while (!x.catchUp(A).done);
  const rows = rowsOf(x, A).filter((r) => r.seq === 2);
  assert.ok(rows.every((r) => !kindOf(x, r.id).startsWith('withheld')));
  x.close();
});

test('S1b: an event of many pieces is carried a piece at a time when its time runs out, going on where it got at the next start, kept as it would be all at once', () => {
  const { index, threadsDir, dbFile, known } = setup([SECRET]);
  // And an event after it, carried at a start of its own.
  blobIn(threadsDir, `${SECRET} ${Array.from({ length: 400_000 }, (_, i) => `w${i}`).join(' ')} ${SECRET} end`).add(user(`after ${SECRET}`));
  while (!index.catchUp(A).done);
  const got = rowsOf(index, A).filter((r) => r.seq === 2);
  const pieces = got.length;
  assert.ok(pieces >= 3, String(pieces));
  // A value learned since across the first cut: its carry reads each piece's neighbours, a piece carried at the next start too.
  known.adopt([`${got[0]!.raw.slice(-12)}${got[1]!.raw.slice(0, 12)}`]);
  index.db.prepare("UPDATE meta SET value = 'old' WHERE key = 'format'").run();
  index.close();
  const whole = `${dbFile}.whole`;
  fs.copyFileSync(dbFile, whole);
  const open = (file: string, sliced: boolean) => new ArchiveIndex({ dbFile: file, threadsDir, scrub: (t) => redactSecrets(known.mask(t)).text, maskSpans: (t, b, a) => known.maskSpans(t, b, a), sliced });
  const keptOf = (x: ArchiveIndex) => x.db.prepare('SELECT seq, piece, count, vm, note, bad, hex(text) AS t FROM kept_text ORDER BY seq, piece').all();
  // Each start: no time left after one piece.
  const counts: number[] = [];
  let x = open(dbFile, true);
  const each: number[] = [];
  for (let start = 0; !x.openMore(0) && start < 50; start++) {
    counts.push(carriedFor(x, A).filter((s) => s === 2).length);
    each.push(carriedFor(x, A).length);
    x.close();
    x = open(dbFile, true);
  }
  assert.ok(counts.includes(1) && counts.includes(2), JSON.stringify(counts));
  // A piece a start, the time looked at again once the part carried is done.
  const steps = [...new Set(each)];
  assert.deepEqual(steps, Array.from({ length: steps.length }, (_, i) => i + 1), JSON.stringify(each));
  const all = open(whole, false);
  assert.deepEqual(keptOf(x), keptOf(all));
  all.close();
  // And read again, all of it from what was kept.
  x.noteValues([SECRET]);
  while (!x.catchUp(A).done);
  assert.equal(rowsOf(x, A).filter((r) => r.seq === 2).length, pieces);
  const f = frozenOf(x, A);
  assert.ok(rowsOf(x, A).every((r, i) => (r.seq === 2 ? f[i] === 1 : true) && !r.raw.includes(SECRET)));
  x.close();
});

test("S1b: a note of ours in a kept event (the rest of a blob left out) is neither masked nor scrubbed, nor read as a neighbour, and has no words", () => {
  const filler = (n: number) => 'word '.repeat(Math.ceil(n / 5)).slice(0, n);
  // Rules that mask a run of x's: no cut through one is clean.
  const scrub = (t: string) => redactSecrets(t).text.replace(/x{8,}/g, '[REDACTED]');
  const { threadsDir, dbFile, index: first } = setup();
  first.close();
  const k0 = new KnownValues({ env: {}, folders: false });
  k0.adopt([SECRET]);
  const index = openIndex(dbFile, threadsDir, k0, { scrub });
  // A piece, then text with nowhere to cut: the rest left out, said in a note.
  blobIn(threadsDir, `${SECRET} ${filler(1024 * 1024)}\n${'x'.repeat(5 * 1024 * 1024)}`);
  while (!index.catchUp(A).done);
  const pieces = rowsOf(index, A).filter((r) => r.seq === 2);
  assert.ok(pieces.length >= 2 && /isn't in the thread index/.test(pieces.at(-1)!.raw), pieces.at(-1)!.raw.slice(0, 80));
  const note = pieces.at(-1)!.raw;
  index.db.prepare("UPDATE meta SET value = 'old' WHERE key = 'format'").run();
  index.close();
  // A value now that's words of the note: masked, the note would no longer be one.
  // And one from the end of the piece before into the note: never read across, the piece kept as it was.
  const before = pieces.at(-2)!.raw;
  const k = new KnownValues({ env: {}, folders: false });
  k.adopt([SECRET, 'without maybe splitting a secret', `${before.slice(-12)}${note.slice(0, 14)}`]);
  const after = openIndex(dbFile, threadsDir, k, { scrub });
  const kept = after.db.prepare('SELECT note, text FROM kept_text WHERE seq = 2 ORDER BY piece').all() as { note: number; text: Uint8Array }[];
  assert.equal(kept.at(-1)!.note, 1);
  assert.ok(new TextDecoder().decode(inflateRaw(kept.at(-2)!.text)).endsWith(before.slice(-12)), 'the note read as no neighbour');
  assert.equal(new TextDecoder().decode(inflateRaw(kept.at(-1)!.text)), note, 'kept as it was');
  while (!after.catchUp(A).done);
  const rows = rowsOf(after, A).filter((r) => r.seq === 2);
  assert.equal(rows.at(-1)!.raw, note, 'put in as it was');
  assert.equal(after.search({ query: 'splitting' }).threads.length, 0, 'no words');
  assert.deepEqual(after.search({ query: 'splitting' }).lost, [{ threadId: A, why: 'cut', n: 1 }], 'and said');
});

test("S1b: an event now withheld takes only its own kept text with it; the thread's other events keep theirs", () => {
  const { index, threadsDir, known, dbFile } = setup();
  // Withheld as it goes in again (as if the rules for what's withheld grew since it was kept).
  new Thread(threadsDir, A).add(call('c', 'Bash', { command: 'cat .env' }), user(`k ${SECRET}`), turnEnd);
  index.catchUp(A);
  learn(index, known, [SECRET]);
  index.chunk(A, 0, 3, CHUNK);
  const after = rebuiltForgetting(index, dbFile, threadsDir);
  after.db.prepare("INSERT INTO kept_text(id, seq, piece, count, kind, tool, ts, vm, note, bad, text) VALUES (?, 1, 0, 1, 'call', 'Bash', 0, 0, 0, 0, NULL)").run(A);
  after.catchUp(A);
  const rows = rowsOf(after, A);
  assert.ok(kindOf(after, rows[0]!.id).startsWith('withheld:'));
  assert.equal(rows[1]!.shown, 'k [REDACTED]');
});

test("S1b: a kept event whose kind, tool or time isn't the file's says the file isn't the one kept: nothing kept of the thread is used", () => {
  for (const what of ['kind', 'tool', 'ts'] as const) {
    const { index, threadsDir, known, dbFile } = setup();
    new Thread(threadsDir, A).add(user(`one ${SECRET}`), user(`two ${SECRET}`));
    index.catchUp(A);
    learn(index, known, [SECRET]);
    index.chunk(A, 0, 2, CHUNK);
    const after = rebuiltForgetting(index, dbFile, threadsDir);
    after.db.prepare(`UPDATE kept_text SET ${what === 'kind' ? "kind = 'agent'" : what === 'tool' ? "tool = 'Bash'" : 'ts = ts + 1'} WHERE seq = 1`).run();
    after.catchUp(A);
    assert.deepEqual(carriedFor(after, A), [], what);
    assert.deepEqual(rowsOf(after, A).map((r) => r.shown), [`one ${SECRET}`, `two ${SECRET}`], `${what}: not covered, as on main`);
  }
});

test("S1b: values that come while a rebuild is still carrying aren't noted till the index opens", async () => {
  const home = tmpDir();
  const marks = tmpDir();
  olderIndex(home, 3, false);
  const w = bareWorker(patchedWorker(rebuildWatch(marks)));
  try {
    w.post({ kind: 'values', values: [] });
    let a = await w.call<{ more?: boolean }>({ kind: 'init', dbFile: path.join(home, 'archive-search', 'index.db'), threadsDir: path.join(home, 'threads'), exclude: [], excludeMs: 0 });
    for (let i = 0; a?.more; i++) {
      w.post({ kind: 'values', values: [LATER] });
      a = await w.call<{ more?: boolean }>({ kind: 'initMore' });
      assert.ok(i < 10);
    }
    assert.ok(!fs.existsSync(path.join(marks, 'touched')), fs.existsSync(path.join(marks, 'touched')) ? fs.readFileSync(path.join(marks, 'touched'), 'utf8') : '');
  } finally {
    await w.close();
  }
});

const dseqOf = (home: string) => {
  const db = new DatabaseSync(path.join(home, 'archive-search', 'index.db'), { readOnly: true });
  try {
    return Number((db.prepare("SELECT value FROM meta WHERE key = 'dseq'").get() as { value: string }).value);
  } finally {
    db.close();
  }
};

for (const how of ['numbered in its own build', 'never numbered'] as const) {
  test(`S4b: a build's thread ${how}: ${how === 'numbered in its own build' ? 'nothing touched, so no build again for it' : 'left out, nothing touched by it across three builds'}`, async () => {
    const c = await twoUploaded();
    try {
      await idle(c);
      const api = (c.s as unknown as { deps: { text: { backend: () => ArchiveTextBackend } } }).deps.text.backend();
      const nums = api.nums!;
      const asked: string[] = [];
      api.nums = async (ids) => {
        asked.push(...ids);
        return (await nums(ids)).filter((x) => how === 'numbered in its own build' || x.threadId !== B);
      };
      const before = dseqOf(c.home);
      const r = await c.s.build();
      assert.ok('periods' in r && r.periods.length > 0, JSON.stringify(r));
      assert.deepEqual([...new Set(asked)].sort(), [A, B].sort(), 'both had none');
      assert.equal(dseqOf(c.home), before, 'nothing touched');
      // Nothing touched past the snapshot, build after build: once piece B
      // clears a period its build was of (dirt no newer than its dseq), it's
      // built once, B or no B (dirt isn't cleared yet, so each build here
      // takes it again).
      for (let i = 0; i < 2; i++) {
        const again = await c.s.build();
        assert.ok('periods' in again, JSON.stringify(again));
        assert.equal(dseqOf(c.home), before, `nothing touched by build ${i + 2}`);
      }
    } finally {
      await c.s.close();
    }
  });
}

test("S4b: a build whose nums call fails builds nothing and touches nothing: its period stays dirty, built by the next", async () => {
  const c = await twoUploaded();
  try {
    await idle(c);
    const api = (c.s as unknown as { deps: { text: { backend: () => ArchiveTextBackend } } }).deps.text.backend();
    const nums = api.nums!;
    api.nums = async () => {
      throw new Error('the nums call failed');
    };
    const before = dseqOf(c.home);
    await assert.rejects(c.s.build({ keep: c.keep }), /the nums call failed/);
    assert.equal(dseqOf(c.home), before);
    api.nums = nums;
    const r = await c.s.build({ keep: c.keep });
    assert.ok('periods' in r && r.periods.length > 0, JSON.stringify(r));
  } finally {
    await c.s.close();
  }
});
