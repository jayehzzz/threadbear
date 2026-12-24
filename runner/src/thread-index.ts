// The sidebar table (step 6 part 2, docs/archive/step6-plan.md): this runner's
// threads as small `threadIndex` rows in the backend, and the other
// runners' rows watched live and handed to the Mac app as
// `remoteThreads.updated`, so the app lists every runner's threads and only
// talks to another runner while one of its threads is open. Runners never
// talk to each other; the backend is between them.
//
// A row is written only when something a sidebar row shows changes. The
// preview line and the last activity time go up with it but never cause a
// write by themselves: they move all through a turn, and a write is what
// re-runs every watching query.
import type { Clock, TimerHandle } from './clock.ts';
import type { Logger } from './log.ts';
import type { ThreadMoving } from './moves.ts';
import type { ThreadSummary } from './protocol.ts';
import type { Notification } from './runner.ts';
import { digest, formatDigest, keepUsedSchemas, parseDigest, projectByShape, schemaId, stableStringify, type DeepShape, type FieldShape } from './sync-cache.ts';
import { forbiddenText } from './backend-errors.ts';
import type { Post, Subscribe } from './sync.ts';
import { isThreadIdShape } from './thread-id.ts';
import { settleSince, SINCE_SETTLE_MS } from './since-settle.ts';

export type IndexRow = {
  threadId: string;
  title: string;
  cwd: string;
  accountId: string;
  poolId?: string;
  provider: string;
  model?: string;
  status: string;
  needsYou: boolean;
  unread: boolean;
  preview: string;
  createdAt: string;
  lastActivityAt: string;
  snoozedUntil?: string;
  archivedAt?: string;
  starredAt?: string;
  startedBy?: { kind: string; label: string; icon?: string; threadTitle?: string; why?: string };
  asked?: string;
  keywords?: string;
  // Its access mode (API 88), so another Mac's composer shows what it
  // really is; left out by an older runner, and that Mac says it can't tell.
  permissionMode?: string;
  // What it's waiting on (API 99), so another Mac sorts it as this one does.
  waitState?: string;
  // When its turn under way started (API 170), for the row's timer.
  turnStartedAt?: string;
};

// What the Mac app gets (docs/protocol/runners.md, "Other runners' threads").
// `box`: a thread's box on a virtual runner (docs/virtual-runners.md), with
// its state, which counts as online while it starts or sleeps (decision 6).
// `waiting`: a message wants it woken, and its virtual runner has its
// maxBoxes up: it wakes when one sleeps, and the message waits meanwhile.
// `unsure`: the provider made more than one machine for its box and which
// holds the thread's work isn't known yet; each message tries the next.
// `unreachable`: no heartbeat for 5 minutes, but the provider still has it.
// `service` (API 94): its virtual runner's id. `login`: the Claude login its
// cloud token is for (even when healthy, so Relay.logins resolves that Mac
// login and its models). `token`: its login has no cloud token ('none') or a
// refused one ('dead'), so the thread shows the token card.
type BoxView = { state: string; waiting?: true; unreachable?: true; unsure?: true; service?: string; token?: 'none' | 'dead'; login?: string };
type RemoteRunner = { id: string; name: string; icon?: string; online: boolean; lastSeenAt: string; wakeUntil?: number; followProblem?: string; box?: BoxView };
// A virtual runner, for Runs on's entries after the machines (API 94, the
// virtualRunners experiment, the main Mac's key only).
export type VirtualRunner = { id: string; name: string; provider: string };
// `moving`: set by the main Mac's runner for a move it knows of (main.ts
// remoteMoving), never by the backend's rows.
export type RemoteThread = IndexRow & { runnerId: string; moving?: ThreadMoving };
// `order`: Mike's runner order (backend API 58), every runner's id, this
// one's too, for the app's Settings > Runners. Left out before it's heard.
export type RemoteThreads = { runners: RemoteRunner[]; threads: RemoteThread[]; order?: string[]; ready?: boolean; services?: VirtualRunner[] };

type RawRunner = { runnerId: string; name: string; icon?: string; lastSeenAt: number; wakeUntil?: number; followProblem?: string; box?: { state?: unknown; waiting?: unknown; unreachable?: unknown; unsure?: unknown; service?: unknown; token?: unknown; login?: unknown } };

// A box's view as the backend gave it, only what's of the expected shape.
function boxView(b: NonNullable<RawRunner['box']>): BoxView {
  const short = (x: unknown) => (typeof x === 'string' && x.length > 0 && x.length <= 200 ? x : undefined);
  const token = b.token === 'none' || b.token === 'dead' ? b.token : undefined;
  const login = short(b.login);
  return {
    state: typeof b.state === 'string' ? b.state : 'expired',
    ...(b.waiting === true ? { waiting: true as const } : {}),
    ...(b.unreachable === true ? { unreachable: true as const } : {}),
    ...(b.unsure === true ? { unsure: true as const } : {}),
    ...(short(b.service) ? { service: short(b.service)! } : {}),
    ...(login ? { login } : {}),
    ...(token && login ? { token } : {}),
  };
}
type SinceRow = RemoteThread & { updatedMs?: number; deleted?: boolean };

const FLUSH_MS = 1000;
const BATCH = 50;
// As on the phone: not heard from for this long is offline.
const ONLINE_MS = 3 * 60_000;

/**
 * A thread's box on a virtual runner is reachable in every state but these
 * (convex/lib.ts boxStateReachable, the same rule): a message for it starts
 * or wakes a box, so its runner not heartbeating isn't it being offline.
 */
function boxReachable(state: unknown): boolean {
  return typeof state === 'string' && state !== 'destroying' && state !== 'expired';
}
// The other runners' threads are watched only while a Mac app is
// connected, and for a while after it goes, so an app relaunching doesn't
// start the watch again. Each re-run of that watch reads every one of the
// other runners' rows, so a runner nobody looks at (Bruce, with no app)
// watching a busy Mac's 500 threads was three quarters of the backend's
// database reads (docs/convex-backend.md, "Usage and the free plan").
const WATCH_CHECK_MS = 15_000;
const UNWATCH_AFTER_MS = 2 * 60_000;

export function toIndexRow(t: ThreadSummary, withStartedBy = true, withStars = true, withAsked = true, withKeywords = true, withMode = true, withWaitState = true, withPool = true, withTurnStart = true): IndexRow {
  const row: IndexRow = {
    threadId: t.id,
    title: t.title,
    cwd: t.cwd,
    accountId: t.accountId,
    provider: t.provider,
    status: t.status,
    needsYou: t.needsYou,
    unread: t.lastSeq > t.lastSeenSeq,
    preview: t.preview,
    createdAt: t.createdAt,
    lastActivityAt: t.lastActivityAt,
  };
  if (withPool && t.poolId) row.poolId = t.poolId;
  if (t.model) row.model = t.model;
  if (t.snoozedUntil) row.snoozedUntil = t.snoozedUntil;
  if (t.archivedAt) row.archivedAt = t.archivedAt;
  if (withStars && t.starredAt) row.starredAt = t.starredAt;
  // Changes only when Mike sends, which moves the status anyway, so it
  // costs no writes of its own.
  if (withAsked && t.asked) row.asked = t.asked;
  // Changes after a look or once from the keyword sweep, so rarely.
  if (withKeywords && t.keywords) row.keywords = t.keywords;
  // Changes only when Mike picks another (or a plan ends), so rarely.
  if (withMode && t.permissionMode) row.permissionMode = t.permissionMode;
  // Moves with the status, mostly, and the sections need it.
  if (withWaitState && t.waitState && !t.archivedAt) row.waitState = t.waitState;
  // Moves only as a turn starts or ends, which moves the status anyway.
  if (withTurnStart && t.turnStartedAt && !t.archivedAt) row.turnStartedAt = t.turnStartedAt;
  if (withStartedBy && t.startedBy) {
    // Not the thread's id: only the row's tooltip uses this, by that title.
    const { kind, label, icon, threadTitle, why } = t.startedBy;
    row.startedBy = { kind, label, ...(icon ? { icon } : {}), ...(threadTitle ? { threadTitle } : {}), ...(why ? { why } : {}) };
  }
  return row;
}

// Every top-level and nested sidebar field hashed by writeKey (excluding
// preview and lastActivityAt), enforced by TypeScript so adding a field
// anywhere in IndexRow requires declaring it here.
export const INDEX_ROW_SHAPE = {
  threadId: 1,
  title: 1,
  cwd: 1,
  accountId: 1,
  poolId: 1,
  provider: 1,
  model: 1,
  status: 1,
  needsYou: 1,
  unread: 1,
  createdAt: 1,
  snoozedUntil: 1,
  archivedAt: 1,
  starredAt: 1,
  startedBy: { kind: 1, label: 1, icon: 1, threadTitle: 1, why: 1 },
  asked: 1,
  keywords: 1,
  permissionMode: 1,
  waitState: 1,
  turnStartedAt: 1,
} as const satisfies DeepShape<Omit<IndexRow, 'preview' | 'lastActivityAt'>>;

type IndexTakes = {
  startedBy: boolean;
  stars: boolean;
  asked: boolean;
  keywords: boolean;
  mode: boolean;
  waitState: boolean;
  pool: boolean;
  turnStart: boolean;
};

const indexSchemaMemo = new Map<string, { sid: string; shape: FieldShape }>();

function indexSchemaFor(takes: IndexTakes): { sid: string; shape: FieldShape } {
  const key = `${+takes.startedBy}${+takes.stars}${+takes.asked}${+takes.keywords}${+takes.mode}${+takes.waitState}${+takes.pool}${+takes.turnStart}`;
  const cached = indexSchemaMemo.get(key);
  if (cached) return cached;
  const s: Record<string, FieldShape> = { ...INDEX_ROW_SHAPE };
  if (!takes.startedBy) delete s.startedBy;
  if (!takes.stars) delete s.starredAt;
  if (!takes.asked) delete s.asked;
  if (!takes.keywords) delete s.keywords;
  if (!takes.mode) delete s.permissionMode;
  if (!takes.waitState) delete s.waitState;
  if (!takes.pool) delete s.poolId;
  if (!takes.turnStart) delete s.turnStartedAt;
  const out = { sid: schemaId(s), shape: s as FieldShape };
  indexSchemaMemo.set(key, out);
  return out;
}

function legacyWriteKey(r: IndexRow): string {
  const { preview: _p, lastActivityAt: _l, ...rest } = r;
  return digest(JSON.stringify(rest));
}

export function writeKey(r: IndexRow, takes: IndexTakes = { startedBy: true, stars: true, asked: true, keywords: true, mode: true, waitState: true, pool: true, turnStart: true }): { entry: string; sid: string; shape: FieldShape } {
  const { preview: _p, lastActivityAt: _l, ...rest } = r;
  const archived = Boolean(r.archivedAt);
  const { sid, shape } = indexSchemaFor(takes);
  const hash = digest(stableStringify(archived ? projectByShape(rest, shape) : rest));
  return { entry: formatDigest(archived, sid, hash), sid, shape };
}

export class ThreadIndex {
  private deps: {
    post: Post;
    subscribe?: Subscribe;
    key?: string;
    runnerId: string;
    home: string;
    host: { list(include: ('inbox' | 'snoozed' | 'archived')[]): ThreadSummary[]; onNotification(fn: (n: Notification) => void): () => void };
    publish?: (n: Notification) => void;
    clock: Clock;
    log: Logger;
    // Whether the backend's validator knows startedBy (API 23). It would turn
    // the whole batch down otherwise, and the sidebar would stop updating.
    takesStartedBy?: () => boolean;
    takesStars?: () => boolean;
    // Whether it knows `asked` (API 32).
    takesAsked?: () => boolean;
    // Whether it knows `keywords` (API 74).
    takesKeywords?: () => boolean;
    // Whether it knows `permissionMode` (API 88).
    takesMode?: () => boolean;
    // Whether it knows `waitState` (API 99).
    takesWaitState?: () => boolean;
    takesPool?: () => boolean;
    // Whether it knows `turnStartedAt` (API 170).
    takesTurnStart?: () => boolean;
    // Whether the backend can answer with only the rows changed since the
    // last answer (API 29). Without it, every re-run reads every row.
    takesSince?: () => boolean;
    // Whether the backend has the runner order for the main key (API 58).
    takesOrder?: () => boolean;
    // Whether to watch the virtual runners (API 94, the experiment, the main key).
    takesServices?: () => boolean;
    // Whether a Mac app is connected to this runner. Only an app shows the
    // other runners' threads, so with none there's nothing to watch them
    // for. Left out, they're always watched.
    appConnected?: () => boolean;
    // What was sent before the runner last stopped (sync-cache.ts): a start
    // then writes only what changed, and doesn't read every row to prune.
    seed?: () => { at: number; rows: Record<string, string>; schemas?: Record<string, FieldShape>; removed?: string[]; archived?: boolean } | undefined;
    onSent?: () => void;
    // A thread finishing on the release that handed over (sync.ts SyncDeps).
    elsewhere?: (threadId: string) => boolean;
  };
  private running = false;
  private sent = new Map<string, string>(); // threadId -> writeKey as sent
  private schemas = new Map<string, FieldShape>(); // schemaId -> shape for cached digests
  private fullAt = 0;
  private removing: string[] = []; // on their way: saved with the rest
  private dirty = new Map<string, IndexRow>();
  // The threads whose rows are in the write under way.
  private writing = new Set<string>();
  private removed = new Set<string>();
  private full = true;
  private timer?: TimerHandle;
  private flushing = false;
  private flushFails = 0;
  private unlisten?: () => void;
  private unsubscribe?: () => void;
  private remote: RemoteThreads = { runners: [], threads: [] };
  private wakeExpiry?: { at: number; timer: TimerHandle; refresh: () => void };
  // Mike's runner order, watched with the other runners (API 58).
  private order?: string[];
  private unsubOrder?: () => void;
  // The virtual runners, watched with the other runners (API 94).
  private services?: VirtualRunner[];
  private unsubServices?: () => void;
  // A backend before API 54 dropped a runner key's archived rows while this
  // remembered them as sent: they go once more, then this says so (snapshot).
  private archivedSent = false;
  private archivedWanted = false;
  // The backend said this runner's key can't read other runners' threads.
  private refused = false;
  // Whether the list has had the backend's answer since the watch started
  // (or been refused), so the agent tools wait for it only until then.
  private answered = false;
  private watchTimer?: TimerHandle;
  private appGoneAt?: number;
  // Watching only what changed (API 29): the other runners, their rows by
  // thread, and per runner the time the rows subscription asks from, just
  // past the newest of its rows heard; a while after hearing rows, one fresh
  // read from before them, for a write that started first and landed second
  // (since-settle.ts). A runner with no entry gets all its rows.
  private watchingSince = false;
  private runnersHeard: RawRunner[] = [];
  private rows = new Map<string, Map<string, RemoteThread>>();
  private since = new Map<string, number>();
  private rowsKey?: string;
  private unsubRows?: () => void;
  private settle = settleSince(
    (run, ms) => {
      const timer = this.deps.clock.setTimeout(run, ms);
      return () => timer.cancel();
    },
    SINCE_SETTLE_MS,
    // The fresh read, for the runners still listed: its first answer, merged
    // as any answer from a time is.
    (from, done) => {
      const runners = [...from].filter(([runnerId]) => this.since.has(runnerId)).map(([runnerId, since]) => ({ runnerId, since }));
      if (!runners.length || !this.deps.subscribe) {
        done(true);
        return () => {};
      }
      let first = true;
      const close = this.deps.subscribe(
        'sync:threadIndexSince',
        { key: this.deps.key, runners },
        (v) => {
          if (!first) return;
          first = false;
          this.onRows(v, runners);
          done(true);
        },
        (e) => {
          if (!first) return;
          first = false;
          this.deps.log.warn('reading the other runners’ threads again failed', { error: String(e) });
          done(false);
        },
      );
      // None once closed (the watch stopped).
      return () => {
        first = false;
        close();
      };
    },
  );

  constructor(deps: ThreadIndex['deps']) {
    this.deps = deps;
  }

  /** Once a heartbeat says the backend has the table (API 12). */
  start(): void {
    if (this.running) return;
    this.running = true;
    this.full = true;
    const all = this.deps.host.list(['inbox', 'snoozed', 'archived']);
    const seed = this.deps.seed?.();
    if (seed) {
      this.sent = new Map(Object.entries(seed.rows));
      this.schemas = new Map(Object.entries(seed.schemas ?? {}));
      this.fullAt = seed.at;
      this.archivedSent = seed.archived === true;
      this.full = false;
      const here = new Set(all.map((t) => t.id));
      for (const id of seed.removed ?? []) if (!here.has(id)) this.removed.add(id);
      // One the file says is up whose thread isn't here (nor finishing on the
      // release before): deleted while sync wasn't listening. A start from the
      // file has no full write to drop it. Written again if it turns up.
      for (const id of [...this.sent.keys()]) {
        if (here.has(id) || this.deps.elsewhere?.(id)) continue;
        this.sent.delete(id);
        this.removed.add(id);
      }
    }
    for (const t of all) this.mark(t);
    this.unlisten = this.deps.host.onNotification((n) => {
      if (n.method === 'thread.updated') this.mark(n.params.thread);
      else if (n.method === 'thread.deleted') {
        this.dirty.delete(n.params.threadId);
        this.sent.delete(n.params.threadId);
        this.removed.add(n.params.threadId);
        this.deps.onSent?.();
      } else return;
      this.schedule();
    });
    if (this.archivedWanted) {
      this.archivedWanted = false;
      this.resendArchived();
    }
    this.schedule(0);
    this.appGoneAt = undefined;
    if (this.deps.appConnected) this.checkWatch();
    else this.watch();
    this.deps.log.info('thread index on', { threads: this.dirty.size, watching: Boolean(this.unsubscribe) });
  }

  stop(): void {
    this.running = false;
    this.wakeExpiry?.timer.cancel();
    this.wakeExpiry = undefined;
    this.timer?.cancel();
    this.timer = undefined;
    this.watchTimer?.cancel();
    this.watchTimer = undefined;
    this.unlisten?.();
    this.unwatch();
  }

  /** remoteThreads.list. Empty until the backend has answered. An app
   * asks for it as it connects, so this starts the watch at once rather
   * than at the next check; the answer comes as remoteThreads.updated. */
  list(): RemoteThreads {
    this.checkWakeExpiry();
    if (this.running) {
      this.appGoneAt = undefined;
      this.watch();
    }
    return { ...this.remote, ready: this.heard() };
  }

  /** Whether the list has had an answer (or a refusal) to give, for a caller that can wait a moment for one. */
  heard(): boolean {
    return this.answered || !this.deps.subscribe;
  }

  /** What was last heard, without starting the watch or looking for token files (relay.ts asks on every request). */
  current(): RemoteThreads {
    this.checkWakeExpiry();
    return this.remote;
  }

  private checkWakeExpiry(): void {
    // A Mac that has just woken can get a send before the timer runs.
    if (this.wakeExpiry && this.wakeExpiry.at <= this.deps.clock.now()) this.wakeExpiry.refresh();
  }

  private watch(): void {
    if (this.unsubscribe || !this.deps.subscribe || this.refused) return;
    // What was heard before may be old by now: the tools wait for this watch's answer.
    this.answered = false;
    const failed = (e: Error) => this.watchFailed(e);
    this.watchOrder();
    this.watchServices();
    this.watchingSince = this.deps.takesSince?.() ?? false;
    if (this.watchingSince) {
      // A heartbeat re-runs only this small read; the rows are watched
      // apart, from where the last answer left off (resubscribeRows).
      this.unsubscribe = this.deps.subscribe('sync:otherRunnersList', { key: this.deps.key, runnerId: this.deps.runnerId }, (v) => this.onRunners(v), failed);
      return;
    }
    this.unsubscribe = this.deps.subscribe('sync:otherRunnersThreads', { key: this.deps.key, runnerId: this.deps.runnerId }, (v) => {
      // The whole list in one answer (before API 29). With API 29,
      // onRunners and onRows say when it's in, as both come through onRemote.
      this.answered = true;
      this.onRemote(v);
    }, failed);
  }

  // What was last heard stays, so an app connecting again sees the other
  // runners' threads straight away, and the watch then brings them up to date.
  private unwatch(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.unsubOrder?.();
    this.unsubOrder = undefined;
    this.unsubServices?.();
    this.unsubServices = undefined;
    this.unsubRows?.();
    this.unsubRows = undefined;
    this.rowsKey = undefined;
    this.since.clear();
    this.settle.reset();
    this.rows.clear();
    this.runnersHeard = [];
  }

  // One small row, re-run only when Mike moves a runner. A failure leaves
  // the app's list in the order it had, so it's only logged.
  private watchOrder(): void {
    if (this.unsubOrder || !this.deps.subscribe || !this.deps.takesOrder?.()) return;
    this.unsubOrder = this.deps.subscribe(
      'sync:runnerOrder',
      { key: this.deps.key },
      (v) => {
        this.order = Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
        this.remote = { ...this.remote, order: this.order };
        this.deps.publish?.({ method: 'remoteThreads.updated', params: { ...this.remote, ready: this.heard() } });
      },
      (e) => this.deps.log.warn('the runner order subscription failed', { error: String(e) }),
    );
  }

  // The virtual runners, for Runs on (boxes:runnerServices, owner only). It
  // re-runs as their boxes start and sleep (its counts), which is rare
  // beside the threads' rows. A failure leaves the last list, logged.
  private watchServices(): void {
    if (this.unsubServices || !this.deps.subscribe || !this.deps.takesServices?.()) return;
    this.unsubServices = this.deps.subscribe(
      'boxes:runnerServices',
      { key: this.deps.key },
      (v) => {
        const rows = Array.isArray(v) ? (v as { serviceId?: unknown; name?: unknown; provider?: unknown }[]) : [];
        this.services = rows
          .filter((r) => typeof r.serviceId === 'string' && typeof r.name === 'string' && typeof r.provider === 'string')
          .map((r) => ({ id: r.serviceId as string, name: r.name as string, provider: r.provider as string }));
        this.remote = { ...this.remote, services: this.services };
        this.deps.publish?.({ method: 'remoteThreads.updated', params: { ...this.remote, ready: this.heard() } });
      },
      (e) => this.deps.log.warn('the virtual runners subscription failed', { error: String(e) }),
    );
  }

  // No longer watched (the experiment switched off): the app hears they went.
  private dropServices(): void {
    this.unsubServices?.();
    this.unsubServices = undefined;
    this.services = undefined;
    const { services: _gone, ...rest } = this.remote;
    this.remote = rest;
    this.deps.publish?.({ method: 'remoteThreads.updated', params: { ...this.remote, ready: this.heard() } });
  }

  private onRunners(v: unknown): void {
    this.runnersHeard = Array.isArray(v) ? (v as RawRunner[]) : [];
    if (!this.runnersHeard.length) this.answered = true;
    const ids = new Set(this.runnersHeard.map((r) => r.runnerId));
    for (const id of [...this.rows.keys()]) if (!ids.has(id)) this.rows.delete(id);
    for (const id of [...this.since.keys()]) if (!ids.has(id)) (this.since.delete(id), this.settle.forget(id));
    this.resubscribeRows();
    this.publishHeard();
  }

  // Asks again when a runner's `since` has moved (or the runners have
  // changed): just past the newest row heard, so the new ask reads nothing
  // already had, and a change re-runs it with just the changed rows.
  private resubscribeRows(): void {
    if (!this.deps.subscribe) return;
    const asked = this.runnersHeard.map((r) => (this.since.has(r.runnerId) ? { runnerId: r.runnerId, since: this.since.get(r.runnerId)! } : { runnerId: r.runnerId }));
    const key = JSON.stringify(asked);
    if (key === this.rowsKey) return;
    this.unsubRows?.();
    this.unsubRows = undefined;
    this.rowsKey = key;
    if (!asked.length) return;
    this.unsubRows = this.deps.subscribe(
      'sync:threadIndexSince',
      { key: this.deps.key, runners: asked },
      (v) => {
        if (this.rowsKey === key) this.onRows(v, asked);
      },
      (e) => this.watchFailed(e),
    );
  }

  // Only the owner key reads other runners' threads (docs/protocol/keys.md,
  // "Runner keys"): with a runner key the watch is off for good, said
  // once, and this runner's app lists only its own threads. Writing this
  // runner's own rows carries on.
  private watchFailed(e: Error): void {
    const refused = forbiddenText(e);
    if (!refused) {
      this.deps.log.warn('the other runners’ threads subscription failed', { error: String(e) });
      return;
    }
    // A refusal is authoritative: there are no accessible remote rows.
    // A transient error before the first answer is still an unready list.
    this.answered = true;
    if (!this.refused) this.deps.log.info('not watching the other runners’ threads: this runner has a runner key, and only the main Mac’s key reads them', { error: refused });
    this.refused = true;
    this.unwatch();
  }

  private onRows(v: unknown, asked: { runnerId: string; since?: number }[]): void {
    this.answered = true;
    const got = Array.isArray(v) ? (v as SinceRow[]) : [];
    for (const a of asked) {
      // Gone from the runners since this was asked.
      if (a.since !== undefined && !this.since.has(a.runnerId)) continue;
      const mine = got.filter((r) => r.runnerId === a.runnerId);
      // All of its rows: what was held for it goes.
      const rows = a.since === undefined ? new Map<string, RemoteThread>() : (this.rows.get(a.runnerId) ?? new Map<string, RemoteThread>());
      let newest: number | undefined;
      for (const r of mine) {
        const { updatedMs, deleted, ...row } = r;
        if (updatedMs !== undefined && (newest === undefined || updatedMs > newest)) newest = updatedMs;
        if (deleted) rows.delete(row.threadId);
        else rows.set(row.threadId, row);
      }
      this.rows.set(a.runnerId, rows);
      // After all its rows: everything stamped a while before the newest
      // was in them.
      if (a.since === undefined) this.settle.start(a.runnerId, newest === undefined ? 0 : newest - SINCE_SETTLE_MS);
      const at = this.since.get(a.runnerId);
      this.since.set(a.runnerId, newest === undefined ? (at ?? 0) : Math.max(at ?? -Infinity, newest + 1));
      if (newest !== undefined) this.settle.heard(a.runnerId, newest);
    }
    this.publishHeard();
    this.resubscribeRows();
  }

  private publishHeard(): void {
    this.onRemote({ runners: this.runnersHeard, threads: [...this.rows.values()].flatMap((m) => [...m.values()]) });
  }

  private checkWatch(): void {
    if (!this.running || !this.deps.appConnected) return;
    const now = this.deps.clock.now();
    if (this.deps.appConnected()) {
      this.appGoneAt = undefined;
      if (!this.unsubscribe && !this.refused) {
        this.watch();
        this.deps.log.info('watching the other runners’ threads: an app is connected');
      }
    } else if (this.unsubscribe) {
      this.appGoneAt ??= now;
      if (now - this.appGoneAt >= UNWATCH_AFTER_MS) {
        this.unwatch();
        this.deps.log.info('stopped watching the other runners’ threads: no app connected');
      }
    }
    this.watchTimer = this.deps.clock.setTimeout(() => this.checkWatch(), WATCH_CHECK_MS);
  }

  /** For sync-cache.ts: undefined until a full write has finished. */
  snapshot(): { at: number; rows: Record<string, string>; schemas?: Record<string, FieldShape>; removed?: string[]; archived?: boolean } | undefined {
    if (this.full || !this.fullAt) return undefined;
    const schemas = keepUsedSchemas(this.sent.values(), this.schemas);
    return { at: this.fullAt, rows: Object.fromEntries(this.sent), ...(schemas ? { schemas } : {}), ...(this.archivedSent ? { archived: true } : {}), ...(this.removed.size || this.removing.length ? { removed: [...new Set([...this.removed, ...this.removing])] } : {}) };
  }

  /** The deployment doesn't know this runner: everything goes again. */
  forgetSent(): void {
    if (!this.running) return;
    this.sent.clear();
    this.schemas.clear();
    this.full = true;
    for (const t of this.deps.host.list(['inbox', 'snoozed', 'archived'])) this.mark(t);
    this.schedule();
  }

  /** The backend got new enough for what rows held back: they go again. */
  /** Once a backend keeps a runner key's archived rows (API 54): those it dropped go again, once. */
  resendArchived(): void {
    if (this.archivedSent) return;
    // Heard before the index has started (the heartbeat comes first): at start.
    if (!this.running) {
      this.archivedWanted = true;
      return;
    }
    this.archivedSent = true;
    let n = 0;
    for (const t of this.deps.host.list(['archived'])) {
      if (!t.archivedAt) continue;
      this.sent.delete(t.id);
      this.mark(t);
      n++;
    }
    if (n) this.deps.log.info('thread index: sending archived threads again', { threads: n });
    this.schedule();
  }

  refresh(): void {
    if (!this.running) return;
    // Now able to watch only what changed: start the watch over that way.
    if (this.unsubscribe && !this.watchingSince && this.deps.takesSince?.()) {
      this.unwatch();
      this.watch();
    }
    // The backend's taken the runner order since the watch began.
    if (this.unsubscribe) this.watchOrder();
    // The virtual runners: the experiment switched, or the backend reached
    // API 94, since the watch began (Codex's review of slice 5, 7).
    if (this.unsubscribe) this.watchServices();
    if (this.unsubServices && !this.deps.takesServices?.()) this.dropServices();
    for (const t of this.deps.host.list(['inbox', 'snoozed', 'archived'])) this.mark(t);
    this.schedule();
  }

  private takes(): IndexTakes {
    return {
      startedBy: this.deps.takesStartedBy?.() ?? true,
      stars: this.deps.takesStars?.() ?? true,
      asked: this.deps.takesAsked?.() ?? true,
      keywords: this.deps.takesKeywords?.() ?? true,
      mode: this.deps.takesMode?.() ?? true,
      waitState: this.deps.takesWaitState?.() ?? true,
      pool: this.deps.takesPool?.() ?? true,
      turnStart: this.deps.takesTurnStart?.() ?? true,
    };
  }

  private mark(t: ThreadSummary): void {
    const takes = this.takes();
    const row = toIndexRow(t, takes.startedBy, takes.stars, takes.asked, takes.keywords, takes.mode, takes.waitState, takes.pool, takes.turnStart);
    const curr = writeKey(row, takes);
    const have = this.sent.get(t.id);
    // Not while an earlier row is on its way there: what's `sent` is from
    // before it, so a short turn's end was dropped and it stayed Working.
    if (have === curr.entry && !this.writing.has(t.id)) {
      this.dirty.delete(t.id);
      return;
    }
    const parsed = parseDigest(have);
    // Archived row cached under an older release's schema: project onto that
    // schema so a release adding a sidebar field doesn't rewrite archived rows,
    // while real edits to any field the cached schema held still write.
    if (row.archivedAt && parsed?.kind === 'archived') {
      const oldShape = this.schemas.get(parsed.sid);
      if (oldShape) {
        const { preview: _p, lastActivityAt: _l, ...rest } = row;
        if (digest(stableStringify(projectByShape(rest, oldShape))) === parsed.hash) {
          this.dirty.delete(t.id);
          return;
        }
      }
    }
    // Upgrade a legacy (unprefixed) digest of an unchanged row in place rather
    // than rewriting every row once when schema-keyed digests land.
    if (parsed?.kind === 'legacy' && parsed.hash === legacyWriteKey(row)) {
      this.schemas.set(curr.sid, curr.shape);
      this.sent.set(t.id, curr.entry);
      this.deps.onSent?.();
      this.dirty.delete(t.id);
      return;
    }
    this.removed.delete(t.id);
    this.removing = this.removing.filter((id) => id !== t.id);
    this.dirty.set(t.id, row);
  }

  private schedule(ms = FLUSH_MS): void {
    if (!this.running || this.timer) return;
    this.timer = this.deps.clock.setTimeout(() => {
      this.timer = undefined;
      void this.flush();
    }, ms);
  }

  /**
   * Box mode's save (sync.ts flushAll): this runner's rows all written, for
   * sure, before boxSaved. Waits for a write going, writes what's left, and
   * throws if it failed, left anything, or the index hasn't started.
   */
  async flushAll(timeoutMs = 60_000): Promise<void> {
    if (!this.running) throw new Error("The sidebar index hasn't started, so the thread's row can't be written before its save.");
    const end = Date.now() + timeoutMs;
    while (this.flushing) {
      if (Date.now() > end) throw new Error("The sidebar index was still writing, so the thread's row didn't go up before its save.");
      await new Promise((r) => setTimeout(r, 20));
    }
    if (!this.dirty.size && !this.removed.size && !this.full) return;
    this.timer?.cancel();
    this.timer = undefined;
    const fails = this.flushFails;
    await this.flush();
    if (this.flushFails !== fails || this.dirty.size || this.removed.size || this.full) throw new Error("The thread's row in the sidebar index didn't go up before its save.");
  }

  private async flush(): Promise<void> {
    if (!this.running || this.flushing) return;
    if (!this.dirty.size && !this.removed.size && !this.full) return;
    this.flushing = true;
    const rows = [...this.dirty.values()];
    this.removing = [...this.removed];
    const full = this.full;
    this.dirty.clear();
    this.removed.clear();
    this.writing = new Set(rows.map((r) => r.threadId));
    try {
      const keep = full ? this.deps.host.list(['inbox', 'snoozed', 'archived']).map((t) => t.id) : undefined;
      const takes = this.takes();
      const total = Math.max(rows.length, this.removing.length, 1);
      for (let i = 0; i < total; i += BATCH) {
        const batch = rows.slice(i, i + BATCH);
        const last = i + BATCH >= total;
        await this.deps.post('mutation', 'sync:setThreadIndex', {
          key: this.deps.key,
          runnerId: this.deps.runnerId,
          rows: batch,
          removed: this.removing.slice(i, i + BATCH),
          ...(last && keep ? { keep } : {}),
        });
        for (const r of batch) {
          const k = writeKey(r, takes);
          this.schemas.set(k.sid, k.shape);
          this.sent.set(r.threadId, k.entry);
        }
      }
      if (full) {
        this.full = false;
        this.fullAt = this.deps.clock.now();
      }
      const wentAny = this.removing.length > 0;
      this.removing = [];
      if (rows.length || wentAny || full) this.deps.onSent?.();
    } catch (e) {
      // Put back what didn't go, unless something newer is waiting.
      const takes = this.takes();
      for (const r of rows) if (!this.dirty.has(r.threadId) && this.sent.get(r.threadId) !== writeKey(r, takes).entry) this.dirty.set(r.threadId, r);
      for (const id of this.removing) this.removed.add(id);
      this.removing = [];
      this.flushFails++;
      this.writing.clear();
      this.deps.log.warn('could not write the thread index; trying again', { error: String(e) });
      this.flushing = false;
      this.schedule(15_000);
      return;
    }
    this.writing.clear();
    this.flushing = false;
    if (this.dirty.size || this.removed.size) this.schedule();
  }

  private onRemote(v: unknown): void {
    const value = v as { runners?: RawRunner[]; threads?: RemoteThread[] } | null;
    const now = this.deps.clock.now();
    this.wakeExpiry?.timer.cancel();
    this.wakeExpiry = undefined;
    // A quiet subscription needn't change at expiry. Recalculate from the
    // same heartbeat, never invent a fresh one for a sleeping machine.
    const at = Math.min(...(value?.runners ?? []).map((r) => r.wakeUntil && r.wakeUntil > now ? r.wakeUntil : Infinity));
    if (Number.isFinite(at)) {
      const refresh = () => this.onRemote(v);
      this.wakeExpiry = { at, refresh, timer: this.deps.clock.setTimeout(refresh, Math.min(at - now, 2_147_483_647)) };
    }
    this.remote = {
      runners: (value?.runners ?? [])
        .filter((r) => r.lastSeenAt > 0 || r.box || (r.wakeUntil ?? 0) > now || (value?.threads ?? []).some((t) => t.runnerId === r.runnerId))
        .map((r) => ({
          id: r.runnerId,
          name: r.name,
          ...(r.icon ? { icon: r.icon } : {}),
          online: now - r.lastSeenAt < ONLINE_MS || (r.wakeUntil ?? 0) > now || boxReachable(r.box?.state),
          ...(r.wakeUntil && r.wakeUntil > now ? { wakeUntil: r.wakeUntil } : {}),
          ...(r.box ? { box: boxView(r.box) } : {}),
          lastSeenAt: new Date(r.lastSeenAt).toISOString(),
          ...(r.followProblem ? { followProblem: r.followProblem } : {}),
        })),
      // Only ids of a thread id's shape reach the apps and the agent tools
      // (thread-id.ts): the backend kept whatever a runner wrote before it
      // checked, and an extra Mac may be compromised.
      threads: (value?.threads ?? []).filter((t) => isThreadIdShape(t?.threadId)),
      ...(this.order ? { order: this.order } : {}),
      ...(this.services ? { services: this.services } : {}),
    };
    this.deps.publish?.({ method: 'remoteThreads.updated', params: { ...this.remote, ready: this.heard() } });
  }
}
