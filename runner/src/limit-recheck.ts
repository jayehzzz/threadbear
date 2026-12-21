// Re-reads a login that says it has no room, so a reset done outside
// Threadbear is seen (docs/protocol/settings.md, Pools, "Rechecking a login that's
// out").
//
// Codex readings only ever came from Threadbear's own Codex turns and its
// Use a reset button. A login that read 0% was skipped by every pool, so no
// turn ran on it, so its reading never changed until the reset time it
// named: on 17 Nov 2026 Mike's codex-main still showed "Used up, back
// tomorrow" a day after he'd used a reset in Codex, while Codex itself ran
// four reviews on it that morning. A read of a login's limits costs nothing
// (Codex's account/rateLimits/read, in a short-lived app-server), so every
// RECHECK_MS each login that reads as out gets one, and its answer goes into
// the usage store like a turn's: room lifts the block, and threads waiting
// for room carry on by themselves.
//
// Grok's turns carry none either: since 24 Nov 2026 its _x.ai/billing is
// read the same way (acp/grok-billing.ts), and a login never read at all is
// read once, so it shows its room before its first turn here.
//
// Gemini's turns carry no reading at all (since 23 Nov 2026): its adapter
// reads the plan's usage with antigravity-acp's own /usage, which costs
// nothing either (acp/agy-usage.ts), and says how often (limitsPollMs). So
// a Gemini login is read whenever its reading is that old, whatever its
// room, and soon after each of its turns ends, at most every
// AFTER_TURN_GAP_MS.
import type { Clock, TimerHandle } from './clock.ts';
import type { Logger } from './log.ts';
import type { Account } from './protocol.ts';
import type { AgentAdapter } from './adapters/types.ts';
import type { UsageReading } from './usage.ts';
import { accountRoom, MIN_ROOM_PERCENT } from './usage.ts';

export const RECHECK_MS = 10 * 60_000;
// How long one read may take before the pass moves on (limit-recheck's
// backstop; Codex's own read gives up at 30 seconds and closes its process).
export const READ_DEADLINE_MS = 60_000;
// The first look after the runner starts: soon, but not in the startup rush.
export const FIRST_RECHECK_MS = 60_000;
// How often a login with no reading at all is tried again when a read failed.
export const FIRST_READ_RETRY_MS = 60 * 60_000;
// One quicker retry after a transient read failure or timeout (e.g. across Mac
// sleep) before falling back to the regular RECHECK_MS interval.
export const FAILED_RETRY_MS = 2 * 60_000;
// On-demand refresh thresholds (usage.refresh): automatic refreshes skip logins
// read or tried within a minute; explicit Refresh clicks wait 10 seconds.
export const SOFT_REFRESH_MS = 60_000;
export const FORCE_REFRESH_COOLDOWN_MS = 10_000;
// After a turn on a login read by polling: a few seconds, so the plan's
// server has counted it, and never sooner than this after the last read.
export const AFTER_TURN_DELAY_MS = 5_000;
export const AFTER_TURN_GAP_MS = 2 * 60_000;
// A read lands a few seconds after its pass starts (and a pass can start late,
// behind an after-turn read), so a reading or try one pass ago is that much
// short of a whole interval: it counts as due.
const POLL_SLACK_MS = 60_000;

// Whether a login is worth reading again now: its provider can read limits
// without a turn, its last reading says it's out of room, and that reading
// (and our last try) is at least RECHECK_MS old. A signed-out login or one
// whose plan ended isn't out of room, so a read wouldn't change anything.
// One with no reading at all is read once, so a login whose turns are few
// (Grok, which Token Stats doesn't read) shows its room before its first
// turn here.
// dry: a turn ran it dry and the runner still holds it out (ranDry); then
// only our own last try counts, as a turn's readings (on another model, or
// the 402's own) keep coming and say nothing about whether it's back.
// pollMs: the provider polls even with room (Gemini, Claude), when
// the last reading, or try, is that old, out of room or not.
export function dueForRecheck(account: Account, canRead: boolean, now: number, lastTried: number | undefined, o: { dry?: boolean; pollMs?: number } = {}): boolean {
  if (!canRead || account.signedOut || account.planEnded) return false;
  if (o.dry) return lastTried === undefined || now - lastTried >= RECHECK_MS - POLL_SLACK_MS;
  if (o.pollMs) {
    const readAt = account.usage ? Date.parse(account.usage.readAt) : NaN;
    if (Number.isFinite(readAt) && now - readAt < o.pollMs - POLL_SLACK_MS) return false;
    return lastTried === undefined || now - lastTried >= o.pollMs - POLL_SLACK_MS;
  }
  // Tried again hourly if that read failed (offline at start, say).
  if (!account.usage) return lastTried === undefined || now - lastTried >= FIRST_READ_RETRY_MS;
  const room = accountRoom(account);
  const out = !!account.usage.blocked || (room !== undefined && room < MIN_ROOM_PERCENT);
  if (!out) return false;
  const readAt = Date.parse(account.usage.readAt);
  if (Number.isFinite(readAt) && now - readAt < RECHECK_MS - POLL_SLACK_MS) return false;
  return lastTried === undefined || now - lastTried >= RECHECK_MS - POLL_SLACK_MS;
}

export type LimitRecheckDeps = {
  clock: Clock;
  log: Logger;
  accounts: () => Account[];
  adapters: Record<string, AgentAdapter>;
  record: (accountId: string, reading: UsageReading) => void;
  // Whether the runner holds a login out after a turn ran it dry.
  dry?: (accountId: string) => boolean;
  // A read failed: true when the error says the login's sign-in was refused,
  // and the runner has counted it signed out as for a refused turn. A login
  // held out of room runs no turns, so this is how its ended sign-in shows
  // (THREADBEAR-3T, 8 Dec 2026). since: when the read started, so a sign-in
  // made while it was out isn't held out by its answer.
  refused?: (account: Account, error: string, since: number) => boolean;
};

export class LimitRecheck {
  private timer?: TimerHandle;
  private tried = new Map<string, number>();
  private running = false;
  private stopped = false;
  // Logins to read soon because a turn on them just ended (afterTurn).
  // Each with when its turn ended plus AFTER_TURN_DELAY_MS: a pass before
  // then reads it as any other, and its after-turn read still follows.
  private wanted = new Map<string, number>();
  // One quicker retry after a first failed/timed-out read; cleared on success
  // or after the retry itself fails so persistent errors back off to RECHECK_MS.
  private failures = new Map<string, number>();
  private retryAt = new Map<string, number>();
  private inFlight = new Map<string, Promise<void>>();
  private again = false;
  private soonTimer?: TimerHandle;
  private soonAt = 0;

  private deps: LimitRecheckDeps;
  constructor(deps: LimitRecheckDeps) {
    this.deps = deps;
  }

  start(): void {
    this.schedule(FIRST_RECHECK_MS);
  }

  stop(): void {
    this.stopped = true;
    this.timer?.cancel();
    this.soonTimer?.cancel();
  }

  // A turn on this login ended: read it soon if its provider is read by
  // polling (limitsPollMs), as the turn will have used some of the plan.
  afterTurn(accountId: string): void {
    if (this.stopped) return;
    const account = this.deps.accounts().find((a) => a.id === accountId);
    const adapter = account ? this.deps.adapters[account.provider] : undefined;
    // Claude's own turn already sent a rate_limit_event.
    if (account?.provider === 'claude' || !adapter?.limitsPollMs || !adapter.readLimits) return;
    const at = this.deps.clock.now() + AFTER_TURN_DELAY_MS;
    this.wanted.set(accountId, Math.max(at, this.wanted.get(accountId) ?? 0));
    this.soonFor(accountId);
  }

  private soonFor(accountId: string): void {
    const tried = this.tried.get(accountId);
    this.soon(Math.max(this.wanted.get(accountId) ?? this.deps.clock.now(), tried !== undefined ? tried + AFTER_TURN_GAP_MS : 0));
  }

  private soon(at: number): void {
    if (this.stopped) return;
    if (this.soonTimer && this.soonAt <= at) return;
    this.soonTimer?.cancel();
    this.soonAt = at;
    this.soonTimer = this.deps.clock.setTimeout(() => {
      this.soonTimer = undefined;
      void this.tick();
    }, Math.max(0, at - this.deps.clock.now()));
  }

  private schedule(ms: number): void {
    if (this.stopped) return;
    this.timer?.cancel();
    this.timer = this.deps.clock.setTimeout(() => void this.tick().finally(() => this.schedule(RECHECK_MS)), ms);
  }

  // On-demand refresh (usage.refresh): reads every eligible login whose
  // provider can read without a turn, in parallel, reusing any read already in
  // flight. Soft refreshes (opening the panel, reconnect) skip logins read or
  // tried within SOFT_REFRESH_MS; forced clicks use FORCE_REFRESH_COOLDOWN_MS.
  async refreshNow(opts: { force?: boolean } = {}): Promise<void> {
    if (this.stopped) return;
    const force = opts.force === true;
    const minAge = force ? FORCE_REFRESH_COOLDOWN_MS : SOFT_REFRESH_MS;
    const now = this.deps.clock.now();
    const tasks: Promise<void>[] = [];
    for (const account of this.deps.accounts()) {
      if (this.stopped) break;
      const adapter = this.deps.adapters[account.provider];
      if (!adapter?.readLimits || account.signedOut || account.planEnded) continue;
      const existing = this.inFlight.get(account.id);
      if (existing) {
        tasks.push(existing);
        continue;
      }
      const tried = this.tried.get(account.id);
      if (tried !== undefined && now - tried < minAge) continue;
      const dry = this.deps.dry?.(account.id) ?? false;
      if (!force && !dry && account.usage) {
        const readAt = Date.parse(account.usage.readAt);
        if (Number.isFinite(readAt) && now - readAt < minAge) continue;
      }
      const eligible = this.wanted.get(account.id);
      if (eligible !== undefined && now >= eligible) this.wanted.delete(account.id);
      tasks.push(this.readOne(account, adapter, !!adapter.limitsPollMs));
    }
    if (tasks.length) await Promise.all(tasks);
    this.schedulePendingRetries();
  }

  private schedulePendingRetries(): void {
    const accounts = this.deps.accounts();
    for (const [id, at] of this.retryAt) {
      if (accounts.some((a) => a.id === id)) this.soon(at);
      else {
        this.retryAt.delete(id);
        this.failures.delete(id);
      }
    }
  }

  private readOne(account: Account, adapter: AgentAdapter, polled: boolean): Promise<void> {
    const existing = this.inFlight.get(account.id);
    if (existing) return existing;
    const readLimits = adapter.readLimits;
    if (!readLimits) return Promise.resolve();
    const now = this.deps.clock.now();
    this.tried.set(account.id, now);
    this.retryAt.delete(account.id);
    const before = account.usage?.readAt;
    // A token-only folder may have no regular sign-in of its own. Remember
    // its reading now so a turn during this request wins there too.
    const tokens = account.provider === 'claude'
      ? this.deps.accounts()
          .filter((a) => a.provider === 'claude' && a.yearToken && a.id !== account.id)
          .map((a) => ({ id: a.id, configDir: a.configDir, email: a.email, readAt: a.usage?.readAt }))
      : [];
    const run = (async () => {
      try {
        const l = await this.withDeadline(readLimits.call(adapter, account));
        if (this.stopped) return;
        this.failures.delete(account.id);
        if (!l) return;
        // A turn's reading or a reset's that landed while this one was
        // out is newer than what it saw: keep that, drop this.
        const accounts = this.deps.accounts();
        const current = accounts.find((a) => a.id === account.id);
        if (!current || current.signedOut || current.planEnded || current.usage?.readAt !== before) return;
        if (account.provider === 'claude' && (current.provider !== 'claude' || current.configDir !== account.configDir || current.email !== account.email || !!current.yearToken !== !!account.yearToken)) return;
        const reading: UsageReading = {
          windows: l.windows,
          // Claude may omit a model week in a cached answer.
          full: account.provider !== 'claude',
          ...(l.blocked !== undefined ? { blocked: l.blocked } : {}),
          // When the block ends if no deciding window says (agy-usage.ts).
          ...(l.blockedUntil !== undefined ? { blockedUntil: l.blockedUntil } : {}),
          ...(l.plan ? { plan: l.plan } : {}),
          // The account's own email (Cursor's GetMe), which names its row.
          ...(l.email ? { email: l.email } : {}),
          ...(l.resets ? { resets: l.resets } : {}),
          ...(l.aside ? { aside: l.aside } : {}),
        };
        this.deps.record(account.id, reading);
        for (const token of tokens) {
          if (!l.email || token.email?.toLowerCase() !== l.email.toLowerCase()) continue;
          const twin = accounts.find((a) => a.id === token.id);
          if (!twin?.yearToken || twin.provider !== 'claude' || twin.signedOut || twin.planEnded || twin.email !== token.email) continue;
          if (twin.configDir !== token.configDir || twin.usage?.readAt !== token.readAt) continue;
          this.deps.record(twin.id, reading);
        }
        if (polled) this.deps.log.debug("read a login's plan usage", { accountId: account.id, windows: l.windows.length });
        else this.deps.log.info(before === undefined ? "read a login's limits for the first time" : 'read a login that was out of room again', { accountId: account.id, blocked: l.blocked ?? null });
      } catch (e) {
        const error = String(e);
        // A turn's reading landed while this read was out, so the login
        // worked since: this refusal is old news.
        const current = this.deps.accounts().find((a) => a.id === account.id);
        const stale = !current || current.usage?.readAt !== before;
        // Signed out now, so the next pass passes it by: no retry, no warning.
        if (!this.stopped && !stale && this.deps.refused?.(account, error, now)) {
          this.failures.delete(account.id);
          this.retryAt.delete(account.id);
          this.deps.log.info("a login's limits read was refused: counted as signed out", { accountId: account.id, error });
          return;
        }
        const n = (this.failures.get(account.id) ?? 0) + 1;
        this.failures.set(account.id, n);
        if (n === 1 && !this.stopped) {
          this.retryAt.set(account.id, this.deps.clock.now() + FAILED_RETRY_MS);
        }
        this.deps.log.warn("couldn't read a login's limits again", { accountId: account.id, error });
      } finally {
        this.inFlight.delete(account.id);
      }
    })();
    this.inFlight.set(account.id, run);
    return run;
  }

  // One pass: each due login in turn, one read at a time.
  async tick(): Promise<void> {
    if (this.stopped) return;
    // A pass already out (an after-turn read, say): another follows it, so
    // a regular pass that came round meanwhile isn't put off a whole
    // RECHECK_MS (Gemini's review, 23 Nov 2026).
    if (this.running) {
      this.again = true;
      return;
    }
    this.running = true;
    try {
      for (const account of this.deps.accounts()) {
        // stop() mid-pass: start no more Codex processes.
        if (this.stopped) break;
        const adapter = this.deps.adapters[account.provider];
        const now = this.deps.clock.now();
        const tried = this.tried.get(account.id);
        const polled = !!adapter?.limitsPollMs;
        // Signed out, or its plan ended, since the turn: nothing to read.
        if (!adapter?.readLimits || account.signedOut || account.planEnded) {
          this.wanted.delete(account.id);
          this.retryAt.delete(account.id);
          this.failures.delete(account.id);
          continue;
        }
        if (!polled) this.wanted.delete(account.id);
        // If a newer turn reading landed since the failure, no quick retry needed.
        const readAt = account.usage ? Date.parse(account.usage.readAt) : NaN;
        if (tried !== undefined && Number.isFinite(readAt) && readAt > tried) {
          this.retryAt.delete(account.id);
          this.failures.delete(account.id);
        }
        const eligible = this.wanted.get(account.id);
        const afterTurn = polled && eligible !== undefined && now >= eligible && (tried === undefined || now - tried >= AFTER_TURN_GAP_MS);
        const retry = this.retryAt.get(account.id);
        const retryDue = retry !== undefined && now >= retry;
        const dry = this.deps.dry?.(account.id) ?? false;
        if (!afterTurn && !retryDue && !dueForRecheck(account, true, now, tried, { dry, ...(adapter.limitsPollMs ? { pollMs: adapter.limitsPollMs } : {}) })) continue;
        if (this.inFlight.has(account.id)) continue;
        // A turn that ended only just now still gets its read after this one.
        if (eligible !== undefined && now >= eligible) this.wanted.delete(account.id);
        await this.readOne(account, adapter, polled);
      }
    } finally {
      this.running = false;
      if (this.again) {
        this.again = false;
        this.soon(this.deps.clock.now());
      }
      // A turn that ended mid-pass, or too soon after the last read: its
      // read comes when it may.
      for (const id of this.wanted.keys()) {
        if (this.deps.accounts().some((a) => a.id === id)) this.soonFor(id);
        else this.wanted.delete(id);
      }
      this.schedulePendingRetries();
    }
  }

  // The adapter has its own deadline (and closes its process at it); this
  // one only makes sure a pass always ends, so the next is scheduled.
  private withDeadline<T>(p: Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const t = this.deps.clock.setTimeout(() => reject(new Error('the read took too long')), READ_DEADLINE_MS);
      p.then(
        (v) => (t.cancel(), resolve(v)),
        (e) => (t.cancel(), reject(e)),
      );
    });
  }
}
