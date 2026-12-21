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
// archive's text in Convex wasn't masked with (which gets at least one
// slice in SCAN_SHARE while threads are live), then the catch-up of
// everything else, newest first. Each turn indexes one thread for at most SLICE_MS and
// then lets messages in. The catch-up sleeps as long as it worked after each
// slice, so it takes at most half a core and leaves the machine to what
// Mike's doing.
import fs from 'node:fs';
import { parentPort, workerData } from 'node:worker_threads';
import { ArchiveIndex, maskedEpoch, type BuildSnapshot, type Cut } from './archive-index.ts';
import { Looks } from './archive-looks.ts';
import { KnownValues } from './secret-values.ts';
import { redactSecrets, SCRUB_RULES_VERSION } from './redaction.ts';
import { packFiles } from './archive-format.ts';
import { buildDir, SegmentBuild, type BuildResult, type BuildStep } from './archive-build.ts';
import { plan, periodOf, stillPlanned } from './archive-periods.ts';
import type { ArchiveReply, ArchiveRequest } from './archive-search.ts';

const SLICE_MS = 50;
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
let backfill: string[] = [];
const failed = new Map<string, { tries: number; due: number; error: string }>();
const urgent: { id: number; threadId: string; until: number }[] = [];
let wake: (() => void) | undefined;
let statusDue = false;
// The looks through what the archive may hold in Convex for values it
// wasn't masked with (archive-looks.ts): where each is in its thread, and
// the values it looks for there, fixed as that thread's look began.
const looks = new Looks({ next: () => index!.scanNext(), step: (found, cursor, maxMs) => index!.scanStep(found, cursor, maxMs), found: scanFor });
// Of the slices while live threads are being indexed, the look gets at least one in this many.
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
// stopped getting on), then, `ready`, a wait for its threads' ordinary
// reading (buildSettle, `settle`) and the last check (buildEnd), once the
// runner has sent what it heard, its values and swept for private threads.
// buildCancel, or the index opening again, ends one. `stopped`: how it
// ended between two calls, for the next. `ids`: the snapshot's threads.
// `heapPeak`: the most this worker's heap and buffers held over its slices.
let snapshot: BuildSnapshot | undefined;
let building: { build: SegmentBuild; ids: Set<string>; id?: number; since: number; answerMs: number; sliceMs: number; ready?: boolean; settle?: { id: number; until: number; timer: NodeJS.Timeout }; stopped?: BuildStep } | undefined;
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

// The values now, to the index: a new one is given an epoch, which every
// thread the archive holds text of is behind, so it's looked at for it.
function noteValues(values: string[]): void {
  if (role !== 'index' || !index) return;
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

function scrub(text: string): string {
  if (!known) throw new Error('no secret values yet');
  const masked = known.mask(text);
  if (masked !== text) maskedSince = Math.max(maskedSince, maskedEpoch(text, masked, epochs, index!.valuesEpoch(), masksUpTo));
  return redactSecrets(masked).text;
}

function maskedBy(): number {
  const e = maskedSince;
  maskedSince = 0;
  return e;
}

function mask(text: string, before: string, after: string): string {
  if (!known) throw new Error('no secret values yet');
  return known.maskBetween(text, before, after);
}

function pending(): number {
  const ids = new Set(live);
  for (const b of backfill) ids.add(b);
  for (const id of failed.keys()) ids.add(id);
  return ids.size;
}

function stats() {
  return { pending: pending(), failed: failed.size, ...index!.stats() };
}

// Threads a build's snapshot leaves out (the rule's (d), archive-build.ts):
// the main thread's `unsure` (heard and not yet sent, or held), and the
// worker's failed, backfill and urgent ones. Live ones aren't: they're
// read on while the period builds, and buildSettle waits for them.
function pendingIds(unsure: Iterable<string>): Set<string> {
  const ids = new Set(unsure);
  for (const id of failed.keys()) ids.add(id);
  for (const b of backfill) ids.add(b);
  for (const u of urgent) ids.add(u.threadId);
  return ids;
}

function fail(id: string, e: unknown): void {
  const was = failed.get(id);
  const tries = (was?.tries ?? 0) + 1;
  const error = e instanceof Error ? e.message : String(e);
  // Said the same for every thread failing the same way (an open's
  // message names its file): its errno, or the message without paths.
  const code = (e as NodeJS.ErrnoException | undefined)?.code;
  const said = typeof code === 'string' ? code : error.replace(/(?<=^|[\s'"(])(?:[A-Za-z]:)?[\\/][^\s'",)]+/g, '<path>');
  failed.set(id, { tries, due: Date.now() + Math.min(RETRY_MAX_MS, RETRY_MS * 2 ** (tries - 1)), error });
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
function setCuts(id: string, cuts: Cut[], due: boolean): void {
  const was = cutsById.get(id);
  cutsById.set(id, cuts);
  const f = failed.get(id);
  if (f && due && (!was || JSON.stringify(was) !== JSON.stringify(cuts))) f.due = 0;
}

const NO_CUTS: Cut[] = [];
function cutsOf(id: string): Cut[] {
  return cutsById.get(id) ?? NO_CUTS;
}

// A read of a thread to its end, with `cuts`: done with only if those are
// still its newest and nothing's come since (needs); otherwise it stays
// queued (live, if it's in no queue), so the newer cuts are read too. A
// read that's done and still needs more means the file changed since it
// read it (catchUp throws for a file it can't open, unless it's gone).
function readTo(id: string, cuts: Cut[]): void {
  if (cutsOf(id) === cuts && !index!.needs(id, cuts)) return indexed(id);
  if (!live.has(id) && !failed.has(id) && !backfill.includes(id)) live.add(id);
}

function indexed(id: string): void {
  failed.delete(id);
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
  live.delete(id);
  failed.delete(id);
  backfill = backfill.filter((b) => b !== id);
}

function open(req: Extract<ArchiveRequest, { kind: 'init' }>): void {
  // First, so no look of the old database survives a new one that fails to open.
  looks.reset();
  stopBuild('the index opened again');
  index?.close();
  index = undefined;
  // A build's files left by a runner that stopped mid-build: never kept.
  if (role === 'index') fs.rmSync(buildDir(req.dbFile), { recursive: true, force: true });
  dbFile = req.dbFile;
  index = new ArchiveIndex({ dbFile: req.dbFile, threadsDir: req.threadsDir, scrub, mask, maskedBy, readOnly: role === 'query' });
  if (known) noteValues(known.values());
}

// The main thread's private threads that init gave, still to take out
// (archive-search.ts begin()): recorded before the runner counts this worker
// ready, a few seconds' worth a call (init, then initMore), so many big
// threads made private while no worker ran never keep a start from ending
// inside its call's time. Nothing reads the index meanwhile: the runner
// sends nothing else until the last answer, and the pump waits.
let excluding: string[] = [];
let excludeMs = 10_000;
function excludeSome(): unknown {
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
    excluding = role === 'index' ? [...(req.exclude ?? [])] : [];
    excludeMs = req.excludeMs ?? excludeMs;
    return excludeSome();
  }
  if (req.kind === 'initMore') return excludeSome();
  if (req.kind === 'values') {
    known ??= new KnownValues({ env: {}, folders: false });
    known.adopt(req.values);
    noteValues(req.values);
    return undefined;
  }
  if (!index) throw new Error('the index is not open');
  switch (req.kind) {
    case 'threads': {
      // Every thread that's this runner's now, newest first: anything else
      // leaves the index, and each one behind is caught up.
      // Held ones (their folder's secrets not read yet) stay, but wait.
      const keep = new Set(req.threads.map((t) => t.id));
      const hold = new Set(req.hold ?? []);
      for (const t of req.threads) setCuts(t.id, t.cuts, !hold.has(t.id));
      for (const id of index.ids()) {
        if (keep.has(id)) continue;
        index.drop(id);
        index.noteRefusal(id, undefined);
        looks.stop(id);
      }
      for (const id of [...cutsById.keys(), ...live, ...failed.keys()]) if (!keep.has(id)) forget(id);
      backfill = req.threads.filter((t) => !hold.has(t.id) && !failed.has(t.id) && index!.needs(t.id, t.cuts)).map((t) => t.id);
      statusDue = true;
      return undefined;
    }
    case 'update':
      for (const t of req.threads) {
        setCuts(t.id, t.cuts, true);
        // A failed one waits its turn to be tried again (setCuts).
        if (!failed.has(t.id)) live.add(t.id);
      }
      statusDue = true;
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
      // only ever periods of plan(now), whatever the layout was when their days were touched.
      return req.at !== undefined ? [periodOf(plan(Date.now()), req.at)] : index.dirtyPeriods(Date.now());
    case 'buildStart': {
      // Step 2 for one period, as the build laid it out (buildPlan): one
      // no longer in plan(now) is stale, never built as another.
      if (building || snapshot) throw new Error('a build is already running');
      // Before the values arrive every row would look clean of them: nothing is built.
      if (!known) throw new Error('no secret values yet');
      const period = { t0: req.t0, t1: req.t1 };
      if (!stillPlanned(period, Date.now())) return { stale: true };
      const s = index.buildSnapshot([period], pendingIds(req.unsure));
      if ('wait' in s) return s;
      snapshot = s;
      heapPeak = 0;
      noteHeap();
      return { buildSeq: s.buildSeq, periods: s.periods.length, needNums: [...new Set(s.periods.flatMap((p) => p.threads.filter((t) => t.num === undefined).map((t) => t.id)))] };
    }
    case 'buildRun': {
      // Step 4's nums in, then step 5, a slice at a time (pump), answered as it ends.
      if (!snapshot || building) throw new Error('no build to run');
      index.noteNums(req.nums);
      const nums = new Map(req.nums.map((x) => [x.threadId, x.num]));
      for (const p of snapshot.periods) for (const t of p.threads) t.num ??= nums.get(t.id);
      building = { build: new SegmentBuild(index, snapshot, { dir: buildDir(dbFile!), runnerId: req.runnerId }), ids: new Set(snapshot.periods.flatMap((p) => p.threads.map((t) => t.id))), id: req.id, since: Date.now(), answerMs: req.answerMs ?? RUN_CALL_MS, sliceMs: req.sliceMs ?? SLICE_MS };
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
    case 'buildSettle': {
      // Before the end: answered once none of the snapshot's threads is
      // being read (live) or asked for (urgent), the pump reading them as
      // it reads any, or at `settleMs` (settle). Not the backfill: that
      // can sit behind older threads at half speed; the end leaves it out.
      if (!building?.ready || building.stopped || building.settle) throw new Error('no build to settle');
      // Its own timer too: the limit holds while the pump sleeps (a look
      // that threw waits RETRY_MS) or is busy elsewhere.
      building.settle = { id: req.id, until: Date.now() + req.settleMs, timer: setTimeout(() => settle(true), req.settleMs) };
      settle();
      return LATER;
    }
    case 'buildEnd': {
      // The rule's last check (SegmentBuild.finish), the runner's values,
      // private sweep and `unsure` sent with it, and every thread's cuts as
      // it keys them, all as it knew them as it posted this. It reads no
      // file and writes nothing to the index: a snapshot thread is built
      // only if nothing is pending for it (clean), and any that isn't
      // aborts the period, named (`leaveOut`) so its next try leaves it
      // out. Not clean: one the runner doesn't list (made private in its
      // sweep, moved away before its drop came), unsure, in a queue here,
      // read with other cuts, or not read to its file's end as it is now,
      // or owing Convex a redo (cleanForEnd). Its next build has it.
      if (!building?.ready || building.stopped || building.settle) throw new Error('no build to end');
      const b = building;
      building = undefined;
      const unsure = new Set(req.unsure);
      const queued = new Set([...live, ...failed.keys(), ...backfill, ...urgent.map((u) => u.threadId)]);
      try {
        const leaveOut = [...b.ids].filter((id) => req.cuts[id] === undefined || unsure.has(id) || queued.has(id) || !index!.cleanForEnd(id, req.cuts[id]));
        if (leaveOut.length) {
          b.build.stop();
          return { aborted: 'a thread it holds had something pending', leaveOut } satisfies BuildResult;
        }
        const r = b.build.finish(req.keep);
        noteHeap();
        return 'periods' in r ? { ...r, heapPeak } : r;
      } catch (e) {
        // The check or the last write threw: its temp files go all the same.
        b.build.stop();
        throw e;
      }
    }
    case 'buildCancel':
      stopBuild('cancelled');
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
        return { fault: e instanceof Error ? e.message : String(e) };
      }
    }
    case 'catchUp':
      // Answered by the pump, when it's done or out of time.
      cutsById.set(req.threadId, req.cuts);
      urgent.push({ id: req.id, threadId: req.threadId, until: Date.now() + req.maxMs });
      return LATER;
  }
}
const LATER = Symbol('later');
let dbFile: string | undefined;

function stopBuild(why: string): void {
  snapshot = undefined;
  if (!building) return;
  building.build.stop();
  if (building.settle) {
    clearTimeout(building.settle.timer);
    post({ id: building.settle.id, ok: true, value: { aborted: why } satisfies BuildResult });
  }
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
  settle();
  wake?.();
});

// A build waiting to end (buildSettle) told so once none of its threads
// is live or urgent, or at its limit; looked at each time the pump turns
// or a message comes (a drop, an exclude, a failure takes one out).
// `atLimit`: its timer, answered whatever the clock says (a timer can fire
// a moment before Date.now() reaches `until`).
function settle(atLimit = false): void {
  const s = building?.settle;
  if (!s) return;
  const ids = building!.ids;
  const busy = [...live, ...urgent.map((u) => u.threadId)].some((id) => ids.has(id));
  if (busy && !atLimit && Date.now() < s.until) return;
  clearTimeout(s.timer);
  building!.settle = undefined;
  post({ id: s.id, ok: true, value: { settled: !busy } });
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const yieldNow = () => new Promise<void>((r) => setImmediate(r));

async function pump(): Promise<void> {
  for (;;) {
    if (statusDue && index) {
      statusDue = false;
      try {
        post({ status: stats() });
      } catch {
        // Asked again next time.
      }
    }
    settle();
    const now = Date.now();
    for (const [id, f] of failed) if (f.due <= now) live.add(id);
    const scanning = index && known ? looks.due() : false;
    if (!index || !known || excluding.length || (!urgent.length && !live.size && !backfill.length && !scanning && !(building && !building.stopped && !building.ready))) {
      // Woken for a thread due to be tried again, a parked look due to go
      // on, or a build's wait to end (buildSettle) at its limit.
      const nextDue = Math.min(...[...failed.values()].map((f) => f.due), looks.nextAt() ?? Infinity, building?.settle?.until ?? Infinity);
      await Promise.race([new Promise<void>((r) => (wake = r)), ...(Number.isFinite(nextDue) ? [sleep(Math.max(10, nextDue - Date.now()))] : [])]);
      wake = undefined;
      continue;
    }
    const started = Date.now();
    // A build call waiting is told it's going on, whatever this turn does
    // (a long look, a catch-up), so its time limit ends only a stuck worker.
    if (building?.id !== undefined && !building.stopped && Date.now() - building.since >= building.answerMs) {
      post({ id: building.id, ok: true, value: { going: true } });
      building.id = undefined;
    }
    const u = urgent[0];
    if (u) {
      let done = false;
      let error: string | undefined;
      const cuts = cutsOf(u.threadId);
      // Dropped or excluded since it was asked for: not read back in.
      const gone = !cutsById.has(u.threadId);
      try {
        if (!gone) {
          done = index.catchUp(u.threadId, cuts, SLICE_MS * 2).done;
          if (done) readTo(u.threadId, cuts);
        }
      } catch (e) {
        error = e instanceof Error ? e.message : String(e);
        fail(u.threadId, e);
      }
      if (gone || done || error || Date.now() >= u.until) {
        urgent.shift();
        // Out of time, part read: read to the end with the live ones.
        if (!gone && !done && !error) live.add(u.threadId);
        post({ id: u.id, ok: true, value: { done, ...(error ? { error } : {}) } });
      }
      await yieldNow();
      continue;
    }
    // Live threads first, but a look that's due gets a slice in SCAN_SHARE.
    if (live.size && !(scanning && ++liveTurns >= SCAN_SHARE)) {
      const id = live.values().next().value!;
      const cuts = cutsOf(id);
      live.delete(id);
      try {
        if (index.catchUp(id, cuts, SLICE_MS).done) readTo(id, cuts);
        else live.add(id);
      } catch (e) {
        fail(id, e);
      }
      await yieldNow();
      continue;
    }
    // Values the archive's text in Convex may not have been masked with,
    // before the backfill: until it's looked, Convex may hold one.
    if (scanning) {
      liveTurns = 0;
      try {
        if (looks.step(SLICE_MS)) statusDue = true;
      } catch (e) {
        post({ log: `looking for newly learned values failed: ${e instanceof Error ? e.message : String(e)}` });
        await sleep(RETRY_MS);
      }
      // With nothing live, low priority: as long asleep as it worked.
      if (live.size) await yieldNow();
      else await sleep(Math.max(5, Date.now() - started));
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
      if (live.size) await yieldNow();
      else await sleep(Math.max(5, Date.now() - started));
      continue;
    }
    const next = backfill[0]!;
    const cuts = cutsOf(next);
    try {
      if (index.catchUp(next, cuts, SLICE_MS).done) readTo(next, cuts);
    } catch (e) {
      fail(next, e);
    }
    // Low priority: as long asleep as it worked.
    await sleep(Math.max(5, Date.now() - started));
  }
}

if (role === 'index') void pump();
post({ ready: true });
