// Token Stats' limits.json supplies a baseline when available. Readings
// from turns and the providers' own usage controls (limit-recheck.ts)
// update it. Claude Code handles its own sign-in for plan reads.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Account, AccountUsage, Provider, UsageResets, UsageWindow, UsageWindowKind } from './protocol.ts';
import type { Clock, TimerHandle } from './clock.ts';
import type { Logger } from './log.ts';
import { atomicWriteFileSync, readJsonSync } from './fsutil.ts';
import { realPathSync } from './platform.ts';
import { resetHint, resetHintTimes } from './reset-hint.ts';
import type { UsageHistory } from './usage-history.ts';

// blockedUntil (ms) says when a block ends when no window does: the runner
// marks a login blocked when a turn hits its limit (pools, runner.ts) and
// the reading didn't already say so.
// aside: titles of windows that are only shown, never deciding the login's
// room or its block (Gemini's Claude and GPT group): a block never waits on
// their reset, and a recheck finding them out isn't one still out
// (Runner.recordReading).
export type UsageReading = { windows: UsageWindow[]; full?: boolean; spendLimit?: boolean; blocked?: boolean; blockedUntil?: number; email?: string; plan?: string; resets?: UsageResets; aside?: string[] };

// The windows of a reading that can decide its room or block.
export function decidingWindows(reading: { windows: UsageWindow[]; aside?: string[] }): UsageWindow[] {
  return reading.aside?.length ? reading.windows.filter((w) => !reading.aside!.includes(w.title)) : reading.windows;
}

// Another runner's reading of one of its logins, from the backend's
// accounts table (sync.ts). A subscription is one limit wherever it's
// signed in, so the same provider and email here is the same login.
// `byOwnerKey`: the main Mac's key wrote it (convex/sync.ts sharedUsage).
// Only those count: a runner key's reading says whatever that key likes,
// and even one window of it could keep this runner's pools off a login
// (Gautam's 6 Nov convex scan, F1). A backend from API 53 sends no other;
// an older one sends everyone's unmarked, and this runner takes none.
// No runnerId for a runner key's runner, which isn't told whose it is.
export type SharedReading = { runnerId?: string; provider: Provider; email: string; usage: AccountUsage; byOwnerKey?: boolean };

// Claude can name an absolute overage reset beyond the week, even though
// relative durations in a refusal message are capped at a week.
function findSpendLimitEnd(row: SharedReading, readAt: number): number | undefined {
  if (row.provider !== 'claude' || !row.usage.blocked || !row.usage.spendLimitUntil) return undefined;
  const end = Date.parse(row.usage.spendLimitUntil);
  return end > readAt ? end : undefined;
}

// Token Stats hasn't written limits.json for this long: its numbers are old.
const STALE_MS = 15 * 60_000;
// limits.json is replaced by rename and watched; this catches a missed event.
const POLL_MS = 60_000;
// The longest delay setTimeout takes (scheduleWake).
const MAX_TIMER_MS = 2 ** 31 - 1;
// How long another runner's block with no window at its limit to end it
// counts here after its reading: the 30 minutes a turn's own gets
// (pools.ts UNKNOWN_WAIT_MS). That runner's row can say blocked for good
// once it's away (asleep, say).
const SHARED_BLOCK_MS = 30 * 60_000;

const WINDOW_KINDS: readonly UsageWindowKind[] = ['five_hour', 'weekly', 'weekly_model', 'model_five_hour', 'model_weekly', 'daily', 'monthly', 'allowance', 'other'];
// Kinds an account has at most one of. The rest (per-model weeks,
// allowances, Codex's other buckets) can repeat, told apart by title.
const SINGLE_KINDS = new Set<UsageWindowKind>(['five_hour', 'weekly', 'daily', 'monthly']);

function windowKey(w: UsageWindow): string {
  return SINGLE_KINDS.has(w.kind) ? w.kind : `${w.kind}:${w.title}`;
}

// How long a window without a resetsAt can remain after a newer reading omits
// it before it's treated as a retired/legacy window and dropped.
function timelessMaxAgeMs(kind: UsageWindowKind): number {
  if (kind === 'five_hour' || kind === 'model_five_hour') return 5 * 3_600_000;
  if (kind === 'daily') return 24 * 3_600_000;
  return 7 * 24 * 3_600_000;
}

// ---- limits.json ----

// One account in Token Stats' limits.json (version 1). Only what's used is
// typed; unknown fields are ignored.
type BaselineAccount = {
  provider: Provider;
  configDir: string; // ~ expanded; compared through samePathKey
  email?: string;
  plan?: string;
  notice?: string;
  readAt: number; // usageReadAt, else the file's generatedAt
  windows: UsageWindow[];
};

type Baseline = { generatedAt: number; accounts: BaselineAccount[] };

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v ? v : undefined;
}

function expandTilde(p: string): string {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}

// The same folder however it's written: "~/.codex", "/Users/x/.codex/",
// or through a symlink.
// Folders that exist are remembered: list() looks every account up often.
const realpaths = new Map<string, string>();
export function samePathKey(p: string): string {
  const abs = path.resolve(expandTilde(p));
  const known = realpaths.get(abs);
  if (known) return known;
  try {
    const real = realPathSync(abs);
    if (realpaths.size > 200) realpaths.clear();
    realpaths.set(abs, real);
    return real;
  } catch {
    return abs;
  }
}

function readWindow(raw: unknown): UsageWindow | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const w = raw as Record<string, unknown>;
  if (typeof w.remainingPercent !== 'number' || !Number.isFinite(w.remainingPercent)) return undefined;
  const kind = (WINDOW_KINDS as readonly string[]).includes(w.kind as string) ? (w.kind as UsageWindowKind) : 'other';
  const out: UsageWindow = {
    kind,
    title: str(w.title) ?? kind,
    remainingPercent: Math.max(0, Math.min(100, w.remainingPercent)),
  };
  const resetsAt = str(w.resetsAt);
  if (resetsAt && !Number.isNaN(Date.parse(resetsAt))) out.resetsAt = resetsAt;
  const detail = str(w.detail);
  if (detail) out.detail = detail;
  return out;
}

// Parses limits.json. undefined for anything that isn't version 1 (or a
// file caught half written), so the last good baseline stays.
export function parseLimitsJson(raw: unknown): Baseline | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const doc = raw as Record<string, unknown>;
  if (doc.version !== 1 || !Array.isArray(doc.accounts)) return undefined;
  const generatedAt = Date.parse(String(doc.generatedAt ?? ''));
  if (Number.isNaN(generatedAt)) return undefined;
  const accounts: BaselineAccount[] = [];
  for (const item of doc.accounts) {
    if (!item || typeof item !== 'object') continue;
    const a = item as Record<string, unknown>;
    // "Claude", "Codex", and Grok and Muse, which Threadbear doesn't run.
    const provider = String(a.provider ?? '').toLowerCase();
    if (provider !== 'claude' && provider !== 'codex') continue;
    const configDir = str(a.configDir);
    if (!configDir) continue;
    const readAt = Date.parse(String(a.usageReadAt ?? ''));
    const entry: BaselineAccount = {
      provider,
      configDir: path.resolve(expandTilde(configDir)),
      readAt: Number.isNaN(readAt) ? generatedAt : readAt,
      windows: (Array.isArray(a.windows) ? a.windows : []).map(readWindow).filter((w): w is UsageWindow => !!w),
    };
    const email = str(a.email);
    if (email) entry.email = email;
    const plan = str(a.plan);
    if (plan) entry.plan = plan;
    const notice = str(a.notice);
    if (notice) entry.notice = notice;
    accounts.push(entry);
  }
  return { generatedAt, accounts };
}

// ---- live readings, kept in <data dir>/usage.json ----

type LiveWindow = UsageWindow & { at: number };
type LiveAccount = {
  at: number; // the newest reading
  windows: LiveWindow[];
  blocked?: boolean;
  spendLimit?: boolean;
  blockedUntil?: number; // a block ends when the windows that caused it reset
  email?: string;
  plan?: string;
  resets?: UsageResets; // Codex: the resets its latest read said were left
};
// The largest time Date can serialize. Discard invalid times from disk
// or the CLI instead of failing to list every account.
const MAX_DATE_MS = 8.64e15;
type SharedLimit = { at: number; until: number };
type UsageFile = {
  version: 1;
  accounts: Record<string, LiveAccount>;
  shared?: { scope: string; limits: Record<string, SharedLimit> };
};

// What the store knows about an account it was asked about, so a change to
// the baseline can be reported by account id.
type KnownAccount = Pick<Account, 'id' | 'provider' | 'configDir' | 'email'>;

export class UsageStore {
  private limitsFile: string;
  private usageFile: string;
  private sharedScope?: string;
  private clock: Clock;
  private log: Logger;
  private baseline?: Baseline;
  private baselineStamp = '';
  private live = new Map<string, LiveAccount>();
  private known = new Map<string, KnownAccount>();
  private sent = new Map<string, AccountUsage | undefined>(); // last reported, per account
  // The reset hint last reported, per account (reset-hint.ts): it can change
  // with the clock alone, when a reset nears its expiry.
  private sentHint = new Map<string, string>();
  // The newest reading the main Mac's key wrote of each login, by provider:email.
  private shared = new Map<string, { at: number; usage: AccountUsage }>();
  // A newer plan reading cannot clear a spend limit on the same login.
  private sharedSpendLimits = new Map<string, SharedLimit>();
  private listeners = new Set<(ids: string[]) => void>();
  private watcher?: fs.FSWatcher;
  private pollTimer?: TimerHandle;
  private wakeTimer?: TimerHandle;
  private wakeAt = 0;
  private running = false;
  // Samples what each login shows over time (usage-history.ts).
  private history?: UsageHistory;

  constructor(o: { limitsFile: string; dataDir: string; clock: Clock; log: Logger; history?: UsageHistory; sharedScope?: string }) {
    this.sharedScope = o.sharedScope;
    this.limitsFile = o.limitsFile;
    this.history = o.history;
    this.usageFile = path.join(o.dataDir, 'usage.json');
    this.clock = o.clock;
    this.log = o.log;
    const saved = readJsonSync<UsageFile>(this.usageFile);
    let ended = false;
    if (saved?.version === 1 && saved.accounts && typeof saved.accounts === 'object') {
      // Waits resume before sync starts. Only restore deadlines from the
      // same deployment, and let the first successful poll replace them.
      if (this.sharedScope && saved.shared?.scope === this.sharedScope) {
        for (const [key, limit] of Object.entries(saved.shared.limits ?? {})) {
          if (!key.startsWith('claude:') || !Number.isFinite(limit?.at) || !Number.isFinite(limit.until)) continue;
          if (limit.until > this.clock.now() && limit.until > limit.at && limit.until <= MAX_DATE_MS) this.sharedSpendLimits.set(key, limit);
        }
      }
      for (const [id, a] of Object.entries(saved.accounts)) {
        if (!a || typeof a.at !== 'number' || !Array.isArray(a.windows)) continue;
        // A block saved with no end: a runner before 4 Dec 2026 could save
        // one for a Claude login, which nothing then ended. It ends
        // SHARED_BLOCK_MS from now unless a reading says otherwise first
        // (a login a recheck reads is read again well before that), and is
        // saved so, or each restart would start those minutes again.
        if (a.blocked && a.blockedUntil === undefined) {
          a.blockedUntil = this.clock.now() + SHARED_BLOCK_MS;
          ended = true;
        }
        this.live.set(id, a);
      }
    }
    if (ended) this.persist();
    this.loadBaseline();
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    // Token Stats replaces limits.json by rename, so watch the folder.
    try {
      const dir = path.dirname(this.limitsFile);
      // Any event in the folder reloads: a rename can be reported under the
      // temp file's name only, and reload() just compares stat() stamps.
      this.watcher = fs.watch(dir, { persistent: false }, () => this.reload());
      this.watcher.on('error', () => {
        this.watcher?.close();
        this.watcher = undefined;
      });
    } catch {
      // No folder yet (Token Stats not installed): the poll picks it up.
    }
    this.schedulePoll();
    this.scheduleWake();
  }

  stop(): void {
    this.running = false;
    this.watcher?.close();
    this.watcher = undefined;
    this.pollTimer?.cancel();
    this.pollTimer = undefined;
    this.wakeTimer?.cancel();
    this.wakeTimer = undefined;
    this.history?.flush();
  }

  onChange(fn: (accountIds: string[]) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  // A reading from one of the account's own turns.
  record(accountId: string, reading: UsageReading): void {
    const now = this.clock.now();
    const have = this.live.get(accountId);
    // Signing another email into the same login folder (e.g. `codex login`)
    // must drop the old account's windows, block, plan and resets rather than
    // carrying stale 0% windows or reset counts over to the new email. Fall
    // back to the known/baseline email when an earlier poll persisted windows
    // without an email (before `readLimits` queried `account/read`).
    const known = this.known.get(accountId);
    const prevEmail = have?.email ?? known?.email ?? (known ? this.baselineFor(known)?.email : undefined);
    const switched = Boolean(reading.email && prevEmail && reading.email.toLowerCase() !== prevEmail.toLowerCase());
    const next: LiveAccount = have && !switched ? { ...have, windows: [...have.windows] } : { at: now, windows: [] };
    next.at = now;
    // Full snapshots (e.g. LimitRecheck) list every live window for the
    // login, so retired/renamed legacy windows don't linger forever.
    if (reading.full && reading.windows.length > 0) next.windows = [];
    for (const w of reading.windows) {
      const key = windowKey(w);
      const i = next.windows.findIndex((x) => windowKey(x) === key);
      const lw: LiveWindow = { ...w, at: now };
      if (i >= 0) next.windows[i] = lw;
      else next.windows.push(lw);
    }
    // A spend limit's hold still on (markRanDry's, for the same email). No
    // reading ends it or cuts it short: they measure the plan's windows,
    // which that cap isn't one of, so "allowed" from another session, or a
    // window resetting sooner, says nothing about it. Its own end does.
    const held = !switched && have?.spendLimit && have.blocked && have.blockedUntil !== undefined && have.blockedUntil > now ? have.blockedUntil : undefined;
    if (reading.blocked !== undefined && !(held !== undefined && !reading.blocked)) {
      if (reading.spendLimit) next.spendLimit = true;
      else if (held === undefined) delete next.spendLimit;
      next.blocked = reading.blocked;
      delete next.blockedUntil;
      if (reading.blocked) {
        // The windows at their limit say when the block ends. Without one,
        // the block holds until a reading says otherwise.
        const ends = decidingWindows(reading).filter((w) => w.remainingPercent < 1 && w.resetsAt).map((w) => Date.parse(w.resetsAt!));
        if (ends.length) next.blockedUntil = Math.max(...ends);
        else if (reading.blockedUntil !== undefined && Number.isFinite(reading.blockedUntil)) next.blockedUntil = reading.blockedUntil;
        if (held !== undefined) next.blockedUntil = Math.max(held, next.blockedUntil ?? 0);
      } else delete next.blocked;
    }
    const identityChanged = Boolean(
      (reading.email && reading.email !== have?.email) ||
      (reading.plan && reading.plan !== have?.plan) ||
      (switched && (have?.plan !== undefined || have?.email !== undefined)),
    );
    if (reading.email) next.email = reading.email;
    if (reading.plan) next.plan = reading.plan;
    // When it was read, so the newest read of them wins on every runner.
    if (reading.resets) next.resets = { ...reading.resets, readAt: reading.resets.readAt ?? new Date(now).toISOString() };
    this.live.set(accountId, next);
    this.persist();
    this.changed(false, [accountId], identityChanged ? [accountId] : []);
  }

  // Other runners' readings (setShared from sync.ts, with this runner's own
  // rows left out). Only owner readings count. Keep the newest non-stale
  // windows and, separately, the latest spend deadline per login.
  setShared(rows: SharedReading[]): void {
    const next = new Map<string, { at: number; usage: AccountUsage }>();
    const limits = new Map<string, SharedLimit>();
    for (const r of rows) {
      const at = Date.parse(r.usage?.readAt ?? '');
      if (r.byOwnerKey !== true || !r.email || !Number.isFinite(at) || !Array.isArray(r.usage.windows)) continue;
      const key = `${r.provider}:${r.email.toLowerCase()}`;
      // Stale refers to Token Stats' windows. The absolute end of a
      // refusal still stands even when those numbers have gone stale.
      const end = findSpendLimitEnd(r, at);
      if (end !== undefined && end > (limits.get(key)?.until ?? 0)) limits.set(key, { at, until: end });
      if (r.usage.stale) continue;
      const have = next.get(key);
      // A legacy echo may still say blocked after the sender woke.
      const original = at === have?.at && have.usage.source === 'shared' && r.usage.source !== 'shared';
      if (!have || at > have.at || original) next.set(key, { at, usage: r.usage });
    }
    // Keep even an elapsed deadline in memory. An older runner may echo
    // that same reading without its deadline, and an existing wait may
    // still name the weekly reset when the receiving Mac comes online.
    for (const [key, limit] of limits) {
      const row = next.get(key);
      if (row?.usage.blocked && (row.at === limit.at || row.usage.spendLimitUntil || (row.usage.source === 'shared' && row.at <= limit.until && spendLimited(row.usage)))) {
        row.usage = { ...row.usage, blocked: false };
      }
    }
    const changed = limits.size !== this.sharedSpendLimits.size || [...limits].some(([key, limit]) => this.sharedSpendLimits.get(key)?.until !== limit.until);
    const previous = this.sharedSpendLimits;
    this.sharedSpendLimits = limits;
    if (this.sharedScope && changed) this.persist();
    this.shared = next;
    // A late poll can be the first news of an already elapsed deadline.
    // The login still looks available, but its queued turn needs a recheck.
    const forced: string[] = [];
    if (changed) for (const id of this.known.keys()) {
      const retryAt = this.sharedSpendRetryAt(id);
      if (retryAt !== undefined && retryAt <= this.clock.now() && retryAt !== this.sharedSpendRetryAt(id, previous)) forced.push(id);
    }
    this.changed(false, [], forced);
  }

  // Email and plan for titles: limits.json first (it comes from the
  // profile endpoint), then the account's own last reading — unless live
  // saw a different email signed into the same folder since limits.json.
  identityFor(account: KnownAccount): { email?: string; plan?: string } {
    const live = this.live.get(account.id);
    const base = this.effectiveBaseline(account, live);
    const out: { email?: string; plan?: string } = {};
    const email = base?.email ?? live?.email;
    if (email) out.email = email;
    const plan = base?.plan ?? live?.plan;
    if (plan) out.plan = plan;
    return out;
  }

  private effectiveBaseline(account: KnownAccount, live: LiveAccount | undefined): BaselineAccount | undefined {
    const base = this.baselineFor(account);
    if (base?.email && live?.email && base.email.toLowerCase() !== live.email.toLowerCase() && live.at >= base.readAt) return undefined;
    return base;
  }

  // The store's clock, so the hint the registry works out from a reading
  // (reset-hint.ts) is on the same time as the reading.
  now(): number {
    return this.clock.now();
  }

  // When a live timed block (e.g. a 30-minute fallback when a 5-hour limit
  // hit without a cached reset) expires, if still active.
  blockedUntil(accountId: string): number | undefined {
    const live = this.live.get(accountId);
    if (!live?.blocked || live.blockedUntil === undefined) return undefined;
    return live.blockedUntil > this.clock.now() ? live.blockedUntil : undefined;
  }

  // Keep shared timers separate from blockedUntil. A new local reading
  // must never copy another Mac's wait into this Mac's persisted block.
  sharedSpendRetryAt(accountId: string, limits = this.sharedSpendLimits): number | undefined {
    const account = this.known.get(accountId);
    if (!account || account.provider !== 'claude' || !limits.size) return undefined;
    const live = this.live.get(accountId);
    const email = live?.email ?? account.email ?? this.effectiveBaseline(account, live)?.email;
    if (!email) return undefined;
    return limits.get(`claude:${email.toLowerCase()}`)?.until;
  }

  // Whether the live block is a Claude spend limit's (markRanDry), still on.
  spendLimitHeld(accountId: string): boolean {
    return !!this.live.get(accountId)?.spendLimit && this.blockedUntil(accountId) !== undefined;
  }

  usageFor(account: KnownAccount): AccountUsage | undefined {
    this.known.set(account.id, { id: account.id, provider: account.provider, configDir: account.configDir, ...(account.email ? { email: account.email } : {}) });
    const usage = this.compute(account);
    if (!this.sent.has(account.id)) this.sent.set(account.id, usage);
    return usage;
  }

  private compute(account: KnownAccount): AccountUsage | undefined {
    const now = this.clock.now();
    const live = this.live.get(account.id);
    const base = this.effectiveBaseline(account, live);
    const email = (live?.email ?? account.email ?? base?.email)?.toLowerCase();
    const key = email && `${account.provider}:${email}`;
    const shared = key ? this.shared.get(key) : undefined;
    const limit = key ? this.sharedSpendLimits.get(key) : undefined;
    const spendEnd = Math.max(live?.spendLimit && live.blocked ? live.blockedUntil ?? 0 : 0, limit?.until ?? 0);
    // Newer wins, window by window: Token Stats, this runner's own turns,
    // then other runners' readings of the same login.
    type From = 'tokenStats' | 'live' | 'shared';
    const merged = new Map<string, { w: UsageWindow; at: number; from: From }>();
    for (const w of base?.windows ?? []) merged.set(windowKey(w), { w, at: base!.readAt, from: 'tokenStats' });
    for (const lw of live?.windows ?? []) {
      const { at, ...w } = lw;
      const have = merged.get(windowKey(w));
      if (!have || at >= have.at) merged.set(windowKey(w), { w, at, from: 'live' });
    }
    for (const w of shared?.usage.windows ?? []) {
      const have = merged.get(windowKey(w));
      if (!have || shared!.at > have.at) merged.set(windowKey(w), { w, at: shared!.at, from: 'shared' });
    }
    // Another machine found it at its limit after this one last read it:
    // blocked here too, until a window at the limit resets, or with none
    // to say, for SHARED_BLOCK_MS after that reading.
    const sharedBlocked =
      !!shared?.usage.blocked &&
      shared.at > (live?.at ?? 0) &&
      (() => {
        const ends = shared.usage.windows.filter((w) => w.remainingPercent < 1 && w.resetsAt).map((w) => Date.parse(w.resetsAt!));
        return ends.length === 0 ? now < shared.at + SHARED_BLOCK_MS : ends.some((t) => t > now);
      })();
    const blocked = spendEnd > now || (!!live?.blocked && (live.blockedUntil === undefined || now < live.blockedUntil)) || sharedBlocked;
    if (merged.size === 0 && !blocked) return undefined;
    // When the account was last read at all, by any source.
    const latest = Math.max(base?.readAt ?? 0, live?.at ?? 0, shared?.at ?? 0);
    let newest: { at: number; from: From } = { at: 0, from: 'tokenStats' };
    const windows: UsageWindow[] = [];
    for (const m of merged.values()) {
      if (m.at > newest.at) newest = { at: m.at, from: m.from };
      // A reading taken after this window reset didn't mention it: the
      // login has no such window any more. Anthropic dropped the 5-hour
      // one from Max plans at the end of Oct 2026, and without this its
      // last reading showed as "5-hour 100% left" forever. A reading before
      // the reset can leave it out (the CLI's single-window fallback), so
      // only one after it counts.
      const reset = m.w.resetsAt ? Date.parse(m.w.resetsAt) : NaN;
      if (reset <= now && latest > m.at && latest > reset) continue;
      if (!m.w.resetsAt && latest > m.at && latest - m.at > timelessMaxAgeMs(m.w.kind)) continue;
      windows.push(afterReset(m.w, now));
    }
    if (live && live.at > newest.at) newest = { at: live.at, from: 'live' };
    if (limit && limit.until > now && limit.at > newest.at) newest = { at: limit.at, from: 'shared' };
    windows.sort((a, b) => WINDOW_KINDS.indexOf(a.kind) - WINDOW_KINDS.indexOf(b.kind));
    const usage: AccountUsage = {
      windows,
      readAt: new Date(newest.at).toISOString(),
      source: newest.from,
    };
    // Token Stats has gone quiet, and no turn of this account's has
    // brought a reading in that time either.
    if (base && this.baseline && now - this.baseline.generatedAt > STALE_MS && !(live && now - live.at <= STALE_MS) && !(shared && now - shared.at <= STALE_MS)) usage.stale = true;
    if (blocked) usage.blocked = true;
    if (base?.notice) usage.notice = base.notice;
    // Another machine's block for the spend limit says so here too, or this
    // one would name a window's reset the login isn't waiting on.
    const sharedSpendLimit = sharedBlocked && !!shared?.usage.notice?.startsWith(SPEND_LIMIT_NOTICE);
    if (spendEnd > now && spendEnd <= MAX_DATE_MS) usage.spendLimitUntil = new Date(spendEnd).toISOString();
    if (spendEnd > now || sharedSpendLimit) {
      usage.notice = [SPEND_LIMIT_NOTICE, usage.notice].filter(Boolean).join(' · ');
    }
    // The newest read of the login's resets, this runner's or another's
    // (one subscription wherever it's signed in), so a reset used on one
    // machine counts on all of them. A reset that has expired since the
    // read can't be counted on: the count is left out until the next read
    // rather than offered wrongly.
    const resets = newestResets(live?.resets && { resets: live.resets, at: live.at }, shared?.usage.resets && { resets: shared.usage.resets, at: shared.at });
    if (resets && !(resets.nextExpiresAt && Date.parse(resets.nextExpiresAt) <= now)) usage.resets = resets;
    return usage;
  }

  // limits.json's entry for this account: the same folder, or failing
  // that the same provider and email.
  private baselineFor(account: KnownAccount): BaselineAccount | undefined {
    const accounts = this.baseline?.accounts;
    if (!accounts) return undefined;
    // Resolved at lookup, not at load: a folder made after limits.json was
    // read resolves differently (/var is /private/var on macOS).
    const key = samePathKey(account.configDir);
    const byDir = accounts.find((b) => samePathKey(b.configDir) === key);
    if (byDir) return byDir.provider === account.provider ? byDir : undefined;
    if (!account.email) return undefined;
    const email = account.email.toLowerCase();
    return accounts.find((b) => b.provider === account.provider && b.email?.toLowerCase() === email);
  }

  // Re-reads limits.json if it changed. Called from the watcher and the poll.
  reload(): void {
    if (this.loadBaseline()) this.changed(true);
  }

  private loadBaseline(): boolean {
    let stamp: string;
    try {
      const st = fs.statSync(this.limitsFile);
      stamp = `${st.ino}:${st.size}:${st.mtimeMs}`;
    } catch {
      return false; // missing: keep what we have
    }
    if (stamp === this.baselineStamp) return false;
    const parsed = parseLimitsJson(readJsonSync(this.limitsFile));
    if (!parsed) {
      // Unreadable or another version. Try again when it next changes.
      this.log.warn('usage: limits.json not readable', { file: this.limitsFile });
      this.baselineStamp = stamp;
      return false;
    }
    this.baselineStamp = stamp;
    this.baseline = parsed;
    return true;
  }

  private schedulePoll(): void {
    this.pollTimer = this.clock.setTimeout(() => {
      if (!this.running) return;
      this.reload();
      this.schedulePoll();
    }, POLL_MS);
  }

  // Wakes at the next moment a known account's usage changes by itself: a
  // window resets, a block ends, or the numbers go stale.
  private scheduleWake(): void {
    if (!this.running) return;
    const now = this.clock.now();
    const times: number[] = [];
    for (const a of this.known.values()) {
      const u = this.compute(a);
      for (const w of u?.windows ?? []) if (w.resetsAt) times.push(Date.parse(w.resetsAt));
      const live = this.live.get(a.id);
      if (live?.blockedUntil) times.push(live.blockedUntil);
      if (live) times.push(live.at + STALE_MS + 1);
      times.push(...resetHintTimes(u));
    }
    if (this.baseline) times.push(this.baseline.generatedAt + STALE_MS + 1);
    for (const limit of this.sharedSpendLimits.values()) times.push(limit.until);
    for (const s of this.shared.values()) if (s.usage.blocked) times.push(s.at + SHARED_BLOCK_MS);
    const next = Math.min(...times.filter((t) => t > now));
    if (!Number.isFinite(next)) return;
    if (this.wakeTimer && this.wakeAt === next) return;
    this.wakeTimer?.cancel();
    this.wakeAt = next;
    // Node fires a timer over 2^31-1 ms (24.8 days) at once, so a monthly
    // window's reset would wake this every millisecond: wake at the cap
    // instead, which works it out again.
    this.wakeTimer = this.clock.setTimeout(() => {
      this.wakeTimer = undefined;
      this.changed(true);
    }, Math.min(next - now, MAX_TIMER_MS));
  }

  // Tells listeners which accounts' usage changed since it was last
  // reported. A live reading only counts once a window has moved by a
  // point; a new limits.json or a reset counts whatever changed.
  private changed(exact: boolean, also: string[] = [], forced: string[] = []): void {
    const ids: string[] = [];
    for (const a of this.known.values()) {
      const now = this.compute(a);
      this.history?.observe(a.id, now);
      const was = this.sent.get(a.id);
      const hint = JSON.stringify(resetHint({ usage: now }, this.clock.now()) ?? null);
      const hintWas = this.sentHint.get(a.id);
      this.sentHint.set(a.id, hint);
      if (forced.includes(a.id) || !sameUsage(was, now, exact) || (hintWas !== undefined && hintWas !== hint)) {
        this.sent.set(a.id, now);
        ids.push(a.id);
      }
    }
    // An account no client has asked about yet still gets reported once.
    for (const id of [...also, ...forced]) if (!this.known.has(id) && !ids.includes(id)) ids.push(id);
    this.scheduleWake();
    if (!ids.length) return;
    for (const fn of this.listeners) {
      try {
        fn(ids);
      } catch (err) {
        this.log.error('usage: change listener failed', { error: String(err) });
      }
    }
  }

  // A draining runner (docs/protocol/updates.md, "Handovers") keeps readings in
  // memory only; usage.json is the new runner's to write.
  stopWriting(): void {
    this.writes = false;
    this.history?.stopWriting();
  }

  private writes = true;

  private persist(): void {
    if (!this.writes) return;
    const doc: UsageFile = { version: 1, accounts: Object.fromEntries(this.live) };
    if (this.sharedScope && this.sharedSpendLimits.size) {
      const active = [...this.sharedSpendLimits].filter(([, limit]) => limit.until > this.clock.now());
      if (active.length) doc.shared = { scope: this.sharedScope, limits: Object.fromEntries(active) };
    }
    try {
      atomicWriteFileSync(this.usageFile, JSON.stringify(doc, null, 2) + '\n');
    } catch (err) {
      this.log.warn('usage: could not write usage.json', { error: String(err) });
    }
  }
}

// The newer of two reads of a login's resets: by its readAt, else by when
// the reading carrying it was taken.
function newestResets(...reads: ({ resets: UsageResets; at: number } | undefined)[]): UsageResets | undefined {
  let best: { resets: UsageResets; at: number } | undefined;
  for (const r of reads) {
    if (!r || typeof r.resets?.available !== 'number') continue;
    const read = Date.parse(r.resets.readAt ?? '');
    const at = Number.isFinite(read) ? read : r.at;
    if (!best || at > best.at) best = { resets: r.resets, at };
  }
  return best?.resets;
}

// A window whose reset has passed is full again until the next reading.
function afterReset(w: UsageWindow, now: number): UsageWindow {
  if (!w.resetsAt || Date.parse(w.resetsAt) > now) return w;
  return { kind: w.kind, title: w.title, remainingPercent: 100 };
}

function sameUsage(a: AccountUsage | undefined, b: AccountUsage | undefined, exact: boolean): boolean {
  if (!a || !b) return a === b;
  if (!!a.blocked !== !!b.blocked || a.spendLimitUntil !== b.spendLimitUntil || !!a.stale !== !!b.stale || a.notice !== b.notice) return false;
  if (a.resets?.available !== b.resets?.available || a.resets?.nextExpiresAt !== b.resets?.nextExpiresAt) return false;
  if (a.windows.length !== b.windows.length) return false;
  return a.windows.every((w, i) => {
    const v = b.windows[i];
    if (windowKey(w) !== windowKey(v) || w.resetsAt !== v.resetsAt) return false;
    if (exact) return w.remainingPercent === v.remainingPercent && w.detail === v.detail;
    return Math.abs(w.remainingPercent - v.remainingPercent) < 1;
  });
}

// ---- words ----

// "1 pm", "3:40 pm", and the day before it when it isn't today: "Thu 1 pm",
// or "2 Nov 1 pm" a week or more away. Local time.
export function resetTime(iso: string, now: number): string {
  const d = new Date(iso);
  const h = d.getHours();
  const m = d.getMinutes();
  const clock = `${h % 12 || 12}${m ? `:${String(m).padStart(2, '0')}` : ''} ${h < 12 ? 'am' : 'pm'}`;
  const today = new Date(now);
  if (d.toDateString() === today.toDateString()) return clock;
  const days = (d.getTime() - now) / 86_400_000;
  if (days > 0 && days < 6.5) return `${d.toLocaleDateString('en-AU', { weekday: 'short' })} ${clock}`;
  return `${d.getDate()} ${d.toLocaleDateString('en-AU', { month: 'short' })} ${clock}`;
}

// The two windows that decide the room: 5-hour and weekly. Codex Pro Lite
// and Claude's Max plans (since the end of Oct 2026) have only the weekly
// one; Claude Team still has both.
function mainWindows(u: AccountUsage): UsageWindow[] {
  return u.windows.filter((w) => w.kind === 'five_hour' || w.kind === 'weekly');
}

// The notice on a Claude login refused for its individual spend limit
// (UsageStore.usageFor): a cap no window measures, so while it's there a
// window with room left doesn't say when the login is back.
const SPEND_LIMIT_NOTICE = 'Individual spend limit reached';
export function spendLimited(u: AccountUsage | undefined): boolean {
  return !!u?.blocked && !!u.notice?.startsWith(SPEND_LIMIT_NOTICE);
}

// "5-hour 89% left, weekly 78% left, resets Thu 1 pm", for list_accounts
// and tb. The reset is the tighter window's. A blocked login with no window
// out (the provider refused before the reading caught up) still names the
// tighter window's reset, except under a spend limit.
export function usageLine(u: AccountUsage | undefined, now: number = Date.now()): string {
  if (!u) return 'usage unknown';
  const main = mainWindows(u);
  const shown = main.length ? main : u.windows;
  const tight = [...shown].sort((a, b) => a.remainingPercent - b.remainingPercent)[0];
  let line: string;
  if (u.blocked) {
    const at = shown.filter((w) => w.remainingPercent < 1 && w.resetsAt).sort((a, b) => Date.parse(b.resetsAt!) - Date.parse(a.resetsAt!))[0] ?? (spendLimited(u) ? undefined : tight);
    line = at?.resetsAt ? `limit reached, resets ${resetTime(at.resetsAt, now)}` : 'limit reached';
  } else if (!shown.length) {
    line = 'usage unknown';
  } else {
    const parts = shown.map((w) => `${w.kind === 'five_hour' ? '5-hour' : w.kind === 'weekly' ? 'weekly' : w.title} ${Math.round(w.remainingPercent)}% left`);
    line = parts.join(', ') + (tight.resetsAt ? `, resets ${resetTime(tight.resetsAt, now)}` : '');
  }
  if (u.stale) line += ` (as of ${resetTime(u.readAt, now)})`;
  return line;
}

// ---- picking an account for a new thread ----

// Under this much room an account isn't picked for a new thread, and a
// thread on it moves before its next turn. 1%, not more: what's left on a
// login when its week resets is lost, and a turn that runs it dry moves to
// another login and carries on by itself (runner/pools.ts, ranDry), so a
// higher floor only stranded that much of every login each week. Mike, 12
// Nov 2026: it was 10%, and that 10% was going to waste on each login.
export const MIN_ROOM_PERCENT = 1;

// The tighter of the 5-hour and weekly windows, or the only one there is.
// undefined when neither is known.
export function accountRoom(account: Account): number | undefined {
  const main = account.usage ? mainWindows(account.usage) : [];
  if (!main.length) return undefined;
  return Math.min(...main.map((w) => w.remainingPercent));
}

// Which account a new thread starts on when none is named: the one with the
// most room, among the last-used account's provider so a Claude habit stays
// on Claude. Skips blocked, signed-out and plan-ended accounts, ones under MIN_ROOM_PERCENT, and ones with a note
// (a login noted "Work only" is kept for that work).
// A tie, or a last-used account with no usage known, stays on the last-used
// one; so does a list where every candidate is skipped. The app's
// AccountUsageText.swift has the same rule and the same test cases
// (runner/test/fixtures/pick-account-cases.json).
export function pickAccount(accounts: Account[], lastUsedId: string | undefined): string | undefined {
  const last = accounts.find((a) => a.id === lastUsedId);
  const provider = last?.provider ?? accounts[0]?.provider;
  const eligible = accounts.filter((a) => a.provider === provider && !a.note && !a.usage?.blocked && !a.signedOut && !a.planEnded);
  // Nothing is known about the last-used account, so nothing says another
  // has more room.
  if (last && eligible.includes(last) && accountRoom(last) === undefined) return last.id;
  let best: { id: string; room: number } | undefined;
  for (const a of eligible) {
    const room = accountRoom(a);
    if (room === undefined || room < MIN_ROOM_PERCENT) continue;
    if (!best || room > best.room || (room === best.room && a.id === last?.id)) best = { id: a.id, room };
  }
  if (best) return best.id;
  // A last-used login whose plan has ended never comes back by waiting, so
  // any other candidate beats it (Grok's review, 16 Nov).
  if (last?.planEnded) return eligible[0]?.id ?? last.id;
  return last?.id;
}
