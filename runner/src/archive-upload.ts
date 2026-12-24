// The archive's text to Convex (docs/archive-search-plan.md, stage 2;
// the archiveSearch experiment): each thread's events, as this runner's
// thread index holds them (scrubbed, withheld tools as empty markers,
// private threads never), go up as files (archive-format.ts) with a row
// each in the user's own deployment (convex/archive.ts).
//
// The index is the only source, so the rules are its rules: what it would
// not hold, Convex never gets. Its writer (archive-worker.ts) builds the
// files from what it keeps; this side asks for them, uploads them through
// the archive's own route and records them, and moves the thread's
// "uploaded up to" mark, which lives in Convex (the truth after a restart
// or a move) and is only cached here.
//
// A stretch of a thread goes once nothing in it can change: up to the
// oldest tool still running (UploadState.settled). A thread being worked
// on goes when its turn ends with enough text to be worth a file, or five
// minutes after its first text waiting, or once a megabyte of text is
// waiting; threads from before (or caught up after a sleep) go a few
// stretches at a time, newest first. Whatever the index changes after it
// was uploaded (a tool withheld at last, a rewind, the file rewritten) is
// dropped from that seq in Convex and uploaded again, and so is a thread
// scrubbed under older rules, and one whose uploaded text holds a secret
// value learned since (the index keeps which values each thread's text in
// Convex has been masked with or looked at for, archive-index.ts scanStep).
// Every drop due goes first in each look, before anything is sent, so a
// cap or an allowance reached never holds one up. What goes is masked with
// the values known as it's built. A thread moved here keeps what the other
// runner uploaded: only what came after its "Moved from" note is this
// runner's to upload, as only the other runner knew its secrets; a secret
// this runner finds in it, a tool withheld or a rewind still takes it out.
import type { SegmentBackend } from './archive-put.ts';
import type { Logger } from './log.ts';
import type { Confirm, Hole, Refusal, UploadState } from './archive-index.ts';
import { ARCHIVE_FORMAT, firstOwnSeq } from './archive-format.ts';
import { SCRUB_RULES_VERSION } from './redaction.ts';
import { BACKFILL_SHARE, MAX_BLOCK, MAX_EVENT } from './archive-limits.ts';

// About this much text a file (a turn is about 90 KB of events; a file holds many).
const CHUNK_CHARS = 1024 * 1024;
// A file is at most this: under a runner key's 10 MiB an upload.
const MAX_FILE = 9 * 1024 * 1024 + 512 * 1024;
// A thread being worked on goes this long after its first text waiting at
// the most: another computer sees a turn within a few minutes of it, and a
// few short turns close together go as one file, not a file each.
const HOLD_MS = 5 * 60_000;
// A turn that's ended with at least this much text waiting goes at once
// (about 5 KB compressed: more than a file counts as at the least,
// convex/archiveFiles.ts MIN_TEXT_CHARGE).
const TURN_CHARS = 16 * 1024;
// How often it looks, and how soon after a turn ends.
const TICK_MS = 30_000;
const NUDGE_MS = 8_000;
// Stretches a look sends: of threads being worked on, and of the rest.
// A thread asked about (TextThreadAnswer) counts as a stretch of these too.
const LIVE_CHUNKS = 20;
const BACKFILL_CHUNKS = 4;
// And threads asked about at most, a look, whatever comes of it.
const ASKS_A_LOOK = 8;
// Private threads whose text it makes sure is gone, a look.
const DROPS_A_LOOK = 50;
// dropText takes out a page of files a call (convex/archive.ts DROP_ROWS):
// called until it says there's no more, at most this many times.
const DROP_CALLS = 1000;
// Not allowed yet: nothing sent for this long. At the limit: no new text
// for this long, while text Convex held before goes again (a re-send).
// Drops go every look whatever: they never wait behind a send.
const PAUSE_MS = 15 * 60_000;
// After a failure: 30 s, doubling, up to half an hour.
const RETRY_MS = 30_000;
const RETRY_MAX_MS = 30 * 60_000;
// A thread the backend refused, or whose upload failed for a reason of its own, is left this long.
const REFUSED_MS = 60 * 60_000;
// Pages of marks read at the start, at most, and how often they're read
// again (a thread moved here brings the other runner's). A thread with no
// mark is asked about on its own, as often, before anything of it goes.
const MARK_PAGES = 400;
const MARKS_MS = 60 * 60_000;
// A thread Convex won't take (no thread row there, another runner's) is
// remembered in the index and asked about again after 5 minutes, then 30
// (sync may just not have given Convex its row yet), then a day, doubling
// each time up to 16 days, each a random-looking half to whole of that so
// they don't all come due together; or an hour after it was asked, once it
// has new events.
const REFUSAL_FIRST_MS = [5 * 60_000, 30 * 60_000];
const REFUSAL_MS = 24 * 3600_000;
const REFUSAL_MAX_MS = 16 * REFUSAL_MS;
const REFUSAL_MOVED_MS = 3600_000;
// A drop Convex refused (the thread not this runner's as Convex sees it,
// say mid-move) waits less at first: a minute, two, then five, spread the
// same way; then a day, doubling up to 16 days as a question's refusal.
// But whenever marks read from Convex since the refusal show this runner's
// mark for the thread (Convex holds its text as this runner's), it's tried
// then, whatever the tries: at most once a read, as only a read after the
// refusal wakes it. Marks are read hourly, and once more DROP_MARKS_MS after
// a refusal of a thread with a mark, once a thread until a drop of it goes
// through (whichever drop it was: a redo, older rules or private), so a
// slow move is seen in minutes. One with no mark of this runner's costs a
// call every 8 to 16 days.
const DROP_REFUSAL_MS = [60_000, 2 * 60_000, 5 * 60_000];
const DROP_MARKS_MS = 10 * 60_000;
// A thread being cleared (`closed`): not asked about again for this long.
const CLOSED_MS = 10 * 60_000;

// `high` (API 152): the most the thread has had in Convex; a stretch up to
// it is text Convex held before (a re-send), which may go 64 MiB past the limit.
// `rev`, `holes` and `num` (stage 3): its newest stretch's place in the
// deployment's revisions, what it doesn't hold, and the thread's number,
// all only for this runner's own mark. The index records them (confirm).
type MarkExtra = { high?: number; rev?: number; holes?: Hole[]; num?: number };
export type TextMark = { threadId: string; throughSeq: number; rules?: number } & MarkExtra;
// The archive's bytes in Convex: this runner's, and (once it may upload)
// the deployment's against its limit (`cap`; 152 says `textTotal` and `limit`
// too). `leaving`: index bytes in `total` that are about to go (S7).
export type ArchiveUsage = { bytes: number; files: number; total?: number; textTotal?: number; limit?: number; leaving?: number; cap: number; allowance: number };
type TextFile = { storageId: string; sha256: string };
// `gap`: it starts past the mark on purpose (a thread moved here: the
// other runner's stretch before it isn't this one's), recorded as a hole.
export type AddText = { threadId: string; fromSeq: number; toSeq: number; rules: number; format: number; events: number; files: TextFile[]; gap?: boolean };
// `stale`: the backend's mark is past fromSeq (an answer lost, or another
// runner's mark): its mark. `notAllowed`: a runner key the owner hasn't
// allowed. `over`: past the cap or the allowance now. `refused`: for good,
// for this thread (not its own, or a stretch it can't take).
export type AddTextAnswer = ({ ok: true; throughSeq: number; usage?: ArchiveUsage } & MarkExtra) | { closed: true } | ({ stale: true; throughSeq: number } & MarkExtra) | { refused: string } | { notAllowed: true } | { over: true };
// `more`: there's more to take out, in another call. `refused`: not this runner's thread.
// With `keep` (152) the mark stays at -1 with its `high` when nothing's left; without, it's deleted.
export type DropAnswer = ({ throughSeq: number; more: boolean } & MarkExtra) | { refused: string };
// A thread's mark (-1: none), asked before anything of it goes; or why it won't take any.
export type TextThreadAnswer = ({ throughSeq: number; rules?: number } & MarkExtra) | { refused: string } | { closed: true };
/** convex/archive.ts, as ConvexSync gives it (sync.ts archiveText). */
export type ArchiveTextBackend = {
  // `resend`: a file of a stretch up to the thread's `high` (the backend
  // checks its own mark; 152). `bytes`: its size, so one with no room is
  // refused before its body goes (152).
  uploadUrl(resend?: { threadId: string; toSeq: number }, bytes?: number): Promise<string>;
  upload(url: string, bytes: Uint8Array): Promise<string>;
  addText(a: AddText): Promise<AddTextAnswer>;
  // `keep`: the mark stays at -1 (152), as text goes up again; a private thread's drop doesn't.
  dropText(threadId: string, fromSeq: number, keep?: boolean): Promise<DropAnswer>;
  marks(cursor?: string): Promise<{ marks: TextMark[]; next?: string; usage?: ArchiveUsage }>;
  // The usage alone, without the marks (152; undefined before).
  usage?(): Promise<ArchiveUsage>;
  thread(threadId: string): Promise<TextThreadAnswer>;
  // Uploads of its own no stretch names (one of a stretch's files failed): deleted now, not in a day.
  discard(storageIds: string[]): Promise<void>;
  // This runner's id, and the numbers of up to 200 of its threads with a
  // mark (154; archive:nums): what the index segments key them by
  // (archive-build.ts). Undefined before 154: no segment is built.
  runnerId?: string;
  nums?(threadIds: string[]): Promise<{ threadId: string; num: number }[]>;
  // The index segments' put (169; archive-put.ts): undefined before, so
  // nothing is put and `tb archive build --upload` says why.
  segments?: SegmentBackend;
  // At 169 on a runner key of its own: none, as Convex takes them only from the owner key yet.
  segmentsOwnerOnly?: true;
};
export type BuiltChunk = { fromSeq: number; toSeq: number; files: Uint8Array[]; events: number; chars: number; full: boolean; rules: number };
/** The thread index's writer (archive-worker.ts), as archive-search.ts asks it. */
export type TextSource = {
  // `uncleared`: private threads whose text Convex may still hold.
  // `holdMs`: nothing is built for that much longer (ArchiveIndex.holdLeft).
  state(): Promise<{ threads: UploadState[]; excluded: string[]; uncleared: string[]; holdMs?: number }>;
  // Convex won't take the thread (remembered), or, undefined, it will.
  refusal(threadId: string, r: Refusal | undefined): Promise<void>;
  // `fault`: building it failed, for a reason of that thread's own.
  chunk(a: { threadId: string; from: number; to: number; maxChars: number; maxBlock: number; maxFile: number; maxEvent: number }): Promise<BuiltChunk | { fault: string } | undefined>;
  clearRedo(threadId: string, redo: number | undefined, again: number | undefined): Promise<void>;
  // A private thread made sure gone from Convex: not asked about again.
  cleared(threadId: string): Promise<void>;
  // How far Convex holds each: what a value learned later is looked for in.
  // `doubt`: Convex's mark wasn't what was cached, so none of it is vouched for.
  sent(marks: [string, number][], doubt?: boolean): Promise<void>;
  // What Convex said it holds of threads, for the index's segments
  // (ArchiveIndex.confirm): every answer that says, as it comes, so each
  // change touches the periods it reaches (inv 3). `stretch`: an addText ok's.
  // `complete`: every mark read, so one missing is gone.
  confirm(marks: Confirm[], o?: { stretch?: { id: string; from: number; to: number }; complete?: boolean }): Promise<void>;
};
export type UploadStatus = {
  // `over`: new text paused at the limit; `stopped`: the backfill stopped at
  // BACKFILL_SHARE of it (live threads go on); in both, re-sends and drops go on.
  state: 'up' | 'starting' | 'over' | 'stopped' | 'error' | 'tooOld' | 'off' | 'notAllowed' | 'held';
  // With `over`: re-sends wait too (past even their margin, or too many uploads this hour).
  all?: true;
  sent: number;
  bytes: number;
  // Threads with text not uploaded yet, at the last look.
  behind: number;
  // Threads left for now, each for a reason of its own (the last one's).
  skipped?: number;
  skipReason?: string;
  usage?: ArchiveUsage;
  error?: string;
  retryAt?: string;
  // Convex has marks of more threads than are read at once (MARK_PAGES): how many were.
  tooManyMarks?: number;
};

// `since`: when its first text not sent yet came; `turnEnded`: its turn is over.
type Live = { since: number; turnEnded: boolean };

// What stops the sending: not allowed yet (a clean pause, not a failure).
class NotAllowed extends Error {}
// The limit reached. `all`: every send waits, not only new text (a re-send
// past even its margin, or too many uploads this hour).
class AtLimit extends Error {
  all: boolean;
  constructor(message: string, all: boolean) {
    super(message);
    this.all = all;
  }
}
// A thread's own problem: it's left an hour, the rest go on.
class ThreadFault extends Error {}
/** A call to the index refused because it was stopped on purpose (a handover, closing, switched off), not lost. */
export class IndexStopped extends Error {}

export class ArchiveUploader {
  private deps: {
    // The experiment on, the index up and this runner its writer.
    on: () => boolean;
    // undefined: sync off or not connected yet; 'tooOld': the backend can't take it.
    backend: () => ArchiveTextBackend | 'tooOld' | undefined;
    source: TextSource;
    sha256: (bytes: Uint8Array) => string;
    log: Logger;
    // Whether a thread is private now (its folder, or one it came from):
    // asked just before each stretch goes, not only by the minute's sweep.
    isPrivate?: (threadId: string) => boolean;
    // This runner's threads now: a private one among them is made sure gone from Convex.
    mine?: () => Set<string>;
    now?: () => number;
    limits?: { tickMs?: number; nudgeMs?: number; chunkChars?: number; maxFile?: number; maxEvent?: number };
  };
  private marks?: Map<string, TextMark>;
  private marksAt = 0;
  // All of them read (not cut off at MARK_PAGES): a thread with none is one Convex has none for.
  private marksComplete = false;
  // A read of the marks due sooner than hourly (a drop refused for a thread that had one).
  private marksSoon = 0;
  // Threads whose refused drop has had its sooner read: not again until a
  // drop of the thread goes through, whichever path refused it.
  private dropRead = new Set<string>();
  // Threads asked about while new text waits that had no mark: by the
  // `sent` they had then, so they aren't asked again until it changes.
  private noMark = new Map<string, number>();
  private usageAt = 0;
  // Read again at the end of a pause.
  private marksDue = false;
  private live = new Map<string, Live>();
  // A live thread's stretch it built and held: not built again until there's more.
  private waiting = new Map<string, { from: number; to: number; chars: number }>();
  private refused = new Map<string, number>();
  // Threads with no mark asked about (TextThreadAnswer), until when.
  private asked = new Map<string, number>();
  // Threads being cleared (`closed`), not asked about again until then.
  private closedUntil = new Map<string, number>();
  // Private threads whose drop Convex refused, not known to hold nothing
  // of this runner's: tried again then, backing off as a thread's drop refusal does.
  // `at`: when it was last refused (a marks read since that shows its mark wakes it).
  private dropLater = new Map<string, { until: number; tries: number; at: number }>();
  private skips = new Map<string, string>();
  private busy = false;
  private again = false;
  private timer?: NodeJS.Timeout;
  private nudgeTimer?: NodeJS.Timeout;
  // Until when nothing is sent (not allowed, a re-send past its margin, or too many uploads this hour),
  // no new text (the limit), and nothing at all (a failure).
  private pausedUntil = 0;
  private overUntil = 0;
  private failUntil = 0;
  private failures = 0;
  private closed = false;
  private stat: UploadStatus = { state: 'starting', sent: 0, bytes: 0, behind: 0 };

  constructor(deps: ArchiveUploader['deps']) {
    this.deps = deps;
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  start(): void {
    const tick = () => {
      if (this.closed) return;
      void this.run();
      this.timer = setTimeout(tick, this.deps.limits?.tickMs ?? TICK_MS);
      this.timer.unref();
    };
    this.timer = setTimeout(tick, this.deps.limits?.tickMs ?? TICK_MS);
    this.timer.unref();
  }

  close(): void {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    if (this.nudgeTimer) clearTimeout(this.nudgeTimer);
  }

  status(): UploadStatus {
    return { ...this.stat };
  }

  /**
   * The index's worker started again, or its database was made again: what
   * it knew of the marks may be gone, so they're read again and given to it
   * (TextSource.sent) before anything more is built.
   */
  forgetMarks(): void {
    this.marks = undefined;
    this.waiting.clear();
  }

  /** An event of a thread: it's being worked on. A turn's end sends it soon. */
  noteEvent(threadId: string, type: string | undefined): void {
    if (this.closed) return;
    let l = this.live.get(threadId);
    if (!l) this.live.set(threadId, (l = { since: this.now(), turnEnded: false }));
    if (type !== 'turn.completed') {
      l.turnEnded = false;
      return;
    }
    l.turnEnded = true;
    if (this.nudgeTimer) return;
    this.nudgeTimer = setTimeout(() => {
      this.nudgeTimer = undefined;
      void this.run();
    }, this.deps.limits?.nudgeMs ?? NUDGE_MS);
    this.nudgeTimer.unref();
  }

  /** One look: every drop due, then what's settled and not uploaded goes, within this look's share. */
  async run(): Promise<void> {
    if (this.busy) {
      this.again = true;
      return;
    }
    this.busy = true;
    try {
      do {
        this.again = false;
        await this.pass();
      } while (this.again && !this.closed);
    } catch (e) {
      // The index stopped on purpose under the look (a handover, closing,
      // switched off): not a failure, and no backoff. What an answer cut
      // off may have changed is read again.
      if (e instanceof IndexStopped) this.marks = undefined;
      else this.failed(e);
    } finally {
      this.busy = false;
    }
  }

  private isPrivate(id: string): boolean {
    return this.deps.isPrivate?.(id) === true;
  }

  private skip(id: string, why: string): void {
    this.deps.log.warn("the archive left a thread's text for now", { threadId: id, why });
    this.refused.set(id, this.now() + REFUSED_MS);
    this.skips.set(id, why);
  }

  private isSkipped(id: string, now: number): boolean {
    return (this.refused.get(id) ?? 0) > now;
  }

  // The first seq of a thread this runner would send: past its mark, and only its own (after a move).
  private firstToSend(t: UploadState, marks: Map<string, TextMark>): number {
    return Math.max((marks.get(t.id)?.throughSeq ?? -1) + 1, firstOwnSeq(t.movedIn));
  }

  private async pass(): Promise<void> {
    if (!this.deps.on()) {
      this.stat = { ...this.stat, state: 'off' };
      return;
    }
    const b = this.deps.backend();
    if (b === 'tooOld') {
      this.stat = { ...this.stat, state: 'tooOld' };
      return;
    }
    if (!b) {
      this.stat = { ...this.stat, state: 'starting' };
      return;
    }
    if (this.now() < this.failUntil) return;
    // Marks read again hourly. The usage alone (all of it, before 152) after
    // a pause, and while the backfill is stopped every PAUSE_MS, so a limit
    // raised (or room made, or the upload allowed) is seen without a restart.
    const stale = this.now() - this.marksAt;
    if (!this.marks || stale > MARKS_MS || (this.marksSoon && this.now() >= this.marksSoon)) await this.loadMarks(b);
    else if ((this.marksDue && this.now() >= Math.max(this.pausedUntil, this.overUntil)) || (this.backfillStopped() && this.now() - this.usageAt > PAUSE_MS)) await this.loadUsage(b);
    const marks = this.marks!;
    const now = this.now();
    for (const [id, until] of this.refused) {
      if (until > now) continue;
      this.refused.delete(id);
      this.skips.delete(id);
    }
    for (const [id, until] of this.closedUntil) if (until <= now) this.closedUntil.delete(id);
    const { threads, excluded, uncleared, holdMs } = await this.deps.source.state();
    const holdUntil = holdMs !== undefined ? now + holdMs : undefined;
    // Threads no longer in the index (deleted, private, moved away) aren't being worked on here.
    const inIndex = new Set(threads.map((t) => t.id));
    // A drop refusal over without its drop going through (cleared, the
    // thread gone, a question's refusal in its place): its sooner read is
    // given back, so a later refusal starts fresh.
    for (const id of this.dropRead) if (!this.dropLater.has(id) && !threads.some((t) => t.id === id && t.refusal?.drop)) this.dropRead.delete(id);
    for (const id of this.live.keys()) {
      if (inIndex.has(id)) continue;
      this.live.delete(id);
      this.waiting.delete(id);
    }
    // First every drop due, whatever happens to the sending (decision 1 of
    // the stage 2 review, round 2): private threads, then each thread's redo.
    await this.dropPrivate(b, marks, excluded, uncleared, now);
    const notReady = new Set<string>();
    // A thread left for a fault of its sending still has its drops: they never wait.
    for (const t of threads) {
      if (this.closed || !this.deps.on()) return;
      try {
        if (!(await this.settle(b, t, marks, now))) notReady.add(t.id);
      } catch (e) {
        if (!(e instanceof ThreadFault) && !isThreadFault(e)) throw e;
        this.skip(t.id, (e as Error)?.message ?? String(e));
      }
    }
    this.failures = 0;
    const behind = () => threads.filter((t) => !this.isSkipped(t.id, now) && !refused(t, now) && t.settled >= this.firstToSend(t, marks)).length;
    // Paused (the cap, the allowance, not allowed): nothing sent, as it said.
    if (now < this.pausedUntil) {
      this.stat = { ...this.stat, behind: behind() };
      return;
    }
    // A runner key the owner hasn't allowed: drops only, nothing new goes.
    if (this.stat.usage?.allowance === 0) return this.pause('notAllowed', behind());
    // The index waiting for a value missing at its start: drops only, no
    // question to Convex and nothing built, until then.
    if (holdUntil !== undefined && holdUntil > now) {
      this.stat = { ...this.stat, state: 'held', behind: behind(), retryAt: new Date(holdUntil).toISOString() };
      return;
    }
    // One share for the whole look, used up whether a thread's send ends or fails.
    const share = { live: LIVE_CHUNKS, backfill: BACKFILL_CHUNKS, asks: ASKS_A_LOOK };
    // Threads being worked on first, then the rest newest first (state's order).
    const order = [...threads.filter((t) => this.live.has(t.id)), ...threads.filter((t) => !this.live.has(t.id))];
    for (const t of order) {
      if (this.closed || !this.deps.on()) return;
      if (this.isSkipped(t.id, now) || notReady.has(t.id) || refused(t, now) || (this.closedUntil.get(t.id) ?? 0) > now) continue;
      if (share.live <= 0 && share.backfill <= 0) break;
      try {
        await this.send(b, t, marks, share, now);
      } catch (e) {
        // Not allowed: no more sent for now, and the drops go on. At the
        // limit: no new text for now, while other threads' re-sends go on;
        // a re-send past even its margin (or too many uploads) stops the sending.
        if (e instanceof NotAllowed) return this.pause('notAllowed', behind());
        if (isLater(e)) {
          const all = e instanceof AtLimit && e.all;
          this.pause('over', behind(), (e as Error)?.message, all);
          if (all) return;
          continue;
        }
        if (!(e instanceof ThreadFault) && !isThreadFault(e)) throw e;
        this.skip(t.id, (e as Error)?.message ?? String(e));
      }
    }
    const over = this.overUntil > now;
    const state = over ? 'over' : this.backfillStopped() ? 'stopped' : 'up';
    this.stat = { ...this.stat, state, behind: behind(), error: over ? this.stat.error : undefined, retryAt: over ? new Date(this.overUntil).toISOString() : undefined, skipped: this.skips.size, skipReason: [...this.skips.values()].at(-1) };
    delete this.stat.all;
    if (!this.skips.size) delete this.stat.skipReason;
  }

  // Not allowed, or a re-send past its margin (`all`): nothing sent for a
  // while. At the limit: no new text for a while.
  private pause(state: 'notAllowed' | 'over', behind: number, error?: string, all = state === 'notAllowed'): void {
    const until = this.now() + PAUSE_MS;
    if (all) this.pausedUntil = until;
    else this.overUntil = until;
    // Read again once the pause is over: the marks' usage says whether it may go on.
    this.marksDue = true;
    this.stat = { ...this.stat, state, behind, error, retryAt: new Date(until).toISOString(), ...(all && state === 'over' ? { all: true as const } : {}) };
    if (!all || state !== 'over') delete this.stat.all;
  }

  // Whether the backfill is stopped: the archive's text at BACKFILL_SHARE of
  // its limit or more, by the last usage heard (none heard, or a backend
  // older than 152, which has no such stop: not stopped).
  private backfillStopped(): boolean {
    const u = this.stat.usage;
    return u?.textTotal !== undefined && u.limit !== undefined && u.textTotal >= BACKFILL_SHARE * u.limit;
  }

  // Private now: nothing of it stays in Convex. Only one that may still
  // have text there (it was indexed, or Convex has a mark for it), once:
  // then it's cleared for good, not asked about every look or start.
  private async dropPrivate(b: ArchiveTextBackend, marks: Map<string, TextMark>, excluded: string[], uncleared: string[], now: number): Promise<void> {
    const mine = this.deps.mine?.();
    const due = new Set(uncleared);
    for (const id of excluded) if (marks.has(id)) due.add(id);
    let drops = DROPS_A_LOOK;
    // A refusal no longer due (cleared, or its mark gone from what Convex
    // reads) is over: a later one starts fresh.
    for (const id of this.dropLater.keys()) if (!due.has(id)) this.dropLater.delete(id);
    for (const id of due) {
      const later = this.dropLater.get(id);
      // Waiting, unless marks read since its refusal show Convex holds it as this runner's.
      const woken = later !== undefined && marks.has(id) && this.marksAt > later.at;
      if (mine && !mine.has(id)) continue;
      // "Nothing of this runner's there" is only ever what Convex said, after
      // a refusal: every mark read since (a cut-off read vouches for
      // nothing) and none of this runner's for it. Never from the cache
      // alone, which may be an hour old (a thread moved here since, a mark
      // dropped on `stale`): a refusal never clears, even the first.
      if (later && this.marksComplete && !marks.has(id) && this.marksAt > later.at) {
        await this.clearedPrivate(id, marks);
        continue;
      }
      if ((later?.until ?? 0) > now && !woken) continue;
      if (drops-- <= 0) break;
      const r = await this.drop(b, id, 0);
      if (r !== 'refused') await this.confirm(id, r);
      // Refused: tried again later, less and less often, and at the next
      // marks read that shows its mark; cleared above once one shows none.
      if (r === 'refused') {
        const tries = (later?.tries ?? 0) + 1;
        this.dropLater.set(id, { until: Math.round(now + dropWait(tries) * (0.5 + spread(id, tries) / 2)), tries, at: now });
        if (marks.has(id)) this.readMarksSoon(id, now);
        continue;
      }
      await this.clearedPrivate(id, marks);
    }
  }

  private async clearedPrivate(id: string, marks: Map<string, TextMark>): Promise<void> {
    this.dropLater.delete(id);
    this.dropRead.delete(id);
    marks.delete(id);
    await this.deps.source.cleared(id);
  }

  // A thread's drops due: what changed after it went up (`redo`, from where
  // it changed, the other runner's text before a move-in note included, if
  // a secret, a tool withheld or a rewind reaches it), and what this runner
  // uploaded and must upload again (its file read again from the start, or
  // older rules), only from its own start: the other runner's text before
  // its move-in note isn't this runner's to upload again, so it stays as
  // the other runner sent it (docs/archive-search-plan.md, stage 2).
  // Until the index has read all of its file (`whole`), where its move-in
  // note is isn't known, so where its own start is isn't either: only the
  // drop a redo asks for goes, and false says nothing of it is asked about
  // or sent (decision 2 of the stage 2 review, round 3).
  private async settle(b: ArchiveTextBackend, t: UploadState, marks: Map<string, TextMark>, now: number): Promise<boolean> {
    // Its drop refused (not this runner's thread as Convex sees it, so
    // nothing of this runner's is there to drop): tried again as a refusal
    // is. A mark of this runner's for it read from Convex since (marks are
    // read by runner, into a new cache) says Convex holds it as this
    // runner's now: tried then, whatever the tries.
    if (t.refusal?.drop && refused(t, now) && !(marks.has(t.id) && this.marksAt > t.refusal.at)) return false;
    let from = t.redo ?? Infinity;
    let again: number | undefined;
    if (t.whole) {
      const own = firstOwnSeq(t.movedIn);
      again = t.again;
      if (again) from = Math.min(from, own);
      const mark = marks.get(t.id);
      if (mark && (mark.rules ?? 0) < SCRUB_RULES_VERSION && mark.throughSeq >= own) from = Math.min(from, own);
    }
    if (from !== Infinity) {
      // Asked of the backend whatever the cached mark says, and to the end:
      // nothing the index no longer holds as it was may stay. Unless none
      // of it has ever been in Convex, as known for sure: the index never
      // built a stretch of it (`sent`, kept across its rebuilds, and given
      // Convex's marks when it's made again), Convex has no mark of this
      // runner's for it, and it didn't come from another runner (all of
      // its file read, and no move-in note): nothing to drop, no call.
      // (Only when every mark was read: one cut off at MARK_PAGES says nothing.)
      const never = this.marksComplete && t.whole && t.movedIn < 0 && t.sent < 0 && !marks.has(t.id);
      if (!never && !(await this.dropFrom(b, t.id, from, marks))) {
        await this.dropRefused(t, marks, now);
        return false;
      }
      if (t.refusal?.drop) {
        await this.deps.source.refusal(t.id, undefined);
        delete t.refusal;
      }
      if (t.redo !== undefined || again) await this.deps.source.clearRedo(t.id, t.redo, again);
    }
    return t.whole;
  }

  // False: refused, not this runner's thread.
  private async dropFrom(b: ArchiveTextBackend, id: string, from: number, marks: Map<string, TextMark>): Promise<boolean> {
    const r = await this.drop(b, id, from, true);
    if (r === 'refused') return false;
    await this.confirm(id, r);
    const mark = marks.get(id);
    // Kept at -1 with its `high` from 152 (what goes again is a re-send); gone before.
    const high = r.high ?? mark?.high;
    if (r.throughSeq < 0 && r.high === undefined) marks.delete(id);
    else marks.set(id, { threadId: id, throughSeq: r.throughSeq, ...(mark?.rules !== undefined ? { rules: mark.rules } : {}), ...(high !== undefined ? { high } : {}) });
    return true;
  }

  // A thread's drop refused: its cached mark stays (only a read replaces
  // it, so settle still finds the drop and its count goes on), and if it
  // has one, the marks are read again soon.
  private async dropRefused(t: UploadState, marks: Map<string, TextMark>, now: number): Promise<void> {
    await this.refuse(t, now, true);
    if (marks.has(t.id)) this.readMarksSoon(t.id, now);
  }

  // Once a thread for each stretch of its drop's refusals, whichever path
  // refused it: until a drop of it goes through (drop()).
  private readMarksSoon(id: string, now: number): void {
    if (this.dropRead.has(id)) return;
    this.dropRead.add(id);
    if (!this.marksSoon) this.marksSoon = now + DROP_MARKS_MS;
  }

  // Convex won't take the thread (or, `drop`, drop its text): remembered,
  // so it isn't asked every hour for ever, and seen as such for the rest of this look.
  private async refuse(t: UploadState, now: number, drop = false): Promise<void> {
    // Each kind counts its own: a drop refused after questions refused starts at its first wait.
    const tries = drop ? (t.refusal?.drop ? t.refusal.tries + 1 : 1) : !t.refusal?.drop ? (t.refusal?.tries ?? 0) + 1 : 1;
    const base = drop ? dropWait(tries) : (REFUSAL_FIRST_MS[tries - 1] ?? Math.min(REFUSAL_MAX_MS, REFUSAL_MS * 2 ** (tries - 1 - REFUSAL_FIRST_MS.length)));
    const wait = base * (0.5 + spread(t.id, tries) / 2);
    t.refusal = { seq: t.seq, tries, at: now, until: Math.round(now + wait), ...(drop ? { drop } : {}) };
    await this.deps.source.refusal(t.id, t.refusal);
  }

  // What's settled past its mark, within the look's share.
  private async send(b: ArchiveTextBackend, t: UploadState, marks: Map<string, TextMark>, share: { live: number; backfill: number; asks: number }, now: number): Promise<void> {
    let from = this.firstToSend(t, marks);
    const l = this.live.get(t.id);
    if (t.settled < from) {
      if (l?.turnEnded) this.live.delete(t.id);
      this.waiting.delete(t.id);
      return;
    }
    const maxFile = this.deps.limits?.maxFile ?? MAX_FILE;
    const key = l ? 'live' : 'backfill';
    // New text may go: not paused at the limit, and a live thread or the
    // backfill not stopped. Otherwise only text Convex held before (up to
    // its mark's `high`) goes again: a redo isn't held back by the limit.
    // Asked again each stretch: the backfill stops as soon as an answer's usage says so.
    const fresh = () => now >= this.overUntil && (l !== undefined || !this.backfillStopped());
    const high = () => marks.get(t.id)?.high ?? -1;
    // A thread with no mark cached that Convex may hold text of (`sent`:
    // after a stale answer, or one moved back here) is asked about first,
    // new text or not: its re-send waits for no reload of the marks. One
    // never sent has nothing to send again, so isn't asked while it waits.
    // Only one with text of this runner's own (past what a move brought) to
    // send again, and not again while it says no mark and nothing changed.
    const askFirst = () => !marks.has(t.id) && t.sent >= firstOwnSeq(t.movedIn) && this.noMark.get(t.id) !== t.sent && (this.asked.get(t.id) ?? 0) <= now;
    const last = () => (fresh() || askFirst() ? t.settled : Math.min(t.settled, high()));
    while (from <= last()) {
      if (share[key] <= 0) return;
      if (this.isPrivate(t.id)) return;
      // Still being worked on: a stretch under a megabyte waits, up to HOLD_MS
      // from its first text, unless its turn ended with enough to be worth a
      // file. One held and no more since isn't built again.
      const holding = l !== undefined && now - l.since < HOLD_MS;
      const w = this.waiting.get(t.id);
      if (holding && w && w.from === from && w.to === last() && !(l.turnEnded && w.chars >= TURN_CHARS)) return;
      // Nothing of a thread Convex won't take is uploaded: one with no mark
      // is asked first. Each question counts against the look's share,
      // whatever comes of it, so no look asks about every thread.
      if (!marks.has(t.id) && (this.asked.get(t.id) ?? 0) <= now) {
        if (share.asks <= 0) return;
        share.asks--;
        share[key]--;
        if (!(await this.ask(b, t, marks, now))) return;
        if (!marks.has(t.id)) this.noMark.set(t.id, t.sent);
        if (share[key] <= 0) return;
      }
      from = this.firstToSend(t, marks);
      if (from > last()) break;
      const c = await this.deps.source.chunk({ threadId: t.id, from, to: last(), maxChars: this.deps.limits?.chunkChars ?? CHUNK_CHARS, maxBlock: MAX_BLOCK, maxFile, maxEvent: this.deps.limits?.maxEvent ?? MAX_EVENT });
      if (!c) return;
      if ('fault' in c) throw new ThreadFault(`its text couldn't be built: ${c.fault}`);
      if (holding && !c.full && !(l.turnEnded && c.chars >= TURN_CHARS)) {
        this.waiting.set(t.id, { from, to: last(), chars: c.chars });
        return;
      }
      this.waiting.delete(t.id);
      // Checked on the bytes, before any goes: the route refuses one over.
      for (const f of c.files) if (f.length > maxFile) throw new ThreadFault(`a file of ${f.length} bytes, over ${maxFile}`);
      // Private since the stretch was built: it doesn't go.
      if (this.isPrivate(t.id)) return;
      const gap = from > (marks.get(t.id)?.throughSeq ?? -1) + 1;
      // Counted before it goes, so a fault in the upload still counts.
      share[key]--;
      const resend = c.toSeq <= high();
      const answer = await this.upload(b, t.id, c, gap, resend);
      if ('closed' in answer) {
        this.closedUntil.set(t.id, now + CLOSED_MS);
        // Being cleared: Convex holds nothing of it any more, as after a drop to -1.
        await this.confirm(t.id, { throughSeq: -1 });
        return;
      }
      if ('notAllowed' in answer) throw new NotAllowed('not allowed');
      if ('over' in answer) throw Object.assign(new AtLimit(resend ? "past the archive's re-send margin" : "at the archive's storage limit or this runner's allowance", resend), { data: { kind: 'retryLater' } });
      if ('refused' in answer) throw new ThreadFault(`the archive refused it: ${answer.refused}`);
      if ('stale' in answer) {
        // Convex's mark isn't what was cached (an answer lost, another
        // runner's): asked again, so its rules and what it holds are what
        // Convex says, and the index hears of it (TextSource.sent).
        // The index hears at once that none of it is vouched for (`cov` 0),
        // whatever comes of this look.
        marks.delete(t.id);
        this.asked.delete(t.id);
        this.noMark.delete(t.id);
        await this.deps.source.sent([[t.id, answer.throughSeq]], true);
        await this.confirm(t.id, answer);
      } else {
        // The stretch touched whatever the mark did: the same stretch again (inv 3).
        await this.confirm(t.id, answer, { from: c.fromSeq, to: c.toSeq });
        const h = answer.high ?? marks.get(t.id)?.high;
        marks.set(t.id, { threadId: t.id, throughSeq: answer.throughSeq, rules: c.rules, ...(h !== undefined ? { high: h } : {}) });
        if (answer.usage) this.stat.usage = answer.usage;
      }
      from = this.firstToSend(t, marks);
    }
    if (from <= t.settled || !l) return;
    if (l.turnEnded) this.live.delete(t.id);
    else l.since = now;
  }

  // A thread with no mark here: Convex's mark for it, before any of it
  // goes (one moved here, or a mark not read yet). False: it won't take it.
  private async ask(b: ArchiveTextBackend, t: UploadState, marks: Map<string, TextMark>, now: number): Promise<boolean> {
    const a = await b.thread(t.id);
    if ('refused' in a) {
      // Remembered, not left for an hour: its drops never wait on this.
      // On the question's own schedule, whatever came before: asked only
      // once no drop is due (settle), so a drop refused before is over.
      await this.refuse(t, now);
      return false;
    }
    if ('closed' in a) {
      this.closedUntil.set(t.id, now + CLOSED_MS);
      await this.confirm(t.id, { throughSeq: -1 });
      return false;
    }
    this.closedUntil.delete(t.id);
    await this.confirm(t.id, a);
    if (t.refusal) {
      await this.deps.source.refusal(t.id, undefined);
      delete t.refusal;
    }
    this.asked.set(t.id, now + MARKS_MS);
    // A mark at -1 (152: its text dropped, `high` kept) is still Convex's
    // word for it: kept, so what goes again counts as a re-send.
    if (a.throughSeq < 0 && a.high === undefined) return true;
    marks.set(t.id, { threadId: t.id, throughSeq: a.throughSeq, ...(a.rules !== undefined ? { rules: a.rules } : {}), ...(a.high !== undefined ? { high: a.high } : {}) });
    if (a.throughSeq < 0) return true;
    await this.deps.source.sent([[t.id, a.throughSeq]]);
    // Uploaded under older rules: dropped (from this runner's own start) before more goes.
    const own = firstOwnSeq(t.movedIn);
    if ((a.rules ?? 0) < SCRUB_RULES_VERSION && a.throughSeq >= own && !(await this.dropFrom(b, t.id, own, marks))) {
      await this.dropRefused(t, marks, now);
      return false;
    }
    return true;
  }

  // Takes out a thread's text from `from` on, every page of it, before anything forgets it should.
  private async drop(b: ArchiveTextBackend, id: string, from: number, keep = false): Promise<{ throughSeq: number; high?: number } | 'refused'> {
    for (let i = 0; i < DROP_CALLS; i++) {
      const r = await b.dropText(id, from, keep || undefined);
      if ('refused' in r) return 'refused';
      // Each page has lowered Convex's mark already: the index hears of it
      // now, so a later page failing doesn't leave it thinking Convex holds more.
      if (r.more) await this.confirm(id, r);
      if (!r.more) {
        this.dropRead.delete(id);
        return r;
      }
    }
    throw new Error(`dropping a thread's archive text didn't finish in ${DROP_CALLS} calls`);
  }

  private async upload(b: ArchiveTextBackend, threadId: string, c: BuiltChunk, gap: boolean, resend = false): Promise<AddTextAnswer> {
    const files: TextFile[] = [];
    let bytes = 0;
    let answer: AddTextAnswer;
    try {
      // A fresh URL for each file, each time: a ticket is good for an hour, and a sleep outlasts it.
      // At the limit (the ticket's, or the route's as the file arrives,
      // counted at its size): a re-send's past its margin pauses every send,
      // as too many uploads this hour does; new text's only new text.
      const atLimit = (e: unknown) => Object.assign(new AtLimit((e as Error)?.message ?? 'at the limit', resend || kindOf(e) === 'rateLimited'), { data: { kind: 'retryLater' } });
      for (const f of c.files) {
        let url: string;
        try {
          url = await b.uploadUrl(resend ? { threadId, toSeq: c.toSeq } : undefined, f.length);
        } catch (e) {
          if (kindOf(e) === 'forbidden') throw new NotAllowed('not allowed');
          if (isLater(e)) throw atLimit(e);
          throw e;
        }
        let storageId: string;
        try {
          storageId = await b.upload(url, f);
        } catch (e) {
          if (isLater(e)) throw atLimit(e);
          throw e;
        }
        files.push({ storageId, sha256: this.deps.sha256(f) });
        bytes += f.length;
      }
      try {
        answer = await b.addText({ threadId, fromSeq: c.fromSeq, toSeq: c.toSeq, rules: c.rules, format: ARCHIVE_FORMAT, events: c.events, files, ...(gap ? { gap: true } : {}) });
      } catch (e) {
        // Its uploads gone before they were named (a re-send's file goes an
        // hour after it came; a sleep outlasts that): that thread's, not the pass's.
        if (kindOf(e) === 'forbidden') throw new ThreadFault(`its uploads were gone before they were recorded: ${(e as Error)?.message ?? e}`);
        throw e;
      }
    } catch (e) {
      // What went up of a stretch that didn't: deleted now (only an upload
      // no stretch names is, so an answer lost after it was recorded loses nothing).
      if (files.length) await b.discard(files.map((f) => f.storageId)).catch(() => undefined);
      throw e;
    }
    if ('ok' in answer) {
      this.stat.sent += files.length;
      this.stat.bytes += bytes;
    }
    return answer;
  }

  // One of Convex's answers about a thread, to the index (TextSource.confirm).
  private async confirm(id: string, a: { throughSeq: number } & MarkExtra, stretch?: { from: number; to: number }): Promise<void> {
    await this.deps.source.confirm([confirmOf(id, a)], stretch ? { stretch: { id, ...stretch } } : {});
  }

  private async loadMarks(b: ArchiveTextBackend): Promise<void> {
    const marks = new Map<string, TextMark>();
    let cursor: string | undefined;
    let complete = false;
    for (let page = 0; page < MARK_PAGES; page++) {
      const r = await b.marks(cursor);
      for (const m of r.marks) marks.set(m.threadId, m);
      if (r.usage) this.stat.usage = r.usage;
      if (!r.next) {
        complete = true;
        break;
      }
      cursor = r.next;
    }
    this.marksComplete = complete;
    if (!complete && !this.stat.tooManyMarks) this.deps.log.warn('archive upload: Convex holds text of more threads than are read at once, so the search index there may miss some, or not start', { read: marks.size });
    this.stat.tooManyMarks = complete ? undefined : marks.size;
    this.marksSoon = 0;
    this.usageAt = this.now();
    // The index looks for a value learned later in what Convex holds.
    if (marks.size) await this.deps.source.sent([...marks.values()].map((m) => [m.threadId, m.throughSeq]));
    await this.deps.source.confirm(
      [...marks.values()].map((m) => confirmOf(m.threadId, m)),
      complete ? { complete } : {},
    );
    this.marks = marks;
    this.marksAt = this.now();
    this.marksDue = false;
    this.asked.clear();
  }

  // The usage alone, where the backend has it (152): what a pause's end or
  // the backfill's stop waits on, without reading every mark again.
  private async loadUsage(b: ArchiveTextBackend): Promise<void> {
    if (!b.usage) return this.loadMarks(b);
    this.stat.usage = await b.usage();
    this.usageAt = this.now();
    this.marksDue = false;
  }

  private failed(e: unknown): void {
    if (e instanceof NotAllowed) return this.pause('notAllowed', this.stat.behind);
    if (isLater(e)) return this.pause('over', this.stat.behind, (e as Error)?.message, true);
    const wait = Math.min(RETRY_MAX_MS, RETRY_MS * 2 ** this.failures++);
    this.failUntil = this.now() + wait;
    const error = (e as Error)?.message ?? String(e);
    this.deps.log.warn('archive upload failed', { error });
    // What the backend has may not be what's cached (an answer lost): read again.
    this.marks = undefined;
    this.stat = { ...this.stat, state: 'error', error, retryAt: new Date(this.failUntil).toISOString() };
  }
}

function confirmOf(id: string, a: { throughSeq: number } & MarkExtra): Confirm {
  return { id, through: a.throughSeq, ...(a.high !== undefined ? { high: a.high } : {}), ...(a.rev !== undefined ? { rev: a.rev } : {}), ...(a.holes ? { holes: a.holes } : {}), ...(a.num !== undefined ? { num: a.num } : {}) };
}

// Whether Convex's refusal of a thread still stands: until its time, or an
// hour after it was asked once the thread has new events.
function refused(t: UploadState, now: number): boolean {
  const r = t.refusal;
  if (!r || r.until <= now) return false;
  return t.seq <= r.seq || now < r.at + REFUSAL_MOVED_MS;
}

// A drop refusal's wait at its `tries`th (DROP_REFUSAL_MS, then a day doubling to 16).
function dropWait(tries: number): number {
  return DROP_REFUSAL_MS[tries - 1] ?? Math.min(REFUSAL_MAX_MS, REFUSAL_MS * 2 ** (tries - 1 - DROP_REFUSAL_MS.length));
}

// A number in [0, 1) from a thread and a try, the same each time: spreads retries.
function spread(id: string, tries: number): number {
  let h = 2166136261;
  for (const ch of `${id}:${tries}`) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
  return (h >>> 0) / 2 ** 32;
}

function kindOf(e: unknown): unknown {
  return (e as { data?: { kind?: unknown } } | null)?.data?.kind;
}

// Over the archive's allowance or cap, or too many uploads this hour (a 429
// from the route, convexUploader's retryLater; or the backend's own).
function isLater(e: unknown): boolean {
  const kind = kindOf(e);
  return kind === 'retryLater' || kind === 'rateLimited' || /"kind"\s*:\s*"(retryLater|rateLimited)"/.test(String((e as Error | null)?.message ?? ''));
}

// The route refusing a file for good (403, 413: convexUploader's tooMany),
// or the backend refusing a stretch's arguments: that thread's, not the rest's.
function isThreadFault(e: unknown): boolean {
  const kind = kindOf(e);
  return kind === 'tooMany' || kind === 'badArgs';
}

/** tb status's line. */
export function formatArchiveUpload(s: UploadStatus): string {
  const mb = (n: number) => `${(n / 1024 / 1024).toFixed(1)} MiB`;
  const total = s.usage?.textTotal ?? s.usage?.total;
  const limit = s.usage ? (s.usage.limit ?? s.usage.cap) : undefined;
  const index = s.usage?.total !== undefined && s.usage.textTotal !== undefined ? s.usage.total - s.usage.textTotal : 0;
  const usage = total === undefined || limit === undefined ? '' : index ? `; ${mb(total)} of text and ${mb(index)} of search index in use, of the archive's ${mb(limit)} storage limit` : `; ${mb(total)} of the archive's ${mb(limit)} storage limit in use`;
  const skipped = s.skipped ? `, ${s.skipped} left for an hour (${s.skipReason ?? 'refused'})` : '';
  const sent = `${s.sent} files (${mb(s.bytes)}) sent since start, ${s.behind} threads behind${skipped}`;
  switch (s.state) {
    case 'off':
      return '  archive upload: off';
    case 'tooOld':
      return '  archive upload: waiting, the Convex backend is too old for it (it deploys with the next update)';
    case 'starting':
      return '  archive upload: waiting for sync';
    case 'held':
      return `  archive upload: waiting until ${s.retryAt ?? 'soon'} for secret values still being read since the start (drops still go); ${sent}`;
    case 'notAllowed':
      return "  archive upload: waiting, the main Mac hasn't allowed this runner to upload archive text (archive:allowTextUploads)";
    case 'over':
      if (s.all) return `  archive upload: paused until ${s.retryAt ?? 'later'} (${s.error ?? "at the archive's limit"}), re-sends too, drops go on (tb archive limits raises the limit); ${sent}${usage}`;
      return `  archive upload: new text paused at the archive's limit (or this runner's allowance) until ${s.retryAt ?? 'later'}, re-sends and drops go on (tb archive limits raises it); ${sent}${usage}`;
    case 'stopped':
      return `  archive upload: backfill stopped, text is at ${Math.round(BACKFILL_SHARE * 100)}% of the archive's limit or more, live threads and re-sends go on (tb archive limits raises it); ${sent}${usage}`;
    case 'error':
      return `  archive upload: failing (${s.error ?? 'unknown'}), trying again at ${s.retryAt ?? 'soon'}; ${sent}${usage}`;
    default:
      return `  archive upload: ${sent}${usage}`;
  }
}

