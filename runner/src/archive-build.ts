// A build of index segments (docs/archive-search-plan.md, stage 3), in the
// index's worker (archive-worker.ts), a slice at a time: steps 1, 2, 4 and 5
// of the outline's "A build" (the hold, forgetGone and the snapshot are
// ArchiveIndex.buildSnapshot; the nums are the runner's, archive:nums).
//
// THE RULE. A finished segment holds only words of text that
//   (a) this runner scrubbed and uploaded itself: seqs from the thread's
//       first own seq (firstOwnSeq: past a move-in note) up to what this
//       index sent;
//   (b) Convex still holds as far as this runner knows when the build
//       ENDS: up to Convex's mark of it, in no hole of it;
//   (c) was checked against every value known, and the private set, as
//       the main thread knows them when the build ENDS;
//   (d) is of a thread with nothing pending anywhere when the build of its
//       period ENDS. The end CHECKS: it never reads a thread or applies a
//       cut. At the snapshot one with something pending (unsure, failed,
//       in the backfill, read for read_thread) is left out. Before the
//       end the main thread posts what it heard (a flush) and the worker
//       waits, up to about 10 s, till none of the snapshot's threads is
//       live or urgent (buildSettle: ordinary reading does the work). Then
//       the main thread sweeps for private threads, gets its values fresh,
//       and with no wait between, sends them, `unsure` (dirty, held, or
//       taken by a flush under way) and every thread's cuts, as buildEnd.
//       The worker, reading no file and writing nothing, takes a snapshot
//       thread as clean only if: it's listed, not unsure, in no queue
//       (live, failed, backfill, urgent), read with the listed cuts, read
//       whole, owing Convex no redo or again, and its file is as read
//       (size, inode, mtime: an event, a withhold or move-in note among
//       them, is in the file before the runner says so). Any not clean
//       aborts the period, named, and its next try leaves it out (such a
//       try isn't one of the three; eight at most); if all are, finish
//       checks buildMark. An event written after the post is in the
//       segment until the period's next build, as it would be in an
//       upload; its period is dirty again. Pending never makes a build throw.
// Anything else is left out or aborts the build (which is then run again,
// ArchiveSearch.build); leaving text out is always allowed, as the next
// build and the show step cover it. One mechanism holds it across the
// build: ArchiveIndex.buildMark(), the values' epochs, the private set and
// a count of every removal (a row deleted, Convex holding less), taken at
// the snapshot and compared at the start of every slice and once more at
// the end (finish), after the main thread has sent its values and swept
// for private threads (ArchiveSearch.build). Text added meanwhile is not a
// removal: the build is then an older view, still true, and its days stay
// dirty. Piece B's upload relies on that last check: nothing of a build
// goes anywhere before finish() has passed.
//
// Each period's segment is written into temporary files under the index's
// folder (`build/`, the folder 0700, each file 0600), removed when the
// build ends, however it ends, and at the worker's start. Steps 3, 6 and 7
// (Convex's live segments, the upload, putSegments and recording the
// periods clean) are piece B's: until then a finished build is thrown away
// (or moved to --keep) and its days stay dirty. Only `tb archive build` and
// tests start one: nothing schedules a build whose result goes nowhere.
import fs from 'node:fs';
import path from 'node:path';
import { isLeftOutNote, newEvent, pieceFate, sentZ, type ArchiveIndex, type BuildSnapshot, type EventFates, type Hole } from './archive-index.ts';
import { MAX_BLOCK, MAX_EVENT } from './archive-limits.ts';
import { periodSpan, type Period } from './archive-periods.ts';
import { keepFolder } from './archive-keep.ts';
import { PART_BYTES } from './archive-segment.ts';
import { SegmentWriter, type SegmentStats } from './archive-segment-build.ts';
import { SCRUB_RULES_VERSION } from './redaction.ts';
import { applySpans, unionSpans } from './secret-values.ts';

// Rows read at a time, and bytes of a segment written at a time.
const ROWS = 256;
const WRITE_BYTES = 1 << 20;

// `empty`: no words in the period to build from: no segment written.
export type PeriodBuilt = SegmentStats & { t0: number; t1: number | null; threads: number; noNum: number; masked: number; stamped: number; parts: number; ms: number; empty?: true };
type Out = { part: number; fd: number; inPart: number; buf: Uint8Array; used: number; g: Generator<void, { stats: SegmentStats }> };
// A build's result: of one period from the worker (buildEnd, with the most
// the worker's heap and buffers held, `heapPeak`), or of every period from
// archive-search.ts build(), with those it gave up on after BUILD_TRIES
// (`gaveUp`) and its totals.
type BuildTotal = { built: number; empty: number; retried: number; aborted: number; ms: number; heapPeak: number };
// `stale`: past a UTC midnight or a month end, no longer one of plan(now)'s
// periods (stillPlanned), so not built and not tried again.
export type GaveUp = { t0: number; t1: number | null; why: string; stale?: true };
export type BuildResult = { buildSeq: number; periods: PeriodBuilt[]; kept?: string; heapPeak?: number; gaveUp?: GaveUp[]; total?: BuildTotal } | { aborted: string; leaveOut?: string[] } | { failed: string };
// What step() says: more to do (undefined), every period written and the
// final check still to come (finish), or how it ended.
export type BuildStep = undefined | { ready: true } | { aborted: string } | { failed: string };

const CHANGED = 'the secret values, the private threads or what Convex holds changed during the build';

/** The build's folder: removed at the worker's start, and when a build ends. */
export function buildDir(dbFile: string): string {
  return path.join(path.dirname(dbFile), 'build');
}

export class SegmentBuild {
  private index: ArchiveIndex;
  private snap: BuildSnapshot;
  private dir: string;
  private runnerId: string;
  private period = 0;
  private thread = 0;
  private after = -1;
  private writer?: SegmentWriter;
  private periodAt = 0;
  private stats = { masked: 0, stamped: 0, noNum: 0 };
  private done: PeriodBuilt[] = [];
  // The rows next of the thread being built, last first: which, never
  // their text, read only as each is built (rowText). Kept across slices
  // only because a slice that starts after any removal aborts.
  private rows: { id: number; ts: number; text: number; ze: number }[] = [];
  // The period's segment being written out, and a row's words being read.
  private out?: Out;
  private adding?: Generator<void, void>;
  private over = false;
  // The event being read's fates so far (pieceFate), and which it is (row id of its piece 0).
  private ev: EventFates = newEvent();
  private evAt = -1;

  // What chunk is given (archive-limits.ts; a test gives both the same smaller ones).
  private limits: { maxBlock: number; maxEvent: number };

  constructor(index: ArchiveIndex, snap: BuildSnapshot, o: { dir: string; runnerId: string; limits?: { maxBlock: number; maxEvent: number } }) {
    this.index = index;
    this.limits = o.limits ?? { maxBlock: MAX_BLOCK, maxEvent: MAX_EVENT };
    this.snap = snap;
    this.dir = o.dir;
    this.runnerId = o.runnerId;
    fs.rmSync(this.dir, { recursive: true, force: true });
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    // Each period's threads in num order (a segment keys them so); one with no num yet is left out, and said.
    for (const p of snap.periods) p.threads.sort((a, b) => (a.num ?? Infinity) - (b.num ?? Infinity));
  }

  /**
   * About `maxMs` of work. Each piece of work is a row read and masked,
   * 64K characters of its words (SegmentWriter.adding), or a small piece
   * of writing a period's segment out (finishing), so a slice runs over by
   * at most one; at least one a slice, however short (tests give 0).
   */
  step(maxMs: number): BuildStep {
    if (this.over) return { failed: 'the build has ended' };
    const started = Date.now();
    try {
      // The rule's one check: anything changed since the snapshot that could make what's built untrue.
      if (this.index.buildMark() !== this.snap.mark) return this.end({ aborted: CHANGED });
      const clean: number[] = [];
      try {
        do {
          const p = this.snap.periods[this.period];
          if (!p) return { ready: true };
          // A big row's words, a stretch a piece of work.
          if (this.adding) {
            if (this.adding.next().done) this.adding = undefined;
            continue;
          }
          if (this.out) {
            const n = this.out.g.next();
            if (n.done) this.periodDone(n.value.stats);
            continue;
          }
          if (!this.writer) {
            this.writer = new SegmentWriter({ runnerId: this.runnerId, rules: SCRUB_RULES_VERSION, t0: p.t0, t1: p.t1, builtRev: 0, buildSeq: this.snap.buildSeq });
            this.periodAt = Date.now();
            this.stats = { masked: 0, stamped: 0, noNum: 0 };
          }
          const t = p.threads[this.thread];
          if (!t) {
            if (this.writer.documents) this.startOut(p);
            else this.periodEmpty(p);
            continue;
          }
          if (t.num === undefined) {
            this.stats.noNum++;
            this.thread++;
            continue;
          }
          if (this.after < 0) this.writer.thread(t.num);
          if (!this.rows.length) {
            this.rows = this.index.periodRows(t.n, p, this.after, ROWS).reverse();
            if (!this.rows.length) {
              this.thread++;
              this.after = -1;
              continue;
            }
          }
          const r = this.rows.pop()!;
          this.after = r.id;
          const seq = Math.floor((r.id % 2 ** 32) / 256);
          // (a) and (b): this runner's own text, that Convex holds.
          if (seq < t.from || seq > t.through || inHole(t.holes, seq) || !r.text) continue;
          // A new event: its fates from the start (an event's pieces are
          // consecutive rows, all in one period, as they share its time).
          const at = r.id - (r.id % 256);
          if (at !== this.evAt) {
            this.ev = newEvent();
            this.evAt = at;
          }
          // The rest of an event cut short: not sent, not read.
          if (this.ev.cut) continue;
          const row = this.index.rowText(r.id);
          if (!row) continue;
          // (5): only what goes up whole. A note of ours counts towards its
          // event's size as chunk sends it (it holds no value: as stored),
          // but has no words.
          if (isLeftOutNote(row.raw)) {
            pieceFate(this.ev, row.z.length, row.raw.length, this.limits.maxBlock, this.limits.maxEvent);
            continue;
          }
          // (c): known clean of every value known, or masked now and stamped
          // clean if no value known now is in it. Its spans kept (S1, a
          // value masked as it went up and forgotten since) apply either way:
          // clean says only that none known now is in it.
          let spans = row.kept;
          if (r.ze < this.snap.newestKnown) {
            const now = row.now();
            this.stats.masked++;
            if (!now.length) clean.push(r.id);
            else spans = unionSpans(spans, now);
          }
          const text = applySpans(row.raw, spans);
          // Decided as chunk decides it, on the text as sent (pieceFate).
          if (pieceFate(this.ev, sentZ(text, row.raw, row.z).length, text.length, this.limits.maxBlock, this.limits.maxEvent).fate !== 'whole') continue;
          this.adding = this.writer.adding(seq, r.id % 256, r.ts, text);
        } while (Date.now() - started < maxMs);
      } finally {
        // Values unchanged since the snapshot (checked as the slice began;
        // nothing changes them within one): known clean of buildGen's.
        this.index.noteClean(clean, this.snap.buildGen);
        this.stats.stamped += clean.length;
      }
      return undefined;
    } catch (e) {
      return this.end({ failed: e instanceof Error ? e.message : String(e) });
    }
  }

  /**
   * The end of a build whose every period is written (step said ready),
   * called once the main thread has sent the values it knows now and
   * swept for threads made private (ArchiveSearch.build): the rule's last
   * check, then the result, its files moved to `keep` if asked. Piece B
   * uploads only after this has passed.
   */
  finish(keep?: string): BuildResult {
    if (this.over || this.snap.periods[this.period]) return this.end({ failed: 'the build is not ready to end' });
    if (this.index.buildMark() !== this.snap.mark) return this.end({ aborted: CHANGED });
    const r: BuildResult = { buildSeq: this.snap.buildSeq, periods: this.done };
    if (!keep) return this.end(r);
    const moved = moveAll(this.dir, keep);
    return this.end(moved === true ? { ...r, kept: keep } : { failed: `the segments couldn't be moved to ${keep} (${moved}); none of this period's were kept` });
  }

  // A period's segment out into its parts, PART_BYTES each but the last, a
  // piece at a time (step).
  private startOut(p: Period): void {
    const out: Out = { part: -1, fd: -1, inPart: PART_BYTES, buf: new Uint8Array(WRITE_BYTES), used: 0, g: undefined! };
    out.g = this.writer!.finishing((bytes) => {
      for (let at = 0; at < bytes.length; ) {
        if (out.inPart >= PART_BYTES) {
          this.closeOut();
          out.fd = fs.openSync(path.join(this.dir, `${p.t0}.${++out.part}`), 'wx', 0o600);
          out.inPart = 0;
        }
        const n = Math.min(bytes.length - at, PART_BYTES - out.inPart, WRITE_BYTES - out.used);
        out.buf.set(bytes.subarray(at, at + n), out.used);
        out.used += n;
        at += n;
        out.inPart += n;
        if (out.used === WRITE_BYTES || out.inPart >= PART_BYTES) this.flushOut();
      }
    });
    this.out = out;
  }

  // Written a megabyte at a time: the postings come a group (a few hundred bytes) at a time.
  private flushOut(): void {
    const out = this.out!;
    if (out.used) fs.writeSync(out.fd, out.buf, 0, out.used);
    out.used = 0;
  }

  private periodDone(stats: SegmentStats): void {
    const p = this.snap.periods[this.period]!;
    const out = this.out!;
    this.closeOut();
    this.done.push({ ...stats, t0: p.t0, t1: p.t1, threads: p.threads.length, ...this.stats, parts: out.part + 1, ms: Date.now() - this.periodAt });
    this.out = undefined;
    this.next();
  }

  // Nothing to build from (no thread, or none with words this runner may index): no segment.
  private periodEmpty(p: BuildSnapshot['periods'][number]): void {
    this.done.push({ docs: 0, tokens: 0, terms: 0, slots: 0, packings: 0, dictFill: 0, bytes: 0, postingsBytes: 0, t0: p.t0, t1: p.t1, threads: p.threads.length, ...this.stats, parts: 0, ms: Date.now() - this.periodAt, empty: true });
    this.next();
  }

  private next(): void {
    this.period++;
    this.thread = 0;
    this.after = -1;
    this.rows = [];
    this.writer = undefined;
  }

  private closeOut(): void {
    if (!this.out || this.out.fd < 0) return;
    this.flushOut();
    fs.closeSync(this.out.fd);
    this.out.fd = -1;
  }

  // However it ends, its files go (piece B uploads them first, finish() moves them to --keep).
  private end<R extends BuildResult>(r: R): R {
    this.over = true;
    try {
      this.closeOut();
    } catch {
      // Going anyway.
    }
    this.snap.periods = [];
    this.rows = [];
    fs.rmSync(this.dir, { recursive: true, force: true });
    return r;
  }

  /** Stopped from outside (the index closing, the caller gone): its files go. */
  stop(): void {
    this.end({ aborted: 'stopped' });
  }
}

// Every hole, mixed ones too: a mixed range (two holes joined past 100,
// convex/archiveFiles.ts) may hold stored text, but also plain gaps whose
// text Convex doesn't hold, and which are which isn't known here. So what
// Convex holds inside one isn't findable through segments; only a thread
// with over 100 holes has one.
function inHole(holes: Hole[], seq: number): boolean {
  return holes.some((h) => h.from <= seq && seq <= h.to);
}

// Each file of `from` into `to` (looked at by keepFolder before the build
// started, and again now), renamed, or across volumes written to a new
// file made 0600 from the start and the old one removed. True, or what went
// wrong, with every file already moved taken out again so no part of a set
// is left.
function moveAll(from: string, to: string): true | string {
  const moved: string[] = [];
  try {
    keepFolder(to);
    for (const f of fs.readdirSync(from)) {
      const src = path.join(from, f);
      const dest = path.join(to, f);
      if (fs.existsSync(dest)) throw new Error(`${f} is there already`);
      try {
        fs.renameSync(src, dest);
        moved.push(dest);
        fs.chmodSync(dest, 0o600);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EXDEV') throw e;
        const fd = fs.openSync(dest, 'wx', 0o600);
        moved.push(dest);
        try {
          const bytes = fs.readFileSync(src);
          for (let at = 0; at < bytes.length; ) at += fs.writeSync(fd, bytes, at);
        } finally {
          fs.closeSync(fd);
        }
        fs.rmSync(src);
      }
    }
    return true;
  } catch (e) {
    for (const f of moved) fs.rmSync(f, { force: true });
    return e instanceof Error ? e.message : String(e);
  }
}

/** `tb archive build`'s lines: per period its sizes and timings, never its text. */
export function formatBuild(r: BuildResult): string {
  if ('aborted' in r) return `archive build: stopped, ${r.aborted} (tried again as often as it may; try again)`;
  if ('failed' in r) return `archive build: failed, ${r.failed}`;
  const mib = (n: number) => `${(n / 1024 ** 2).toFixed(2)} MiB`;
  const spanOf = periodSpan;
  const lines = [`archive build ${r.buildSeq}: ${r.periods.length} period${r.periods.length === 1 ? '' : 's'}, nothing uploaded (piece B)${r.kept ? `, files kept in ${r.kept}` : ''}`];
  for (const p of r.periods) {
    const span = spanOf(p);
    if (p.empty) {
      lines.push(`  ${span}: empty (${p.threads} threads${p.noNum ? `, ${p.noNum} with no number yet` : ''}, no words to index), no segment`);
      continue;
    }
    lines.push(
      `  ${span}: ${p.threads} threads${p.noNum ? ` (${p.noNum} with no number yet, left out)` : ''}, ${p.docs} rows, ${p.tokens} tokens, ${p.terms} terms`,
      `    ${mib(p.bytes)} in ${p.parts} part${p.parts === 1 ? '' : 's'} (postings ${mib(p.postingsBytes)}), dictionary ${p.slots} slots ${Math.round(p.dictFill * 100)}% full, packed ${p.packings}x`,
      `    ${p.masked} rows masked (${p.stamped} found clean), ${p.ms} ms`,
    );
  }
  for (const g of r.gaveUp ?? []) lines.push(`  ${spanOf(g)}: not built, ${g.why}${g.stale ? '' : ' (changed under it three times, or tried eight; the next build tries again)'}`);
  if (r.gaveUp?.some((g) => g.stale)) lines.push('  periods changed while it ran (a UTC midnight or a month end): run it again for them');
  if (r.kept) lines.push("  the kept files are as the build ended: anything withheld since isn't taken out of them");
  const t = r.total;
  // The worker shares the runner's process, so its own RSS can't be read: its heap and buffers are.
  if (t) lines.push(`total: ${t.built} built, ${t.empty} empty, ${t.aborted} not built, ${t.retried} built again, ${(t.ms / 1000).toFixed(1)} s, the index worker's heap and buffers at most ${mib(t.heapPeak)}`);
  return lines.join('\n');
}

/**
 * `tb archive build`'s exit code: 1 when it failed, or built nothing and
 * gave up on a period after its tries. Periods only skipped as stale (laid
 * out before a midnight or a month end) aren't a failure: 0, and
 * formatBuild says to run it again.
 */
export function buildExit(r: BuildResult): 0 | 1 {
  if (!('periods' in r)) return 1;
  return r.gaveUp?.some((g) => !g.stale) && r.periods.every((p) => p.empty) ? 1 : 0;
}

