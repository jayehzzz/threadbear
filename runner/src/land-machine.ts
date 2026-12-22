// Explicit state machines and sleep-aware timeouts for `tb land`'s landing
// queue and check loop (docs/lifecycles.md, "On the runner").
//
// Before 6 Dec 2026 a queue entry's lifecycle lived across seven loose optional
// fields on QueueEntry (inCheckAt, limit, limitAt, ordinaryAt, result, refused,
// alone) with a 12-hour carry window and no failure cap, while `landLocked` ran
// an unbounded `for (;;)` with no timeout on `runCheck` and no offline retry
// state. On 6 Dec a single dead carried entry whose branch had moved on with a
// fix stayed ahead of its live replacement, rode into repeated failed checks,
// and laptop sleep dropped the check hosts into a 59-minute local fallback on
// Mike's Mac that stalled 14 waiting threads for 3.5 hours.
//
// This module owns:
//   1. `ActiveClock`: tracks awake elapsed time (clamping laptop-sleep jumps)
//      alongside wall-clock time so closing a lid doesn't trip active timeouts
//      on wake while truly stalled work still hits its ceiling.
//   2. `classifyLandEntry` / `moveLandEntry`: the landing queue entry's
//      lifecycle (queued -> checking -> carried / alone / landed / refused /
//      dropped), keeping the on-disk QueueEntry JSON compatible with older tbs.
//   3. `moveLandRun`: the lock holder's check/retry lifecycle (ready ->
//      checking -> waiting_hosts / isolating / committing -> landed / failed)
//      with explicit timeouts and round caps on every non-terminal state.

type QueueResult = {
  // The entry's own commits as they landed on main (its rebased tip), and
  // their `git log --oneline`, for the owner to print.
  landed: string;
  commits: string;
  // The other branches in the same check.
  together: string[];
};

export type QueueEntry = {
  id: string;
  pid: number;
  at: number; // when it joined: the line's order
  branch: string;
  path: string; // its worktree
  base: string; // the main it was rebased on
  commit: string; // what it asked to land
  // The check its patch asks for (null for none): only landings asking for
  // the same one are checked together.
  check?: string | null;
  checkFrom?: string; // where its check was looked up, from its root
  // The check hosts its tb land asked for (its THREADBEAR_CHECK_HOST), if
  // any. A group's check runs in the holder's tb, so these go to it as
  // THREADBEAR_CHECK_PREFER: tried first, the holder's hosts still behind
  // them (checkPreference in worktrees.ts).
  checkHost?: string;
  // tb land --despite-red: the repair for a red main. Goes first in a
  // group check, outside the limit.
  fix?: boolean;
  // The main on which this fix is checked like any other landing, inside
  // the limit (ridesFree): a group check with it failed, and main by itself
  // passes what failed, so the failure is in the landings and a fix has no
  // claim to ride in every group. Lapses once main moves, like `limit`.
  ordinaryAt?: string;
  // tb land pushes main to GitHub once this lands (worktrees.ts, pushMain).
  push?: boolean;
  // Its tb found no check host set (LandOptions.checkHere): checked by
  // itself, on its own machine, and never put in another holder's group,
  // whose check would go to that holder's hosts (Codex's and Gemini's
  // reviews, 21 Dec 2026).
  here?: boolean;
  // The most landings it may be checked with. Each failed check of a group
  // halves it for everyone in that group, so a failure is narrowed down in a
  // few checks rather than one by one.
  limit?: number;
  limitAt?: string; // the main that limit was set on; it lapses once main moves
  result?: QueueResult;
  // Left out of its group by the lock's holder: after the group's check
  // failed, what failed was run on this landing by itself (on the main it
  // would have landed on, `at`) and failed there too. `text` is what its tb
  // prints as it stops. Out of the line from then on, like one with a result.
  refused?: { text: string; at: string };
  // Checked by itself from now on, never in another's group: a group's
  // check failed with it, and the holder's next one passed without it
  // (worktrees.ts, landLocked). `why` is what its tb says when it gets there.
  alone?: { why: string; at: number };
  // When a holder first put it in a group check. From then on it stays in
  // the line after its tb has gone (waiting(), isCarried), until a check with
  // it passes, it's refused, set aside, superseded, hits CARRIED_MAX_FAILS,
  // its branch drops those commits, or CARRY_MS goes by.
  inCheckAt?: number;
  // How many failed group checks this carried entry has ridden in without
  // being cleared by findBroken. Once a dead carried entry reaches
  // CARRIED_MAX_FAILS it is dropped so it cannot keep poisoning later holders.
  carriedFails?: number;
};

// How long a landing whose tb has gone is carried after its first check:
// long enough to survive an agent tool timeout during a busy line, not half a
// day for a dead entry nobody comes back to (was 12h until 6 Dec 2026).
export const CARRY_MS = 2 * 3600_000;

// Maximum failed group checks a dead carried entry may ride through without
// being cleared before it is dropped from the queue.
export const CARRIED_MAX_FAILS = 2;

// Explicit timeouts for every active landing phase.
export const CHECK_MAX_MS = 45 * 60_000;
export const CHECK_WALL_MAX_MS = 4 * 3600_000;
export const WAIT_LOCK_MAX_MS = 3 * 3600_000;
export const WAIT_LOCK_WALL_MAX_MS = 12 * 3600_000;
export const OFFLINE_RETRY_MAX_MS = 15 * 60_000;
export const OFFLINE_RETRY_DELAYS_MS: readonly number[] = [15_000, 30_000, 60_000];
export const MAX_CHECK_ROUNDS = 12;
export const STALE_ENTRY_LOCK_MS = 10 * 60_000;

// A gap larger than this between 5-second clock samples means the machine slept
// (e.g. closing the laptop lid while traveling).
export const SLEEP_TICK_MS = 5_000;
const SLEEP_GAP_MS = 30_000;

// Sleep-aware active clock: tracks awake elapsed time by clamping single-tick
// wall-clock jumps larger than `sleepGapMs` to `tickMs`, while also reporting
// true wall-clock elapsed time for absolute safety ceilings.
export type ActiveClock = {
  sample: (now?: number) => { sleptMs: number; activeMs: number; wallMs: number };
  activeMs: (now?: number) => number;
  wallMs: (now?: number) => number;
};

export function createActiveClock(startAt = Date.now(), tickMs = SLEEP_TICK_MS, sleepGapMs = SLEEP_GAP_MS): ActiveClock {
  let last = startAt;
  let active = 0;
  const sample = (now = Date.now()): { sleptMs: number; activeMs: number; wallMs: number } => {
    const delta = Math.max(0, now - last);
    last = now;
    let sleptMs = 0;
    if (delta > sleepGapMs) {
      sleptMs = delta - tickMs;
      active += tickMs;
    } else {
      active += delta;
    }
    return { sleptMs, activeMs: active, wallMs: Math.max(0, now - startAt) };
  };
  return {
    sample,
    activeMs: (now = Date.now()) => sample(now).activeMs,
    wallMs: (now = Date.now()) => Math.max(0, now - startAt),
  };
}

// ---- 1. Queue entry lifecycle ----

type DropReason =
  | 'owner_gone'
  | 'carry_expired'
  | 'carry_failed_limit'
  | 'superseded'
  | 'branch_moved'
  | 'alone_owner_gone';

export type LandEntryState =
  | { kind: 'queued' }
  | { kind: 'checking'; ownerAlive: boolean }
  | { kind: 'carried'; inCheckAt: number; expiresAt: number; fails: number }
  | { kind: 'alone'; why: string; at: number }
  | { kind: 'landed'; result: QueueResult }
  | { kind: 'refused'; text: string; at: string }
  | { kind: 'dropped'; reason: DropReason };

export type EntryFacts = {
  ownerAlive: boolean;
  inRunning: boolean;
  liveBranchExists?: boolean;
  now?: number;
};

// Pure classifier for a QueueEntry on disk.
export function classifyLandEntry(entry: QueueEntry, facts: EntryFacts): LandEntryState {
  const now = facts.now ?? Date.now();
  if (entry.result) {
    return facts.ownerAlive
      ? { kind: 'landed', result: entry.result }
      : { kind: 'dropped', reason: 'owner_gone' };
  }
  if (entry.refused) {
    return facts.ownerAlive
      ? { kind: 'refused', text: entry.refused.text, at: entry.refused.at }
      : { kind: 'dropped', reason: 'owner_gone' };
  }
  if (facts.inRunning) return { kind: 'checking', ownerAlive: facts.ownerAlive };
  if (entry.alone) {
    return facts.ownerAlive
      ? { kind: 'alone', why: entry.alone.why, at: entry.alone.at }
      : { kind: 'dropped', reason: 'alone_owner_gone' };
  }
  if (facts.ownerAlive) return { kind: 'queued' };
  if (entry.inCheckAt === undefined) return { kind: 'dropped', reason: 'owner_gone' };
  if (facts.liveBranchExists) return { kind: 'dropped', reason: 'superseded' };
  const fails = entry.carriedFails ?? 0;
  if (fails >= CARRIED_MAX_FAILS) return { kind: 'dropped', reason: 'carry_failed_limit' };
  if (now - entry.inCheckAt >= CARRY_MS) return { kind: 'dropped', reason: 'carry_expired' };
  return { kind: 'carried', inCheckAt: entry.inCheckAt, expiresAt: entry.inCheckAt + CARRY_MS, fails };
}

export type LandEntrySnapshot = Pick<QueueEntry, 'limit' | 'limitAt' | 'ordinaryAt' | 'carriedFails'>;

export type LandEntryEvent =
  | { kind: 'mark_in_check'; at: number }
  | { kind: 'group_failed'; main: string; limit: number; demoteFix: boolean }
  | { kind: 'record_carried_fail' }
  | { kind: 'restore_halve'; before: LandEntrySnapshot }
  | { kind: 'set_aside'; why: string; at: number }
  | { kind: 'move_limit'; oldMain: string; newMain: string }
  | { kind: 'refuse'; text: string; at: string }
  | { kind: 'land'; result: QueueResult };

export type LandEntryMove =
  | { action: 'keep'; entry: QueueEntry }
  | { action: 'write'; entry: QueueEntry }
  | { action: 'drop'; reason: DropReason };

// Pure transition function for every QueueEntry update on disk.
export function moveLandEntry(entry: QueueEntry, event: LandEntryEvent, facts: EntryFacts): LandEntryMove {
  const state = classifyLandEntry(entry, facts);
  if (state.kind === 'landed' || state.kind === 'refused') return { action: 'keep', entry };

  switch (event.kind) {
    case 'mark_in_check': {
      if (state.kind === 'dropped') return { action: 'drop', reason: state.reason };
      if (entry.inCheckAt !== undefined) return { action: 'keep', entry };
      return { action: 'write', entry: { ...entry, inCheckAt: event.at } };
    }
    case 'group_failed': {
      const nextLimit = Math.min(entry.limitAt === event.main ? entry.limit ?? Infinity : Infinity, event.limit);
      const next: QueueEntry = {
        ...entry,
        limit: nextLimit,
        limitAt: event.main,
        ...(event.demoteFix && entry.fix && entry.ordinaryAt !== event.main ? { ordinaryAt: event.main } : {}),
      };
      return { action: 'write', entry: next };
    }
    case 'record_carried_fail': {
      if (facts.ownerAlive) return { action: 'keep', entry };
      const nextFails = (entry.carriedFails ?? 0) + 1;
      if (nextFails >= CARRIED_MAX_FAILS) return { action: 'drop', reason: 'carry_failed_limit' };
      return { action: 'write', entry: { ...entry, carriedFails: nextFails } };
    }
    case 'restore_halve': {
      const { limit: _l, limitAt: _a, ordinaryAt: _o, carriedFails: _f, ...rest } = entry;
      const next: QueueEntry = {
        ...rest,
        ...(event.before.limit !== undefined ? { limit: event.before.limit } : {}),
        ...(event.before.limitAt !== undefined ? { limitAt: event.before.limitAt } : {}),
        ...(event.before.ordinaryAt !== undefined ? { ordinaryAt: event.before.ordinaryAt } : {}),
        ...(event.before.carriedFails !== undefined ? { carriedFails: event.before.carriedFails } : {}),
      };
      return { action: 'write', entry: next };
    }
    case 'set_aside': {
      if (!facts.ownerAlive) return { action: 'drop', reason: 'alone_owner_gone' };
      return { action: 'write', entry: { ...entry, alone: { at: event.at, why: event.why } } };
    }
    case 'move_limit': {
      if (entry.limit === undefined || entry.limitAt !== event.oldMain) return { action: 'keep', entry };
      return {
        action: 'write',
        entry: {
          ...entry,
          limitAt: event.newMain,
          ...(entry.ordinaryAt === event.oldMain ? { ordinaryAt: event.newMain } : {}),
        },
      };
    }
    case 'refuse': {
      if (!facts.ownerAlive) return { action: 'drop', reason: 'owner_gone' };
      return { action: 'write', entry: { ...entry, refused: { text: event.text, at: event.at } } };
    }
    case 'land': {
      return { action: 'write', entry: { ...entry, result: event.result } };
    }
  }
}

// ---- 2. Lock holder's check/retry lifecycle ----

type LandRunFailReason =
  | 'check_failed'
  | 'check_timed_out'
  | 'hosts_unavailable'
  | 'offline_timed_out'
  | 'max_rounds'
  | 'aborted';

export type LandRunState =
  | { kind: 'ready'; round: number; offlineAttempts: number }
  | { kind: 'checking'; round: number; groupSize: number; timeoutMs: number; offlineAttempts: number }
  | { kind: 'waiting_hosts'; round: number; attempt: number; retryAfterMs: number; elapsedActiveMs: number }
  | { kind: 'isolating'; round: number }
  | { kind: 'committing'; round: number }
  | { kind: 'landed' }
  | { kind: 'failed'; reason: LandRunFailReason };

export type LandRunEvent =
  | { kind: 'start_check'; groupSize: number }
  | { kind: 'skip_check' }
  | { kind: 'restack_before_check' }
  | { kind: 'check_passed' }
  | { kind: 'check_failed'; hasGroup: boolean; canIsolate: boolean }
  | { kind: 'check_timed_out' }
  | { kind: 'hosts_unavailable' }
  | { kind: 'hosts_offline'; elapsedActiveMs: number }
  | { kind: 'retry_due'; elapsedActiveMs: number }
  | { kind: 'isolated_retry' }
  | { kind: 'isolated_own_failed' }
  | { kind: 'halve_retry' }
  | { kind: 'recheck_moved_on' }
  | { kind: 'committed' }
  | { kind: 'abort' };

export type LandRunLimits = {
  checkMaxMs: number;
  offlineMaxMs: number;
  offlineRetryDelaysMs: readonly number[];
  maxRounds: number;
};

export const DEFAULT_LAND_RUN_LIMITS: LandRunLimits = {
  checkMaxMs: CHECK_MAX_MS,
  offlineMaxMs: OFFLINE_RETRY_MAX_MS,
  offlineRetryDelaysMs: OFFLINE_RETRY_DELAYS_MS,
  maxRounds: MAX_CHECK_ROUNDS,
};

export function createInitialLandRun(): LandRunState {
  return { kind: 'ready', round: 1, offlineAttempts: 0 };
}

function nextOfflineDelayMs(attempt: number, delays: readonly number[]): number {
  if (!delays.length) return 15_000;
  return delays[Math.min(Math.max(0, attempt - 1), delays.length - 1)]!;
}

// Pure transition function for the lock holder's check/retry loop.
export function moveLandRun(state: LandRunState, event: LandRunEvent, limits: LandRunLimits = DEFAULT_LAND_RUN_LIMITS): LandRunState {
  if (state.kind === 'landed' || state.kind === 'failed') return state;
  if (event.kind === 'abort') return { kind: 'failed', reason: 'aborted' };

  switch (state.kind) {
    case 'ready': {
      if (event.kind === 'start_check') {
        if (state.round > limits.maxRounds) return { kind: 'failed', reason: 'max_rounds' };
        return { kind: 'checking', round: state.round, groupSize: event.groupSize, timeoutMs: limits.checkMaxMs, offlineAttempts: state.offlineAttempts };
      }
      if (event.kind === 'skip_check') {
        return { kind: 'committing', round: state.round };
      }
      if (event.kind === 'restack_before_check') {
        const nextRound = state.round + 1;
        return nextRound > limits.maxRounds
          ? { kind: 'failed', reason: 'max_rounds' }
          : { kind: 'ready', round: nextRound, offlineAttempts: state.offlineAttempts };
      }
      return state;
    }
    case 'checking': {
      if (event.kind === 'check_passed') {
        return { kind: 'committing', round: state.round };
      }
      if (event.kind === 'check_timed_out') {
        return { kind: 'failed', reason: 'check_timed_out' };
      }
      if (event.kind === 'hosts_unavailable') {
        return { kind: 'failed', reason: 'hosts_unavailable' };
      }
      if (event.kind === 'hosts_offline') {
        if (limits.offlineMaxMs <= 0 || event.elapsedActiveMs >= limits.offlineMaxMs) {
          return { kind: 'failed', reason: 'offline_timed_out' };
        }
        const attempt = state.offlineAttempts + 1;
        const retryAfterMs = Math.min(
          nextOfflineDelayMs(attempt, limits.offlineRetryDelaysMs),
          Math.max(1, limits.offlineMaxMs - event.elapsedActiveMs),
        );
        return {
          kind: 'waiting_hosts',
          round: state.round,
          attempt,
          retryAfterMs,
          elapsedActiveMs: event.elapsedActiveMs,
        };
      }
      if (event.kind === 'check_failed') {
        if (!event.hasGroup) return { kind: 'failed', reason: 'check_failed' };
        if (event.canIsolate) return { kind: 'isolating', round: state.round };
        const nextRound = state.round + 1;
        return nextRound > limits.maxRounds
          ? { kind: 'failed', reason: 'max_rounds' }
          : { kind: 'ready', round: nextRound, offlineAttempts: 0 };
      }
      return state;
    }
    case 'waiting_hosts': {
      if (event.kind === 'retry_due') {
        if (event.elapsedActiveMs >= limits.offlineMaxMs) {
          return { kind: 'failed', reason: 'offline_timed_out' };
        }
        return { kind: 'ready', round: state.round, offlineAttempts: state.attempt };
      }
      if (event.kind === 'hosts_offline') {
        if (event.elapsedActiveMs >= limits.offlineMaxMs) {
          return { kind: 'failed', reason: 'offline_timed_out' };
        }
        const attempt = state.attempt + 1;
        const retryAfterMs = Math.min(
          nextOfflineDelayMs(attempt, limits.offlineRetryDelaysMs),
          Math.max(1, limits.offlineMaxMs - event.elapsedActiveMs),
        );
        return {
          kind: 'waiting_hosts',
          round: state.round,
          attempt,
          retryAfterMs,
          elapsedActiveMs: event.elapsedActiveMs,
        };
      }
      return state;
    }
    case 'isolating': {
      if (event.kind === 'isolated_own_failed') {
        return { kind: 'failed', reason: 'check_failed' };
      }
      if (event.kind === 'isolated_retry' || event.kind === 'halve_retry') {
        const nextRound = state.round + 1;
        return nextRound > limits.maxRounds
          ? { kind: 'failed', reason: 'max_rounds' }
          : { kind: 'ready', round: nextRound, offlineAttempts: 0 };
      }
      return state;
    }
    case 'committing': {
      if (event.kind === 'committed') return { kind: 'landed' };
      if (event.kind === 'recheck_moved_on') {
        const nextRound = state.round + 1;
        return nextRound > limits.maxRounds
          ? { kind: 'failed', reason: 'max_rounds' }
          : { kind: 'ready', round: nextRound, offlineAttempts: 0 };
      }
      return state;
    }
  }
}
