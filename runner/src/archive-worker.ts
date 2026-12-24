// The thread index's worker threads (archive-search.ts has the runner's side
// and says why). node:sqlite is synchronous, so building the index and
// answering searches happen here, never on the runner's main thread, and in
// two workers: one that writes (role "index") and one that only reads and
// answers (role "query"), so a slow search never holds up indexing and a
// long catch-up never holds up a search.
//
// The index worker's queues, in order: a thread read_thread is waiting on,
// threads with new events (from the live stream), threads whose indexing
// failed and are due to be tried again, then the look for values the
// archive's text in Convex wasn't masked with, then the first read of
// everything else, newest first (those two get at least one slice in
// SCAN_SHARE while threads are live). Each turn indexes one thread for at most SLICE_MS and
// then lets messages in. The catch-up sleeps as long as it worked after each
// slice, so it takes at most half a core and leaves the machine to what
// Mike's doing.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import { ArchiveIndex, maskedEpoch, type BuildSnapshot, type Cut, type SpansCursor } from './archive-index.ts';
import { Looks } from './archive-looks.ts';
import { KnownValues, SecretCheckError, type Span } from './secret-values.ts';
import { redactSecrets, SCRUB_RULES_VERSION } from './redaction.ts';
import { packFiles } from './archive-format.ts';
import { buildDir, SegmentBuild, type BuildResult, type BuildStep } from './archive-build.ts';
import { periodOf, samePeriod, stillPlanned, type Period } from './archive-periods.ts';
import { lastPut, nextDue, SHARED, waits, type Last, type PeriodState } from './archive-schedule.ts';
import { inPeriod, type LiveSegment } from './archive-put.ts';
import { progressOf } from './archive-progress.ts';
import type { ArchiveReply, ArchiveRequest, BuildDue, IndexState, Pieces } from './archive-search.ts';
import { failWords, maskFailWords } from './archive-fail-words.ts';

const SLICE_MS = 50;
// How long one look at the index may read rows for its proof (archive-proof.ts).
const PROOF_MS = 200;
const PROOF_LOOK_MS = 1000;
// A thread that failed is tried again after this, doubling each time, up to an hour.
const RETRY_MS = 30_000;
const RETRY_MAX_MS = 3600_000;

const role: 'index' | 'query' = (workerData as { role?: 'index' | 'query' } | undefined)?.role ?? 'index';
let index: ArchiveIndex | undefined;
let known: KnownValues | undefined;
// Each thread's newest cuts (rewinds and withheldSeqs), as the last message
// that carried them said (update, threads, catchUp: the runner reads a
// thread's record just as it posts, so a later message is never older).
// Every read takes them from here, whichever queue it's in.
const cutsById = new Map<string, Cut[]>();
const live = new Set<string>();
// Those not read whole yet since the index was made: its first time, or built again.
let backfill: string[] = [];
// The first list of threads is in: before it, an empty backfill says nothing.
let listed = false;
const failed = new Map<string, { tries: number; due: number; error: string }>();
// `brief`: for a search, which waits for it only till then, so it's not begun after.
const urgent: { id: number; threadId: string; until: number; brief: boolean }[] = [];
let wake: (() => void) | undefined;
let statusDue = false;
// The looks through what the archive may hold in Convex for values it
// wasn't masked with (archive-looks.ts): where each is in its thread, and
// the values it looks for there, fixed as that thread's look began.
// A look that leaves its thread owing the pass (a find, or stopped short
// of `sent`) asks for the pass at once, not at its next ask.
const looks = new Looks({
  next: () => index!.scanNext(),
  step: (found, cursor, maxMs) => {
    const c = index!.scanStep(found, cursor, maxMs);
    if (c.found) spansAt = 0;
    return c;
  },
  found: scanFor,
});
// Of the slices while live threads are being indexed, the look, a build, or the backfill, gets at least one in this many.
const SCAN_SHARE = 4;
let liveTurns = 0;
// Each value known now and the epoch it was learned in (ArchiveIndex.noteValues).
let epochs = new Map<string, number>();
// The newest epoch of a value the scrub masked since the index last asked (maskedBy).
let maskedSince = 0;
// A build of index segments (archive-build.ts), one period at a time
// (archive-search.ts build()) from its snapshot (buildStart) to its end:
// its slices once the runner has its nums (buildRun, then buildMore, each
// answered when it's written, when it ended, or after RUN_CALL_MS with
// `going`, so a call's time limit only ever ends a worker that has
// stopped getting on), then, `ready`, the last check (buildEnd: finish if
// buildMark is unchanged; archive-build.ts, guard 3). buildCancel, or the
// index opening again, ends one. `stopped`: how it ended between two calls,
// for the next. `heapPeak`: the most this worker's heap and buffers held
// over its slices.
let snapshot: BuildSnapshot | undefined;
// What Convex was last known to hold live (none: not heard since the index
// opened, or since something that may have changed it: a put with no answer, a list cut short).
let lastLive: readonly LiveSegment[] | undefined;
// The newest drop of something Convex may have, by what it last held (-1: none): only that hurries the wait every period shares.
const newestDrop = (periods: readonly PeriodState[]): number => Math.max(-1, ...periods.map((p) => (p.dirt?.drop && (p.held || !lastLive) ? p.dirt.drop.seq : -1)));
// The period last begun (buildNote), and what was kept of one starting with it, to put back if it's cut smaller (buildPieces).
let before: { p: Period; was: ReturnType<ArchiveIndex['tryAt']> } | undefined;
// The last build that ended finished (buildEnd), until buildDone or another
// build: the periods it built and its snapshot's `dseq`, so that only that
// build, and only once Convex took its segments, clears its dirt (guard 7).
let finished: { buildSeq: number; dseq: number; at: number; last?: number; periods: (Period & { bytes: number })[] } | undefined;
let building: { build: SegmentBuild; dseq: number; at: number; last?: number; id?: number; since: number; answerMs: number; sliceMs: number; ready?: boolean; stopped?: BuildStep } | undefined;
const RUN_CALL_MS = 20_000;
let heapPeak = 0;
function noteHeap(): void {
  const m = process.memoryUsage();
  heapPeak = Math.max(heapPeak, m.heapTotal + m.external);
}

// The values of each epoch and before, as a matcher of their own (maskedEpoch).
const upTo = new Map<number, KnownValues>();
function masksUpTo(epoch: number): (text: string) => string {
  let m = upTo.get(epoch);
  if (!m) {
    m = new KnownValues({ env: {}, folders: false });
    m.adopt([...epochs].filter(([, e]) => e <= epoch).map(([v]) => v));
    upTo.set(epoch, m);
  }
  const matcher = m;
  return (text) => matcher.mask(text);
}

// The pass that keeps the spans of rows from before S1 (ArchiveIndex.spansNext),
// a slice at a time, last of all: only when there's nothing else to do
// (no urgent, live or backfill thread, look, or build, till it's ended),
// so it never holds any of them up. Nothing of it is remembered but each thread's `spn`:
// stopped half way, a thread begins again next time. With none owing, asked
// again every `spansAskMs` (a thread read since, or sent by a runner from
// before S1, may owe it). A thread whose pass fails is passed over for a
// while, longer each time, said once for each new error, so it holds up no
// other; the index opening again starts that afresh.
let spans: SpansCursor | undefined;
let spansAt = 0;
let spansDone = { threads: 0, rows: 0 };
const spansFailed = new Map<number, { until: number; wait: number; said: string }>();
// A thread whose pass ends with it owed again (a find while it ran, which
// only new values make), and how many times in a row: at SPANS_AGAIN it's
// passed over as a failed one is, so nothing can spin the worker on one thread.
// `rows`: what its passes in a row wrote, counted only with the thread.
let spansLast = { n: -1, times: 0, rows: 0 };
const SPANS_AGAIN = 3;
let spansAskMs = 60_000;
const SPANS_RETRY_MS = 10 * 60_000;
const SPANS_RETRY_MAX_MS = 6 * 60 * 60_000;
function spansDue(): boolean {
  if (spans) return true;
  const now = Date.now();
  if (now < spansAt) return false;
  spans = index!.spansNext(new Set([...spansFailed].filter(([, f]) => f.until > now).map(([n]) => n)));
  if (!spans) {
    spansAt = now + spansAskMs;
    if (spansDone.threads) {
      post({ log: `kept where values were masked in ${spansDone.rows} rows of ${spansDone.threads} threads indexed or sent before that was kept` });
      spansDone = { threads: 0, rows: 0 };
    }
  }
  return spans !== undefined;
}
function spansSlice(): void {
  const c = spans!;
  try {
    spans = index!.spansStep(c, SLICE_MS);
    if (!spans.done) return;
    if (!spans.stopped) {
      // A thread counted once, its rows with it, when its pass ends with it owed nothing more.
      const rows = (spansLast.n === c.n ? spansLast.rows : 0) + (spans.wrote ?? 0);
      if (!spans.again) spansDone = { threads: spansDone.threads + 1, rows: spansDone.rows + rows };
      spansLast = !spans.again ? { n: -1, times: 0, rows: 0 } : { n: c.n, times: spansLast.n === c.n ? spansLast.times + 1 : 1, rows };
      if (spansLast.times >= SPANS_AGAIN) throw new Error(`a thread still owed after ${SPANS_AGAIN} passes in a row`);
      spansFailed.delete(c.n);
    }
  } catch (e) {
    // Passed over: its count starts again, so one more pass after the wait isn't a pass-over at once.
    if (spansLast.n === c.n) spansLast = { n: -1, times: 0, rows: 0 };
    const said = failWords(e, pathsOf(c.id));
    const f = spansFailed.get(c.n);
    const wait = Math.min(f ? f.wait * 2 : SPANS_RETRY_MS, SPANS_RETRY_MAX_MS);
    spansFailed.set(c.n, { until: Date.now() + wait, wait, said });
    if (f?.said !== said) post({ log: `keeping where values were masked in a thread failed, passed over for now: ${said}` });
  }
  spans = undefined;
}

// The values now, to the index: a new one is given an epoch, which every
// thread the archive holds text of is behind, so it's looked at for it.
function noteValues(values: string[]): void {
  if (role !== 'index' || !index?.open) return;
  index.noteValues(values);
  epochs = new Map(values.map((v) => [v, index!.epochOf(v) ?? index!.valuesEpoch()]));
  upTo.clear();
  looks.changed();
  statusDue = true;
}

// The values a thread's look looks for: those known now newer than its `cov`.
function scanFor(cov: number): (text: string, before: string, after: string) => boolean {
  const matcher = new KnownValues({ env: {}, folders: false });
  matcher.adopt([...epochs].filter(([, e]) => e > cov).map(([v]) => v));
  return (text, before, after) => matcher.maskBetween(text, before, after) !== text;
}

function post(m: ArchiveReply): void {
  parentPort!.postMessage(m);
}

// Whatever fails in masking (the known values, the shape rules) throws
// words of its own, never an error's message, which can quote a value (S1d).
function scrub(text: string): string {
  if (!known) throw new Error('no secret values yet');
  try {
    const masked = known.mask(text);
    if (masked !== text) maskedSince = Math.max(maskedSince, maskedEpoch(text, masked, epochs, index!.valuesEpoch(), masksUpTo));
    return redactSecrets(masked).text;
  } catch {
    throw new SecretCheckError();
  }
}

function maskedBy(): number {
  const e = maskedSince;
  maskedSince = 0;
  return e;
}

function maskSpans(text: string, before: string, after: string): Span[] {
  if (!known) throw new Error('no secret values yet');
  try {
    return known.maskSpans(text, before, after);
  } catch {
    throw new SecretCheckError();
  }
}

function pending(): number {
  const ids = new Set(live);
  for (const b of backfill) ids.add(b);
  for (const id of failed.keys()) ids.add(id);
  return ids.size;
}

function stats() {
  return { pending: pending(), failed: failed.size, failing: [...failed.keys()], ...index!.stats() };
}

function fail(id: string, e: unknown): void {
  const was = failed.get(id);
  const tries = (was?.tries ?? 0) + 1;
  const error = e instanceof Error ? e.message : String(e);
  // Said the same for every thread failing the same way (an open's
  // message names its file): its errno (SQLite's own words for a
  // node:sqlite error), or the message without paths (failWords).
  const said = failWords(e, pathsOf(id));
  failed.set(id, { tries, due: Date.now() + Math.min(RETRY_MAX_MS, RETRY_MS * 2 ** (tries - 1)), error });
  // Tried with its newest cuts (a read_thread's catchUp, or its backoff
  // ending, while it was held): a cut from the hold is owed no other try.
  heldCuts.delete(id);
  live.delete(id);
  backfill = backfill.filter((b) => b !== id);
  // A parked look on it waits no more: it's looked at again once it's read whole.
  looks.stop(id);
  // The same words each try, so the log's and Sentry's like-message limits hold; the count goes alongside.
  post({ log: `indexing a thread failed: ${said}`, threadId: id, tries, error });
  statusDue = true;
}

// A thread's newest cuts. A failed one whose cuts change is due now (`due`,
// unless it's held), so a cut isn't left out for the backoff: its tries
// stay, and so does the longer wait after its next failure; the same cuts
// again change nothing, so a thread failing for good can't be made to spin.
// One whose cuts changed while it was held is due as soon as it isn't
// (`heldCuts`), though the cuts it's then sent are the same as last time.
const heldCuts = new Set<string>();
function setCuts(id: string, cuts: Cut[], due: boolean): void {
  const was = cutsById.get(id);
  cutsById.set(id, cuts);
  const changed = !was || JSON.stringify(was) !== JSON.stringify(cuts);
  if (changed) unapplied.add(id);
  const f = failed.get(id);
  if (!f) return;
  if (!due) {
    if (changed) heldCuts.add(id);
    return;
  }
  if (heldCuts.delete(id) || changed) f.due = 0;
}

const NO_CUTS: Cut[] = [];
function cutsOf(id: string): Cut[] {
  return cutsById.get(id) ?? NO_CUTS;
}

// Threads whose cuts are other than when they were last applied to the rows they have.
const unapplied = new Set<string>();
// Those of them whose last try failed, by the cuts whose hours are marked as
// dropped (cutsWait): once for each, or what's built without them is built again and again.
const cutFailed = new Map<string, string>();
// Those the build under way leaves out whole (buildStart); of them, those whose cuts couldn't be applied.
let leftOut: ReadonlySet<string> = new Set();
let uncut: readonly string[] = [];

// Every cut sent here is out of the rows before a build takes any, and
// again before it ends, and at each listing, as no build may be due:
// whatever its thread waits for. Answers those it couldn't be done for. One
// is let go of only once a build may take it again, noted as such.
function applyWaiting(): string[] {
  const not: string[] = [];
  const done: string[] = [];
  for (const id of unapplied) {
    try {
      index!.applyCuts(id, cutsOf(id));
      done.push(id);
      cutFailed.delete(id);
    } catch (e) {
      not.push(id);
      const cuts = JSON.stringify(cutsOf(id));
      const marked = cutFailed.get(id);
      cutFailed.set(id, marked ?? '');
      try {
        if (marked !== cuts) index!.cutsWait(id, cutsOf(id));
        cutFailed.set(id, cuts);
      } catch {
        // As the cut itself: marked at the next try.
      }
      post({ log: `taking what was cut out of a thread failed (tried again within 10 minutes): ${failWords(e, pathsOf(id))}`, threadId: id });
    }
  }
  // One a build left out as they couldn't be is built again.
  if (ended('cut', done)) for (const id of done) unapplied.delete(id);
  return not;
}

// A read of a thread to its end, with `cuts`: done with only if those are
// still its newest and nothing's come since (needs); otherwise it stays
// queued (live, if it's in no queue), so the newer cuts are read too. A
// read that's done and still needs more means the file changed since it
// read it (catchUp throws for a file it can't open, unless it's gone).
function readTo(id: string, cuts: Cut[]): void {
  if (cutsOf(id) === cuts && !index!.needs(id, cuts)) {
    // Its cuts are in with it.
    cutFailed.delete(id);
    if (unapplied.has(id) && ended('cut', [id])) unapplied.delete(id);
    return indexed(id);
  }
  if (!live.has(id) && !failed.has(id) && !backfill.includes(id)) live.add(id);
}

function indexed(id: string): void {
  failed.delete(id);
  heldCuts.delete(id);
  live.delete(id);
  backfill = backfill.filter((b) => b !== id);
  statusDue = true;
  // All of it in: one the look passed over (not all in yet) may be due
  // now, and its own look, parked, goes on first.
  looks.changed(id);
}

// Gone from the index (dropped, excluded, no longer this runner's): nothing of it stays queued.
function forget(id: string): void {
  cutsById.delete(id);
  unapplied.delete(id);
  cutFailed.delete(id);
  heldCuts.delete(id);
  live.delete(id);
  failed.delete(id);
  backfill = backfill.filter((b) => b !== id);
}

function open(req: Extract<ArchiveRequest, { kind: 'init' }>): void {
  // First, so no look of the old database survives a new one that fails to open.
  looks.reset();
  spans = undefined;
  spansAt = 0;
  spansDone = { threads: 0, rows: 0 };
  spansLast = { n: -1, times: 0, rows: 0 };
  spansFailed.clear();
  stopBuild('the index opened again');
  lastLive = undefined;
  for (const id of cutsById.keys()) unapplied.add(id);
  index?.close();
  index = undefined;
  // A build's files left by a runner that stopped mid-build: never kept.
  if (role === 'index') fs.rmSync(buildDir(req.dbFile), { recursive: true, force: true });
  dbFile = req.dbFile;
  threadsDir = req.threadsDir;
  // A rebuild carries its old rows' masked text a slice at a time, one a
  // message (excludeSome's openMore): until it's open, nothing else touches it.
  index = new ArchiveIndex({ dbFile: req.dbFile, threadsDir: req.threadsDir, scrub, maskSpans, maskedBy, readOnly: role === 'query', sliced: true, warn: (log) => post({ log }) });
  if (index.open) opened();
}

// The index open (at once, or once a rebuild's last slice is done): the
// pass starts afresh (nothing it did against the old tables counts), and
// the values go in.
function opened(): void {
  spans = undefined;
  spansAt = 0;
  spansDone = { threads: 0, rows: 0 };
  spansLast = { n: -1, times: 0, rows: 0 };
  spansFailed.clear();
  if (known) noteValues(known.values());
}

// The paths a failure's message may name, said as <path> (failWords): the
// index's file, the thread's folder and events file, the threads folder,
// the data folder, home.
function pathsOf(id: string | undefined): string[] {
  const out = [path.dirname(path.dirname(dbFile ?? '/')), os.homedir()];
  if (dbFile) out.push(dbFile);
  if (threadsDir) out.push(threadsDir, ...(id ? [path.join(threadsDir, id), path.join(threadsDir, id, 'events.ndjson')] : []));
  return out;
}

// The main thread's private threads that init gave, still to take out
// (archive-search.ts begin()): recorded before the runner counts this worker
// ready, a few seconds' worth a call (init, then initMore), so many big
// threads made private while no worker ran never keep a start from ending
// inside its call's time. Nothing reads the index meanwhile: the runner
// sends nothing else until the last answer, and the pump waits.
let excluding: string[] = [];
let excludeMs = 10_000;
// Whether the runner's been told that the next initMore may be long (index `unlisted`).
let longSaid = false;
function excludeSome(): unknown {
  // A rebuild still carrying its old rows: a slice of it, the only
  // thing this message does (its last, dropping the old tables, too).
  if (!index!.open) {
    // One long statement: this call only says so, and the next has the time for it.
    if (index!.unlisted && !longSaid) {
      longSaid = true;
      return { more: true, long: true };
    }
    if (!index!.openMore(excludeMs)) return { more: true };
    opened();
    if (excluding.length) return { more: true };
  }
  const end = Date.now() + excludeMs;
  // At least one a call, so each makes progress.
  for (let id = excluding.shift(); id !== undefined; id = Date.now() < end ? excluding.shift() : undefined) {
    try {
      index!.exclude(id);
    } catch (e) {
      // The start fails, and so does each after it while this does (the
      // id isn't skipped: failing closed): said as this step, so tb status
      // names what keeps the index from starting.
      throw new Error(`taking a private thread out of the index failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  // The whole list back once they're all in.
  return excluding.length ? { more: true } : index!.excludedIds();
}

function answer(req: ArchiveRequest): unknown {
  if (req.kind === 'init') {
    open(req);
    longSaid = false;
    excluding = role === 'index' ? [...(req.exclude ?? [])] : [];
    excludeMs = req.excludeMs ?? excludeMs;
    spansAskMs = req.spansAskMs ?? spansAskMs;
    return excludeSome();
  }
  if (req.kind === 'initMore') return excludeSome();
  if (req.kind === 'values') {
    known ??= new KnownValues({ env: {}, folders: false });
    known.adopt(req.values);
    noteValues(req.values);
    return undefined;
  }
  if (!index?.open) throw new Error('the index is not open');
  switch (req.kind) {
    case 'threads': {
      // Every thread that's this runner's now, newest first: anything else
      // leaves the index, and each one behind is caught up.
      // Held ones (their folder's secrets not read yet) stay, but wait; one
      // held only (its record can't be read now) keeps the cuts it had.
      const hold = new Set(req.hold ?? []);
      const keep = new Set([...req.threads.map((t) => t.id), ...hold]);
      for (const t of req.threads) setCuts(t.id, t.cuts, !hold.has(t.id));
      for (const id of index.ids()) {
        if (keep.has(id)) continue;
        index.drop(id);
        index.noteRefusal(id, undefined);
        looks.stop(id);
      }
      for (const id of [...cutsById.keys(), ...live, ...failed.keys()]) if (!keep.has(id)) forget(id);
      // What a rebuild kept of threads that aren't this runner's now (deleted or moved away while it was stopped): gone.
      index.keepTextOf(keep);
      const behind = req.threads.filter((t) => !hold.has(t.id) && !failed.has(t.id) && index!.needs(t.id, t.cuts)).map((t) => t.id);
      backfill = behind.filter((id) => !index!.readWhole(id));
      for (const id of behind) if (index.readWhole(id)) live.add(id);
      listed = true;
      statusDue = true;
      // Readable now: one a snapshot left out for being held is built again.
      ended('held', req.threads.filter((t) => !hold.has(t.id)).map((t) => t.id));
      // Nothing else may ever try a cut again, or a note of one that's applied.
      applyWaiting();
      ended('cut', index.ids().filter((id) => !unapplied.has(id)));
      return undefined;
    }
    case 'update':
      for (const t of req.threads) {
        setCuts(t.id, t.cuts, true);
        // A failed one waits its turn to be tried again (setCuts).
        if (!failed.has(t.id)) live.add(t.id);
      }
      statusDue = true;
      // Only ever a thread whose folder's values are read (archive-search.ts flushIds).
      ended('held', req.threads.map((t) => t.id));
      return undefined;
    case 'drop':
    case 'exclude':
      forget(req.threadId);
      if (req.kind === 'exclude') {
        try {
          index.exclude(req.threadId);
        } catch (e) {
          // Not recorded (a full disk, a lock held too long): this worker
          // ends, so the runner starts another, whose init records it before
          // anything reads the thread. Left running, it would go on serving
          // the thread's rows while the runner counts it out for good.
          post({ log: `taking a private thread out of the index failed, so the index is started again: ${e instanceof Error ? e.message : String(e)}`, threadId: req.threadId });
          process.exit(1);
        }
      } else {
        index.drop(req.threadId);
        index.noteRefusal(req.threadId, undefined);
      }
      looks.stop(req.threadId);
      statusDue = true;
      return undefined;
    case 'search':
      return index.search(req.options);
    case 'changed':
      return index.recordsSince(req.since);
    case 'range':
      return index.range(req.threadId, req.fromSeq, req.toSeq, req.maxChars, req.charOffset);
    case 'status':
      return stats();
    case 'uploadState':
      return { threads: index.uploadState(), excluded: index.excludedIds(), uncleared: index.unclearedIds(), holdMs: index.holdLeft() };
    case 'refusal':
      index.noteRefusal(req.threadId, req.refusal);
      return undefined;
    case 'clearRedo':
      index.clearRedo(req.threadId, req.redo, req.again);
      return undefined;
    case 'cleared':
      index.noteCleared(req.threadId);
      return undefined;
    case 'sent':
      for (const [id, through] of req.marks) index.noteSent(id, through, req.doubt);
      looks.changed();
      return undefined;
    case 'buildPlan':
      // Step 1: every dirty period, or the one holding `at`, as laid out now:
      // only ever periods laid out now, whatever the layout was when their days were touched.
      return req.at !== undefined ? [periodOf(index.periods(), req.at)] : index.dirtyPeriods();
    case 'buildLayout':
      return index.periods();
    case 'buildDue': {
      // The schedule's next period (archive-schedule.ts), by this worker's
      // clock and what's stored: none while a build runs, before the values
      // arrive or while a start's hold lasts (guard 3), or soon after a
      // failure that was none's own. Nor while threads are still being read
      // in for the first time: a period built then would lack them, and take
      // the whole one's place. Not even a drop's: that always ends, as a
      // thread that can't be read leaves the backfill (`failed`).
      // Nor before what Convex holds of each was ever read: none would count
      // as there, so each would be built with nothing in it, and take the full one's place.
      if (!known || building || snapshot || index.holdLeft() !== undefined || !listed || backfill.length || !index.marksRead()) return {} satisfies BuildDue;
      const now = Date.now();
      if (req.look) {
        const { segments, more } = req.look.live;
        index.dropsReach(segments);
        lastLive = more ? undefined : segments;
      }
      const { periods, all } = index.periodStates(req.look?.live.segments ?? lastLive ?? []);
      if (waits(all, now, newestDrop(periods), SHARED)) return {} satisfies BuildDue;
      if (!req.look) return { look: true } satisfies BuildDue;
      const due = nextDue(periods, req.look, now, index.lastTried(now));
      return (due ? { due: { ...due, layout: index.periods() } } : {}) satisfies BuildDue;
    }
    case 'indexState': {
      // For tb status (archive-progress.ts): nothing written. `wait`: as buildDue has it.
      const now = Date.now();
      const { periods, all } = index.periodStates(req.look?.live.segments ?? []);
      const wait = !listed || backfill.length ? { reading: backfill.length, ...(!listed || !index.marksRead() || backfill.some((id) => index!.inConvex(id)) ? { short: true as const } : {}) } : !index.marksRead() ? 'marks' : !known || index.holdLeft() !== undefined ? 'start' : waits(all, now, -1, SHARED) ? 'failed' : undefined;
      // Convex holding more segments than it lists, or not asked yet what it holds: nothing's known of any thread.
      const asked = req.mine && req.look && !req.look.live.more && index.marksRead();
      const proof = asked ? index.proof(req.mine!, req.look!.live.segments, PROOF_MS, PROOF_LOOK_MS) : undefined;
      return { ...(req.look ? { progress: progressOf(periods, req.look, now, index.builtAt(), req.going) } : {}), ...(wait ? { wait } : {}), leftOut: index.leftOut([...failed.keys()].filter((id) => !cutFailed.has(id)), [...cutFailed.keys()]), ...(proof ? { proof } : asked ? { unproved: true as const } : {}) } satisfies IndexState;
    }
    case 'buildNote': {
      // The schedule's tries. `begun`, before a build: a failure unless it's
      // put or said not to be its own, so one that ends the runner or this
      // worker isn't begun again at each start. `excused`: it wasn't, so all
      // is as it was before. `sized`: its build ended well and came to
      // `needs`, too much for now: no failure, but a try, so drop after drop
      // doesn't build it each minute. `refused`: Convex had no room for
      // `needs` after all: its own failure. `lost`: its put got no answer:
      // its own (true) only if Convex has taken another since the last time.
      // `failed`: a failure that stands, whatever its try was noted as since:
      // a join's, or with no period, none's own.
      const { period: p, how, needs } = req;
      const l = index.lastOf(p);
      const now = Date.now();
      if (how === 'begun' || how === 'failed' || !l) {
        const { was: _, ...was } = (how === 'failed' && l?.was) || (l ?? { was: undefined, at: 0, fails: 0, dseq: -1 });
        // A drop since the last try starts the count again, so it's never left for hours by what failed before it.
        const drop = p ? index.periodStates([]).periods.find((q) => q.t0 === p.t0)?.dirt?.drop?.seq : newestDrop(index.periodStates(lastLive ?? []).periods);
        if (how === 'begun' && p) before = { p, was: index.tryAt(p) };
        index.setLast(p, { ...was, at: now, fails: (drop ?? -1) > was.dseq ? 1 : was.fails + 1, dseq: index.lastTouch(), needs: undefined, ...(how === 'begun' && p ? { was } : {}) });
        return undefined;
      }
      const was: Last = l.was ?? l;
      const own = how === 'refused' || (how === 'lost' && lastPut(index.periodStates([]).periods) > (was.lost ?? Infinity));
      // Its own: it stands, and there's nothing to go back to any more.
      const { was: _, ...stands } = l;
      index.setLast(p, { ...(own ? stands : was), ...(how === 'lost' ? { lost: now } : {}), ...(how === 'sized' ? { at: l.at, fails: 0, dseq: l.dseq } : {}), ...(needs !== undefined ? { needs } : {}) });
      return own;
    }
    case 'buildPieces': {
      // A period too big for one segment, laid out smaller from now on: its
      // pieces, and which of them to build (not one Convex holds as it is,
      // given what it holds, or with no text; nor one it holds in parts, which
      // the schedule joins in its own time). None when it can't be cut.
      const p = { t0: req.t0, t1: req.t1 };
      if (!index.noteBig(p)) return undefined;
      if (before && samePeriod(before.p, p)) index.untry(p, before.was);
      const all = index.periodStates(req.live ?? []).periods.filter((q) => inPeriod(q.t0, p));
      const bare = (q: Period): Period => ({ t0: q.t0, t1: q.t1 });
      return { all: all.map(bare), build: all.filter((q) => (!q.covered && !q.inParts) || q.dirt).map(bare) } satisfies Pieces;
    }
    case 'buildStart': {
      // Step 2 for one period, as the build laid it out (buildPlan): one
      // no longer laid out is stale, never built as another.
      if (building || snapshot) throw new Error('a build is already running');
      finished = undefined;
      // Before the values arrive every row would look clean of them: nothing is built.
      if (!known) throw new Error('no secret values yet');
      const period = { t0: req.t0, t1: req.t1 };
      if (!stillPlanned(period, index.periods())) return { stale: true };
      // No row under a cut it was sent goes in: every one is applied first.
      // Guard 4: the main thread's held threads left out (archive-build.ts),
      // and so is one whose cut couldn't be.
      const not = applyWaiting();
      leftOut = new Set([...req.held, ...not]);
      const s = index.buildSnapshot([period], new Set(req.held), new Set(not));
      if ('wait' in s) return s;
      uncut = not.filter((id) => s.left.includes(id));
      snapshot = s;
      heapPeak = 0;
      noteHeap();
      return { buildSeq: s.buildSeq, periods: s.periods.length, left: s.left, needNums: [...new Set(s.periods.flatMap((p) => p.threads.filter((t) => t.num === undefined).map((t) => t.id)))] };
    }
    case 'buildRun': {
      // Step 4's nums in, then step 5, a slice at a time (pump), answered as it ends.
      if (!snapshot || building) throw new Error('no build to run');
      const nums = new Map(req.nums.map((x) => [x.threadId, x.num]));
      for (const p of snapshot.periods) for (const t of p.threads) t.num ??= nums.get(t.id);
      // Numbered in its own build: its other periods touched, not this one's.
      // Still none: left out, and its period goes clean (noteNums).
      index.noteNums(req.nums, { building: { ids: new Set(snapshot.periods.flatMap((p) => p.threads.map((t) => t.id))), periods: snapshot.periods.map((p) => ({ t0: p.t0, t1: p.t1 })) } });
      building = { build: new SegmentBuild(index, snapshot, { dir: buildDir(dbFile!), runnerId: req.runnerId, ...(req.maxSegment !== undefined ? { maxSegment: req.maxSegment } : {}) }), dseq: snapshot.dseq, at: snapshot.at, last: snapshot.last, id: req.id, since: Date.now(), answerMs: req.answerMs ?? RUN_CALL_MS, sliceMs: req.sliceMs ?? SLICE_MS };
      snapshot = undefined;
      return LATER;
    }
    case 'buildMore': {
      // The same build going on: how it ended since the last call, or answered as buildRun is.
      if (!building) throw new Error('no build to run');
      if (building.stopped) {
        const r = building.stopped;
        building = undefined;
        return r;
      }
      if (building.ready) return { ready: true } satisfies BuildStep;
      building.id = req.id;
      building.since = Date.now();
      return LATER;
    }
    case 'buildEnd': {
      // Guard 3's last check (SegmentBuild.finish): finished if nothing was
      // taken away and no value changed since the snapshot. A cut sent
      // meanwhile and still to be read in is taken away first, so it counts.
      if (!building?.ready || building.stopped) throw new Error('no build to end');
      const b = building;
      building = undefined;
      try {
        const not = applyWaiting();
        if (not.some((id) => !leftOut.has(id))) {
          b.build.stop();
          return { aborted: "what was taken out of a thread couldn't be taken out of the index" };
        }
        // Applied after all, so nothing keeps it out any more: built again with it.
        if (uncut.some((id) => !not.includes(id))) {
          b.build.stop();
          return { aborted: "a thread was left out until what was taken out of it was out of the index, and it is now" };
        }
        const r = b.build.finish(req.keep);
        noteHeap();
        if (!('periods' in r)) return r;
        finished = { buildSeq: r.buildSeq, dseq: b.dseq, at: b.at, ...(b.last !== undefined ? { last: b.last } : {}), periods: r.periods.map((p) => ({ t0: p.t0, t1: p.t1, bytes: p.empty ? 0 : p.bytes })) };
        return { ...r, heapPeak };
      } catch (e) {
        // The check or the last write threw: its temp files go all the same.
        b.build.stop();
        throw e;
      }
    }
    case 'buildCancel':
      stopBuild('cancelled');
      return undefined;
    case 'buildDone': {
      // Guard 7: Convex took the segments of the build that last ended
      // finished (S6's put): its periods' days touched at or before its
      // snapshot go clean. Any other build (thrown away, failed, too big,
      // stale, cancelled, or one since) has none to clear.
      if (req.live) lastLive = req.more ? undefined : req.live;
      const f = finished;
      if (f?.buildSeq !== req.buildSeq) throw new Error('no finished build to record put');
      finished = undefined;
      return { clean: index.buildDone(f.periods, f.dseq, f, req) };
    }
    case 'putUnsure':
      // Convex may have taken it, though it never said so: what it holds isn't known until it's asked.
      lastLive = undefined;
      return undefined;
    case 'confirm':
      index.confirm(req.marks, { ...(req.stretch ? { stretch: req.stretch } : {}), ...(req.complete ? { complete: true } : {}) });
      return undefined;
    case 'chunk': {
      // The archive's files for one stretch of the thread (archive-format.ts),
      // masked with the values known now. A failure is that thread's own
      // (a block that won't fit, a row that won't inflate): said as such.
      if (!known) throw new Error('no secret values yet');
      try {
        const c = index.chunk(req.threadId, req.from, req.to, { maxChars: req.maxChars, maxBlock: req.maxBlock, maxBytes: req.maxFile, maxEvent: req.maxEvent });
        if (!c) return undefined;
        // Nothing in it (events that make no document): no file, only the mark moves.
        const files = !c.blocks.length ? [] : packFiles({ rules: SCRUB_RULES_VERSION, threadId: req.threadId, fromSeq: c.fromSeq, toSeq: c.toSeq, ...(c.cut ? { cut: c.cut } : {}) }, c.blocks, req.maxFile);
        return { fromSeq: c.fromSeq, toSeq: c.toSeq, files, events: new Set(c.blocks.map((b) => b.seq)).size, chars: c.chars, full: c.full, rules: SCRUB_RULES_VERSION };
      } catch (e) {
        // Masked as it goes: its own words, never a message that could hold a value (S1d).
        return { fault: maskFailWords(e) };
      }
    }
    case 'catchUp':
      // Answered by the pump, when it's done or out of time.
      setCuts(req.threadId, req.cuts, true);
      urgent.push({ id: req.id, threadId: req.threadId, until: req.by ?? Date.now() + (req.maxMs ?? 0), brief: req.by !== undefined });
      return LATER;
  }
}
const LATER = Symbol('later');
let dbFile: string | undefined;
let threadsDir: string | undefined;

// What kept these threads out of a build is over (ArchiveIndex.leftOutOver):
// they can be read (`held`), or their cuts are applied (`cut`). One that
// fails (a full disk) is said, its notes kept, so the next listing touches their days.
function ended(why: 'held' | 'cut', ids: string[]): boolean {
  try {
    index!.leftOutOver(why, ids);
    return true;
  } catch (e) {
    post({ log: `noting threads a build can take again failed (tried again when they are next listed): ${e instanceof Error ? e.message : String(e)}` });
    return false;
  }
}

function stopBuild(why: string): void {
  snapshot = undefined;
  finished = undefined;
  if (!building) return;
  building.build.stop();
  if (building.id !== undefined) post({ id: building.id, ok: true, value: { aborted: why } satisfies BuildResult });
  building = undefined;
}

parentPort?.on('message', (req: ArchiveRequest) => {
  let reply: ArchiveReply | undefined;
  try {
    const value = answer(req);
    if (value !== LATER) reply = { id: req.id, ok: true, value };
  } catch (e) {
    reply = { id: req.id, ok: false, error: e instanceof Error ? e.message : String(e) };
  }
  if (reply) post(reply);
  wake?.();
});

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
// Asleep till woken or `ms` on, its timer cleared either way: an idle
// worker woken by each message leaves none behind.
async function sleepOrWake(ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([new Promise<void>((r) => (wake = r)), ...(Number.isFinite(ms) ? [new Promise<void>((r) => (timer = setTimeout(r, ms)))] : [])]);
  clearTimeout(timer);
  wake = undefined;
}
// Low priority: as long asleep as it worked since `started`. At most
// REST_MAX_MS: the clock can jump mid-slice (a Mac asleep overnight), and
// the backfill, a build and the schedule would all wait that long again.
const REST_MAX_MS = 5000;
const rest = (started: number) => sleep(Math.min(REST_MAX_MS, Math.max(5, Date.now() - started)));
const yieldNow = () => new Promise<void>((r) => setImmediate(r));

async function pump(): Promise<void> {
  for (;;) {
    // Not open (a rebuild between init and its last initMore): nothing
    // touches it but those, so the pump only waits.
    const ready = index?.open === true;
    if (statusDue && ready) {
      statusDue = false;
      try {
        post({ status: stats() });
      } catch {
        // Asked again next time.
      }
    }
    const now = Date.now();
    for (const [id, f] of failed) if (f.due <= now) live.add(id);
    // A search's whose time is over is answered now, whatever is before it
    // (read_thread's go first), or its call's limit could end this worker.
    for (const u of urgent.filter((x) => x.brief && now >= x.until)) {
      urgent.splice(urgent.indexOf(u), 1);
      if (cutsById.has(u.threadId)) live.add(u.threadId);
      post({ id: u.id, ok: true, value: { done: false } });
    }
    const scanning = ready && known ? looks.due() : false;
    const slices = building !== undefined && !building.stopped && !building.ready;
    const busy = urgent.length || live.size || backfill.length || scanning || slices;
    // Where the pass could go (its next ask counts only there, or the wait
    // below would be for a time long gone, 10 ms at a time).
    const passable = ready && known && !excluding.length && !(building && !building.stopped);
    const passing = passable && !busy ? spansDue() : false;
    if (!ready || !known || excluding.length || (!busy && !passing)) {
      // Woken for a thread due to be tried again, a parked look due to go
      // on, or the spans pass's next ask.
      const nextDue = Math.min(...[...failed.values()].map((f) => f.due), looks.nextAt() ?? Infinity, passable ? spansAt : Infinity);
      await sleepOrWake(Number.isFinite(nextDue) ? Math.max(10, nextDue - Date.now()) : Infinity);
      continue;
    }
    const started = Date.now();
    // A build call waiting is told it's going on, whatever this turn does
    // (a long look, a catch-up), so its time limit ends only a stuck worker.
    if (building?.id !== undefined && !building.stopped && Date.now() - building.since >= building.answerMs) {
      post({ id: building.id, ok: true, value: { going: true } });
      building.id = undefined;
    }
    // A search's as the live ones below: a look that's due (it takes secrets out of Convex) or a build isn't kept waiting for long.
    const u = urgent.find((x) => !x.brief) ?? urgent[0];
    if (u && !(u.brief && (scanning || slices) && ++liveTurns >= SCAN_SHARE)) {
      let done = false;
      let error: string | undefined;
      const cuts = cutsOf(u.threadId);
      // Dropped or excluded since it was asked for: not read back in.
      const gone = !cutsById.has(u.threadId);
      try {
        if (!gone) {
          done = index!.catchUp(u.threadId, cuts, u.brief ? Math.min(SLICE_MS * 2, u.until - now) : SLICE_MS * 2).done;
          if (done) readTo(u.threadId, cuts);
        }
      } catch (e) {
        error = e instanceof Error ? e.message : String(e);
        fail(u.threadId, e);
      }
      if (gone || done || error || Date.now() >= u.until) {
        urgent.splice(urgent.indexOf(u), 1);
        // Out of time, part read: read to the end with the live ones.
        if (!gone && !done && !error) live.add(u.threadId);
        post({ id: u.id, ok: true, value: { done, ...(error ? { error } : {}) } });
      }
      await yieldNow();
      continue;
    }
    // Live threads first, but a look that's due, a build or the backfill gets a slice in SCAN_SHARE.
    if (live.size && !((scanning || slices || backfill.length) && ++liveTurns >= SCAN_SHARE)) {
      const id = live.values().next().value!;
      const cuts = cutsOf(id);
      live.delete(id);
      try {
        if (index!.catchUp(id, cuts, SLICE_MS).done) readTo(id, cuts);
        else live.add(id);
      } catch (e) {
        fail(id, e);
      }
      await yieldNow();
      continue;
    }
    liveTurns = 0;
    // Values the archive's text in Convex may not have been masked with,
    // before the backfill: until it's looked, Convex may hold one.
    if (scanning) {
      try {
        if (looks.step(SLICE_MS)) statusDue = true;
      } catch (e) {
        post({ log: `looking for newly learned values failed: ${maskFailWords(e)}` });
        await sleep(RETRY_MS);
      }
      // With nothing live or asked for, low priority: as long asleep as it worked.
      if (live.size || urgent.length) await yieldNow();
      else await rest(started);
      continue;
    }
    // A build (tb archive build), before the backfill: a slice, then as long asleep as it worked.
    if (building && !building.ready && !building.stopped) {
      const b = building;
      const r = b.build.step(b.sliceMs);
      noteHeap();
      if (r) {
        if ('ready' in r) b.ready = true;
        else b.stopped = r;
      }
      // Answered when it's written or ended, or that it's going on after RUN_CALL_MS.
      if (b.id !== undefined && (r || Date.now() - b.since >= b.answerMs)) {
        post({ id: b.id, ok: true, value: r ?? { going: true } });
        b.id = undefined;
        if (r && !('ready' in r)) building = undefined;
      }
      if (live.size || urgent.length) await yieldNow();
      else await rest(started);
      continue;
    }
    if (backfill.length) {
      const next = backfill[0]!;
      const cuts = cutsOf(next);
      try {
        if (index!.catchUp(next, cuts, SLICE_MS).done) readTo(next, cuts);
      } catch (e) {
        fail(next, e);
      }
    } else if (passing) spansSlice();
    // With nothing live or asked for, low priority: as long asleep as it worked.
    if (live.size || urgent.length) await yieldNow();
    else await rest(started);
  }
}

if (role === 'index') void pump();
post({ ready: true });
