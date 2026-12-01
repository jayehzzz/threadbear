// Explicit state machine for relayed thread-field overrides (`Relay`).
//
// When this Mac's runner relays a thread mutation (archive, unarchive, star,
// snooze, wake, rename, markSeen, hibernateWhen, model/effort/login) to
// another runner through Convex, the other runner's sidebar row (`threadIndex`)
// and watched thread row (`threads`) catch up asynchronously (up to a second
// or more after `finishCommand`, because `ThreadIndex` batches writes).
//
// Without an explicit lifecycle per `(threadId, field)`, stale snapshots that
// arrive while a command is still in flight — or delayed flushes after a rapid
// Archive -> Undo toggle — overwrite the optimistic change and flicker the row
// back into the inbox.
//
// Each `(threadId, field)` override moves through three states:
//   - idle (absent): authoritative row from Convex is shown as-is.
//   - pending:       command is in flight; stale rows never clear or overwrite it.
//                    Carries any previously confirmed `fallback` so if this
//                    superseding command fails before Convex flushes the prior
//                    command, the prior settling shield is restored intact.
//   - settling:      command confirmed; shields against stale rows until the
//                    authoritative row reflects the change (or TTL expires).
import type { RemoteThread } from './thread-index.ts';

export type OverrideKey = keyof RemoteThread | 'effort';
export type OverridePatch = Partial<RemoteThread> & { effort?: string };

// How long a confirmed change outranks a stale row from Convex while the
// other runner's row catches up.
export const CHANGED_MS = 60_000;

// How long a rapid flip back to the row's current value (e.g. Archive then
// Undo before the archive reached Convex) shields against the earlier
// change's delayed flush.
export const FLIP_GRACE_MS = 10_000;

// Hibernating until that runner restarts (runner.ts's UNTIL_RESTART).
export const UNTIL_RESTART = '9999-12-31T00:00:00.000Z';

// Hibernated in words on that runner, its time not yet on the row
// (`threads.hibernateWhen`): shown put away, and satisfied by any new snoozed row.
export const PUT_AWAY = 'put-away';

export type OverridePhase = 'idle' | 'pending' | 'settling';

export const OVERRIDE_STATES: Record<OverridePhase, { description: string }> = {
  idle: { description: 'No local override; the other runner’s backend row is authoritative.' },
  pending: { description: 'A relayed update command is in flight; stale backend rows cannot clear or overwrite this field.' },
  settling: { description: 'The update command succeeded; shielding the confirmed value until the backend row catches up or the grace window expires.' },
};

export const OVERRIDE_MOVES: { from: OverridePhase[]; to: OverridePhase; on: string }[] = [
  { from: ['idle', 'pending', 'settling'], to: 'pending', on: 'a relayed update command starts (superseding any earlier override for the same field)' },
  { from: ['pending'], to: 'settling', on: 'the current command succeeds and the backend row has not yet caught up (or a rapid flip needs grace), or the current command fails and restores an earlier confirmed fallback' },
  { from: ['pending'], to: 'idle', on: 'the current command succeeds and the backend row already matches (with no prior in-flight flip), or the command fails with no live fallback' },
  { from: ['idle', 'settling'], to: 'settling', on: 'a server-resolved coupled setting confirms with a newer operation token than any active state' },
  { from: ['settling'], to: 'idle', on: 'the backend row catches up (after differing, when a prior change was in flight), or the settling TTL expires' },
];

export type SettlingState = {
  phase: 'settling';
  token: number;
  value: unknown;
  confirmedAt: number;
  expiresAt: number;
  sawDifferent: boolean;
  priorInFlight: boolean;
  hadRow?: boolean;
  was?: unknown;
};

export type PendingState = {
  phase: 'pending';
  token: number;
  value: unknown;
  startedAt: number;
  priorInFlight: boolean;
  /** Earlier confirmed settling state restored if this superseding command fails. */
  fallback?: SettlingState;
  hadRow?: boolean;
  was?: unknown;
};

export type OverrideState = PendingState | SettlingState;

export type BeginMeta = {
  hadRow?: boolean;
  was?: unknown;
};

export type ConfirmMeta = {
  hasRow: boolean;
  rowValue: unknown;
  hadRow?: boolean;
  was?: unknown;
};

export type ReconcileResult =
  | { overlay: false; expired: boolean }
  | { overlay: true; value: unknown };

/**
 * Whether the other runner's row already shows a change made from here:
 * archiving and starring carry that runner's own timestamps, so only whether
 * the field is set matters; snoozedUntil compares epoch ms.
 */
export function shows(k: OverrideKey, row: unknown, kept: unknown, was?: unknown): boolean {
  if (kept === PUT_AWAY) return typeof row === 'string' && row !== was;
  if (k === 'archivedAt' || k === 'starredAt') return (row !== undefined) === (kept !== undefined);
  if (k === 'snoozedUntil' && typeof row === 'string' && typeof kept === 'string') return Date.parse(row) === Date.parse(kept);
  return row === kept;
}

function caughtUpFor(k: OverrideKey, state: SettlingState, hasRow: boolean, rowValue: unknown): boolean {
  if (!hasRow) return false;
  if (k === 'effort') {
    // Only treat any move off `was` as a newer external change (e.g. phone
    // skipping our intermediate row) when no earlier local change was in
    // flight; otherwise a rapid 3-way change (low -> high -> medium) would
    // clear `medium` when `high`'s delayed row arrives.
    return shows(k, rowValue, state.value) || Boolean(!state.priorInFlight && state.hadRow && rowValue !== state.was);
  }
  return shows(k, rowValue, state.value, state.was);
}

function buildSettling(
  key: OverrideKey,
  token: number,
  value: unknown,
  now: number,
  priorInFlight: boolean,
  meta: ConfirmMeta,
): SettlingState | undefined {
  const matchesNow = meta.hasRow && (key === 'effort'
    ? shows(key, meta.rowValue, value) || Boolean(!priorInFlight && meta.hadRow && meta.rowValue !== meta.was)
    : shows(key, meta.rowValue, value, meta.was));
  if (matchesNow && !priorInFlight) return undefined;
  const sawDifferent = !matchesNow;
  const ttl = sawDifferent ? CHANGED_MS : FLIP_GRACE_MS;
  return {
    phase: 'settling',
    token,
    value,
    confirmedAt: now,
    expiresAt: now + ttl,
    sawDifferent,
    priorInFlight,
    ...(meta.hadRow ? { hadRow: true, was: meta.was } : meta.was !== undefined ? { was: meta.was } : {}),
  };
}

/**
 * Pure transition table for one `(threadId, field)` override.
 */
export class RelayOverrides {
  private entries = new Map<string, Map<OverrideKey, OverrideState>>();
  private nextToken = 0;

  get size(): number {
    return this.entries.size;
  }

  has(threadId: string): boolean {
    return this.entries.has(threadId);
  }

  /** Drops all active overrides for `threadId` (e.g. once it moved onto this runner). */
  delete(threadId: string): void {
    this.entries.delete(threadId);
  }

  stateOf(threadId: string, key: OverrideKey): OverrideState | undefined {
    return this.entries.get(threadId)?.get(key);
  }

  /** Allocates a monotonic operation token so coupled server-resolved fields can guard against stale out-of-order replies. */
  allocToken(): number {
    return ++this.nextToken;
  }

  /**
   * idle | pending | settling -> pending.
   * Called BEFORE awaiting the remote command so stale snapshots during the
   * Convex round-trip cannot flicker the field back.
   */
  begin(threadId: string, key: OverrideKey, value: unknown, now: number, meta?: BeginMeta, explicitToken?: number): number {
    const token = explicitToken ?? ++this.nextToken;
    if (token > this.nextToken) this.nextToken = token;
    const kept = this.entries.get(threadId) ?? new Map<OverrideKey, OverrideState>();
    const prev = kept.get(key);
    const fallback = prev?.phase === 'settling' ? prev : prev?.phase === 'pending' ? prev.fallback : undefined;
    kept.set(key, {
      phase: 'pending',
      token,
      value,
      startedAt: now,
      priorInFlight: prev !== undefined,
      ...(fallback ? { fallback } : {}),
      ...(meta?.hadRow ? { hadRow: true, was: meta.was } : meta?.was !== undefined ? { was: meta.was } : {}),
    });
    this.entries.set(threadId, kept);
    return token;
  }

  /**
   * pending(token) -> settling | idle.
   * If an older superseded command confirms while a newer command is still
   * `pending`, updates `pending.fallback` (if newer than any existing fallback)
   * so if the newer command fails, the earlier confirmed shield is restored.
   */
  confirm(threadId: string, key: OverrideKey, token: number, value: unknown, now: number, meta: ConfirmMeta): boolean {
    const kept = this.entries.get(threadId);
    const cur = kept?.get(key);
    if (!cur || cur.phase !== 'pending') return false;
    const hadRow = meta.hadRow ?? cur.hadRow;
    const was = meta.was !== undefined ? meta.was : cur.was;
    const fullMeta: ConfirmMeta = { ...meta, ...(hadRow ? { hadRow: true, was } : was !== undefined ? { was } : {}) };
    if (cur.token !== token) {
      if (!cur.fallback || token > cur.fallback.token) {
        const fb = buildSettling(key, token, value, now, cur.priorInFlight, fullMeta);
        kept!.set(key, fb ? { ...cur, fallback: fb } : { ...cur, fallback: undefined });
      }
      return false;
    }
    const next = buildSettling(key, token, value, now, cur.priorInFlight, fullMeta);
    if (!next) {
      kept!.delete(key);
      if (!kept!.size) this.entries.delete(threadId);
      return true;
    }
    kept!.set(key, next);
    return true;
  }

  /**
   * Direct idle | settling -> settling for server-resolved coupled fields that
   * had no optimistic pending entry (e.g. a remote login switch returning a
   * server-picked default model). Refuses to overwrite any active `pending` or
   * newer-token `settling` entry.
   */
  rememberConfirmed(threadId: string, key: OverrideKey, value: unknown, now: number, meta: ConfirmMeta, opToken?: number): void {
    const kept = this.entries.get(threadId) ?? new Map<OverrideKey, OverrideState>();
    const cur = kept.get(key);
    const token = opToken ?? ++this.nextToken;
    if (token > this.nextToken) this.nextToken = token;
    if (cur?.phase === 'pending') {
      if (token < cur.token) {
        if (!cur.fallback || token > cur.fallback.token) {
          const fb = buildSettling(key, token, value, now, cur.priorInFlight, meta);
          kept.set(key, fb ? { ...cur, fallback: fb } : { ...cur, fallback: undefined });
        }
        return;
      }
      // Newer command (token > cur.token) confirmed a coupled field owned by
      // an older still-pending command: supersede `cur` into settling so the
      // older command's late reply cannot overwrite the newer confirmed value.
      const next = buildSettling(key, token, value, now, true, meta);
      if (next) kept.set(key, next);
      else {
        kept.delete(key);
        if (!kept.size) this.entries.delete(threadId);
      }
      return;
    }
    if (cur?.phase === 'settling' && cur.token > token) return;
    const next = buildSettling(key, token, value, now, cur !== undefined, meta);
    if (!next) {
      kept.delete(key);
      if (!kept.size) this.entries.delete(threadId);
      return;
    }
    kept.set(key, next);
    this.entries.set(threadId, kept);
  }

  /**
   * pending(token) -> settling(fallback) | idle.
   * When a superseding command fails (and `restoreFallback` is true), restores
   * any still-live earlier confirmed `fallback` instead of dropping to `idle`
   * and flickering back to the stale Convex row.
   */
  cancel(threadId: string, key: OverrideKey, token: number, now?: number, restoreFallback = true): boolean {
    const kept = this.entries.get(threadId);
    const cur = kept?.get(key);
    if (!cur || cur.phase !== 'pending' || cur.token !== token) return false;
    if (restoreFallback && cur.fallback && (now === undefined || now < cur.fallback.expiresAt)) {
      kept!.set(key, cur.fallback);
      return true;
    }
    kept!.delete(key);
    if (!kept!.size) this.entries.delete(threadId);
    return true;
  }

  /**
   * Reconciles all active overrides for `threadId` against an authoritative row
   * (`base`), returning the overlaid object and whether any non-effort override
   * remained active (so stale `waitState` should be dropped).
   */
  apply(
    threadId: string,
    base: Record<string, unknown>,
    hasRow: boolean,
    hasWatchedRow: boolean,
    now: number,
  ): { out: Record<string, unknown>; activeNonEffort: boolean } {
    const kept = this.entries.get(threadId);
    if (!kept) return { out: base, activeNonEffort: false };
    const out: Record<string, unknown> = { ...base };
    let activeNonEffort = false;
    for (const [k, state] of kept) {
      const rowAvailable = k === 'effort' ? hasWatchedRow : hasRow;
      const res = this.reconcileOne(kept, k, state, rowAvailable, base[k], now);
      if (res.overlay) {
        if (res.value === undefined) delete out[k];
        else out[k] = res.value === PUT_AWAY ? UNTIL_RESTART : res.value;
        if (k !== 'effort') activeNonEffort = true;
      }
    }
    if (!kept.size) this.entries.delete(threadId);
    return { out, activeNonEffort };
  }

  private reconcileOne(
    kept: Map<OverrideKey, OverrideState>,
    k: OverrideKey,
    state: OverrideState,
    hasRow: boolean,
    rowValue: unknown,
    now: number,
  ): ReconcileResult {
    if (state.phase === 'pending') {
      return { overlay: true, value: state.value };
    }
    if (now >= state.expiresAt) {
      kept.delete(k);
      return { overlay: false, expired: true };
    }
    const caughtUp = caughtUpFor(k, state, hasRow, rowValue);
    if (caughtUp) {
      if (state.sawDifferent) {
        kept.delete(k);
        return { overlay: false, expired: false };
      }
      return { overlay: true, value: state.value };
    }
    if (hasRow && !state.sawDifferent) {
      kept.set(k, { ...state, sawDifferent: true });
    }
    return { overlay: true, value: state.value };
  }

  /**
   * Expires settled overrides past their deadline. Never drops an in-flight
   * `pending` override (those always settle via `confirm` or `cancel`).
   * Returns threadIds whose `effort` override expired so the relay can
   * re-publish authoritative watched-row settings.
   */
  sweep(now: number): { expiredEffortThreads: string[] } {
    const expiredEffortThreads: string[] = [];
    for (const [id, kept] of this.entries) {
      let effortExpired = false;
      for (const [k, state] of kept) {
        if (state.phase === 'settling' && now >= state.expiresAt) {
          kept.delete(k);
          if (k === 'effort') effortExpired = true;
        }
      }
      if (!kept.size) this.entries.delete(id);
      if (effortExpired) expiredEffortThreads.push(id);
    }
    return { expiredEffortThreads };
  }
}
