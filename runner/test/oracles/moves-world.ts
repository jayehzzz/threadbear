// The world moves.oracle.ts drives: two runners' Moves (src/moves.ts) against
// the backend's own move functions in memory (convex/moves.ts through
// test/helpers/convex-memory.ts), with fake hosts that keep what a real one
// keeps on disk across a restart, fake timers the driver fires, and faults
// injected at the backend calls. No tests here: the oracle file registers them.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { call, claimAndFinish, load, memoryBackend, THREAD_BASICS } from '../helpers/convex-memory.ts';
import { MovePreviews, Moves, moveInfoFrom, movingFreezes } from '../../src/moves.ts';
import type { MoveInfo, MovePlan, MoveRow, MovesBackend, MovesHost, ThreadMoving } from '../../src/moves.ts';
import type { PackEntry } from '../../src/move-pack.ts';
import { SecretStore } from '../../src/secrets.ts';

const OWNER = 'owner-key';
const S_KEY = 'tbr_mac-mini';
export const T_ID = 'laptop000001';
export const S_ID = 'cb921b2447ea';
const NAMES: Record<string, string> = { [T_ID]: 'Laptop', [S_ID]: 'mac-mini' };
const THREAD = 'T1';

const { sha256 } = load('lib') as { sha256: (s: string) => Promise<string> };
const sync = load('sync');
const backendMoves = load('moves');
const machines = load('machines');

// A backend call a runner makes, named as MovesBackend.call names it.
export type MoveCall = 'moveInfo' | 'moveReady' | 'moveFrozen' | 'moveChunkUrl' | 'movePacked' | 'moveChunks' | 'moveClaim' | 'moveDone' | 'moveFailed' | 'moveDropChunks';

// A point in a move where something happens to it: just before this
// runner's call reaches the backend.
export type Point = 'moveInfo' | 'moveReady' | 'moveFrozen' | 'movePacked' | 'moveClaim' | 'moveDone';

export type Faults = {
  // How the move was started: bound to the preview (ok), with no binding,
  // or with a binding of a different plan.
  binding: 'ok' | 'none' | 'mismatch';
  // T can't take it (MovesHost.plan's problem).
  planProblem: boolean;
  // How many idle checks see the thread still in its turn.
  busyChecks: number;
  // The first replies of moveClaim lost: 'committed' went through first.
  claimLost: ('committed' | 'dropped')[];
  // How many adopts and putAways throw before one goes through.
  adoptFails: number;
  putAwayFails: number;
  // How many times this call is refused with "being updated" first.
  updating?: { fn: MoveCall; times: number };
  // Mike (the owner key) cancels the move just before this call.
  cancelAt?: Point;
  // The runner's process dies just before this call (the call never lands),
  // and it starts again with what its host had on disk.
  crashSAt?: 'moveInfo' | 'moveFrozen' | 'movePacked';
  crashTAt?: 'moveReady' | 'moveClaim' | 'moveDone';
  // T is the main Mac's runner and checks that it handed out the move's
  // binding itself (MovePreviews.vouches); what it handed out is in memory,
  // so a crash of T forgets it.
  vouch: boolean;
  // Once the move has ended, the backend lists it to this runner again as it
  // was earlier, still going (a backend that put a row back).
  replayStale?: 'S' | 'T';
  // S looking a move up by id (moves:move) fails, or finds it pruned and
  // only who has the thread.
  lookup?: 'fails' | 'pruned';
};

export type WorldResult = {
  // The backend's word at the end.
  moveState: string;
  moveNote: boolean;
  threadRunner: string | undefined;
  // S's side.
  sHas: boolean;
  sPutAway: number;
  sFrozen: boolean;
  sPacks: number;
  // Each moving state S showed on the thread (null: it showed none), and
  // what S shows at the end.
  sShown: Shown[];
  sShowsAtEnd: string | null;
  // Every state the backend's row was in, in order.
  moveStates: string[];
  // T's side.
  tPlaces: number;
  tAdopted: boolean;
  tAdopts: number;
  tDiscardedAfterPlace: boolean;
  // Calls T made of moveClaim before any place of the thread.
  claimsBeforePlace: number;
  // The order the backend saw each kind of call in (first time), and whether
  // anything was still pending when the driver gave up.
  settled: boolean;
  // Whether the backend's own deadline (the move machine's timers) ended it.
  swept: boolean;
  // moveFailed calls a runner made after it had heard the move end.
  failsAfterHeardEnd: number;
  calls: MoveCall[];
};

// `at`: ms on the world's clock since it started; `rowEnded`: whether the backend's row had ended then.
export type Shown = { state: string | null; toName?: string; note?: boolean; at: number; rowEnded: boolean };

// Something that never answers: a dead process's call.
const never = <T>() => new Promise<T>(() => undefined);

class Crash extends Error {}

type Timer = { fn: () => void; due: number; live: boolean };

export async function runMove(f: Faults, opts: { maxRounds?: number; sweep?: boolean } = {}): Promise<WorldResult> {
  process.env.RUNNER_KEY = OWNER;
  process.env.CONVEX_SITE_URL = 'https://site.example';
  // One clock for the runners and the backend, moved only by the driver: a
  // timer is due `ms` after it was set, a backend deadline at its `at`, and
  // whichever comes first goes first.
  const realNow = Date.now;
  let clock = realNow();
  const start = clock;
  Date.now = () => clock;
  // The backend hashes each runner's key (convex/lib.ts sha256) with
  // crypto.subtle, which answers from a thread pool in no fixed order: two
  // runners' calls then land in a different order from run to run (S saw
  // `claimed` before `done` in one run and not the next). Answered in order
  // here, as the work between timers takes no time.
  const subtle = globalThis.crypto.subtle;
  Object.defineProperty(subtle, 'digest', {
    configurable: true,
    value: async (alg: unknown, data: ArrayBuffer | ArrayBufferView) => {
      if (alg !== 'SHA-256') throw new Error(`The oracle's digest is SHA-256 only, not ${String(alg)}.`);
      const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
      const out = createHash('sha256').update(bytes).digest();
      return out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength);
    },
  });
  try {
  const b = memoryBackend();
  // One backend call at a time, as Convex runs each mutation on its own: the
  // memory backend shares one ctx, so two runners' calls at the same moment
  // (a cancel landing while the other runner's retry does) would collide
  // there, which the real backend never does.
  let queue: Promise<unknown> = Promise.resolve();
  const callB = ((...args: Parameters<typeof call>) => {
    const run = queue.then(() => call(...args));
    queue = run.catch(() => undefined);
    return run;
  }) as typeof call;
  await b.ctx.db.insert('runnerKeys', { runnerId: S_ID, keyHash: await sha256(S_KEY), name: 'mac-mini', createdAt: 1 });
  for (const runnerId of [T_ID, S_ID]) {
    await b.ctx.db.insert('runners', { runnerId, name: NAMES[runnerId], version: '1', lastSeenAt: Date.now(), startedAt: new Date().toISOString(), draining: false, threadCount: 0 });
  }
  await callB(b.ctx, sync.upsertThreads, { key: S_KEY, threads: [{ threadId: THREAD, runnerId: S_ID, ...THREAD_BASICS, title: 'T', view: 'inbox', needsYou: false }] });
  const stored = new Map<string, Buffer>();
  const listeners = new Set<() => Promise<void>>();
  const timers: Timer[] = [];
  const setTimer = (fn: () => void, ms: number) => {
    const t: Timer = { fn, due: clock + ms, live: true };
    timers.push(t);
    return { cancel: () => void (t.live = false) };
  };
  // Backend calls in flight: each hashes its key with crypto.subtle, on
  // libuv's threads, so it can take any number of turns of the event loop.
  // `settle` waits for these to end, never for a time.
  let inflight = 0;
  const track = <T>(work: () => Promise<T>): Promise<T> => {
    inflight++;
    return work().finally(() => void inflight--);
  };
  const refresh = async () => {
    for (const l of [...listeners]) await l();
  };
  let files = 0;
  const calls: MoveCall[] = [];
  const counts = new Map<MoveCall, number>();
  let moveId = '';
  let cancelled = false;
  let updatingLeft = f.updating?.times ?? 0;
  let failsAfterHeardEnd = 0;
  const ENDS = ['done', 'failed', 'cancelled'];
  let claimLost = [...f.claimLost];
  // Every state the move's row was in, noted after each write to it.
  const moveStates: string[] = [];
  const noteState = () => {
    const st = b.rows('threadMoves')[0]?.state as string | undefined;
    if (st && moveStates.at(-1) !== st) moveStates.push(st);
  };

  // One runner's process: each of its backend calls may first see Mike
  // cancel the move, crash this process, or be refused for a while.
  type Proc = { dead: boolean; moves?: Moves; onMoves?: (rows: MoveRow[]) => void; heard: MoveRow[][] };
  const backendFor = (key: string, runnerId: string, proc: Proc, crashAt: Point | undefined): MovesBackend => {
    // A call landing at the backend, with the faults the plan puts before it.
    const land = async (fn: MoveCall, args: Record<string, unknown>): Promise<unknown> => {
      const n = (counts.get(fn) ?? 0) + 1;
      counts.set(fn, n);
      if (fn === 'moveFailed' && proc.heard.some((rows) => rows.some((r) => r.moveId === args.moveId && ENDS.includes(r.state)))) failsAfterHeardEnd++;
      if (!calls.includes(fn)) calls.push(fn);
      if (f.cancelAt === fn && !cancelled) {
        cancelled = true;
        await callB(b.ctx, backendMoves.cancelMove, { key: OWNER, moveId }).catch(() => undefined);
        noteState();
      }
      if (crashAt === fn && n === 1) {
        proc.dead = true;
        throw new Crash('crashed');
      }
      if (f.updating?.fn === fn && updatingLeft > 0) {
        updatingLeft--;
        throw new Error('The backend is being updated. Try again in a minute.');
      }
      if (fn === 'moveClaim' && claimLost.length) {
        const [lost, ...rest] = claimLost;
        claimLost = rest;
        if (lost === 'committed') await callB(b.ctx, backendMoves[fn], { key, ...args });
        noteState();
        throw new Error('fetch failed: the request timed out');
      }
      const out = await callB(b.ctx, backendMoves[fn], { key, ...args }).finally(noteState);
      // Rehoming runs as the scheduler would, after the switch.
      for (let job; (job = b.scheduled.findIndex((s) => String((s as { fn: unknown }).fn).endsWith('rehomeRows'))) >= 0; ) {
        const [j] = b.scheduled.splice(job, 1) as { args: Record<string, unknown> }[];
        await callB(b.ctx, backendMoves.rehomeRows, j!.args);
        noteState();
      }
      setImmediate(() => void refresh());
      return out;
    };
    return {
      watch(onMoves) {
        // As a Convex subscription does: only when the answer changed.
        let last: string | undefined;
        const l = async () => {
          if (proc.dead) return;
          const rows = (await track(() => callB(b.ctx, backendMoves.moves, { key, runnerId }))) as MoveRow[];
          const now = JSON.stringify(rows);
          if (now === last) return;
          last = now;
          proc.heard.push(rows);
          onMoves(rows);
        };
        proc.onMoves = onMoves;
        listeners.add(l);
        void l();
        return () => void listeners.delete(l);
      },
      call: (fn, args) => (proc.dead ? never() : track(() => land(fn, args))),
      move: (id, threadId) =>
        proc.dead
          ? never()
          : track(async () => {
              if (runnerId === S_ID && f.lookup === 'fails') throw new Error('fetch failed');
              const found = (await callB(b.ctx, backendMoves.move, { key, moveId: id, threadId })) as { move: MoveRow | null; owner?: string };
              return runnerId === S_ID && f.lookup === 'pruned' ? { move: null, ...(found.owner ? { owner: found.owner } : {}) } : found;
            }),
      upload: (url, bytes) =>
        proc.dead
          ? never()
          : track(async () => {
              const id = `file${++files}`;
              b.file(id);
              stored.set(id, Buffer.from(bytes));
              if (url.includes('ticket=')) {
                const run = queue.then(() => claimAndFinish(b.ctx, sync.claimUpload, sync.finishUpload, { ticket: new URL(url).searchParams.get('ticket'), storageId: id, bytes: bytes.length }));
                queue = run.catch(() => undefined);
                await run;
              }
              return id;
            }),
      download: async (url) => (proc.dead ? never() : stored.get(url.split('/').pop()!)!),
    };
  };

  // S's disk: the thread, and the moving state it persists (restored on a start).
  const s = { has: true, putAways: 0, putAwayFails: f.putAwayFails, busy: f.busyChecks, moving: undefined as ThreadMoving | undefined, packs: 0, shown: [] as Shown[] };
  const info: MoveInfo = { title: 'T', cwd: '/home/alex/dev/x', home: '/home/alex', provider: 'claude', accountId: 'claude-1', permissionMode: 'full', worktree: false, schedules: 0 };
  const sHost = (proc: Proc): MovesHost => ({
    describe: async (id) => (proc.dead ? never() : id === THREAD && s.has ? info : undefined),
    idle: () => (s.busy > 0 ? (s.busy--, false) : true),
    setMoving: (_id, m) => {
      if (proc.dead) return;
      s.moving = m;
      const rowEnded = ENDS.includes(b.rows('threadMoves')[0]?.state as string);
      s.shown.push(m ? { state: m.state, toName: m.toName, note: !!m.note, at: clock - start, rowEnded } : { state: null, at: clock - start, rowEnded });
    },
    movingThreads: () => (s.moving ? [{ threadId: THREAD, moving: s.moving }] : []),
    pack: async () => {
      if (proc.dead) return never();
      s.packs++;
      return { entries: [{ path: 'thread/thread.json', data: Buffer.from('{"id":"T1"}') }], leftBehind: [] };
    },
    putAway: async () => {
      if (proc.dead) return never();
      if (s.putAwayFails > 0) {
        s.putAwayFails--;
        throw new Error('rename failed');
      }
      s.putAways++;
      s.has = false;
      s.moving = undefined;
    },
    has: () => s.has,
    plan: async () => ({ problem: 'not T' }),
    place: async () => undefined,
    adopt: async () => undefined,
    discard: async () => undefined,
    sealKey: () => '',
    open: () => Buffer.alloc(0),
    runnerName: (id) => NAMES[id] ?? id,
  });

  // T's disk: a staged thread per move (placed), and whether it runs it.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-moves-oracle-'));
  const secrets = new SecretStore(dir);
  const plan: MovePlan = { cwd: '/Users/alex/dev/x', accountId: 'claude-main', leftBehind: [] };
  const t = { places: 0, staged: false, adopted: false, adopts: 0, adoptFails: f.adoptFails, discardedAfterPlace: false, claimsBeforePlace: 0 };
  const tHost = (proc: Proc): MovesHost => ({
    describe: async () => undefined,
    idle: () => true,
    setMoving: () => undefined,
    pack: async () => ({ entries: [], leftBehind: [] }),
    putAway: async () => undefined,
    has: () => t.adopted,
    plan: async () => (proc.dead ? never() : f.planProblem ? { problem: 'There is no such folder here.' } : plan),
    place: async () => {
      if (proc.dead) return never();
      t.places++;
      t.staged = true;
    },
    placed: () => t.staged,
    adopt: async () => {
      if (proc.dead) return never();
      t.adopts++;
      if (t.adoptFails > 0) {
        t.adoptFails--;
        throw new Error('adopt failed');
      }
      t.adopted = true;
      t.staged = false;
    },
    discard: async () => {
      if (proc.dead) return never();
      if (t.staged) t.discardedAfterPlace = true;
      t.staged = false;
    },
    sealKey: () => secrets.publicKey(),
    open: (sealed, i) => secrets.openBytes(sealed, i),
    runnerName: (id) => NAMES[id] ?? id,
  });
  const log = { info() {}, warn() {} };

  const startS = (): Proc => {
    const proc: Proc = { dead: false, heard: [] };
    proc.moves = new Moves({ self: () => S_ID, backend: () => backendFor(S_KEY, S_ID, proc, f.crashSAt), host: sHost(proc), log, setTimer });
    proc.moves.start();
    return proc;
  };
  let previews = new MovePreviews();
  const startT = (first = false): Proc => {
    const proc: Proc = { dead: false, heard: [] };
    if (!first) previews = new MovePreviews();
    const backend = backendFor(OWNER, T_ID, proc, f.crashTAt);
    const counted: MovesBackend = {
      ...backend,
      call: (fn, args) => {
        if (fn === 'moveClaim' && t.places === 0) t.claimsBeforePlace++;
        return backend.call(fn, args);
      },
    };
    const p = previews;
    proc.moves = new Moves({ self: () => T_ID, backend: () => counted, host: tHost(proc), log, setTimer, ...(f.vouch ? { vouches: (e: string, m: string) => p.vouches(e, m) } : {}) });
    proc.moves.start();
    return proc;
  };

  let sProc = startS();
  // As the main Mac's runner starts one (main.ts threads.move): a preview,
  // taken once, its binding the move's `expect`.
  const shown = f.binding === 'mismatch' ? { ...plan, accountId: 'someone-else' } : plan;
  const previewId = previews.remember({ threadId: THREAD, to: T_ID }, moveInfoFrom(info), { cwd: shown.cwd, accountId: shown.accountId, problems: [], checksPreview: true }).previewId as string;
  const bound = previews.take(previewId, { threadId: THREAD, to: T_ID });
  // Started before T hears of it, so T's first look already finds it vouched for.
  ({ moveId } = (await callB(b.ctx, backendMoves.startMove, { key: OWNER, threadId: THREAD, to: T_ID, ...(f.binding === 'none' ? {} : { expect: bound }) })) as { moveId: string });
  previews.startedAs(bound, moveId);
  let tProc = startT(true);

  const row = () => b.rows('threadMoves')[0]!;
  const ended = () => ENDS.includes(row().state as string);
  const fingerprint = () => JSON.stringify([row().state, row().updatedAt, s, t, timers.filter((x) => x.live).length, calls.length, [...counts.values()]]);

  // Turns of the event loop until no backend call is in flight and nothing
  // changes for a while: this waits on events, never the clock.
  const settle = async () => {
    let last = '';
    for (let quiet = 0, turns = 0; quiet < 30 && turns < 1_000_000; turns++) {
      await new Promise((r) => setImmediate(r));
      noteState();
      const now = fingerprint();
      quiet = now === last && inflight === 0 ? quiet + 1 : 0;
      last = now;
    }
  };

  let settled = false;
  let swept = false;
  const maxRounds = opts.maxRounds ?? 200;
  const pump = async () => {
    for (let round = 0; round < maxRounds; round++) {
      await refresh();
      await settle();
      // A crashed process starts again, with what its host kept.
      if (sProc.dead) {
        sProc.moves?.close();
        sProc = startS();
        continue;
      }
      if (tProc.dead) {
        tProc.moves?.close();
        tProc = startT();
        continue;
      }
      const live = timers.filter((x) => x.live);
      const next = Math.min(...live.map((x) => x.due));
      if (ended() && !live.length) {
        settled = true;
        break;
      }
      // The backend's own deadline for the state (ten minutes asking, thirty
      // packing or unpacking), when it comes before the runners' next timer;
      // a runner's timer due at the same moment goes first.
      const job = opts.sweep === false ? undefined : b.pendingTimers().sort((x, y) => x.at - y.at)[0];
      if (job && job.at < next) {
        clock = Math.max(clock, job.at + 1);
        const before = row().state;
        await callB(b.ctx, machines.deliver, job.args);
        b.timerRan(job.id);
        noteState();
        if (!ENDS.includes(before as string) && ended()) swept = true;
        continue;
      }
      if (!live.length) break;
      clock = Math.max(clock, next);
      for (const x of live) {
        if (x.due !== next) continue;
        x.live = false;
        x.fn();
      }
    }
  };
  noteState();
  await pump();
  // The backend lists the ended move again as it was earlier: the runner
  // that hears it must leave the move as it ended.
  if (settled && f.replayStale) {
    const proc = f.replayStale === 'S' ? sProc : tProc;
    const stale = proc.heard.find((rows) => rows.some((r) => !['done', 'failed', 'cancelled'].includes(r.state)));
    if (stale && proc.onMoves) {
      proc.onMoves(stale);
      await pump();
    }
  }
  sProc.moves?.close();
  tProc.moves?.close();
  listeners.clear();
  fs.rmSync(dir, { recursive: true, force: true });
  const threadRow = b.rows('threads').find((r) => r.threadId === THREAD);
  return {
    moveState: row().state as string,
    moveNote: typeof row().note === 'string' && (row().note as string).length > 0,
    threadRunner: threadRow?.runnerId as string | undefined,
    sHas: s.has,
    sPutAway: s.putAways,
    sFrozen: movingFreezes(s.moving),
    sPacks: s.packs,
    sShown: s.shown,
    sShowsAtEnd: s.moving?.state ?? null,
    moveStates,
    tPlaces: t.places,
    tAdopted: t.adopted,
    tAdopts: t.adopts,
    tDiscardedAfterPlace: t.discardedAfterPlace,
    claimsBeforePlace: t.claimsBeforePlace,
    settled,
    swept,
    failsAfterHeardEnd,
    calls,
  };
  } finally {
    Date.now = realNow;
    delete (subtle as { digest?: unknown }).digest;
  }
}

export const isCrash = (e: unknown): boolean => e instanceof Crash;
export type { PackEntry };
