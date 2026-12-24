// Handovers (docs/protocol/updates.md, "Handovers"): a new runner takes over while
// the old one finishes the turns it has. This is the part between the two:
//
// - drain files: run/drain-<pid>.json says where a draining runner listens
//   and which threads it still has;
// - Peers: the primary's connections to draining runners, which pass
//   requests about their threads to them and their notifications back;
// - PrimaryLink: a draining runner's way back to the primary, for agent
//   tools that act on other threads, schedules or projects;
// - ThreadRouter: what the agent tools drive, on either side, so they reach
//   a thread wherever it is.
import type { StartRequest } from './cross-runner.ts';
import type { SecretAnswer, SecretRequest } from './runner/approvals.ts';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { RUNNER_VERSION, paths } from './config.ts';
import { atomicWriteFileSync, readJsonSync } from './fsutil.ts';
import type { Logger } from './log.ts';
import { RunnerClient, RpcClientError } from './client.ts';
import { openCardEvents } from './open-cards.ts';
import { CARRY_ON_MOVING, ErrorCode, RpcError, isPermissionMode } from './protocol.ts';
import type { PermissionMode, PersistedEvent, ThreadSummary } from './protocol.ts';
import type { Notification, Runner } from './runner.ts';
import { DRAIN_MAX_OLD_MS } from './runner.ts';
import { CEILING_REFUSED, ceilingMode, lowerMode } from './runner/ceiling.ts';
import type { UsageReading } from './usage.ts';
import type { AgentApprovalRequest, ProjectControl, RemoteControl, ScheduleControl, ThreadControl } from './threadbear-mcp.ts';
import type { RemoteThreads } from './thread-index.ts';
import type { ToolApprovalAnswer } from './adapters/types.ts';
import type { Scheduler } from './schedules.ts';
import { copyVideoInto, placeVideoPaths } from './media.ts';
import type { CommandHost } from './sync.ts';
import type { DrainProjectOp, MembershipChange, Projects } from './projects.ts';
import { TASK_WAIT_WHY, type DrainTaskOp, type ProjectTaskStore, type TaskControl } from './project-tasks-store.ts';
import { processInfo, type Entry } from './proc.ts';
import { IS_WINDOWS } from './platform.ts';
import { movingFreezes } from './moves.ts';

// `auth: 'challenge'`: this runner answers the RPC's auth challenge
// Older primary runners read this marker to choose the challenge.
export type DrainInfo = { pid: number; port: number; version: string; release?: string; since: string; threads: string[]; auth?: 'challenge' };
export type Bucket = 'inbox' | 'snoozed' | 'archived';
const ALL_BUCKETS: Bucket[] = ['inbox', 'snoozed', 'archived'];

export function drainFile(home: string, pid: number): string {
  return path.join(paths.run(home), `drain-${pid}.json`);
}

// Separate from bearer authentication, binding process and authority snapshots.
export function processRegistryProof(key: string, nonce: string, entries: Entry[], authority: Record<string, PermissionMode> = {}): string {
  return crypto.createHmac('sha256', key).update('threadbear-process-registry-v1\n').update(nonce).update('\n').update(JSON.stringify(entries)).update('\n').update(JSON.stringify(authority)).digest('hex');
}

function validProcessRegistryProof(key: string, nonce: string, entries: Entry[], proof: unknown, authority: Record<string, PermissionMode> = {}): boolean {
  return typeof proof === 'string' && /^[0-9a-f]{64}$/.test(proof) && crypto.timingSafeEqual(Buffer.from(proof, 'hex'), Buffer.from(processRegistryProof(key, nonce, entries, authority), 'hex'));
}

// The process-group list a draining runner keeps (ProcessRegistry.moveTo).
export function drainChildrenName(pid: number): string {
  return `children-${pid}.json`;
}

export function writeDrainInfo(home: string, info: DrainInfo): void {
  atomicWriteFileSync(drainFile(home, info.pid), JSON.stringify(info, null, 2) + '\n');
}

export function removeDrainInfo(home: string, pid: number): void {
  fs.rmSync(drainFile(home, pid), { force: true });
}

export function listDrainInfos(home: string): DrainInfo[] {
  let names: string[] = [];
  try {
    names = fs.readdirSync(paths.run(home));
  } catch {
    return [];
  }
  const out: DrainInfo[] = [];
  for (const n of names) {
    if (!/^drain-\d+\.json$/.test(n)) continue;
    const info = readJsonSync<DrainInfo>(path.join(paths.run(home), n));
    if (info && typeof info.pid === 'number' && typeof info.port === 'number' && Array.isArray(info.threads)) out.push(info);
  }
  return out.sort((a, b) => a.pid - b.pid);
}

// A runner process (main.ts under a supervisor), not a recycled pid. On
// Windows processInfo has only the program's name, so node is all it can
// tell; a pid reused by some other node fails the connect after. Matching
// main.ts alone there took every draining runner for gone, so the new one
// swept its threads and left it running, holding its release's folder,
// which then failed the next update's prune (18 Nov).
export function runnerAlive(pid: number, info = processInfo(pid), windows = IS_WINDOWS): boolean {
  if (!info) return false;
  return /main\.ts/.test(info.command) || (windows && /^node(\.exe)?$/i.test(info.command.trim()));
}

function bucketOf(t: Pick<ThreadSummary, 'archivedAt' | 'snoozedUntil'>, now: number): Bucket {
  if (t.archivedAt) return 'archived';
  if (t.snoozedUntil && Date.parse(t.snoozedUntil) > now) return 'snoozed';
  return 'inbox';
}

// Newest activity first, as Runner.list sorts; the first copy of an id wins.
export function mergeSummaries(...lists: ThreadSummary[][]): ThreadSummary[] {
  const seen = new Set<string>();
  const out: ThreadSummary[] = [];
  for (const t of lists.flat()) {
    if (seen.has(t.id)) continue;
    seen.add(t.id);
    out.push(t);
  }
  return out.sort((a, b) => (a.lastActivityAt < b.lastActivityAt ? 1 : a.lastActivityAt > b.lastActivityAt ? -1 : 0));
}

// The peer's error as the caller's: its code and message come through
// unchanged, and a dropped connection reads as "try again".
function asRpcError(e: unknown): RpcError {
  if (e instanceof RpcError) return e;
  if (e instanceof RpcClientError) return new RpcError(e.code, e.message);
  return new RpcError(ErrorCode.busy, `The other runner couldn't be reached (${(e as Error)?.message ?? e}); try again in a moment.`);
}

// A draining runner's thread as the primary shows it: still on the old
// release until its turn ends.
function marked(t: ThreadSummary): ThreadSummary {
  return { ...t, onOldRunner: true };
}

// Peers.openCards: how long startup waits for it, and its page size (the
// most threads.events gives).
const OPEN_CARDS_DEADLINE_MS = 5_000;
const OPEN_CARDS_PAGE = 10_000;

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer in ${ms} ms`)), ms);
  });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

export { openCardEvents };

export function isMoved(e: unknown): boolean {
  return (e instanceof RpcError || e instanceof RpcClientError) && e.code === ErrorCode.moved;
}

// Only installed on the draining server. Older releases refuse this method,
// so the primary keeps their run due rather than steering into a busy turn.
export function scheduledSendMethods(runner: Pick<Runner, 'sendScheduled' | 'findScheduledSend' | 'dropScheduled' | 'has' | 'mustGet' | 'unqueue' | 'draining' | 'clock' | 'underCeiling'>) {
  const deliver = (p: Record<string, unknown>) => {
    if (typeof p.threadId !== 'string' || typeof p.text !== 'string' || typeof p.scheduleId !== 'string') throw new RpcError(ErrorCode.badParams, 'threadId, text and scheduleId must be strings');
    if (p.run !== undefined && (typeof p.run !== 'string' || !p.run || p.run.length > 200)) throw new RpcError(ErrorCode.badParams, 'run must be a nonempty string of at most 200 characters');
    if (p.preserve !== undefined && typeof p.preserve !== 'boolean') throw new RpcError(ErrorCode.badParams, 'preserve must be a boolean');
    // The schedule's ceiling (schedules.ts, "Ceilings"), checked again here
    // as the message is handed over. One that isn't a mode counts as Ask.
    const ceiling = p.ceiling === undefined ? undefined : ceilingMode(p.ceiling);
    if (!runner.has(p.threadId)) throw new RpcError(ErrorCode.moved, 'That thread has moved to the new runner.');
    if (p.since !== undefined && (typeof p.since !== 'number' || !Number.isFinite(p.since) || p.since < 0)) throw new RpcError(ErrorCode.badParams, 'since must be a finite nonnegative time');
    const since = p.since as number | undefined;
    const run = p.run as string | undefined;
    const prior = runner.findScheduledSend(p.threadId, p.scheduleId, run, since);
    if (prior) return prior;
    const { rt, rec } = runner.mustGet(p.threadId);
    // A queued message on an old runner is discarded on crash recovery.
    // Leave it due on the primary until this runner can start it now.
    if (rt.turn || rt.editing || movingFreezes(rt.moving) || rt.cleaning || rt.preparing || rt.closing || rt.approvals.size || rec.queue.length || rec.wakeWhen?.pending || !rt.tasks.length) throw new RpcError(ErrorCode.busy, 'That thread cannot start its scheduled turn yet; try again in a moment.');
    // Recurring check-ins must eventually leave a quiet spell for the
    // old runner to hand over, even if its background shell never ends.
    if (runner.draining && runner.clock.now() - runner.draining.since >= DRAIN_MAX_OLD_MS) throw new RpcError(ErrorCode.busy, 'That old runner is waiting to hand this thread over; try again in a moment.');
    // Raised above it here: not sent, and said so, so the primary records the
    // run as not sent rather than sent.
    if (!runner.underCeiling(runner.mustGet(p.threadId), ceiling)) throw new RpcError(ErrorCode.notAllowed, `${CEILING_REFUSED} Resume it from the app if it's still wanted.`);
    // Made or changed by a thread outside content held back (runner/outside.ts).
    const outside = typeof p.outside === 'string' && p.outside ? p.outside.slice(0, 40) : undefined;
    const sent = runner.sendScheduled(p.threadId, p.text, p.scheduleId, run, since, p.preserve as boolean | undefined, ceiling, outside);
    if (runner.unqueue(p.threadId, sent.turnId)) throw new RpcError(ErrorCode.busy, 'That scheduled turn could not start yet; try again in a moment.');
    return sent;
  };
  return {
    // A deleted schedule's messages queued here before the handover began.
    'drain.dropScheduled': (p: Record<string, unknown>) => {
      if (typeof p.threadId !== 'string' || typeof p.scheduleId !== 'string') throw new RpcError(ErrorCode.badParams, 'threadId and scheduleId must be strings');
      if (!runner.has(p.threadId)) throw new RpcError(ErrorCode.moved, 'That thread has moved to the new runner.');
      return { dropped: runner.dropScheduled(p.threadId, p.scheduleId) };
    },
    'drain.sendScheduled': deliver,
    'drain.sendScheduledOnce': (p: Record<string, unknown>) => {
      if (typeof p.run !== 'string' || !p.run) throw new RpcError(ErrorCode.badParams, 'run is required');
      return deliver(p);
    },
  };
}

// The outside content holding back a thread this runner doesn't have
// (runner/outside.ts), for the scheduler as it sends a run. By the old
// runner's summary while it has the thread. One on its way here from a
// runner that went (not taken in yet, so nobody's summary has it) is read
// from its saved record, which that runner wrote the mark to (Codex's and
// Opus's second reviews, 10 Dec 2026).
export function outsideElsewhere(peers: { find(threadId: string): ThreadSummary | undefined }, store: { load(threadId: string): { outside?: { source: string } } | undefined }, threadId: string): string | undefined {
  const there = peers.find(threadId);
  return there ? there.outside?.source : store.load(threadId)?.outside?.source;
}

export async function sendScheduled(runner: Pick<Runner, 'sendScheduled' | 'has'>, peers: Pick<Peers, 'call'>, threadId: string, text: string, scheduleId: string, run?: string, since?: number, preserve?: boolean, ceiling?: PermissionMode, outside?: string): Promise<{ turnId: string }> {
  try {
    return await peers.call(threadId, run ? 'drain.sendScheduledOnce' : 'drain.sendScheduled', { threadId, text, scheduleId, ...(run ? { run, since } : {}), ...(preserve !== undefined ? { preserve } : {}), ...(ceiling !== undefined ? { ceiling } : {}), ...(outside ? { outside } : {}) }) as { turnId: string };
  } catch (e) {
    // The handedOver notification precedes this refusal. The primary now
    // owns it; deliver locally instead of losing this tick to the race.
    if (isMoved(e)) {
      if (!runner.has(threadId)) throw new RpcError(ErrorCode.busy, 'That thread is still moving to this runner; try again in a moment.');
      return runner.sendScheduled(threadId, text, scheduleId, run, since, preserve, ceiling, outside);
    }
    // An unkeyed fallback cannot recognize a delivery after a lost reply.
    // Keep this one-time handover wait instead of restoring that duplicate.
    if (e instanceof RpcError && e.code === ErrorCode.methodNotFound) throw new RpcError(ErrorCode.busy, 'The old runner cannot deliver scheduled messages yet; try again after its thread moves across.');
    throw e;
  }
}

// A deleted schedule's queued messages, wherever its thread is now: the
// draining runner keeping it, or here once it has come across. An old
// draining release without the method keeps its queue (protocol.md).
export async function dropScheduled(runner: Pick<Runner, 'dropScheduled' | 'has'>, peers: Pick<Peers, 'call'>, threadId: string, scheduleId: string): Promise<number> {
  try {
    const r = await peers.call(threadId, 'drain.dropScheduled', { threadId, scheduleId }) as { dropped?: number };
    return typeof r?.dropped === 'number' ? r.dropped : 0;
  } catch (e) {
    if (isMoved(e) && runner.has(threadId)) return runner.dropScheduled(threadId, scheduleId);
    throw e;
  }
}

// ------------------------------------------------------------------ Peers

export type PeerClient = Pick<RunnerClient, 'call' | 'onNotification' | 'waitClosed' | 'close'>;

// abandoned: a startup attempt that failed, whose word counts for nothing.
type Peer = { info: DrainInfo; client: PeerClient; threads: Map<string, ThreadSummary>; gone: boolean; abandoned?: boolean; processes?: Entry[]; authority?: Record<string, PermissionMode>; registryUnavailable?: boolean; registryRefresh?: Promise<void>; registryAt?: number; registryVerifiedAt?: number };

export type PeersDeps = {
  home: string;
  token: string;
  log: Logger;
  // Where handed-over threads go, and how the peers' notifications reach
  // this runner's clients (and its schedules and restarter).
  // `adopt` answers false when it takes nothing in for now (this runner is
  // handing over itself): the thread is still on its way.
  runner: Pick<Runner, 'publish' | 'waitedOnDeleted'> & Partial<Pick<Runner, 'has'>> & { adopt(...a: Parameters<Runner['adopt']>): ReturnType<Runner['adopt']> | false };
  // A draining runner's connection closed with threads still on it: what it
  // didn't get to say (an ask_secret answered) is to be looked for on disk.
  onLost?: () => void;
  // Usage readings from the draining runners' turns (drain.usage).
  usage?: (accountId: string, reading: UsageReading) => void;
  registryKey?: string;
  // Whenever what status() says changes (runner.updates, main.ts).
  onChange?: () => void;
  // Stops the process groups a dead draining runner left.
  sweep: (pid: number) => Promise<void>;
  // Tests replace these.
  connect?: (port: number, token: string) => Promise<PeerClient>;
  alive?: (pid: number) => boolean;
  now?: () => number;
  // How long a draining runner that has closed its connection gets to
  // exit before it's counted as dead.
  goneWaitMs?: number;
  // How long startup keeps trying draining runners that are still alive
  // (connectAll says how it's shared), before giving up rather than take
  // their threads.
  connectWaitMs?: number;
  // Whether a pid is certainly a runner (main.ts), not just some node.
  identified?: (pid: number) => boolean;
  // How long one startup attempt may take (ATTEMPT_MS).
  attemptMs?: number;
  // Tests replace process.kill and its wait bounds (takeIn).
  kill?: (pid: number, signal: NodeJS.Signals) => void;
  killWaitMs?: number;
  sigkillWaitMs?: number;
  retryWaitMs?: number;
  takeInWaitsMs?: readonly number[];
};

type Step = [what: string, run: () => unknown];

/**
 * A thread taken in with all that goes with it (main.ts's `adopt`). Only
 * failing to load it throws: once it's here, what fails after (its carry-on,
 * a step of `after`) is logged and the rest goes on.
 */
export function takeOver(threadId: string, o: { runner: Pick<Runner, 'has' | 'get'>; log: Logger; before: Step; adopt: () => ThreadSummary | undefined; after: Step[] }): ThreadSummary | undefined {
  const failed = (what: string, e: unknown) => o.log.error('a step of taking in a thread failed', { threadId, what, error: String((e as Error)?.message ?? e) });
  const step = ([what, run]: Step) => {
    try {
      run();
    } catch (e) {
      failed(what, e);
    }
  };
  step(o.before);
  let t: ThreadSummary | undefined;
  try {
    t = o.adopt();
  } catch (e) {
    if (!o.runner.has(threadId)) throw e;
    failed('carry on', e);
    t = o.runner.get(threadId);
  }
  o.after.forEach(step);
  return t;
}

// The primary's side: one connection per draining runner.
// What drain.openCards answered for one thread. A release from the morning
// of 13 Nov 2026 took no threadId and answered every kept thread's cards at
// once, as { threads: [{ threadId, events }] }; read as the new shape that
// was events: undefined, which threw in seedCards and lost every card after
// it (Daybreak 122). Its answer is small (open cards, not logs), so each
// thread takes its own entry from it. Anything else is unknown: that thread
// keeps its row as it is.
export function openCardsAnswer(r: unknown, threadId: string): PersistedEvent[] | undefined {
  const events = (v: unknown) => (Array.isArray(v) ? (v.filter((e) => e && typeof e === 'object' && typeof (e as { seq?: unknown }).seq === 'number' && typeof (e as { type?: unknown }).type === 'string') as PersistedEvent[]) : undefined);
  const o = r && typeof r === 'object' ? (r as { events?: unknown; threads?: unknown }) : undefined;
  if (Array.isArray(o?.events)) return events(o.events);
  if (Array.isArray(o?.threads)) {
    const t = (o.threads as unknown[]).find((x) => x && typeof x === 'object' && (x as { threadId?: unknown }).threadId === threadId) as { events?: unknown } | undefined;
    return t ? events(t.events) : undefined;
  }
  return undefined;
}

type Failure = { msg: string; extra: Record<string, unknown> };

// One startup attempt at a draining runner, connect and setup together:
// more than its auth wait (client.ts AUTH_TIMEOUT_MS). And the pause
// between attempts.
const ATTEMPT_MS = 10_000;
const RETRY_MS = 200;
// How long after each failed try a thread that couldn't be taken in is tried
// again: one error that passes (too many files open, say) doesn't cost it till a restart.
const TAKE_IN_WAITS_MS = [2_000, 10_000, 60_000, 120_000];

export class Peers {
  private deps: PeersDeps;
  private peers = new Map<number, Peer>();
  private registryTimer?: NodeJS.Timeout;
  // Threads of a draining runner that went, between it going and them being
  // taken in here (lost), or handed over and not taken in yet: not on any
  // runner for those few seconds, or till a restart if they can't be.
  private arriving = new Set<string>();
  // Those of them that won't be tried again (takeInOne).
  private givenUp = new Set<string>();
  private retryTimers = new Set<ReturnType<typeof setTimeout>>();
  // Threads to be tried again, each from its `due`, by one timer (tryDue).
  private waiting: { id: string; failed: string; opts?: { crashed: true }; tries: number; due: number }[] = [];
  private nextTry?: ReturnType<typeof setTimeout>;
  private trying = false;
  private closing = false;
  // From connectAll until startAdopting: adoptions waiting for Runner.start,
  // and the threads they're for.
  private deferring?: (() => void)[];
  private cameAcross = new Map<string, Peer>();

  constructor(deps: PeersDeps) {
    this.deps = deps;
  }

  private registryNow(): number {
    return this.deps.now?.() ?? performance.now();
  }

  private alive(pid: number): boolean {
    return (this.deps.alive ?? runnerAlive)(pid);
  }

  // Connects to every draining runner the data dir lists, before this
  // runner loads its threads. Returns the threads they still have, for
  // Runner.start to leave alone. A drain file whose runner is gone is
  // cleared after its process groups are stopped, and its threads are left
  // for start() to load and recover as after a crash.
  async connectAll(): Promise<Set<string>> {
    const kept = new Set<string>();
    // Retries stop by `until` for every draining runner together, but each
    // gets a third of that at least, and nothing goes past twice it, well
    // inside the launcher's 90 s (launch.mjs).
    const wait = this.deps.connectWaitMs ?? 30_000;
    const started = Date.now();
    const until = started + wait;
    const hardUntil = started + 2 * wait;
    // A thread that comes across meanwhile is taken in only once startup
    // goes ahead (startAdopting, after Runner.start): waiting on one runner
    // may end in giving up, and a turn started here then would die with this
    // process; and before start, schedule ceilings aren't
    // set up. It's kept, so start leaves it to adopt.
    this.deferring = [];
    this.cameAcross.clear();
    try {
      for (const info of listDrainInfos(this.deps.home)) {
        if (info.pid === process.pid) continue;
        const peerUntil = Math.min(Math.max(until, Date.now() + wait / 3), hardUntil);
        let peer: Peer | undefined;
        let failed: Failure | undefined;
        while (this.alive(info.pid)) {
          const r = await this.connect(info, hardUntil);
          if ('peer' in r) {
            peer = r.peer;
            break;
          }
          failed = r;
          // Gone, or finishing: a runner removes its drain file on the way out.
          if (!this.alive(info.pid) || !fs.existsSync(drainFile(this.deps.home, info.pid))) break;
          // Windows names only the program, so this may be some other node
          // that took the pid over: tried once, as before retries.
          if (!this.identified(info.pid)) break;
          if (Date.now() + RETRY_MS >= peerUntil) {
            this.deps.log.error(failed.msg, failed.extra);
            throw new Error(`Draining runner ${info.pid} is still alive but could not be reached; leaving its threads and process groups untouched.`);
          }
          // Expected while it's busy for a moment; the last one is reported.
          this.deps.log.info('a draining runner did not answer yet; trying again', { pid: info.pid, error: String(failed.extra.error) });
          await new Promise((r) => setTimeout(r, RETRY_MS));
        }
        if (!peer) {
          if (!fs.existsSync(drainFile(this.deps.home, info.pid))) {
            // It finished and went while this one was connecting: not a fault.
            this.deps.log.info('a draining runner finished as this one connected', { pid: info.pid, error: failed ? String(failed.extra.error) : undefined });
          } else {
            if (failed) this.deps.log.error(failed.msg, failed.extra);
            this.deps.log.warn('a draining runner is gone; its threads load as after a crash', { pid: info.pid, threads: info.threads });
          }
          await this.cleanUp(info.pid);
          continue;
        }
        for (const id of peer.threads.keys()) kept.add(id);
      }
    } catch (e) {
      // Nothing more comes across to a runner that won't start.
      this.close();
      throw e;
    }
    // One handed to an attempt that then failed is on disk, let go: start loads it.
    for (const [id, from] of this.cameAcross) if (!from.abandoned) kept.add(id);
    return kept;
  }

  // Runner.start has run: threads handed over since connectAll began are
  // taken in now, and any later ones as they come.
  startAdopting(): void {
    const later = this.deferring ?? [];
    this.deferring = undefined;
    this.cameAcross.clear();
    if (this.closing) return;
    for (const run of later) {
      try {
        run();
      } catch (e) {
        this.deps.log.error('could not take in a thread a draining runner handed over', { error: String((e as Error)?.message ?? e) });
      }
    }
  }

  private adoptWhenStarted(run: () => void): void {
    if (this.closing) return;
    if (this.deferring) this.deferring.push(run);
    else run();
  }

  private identified(pid: number): boolean {
    return (this.deps.identified ?? ((p: number) => runnerAlive(p, undefined, false)))(pid);
  }

  private async connect(info: DrainInfo, hardUntil: number): Promise<{ peer: Peer } | Failure> {
    const connect = this.deps.connect ?? connectDrain;
    // Long enough for the auth wait, short enough that a stuck call leaves
    // time to try again.
    const attemptUntil = Math.min(Date.now() + (this.deps.attemptMs ?? ATTEMPT_MS), hardUntil);
    const left = () => Math.max(1, attemptUntil - Date.now());
    let client: PeerClient;
    const connecting = connect(info.port, this.deps.token);
    try {
      client = await withTimeout(connecting, left());
    } catch (e) {
      // One that connects after giving up on it is closed, not leaked.
      connecting.then((c) => c.close(), () => {});
      return { msg: 'could not reach a draining runner', extra: { pid: info.pid, port: info.port, error: String(e) } };
    }
    const peer: Peer = { info, client, threads: new Map(), gone: false };
    // Before any call, so nothing it says in between is missed.
    const unlisten = client.onNotification((method, params) => this.onNotification(peer, method, params));
    try {
      const hello = await withTimeout(client.call<{ threads: string[]; version?: string; release?: string }>('drain.hello', {}), left());
      peer.info = { ...info, threads: hello.threads, version: hello.version ?? info.version, release: hello.release ?? info.release };
      const keeps = new Set(hello.threads);
      // Taken as the reply is read (client.ts's `first`), not when this
      // function next runs: a thread.updated right behind the reply is
      // handled before that, and onNotification drops one for a thread it
      // doesn't have yet. The summary then stayed as listed until the
      // thread's next change, without a mode lowered or a hold by outside
      // content (runner/outside.ts) that came in between, which the gate
      // reads from it (Codex's and Opus's reviews, 10 Dec 2026).
      let seeded = false;
      const seed = (listed: { threads: ThreadSummary[] }) => {
        if (seeded) return;
        seeded = true;
        for (const t of listed.threads) if (keeps.has(t.id)) peer.threads.set(t.id, marked(t));
      };
      // (Again after: a client that doesn't hand the reply over first, a test's.)
      seed(await withTimeout(client.call<{ threads: ThreadSummary[] }>('threads.list', { include: ALL_BUCKETS }, seed), left()));
      // Live events for each, from here on. The backlog isn't needed: a
      // client that subscribes gets its own through threads.subscribe.
      for (const id of peer.threads.keys()) await withTimeout(client.call('threads.subscribe', { threadId: id, afterSeq: Number.MAX_SAFE_INTEGER }), left());
    } catch (e) {
      // A thread it handed over to this attempt is on disk, let go, and
      // the next attempt's hello leaves it out: Runner.start loads it.
      peer.abandoned = true;
      unlisten();
      client.close();
      return { msg: 'could not take over from a draining runner', extra: { pid: info.pid, error: String(e) } };
    }
    await this.refreshProcessEntries(peer);
    this.peers.set(info.pid, peer);
    if (!this.registryTimer && this.deps.registryKey) {
      this.registryTimer = setInterval(() => {
        for (const p of this.peers.values()) if (!p.gone && !p.abandoned) void this.refreshProcessEntries(p).catch(() => undefined);
      }, 1000);
      this.registryTimer.unref();
    }
    this.deps.onChange?.();
    this.deps.log.info('connected to a draining runner', { pid: info.pid, version: peer.info.version, threads: [...peer.threads.keys()] });
    void client.waitClosed().then(() => this.lost(peer));
    return { peer };
  }

  private onNotification(peer: Peer, method: string, params: any): void {
    // Closed because this runner is draining now: the primary takes these.
    if (this.closing || peer.abandoned) return;
    const id: unknown = params?.threadId ?? params?.thread?.id;
    switch (method) {
      case 'drain.handedOver': {
        const threadId = String(params?.threadId ?? '');
        if (!peer.threads.delete(threadId)) return;
        this.deps.log.info('a thread came across from the draining runner', { threadId, pid: peer.info.pid });
        // Loads it from disk; its thread.updated goes out from here.
        if (this.deferring) this.cameAcross.set(threadId, peer);
        this.arriving.add(threadId);
        this.adoptWhenStarted(() => {
          if (peer.abandoned) this.arriving.delete(threadId);
          else this.takeInOne(threadId, 'could not take in a thread a draining runner handed over');
        });
        this.deps.onChange?.();
        return;
      }
      case 'drain.usage':
        if (typeof params?.accountId === 'string' && params.reading) this.deps.usage?.(params.accountId, params.reading);
        return;
      case 'thread.updated': {
        if (typeof id !== 'string' || !peer.threads.has(id)) return;
        const thread = marked(params.thread);
        peer.threads.set(id, thread);
        this.deps.runner.publish({ method, params: { thread } });
        return;
      }
      case 'thread.event': {
        const thread = typeof id === 'string' ? peer.threads.get(id) : undefined;
        if (!thread) return;
        break;
      }
      case 'thread.deleted':
        if (typeof id !== 'string' || !peer.threads.delete(id)) return;
        // A thread here may be waiting on it (end_turn's waitFor).
        this.deps.runner.waitedOnDeleted(id);
        this.deps.onChange?.();
        break;
      case 'runner.notice':
        break;
      default:
        // accounts, schedules, settings and CLIs are the primary's own.
        return;
    }
    this.deps.runner.publish({ method, params } as Notification);
  }

  // The connection closed. A runner that has handed everything over exits
  // and leaves nothing to do; one that died with threads still on it left
  // them mid-turn, so they're adopted as after a crash.
  private async lost(peer: Peer): Promise<void> {
    if (this.closing || peer.gone) return;
    peer.gone = true;
    const left = [...peer.threads.keys()];
    // Neither its nor here yet until they're taken in below: arriving() says
    // so, or the mirror would take their rows (and messages) for stale.
    for (const id of left) this.arriving.add(id);
    this.peers.delete(peer.info.pid);
    if (left.length) this.deps.onLost?.();
    this.deps.onChange?.();
    if (left.length === 0) {
      this.deps.log.info('a draining runner finished', { pid: peer.info.pid });
      return;
    }
    await this.takeIn(peer, left);
  }

  private async waitGone(pid: number, ms: number): Promise<boolean> {
    const until = Date.now() + ms;
    while (this.alive(pid) && Date.now() < until) {
      if (this.closing) return false;
      await new Promise((r) => setTimeout(r, Math.min(200, Math.max(10, until - Date.now()))));
    }
    return !this.alive(pid);
  }

  private async takeIn(peer: Peer, left: string[]): Promise<void> {
    // A runner that closed its socket is on its way out; give it a moment
    // to finish exiting before stopping what it left.
    await this.waitGone(peer.info.pid, this.deps.goneWaitMs ?? 10_000);
    // This runner is handing over itself now: the next one takes the draining
    // runner on, and stopping it here would stop work that one has.
    if (this.closing) return;
    const sendSignal = this.deps.kill ?? ((pid: number, sig: NodeJS.Signals) => process.kill(pid, sig));
    if (this.alive(peer.info.pid)) {
      this.deps.log.error('a draining runner stopped answering; stopping it', { pid: peer.info.pid });
      try {
        sendSignal(peer.info.pid, 'SIGTERM');
      } catch {
        // gone
      }
      await this.waitGone(peer.info.pid, this.deps.killWaitMs ?? 5_000);
      if (this.closing) return;
    }
    if (this.alive(peer.info.pid)) {
      this.deps.log.error('a draining runner did not exit on SIGTERM; killing it', { pid: peer.info.pid });
      try {
        sendSignal(peer.info.pid, 'SIGKILL');
      } catch {
        // gone
      }
      await this.waitGone(peer.info.pid, this.deps.sigkillWaitMs ?? 10_000);
      if (this.closing) return;
    }
    if (this.alive(peer.info.pid)) {
      // Never remove its drain file or adopt its threads while the process
      // still lives: a zombie draining runner could overwrite thread.json later.
      // Keep retrying until it actually exits so threads aren't stranded.
      this.deps.log.error('a draining runner could not be stopped; waiting for it to exit before taking its threads', { pid: peer.info.pid, threads: left });
      this.scheduleTakeInRetry(peer, left);
      return;
    }
    await this.finishTakeIn(peer, left);
  }

  private scheduleTakeInRetry(peer: Peer, left: string[]): void {
    if (this.closing) return;
    const ms = this.deps.retryWaitMs ?? 5_000;
    const timer = setTimeout(() => {
      this.retryTimers.delete(timer);
      if (this.closing) return;
      if (!this.alive(peer.info.pid)) {
        void this.finishTakeIn(peer, left);
        return;
      }
      const sendSignal = this.deps.kill ?? ((pid: number, sig: NodeJS.Signals) => process.kill(pid, sig));
      try {
        sendSignal(peer.info.pid, 'SIGKILL');
      } catch {
        // gone
      }
      if (!this.alive(peer.info.pid)) void this.finishTakeIn(peer, left);
      else this.scheduleTakeInRetry(peer, left);
    }, ms);
    timer.unref?.();
    this.retryTimers.add(timer);
  }

  private async finishTakeIn(peer: Peer, left: string[]): Promise<void> {
    if (this.closing) return;
    // A runner that finishes takes its drain file with it (main.ts's stop),
    // so with the file gone it handed these over, or saved them as it
    // stopped, and only its word of it was lost: a primary that writes twice
    // to a runner that has gone before it reads (a start-up freeze, then the
    // process-entries timer) has the socket closed under it, the
    // drain.handedOver in it unread (10 Dec 2026). Nothing to report, and
    // taken in the same way: that leaves a thread at rest as it is.
    const finished = !fs.existsSync(drainFile(this.deps.home, peer.info.pid));
    if (finished) this.deps.log.info('a draining runner finished before its last word was read; taking its threads from disk', { pid: peer.info.pid, threads: left });
    else this.deps.log.warn('a draining runner went away with threads on it; taking them as after a crash', { pid: peer.info.pid, threads: left });
    await this.cleanUp(peer.info.pid);
    this.adoptWhenStarted(() => {
      for (const id of left) this.takeInOne(id, 'could not take in a thread a draining runner left', { crashed: true });
    });
  }

  // Threads of this runner's own whose records couldn't be read as it
  // started: on this list till they can be, and recovered as start does.
  keepArriving(ids: readonly string[]): void {
    for (const id of ids) {
      this.arriving.add(id);
      this.takeInLater(id, "could not take in a thread whose record couldn't be read at start", { crashed: true }, 0);
    }
  }

  // One that can't be taken in stays arriving, so its row isn't taken for
  // stale, nor its text out of the index, and is tried again a few times,
  // then left till a restart. (One whose folder is gone doesn't throw.)
  private takeInOne(id: string, failed: string, opts?: { crashed: true }, tries = 0): void {
    try {
      if (this.deps.runner.adopt(id, opts) !== false) this.arriving.delete(id);
    } catch (e) {
      const extra = { threadId: id, error: String((e as Error)?.message ?? e) };
      if (this.deps.runner.has?.(id)) {
        // Here all the same: only something after it failed.
        this.arriving.delete(id);
        this.deps.log.error('took in a thread, but not everything after it worked', extra);
      } else if (this.takeInLater(id, failed, opts, tries)) this.deps.log.warn(`${failed}; trying again`, extra);
      else {
        this.givenUp.add(id);
        this.deps.log.error(failed, extra);
      }
    }
  }

  private takeInLater(id: string, failed: string, opts: { crashed: true } | undefined, tries: number): boolean {
    const wait = (this.deps.takeInWaitsMs ?? TAKE_IN_WAITS_MS)[tries];
    if (wait === undefined || this.closing) return false;
    this.waiting.push({ id, failed, opts, tries: tries + 1, due: Date.now() + wait });
    this.armTries();
    return true;
  }

  private armTries(): void {
    clearTimeout(this.nextTry);
    // (One going through them now arms the next when it's done.)
    if (this.closing || this.trying || !this.waiting.length) return;
    this.nextTry = setTimeout(() => void this.tryDue(), Math.max(0, Math.min(...this.waiting.map((w) => w.due)) - Date.now()));
    this.nextTry.unref?.();
  }

  // Those due, one at a time with a turn for everything else between them:
  // a disk that can't be read has them all fail, and come due, together.
  private async tryDue(): Promise<void> {
    this.trying = true;
    for (;;) {
      const i = this.waiting.findIndex((w) => w.due <= Date.now());
      if (i < 0) break;
      const [w] = this.waiting.splice(i, 1);
      this.takeInOne(w!.id, w!.failed, w!.opts, w!.tries);
      await new Promise((r) => setImmediate(r));
    }
    this.trying = false;
    this.armTries();
  }

  private async cleanUp(pid: number): Promise<void> {
    try {
      await this.deps.sweep(pid);
    } catch (e) {
      this.deps.log.warn("could not stop a draining runner's process groups", { pid, error: String(e) });
    }
    try {
      removeDrainInfo(this.deps.home, pid);
    } catch (e) {
      this.deps.log.warn('could not remove a drain file', { pid, error: String(e) });
    }
  }

  private ownerOf(threadId: string): Peer | undefined {
    for (const p of this.peers.values()) if (p.threads.has(threadId)) return p;
    return undefined;
  }

  private async refreshProcessEntries(peer: Peer): Promise<void> {
    if (!this.deps.registryKey || peer.registryUnavailable) return;
    if (peer.registryRefresh) return peer.registryRefresh;
    const refresh = async () => {
      const nonce = crypto.randomBytes(32).toString('hex');
      try {
        const answer = await withTimeout(peer.client.call<{ entries: Entry[]; proof: string; authority?: Record<string, PermissionMode> }>('drain.processes', { nonce }), ATTEMPT_MS);
        if (!Array.isArray(answer.entries) || !validProcessRegistryProof(this.deps.registryKey!, nonce, answer.entries, answer.proof, answer.authority ?? {})) throw new Error('Unproved draining process registry');
        if (!peer.gone && !peer.abandoned) {
          peer.processes = answer.entries.filter((e) => peer.threads.has(e.threadId ?? ''));
          peer.authority = answer.authority ?? {};
          peer.registryVerifiedAt = this.registryNow();
        }
      } catch (e) {
        if ((e instanceof RpcClientError || e instanceof RpcError) && e.code === ErrorCode.methodNotFound) peer.registryUnavailable = true;
        else this.deps.log.warn('could not authenticate draining process entries', { pid: peer.info.pid, error: String(e) });
      } finally {
        peer.registryAt = this.registryNow();
      }
    };
    peer.registryRefresh = refresh().finally(() => { peer.registryRefresh = undefined; });
    return peer.registryRefresh;
  }

  private registryLookupAt = -Infinity;

  async processEntries(fresh = false): Promise<Entry[]> {
    // An ancestry walk can miss many ordinary PIDs. At most one bounded
    // refresh per second may wait on that path, shared by all connections.
    if (fresh && this.registryNow() - this.registryLookupAt >= 1000) {
      this.registryLookupAt = this.registryNow();
      await withTimeout(Promise.all([...this.peers.values()].filter((p) => !p.gone && !p.abandoned).map((p) => this.refreshProcessEntries(p))), 300).catch(() => undefined);
    }
    const entries: Entry[] = [];
    for (const peer of this.peers.values()) {
      if (peer.gone || peer.abandoned) continue;
      // Refresh off the caller's lookup path. Entries remain independently
      // signed and every PID/start or kernel Job membership is checked live.
      if (this.registryNow() - (peer.registryAt ?? 0) >= 1000) void this.refreshProcessEntries(peer).catch(() => undefined);
      // Entries count only within the same 5 s lease as authorityMode.
      if (peer.registryVerifiedAt !== undefined && this.registryNow() - peer.registryVerifiedAt <= 5000) entries.push(...peer.processes ?? []);
    }
    return entries;
  }

  legacyThread(threadId: string): boolean {
    return this.ownerOf(threadId)?.registryUnavailable === true;
  }

  authorityMode(threadId: string): PermissionMode {
    const peer = this.ownerOf(threadId);
    const mode = peer?.registryVerifiedAt !== undefined && this.registryNow() - peer.registryVerifiedAt <= 5000 ? peer.authority?.[threadId] : undefined;
    const raw = peer?.threads.get(threadId)?.permissionMode;
    const claimed = isPermissionMode(raw) ? raw : 'ask';
    // An old drain can display a transcript, but its bearer-only metadata
    // cannot grant Full authority. A fresh signed snapshot restores it.
    return mode === 'full' || mode === 'auto' || mode === 'ask' || mode === 'plan' ? lowerMode(mode, claimed) : lowerMode('ask', claimed);
  }

  owns(threadId: string): boolean {
    return Boolean(this.ownerOf(threadId));
  }

  // The cards (approvals, questions, secrets) still open on each draining
  // runner's threads, oldest first, with each thread read, for the sync to
  // put back on their rows
  // (ConvexSync.seedCards). It subscribed from the end, so it never saw
  // their requests, and the old runner's own sync stopped at the handover.
  // Each draining runner works a thread's out from its own log
  // (drain.openCards) and sends only those, every thread at once: read here
  // a thread at a time on one shared deadline, the first slow answer of a
  // busy startup used it up and no kept thread on either draining runner
  // was read (THREADBEAR-1Z), and reading every log at once could pile up
  // past the 32 MiB a runner lets wait on a connection (rpc.ts CLOSE_BYTES),
  // which closes it, and the primary would stop a healthy runner as gone.
  // By `deadlineMs` at most, as startup waits on it: a thread not read in
  // time, or not at all, keeps its row as it is, and costs no other thread.
  async openCards(opts: { deadlineMs?: number; page?: number } = {}): Promise<{ thread: ThreadSummary; events: PersistedEvent[] }[]> {
    const until = Date.now() + (opts.deadlineMs ?? OPEN_CARDS_DEADLINE_MS);
    const size = opts.page ?? OPEN_CARDS_PAGE;
    type Read = { peer: Peer; threadId: string; events: PersistedEvent[] };
    const unknown = (e: unknown) => (e instanceof RpcClientError || e instanceof RpcError) && e.code === ErrorCode.methodNotFound;
    const fromPeer = async (peer: Peer): Promise<Read[]> => {
      const ids = [...peer.threads.keys()];
      let old = false;
      const asked = await Promise.all(
        ids.map(async (threadId): Promise<Read | undefined> => {
          try {
            const r = await withTimeout(peer.client.call<unknown>('drain.openCards', { threadId }), Math.max(1, until - Date.now()));
            const events = openCardsAnswer(r, threadId);
            if (events) return { peer, threadId, events };
            this.deps.log.warn("a draining runner's open cards came back in a shape not known here", { threadId, pid: peer.info.pid });
            return undefined;
          } catch (e) {
            if (unknown(e)) old = true;
            else this.deps.log.warn("could not read a draining runner's open cards", { threadId, pid: peer.info.pid, error: String((e as Error)?.message ?? e) });
            return undefined;
          }
        }),
      );
      if (!old) return asked.filter((r) => r !== undefined);
      // A release from before drain.openCards (the first handover after it
      // came in): its logs as before it, one thread at a time so only one
      // page is ever out on the connection, the whole log a page at a time
      // from the end: a sub-agent's card can outlive the turn that asked it,
      // with any amount of work after it (Codex's review, 13 Nov). Left as it
      // was: giving each thread a share of the time instead leaves the pages
      // of the ones that ran out still coming, which together can reach the
      // 32 MiB above (the other lab's review).
      const read: Read[] = [];
      for (const threadId of ids) {
        const log: PersistedEvent[] = [];
        try {
          let before: number | undefined;
          for (;;) {
            const left = until - Date.now();
            if (left <= 0) throw new Error('out of time');
            const page = await withTimeout(peer.client.call<{ events: PersistedEvent[] }>('threads.events', { threadId, limit: size, ...(before !== undefined ? { beforeSeq: before } : {}) }), left);
            log.unshift(...page.events);
            const first = page.events[0]?.seq;
            // Not a short page: an edit's cut can make one short mid-log.
            if (first === undefined || first <= 1) break;
            before = first;
          }
        } catch (e) {
          this.deps.log.warn("could not read a draining runner's open cards", { threadId, pid: peer.info.pid, error: String((e as Error)?.message ?? e) });
          continue;
        }
        read.push({ peer, threadId, events: openCardEvents(log) });
      }
      return read;
    };
    const read = (await Promise.all([...this.peers.values()].map(fromPeer))).flat();
    // Each thread as it is now, once every log is read, as the caller seeds
    // in the same tick: one read early may have asked for a card since and
    // said it waits, which the summary from then (idle) would undo (Codex's
    // review). One handed over meanwhile had no card open (a thread with
    // one isn't), and is here now.
    const out: { thread: ThreadSummary; events: PersistedEvent[] }[] = [];
    for (const { peer, threadId, events } of read) {
      const now = peer.threads.get(threadId);
      if (now) out.push({ thread: now, events });
    }
    return out;
  }

  // A thread a draining runner had when it went, until it's taken in here.
  isArriving(threadId: string): boolean {
    return this.arriving.has(threadId);
  }

  // Why a thread on that list can't be reached now, for whoever writes to
  // it: a moment's wait, or, once it's been given up on, a restart.
  notHereYet(threadId: string): RpcError | undefined {
    if (!this.arriving.has(threadId)) return undefined;
    // Shown as it is: the Mac app gives a refused message back with it.
    if (this.arrivingSoon(threadId)) return new RpcError(ErrorCode.busy, 'The runner is handing over to a new one and this thread is still on its way; try again in a moment.');
    return new RpcError(ErrorCode.other, "That thread couldn't be opened after an update, so this didn't reach it. Nothing in it is lost: restarting Threadbear's runner tries again.");
  }

  arrivingSoon(threadId: string): boolean {
    return this.arriving.has(threadId) && !this.givenUp.has(threadId);
  }

  // Those given up on till a restart, for tb status.
  stuckIds(): string[] {
    return [...this.givenUp].filter((id) => this.arriving.has(id));
  }

  arrivingIds(): string[] {
    return [...this.arriving];
  }

  find(threadId: string): ThreadSummary | undefined {
    return this.ownerOf(threadId)?.threads.get(threadId);
  }

  // Every thread draining runners have, in the given lists.
  summaries(include: Bucket[] = ['inbox']): ThreadSummary[] {
    const want = new Set(include);
    const now = (this.deps.now ?? Date.now)();
    const out: ThreadSummary[] = [];
    for (const p of this.peers.values()) for (const t of p.threads.values()) if (want.has(bucketOf(t, now))) out.push(t);
    return out;
  }

  async search(query: string, limit: number): Promise<ThreadSummary[]> {
    const results = await Promise.all(
      [...this.peers.values()].map((p) =>
        p.client
          .call<{ threads: ThreadSummary[] }>('threads.search', { query, limit })
          .then((r) => r.threads.filter((t) => p.threads.has(t.id)))
          .catch(() => [] as ThreadSummary[]),
      ),
    );
    return results.flat();
  }

  // Passes a request about one of a draining runner's threads to it. Its
  // error comes back as an RpcError with the same code; -32030 (moved)
  // means it has just handed the thread over, which this side has heard by
  // then (the notification comes first on the same connection).
  async call(threadId: string, method: string, params: Record<string, unknown>): Promise<unknown> {
    const peer = this.ownerOf(threadId);
    if (!peer) throw new RpcError(ErrorCode.moved, 'That thread has moved to this runner.');
    try {
      return await peer.client.call(method, params);
    } catch (e) {
      throw asRpcError(e);
    }
  }

  // For runner.status.
  status(): DrainInfo[] {
    return [...this.peers.values()].map((p) => ({ ...p.info, threads: [...p.threads.keys()] }));
  }

  // `when: "now"`: every draining runner stops too.
  async stopAll(): Promise<void> {
    await Promise.all([...this.peers.values()].map((p) => p.client.call('drain.stop', {}).catch(() => {})));
  }

  close(): void {
    this.closing = true;
    for (const timer of this.retryTimers) clearTimeout(timer);
    this.retryTimers.clear();
    this.waiting = [];
    clearTimeout(this.nextTry);
    this.deferring = undefined;
    this.cameAcross.clear();
    for (const p of this.peers.values()) p.client.close();
    this.peers.clear();
  }
}

// Authenticate as a drain peer, with proof bound to the server kind and port.
export function connectDrain(port: number, token: string): Promise<RunnerClient> {
  return RunnerClient.connect(`ws://127.0.0.1:${port}/rpc`, token, { server: 'drain' });
}

// Use the system lsof for local RPC peer attribution.
export function lsofPath(exists: (file: string) => boolean = fs.existsSync): string {
  return ['/usr/sbin/lsof', '/usr/bin/lsof'].find(exists) ?? '/usr/sbin/lsof';
}

// ------------------------------------------------------------ PrimaryLink

// A draining runner's connection to the primary, on the runner's port,
// made when an agent tool first needs it and again after it drops.
export class PrimaryLink {
  private url: string;
  private token: string;
  private client?: Promise<RunnerClient>;

  constructor(host: string, port: number, token: string) {
    this.url = `ws://${host}:${port}/rpc`;
    this.token = token;
  }

  private connect(): Promise<RunnerClient> {
    if (!this.client) {
      // It says hello so the primary's log can name it (THREADBEAR-F: the
      // primary closed one as "not reading" and couldn't say whose it was).
      // Waited for: the primary answers once it knows which process this is,
      // and only then takes frames over 64 KiB (Daybreak finding 158), so a
      // big first call can't be cut off. Refuse the link if hello fails:
      // its mutation capability must be acknowledged before forwarding.
      const c = RunnerClient.connect(this.url, this.token).then(async (cl) => {
        try { await cl.call('hello', { client: 'threadbear-drain', version: RUNNER_VERSION, pid: process.pid, threadMutationGuard: 1, scheduleMutationGuard: 1, creationGuard: 1 }); }
        catch (e) { cl.close(); throw e; }
        return cl;
      });
      this.client = c;
      c.then(
        (cl) => void cl.waitClosed().then(() => {
          if (this.client === c) this.client = undefined;
        }),
        () => {
          if (this.client === c) this.client = undefined;
        },
      );
    }
    return this.client;
  }

  async call<T = any>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    let client: RunnerClient;
    try {
      client = await this.connect();
    } catch {
      throw new RpcError(ErrorCode.busy, "The new runner isn't answering yet; try again in a moment.");
    }
    try {
      return await client.call<T>(method, params);
    } catch (e) {
      throw asRpcError(e);
    }
  }

  close(): void {
    void this.client?.then((c) => c.close(), () => {});
    this.client = undefined;
  }
}

// ------------------------------------------------------------ ThreadRouter

// Threads that aren't on this runner: on the primary, those draining
// runners still have; on a draining runner, everything it has let go.
export type Elsewhere = {
  owns(threadId: string): boolean;
  find(threadId: string): Promise<ThreadSummary | undefined>;
  list(include: Bucket[]): Promise<ThreadSummary[]>;
  search(query: string, limit: number): Promise<ThreadSummary[]>;
  // A request for the runner that has the thread (params.threadId), or
  // threads.create.
  call(method: string, params: Record<string, unknown>): Promise<any>;
};

export function peersElsewhere(peers: Peers): Elsewhere {
  return {
    owns: (id) => peers.owns(id),
    find: async (id) => peers.find(id),
    list: async (include) => peers.summaries(include),
    search: (q, limit) => peers.search(q, limit),
    call: (method, params) => peers.call(String(params.threadId ?? ''), method, params),
  };
}

export function primaryElsewhere(link: PrimaryLink, runner: Pick<Runner, 'has'>): Elsewhere {
  return {
    owns: (id) => !runner.has(id),
    // Just this thread (THREADBEAR-F): list_schedules looks up every
    // schedule's thread at once, and all 900 summaries for each lookup piled
    // up past the primary's limit, which closed this link. An older primary
    // ignores ids and sends them all, so the one is still picked out here.
    find: async (id) => (await link.call<{ threads: ThreadSummary[] }>('threads.list', { include: ALL_BUCKETS, ids: [id] })).threads.find((t) => t.id === id),
    list: async (include) => (await link.call<{ threads: ThreadSummary[] }>('threads.list', { include })).threads,
    search: async (query, limit) => (await link.call<{ threads: ThreadSummary[] }>('threads.search', { query, limit })).threads,
    call: (method, params) => link.call(method, params),
  };
}

// Other runners' threads for a draining runner's agent tools, through the
// primary: a draining runner has stopped its own sync, but its kept turns
// still have to reach them. On 8 Nov a thread started from the cloud runner
// finished its turn on a draining M5 runner and couldn't send_message the
// cloud thread its brief said to report to. The primary lists them as its
// own tools have them (remoteThreads.list with forTools, which waits there
// for the backend's rows), and passes a call for one of them on through its
// relay (rpc.ts, THREAD_METHODS).
export function primaryRemote(link: Pick<PrimaryLink, 'call'>): RemoteControl {
  return {
    list: async () => {
      const r = await link.call<RemoteThreads>('remoteThreads.list', { forTools: true });
      return { runners: r?.runners ?? [], threads: r?.threads ?? [], ...(r?.order ? { order: r.order } : {}) };
    },
    call: (threadId, method, params) => link.call(method, { threadId, ...params }),
  };
}

// What the agent tools drive (threadbear-mcp.ts's ThreadControl): this
// runner's own threads directly, the rest wherever they are.
// What main.ts gives the router for other runners: cross-runner.ts's start.
export type CrossRunnerHooks = { start(threadId: string, req: StartRequest): Promise<string | undefined> };

export class ThreadRouter implements ThreadControl {
  private runner: Runner;
  private elsewhere: () => Elsewhere | undefined;
  private cross: () => CrossRunnerHooks | undefined;

  constructor(runner: Runner, elsewhere: () => Elsewhere | undefined, cross: () => CrossRunnerHooks | undefined = () => undefined) {
    this.runner = runner;
    this.elsewhere = elsewhere;
    this.cross = cross;
  }

  // Asking another runner (cross-runner.ts). Only a thread's own agent asks,
  // on the runner that has the thread.
  async startOn(threadId: string, req: StartRequest): Promise<string | undefined> {
    const c = this.cross();
    return c ? c.start(threadId, req) : undefined;
  }

  // The Elsewhere for a thread this runner doesn't have, if any.
  private away(threadId: string): Elsewhere | undefined {
    if (this.runner.has(threadId)) return undefined;
    const e = this.elsewhere();
    return e?.owns(threadId) ? e : undefined;
  }

  hello(): ReturnType<Runner['hello']> {
    return this.runner.hello();
  }

  // Always this runner's: it's asked by the session it runs itself.
  endTurnNudged(threadId: string): boolean {
    return this.runner.endTurnNudged(threadId);
  }

  unreadMessage(threadId: string): boolean {
    return this.runner.unreadMessage(threadId);
  }

  threadMessages(threadId: string): ReturnType<Runner['threadMessages']> {
    return this.runner.threadMessages(threadId);
  }

  cardReopened(threadId: string): boolean {
    return this.runner.cardReopened(threadId);
  }

  replyRewrite(threadId: string): boolean {
    return this.runner.replyRewrite(threadId);
  }

  replyResetSeq(threadId: string): number | undefined {
    return this.runner.replyResetSeq(threadId);
  }

  openSubagentCards(threadId: string): string[] {
    return this.runner.openSubagentCards(threadId);
  }

  ownWorkRunning(threadId: string): boolean {
    return this.runner.ownWorkRunning(threadId);
  }

  repliesWake(threadId: string): boolean {
    return this.runner.repliesWake(threadId);
  }

  shellJobs(threadId: string): string[] {
    return this.runner.shellJobs(threadId);
  }

  openShells(threadId: string): string[] {
    return this.runner.openShells(threadId);
  }

  heldAsks(threadId: string): string[] {
    return this.runner.heldAsks(threadId);
  }

  openPrs(threadId: string): ReturnType<Runner['openPrs']> {
    return this.runner.openPrs(threadId);
  }

  // Always this runner's, for the session it runs itself, as above.
  reviewOwes(threadId: string): ReturnType<Runner['reviewOwes']> {
    return this.runner.reviewOwes(threadId);
  }

  // A failure to reach the other runner leaves its threads out: list_threads
  // still shows this runner's.
  async list(include: Bucket[] = ['inbox']): Promise<ThreadSummary[]> {
    return this.listEverywhere(include).catch(() => this.runner.list(include));
  }

  // Throws instead, for matching a short id (threadbear-mcp.ts, allForIds):
  // a list without the other runner's threads said "No thread" for one of
  // them (12 Nov).
  async listEverywhere(include: Bucket[] = ['inbox']): Promise<ThreadSummary[]> {
    const local = this.runner.list(include);
    const e = this.elsewhere();
    return e ? mergeSummaries(local, await e.list(include)) : local;
  }

  async search(query: string, limit = 50): Promise<ThreadSummary[]> {
    const local = this.runner.search(query, limit);
    const e = this.elsewhere();
    return e ? mergeSummaries(local, await e.search(query, limit).catch(() => [])).slice(0, limit) : local;
  }

  async get(threadId: string): Promise<ThreadSummary> {
    const e = this.away(threadId);
    if (!e) return this.runner.get(threadId);
    const t = await e.find(threadId);
    if (!t) throw new RpcError(ErrorCode.threadNotFound, `Thread not found: ${threadId}`);
    return t;
  }

  async events(threadId: string, opts: Parameters<Runner['events']>[1] = {}): Promise<ReturnType<Runner['events']>> {
    const e = this.away(threadId);
    return e ? e.call('threads.events', { threadId, ...opts }) : this.runner.events(threadId, opts);
  }

  async create(params: Parameters<Runner['create']>[0]): Promise<ReturnType<Runner['create']>> {
    // A draining runner makes no threads; the primary does.
    const e = this.runner.keeping() ? this.elsewhere() : undefined;
    if (!e) return this.runner.createAfterModelProbe(params);
    // Its starter is here, where the primary can't see its mark: passed on
    // (runner/outside.ts).
    const by = params.startedBy?.threadId;
    const outside = params.outside ?? (by && this.runner.has(by) ? this.runner.get(by).outside?.source : undefined);
    return e.call('threads.create', { ...params, ...(outside ? { outside } : {}) });
  }

  async send(threadId: string, text: string, images: Parameters<Runner['send']>[2] = [], opts: Parameters<Runner['send']>[3] = {}): Promise<{ turnId: string }> {
    const e = this.away(threadId);
    // The runner's own note (tb red-watch) stays one on a draining runner.
    const own = opts.origin === 'runner' ? { origin: 'runner', ...(opts.wakeReason ? { wakeReason: opts.wakeReason } : {}) } : {};
    return e ? e.call('threads.send', { threadId, text, images, ...own, ...(opts.answers ? { answers: opts.answers } : {}), ...(opts.ceiling ? { ceiling: opts.ceiling } : {}), ...(opts.notOwner ? { notOwner: true } : {}), ...(opts.outside ? { outside: opts.outside } : {}), ...(opts.sender ? { sender: opts.sender } : {}) }) : this.runner.send(threadId, text, images, opts);
  }

  async getReview(threadId: string, reviewId: string): Promise<ReturnType<Runner['getReview']>> {
    const e = this.away(threadId);
    return e ? e.call('reviews.get', {threadId, reviewId}) : this.runner.getReview(threadId, reviewId);
  }

  async createReview(threadId: string, input: Parameters<Runner['createReview']>[1]): Promise<ReturnType<Runner['createReview']>> {
    const e = this.away(threadId);
    return e ? e.call('reviews.create', {threadId, ...input}) : this.runner.createReview(threadId, input);
  }

  // Only a thread's own agent makes its buttons, from its CLI on the
  // runner that has the thread, so this never goes elsewhere either.
  // ask_council (runner/council.ts): the thread's agent is here, so its
  // council starts here.
  askCouncil(threadId: string, ask: Parameters<Runner['askCouncil']>[1]): ReturnType<Runner['askCouncil']> {
    return this.runner.askCouncil(threadId, ask);
  }

  createButton(threadId: string, input: Parameters<Runner['createButton']>[1]): ReturnType<Runner['createButton']> {
    return this.runner.createButton(threadId, input);
  }

  folderPanel(cwd: string, name: string): ReturnType<Runner['folderPanel']> {
    return this.runner.folderPanel(cwd, name);
  }

  // Only a thread's own agent asks, from its CLI on the runner that has the
  // thread, so this never goes elsewhere.
  requestSecret(threadId: string, req: SecretRequest): Promise<SecretAnswer> {
    return this.runner.requestSecret(threadId, req);
  }

  // A thread on the other runner counts as having full access: this one
  // can't see what its turn started with (threadbear-mcp.ts, "Raising access").
  async accessOf(threadId: string): Promise<PermissionMode> {
    return this.away(threadId) ? 'full' : this.runner.accessOf(threadId);
  }

  // Likewise for a threadbear tool's own card (threadbear-mcp.ts, "Raising access").
  requestAgentApproval(threadId: string, req: AgentApprovalRequest): Promise<ToolApprovalAnswer> {
    return this.runner.requestAgentApproval(threadId, req);
  }

  // Only a thread's own agent pins, and its CLI is a child of the runner
  // that has the thread, so these never have to go elsewhere.
  pin(threadId: string, target: Parameters<Runner['pin']>[1]): ReturnType<Runner['pin']> {
    return this.runner.pin(threadId, target);
  }

  unpin(threadId: string, highlightId: string): ReturnType<Runner['unpin']> {
    return this.runner.unpin(threadId, highlightId);
  }

  // Likewise: the request waits on this runner, which the app's
  // threads.panelShown reaches through the primary.
  showPanel(threadId: string, ask: Parameters<Runner['showPanel']>[1]): ReturnType<Runner['showPanel']> {
    return this.runner.showPanel(threadId, ask);
  }

  async update(upd: Parameters<Runner['update']>[0]): Promise<ReturnType<Runner['update']>> {
    const e = this.away(upd.threadId);
    // An older runner reads a move without `unconfine: false` as the user's
    // (the sandbox experiment's flag, taken out here 16 Nov 2026), so an
    // agent's says so that way too.
    return e ? e.call('threads.update', { ...upd, unconfine: upd.byAgent !== true }) : this.runner.update(upd);
  }

  async interrupt(threadId: string, opts: Parameters<Runner['interrupt']>[1] = {}): Promise<Record<string, never>> {
    const e = this.away(threadId);
    // The router is what agents' tools go through, so this isn't Mike's Stop.
    return e ? e.call('threads.interrupt', { threadId, byAgent: true, ...(opts.controlCeiling !== undefined ? { controlCeiling: opts.controlCeiling } : {}) }) : this.runner.interrupt(threadId, opts);
  }

  async delete(threadId: string): Promise<Record<string, never>> {
    const e = this.away(threadId);
    return e ? e.call('threads.delete', { threadId }) : this.runner.delete(threadId);
  }
}

// The phone's commands (sync.ts's CommandHost): this runner's threads
// directly, and one a draining runner still has over there, as the app's
// RPCs go (rpc.ts's forward). Without this a command for a thread
// finishing its turn on the old runner failed with "Thread not found".
export function phoneCommands(runner: Runner, remote?: Pick<Peers, 'owns' | 'call'> & Partial<Pick<Peers, 'notHereYet'>>): CommandHost {
  // On no runner for now: said so, never "Thread not found" (sync.ts leaves
  // one that's only a moment away for later, so this is mostly the rest).
  const reachable = (threadId: string) => {
    const e = runner.has(threadId) ? undefined : remote?.notHereYet?.(threadId);
    if (e) throw e;
  };
  const at = <T>(threadId: string, method: string, params: Record<string, unknown>, here: () => T): T | Promise<unknown> => {
    reachable(threadId);
    if (runner.has(threadId) || !remote?.owns(threadId)) return here();
    // Just handed over (-32030): this runner has it by now.
    return remote.call(threadId, method, { threadId, ...params }).catch((e) => {
      if (isMoved(e) && runner.has(threadId)) return here();
      throw e;
    });
  };
  return {
    send: (id, text, images, o) => {
      reachable(id);
      if (runner.has(id) || !remote?.owns(id)) return runner.send(id, text, images, o);
      // Draining peer on this same Mac: copy any phone videos into the shared
      // thread media folder and inline their paths before forwarding threads.send,
      // so even an older draining runner handles them with no extra RPC surface.
      let body = text;
      let fallbackOpts = o;
      if (o.videos?.length) {
        const mediaDir = path.join(paths.threads(runner.cfg.home), id, 'media');
        const saved = o.videos.map((v) => copyVideoInto(mediaDir, v.path, v.name));
        body = placeVideoPaths(text, saved);
        fallbackOpts = { ...o, videos: undefined };
      }
      return at(id, 'threads.send', { text: body, ...(images.length ? { images } : {}), origin: o.origin, ...(o.wakeReason ? { wakeReason: o.wakeReason } : {}), ...(o.answers ? { answers: o.answers } : {}), ...(o.askViews ? { askViews: o.askViews } : {}), ...(o.notOwner ? { notOwner: true } : {}), ...(o.ceiling ? { ceiling: o.ceiling } : {}), ...(o.outside ? { outside: o.outside } : {}) }, () => runner.send(id, body, images, fallbackOpts)) as { turnId: string };
    },
    confirmRequestStart: (id, approvalId, claim, release) =>
      at(id, 'drain.confirmRequestStart', { approvalId, claim, release }, () => runner.confirmRequestStart(id, approvalId, claim, release)),
    respondApproval: (p) => at(p.threadId, 'approvals.respond', { ...p }, () => runner.respondApproval(p)),
    // Opened by sync.ts already; a thread still on a draining runner gets
    // it over the local link, both runners sharing the one data dir.
    answerSecret: (p) => at(p.threadId, 'secrets.answer', { ...p }, () => runner.answerSecret(p)),
    // An older runner reads a change without `unconfine: false` as the
    // user's (the sandbox experiment's flag), so an agent's says so.
    update: (p) => at(p.threadId, 'threads.update', { ...p, ...(p.byAgent ? { unconfine: false } : {}) }, () => runner.update(p)),
    hibernateWhen: (p) => at(p.threadId, 'threads.hibernateWhen', { ...p }, () => runner.hibernateWhen(p)),
    keepWaiting: (id, wake) => at(id, 'threads.keepWaiting', { id: wake }, () => runner.keepWaiting(id, wake)),
    // Up to whatever it has: markSeen keeps it within the thread's events.
    markSeen: (id) => at(id, 'threads.markSeen', { seq: Number.MAX_SAFE_INTEGER }, () => runner.markSeen(id, runner.get(id).lastSeq)),
    create: (p) => runner.createAfterModelProbe(p),
    // A draining runner makes no threads: wait for the thread to move (round-two review).
    startFollowUp: async (p) => {
      reachable(p.threadId);
      if (!runner.has(p.threadId) && remote?.owns(p.threadId)) throw new RpcError(ErrorCode.busy, CARRY_ON_MOVING);
      return runner.startFollowUp(p);
    },
    share: (id, p) => at(id, 'threads.share', { ...p }, () => runner.share(id, p)),
    interrupt: (id, opts) => at(id, 'threads.interrupt', opts?.byMike === false ? { byAgent: true } : {}, () => runner.interrupt(id, { byMike: opts?.byMike !== false })),
    pressButton: (id, buttonId) => at(id, 'buttons.press', { buttonId }, () => runner.pressButton(id, buttonId)),
    listReviews: (id) => at(id, 'reviews.list', {}, () => runner.listReviews(id)),
    getReview: (id, reviewId) => at(id, 'reviews.get', { reviewId }, () => runner.getReview(id, reviewId)),
    respondReview: (id, reviewId, revision, draft) => at(id, 'reviews.respond', { reviewId, revision, draft }, () => runner.respondReview(id, reviewId, revision, draft)),
    threadCommands: (id) => at(id, 'threads.commands', {}, () => runner.threadCommands(id)),
  };
}

// What the schedule tools drive: this runner's Scheduler, or on a draining
// runner (whose scheduler has stopped) the primary's, over the link.
export function scheduleRouter(local: Scheduler, link: () => PrimaryLink | undefined): ScheduleControl {
  const list = async (threadId?: string) => {
    const l = link();
    if (!l) return local.list(threadId);
    return (await l.call<{ schedules: ReturnType<Scheduler['list']> }>('schedules.list', threadId ? { threadId } : {})).schedules;
  };
  return {
    // Its maker's mark, which the primary can't see from here (runner/outside.ts).
    create: async (p) => {
      const l = link();
      const outside = p.outside ?? (p.createdBy ? local.outsideOf(p.createdBy) : undefined);
      return l ? (await l.call('schedules.create', { ...p, ...(outside ? { outside } : {}) })).schedule : local.create(p);
    },
    list,
    find: async (idOrPrefix) => {
      if (!link()) return local.find(idOrPrefix);
      const hits = (await list()).filter((s) => s.id === idOrPrefix || s.id.startsWith(idOrPrefix));
      if (hits.length === 1) return hits[0];
      throw new RpcError(ErrorCode.scheduleNotFound, hits.length ? `${idOrPrefix} matches ${hits.length} schedules; use more of the id.` : `No schedule ${idOrPrefix}.`);
    },
    update: async (p) => {
      const l = link();
      const outside = p.outside ?? (p.by ? local.outsideOf(p.by) : undefined);
      return l ? (await l.call('schedules.update', { ...p, ...(outside ? { outside } : {}) })).schedule : local.update(p);
    },
    delete: async (scheduleId, expectedAuthority) => {
      const l = link();
      return l ? l.call('schedules.delete', { scheduleId, expectedAuthority }) : local.delete(scheduleId, expectedAuthority);
    },
  };
}

type Link = Pick<PrimaryLink, 'call'>;

// What the project tools drive. Projects belong to the primary, so once
// this runner is draining its tools read and change them there
// (drain.projects), as this runner's own copy stops at the handover. A turn
// kept here can last an hour, so refusing until the handover is over would
// lose most of what agents write at the end of a long turn (29 Oct: 131
// refused calls in three days). Joining or leaving changes the thread,
// though, and a thread kept here is still this runner's: that part happens
// here, against the primary's copy of the project, and moves across with
// the thread.
export function projectRouter(
  local: Projects,
  link: () => Link | undefined,
  opts: { draining: () => boolean; holds: (threadId: string) => boolean },
): ProjectControl {
  // Where a change goes: the primary, once this runner knows where it is.
  const primary = (): Link | undefined => {
    const l = link();
    if (!l && opts.draining()) throw new Error('Threadbear is starting its new runner; try the project tool again in a few seconds.');
    return l;
  };
  const there = async <K extends DrainProjectOp>(l: Link, op: K, args: Parameters<Projects[K]>): Promise<Awaited<ReturnType<Projects[K]>>> => {
    try {
      return (await l.call<{ result: Awaited<ReturnType<Projects[K]>> }>('drain.projects', { op, args })).result;
    } catch (e) {
      // A rollback can leave an older release as the primary.
      if (e instanceof RpcError && e.code === ErrorCode.methodNotFound) {
        throw new Error("The new runner is an older release that can't change projects for a thread finishing its turn on this one. Make the change in your next turn.");
      }
      throw e;
    }
  };
  const changeHere = async (l: Link, threadId: string, change: MembershipChange) => {
    for (const id of [...(change.add ?? []), ...(change.remove ?? [])]) {
      const rec = await there(l, 'find', [id]);
      if (rec) local.adopt(rec);
    }
    return local.changeMembership(threadId, change);
  };
  return {
    list: async (o) => {
      const l = link();
      return l ? there(l, 'list', [o]) : local.list(o);
    },
    get: async (projectId) => {
      const l = link();
      return l ? there(l, 'get', [projectId]) : local.get(projectId);
    },
    // No such project comes back as null.
    find: async (q) => {
      const l = link();
      return l ? ((await there(l, 'find', [q])) ?? undefined) : local.find(q);
    },
    create: async (p) => {
      const l = primary();
      if (!l) return local.create(p);
      // The primary doesn't have the threads kept here: they join here.
      const ids = p.threadIds ?? [];
      const made = await there(l, 'create', [{ ...p, threadIds: ids.filter((t) => !opts.holds(t)) }]);
      for (const t of ids.filter(opts.holds)) await changeHere(l, t, { add: [made.id], by: p.by });
      return made;
    },
    update: async (projectId, params) => {
      const l = primary();
      return l ? there(l, 'update', [projectId, params]) : local.update(projectId, params);
    },
    // An older primary has no editNotes, and refuses it rather than saving
    // edits worked out here on notes it may have changed.
    editNotes: async (projectId, edits, o) => {
      const l = primary();
      return l ? there(l, 'editNotes', [projectId, edits, o]) : local.editNotes(projectId, edits, o);
    },
    appendNote: async (projectId, text, by) => {
      const l = primary();
      return l ? there(l, 'appendNote', [projectId, text, by]) : local.appendNote(projectId, text, by);
    },
    addLinks: async (projectId, links) => {
      const l = primary();
      return l ? there(l, 'addLinks', [projectId, links]) : local.addLinks(projectId, links);
    },
    removeLinks: async (projectId, urls) => {
      const l = primary();
      return l ? there(l, 'removeLinks', [projectId, urls]) : local.removeLinks(projectId, urls);
    },
    changeMembership: async (threadId, change) => {
      const l = primary();
      if (!l) return local.changeMembership(threadId, change);
      return opts.holds(threadId) ? changeHere(l, threadId, change) : there(l, 'changeMembership', [threadId, change]);
    },
    chooseIcon: async (projectId, choice, by) => {
      const l = primary();
      return l ? there(l, 'chooseIcon', [projectId, choice, by]) : local.chooseIcon(projectId, choice, by);
    },
  };
}

// What the task tools drive. Tasks belong to the primary too (it follows
// Convex and owns tasks.json), so once this runner is draining its tools
// read and change them there (drain.tasks), like projectRouter.
export function taskRouter(local: ProjectTaskStore, link: () => Link | undefined, opts: { draining: () => boolean; ownerSaid?: TaskControl['ownerSaid'] }): TaskControl {
  // A kept thread's task change made on the new runner can leave a task of
  // the user's waiting on its done card there, which this runner's frozen
  // copy never hears of: asked of the new one after each change, and kept
  // for the end of the turn's archive check (runner.ts taskWaitWhy).
  const waitsThere = new Map<string, string | undefined>();
  const via = async <K extends DrainTaskOp>(op: K, args: Parameters<ProjectTaskStore[K]>): Promise<ReturnType<ProjectTaskStore[K]>> => {
    const here = () => (local[op] as (...a: unknown[]) => ReturnType<ProjectTaskStore[K]>).apply(local, args);
    const read = op === 'list' || op === 'find';
    const l = link();
    // Reads use this runner's last copy until the new one answers; changes
    // wait for it.
    if (!l) {
      if (opts.draining() && !read) throw new Error('Threadbear is starting its new runner; try the task tool again in a few seconds.');
      return here();
    }
    try {
      return (await l.call<{ result: ReturnType<ProjectTaskStore[K]> }>('drain.tasks', { op, args })).result;
    } catch (e) {
      // The new runner still starting, or an older release (a rollback).
      if (read) return here();
      if (e instanceof RpcError && e.code === ErrorCode.methodNotFound) {
        throw new Error("The new runner is an older release that can't change tasks for a thread finishing its turn on this one. Make the change in your next turn.");
      }
      throw e;
    }
  };
  return {
    on: () => local.on(),
    workspace: () => local.workspace(),
    activity: (query) => local.activity(query),
    list: (o) => via('list', [o ?? {}]),
    // No such task comes back as null.
    find: async (ref, projectId) => (await via('find', projectId === undefined ? [ref] : [ref, projectId])) ?? undefined,
    create: (p) => via('create', [p]),
    update: async (id, e) => {
      const task = await via('update', [id, e]);
      const threadId = e.addThread;
      if (threadId && opts.draining() && link()) {
        try {
          waitsThere.set(threadId, (await via('waitingWhy', [threadId])) ?? undefined);
        } catch {
          // An older new runner, or the link dropped: an agent's done on a
          // task left open there is one waiting for the user's tick.
          if (e.state === 'done' && !e.userAsked && task.state !== 'done' && local.workspace()) waitsThere.set(threadId, TASK_WAIT_WHY);
        }
      }
      return task;
    },
    waitingWhy: (threadId) => (waitsThere.has(threadId) ? waitsThere.get(threadId) : local.waitingWhy(threadId)),
    forgetClosingWith: async (threadId, gone = false) => {
      // Its notes go (shelved or deleted), there as here.
      if (opts.draining()) waitsThere.set(threadId, undefined);
      if (!opts.draining()) return local.forgetClosingWith(threadId, gone);
      try {
        await via('forgetClosingWith', [threadId, gone]);
      } catch {
        // Not reachable, or an older new runner: its Tasks page may go on
        // showing the mark until the task changes.
      }
    },
    ...(opts.ownerSaid ? { ownerSaid: opts.ownerSaid } : {}),
  };
}
