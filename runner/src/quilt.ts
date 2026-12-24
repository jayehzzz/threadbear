// The quilt: squares the user earns as they go (docs/protocol/quilt.md, which
// lists them). This works out which are earned and keeps them for good in
// quilt.json; the desktop app draws them.
//
// Two halves:
//   - workOut, a pure reading of the threads' records, run again whenever one
//     begins or a turn ends. It says what they earn now, never what's lost.
//   - Quilt, the ledger, where a square only moves on (moveSquare). The
//     squares records can't show (the Inbox emptied, a week's allowance gone)
//     are earned here as they happen.
// Everything is a no-op while the experiment is off, and nothing here may
// throw into the runner: it's called from the middle of its work.
import fs from 'node:fs';
import type { Clock, TimerHandle } from './clock.ts';
import type { Logger } from './log.ts';
import type { Notification, ThreadActivity } from './runner.ts';
import type { ThreadRecord } from './store.ts';
import { ErrorCode, RpcError, type Account } from './protocol.ts';
import { atomicWriteFileSync } from './fsutil.ts';
import { inboxStep, NEW_WATCH } from './inbox-empty.ts';
import { findFirsts, fromAway, writesPlugin } from './quilt-scan.ts';

const DAY_MS = 86_400_000;
const MONTH_MS = 30 * DAY_MS;
const UNTOUCHED_MS = 2 * 3_600_000;
const NIGHT_ENDS = 6;
const WORK_AFTER_MS = 2_000;
const INBOX_LOOK_AFTER_MS = 1_000;
// A start is busy enough without a look through every old event.
const SCAN_AFTER_START_MS = 60_000;

const THREAD_COUNTS = [100, 1_000, 5_000, 10_000];
const DAY_RUNS = [30, 100];
const BUSY_DAY = 100;
const AGENTS = 5;

const own = (name: string) => `threadbear.${name}`;
const threadSquare = (n: number) => own(`threads-${n}`);

// Every square, in the quilt's order.
const SQUARES: readonly string[] = [
  ...THREAD_COUNTS.map(threadSquare),
  ...DAY_RUNS.map((n) => own(`days-${n}`)),
  ...['day-100', 'agents-5', 'night', 'away', 'month', 'max', 'allowance', 'plugin', 'asleep', 'inbox'].map(own),
];

// ---- what the records earn ---------------------------------------------------

export type QuiltThread = Pick<ThreadRecord, 'id' | 'provider' | 'createdAt' | 'lastActivityAt'> & Partial<Pick<ThreadRecord, 'startedBy' | 'sample' | 'effort' | 'effortInUse'>>;
type Progress = { have: number; of: number };
type QuiltStats = { threads: number; daysInARow: number; mostInADay: number; agents: number };

export type Facts = {
  threads: readonly QuiltThread[];
  now: number;
  // The most threads this runner has been given or counted before.
  countGiven: number;
  // Threads the user started on each day, as last kept: a deleted thread's
  // day still counts.
  days: Readonly<Record<string, number>>;
};

export type WorkedOut = { earned: Map<string, string>; progress: Map<string, Progress>; stats: QuiltStats; days: Record<string, number> };

export function workOut(f: Facts): WorkedOut {
  const real = f.threads
    .filter((t) => !t.sample)
    .map((t) => ({ t, at: Date.parse(t.createdAt) }))
    .filter((x) => Number.isFinite(x.at))
    .sort((a, b) => a.at - b.at);
  const mine = real.filter((x) => !x.t.startedBy);
  const now = new Date(f.now).toISOString();
  const earned = new Map<string, string>();
  const progress = new Map<string, Progress>();
  const earn = (id: string, at: string | undefined) => {
    if (at !== undefined && !earned.has(id)) earned.set(id, at);
  };
  const countTo = (id: string, have: number, of: number, at: () => string | undefined) => {
    if (have >= of) earn(id, at() ?? now);
    else progress.set(id, { have, of });
  };

  const threads = Math.max(f.countGiven, real.length);
  for (const of of THREAD_COUNTS) countTo(threadSquare(of), threads, of, () => real[of - 1]?.t.createdAt);

  const counted: Record<string, number> = {};
  const firstOn = new Map<string, string>();
  const agents = new Set<string>();
  for (const { t, at } of mine) {
    const day = dayOf(at);
    counted[day] = (counted[day] ?? 0) + 1;
    if (!firstOn.has(day)) firstOn.set(day, t.createdAt);
    if (counted[day] === BUSY_DAY) earn(own('day-100'), t.createdAt);
    agents.add(t.provider);
    if (agents.size === AGENTS) earn(own('agents-5'), t.createdAt);
    if (new Date(at).getHours() === 3) earn(own('night'), t.createdAt);
    if (Date.parse(t.lastActivityAt) - at >= MONTH_MS) earn(own('month'), t.lastActivityAt);
    if ((t.effortInUse ?? t.effort) === 'max') earn(own('max'), t.lastActivityAt);
  }
  const days: Record<string, number> = { ...f.days };
  for (const [day, n] of Object.entries(counted)) days[day] = Math.max(days[day] ?? 0, n);

  const { runs, current } = dayRuns(days, f.now);
  for (const of of DAY_RUNS) {
    const day = runs.get(of);
    if (day) earn(own(`days-${of}`), firstOn.get(day) ?? now);
    else progress.set(own(`days-${of}`), { have: current, of });
  }
  const mostInADay = Math.max(0, ...Object.values(days));
  countTo(own('day-100'), mostInADay, BUSY_DAY, () => undefined);
  countTo(own('agents-5'), agents.size, AGENTS, () => undefined);
  return { earned, progress, stats: { threads, daysInARow: current, mostInADay, agents: agents.size }, days };
}

// The computer's own day, as 2026-12-22.
function dayOf(at: number): string {
  const d = new Date(at);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

const previousDay = (day: string) => new Date(Date.parse(`${day}T00:00:00Z`) - DAY_MS).toISOString().slice(0, 10);

// The day each of DAY_RUNS was first reached, and the run still going: up to
// today, or to yesterday until today's first thread.
function dayRuns(days: Readonly<Record<string, number>>, now: number): { runs: Map<number, string>; current: number } {
  const runs = new Map<number, string>();
  const lengths = new Map<string, number>();
  for (const day of Object.keys(days).sort()) {
    const n = (lengths.get(previousDay(day)) ?? 0) + 1;
    lengths.set(day, n);
    if (DAY_RUNS.includes(n) && !runs.has(n)) runs.set(n, day);
  }
  const today = dayOf(now);
  return { runs, current: lengths.get(today) ?? lengths.get(previousDay(today)) ?? 0 };
}

// ---- a square's life -----------------------------------------------------------

// No square: not earned. Then earned, shown and seen, each with its time.
export type Square = { at: string; shownAt?: string; seenAt?: string };
export type Move = 'earn' | 'earnQuietly' | 'show' | 'see';

/** The square after a move, or undefined when it changes nothing. It never goes back. */
export function moveSquare(was: Square | undefined, move: Move, at: string, now = at): Square | undefined {
  switch (move) {
    case 'earn':
      return was ? undefined : { at };
    case 'earnQuietly':
      return was ? undefined : { at, shownAt: now, seenAt: now };
    case 'show':
      return was && !was.shownAt ? { ...was, shownAt: at } : undefined;
    case 'see':
      return was && !was.seenAt ? { ...was, shownAt: was.shownAt ?? at, seenAt: at } : undefined;
  }
}

// ---- the ledger ------------------------------------------------------------------

export type QuiltAnswer =
  | { on: false }
  | { on: true; squares: ({ id: string; progress?: Progress } & Partial<Square>)[]; stats: QuiltStats };

export type QuiltDeps = {
  file: string;
  clock: Clock;
  log: Logger;
  on: () => boolean;
  threads: () => readonly QuiltThread[];
  eventsFile: (threadId: string) => string;
  // How many threads the Inbox has, or undefined when that can't be told yet
  // (Runner.inboxCount, which "or if inbox empties" goes by too).
  inboxCount: () => number | undefined;
  // Since the last key press or mouse move (presence.ts), if it can be read.
  idleMs: () => Promise<number | undefined>;
  publish: (n: Notification) => void;
};

// quilt.json. A newer runner's keeps whatever this one doesn't know, and so
// does a square of someone else's.
type Ledger = { version: number; threads: number; days: Record<string, number>; scanned?: true; squares: Record<string, unknown> };

const INBOX_SLEEPER = 'quilt';

export class Quilt {
  private deps: QuiltDeps;
  // Undefined until the app first asks: only it knows how many threads there
  // are across every runner, and what's earned by then is past.
  private ledger?: Ledger;
  private countGiven = 0;
  private wasOn: boolean;
  private known = new Set<string>();
  private inboxWatch = NEW_WATCH;
  private workTimer?: TimerHandle;
  private inboxTimer?: TimerHandle;
  private scanTimer?: TimerHandle;
  private scan?: Promise<void>;
  private stopped = false;

  constructor(deps: QuiltDeps) {
    this.deps = deps;
    this.wasOn = deps.on();
    this.ledger = this.read();
  }

  // Once the runner is up: finishes a look through old events that was cut short.
  start(): void {
    this.scanTimer = this.deps.clock.setTimeout(() => this.startScan(), SCAN_AFTER_START_MS);
  }

  stop(): void {
    this.stopped = true;
    this.workTimer?.cancel();
    this.inboxTimer?.cancel();
    this.scanTimer?.cancel();
  }

  // The look through old events under way, for tests.
  async scanned(): Promise<void> {
    await this.scan;
  }

  // ---- what the app asks

  answer(count?: number): QuiltAnswer {
    this.countGiven = Math.max(this.countGiven, count ?? 0);
    this.heedSwitch();
    if (!this.deps.on()) return { on: false };
    const { answer, changed } = this.work();
    if (changed) this.tell(answer);
    return answer;
  }

  mark(move: 'show' | 'see', ids: readonly string[]): QuiltAnswer {
    if (!this.deps.on()) return { on: false };
    const now = this.isoNow();
    const { answer, changed } = this.work(() => ids.filter((id) => SQUARES.includes(id) && this.move(id, move, now)).length > 0);
    if (changed) this.tell(answer);
    return answer;
  }

  // ---- what the runner says

  hear(n: Notification): void {
    this.guard('a change', () => {
      switch (n.method) {
        case 'thread.event': {
          const e = n.params.event as PersistedEventLike;
          if (fromAway(e)) this.earnNow('away');
          else if (writesPlugin(e)) this.earnNow('plugin');
          return;
        }
        case 'thread.updated':
          if (!this.known.has(n.params.thread.id)) this.workSoon();
          this.lookAtInboxSoon();
          return;
        case 'remoteThreads.updated':
          this.lookAtInboxSoon();
          return;
        case 'accounts.updated':
          if (!this.isEarned('allowance') && n.params.accounts.some((a) => weekIsGone(a, this.deps.clock.now()))) this.earnNow('allowance');
          return;
        case 'settings.updated':
          this.heedSwitch();
          return;
        default:
      }
    });
  }

  turnEnded(a: ThreadActivity): void {
    if (a.kind !== 'turn.end') return;
    this.guard('a turn ending', () => {
      this.workSoon();
      if (a.outcome === 'completed') void this.checkAsleep().catch((e: unknown) => this.failed('the hours asleep', e));
    });
  }

  // ---- earning

  private isLive(): boolean {
    return !this.stopped && this.ledger !== undefined && this.deps.on();
  }

  private isEarned(name: string): boolean {
    return this.square(own(name)) !== undefined;
  }

  // Cheap checks first: this runs on every event of every thread.
  private earnNow(name: string): void {
    if (this.isEarned(name) || !this.isLive()) return;
    const { answer, changed } = this.work(() => this.move(own(name), 'earn', this.isoNow()));
    if (changed) this.tell(answer);
  }

  private async checkAsleep(): Promise<void> {
    if (this.isEarned('asleep') || new Date(this.deps.clock.now()).getHours() >= NIGHT_ENDS || !this.isLive()) return;
    const idle = await this.deps.idleMs();
    if (idle !== undefined && idle >= UNTOUCHED_MS) this.earnNow('asleep');
  }

  private lookAtInboxSoon(): void {
    if (this.inboxTimer || this.isEarned('inbox') || !this.isLive()) return;
    this.lookAtInboxIn(INBOX_LOOK_AFTER_MS);
  }

  private lookAtInboxIn(ms: number): void {
    this.inboxTimer = this.deps.clock.setTimeout(() => {
      this.inboxTimer = undefined;
      this.guard('the Inbox', () => this.lookAtInbox());
    }, ms);
  }

  // The same steps as "or if inbox empties", with the quilt as the one thing
  // waiting for it.
  private lookAtInbox(): void {
    if (this.isEarned('inbox') || !this.isLive()) return;
    const now = this.deps.clock.now();
    const step = inboxStep(this.inboxWatch, { now, count: this.deps.inboxCount(), sleepers: [{ id: INBOX_SLEEPER }] });
    this.inboxWatch = step.watch;
    if (step.wake) this.earnNow('inbox');
    else if (step.recheckAt !== undefined) this.lookAtInboxIn(Math.max(0, step.recheckAt - now));
  }

  private workSoon(): void {
    if (this.workTimer || !this.isLive()) return;
    this.workTimer = this.deps.clock.setTimeout(() => {
      this.workTimer = undefined;
      this.guard('the squares', () => {
        if (!this.isLive()) return;
        const { answer, changed } = this.work();
        if (changed) this.tell(answer);
      });
    }, WORK_AFTER_MS);
  }

  private heedSwitch(): void {
    const on = this.deps.on();
    if (this.stopped || on === this.wasOn) return;
    this.wasOn = on;
    if (!on) this.tell({ on: false });
    // Nobody has asked, so there's no app to tell and no count to start from.
    else if (this.ledger || this.countGiven) {
      this.tell(this.work().answer);
      this.startScan();
    }
  }

  // Works everything out, keeps it, and says whether a square moved. `also`
  // is a move of its own to make on the way.
  private work(also?: () => boolean): { answer: QuiltAnswer; changed: boolean } {
    const first = this.ledger === undefined;
    const ledger = (this.ledger ??= { version: 1, threads: 0, days: {}, squares: {} });
    const before = JSON.stringify(ledger);
    const threads = this.deps.threads();
    this.known = new Set(threads.map((t) => t.id));
    const w = workOut({ threads, now: this.deps.clock.now(), countGiven: Math.max(ledger.threads, this.countGiven), days: ledger.days });
    ledger.threads = w.stats.threads;
    ledger.days = w.days;
    const now = this.isoNow();
    const reached = THREAD_COUNTS.map(threadSquare).filter((id) => w.earned.has(id) || this.square(id));
    const top = reached.pop();
    let changed = false;
    for (const [id, at] of w.earned) changed = this.move(id, first && id !== top ? 'earnQuietly' : 'earn', at) || changed;
    // Only the highest count is left to celebrate.
    for (const id of reached) changed = this.move(id, 'see', now) || changed;
    changed = also?.() || changed;
    if (JSON.stringify(ledger) !== before) this.save();
    if (first) this.startScan();
    const squares = SQUARES.map((id) => {
      const s = this.square(id);
      const progress = s ? undefined : w.progress.get(id);
      return { id, ...(s ? { at: s.at, ...(s.shownAt ? { shownAt: s.shownAt } : {}), ...(s.seenAt ? { seenAt: s.seenAt } : {}) } : {}), ...(progress ? { progress } : {}) };
    });
    return { answer: { on: true, squares, stats: w.stats }, changed };
  }

  private square(id: string): Square | undefined {
    const s = this.ledger?.squares[id] as Square | undefined;
    return s && typeof s === 'object' && typeof s.at === 'string' ? s : undefined;
  }

  private move(id: string, move: Move, at: string): boolean {
    const next = moveSquare(this.square(id), move, at, this.isoNow());
    if (!next || !this.ledger) return false;
    this.ledger.squares[id] = next;
    return true;
  }

  // ---- old events, once

  private startScan(): void {
    if (this.scan || !this.isLive() || this.ledger?.scanned) return;
    this.scan = this.runScan()
      .catch((e: unknown) => this.failed('old events', e))
      .finally(() => {
        this.scan = undefined;
      });
  }

  private async runScan(): Promise<void> {
    const began = this.deps.clock.now();
    const files = this.deps.threads().filter((t) => !t.sample).map((t) => ({ file: this.deps.eventsFile(t.id), createdAt: t.createdAt }));
    const found = await findFirsts(files, () => !this.isLive());
    if (!found || !this.isLive() || !this.ledger) return;
    this.ledger.scanned = true;
    const { answer, changed } = this.work(() => {
      const away = found.away !== undefined && this.move(own('away'), 'earnQuietly', found.away);
      const plugin = found.plugin !== undefined && this.move(own('plugin'), 'earnQuietly', found.plugin);
      return away || plugin;
    });
    this.save();
    this.deps.log.info('quilt: looked through old events', { threads: files.length, ms: this.deps.clock.now() - began, found: Object.keys(found) });
    if (changed) this.tell(answer);
  }

  // ---- the file, and the rest

  private read(): Ledger | undefined {
    let text: string;
    try {
      text = fs.readFileSync(this.deps.file, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') this.failed('quilt.json', e);
      return undefined;
    }
    try {
      const raw = JSON.parse(text) as Partial<Ledger> | null;
      const isMap = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
      if (!isMap(raw) || !isMap(raw.squares)) throw new Error('not a ledger');
      const days = Object.entries(isMap(raw.days) ? raw.days : {}).filter((d): d is [string, number] => /^\d{4}-\d{2}-\d{2}$/.test(d[0]) && typeof d[1] === 'number' && d[1] > 0);
      return { ...raw, version: raw.version ?? 1, threads: typeof raw.threads === 'number' ? raw.threads : 0, days: Object.fromEntries(days), squares: raw.squares };
    } catch (e) {
      // Kept to look at: what was earned may still be read out of it.
      this.failed('quilt.json', e);
      try {
        fs.renameSync(this.deps.file, `${this.deps.file}.unreadable-${this.deps.clock.now()}`);
      } catch (moveError) {
        this.failed('quilt.json', moveError);
      }
      return undefined;
    }
  }

  private save(): void {
    try {
      atomicWriteFileSync(this.deps.file, `${JSON.stringify(this.ledger, null, 1)}\n`);
    } catch (e) {
      this.failed('saving quilt.json', e);
    }
  }

  private tell(params: QuiltAnswer): void {
    if (!this.stopped) this.deps.publish({ method: 'quilt.updated', params });
  }

  private isoNow(): string {
    return new Date(this.deps.clock.now()).toISOString();
  }

  private guard(what: string, fn: () => void): void {
    if (this.stopped) return;
    try {
      fn();
    } catch (e) {
      this.failed(what, e);
    }
  }

  private failed(what: string, e: unknown): void {
    this.deps.log.error(`quilt: ${what} failed`, { error: String(e) });
  }
}

type PersistedEventLike = Parameters<typeof fromAway>[0];

// A login whose weekly allowance reads as gone, in the week it's for.
function weekIsGone(a: Account, now: number): boolean {
  if (!a.usage || a.usage.stale) return false;
  return a.usage.windows.some((w) => w.kind === 'weekly' && w.remainingPercent < 1 && !(w.resetsAt && Date.parse(w.resetsAt) <= now));
}

const bad = (message: string) => new RpcError(ErrorCode.badParams, message);

export function quiltMethods(quilt: Quilt): Record<string, (p: Record<string, unknown>) => QuiltAnswer> {
  const mark = (move: 'show' | 'see') => (p: Record<string, unknown>) => {
    if (!Array.isArray(p.ids)) throw bad('ids is the list of squares.');
    return quilt.mark(move, p.ids.filter((id): id is string => typeof id === 'string'));
  };
  return {
    'quilt.get': (p) => {
      if (p.threads !== undefined && !(Number.isSafeInteger(p.threads) && (p.threads as number) >= 0)) throw bad('threads is how many there are.');
      return quilt.answer(p.threads as number | undefined);
    },
    'quilt.shown': mark('show'),
    'quilt.seen': mark('see'),
  };
}
